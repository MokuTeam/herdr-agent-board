// `board switch` (#1117) and the web board. The card follows a moved session here, in the process
// that owns the journal (POST /api/switch/commit, from the record of the move, never from what the
// asker says); a move cut short is finished or undone here (POST /api/switch/recover), with no read
// or render of a conversation. A move asked on the page runs as a `board switch` child of this
// process (POST /api/session/<key>/switch), never in it: its reads and renders of a session file can
// take a gigabyte.

import { join } from 'node:path'
import { readProfilesConfig } from '../../adapters/config-file.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { hasClosedProfile } from '../../core/closed-view.ts'
import { t } from '../../core/lang.ts'
import { LEN } from '../../core/node-items.ts'
import { parseSwitchTarget } from '../../core/session-switch.ts'
import { type ItemSwitchEnd, SWITCH_END_LINES } from '../../core/switch-block.ts'
import type { Item } from '../../core/types.ts'
import type { CommitAnswer } from '../../services/session-switch.ts'
import { json, type Route } from '../http.ts'

export interface SwitchApp {
  find(key: string): Item | undefined
  commit(from: string, to: string): CommitAnswer
  /** Moves cut short finished or undone; `key`: that card's alone. */
  recover(key?: string): Promise<{ lines: string[] }>
  /** Whether the card is on its way to another device (services/move-out.ts holds): board switch waits for its end. */
  leaving?(key: string): boolean
  /** The card's move kept as it is given up (board switch --give-up). */
  giveUp(key: string): Promise<{ ok: boolean; lines: string[] }>
  /** `board switch` with these words, as a child of this process; `fromMaster`: asked through the master's door. */
  run(argv: string[], fromMaster: boolean): Promise<ChildRun>
  /**
   * On a node a master claimed, the master's name and whether `req` came through its door (not from
   * the node's own page): its sessions move only through the master. Null on any other board.
   */
  masterOf(req: Request): { name: string; door: boolean } | null
  /** The card moved, or a move was undone: the board reads its sessions again. */
  changed(): void
  /**
   * How a move asked here ended (#1119), for the card under `key` (the moved card's new key, or the
   * card that did not move): the page that asked may be gone by then. Only for a move that began
   * (moved, undone once it touched the source, or a child that ended with no outcome or past its
   * time): a refusal that changed nothing leaves the card as it was, and a move kept as it is shows
   * on its card from the move's record.
   */
  ended?(key: string, end: ItemSwitchEnd): void
  /** A new move of the card was asked: how its last one ended is no news any more, whatever comes of this one (#1171). */
  asked?(key: string): void
}

/**
 * The ends of the moves asked through this board (#1119): one per card key, the last, each for `ms`
 * after it. shortcut: in this process only, so a restart of the web board within the ten minutes
 * forgets them (the outcome is in board switch's log); keep them in the state folder if a card must
 * say how its move ended across a restart.
 */
export function createSwitchEnds(
  ms: number,
  now: () => number = Date.now,
): {
  note(key: string, end: ItemSwitchEnd): void
  drop(key: string): void
  read(): ReadonlyMap<string, ItemSwitchEnd>
} {
  const ends = new Map<string, ItemSwitchEnd>()
  return {
    note(key, end) {
      ends.set(key, end)
    },
    drop(key) {
      ends.delete(key)
    },
    read() {
      for (const [key, end] of ends) if (now() - end.at >= ms) ends.delete(key)
      return ends
    },
  }
}

export interface ChildRun {
  code: number
  out: string
  err: string
  /** Stopped for running past its time. */
  late?: true
}

/**
 * `board switch` run by the board: the board command's own entrypoint under this Bun, in the board's
 * folder, stopped after `ms`. Not as a session: the move is the owner's, asked on the page.
 */
export async function runSwitchChild(root: string, argv: string[], ms: number, fromMaster = false): Promise<ChildRun> {
  const { CLAUDE_CODE_SESSION_ID: _s, HERDR_PANE_ID: _p, BOARD_SWITCH_FROM_MASTER: _m, ...env } = process.env
  if (fromMaster) env.BOARD_SWITCH_FROM_MASTER = '1'
  let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>
  try {
    proc = Bun.spawn([process.execPath, join(root, 'src', 'entrypoints', 'cli.ts'), ...argv], {
      cwd: root,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
  } catch (err) {
    return { code: 1, out: '', err: err instanceof Error ? err.message : String(err) }
  }
  let late = false
  const timer = setTimeout(() => {
    late = true
    proc.kill()
  }, ms)
  try {
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const code = await proc.exited
    return late ? { code, out, err, late: true } : { code, out, err }
  } finally {
    clearTimeout(timer)
  }
}

const textOf = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The command's last line, its outcome with --json; null when it printed none. */
function outcomeOf(out: string): Record<string, unknown> | null {
  const last = out.trim().split('\n').at(-1) ?? ''
  try {
    const v: unknown = JSON.parse(last)
    return isRecord(v) ? v : null
  } catch {
    return null
  }
}

export function switchRoutes(app: SwitchApp): Route[] {
  return [
    {
      // { from, to }: from `board switch` once the target runs in the pane.
      method: 'POST',
      path: '/api/switch/commit',
      guard: ['board-header'],
      async handle(_req, ctx) {
        const b = await ctx.rawBody()
        const from = isRecord(b) ? textOf(b.from) : ''
        const to = isRecord(b) ? textOf(b.to) : ''
        if (!from || !to) return json(400, { ok: false, error: 'from and to are needed' })
        const r = app.commit(from, to)
        if (r.ok) app.changed()
        return json(r.ok ? 200 : 409, r)
      },
    },
    {
      // { key?, giveUp? }: from `board switch` when the card's last move was cut short; giveUp, from
      // `board switch --give-up`.
      method: 'POST',
      path: '/api/switch/recover',
      guard: ['board-header'],
      async handle(_req, ctx) {
        const b = await ctx.rawBody()
        const key = isRecord(b) ? textOf(b.key) : ''
        if (isRecord(b) && b.giveUp === true) {
          if (!key) return json(400, { ok: false, error: 'key is needed' })
          const r = await app.giveUp(key)
          app.changed()
          return json(r.ok ? 200 : 409, r)
        }
        const r = await app.recover(key || undefined)
        if (r.lines.length) app.changed()
        return json(200, { ok: true, lines: r.lines, ...(app.leaving?.(key) && { leaving: true }) })
      },
    },
    {
      // { to: 'agy' | 'claude[:<profile>]', model?, trust?, allowCut? }: the page's move, or { giveUp: true }. It
      // presses keys in a session, so a page of another origin is refused.
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/switch$/,
      guard: ['board-header', 'origin'],
      async handle(req, ctx) {
        const master = app.masterOf(req)
        if (master && !master.door)
          return json(409, { ok: false, error: t('switch.err.node', { master: master.name }) })
        const b = await ctx.rawBody()
        const body = isRecord(b) ? b : {}
        // { giveUp: true }: a master's board switch --give-up for a session of this node. Here, by the
        // move's record: while a move is kept, herdr shows the card that moved nowhere.
        if (body.giveUp === true) {
          const r = await app.giveUp(ctx.params[0] ?? '')
          app.changed()
          const text = r.lines.join('\n')
          return r.ok ? json(200, { ok: true, gaveUp: true, text }) : json(409, { ok: false, error: text })
        }
        const item = app.find(ctx.params[0] ?? '')
        if (!item) return json(404, { error: t('err.gone') })
        const to = parseSwitchTarget(body.to)
        if (!to.ok) return json(400, { ok: false, error: to.error })
        app.asked?.(item.key)
        const model = textOf(body.model)
        const argv = [
          'switch',
          '--to',
          textOf(body.to).trim(),
          ...(model ? ['--model', model] : []),
          ...(body.trust === true ? ['--trust'] : []),
          ...(body.allowCut === true ? ['--allow-cut'] : []),
          // The page warned of a closed profile before asking (#1642).
          ...(hasClosedProfile(readProfilesConfig()) ? ['--into-closed'] : []),
          '--json',
          '--session',
          item.key,
        ]
        const run = await app.run(argv, master !== null)
        // How it ended, on the card for ten minutes (#1119): the page that asked may be gone.
        // Its lines cut as a node's are (core/node-items.ts switchEnd): a child's stderr can be any length.
        const ended = (key: string, ok: boolean, text: string): void =>
          app.ended?.(key, {
            ok,
            to: to.target.agent,
            at: Date.now(),
            lines: text
              .split('\n')
              .filter(Boolean)
              .slice(0, SWITCH_END_LINES)
              .map(line => line.slice(0, LEN.text)),
          })
        if (run.late) {
          const after = await app.recover(item.key).catch(() => ({ lines: [] as string[] }))
          const error = [`board switch did not end in time: stopped`, ...after.lines].join('. ')
          ended(item.key, false, error)
          app.changed()
          return json(504, { ok: false, error })
        }
        const out = outcomeOf(run.out)
        if (!out) {
          const why = run.err.trim().split('\n').at(-1) || `board switch exited with ${run.code}`
          ended(item.key, false, why)
          app.changed()
          return json(500, { ok: false, error: why })
        }
        if (out.ok === true) ended(textOf(out.to) || item.key, true, textOf(out.text))
        // The move's own marker (services/session-switch.ts SwitchResult begun): a refusal changed nothing.
        else if (out.begun === true) ended(item.key, false, textOf(out.error))
        app.changed()
        return json(out.ok === true ? 200 : out.kept === true ? 202 : 409, out)
      },
    },
  ]
}

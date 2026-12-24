// The board's terminal: a session's own pane, or a shell the board opens in the session's folder,
// shown live on the web board and typed into from there. Everything goes through herdr: the
// shell is a herdr tab of its own in the session's workspace (so it can be opened in herdr too),
// the screen is read with `pane read`, keys go with `pane send-keys` and `pane send-text`.
//
// herdr has no output stream, so a pane on show is read again and again: fast right after a key
// or a change, slower while nothing moves. Each read goes out as a line diff (core/terminal/term-model.ts).
//
// What it may type into: the shell this board opened for that session (its pane in
// terminals.json, checked to be still that pane, in its tab, with the terminal it was opened
// with), or the session's own pane once herdr says the same session still runs there, as for a
// message. Nothing it reads or types is logged.
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { herdr as realHerdr, herdrText as realHerdrText } from '../adapters/herdr.ts'
import { createHerdrSocket, type HerdrSocket, HerdrSocketTransportError } from '../adapters/herdr-socket.ts'
import { isRecord, replaceFile } from '../adapters/json-store.ts'
import { terminalsFile } from '../adapters/paths.ts'
import { herdrCalls } from '../core/terminal/term-keys.ts'
import { applyDiff, diffLines, type LineDiff } from '../core/terminal/term-model.ts'
import type { Config, Item } from '../core/types.ts'

// How much of a pane goes to the page: the visible screen and the scrollback above it, each
// line at most so long (a minified file cat'ed is megabytes on one line).
export const READ_LINES = 400
export const MAX_LINE = 4000
// Panes that show up in the shell's tab this soon after the board made it came with the tab (a
// plugin's sidebar, say), not from the user: closing the shell closes them with the tab.
const FURNITURE_MS = 10_000
// Keys are typed only while the page still waits for them: a herdr call gets so long, and a
// request older than LATE_MS starts no call more. Together they stay under the page's own limit
// (8 s, hooks/useTerminal.ts): once it gave up on a request, nothing of it is typed any more.
const CALL_MS = 3000
export const LATE_MS = 4000
const PAGE_MS = 8000
// The same for a request sent from another machine's page, whose way here took a while: its first call
// starts within LATE_MS of when it was sent. The rest go on as here, LATE_MS from when it came, while the
// answer can be back before the page gives up: its way back is taken to be as long as the way here was, but
// for a link that only stood still a call may start up to SENT_MS after it was sent.
const SENT_MS = 5000
// How long a shell identity or agent-pane session check stays valid across a burst of keys.
const CHECK_TTL_MS = 3000
const MAX_ORDER_STATES = 512
// Extra short follow-up reads after input so apps that redraw ~30-60 ms later echo before the 120 ms tick.
export const POKE_READS_MS: readonly number[] = [45, 150]

/** The web board's terminal is on unless config.json says otherwise: only a missing setting or true. */
export const terminalOn = (cfg: Config): boolean => cfg.terminal === undefined || cfg.terminal === true

const codeOf = (err: unknown): unknown => (isRecord(err) ? err.code : undefined)
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
// Only herdr's own word that the pane is not there: an error that says "not found" in another
// sense (a file, a timeout) must not make the board take a shell that still runs for closed.
const paneGone = (err: unknown): boolean => codeOf(err) === 'pane_not_found'

/** A line cut to MAX_LINE characters, without an escape left half there. */
export function clipLine(line: string): string {
  if (line.length <= MAX_LINE) return line
  // biome-ignore lint/suspicious/noControlCharactersInRegex: an escape cut in half is what it removes
  return `${line.slice(0, MAX_LINE).replace(/\x1b[^m]*$/, '')}\x1b[0m…`
}

/** The pace of reading a pane: fast after a key or a change, slower while it stays the same. */
export function nextDelay({ now, pokedAt = 0, changedAt = 0 }: { now: number; pokedAt?: number; changedAt?: number }) {
  if (now - pokedAt < 1500 || now - changedAt < 1500) return 120
  if (now - changedAt < 20_000) return 400
  return 1000
}

/** The columns of a pane from its place in herdr's layout (its frame takes two). */
export function paneCols(layout: unknown, pane: string): number | null {
  const panes = isRecord(layout) && Array.isArray(layout.panes) ? layout.panes : []
  const found: unknown = panes.find(p => isRecord(p) && p.pane_id === pane)
  const rect = isRecord(found) ? found.rect : null
  const width = isRecord(rect) ? rect.width : null
  return typeof width === 'number' && width > 4 ? width - 2 : null
}

/** A tab name herdr takes as a value: no control characters, no leading dash, not too long. */
export function tabLabel(name: unknown): string {
  const clean = String(name ?? '')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control and direction characters are what it removes
    .replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/^[\s-]+/, '')
    .trim()
  return [...clean].slice(0, 40).join('') || 'shell'
}

/** A pane that came with the shell's tab, with its terminal. */
interface Furniture {
  pane: string
  terminal?: unknown
  [extra: string]: unknown
}

/** A shell the board opened (terminals.json). Fields it does not know are kept. */
interface ShellRecord {
  pane: string
  tab: string
  workspace: string
  terminal?: unknown
  cwd?: unknown
  at?: unknown
  others: Furniture[]
  [extra: string]: unknown
}

/** What goes to a page watching a pane. */
export type TermMessage =
  | ({ t: 'frame'; cols: number | null } & LineDiff)
  | { t: 'gone' }
  | { t: 'error'; why: string }
  | { t: 'ping' }

export type TermResult = { ok: true; [extra: string]: unknown } | { ok: false; error: string; why?: string }

/** Per-input ordering from a single client so pipelined HTTP POSTs execute strictly in typed order. */
export interface TermInputOrder {
  client: string
  seq: number
}

/** Per-input timing trace (only created when debug timing is enabled). */
export interface TermInputTrace {
  startedAt: number
  target: string
  via?: 'socket' | 'cli'
  checkMs?: number
  checkCached?: boolean
  queueMs?: number
  sendMs?: number
  sendCalls?: number
  pokedAt?: number
  pokeReadMs?: number
  firstFrameMs?: number
  firstFrameRead?: number
}

/** The session as the terminal reads it. */
export type TermItem = Pick<Item, 'key' | 'session' | 'pane' | 'cwd'> & { sleeping?: boolean | undefined }

export type Herdr = (args: string[], timeoutMs?: number) => Promise<unknown>
export type HerdrText = (args: string[], timeoutMs?: number) => Promise<string>

export interface TerminalsOptions {
  /** The herdr CLI (tests pass fakes). */
  herdr?: Herdr
  herdrText?: HerdrText
  /** Direct herdr socket client (null disables; defaults to createHerdrSocket() when using real herdr). */
  socket?: HerdrSocket | null
  /** Where the shells it opened are kept. */
  file?: string
  /** A shell went away by itself: the page's list of them changed. */
  onChange?: () => void
  /** Where debug timing lines go when enabled. */
  log?: (line: string) => void
  /** Debug timing flag (defaults to BOARD_TERM_TIMING=1). */
  timing?: boolean | (() => boolean)
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface Terminals {
  openShell(
    item: TermItem,
    label: string,
  ): Promise<{ ok: true; pane: string; cwd: unknown; created: boolean } | { ok: false; error: string; why?: string }>
  closeShell(key: string): Promise<{ ok: true }>
  shellOf(key: string): { pane: string; tab: string; cwd: unknown } | null
  inputPane(
    item: TermItem,
    target: string,
    session: unknown,
    opts?: { trace?: TermInputTrace },
  ): Promise<{ pane: string } | { error: string }>
  input(
    pane: string,
    steps: unknown,
    /** `since`: when it was sent, before it came here (another machine's page); now unless given. */
    opts?: { trace?: TermInputTrace; order?: TermInputOrder; signal?: AbortSignal; since?: number },
  ): Promise<TermResult>
  watch(pane: string, opts: { shell?: boolean; key?: string | null }, send: (msg: TermMessage) => void): () => void
  timingEnabled(): boolean
  startTrace(target: string): TermInputTrace
  logTrace(pane: string, trace: TermInputTrace, err?: string): void
  keys(): string[]
  prune(): Promise<void>
  stopAll(): void
}

/** The panes of a herdr answer that are records. */
const panesOf = (answer: unknown): Record<string, unknown>[] =>
  isRecord(answer) && Array.isArray(answer.panes) ? answer.panes.filter(isRecord) : []

/** The shells a board before this one opened: only entries that look like the board's own. */
function loadShells(file: string): Record<string, ShellRecord> {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
  if (!isRecord(raw)) return {}
  const out: Record<string, ShellRecord> = {}
  for (const [key, rec] of Object.entries(raw)) {
    if (!isRecord(rec)) continue
    const { pane, tab, workspace } = rec
    if (typeof pane !== 'string' || !pane || typeof tab !== 'string' || !tab) continue
    if (typeof workspace !== 'string' || !workspace) continue
    const others = Array.isArray(rec.others)
      ? rec.others.filter((o): o is Furniture => isRecord(o) && typeof o.pane === 'string')
      : []
    out[key] = { ...rec, pane, tab, workspace, others }
  }
  return out
}

interface Reader {
  add(send: (msg: TermMessage) => void): () => void
  poke(trace?: TermInputTrace): void
  end(last?: TermMessage): void
}

/**
 * The terminals of this board process. `herdr` and `herdrText` are the CLI (tests pass fakes),
 * `file` where the shells it opened are kept, so a board that restarts finds them again;
 * `onChange` runs when a shell went away by itself (the page's list of them changed).
 */
export function createTerminals({
  herdr = realHerdr,
  herdrText = realHerdrText,
  socket,
  file = terminalsFile(),
  onChange = () => {},
  log = line => console.error(line),
  timing = () => process.env.BOARD_TERM_TIMING === '1',
  now = () => Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
}: TerminalsOptions = {}): Terminals {
  const ownedSocket = socket === undefined && herdr === realHerdr && herdrText === realHerdrText
  const sock: HerdrSocket | null = socket !== undefined ? socket : ownedSocket ? createHerdrSocket() : null

  const timingEnabled = (): boolean => (typeof timing === 'function' ? timing() : Boolean(timing))
  const startTrace = (target: string): TermInputTrace => ({ startedAt: now(), target })
  const logTrace = (pane: string, trace: TermInputTrace, err?: string): void => {
    const readStr = trace.pokeReadMs !== undefined ? `${trace.pokeReadMs}ms` : 'none'
    const afterSend =
      trace.firstFrameMs !== undefined && trace.pokedAt !== undefined
        ? Math.max(0, trace.startedAt + trace.firstFrameMs - trace.pokedAt)
        : 0
    const frameStr =
      trace.firstFrameMs !== undefined
        ? `${trace.firstFrameMs}ms(afterSend=${afterSend}ms,read#${trace.firstFrameRead ?? 0})`
        : 'none'
    const viaStr = trace.via ? ` via=${trace.via}` : ''
    log(
      `term timing ${pane || 'none'} target=${trace.target}${viaStr} check=${trace.checkMs ?? 0}ms(${trace.checkCached ? 'cached' : 'live'}) queue=${trace.queueMs ?? 0}ms send=${trace.sendMs ?? 0}ms read=${readStr} frame=${frameStr}${err ? ` err=${err}` : ''}`,
    )
  }

  async function withSocket<T>(fn: (s: HerdrSocket) => Promise<T>, fallback: () => Promise<T>): Promise<T> {
    if (!sock) return fallback()
    try {
      return await fn(sock)
    } catch (err) {
      if (err instanceof HerdrSocketTransportError) return fallback()
      throw err
    }
  }

  async function readPane(pane: string): Promise<{ text: string; revision: number | null }> {
    if (sock) {
      try {
        const res = await sock.call<unknown>(
          'pane.read',
          { pane_id: pane, source: 'recent_unwrapped', lines: READ_LINES, format: 'ansi', strip_ansi: false },
          5000,
        )
        const read = isRecord(res) && isRecord(res.read) ? res.read : null
        if (read && typeof read.text === 'string') {
          return { text: read.text, revision: typeof read.revision === 'number' ? read.revision : null }
        }
      } catch (err) {
        if (!(err instanceof HerdrSocketTransportError)) throw err
      }
    }
    const text = await herdrText(
      ['pane', 'read', pane, '--source', 'recent-unwrapped', '--lines', String(READ_LINES), '--ansi'],
      5000,
    )
    return { text, revision: null }
  }
  const shells = loadShells(file)
  const readers = new Map<string, Reader>() // pane -> reader
  const queues = new Map<string, Promise<TermResult>>() // pane -> the promise of the input typed last
  const opening = new Map<string, ReturnType<Terminals['openShell']>>() // session key -> the shell being opened
  const age = (rec: ShellRecord | undefined) => now() - Number(rec?.at ?? 0)

  // Agent pane session check cache (same TTL as shell identity checks) and in-flight coalescing.
  const agentChecked = new Map<string, { session: string | null; at: number }>()
  const agentChecking = new Map<string, { session: string | null; promise: Promise<boolean> }>()

  // Per-(pane, client) reorder buffer for pipelined input POSTs.
  type OrderWaiter = { wake: () => void; timer: ReturnType<typeof setTimeout> }
  interface OrderState {
    next: number
    failed: boolean
    touchedAt: number
    waiting: Map<number, OrderWaiter>
  }
  const orders = new Map<string, OrderState>()
  const orderKey = (pane: string, client: string) => `${pane}\0${client}`
  const failPaneOrders = (pane: string): void => {
    const prefix = `${pane}\0`
    for (const [k, st] of orders) {
      if (!k.startsWith(prefix)) continue
      st.failed = true
      for (const w of [...st.waiting.values()]) {
        clearTimeout(w.timer)
        w.wake()
      }
      if (!st.waiting.size) orders.delete(k)
    }
  }

  function save(): void {
    try {
      mkdirSync(dirname(file), { recursive: true })
      replaceFile(file, `${JSON.stringify(shells, null, 2)}\n`)
    } catch {}
  }

  /** The panes of a tab: [{ pane_id, agent }]. */
  async function tabPanes(workspace: string, tab: string): Promise<Record<string, unknown>[]> {
    return panesOf(await herdr(['pane', 'list', '--workspace', workspace], 8000)).filter(p => p.tab_id === tab)
  }

  /**
   * The panes in the shell's tab that came with it (looked at while it is still new), each with
   * its terminal: a pane id alone could be someone else's after herdr started over.
   */
  async function noteFurniture(rec: ShellRecord): Promise<void> {
    if (age(rec) > FURNITURE_MS) return
    try {
      const seen = (await tabPanes(rec.workspace, rec.tab)).filter(p => p.pane_id !== rec.pane)
      const known = rec.others ?? []
      const added = seen
        .filter(p => typeof p.pane_id === 'string' && !known.some(o => o.pane === p.pane_id))
        .map(p => ({ pane: String(p.pane_id), terminal: p.terminal_id ?? null }))
      if (added.length) {
        rec.others = [...known, ...added]
        save()
      }
    } catch {}
  }

  /** Close the shell's own pane (one already gone is fine). Only for a shell found the same. */
  async function closePane(rec: ShellRecord): Promise<void> {
    try {
      await herdr(['pane', 'close', rec.pane], 8000)
    } catch (err) {
      if (!paneGone(err)) throw err
    }
  }

  /**
   * The shell's tab goes when nothing but what came with it is left there: the same panes with
   * the same terminals. A pane the user added (a split, an agent) keeps it, and so does a tab
   * where a pane of another terminal holds one of those ids (herdr started over).
   */
  async function tidyTab(rec: ShellRecord): Promise<void> {
    try {
      const furniture = (p: Record<string, unknown>) =>
        (rec.others ?? []).some(o => o.pane === p.pane_id && (!o.terminal || o.terminal === p.terminal_id))
      const rest = await tabPanes(rec.workspace, rec.tab)
      if (rest.every(p => p.pane_id !== rec.pane && furniture(p) && !p.agent))
        await herdr(['tab', 'close', rec.tab], 8000)
    } catch {}
  }

  function forget(key: string): void {
    if (!shells[key]) return
    delete shells[key]
    save()
  }

  /**
   * Whether the board's shell is still the one it opened: 'same' (that pane, in its tab, with the
   * terminal it was opened with), 'gone' (no such pane), or 'other' (moved elsewhere, or a pane of
   * that id with another terminal, after herdr started over): not the board's to type into or to
   * close any more.
   */
  async function identity(rec: ShellRecord): Promise<'same' | 'gone' | 'other'> {
    let answer: unknown
    try {
      answer = await withSocket(
        s => s.call('pane.get', { pane_id: rec.pane }, 5000),
        () => herdr(['pane', 'get', rec.pane], 5000),
      )
    } catch (err) {
      if (paneGone(err)) return 'gone'
      throw err
    }
    const pane = isRecord(answer) ? answer.pane : null
    if (!isRecord(pane)) return 'gone'
    return pane.tab_id === rec.tab && (!rec.terminal || pane.terminal_id === rec.terminal) ? 'same' : 'other'
  }
  // When each shell was last found the same, so a burst of keys checks it once.
  const checkedAt = new WeakMap<ShellRecord, number>()

  /**
   * The shell for a session, opened when it has none: a tab in the session's workspace, in its
   * folder, named after it. { ok, pane, cwd, created } or { ok: false, error: <text key>, why }.
   * Asked twice at once (a double click), it opens one.
   */
  function openShell(item: TermItem, label: string): ReturnType<Terminals['openShell']> {
    let pending = opening.get(item.key)
    if (!pending) {
      pending = open(item, tabLabel(label)).finally(() => opening.delete(item.key))
      opening.set(item.key, pending)
    }
    return pending
  }

  async function open(item: TermItem, label: string): ReturnType<Terminals['openShell']> {
    const had = shells[item.key]
    if (had) {
      const state = await identity(had)
      if (state === 'same') return { ok: true, pane: had.pane, cwd: had.cwd, created: false }
      // A pane moved elsewhere is the user's now; the tab the board made goes if nothing but what
      // came with it is left there.
      await tidyTab(had)
      forget(item.key)
    }
    const cwd = String(item.cwd ?? '')
    if (!cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
      return { ok: false, error: 'term.err.cwd', why: cwd }
    if (!item.pane) return { ok: false, error: 'err.noPane' }
    const got = await herdr(['pane', 'get', item.pane], 5000)
    const own = isRecord(got) && isRecord(got.pane) ? got.pane.workspace_id : null
    if (typeof own !== 'string' || !own) return { ok: false, error: 'err.noPane' }
    const workspace = own
    const r = await herdr(
      ['tab', 'create', '--workspace', workspace, '--cwd', cwd, '--label', label, '--no-focus'],
      15_000,
    )
    const root = isRecord(r) && isRecord(r.root_pane) ? r.root_pane : null
    if (!root || typeof root.pane_id !== 'string') throw new Error('herdr tab create: no pane in its answer')
    const tab = (isRecord(r) && isRecord(r.tab) ? r.tab.tab_id : undefined) ?? root.tab_id
    // Without its tab the board could neither tell the shell is still its own nor close the tab.
    if (typeof tab !== 'string' || !tab) throw new Error('herdr tab create: no tab in its answer')
    const rec: ShellRecord = {
      pane: root.pane_id,
      tab,
      terminal: root.terminal_id ?? null,
      workspace,
      cwd,
      at: now(),
      others: [],
    }
    shells[item.key] = rec
    save()
    // A plugin may add its own pane to every new tab a moment later.
    await sleep(700)
    await noteFurniture(rec)
    return { ok: true, pane: rec.pane, cwd, created: true }
  }

  /**
   * Close the board's shell for a session: its pane while it is still the one the board opened,
   * and its tab when nothing else is left there. A pane moved elsewhere, or one of that id with
   * another terminal, is not the board's: it is left alone (only the board's own tab may go).
   */
  async function closeShell(key: string): Promise<{ ok: true }> {
    const rec = shells[key]
    if (!rec) return { ok: true }
    const state = await identity(rec)
    stopReader(rec.pane, { t: 'gone' })
    if (state === 'same') await closePane(rec)
    await tidyTab(rec)
    forget(key)
    return { ok: true }
  }

  /** The tab of the board's shell for a session, to go to it in herdr. */
  const shellOf = (key: string) => {
    const rec = shells[key]
    return rec ? { pane: rec.pane, tab: rec.tab, cwd: rec.cwd } : null
  }

  /**
   * The pane input for `target` may go to: the board's own shell for the session, or the
   * session's pane while the same session runs there. { pane } or { error: <text key> }.
   */
  async function inputPane(
    item: TermItem,
    target: string,
    session: unknown,
    opts?: { trace?: TermInputTrace },
  ): Promise<{ pane: string } | { error: string }> {
    const trace = opts?.trace
    const checkStart = trace ? now() : 0
    if (target === 'shell') {
      const rec = shells[item.key]
      if (!rec) {
        if (trace) {
          trace.checkMs = now() - checkStart
          trace.checkCached = false
        }
        return { error: 'term.err.noShell' }
      }
      // Still the shell the board opened: checked again once a burst of keys has paused.
      if (now() - (checkedAt.get(rec) ?? 0) > CHECK_TTL_MS) {
        const state = await identity(rec)
        if (trace) {
          trace.checkMs = now() - checkStart
          trace.checkCached = false
        }
        if (state !== 'same') {
          forget(item.key)
          void tidyTab(rec)
          onChange()
          return { error: state === 'gone' ? 'term.err.gone' : 'term.err.noShell' }
        }
        checkedAt.set(rec, now())
      } else if (trace) {
        trace.checkMs = now() - checkStart
        trace.checkCached = true
      }
      return { pane: rec.pane }
    }
    if (target !== 'agent') return { error: 'term.err.target' }
    if (!item.pane) return { error: 'err.noPane' }
    if (item.sleeping) return { error: 'term.err.asleep' }
    const expected = item.session ?? null
    if ((session ?? null) !== expected) return { error: 'err.sessionChanged' }
    const hit = agentChecked.get(item.pane)
    if (hit && hit.session === expected && now() - hit.at <= CHECK_TTL_MS) {
      if (trace) {
        trace.checkMs = now() - checkStart
        trace.checkCached = true
      }
      return { pane: item.pane }
    }
    const paneId = item.pane
    let pending = agentChecking.get(paneId)
    if (!pending || pending.session !== expected) {
      const promise = withSocket(
        s => s.call('agent.get', { target: paneId }, 5000),
        () => herdr(['agent', 'get', paneId], 5000),
      )
        .then(answer => {
          const agent = isRecord(answer) ? answer.agent : null
          const running = isRecord(agent) && isRecord(agent.agent_session) ? (agent.agent_session.value ?? null) : null
          return isRecord(agent) && running === expected
        })
        .finally(() => {
          if (agentChecking.get(paneId)?.promise === promise) agentChecking.delete(paneId)
        })
      pending = { session: expected, promise }
      agentChecking.set(paneId, pending)
    }
    const ok = await pending.promise
    if (trace) {
      trace.checkMs = now() - checkStart
      trace.checkCached = false
    }
    if (!ok) {
      agentChecked.delete(paneId)
      return { error: 'err.sessionChanged' }
    }
    agentChecked.set(paneId, { session: expected, at: now() })
    return { pane: paneId }
  }

  /**
   * Type steps into a pane: checked first (core/terminal/term-keys.ts), then sent in order, one
   * request after the other for the same pane. { ok } or { ok: false, error: <text key>, why }.
   */
  async function input(
    pane: string,
    steps: unknown,
    opts?: { trace?: TermInputTrace; order?: TermInputOrder; signal?: AbortSignal; since?: number },
  ): Promise<TermResult> {
    const trace = opts?.trace
    const order = opts?.order
    const validOrder = !!order && !!order.client && Number.isInteger(order.seq) && order.seq >= 1
    let state: OrderState | undefined
    if (validOrder) {
      const t = now()
      const key = orderKey(pane, order.client)
      state = orders.get(key)
      if (!state) {
        while (orders.size >= MAX_ORDER_STATES) {
          let oldestKey: string | null = null
          let oldestAt = Number.POSITIVE_INFINITY
          for (const [k, st] of orders) {
            if (st.waiting.size === 0 && st.touchedAt < oldestAt) {
              oldestAt = st.touchedAt
              oldestKey = k
            }
          }
          if (!oldestKey) break
          orders.delete(oldestKey)
        }
        state = { next: 1, failed: false, touchedAt: t, waiting: new Map() }
        orders.set(key, state)
      }
      state.touchedAt = t
    }

    const checked = herdrCalls(steps)
    if (checked.error !== undefined) {
      if (state && order && order.seq >= state.next) {
        state.failed = true
        for (const w of [...state.waiting.values()]) {
          clearTimeout(w.timer)
          w.wake()
        }
      }
      if (trace) logTrace(pane, trace, 'term.err.input')
      return { ok: false, error: 'term.err.input', why: checked.error }
    }

    const received = now()
    const since = opts?.since ?? received
    const last = Math.max(SENT_MS, PAGE_MS - (received - since))
    if (state && order) {
      if (state.failed || order.seq < state.next || state.waiting.has(order.seq)) {
        if (trace) logTrace(pane, trace, 'term.err.late')
        return { ok: false, error: 'term.err.late', why: 'order' }
      }
      if (order.seq > state.next) {
        const st = state
        let timedOut = false
        await new Promise<void>(resolve => {
          const seq = order.seq
          const doneWait = () => {
            const w = st.waiting.get(seq)
            if (w) {
              clearTimeout(w.timer)
              st.waiting.delete(seq)
            }
            opts?.signal?.removeEventListener('abort', onAbort)
            resolve()
          }
          const onAbort = () => doneWait()
          if (opts?.signal?.aborted) return resolve()
          opts?.signal?.addEventListener('abort', onAbort, { once: true })
          const timer = setTimeout(() => {
            timedOut = true
            doneWait()
          }, LATE_MS)
          timer.unref?.()
          st.waiting.set(seq, { wake: doneWait, timer })
        })
        if (state.failed || opts?.signal?.aborted || timedOut || state.next !== order.seq) {
          if (timedOut || opts?.signal?.aborted) {
            state.failed = true
            for (const w of [...state.waiting.values()]) {
              clearTimeout(w.timer)
              w.wake()
            }
          }
          if (trace) logTrace(pane, trace, 'term.err.late')
          return { ok: false, error: 'term.err.late', why: opts?.signal?.aborted ? 'aborted' : 'late' }
        }
      }
    }

    const { calls } = checked
    // The first call that fails or comes too late stops the rest: an Enter never lands later on
    // its own, after the page gave up on the keys before it.
    const run = async () => {
      const sendStart = now()
      if (trace) {
        trace.queueMs = sendStart - received
        trace.sendCalls = calls.length
      }
      try {
        let via: 'socket' | 'cli' = sock ? 'socket' : 'cli'
        for (const [i, c] of calls.entries()) {
          const at = now()
          if (opts?.signal?.aborted || at - received > LATE_MS || at - since > (i ? last : LATE_MS))
            throw Object.assign(new Error('late'), { code: i ? 'part' : 'late' })
          const ms = Math.min(CALL_MS, PAGE_MS - (at - since))
          if (sock && via === 'socket') {
            try {
              // Send each step as its own RPC so herdr never reorders text vs keys inside one call.
              await sock.call(
                'pane.send_input',
                c.keys ? { pane_id: pane, keys: c.keys } : { pane_id: pane, text: c.text },
                ms,
              )
              continue
            } catch (err) {
              // Only fall back to CLI when the write itself never left; never re-send after write.
              if (!(err instanceof HerdrSocketTransportError) || err.sent) throw err
              via = 'cli'
            }
          }
          if (c.keys) await herdr(['pane', 'send-keys', pane, ...c.keys], ms)
          else await herdr(['pane', 'send-text', pane, c.text], ms)
        }
        if (trace) trace.via = via
      } finally {
        if (trace) trace.sendMs = now() - sendStart
      }
    }
    const next = (queues.get(pane) ?? Promise.resolve()).then(run, run)
    const done: Promise<TermResult> = next.then(
      () => ({ ok: true }),
      // herdr's error code only: a failed call's message can carry the text it was typing.
      err => {
        if (paneGone(err)) {
          agentChecked.delete(pane)
          failPaneOrders(pane)
        }
        return {
          ok: false,
          error: paneGone(err)
            ? 'term.err.gone'
            : codeOf(err) === 'late'
              ? 'term.err.late'
              : codeOf(err) === 'part'
                ? 'term.err.part'
                : 'term.err.herdr',
          why: paneGone(err) ? '' : String(codeOf(err) || 'no answer'),
        }
      },
    )
    queues.set(pane, done)
    const result = await done
    if (queues.get(pane) === done) queues.delete(pane)
    if (state && order) {
      state.touchedAt = now()
      if (result.ok) {
        state.next = order.seq + 1
        const w = state.waiting.get(state.next)
        if (w) {
          clearTimeout(w.timer)
          state.waiting.delete(state.next)
          w.wake()
        }
      } else {
        state.failed = true
        for (const w of [...state.waiting.values()]) {
          clearTimeout(w.timer)
          w.wake()
        }
      }
    }
    if (!result.ok) {
      if (trace) logTrace(pane, trace, result.error)
      return result
    }
    const r = readers.get(pane)
    if (r) r.poke(trace)
    else if (trace) {
      trace.pokedAt = now()
      logTrace(pane, trace)
    }
    return result
  }

  // ------------------------------------------------------------ reading a pane for the page

  /**
   * Watch a pane for a page: `send(message)` gets the whole screen first, then line diffs as it
   * changes ({ t: 'frame', drop, keep, lines, cols }), { t: 'gone' } when the pane closed,
   * { t: 'error', why } while herdr does not answer. Returns the stop function.
   */
  function watch(
    pane: string,
    { shell = false, key = null }: { shell?: boolean; key?: string | null },
    send: (msg: TermMessage) => void,
  ): () => void {
    let r = readers.get(pane)
    if (!r) {
      r = reader(pane, { shell, key })
      readers.set(pane, r)
    }
    return r.add(send)
  }

  function stopReader(pane: string, last: TermMessage): void {
    readers.get(pane)?.end(last)
  }

  function reader(pane: string, { shell, key }: { shell: boolean; key: string | null }): Reader {
    const subs = new Set<(msg: TermMessage) => void>()
    let lines: string[] | null = null
    let cols: number | null = null
    let colsAt = 0
    let changedAt = 0
    let pokedAt = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let reading = false
    let again = false
    let ended = false
    let failing = '' // why the reads fail, while they do
    let heartbeat: ReturnType<typeof setInterval> | null = null
    let furnished = false
    let followUps: number[] = []
    let eventDriven = false
    let lastRevision: number | null = null
    let unsubSocket: (() => void) | null = null
    const pendingTraces = new Set<{ trace: TermInputTrace; reads: number; timer: ReturnType<typeof setTimeout> }>()

    const broadcast = (msg: TermMessage) => {
      for (const send of subs) {
        try {
          send(msg)
        } catch {}
      }
    }
    const frame = (d: LineDiff = { drop: 0, keep: 0, lines: lines ?? [] }): TermMessage => ({ t: 'frame', ...d, cols })

    async function tick(): Promise<void> {
      timer = null
      if (ended || reading) return
      reading = true
      const tickTraces = [...pendingTraces]
      const at = now()
      if (at > pokedAt) followUps = followUps.filter(t => t > at)
      try {
        // The screen, and beside it now and then the pane's width (at once: each is a herdr
        // call of its own).
        const wantCols = at - colsAt > 10_000
        if (wantCols) colsAt = at
        const [{ text, revision }, layout] = await Promise.all([
          readPane(pane),
          wantCols
            ? withSocket(
                s => s.call('pane.layout', { pane_id: pane }, 5000),
                () => herdr(['pane', 'layout', '--pane', pane], 5000),
              ).catch(() => null)
            : null,
        ])
        if (revision !== null) lastRevision = revision
        const readEnd = now()
        for (const entry of tickTraces) {
          entry.reads++
          if (entry.reads === 1) entry.trace.pokeReadMs = readEnd - at
        }
        if (wantCols) cols = paneCols(isRecord(layout) ? layout.layout : null, pane) ?? cols
        // After a failed read the page is told it works again, even when nothing changed.
        const recovered = failing
        const next = text.replace(/\r/g, '').replace(/\n$/, '').split('\n').map(clipLine)
        failing = ''
        if (!lines) {
          lines = next
          changedAt = now()
          broadcast(frame())
        } else {
          const d = diffLines(lines, next)
          const same = d.drop === 0 && d.keep === lines.length && !d.lines.length
          if (!same || recovered) {
            lines = applyDiff(lines, d)
            if (!same) changedAt = now()
            broadcast(frame(d))
            if (!same) {
              const sentAt = now()
              for (const entry of tickTraces) {
                if (!pendingTraces.has(entry)) continue
                clearTimeout(entry.timer)
                pendingTraces.delete(entry)
                entry.trace.firstFrameMs = sentAt - entry.trace.startedAt
                entry.trace.firstFrameRead = entry.reads
                logTrace(pane, entry.trace)
              }
            }
          }
        }
        // Once more while the tab is new: a plugin's pane may have come after the first look.
        if (shell && key && !furnished && age(shells[key]) > 2000) {
          furnished = true
          noteFurnitureOf(key)
        }
      } catch (err) {
        if (paneGone(err)) {
          reading = false
          agentChecked.delete(pane)
          failPaneOrders(pane)
          const rec = key ? shells[key] : undefined
          if (shell && key && rec?.pane === pane) {
            forget(key)
            // The shell exited (`exit`) or its pane was closed in herdr: there is no pane to
            // close, only its tab to tidy away when nothing else is left there.
            void tidyTab(rec)
            onChange()
          }
          return end({ t: 'gone' })
        }
        if (!failing) broadcast({ t: 'error', why: messageOf(err) })
        failing = messageOf(err)
      }
      reading = false
      schedule(again ? 0 : undefined)
      again = false
    }

    function schedule(delay?: number): void {
      if (ended || timer || !subs.size) return
      let wait = delay
      if (wait === undefined) {
        const target = followUps.shift()
        if (eventDriven) {
          wait = target !== undefined ? Math.max(0, target - now()) : 10_000
        } else {
          const base = nextDelay({ now: now(), pokedAt, changedAt })
          wait = target !== undefined ? Math.min(base, Math.max(0, target - now())) : base
        }
      }
      timer = setTimeout(() => void tick(), wait)
      timer.unref?.()
    }

    function end(last?: TermMessage): void {
      if (ended) return
      ended = true
      unsubSocket?.()
      unsubSocket = null
      if (timer) clearTimeout(timer)
      if (heartbeat) clearInterval(heartbeat)
      for (const entry of pendingTraces) clearTimeout(entry.timer)
      pendingTraces.clear()
      if (last) broadcast(last)
      subs.clear()
      if (readers.get(pane) === api) readers.delete(pane)
    }

    const api: Reader = {
      add(send) {
        subs.add(send)
        if (lines) send(frame())
        // A page that comes while the reads fail hears so at once, not only at the next change.
        if (failing) send({ t: 'error', why: failing })
        if (!heartbeat) {
          heartbeat = setInterval(() => broadcast({ t: 'ping' }), 15_000)
          heartbeat.unref?.()
        }
        if (subs.size === 1) {
          schedule(0)
          if (sock && !unsubSocket) {
            unsubSocket = sock.subscribe(
              ev => {
                if (ended || ev.paneId !== pane) return
                if (ev.event === 'pane_output_changed') {
                  if (ev.revision > 0 && lastRevision !== null && ev.revision <= lastRevision) return
                  followUps = []
                } else if (ev.event !== 'pane_closed') {
                  return
                }
                if (reading) {
                  again = true
                  return
                }
                if (timer) clearTimeout(timer)
                timer = null
                schedule(0)
              },
              state => {
                if (ended) return
                const nextDriven = state.connected && state.outputEvents
                if (eventDriven !== nextDriven) {
                  eventDriven = nextDriven
                  if (lines !== null && !reading && subs.size) {
                    if (timer) clearTimeout(timer)
                    timer = null
                    schedule()
                  }
                }
              },
            )
          }
        }
        return () => {
          subs.delete(send)
          if (!subs.size) end()
        }
      },
      // Keys went in: read again at once, and follow with short reads so slower redraws catch quickly.
      poke(trace) {
        pokedAt = now()
        followUps = eventDriven ? [pokedAt + 150] : POKE_READS_MS.map(ms => pokedAt + ms)
        if (trace) {
          trace.pokedAt = pokedAt
          const entry = {
            trace,
            reads: 0,
            timer: setTimeout(() => {
              if (!pendingTraces.delete(entry)) return
              logTrace(pane, entry.trace)
            }, 2000),
          }
          entry.timer.unref?.()
          pendingTraces.add(entry)
        }
        if (reading) {
          again = true
          return
        }
        if (timer) clearTimeout(timer)
        timer = null
        schedule(0)
      },
      end,
    }
    return api
  }

  function noteFurnitureOf(key: string): void {
    const rec = shells[key]
    if (rec && age(rec) <= FURNITURE_MS) void noteFurniture(rec)
  }

  /** The sessions that have a shell from the board, for the page. */
  const keys = () => Object.keys(shells)

  /** Shells whose session left the board stay; a shell that is not there any more is forgotten. */
  async function prune(): Promise<void> {
    for (const [key, rec] of Object.entries(shells)) {
      try {
        const state = await identity(rec)
        if (state === 'same') continue
        forget(key)
        void tidyTab(rec)
      } catch {}
    }
    onChange()
  }

  /** Every pane on show stops being read (the terminal was turned off). */
  function stopAll(): void {
    for (const r of [...readers.values()]) r.end({ t: 'gone' })
    agentChecked.clear()
    for (const st of orders.values()) {
      st.failed = true
      for (const w of [...st.waiting.values()]) {
        clearTimeout(w.timer)
        w.wake()
      }
    }
    orders.clear()
    if (ownedSocket) sock?.close()
  }

  return {
    openShell,
    closeShell,
    shellOf,
    inputPane,
    input,
    watch,
    timingEnabled,
    startTrace,
    logTrace,
    keys,
    prune,
    stopAll,
  }
}

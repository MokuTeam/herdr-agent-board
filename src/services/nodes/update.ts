// The master ships its commit to a node (#590, docs/design/nodes 6.2, 6.5, 11.3): a device that is
// online and whose status names another commit than this board's gets the plugin at this board's
// commit as one archive (`git archive`, adapters/git.ts archiveCommit), then `{ commit, sha256 }`;
// the node unpacks, installs, swaps and restarts its board (services/node/update.ts). Made by
// server/app.ts only once `nodes` is on.
//
// By itself when none of that node's sessions is in a turn: looked at when the node's link brings a
// payload, a state or a status (links.ts onChange), which also comes once the link is up after this
// board starts; there is no timer of its own. Its own sessions only: a node's payload also has the
// other machines' for its page (#904), this board's among them, and those never hold it (#1454). What
// has no card and would not survive the node's restart holds it too: a MokuPilot call that runs there
// or is the node's, and a session on the move to or from it. What it waits for is in the log once per
// pair of commits, and in the device's view while it waits; a node online and behind for BEHIND_MS is
// told to the owner once, until it runs this board's commit.
//
// At once when asked (`board nodes update <id>`, the Devices row's Update), a session in a turn or
// not; a call or a move refuses an asked one too (#1024). It is remembered, over this board's restart
// too, and goes once the call or the move is over, a session in a turn or not, or now with --force.
// Once a try for a pair of commits (this board's, the node's) failed, it is not made again by itself
// until either commit changes; asked, it is. While it runs, and until the node's status names the new
// commit, the device's view says so; a node that does not come back on it within BACK_MS is a failure.
import { createHash } from 'node:crypto'
import type { DeviceAsk, DeviceBehind, DeviceStore } from '../../adapters/node-store.ts'
import { nodePart } from '../../core/node-items.ts'
import { type DeviceUpdate, type UpdateWait, updateWaitWords } from '../../core/nodes.ts'
import { BEHIND_MS } from '../../core/self-update.ts'
import { MAX_ARCHIVE_BYTES } from '../node/update.ts'
import { type Clock, realClock } from '../tunnel.ts'
import type { NodeLinks } from './links.ts'

/** The node answers on the new commit within this long after it said it restarts (paced in tests by the clock). */
export const BACK_MS = 3 * 60_000
/** `seen` of a stretch behind is written this often while the device is looked at. */
const SEEN_MS = 5 * 60_000
/** A stretch last seen longer ago than this when this board starts: the board was off, the time starts again. */
const OFF_MS = 30 * 60_000
/** The most names a wait gives. */
const WAIT_NAMES = 3
/** The archive's upload may take this long: 20 MB through an ssh forward. */
const SEND_MS = 5 * 60_000
/** The node's unpack and `bun install --production` may take this long (its own limit is 10 minutes). */
const UPDATE_MS = 12 * 60_000

/** What `board nodes update` and the row's Update are answered. */
export interface ShipAnswer {
  ok: boolean
  /** The node already runs this board's commit. */
  current?: boolean
  commit?: string
  error?: string
  detail?: string
}

/** How an update is asked for. */
export interface ShipAsk {
  /** A call or a move does not hold it (`--force`). */
  force?: boolean
  /** Who asked, in the log's words (server/routes/asked-by.ts). */
  by?: string
}

export interface NodeUpdater {
  /** The device's update as its view shows it; null when none runs and none failed. */
  view(id: string): DeviceUpdate | null
  /** What keeps the update from going by itself now; null when nothing does. */
  waits(id: string): UpdateWait | null
  /** An update to the device is on its way (sent, or the node restarting on it). */
  updating(id: string): boolean
  /** Ships this board's commit to the device now (asked): a session in a turn or not, a call or a move only by force. */
  ship(id: string, ask?: ShipAsk): Promise<ShipAnswer>
  close(): void
}

export interface NodeUpdaterOptions {
  links: Pick<NodeLinks, 'on' | 'link' | 'onChange'>
  /** This board's commit (server/app.ts runningCommit); '' when it has none. */
  commit(): Promise<string>
  /** Whether this board is a git checkout it can make an archive of; one installed from an archive is not. */
  canShip(): Promise<boolean>
  /** The checkout at `commit` as one tar (adapters/git.ts archiveCommit); null when git cannot. */
  archive(commit: string): Promise<Uint8Array | null>
  /** A device's update state changed: the board publishes again. */
  onChange(): void
  /** Whether config.json marks the device revoked (#510): it gets no update, by itself or asked. */
  revoked?: (id: string) => boolean
  /** A MokuPilot call would break with the device's restart (services/nodes/pilot-call.ts inCall). */
  inCall?: (id: string) => boolean
  /** A session is on the move to or from the device (services/nodes/move-device.ts). */
  inMove?: (id: string) => boolean
  /** How many handoffs the device makes for this board now (server/routes/node-proxy.ts). */
  handoffs?: (id: string) => number
  /** Where a device's stretch behind this board is kept: this board may restart many times in it. */
  store: Pick<DeviceStore, 'behind' | 'setBehind' | 'asked' | 'setAsked'>
  /** Tells the owner that a device has been behind for `ms`. */
  tellBehind(id: string, ms: number): void
  log(text: string): void
  clock?: Clock
  backMs?: number
}

const short = (sha: string): string => sha.slice(0, 12)

export function createNodeUpdater(o: NodeUpdaterOptions): NodeUpdater {
  const clock = o.clock ?? realClock
  const backMs = o.backMs ?? BACK_MS
  const states = new Map<string, DeviceUpdate>()
  /** The pair of commits last tried by itself per device: `<ours>><theirs>`. */
  const tried = new Map<string, string>()
  const backTimers = new Map<string, unknown>()
  const waiting = new Map<string, UpdateWait>()
  /** The pair of commits whose wait is in the log, per device. */
  const logged = new Map<string, string>()
  /** Per device, its stretch behind as the store has it, read once. */
  const stretches = new Map<string, DeviceBehind | null>()
  /** Per device, the update asked for that a call or a move holds, as the store has it, read once. */
  const asks = new Map<string, DeviceAsk | null>()
  /** The last archive made, kept for the next node: one commit at a time. */
  let made: { commit: string; bytes: Uint8Array; sha256: string } | null = null
  let closed = false
  /** Devices a look or a ship is busy with, before its first await: a second waits or is told busy. */
  const pending = new Set<string>()
  /** Looks asked for while one ran: made once it ends. */
  const again = new Set<string>()
  const revoked = (id: string): boolean => o.revoked?.(id) === true

  function set(id: string, next: DeviceUpdate | null): void {
    const timer = backTimers.get(id)
    if (timer !== undefined && next?.state !== 'restarting') {
      clock.clearTimeout(timer)
      backTimers.delete(id)
    }
    waiting.delete(id)
    if (next) states.set(id, next)
    else if (!states.delete(id)) return
    o.onChange()
  }

  const fail = (id: string, commit: string, error: string, detail?: string): ShipAnswer => {
    o.log(
      `nodes: the update of ${id} to ${short(commit)} failed: ${error}${detail ? ` (${detail.slice(0, 200)})` : ''}`,
    )
    set(id, { state: 'failed', commit, error, ...(detail && { detail }), at: clock.now() })
    return { ok: false, commit, error, ...(detail && { detail }) }
  }

  async function archiveOf(commit: string): Promise<typeof made> {
    if (made?.commit === commit) return made
    const bytes = await o.archive(commit)
    if (!bytes) return null
    made = { commit, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
    return made
  }

  /** The node's answer as JSON, or an empty record. */
  async function answerOf(res: Response): Promise<Record<string, unknown>> {
    const body: unknown = await res.json().catch(() => null)
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  }

  const words = (a: Record<string, unknown>, status: number): string =>
    typeof a.error === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(a.error)
      ? a.error
      : status === 404
        ? 'not-built'
        : 'node'

  async function send(id: string, commit: string, ask: ShipAsk = {}): Promise<ShipAnswer> {
    const link = o.links.link(id)
    if (link?.state().state !== 'online') return fail(id, commit, 'offline')
    set(id, { state: 'updating', commit, at: clock.now() })
    const asked = ask.by ? ` (${ask.by}${ask.force ? ', --force' : ''})` : ''
    o.log(`nodes: updating ${id} to ${short(commit)}${asked}`)
    const archive = await archiveOf(commit)
    if (!archive) return fail(id, commit, 'git-archive')
    if (archive.bytes.length > MAX_ARCHIVE_BYTES) return fail(id, commit, 'too-big')
    try {
      const put = await link.fetch('/api/node/update/blob', {
        method: 'PUT',
        headers: { 'content-type': 'application/x-tar' },
        body: archive.bytes as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(SEND_MS),
      })
      const sent = await answerOf(put)
      if (!put.ok)
        return fail(id, commit, words(sent, put.status), typeof sent.detail === 'string' ? sent.detail : undefined)
      if (sent.sha256 !== archive.sha256) return fail(id, commit, 'sha256')
      const res = await link.fetch('/api/node/update', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commit, sha256: archive.sha256 }),
        signal: AbortSignal.timeout(UPDATE_MS),
        // Bun's own limit, 5 minutes without a byte, would end the node's work before UPDATE_MS does (#1481).
        timeout: false,
      } as RequestInit)
      const a = await answerOf(res)
      if (!res.ok || a.ok !== true)
        return fail(id, commit, words(a, res.status), typeof a.detail === 'string' ? a.detail : undefined)
      if (a.current === true) {
        set(id, null)
        return { ok: true, current: true, commit }
      }
    } catch (err) {
      const offline = link.state().state !== 'online'
      return fail(id, commit, offline ? 'offline' : 'timeout', err instanceof Error ? err.message : undefined)
    }
    // Restarting: done once its status names the commit, failed when it does not within backMs.
    set(id, { state: 'restarting', commit, at: clock.now() })
    backTimers.set(
      id,
      clock.setTimeout(() => {
        backTimers.delete(id)
        if (states.get(id)?.state === 'restarting' && states.get(id)?.commit === commit) fail(id, commit, 'not-back')
      }, backMs),
    )
    // The node's board restarts: its link brings the new status, and look() sees the commit.
    return { ok: true, commit }
  }

  /** The commit the device's status names: null before a status, '' for a node that knows none, which an update gives one. */
  const commitOf = (id: string): string | null => o.links.link(id)?.view().status?.commit ?? null

  /**
   * What holds the device's update: its own sessions in a turn, as this board shows them (nodePart
   * leaves out the other machines' its payload has too), the starts on their way there (a clone or a
   * bundle the board's restart would cut), a call and a move. The node counts the calls it runs, for
   * one this board has no grant of: another master's. A handoff this board forwards is a start from
   * its first moment, though the status, asked every 30 s, counts it later or never (#1499), and so
   * is one the node makes itself, which its payload shows at once (#1510): the same start may be in
   * all three, so the most of them, not their sum. Asked for, only a call and a move hold it.
   */
  function waitOf(id: string, asked: boolean): UpdateWait | null {
    const link = o.links.link(id)
    const part = asked ? null : nodePart(link?.payload(), null)
    const busy = (part?.items ?? []).filter(i => i.status === 'working')
    // One at the trust question with no workspace is a pane the node did not start (#805): nobody may ever answer it.
    const shown = (part?.launches ?? []).filter(l =>
      l.state === 'trust' ? l.workspaceId : l.state !== 'done' && l.state !== 'failed',
    ).length
    const status = link?.view().status
    const starts = asked ? 0 : Math.max(status?.launches ?? 0, shown, o.handoffs?.(id) ?? 0)
    const call = !!status?.calls || o.inCall?.(id) === true
    const move = o.inMove?.(id) === true
    if (!busy.length && starts <= 0 && !call && !move) return null
    const names = busy.slice(0, WAIT_NAMES).map(i => i.name)
    return {
      turns: busy.length,
      names: busy.length > WAIT_NAMES ? [...names, '…'] : names,
      starts,
      ...(call && { call }),
      ...(move && { move }),
    }
  }

  /** What the device's view says of its wait; the board publishes when that changed. */
  function setWait(id: string, next: UpdateWait | null): void {
    if (JSON.stringify(waiting.get(id) ?? null) === JSON.stringify(next)) return
    if (next) waiting.set(id, next)
    else waiting.delete(id)
    o.onChange()
  }

  function askOf(id: string): DeviceAsk | null {
    if (!asks.has(id)) asks.set(id, o.store.asked(id))
    return asks.get(id) ?? null
  }
  function setAsk(id: string, next: DeviceAsk | null): void {
    if (!next && !askOf(id)) return
    asks.set(id, next)
    o.store.setAsked(id, next)
  }

  function stretchOf(id: string): DeviceBehind | null {
    if (!stretches.has(id)) {
      const kept = o.store.behind(id)
      const off = kept !== null && clock.now() - kept.seen > OFF_MS
      stretches.set(id, off ? { ...kept, since: clock.now() } : kept)
    }
    return stretches.get(id) ?? null
  }
  function setStretch(id: string, next: DeviceBehind | null): void {
    if (!next && !stretchOf(id)) return
    stretches.set(id, next)
    o.store.setBehind(id, next)
  }

  /**
   * The device is online and stays behind: the owner hears of it once it has lasted BEHIND_MS.
   * shortcut: said when the link next brings something after that, a timer of its own when a node
   * online can be quiet for long (its status comes every 30 s and its memory moves).
   */
  function staysBehind(id: string): void {
    const now = clock.now()
    const { since, told, seen } = stretchOf(id) ?? { since: now, told: false, seen: 0 }
    if (told) return
    const tell = now - since >= BEHIND_MS
    if (tell || now - seen >= SEEN_MS) setStretch(id, { since, told: tell, seen: now })
    if (!tell) return
    o.log(`nodes: ${id} has been behind for ${Math.floor((now - since) / 60_000)} min: the owner is told`)
    o.tellBehind(id, now - since)
  }

  /** By itself: ships when the node is online on another commit, nothing holds it (waitOf), and this pair was not tried. */
  async function look(id: string): Promise<void> {
    if (closed || !o.links.on()) return
    if (pending.has(id)) {
      again.add(id)
      return
    }
    pending.add(id)
    try {
      await lookNow(id)
    } finally {
      pending.delete(id)
    }
    if (again.delete(id)) await look(id)
  }

  async function lookNow(id: string): Promise<void> {
    if (revoked(id)) return
    const ours = await o.commit()
    if (!ours) return
    const link = o.links.link(id)?.state().state
    const theirs = commitOf(id)
    const now = states.get(id)
    if (theirs === ours) {
      if (now?.state === 'restarting') o.log(`nodes: ${id} runs ${short(ours)} now`)
      if (now && now.state !== 'updating') set(id, null)
      setWait(id, null)
      setStretch(id, null)
      setAsk(id, null)
      return
    }
    if (link !== 'online') {
      setWait(id, null)
      // Away, it cannot catch up: the time starts again. A link still connecting may be this board's own restart.
      if (link !== 'connecting' && !stretchOf(id)?.told) setStretch(id, null)
      return
    }
    if (theirs === null || now?.state === 'updating' || now?.state === 'restarting') return
    const pair = `${ours}>${theirs}`
    if (tried.get(id) === pair) return staysBehind(id)
    const ask = askOf(id)
    const wait = waitOf(id, !!ask)
    setWait(id, wait)
    if (wait) {
      if (logged.get(id) !== pair)
        o.log(`nodes: the update of ${id} to ${short(ours)} waits for ${updateWaitWords(wait)}`)
      logged.set(id, pair)
      return staysBehind(id)
    }
    const can = await o.canShip()
    // What began while git was asked holds it as well: looked at again at once.
    if (waitOf(id, !!ask)) {
      again.add(id)
      return
    }
    tried.set(id, pair)
    setAsk(id, null)
    if (!can) {
      fail(id, ours, 'no-checkout')
      return
    }
    await send(id, ours, ask ?? {})
  }

  const off = o.links.onChange(id => {
    void look(id).catch(err => o.log(`nodes: update of ${id}: ${err instanceof Error ? err.message : String(err)}`))
  })

  return {
    view: id => states.get(id) ?? null,
    waits: id => waiting.get(id) ?? null,
    updating(id) {
      const s = states.get(id)?.state
      return s === 'updating' || s === 'restarting'
    },
    async ship(id, ask = {}) {
      const now = states.get(id)
      if (pending.has(id) || now?.state === 'updating' || now?.state === 'restarting')
        return { ok: false, commit: now?.commit ?? '', error: 'busy' }
      if (revoked(id)) return { ok: false, error: 'revoked' }
      pending.add(id)
      try {
        const ours = await o.commit()
        if (!ours || !(await o.canShip())) return fail(id, ours, 'no-checkout')
        const theirs = commitOf(id)
        if (theirs === ours) {
          if (states.has(id)) set(id, null)
          return { ok: true, current: true, commit: ours }
        }
        const wait = waitOf(id, true)
        // Offline is said as before: what the device last said of its calls may be over.
        if (wait && !ask.force && o.links.link(id)?.state().state === 'online') {
          // Asked for, so it goes by itself after this, a pair that failed before too.
          tried.delete(id)
          setAsk(id, ask.by ? { by: ask.by } : {})
          setWait(id, wait)
          if (ask.by) o.log(`nodes: not updating ${id} to ${short(ours)} yet (${ask.by}): ${updateWaitWords(wait)}`)
          return { ok: false, commit: ours, error: wait.call ? 'busy-call' : 'busy-move' }
        }
        if (theirs !== null) tried.set(id, `${ours}>${theirs}`)
        setAsk(id, null)
        return await send(id, ours, ask)
      } finally {
        pending.delete(id)
      }
    },
    close() {
      closed = true
      off()
      for (const timer of backTimers.values()) clock.clearTimeout(timer)
      backTimers.clear()
    },
  }
}

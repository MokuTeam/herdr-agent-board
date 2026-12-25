// A session moved to another device (#616, `board move --device`, POST /api/move with `device`): the
// master carries it between the two boards, each doing its own half (core/move-device.ts). The
// source (this board, or a node through its door) checks the folder, puts the session to sleep and
// packs it; the target makes the folder from git and says which files it lacks; the files go one by
// one, by hash, straight from the source to the target; the target writes them and resumes the
// session; once its start is on its way (or done) the target puts the schedule entries in and the
// source finishes: its card marked moved and hidden, its entries removed, its pane closed. The
// threads on this board follow the session's new key (`<id>` here, `@<device>:<id>` on a node).
// Anything that fails before the target's start calls the move off at the source, which wakes the
// session again when it was awake: nothing is lost and the session stays where it was. The source is told
// by the move's id until it answers (#1523), also one whose pack did not come: it may be packing it all
// the same (#1482). A target that did not answer the commit may run the session: it is asked what came of
// it until it says, and only then the source gets its session back or is finished (#1529, settleOpen). So is
// one whose start has neither come up nor failed yet: a source is never finished for a start that failed (#1582).
// A move is on disk from before its pack to its end (adapters/open-moves.ts), so a restart of this board
// settles it too: nothing else frees the session at the source, where no reminder wakes it meanwhile.
//
// Between two nodes the master is the way between: the files pass through this process as streams.
//
// The source holds the pack in memory until it finishes, so neither board may restart meanwhile: a
// move with a device whose update is on its way is refused, and `moves` holds the updates of both
// while it runs (services/nodes/update.ts, #1454).
// The updates wait for a move, so none of its requests may hang for good: each to a node has a limit
// (MoveLimits), and one that runs into it is a node that did not answer.
// A node on a board without these routes answers 404 for them: it is said so, update it first.
import { randomUUID } from 'node:crypto'
import { isRecord } from '../../adapters/json-store.ts'
import { createOpenMoves, type OpenMove, type OpenMoves } from '../../adapters/open-moves.ts'
import { pace, pause } from '../../adapters/pacing.ts'
import {
  changesKey,
  isCarriedDuplicate,
  isMasterMoveEntry,
  LOCAL,
  type MovePack,
  masterEntriesToRekey,
  profileOn,
  rekeyMovedEntry,
} from '../../core/move-device.ts'
import { isDevice } from '../../core/node-key.ts'
import { type NodesConfig, nodeKey, parseNodeKey } from '../../core/nodes.ts'
import type { ScheduleEntry } from '../../core/schedule-rules.ts'
import type { Item } from '../../core/types.ts'
import type { WatchEntry } from '../../core/watches.ts'
import type { MoveIn, MoveInCheck, MoveInCommit, MoveInOutcome } from '../move-in.ts'
import type { FinishResult, MoveOut, PackResult } from '../move-out.ts'
import { sessionsFor } from '../sleep.ts'
import { BLOB_BYTES_PER_MS } from './bundle-sync.ts'
import type { Link } from './link.ts'

/** How it went for one target, as `board move` and the card's menu read it. */
/** What a move would take, shown before it (`--dry-run`, the card's Device): nothing put to sleep or copied. */
export interface MovePlan {
  /** The folder it would run in there. */
  cwd: string
  address: string
  branch: string
  /** The uncommitted files that would go with it, by their path in the checkout. */
  changes: { path: string; size: number }[]
  deleted: string[]
  /** The session's own files (transcript, side folder, history) and their bytes. */
  files: number
  bytes: number
  /** Schedule entries and probe watches that would move with the session. */
  entries: number
  watches: number
  /** The changes as one key (core/move-device.ts changesKey): a move given it goes only with these same changes. */
  changesKey: string
}

export interface DeviceMoveOutcome {
  target: string
  result: 'moved' | 'refused' | 'plan'
  plan?: MovePlan
  why?: string
  /** The session's key before and after, as this board names it. */
  key?: string
  newKey?: string
  name?: string
  pane?: string | null
  from?: string
  to?: string
  notes?: string[]
}

/** One board's half of a move, the same whether it is this one or a node. */
export interface MoveSide {
  readonly id: string
  /** `move`: this move's id. `lost`: no answer came, and how far the pack got there is not known (#1482). */
  pack(key: string, from: string, dryRun?: boolean, move?: string, to?: string): Promise<PackResult & { lost?: true }>
  /** The file `n` of the pack, of `size` bytes. */
  file(
    session: string,
    n: number,
    size: number,
  ): Promise<{ ok: true; body: ReadableStream<Uint8Array> } | { ok: false; why: string }>
  /** Whether it woke the session again; null: no answer. */
  abort(session: string): Promise<boolean | null>
  /**
   * The same by the move's id. `waits`: nothing holds the session there, but it is not awake again yet;
   * `older`: a board that knows no id.
   */
  callOff(move: string): Promise<'done' | 'waits' | 'older' | 'unanswered'>
  /** Its card told that `to` has not said whether the session runs there (#1529); false: no answer. */
  hold(session: string, move: string, to: string): Promise<boolean>
  /** `lost`: no answer came, so it is asked again. */
  finish(session: string, to: string, pack: MovePack): Promise<FinishResult & { lost?: true }>
  check(pack: MovePack): Promise<MoveInCheck>
  put(sha: string, body: ReadableStream<Uint8Array>, size: number): Promise<{ ok: true } | { ok: false; why: string }>
  /** `lost`: no answer came, and whether the session runs there is not known (#1529). */
  commit(pack: MovePack, move: string): Promise<MoveInCommit & { lost?: true }>
  /** What came of that commit. */
  outcome(move: string, session: string): Promise<MoveInOutcome>
  /** `cancelled`: entries it may have by now that were cancelled at the source (#1582). */
  settle(
    pack: MovePack,
    move: string,
    cancelled?: readonly string[],
  ): Promise<{ ok: true; entries: number } | { ok: false; why: string }>
  launchState(id: string): Promise<string | null>
}

/** Master-held schedule and watch storage operations used to re-key entries across device moves. */
export interface MasterScheduleOps {
  listEntries(): ScheduleEntry[]
  updateEntry(
    id: string,
    change: (entry: ScheduleEntry) => ScheduleEntry | null | undefined,
  ): ScheduleEntry | null | undefined
  removeEntry(id: string): ScheduleEntry | null
  listWatches(): WatchEntry[]
  rekeyWatch(id: string, oldKey: string, newKey: string, opts?: { name?: string; cwd?: string }): WatchEntry | undefined
}

export interface DeviceMoveOptions {
  nodes: () => NodesConfig | null
  link: (id: string) => Pick<Link, 'fetch' | 'state'> | null
  /** This board's own halves. */
  out: MoveOut
  in: MoveIn
  /** This board's sessions and every node's (prefixed keys), as the page has them. */
  items: () => Item[]
  /** The threads of this board follow a session's new key (adapters/work-thread-store.ts rekeySession). */
  rekeyThreads: (from: string, to: string) => void
  /** Master-held schedule entries and probe watches for this session, re-keyed on move. */
  masterSchedule?: MasterScheduleOps
  log: (text: string) => void
  /** An update of this device is on its way (`local`: this board's own): its board restarts at the end of it. */
  updating?: (id: string) => boolean
  /** The moves that run now, each by its two devices, and the call-offs not answered yet, by their source alone: added and taken out here. */
  moves?: Set<readonly string[]>
  /** The moves whose end is not known yet (#1529); without it they are kept in memory for this call's moves only. */
  open?: OpenMoves
  /** How long the move itself waits for the target's start (2 minutes): one that takes longer is asked for later. */
  startWaitMs?: number
  /** How long a node's answers are waited for (LIMITS). */
  limits?: MoveLimits
}

/** How long a node may take to answer a move's request, in ms. */
export interface MoveLimits {
  /** One that asks or ends something. A file's has this and its size's share (BLOB_BYTES_PER_MS). */
  askMs: number
  /** One that works first: the session put to sleep and hashed, the folder made with git. */
  workMs: number
}
/**
 * The work: above what git may take there for one commit (adapters/node-repo.ts: a clone 10 minutes, a
 * fetch, a worktree and a fast-forward 5 each), and as long as `board move` waits.
 */
const LIMITS: MoveLimits = { askMs: 2 * 60_000, workMs: 30 * 60_000 }

/** The wait between two looks at a move whose end is not known (#1529): for as long as it takes. */
const SETTLE_EVERY_MS = 15_000
/** How long a call-off holds the updates of both boards (#1482): as long as its source keeps a pack. */
const CALL_OFF_HOLDS_MS = 60 * 60_000
/** The tries by the session on an older board, 5 minutes: a pack still being made there is only found once it is. */
const OLDER_TRIES = 20
/**
 * The tries to have it woken again at a source that has let go of it: each may open a tab there, so the
 * wait doubles each time, an hour in all.
 */
const WAKE_TRIES = 8

/** A launch's state that could not be asked: the wait goes on. */
const UNKNOWN = 'unknown'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** This board's own halves as a side. */
export function localSide(o: Pick<DeviceMoveOptions, 'out' | 'in'>): MoveSide {
  return {
    id: LOCAL,
    pack: (key, from, dryRun, move, to) => o.out.pack(key, from, dryRun, move, to),
    async file(session, n) {
      const abs = o.out.file(session, n)
      if (!abs) return { ok: false, why: 'the file is no longer offered' }
      return { ok: true, body: Bun.file(abs).stream() }
    },
    abort: async session => (await o.out.abort(session)).woken,
    async callOff(move) {
      const r = await o.out.callOff(move)
      return r.ok ? 'done' : r.lost ? 'unanswered' : 'waits'
    },
    hold: async (session, move, to) => (await o.out.hold(session, move, to)).ok,
    finish: (session, to, pack) => o.out.finish(session, to, pack),
    check: pack => o.in.check(pack),
    put: (sha, body) => o.in.put(sha, body),
    commit: (pack, move) => o.in.commit(pack, move),
    outcome: (move, session) => o.in.outcome(move, session),
    settle: async (pack, move, cancelled) => {
      const r = o.in.settle(pack, move, cancelled)
      return r.ok ? r : { ok: false, why: r.why }
    },
    launchState: async id => o.in.launchState(id),
  }
}

/** A node's halves through its door (server/routes/node.ts `/api/node/move/...`). */
export function nodeSide(id: string, link: Pick<Link, 'fetch'>, { askMs, workMs } = LIMITS): MoveSide {
  const older = `${id} runs a board without device moves: update it first`
  /** A file's limit, its body included: a big one on a slow line has the time it needs. */
  const forFile = (size: number): AbortSignal => AbortSignal.timeout(askMs + Math.ceil(size / BLOB_BYTES_PER_MS))
  async function call(path: string, body: unknown, ms = askMs): Promise<Record<string, unknown>> {
    let res: Response
    try {
      res = await link.fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ms),
        // Bun's own limit, 5 minutes without a byte, would end the node's work before `ms` does.
        timeout: false,
      } as RequestInit)
    } catch (err) {
      return { ok: false, why: `${id} did not answer (${messageOf(err)})`, error: 'offline', lost: true }
    }
    if (res.status === 404) {
      await res.body?.cancel()
      return { ok: false, why: older, error: 'older' }
    }
    if (res.status === 503) {
      await res.body?.cancel()
      return { ok: false, why: `${id} is not reachable now`, error: 'offline' }
    }
    const got: unknown = await res.json().catch(() => null)
    // One that failed in the middle (500) did not say how far it came either.
    return isRecord(got) && res.status < 500 ? got : { ok: false, why: `${id} answered ${res.status}`, lost: true }
  }
  const unanswered = (r: Record<string, unknown>): boolean => r.lost === true || r.error === 'offline'
  const why = (r: Record<string, unknown>): string => (typeof r.why === 'string' && r.why) || 'it failed there'
  const enc = encodeURIComponent
  return {
    id,
    async pack(key, from, dryRun, move, to) {
      const asked = { key, from, ...(dryRun && { dryRun: true }), ...(move && { move }), ...(to && { to }) }
      const r = await call('/api/node/move/out', asked, workMs)
      return r.ok === true && isRecord(r.pack) && typeof r.key === 'string'
        ? { ok: true, pack: r.pack as unknown as MovePack, key: r.key, wasAwake: r.wasAwake === true }
        : {
            ok: false,
            why: why(r),
            ...(typeof r.kind === 'string' && { kind: r.kind as never }),
            ...(r.lost === true && { lost: true }),
          }
    },
    async file(session, n, size) {
      let res: Response
      try {
        res = await link.fetch(`/api/node/move/out/${enc(session)}/file/${n}`, {
          method: 'GET',
          signal: forFile(size),
        })
      } catch (err) {
        return { ok: false, why: `${id} did not answer (${messageOf(err)})` }
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel()
        return { ok: false, why: res.status === 404 ? 'the file is no longer offered' : `${id} answered ${res.status}` }
      }
      return { ok: true, body: res.body }
    },
    async abort(session) {
      const r = await call(`/api/node/move/out/${enc(session)}/abort`, {})
      return unanswered(r) ? null : r.woken === true
    },
    async callOff(move) {
      const r = await call('/api/node/move/out/abort', { move })
      return r.ok === true ? 'done' : r.error === 'older' ? 'older' : unanswered(r) ? 'unanswered' : 'waits'
    },
    async hold(session, move, to) {
      // A board before #1529 cannot say it on the card: the session sleeps there all the same.
      return !unanswered(await call(`/api/node/move/out/${enc(session)}/hold`, { move, to }))
    },
    async finish(session, to, pack) {
      const path = `/api/node/move/out/${enc(session)}/finish`
      let r = await call(path, { to })
      // It restarted since it made the pack: it goes by the one it is given.
      if (r.gone === true) r = await call(path, { to, pack })
      return r.ok === true
        ? {
            ok: true,
            notes: Array.isArray(r.notes) ? r.notes.map(String) : [],
            ...(Array.isArray(r.cancelled) && { cancelled: r.cancelled.map(String) }),
          }
        : { ok: false, why: why(r), ...(unanswered(r) && { lost: true }), ...(r.up === true && { up: true }) }
    },
    async check(pack) {
      const r = await call('/api/node/move/in/check', { pack }, workMs)
      return r.ok === true && typeof r.cwd === 'string' && Array.isArray(r.missing)
        ? {
            ok: true,
            cwd: r.cwd,
            missing: r.missing.map(String),
            ...(r.ids === true && { ids: true }),
            ...(r.once === true && { once: true }),
            ...(r.ends === true && { ends: true }),
          }
        : { ok: false, error: 'repo', why: why(r) }
    },
    async put(sha, body, size) {
      let res: Response
      try {
        res = await link.fetch(`/api/node/move/in/blob/${sha}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body,
          signal: forFile(size),
          // A stream as the body: Bun sends it as it comes.
          duplex: 'half',
        } as RequestInit)
      } catch (err) {
        return { ok: false, why: `${id} did not answer (${messageOf(err)})` }
      }
      const r: unknown = await res.json().catch(() => null)
      return isRecord(r) && r.ok === true
        ? { ok: true }
        : { ok: false, why: isRecord(r) ? why(r) : `${id} answered ${res.status}` }
    },
    async commit(pack, move) {
      const r = await call('/api/node/move/in/commit', { pack, move }, workMs)
      return r.ok === true && typeof r.launch === 'string'
        ? {
            ok: true,
            cwd: String(r.cwd ?? ''),
            launch: r.launch,
            notes: Array.isArray(r.notes) ? r.notes.map(String) : [],
          }
        : { ok: false, error: 'launch', why: why(r), ...(r.lost === true && { lost: true }) }
    },
    async outcome(move, session) {
      const r = await call('/api/node/move/in/outcome', { move, session })
      if (r.ok !== true || typeof r.started !== 'boolean') return { ok: false, why: why(r) }
      if (!r.started) return { ok: true, started: false, why: why(r) }
      const notes = Array.isArray(r.notes) ? r.notes.map(String) : []
      return { ok: true, started: true, cwd: String(r.cwd ?? ''), launch: String(r.launch ?? ''), notes }
    },
    async settle(pack, move, cancelled) {
      const r = await call('/api/node/move/in/settle', { pack, move, ...(cancelled?.length && { cancelled }) })
      return r.ok === true ? { ok: true, entries: Number(r.entries) || 0 } : { ok: false, why: why(r) }
    },
    async launchState(launch) {
      // Only the node's own answer says its launch is gone (null); no answer is not knowing.
      try {
        const res = await link.fetch(`/api/node/move/in/launch/${enc(launch)}`, {
          method: 'GET',
          signal: AbortSignal.timeout(askMs),
        })
        const r: unknown = res.ok ? await res.json().catch(() => undefined) : await res.body?.cancel()
        if (isRecord(r) && (typeof r.state === 'string' || r.state === null)) return r.state as string | null
      } catch {}
      return UNKNOWN
    },
  }
}

/**
 * Move the sessions `targets` name to `device` (`local`: this computer), one after the other.
 * One outcome per target, in their order.
 */
export async function moveToDevice(
  options: DeviceMoveOptions,
  targets: readonly string[],
  device: string,
  { dryRun = false, expect }: { dryRun?: boolean; expect?: string } = {},
): Promise<DeviceMoveOutcome[]> {
  const o = { ...options, open: options.open ?? createOpenMoves() }
  const cfg = o.nodes()
  const asked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
  const refuseAll = (why: string): DeviceMoveOutcome[] => asked.map(target => ({ target, result: 'refused', why }))
  if (!cfg) return refuseAll('a move to another device is made from the master: this board has no devices')
  const labelOf = (id: string): string => {
    const raw = cfg.devices[id]?.title?.trim() ?? ''
    const title = raw && raw.toLowerCase() !== LOCAL ? raw : ''
    if (id === LOCAL) return title || cfg.id
    return title || id
  }
  const sideOf = (id: string): MoveSide | string => {
    if (id === LOCAL) return localSide(o)
    const dev = cfg.devices[id]
    if (!isDevice(id) || !dev?.link) return `no device ${id} (\`board nodes\` lists them)`
    if (dev.revoked) return `${labelOf(id)} is revoked`
    const link = o.link(id)
    if (link?.state().state !== 'online') return `${labelOf(id)} is not reachable now`
    return nodeSide(id, link, o.limits)
  }
  const target = sideOf(device)
  if (typeof target === 'string') return refuseAll(target)
  const items = o.items()
  const out: DeviceMoveOutcome[] = []
  const seen = new Set<string>()
  for (const t of asked) {
    const fits = sessionsFor(items, t)
    const item = fits[0]
    if (!item) {
      out.push({ target: t, result: 'refused', why: 'no such session on the board' })
      continue
    }
    if (fits.length > 1) {
      out.push({
        target: t,
        result: 'refused',
        why: `fits several sessions (${fits.map(i => i.name).join(', ')}): give its key`,
      })
      continue
    }
    if (seen.has(item.key)) continue
    seen.add(item.key)
    const at = parseNodeKey(item.key)
    const from = at?.device ?? LOCAL
    const who = { key: item.key, name: item.name, pane: item.pane, from, to: device }
    if (from === device) {
      out.push({
        target: t,
        result: 'refused',
        why: `it is on ${labelOf(device)} already`,
        ...who,
      })
      continue
    }
    const source = sideOf(from)
    if (typeof source === 'string') {
      out.push({ target: t, result: 'refused', why: source, ...who })
      continue
    }
    // This board carries the move, between two nodes too.
    const updating = [LOCAL, from, device].find(id => o.updating?.(id))
    if (updating) {
      const why = `${labelOf(updating)} is being updated: try again in a minute`
      out.push({ target: t, result: 'refused', why, ...who })
      continue
    }
    // One whose end is not known: it may run on either. Awake where it left from, its owner settled that.
    const left = o.open.all().find(r => r.session === item.session)
    if (left && !(from === left.source && (left.state === 'asked' || left.state === 'off') && !item.sleeping)) {
      const why = `its move to ${labelOf(left.target)} is not settled yet: try again once both devices have answered`
      out.push({ target: t, result: 'refused', why, ...who })
      continue
    }
    const pair = [from, device]
    if (!dryRun) o.moves?.add(pair)
    const r = await (dryRun ? planOne : moveOne)(o, cfg, source, target, at?.key ?? item.key, expect)
      .catch((err: unknown): DeviceMoveOutcome => ({ target: t, result: 'refused', why: messageOf(err) }))
      .finally(() => o.moves?.delete(pair))
    out.push({ ...r, target: t, ...who, ...(r.newKey && { newKey: r.newKey }) })
  }
  return out
}

/** What moving it would take, asked of both sides without sleeping or copying anything. */
async function planOne(
  o: DeviceMoveOptions,
  cfg: NodesConfig,
  source: MoveSide,
  target: MoveSide,
  key: string,
  _expect?: string,
): Promise<DeviceMoveOutcome> {
  const packed = await source.pack(key, nameOf(cfg, source.id), true)
  if (!packed.ok) return { target: key, result: 'refused', why: packed.why }
  const pack = { ...packed.pack, profile: profileOn(cfg.devices, source.id, target.id, packed.pack.profile) }
  const checked = await target.check(pack)
  if (!checked.ok) return { target: key, result: 'refused', why: checked.why }
  const oldKey = source.id === LOCAL ? pack.session : nodeKey(source.id, pack.session)
  const masterEntries = o.masterSchedule
    ? masterEntriesToRekey(o.masterSchedule.listEntries(), oldKey, pack.entries, source.id === LOCAL).length
    : 0
  const masterWatches = o.masterSchedule ? o.masterSchedule.listWatches().filter(w => w.key === oldKey).length : 0
  const own = pack.files.filter(f => f.kind !== 'change')
  return {
    target: key,
    result: 'plan',
    plan: {
      cwd: checked.cwd,
      address: pack.folder.address,
      branch: pack.folder.branch,
      changes: pack.files.filter(f => f.kind === 'change').map(f => ({ path: f.path, size: f.size })),
      deleted: pack.folder.deleted,
      files: own.length,
      bytes: own.reduce((s, f) => s + f.size, 0),
      entries: pack.entries.length + masterEntries,
      watches: masterWatches,
      changesKey: changesKey(pack),
    },
  }
}

type Settling = DeviceMoveOptions & { open: OpenMoves }

async function moveOne(
  o: Settling,
  cfg: NodesConfig,
  source: MoveSide,
  target: MoveSide,
  key: string,
  expect?: string,
): Promise<DeviceMoveOutcome> {
  const fail = (why: string): DeviceMoveOutcome => ({ target: key, result: 'refused', why })
  const move = randomUUID()
  // Off until the target is asked to start it. Written down before the source is asked for the pack:
  // whatever becomes of that answer or of this board, the session is freed there again.
  const rec: OpenMove = {
    v: 1,
    move,
    source: source.id,
    target: target.id,
    session: key,
    pack: null,
    state: 'off',
  }
  o.open.save(rec)
  try {
    const packed = await source.pack(key, nameOf(cfg, source.id), false, move, nameOf(cfg, target.id))
    if (!packed.ok) {
      if (!packed.lost) {
        o.open.drop(move)
        return fail(packed.why)
      }
      keep(o, rec, { why: packed.why })
      settleLater(o, rec, true)
      return fail(`${packed.why}: the move is called off there as soon as it can be reached`)
    }
    const session = packed.pack.session
    // An earlier one its owner settled by waking it there (moveToDevice let no other through).
    for (const r of o.open.all()) if (r.session === session && r.move !== move) o.open.drop(r.move)
    const pack = { ...packed.pack, profile: profileOn(cfg.devices, source.id, target.id, packed.pack.profile) }
    keep(o, rec, { session, pack })
    // Moved with the changes the owner saw listed, or not at all.
    if (expect !== undefined && changesKey(packed.pack) !== expect)
      return await callOff(o, rec, 'its uncommitted changes are not the ones listed any more: look again')
    return await carry(o, source, target, rec, pack)
  } catch (err) {
    // Whatever throws before the target's start was asked for calls the move off at the source.
    if (rec.state === 'off') return callOff(o, rec, messageOf(err))
    settleLater(o, rec)
    throw err
  }
}

/** The move is off: its source gets the session back, now or as soon as it answers (#1523). */
async function callOff(o: Settling, rec: OpenMove, why: string): Promise<DeviceMoveOutcome> {
  keep(o, rec, { state: 'off', why })
  const over = await settleOpen(o, rec, true).catch(() => null)
  settleLater(o, rec)
  const later = `${why}: the move is called off on ${rec.source} as soon as it can be reached`
  return over ?? { target: rec.session, result: 'refused', why: later }
}

async function carry(
  o: Settling,
  source: MoveSide,
  target: MoveSide,
  rec: OpenMove,
  pack: MovePack,
): Promise<DeviceMoveOutcome> {
  const { move, session } = rec
  const checked = await target.check(pack)
  if (!checked.ok) return callOff(o, rec, checked.why)
  for (const sha of checked.missing) {
    const n = pack.files.findIndex(f => f.sha256 === sha)
    const size = pack.files[n]?.size
    if (size === undefined) continue
    const got = await source.file(session, n, size)
    if (!got.ok) return callOff(o, rec, `a file did not come from ${source.id}: ${got.why}`)
    const put = await target.put(sha, got.body, size)
    if (!put.ok) return callOff(o, rec, `a file did not go to ${target.id}: ${put.why}`)
  }
  // Written down first: from here on the session may run there, whatever becomes of this board.
  const asked: Partial<OpenMove> = {
    state: 'asked',
    ...(!checked.ids && { byCard: true }),
    ...(checked.once && { once: true }),
    ...(checked.ends && { ends: true }),
  }
  o.open.save({ ...rec, ...asked })
  Object.assign(rec, asked)
  const committed = await target
    .commit(pack, move)
    .catch(
      (err: unknown): Awaited<ReturnType<MoveSide['commit']>> => ({ ok: false, error: 'launch', why: messageOf(err) }),
    )
  if (!committed.ok && !committed.lost) return callOff(o, rec, committed.why)
  if (committed.ok) keep(o, rec, { there: { cwd: committed.cwd, launch: committed.launch } })
  // It may run there: the target says so before anything is done at the source (#1529), and a start on its
  // way there has still to come up (#1582).
  const now = await settleOpen(o, rec, true, committed.ok ? committed.notes : []).catch((err: unknown) => {
    o.log(`move: ${pack.name || session}: ${messageOf(err)}`)
    return null
  })
  settleLater(o, rec)
  if (now) return now
  const what = committed.ok ? `its start on ${target.id} has not come up yet` : committed.why
  const why =
    rec.why !== undefined
      ? `${committed.ok ? rec.why : `${what}; it did not start there`}, and is called off on ${source.id} as soon as that can be reached`
      : `${what}: it may run there, so it stays asleep on ${source.id} until ${target.id} says. Wake it on ${source.id} only if it does not run on ${target.id}`
  return { target: session, result: 'refused', why }
}

const labelIn = (rec: OpenMove): string => rec.pack?.name || rec.session

/** What is known of an open move now, on disk too: a restart goes on from there. One dropped meanwhile stays so. */
function keep(o: Settling, rec: OpenMove, change: Partial<OpenMove>): void {
  if (!o.open.has(rec.move)) return
  Object.assign(rec, change)
  try {
    o.open.save(rec)
  } catch (err) {
    o.log(`move: ${labelIn(rec)} could not be written down: ${messageOf(err)}`)
  }
}

/**
 * Whether the target is still to take the session's schedule entries (#1541). They are in the pack this
 * board keeps, so the source is finished without waiting for that, and nothing goes off or changes there.
 */
const owed = (rec: OpenMove): boolean => !!rec.once && !rec.settled && !!rec.pack?.entries.length

/**
 * What the source's answer to the finish leaves to do; null when none came. A node whose owner has the
 * session up there keeps its schedule entries too: they do not go to the target as well.
 */
function afterFinish(rec: OpenMove, r: Awaited<ReturnType<MoveSide['finish']>>): Partial<OpenMove> | null {
  if (!r.ok) return r.lost ? null : { finished: true, ...(r.up && rec.source !== LOCAL && { settled: true }) }
  if (!r.cancelled?.length) return { finished: true }
  // A target that has taken them already is asked once more, to take these out again.
  return { finished: true, cancelled: r.cancelled, ...(rec.settled && { settled: false }) }
}

/** The pack as the target is given its schedule: without the entries cancelled at the source meanwhile (#1582). */
const toSettle = (rec: OpenMove, pack: MovePack): MovePack => ({
  ...pack,
  entries: pack.entries.filter(e => !rec.cancelled?.includes(e.id)),
})

/**
 * The session runs on the target: its schedule goes in there, the source is finished and this board's own
 * records follow it. A source that does not answer leaves the move open: until it does, the session could be
 * woken there beside the moved one. So does a target that has not taken the schedule (#1541).
 */
async function land(
  o: Settling,
  cfg: NodesConfig,
  source: MoveSide | null,
  target: MoveSide,
  rec: OpenMove,
  pack: MovePack,
  said: readonly string[],
): Promise<DeviceMoveOutcome> {
  const { session } = rec
  const cwd = rec.there?.cwd ?? ''
  // What fails is a note, and the source is finished all the same.
  const notes = [...said]
  const oldKey = rec.source === LOCAL ? session : nodeKey(rec.source, session)
  const newKey = target.id === LOCAL ? session : nodeKey(target.id, session)
  let rekeyedEntries = 0
  let rekeyedWatches = 0
  let rekeyError = ''
  let packForSettle = pack
  if (o.masterSchedule && target.id === LOCAL) {
    try {
      const r = rekeyMasterSchedule(o.masterSchedule, oldKey, newKey, {
        name: pack.name,
        cwd,
        carried: pack.entries,
        sameBoardSource: false,
        targetIsLocal: true,
      })
      rekeyedEntries = r.entries
      rekeyedWatches = r.watches
      if (r.dedupedPackIds.size) {
        packForSettle = { ...pack, entries: pack.entries.filter(e => !r.dedupedPackIds.has(e.id)) }
      }
    } catch (err) {
      rekeyError = messageOf(err)
    }
  }
  // First, as nothing there is to go off or change any more; and it says whether its owner has it up there.
  const finished = await finishSource(cfg, source, rec, pack)
  keep(o, rec, { ...afterFinish(rec, finished) })
  const settled = rec.settled
    ? { ok: true as const, entries: 0 }
    : await target
        .settle(toSettle(rec, packForSettle), rec.move, rec.cancelled)
        .catch((err: unknown) => ({ ok: false as const, why: messageOf(err) }))
  if (settled.ok) keep(o, rec, { settled: true })
  const waits = owed(rec)
  if (o.masterSchedule && target.id !== LOCAL) {
    try {
      const r = rekeyMasterSchedule(o.masterSchedule, oldKey, newKey, {
        name: pack.name,
        carried: settled.ok || waits ? pack.entries : [],
        sameBoardSource: rec.source === LOCAL,
        targetIsLocal: false,
      })
      rekeyedEntries = r.entries
      rekeyedWatches = r.watches
    } catch (err) {
      rekeyError = messageOf(err)
    }
  }
  if (!settled.ok && waits)
    notes.push(`its schedule entries have not arrived on ${target.id} yet (${settled.why}): asked for until they have`)
  else if (!settled.ok && pack.entries.length)
    notes.push(`its schedule entries may not have arrived on ${target.id} (${settled.why})`)
  const movedEntries = (settled.ok ? settled.entries : 0) + rekeyedEntries
  if (movedEntries) notes.push(`${movedEntries} schedule entr${movedEntries === 1 ? 'y' : 'ies'} moved`)
  if (rekeyedWatches) notes.push(`${rekeyedWatches} watch${rekeyedWatches === 1 ? '' : 'es'} moved`)
  if (rekeyError) notes.push(`its master schedule entries did not follow (${rekeyError})`)
  if (finished.ok) notes.push(...finished.notes)
  else
    notes.push(
      `the old card stays on ${rec.source} (${finished.why})${finished.lost ? ' until it answers: do not wake it there' : ''}`,
    )
  try {
    o.rekeyThreads(oldKey, newKey)
  } catch (err) {
    notes.push(`its threads did not follow (${messageOf(err)})`)
  }
  notes.push(`runs in ${cwd}`)
  if (rec.finished && !waits) o.open.drop(rec.move)
  else keep(o, rec, { state: 'finish' })
  o.log(
    `move: ${labelIn(rec)} moved from ${rec.source} to ${target.id}${waits ? ', its schedule entries not yet' : ''}`,
  )
  return { target: session, result: 'moved', newKey, notes }
}

/** A device as the other one knows it: this board by its own id. */
const nameOf = (cfg: NodesConfig, id: string): string => (id === LOCAL ? cfg.id : id)

/** The source told that the session runs on the target; `lost` when it did not hear that. */
async function finishSource(
  cfg: NodesConfig,
  source: MoveSide | null,
  rec: OpenMove,
  pack: MovePack,
): Promise<Awaited<ReturnType<MoveSide['finish']>>> {
  if (!source) return { ok: false, why: `${rec.source} is not reachable now`, lost: true }
  return source
    .finish(rec.session, nameOf(cfg, rec.target), pack)
    .catch((err: unknown) => ({ ok: false as const, why: messageOf(err) }))
}

/**
 * One look at a move whose end is not known (#1529): the target is asked what came of its commit, and by
 * what it says the source is finished or gets its session back; a source that does not answer is asked
 * again. `own`: asked by the move itself, still on its way, which waits for the start there; `said`: the
 * target's notes so far. Null: still open.
 */
async function settleOpen(
  o: Settling,
  rec: OpenMove,
  own = false,
  said: readonly string[] = [],
): Promise<DeviceMoveOutcome | null> {
  const cfg = o.nodes()
  if (!cfg) return null
  const side = (id: string): MoveSide | null => {
    if (id === LOCAL) return localSide(o)
    const link = o.link(id)
    return link?.state().state === 'online' ? nodeSide(id, link, o.limits) : null
  }
  const source = side(rec.source)
  const target = side(rec.target)
  const { session, pack } = rec
  const name = labelIn(rec)
  const gone = (id: string): boolean => id !== LOCAL && (!cfg.devices[id]?.link || !!cfg.devices[id]?.revoked)
  // Written down before #1582: it runs there only once its start has come up.
  if (rec.state === 'runs' && rec.there?.launch) rec.state = 'asked'
  // The side whose word is missing is no device of this board any more: nobody will give it.
  const awaited = rec.state === 'off' ? rec.source : rec.target
  if (rec.state !== 'finish' && gone(awaited)) {
    const why = `${awaited} is not a device of this board any more, so how its move from ${rec.source} to ${rec.target} ended is not known: look on both, and let it run on one`
    o.log(`move: ${name}: ${why}`)
    if (rec.state === 'asked') await tell(o, cfg, rec, source)
    o.open.drop(rec.move)
    return { target: session, result: 'refused', why }
  }
  // First of all the source's card says so: the answer below may be long in coming.
  if (rec.state === 'asked' && !rec.there) await tell(o, cfg, rec, source)
  if (rec.state === 'asked' && rec.byCard && !rec.there) {
    // Without the session up there it may still have started: then its owner says so, on the source's card.
    const up = o.items().find(i => i.key === nodeKey(rec.target, session) && !i.sleeping && !i.launchOnly)
    if (up) keep(o, rec, { state: 'runs', there: { cwd: up.cwd ?? '', launch: '' } })
  } else if (rec.state === 'asked' && target) {
    if (!rec.there) {
      const r = await target.outcome(rec.move, session)
      // Dropped while it was asked: its owner has settled it and moves the session again.
      if (!o.open.has(rec.move)) return null
      if (r.ok && r.started) {
        said = r.notes
        keep(o, rec, { there: { cwd: r.cwd, launch: r.launch } })
      } else if (r.ok)
        keep(o, rec, { state: 'off', why: `it did not start on ${rec.target}, and stays on ${rec.source}` })
    }
    if (rec.there) {
      const start = await waitStart(target, rec, rec.there.launch, own || !rec.ends ? (o.startWaitMs ?? 120_000) : 0)
      if (!o.open.has(rec.move)) return null
      if (start === 'failed')
        keep(o, rec, { state: 'off', why: `its resume on ${rec.target} failed: its card there says why` })
      else if (start === 'done' || (!rec.ends && start !== UNKNOWN)) {
        // A board before #1582 says no more than this: taken for one that comes up, as before.
        if (start !== 'done')
          said = [...said, start === null ? 'its start there is no longer shown' : `its start there is ${start}`]
        keep(o, rec, { state: 'runs', there: { ...rec.there, launch: '' } })
      }
    }
  }
  if (rec.state === 'asked') await tell(o, cfg, rec, source)
  // It runs there, so its source is finished also while the target is away (#1541). Not for one that is asked
  // for the schedule only once: that has to be there for it.
  const away = rec.state === 'runs' && rec.once && !target ? o.link(rec.target) : null
  const there = target ?? (away && nodeSide(rec.target, away, o.limits))
  if (rec.state === 'runs' && there && pack) {
    // Neither board restarts itself for an update meanwhile, as in any move: its own holds them already.
    const pair = [rec.source, rec.target]
    if (!own) o.moves?.add(pair)
    try {
      return await land(o, cfg, source, there, rec, pack, said)
    } finally {
      o.moves?.delete(pair)
    }
  }
  if (rec.state === 'finish' && pack) {
    // The source is to be finished, the target to take the schedule: each asked until it has, either first.
    if (!rec.finished && gone(rec.source)) {
      o.log(`move: ${name}: ${rec.source} is not a device of this board any more: its old card there stays as it is`)
      keep(o, rec, { finished: true })
    } else if (!rec.finished) {
      const r = await finishSource(cfg, source, rec, pack)
      const done = afterFinish(rec, r)
      if (done) {
        o.log(
          `move: ${name}: ${r.ok ? `its old card on ${rec.source} is gone` : `its old card stays on ${rec.source}: ${r.why}`}`,
        )
        keep(o, rec, done)
      }
    }
    const left = toSettle(rec, pack)
    // Asked once more only to take out what was cancelled: that they arrived has been said.
    const news = rec.settled === undefined && left.entries.length > 0
    const count = `${left.entries.length} schedule entr${left.entries.length === 1 ? 'y' : 'ies'}`
    if (owed(rec) && gone(rec.target)) {
      if (news)
        o.log(
          `move: ${name}: its ${count} did not arrive on ${rec.target}, which is not a device of this board any more`,
        )
      keep(o, rec, { settled: true })
    } else if (owed(rec) && target) {
      const r = await target.settle(left, rec.move, rec.cancelled)
      if (r.ok) {
        const late = left.entries.filter(e => e.next <= Date.now()).length
        if (news) o.log(`move: ${name}: its ${count} arrived on ${rec.target}${late ? `, ${late} late` : ''}`)
        keep(o, rec, { settled: true })
      }
    }
    if (!rec.finished || owed(rec)) return null
    o.open.drop(rec.move)
    return { target: session, result: 'moved', newKey: rec.target === LOCAL ? session : nodeKey(rec.target, session) }
  }
  if (rec.state === 'off') {
    const r = source ? await source.callOff(rec.move) : 'unanswered'
    if (r === 'unanswered') return null
    let gaveUp = false
    if (r === 'waits') {
      keep(o, rec, { wakes: (rec.wakes ?? 0) + 1 })
      if ((rec.wakes ?? 0) < WAKE_TRIES) return null
      gaveUp = true
    }
    if (r === 'older') {
      // Only by its session there: not while this board moves something else from it, whose pack it could be.
      if (!own && [...(o.moves ?? [])].some(([from, to]) => from === rec.source && to !== undefined)) return null
      const woken = await source?.abort(session)
      if (woken !== true && woken !== false) return null
      // A pack still being made there is only found once it is.
      if (!woken && !pack) {
        keep(o, rec, { tries: (rec.tries ?? 0) + 1 })
        if ((rec.tries ?? 0) < OLDER_TRIES) return null
        gaveUp = true
      }
    }
    const why =
      (rec.why ?? 'this board stopped before it was started there') +
      (gaveUp ? '; it could not be woken again there: if it sleeps, wake it by hand' : '')
    o.log(`move: ${name} stays on ${rec.source}: ${why}`)
    o.open.drop(rec.move)
    return { target: session, result: 'refused', why }
  }
  return null
}

/** The source's card says that the target has not answered, and what to do; once. */
async function tell(o: Settling, cfg: NodesConfig, rec: OpenMove, source: MoveSide | null): Promise<void> {
  if (rec.told || !source) return
  if (await source.hold(rec.session, rec.move, nameOf(cfg, rec.target)).catch(() => false)) keep(o, rec, { told: true })
}

/**
 * Looks at an open move again until it is settled; `now`: the first look at once. One that is off holds the
 * updates of both boards for an hour: a source before #1529 may lose with a restart what it has of the move.
 */
function settleLater(o: Settling, rec: OpenMove, now = false): void {
  const { open } = o
  if (!open.has(rec.move) || open.settling.has(rec.move)) return
  open.settling.add(rec.move)
  const held = rec.state === 'off' ? [rec.source] : null
  if (held) o.moves?.add(held)
  const until = Date.now() + CALL_OFF_HOLDS_MS * pace()
  void (async () => {
    let said = ''
    for (let wait = !now; ; wait = true) {
      if (wait) await pause(SETTLE_EVERY_MS * 2 ** (rec.wakes ?? 0))
      if (!open.has(rec.move)) break
      if (held && Date.now() > until) o.moves?.delete(held)
      await settleOpen(o, rec).catch((err: unknown) => {
        const why = messageOf(err)
        if (why !== said) o.log(`move: ${labelIn(rec)}: ${why}`)
        said = why
      })
    }
    if (held) o.moves?.delete(held)
    open.settling.delete(rec.move)
  })()
}

/** The moves a restart of this board left open, settled from where they were. */
export function resumeMoves(o: Settling): void {
  const cfg = o.nodes()
  for (const rec of o.open.all()) {
    // At once where that needs no link: its card on this board.
    if (cfg && rec.state === 'asked' && !rec.there && rec.source === LOCAL) void tell(o, cfg, rec, localSide(o))
    settleLater(o, rec)
  }
}

function rekeyMasterSchedule(
  store: MasterScheduleOps,
  oldKey: string,
  newKey: string,
  opts: {
    name: string
    cwd?: string
    carried: readonly MovePack['entries'][number][]
    sameBoardSource: boolean
    targetIsLocal: boolean
  },
): { entries: number; watches: number; dedupedPackIds: Set<string> } {
  let entries = 0
  let watches = 0
  const dedupedPackIds = new Set<string>()
  for (const e of store.listEntries()) {
    if (!isMasterMoveEntry(e, oldKey)) continue
    const dup = isCarriedDuplicate(e, opts.carried, opts.sameBoardSource)
    if (opts.targetIsLocal) {
      const updated = store.updateEntry(e.id, cur => rekeyMovedEntry(cur, oldKey, newKey, { name: opts.name }))
      if (updated) {
        entries++
        if (dup) dedupedPackIds.add(e.id)
      }
    } else if (dup) {
      store.removeEntry(e.id)
    } else {
      const updated = store.updateEntry(e.id, cur => rekeyMovedEntry(cur, oldKey, newKey, { name: opts.name }))
      if (updated) entries++
    }
  }
  for (const w of store.listWatches()) {
    if (w.key !== oldKey) continue
    const updated = store.rekeyWatch(w.id, oldKey, newKey, {
      name: opts.name,
      ...(opts.targetIsLocal && opts.cwd && { cwd: opts.cwd }),
    })
    if (updated) watches++
  }
  return { entries, watches, dedupedPackIds }
}

/**
 * The target's start, asked every half second until it is done or failed, or the wait is over: its last state.
 * A target that keeps how it ended is asked for that, by the move's id; of another null is a launch it has forgotten.
 */
async function waitStart(target: MoveSide, rec: OpenMove, launch: string, ms: number): Promise<string | null> {
  if (!launch) return 'done'
  const until = Date.now() + ms
  const look = async (): Promise<string | null> => {
    if (!rec.ends) return target.launchState(launch)
    const r = await target.outcome(rec.move, rec.session)
    return !r.ok ? UNKNOWN : !r.started ? 'failed' : r.launch ? 'starting' : 'done'
  }
  for (;;) {
    const state = await look().catch(() => UNKNOWN)
    if (state === 'done' || state === 'failed' || state === null || Date.now() > until) return state
    await pause(500)
  }
}

// `board` on a node for what is the master's (#786, epic #763 T4b): another machine's session
// (sleep, archive, fork) and Devices (board nodes, board update). These go to this computer's own
// board, whose relay hands them to the master (core/master-relay.ts); this computer's own sessions
// stay with the commands' own code, as before. Nothing here runs on a board without `node`.

import { isRecord } from '../adapters/json-store.ts'
import type { LocalFetch } from '../adapters/local-key.ts'
import { knobMs, pace } from '../adapters/pacing.ts'
import { parseTo } from '../core/agent-send.ts'
import { BOARD_SLICES_PATH } from '../core/master-relay.ts'
import { LOCAL, parseNodeKey } from '../core/node-key.ts'
import { cleanName } from '../core/schedule-rules.ts'

/** Whether one of `targets` is a session of another machine than `self` (`@<device>:<key>`). */
export function foreignTargets(targets: readonly string[], self: string): boolean {
  return targets.some(t => {
    const at = parseNodeKey(t)
    return !!at && at.device !== self
  })
}

/** The answer of this computer's board, or null when none answered. */
export async function boardCall(
  port: unknown,
  path: string,
  init: {
    method?: 'GET' | 'POST'
    body?: unknown
    ms?: number
    /** fetch for the board's port: adapters/local-key.ts localFetch, its key on its own server; fetch itself by default. */
    ask?: LocalFetch
  } = {},
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  const base = `http://127.0.0.1:${typeof port === 'number' ? port : 12422}`
  try {
    const res = await (init.ask ?? fetch)(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(init.ms ?? 30_000),
    })
    const body: unknown = await res.json().catch(() => null)
    return {
      status: res.status,
      body: typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {},
    }
  } catch {
    return null
  }
}

/** The relay's own refusal as one plain line (the master away, or its owner turned this computer off). */
export function relayLine(r: { status: number; body: Record<string, unknown> }): string | null {
  if (r.body.error === 'node-master-offline') return "the board's computer is not reachable from here now"
  if (
    typeof r.body.error === 'string' &&
    r.body.error.startsWith('master-relay-') &&
    typeof r.body.message === 'string'
  )
    return r.body.message
  return null
}

const HEX_PREFIX = /^[0-9a-f]{8,}$/i

/** A session of the master's `board agents --json` (core/agent-send.ts AgentView), as far as it is read here. */
interface ForeignView {
  key: string
  name: string
  names: string[]
  device: string | null
  pane: string | null
  session: string | null
}

const viewsOf = (raw: unknown): ForeignView[] =>
  Array.isArray(raw)
    ? raw.flatMap(v => {
        if (typeof v !== 'object' || v === null) return []
        const r = v as Record<string, unknown>
        if (typeof r.key !== 'string' || !r.key) return []
        const name = typeof r.name === 'string' ? r.name : ''
        const names = [name, ...(Array.isArray(r.names) ? r.names : [])].filter(
          (n): n is string => typeof n === 'string' && n !== '',
        )
        return [
          {
            key: r.key,
            name: name || names[0] || '',
            names,
            device: typeof r.device === 'string' && r.device ? r.device : null,
            pane: typeof r.pane === 'string' && r.pane ? r.pane : null,
            session: typeof r.session === 'string' && r.session ? r.session : null,
          },
        ]
      })
    : []

/** Human-readable name for a resolved node-terms key from `board agents --json` views, or null. */
export function foreignViewName(raw: unknown, key: string, masterId: string): string | null {
  const at = parseNodeKey(key)
  const views = viewsOf(raw)
  const hit = at
    ? masterId && at.device === masterId
      ? views.find(v => v.device === null && v.key === at.key)
      : views.find(v => v.device === at.device && (v.key === key || v.key === at.key))
    : views.find(v => v.key === key)
  return hit?.name || null
}

/**
 * Another machine's session that `target` names (#798), among the master's `board agents --json`
 * views: by its key, session id, pane, 8+ hex ref (with or without the device's prefix), else by
 * its name (and optional `[ref]`). Its key in this node's terms: `@<device>:<key>`, the master's
 * own sessions under the master's id (`masterId`). This node's own sessions (`self`) are not among
 * them: they were looked for here first. null when none fits; an error when several do or the
 * master's own one fits and its id is not known.
 */
export function foreignMatch(
  raw: unknown,
  target: string,
  self: string,
  masterId: string,
): { key: string } | { error: string } | null {
  const trimmed = target.trim()
  if (!trimmed) return null
  const views = viewsOf(raw).filter(v => v.device !== self)
  const bare = (v: ForeignView): string => (parseNodeKey(v.key)?.key ?? v.key).toLowerCase()
  const idOf = (v: ForeignView): string => (v.session ?? parseNodeKey(v.key)?.key ?? v.key).toLowerCase()
  const at = parseNodeKey(trimmed)
  const wantMaster = !!at && !!masterId && at.device === masterId
  const wantDevice = at && !wantMaster ? at.device : null
  const pool = wantMaster
    ? views.filter(v => v.device === null)
    : wantDevice
      ? views.filter(v => v.device === wantDevice)
      : views
  const unwrapped = at && (wantMaster || wantDevice) ? at.key : trimmed
  const want = unwrapped.toLowerCase()
  let found = pool.filter(v => v.key.toLowerCase() === want || bare(v) === want || v.session?.toLowerCase() === want)
  if (!found.length) found = pool.filter(v => v.pane?.toLowerCase() === want)
  if (!found.length) {
    const { to, ref } = parseTo(unwrapped)
    if (to) {
      found = pool.filter(v => v.key.toLowerCase() === to || bare(v) === to || v.session?.toLowerCase() === to)
      if (!found.length) {
        const wanted = cleanName(to).toLowerCase()
        const byName = pool.filter(v =>
          v.names.some(n => n.toLowerCase() === to || cleanName(n).toLowerCase() === wanted),
        )
        if (ref.length >= 8) {
          const byRef = byName.filter(v => idOf(v).startsWith(ref) || bare(v).startsWith(ref))
          found = byRef.length || byName.length !== 1 ? byRef : byName
        } else {
          found = byName
        }
      }
    }
  }
  if (!found.length && HEX_PREFIX.test(want))
    found = pool.filter(v => idOf(v).startsWith(want) || bare(v).startsWith(want))
  if (found.length > 1)
    return {
      error: `"${trimmed}" fits ${found.length} sessions of other machines (${found.map(v => v.key).join(', ')}); give its key`,
    }
  const one = found[0]
  if (!one) return null
  if (one.device !== null) return { key: parseNodeKey(one.key) ? one.key : `@${one.device}:${one.key}` }
  if (!masterId)
    return { error: `"${trimmed}" is a session of the board's computer, whose id this computer does not know yet` }
  return { key: `@${masterId}:${one.key}` }
}

/** A session item as read from `/api/board` or `/api/board-slices` for lost-answer move checks (#990). */
export interface MoveBoardItem {
  key: string
  session?: string
  pane?: string
  name?: string
  autoName?: string
  device?: string
}

/** What a node CLI knew about a move target before sending `POST /api/move` (#990). */
export interface MoveTargetRef {
  target: string
  bareKey?: string
  session?: string
  name?: string
  from?: string
}

export interface RecoveredMoveOutcome {
  target: string
  name?: string
  status: 'moved' | 'not-moved' | 'unknown'
  newKey?: string
  stillOn?: string
  oldCardStays?: boolean
}

export interface VerifyMoveResult {
  reachable: boolean
  outcomes: RecoveredMoveOutcome[]
}

/** Extracts board items with the fields needed to track a moved session across devices. */
export function boardItemsOf(raw: unknown): MoveBoardItem[] {
  if (!Array.isArray(raw)) return []
  const out: MoveBoardItem[] = []
  for (const v of raw) {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) continue
    const r = v as Record<string, unknown>
    if (typeof r.key !== 'string' || !r.key) continue
    out.push({
      key: r.key,
      ...(typeof r.session === 'string' && r.session && { session: r.session }),
      ...(typeof r.pane === 'string' && r.pane && { pane: r.pane }),
      ...(typeof r.name === 'string' && r.name && { name: r.name }),
      ...(typeof r.autoName === 'string' && r.autoName && { autoName: r.autoName }),
      ...(typeof r.device === 'string' && r.device && { device: r.device }),
    })
  }
  return out
}

const itemDevice = (item: MoveBoardItem): string => item.device || parseNodeKey(item.key)?.device || LOCAL
const itemBareKey = (item: MoveBoardItem): string => parseNodeKey(item.key)?.key ?? item.key

function findMoveItem(target: string, items: readonly MoveBoardItem[]): MoveBoardItem | null {
  const at = parseNodeKey(target)
  const matchIn = (pool: readonly MoveBoardItem[], want: string, full: string): MoveBoardItem | null => {
    const low = want.toLowerCase()
    const fullLow = full.toLowerCase()
    const byId = pool.filter(i =>
      [itemBareKey(i), i.session, i.pane, i.key].some(
        v => !!v && (v.toLowerCase() === low || v.toLowerCase() === fullLow),
      ),
    )
    if (byId.length === 1) return byId[0] ?? null
    if (byId.length > 1) return null
    const byName = pool.filter(i => [i.name, i.autoName].some(v => !!v && v.toLowerCase() === low))
    return byName.length === 1 ? (byName[0] ?? null) : null
  }
  if (at)
    return matchIn(
      items.filter(i => itemDevice(i) === at.device),
      at.key,
      target,
    )
  const local = items.filter(i => itemDevice(i) === LOCAL)
  return matchIn(local, target, target) ?? matchIn(items, target, target)
}

/** Captures each move target's session id and bare key before `POST /api/move` runs (#990). */
export function snapshotMoveTargets(targets: readonly string[], items: readonly MoveBoardItem[]): MoveTargetRef[] {
  const asked = [...new Set(targets.map(s => s.trim()).filter(Boolean))]
  return asked.map(t => {
    const hit = findMoveItem(t, items)
    if (hit) {
      const name = hit.name || hit.autoName
      return {
        target: t,
        bareKey: itemBareKey(hit),
        ...(hit.session && { session: hit.session }),
        ...(name && { name }),
        from: itemDevice(hit),
      }
    }
    const at = parseNodeKey(t)
    return { target: t, ...(at ? { bareKey: at.key, from: at.device } : {}) }
  })
}

/** Compares pre-move target snapshots against current items to determine whether each move landed (#990). */
export function assessMoveOutcomes(
  refs: readonly MoveTargetRef[],
  device: string,
  items: readonly MoveBoardItem[],
): RecoveredMoveOutcome[] {
  return refs.map(ref => {
    const ids = [ref.session, ref.bareKey]
      .filter((v): v is string => typeof v === 'string' && v.length > 0)
      .map(v => v.toLowerCase())
    const wantTarget = ref.target.toLowerCase()
    const matches = (i: MoveBoardItem): boolean => {
      if (ids.length) return [itemBareKey(i), i.session].some(v => !!v && ids.includes(v.toLowerCase()))
      return [itemBareKey(i), i.session, i.pane, i.name, i.autoName].some(v => !!v && v.toLowerCase() === wantTarget)
    }
    const onTarget = items.find(i => itemDevice(i) === device && matches(i))
    const onOther = items.find(i => itemDevice(i) !== device && matches(i))
    if (onTarget) {
      const newKey = device === LOCAL ? itemBareKey(onTarget) : onTarget.key
      const name = onTarget.name || onTarget.autoName || ref.name
      return {
        target: ref.target,
        ...(name && { name }),
        status: 'moved',
        newKey,
        ...(onOther && { oldCardStays: true, stillOn: itemDevice(onOther) }),
      }
    }
    if (onOther) {
      const name = onOther.name || onOther.autoName || ref.name
      return { target: ref.target, ...(name && { name }), status: 'not-moved', stillOn: itemDevice(onOther) }
    }
    return { target: ref.target, ...(ref.name && { name: ref.name }), status: 'unknown' }
  })
}

/**
 * After a lost relay answer (`master-relay-unknown`) on `board move --device`, polls the node's
 * `/api/board` and relayed `/api/board-slices` until every target shows on `device` or the window expires (#990).
 */
export async function verifyDeviceMoveOnNode(o: {
  port: unknown
  refs: readonly MoveTargetRef[]
  device: string
  waitMs?: number
  pollMs?: number
  fetchBoard?: () => Promise<MoveBoardItem[] | null>
  fetchSlices?: () => Promise<MoveBoardItem[] | null>
  /** fetch for the board's port (boardCall's `ask`). */
  ask?: LocalFetch
}): Promise<VerifyMoveResult> {
  const fetchBoard =
    o.fetchBoard ??
    (async () => {
      const r = await boardCall(o.port, '/api/board', { ms: 5000, ...(o.ask && { ask: o.ask }) })
      return r?.status === 200 ? boardItemsOf(r.body.items).filter(i => itemDevice(i) === LOCAL) : null
    })
  const fetchSlices =
    o.fetchSlices ??
    (async () => {
      const r = await boardCall(o.port, BOARD_SLICES_PATH, { ms: 10_000, ...(o.ask && { ask: o.ask }) })
      if (r?.status !== 200 || r.body.ok !== true || typeof r.body.slices !== 'object' || r.body.slices === null)
        return null
      return boardItemsOf((r.body.slices as Record<string, unknown>).items)
    })
  const waitMs = o.waitMs ?? knobMs('BOARD_MOVE_RECOVER_MS', 15_000)
  const pollMs = o.pollMs ?? Math.max(20, Math.round(500 * pace()))
  const deadline = Date.now() + waitMs
  let everReachable = false
  let lastOutcomes: RecoveredMoveOutcome[] = assessMoveOutcomes(o.refs, o.device, [])
  for (;;) {
    const [localItems, remoteItems] = await Promise.all([fetchBoard(), fetchSlices()])
    const slicesOk = remoteItems !== null
    if (slicesOk) everReachable = true
    if (slicesOk || (o.device === LOCAL && localItems !== null)) {
      const items = [...(localItems ?? []), ...(remoteItems ?? [])]
      lastOutcomes = assessMoveOutcomes(o.refs, o.device, items)
      if (lastOutcomes.length > 0 && lastOutcomes.every(x => x.status === 'moved'))
        return { reachable: true, outcomes: lastOutcomes }
    }
    if (Date.now() >= deadline) break
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
  return { reachable: everReachable, outcomes: lastOutcomes }
}

/** What a node finds of its own update once the answer to it was lost (#1400). */
export type NodeUpdateFound =
  | { state: 'updated'; commit: string }
  | { state: 'failed'; error: string; detail?: unknown }
  /** The board answers, on another commit than its master's. */
  | { state: 'other'; commit: string }
  | { state: 'unreachable' }

/** The master did not hear the node out, which its restart does too: the node may yet come back on the new commit. */
const UNHEARD: ReadonlySet<unknown> = new Set(['offline', 'timeout'])

/**
 * After a lost answer to this node's own update (#1400), asks its board, once that is back, how the
 * master sees this node: on the master's commit, or the update's failure. While the master says it is
 * under way (`ownUpdate`; an older master does not say) the wait starts again: the master ends each
 * step of an update in its own time.
 */
export async function verifyUpdateOnNode(o: {
  port: unknown
  waitMs?: number
  pollMs?: number
}): Promise<NodeUpdateFound> {
  const waitMs = o.waitMs ?? knobMs('BOARD_UPDATE_RECOVER_MS', 210_000)
  const pollMs = o.pollMs ?? Math.max(20, Math.round(3000 * pace()))
  let deadline = Date.now() + waitMs
  for (;;) {
    let found: NodeUpdateFound = { state: 'unreachable' }
    const r = await boardCall(o.port, '/api/nodes', { ms: 10_000 })
    const rows: unknown[] = r?.status === 200 && Array.isArray(r.body.devices) ? r.body.devices : []
    const mine = rows.find((d): d is Record<string, unknown> => isRecord(d) && d.id === LOCAL)
    if (mine) {
      const sha = isRecord(mine.status) && typeof mine.status.commit === 'string' ? mine.status.commit : ''
      const commit = sha.slice(0, 12)
      if (mine.sameCommit === true) return { state: 'updated', commit }
      const update = isRecord(r?.body.ownUpdate) ? r.body.ownUpdate : null
      found = { state: 'other', commit }
      if (update?.state === 'failed') {
        found = { state: 'failed', error: String(update.error), detail: update.detail }
        if (!UNHEARD.has(update.error)) return found
      } else if (update) deadline = Date.now() + waitMs
    }
    if (Date.now() >= deadline) return found
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}

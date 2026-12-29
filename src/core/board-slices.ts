// The payload's master-run parts a node's page shows as its master has them (#780, epic #763 T4a):
// time, calendar, journal and presence (threads' revision and count since #797); since T4b (#786) also the Team panel's revision and unread
// count, and the master's devices. The master gives them over the relay (GET /api/board-slices,
// core/master-relay.ts); the node keeps the last ones and puts them in its own payload, whose
// config.json no longer has these features (the handover took them out). Since #1574 also what the other
// machines have under way: their starts, their schedule entries and their questions. No I/O.
import type { PublicArchiveRecord } from './archive.ts'
import type { DecisionsPayload } from './decisions.ts'
import { deviceMarkerOf } from './device-marker.ts'
import { BOARD_SLICE_KEYS } from './master-relay.ts'
import { decisionsForNode, decisionsSliceOf, otherDecisionsForNode } from './node-decisions.ts'
import { isDevice } from './node-key.ts'
import { keyForNode, nodeKey, parseNodeKey } from './nodes.ts'
import type { BoardCategory, BoardDevice, BoardPayload } from './payload.ts'
import type { LaunchPlace } from './placement.ts'
import type { ScheduleEntry } from './schedule-rules.ts'
import type { Item, LaunchView } from './types.ts'

/** What devicesForNode reads of a device row: the payload's and GET /api/nodes' rows both have it. */
type DeviceRow = Pick<
  BoardDevice,
  'id' | 'kind' | 'link' | 'status' | 'selfId' | 'revoked' | 'update' | 'updateWaits' | 'held'
>

/** The Team panel's numbers (#786): its revision and what is unread. What waits for the passkey stays on the master's screen. */
export const BOARD_SLICE_TEAM_KEYS = ['teamRev', 'teamUnread'] as const

export type BoardSlices = Partial<
  Pick<
    BoardPayload,
    (typeof BOARD_SLICE_KEYS)[number] | (typeof BOARD_SLICE_TEAM_KEYS)[number] | 'devices' | 'deviceMarker'
  >
> & {
  /**
   * The master's queue and what went by default for the asking node's sessions only, their keys as
   * the node names them (#784, core/node-decisions.ts): only in the answer to a node (withNodeDecisions).
   */
  decisions?: DecisionsPayload
  /**
   * The rest of the master's queue (#1574, otherDecisionsForNode): the other machines' questions, in a
   * part of their own, so an older node's queue stays as it was. Only in the answer to a node.
   */
  otherDecisions?: DecisionsPayload
  /**
   * The other machines' starts (#1574, launchesForNode) and schedule entries (schedulesForNode), as the
   * asking node names them; never the node's own. Only in the answer to a node: the starts while there
   * are any, the entries always, so `board schedule` there tells an empty schedule from none given.
   */
  launches?: LaunchView[]
  schedules?: ScheduleEntry[]
  /**
   * The other machines' sessions as the asking node names them (#904, itemsForNode): the master's
   * own under its id, the other nodes' as the master has them; never the node's own. Only in the
   * answer to a node.
   */
  items?: Item[]
  /**
   * The asking node's own sessions its owner marked as masters in Team (#1579), by their bare keys: the
   * mark is the master's, on its cards of them. Only in the answer to a node, and only while Team is on.
   */
  teamMasters?: string[]
  /** Local protection only. Never grants Team access. */
  laneMasters?: string[]
  /**
   * The master's lanes as its payload has them (#923): the node's page draws them, so the other
   * machines' cards have their lanes, titles and colours there too. Only in the answer to a node.
   */
  categories?: BoardCategory[]
}

/** More than this many sessions, starts or entries from the master are not one answer (a payload holds far fewer). */
const ITEMS_MAX = 2000
/** Nor more lanes than this (a board has a dozen). */
const LANES_MAX = 500

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** A payload's master-run parts: only those it has. */
export function slicesOf(payload: Partial<BoardPayload> | null): BoardSlices {
  const out: Record<string, unknown> = {}
  if (!payload) return out
  for (const key of BOARD_SLICE_KEYS) if (isObject(payload[key])) out[key] = payload[key]
  for (const key of BOARD_SLICE_TEAM_KEYS)
    if (typeof payload[key] === 'number' && Number.isFinite(payload[key])) out[key] = payload[key]
  if (Array.isArray(payload.devices) && payload.devices.every(d => isObject(d) && typeof d.id === 'string'))
    out.devices = payload.devices
  // How cards show their machine (#789): a node's page draws its master's, so they look alike.
  const marker = payload.deviceMarker === undefined ? null : deviceMarkerOf(payload.deviceMarker)
  if (marker) out.deviceMarker = marker
  return out as BoardSlices
}

/** The parts as a master's answer carries them, or null when it is not an answer of that kind. */
export function boardSlicesOf(raw: unknown): BoardSlices | null {
  if (!isObject(raw) || raw.ok !== true || !isObject(raw.slices)) return null
  const out = slicesOf(raw.slices as Partial<BoardPayload>)
  // A master since #784 gives the node's part of its decisions; an older one none (the node's own stay).
  const decisions = raw.slices.decisions === undefined ? null : decisionsSliceOf(raw.slices.decisions)
  // A master since #904 gives the other machines' sessions; an older one none (the node shows its own).
  const items = nodeItemsOf(raw.slices.items)
  // A master since #923 gives its lanes; an older one none (the node draws its own).
  const categories = nodeLanesOf(raw.slices.categories)
  // A master since #1574 gives the rest of its queue, its starts and its schedule; an older one none.
  const { otherDecisions: rest } = raw.slices
  const otherDecisions = rest === undefined ? null : decisionsSliceOf(rest)
  const launches = nodeRowsOf<LaunchView>(raw.slices.launches)
  const schedules = nodeRowsOf<ScheduleEntry>(raw.slices.schedules)
  // A master since #1579 with Team on gives its marks of this node's sessions; an older one none.
  const laneMasters = nodeKeysOf(raw.slices.laneMasters)
  const teamMasters = nodeKeysOf(raw.slices.teamMasters)
  return {
    ...out,
    ...(decisions && { decisions }),
    ...(otherDecisions && { otherDecisions }),
    ...(items && { items }),
    ...(categories && { categories }),
    ...(launches && { launches }),
    ...(schedules && { schedules }),
    ...(laneMasters && { laneMasters }),
    ...(teamMasters && { teamMasters }),
  }
}

/** Session keys as a master's answer carries them, an empty list too; null when it is no such list. */
function nodeKeysOf(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.length <= ITEMS_MAX && raw.every(k => typeof k === 'string') ? raw : null
}

/**
 * The other machines' starts or schedule entries as a master's answer carries them (#1574), or none at
 * all. Each names its machine: a row without one would go back to the master as this node's own
 * (core/node-items.ts nodePart).
 */
function nodeRowsOf<T>(raw: unknown): T[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > ITEMS_MAX) return null
  const ok = raw.every(r => isObject(r) && typeof r.id === 'string' && r.id !== '' && isDevice(r.device))
  return ok ? (raw as T[]) : null
}

/** The master's lanes as its answer carries them: each with an id and a title, or none at all. */
function nodeLanesOf(raw: unknown): BoardCategory[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > LANES_MAX) return null
  const ok = raw.every(c => isObject(c) && typeof c.id === 'string' && c.id !== '' && typeof c.title === 'string')
  return ok ? (raw as BoardCategory[]) : null
}

/** The other machines' sessions as a master's answer carries them: each keyed by its machine, or none at all. */
function nodeItemsOf(raw: unknown): Item[] | null {
  if (!Array.isArray(raw) || !raw.length || raw.length > ITEMS_MAX) return null
  const ok = raw.every(
    i =>
      isObject(i) &&
      typeof i.key === 'string' &&
      typeof i.device === 'string' &&
      parseNodeKey(i.key)?.device === i.device,
  )
  return ok ? (raw as Item[]) : null
}

/**
 * The sessions node `device`'s page shows beside its own (#904): the master's (`master`, its id)
 * keyed `@<master>:<key>` as any other machine's, the other nodes' as the master names them; the
 * node's own (`@<device>:…`) left out, as its page has them already.
 */
export function itemsForNode(items: readonly Item[], device: string, master: string): Item[] {
  const out: Item[] = []
  for (const it of items) {
    const at = parseNodeKey(it.key)
    if (at) {
      if (at.device !== device) out.push(it)
      continue
    }
    if (!master || master === device) continue
    try {
      out.push({ ...it, key: nodeKey(master, it.key), device: master })
    } catch {} // A key no machine's prefix can carry stays on the master's page.
  }
  return out
}

/** The master's answer to node `device`'s GET /api/board-slices with the other machines' sessions (#904). */
export function withNodeItems(
  slices: BoardSlices,
  items: readonly Item[],
  device: string,
  master: string,
): BoardSlices {
  return { ...slices, items: itemsForNode(items, device, master) }
}

/** A device's id in the master's own terms as node `device`'s page has it (#786): that node is `local` there, the master its id. */
const deviceForNode = (id: string, device: string, master: string): string =>
  id === device ? 'local' : id === 'local' ? master : id

/** Where a start goes (core/placement.ts LaunchPlace), each device in it as node `device`'s page has it. */
function placeForNode(place: LaunchPlace, device: string, master: string): LaunchPlace {
  const walk = (v: unknown, field = ''): unknown => {
    if (Array.isArray(v)) return v.map(x => walk(x))
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]))
    return typeof v === 'string' && (field === 'device' || field === 'origin') ? deviceForNode(v, device, master) : v
  }
  return walk(place) as LaunchPlace
}

/**
 * The starts node `device`'s page shows beside its own (#1574): the master's own (`master`, its id), a
 * start that waits for room or failed among them, and the other nodes' as the master has them; the
 * node's own left out. The master's keep their id: the page that asked for one has it by that id, and
 * its buttons (`/api/launch/<id>/dismiss`) go up with it.
 */
export function launchesForNode(launches: readonly LaunchView[], device: string, master: string): LaunchView[] {
  const named = (key: string): string => keyForNode(key, device, master) ?? key
  return launches.flatMap(l => {
    if (l.device) return l.device === device ? [] : [l]
    if (!isDevice(master) || master === device) return []
    return [
      {
        ...l,
        ...(l.key && { key: named(l.key) }),
        ...(l.parent && { parent: named(l.parent) }),
        ...(l.resume && { resume: named(l.resume) }),
        ...(l.fork && { fork: named(l.fork) }),
        ...(l.place && { place: placeForNode(l.place, device, master) }),
        device: master,
      },
    ]
  })
}

/**
 * The schedule entries node `device`'s page shows beside its own (#1574): the master's own (`master`, its
 * id) by `@<master>:<id>`, as a cancel names them to the relay, those it holds for this node's sessions
 * by the session's own key; the other nodes' as the master has them; the node's own left out.
 */
export function schedulesForNode(entries: readonly ScheduleEntry[], device: string, master: string): ScheduleEntry[] {
  const named = (key: string): string => keyForNode(key, device, master) ?? key
  return entries.flatMap(e => {
    if (e.device) return e.device === device ? [] : [e]
    if (!isDevice(master) || master === device) return []
    return [
      {
        ...e,
        id: nodeKey(master, e.id),
        key: named(e.key),
        ...(e.from && { from: { ...e.from, key: named(e.from.key) } }),
        ...(e.movedFrom && { movedFrom: { ...e.movedFrom, key: named(e.movedFrom.key) } }),
        device: master,
      },
    ]
  })
}

/** The master's answer to node `device`'s GET /api/board-slices with the other machines' starts, while there are any, and schedule entries (#1574). */
export function withNodeWork(
  slices: BoardSlices,
  work: Pick<BoardPayload, 'launches' | 'schedules'>,
  device: string,
  master: string,
): BoardSlices {
  const launches = launchesForNode(work.launches, device, master)
  return {
    ...slices,
    ...(launches.length > 0 && { launches }),
    schedules: schedulesForNode(work.schedules, device, master),
  }
}

/** The master's answer to node `device`'s GET /api/board-slices with the marks of that node's sessions in Team (#1579). */
export function withNodeMasters(slices: BoardSlices, items: readonly Item[], device: string): BoardSlices {
  const teamMasters = items.flatMap(i => {
    const at = i.teamMaster ? parseNodeKey(i.key) : null
    return at?.device === device ? [at.key] : []
  })
  return { ...slices, teamMasters }
}

/**
 * A node's own cards with the marks its master gave (#1579), in place of their own as on the master's
 * page: the Team panel there marks a session on the master. Another machine's card stays as it came.
 */
export function withTeamMasters<T extends Item>(items: readonly T[], marked: readonly string[]): T[] {
  const keys = new Set(marked)
  return items.map(i => {
    if (i.device) return i
    const { teamMaster: _own, ...rest } = i
    return (keys.has(i.key) ? { ...rest, teamMaster: true } : rest) as T
  })
}

/** The master's answer to a node's GET /api/board-slices with its lanes (#923); none while it has none. */
export function withNodeLanes(slices: BoardSlices, categories: readonly BoardCategory[]): BoardSlices {
  return categories.length ? { ...slices, categories: [...categories] } : slices
}

/**
 * The lanes a node's page draws (#923): the master's, in its order with its titles and colours, then
 * those of the node's own (`own`, from its config and its cards) the master does not have, marked
 * `nodeOnly` (#1676: what only the master's lanes can be asked of is not offered for them).
 */
export function lanesWithMaster(master: readonly BoardCategory[], own: readonly BoardCategory[]): BoardCategory[] {
  const ids = new Set(master.map(c => c.id))
  return [...master, ...own.filter(c => !ids.has(c.id)).map(c => ({ ...c, nodeOnly: true as const }))]
}

/**
 * The master's answer to node `device`'s GET /api/board-slices (#784): the parts, with its decisions
 * (the latest payload's) cut to that node's sessions, and since #1574 the others' beside them
 * (`master`, its id). A master with decisions off sends none.
 */
export function withNodeDecisions(
  slices: BoardSlices,
  decisions: DecisionsPayload | null,
  device: string,
  master: string,
): BoardSlices {
  if (!decisions) return slices
  const otherDecisions = otherDecisionsForNode(decisions, device, master)
  return { ...slices, decisions: decisionsForNode(decisions, device), ...(otherDecisions && { otherDecisions }) }
}

/**
 * The master's devices as node `self`'s page shows them (#786): this computer is the row with no
 * link (`local`), as a master's page shows its own, and the master's own row is named by its id,
 * heard while its relay stream is up (`online`). Without it nobody tells this node about the others:
 * what the master last had online is not reachable from here, since it was last heard (#1578).
 * `heardAt`: when the master last gave them (#1613), which its stream being up does not tell. Null
 * when the master does not list this node.
 */
export function devicesForNode<T extends DeviceRow>(
  devices: readonly T[],
  self: string,
  online: boolean,
  heardAt?: number | null,
): T[] | null {
  const mine = devices.find(d => d.id === self)
  const master = devices.find(d => d.id === 'local')
  if (!mine || !master) return null
  const masterId = master.selfId || master.status?.id || ''
  if (!masterId || masterId === self) return null
  const now = Date.now()
  const at = heardAt ?? (online ? now : (mine.link?.heardAt ?? null))
  return devices.map((d): T => {
    if (d === mine) {
      const { selfId: _s, revoked: _r, update: _u, updateWaits: _w, held: _h, ...rest } = d
      return { ...rest, id: 'local', selfId: self, kind: null, link: null } as T
    }
    if (d === master) {
      const { selfId: _s, ...rest } = d
      return {
        ...rest,
        id: masterId,
        kind: mine.kind,
        link: {
          state: online ? 'online' : 'offline',
          since: at ?? now,
          heardAt: at,
        },
      } as T
    }
    if (online || (d.link?.state !== 'online' && d.link?.state !== 'connecting')) return d
    const { heardAt, since } = d.link
    return { ...d, link: { state: 'offline', since: heardAt ?? since, heardAt } }
  })
}

/** The parts of a node's payload, and what its own cards take from its master (withTeamMasters). */
export type NodeSlicesView = Partial<BoardPayload> & Pick<BoardSlices, 'teamMasters'>

/**
 * The parts as they go into node `self`'s payload (#786): Team's numbers only while this board
 * runs no Team of its own, the devices only on a node that is no master itself (its own devices
 * stay), rebased by devicesForNode and marked `relayedDevices` (with the master's id) for the page;
 * the master's `deviceMarker` (#789) goes with them.
 */
export function nodeSlicesView(
  slices: BoardSlices,
  o: { self: string; ownTeam: boolean; ownDevices: boolean; online: boolean; heardAt?: number | null },
): NodeSlicesView {
  // Decisions (#784) go with the node's own queue and cards (core/node-decisions.ts withMasterDecisions).
  const {
    devices,
    deviceMarker,
    teamRev,
    teamUnread,
    decisions: _decisions,
    otherDecisions: _others,
    items,
    categories,
    launches,
    schedules,
    teamMasters,
    laneMasters: _laneMasters,
    ...rest
  } = slices
  const out: NodeSlicesView = { ...rest }
  // The other machines' sessions (#904): beside the node's own, on a node that is no master itself.
  if (!o.ownDevices && items) out.items = items
  // And the master's lanes for them (#923), on the same terms.
  if (!o.ownDevices && categories) out.categories = categories
  // Their starts and schedule entries too (#1574).
  if (!o.ownDevices && launches) out.launches = launches
  if (!o.ownDevices && schedules) out.schedules = schedules
  if (!o.ownTeam) {
    if (teamRev !== undefined) out.teamRev = teamRev
    if (teamUnread !== undefined) out.teamUnread = teamUnread
    if (teamMasters) out.teamMasters = teamMasters
  }
  if (!o.ownDevices && devices) {
    const mine = devicesForNode(devices, o.self, o.online, o.heardAt)
    const master = devices.find(d => d.id === 'local')
    if (mine && master) {
      out.devices = mine
      out.relayedDevices = { master: master.selfId || master.status?.id || '' }
      if (deviceMarker) out.deviceMarker = deviceMarker
    }
  }
  return out
}

/**
 * The archive's list (GET /api/archive) as node `device`'s page reads it (#1576): the master's records
 * under its id `selfId`, the other nodes' as the master has them; the node's own are not among them
 * (services/nodes/archive.ts), but a link to one of its sessions goes by its bare key. Anything that is
 * no such answer as it came.
 */
export function archiveForNode(raw: unknown, device: string, selfId: string): unknown {
  if (!isObject(raw) || !Array.isArray(raw.records) || !device || !selfId) return raw
  const named = (key: string): string => {
    const at = parseNodeKey(key)
    if (at) return at.device === device ? at.key : key
    return nodeKey(selfId, key)
  }
  const link = <T extends { key: string }>(l: T | undefined): T | undefined => l && { ...l, key: named(l.key) }
  const records = (raw.records as PublicArchiveRecord[]).map(r => {
    // The entries themselves stay with this board: Move and Unschedule act on its own archive only.
    const { device: at, parked: _parked, from, handoffTo, ...rest } = r
    return {
      ...rest,
      key: named(r.key),
      ...(from && { from: link(from) }),
      ...(handoffTo && { handoffTo: link(handoffTo) }),
      device: at ?? selfId,
    }
  })
  return { ...raw, records }
}

/**
 * Devices' answer (GET or POST /api/nodes) as node `device`'s page and terminal read it (#786), in
 * the same terms as its payload: the rows by devicesForNode, the settings' per-device keys (`defaults`,
 * `hosts`, `secrets`, `noToken`, `next`) renamed the same way (`device` is `local`, the master's
 * `local` its id `selfId`), and `master`: that id. `ownUpdate` (#1400): how the master's update of this
 * node stands, which its own row does not show; none while nothing runs or failed. Anything that is no
 * such answer as it came.
 */
export function nodesAnswerForNode(raw: unknown, device: string, selfId: string): unknown {
  if (!isObject(raw) || !device || !selfId) return raw
  const id = (v: string): string => deviceForNode(v, device, selfId)
  const keyed = (v: unknown): unknown =>
    isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [id(k), x])) : v
  const out: Record<string, unknown> = { ...raw, master: selfId }
  if (Array.isArray(raw.devices)) {
    const rows = devicesForNode(raw.devices as DeviceRow[], device, true)
    if (rows) out.devices = rows
    const mine = (raw.devices as DeviceRow[]).find(d => d.id === device)
    if (rows && mine?.update) out.ownUpdate = mine.update
  }
  if (isObject(raw.settings)) {
    const s = raw.settings
    out.settings = {
      ...s,
      ...(s.defaults !== undefined && { defaults: keyed(s.defaults) }),
      ...(s.hosts !== undefined && { hosts: keyed(s.hosts) }),
      ...(s.secrets !== undefined && { secrets: keyed(s.secrets) }),
      ...(Array.isArray(s.noToken) && { noToken: s.noToken.map(v => (typeof v === 'string' ? id(v) : v)) }),
      ...(typeof s.next === 'string' && { next: id(s.next) }),
    }
  }
  return out
}

// The node->master relay, "master relay" (#764, epic #763): what a node passes up to its master over the link, and
// how it travels. No I/O: the node's side is services/node/master-relay.ts, the master's
// services/nodes/master-relay.ts, and both read the declared table here, so the master never takes a path
// only because the node sent it.
//
// The table names the master-owned paths, one group at a time (T1: threads; T4a, #780: time,
// calendar, journal, presence, their settings and the categories; T4b, #786: Team, Devices and its
// setup forms, starts, moves to a device, and bulk requests that name another machine's session). A node also passes up
// a request that names another machine's session (`/api/session/@<device>:<key>/...`), its terminal
// (`/api/term/@<device>:<key>/...`, #830), the view of its browser tabs (`/api/browser/@<device>:<key>/...`,
// #1605) or a start there (`/api/launch/@<device>:<id>/...`, #1574), which the master hands to its own node proxy.
//
// Only the master dials (the door), so a request rides a stream the master holds open on the node's
// door, as the MokuPilot bridge does (#700):
//   node -> master  `event: req`   { id, method, path, headers, who, idem?, body? | hasBody? }
//                   `event: close` { id }   the caller went away
//   master -> node  POST /api/node/master-relay/res/<id>     { status, headers, body?, more? }
//                   POST /api/node/master-relay/stream/<id>  { data?, done?, error? }   when `more`
//                   GET  /api/node/master-relay/req/<id>/body                         a large body, or a
//                   terminal's (#830) or a browser view's: 404 once its caller gave up, so it is not typed late
// Bodies and chunks are base64, so any bytes cross. Each side reads the other's messages field by
// field.
//
// The machines are one mesh of the owner's (epic #763): the master takes a device's relayed requests
// as the owner's unless its owner turned that off for it (`nodes.devices.<id>.owner: false`, a
// switch only the owner at the master or its owner-admin login (#694) can set; then 403
// master-relay-owner, every request). Any process on such a device, an agent too, can be the owner
// by naming no session. Who a relayed request is (`who`), decided by the node and checked again by
// the master, only narrows it:
// - a session: the caller named one of the node's own sessions (`X-Board-Session`), as the uplink's
//   `board` calls do (#508). It reads (threads, any machine's session) but never writes: an HTTP
//   write is recorded as the owner's, and a session writes with `board thread` and `board send`.
//   Another machine's terminal is not for it at all, its screen too (#830), nor is its browser (#1605).
// - the owner: the node's own page or a sessionless terminal, held to what the owner may do from
//   away (server/streams.ts remoteRefusal): nothing on the master's screen, and of the panels kept
//   for the master's own computer (localOnly) only the settings of the features it runs for the
//   whole mesh (RELAY_OWNER_SETTINGS, #780), each write of them in the master's admin log.
// - never a Team peer, nor a caller through the node's own remote listeners (403 master-relay-remote).
// Settings → The whole board (#887) asks for the master's own settings under `/api/master/`
// (MASTER_SCOPE): the owner's only, those paths only, the passkey's window on the node's own page.
import { MASTER_SCOPE_PREFIX } from './node-key.ts'
import { deviceKey, keyedPath, nodePath, nodeQuery, staysPath } from './node-proxy.ts'
import { keyForNode, nodeKey, parseNodeKey } from './nodes.ts'
import { isOwnerServiceKey } from './owner-services.ts'
import { hasUnprintable } from './team.ts'
import { MAX_UPLOAD, TEAM_FILE_PATH, THREAD_FILE_PATH, UPLOAD_FILE_PATH } from './upload-name.ts'

const UPLOAD_PATHS: ReadonlySet<string> = new Set(['/api/team/upload', '/api/upload'])
/** A file's bytes by its path, for the page that has the board's file token. */
const FS_BYTES = /^\/api\/fs\/(?:raw|download)$/

export type RelayMethod = 'GET' | 'POST'

/** How long a node waits for a relayed device move's head (matches CLI's 30 min timeout, #990). */
export const RELAY_MOVE_HEAD_MS = 30 * 60_000

export interface RelayEntry {
  /** The feature group the path belongs to (T4 moves the others one group at a time). */
  group: string
  method: RelayMethod
  /** Tested on the path as it came (still percent-encoded), without the query. */
  path: RegExp
  /** A long answer the caller reads as it comes (SSE). */
  stream?: true
  /**
   * The master answers it for a node only (server/app.ts replayRelayed), never in its route table:
   * the payload's master-run parts and a sessionless terminal's command (#780).
   */
  relayOnly?: true
  /** For this computer's own programs only: refused to a page (a browser's POST names its Origin). */
  noPage?: true
  /**
   * Relayed only when the body says so (#786, relayBodyWants): `device`, a move to another device;
   * `foreign`, a request that names another machine's session. Any other body stays here. `key` (#1573):
   * only when the query's `key` names another machine's session.
   */
  when?: 'device' | 'foreign' | 'key'
  /** The owner's only, a GET too (#1573): never a node session's. */
  ownerOnly?: true
  /** It takes the file token of the board it is asked on (#1573): the node's stays there, the master puts its own. */
  token?: true
  /** Longer head wait (ms) for entries whose master work takes minutes (device moves, #990). */
  headMs?: number
}

/**
 * The master-owned paths a node relays. A write (POST) carries an idempotency key; a session may
 * use the GETs only. T4a (#780): time, calendar, journal, presence, these features' settings and
 * the categories. Decisions (#781): the master holds the node sessions' questions with options, so the
 * node's page answers them there (relayedDecisions names the node's own sessions as the master does).
 */
export const RELAY_TABLE: readonly RelayEntry[] = [
  { group: 'threads', method: 'GET', path: /^\/api\/threads$/ },
  { group: 'threads', method: 'GET', path: /^\/api\/threads\/events$/, stream: true },
  { group: 'threads', method: 'GET', path: /^\/api\/threads\/[^/]+$/ },
  { group: 'threads', method: 'GET', path: THREAD_FILE_PATH, stream: true },
  { group: 'threads', method: 'POST', path: /^\/api\/threads$/ },
  { group: 'threads', method: 'POST', path: /^\/api\/threads\/[^/]+$/ },
  { group: 'time', method: 'GET', path: /^\/api\/time$/ },
  { group: 'time', method: 'POST', path: /^\/api\/time$/ },
  { group: 'spend', method: 'GET', path: /^\/api\/spend$/ },
  { group: 'time', method: 'GET', path: /^\/api\/time-settings$/ },
  { group: 'time', method: 'POST', path: /^\/api\/time-settings$/ },
  { group: 'calendar', method: 'GET', path: /^\/api\/calendar$/ },
  { group: 'calendar', method: 'POST', path: /^\/api\/calendar$/ },
  { group: 'calendar', method: 'GET', path: /^\/api\/calendar-settings$/ },
  { group: 'calendar', method: 'POST', path: /^\/api\/calendar-settings$/ },
  { group: 'calendar', method: 'POST', path: /^\/api\/calendar-reminders$/ },
  { group: 'journal', method: 'GET', path: /^\/api\/journal$/ },
  { group: 'journal', method: 'POST', path: /^\/api\/journal$/ },
  { group: 'winter', method: 'GET', path: /^\/api\/winter$/ },
  { group: 'winter', method: 'POST', path: /^\/api\/winter$/ },
  { group: 'presence', method: 'GET', path: /^\/api\/presence$/ },
  { group: 'presence', method: 'POST', path: /^\/api\/presence$/ },
  { group: 'decisions', method: 'GET', path: /^\/api\/decisions$/ },
  { group: 'decisions', method: 'POST', path: /^\/api\/decisions$/ },
  { group: 'settings', method: 'POST', path: /^\/api\/feature-settings$/ },
  { group: 'settings', method: 'GET', path: /^\/api\/self-update$/ },
  { group: 'settings', method: 'POST', path: /^\/api\/self-update$/ },
  { group: 'settings', method: 'GET', path: /^\/api\/threads-settings$/ },
  { group: 'settings', method: 'POST', path: /^\/api\/threads-settings$/ },
  { group: 'settings', method: 'POST', path: /^\/api\/categories$/ },
  // T4b (#786): Team, Devices, starts and moves.
  { group: 'team', method: 'GET', path: TEAM_FILE_PATH, stream: true },
  { group: 'team', method: 'GET', path: /^\/api\/team(?:\/[^/]+)*$/ },
  { group: 'team', method: 'POST', path: /^\/api\/team(?:\/[^/]+)*$/ },
  { group: 'devices', method: 'GET', path: /^\/api\/nodes(?:\/(?:setup|relay\/setup|computer\/setup))?$/ },
  { group: 'devices', method: 'POST', path: /^\/api\/nodes(?:\/(?:setup|relay\/setup|computer\/setup))?$/ },
  { group: 'launch', method: 'GET', path: /^\/api\/launch\/options$/ },
  { group: 'launch', method: 'POST', path: /^\/api\/fs\/dirs$/, when: 'device' },
  { group: 'launch', method: 'POST', path: /^\/api\/launch$/ },
  { group: 'launch', method: 'POST', path: /^\/api\/launch\/[\w-]+\/(?:dismiss|trust|close)$/ },
  { group: 'moves', method: 'POST', path: /^\/api\/move$/, when: 'device', headMs: RELAY_MOVE_HEAD_MS },
  { group: 'moves', method: 'POST', path: /^\/api\/sleep$/, when: 'foreign' },
  { group: 'moves', method: 'POST', path: /^\/api\/archive$/, when: 'foreign' },
  { group: 'archive', method: 'GET', path: /^\/api\/archive$/ },
  { group: 'moves', method: 'POST', path: /^\/api\/schedule$/, when: 'foreign' },
  // What another machine's session has beside its own path (#1573), the owner's only: its tasks, its
  // files, a file sent with a message, its secret form (the node knows by its cards whose that is).
  // `open` acts on a screen, so the master refuses it: this computer's own copy of the path is not opened.
  { group: 'card', method: 'POST', path: /^\/api\/todos$/, when: 'foreign' },
  { group: 'card', method: 'POST', path: /^\/api\/fs\/(?:stat|preview|html|open)$/, when: 'foreign' },
  { group: 'card', method: 'GET', path: FS_BYTES, when: 'key', ownerOnly: true, token: true, stream: true },
  { group: 'card', method: 'GET', path: /^\/api\/fs\/html$/, when: 'key', ownerOnly: true, stream: true },
  { group: 'card', method: 'GET', path: UPLOAD_FILE_PATH, when: 'key', ownerOnly: true, stream: true },
  { group: 'card', method: 'POST', path: /^\/api\/upload$/, when: 'key', headMs: RELAY_MOVE_HEAD_MS },
  { group: 'secret', method: 'POST', path: /^\/api\/secret\/[0-9a-f]{12}$/ },
  { group: 'payload', method: 'GET', path: /^\/api\/board-slices$/, relayOnly: true },
  { group: 'cli', method: 'POST', path: /^\/api\/node-cli$/, relayOnly: true },
  { group: 'reveal', method: 'POST', path: /^\/api\/node-reveal$/, relayOnly: true },
  { group: 'viewer', method: 'POST', path: /^\/api\/node-viewer$/, relayOnly: true, noPage: true },
  // The NetSuite session store (#860, #897): the master holds it; a node checks its bridge's token first
  // (server/routes/ns-sessions.ts nsNodeRoute). Bodies are never logged, the path only.
  { group: 'ns-sessions', method: 'GET', path: /^\/api\/ns-sessions\/(?:entry|list)$/ },
  { group: 'ns-sessions', method: 'GET', path: /^\/api\/ns-sessions\/events$/, stream: true },
  {
    group: 'ns-sessions',
    method: 'POST',
    path: /^\/api\/ns-sessions\/(?:entry|touch|dead|lock|unlock|forget|notify)$/,
  },
  // Settings → The whole board on a node's page (#887): the master's own settings under a prefix,
  // so the node's routes of the same paths stay this computer's (MASTER_SCOPE).
  {
    group: 'master',
    method: 'GET',
    path: /^\/api\/master\/(?:board|owner-services|team\/confirm\/[\w-]{22})$/,
    relayOnly: true,
  },
  {
    group: 'master',
    method: 'POST',
    path: /^\/api\/master\/(?:settings|todos|owner-services|team\/confirm\/[\w-]{22})$/,
    relayOnly: true,
  },
]

/**
 * Settings -> The whole board (#887): a node's page asks for its master's own settings under this
 * prefix, which the node relays as the owner's and the master answers for a relayed owner only.
 */
export { MASTER_SCOPE_PREFIX }

/** The passkey's window for the master on a node's page (#887): the node holds it while [::1] is not its own. */
export const MASTER_CONFIRM_PATH = /^\/api\/master\/team\/confirm\//

/**
 * The master's paths the prefix reaches (#887), by method: its payload (the values Settings shows),
 * its Board settings and Tasks, Owner services, and the passkey's window for a node's page. Held to
 * this list on both sides, so the master never runs another path because a node named it.
 */
const MASTER_SCOPE: readonly { method: RelayMethod; path: RegExp }[] = [
  { method: 'GET', path: /^\/api\/board$/ },
  { method: 'POST', path: /^\/api\/settings$/ },
  { method: 'POST', path: /^\/api\/todos$/ },
  { method: 'GET', path: /^\/api\/owner-services$/ },
  { method: 'POST', path: /^\/api\/owner-services$/ },
  { method: 'GET', path: /^\/api\/team\/confirm\/[\w-]{22}$/ },
  { method: 'POST', path: /^\/api\/team\/confirm\/[\w-]{22}$/ },
]

/** The master's own path a prefixed one names (#887, its query kept), or null when the prefix does not reach it. */
export function masterScopePath(method: string, path: string): string | null {
  const raw = rawPathOf(path)
  if (!raw.startsWith(`${MASTER_SCOPE_PREFIX}/`)) return null
  const inner = `/api${raw.slice(MASTER_SCOPE_PREFIX.length)}`
  if (!MASTER_SCOPE.some(e => e.method === method && e.path.test(inner))) return null
  return `${inner}${path.slice(raw.length)}`
}

/**
 * Whether a body may go with the master's own path (#887): Tasks only as Settings sets them (the
 * board-wide mode, `op: 'settings'`), never a card's tasks; the other paths take theirs as they are.
 */
export function masterScopeBody(innerPath: string, body: string): boolean {
  if (innerPath !== '/api/todos') return true
  try {
    const parsed: unknown = JSON.parse(body)
    return !!parsed && typeof parsed === 'object' && (parsed as { op?: unknown }).op === 'settings'
  } catch {
    return false
  }
}

/** The decisions' path (#781), whose session keys the master reads as the node's own (relayedDecisions). */
export const DECISIONS_PATH = '/api/decisions'

/** The owner's agent switches (#216), whose bodies and answers name sessions (#1579). */
export const TEAM_AGENTS_PATH = '/api/team/agents'

/**
 * Whether a relayed write changes what the slices show at once (#784, #1574): a question, a start, a
 * schedule entry, a card's task or secret form (#1573), the mark of a Team master (#1579).
 */
export const relayedChange = (rawPath: string): boolean =>
  rawPath === DECISIONS_PATH ||
  rawPath === '/api/schedule' ||
  rawPath === '/api/todos' ||
  rawPath === TEAM_AGENTS_PATH ||
  rawPath === '/api/team/lane-word' ||
  // A thread write (#1680): the node's page hears of it now, not with the next round.
  /^\/api\/(?:launch|secret|threads)(?:\/|$)/.test(rawPath)

/**
 * A key as the node's page names it, as the master names it (#781): the node's own session's bare
 * key gets the device's prefix, the master's own (`@<selfId>:<key>` there, #904) loses its (#1569);
 * any other machine's stays. Null: not a key.
 */
export function relayedSessionKey(key: string, device: string, selfId = ''): string | null {
  if (!key || key.length > 1024 || hasUnprintable(key)) return null
  const at = parseNodeKey(key)
  if (at) return at.device === selfId ? at.key : key
  try {
    return nodeKey(device, key)
  } catch {
    return null
  }
}

/**
 * `/api/decisions` from node `device`'s page (#781): the body's `key` (a POST) or the query's
 * `session` (a GET) as the master names that session; the rest as it came. Null when the key is
 * not one.
 */
export function relayedDecisions(
  method: string,
  url: URL,
  body: unknown,
  device: string,
  selfId = '',
): { url: URL; body: unknown } | null {
  if (method === 'GET') {
    const session = url.searchParams.get('session')
    if (session === null) return { url, body }
    const key = relayedSessionKey(session, device, selfId)
    if (!key) return null
    const next = new URL(url)
    next.searchParams.set('session', key)
    return { url: next, body }
  }
  if (!isObject(body) || typeof body.key !== 'string') return { url, body }
  const key = relayedSessionKey(body.key, device, selfId)
  return key ? { url, body: { ...body, key } } : null
}

/** The threads' paths whose bodies and answers name sessions (#1569): the list and one thread, not its files or the stream. */
export const relayThreadsPath = (rawPath: string): boolean =>
  /^\/api\/threads(?:\/[^/]+)?$/.test(rawPath) && rawPath !== '/api/threads/events'

/**
 * A thread write from node `device`'s page as the master runs it (#1569): the session it is handed to
 * (`to` of a new one, `assignee`) as the master names it. Every other field as it came.
 */
export function masterThreadBody(body: unknown, device: string, selfId: string): unknown {
  return namedForMaster(body, ['to', 'assignee'], device, selfId)
}

/** A body from node `device`'s page, the sessions (`{ key }`) in these `fields` as the master names them. */
function namedForMaster(body: unknown, fields: readonly string[], device: string, selfId: string): unknown {
  if (!isObject(body)) return body
  const out = { ...body }
  for (const field of fields) {
    const at = out[field]
    if (!isObject(at) || typeof at.key !== 'string' || isOwnerServiceKey(at.key)) continue
    out[field] = { ...at, key: relayedSessionKey(at.key, device, selfId) ?? at.key }
  }
  return out
}

/**
 * The master's answer about threads as node `device`'s page names its sessions (#1569): the node's own
 * by their bare keys, the master's own under its id, as its cards there have them (#904): who a thread
 * is handed to, who wrote what, the sessions of a case.
 */
export function threadsAnswerForNode(raw: unknown, device: string, selfId: string): unknown {
  const named = (key: unknown): unknown => {
    if (typeof key !== 'string' || isOwnerServiceKey(key)) return key
    const at = parseNodeKey(key)
    if (at) return at.device === device ? at.key : key
    try {
      return nodeKey(selfId, key)
    } catch {
      return key // A key no machine's prefix can carry, or a master that knows no id of its own.
    }
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (!isObject(v)) return v
    const out = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v.kind === 'session' ? { ...out, key: named(v.key) } : out
  }
  const out = walk(raw)
  if (!isObject(out) || !isObject(out.case) || !Array.isArray(out.case.sessions)) return out
  const sessions = out.case.sessions.map(s => (isObject(s) ? { ...s, key: named(s.key) } : s))
  return { ...out, case: { ...out.case, sessions } }
}

/**
 * A change of the agent switches from node `device`'s page as the master runs it (#1579): the session
 * marked as a master, shared under a name or made the listener as the master names it. Every other field
 * as it came.
 */
export function masterAgentsBody(body: unknown, device: string, selfId: string): unknown {
  return namedForMaster(body, ['master', 'publishAlias', 'listener'], device, selfId)
}

/**
 * The master's answer about the agent switches as node `device`'s page names its sessions (#1579): the
 * listener and each session teammates can address, by the names its cards have (#904).
 */
export function agentsAnswerForNode(raw: unknown, device: string, selfId: string): unknown {
  if (!isObject(raw)) return raw
  const named = (at: unknown): unknown =>
    isObject(at) && typeof at.key === 'string' && !isOwnerServiceKey(at.key)
      ? { ...at, key: keyForNode(at.key, device, selfId) ?? at.key }
      : at
  return {
    ...raw,
    ...(isObject(raw.listener) && { listener: named(raw.listener) }),
    ...(Array.isArray(raw.exposed) && {
      exposed: raw.exposed.map(e => (isObject(e) ? { ...e, session: named(e.session) } : e)),
    }),
  }
}

/** The relay-only paths (RelayEntry.relayOnly), as the master answers them. */
export const BOARD_SLICES_PATH = '/api/board-slices'
/** Its query while a page is open on the node (#1605): the master looks for browser tabs then, as for a page of its own. */
export const SLICES_PAGE = '?page=1'
export const NODE_CLI_PATH = '/api/node-cli'
/**
 * A reveal on a node whose page went to its master (#841): a notification's session or
 * `board thread open`'s thread, shown on the master's pages, where the node's page now is.
 */
export const NODE_REVEAL_PATH = '/api/node-reveal'
/**
 * The ticket a node's board opens its window with (#755, services/web-open.ts): it shows the master
 * that the browser is on that node, whatever address it comes from.
 */
export const NODE_VIEWER_PATH = '/api/node-viewer'

/** What a node asks its master to show (#841): its own session by the key it knows, or a thread. */
export interface NotificationClick {
  clickedAt: number
  session: string | null
}
export type NodeReveal = { key: string; click?: NotificationClick } | { thread: string }

/**
 * A node's reveal as it came, or null: one of its own sessions by its bare key (the master puts
 * the node's prefix on it, so another machine's session is never named), or a thread's key.
 */
export function nodeRevealOf(raw: unknown): NodeReveal | null {
  if (!isObject(raw)) return null
  const { key, thread } = raw
  if (typeof key === 'string' && thread === undefined) {
    if (!key || key.length > 1024 || key.startsWith('@') || hasUnprintable(key)) return null
    if (!isObject(raw.click)) return { key }
    const { clickedAt, session } = raw.click
    if (
      typeof clickedAt !== 'number' ||
      !Number.isSafeInteger(clickedAt) ||
      (session !== null && (typeof session !== 'string' || session.length > 1024 || hasUnprintable(session)))
    )
      return null
    return { key, click: { clickedAt, session } }
  }
  if (typeof thread === 'string' && key === undefined)
    return thread && thread.length <= 128 && !hasUnprintable(thread) ? { thread } : null
  return null
}

/** The payload's master-run parts a node's page shows as the master has them (#780; threads since #797). */
export const BOARD_SLICE_KEYS = ['time', 'calendar', 'journal', 'presence', 'threads'] as const
export type BoardSliceKey = (typeof BOARD_SLICE_KEYS)[number]

/** The commands a sessionless terminal on a node runs on the master as the owner (#780). */
export const OWNER_CLI_COMMANDS: ReadonlySet<string> = new Set([
  'time',
  'cal',
  'journal',
  'presence',
  'away',
  'decisions',
  'cats',
  'agents',
  'list',
])

/**
 * `board thread`'s reads a sessionless terminal on a node runs on the master as the owner (#797): the
 * threads live there. Every write stays a session's.
 */
export const OWNER_THREAD_SUBS: ReadonlySet<string> = new Set(['list', 'show', 'brief', 'changes', 'link'])

/** Whether a sessionless terminal's command goes up as the owner's: one of OWNER_CLI_COMMANDS, or a thread read. */
export const ownerCliCommand = (cmd: string, argv: readonly unknown[]): boolean =>
  OWNER_CLI_COMMANDS.has(cmd) || (cmd === 'thread' && OWNER_THREAD_SUBS.has(String(argv[0] ?? '')))

/** A sessionless terminal's command as the node sends it up: the lane is the one its folder maps to there. */
export interface OwnerCli {
  cmd: string
  argv: string[]
  lane?: string
}

/** A sessionless terminal's command as the node sends it up, or null. */
export function ownerCliOf(raw: unknown): OwnerCli | null {
  if (!isObject(raw)) return null
  const { cmd, argv, lane } = raw
  if (typeof cmd !== 'string' || !Array.isArray(argv) || argv.length > 64) return null
  if (!ownerCliCommand(cmd, argv)) return null
  if (!argv.every(a => typeof a === 'string' && a.length <= 8192 && !a.includes('\0'))) return null
  if (
    lane !== undefined &&
    lane !== null &&
    (typeof lane !== 'string' || !lane || lane.length > 64 || hasUnprintable(lane))
  )
    return null
  return { cmd, argv: argv as string[], ...(typeof lane === 'string' && { lane }) }
}

/** Whether a request takes the master's file token in place of the node's, which stayed there (#1573). */
export const relayTokened = (method: string, rawPath: string): boolean =>
  RELAY_TABLE.some(e => e.token === true && e.method === method && e.path.test(rawPath))

/** Whether a path is one of the table's (#780). */
export const relayTablePath = (method: string, rawPath: string): boolean =>
  RELAY_TABLE.some(e => e.method === method && e.path.test(rawPath))

/**
 * The settings a relayed owner's request reaches past the master's localOnly (#780): those of the
 * features the master runs for every machine. Nothing else kept for the master's own computer, and
 * never a session's request.
 */
export const RELAY_OWNER_SETTINGS: ReadonlySet<string> = new Set([
  '/api/time-settings',
  '/api/calendar-settings',
  '/api/feature-settings',
  '/api/self-update',
  '/api/threads-settings',
])

/** Whether a relayed request by `who` passes the master's localOnly refusal for `rawPath`. */
export const relayOwnerSetting = (method: string, rawPath: string, who: RelayWho | undefined): boolean =>
  who?.kind === 'owner' && RELAY_OWNER_SETTINGS.has(rawPath) && relayTablePath(method, rawPath)

/**
 * What a request is to a terminal (#830) or the view of a browser tab (#1605): its screen as a stream, the
 * list of the tabs, or one that acts there (opens, closes, types, clicks).
 */
export type RelayTerm = 'stream' | 'tabs' | 'write'

/** What a request is to the relay: a path of the table, or another machine's session; `term`: its terminal, or its `browser`. */
export type RelayMatch =
  | { kind: 'table'; entry: RelayEntry }
  | { kind: 'keyed'; device: string; term?: RelayTerm; browser?: true }

/** What goes up of a terminal's or a browser view's requests, as a node's door takes them (core/node-door.ts): never `focus`. */
function termRest(area: string | undefined, method: string, rest: string): RelayTerm | null {
  if (area === 'browser') {
    if (method === 'GET') return rest === '/stream' ? 'stream' : rest === '/tabs' ? 'tabs' : null
    return method === 'POST' && rest === '/input' ? 'write' : null
  }
  if (area !== 'term') return null
  if (method === 'GET') return /^\/(?:agent|shell)\/stream$/.test(rest) ? 'stream' : null
  return method === 'POST' && /^\/(?:agent|shell)\/(?:open|close|input)$/.test(rest) ? 'write' : null
}

/**
 * The relay's reading of a request (its path as it came, no query), or null when it is not the
 * relay's. `skip(device)`: a device whose session keys stay here (this node itself, a node of this
 * board's own when it is a master too).
 */
export function relayMatch(method: string, rawPath: string, skip: (device: string) => boolean): RelayMatch | null {
  if (method !== 'GET' && method !== 'POST') return null
  const entry = RELAY_TABLE.find(e => e.method === method && e.path.test(rawPath))
  if (entry) return { kind: 'table', entry }
  const keyed = keyedPath(rawPath)
  if (!keyed || skip(keyed.device)) return null
  if (keyed.area === 'session') return { kind: 'keyed', device: keyed.device }
  // The buttons of a start on another machine (#1574), as its own page's: core/node-door.ts.
  if (keyed.area === 'launch')
    return method === 'POST' && /^\/(?:dismiss|trust|close)$/.test(keyed.rest)
      ? { kind: 'keyed', device: keyed.device }
      : null
  const term = termRest(keyed.area, method, keyed.rest)
  return term && { kind: 'keyed', device: keyed.device, term, ...(keyed.area === 'browser' && { browser: true }) }
}

/** The request headers that go up: what the master's routes read. Never a cookie, Origin or Authorization. */
export const RELAY_REQUEST_HEADERS: readonly string[] = [
  'content-type',
  'accept',
  'last-event-id',
  'range',
  'x-board',
  'x-filename',
  'x-unpack',
  'x-sha256',
  // The MokuTab bridge's client line for the store's log (#860); never its token.
  'x-ns-store-client',
  // The order of a terminal's keys sent ahead of each other's answers (#830), said back in the answer.
  'x-term-order',
  'x-browser-order',
]

/** The answer headers that come back. */
export const RELAY_ANSWER_HEADERS: readonly string[] = [
  'content-type',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'content-security-policy',
  'cache-control',
  'x-content-type-options',
  'retry-after',
  'x-term-order',
  'x-browser-order',
]

/** The header a caller names the session it is with. */
export const SESSION_HEADER = 'x-board-session'
/** The header a caller keys a write with; one the node makes when there is none. */
export const IDEMPOTENCY_HEADER = 'idempotency-key'

/** A body this large or smaller rides in the request event; a larger one the master fetches. */
export const RELAY_INLINE_BYTES = 64 * 1024
/** The largest request body the node takes (the master's routes take 192 KB). */
export const RELAY_BODY_MAX = 1024 * 1024

export const relayBodyMax = (method: string, raw: string): number =>
  method === 'POST' && UPLOAD_PATHS.has(raw) ? MAX_UPLOAD : RELAY_BODY_MAX
/** The largest answer that is not a stream. */
export const RELAY_ANSWER_MAX = 4 * 1024 * 1024
/** The largest stream chunk, before base64. */
export const RELAY_CHUNK_MAX = 512 * 1024

/** The refusals and failures, as the caller reads them. */
export const RELAY_ERRORS = {
  offline: 'node-master-offline',
  timeout: 'master-relay-timeout',
  owner: 'master-relay-owner',
  session: 'master-relay-session',
  sessionWrite: 'master-relay-session-write',
  sessionTerm: 'master-relay-session-terminal',
  sessionBrowser: 'master-relay-session-browser',
  sessionFile: 'master-relay-session-file',
  remote: 'master-relay-remote',
  path: 'master-relay-path',
  loop: 'master-relay-loop',
  busy: 'master-relay-busy',
  tooBig: 'master-relay-too-big',
  unknown: 'master-relay-unknown',
  idemMismatch: 'master-relay-idempotency-mismatch',
  badIdem: 'master-relay-bad-idempotency-key',
} as const

/** The plain reason beside each code. */
export const RELAY_MESSAGES: Readonly<Record<string, string>> = {
  [RELAY_ERRORS.offline]:
    'The master board is not reachable from this computer now. This is served by the master; try again once it is back.',
  [RELAY_ERRORS.timeout]: 'The master board did not answer in time.',
  [RELAY_ERRORS.owner]:
    "The master's owner turned off requests from this computer (nodes.devices.<id>.owner: false in the master's config.json).",
  [RELAY_ERRORS.session]: 'The session named in X-Board-Session is not a session of this computer.',
  [RELAY_ERRORS.sessionWrite]: 'A session reads through the relay but does not write: use board thread in the session.',
  [RELAY_ERRORS.sessionTerm]: "Another machine's terminal opens from the board's page only, not for a session.",
  [RELAY_ERRORS.sessionBrowser]: "Another machine's browser opens from the board's page only, not for a session.",
  [RELAY_ERRORS.sessionFile]: "Another machine's files open from the board's page only, not for a session.",
  [RELAY_ERRORS.remote]: "This is served by the master board: open it on this computer's own page or on the master.",
  [RELAY_ERRORS.path]: 'The master does not take this path from a node.',
  [RELAY_ERRORS.loop]: "A node's own session is not asked through its master.",
  [RELAY_ERRORS.busy]: 'Too many requests from this computer at once.',
  [RELAY_ERRORS.unknown]:
    'The link to the master went before its answer: the write may or may not have been done. Check before trying again, or retry with the same Idempotency-Key.',
  [RELAY_ERRORS.badIdem]: 'Idempotency-Key is 1 to 64 letters, digits, "-" or "_".',
  [RELAY_ERRORS.idemMismatch]: 'This Idempotency-Key was used for another request.',
  [RELAY_ERRORS.tooBig]: 'The request or its answer is too large for the relay.',
}

/** A relay refusal or failure as its JSON body. */
export const relayError = (code: string): { ok: false; error: string; message: string } => ({
  ok: false,
  error: code,
  message: RELAY_MESSAGES[code] ?? code,
})

export type RelayWho = { kind: 'owner' } | { kind: 'session'; key: string }

export interface RelayRequest {
  id: string
  method: RelayMethod
  /** The path as it came, with its query. */
  path: string
  headers: Record<string, string>
  who: RelayWho
  /** A write's idempotency key. */
  idem?: string
  /** The body, base64, when it rides inline. */
  body?: string
  /** The body is fetched from the node. */
  hasBody?: true
  /** A fetched body's SHA-256 (hex): what the master checks it by and keys a write with. */
  bodySha?: string
  /** When the node sent it, by its own clock: told for a terminal's keys and a browser tab's input, never done late (#1605). */
  at?: number
}

export interface RelayHead {
  status: number
  headers: Record<string, string>
  /** The whole body, base64, when `more` is not set. */
  body?: string
  /** The body follows as stream chunks. */
  more?: true
}

export interface RelayChunk {
  data?: string
  done?: true
  error?: string
}

/** A relay id: a request's, also its stream's. */
const ID = /^[A-Za-z0-9_-]{8,64}$/
export const isRelayId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)
/** An idempotency key: the uplink's call id rule (core/node-uplink.ts). */
const IDEM = /^[A-Za-z0-9_-]{1,64}$/
export const isIdemKey = (v: unknown): v is string => typeof v === 'string' && IDEM.test(v)
const B64 = /^[A-Za-z0-9+/]*={0,2}$/
const isB64 = (v: unknown, maxBytes: number): v is string =>
  typeof v === 'string' && v.length % 4 === 0 && v.length <= Math.ceil(maxBytes / 3) * 4 && B64.test(v)
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** The longest path, with its query, a request may carry. */
export const RELAY_PATH_MAX = 4096
const HEADER_VALUE_MAX = 4096

/** Only `names`, each a short printable string. */
function headersOf(raw: unknown, names: readonly string[]): Record<string, string> | null {
  if (raw === undefined) return {}
  if (!isObject(raw)) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    const name = k.toLowerCase()
    if (!names.includes(name)) continue
    if (typeof v !== 'string' || v.length > HEADER_VALUE_MAX || /[\r\n\0]/.test(v)) return null
    out[name] = v
  }
  return out
}

function whoOf(raw: unknown): RelayWho | null {
  if (!isObject(raw)) return null
  if (raw.kind === 'owner') return { kind: 'owner' }
  if (
    raw.kind === 'session' &&
    typeof raw.key === 'string' &&
    raw.key &&
    raw.key.length <= 1024 &&
    !hasUnprintable(raw.key)
  )
    return { kind: 'session', key: raw.key }
  return null
}

/** A request as it came on the stream, or null. */
export function relayRequestOf(raw: unknown): RelayRequest | null {
  if (!isObject(raw)) return null
  const { id, method, path, headers, who, idem, body, hasBody, bodySha, at } = raw
  if (!isRelayId(id) || (method !== 'GET' && method !== 'POST')) return null
  if (
    typeof path !== 'string' ||
    !(path.startsWith('/api/') || UPLOAD_FILE_PATH.test(rawPathOf(path))) ||
    path.length > RELAY_PATH_MAX ||
    /[\s\0#]/.test(path) ||
    !plainPath(rawPathOf(path))
  )
    return null
  const h = headersOf(headers, RELAY_REQUEST_HEADERS)
  const w = whoOf(who)
  if (!h || !w) return null
  if (idem !== undefined && !isIdemKey(idem)) return null
  if (body !== undefined && !isB64(body, RELAY_INLINE_BYTES)) return null
  if (hasBody !== undefined && hasBody !== true) return null
  if (body !== undefined && hasBody) return null
  if (hasBody !== true ? bodySha !== undefined : typeof bodySha !== 'string' || !/^[0-9a-f]{64}$/.test(bodySha))
    return null
  if (at !== undefined && !Number.isSafeInteger(at)) return null
  return {
    id,
    method,
    path,
    headers: h,
    who: w,
    ...(idem !== undefined && { idem }),
    ...(body !== undefined && { body }),
    ...(hasBody === true && { hasBody: true as const, bodySha: bodySha as string }),
    ...(at !== undefined && { at: at as number }),
  }
}

/** An answer's head as the master posted it, or null. */
export function relayHeadOf(raw: unknown): RelayHead | null {
  if (!isObject(raw)) return null
  const { status, headers, body, more } = raw
  if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599) return null
  const h = headersOf(headers, RELAY_ANSWER_HEADERS)
  if (!h) return null
  if (more !== undefined && more !== true) return null
  if (body !== undefined && (more || !isB64(body, RELAY_ANSWER_MAX))) return null
  return {
    status: status as number,
    headers: h,
    ...(body !== undefined && { body }),
    ...(more === true && { more: true as const }),
  }
}

/** A stream chunk as the master posted it, or null. */
export function relayChunkOf(raw: unknown): RelayChunk | null {
  if (!isObject(raw)) return null
  const { data, done, error } = raw
  if (data !== undefined && !isB64(data, RELAY_CHUNK_MAX)) return null
  if (done !== undefined && done !== true) return null
  if (error !== undefined && (typeof error !== 'string' || error.length > 1024)) return null
  return {
    ...(data !== undefined && { data }),
    ...(done === true && { done: true as const }),
    ...(error !== undefined && { error }),
  }
}

/** A session, its terminal or its browser, the master's own by the bare key masterPath leaves too. */
const ONE_SESSION = /^\/api\/(session|term|browser)\/([^/]+)(\/.*)?$/

/** A Windows file from its drive on, each name one that Windows keeps as it is: none of dots, none that ends in a dot or a space. */
const WINDOWS_FILE = /^[A-Za-z]:(?:\\[^\\/:*?"<>|]*[^\\/:*?"<>|. ])+$/

/**
 * Whether a key's segment names a pi session of a Windows computer, whose key is its file (#1485): the
 * one key with backslashes. In the one spelling the page and nodePath write it, with every one encoded.
 */
function windowsPi(segment: string): boolean {
  try {
    const key = decodeURIComponent(segment)
    const file = parseNodeKey(key)?.key ?? key
    return (
      encodeURIComponent(key) === segment && /\.jsonl$/i.test(file) && WINDOWS_FILE.test(file) && !hasUnprintable(file)
    )
  } catch {
    // A broken escape, or half of a character pair, which has no encoding.
    return false
  }
}

/**
 * Whether a path (as it came, no query) is dispatched as it reads: no backslash but in the key of a
 * Windows pi session, no "." or ".." segment in any spelling, nothing a URL parser would fold into
 * another path. The master holds a node's path to the table only once it is plain, so the path it
 * checks is the path it runs.
 */
export function plainPath(raw: string): boolean {
  const one = ONE_SESSION.exec(raw)
  // Such a key is looked at by itself, the rest of its path as every other.
  if (one && windowsPi(one[2] ?? '')) return staysPath(raw) && plainPath(`/api/${one[1]}/key${one[3] ?? ''}`)
  if (raw.includes('\\') || /%5c/i.test(raw)) return false
  // A letter, digit or -._~ spelled as %XX reads as another path to a string route
  // (`/api/threads/%65vents` is `/api/threads/events`): one spelling only.
  for (const m of raw.matchAll(/%([0-9a-f]{2})/gi))
    if (/[A-Za-z0-9\-._~]/.test(String.fromCharCode(Number.parseInt(m[1] ?? '', 16)))) return false
  for (const seg of raw.split('/')) {
    let word: string
    try {
      word = decodeURIComponent(seg)
    } catch {
      return false
    }
    if (word === '.' || word === '..') return false
  }
  return staysPath(raw)
}

/** The path without its query, as the table tests it. */
export const rawPathOf = (path: string): string => {
  const q = path.indexOf('?')
  return q < 0 ? path : path.slice(0, q)
}

/** The other machine's session a query names by its `key` (#1573), or null. */
export const queryKey = (search: string): { device: string; key: string } | null =>
  deviceKey(new URLSearchParams(search).get('key'))

/**
 * The path the master runs for a keyed request: a key of the master's own device loses its
 * prefix (the master knows its own sessions by their bare keys); any other stays for the node proxy.
 * One in the query (#1573) goes whole: the master's routes read its own files by their paths alone.
 */
export function masterPath(path: string, selfId: string): string {
  if (!selfId) return path
  const raw = rawPathOf(path)
  const search = path.slice(raw.length)
  const keyed = keyedPath(raw)
  if (keyed) return keyed.device === selfId ? `${nodePath(keyed)}${search}` : path
  const named = RELAY_TABLE.some(e => e.when === 'key' && e.path.test(raw)) ? queryKey(search) : null
  return named?.device === selfId ? `${raw}${nodeQuery(new URLSearchParams(search), ['key'])}` : path
}

/**
 * Whether the master runs a relayed request at this path (no query), masterPath's: the last look before
 * its routes. `term`: what the relay matched it as; a terminal's or a browser's path is for that alone.
 */
export function relayRuns(method: string, rawPath: string, term?: RelayTerm): boolean {
  if (!plainPath(rawPath)) return false
  const one = ONE_SESSION.exec(rawPath)
  if (term || (one && one[1] !== 'session')) return !!term && termRest(one?.[1], method, one?.[3] ?? '') === term
  return one !== null || relayMatch(method, rawPath, () => false) !== null
}

// ---------------------------------------------------------------- T4b (#786)

/** The bulk routes' field of session keys, as the board's own routes read them. */
export const BULK_FIELD: Readonly<Record<string, 'targets' | 'keys'>> = {
  '/api/move': 'targets',
  '/api/sleep': 'targets',
  '/api/archive': 'keys',
}

/** The routes whose JSON body names its one session by `key` (#1573): its tasks, and its files (RELAY_TABLE). */
export const relayCardBody = (path: string): boolean =>
  path === '/api/todos' || /^\/api\/fs\/(?:stat|preview|html|open)$/.test(path)

/**
 * Whether a body-gated entry (RelayEntry.when) goes up for this body (#786): a move to a device
 * other than this computer (`local`) or of another machine's session here, or a request
 * naming a session of another machine than `self`. Anything else, a body that is no JSON object too, stays with this board's own route.
 */
export function relayBodyWants(when: 'device' | 'foreign', path: string, body: unknown, self: string): boolean {
  if (!isObject(body)) return false
  if (path === '/api/schedule' || relayCardBody(path)) {
    // Tasks' board-wide setting is this board's own (Settings), whatever else the body has.
    if (path === '/api/todos' && body.op === 'settings') return false
    const at = deviceKey(path === '/api/schedule' && body.op !== 'cancel-all' ? body.id : body.key)
    return !!at && at.device !== self
  }
  const field = BULK_FIELD[path]
  const list = field && Array.isArray(body[field]) ? (body[field] as unknown[]) : []
  const foreign = list.some(t => {
    const at = typeof t === 'string' ? parseNodeKey(t) : null
    return !!at && at.device !== self
  })
  if (when === 'foreign') return foreign
  // A profile move naming another machine's session relays to the master; local-only stays here (#994).
  if (path === '/api/move' && typeof body.profile === 'string' && body.profile !== '' && !body.device) return foreign
  if (typeof body.device !== 'string' || body.device === '') return false
  // A move here (`local`) of another machine's session pulls it to this computer: the master moves it.
  return body.device !== 'local' || foreign
}

/**
 * A bulk body as a node sends it up (#786): each of its own sessions (`own`, by key, session id,
 * pane or name, one match only) named by its prefixed key, which the master's node proxy hands back
 * to this node; a move's device `local` (this computer) by this node's id. What it does not know
 * goes as it came, for the master to read.
 */
export function nodeBulkBody(
  path: string,
  body: Record<string, unknown>,
  self: string,
  own: (target: string) => string | null,
): Record<string, unknown> {
  const field = BULK_FIELD[path]
  if (!field || !Array.isArray(body[field])) return body
  const list = (body[field] as unknown[]).map(t => {
    if (typeof t !== 'string' || !t || parseNodeKey(t)) return t
    const key = own(t)
    if (!key) return t
    try {
      return nodeKey(self, key)
    } catch {
      return t
    }
  })
  return {
    ...body,
    [field]: list,
    ...(path === '/api/move' && body.device === 'local' && { device: self }),
  }
}

/**
 * A bulk body as the master runs it (#786): a key with the master's own prefix loses it (the
 * master knows its own sessions by their bare keys), and a move to the master's own id is a move
 * to `local`. Every other key keeps its prefix for the node proxy.
 */
export function masterBulkBody(path: string, body: unknown, selfId: string): unknown {
  const field = BULK_FIELD[path]
  if (!field || !isObject(body) || !selfId) return body
  const list = Array.isArray(body[field])
    ? (body[field] as unknown[]).map(t => {
        const at = typeof t === 'string' ? parseNodeKey(t) : null
        return at && at.device === selfId ? at.key : t
      })
    : body[field]
  return {
    ...body,
    [field]: list,
    ...(path === '/api/move' && body.device === selfId && { device: 'local' }),
  }
}

/**
 * `/api/schedule` as the master runs it (#997): a prefixed entry id (`cancel`) or session key
 * (`cancel-all`) of the master's own device loses its prefix; any other stays for the node proxy.
 */
export function masterScheduleBody(body: unknown, selfId: string): unknown {
  if (!isObject(body) || !selfId) return body
  const field = body.op === 'cancel-all' ? 'key' : 'id'
  const at = typeof body[field] === 'string' ? parseNodeKey(body[field] as string) : null
  if (!at || at.device !== selfId) return body
  return { ...body, [field]: at.key }
}

/** A body of relayCardBody's routes as the master runs it (#1573): a key of its own loses its prefix. */
export function masterCardBody(body: unknown, selfId: string): unknown {
  const at = isObject(body) ? deviceKey(body.key) : null
  return at && at.device === selfId ? { ...(body as object), key: at.key } : body
}

/**
 * Team for a relayed owner (#786): every /api/team path as at the computer (the machines are one
 * mesh), but the passkey's own window and its list's changes, which sign on the master's screen.
 * A send that waits for the passkey answers 428 with `where: 'computer'` there (the request is
 * from away), and the owner confirms it on the master.
 */
export const relayOwnerTeam = (method: string, rawPath: string): boolean =>
  /^\/api\/team(?:\/[^/]+)*$/.test(rawPath) &&
  !/^\/api\/team\/confirm\/[^/]+$/.test(rawPath) &&
  !(method !== 'GET' && rawPath === '/api/team/passkeys')

/** Devices and its setup forms (#786): a master's alone, which it answers a relayed owner (never a session). */
export const relayDevicesPath = (rawPath: string): boolean =>
  /^\/api\/nodes(?:\/(?:setup|relay\/setup|computer\/setup))?$/.test(rawPath)

/** Maps a device id from a node's page (`local` -> `device`, master's `selfId` -> `local`). */
export const masterDeviceId = (id: string, device: string, selfId: string): string =>
  id === 'local' ? device : id === selfId ? 'local' : id

/**
 * `/api/launch` and `/api/fs/dirs` bodies from node `device`'s page in the master's terms (#948):
 * `local` becomes `device`, the master's own id `selfId` becomes `local`.
 */
export function masterLaunchBody(body: unknown, device: string, selfId: string): unknown {
  if (!isObject(body) || !device || !selfId) return body
  let next: Record<string, unknown> | null = null
  if (typeof body.device === 'string' && body.device) {
    next = { ...body, device: masterDeviceId(body.device, device, selfId) }
  }
  if (isObject(body.pin) && typeof body.pin.device === 'string' && body.pin.device) {
    next = { ...(next ?? body), pin: { device: masterDeviceId(body.pin.device, device, selfId) } }
  }
  return next ?? body
}

/**
 * Devices' `POST /api/nodes` from node `device`'s page as the master runs it (#786): that page
 * names itself `local` and the master by its id (core/board-slices.ts devicesForNode), so a device
 * id (`id`, and `ids` of a new order) is read the master's way: `local` is `device`, the master's
 * own id is `local`. Every other field as it came.
 */
export function masterNodesBody(body: unknown, device: string, selfId: string): unknown {
  if (!isObject(body) || !device || !selfId) return body
  const id = (v: unknown): unknown => (typeof v === 'string' ? masterDeviceId(v, device, selfId) : v)
  return {
    ...body,
    ...(typeof body.id === 'string' && { id: id(body.id) }),
    ...(Array.isArray(body.ids) && { ids: body.ids.map(id) }),
  }
}

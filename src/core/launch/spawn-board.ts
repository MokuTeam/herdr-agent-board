// spawn-agent asks the board (#505, docs/design/nodes 8.5), the logic without the network: which
// starts the board may place, the request spawn-agent posts for one, and what the board's payload
// says became of it, as the line spawn-agent prints. services/launch/spawn-board.ts asks.
import { AGY_AGENT, isAgySession } from '../agy.ts'
import { CODEX_AGENT, isCodexSession } from '../codex.ts'
import { LOCAL, nodeKey, parseNodeKey } from '../nodes.ts'
import { isPiItem, piSessionId } from '../pi.ts'
import type { Item, LaunchView, Translator } from '../types.ts'
import { deviceName, dialogAgent, refusalText } from './place-text.ts'
import type { SpawnOptions } from './spawn-args.ts'

/**
 * Whether the placer may take this start: a new session an agent asks for. Not a resume, a fork,
 * a start in a pane, a Workdesk worker, nor a start that names its session id or its profile
 * folder (the board's own launcher calling, --session-id, --config-dir, --keep-env). --trust goes
 * with the start (#798, #898): the board that runs it answers the folder-trust dialog for its own
 * folder, as spawn-agent does, for Claude and Antigravity. Codex goes only with --device (#831): without
 * it the start stays here, where spawn-agent records the trust in config.toml; with pi it stays here.
 */
export const placeable = (o: SpawnOptions): boolean =>
  o.resume === undefined &&
  o.fork === undefined &&
  o.pane === undefined &&
  !o.workdeskWorker &&
  o.sessionId === undefined &&
  o.configDir === undefined &&
  !o.keepEnv &&
  (!o.trust || o.agent === undefined || o.agent === AGY_AGENT || (o.agent === CODEX_AGENT && o.device !== undefined))

/** The session that runs spawn-agent, as the board shows it: by its session id, else by its herdr pane. */
export function callerOf(items: readonly Item[], env: Record<string, string | undefined>): Item | undefined {
  const own = env.CLAUDE_CODE_SESSION_ID || env.ANTIGRAVITY_CONVERSATION_ID || env.CODEX_THREAD_ID
  const pane = env.HERDR_PANE_ID
  const here = items.filter(i => !i.device)
  return (
    (own ? here.find(i => i.key === own || i.session === own) : undefined) ??
    (pane ? here.find(i => i.pane === pane) : undefined)
  )
}

/** What the request names beside the options: the facts spawn-agent found here. */
export interface BoardStartFacts {
  /** The folder, absolute. */
  cwd: string
  message: string
  workspace: { id: string; label?: string }
  /** The caller's lane; absent: the board's 'other'. */
  category?: string
  /** Its sub-lane inside `category` (#1251), only while sub-lanes are on. */
  subLane?: string
  /** The profile the start is in, as spawn-agent decides it here (core/profiles.ts spawnEnv). */
  profile?: string
  /** The caller's card, when its profile is that one: the board would refuse a parent of another. */
  parent?: string
}

/** `POST /api/launch` for a start an agent asks for: `byHand: false`, so with every device full it waits. */
export function launchBody(o: SpawnOptions, f: BoardStartFacts): Record<string, unknown> {
  return {
    name: o.name,
    cwd: f.cwd,
    ...(o.newFolder && { newFolder: true }),
    ...(o.label?.trim() && { label: o.label.trim() }),
    message: f.message,
    workspace: f.workspace,
    ...(f.category && { category: f.category }),
    ...(f.category && f.subLane && { subLane: f.subLane }),
    ...(f.profile && { profile: f.profile }),
    ...(f.parent && { parent: f.parent }),
    ...(o.model && { model: o.model }),
    ...(o.agent && { agent: o.agent }),
    // --trust (#798): read only while the board places.
    ...(o.trust && { trust: true }),
    // --device (#760): the board's "Where", read only while it has `nodes`.
    ...(o.device && { pin: { device: o.device } }),
    byHand: false,
  }
}

/** A folder as spawn-agent was given it, trimmed and unquoted: one of another machine, not resolved here. */
export const writtenDir = (p: string): string =>
  String(p)
    .trim()
    .replace(/^["']|["']$/g, '')

/**
 * The device --device names (#760), as the board's payload lists its devices: `local`, or the
 * master's own id (the local row's `selfId`), is the board's own computer; another id must be a
 * device of the board that is not revoked and whose link is online. Throws with what is wrong.
 */
export function pinnedDevice(devices: unknown, asked: string): string {
  if (asked === LOCAL) return LOCAL
  const list = Array.isArray(devices)
    ? devices.filter((d): d is Record<string, unknown> => typeof d === 'object' && d !== null)
    : []
  if (list.some(d => d.id === LOCAL && d.selfId === asked)) return LOCAL
  const found = list.find(d => d.id === asked)
  if (!found) {
    const known = list.map(d => (d.id === LOCAL && typeof d.selfId === 'string' ? d.selfId : String(d.id)))
    throw new Error(
      `--device ${asked}: the board has no such device${known.length ? ` (it has ${known.join(', ')}; local is the board's own computer)` : ''}`,
    )
  }
  if (found.revoked) throw new Error(`--device ${asked}: the device was taken off the board`)
  const link = typeof found.link === 'object' && found.link !== null ? (found.link as { state?: unknown }) : null
  if (link?.state !== 'online')
    throw new Error(
      `--device ${asked}: the device is ${typeof link?.state === 'string' ? link.state : 'not connected'}, so the start cannot go there now`,
    )
  return asked
}

/** The start as spawn-agent follows it: the launch's id, the session id the board gave it, and what was seen so far. */
export interface Followed {
  id: string
  session: string | null
  name: string
  /** The device the placer sent it to, once a payload said. */
  device: string | null
  /** The launch was in a payload once: one that is gone and left nothing was taken off the board. */
  seen: boolean
  /** Started with --trust (#805): the board that runs it answers the folder-trust dialog itself. */
  trust?: boolean
  /** How many payloads showed it at that dialog with no answer yet. */
  looks?: number
  /** An agent that makes its own id, called done by its node with none yet (#1560): its pane, in how many payloads. */
  nameless?: { agent: string; pane: string | null; looks: number }
}

/**
 * What became of the start. `pending`: not yet (with what was learnt); `here`: it ran on this
 * computer, in that pane (herdr's name for it is asked after); `printed`: the line, exit 0;
 * `failed`: the reason, exit 1.
 */
export type Outcome =
  | { kind: 'pending'; device: string | null; seen: boolean; looks?: number; nameless?: Followed['nameless'] }
  | { kind: 'here'; pane: string; agent: string }
  | { kind: 'printed'; line: string }
  | { kind: 'failed'; error: string }

const DIALOG = new Set(['trust', 'waiting'])

/**
 * How many payloads, about a second apart, may show a --trust start at the trust dialog before it is
 * the owner's: the board answers within a few seconds, or not at all (the cursor not found, an older
 * node that does not know --trust).
 */
const TRUST_LOOKS = 15

/** The agents that take no id from the board, but make their own (#1560, #1567), and whether an id can be one. */
const OWN_ID = new Map([
  [AGY_AGENT, isAgySession],
  [CODEX_AGENT, isCodexSession],
])
export const makesOwnId = (agent: string | undefined): agent is string => !!agent && OWN_ID.has(agent)

/** How many payloads, about a second apart, may show such a start done without its id: herdr says it a moment later. */
export const ID_LOOKS = 15
/** The same for one start: Codex has no id before its first prompt, so one with no first `message` is not waited for. */
export const idLooks = (agent: string, message: string | undefined): number =>
  agent === CODEX_AGENT && !message?.trim() ? 1 : ID_LOOKS

/**
 * The id such a session gave itself: by its launch's `key`, else by the item in its pane. Null when
 * neither shows one yet; a pane that a sleeper had goes by the sleeper's id until then.
 */
export function ownIdOf(
  items: readonly Item[],
  device: string | null,
  l: { agent: string; pane: string | null; key?: string | null },
): string | null {
  const there = items.find(
    i => (i.device ?? null) === device && !!l.pane && i.pane === l.pane && i.agent === l.agent && !i.sleeping,
  )
  for (const k of [l.key, there?.key]) {
    if (!k || items.some(i => i.key === k && i.unnamed)) continue
    const id = parseNodeKey(k)?.key ?? k
    if (OWN_ID.get(l.agent)?.(id)) return id
  }
  return null
}

/** Whether the board that runs it answers the dialog itself (--trust, #805): not the owner's yet. */
const answering = (l: LaunchView, f: Followed): boolean =>
  !!f.trust && l.state === 'trust' && (l.step === 'trusting' || (f.looks ?? 0) < TRUST_LOOKS)

/** The dialog a start waits for, as far as its card knows (#1407): ': folder trust', else ''. */
function dialogOf(l: LaunchView, items: readonly Item[]): string {
  if (l.state === 'trust') return `: ${l.trustTarget?.scope ?? 'folder'} trust`
  const item = items.find(
    i => i.device === l.device && ((!!l.key && i.key === l.key) || (!!l.pane && i.pane === l.pane)),
  )
  return item?.attention === 'decision' && !item.tool?.pending && item.question ? `: ${item.question}` : ''
}

/** Whether a node's item is this session: its key there, its session id, or pi's file named after it. */
function ofSession(i: Item, session: string): boolean {
  const own = parseNodeKey(i.key)?.key ?? i.key
  const sid = parseNodeKey(i.session ?? '')?.key ?? i.session
  return own === session || sid === session || (isPiItem({ ...i, session: sid }) && piSessionId(sid) === session)
}

/** The node that shows the session, by its own launch or its item; null when none does. */
function deviceOf(items: readonly Item[], launches: readonly LaunchView[], session: string): string | null {
  const theirs = launches.find(l => !!l.device && parseNodeKey(l.id)?.key === session)
  return theirs?.device ?? items.find(i => !!i.device && ofSession(i, session))?.device ?? null
}

/**
 * The line for a start the placer sent to a node: its key there is the agent to address. With no
 * `session` (one that makes its own id and did not say it in time) it names none: its name is the address.
 */
export function nodeLine(device: string, pane: string | null, session: string | null, name: string): string {
  const at = pane || session
  const where = at ? `pane=@${device}:${at} name=${name}` : `name=${name}`
  return session
    ? `${where} agent=${nodeKey(device, session)} device=${device} session=${session}`
    : `${where} device=${device}`
}

/** The line for a start that waits in the placer's queue: what it waits on, as a device and a kind. */
export function queuedLine(l: Pick<LaunchView, 'id' | 'place'>, name: string): string {
  const wait = l.place?.wait
  const turned = l.place?.turned?.[0]
  const why = wait ? `${wait.device}:${wait.kind}` : turned ? `${turned.device}:${turned.error}` : 'none'
  return `queued=${l.id} name=${name} waiting=${why}`
}

/** What the board's payload (its items, launches and devices) says of the start. */
export function outcomeOf(
  payload: { items?: unknown; launches?: unknown; devices?: unknown },
  f: Followed,
  t: Translator,
): Outcome {
  const items = Array.isArray(payload.items) ? (payload.items as Item[]) : []
  const launches = Array.isArray(payload.launches) ? (payload.launches as LaunchView[]) : []
  const devices = Array.isArray(payload.devices)
    ? payload.devices.flatMap(d =>
        typeof d === 'object' &&
        d !== null &&
        typeof (d as { id?: unknown }).id === 'string' &&
        typeof (d as { title?: unknown }).title === 'string'
          ? [
              {
                id: (d as { id: string }).id,
                title: (d as { title: string }).title,
                ...(typeof (d as { selfId?: unknown }).selfId === 'string' && {
                  selfId: (d as { selfId: string }).selfId,
                }),
              },
            ]
          : [],
      )
    : undefined
  const own = launches.find(l => l.id === f.id && !l.device)
  const seen = f.seen || !!own
  const session = f.session
  // While the board shows its own launch, that says where it goes: a node that turned it away is no
  // longer it (the placer may run it here). Once the node shows it the launch is gone from the
  // board's list, and the node's own launch or item, found by the session, names the device.
  const device = own ? (own.place?.device ?? null) : (f.device ?? (session ? deviceOf(items, launches, session) : null))
  if (own) {
    if (own.state === 'queued') return { kind: 'printed', line: queuedLine(own, f.name) }
    if (own.state === 'failed') {
      const why = own.place?.refuse
        ? refusalText(own.place.refuse, t, devices)
        : own.place?.queueFull
          ? t('place.queueFull')
          : own.error
      return { kind: 'failed', error: why || 'the board could not start it: see its card on the board' }
    }
    if (answering(own, f)) return { kind: 'pending', device, seen, looks: (f.looks ?? 0) + 1 }
    if (DIALOG.has(own.state)) {
      const title = dialogAgent(own.agent)
      return {
        kind: 'failed',
        error: `${title} in ${own.pane ?? 'its tab'} waits for a dialog${dialogOf(own, items)}. Answer it on its card on the board, which finishes the start.`,
      }
    }
  }
  if (device && session) {
    const key = nodeKey(device, session)
    const label = deviceName(device, t, devices)
    const theirs = launches.find(l => l.device === device && l.id === key)
    if (theirs?.state === 'failed')
      return { kind: 'failed', error: `on ${label}: ${theirs.error || 'the start failed: see its card on the board'}` }
    if (theirs && answering(theirs, f)) return { kind: 'pending', device, seen, looks: (f.looks ?? 0) + 1 }
    if (theirs && DIALOG.has(theirs.state)) {
      const title = dialogAgent(theirs.agent)
      return {
        kind: 'failed',
        error: `${title} on ${label} waits for a dialog${dialogOf(theirs, items)}. Answer it on its card on the board, which finishes the start.`,
      }
    }
    const item = items.find(i => i.device === device && ofSession(i, session))
    if (item && (!theirs || theirs.state === 'done'))
      return { kind: 'printed', line: nodeLine(device, item.pane, session, f.name) }
    // Antigravity and Codex make their own id, which may show only a moment after the start is done, when
    // the launch may be off the node's list already: then the item in its pane has it (#1560, #1567).
    const done = theirs?.state === 'done' && makesOwnId(theirs.agent) ? { ...theirs, agent: theirs.agent } : null
    const late = theirs ? done : f.nameless
    if (late) {
      const id = ownIdOf(items, device, late)
      const { agent, pane } = late
      const looks = (f.nameless?.looks ?? 0) + 1
      if (!id && looks < (done ? idLooks(agent, done.message) : ID_LOOKS))
        return { kind: 'pending', device, seen, nameless: { agent, pane, looks } }
      return { kind: 'printed', line: nodeLine(device, pane, id, f.name) }
    }
    // Done there, its card not on the board yet (pi's is keyed by its file only once pi is up).
    if (theirs?.state === 'done') return { kind: 'printed', line: nodeLine(device, theirs.pane, session, f.name) }
    return { kind: 'pending', device, seen }
  }
  // On this computer: the board's own launcher ran it, and its launch says the pane once it is done.
  const mine = session
    ? items.find(i => !i.device && (i.session === session || (isPiItem(i) && piSessionId(i.session) === session)))
    : undefined
  if (own?.state === 'done' || (!own && mine)) {
    const pane = own?.pane ?? mine?.pane
    if (pane) return { kind: 'here', pane, agent: mine?.agent || own?.agent || 'claude' }
  }
  if (!own && seen && !mine) return { kind: 'failed', error: 'the start was taken off the board' }
  return { kind: 'pending', device, seen }
}

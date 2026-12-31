// What the board writes into a closed session (#1642): the schedule's lines, and the threads it
// reads. Others' names become a code; a message from outside keeps its text and gets an address
// that answers once; a notice the board composed of others' words is not repeated.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readCard } from '../adapters/cards.ts'
import { codeOf, newReply } from '../adapters/closed-store.ts'
import { readProfilesConfig } from '../adapters/config-file.ts'
import { loadProfiles } from '../adapters/profiles.ts'
import { type ClosedView, hasClosedProfile } from '../core/closed-view.ts'
import { DECISIONS_FROM } from '../core/decisions.ts'
import { CLOSED_THREAD_NEWS, CLOSED_THREAD_STOP } from '../core/notices.ts'
import { type Profile, sessionProfile } from '../core/profiles.ts'
import type { ScheduleEntry } from '../core/schedule-rules.ts'
import type { Item } from '../core/types.ts'
import { EVENT_FROM, type ThreadEntry, type ThreadHead } from '../core/work-threads.ts'

/** The names in a folder; none when it cannot be read. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** What each registry file named, read again when its time changes (Claude rewrites it in place). */
const registry = new Map<string, { at: number; id: unknown }>()

function registeredIn(file: string): unknown {
  try {
    const at = statSync(file).mtimeMs
    const known = registry.get(file)
    if (known?.at === at) return known.id
    const id = (JSON.parse(readFileSync(file, 'utf8')) as { sessionId?: unknown }).sessionId
    registry.set(file, { at, id })
    return id
  } catch {
    return null
  }
}

const running = (p: Profile, key: string): boolean =>
  namesIn(join(p.dir, 'sessions')).some(f => f.endsWith('.json') && registeredIn(join(p.dir, 'sessions', f)) === key)

const transcriptIn = (p: Profile, folder: string, key: string): boolean =>
  existsSync(join(p.dir, 'projects', folder, `${key}.jsonl`))

/** How long an answer is kept: the board asks about every session at each refresh. */
const FOUND_MS = 60_000
const answers = new Map<string, { id: string | null; folder: string | undefined; of: string; until: number }>()

/**
 * Whether a kept answer may still be given. One that keeps the session closed may: it opens nothing.
 * An open one, or none, only while no registry and, in the folder the transcript was found in (a
 * conversation moved to another profile keeps it), no transcript says otherwise.
 */
function stillHolds(key: string, id: string | null, folder: string | undefined, profiles: readonly Profile[]): boolean {
  if (profiles.some(p => p.id === id && p.closed)) return true
  return !profiles.some(
    p => (id === null || p.closed) && (running(p, key) || (folder !== undefined && transcriptIn(p, folder, key))),
  )
}

/**
 * The profile of a session whose card says none that is listed: the one whose registry of running
 * sessions names it, else the one whose transcripts hold it; a closed one of them before an open
 * one. Null: nothing says.
 */
function foundProfile(key: string, profiles: readonly Profile[]): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(key)) return null
  const of = JSON.stringify(profiles.map(p => [p.id, p.dir, p.closed === true]))
  const kept = answers.get(key)
  if (kept && kept.of === of && Date.now() < kept.until && stillHolds(key, kept.id, kept.folder, profiles))
    return kept.id
  const folderIn = (p: Profile) => namesIn(join(p.dir, 'projects')).find(d => transcriptIn(p, d, key))
  let held = profiles.filter(p => running(p, key))
  if (!held.length) held = profiles.filter(p => folderIn(p) !== undefined)
  const one = held.find(p => p.closed) ?? held[0]
  const id = one?.id ?? null
  // An open one's transcript folder is where a move into a closed profile would show.
  answers.set(key, { id, of, until: Date.now() + FOUND_MS, folder: one && !one.closed ? folderIn(one) : undefined })
  return id
}

/** A session's profile by its card, else where Claude keeps it; null when neither says one. */
export function profileOfKey(key: string): string | null {
  const card = readCard(key)
  const profiles = loadProfiles()
  const onCard = card?.profileDir || card?.profile ? sessionProfile(card, profiles).profile : null
  return onCard ?? foundProfile(key, profiles)
}

type Recipient = Pick<Item, 'key' | 'profile' | 'agent' | 'device' | 'closed'>

/** The recipient as a closed session, or null when it is not one. Another agent than Claude never is. */
export function closedRecipient(item: Recipient | null | undefined): { key: string; profile: string | null } | null {
  if (!item || (item.agent && item.agent !== 'claude')) return null
  // Another computer's session: its own computer says whether it is closed.
  if (item.device) return item.closed ? { key: item.key, profile: item.profile ?? null } : null
  if (!hasClosedProfile(readProfilesConfig())) return null
  const profile = item.profile ?? profileOfKey(item.key)
  const list = loadProfiles()
  const open = profile !== null && list.some(p => p.id === profile && p.closed !== true)
  return open ? null : { key: item.key, profile }
}

/**
 * Every kind of line the board types into a session (an entry's `by`), and what a closed one gets of
 * it. 'as-is': the words of the session itself, of its owner or of the board to it alone; a message
 * from another session is still signed with a code. 'notice': the board composed it out of what
 * others wrote or are called, so one line without names stands for it. A kind that is not here is a
 * notice, and the test that walks the sources fails until it is named.
 */
export const LINE_KINDS: Readonly<Record<string, 'as-is' | 'notice'>> = {
  agent: 'as-is',
  user: 'as-is',
  board: 'as-is',
  decisions: 'as-is',
  'thread-stop': 'notice',
  workdesk: 'as-is',
  mokupilot: 'as-is',
  telegram: 'as-is',
  threads: 'notice',
  'threads-carried': 'notice',
  'threads-notify': 'notice',
  asks: 'notice',
  team: 'notice',
  'lost-access': 'notice',
  housekeeping: 'notice',
  'ns-sessions': 'notice',
}

/** Who a line is from when the board itself is: no session to hide, and no address to answer. */
const BOARD_SENDERS: ReadonlySet<string> = new Set(['watch', DECISIONS_FROM.key, EVENT_FROM.key])

/**
 * `entry` as it may be typed into `item`'s session, or listed to it. For anyone but a closed
 * session it is the entry itself.
 */
export function veiledEntry(entry: ScheduleEntry, item: Recipient | null | undefined): ScheduleEntry {
  const to = closedRecipient(item)
  if (!to) return entry
  const kind = entry.by === undefined ? 'as-is' : Object.hasOwn(LINE_KINDS, entry.by) ? LINE_KINDS[entry.by] : 'notice'
  if (entry.alert || kind !== 'as-is') {
    // A node refuses the thread sender's signature. A move can also name a previous session.
    const { from: _, fromProfile: __, replyTo: ___, movedFrom: ____, pinger: _____, ...rest } = entry
    if (entry.by === 'thread-stop') return { ...rest, text: CLOSED_THREAD_STOP }
    const text = String(entry.by).startsWith('threads')
      ? CLOSED_THREAD_NEWS
      : 'A board notice about other sessions, not shown to this profile.'
    return { ...rest, text }
  }
  const from = entry.from
  if (!from || from.key === to.key || BOARD_SENDERS.has(from.key)) return entry
  if (!item?.device && to.profile !== null && profileOfKey(from.key) === to.profile) return entry
  const { fromProfile: _, fromDevice: __, movedFrom: ___, replyTo: ____, ...rest } = entry
  return {
    ...rest,
    from: { key: from.key, name: `the board (${codeOf(from.key)})` },
    replyBy: 'board',
    replyTo: newReply(to.key, from.key),
  }
}

/**
 * A thread's continuation as it may be typed into `item`'s session: who authorized it named by a
 * code, and the case read with `thread show`, as `brief` names other sessions and is not for it.
 */
export function veiledContinuation(entry: ScheduleEntry, item: Recipient | null | undefined): ScheduleEntry {
  const to = closedRecipient(item)
  if (!to) return entry
  const text = entry.text.replace('Read board thread brief ', 'Read board thread show ')
  const from = entry.from
  const own =
    !from || from.key === to.key || (!item?.device && to.profile !== null && profileOfKey(from.key) === to.profile)
  return { ...entry, text, ...(!own && { from: { key: from.key, name: `the board (${codeOf(from.key)})` } }) }
}

/**
 * What of a closed profile a node does not hold itself, while this board has one: whether a session
 * of the profile it reports is to be answered as a closed one's here. A node of a version that does
 * not know closed profiles holds none (an unknown profile is closed too); a newer one holds those
 * its own config.json closes. `mapping`: this board's profile ids to the node's. Null: nothing to
 * hold here.
 */
export function outdatedCloses(
  status: { closedRule?: true; profiles?: readonly { id: string; closed?: true }[] } | null | undefined,
  mapping: Readonly<Record<string, string>>,
): ((profile: string | null | undefined) => boolean) | null {
  const raw = readProfilesConfig()
  if (!raw || !hasClosedProfile(raw)) return null
  const list = raw.profiles as { id?: string; closed?: boolean }[]
  const shut = new Set(list.filter(p => p.closed === true && p.id).map(p => mapping[p.id as string] ?? p.id))
  if (!status?.closedRule) return profile => !profile || shut.has(profile)
  const open = new Set(status.profiles?.filter(p => !p.closed && shut.has(p.id)).map(p => p.id))
  return open.size ? profile => !!profile && open.has(profile) : null
}

/**
 * The profiles closed on a node that this board has and leaves open, by the node's ids: the node
 * marks them "not yet in force" on its own page. `mapping`: this board's profile ids to the node's.
 */
export function leftOpen(
  status: { profiles?: readonly { id: string; closed?: true }[] } | null | undefined,
  mapping: Readonly<Record<string, string>>,
  profiles: readonly { id: string; closed?: boolean }[],
): string[] {
  const open = new Set(profiles.filter(p => !p.closed).map(p => mapping[p.id] ?? p.id))
  return status?.profiles?.filter(p => p.closed && open.has(p.id)).map(p => p.id) ?? []
}

/** Whether a node holds this board's closed profile `id` itself: its board knows the rule and closes it too. */
export function heldThere(
  status: { closedRule?: true; profiles?: readonly { id: string; closed?: true }[] } | null | undefined,
  mapping: Readonly<Record<string, string>>,
  id: string,
): boolean {
  if (!status?.closedRule) return false
  const theirs = status.profiles?.find(p => p.id === (mapping[id] ?? id))
  return !theirs || theirs.closed === true
}

/** What a closed session reads of threads. */
export interface ThreadsView {
  lane: string | null
  sees(head: ThreadHead, entries: readonly ThreadEntry[]): boolean
  /** `value` with every other session and teammate in it named by a code. */
  veil<T>(value: T): T
}

/** `same`: whether another key is a session of the caller's profile, where no card of this computer says. */
export function threadsView(view: ClosedView, same?: (key: string) => boolean): ThreadsView {
  const known = new Map<string, boolean>()
  const own = (key: string): boolean => {
    let hit = known.get(key)
    if (hit === undefined) {
      hit = key === view.self || (same ? same(key) : view.profile !== null && profileOfKey(key) === view.profile)
      known.set(key, hit)
    }
    return hit
  }
  const veil = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(veil)
    if (typeof v !== 'object' || v === null) return v
    const o = v as Record<string, unknown>
    if (o.kind === 'peer') return { kind: 'peer', peer: '', name: 'the board' }
    if (o.kind === 'session' && typeof o.key === 'string' && !own(o.key)) {
      const code = codeOf(o.key)
      return { kind: 'session', key: code, name: `the board (${code})` }
    }
    return Object.fromEntries(
      Object.entries(o).map(([k, x]) => {
        // Sharing names people and channels of the Team: a closed session reads none of it.
        if (k === 'scope' && typeof x === 'object' && x !== null) return [k, 'local']
        if (k === 'text' && typeof x === 'string' && x.startsWith('asks to share with ')) return [k, 'asks to share it']
        return [k, veil(x)]
      }),
    )
  }
  return {
    lane: view.lane,
    sees: (head, entries) =>
      head.lane === view.lane &&
      [head.createdBy, head.assignee, ...entries.map(e => e.author)].some(p => p?.kind === 'session' && own(p.key)),
    veil: <T>(value: T) => veil(value) as T,
  }
}

// What the board writes into a closed session (#1642): the schedule's lines, and the threads it
// reads. Others' names become a code; a message from outside keeps its text and gets an address
// that answers once; a notice the board composed of others' words is not repeated.
import { readCard } from '../adapters/cards.ts'
import { codeOf, newReply } from '../adapters/closed-store.ts'
import { readConfigFile } from '../adapters/config-file.ts'
import { loadProfiles } from '../adapters/profiles.ts'
import { type ClosedView, hasClosedProfile } from '../core/closed-view.ts'
import { sessionProfile } from '../core/profiles.ts'
import type { ScheduleEntry } from '../core/schedule-rules.ts'
import type { Item } from '../core/types.ts'
import type { ThreadEntry, ThreadHead } from '../core/work-threads.ts'

/** A session's profile by its card; null when the card does not say one. */
function profileOfKey(key: string): string | null {
  const card = readCard(key)
  return card?.profileDir || card?.profile ? (sessionProfile(card, loadProfiles()).profile ?? null) : null
}

/** The recipient as a closed session, or null when it is not one. Another agent than Claude never is. */
export function closedRecipient(
  item: Pick<Item, 'key' | 'profile' | 'agent'> | null | undefined,
): { key: string; profile: string | null } | null {
  if (!item || (item.agent && item.agent !== 'claude') || !hasClosedProfile(readConfigFile())) return null
  const profile = item.profile ?? profileOfKey(item.key)
  const list = loadProfiles()
  const open = profile !== null && list.some(p => p.id === profile && p.closed !== true)
  return open ? null : { key: item.key, profile }
}

/** Kinds of line the board itself composes, out of what others wrote or are called. */
const NOTICES: ReadonlySet<string> = new Set(['threads', 'threads-carried', 'asks', 'team'])

/**
 * `entry` as it may be typed into `item`'s session, or listed to it. For anyone but a closed
 * session it is the entry itself.
 */
export function veiledEntry(
  entry: ScheduleEntry,
  item: Pick<Item, 'key' | 'profile' | 'agent'> | null | undefined,
): ScheduleEntry {
  const to = closedRecipient(item)
  if (!to) return entry
  if (entry.alert || NOTICES.has(String(entry.by))) {
    const { from: _, fromProfile: __, replyTo: ___, ...rest } = entry
    const text =
      entry.by === 'threads' || entry.by === 'threads-carried'
        ? 'Threads of yours changed. More: board thread changes'
        : 'A board notice about other sessions, not shown to this profile.'
    return { ...rest, text }
  }
  const from = entry.from
  if (!from || from.key === to.key || from.key === 'watch') return entry
  if (to.profile !== null && profileOfKey(from.key) === to.profile) return entry
  const { fromProfile: _, fromDevice: __, movedFrom: ___, replyTo: ____, ...rest } = entry
  return {
    ...rest,
    from: { key: from.key, name: `the board (${codeOf(from.key)})` },
    replyBy: 'board',
    replyTo: newReply(to.key, from.key),
  }
}

/** What a closed session reads of threads. */
export interface ThreadsView {
  lane: string | null
  sees(head: ThreadHead, entries: readonly ThreadEntry[]): boolean
  /** `value` with every other session and teammate in it named by a code. */
  veil<T>(value: T): T
}

export function threadsView(view: ClosedView): ThreadsView {
  const known = new Map<string, boolean>()
  const own = (key: string): boolean => {
    let hit = known.get(key)
    if (hit === undefined) {
      hit = key === view.self || (view.profile !== null && profileOfKey(key) === view.profile)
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

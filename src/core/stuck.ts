// A session that does not take what is due for it (#1389): when a wait counts as one, what a schedule
// entry keeps of it, and the words for why. No I/O: the scheduler writes the fields
// (services/scheduler.ts), services/stuck-sessions.ts tells the senders and the session picked in
// Settings, the card says the same (web/src/models/card.ts).
//
// A stretch is the time from the first try a session did not take until it takes something or is at
// work. It is kept in the entries that wait, so it outlives a restart of the board:
//   stuckSince  when it began
//   stuckFor    how much of it the board watched: time it was off, or in the quiet window, is not in it
//   stuckWhy    why, a word of WORDS or a sentence as it is; never the text of an entry
//   stuck       true once it is said: on the card, to the senders, to the picked session
//   stuckTold   the keys of the sessions told in it, so none is told twice

import { parseNodeKey, resolveBoardKey } from './node-key.ts'
import { isRunningDay } from './running-day.ts'
import {
  CODEX_DELIVERY_UNKNOWN,
  LIMIT_WHY,
  NODE_OFFLINE_WHY,
  type ScheduleEntry,
  type SessionRef,
} from './schedule-rules.ts'
import type { Item, Translator } from './types.ts'
import { span } from './when-format.ts'

/** How long a session may leave what is due for it before somebody is told; a wake that failed is told at once. */
export const STUCK_MS = 30 * 60_000

/**
 * Waits of a session that is fine: at work, asleep with nothing that is to wake it, about to be put to
 * sleep, with a question its card shows, or waiting for its usage limit to reset. They end a stretch.
 */
const FINE: ReadonlySet<string> = new Set(['busy', 'tasks', 'asleep', 'sleep', 'question', LIMIT_WHY])
export const endsStretch = (why: string): boolean => FINE.has(why)

/** Waits with a line of their own (the device's, the entry's), which say nothing of the session. */
const NOT_ITS_OWN: ReadonlySet<unknown> = new Set([NODE_OFFLINE_WHY, CODEX_DELIVERY_UNKNOWN, 'attachment'])
export const saidElsewhere = (why: unknown): boolean => NOT_ITS_OWN.has(why)

/** Waits behind which a message for one Codex (`codexRun`, #1342) is given up without a word that it is lost: the Codex is there. */
const CODEX_THERE: ReadonlySet<unknown> = new Set(['busy', 'dialog', 'draft'])
/** A message whose sender gets a line of its own once it is lost, so not one of the stretch as well. */
export const toldWhenLost = (entry: ScheduleEntry, why: unknown = entry.why): boolean =>
  !!entry.codexRun && typeof why === 'string' && !CODEX_THERE.has(why)

/** The reasons said in the board's words (`sched.stuck.<word>`). */
const WORDS: ReadonlySet<string> = new Set(['dialog', 'draft', 'gone', 'wake', 'node', 'other'])

/** `why` when it is a word of the board's own, else `other`: herdr's error for a send may quote the message. */
export const sayable = (why: string): string => (WORDS.has(why) || FINE.has(why) ? why : 'other')

/** Why, as a sentence. */
export const stuckWhy = (why: unknown, t: Translator): string =>
  t(`sched.stuck.${WORDS.has(String(why)) ? why : 'as'}`, { why: String(why ?? '') })

/**
 * A line on what waits, with how long the board tries (`limit`, scheduleWaitMin): whoever has read it is
 * not told again when an entry is given up.
 */
export const withLimit = (line: string, limit: number, t: Translator): string =>
  `${line.replace(/\.+$/, '')}. ${t('sched.stuck.limit', { after: span(limit, t) })}`

/** The fields of a stretch, gone. */
export const NO_STRETCH = {
  stuck: undefined,
  stuckSince: undefined,
  stuckFor: undefined,
  stuckWhy: undefined,
  stuckTold: undefined,
}

/** An entry that starts anew elsewhere (moved, archived, sent): without its stretch. */
export function withoutStretch<T extends object>(entry: T): T {
  const { stuck, stuckSince, stuckFor, stuckWhy, stuckTold, ...rest } = entry as T & Record<string, unknown>
  return rest as T
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

/**
 * What an entry keeps after a try its session did not take: `why` (sayable, or a sentence), `step`
 * the time watched since the last try. `atOnce`: a wake that failed, told without the wait of `limit`.
 */
export function stretchFields(
  entry: ScheduleEntry,
  why: string,
  { now, step, limit, atOnce = false }: { now: number; step: number; limit: number; atOnce?: boolean },
): Record<string, unknown> {
  if (endsStretch(why)) return NO_STRETCH
  const watched = (num(entry.stuckFor) ?? 0) + step
  return {
    stuckSince: num(entry.stuckSince) ?? now,
    stuckFor: atOnce ? Math.max(watched, limit) : watched,
    stuckWhy: why,
  }
}

export interface Stretch {
  since: number
  watched: number
  why: string
  /** The keys told in it already, the senders told of unsent text (#1327) among them. */
  told: string[]
}

/** The stretch of a session whose entries `waiting` are, once it is to be said; null before. */
export function stretchOf(waiting: readonly ScheduleEntry[], limit: number): Stretch | null {
  const [head, ...rest] = waiting.filter(e => num(e.stuckSince) !== undefined)
  if (!head) return null
  const all = [head, ...rest]
  const watched = Math.max(...all.map(e => num(e.stuckFor) ?? 0))
  if (watched < limit && !all.some(e => e.stuck === true)) return null
  const last = rest.reduce((a, b) => ((num(b.tried) ?? 0) > (num(a.tried) ?? 0) ? b : a), head)
  const told = waiting.flatMap(e => {
    // Whoever pinged from a thread (#1782) is the one told, not `threads`.
    const from = e.pinger ?? e.from
    return [
      ...(Array.isArray(e.stuckTold) ? e.stuckTold.filter((k): k is string => typeof k === 'string') : []),
      ...(e.told !== undefined && from ? [from.key] : []),
    ]
  })
  return {
    since: Math.min(...all.map(e => num(e.stuckSince) ?? Number.POSITIVE_INFINITY)),
    watched,
    why: String(last.stuckWhy ?? 'other'),
    told: [...new Set(told)],
  }
}

/** What the card of `key` says: how many entries wait, since when and why; null while nothing is stuck. */
export function stuckOn(
  entries: readonly ScheduleEntry[],
  key: string,
): { n: number; since: number; why: unknown } | null {
  const mine = entries.filter(e => e.key === key && e.stuck === true && !saidElsewhere(e.why))
  const [first] = mine
  if (!first) return null
  return { n: mine.length, since: Math.min(...mine.map(e => num(e.stuckSince) ?? e.next)), why: first.stuckWhy }
}

/** Who hears of a stuck session beside its senders (`wake.alertTo`): one session, or the day's, whichever runs then (#1447). */
export type AlertTo = SessionRef | 'day'
export const alertToOf = (v: unknown): AlertTo | null => (v === 'day' ? v : sessionRefOf(v))

/**
 * The MokuPilot day's session that runs now (#1447): this computer's, else that of a device that is
 * `online`; the last one seen on any other may be over.
 */
export function dayOn<T extends Pick<Item, 'key' | 'day' | 'dayAway'>>(
  items: readonly T[],
  online: (device: string) => boolean,
): T | undefined {
  const on = (i: T): string | undefined => parseNodeKey(i.key)?.device
  const days = items.filter(isRunningDay)
  return days.find(i => !on(i)) ?? days.find(i => online(on(i) ?? ''))
}

/** A session as Settings keeps it: its key and its name when it was picked. */
export function sessionRefOf(v: unknown): SessionRef | null {
  if (!v || typeof v !== 'object') return null
  const { key, name } = v as Record<string, unknown>
  return typeof key === 'string' && key !== '' && typeof name === 'string' ? { key, name } : null
}

/**
 * The picked session, or a sender, on the board now: by its key, else the card that followed it to a
 * new id (a move to another agent), else the only one with its name (after a /clear).
 */
export function pickedOn<T extends Pick<Item, 'key' | 'name' | 'chain'>>(
  ref: SessionRef | null | undefined,
  items: readonly T[],
): T | undefined {
  if (!ref) return undefined
  const key = resolveBoardKey(ref.key, items)
  const own = items.find(i => i.key === key) ?? items.find(i => i.chain?.some(l => l.session === ref.key))
  if (own) return own
  const named = items.filter(i => i.name === ref.name)
  return named.length === 1 ? named[0] : undefined
}

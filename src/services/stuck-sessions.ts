// Tells of the sessions that do not take what is due for them (#1389, core/stuck.ts), on a tick of the
// scheduler: whoever sent what waits, and the one session picked in Settings → Sleep and wake…
// (`wake.alertTo`; none picked: nobody more; `day`: the MokuPilot day's, #1447, as it runs then, and a line
// it has not got yet goes on to the day's next conversation). One line a stretch for each of them, for all its
// entries: which session, how many wait, since when and why, and how long the board tries, never their
// text. The entries keep who was told, so a board that restarts does not tell it again.
//
// Not told: the stuck session itself, and one that is stuck too (its line would only join the pile);
// that one hears once it is free, if the stretch still lasts. A sleeping sender is not woken for it;
// the picked session is, as nobody else may be there to hear, until a wake for it fails.
//
// A line says whom it is about (`about`, its key) and lives no longer than the stretch: one not
// delivered by then is taken back, or a session that slept meanwhile would hear old news. Unless an
// entry was given up in it (missed after scheduleWaitMin): that is no old news, so the line says it
// (`gaveUp`) and waits for its reader however the stretch ends.
//
// shortcut: a stretch lives in the entries that wait, so once the last of them is given up as missed
// (scheduleWaitMin) a later message starts a new one; keep a record for each session if that repeats.
import { addEntry, listEntries, removeEntry, updateEntry } from '../adapters/schedule-store.ts'
import { SYNTHETIC_FROM_KEYS } from '../core/db-rekey.ts'
import { t } from '../core/lang.ts'
import type { ScheduleEntry, SessionRef } from '../core/schedule-rules.ts'
import {
  type AlertTo,
  NO_STRETCH,
  pickedOn,
  type Stretch,
  saidElsewhere,
  stretchOf,
  stuckWhy,
  toldWhenLost,
  withLimit,
} from '../core/stuck.ts'
import type { Item } from '../core/types.ts'
import { shortWhen } from '../core/when-format.ts'
import { CONTINUATION_KIND } from './thread-continuation.ts'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * Whether an entry is one its session should have taken by now: due, and neither the board's own work
 * (a verifier's time limit; a thread's continuation, which ends by itself) nor a line that tells of a
 * stretch (`alert`), nor one that waits for a device or the owner, which has a line of its own.
 */
const waits = (e: ScheduleEntry, now: number): boolean =>
  e.next <= now && e.alert !== true && e.kind !== 'verify' && e.kind !== CONTINUATION_KIND && !saidElsewhere(e.why)

interface Stuck extends Stretch {
  key: string
  name: string
  waiting: ScheduleEntry[]
}

/** The stretch of `key` is over: it took something, or is at work. */
export function endStretch(key: string): void {
  for (const e of listEntries())
    if (e.key === key && e.stuckSince !== undefined) updateEntry(e.id, x => ({ ...x, ...NO_STRETCH }))
}

/**
 * The session that sent an entry, or pinged its session in a thread (#1782). The board's own (a thread's
 * news, a watch) is none, though one may have its name.
 */
export function sentBy(e: ScheduleEntry): SessionRef | undefined {
  const from = e.pinger ?? e.from
  return e.by === 'user' || !from || SYNTHETIC_FROM_KEYS.has(from.key) ? undefined : from
}

/**
 * The lines not delivered yet whose stretch is over are taken back: its session took something or is
 * at work, or the last entry that waited was cancelled or moved. Not one that says an entry was given up.
 */
function takeBack(entries: readonly ScheduleEntry[]): boolean {
  const lasts = new Set(entries.filter(e => e.stuck === true).map(e => e.key))
  const old = entries.filter(e => typeof e.about === 'string' && !e.gaveUp && !lasts.has(e.about))
  for (const e of old) removeEntry(e.id)
  return old.length > 0
}

/** The one session picked in Settings, and the day's that runs now (core/stuck.ts dayOn). */
export interface Picked {
  alertTo: AlertTo | undefined
  day: Item | undefined
}
const pickedNow = ({ alertTo, day }: Picked): SessionRef | undefined => (alertTo === 'day' ? day : alertTo)

/**
 * A line for the day's session that it did not get before its conversation changed goes to the one that
 * runs now, which counts as told where the one before did. Whether a line moved.
 */
function followDay(entries: readonly ScheduleEntry[], day: Item): boolean {
  const lines = entries.filter(e => e.toDay === true && e.key !== day.key && !e.claim)
  for (const line of lines) {
    // Marked first, as below.
    for (const e of entries)
      if (e.key === line.about && Array.isArray(e.stuckTold))
        updateEntry(e.id, x => ({
          ...x,
          stuckTold: [...new Set([x.stuckTold].flat().map(k => (k === line.key ? day.key : k)))],
        }))
    updateEntry(line.id, e => {
      const { why, tried, waited, gone, pendingSince, ...rest } = e
      return e.claim ? undefined : { ...rest, key: day.key, name: day.name }
    })
  }
  return lines.length > 0
}

/** A line for `reader`, once it is free. */
function addLine(
  reader: { key: string; name: string },
  text: string,
  now: number,
  more: Record<string, unknown>,
): void {
  addEntry(
    { key: reader.key, name: reader.name, text, at: now, next: now, idle: true, by: 'agent', alert: true, ...more },
    { overCap: true },
  )
}

/**
 * An entry was given up while its session did not take it. Whoever has a line on that still to come (or
 * the one on unsent text, #1327, `behind`) hears this in its place, whoever has heard nothing of it gets
 * one now (it was stuck too, say); one that heard is not told twice: its line said how long the board
 * tries. The picked session hears only of a session that was called stuck. `own`: the sender has a line
 * of its own for it (#1342).
 */
export function tellGivenUp(
  entry: ScheduleEntry,
  {
    items,
    own,
    now,
    log,
    ...picked
  }: Picked & {
    items: readonly Item[]
    own: boolean
    now: number
    log: (text: string) => void
  },
): void {
  if (typeof entry.stuckSince !== 'number' || entry.alert === true) return
  const { key } = entry
  // Those told of the stretch, the sender told of unsent text (#1327) too.
  const told = [
    ...(Array.isArray(entry.stuckTold) ? entry.stuckTold : []),
    entry.told !== undefined && sentBy(entry)?.key,
  ]
  const lines = listEntries().filter(e => e.about === key || e.behind === key)
  const seen = new Set([key])
  const from = sentBy(entry)
  for (const ref of [from, pickedNow(picked)]) {
    if (!ref) continue
    const item = pickedOn(ref, items)
    const reader = item?.key ?? ref.key
    if (seen.has(reader)) continue
    seen.add(reader)
    if (ref === from ? own : entry.stuck !== true) continue
    const mine = lines.filter(e => e.key === reader || e.key === ref.key)
    const to = item ?? mine[0]
    if (!to || (!mine.length && told.includes(reader))) continue
    // One on its way to its reader (claimed) goes as it is, and another says this.
    const free = mine.filter(e => !e.claim)
    const line = free.find(e => e.gaveUp) ?? free[0]
    const before = line?.gaveUp as { n: number; since: number } | undefined
    const gaveUp = { n: (before?.n ?? 0) + 1, since: Math.min(before?.since ?? entry.next, entry.next) }
    const text = t('sched.stuck.gaveUp', {
      n: gaveUp.n,
      name: items.find(i => i.key === key)?.name || entry.name || key.slice(0, 8),
      since: shortWhen(gaveUp.since, t, now),
      why: stuckWhy(entry.stuckWhy, t),
    })
    try {
      if (!line || !updateEntry(line.id, e => (e.claim ? undefined : { ...e, text, gaveUp })))
        addLine({ key: to.key, name: to.name ?? '' }, text, now, {
          about: key,
          gaveUp,
          ...(ref === from ? { noWake: true } : picked.alertTo === 'day' && { toDay: true }),
        })
      for (const e of free) if (e !== line) removeEntry(e.id)
      log(`schedule: ${ref.name || reader} told: ${gaveUp.n} given up for ${entry.name || key}`)
    } catch (err) {
      log(`schedule: telling ${ref.name || reader}: ${messageOf(err)}`)
    }
  }
}

/** Says each stretch that is to be said; true when an entry changed, so the cards are drawn again. */
export function tellStuck({
  items,
  alertTo,
  day,
  limit,
  patience,
  held = () => false,
  now,
  log,
}: Picked & {
  /** The board's sessions, other devices' among them. */
  items: readonly Item[]
  limit: number
  /** How long an entry is tried before it is given up (scheduleWaitMin). */
  patience: number
  /** An entry the scheduler does not try now (its feature is off): not counted. */
  held?: (e: ScheduleEntry) => boolean
  now: number
  log: (text: string) => void
}): boolean {
  let entries = listEntries()
  if (alertTo === 'day' && day && followDay(entries, day)) entries = listEntries()
  let changed = takeBack(entries)
  const byKey = new Map<string, ScheduleEntry[]>()
  for (const e of entries) if (waits(e, now) && !held(e)) byKey.set(e.key, [...(byKey.get(e.key) ?? []), e])
  const stuck: Stuck[] = []
  for (const [key, list] of byKey) {
    const item = items.find(i => i.key === key)
    // One that does not wake a sleeper waits for it on purpose.
    const waiting = list.filter(e => !(e.noWake === true && item?.sleeping))
    const stretch = stretchOf(waiting, limit)
    if (stretch) stuck.push({ ...stretch, key, name: item?.name || waiting[0]?.name || key.slice(0, 8), waiting })
  }
  const stuckKeys = new Set(stuck.map(s => s.key))
  for (const s of stuck) {
    const to = new Map<string, { item: Item; picked: boolean }>()
    const add = (item: Item | undefined, picked: boolean): void => {
      if (item && !stuckKeys.has(item.key) && !s.told.includes(item.key)) to.set(item.key, { item, picked })
    }
    // Its sender hears of unsent text and of Codex's update question from the scheduler's own line (#1327,
    // #1342), and of a message for one Codex that is not there once that is lost: one line, not two.
    const elsewhere = (e: ScheduleEntry): boolean =>
      ((e.why === 'draft' || e.why === 'dialog') && typeof e.draftId === 'string') || toldWhenLost(e)
    for (const e of s.waiting) if (!elsewhere(e)) add(pickedOn(sentBy(e), items), false)
    const picked = pickedOn(pickedNow({ alertTo, day }), items)
    // The picked session too, when all that waits is its own.
    if (!s.waiting.every(e => elsewhere(e) && picked && pickedOn(sentBy(e), items) === picked)) add(picked, true)

    // Marked first: a line that cannot be made is not tried again on every tick.
    const told = [...s.told, ...to.keys()]
    const first = !s.waiting.some(e => e.stuck === true)
    for (const e of s.waiting) {
      const same =
        e.stuck === true &&
        e.stuckSince === s.since &&
        e.stuckWhy === s.why &&
        JSON.stringify(e.stuckTold) === JSON.stringify(told)
      if (same) continue
      updateEntry(e.id, x => ({
        ...x,
        stuck: true,
        stuckSince: s.since,
        stuckFor: s.watched,
        stuckWhy: s.why,
        stuckTold: told,
      }))
      changed = true
    }
    const n = s.waiting.length
    const why = stuckWhy(s.why, t)
    const line = t('sched.stuck.told', { n, name: s.name, since: shortWhen(s.since, t, now), why })
    const text = withLimit(line, patience, t)
    for (const { item, picked } of to.values()) {
      try {
        addLine(item, text, now, {
          about: s.key,
          ...(!picked ? { noWake: true } : alertTo === 'day' && { toDay: true }),
        })
      } catch (err) {
        log(`schedule: telling ${item.name}: ${messageOf(err)}`)
      }
    }
    if (first || to.size) {
      const names = [...to.values()].map(x => x.item.name)
      log(
        `schedule: ${s.name} does not take what is due (${n} waiting, ${s.why}); told: ${names.join(', ') || 'nobody'}`,
      )
    }
  }
  return changed
}

// Tells of the sessions that do not take what is due for them (#1389, core/stuck.ts), on a tick of the
// scheduler: whoever sent what waits, and the one session picked in Settings → Sleep and wake…
// (`wake.alertTo`; none picked: nobody more). One line a stretch for each of them, for all its
// entries: which session, how many wait, since when and why, never their text. The entries keep who
// was told, so a board that restarts does not tell it again.
//
// Not told: the stuck session itself, and one that is stuck too (its line would only join the pile);
// that one hears once it is free, if the stretch still lasts. A sleeping sender is not woken for it;
// the picked session is, as nobody else may be there to hear, until a wake for it fails.
//
// A line says whom it is about (`about`, its key) and lives no longer than the stretch: one not
// delivered by then is taken back, or a session that slept meanwhile would hear old news.
//
// shortcut: a stretch lives in the entries that wait, so once the last of them is given up as missed
// (scheduleWaitMin) a later message starts a new one; keep a record for each session if that repeats.
import { addEntry, listEntries, removeEntry, updateEntry } from '../adapters/schedule-store.ts'
import { SYNTHETIC_FROM_KEYS } from '../core/db-rekey.ts'
import { t } from '../core/lang.ts'
import type { ScheduleEntry, SessionRef } from '../core/schedule-rules.ts'
import { NO_STRETCH, pickedOn, type Stretch, saidElsewhere, stretchOf, stuckWhy } from '../core/stuck.ts'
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
 * The lines not delivered yet whose stretch is over are taken back: its session took something or is
 * at work, or the last entry that waited was cancelled, missed or moved.
 */
function takeBack(entries: readonly ScheduleEntry[]): boolean {
  const lasts = new Set(entries.filter(e => e.stuck === true).map(e => e.key))
  const old = entries.filter(e => typeof e.about === 'string' && !lasts.has(e.about))
  for (const e of old) removeEntry(e.id)
  return old.length > 0
}

/** Says each stretch that is to be said; true when an entry changed, so the cards are drawn again. */
export function tellStuck({
  items,
  alertTo,
  limit,
  held = () => false,
  now,
  log,
}: {
  /** The board's sessions, other devices' among them. */
  items: readonly Item[]
  alertTo: SessionRef | undefined
  limit: number
  /** An entry the scheduler does not try now (its feature is off): not counted. */
  held?: (e: ScheduleEntry) => boolean
  now: number
  log: (text: string) => void
}): boolean {
  const entries = listEntries()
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
    for (const e of s.waiting) {
      // Its sender hears of unsent text from the scheduler's own line (#1327).
      if (!e.from || e.by === 'user' || (e.why === 'draft' && typeof e.draftId === 'string')) continue
      // The board's own (a thread's news, a watch) is no session, though one may have its name.
      if (!SYNTHETIC_FROM_KEYS.has(e.from.key)) add(pickedOn(e.from, items), false)
    }
    add(pickedOn(alertTo, items), true)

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
    const text = t('sched.stuck.told', { n, name: s.name, since: shortWhen(s.since, t, now), why: stuckWhy(s.why, t) })
    for (const { item, picked } of to.values()) {
      try {
        addEntry(
          {
            key: item.key,
            name: item.name,
            text,
            at: now,
            next: now,
            idle: true,
            ...(!picked && { noWake: true }),
            by: 'agent',
            alert: true,
            about: s.key,
          },
          { overCap: true },
        )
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

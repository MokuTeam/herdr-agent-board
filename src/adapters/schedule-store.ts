// The schedule: reminders (one-off) and repeating pings (cron) that agents, or the user, set for
// a session; services/scheduler.ts sends them. One small JSON file per entry, written like the cards
// (json-store.ts): a lock around read, change, rename, so the scheduler marking a run and an agent
// cancelling the entry at the same moment cannot bring a cancelled entry back. log.jsonl keeps
// what was sent and what was missed, for the web board.
//
// An entry: { id, key (the session's card key), name, pane, cwd, text, at (one-off) | cron, next
// (when it is due), created, by, from (the session that set it: { key, name }), kind ('call': a
// MokuPilot call's results, `board call-report`; 'restart': the session restarted once it is
// free, `board restart` or the web board, the text its note for after; 'sleep': the session put
// to sleep once it is free, `board sleep --when-free`; a reminder without one) }
// plus the scheduler's own fields: runs, missed, lastRun, gone (runs missed in a row with the
// session gone), movedFrom (the session it was for before /clear), and while it waits for a busy
// session pendingSince, waited, tried, why; claim while a run is on its way. A restart also keeps
// step ('sleep', 'wake', 'note': how far it got), attempts and retryAt (herdr-wake refused or
// failed), tasksSince (background tasks hold it) and failed (it gave up, why: only that note is
// left to type). One its session does not take keeps since when, why and who was told (stuck and
// stuck*: core/stuck.ts); alert: a line that tells of that, which nobody is told about in turn, with
// about: the key of the session it tells of (behind: of one with unsent text, #1327), and gaveUp: how
// many entries for it were given up, since when. A retry-safe call report carries its receipt's
// identity (receipt: call-receipts.ts); its file is written 0600, and the receipt is settled when the
// entry goes.
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rekeyMovedWatch } from '../core/move-device.ts'
import {
  cleanName,
  cleanTelegramItems,
  cleanText,
  DAY_AWAY_WHY,
  MAX_FOR_AWAY_DAY,
  MAX_PER_SESSION,
  MAX_REPORT,
  MAX_TEXT,
  type ScheduleEntry,
  type SessionRef,
} from '../core/schedule-rules.ts'
import type { RouteItem } from '../core/wake/route.ts'
import { isWatch, WATCH_FROM, type WatchEntry } from '../core/watches.ts'
import { type ReceiptState, settleReport } from './call-receipts.ts'
import { folderRecords } from './folder-records.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { boardFile, scheduleDir } from './paths.ts'

const logFile = (): string => join(scheduleDir(), 'log.jsonl')
const ID = /^[0-9a-f]{6}$/
const fileOf = (id: string): string => join(scheduleDir(), `${id}.json`)

const isEntry = (v: unknown): v is ScheduleEntry =>
  isRecord(v) &&
  typeof v.id === 'string' &&
  !!v.id &&
  typeof v.key === 'string' &&
  !!v.key &&
  typeof v.next === 'number'

/** What a new entry is made of: the caller's fields; the id and creation time are added here. */
export type NewEntry = {
  key: string
  text: string
  next: number
  name?: string
  pane?: string
  cwd?: string
  at?: number
  cron?: string
  by?: string
  from?: SessionRef
  [extra: string]: unknown
}

const isEntryFile = (name: string): boolean => /^[0-9a-f]{6}\.json$/.test(name)
const entryRecords = folderRecords(isEntryFile, isEntry)

/** The list and each entry are the caller's own: the scheduler writes into one. What is inside an entry is not (folder-records.ts). */
const soonestFirst = <T extends ScheduleEntry>(records: ReadonlyMap<string, T>): T[] =>
  [...records.values()].map(e => ({ ...e })).sort((a, b) => a.next - b.next || (a.created ?? 0) - (b.created ?? 0))

/** Every entry, soonest first. */
export const listEntries = (): ScheduleEntry[] => soonestFirst(entryRecords(scheduleDir()))

export function getEntry(id: unknown): ScheduleEntry | null {
  return ID.test(String(id)) ? readJson(fileOf(String(id)), isEntry) : null
}

/** Whether the entry is there no more: one whose file cannot be read now still is. */
export const entryGone = (id: string): boolean => !existsSync(fileOf(id))

/**
 * Whether a board that runs the schedule answers now: with the web board off (`web` false) the
 * terminal board's process, which runs it itself (entrypoints/tui.ts); else the web board's payload
 * (`board()`, null when it does not answer) with its schedules.
 */
export async function schedulerRuns(
  web: boolean,
  board: () => Promise<Record<string, unknown> | null>,
): Promise<boolean> {
  try {
    if (!web) {
      const saved: unknown = JSON.parse(readFileSync(boardFile(), 'utf8'))
      const pid = isRecord(saved) ? saved.pid : undefined
      if (typeof pid !== 'number') return false
      process.kill(pid, 0)
      return true
    }
    const body = await board()
    return !!body && 'schedules' in body
  } catch {
    return false
  }
}

/**
 * Save a new entry under a fresh id and return it. `overCap`: a watch's own line (#486), which the
 * session's cap of entries does not refuse.
 */
export function addEntry(fields: NewEntry, { overCap = false }: { overCap?: boolean } = {}): ScheduleEntry {
  // A watch is made only by addWatch (`board wait --probe` on this computer): never as a reminder.
  if (fields.kind === 'watch' || 'probe' in fields) throw new Error('a watch is set with board wait --probe only')
  mkdirSync(scheduleDir(), { recursive: true })
  if (!overCap) {
    // What waits for a MokuPilot day that is away (#1498) has a cap of its own: it is not the sender's to clear.
    const mine = listEntries().filter(e => e.key === fields.key)
    const held = mine.filter(e => e.why === DAY_AWAY_WHY).length
    if (mine.length - held >= MAX_PER_SESSION || held >= MAX_FOR_AWAY_DAY)
      throw new Error(`this session has ${mine.length} entries already; remove some first (board unschedule <id>)`)
  }
  const clean = {
    ...fields,
    text: cleanText(fields.text, fields.kind === 'call' || fields.kind === 'telegram' ? MAX_REPORT : MAX_TEXT),
    ...(Array.isArray(fields.telegramItems)
      ? { telegramItems: cleanTelegramItems(fields.telegramItems as RouteItem[]) }
      : {}),
    name: cleanName(fields.name),
    ...(fields.from ? { from: { key: String(fields.from.key), name: cleanName(fields.from.name) } } : {}),
  }
  for (;;) {
    const id = randomBytes(3).toString('hex')
    const entry = updateJson(
      fileOf(id),
      (taken: ScheduleEntry | null) => (taken ? undefined : { id, ...clean, created: Date.now() }),
      isEntry,
      fields.receipt ? { mode: 0o600 } : undefined,
    )
    if (entry) return entry
  }
}

/**
 * Put back an entry that waited with an archived session (services/archive.ts): under its own id
 * when that is free, so `board unschedule <id>` still finds it, else under a new one. One there
 * under its id already, for the same session with the same text (left by a board that stopped
 * between copying and removing it), is not doubled. Returns the entry.
 */
export function restoreEntry(entry: ScheduleEntry): ScheduleEntry {
  mkdirSync(scheduleDir(), { recursive: true })
  const { id, created, ...fields } = entry
  if (ID.test(String(id))) {
    const seen: { there: ScheduleEntry | null } = { there: null }
    const back = updateJson(
      fileOf(id),
      (taken: ScheduleEntry | null) => {
        seen.there = taken
        return taken ? undefined : { id, ...fields, created: created ?? Date.now() }
      },
      isEntry,
    )
    if (back) return back
    if (seen.there?.key === fields.key && seen.there?.text === fields.text) return seen.there
  }
  return addEntry(fields)
}

/** Who asks for a restart of which session (`by`: 'agent' or 'user'), and the note for after it. */
export type RestartAsk = {
  key: string
  name?: string
  pane?: string
  cwd?: string
  text?: string
  by: string
  from?: SessionRef
  /** Somebody other than the user asks (ScheduleEntry keepLimit). The user asking again takes it off. */
  keepLimit?: boolean
}

/**
 * A restart of the session `fields.key`, once it is free: the one already asked for (its note
 * replaced by a new one, when given), else a new entry, due now. One that gave up and still has to
 * say so is dropped: the new restart is the news. An agent asking for one the user asked for takes
 * it over, so it hears how it went. Returns { entry, again }.
 */
export function askRestart(fields: RestartAsk): { entry: ScheduleEntry; again: boolean } {
  const now = Date.now()
  const text = cleanText(fields.text)
  const mine = listEntries().filter(e => e.kind === 'restart' && e.key === fields.key)
  for (const e of mine) if (e.failed) removeEntry(e.id)
  const pending = mine.find(e => !e.failed)
  const from = fields.from && { key: String(fields.from.key), name: cleanName(fields.from.name) }
  const again =
    pending &&
    updateEntry(pending.id, e => {
      if (e.failed) return undefined
      const next: ScheduleEntry = { ...e, ...(text && { text }) }
      if (!fields.keepLimit) next.keepLimit = false
      // An agent takes it over: by it, and from whoever asked now (no one else: from goes).
      if (fields.by === 'agent') {
        next.by = 'agent'
        if (from) next.from = from
        else delete next.from
      }
      return next
    })
  if (again) return { entry: again, again: true }
  return { entry: addEntry({ ...fields, kind: 'restart', idle: true, text, at: now, next: now }), again: false }
}

/**
 * The session `fields.key` put to sleep once it is free (`board sleep --when-free`): the one asked
 * for already, else a new entry of kind 'sleep', due now. `moveTo` (`board move --when-free`, #250):
 * then moved to that profile; the one asked for already takes it. `self`: the session asked for it
 * itself, which the one asked for already stays only while nobody else does (#1397). Returns { entry, again }.
 */
export function askSleep(fields: Omit<RestartAsk, 'text'> & { moveTo?: string; self?: true }): {
  entry: ScheduleEntry
  again: boolean
} {
  const pending = listEntries().find(e => e.kind === 'sleep' && e.key === fields.key)
  if (pending) {
    const others = pending.self === true && !fields.self
    const changed =
      fields.moveTo || others || (!fields.keepLimit && pending.keepLimit)
        ? updateEntry(pending.id, e => ({
            ...e,
            ...(!fields.keepLimit && { keepLimit: false }),
            ...(fields.moveTo && { moveTo: fields.moveTo }),
            ...(others && { self: undefined }),
          }))
        : null
    return { entry: changed ?? pending, again: true }
  }
  const now = Date.now()
  return { entry: addEntry({ ...fields, kind: 'sleep', idle: true, text: '', at: now, next: now }), again: false }
}

/** Change an entry that still exists: return the replacement, null to delete, or undefined to leave it. */
export function updateEntry(
  id: unknown,
  change: (entry: ScheduleEntry) => ScheduleEntry | null | undefined,
): ScheduleEntry | null | undefined {
  if (!ID.test(String(id))) return undefined
  mkdirSync(scheduleDir(), { recursive: true }) // the lock lives next to the file
  return updateJson(
    fileOf(String(id)),
    (entry: ScheduleEntry | null) => (entry ? change(entry) : undefined),
    isEntry,
    getEntry(id)?.receipt ? { mode: 0o600 } : undefined,
  )
}

/**
 * Delete an entry; returns it, or null when there was none. A call report's receipt is settled
 * first (`receiptState`: cancelled, or missed when the scheduler gave up waiting): one on its way
 * becomes of unknown delivery, one done keeps its state (call-receipts.ts settleReport).
 */
export function removeEntry(id: unknown, receiptState: ReceiptState = 'cancelled'): ScheduleEntry | null {
  let removed: ScheduleEntry | null = null
  if (!ID.test(String(id))) return null
  mkdirSync(scheduleDir(), { recursive: true })
  const existing = getEntry(id)
  if (existing?.receipt) settleReport(existing, receiptState)
  updateJson(
    fileOf(String(id)),
    (entry: ScheduleEntry | null) => {
      removed = entry
      return entry ? null : undefined
    },
    isEntry,
  )
  return removed
}

// The log is appended to by the scheduler only; it is cut back to the newest runs now and then.
const LOG_KEEP = 200

export function logRun(record: unknown): void {
  try {
    mkdirSync(scheduleDir(), { recursive: true })
    appendFileSync(logFile(), `${JSON.stringify(record)}\n`)
    const lines = readFileSync(logFile(), 'utf8').split('\n').filter(Boolean)
    if (lines.length > LOG_KEEP * 1.5) writeFileSync(logFile(), `${lines.slice(-LOG_KEEP).join('\n')}\n`)
  } catch {}
}

/** The newest `limit` runs, newest first. */
export function readLog(limit = 30): unknown[] {
  try {
    return readFileSync(logFile(), 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-limit)
      .reverse()
      .map((line): unknown => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ watches (#486)
//
// A watch (core/watches.ts) is a schedule entry of kind 'watch' in a folder of its own beside the
// entries, `schedule/watches/`, so a board from before watches (a downgrade) does not see one at all
// rather than typing its wait text in as a plain reminder. Only `board wait --probe` makes one
// (addWatch): no route of the web board, the phone, the tunnel or Team imports it. When its probe
// fires it becomes a plain one-off reminder under the same id (fireWatch), which the scheduler
// sends as it sends any.

export const watchesDir = (): string => join(scheduleDir(), 'watches')
const watchFile = (id: string): string => join(watchesDir(), `${id}.json`)
const isWatchEntry = (v: unknown): v is WatchEntry => isEntry(v) && isWatch(v)

const watchRecords = folderRecords(isEntryFile, isWatchEntry)

/** Every watch, soonest check first. */
export const listWatches = (): WatchEntry[] => soonestFirst(watchRecords(watchesDir()))

export function getWatch(id: unknown): WatchEntry | null {
  return ID.test(String(id)) ? readJson(watchFile(String(id)), isWatchEntry) : null
}

/** What a new watch is made of; the id and creation time are added here. */
export type NewWatch = {
  key: string
  text: string
  next: number
  probe: WatchEntry['probe']
  name?: string
  pane?: string
  cwd?: string
  by?: string
  from?: SessionRef
}

/**
 * A new watch for `fields.key`, under an id no entry or watch has; the session's earlier watch ends
 * (one watch per session: a new `board wait` replaces it), and those of `alsoIds` (endWatches).
 * Returns it and the ones it ended.
 */
export function addWatch(
  fields: NewWatch,
  alsoIds: readonly string[] = [],
): { watch: WatchEntry; ended: WatchEntry[] } {
  const ended = endWatches(fields.key, alsoIds)
  mkdirSync(watchesDir(), { recursive: true })
  const clean = {
    ...fields,
    kind: 'watch' as const,
    text: cleanText(fields.text),
    name: cleanName(fields.name),
    ...(fields.from ? { from: { key: String(fields.from.key), name: cleanName(fields.from.name) } } : {}),
  }
  for (;;) {
    const id = randomBytes(3).toString('hex')
    if (getEntry(id)) continue
    const watch = updateJson(
      watchFile(id),
      (taken: WatchEntry | null) => (taken ? undefined : { id, ...clean, created: Date.now() }),
      isWatchEntry,
    )
    if (watch) return { watch, ended }
  }
}

/** Change a watch that still exists: the replacement, null to delete it, undefined to leave it. */
export function updateWatch(
  id: unknown,
  change: (watch: WatchEntry) => WatchEntry | null | undefined,
): WatchEntry | null | undefined {
  // No such watch: nothing to change, and no folder made for it (`board unschedule <typo>`).
  if (!ID.test(String(id)) || !existsSync(watchFile(String(id)))) return undefined
  return updateJson(watchFile(String(id)), (w: WatchEntry | null) => (w ? change(w) : undefined), isWatchEntry)
}

/**
 * Re-key a watch whose session moved to another device (#996, #1000): changes only key,
 * from/movedFrom keys, name and cwd (and clears stale pane and goneSince), never the probe
 * command or its timing. Updating cwd on a move into this computer changes where the probe runs.
 */
export function rekeyWatch(
  id: unknown,
  oldKey: string,
  newKey: string,
  opts?: { name?: string; cwd?: string },
): WatchEntry | undefined {
  return updateWatch(id, w => rekeyMovedWatch(w, oldKey, newKey, opts)) ?? undefined
}

/** Delete a watch; returns it, or null when there was none. */
export function removeWatch(id: unknown): WatchEntry | null {
  let removed: WatchEntry | null = null
  updateWatch(id, w => {
    removed = w
    return null
  })
  return removed
}

/**
 * End every watch of a session (`board doing`, `done`, `clear`, a new `wait`); returns them.
 * `alsoIds`: watches of the session before a /clear that this one took over (services/watches.ts
 * takenOver), which the scheduler would only follow here at their next check.
 */
export function endWatches(key: string, alsoIds: readonly string[] = []): WatchEntry[] {
  return listWatches()
    .filter(w => w.key === key || alsoIds.includes(w.id))
    .map(w => removeWatch(w.id))
    .filter((w): w is WatchEntry => w !== null)
}

/**
 * A watch whose probe fired becomes a plain one-off reminder due now, "[board reminder from watch]
 * <text>", under the watch's id: written while the watch's lock is held, then the watch goes. A
 * board stopped between the two finds the reminder there with the same text on its next run and
 * only removes the watch; an entry of something else under that id gets the reminder a new id.
 * Returns the reminder, null when the watch was gone (cancelled, replaced) meanwhile.
 */
export function fireWatch(id: string, text: string, now = Date.now()): ScheduleEntry | null {
  let fired: ScheduleEntry | null = null
  updateWatch(id, w => {
    const reminder = {
      key: w.key,
      text: cleanText(text),
      at: now,
      next: now,
      ...(w.name !== undefined && { name: cleanName(w.name) }),
      ...(w.pane !== undefined && { pane: w.pane }),
      ...(w.cwd !== undefined && { cwd: w.cwd }),
      ...(w.movedFrom !== undefined && { movedFrom: w.movedFrom }),
      by: w.by ?? 'agent',
      from: WATCH_FROM,
    }
    const there = getEntry(id)
    // The reminder is the watch's own: the session's cap does not refuse it.
    if (there)
      fired = there.key === reminder.key && there.text === reminder.text ? there : addEntry(reminder, { overCap: true })
    else {
      mkdirSync(scheduleDir(), { recursive: true })
      fired =
        updateJson(
          fileOf(id),
          (taken: ScheduleEntry | null) => (taken ? undefined : { id, ...reminder, created: now }),
          isEntry,
        ) ?? addEntry(reminder, { overCap: true })
    }
    return null
  })
  return fired
}

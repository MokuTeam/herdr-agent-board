// The quiet window (config.json `quietWindow`): a daily stretch of local time in which nothing
// wakes a session by itself. The scheduler holds its due runs (reminders, restarts, sleeps)
// until the window ends; they go then, as runs that came due while the board was off do. No
// verifier is started for a held done meanwhile (services/work-verify.ts, #1102). Waking by hand
// (the board, `board resume`, a Telegram message) is not held.
//
//   "quietWindow": { "start": "23:00", "end": "08:00", "timeZone": "Europe/Berlin" }
//
// start and end are 24-hour HH:MM in timeZone (an IANA zone; default: this machine's); the window
// may cross midnight; start equal to end is no window. Not set, false or null: no quiet window.

import { addDays, dateIn, instantIn, localZone } from './time.ts'

export interface QuietWindow {
  start: string
  end: string
  timeZone: string
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

const minutesOf = (hhmm: string): number => {
  const m = HHMM.exec(hhmm) as RegExpExecArray
  return Number(m[1]) * 60 + Number(m[2])
}

/** The window config.json describes, or why it is not one; null for none. */
export function quietWindowOf(raw: unknown): { window: QuietWindow } | { error: string } | null {
  if (raw === undefined || raw === null || raw === false) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'not an object' }
  const r = raw as Record<string, unknown>
  const start = String(r.start ?? '')
  const end = String(r.end ?? '')
  if (!HHMM.test(start) || !HHMM.test(end)) return { error: 'start and end must be HH:MM (24-hour)' }
  const timeZone = typeof r.timeZone === 'string' && r.timeZone ? r.timeZone : localZone()
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone })
  } catch {
    return { error: `unknown time zone ${timeZone}` }
  }
  return { window: { start, end, timeZone } }
}

/** Minutes since local midnight in the window's time zone. */
function localMinutes(w: QuietWindow, now: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: w.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(now))
  const part = (type: string): number => Number(parts.find(p => p.type === type)?.value ?? 0)
  return part('hour') * 60 + part('minute')
}

/** Whether `now` (ms) falls in the window. */
export function inQuietWindow(w: QuietWindow, now: number): boolean {
  const s = minutesOf(w.start)
  const e = minutesOf(w.end)
  const n = localMinutes(w, now)
  if (s === e) return false
  return s < e ? n >= s && n < e : n >= s || n < e
}

/** The first end of the window after `at` (ms); null for a window that never holds. */
export function quietWindowEndAfter(w: QuietWindow, at: number): number | null {
  if (w.start === w.end) return null
  const [h, m] = w.end.split(':').map(Number) as [number, number]
  const today = instantIn(dateIn(at, w.timeZone), [h, m, 0], w.timeZone)
  return today > at ? today : instantIn(addDays(dateIn(at, w.timeZone), 1), [h, m, 0], w.timeZone)
}

/**
 * The window as Settings shows it (#1096, the payload's `quietWindow`): on with its values, or off
 * with what turning it on would set (23:00 to 08:00 in this machine's zone). `localZone` is this
 * machine's; `error` says config.json has a window the scheduler ignores.
 */
export interface QuietWindowView extends QuietWindow {
  on: boolean
  localZone: string
  error?: true
}

export function quietWindowView(raw: unknown): QuietWindowView {
  const here = localZone()
  const q = quietWindowOf(raw)
  if (q && 'window' in q) return { on: true, ...q.window, localZone: here }
  return {
    on: false,
    start: '23:00',
    end: '08:00',
    timeZone: here,
    localZone: here,
    ...(q && { error: true as const }),
  }
}

// MokuPilot call-start / call-end notifications (#1008): pure validation, prompt text, TZ
// formatting, and card wait TTL helpers shared across CLI, node bridge, routes, notices, and
// scheduler. No I/O here.

export const CALL_START_KIND = 'call-start'
export const CALL_START_UPDATE_KIND = 'call-start-update'
export const CALL_END_KIND = 'call-end'
export const CALL_WAIT_TTL_MS = 4 * 3600 * 1000
export const CALL_END_REASONS = ['discarded', 'no-report'] as const
export type CallEndReason = (typeof CALL_END_REASONS)[number]
export type CallHarness = 'claude' | 'agy'

export const CALL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const FORK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/
export const MAX_CALL_TITLE = 200
export const MAX_WAIT_TITLE = 120

export interface CallStartInput {
  session: string
  fork: string | null
  title: string | null
  start: string
  callId: string | null
  harness: CallHarness | null
}

export interface CallEndInput {
  session: string | null
  callId: string
  reason: CallEndReason
  harness: CallHarness | null
}

export interface CardCallWait {
  wait: string
  callId?: string
  fork?: string
  title?: string
  start: string
  harness?: CallHarness
  at: number
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are stripped from terminal-bound text
const CONTROL = /[\x00-\x1f\x7f]/g

/** Normalize a meeting title for prompt and card display: strip control characters, collapse spaces, bound length. */
export function cleanCallTitle(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_CALL_TITLE)
}

/** Validate an optional `--harness` value (`claude` or `agy`). */
export function parseHarnessFlag(raw: unknown): CallHarness | null | { error: string } {
  if (raw === undefined || raw === null || raw === '') return null
  if (raw === 'claude' || raw === 'agy') return raw
  return { error: 'harness must be claude or agy' }
}

/** Validate and normalize call-start parameters from CLI or HTTP bridge. */
export function parseCallStartInput(raw: {
  session?: unknown
  fork?: unknown
  title?: unknown
  start?: unknown
  callId?: unknown
  harness?: unknown
}): CallStartInput | { error: string } {
  const session = typeof raw.session === 'string' ? raw.session.trim() : ''
  if (!UUID_RE.test(session)) return { error: 'session must be a UUID' }
  let fork: string | null = null
  if (raw.fork !== undefined && raw.fork !== null && raw.fork !== '') {
    const trimmed = typeof raw.fork === 'string' ? raw.fork.trim() : ''
    if (!FORK_ID_RE.test(trimmed)) {
      return { error: 'fork must be 1-128 letters, digits, dots, colons, underscores or hyphens' }
    }
    fork = trimmed
  }
  const title = cleanCallTitle(raw.title) || null
  const start = typeof raw.start === 'string' ? raw.start.trim() : ''
  if (!ISO_TIME_RE.test(start) || !Number.isFinite(Date.parse(start))) {
    return { error: 'start must be a valid ISO 8601 timestamp' }
  }
  let callId: string | null = null
  if (raw.callId !== undefined && raw.callId !== null && raw.callId !== '') {
    const trimmed = typeof raw.callId === 'string' ? raw.callId.trim() : ''
    if (!CALL_ID_RE.test(trimmed)) {
      return { error: 'call-id must be 1-128 letters, digits, dots, colons, underscores or hyphens' }
    }
    callId = trimmed
  }
  const harness = parseHarnessFlag(raw.harness)
  if (typeof harness === 'object' && harness !== null) return harness
  return { session, fork, title, start, callId, harness }
}

/** Validate and normalize call-end parameters from CLI or HTTP bridge. */
export function parseCallEndInput(raw: {
  session?: unknown
  callId?: unknown
  reason?: unknown
  harness?: unknown
}): CallEndInput | { error: string } {
  let session: string | null = null
  if (raw.session !== undefined && raw.session !== null && raw.session !== '') {
    const trimmed = typeof raw.session === 'string' ? raw.session.trim() : ''
    if (!UUID_RE.test(trimmed)) return { error: 'session must be a UUID' }
    session = trimmed
  }
  const callId = typeof raw.callId === 'string' ? raw.callId.trim() : ''
  if (!CALL_ID_RE.test(callId)) {
    return { error: 'call-id must be 1-128 letters, digits, dots, colons, underscores or hyphens' }
  }
  let reason: CallEndReason = 'no-report'
  if (raw.reason !== undefined && raw.reason !== null && raw.reason !== '') {
    if (raw.reason !== 'discarded' && raw.reason !== 'no-report') {
      return { error: 'reason must be discarded or no-report' }
    }
    reason = raw.reason
  }
  const harness = parseHarnessFlag(raw.harness)
  if (typeof harness === 'object' && harness !== null) return harness
  return { session, callId, reason, harness }
}

function validZone(zone?: string): string | undefined {
  if (!zone) return undefined
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone })
    return zone
  } catch {
    return undefined
  }
}

/** Format HH:MM from an ISO timestamp in the board's configured time zone (or local time zone). */
export function formatStartHHMM(iso: string, zone?: string): string {
  const ms = Date.parse(iso.trim())
  if (!Number.isFinite(ms)) return ''
  const tz = validZone(zone)
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(tz ? { timeZone: tz } : {}),
  }).format(new Date(ms))
}

/** Format an ISO timestamp in the board's time zone for prompt display (e.g. `2026-11-30 21:00 (GMT+4)`). */
export function formatStartDisplay(iso: string, zone?: string): string {
  const trimmed = iso.trim()
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return trimmed
  const tz = validZone(zone)
  const parts = new Intl.DateTimeFormat('en-GB', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
    ...(tz ? { timeZone: tz } : {}),
  }).formatToParts(new Date(ms))
  const get = (type: string): string => parts.find(p => p.type === type)?.value ?? ''
  const date = `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
  const offset = get('timeZoneName')
  return offset ? `${date} (${offset})` : date
}

/** Format the schedule entry text stored for a call-start notification (first line is the title). */
export function formatCallStartText(
  input: { title?: string | null; start: string; fork?: string | null },
  zone?: string,
): string {
  const lines = [`# ${input.title || 'MokuPilot call'}`, `Start: ${formatStartDisplay(input.start, zone)}`]
  if (input.fork) lines.push(`Fork: ${input.fork}`)
  return lines.join('\n')
}

/** Format the one-line service note delivered when a call ends without a report. */
export function formatCallEndText(opts: { title?: string | null; reason: CallEndReason }): string {
  const name = opts.title ? ` "${opts.title}"` : ''
  return opts.reason === 'discarded'
    ? `Call${name} ended without a report (discarded).`
    : `Call${name} ended without a report.`
}

/** Russian waiting reason placed on the source session's card while the call runs. */
export function callStartWaitText(title: string | null | undefined, start: string, zone?: string): string {
  const hhmm = formatStartHHMM(start, zone)
  if (title) {
    const shortTitle = title.length > MAX_WAIT_TITLE ? `${title.slice(0, MAX_WAIT_TITLE - 1).trimEnd()}...` : title
    return hhmm ? `на звонке MokuPilot: ${shortTitle} с ${hhmm}` : `на звонке MokuPilot: ${shortTitle}`
  }
  return hhmm ? `на звонке MokuPilot с ${hhmm}` : 'на звонке MokuPilot'
}

/** Runtime guard for a persisted `CardCallWait` entry. */
export function isCardCallWait(v: unknown): v is CardCallWait {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const r = v as Record<string, unknown>
  return (
    typeof r.wait === 'string' &&
    r.wait.length > 0 &&
    typeof r.start === 'string' &&
    r.start.length > 0 &&
    typeof r.at === 'number' &&
    Number.isFinite(r.at) &&
    (r.callId === undefined || typeof r.callId === 'string') &&
    (r.fork === undefined || typeof r.fork === 'string') &&
    (r.title === undefined || typeof r.title === 'string') &&
    (r.harness === undefined || r.harness === 'claude' || r.harness === 'agy')
  )
}

/** Read all active call-start wait entries from a card, normalizing legacy single `callWait` to a list. */
export function cardCallWaitsOf(card: { callWaits?: unknown; callWait?: unknown } | null | undefined): CardCallWait[] {
  if (!card) return []
  if (Array.isArray(card.callWaits)) return card.callWaits.filter(isCardCallWait)
  return isCardCallWait(card.callWait) ? [card.callWait] : []
}

/** Drop call-start waits once `ttlMs` (default 4 hours) has elapsed from the earlier of `--start` and `at`. */
export function pruneExpiredCallWaits(
  waits: readonly CardCallWait[],
  now: number,
  ttlMs = CALL_WAIT_TTL_MS,
): { active: CardCallWait[]; expired: boolean } {
  const active: CardCallWait[] = []
  let expired = false
  for (const w of waits) {
    const parsedStart = Date.parse(w.start)
    const base = Number.isFinite(parsedStart) ? Math.min(parsedStart, w.at) : w.at
    if (now - base >= ttlMs) expired = true
    else active.push(w)
  }
  return { active, expired }
}

/** Return an updated copy of `card` with expired call-start waits cleared; `changed: false` when nothing expired. */
export function effectiveCardCallWait<
  T extends { wait?: string; waitSince?: number; callWaits?: CardCallWait[]; callWait?: CardCallWait },
>(card: T, now: number, ttlMs = CALL_WAIT_TTL_MS): { card: T; changed: boolean } {
  const list = cardCallWaitsOf(card)
  if (!list.length) return { card, changed: false }
  const { active, expired } = pruneExpiredCallWaits(list, now, ttlMs)
  if (!expired) return { card, changed: false }
  const next: T = { ...card }
  const matchesCallWait = !!card.wait && list.some(w => w.wait === card.wait)
  const latest = active[active.length - 1]
  if (latest) {
    next.callWait = latest
    next.callWaits = active
    if (matchesCallWait) {
      next.wait = latest.wait
      next.waitSince = latest.at
    }
  } else {
    delete next.callWait
    delete next.callWaits
    if (matchesCallWait) {
      delete next.wait
      delete next.waitSince
    }
  }
  return { card: next, changed: true }
}

// The start gate (#1207): how many sessions may start or wake at once on this computer, and whether
// memory lets one more begin. On 2026-12-09 nine sessions woke or started within an hour on a 16 GB
// server, six of them in 16 s, and it ran out of memory. Wakes (the wake process, the board while
// wake does not answer) and starts (the board's launches, spawn-agent run without the board) take
// their turn in one queue, in the order they asked, kept as tickets in a folder they all share
// (adapters/start-gate.ts). At most `atOnce` run at once; while the memory guard is on, none begins
// below its warn level, measured as the guard measures (core/housekeeping.ts bindingMemory). Pure: the
// tickets, the setting and the memory figure come in.
//
// config.json's `starts`, every field optional:
//   { "atOnce": 2 }     starts and wakes under way at once, at most (0: no limit)
//   { "waitSec": 40 }   how long a wake (or spawn-agent) waits for its turn before it gives up,
//                       saying why (10 to 600); a launch on the board waits START_WAIT_MAX_SEC. With
//                       wake.wakeTimeoutSec (120) under the 165 s a wake asked for over the
//                       network waits for its answer (core/wake/node-route.ts), so the reason reaches it

export type StartKind = 'wake' | 'spawn'

/** One start or wake that waits for its turn or has it. */
export interface StartTicket {
  /** Its file's name: sorts in the order asked. */
  id: string
  kind: StartKind
  /** The session's name, for the log and the card. */
  name: string
  /** The session it wakes or starts, when known: the board shows a queued wake on that card. */
  session?: string
  pid: number
  /** When it asked (ms). */
  at: number
  /** When it got its turn (ms); absent while it waits. */
  since?: number
  /** Why it waits, as it last found: the board shows a queued wake on its card. */
  wait?: StartWait
}

/** Why one waits, as data: the page words it (launch cards), waitWords for the log and errors. */
export type StartWait =
  | { kind: 'starts'; running: number; max: number }
  | { kind: 'memory'; freeMb: number; needMb: number }
  | { kind: 'order'; ahead: number }

export interface StartRule {
  /** At most this many under way at once; 0 for no limit. */
  atOnce: number
  /** How long one waits for its turn, in seconds. */
  waitSec: number
}

export const START_DEFAULTS: StartRule = { atOnce: 2, waitSec: 40 }

/** A turn held longer than this counts no more: a process that stopped without letting go. */
export const START_LEASE_MS = 10 * 60_000

/**
 * The longest anyone waits for a turn (s): `waitSec` at most, and a launch on the board, whose card
 * says why it waits and can be dismissed, waits this long. A waiting ticket older than this and a
 * minute counts no more (its pid taken by another process since).
 */
export const START_WAIT_MAX_SEC = 600

const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null

/** config.json's `starts` with the defaults for what it does not say or says wrongly. */
export function startRuleOf(raw: unknown): StartRule {
  const r = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    atOnce: intIn(r.atOnce, 0, 50) ?? START_DEFAULTS.atOnce,
    waitSec: intIn(r.waitSec, 10, START_WAIT_MAX_SEC) ?? START_DEFAULTS.waitSec,
  }
}

const asked = (a: StartTicket, b: StartTicket): number => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * The tickets that still count: their process runs (`alive`), a turn is not held past
 * START_LEASE_MS, and a wait is not older than anyone waits. In the order asked.
 */
export function liveTickets(
  tickets: readonly StartTicket[],
  now: number,
  alive: (pid: number) => boolean,
): StartTicket[] {
  return tickets
    .filter(
      t =>
        alive(t.pid) &&
        (t.since === undefined ? now - t.at < START_WAIT_MAX_SEC * 1000 + 60_000 : now - t.since < START_LEASE_MS),
    )
    .sort(asked)
}

/**
 * Whether ticket `id` may begin now (null) or why it waits: its own session starting or waking in
 * another's turn, the slots all taken, memory below the guard's warn level (`warnMb` null: the guard is
 * off or memory could not be read), or others that asked before it still waiting. `tickets`:
 * liveTickets, its own among them. One turn per session at a time: two processes that wake the same one
 * (the board's page and its terminal, wake on its way out and the board) would both find its pane at
 * the prompt and type the wake line twice; the second finds it up. One that waits for its session's turn
 * holds up no one behind it.
 */
export function startTurn(
  tickets: readonly StartTicket[],
  id: string,
  o: { atOnce: number; freeMb: number | null; warnMb: number | null },
): StartWait | null {
  const own = tickets.find(t => t.id === id)
  const others = tickets.filter(t => t.since !== undefined && t.id !== id)
  const underWay = (t: StartTicket): boolean => !!t.session && others.some(r => r.session === t.session)
  if (own && underWay(own)) return { kind: 'order', ahead: 1 }
  const running = others.length
  if (o.atOnce > 0 && running >= o.atOnce) return { kind: 'starts', running, max: o.atOnce }
  if (o.warnMb !== null && o.freeMb !== null && o.freeMb < o.warnMb)
    return { kind: 'memory', freeMb: o.freeMb, needMb: o.warnMb }
  const ahead = own
    ? tickets.filter(t => t.since === undefined && t.id !== id && asked(t, own) < 0 && !underWay(t)).length
    : 0
  return ahead > 0 ? { kind: 'order', ahead } : null
}

/** Why it waits, in a line for wake's log, a refusal and spawn-agent's output. */
export function waitWords(w: StartWait): string {
  if (w.kind === 'memory') return `waiting for memory: ${w.freeMb} MB free, the memory guard warns below ${w.needMb} MB`
  if (w.kind === 'starts') return `waiting for a turn: ${w.running} of ${w.max} starts and wakes under way`
  return `waiting for a turn: ${w.ahead} ahead in the queue`
}

/** Why it waits, in the page's words (core/i18n/launch-strings.ts `launch.turn.*`). */
export function turnText(w: StartWait, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (w.kind === 'memory') return t('launch.turn.memory', { free: w.freeMb, need: w.needMb })
  if (w.kind === 'starts') return t('launch.turn.starts', { running: w.running, max: w.max })
  return t('launch.turn.order', { ahead: w.ahead })
}

/** Free memory that moved less than this is the same wait: the figure moves by tens of MB a second. */
const SAME_MB = 100

/** The same wait (the log, spawn-agent and the card say it once). */
export function sameWait(a: StartWait | null, b: StartWait | null): boolean {
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'memory' && b.kind === 'memory')
    return a.needMb === b.needMb && Math.abs(a.freeMb - b.freeMb) < SAME_MB
  return waitWords(a) === waitWords(b)
}

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A wait read back from a ticket or a device's payload; null for anything else. */
export function waitOf(v: unknown): StartWait | null {
  if (typeof v !== 'object' || v === null) return null
  const r = v as Record<string, unknown>
  if (r.kind === 'starts' && count(r.running) && count(r.max)) return { kind: 'starts', running: r.running, max: r.max }
  if (r.kind === 'memory' && count(r.freeMb) && count(r.needMb))
    return { kind: 'memory', freeMb: r.freeMb, needMb: r.needMb }
  if (r.kind === 'order' && count(r.ahead)) return { kind: 'order', ahead: r.ahead }
  return null
}

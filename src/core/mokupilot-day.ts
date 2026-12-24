// A MokuPilot day session on the board (#331). MokuPilot drives it as `claude -p` over stream-json
// with every hook off (`--settings {"disableAllHooks": true}`), so none of the board's hooks run in
// it and herdr names no session in the pane MokuPilot runs in. What the board knows of it comes
// from MokuPilot's day folder, <day root>/<YYYY-MM-DD>/ (the root: MOKUPILOT_DAY_ROOT, else
// ~/.meeting-copilot/day), the contract on issue #331:
//   state.json  { provider, fork_session, ended_at, herdr_pane, ... }: the day runs while
//               fork_session is set and ended_at is null; fork_session is its Claude session id;
//               herdr_pane the pane MokuPilot runs in, when it runs in one; alive_at (unix seconds) a
//               heartbeat about every 30 s, 0 once MokuPilot is closed, not written by every version
//   inbox/      one file per message, <16-digit microseconds>-<8 hex>.json, { from, text, at }
//               (unix seconds), written whole (a temporary file renamed): MokuPilot types each into
//               the day session as "[report] <from>: <text>" (`meet day --report` writes the same)
// Typing into its pane would reach MokuPilot's console, not the session: messages go to the inbox.
// Pure: what the files say, read and written by adapters/mokupilot-day.ts.
import { SAFE_NAME } from './call-agent.ts'
import { CODEX_AGENT, isCodexSession } from './codex.ts'

export type DayProvider = 'claude' | 'codex'

/** The running day's session as its state.json says. */
export interface DaySession {
  /** Its agent harness: Claude Code or Codex. */
  provider: DayProvider
  /** Its Claude session id or Codex thread id. */
  session: string
  /** The herdr pane MokuPilot runs in, '' when it does not say. */
  pane: string
  /** Its working folder from state.json, '' when absent. */
  cwd: string
  /** The name MokuPilot gave the day in state.json, '' when absent. */
  name: string
  /** Its heartbeat stopped (#1498): MokuPilot is closed, crashed, or its computer has just been asleep. */
  away?: true
}

const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/** A herdr pane id as herdr writes it (`wP:p9N`), else ''. */
const paneId = (v: unknown): string =>
  typeof v === 'string' && /^[A-Za-z0-9:_-]{1,64}$/.test(v.trim()) ? v.trim() : ''

/** The day a state.json says runs, null for none: not Claude or Codex, no session yet, or ended. */
export function parseDayState(raw: unknown): DaySession | null {
  const d = rec(raw)
  if (!d) return null
  const provider = d.provider
  if (provider !== 'claude' && provider !== CODEX_AGENT) return null
  const session = typeof d.fork_session === 'string' ? d.fork_session : ''
  if (provider === CODEX_AGENT ? !isCodexSession(session) : !SAFE_NAME.test(session)) return null
  if (d.ended_at !== undefined && d.ended_at !== null) return null
  return {
    provider,
    session,
    pane: paneId(d.herdr_pane),
    cwd: text(d.cwd, 1000),
    name: text(d.name, 60),
  }
}

/** The ids in a state.json list that may be session ids, in order, each once. */
const ids = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((s): s is string => typeof s === 'string' && SAFE_NAME.test(s)))] : []

/** A day in the owner's own terminal: its session is theirs, and goes on from none of MokuPilot's (#1358). */
export const isTerminalDay = (raw: unknown): boolean => rec(raw)?.mode === 'terminal'

/** The most earlier conversations a node's day card names, the newest ones (#1358): months of days. */
export const MAX_DAY_FROM = 200

/**
 * The conversations a running day had before the one it runs now (#403): `rotated_from`,
 * which MokuPilot extends each time it rotates the day into a new conversation, oldest first. []
 * for a state.json that is no running day, or a terminal day (its session is the owner's).
 */
export function rotatedFrom(raw: unknown): string[] {
  const day = parseDayState(raw)
  if (!day || isTerminalDay(raw)) return []
  return ids(rec(raw)?.rotated_from).filter(s => s !== day.session)
}

/**
 * The conversations of an earlier day that a later day follows on from (#403): a day that
 * MokuPilot ran as its own agent (`mode: agent`; a terminal day's session is the owner's own), its
 * rotated ones first, then its last. [] for any other. One without `ended_at` counts too: MokuPilot
 * was restarted or crashed in it, and it is over once a later day runs (#1373).
 */
export function earlierAgentDay(raw: unknown): string[] {
  const d = rec(raw)
  if ((d?.provider !== 'claude' && d?.provider !== CODEX_AGENT) || d.mode !== 'agent') return []
  return ids([...(Array.isArray(d.rotated_from) ? d.rotated_from : []), d.fork_session])
}

/** A pi day (#393): its task board is pi's file, which the board copies into threads while they are on. */
export interface PiDay {
  /** Its pi session id: the task board is ~/.agent-boards/pi/<session>.json. */
  session: string
  /** Its folder, which decides the lane of the threads copied from it. */
  cwd: string
  /** The name MokuPilot gave the day, '' when none. */
  name: string
}

/** The pi day a state.json says runs, null for none: not pi's, no session yet, or ended. */
export function parsePiDay(raw: unknown): PiDay | null {
  const d = rec(raw)
  if (d?.provider !== 'pi') return null
  const session = typeof d.fork_session === 'string' ? d.fork_session : ''
  if (!SAFE_NAME.test(session)) return null
  if (d.ended_at !== undefined && d.ended_at !== null) return null
  return { session, cwd: text(d.cwd, 1000), name: text(d.name, 60) }
}

/** Whether a state.json had a day at all, running or over: one with a session, or that had one before. */
export const hadDay = (raw: unknown): boolean => {
  const d = rec(raw)
  return !!text(d?.fork_session, 1) || ids(d?.rotated_from).length > 0
}

/** Whether a state.json says its day is over. */
export const dayEnded = (raw: unknown): boolean => (rec(raw)?.ended_at ?? null) !== null

/** Whether a state.json says a day runs, of any provider. */
export const dayRuns = (raw: unknown): boolean => !!(parseDayState(raw) ?? parsePiDay(raw))

/** How old a running day's heartbeat may be. */
const ALIVE_MS = 120_000

/** Whether an unfinished day's heartbeat is fresh; null from a MokuPilot that writes none. */
export function dayBeats(raw: unknown, now: number): boolean | null {
  const beat = rec(raw)?.alive_at
  return typeof beat === 'number' ? Math.abs(now - beat * 1000) <= ALIVE_MS : null
}

/**
 * Whether the app that runs now (`started`: when, unix seconds; null for none) may still have the
 * unfinished day of an earlier date (#1373): it was there before that date ended, as one started
 * later does not resume the day.
 * shortcut: a pid the system gave to another process counts as the app, until every MokuPilot writes alive_at.
 */
export const dayGoesOn = (date: string, started: number | null): boolean =>
  started !== null && started * 1000 < dayEnd(date)

/** Whether an item is the day's session with its day running, not one that does not answer now (#1498). */
export const isRunningDay = (i: { readonly day?: true; readonly dayAway?: true }): boolean => !!i.day && !i.dayAway

/** When a day folder's local date ends. */
export function dayEnd(name: string): number {
  const [y = 0, m = 1, d = 1] = name.split('-').map(Number)
  return new Date(y, m - 1, d + 1).getTime()
}

/** The day folder's name for a time: its local date, as MokuPilot names it. */
export function dayName(at: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`
}

/** An inbox file's name: microseconds since 1970, 16 digits, then 8 hex characters. */
export const reportName = (micros: number, hex: string): string =>
  `${String(Math.max(0, Math.trunc(micros))).padStart(16, '0')}-${hex}.json`

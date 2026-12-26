// MokuPilot's day folder (#331, core/mokupilot-day.ts): the day running now, and a message put in
// its inbox for MokuPilot to type into the day session. MokuPilot takes the folder of the date the
// day starts on and keeps it until the day ends, so past midnight it is an earlier date's (#1373).
// A day whose heartbeat stopped does not run, but is not over either (#1498): MokuPilot may be closed for
// a moment, or its computer was asleep, and the same day goes on after. Until it is over it keeps its
// card, threads and watches, and what is sent to it waits (services/scheduler.ts).
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CODEX_AGENT, isCodexSession } from '../core/codex.ts'
import type { MokupilotAppFile } from '../core/mokupilot.ts'
import {
  type DaySession,
  dayBeats,
  dayEnded,
  dayGoesOn,
  dayName,
  dayRuns,
  earlierAgentDay,
  hadDay,
  isTerminalDay,
  type PiDay,
  parseDayState,
  parsePiDay,
  reportName,
  rotatedFrom,
} from '../core/mokupilot-day.ts'
import { readConfigFile } from './config-file.ts'
import { readMokupilotApp } from './mokupilot-app.ts'
import { mokupilotHere } from './mokupilot-call.ts'

export type { PiDay }

/** The days' folder: MOKUPILOT_DAY_ROOT (a leading ~ is the home), else ~/.meeting-copilot/day. */
export function dayRoot(home = homedir()): string {
  const own = process.env.MOKUPILOT_DAY_ROOT?.trim()
  if (!own) return join(home, '.meeting-copilot', 'day')
  return own === '~' || /^~[\\/]/.test(own) ? join(home, own.slice(1)) : own
}

export interface DayLook {
  root?: string
  now?: Date
  /** MokuPilot's app while it runs, null for none; asked only about a day of an earlier date. */
  app?: () => MokupilotAppFile | null
}

/** A folder's state.json: null for none, undefined when it cannot be read (half-written, or held by another program). */
function readState(folder: string): unknown {
  try {
    return JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined
  }
}

/** The names of the day folders before `date`, oldest first; throws when they cannot be listed. */
const foldersBefore = (root: string, date: string): string[] =>
  readdirSync(root)
    .filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n) && n < date)
    .sort()

/** How long an earlier folder's day found over is not looked at again: MokuPilot's heartbeat comes as often. */
const LOOK_AGAIN_MS = 30_000

/**
 * The earlier folder with an unfinished day ('' for none), and until when nothing is looked at. Kept
 * for a root and date: a board asks at every refresh.
 */
let unfinished = { of: '', date: '', until: 0 }

/** Looks no further than the newest folder that had a day: MokuPilot runs one at a time, so those before it are over. */
function newestUnfinished(root: string, today: string, now: number): Omit<typeof unfinished, 'of'> {
  const lookAgain = { date: '', until: now + LOOK_AGAIN_MS }
  let folders: string[]
  try {
    folders = foldersBefore(root, today)
  } catch {
    return lookAgain
  }
  for (const date of folders.reverse()) {
    const state = readState(join(root, date))
    if (state === null) continue
    if (dayRuns(state)) return { date, until: 0 }
    // It may be the running one, held for a moment or between two conversations.
    if (!dayEnded(state)) return lookAgain
    if (hadDay(state)) break
  }
  return { date: '', until: Number.POSITIVE_INFINITY }
}

/**
 * The folder of the day that is not over, of any provider, with its state.json as read and whether it
 * runs now (`alive`, #1498): today's, else, when today had none, the newest earlier one's unfinished
 * day, while it is alive or its app may still go on with it (#1373). null for none.
 */
function dayFolder({ root = dayRoot(), now = new Date(), app = readMokupilotApp }: DayLook) {
  const today = dayName(now)
  const at = now.getTime()
  const state = readState(join(root, today))
  if (dayRuns(state)) return { date: today, folder: join(root, today), state, alive: dayBeats(state, at) !== false }
  if (state === undefined || hadDay(state)) return null
  const of = JSON.stringify([root, today])
  if (unfinished.of === of && at < unfinished.until) return null
  if (unfinished.of !== of || !unfinished.date) unfinished = { of, ...newestUnfinished(root, today, at) }
  const { date } = unfinished
  if (!date) return null
  const folder = join(root, date)
  const earlier = readState(folder)
  if (!dayRuns(earlier)) {
    if (dayEnded(earlier)) unfinished.of = '' // the folders are looked through again
    return null
  }
  const beats = dayBeats(earlier, at)
  if (beats || dayGoesOn(date, app()?.started ?? null)) return { date, folder, state: earlier, alive: beats !== false }
  unfinished.until = at + LOOK_AGAIN_MS
  return null
}

/** The day that is not over, running now or `away`, with its folder; null for none, or a state.json that cannot be read. */
export function currentDay(look: DayLook = {}): (DaySession & { folder: string }) | null {
  const found = dayFolder(look)
  const day = parseDayState(found?.state)
  return found && day && { ...day, folder: found.folder, ...(!found.alive && { away: true as const }) }
}

/**
 * Match a pane-less Codex thread id against the MokuPilot Codex day on this device that is not over
 * (`fork_session` equal to `session`, case-insensitive): what that session runs is its own, its
 * heartbeat late or not (#1498). Null when MokuPilot is disabled, there is no Codex day, or the id
 * does not match.
 */
export function runningCodexDay(
  session: string | undefined,
  { disabled = readConfigFile()?.mokupilot === false, ...look }: DayLook & { disabled?: boolean } = {},
): (DaySession & { folder: string }) | null {
  if (disabled || !session || !isCodexSession(session)) return null
  const day = currentDay(look)
  if (!day || day.provider !== CODEX_AGENT) return null
  if (day.session.toLowerCase() !== session.toLowerCase()) return null
  return day
}

/**
 * What the earlier days' folders said, read once for each conversation: a node asks at every refresh.
 * shortcut: what an earlier day writes after that is found by the next conversation, look again when days overlap.
 */
let earlierDays = { of: '', from: [] as string[] }

/**
 * The conversations the running day `session` follows on from (#403), oldest first: those of every
 * earlier day MokuPilot ran as its agent (#1358: also one before days the board missed, or before
 * the owner's terminal day), then the running day's own earlier ones; none for a terminal day. null
 * while the running day's state.json cannot be read or does not name `session` as its running
 * conversation (yet): the caller may look again.
 */
export function dayPredecessors(session: string, look: DayLook = {}): string[] | null {
  const root = look.root ?? dayRoot()
  const found = dayFolder({ ...look, root })
  const current = parseDayState(found?.state)
  if (!found || !current || current.session.toLowerCase() !== session.toLowerCase()) return null
  if (isTerminalDay(found.state)) return []
  const of = JSON.stringify([root, found.date, current.session])
  if (earlierDays.of !== of) {
    try {
      earlierDays = {
        of,
        from: foldersBefore(root, found.date).flatMap(n => earlierAgentDay(readState(join(root, n)))),
      }
    } catch {
      earlierDays = { of: '', from: [] }
    }
  }
  return [...new Set([...earlierDays.from, ...rotatedFrom(found.state)])].filter(
    s => s.toLowerCase() !== session.toLowerCase(),
  )
}

/** The pi day (#393) that is not over: its threads stay its own also while it is away. null for none or a state.json that cannot be read. */
export const currentPiDay = (look: DayLook = {}): PiDay | null => parsePiDay(dayFolder(look)?.state)

export interface DayGateOptions {
  /** Whether MokuPilot has run on this computer. */
  here?: () => boolean
  read?: () => DaySession | null
  now?: () => number
}

/**
 * The day session to show, for config.json's `cfg`: none where `"mokupilot": false` turns MokuPilot
 * off or it never ran here, without a look at its folder; whether it has run here is looked up once
 * a minute, as the call agents' gate does (adapters/mokupilot-call.ts callAgentsGate).
 */
export function dayGate({ here = mokupilotHere, read = currentDay, now = Date.now }: DayGateOptions = {}) {
  let seen = { at: Number.NEGATIVE_INFINITY, on: false }
  return (cfg: { readonly mokupilot?: unknown; readonly [key: string]: unknown }): DaySession | null => {
    if (cfg.mokupilot === false) return null
    if (now() - seen.at > 60_000) seen = { at: now(), on: here() }
    return seen.on ? read() : null
  }
}

let lastStamp = 0

/**
 * A message for the day session in `folder`'s inbox, whole or not at all; its path. Files go out in
 * the order they were written: each one's stamp is later than the one before, as MokuPilot's own.
 */
export function reportToDay(folder: string, sender: string, text: string, now = Date.now()): string {
  const inbox = join(folder, 'inbox')
  mkdirSync(inbox, { recursive: true, mode: 0o700 })
  lastStamp = Math.max(now * 1000, lastStamp + 1)
  const file = join(inbox, reportName(lastStamp, randomBytes(4).toString('hex')))
  const temp = join(inbox, `.board-${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(temp, JSON.stringify({ from: sender, text, at: now / 1000 }), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  return file
}

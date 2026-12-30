// The wake engine: what the wake process does, for every Claude profile (#150, #151). It looks at
// herdr and at the registries of every profile folder the board reads, keeps the last Claude
// session seen in each pane (the one writer of wake's session file), answers the old router's
// questions (/status, /sleeping, /awake), puts idle sessions to sleep on request or by the reaper,
// and wakes them through `board resume <id> --profile <id>`, in their own profile. A port of
// herdr-wake's router.mjs (remember, sleeping, awake, wakeTarget, sleepTarget, reapRound, plan),
// with the registry and the transcripts read in the session's own folder, and the "can wake" rule
// (call 9): a session is put to sleep only when the wake line could bring it back.
//
// A session's profile is its folder, the one whose registry has it; the listed profile's id only
// names it on the wake line. The reaper, the session file and the old router's answers are about
// Claude panes and Claude session ids only: never pi's panes, nor a `pane-<id>` key. A pi session
// is put to sleep and woken only when asked (#178), kept in a file of its own (`wake-pi.json`, by
// its session file) and listed by /sleeping?agents=all only (services/wake/pi.ts).
//
// A Claude session put to sleep gives its pane back where it can (#204, core/wake/freed.ts): its
// entry then goes under its session id, with where it comes back; a wake opens a new tab there and
// moves the entry to that pane before it wakes it as in its own. Sessions asleep in a pane kept
// before that get it closed once, at wake's first look with closePanes on (`tidy`, its marker
// `wake-tidy.json` beside the session file), by the same rule. One put in the archive meanwhile is
// forgotten. A sleeper kept in its pane is looked at again at every look after that (#243,
// `giveBack`): given back once what kept it has gone, or once herdr has restored its pane after
// starting over.
import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { archivedFiles, getArchived, isArchived } from '../../adapters/archive-store.ts'
import { isProjectMaster, readCard } from '../../adapters/cards.ts'
import type { LiveSession } from '../../adapters/claude-home.ts'
import { fileLines } from '../../adapters/file-lines.ts'
import type { HerdrSnapshot } from '../../adapters/herdr.ts'
import { type MemRow, memoryTable, nothingUnder } from '../../adapters/pane-facts.ts'
import type { LiveHit, ProfileHomes } from '../../adapters/profile-homes.ts'
import type { StartGate, StartTake } from '../../adapters/start-gate.ts'
import {
  isToForget,
  peekAgySleepers,
  peekPiSleepers,
  peekWakeForget,
  peekWakeSessions,
  readAgySleepers,
  readPiSleepers,
  readWakeLook,
  readWakeSessions,
  saveAgySleepers,
  savePiSleepers,
  saveWakeSessions,
  wakeForgot,
  writeWakeLook,
} from '../../adapters/wake-files.ts'
import type { WakeHerdr } from '../../adapters/wake-herdr.ts'
import { blocked, type Scope, unavailable } from '../../core/agent-policy.ts'
import { AGY_AGENT, agyDisplayName, agyPaneName, isAgySession } from '../../core/agy.ts'
import { CODEX_AGENT, codexOpenElsewhere, isCodexSession } from '../../core/codex.ts'
import { limitWait } from '../../core/dialogs/input-box.ts'
import { isPiSessionFile, parsePiTail, piProvider, piSessionCwd, piSessionId } from '../../core/pi.ts'
import {
  absoluteProfileDir,
  DEFAULT_PROFILE,
  defaultProfileDir,
  type ProfileSet,
  profileForDir,
} from '../../core/profiles.ts'
import { SESSION_ID } from '../../core/resume.ts'
import { waitWords } from '../../core/start-gate.ts'
import {
  type AgySleeper,
  type AgySleepers,
  type AgySleepingAnswer,
  agySleeperPane,
  agySleepingOf,
  agySleepLabel,
  agyWakeLine,
  agyWoken,
  findAgySleeper,
} from '../../core/wake/agy.ts'
import type { ReaperConfig, WakeConfig } from '../../core/wake/config.ts'
import { type FreedPlace, freePlan, tabFocused } from '../../core/wake/freed.ts'
import {
  findPiSleeper,
  type PiSleeper,
  type PiSleepers,
  type PiSleepingAnswer,
  piSleeperPane,
  piSleepingOf,
  piWakeLine,
  piWoken,
  sleepLabel,
} from '../../core/wake/pi.ts'
import { matchesAny, type ReapEntry, type Running, reapPlan } from '../../core/wake/reaper.ts'
import { CANNOT_WAKE, canWake, clearKeyFor, plainProfile, type WakeProfile } from '../../core/wake/rules.ts'
import {
  type AwakeAnswer,
  awakeOf,
  type Found,
  findSession,
  isFreed,
  markAwake,
  rememberSeen,
  type Seen,
  type SeenSnapshot,
  type SleepingAnswer,
  sleepingOf,
  sleepLabels,
  type WakeEntry,
  type WakeSessions,
} from '../../core/wake/sessions.ts'
import type { TelegramStatus } from '../../core/wake/status.ts'
import { awayRefusal } from '../switch-held.ts'
import {
  type AgyOps,
  type AgyWakeOutcome,
  type CodexOps,
  defaultAgyOps,
  putAgyToSleep,
  retryCodexLock,
  wakeAgy,
} from './agy.ts'
import { defaultCodexOps } from './codex.ts'
import { type Follow, followFiles } from './follow.ts'
import {
  atPrompt,
  freePane,
  type LookedAt,
  lineFor,
  lookAgain,
  PROFILE_NOT_PLAIN,
  paneBusy,
  putToSleep,
  type SleepMarks,
  type Timing,
  type WakeOutcome,
  wakeClaudeEntry,
  wakeInPane,
  wakeProfileFor,
  withPane,
} from './pane-ops.ts'
import { defaultPiOps, type PiOps, type PiWakeOutcome, putPiToSleep, wakePi } from './pi.ts'
import type { TabOps } from './tabs.ts'

export interface WakeEngineDeps {
  codexOnly?(): Scope | undefined
  herdr: WakeHerdr
  /**
   * The start gate (#1207, adapters/start-gate.ts): each wake waits its turn there, in one queue with
   * the board's starts. Absent: a wake goes at once, as before.
   */
  startGate?: StartGate
  /** services/deps.ts defaultDeps(cfg).homes */
  homes: ProfileHomes
  /** defaultDeps(cfg).profiles */
  profiles(): ProfileSet
  /** From the live config, without a fresh profile discovery for non-Claude agents. */
  closedProfiles?(): boolean
  /** Live: read again at each use. */
  settings(): WakeConfig
  sessionsFile: string
  /** adapters/resume-report.ts boardOnPath */
  boardOnPath(): boolean
  /** adapters/wake-transcripts.ts scheduledJobs */
  scheduled(path: string | null): Promise<boolean>
  log(text: string): void
  now?(): number
  platform?: string
  sleep?(ms: number): Promise<void>
  /**
   * Not the wake process (--reap-dry, --deliver): the session file peeked at, never set aside nor
   * written, so the wake process stays its one writer.
   */
  readOnly?: boolean
  /** pi's sleepers (#178); default: `wake-pi.json` beside the session file. */
  piFile?: string
  /** What putting pi to sleep and waking it need (services/wake/pi.ts); default: the real ones over `herdr`. */
  pi?: PiOps
  /** A pi session's card: the name given on the board and the folder its bridge last reported; default: the card store. */
  piCard?(session: string): { name?: string; account?: string }
  /** Antigravity (`agy`) sleepers (#631); default: `wake-agy.json` beside the session file. */
  agyFile?: string
  codexFile?: string
  codex?: CodexOps
  /** What putting `agy` to sleep and waking it need (services/wake/agy.ts); default: the real ones over `herdr`. */
  agy?: AgyOps
  /** An `agy` session's card name; default: the card store. */
  agyCard?(session: string): { name?: string; spawnName?: string }
  /** New tabs for sleepers whose pane wake closed (#204); default: `pi`'s. */
  tabs?: TabOps
  /** The card and the schedule following a session to its new pane (#204); default: the board's files. */
  follow?: Follow
  /** Whether Claude Code says the profile in the folder is logged out (#1745), undefined when it cannot tell; absent: never asked. */
  loggedOut?(dir: string, profile: string): Promise<boolean | undefined>
  /** Of these session ids, those in the board's archive; default: the archive's records. */
  archived?(sessions: readonly string[]): Set<string>
  /** Of these session ids, those moved to another device; default: the card store's `moved` mark. */
  moved?(sessions: readonly string[]): Set<string>
  /** The marker of the sleepers in kept panes given them back once (#204); default: `wake-tidy.json` beside the session file. */
  tidyFile?: string
  /**
   * The process table, read where herdr does not list a program a shell started, so that a restored
   * sleeper's shell is not taken as unused while something runs under it (#243); default: on Windows
   * adapters/pane-facts.ts memoryTable, elsewhere none (herdr's foreground list shows it there).
   */
  processTable?: (() => Promise<readonly MemRow[] | null>) | null
}

/** `busy`: it was not begun, for want of a turn to start (#1207) say, which is no word on the session (#1389). */
export type TargetAnswer =
  | { ok: true; pane: string; name: string; already?: true }
  | { ok: false; error: string; busy?: true }

/** POST /profile's answer: how many entries now name the new folder, or why none. */
export type MoveAnswer = { ok: true; entries: number } | { ok: false; error: string }

/** POST /hold's answer (#1117); a release says whether it let go of a hold (false: the pane had none). */
export type HoldAnswer = { ok: true; until?: number; released?: boolean } | { ok: false; error: string }

/** POST /moved's answer (#1117): how many of wake's records of the old session it forgot. */
export type MovedAnswer = { ok: true; forgot: number } | { ok: false; error: string }

/** A sleeper as `GET /sleeping?agents=all` lists it: Claude's as /sleeping does, then pi's (#178) and agy's (#631). */
export type AnySleepingAnswer = SleepingAnswer | PiSleepingAnswer | AgySleepingAnswer | AgySleepingAnswer<'codex'>

export interface StatusAnswer {
  pid: number
  started: string
  lastPoll: string | null
  lastError: string | null
  reaper: ReaperConfig
  sleeping: SleepingAnswer[]
  sessions: WakeSessions
  /** The Telegram router's state: the one field more than the old router's /status. */
  telegram: TelegramStatus
}

/** What the Telegram router picks a pane from: herdr's snapshot just taken, and the Claude sessions last seen in each pane. */
export interface DeliveryLook {
  snap: HerdrSnapshot
  sessions: WakeSessions
}

/** The Telegram router's state (Task 6.1): written by the router, answered by /status. */
export interface TelegramNow {
  /** When tg-mcp last answered a poll (ISO), as the old router's /status says. */
  lastPoll: string | null
  /** Why the last poll failed, while it fails. */
  lastError: string | null
  status: TelegramStatus
}

export interface WakeEngine {
  /** Looks at herdr and the registries, and keeps who runs where in the session file. */
  remember(): Promise<void>
  sleeping(): Promise<SleepingAnswer[]>
  /** Claude's sleepers, then pi's (#178): what the board shows. */
  sleepingAll(): Promise<AnySleepingAnswer[]>
  /**
   * A pane at its shell where pi was stopped by hand taken as that pi session asleep there (#178):
   * kept, labelled and given the wake line, as if wake had put it to sleep.
   */
  adoptPi(pane: unknown, session: unknown): Promise<TargetAnswer>
  awake(): Promise<AwakeAnswer[]>
  status(): Promise<StatusAnswer>
  wake(target: unknown, agent?: 'codex'): Promise<TargetAnswer>
  sleep(target: unknown, agent?: 'codex'): Promise<TargetAnswer>
  /**
   * A sleeper moved to another profile (#250, `board move`): its entries asleep name `dir` and that
   * folder's listed id from now on, so its wake line and the profile ListAgents sees are the new
   * one's. A session not asleep here is refused.
   */
  moveProfile(session: unknown, dir: unknown): MoveAnswer
  /**
   * A pane a move to another agent holds (#1117, `board switch`), for the session it moves: until
   * `release`, `moved` or HOLD_MS, a look neither marks it exited nor renames it, the reaper does
   * not put it to sleep, wake and sleep refuse it, and the Telegram router waits. Refused while wake
   * is busy with that pane, or holds it for another session. `renew`: a sleeper's hold taken again by a
   * look (#1129), refused for a session wake keeps no more: its move ended (`moved`) while the renewal
   * was on its way, and nothing would let go of it (#1181).
   */
  hold(pane: unknown, session: unknown, renew?: boolean): HoldAnswer
  /**
   * The pane's hold for the session let go of: the move did not happen, the session is where it was.
   * Refused when the pane is held for another session; `released: false` when it is held for none.
   */
  release(pane: unknown, session: unknown): HoldAnswer
  /**
   * The move done (#1117): the pane's hold let go of, and the old native session `from` forgotten
   * wherever wake keeps it (an entry under any pane, one whose pane wake closed, an agy sleeper), so
   * nothing wakes it into that pane again. The pane's own entry for the new session stays.
   */
  moved(pane: unknown, from: unknown): MovedAnswer
  /** Whether a move holds the pane now. */
  held(pane: string): boolean
  /** Puts the idle sessions due to sleep, at most maxPerRound, while wake and its reaper are on. */
  reapRound(): Promise<void>
  /** The reaper's verdict for every Claude, agy and Codex pane (--reap-dry). */
  plan(): Promise<ReapEntry[]>
  /** Wakes, sleeps and deliveries under way. */
  busy(): number
  /** For the Telegram router (Task 6.1): the pane's known session woken in it. */
  wakePane(pane: string): Promise<WakeOutcome>
  /**
   * For the Telegram router: the turn of the start gate (#1207) for a wake of the pane's sleeper,
   * which it takes before the pane's lock and lets go after the delivery; null without a gate.
   */
  wakeTurn?(pane: string): Promise<StartTake | null>
  /** For the Telegram router (Task 6.1): a look at herdr that keeps who runs where, as remember does, and what it saw. */
  seen(): Promise<DeliveryLook>
  /**
   * A Telegram delivery (Task 6.1, and --deliver): `fn` counted under way (busy) until it ends, so a
   * code change or wake turned off waits for it, its acks included.
   */
  deliver<T>(fn: () => Promise<T>): Promise<T>
  /** Written by the Telegram router (Task 6.1). */
  telegram: TelegramNow
}

/** How long a woken session has to show in a registry before wake answers anyway. */
const REGISTER_WAIT_MS = 20_000
const REGISTER_POLL_MS = 1000
/**
 * How long a kept sleeper's shell has to show its prompt (or herdr to answer, or a close to happen)
 * before it is judged kept (#243): after a reboot every pane's shell starts at once.
 */
const GIVE_BACK_WAIT_MS = 10 * 60_000
/** A pane given back this recently may still be the one a caller picked from an older look (#243). */
const JUST_FREED_MS = 60_000
/**
 * How long a move's hold on a pane lasts at most (#1117): the board lets go of it when the move ends;
 * this is for a board that stopped on the way.
 */
const HOLD_MS = 10 * 60_000
/** How often a logged-out profile whose sleepers wait for it is asked about again (#1745). */
const LOGINS_EVERY_MS = 60_000
/** Why wake leaves a held pane alone. */
const MOVING = 'it is being moved to another agent: try again in a minute'
/** Why a session whose transcript lookup threw (a stat Windows refuses: EPERM) stays up. */
const TRANSCRIPT_UNREADABLE = 'its transcript cannot be read'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** What one look at herdr and the registries saw. */
interface Look {
  snap: HerdrSnapshot & SeenSnapshot
  /** Running sessions by id, each with the home (profile folder) whose registry has it. */
  hits: Map<string, LiveHit>
  set: ProfileSet
}

/**
 * herdr's snapshot as wake reads it, with the time its request started. A Claude pane whose
 * session is not a Claude session id (a `pane-<id>` key) shows none: wake neither records nor
 * reaps it.
 */
function seenSnapshot(snap: HerdrSnapshot, takenAt: number): HerdrSnapshot & SeenSnapshot {
  const panes = snap.panes.map(p => {
    const id = p.agent_session?.value
    return p.agent === 'claude' && id && !SESSION_ID.test(id) ? { ...p, agent_session: null } : p
  })
  return { ...snap, panes, takenAt }
}

/** A registry entry as the reaper reads it: name, status and cwd only when strings, the idle time only when a number. */
function asRunning(s: LiveSession): Running {
  const { name, status, cwd, statusUpdatedAt, ...rest } = s
  return {
    ...rest,
    ...(typeof name === 'string' && { name }),
    ...(typeof status === 'string' && { status }),
    ...(typeof cwd === 'string' && { cwd }),
    ...(typeof statusUpdatedAt === 'number' && { statusUpdatedAt }),
  }
}

// Pick a display name only after the reaper has applied its filters. Its plan can
// use the terminal title or pane id even when Claude has no registry name.
function claudeSleepName(session: LiveSession, fallback: string): string {
  const card = readCard(session.sessionId)
  if (!card?.spawnName) return fallback
  const nativeName = typeof session.name === 'string' ? session.name : ''
  return card.name || nativeName || card.spawnName
}

const cwdOf = (s: LiveSession): string => (typeof s.cwd === 'string' ? s.cwd : '')

/** A session's transcript as found in its folder; `unreadable` when the lookup threw, with why. */
interface Transcript {
  path: string | null
  unreadable?: string
}

/** The session's transcript in the folder whose registry has it; a lookup that throws keeps the session up. */
function transcriptIn(hit: LiveHit, id: string): Transcript {
  try {
    return { path: hit.home.transcriptPath(id, cwdOf(hit.session)) }
  } catch (err) {
    return { path: null, unreadable: `${TRANSCRIPT_UNREADABLE}: ${messageOf(err)}` }
  }
}

/** The id of the listed profile that has the folder, if one has it. */
const listedId = (set: ProfileSet, dir: string | undefined): string | undefined =>
  dir ? profileForDir(set.list, dir)?.id : undefined

export function createWakeEngine(deps: WakeEngineDeps): WakeEngine {
  const now = (): number => deps.now?.() ?? Date.now()
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const platform = deps.platform ?? process.platform
  const timing: Timing = { sleep, now, log: text => deps.log(text) }
  const started = new Date(now()).toISOString()
  const telegram: TelegramNow = { lastPoll: null, lastError: null, status: { state: 'off' } }
  /** Panes between /exit and the shell's prompt. */
  const going = new Set<string>()
  /**
   * Panes a move to another agent holds (#1117), by pane: the session it moves and until when.
   * shortcut: kept in this process's memory only, so a wake restarted during a move forgets the
   * hold (the move's own checks then decide); keep it beside the session file if that happens.
   */
  const holds = new Map<string, { session: string; until: number }>()
  let underWay = 0

  // The one writer of the session file: read once here, saved after each change. readWakeSessions
  // tells its log only when it set the file, or the entries it left out, aside: saved at once then,
  // so the next start does not set the same entries aside again.
  let setAside = false
  let sessions: WakeSessions = deps.readOnly
    ? peekWakeSessions(deps.sessionsFile)
    : readWakeSessions(deps.sessionsFile, text => {
        setAside = true
        deps.log(text)
      })
  if (setAside) save()
  // When wake last looked (#1209): on disk, so a restart does not forget it.
  const lookFile = join(dirname(deps.sessionsFile), 'wake-look.json')
  let lookedAt = readWakeLook(lookFile)

  // pi's sleepers (#178): the same one writer, in a file of their own.
  const piFile = deps.piFile ?? join(dirname(deps.sessionsFile), 'wake-pi.json')
  const piOps = deps.pi ?? defaultPiOps(deps.herdr)
  let pis: PiSleepers = deps.readOnly ? peekPiSleepers(piFile) : readPiSleepers(piFile, text => deps.log(text))
  /** pi sessions between their record and their pane's shell: still running, not woken. */
  const piGoing = new Set<string>()
  // Antigravity (`agy`) sleepers (#631): the same one writer, in a file of their own.
  const agyFile = deps.agyFile ?? join(dirname(deps.sessionsFile), 'wake-agy.json')
  const agyOps = deps.agy ?? defaultAgyOps(deps.herdr)
  let agys: AgySleepers = deps.readOnly ? peekAgySleepers(agyFile) : readAgySleepers(agyFile, text => deps.log(text))
  /** agy sessions between their record and their pane's shell: still running, not woken. */
  const agyGoing = new Set<string>()
  const agyIdle = new Map<string, { session: string; terminal?: string; since: number }>()
  const codexFile = deps.codexFile ?? join(dirname(deps.sessionsFile), 'wake-codex.json')
  const codexes: AgySleepers = deps.readOnly ? peekAgySleepers(codexFile) : readAgySleepers(codexFile, deps.log)
  let codexOps = deps.codex
  const codexGoing = new Set<string>()
  const codexIdle = new Map<string, { session: string; terminal?: string; since: number }>()
  /** Codex sessions still up when the wait for their `/exit` ended: leaving `until` then is that sleep (#1726). */
  const codexLeaving = new Map<string, { sleeper: AgySleeper; terminal: string | undefined; until: number }>()
  const CODEX_LEAVING_MS = 10 * 60_000
  const sleepRefusals = new Map<string, Set<string>>()
  const CODEX_LOCK_CACHE_MS = 10_000
  const codexLockCache = new Map<string, { terminal: string; at: number; locked: boolean }>()
  const saveCodex = () => {
    if (!deps.readOnly) saveAgySleepers(codexes, codexFile)
  }
  const codexIO = () => (codexOps ??= defaultCodexOps(deps.herdr))
  const tabOps: TabOps = deps.tabs ?? piOps
  const follow: Follow = deps.follow ?? followFiles
  const forgetFile = join(dirname(deps.sessionsFile), 'wake-forget.json')
  forgetMoved()
  /** Sessions asleep in a pane kept before #204 are given it back once (tidy), then this file says so. */
  const tidyFile = deps.tidyFile ?? join(dirname(deps.sessionsFile), 'wake-tidy.json')
  const processTable = deps.processTable === undefined ? (platform === 'win32' ? memoryTable : null) : deps.processTable
  let tidied = existsSync(tidyFile)
  let tidying = false
  /** Sleepers' shells giveBack judged kept, by pane, sleep and terminal: nothing in that shell brings their wake line back. */
  const keptShells = new Set<string>()
  /** giveBack's shells that got no answer yet (still starting, herdr failing, a close that did not happen): since when. */
  const unanswered = new Map<string, number>()

  /** When the logged-out profiles were last asked about again (recheckLogins). */
  let loginsAt = 0

  const archived = (ids: readonly string[]): Set<string> => {
    if (deps.archived) return deps.archived(ids)
    const files = archivedFiles()
    return new Set(
      ids.filter(id => {
        const r = isArchived(files, id) ? getArchived(id) : null
        // One that left the board by itself (#1743) and is asleep here is back: its record goes, not its sleep.
        return r?.state === 'archived' && !r.left
      }),
    )
  }
  const moved = (ids: readonly string[]): Set<string> => {
    if (deps.moved) return deps.moved(ids)
    return new Set(
      ids.filter(id => {
        try {
          return !!readCard(id)?.moved
        } catch {
          return false
        }
      }),
    )
  }
  const freshAlone = processTable
    ? async (pid: number): Promise<boolean | null> => {
        const rows = await processTable().catch(() => null)
        return rows ? nothingUnder(rows, pid) : null
      }
    : undefined

  /** The card or the schedule not following is logged: the sleep or the wake goes on. */
  function followed(what: () => void): void {
    try {
      what()
    } catch (err) {
      deps.log(`could not update the card or the schedule: ${messageOf(err)}`)
    }
  }

  function savePis(): void {
    if (deps.readOnly) return
    try {
      savePiSleepers(pis, piFile)
    } catch (err) {
      deps.log(`could not save ${piFile}: ${messageOf(err)}`)
    }
  }

  /** Whether it was saved. */
  function saveAgys(): boolean {
    if (deps.readOnly) return false
    try {
      saveAgySleepers(agys, agyFile)
      return true
    } catch (err) {
      deps.log(`could not save ${agyFile}: ${messageOf(err)}`)
      return false
    }
  }

  const agyCard = (session: string): { name?: string; spawnName?: string } => {
    if (deps.agyCard) return deps.agyCard(session)
    try {
      const card = readCard(session)
      return {
        ...(card?.name && { name: card.name }),
        ...(card?.spawnName && { spawnName: card.spawnName }),
      }
    } catch {
      return {}
    }
  }

  const piCard = (session: string): { name?: string; account?: string } => {
    if (deps.piCard) return deps.piCard(session)
    try {
      const card = readCard(session)
      const account = absoluteProfileDir(card?.profileDir, homedir(), platform) ?? undefined
      return { ...(card?.name && { name: card.name }), ...(account && { account }) }
    } catch {
      return {}
    }
  }

  /**
   * Whether it was saved. A failed save is logged: what wake holds stays, and the next change saves it
   * again. Read only, nothing is saved.
   */
  function save(): boolean {
    if (deps.readOnly) return false
    try {
      saveWakeSessions(sessions, deps.sessionsFile)
      return true
    } catch (err) {
      deps.log(`could not save ${deps.sessionsFile}: ${messageOf(err)}`)
      return false
    }
  }

  /**
   * The moved sessions the board wrote down for wake to forget (a move to another agent given up while
   * wake did not answer or refused, #1172; a move to another device, #681): dropped wherever wake keeps
   * them, but for one resumed here since, with the holds the move left. Taken off the file only once
   * wake's own files are saved without them, else tried again at the next look. No file: one look for
   * it, nothing more.
   */
  function forgetMoved(): void {
    const asked = peekWakeForget(forgetFile)
    if (!asked.size) return
    sessions = Object.fromEntries(
      Object.entries(sessions).filter(
        ([pane, s]) => going.has(pane) || !isToForget(asked, s.session, s.slept_at ?? s.seen_at),
      ),
    )
    agys = Object.fromEntries(
      Object.entries(agys).filter(([id, s]) => agyGoing.has(id) || !isToForget(asked, id, s.slept_at)),
    )
    for (const [key, h] of [...holds]) if (asked.has(h.session.toLowerCase())) holds.delete(key)
    // Saved every time, changed or not: a save that failed at the last look left them on the disk.
    if (!save() || (existsSync(agyFile) && !saveAgys())) return
    try {
      wakeForgot(asked, forgetFile)
      deps.log(`forgot ${[...asked.keys()].join(', ')}: moved to another agent or device`)
    } catch (err) {
      deps.log(`could not save ${forgetFile}: ${messageOf(err)}`)
    }
  }

  /** The look done, for the next one (#1209); a failed save is logged. */
  function saveLook(at: number): void {
    lookedAt = at
    if (deps.readOnly) return
    try {
      writeWakeLook(at, lookFile)
    } catch (err) {
      deps.log(`could not save ${lookFile}: ${messageOf(err)}`)
    }
  }

  function put(pane: string, entry: WakeEntry): void {
    sessions = { ...sessions, [pane]: entry }
    save()
  }

  /** Whether the reaper may put a session to sleep now: it counts as off whenever wake is. */
  const reaping = (): boolean => {
    const s = deps.settings()
    return s.enabled && s.reaper.enabled
  }

  async function during<T>(fn: () => Promise<T>): Promise<T> {
    underWay++
    try {
      return await fn()
    } finally {
      underWay--
    }
  }

  /**
   * `fn`, a wake, in its turn of the start gate (#1207): no more at once than the setting allows,
   * none while the memory guard says memory is short; refused with why once the wait is over.
   */
  async function inTurn<T>(
    name: string,
    session: string,
    fn: (waited: boolean) => Promise<T>,
    refused: (error: string) => T,
  ): Promise<T> {
    if (!deps.startGate) return fn(false)
    const turn = await takeTurn(name || session, session)
    if (!turn) return fn(false)
    if (!turn.ok) return refused(turn.error)
    try {
      return await fn(turn.waited)
    } finally {
      turn.release()
    }
  }

  /**
   * A pi, agy or Codex wake once it waited for its turn (#1207): what herdr shows and the sleepers
   * are looked at again, so one woken meanwhile (by hand, by a wake asked for first) is up already,
   * not started a second time on its file.
   */
  async function afterWait<S>(
    target: unknown,
    upIn: (snap: HerdrSnapshot) => HerdrSnapshot['panes'][number] | undefined,
    sleeper: () => S | undefined,
    wakeNow: (s: S, snap: HerdrSnapshot) => Promise<TargetAnswer>,
    onUp?: (up: HerdrSnapshot['panes'][number]) => Promise<TargetAnswer> | TargetAnswer,
  ): Promise<TargetAnswer> {
    const snap = await snapshotNow()
    const up = upIn(snap)
    if (up)
      return onUp ? onUp(up) : { ok: true, pane: up.pane_id, name: up.terminal_title_stripped ?? '', already: true }
    const s = sleeper()
    return s ? wakeNow(s, snap) : { ok: false, error: `no session named ${String(target)} in herdr` }
  }

  /** A wake's turn of the start gate (#1207), what it waits for in the log; null without a gate. */
  async function takeTurn(who: string, session: string | undefined): Promise<(StartTake & { waited: boolean }) | null> {
    if (!deps.startGate) return null
    let waited = false
    const turn = await deps.startGate.take({
      kind: 'wake',
      name: who,
      ...(session && { session }),
      onWait: w => {
        waited = true
        deps.log(`${who} waits to wake: ${waitWords(w)}`)
      },
    })
    if (!turn.ok) deps.log(`${who} did not wake: ${turn.error}`)
    return { ...turn, waited }
  }
  const refusedTarget = (error: string): TargetAnswer => ({ ok: false, error, busy: true })
  const refusedOutcome = (error: string): WakeOutcome => ({ ok: false, why: 'busy', error })

  /** Running sessions in every folder the board reads: its own and every listed profile's. */
  const liveIn = (set: ProfileSet): Map<string, LiveHit> =>
    deps.homes.liveSessions([set.inheritedDir, ...set.list.map(p => p.dir)])

  async function snapshotNow(): Promise<HerdrSnapshot & SeenSnapshot> {
    const takenAt = now()
    return seenSnapshot(await deps.herdr.snapshot(), takenAt)
  }

  async function view(): Promise<Look> {
    const snap = await snapshotNow()
    const set = deps.profiles()
    return { snap, hits: liveIn(set), set }
  }

  /** A look that also keeps who runs where (router.mjs remember): saved, panes renamed, exits logged. */
  async function look(): Promise<Look> {
    forgetMoved()
    const seen = await view()
    const live = new Map<string, Seen>()
    for (const [id, { session, home }] of seen.hits) {
      const profile = listedId(seen.set, home.root)
      live.set(id, {
        ...(typeof session.name === 'string' && { name: session.name }),
        profileDir: home.root,
        ...(profile !== undefined && { profile }),
      })
    }
    const r = rememberSeen(seen.snap, sessions, live, now(), leftAlone(), lookedAt ?? now())
    if (r.changed) {
      sessions = r.sessions
      save()
    }
    for (const pane of r.exited) {
      const s = sessions[pane]
      const ago = Math.round((now() - (s?.seen_at ?? now())) / 60_000)
      deps.log(
        `${s?.name || s?.title || ''} in ${pane} was exited, wakeable from now on: no agent there and not running anywhere, last seen ${ago} min ago`,
      )
    }
    saveLook(seen.snap.takenAt ?? now())
    for (const { pane, label } of r.renames) await deps.herdr.rename(pane, label).catch(() => {})
    forgetArchived()
    await rememberPi(seen.snap)
    await rememberAgy(seen.snap)
    if (codexLeaving.size) await settleLeaving(seen.snap)
    // Keep the wake ordering for setups without Codex sleepers.
    if (Object.keys(codexes).length) await rememberCodex(seen.snap)
    return seen
  }

  /** The pane's hold while it lasts (#1117); one that ran out is let go of here. */
  function holdOf(pane: string | undefined): { session: string; until: number } | undefined {
    if (!pane || !holds.size) return undefined
    const h = holds.get(pane)
    if (!h || now() < h.until) return h
    holds.delete(pane)
    deps.log(`the hold on ${pane} for ${h.session} ran out`)
    return undefined
  }

  /** The panes a look leaves alone: those between /exit and the shell's prompt, and those a move holds. */
  function leftAlone(): ReadonlySet<string> {
    if (!holds.size) return going
    const panes = new Set(going)
    for (const pane of [...holds.keys()]) if (holdOf(pane)) panes.add(pane)
    return panes
  }

  /**
   * Whether `target` names a held pane: by its id, the session held there, or the pane of the session
   * it names, found as sleep finds it (Claude's, else the pi, agy or Codex session a pane runs), or
   * an agy sleeper a move holds (#1129), found as wake finds it.
   */
  function heldTarget(target: unknown, snap: HerdrSnapshot): boolean {
    if (!holds.size) return false
    const want = String(target ?? '')
      .trim()
      .toLowerCase()
    const sleeper = findAgySleeper(target, agys)?.session.toLowerCase()
    for (const [pane, h] of [...holds]) {
      const held = h.session.toLowerCase()
      if ((pane.toLowerCase() === want || held === want || held === sleeper) && holdOf(pane)) return true
    }
    const found = find(target, snap)
    if (heldSession(found?.session)) return true
    const named =
      found?.pane ?? (piPane(target, snap) ?? agyPane(target, snap) ?? agyPane(target, snap, CODEX_AGENT))?.pane_id
    return !!holdOf(named)
  }

  /**
   * Whether a move holds `session` itself, by whatever key: a sleeper's move that waits for wake to
   * forget it holds it by its id, not the pane its entry is kept under (#1129).
   */
  function heldSession(session: string | undefined): boolean {
    if (!session || !holds.size) return false
    const id = session.toLowerCase()
    return [...holds].some(([pane, h]) => h.session.toLowerCase() === id && !!holdOf(pane))
  }

  /** Sleepers whose pane wake closed or moved to another device, or whose session went to the archive: forgotten (#204, #631, #888). */
  function forgetArchived(): void {
    const win = platform === 'win32'
    const freedClaude = Object.entries(sessions).filter(([, s]) => isFreed(s))
    const agyIds = Object.keys(agys).filter(id => !agyGoing.has(id))
    const piIds = win ? Object.keys(pis).filter(id => !piGoing.has(id)) : []
    const codexFreed = win ? Object.keys(codexes).filter(id => !codexGoing.has(id) && !!codexes[id]?.freed) : []
    const freedIds = win
      ? [
          ...freedClaude.map(([, s]) => s.session),
          ...agyIds.filter(id => !!agys[id]?.freed),
          ...piIds.filter(id => !!pis[id]?.freed),
          ...codexFreed,
        ]
      : []
    const archiveCheck = [...freedClaude.map(([, s]) => s.session), ...agyIds, ...piIds]
    const gone = archiveCheck.length ? archived(archiveCheck) : new Set<string>()
    const shifted = win && freedIds.length ? moved(freedIds) : new Set<string>()
    if (!gone.size && !shifted.size) return
    const dropClaude = new Set([...gone, ...shifted])
    if (freedClaude.some(([, s]) => dropClaude.has(s.session))) {
      sessions = Object.fromEntries(
        Object.entries(sessions).filter(([, s]) => !(isFreed(s) && dropClaude.has(s.session))),
      )
      save()
      for (const [, s] of freedClaude) {
        if (gone.has(s.session)) deps.log(`${s.session} is in the archive: no longer asleep`)
        else if (shifted.has(s.session)) deps.log(`${s.session} was moved to another device: no longer asleep`)
      }
    }
    const agyGone = agyIds.filter(id => gone.has(id) || (!!agys[id]?.freed && shifted.has(id)))
    if (agyGone.length) {
      const next = { ...agys }
      for (const id of agyGone) delete next[id]
      agys = next
      saveAgys()
      for (const id of agyGone) deps.log(`${id} (agy) is in the archive: no longer asleep`)
    }
    if (!win) return
    const piGone = piIds.filter(id => gone.has(id) || (!!pis[id]?.freed && shifted.has(id)))
    if (piGone.length) {
      const next = { ...pis }
      for (const id of piGone) delete next[id]
      pis = next
      savePis()
      for (const id of piGone) deps.log(`${id} (pi) is in the archive: no longer asleep`)
    }
    const codexShifted = codexFreed.filter(id => shifted.has(id))
    if (codexShifted.length) {
      for (const id of codexShifted) delete codexes[id]
      saveCodex()
      for (const id of codexShifted) deps.log(`${id} (codex) was moved to another device: no longer asleep`)
    }
  }

  /**
   * The pane's sleeper about to be given its pane back (#204): its entry under its session id, with
   * where it comes back, saved before the close; `unfreed` puts it back under its pane when the pane
   * stays after all.
   */
  function freed(pane: string, place: FreedPlace): void {
    const entry = sessions[pane]
    if (!entry) return
    const { [pane]: _gone, ...rest } = sessions
    sessions = { ...rest, [entry.session]: { ...entry, freed: place } }
    save()
    followed(() => follow.paneClosed(entry.session, pane))
  }

  function unfreed(pane: string, session: string): void {
    const entry = sessions[session]
    if (!isFreed(entry)) return
    const { [session]: _gone, ...rest } = sessions
    const { freed: _place, ...kept } = entry
    sessions = { ...rest, [pane]: kept }
    save()
  }

  /** Marks that move the pane's sleeper under its session id before the close, and back if the pane stays. */
  const freeMarks = (pane: string, session: string) => ({
    freeing: (place: FreedPlace) => freed(pane, place),
    kept: () => unfreed(pane, session),
  })

  const heldIn = (place: FreedPlace | undefined, ws: { workspace_id: string; label?: string }): boolean =>
    !!place && (place.workspace === ws.workspace_id || (!!ws.label && place.workspaceLabel === ws.label))

  /**
   * What freeing a pane goes by besides the snapshot: a workspace another sleeper whose pane was
   * closed comes back to is not closed with its last tab (core/wake/freed.ts).
   */
  const held = (ws: { workspace_id: string; label?: string }): boolean =>
    Object.values(sessions).some(e => isFreed(e) && heldIn(e.freed, ws)) ||
    Object.values(agys).some(s => heldIn(s.freed, ws)) ||
    Object.values(codexes).some(s => heldIn(s.freed, ws)) ||
    Object.values(pis).some(s => heldIn(s.freed, ws))

  const freeRules = (session: string) => ({
    held,
    keepPane: () => !deps.settings().closePanes || isProjectMaster(session),
  })

  /**
   * Sessions asleep in a pane wake left them in before #204 (put to sleep, not exited by the user):
   * that pane closed, as a sleep closes it now, while it is as wake left it (labelled `💤 <name>`, at
   * its shell's prompt, nothing typed there but its wake line) and core/wake/freed.ts allows it.
   * Once, at a look with closePanes on that could judge the panes: herdr showing panes (none while
   * it starts over), and of those to look at, one at least that herdr answered for. Then its marker
   * is written, and no wake start or switch does it again; until then, every look tries. Counted
   * under way (busy) while it runs, so a code change waits for it.
   */
  async function tidy(snap: HerdrSnapshot): Promise<void> {
    if (tidied || tidying || deps.readOnly || !deps.settings().closePanes || !snap.panes.length) return
    tidying = true
    let looked = 0
    let judged = 0
    try {
      await during(async () => {
        for (const [pane, s] of Object.entries(sessions)) {
          if (!s.slept_at || s.exited || isFreed(s) || !SESSION_ID.test(s.session)) continue
          const p = snap.panes.find(x => x.pane_id === pane)
          const label = `💤 ${s.name}`
          if (!p || p.agent || p.label !== label) continue
          looked++
          const rules = {
            ...freeRules(s.session),
            label,
            now: now(),
            log: deps.log,
            sleep,
            platform,
            ...(freshAlone && { alone: freshAlone }),
          }
          const place = await withPane(pane, () =>
            freePane(deps.herdr, { pane, session: s.session }, freeMarks(pane, s.session), rules),
          ).then(
            r => {
              judged++
              return r
            },
            err => {
              deps.log(`${s.name}: the pane ${pane} it slept in could not be closed: ${messageOf(err)}`)
              return null
            },
          )
          if (place) deps.log(`${s.name}: closed the pane ${pane} it slept in`)
        }
      })
    } finally {
      tidying = false
    }
    if (looked && !judged) return
    tidied = true
    try {
      writeFileSync(tidyFile, `${JSON.stringify({ at: now() })}\n`)
    } catch (err) {
      deps.log(`could not save ${tidyFile}: ${messageOf(err)}`)
    }
  }

  /**
   * A kept sleeper giveBack takes up: its pane, its sleep, its pane's label, and its shell (pane,
   * sleep and the terminal herdr shows there now: what a judgement holds for). `note`: the terminal
   * to note with its shell's process, the first time it is seen asleep. `restored`: the terminal of
   * a pane herdr gave another one than the noted. Neither: a look again in the same shell.
   */
  type DueKind = 'claude' | 'agy' | 'codex' | 'pi'

  type Due = {
    kind: DueKind
    key: string
    pane: string
    session: string
    promptSession: string
    slept_at: number
    label: string
    shell: string
    note?: string
    restored?: string
  }

  /** State read/write hooks for kept sleepers of any agent kind in giveBack (#243, #888). */
  function keptRecord(
    kind: DueKind,
    key: string,
  ): {
    name: string
    session: string
    slept_at?: number
    exited?: true
    terminal?: string
    shellPid?: number
    freed?: FreedPlace
    line: string | null
    stillAsleep(d: Due): boolean
    freeMarks(): { freeing(place: FreedPlace): void; kept(): void }
    note(terminal: string, pid: number | null): void
  } | null {
    if (kind === 'claude') {
      const s = sessions[key]
      if (!s) return null
      const dir = s.profileDir ?? defaultProfileDir(homedir(), platform)
      const found = s.exited ? null : lineFor(s.session, lineProfile(deps.profiles(), dir))
      return {
        name: s.name,
        session: s.session,
        ...(s.slept_at !== undefined && { slept_at: s.slept_at }),
        ...(s.exited && { exited: s.exited }),
        ...(s.terminal !== undefined && { terminal: s.terminal }),
        ...(s.shellPid !== undefined && { shellPid: s.shellPid }),
        ...(isFreed(s) && { freed: s.freed }),
        line: found && 'line' in found ? found.line : null,
        stillAsleep: d => stillAsleep(d, sessions[d.pane]),
        freeMarks: () => freeMarks(key, s.session),
        note(terminal, pid) {
          const cur = sessions[key]
          if (!cur) return
          const { shellPid: _was, ...rest } = cur
          sessions = { ...sessions, [key]: { ...rest, terminal, ...(pid !== null && { shellPid: pid }) } }
          save()
        },
      }
    }
    const store =
      kind === 'pi'
        ? { map: pis, save: savePis, going: piGoing, line: piWakeLine(key) }
        : kind === 'agy'
          ? { map: agys, save: saveAgys, going: agyGoing, line: agyWakeLine(key) }
          : { map: codexes, save: saveCodex, going: codexGoing, line: codexIO().codex.line(key) }
    const s = store.map[key]
    if (!s) return null
    return {
      name: s.name,
      session: s.session,
      slept_at: s.slept_at,
      ...(s.terminal !== undefined && { terminal: s.terminal }),
      ...(s.shellPid !== undefined && { shellPid: s.shellPid }),
      ...(s.freed && { freed: s.freed }),
      line: store.line,
      stillAsleep(d) {
        const cur = store.map[key]
        return !!cur && !cur.freed && cur.slept_at === d.slept_at && !store.going.has(key)
      },
      freeMarks: () => ({
        freeing(place) {
          const cur = store.map[key]
          if (!cur) return
          store.map[key] = { ...cur, freed: place }
          store.save()
          followed(() => follow.paneClosed(cur.session, cur.pane))
        },
        kept() {
          const cur = store.map[key]
          if (!cur?.freed) return
          const { freed: _place, ...rest } = cur
          store.map[key] = rest as typeof cur
          store.save()
        },
      }),
      note(terminal, pid) {
        const cur = store.map[key]
        if (!cur) return
        const { shellPid: _was, ...rest } = cur
        store.map[key] = { ...rest, terminal, ...(pid !== null && { shellPid: pid }) } as typeof cur
        store.save()
      },
    }
  }

  /**
   * Sleepers wake keeps in their pane (labelled by wake, the session asleep in its records), looked
   * at again at every look once the tidy is done (#243): a sleep keeps a pane when its tab is looked
   * at, when its workspace's other tabs or another sleeper coming back there need its tab, and none
   * of that lasts. The first time a sleeper is seen asleep, its entry notes its pane's terminal and
   * its shell's process.
   * - The same terminal: when core/wake/freed.ts freePlan would now give the pane back (on this
   *   look's snapshot, so nothing is asked of herdr before), it is, by pane-ops lookAgain: only while
   *   its wake line is still at its prompt (nothing run there since). A shell judged kept is not
   *   looked at again. A session the user exited: never (no line is typed there).
   * - Another terminal: herdr started over and restored the pane, or handed it over to a new server
   *   with its shell. It is judged once, when the user does not look at its tab: lookAgain lets an
   *   empty prompt do only in a shell that has just started; a session the user exited too. Kept, it
   *   gets its wake line typed again, unless exited; its terminal and shell are noted, and from then
   *   on it is the same terminal.
   * A shell that shows no prompt yet, herdr not answering, or a close that did not happen, is asked
   * again at later looks for GIVE_BACK_WAIT_MS. Counted under way (busy) while it asks herdr.
   */
  async function giveBack(snap: HerdrSnapshot): Promise<void> {
    if (!tidied || tidying || deps.readOnly || !deps.settings().closePanes || !snap.panes.length) return
    const due: Due[] = []
    const consider = (
      kind: DueKind,
      key: string,
      pane: string,
      session: string,
      promptSession: string,
      slept_at: number,
      terminalRecorded: string | undefined,
      exited: boolean,
      labels: readonly string[],
    ): void => {
      const p = snap.panes.find(x => x.pane_id === pane)
      const label = p?.label
      if (!p || p.agent || !label || !labels.includes(label)) return
      const terminal = typeof p.terminal_id === 'string' && p.terminal_id ? p.terminal_id : undefined
      const sleep = {
        kind,
        key,
        pane,
        session,
        promptSession,
        slept_at,
        label,
        shell: `${pane} ${slept_at} ${terminal}`,
      }
      if (terminal && terminalRecorded && terminal !== terminalRecorded) {
        if (!tabFocused(snap, pane)) due.push({ ...sleep, restored: terminal })
        return
      }
      if (terminal && !terminalRecorded) due.push({ ...sleep, note: terminal })
      if (
        !exited &&
        !isProjectMaster(session) &&
        !keptShells.has(sleep.shell) &&
        freePlan(snap, pane, now(), { label, held })
      )
        due.push(sleep)
    }
    // A sleeper's pane a move holds (#1129) is the move's until it ends.
    for (const [pane, s] of Object.entries(sessions)) {
      if (!s.slept_at || isFreed(s) || !SESSION_ID.test(s.session) || going.has(pane) || holdOf(pane)) continue
      consider('claude', pane, pane, s.session, s.session, s.slept_at, s.terminal, !!s.exited, sleepLabels(s))
    }
    if (platform === 'win32') {
      for (const [id, s] of Object.entries(agys)) {
        if (s.freed || agyGoing.has(id) || holdOf(s.pane)) continue
        consider('agy', id, s.pane, s.session, s.session, s.slept_at, s.terminal, false, [agySleepLabel(s)])
      }
      for (const [id, s] of Object.entries(codexes)) {
        if (s.freed || codexGoing.has(id)) continue
        consider('codex', id, s.pane, s.session, s.session, s.slept_at, s.terminal, false, [agySleepLabel(s)])
      }
      for (const [file, s] of Object.entries(pis)) {
        if (s.freed || piGoing.has(file)) continue
        consider('pi', file, s.pane, s.session, piSessionId(s.session), s.slept_at, s.terminal, false, [sleepLabel(s)])
      }
    }
    if (!due.length) return
    await during(async () => {
      // Where herdr does not list what a shell started (Windows): the process table, read at most
      // once a look, and only when a restored shell gets as far as needing it.
      const read = processTable
      let table: Promise<readonly MemRow[] | null> | undefined
      const alone = read
        ? async (pid: number): Promise<boolean | null> => {
            table ??= read().catch(() => null)
            const rows = await table
            return rows ? nothingUnder(rows, pid) : null
          }
        : undefined
      // One after the other, as the tidy: each close changes what the next one's freePlan sees.
      for (const d of due)
        await withPane(d.pane, () => (d.note === undefined ? lookAt(d, alone) : noteShell(d, d.note, true)))
    })
  }

  /** Whether the sleeper's entry is still the sleep `d` was taken up for, in its pane. */
  const stillAsleep = (d: Due, cur: WakeEntry | undefined): cur is WakeEntry =>
    !!cur && !isFreed(cur) && cur.session === d.session && cur.slept_at === d.slept_at && !going.has(d.pane)

  /**
   * One sleeper of giveBack's looked at again, while its entry is still the sleep it was taken up
   * for. `alone`: whether its shell has started nothing, by the process table (pane-ops lookAgain).
   */
  async function lookAt(d: Due, alone?: (pid: number) => Promise<boolean | null>): Promise<void> {
    const rec = keptRecord(d.kind, d.key)
    if (!rec?.stillAsleep(d)) return
    const restored = d.restored !== undefined
    const target = {
      pane: d.pane,
      session: d.promptSession,
      line: rec.line,
      ...(rec.shellPid !== undefined && { shellPid: rec.shellPid }),
    }
    const rules = {
      ...freeRules(d.session),
      label: d.label,
      now: now(),
      log: deps.log,
      sleep,
      restored,
      ...(alone && { alone }),
    }
    const r: LookedAt = await lookAgain(deps.herdr, target, rec.freeMarks(), rules).catch(err => {
      deps.log(`${rec.name}: the pane ${d.pane} it sleeps in could not be looked at: ${messageOf(err)}`)
      return 'later' as const
    })
    if (r === 'freed') {
      unanswered.delete(d.shell)
      return deps.log(`${rec.name}: gave back the pane ${d.pane} it slept in`)
    }
    // The user looks at its tab: judged once they look elsewhere, however long that takes, the
    // clock for an answer started afresh then.
    if (r === 'focused') return void unanswered.delete(d.shell)
    // No answer yet, or a close that did not happen: asked again for a while.
    if (r === 'later' || (r === 'line' && !restored)) {
      const since = unanswered.get(d.shell) ?? now()
      unanswered.set(d.shell, since)
      if (now() - since < GIVE_BACK_WAIT_MS) return
    }
    unanswered.delete(d.shell)
    if (d.restored !== undefined) {
      await noteShell(d, d.restored, false)
      deps.log(
        `${rec.name}: kept in the pane ${d.pane} herdr gave a new terminal${r === 'typed' ? ', its wake line typed again' : ''}`,
      )
      // As a sleep leaves it: given back once its place allows it.
      if (r === 'line' || r === 'typed') return
    }
    keptShells.add(d.shell)
  }

  /**
   * The terminal the sleeper's pane is in and the process of its shell, noted while its entry is
   * still that sleep: how a pane herdr restores is told from one it keeps (#243). The first time
   * (`first`), a shell herdr does not say is asked about again at the next looks, for
   * GIVE_BACK_WAIT_MS, and nothing is noted meanwhile: a terminal noted without its shell would let a
   * handoff pass for a restore. After that, or after a judgement, the terminal is noted alone.
   */
  async function noteShell(d: Due, terminal: string, first: boolean): Promise<void> {
    const info = await deps.herdr.processInfo(d.pane).catch(() => null)
    const pid = info?.shellPid ?? null
    const asked = `${d.shell} shell`
    if (pid === null && first) {
      const since = unanswered.get(asked)
      if (since === undefined)
        deps.log(
          `${keptRecord(d.kind, d.key)?.name}: herdr does not say which shell runs in ${d.pane}; asked again later`,
        )
      unanswered.set(asked, since ?? now())
      if (since === undefined || now() - since < GIVE_BACK_WAIT_MS) return
    }
    unanswered.delete(asked)
    const rec = keptRecord(d.kind, d.key)
    if (!rec?.stillAsleep(d)) return
    rec.note(terminal, pid)
  }

  /**
   * pi's sleepers after a look (#178): one whose session runs in a pane again is awake (its own
   * pane's 💤 label cleared), one whose session file is gone is forgotten. Nothing is asked of
   * herdr while there are none.
   */
  async function rememberPi(snap: HerdrSnapshot): Promise<void> {
    if (!Object.keys(pis).length) return
    const woken = piWoken(snap, pis).filter(file => !piGoing.has(file))
    for (const file of woken) {
      const s = pis[file]
      if (s) await forgetPi(s, snap, 'is awake again')
    }
    for (const s of Object.values(pis))
      if (!piGoing.has(s.session) && !piOps.exists(s.session)) await forgetPi(s, snap, 'has no session file any more')
  }

  /** The sleeper forgotten, saved, and its own pane's 💤 label cleared while it still has it. */
  async function forgetPi(s: PiSleeper, snap: HerdrSnapshot | null, why: string): Promise<void> {
    if (!pis[s.session]) return
    const { [s.session]: _gone, ...rest } = pis
    pis = rest
    savePis()
    deps.log(`${s.name || s.session} (pi) ${why}: no longer asleep in ${s.pane}`)
    if (s.freed) return
    const pane = snap?.panes.find(p => p.pane_id === s.pane)
    if (!snap || pane?.label === sleepLabel(s)) await deps.herdr.rename(s.pane, null).catch(() => {})
  }

  /**
   * A pane herdr shows running pi on a session file, by its pane id, that file or the file's id; a
   * pi pane whose session herdr does not name by its file (a `pane-<id>` key) is none.
   */
  function piPane(target: unknown, snap: HerdrSnapshot): HerdrSnapshot['panes'][number] | undefined {
    const t = String(target ?? '').trim()
    if (!t) return undefined
    return snap.panes.find(p => {
      const file = p.agent === 'pi' ? p.agent_session?.value : undefined
      return isPiSessionFile(file) && (p.pane_id === t || file === t || piSessionId(file) === t)
    })
  }

  /**
   * The name a pi session is put to sleep under: its card's, else its own (/name, --name: at the end
   * of its file, else anywhere in it), else pi's title in its pane. A pane taken over is a shell,
   * whose title is the shell's: `π - <folder>` then, as pi's own title reads without a name.
   */
  function piName(file: string, pane: HerdrSnapshot['panes'][number], lines: string[] | null, shell = false): string {
    const own = piCard(file).name || (lines ? parsePiTail(lines).name : '') || piOps.sessionName(file)
    if (own) return own
    if (shell) return `π - ${(pane.cwd ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''}`.trim()
    return pane.terminal_title_stripped || pane.label || pane.pane_id
  }

  const workspaceLabel = (snap: HerdrSnapshot, id: string | undefined): string | undefined =>
    id === undefined ? undefined : (snap.workspaces.find(w => w.workspace_id === id)?.label ?? undefined)

  /** putPiToSleep for the pi pane, its sleeper kept from `going` on (#178). */
  async function sleepPi(pane: HerdrSnapshot['panes'][number], snap: HerdrSnapshot): Promise<TargetAnswer> {
    const file = pane.agent_session?.value ?? ''
    const name = piName(file, pane, piOps.tail(file))
    const label = workspaceLabel(snap, pane.workspace_id)
    const account = piCard(file).account
    const marks = {
      going(s: PiSleeper) {
        piGoing.add(file)
        pis = { ...pis, [file]: s }
        savePis()
      },
      stayed() {
        const { [file]: _gone, ...rest } = pis
        pis = rest
        savePis()
      },
      freeing(place: FreedPlace) {
        const cur = pis[file]
        if (!cur) return
        pis = { ...pis, [file]: { ...cur, freed: place } }
        savePis()
        followed(() => follow.paneClosed(file, pane.pane_id))
      },
      kept() {
        const cur = pis[file]
        if (!cur?.freed) return
        const { freed: _place, ...rest } = cur
        pis = { ...pis, [file]: rest }
        savePis()
      },
    }
    try {
      const r = await putPiToSleep(
        piOps,
        {
          pane: pane.pane_id,
          session: file,
          name,
          ...(label && { workspaceLabel: label }),
          ...(account && { account }),
        },
        marks,
        {
          ...timing,
          boardOnPath: deps.boardOnPath(),
          free: platform === 'win32' && deps.settings().closePanes && freeRules(file),
          platform,
          ...(freshAlone && { alone: freshAlone }),
        },
      )
      return r.ok ? { ok: true, pane: pane.pane_id, name } : { ok: false, error: r.error }
    } finally {
      piGoing.delete(file)
    }
  }

  /** wakePi for the sleeper, forgotten once it is up (#178). */
  async function wakePiNow(s: PiSleeper, snap: HerdrSnapshot): Promise<TargetAnswer> {
    if (deps.codexOnly?.()) return { ok: false, error: unavailable }
    const timeoutMs = deps.settings().wakeTimeoutSec * 1000
    let outcome: PiWakeOutcome
    try {
      outcome = await wakePi(piOps, s, snap, { ...timing, closedProfiles: deps.closedProfiles?.() === true, timeoutMs })
    } catch (err) {
      deps.log(`${s.name} (pi) did not wake: ${messageOf(err)}`)
      throw err
    }
    if (!outcome.ok) {
      deps.log(`${s.name} (pi) did not wake: ${outcome.error}`)
      return { ok: false, error: outcome.error }
    }
    if (s.freed || outcome.pane !== s.pane) followed(() => follow.paneOpened(s.session, outcome.pane))
    // Its old pane, when it woke elsewhere, keeps its label only while it is still a shell there.
    await forgetPi(s, outcome.pane === s.pane ? null : await snapshotNow().catch(() => null), 'woke')
    deps.log(`woke ${s.name} (pi) in ${outcome.pane} on request`)
    return { ok: true, pane: outcome.pane, name: s.name }
  }

  /**
   * agy's sleepers after a look (#631): one whose session runs in a pane again is awake (its own
   * pane's 💤 label cleared), one whose conversation is gone is forgotten. Nothing is asked of
   * herdr while there are none.
   */
  async function rememberAgy(snap: HerdrSnapshot): Promise<void> {
    if (!Object.keys(agys).length) return
    const woken = agyWoken(snap, agys).filter(id => !agyGoing.has(id))
    for (const id of woken) {
      const s = agys[id]
      if (s) await forgetAgy(s, snap, 'is awake again')
    }
    for (const s of Object.values(agys))
      if (!agyGoing.has(s.session) && !agyOps.hasConversation(s.session))
        await forgetAgy(s, snap, 'has no conversation any more')
  }

  /** The agy sleeper forgotten, saved, and its own pane's 💤 label cleared while it still has it. */
  async function forgetAgy(s: AgySleeper, snap: HerdrSnapshot | null, why: string): Promise<void> {
    if (!agys[s.session]) return
    const { [s.session]: _gone, ...rest } = agys
    agys = rest
    saveAgys()
    deps.log(`${s.name || s.session} (agy) ${why}: no longer asleep in ${s.pane}`)
    if (s.freed) return
    const pane = snap?.panes.find(p => p.pane_id === s.pane)
    if (!snap || pane?.label === agySleepLabel(s)) await deps.herdr.rename(s.pane, null).catch(() => {})
  }

  /**
   * A pane herdr shows running `agy` on a conversation UUID, by its pane id, UUID or name; an `agy`
   * pane whose session herdr does not name by a UUID is none.
   */
  function agyPane(
    target: unknown,
    snap: HerdrSnapshot,
    kind: 'agy' | 'codex' = AGY_AGENT,
  ): HerdrSnapshot['panes'][number] | undefined {
    const raw = String(target ?? '').trim()
    if (!raw) return undefined
    const stripped = raw.replace(/\s*\[[0-9a-f]+\]\s*$/i, '').trim()
    const lower = stripped.toLowerCase()
    return snap.panes.find(p => {
      const id = p.agent === kind ? p.agent_session?.value : undefined
      if (!id || !(kind === CODEX_AGENT ? isCodexSession(id) : isAgySession(id))) return false
      const cardName = agyCard(id).name
      return (
        p.pane_id === raw ||
        id.toLowerCase() === lower ||
        (!!cardName && cardName.toLowerCase() === lower) ||
        (!!p.label && p.label.toLowerCase() === lower) ||
        (!!p.terminal_title_stripped && p.terminal_title_stripped.toLowerCase() === lower)
      )
    })
  }

  /**
   * The name an `agy` session is put to sleep under: its card's, else the one the board shows for
   * its pane (core/agy.ts agyPaneName, #1180), so its card, its 💤 label and the tab it wakes in
   * keep the name it had while it ran.
   */
  function agyName(id: string, pane: HerdrSnapshot['panes'][number], snap: HerdrSnapshot): string {
    const card = agyCard(id)
    const autoName = agyPaneName(snap, pane, agyOps.sessionTitle(id))
    const nativeTitle = agyOps.sessionNativeTitle?.(id) ?? ''
    const herdrName = snap.agents?.find(a => a.pane_id === pane.pane_id)?.name || pane.name
    return agyDisplayName({ cardName: card.name, spawnName: card.spawnName, nativeTitle, herdrName, autoName })
  }

  /** The name a Codex session is put to sleep under: its board or launch name, else herdr's title/label/pane. */
  function codexName(id: string, pane: HerdrSnapshot['panes'][number]): string {
    const card = agyCard(id)
    return card.name || card.spawnName || pane.terminal_title_stripped || pane.label || pane.pane_id
  }

  /** Manual sleep returns the error directly. The reaper reports each reason once while the session is up. */
  function sleepRefused(id: string, name: string, error: string, reaper: boolean): TargetAnswer {
    if (reaper) {
      const named = error.startsWith(`${name} `)
      const reason = named ? error.slice(name.length + 1) : error
      const seen = sleepRefusals.get(id) ?? new Set<string>()
      if (!seen.has(reason)) {
        seen.add(reason)
        sleepRefusals.set(id, seen)
        deps.log(named ? `reaper: ${error}` : `reaper: ${name}: ${error}`)
      }
    }
    return { ok: false, error }
  }

  /** putAgyToSleep for the agy pane, its sleeper kept from `going` on (#631). */
  async function sleepAgy(
    pane: HerdrSnapshot['panes'][number],
    snap: HerdrSnapshot,
    reaper = false,
  ): Promise<TargetAnswer> {
    const id = pane.agent_session?.value ?? ''
    const name = agyName(id, pane, snap)
    const label = workspaceLabel(snap, pane.workspace_id)
    const marks = {
      going(s: AgySleeper) {
        agyGoing.add(id)
        agys = { ...agys, [id]: s }
        saveAgys()
      },
      stayed() {
        const { [id]: _gone, ...rest } = agys
        agys = rest
        saveAgys()
      },
      freeing(place: FreedPlace) {
        const cur = agys[id]
        if (!cur) return
        agys = { ...agys, [id]: { ...cur, freed: place } }
        saveAgys()
        followed(() => follow.paneClosed(id, pane.pane_id))
      },
      kept() {
        const cur = agys[id]
        if (!cur?.freed) return
        const { freed: _place, ...rest } = cur
        agys = { ...agys, [id]: rest }
        saveAgys()
      },
    }
    try {
      const r = await putAgyToSleep(
        agyOps,
        {
          pane: pane.pane_id,
          session: id,
          name,
          ...(label && { workspaceLabel: label }),
        },
        marks,
        {
          ...timing,
          reaper,
          boardOnPath: deps.boardOnPath(),
          free: platform === 'win32' && deps.settings().closePanes && freeRules(id),
          platform,
          ...(freshAlone && { alone: freshAlone }),
        },
      )
      if (!r.ok) return sleepRefused(id, name, r.error, reaper)
      sleepRefusals.delete(id)
      return { ok: true, pane: pane.pane_id, name }
    } finally {
      agyGoing.delete(id)
    }
  }

  /** wakeAgy for the sleeper, forgotten once it is up (#631). */
  async function wakeAgyNow(s: AgySleeper, snap: HerdrSnapshot): Promise<TargetAnswer> {
    if (deps.codexOnly?.()) return { ok: false, error: unavailable }
    const timeoutMs = deps.settings().wakeTimeoutSec * 1000
    let outcome: AgyWakeOutcome
    try {
      outcome = await wakeAgy(agyOps, s, snap, {
        ...timing,
        closedProfiles: deps.closedProfiles?.() === true,
        timeoutMs,
      })
    } catch (err) {
      deps.log(`${s.name} (agy) did not wake: ${messageOf(err)}`)
      throw err
    }
    if (!outcome.ok) {
      deps.log(`${s.name} (agy) did not wake: ${outcome.error}`)
      return { ok: false, error: outcome.error }
    }
    if (s.freed || outcome.pane !== s.pane) followed(() => follow.paneOpened(s.session, outcome.pane))
    await forgetAgy(s, outcome.pane === s.pane ? null : await snapshotNow().catch(() => null), 'woke')
    deps.log(`woke ${s.name} (agy) in ${outcome.pane} on request`)
    return { ok: true, pane: outcome.pane, name: s.name }
  }

  async function codexPaneLocked(p: HerdrSnapshot['panes'][number]): Promise<boolean> {
    const terminal = p.terminal_id ?? ''
    const hit = codexLockCache.get(p.pane_id)
    if (hit && hit.terminal === terminal && now() - hit.at < CODEX_LOCK_CACHE_MS) return hit.locked
    const locked = codexOpenElsewhere(await deps.herdr.screen(p.pane_id).catch(() => ''))
    codexLockCache.set(p.pane_id, { terminal, at: now(), locked })
    return locked
  }

  /**
   * The Codex sessions that left after the wait for their `/exit` had ended (#1726): asleep from now
   * on, where their card would go with them. One still up is waited for until its time is over. One at
   * work, or whose Codex went on to another session, did not take that `/exit`: its next exit is its
   * user's. A herdr that shows no pane at all is starting over and says nothing.
   */
  async function settleLeaving(snap: HerdrSnapshot): Promise<void> {
    if (!snap.panes.length) return
    for (const [id, { sleeper, terminal, until }] of codexLeaving) {
      if (codexGoing.has(id)) continue
      if (now() >= until || codexes[id] || archived([id]).has(id)) {
        codexLeaving.delete(id)
        continue
      }
      const up = snap.panes.find(
        p => p.agent === CODEX_AGENT && p.agent_session?.value?.toLowerCase() === id.toLowerCase(),
      )
      // Its own pane, not a new one herdr gave the same id.
      const pane = snap.panes.find(p => p.pane_id === sleeper.pane && p.terminal_id === terminal)
      if (up || pane?.agent === CODEX_AGENT) {
        if (up ? up.agent_status === 'working' : pane?.agent_session?.value) codexLeaving.delete(id)
        continue
      }
      codexLeaving.delete(id)
      codexes[id] = { ...sleeper, slept_at: now() }
      saveCodex()
      sleepRefusals.delete(id)
      if (pane && !pane.agent) await deps.herdr.rename(pane.pane_id, agySleepLabel(sleeper)).catch(() => {})
      deps.log(`${sleeper.name || id} (codex) left ${sleeper.pane} after the wait for its exit: asleep`)
    }
  }

  async function rememberCodex(snap: HerdrSnapshot): Promise<void> {
    const ids = Object.keys(codexes).filter(id => !codexGoing.has(id))
    if (!ids.length) {
      codexLockCache.clear()
      return
    }
    const present = new Set(snap.panes.map(p => p.pane_id))
    for (const pane of codexLockCache.keys()) if (!present.has(pane)) codexLockCache.delete(pane)
    const gone = archived(ids)
    const woken = new Set<string>()
    for (const id of agyWoken(snap, codexes, CODEX_AGENT)) {
      const matching = snap.panes.filter(
        p => p.agent === CODEX_AGENT && p.agent_session?.value?.toLowerCase() === id.toLowerCase(),
      )
      for (const p of matching) {
        if (!(await codexPaneLocked(p))) {
          woken.add(id)
          break
        }
      }
    }
    for (const id of ids) {
      const s = codexes[id]
      if (s && (gone.has(id) || woken.has(id))) {
        delete codexes[id]
        saveCodex()
        deps.log(
          `${s.name || s.session} (codex) ${gone.has(id) ? 'is in the archive' : 'is awake again'}: no longer asleep in ${s.pane}`,
        )
        if (!s.freed) {
          const pane = snap.panes.find(p => p.pane_id === s.pane)
          if (!gone.has(id) && pane?.label === agySleepLabel(s)) await deps.herdr.rename(s.pane, null).catch(() => {})
        }
      }
    }
  }

  async function sleepCodex(
    pane: HerdrSnapshot['panes'][number],
    snap: HerdrSnapshot,
    reaper = false,
  ): Promise<TargetAnswer> {
    const id = pane.agent_session?.value ?? ''
    const name = codexName(id, pane)
    const label = workspaceLabel(snap, pane.workspace_id)
    if (codexGoing.has(id) || archived([id]).has(id)) return sleepRefused(id, name, `${name} is unavailable`, reaper)
    codexGoing.add(id)
    try {
      const result = await putAgyToSleep(
        codexIO(),
        { pane: pane.pane_id, session: id, name, ...(label && { workspaceLabel: label }) },
        {
          going(s) {
            codexLeaving.delete(id)
            codexes[id] = s
            try {
              saveCodex()
            } catch (err) {
              delete codexes[id]
              throw err
            }
          },
          stayed() {
            const sleeper = codexes[id]
            if (sleeper) codexLeaving.set(id, { sleeper, terminal: pane.terminal_id, until: now() + CODEX_LEAVING_MS })
            delete codexes[id]
            saveCodex()
          },
          freeing(place) {
            const cur = codexes[id]
            if (!cur) return
            codexes[id] = { ...cur, freed: place }
            saveCodex()
            followed(() => follow.paneClosed(id, pane.pane_id))
          },
          kept() {
            const cur = codexes[id]
            if (!cur?.freed) return
            const { freed: _place, ...rest } = cur
            codexes[id] = rest
            saveCodex()
          },
        },
        {
          ...timing,
          reaper,
          boardOnPath: deps.boardOnPath(),
          free: platform === 'win32' && deps.settings().closePanes && freeRules(id),
          platform,
          ...(freshAlone && { alone: freshAlone }),
        },
      )
      if (!result.ok) return sleepRefused(id, name, result.error, reaper)
      sleepRefusals.delete(id)
      return { ok: true, pane: pane.pane_id, name }
    } finally {
      codexGoing.delete(id)
    }
  }

  async function wakeCodex(s: AgySleeper, snap: HerdrSnapshot): Promise<TargetAnswer> {
    if (codexGoing.has(s.session)) {
      const error = `${s.name} is already changing state`
      deps.log(`${s.name} (codex) did not wake: ${error}`)
      return refusedTarget(error)
    }
    codexGoing.add(s.session)
    try {
      let outcome: AgyWakeOutcome
      try {
        outcome = await wakeAgy(codexIO(), s, snap, {
          ...timing,
          closedProfiles: deps.closedProfiles?.() === true,
          timeoutMs: deps.settings().wakeTimeoutSec * 1000,
        })
      } catch (err) {
        deps.log(`${s.name} (codex) did not wake: ${messageOf(err)}`)
        throw err
      }
      if (!outcome.ok) {
        deps.log(`${s.name} (codex) did not wake: ${outcome.error}`)
        return { ok: false, error: outcome.error }
      }
      delete codexes[s.session]
      saveCodex()
      if (s.freed || outcome.pane !== s.pane) followed(() => follow.paneOpened(s.session, outcome.pane))
      if (!s.freed && snap.panes.find(p => p.pane_id === s.pane)?.label === agySleepLabel(s))
        await deps.herdr.rename(s.pane, null).catch(() => {})
      deps.log(`woke ${s.name} (codex) in ${outcome.pane} on request${outcome.already ? ' (already running)' : ''}`)
      return { ok: true, pane: outcome.pane, name: s.name, ...(outcome.already && { already: true }) }
    } finally {
      codexGoing.delete(s.session)
    }
  }

  async function codexUpAnswer(up: HerdrSnapshot['panes'][number]): Promise<TargetAnswer> {
    const name = up.terminal_title_stripped ?? ''
    const id = up.agent_session?.value ?? ''
    const timeoutMs = deps.settings().wakeTimeoutSec * 1000
    const locked = codexOpenElsewhere(await deps.herdr.screen(up.pane_id).catch(() => ''))
    const again = locked ? await retryCodexLock(codexIO(), up.pane_id, id, { ...timing, timeoutMs }) : null
    if (again && !again.ok) {
      const { error } = again
      const label = codexName(id, up)
      if (again.why === 'locked') deps.log(`existing pane ${up.pane_id} for ${label} (codex) is locked: ${error}`)
      deps.log(`${label} (codex) did not wake: ${error}`)
      return { ok: false, error }
    }
    return { ok: true, pane: up.pane_id, name, already: true }
  }

  async function wakeCodexTarget(target: unknown, snap: HerdrSnapshot): Promise<TargetAnswer | undefined> {
    const sleeper = findAgySleeper(target, codexes)
    if (sleeper)
      return inTurn(
        sleeper.name,
        sleeper.session,
        waited =>
          waited
            ? afterWait(
                target,
                s => agyPane(target, s, CODEX_AGENT),
                () => findAgySleeper(target, codexes),
                wakeCodex,
                codexUpAnswer,
              )
            : wakeCodex(sleeper, snap),
        refusedTarget,
      )
    const up = agyPane(target, snap, CODEX_AGENT)
    if (up) return codexUpAnswer(up)
    return undefined
  }

  /** Whether a Linux pane cwd was unlinked and has not been recreated (herdr keeps ` (deleted)`). */
  const deletedAgyCwd = (cwd: string | undefined): boolean => !!cwd && cwd.endsWith(' (deleted)') && !agyOps.exists(cwd)

  function dueAgy(snap: HerdrSnapshot): HerdrSnapshot['panes'] {
    const observed = new Set<string>()
    const due: HerdrSnapshot['panes'] = []
    const reaper = deps.settings().reaper
    const at = now()
    for (const pane of snap.panes) {
      const id = pane.agent === AGY_AGENT ? pane.agent_session?.value : undefined
      if (!id || !isAgySession(id) || (pane.agent_status !== 'idle' && pane.agent_status !== 'done')) continue
      if (agyOps.hasRunningHelpers(id)) continue
      observed.add(pane.pane_id)
      const previous = agyIdle.get(pane.pane_id)
      const since = previous?.session === id && previous.terminal === pane.terminal_id ? previous.since : at
      agyIdle.set(pane.pane_id, { session: id, since, ...(pane.terminal_id && { terminal: pane.terminal_id }) })
      if (at - since < reaper.idleMinutes * 60_000 || tabFocused(snap, pane.pane_id)) continue
      if (holdOf(pane.pane_id) || heldSession(id) || agyGoing.has(id)) continue
      if (
        matchesAny(reaper.exclude, [
          agyName(id, pane, snap),
          workspaceLabel(snap, pane.workspace_id),
          pane.terminal_title_stripped,
          pane.label,
        ])
      )
        continue
      if (!deps.boardOnPath() || !agyOps.hasConversation(id) || deletedAgyCwd(pane.cwd)) continue
      due.push(pane)
    }
    for (const pane of agyIdle.keys()) if (!observed.has(pane)) agyIdle.delete(pane)
    return due.sort((a, b) => (agyIdle.get(a.pane_id)?.since ?? at) - (agyIdle.get(b.pane_id)?.since ?? at))
  }

  /** The reaper's verdict for every agy pane (--reap-dry). */
  function agyPlanOf(snap: HerdrSnapshot): ReapEntry[] {
    const reaper = deps.settings().reaper
    const at = now()
    const onPath = deps.boardOnPath()
    const plan: ReapEntry[] = []
    for (const pane of snap.panes) {
      if (pane.agent !== AGY_AGENT) continue
      const id = pane.agent_session?.value
      const workspace = workspaceLabel(snap, pane.workspace_id) ?? ''
      if (!id || !isAgySession(id)) {
        const name = pane.terminal_title_stripped || pane.label || pane.pane_id
        plan.push({ pane: pane.pane_id, name, workspace, sleep: false, reason: 'no conversation id' })
        continue
      }
      const name = agyName(id, pane, snap)
      const previous = agyIdle.get(pane.pane_id)
      const activity = agyOps.lastActivity?.(id)
      const since =
        previous?.session === id && previous.terminal === pane.terminal_id
          ? previous.since
          : typeof activity === 'number' && Number.isFinite(activity) && activity > 0
            ? activity
            : undefined
      const idleMin = since === undefined ? undefined : Math.round((at - since) / 60_000)
      const base = {
        pane: pane.pane_id,
        name,
        workspace,
        ...(pane.agent_status !== undefined && { status: pane.agent_status }),
        ...(since !== undefined && { since }),
        ...(idleMin !== undefined && { idleMin }),
      }
      const up = ((): { reason: string; waiting?: true } | null => {
        if (holdOf(pane.pane_id) || heldSession(id)) return { reason: 'held for move' }
        if (matchesAny(reaper.exclude, [name, workspace, pane.terminal_title_stripped, pane.label]))
          return { reason: 'excluded' }
        if (pane.agent_status !== 'idle' && pane.agent_status !== 'done')
          return { reason: `herdr says ${pane.agent_status ?? 'unknown'}` }
        if (agyOps.hasRunningHelpers(id)) return { reason: 'has running helpers' }
        if (!onPath) return { reason: `cannot wake: ${CANNOT_WAKE.board}` }
        if (!agyOps.hasConversation(id)) return { reason: `cannot wake: ${CANNOT_WAKE.transcript}` }
        if (deletedAgyCwd(pane.cwd)) return { reason: 'cannot wake: its folder was deleted' }
        if (idleMin === undefined) return { reason: 'idle time unknown' }
        if (idleMin < reaper.idleMinutes) return { reason: `idle ${idleMin} min`, waiting: true }
        if (tabFocused(snap, pane.pane_id)) return { reason: 'focused' }
        return null
      })()
      if (up) plan.push({ ...base, sleep: false, ...up })
      else
        plan.push({
          ...base,
          sleep: true,
          session: id,
          ...(pane.cwd !== undefined && { cwd: pane.cwd }),
          reason: `idle ${idleMin} min`,
        })
    }
    return plan
  }

  /**
   * What keeps a Codex pane idle for `idleMs` up, null when it is due: the one rule a round
   * (dueCodex) and --reap-dry (codexPlanOf) go by.
   */
  function codexKept(
    snap: HerdrSnapshot,
    pane: HerdrSnapshot['panes'][number],
    id: string,
    idleMs: number | undefined,
  ): { reason: string; waiting?: true } | null {
    const reaper = deps.settings().reaper
    if (pane.agent_status !== 'idle' && pane.agent_status !== 'done')
      return { reason: `herdr says ${pane.agent_status ?? 'unknown'}` }
    if (idleMs === undefined) return { reason: 'idle time unknown' }
    if (idleMs < reaper.idleMinutes * 60_000)
      return { reason: `idle ${Math.floor(idleMs / 60_000)} min`, waiting: true }
    if (tabFocused(snap, pane.pane_id)) return { reason: 'focused' }
    const names = [codexName(id, pane), workspaceLabel(snap, pane.workspace_id), pane.terminal_title_stripped]
    return matchesAny(reaper.exclude, names) ? { reason: 'excluded' } : null
  }

  function dueCodex(snap: HerdrSnapshot): HerdrSnapshot['panes'] {
    const observed = new Set<string>()
    const due: HerdrSnapshot['panes'] = []
    const at = now()
    for (const pane of snap.panes) {
      const id = pane.agent === CODEX_AGENT ? pane.agent_session?.value : undefined
      if (!id || !isCodexSession(id) || (pane.agent_status !== 'idle' && pane.agent_status !== 'done')) continue
      observed.add(pane.pane_id)
      const previous = codexIdle.get(pane.pane_id)
      const since = previous?.session === id && previous.terminal === pane.terminal_id ? previous.since : at
      codexIdle.set(pane.pane_id, { session: id, since, ...(pane.terminal_id && { terminal: pane.terminal_id }) })
      if (!codexKept(snap, pane, id, at - since)) due.push(pane)
    }
    for (const pane of codexIdle.keys()) if (!observed.has(pane)) codexIdle.delete(pane)
    return due.sort((a, b) => (codexIdle.get(a.pane_id)?.since ?? at) - (codexIdle.get(b.pane_id)?.since ?? at))
  }

  /**
   * The reaper's verdict for every Codex pane (--reap-dry): codexKept, and what stops a round after it
   * (a move's hold, an archived session, one that could not be woken again). A process that has not
   * watched the pane itself counts its idleness from the conversation's last write.
   */
  function codexPlanOf(snap: HerdrSnapshot): ReapEntry[] {
    const at = now()
    const plan: ReapEntry[] = []
    for (const pane of snap.panes) {
      if (pane.agent !== CODEX_AGENT) continue
      const id = pane.agent_session?.value ?? ''
      const base = {
        pane: pane.pane_id,
        name: codexName(id, pane),
        workspace: workspaceLabel(snap, pane.workspace_id) ?? '',
        ...(pane.agent_status !== undefined && { status: pane.agent_status }),
      }
      if (!isCodexSession(id)) {
        plan.push({ ...base, sleep: false, reason: 'no conversation id' })
        continue
      }
      const seen = codexIdle.get(pane.pane_id)
      const since =
        seen?.session === id && seen.terminal === pane.terminal_id
          ? seen.since
          : (codexIO().lastActivity?.(id) ?? undefined)
      const idle = since === undefined ? {} : { since, idleMin: Math.floor((at - since) / 60_000) }
      const kept = ((): { reason: string; waiting?: true } | null => {
        if (holdOf(pane.pane_id)) return { reason: 'held for move' }
        const up = codexKept(snap, pane, id, since === undefined ? undefined : at - since)
        if (up) return up
        if (archived([id]).has(id)) return { reason: 'archived' }
        if (!deps.boardOnPath()) return { reason: `cannot wake: ${CANNOT_WAKE.board}` }
        return codexIO().hasConversation(id) ? null : { reason: `cannot wake: ${CANNOT_WAKE.transcript}` }
      })()
      if (kept) plan.push({ ...base, ...idle, sleep: false, ...kept })
      else
        plan.push({
          ...base,
          ...idle,
          sleep: true,
          session: id,
          ...(pane.cwd !== undefined && { cwd: pane.cwd }),
          reason: `idle ${idle.idleMin} min`,
        })
    }
    return plan
  }

  /** Wake's entries whose session is a Claude session id (never a `pane-<id>` key). */
  const claudeSessions = (): WakeSessions =>
    Object.fromEntries(Object.entries(sessions).filter(([, s]) => SESSION_ID.test(s.session)))

  /**
   * A session of wake's in a pane herdr still has, by name, pane or session id: a Claude session id
   * (never a `pane-<id>` key), in a pane at a shell or running Claude (never another agent's).
   */
  function find(target: unknown, snap: SeenSnapshot): Found | undefined {
    const panes = snap.panes.filter(p => !p.agent || p.agent === 'claude')
    return findSession(target, { ...snap, panes }, claudeSessions())
  }

  /**
   * The id `board resume --profile` gets for a session in `dir`: the listed profile's. None for a
   * folder no listed profile has, and none for the default folder when its id is not a plain word:
   * without --profile, `board resume` takes the folder from the session's card, else the pane's
   * shell's profile, which can be any (#151). In another folder such an id is kept, and refused by
   * pane-ops (and by the "can wake" rule before it): without --profile it would not wake in its own.
   */
  const lineProfile = (set: ProfileSet, dir: string | undefined): string | null => wakeProfileFor(set, dir, platform)

  /** Why the session could not be woken again once asleep (call 9), or null. */
  function cannotWake(hit: LiveHit, set: ProfileSet, onPath: boolean, transcript: Transcript): string | null {
    const dir = absoluteProfileDir(hit.home.root, homedir(), platform)
    const why = canWake({ boardOnPath: onPath, profileDir: dir, transcript: transcript.path })
    if (why) return why === 'transcript' && transcript.unreadable ? transcript.unreadable : CANNOT_WAKE[why]
    const id = lineProfile(set, hit.home.root)
    return id !== null && !plainProfile(id) ? PROFILE_NOT_PLAIN : null
  }

  /** The reaper's plan: the scheduled jobs of each idle session read first, from its own folder. */
  async function planOf({ snap, hits, set }: Look): Promise<ReapEntry[]> {
    const { reaper } = deps.settings()
    const live = new Map<string, Running>()
    for (const [id, hit] of hits) if (SESSION_ID.test(id)) live.set(id, asRunning(hit.session))
    const transcripts = new Map<string, Transcript>()
    const transcriptOf = (id: string): Transcript => {
      let found = transcripts.get(id)
      if (!found) {
        const hit = hits.get(id)
        found = hit ? transcriptIn(hit, id) : { path: null }
        transcripts.set(id, found)
      }
      return found
    }
    const scheduled = new Set<string>()
    for (const p of snap.panes) {
      const id = p.agent === 'claude' ? p.agent_session?.value : undefined
      if (!id || live.get(id)?.status !== 'idle' || scheduled.has(id)) continue
      if (await deps.scheduled(transcriptOf(id).path).catch(() => true)) scheduled.add(id)
    }
    const onPath = deps.boardOnPath()
    return reapPlan(snap, live, {
      idleMinutes: reaper.idleMinutes,
      exclude: reaper.exclude,
      now: now(),
      scheduled: s => scheduled.has(s.sessionId),
      cannotWake: s => {
        const hit = hits.get(s.sessionId)
        const why = hit ? cannotWake(hit, set, onPath, transcriptOf(s.sessionId)) : CANNOT_WAKE.profile
        return why === null ? null : `cannot wake: ${why}`
      },
    })
  }

  /**
   * A session that waits under its input box for its usage limit to reset: the reaper leaves it up, as
   * /exit would drop Claude's own continuation. A sleep the user asks for is not asked this.
   */
  const waitsForLimit = async (pane: string): Promise<boolean> =>
    limitWait(await deps.herdr.inputBox(pane).catch(() => ''))

  /**
   * /exit the session in its pane and leave the wake line typed at the prompt (pane-ops putToSleep),
   * the entry marked asleep with the folder whose registry has it and that folder's listed id.
   */
  async function putDown(
    pane: string,
    s: { session: string; name: string; cwd: string | undefined; dir: string },
    set: ProfileSet,
  ): Promise<boolean> {
    const listed = listedId(set, s.dir)
    const marks: SleepMarks = {
      going: at => {
        going.add(pane)
        const before: Partial<WakeEntry> = sessions[pane] ?? {}
        const {
          slept_at: _slept,
          exited: _exited,
          profileDir: _dir,
          profile: _profile,
          terminal: _terminal,
          shellPid: _pid,
          ...rest
        } = before
        put(pane, {
          ...rest,
          session: s.session,
          name: s.name,
          ...(s.cwd !== undefined && { cwd: s.cwd }),
          seen_at: at,
          slept_at: at,
          profileDir: s.dir,
          ...(listed !== undefined && { profile: listed }),
        })
      },
      // Views taken before this still show Claude in the pane.
      slept: at => {
        const entry = sessions[pane]
        if (entry) put(pane, { ...entry, slept_at: at })
      },
      ...freeMarks(pane, s.session),
      stayed: () => {
        const entry = sessions[pane]
        if (!entry) return
        const { slept_at: _slept, ...awake } = entry
        put(pane, awake)
      },
    }
    try {
      const profile = lineProfile(set, s.dir)
      return await putToSleep(deps.herdr, { pane, session: s.session, name: s.name, profile }, marks, {
        ...timing,
        free: deps.settings().closePanes && freeRules(s.session),
        platform,
        ...(freshAlone && { alone: freshAlone }),
      })
    } finally {
      going.delete(pane)
    }
  }

  /** The entry marked awake again, saved, and its pane's 💤 label cleared. */
  async function awaken(pane: string): Promise<void> {
    const next = markAwake(sessions, pane, now())
    if (!next) return
    sessions = next
    save()
    await deps.herdr.rename(pane, null).catch(() => {})
  }

  /** Not woken: a move to another device holds it, which may run it by now (#1529, switch-held.ts). */
  function awayOutcome(entry: WakeEntry): WakeOutcome | null {
    const error = awayRefusal({ key: entry.session, name: entry.name || entry.title || entry.session })
    return error === null ? null : { ok: false, why: 'away', error }
  }

  /**
   * Wakes the entry's session in its pane (pane-ops wakeInPane), in its folder's profile. An entry
   * without a folder is the old plugin's, which read only the default folder: woken in that one's
   * profile, so it comes back there even without a card, whatever the pane's shell's profile.
   */
  function refuseWake(entry: WakeEntry, set: ProfileSet) {
    const policy = deps.codexOnly?.()
    if (!policy) return false
    const profile = entry.profileDir ? profileForDir(set.list, entry.profileDir) : null
    const card = readCard(entry.session)
    return (
      !card ||
      card.profile !== profile?.id ||
      blocked(policy, 'claude', { profile: profile?.id, category: card.category, closed: profile?.closed })
    )
  }
  async function wakeIn(pane: string, entry: WakeEntry, set: ProfileSet, fresh = false): Promise<WakeOutcome> {
    if (refuseWake(entry, set)) return { ok: false, why: 'line', error: unavailable }
    const away = awayOutcome(entry)
    if (away) return away
    const dir = entry.profileDir ?? defaultProfileDir(homedir(), platform)
    const target = { pane, session: entry.session, profile: lineProfile(set, dir), exited: entry.exited }
    const timeoutMs = deps.settings().wakeTimeoutSec * 1000
    const { resumeLarge } = deps.settings()
    const name = entry.name || entry.title
    const o = {
      ...timing,
      closedProfiles: set.list.some(p => p.closed === true),
      timeoutMs,
      platform,
      fresh,
      resumeLarge,
      name,
    }
    const outcome = await wakeInPane(deps.herdr, target, o)
    if (outcome.ok) await awaken(pane)
    return loginChecked(outcome, entry, set)
  }

  const claudeDir = (e: WakeEntry): string => e.profileDir ?? defaultProfileDir(homedir(), platform)

  /** The outcome of a wake; one that failed as its profile is logged out says so and marks its sleeper (#1745). */
  async function loginChecked(outcome: WakeOutcome, entry: WakeEntry, set: ProfileSet): Promise<WakeOutcome> {
    if (outcome.ok || (outcome.why !== 'timeout' && outcome.why !== 'blocked')) return outcome
    const dir = claudeDir(entry)
    const id = listedId(set, dir)
    if ((await deps.loggedOut?.(dir, id ?? DEFAULT_PROFILE)) !== true) return outcome
    // Under its pane, or the one just opened for it.
    const found = Object.entries(sessions).find(([, e]) => e.session === entry.session && e.slept_at)
    if (found) {
      sessions = { ...sessions, [found[0]]: { ...found[1], login_at: now() } }
      save()
    }
    return {
      ok: false,
      why: 'login',
      error: `its Claude profile${id ? ` "${id}"` : ''} is logged out: log in there (/login)`,
    }
  }

  /** The sleepers whose wake failed for want of a login (#1745): their mark goes once their profile has one. */
  async function recheckLogins(): Promise<void> {
    if (!deps.loggedOut || deps.readOnly || now() - loginsAt < LOGINS_EVERY_MS) return
    const marked = Object.values(sessions).filter(s => s.login_at !== undefined)
    if (!marked.length) return
    loginsAt = now()
    const set = deps.profiles()
    for (const dir of new Set(marked.map(claudeDir))) {
      if ((await deps.loggedOut(dir, listedId(set, dir) ?? DEFAULT_PROFILE)) !== false) continue
      sessions = Object.fromEntries(
        Object.entries(sessions).map(([key, s]) => {
          if (s.login_at === undefined || claudeDir(s) !== dir) return [key, s]
          const { login_at: _login, ...rest } = s
          return [key, rest]
        }),
      )
      save()
    }
  }

  /**
   * wakeIn for a sleeper kept in its pane. A look may have given that pane back while this wake
   * waited for it (#243, giveBack holds the pane): the sleeper is then under its session id, and it
   * wakes in a new tab as any whose pane was closed, whatever herdr said of the pane that is gone.
   */
  async function wakeKept(pane: string, entry: WakeEntry, set: ProfileSet): Promise<WakeOutcome> {
    let outcome: WakeOutcome | null = null
    try {
      outcome = await wakeIn(pane, entry, set)
    } catch (err) {
      if (!isFreed(sessions[entry.session])) throw err
    }
    if (outcome?.ok || outcome?.why === 'refused' || !isFreed(sessions[entry.session])) return outcome as WakeOutcome
    return wakeFreed(entry.session, set)
  }

  /**
   * The sleeper under `key` (its session id) whose pane wake closed (#204): a new tab where it was
   * (services/wake/tabs.ts), its entry moved to that pane as a sleeper there, then woken there as in
   * its own (wakeIn), its shell maybe still starting. Woken or not, that pane is its own from then
   * on: one that did not come up waits there, `💤 <name>`, for the next wake. Where it woke is in
   * the answer. One wake at a time per sleeper (withPane on its key): a second that waited on the
   * first finds it in its new pane, up (done) or still asleep there (woken there).
   */
  function wakeFreed(key: string, set: ProfileSet): Promise<WakeOutcome> {
    return withPane(key, async () => {
      if (isFreed(sessions[key])) return openAndWake(key, set)
      const moved = Object.entries(sessions).find(([, e]) => e.session === key)
      if (!moved) return { ok: false, why: 'line', error: `no session asleep under ${key}` }
      const [pane, entry] = moved
      if (!entry.slept_at) return { ok: true, pane }
      const outcome = await wakeIn(pane, entry, set)
      return outcome.ok ? { ok: true, pane } : outcome
    })
  }

  async function openAndWake(key: string, set: ProfileSet): Promise<WakeOutcome> {
    const entry = sessions[key]
    if (!isFreed(entry)) return { ok: false, why: 'line', error: `no session asleep under ${key}` }
    if (refuseWake(entry, set)) return { ok: false, why: 'line', error: unavailable }
    const away = awayOutcome(entry)
    if (away) return away
    const name = entry.name || entry.title || ''
    // Its old pane's terminal and shell are not the new pane's (#243): those are noted when seen.
    const { freed: was, terminal: _terminal, shellPid: _pid, ...asleep } = entry
    const outcome = await wakeClaudeEntry(key, entry, entry.session, {
      herdr: deps.herdr,
      profiles: set,
      tabs: tabOps,
      follow,
      timeoutMs: deps.settings().wakeTimeoutSec * 1000,
      resumeLarge: deps.settings().resumeLarge,
      platform,
      timing,
      // Woken by the board while this wake (a Telegram message's) waited for its turn: there, no second tab.
      reuseLive: true,
      snapshot: snapshotNow,
      onOpened(pane) {
        const { [key]: _gone, ...rest } = sessions
        sessions = { ...rest, [pane]: asleep }
        save()
        deps.log(`${name} wakes in a new tab, ${pane}: its pane ${was.pane} was closed when it went to sleep`)
      },
      onAwake: pane => awaken(pane),
    })
    return loginChecked(outcome, entry, set)
  }

  async function sleeping(): Promise<SleepingAnswer[]> {
    const snap = await snapshotNow()
    forgetMoved()
    return sleepingOf(snap, sessions).filter(s => SESSION_ID.test(s.session))
  }

  /** Running Claude sessions by pane: the folder whose registry has each, and its listed id. */
  function profilesByPane({ snap, hits, set }: Look): Map<string, WakeProfile> {
    const byPane = new Map<string, WakeProfile>()
    for (const p of snap.panes) {
      const id = p.agent === 'claude' ? p.agent_session?.value : undefined
      const hit = id ? hits.get(id) : undefined
      if (!hit) continue
      const listed = listedId(set, hit.home.root)
      byPane.set(p.pane_id, { dir: hit.home.root, ...(listed !== undefined && { id: listed }) })
    }
    return byPane
  }

  return {
    telegram,

    async remember() {
      const { snap } = await look()
      if (tidied) await giveBack(snap)
      else await tidy(snap)
      await recheckLogins()
    },

    sleeping,

    moveProfile(session, dir) {
      const id = String(session ?? '').trim()
      if (!SESSION_ID.test(id)) return { ok: false, error: `"${id}" is not a session id` }
      const to = absoluteProfileDir(dir, homedir(), platform)
      if (!to) return { ok: false, error: 'no profile folder named in full' }
      const asleep = Object.keys(sessions).filter(k => sessions[k]?.session === id && sessions[k]?.slept_at)
      if (!asleep.length) return { ok: false, error: `${id} is not asleep in wake's file` }
      const listed = listedId(deps.profiles(), to)
      const next = { ...sessions }
      for (const k of asleep) {
        const { profile: _id, login_at: _login, ...entry } = next[k] as WakeEntry
        next[k] = { ...entry, profileDir: to, ...(listed !== undefined && { profile: listed }) }
      }
      sessions = next
      save()
      deps.log(`${id}: moved to the profile in ${to}${listed ? ` (${listed})` : ''}`)
      return { ok: true, entries: asleep.length }
    },

    hold(pane, session, renew = false) {
      const p = String(pane ?? '').trim()
      const id = String(session ?? '').trim()
      if (!p || !id) return { ok: false, error: 'a hold names a pane and a session' }
      if (
        renew &&
        ![...Object.values(sessions), ...Object.values(agys)].some(s => s.session.toLowerCase() === id.toLowerCase())
      )
        return { ok: false, error: `wake keeps ${id} no more: its hold is not renewed` }
      const other = holdOf(p)
      if (other && other.session.toLowerCase() !== id.toLowerCase())
        return { ok: false, error: `${p} is held for ${other.session}` }
      // What wake does with the pane now (a sleep, a wake, a Telegram delivery) is not cut short.
      if (going.has(p) || paneBusy(p))
        return { ok: false, error: `wake is busy with ${p} right now: try again in a minute` }
      const until = now() + HOLD_MS
      holds.set(p, { session: id, until })
      // Held again by a look while a sleeper's move stays (#1129): said once.
      if (!other) deps.log(`${p} held for ${id}: it moves to another agent`)
      return { ok: true, until }
    },

    release(pane, session) {
      const p = String(pane ?? '').trim()
      const id = String(session ?? '').trim()
      const h = holds.get(p)
      if (!h) return { ok: true, released: false }
      if (h.session.toLowerCase() !== id.toLowerCase()) return { ok: false, error: `${p} is held for ${h.session}` }
      holds.delete(p)
      deps.log(`${p} let go of: ${id} stays where it was`)
      return { ok: true, released: true }
    },

    moved(pane, from) {
      const p = String(pane ?? '').trim()
      const id = String(from ?? '').trim()
      if (!p || !id) return { ok: false, error: 'a move names its pane and the session it left' }
      const lower = id.toLowerCase()
      if (holds.get(p)?.session.toLowerCase() === lower) holds.delete(p)
      const kept = Object.entries(sessions).filter(([, e]) => e.session.toLowerCase() !== lower)
      let forgot = Object.keys(sessions).length - kept.length
      if (forgot) {
        sessions = Object.fromEntries(kept)
        save()
      }
      const agyKey = Object.keys(agys).find(k => k.toLowerCase() === lower)
      if (agyKey) {
        const { [agyKey]: _gone, ...rest } = agys
        agys = rest
        saveAgys()
        forgot++
      }
      deps.log(`${id} moved to another agent in ${p}: ${forgot} of wake's records of it forgotten`)
      return { ok: true, forgot }
    },

    held: pane => !!holdOf(pane),

    async sleepingAll() {
      const snap = await snapshotNow()
      forgetMoved()
      const claude = sleepingOf(snap, sessions).filter(s => SESSION_ID.test(s.session))
      return [
        ...claude,
        ...piSleepingOf(snap, pis),
        ...agySleepingOf(snap, agys),
        ...agySleepingOf(snap, codexes, CODEX_AGENT),
      ]
    },

    adoptPi: (target, session) =>
      during(async (): Promise<TargetAnswer> => {
        const seen = await look()
        const paneId = String(target ?? '').trim()
        const file = String(session ?? '').trim()
        const pane = seen.snap.panes.find(p => p.pane_id === paneId)
        if (!pane) return { ok: false, error: `herdr has no pane ${paneId}` }
        if (!isPiSessionFile(file) || !piOps.exists(file)) return { ok: false, error: `no pi session file ${file}` }
        const running = piPane(file, seen.snap)
        if (running) return { ok: false, error: `${file} runs in ${running.pane_id}: it is not asleep` }
        const known = pis[file]
        if (known) return { ok: true, pane: known.pane, name: known.name, already: true }
        if (pane.agent) return { ok: false, error: `${paneId} runs ${pane.agent}, not a shell` }
        const line = piWakeLine(file)
        if (!line) return { ok: false, error: `${file}'s name has no id to wake it by` }
        if (!deps.boardOnPath()) return { ok: false, error: `it cannot be woken: ${CANNOT_WAKE.board}` }
        const lines = piOps.tail(file)
        const card = piCard(file)
        const name = piName(file, pane, lines, true)
        const label = workspaceLabel(seen.snap, pane.workspace_id)
        const provider = lines ? piProvider(lines) : ''
        let started = ''
        try {
          const [header = ''] = fileLines(file) // the first line only: the file is closed after it
          started = piSessionCwd(header)
        } catch {}
        const sleeper: PiSleeper = {
          session: file,
          name,
          pane: paneId,
          ...(pane.workspace_id !== undefined && { workspace: pane.workspace_id }),
          ...(label && { workspaceLabel: label }),
          cwd: pane.cwd || started,
          argv: [],
          ...(card.account && { account: card.account }),
          ...(provider && { provider }),
          slept_at: now(),
          adopted: true,
        }
        pis = { ...pis, [file]: sleeper }
        savePis()
        await deps.herdr.rename(paneId, sleepLabel(sleeper)).catch(() => {})
        const prompt = await atPrompt(deps.herdr, paneId).catch(() => null)
        if (prompt) {
          await deps.herdr.sendKeys(paneId, clearKeyFor(prompt.shell, platform)).catch(() => {})
          await deps.herdr.sendText(paneId, line).catch(() => {})
        }
        deps.log(`took ${name} (pi) as asleep in ${paneId}${card.account ? `, account ${card.account}` : ''}`)
        return { ok: true, pane: paneId, name }
      }),

    async awake() {
      const seen = await view()
      return awakeOf(await planOf(seen), deps.settings().reaper, profilesByPane(seen))
    },

    async status() {
      const list = await sleeping()
      return {
        pid: process.pid,
        started,
        lastPoll: telegram.lastPoll,
        lastError: telegram.lastError,
        reaper: deps.settings().reaper,
        sleeping: list,
        sessions,
        telegram: telegram.status,
      }
    },

    wake: (target, agent) =>
      during(async (): Promise<TargetAnswer> => {
        const seen = await look()
        if (heldTarget(target, seen.snap)) return { ok: false, error: MOVING }
        if (agent === CODEX_AGENT)
          return (
            (await wakeCodexTarget(target, seen.snap)) ?? {
              ok: false,
              error: `no Codex session named ${String(target)}`,
            }
          )
        const s = find(target, seen.snap)
        if (!s) {
          const p = findPiSleeper(target, pis)
          if (p)
            return inTurn(
              p.name,
              p.session,
              waited =>
                waited
                  ? afterWait(
                      target,
                      s => piPane(target, s),
                      () => findPiSleeper(target, pis),
                      wakePiNow,
                    )
                  : wakePiNow(p, seen.snap),
              refusedTarget,
            )
          const a = findAgySleeper(target, agys)
          if (a)
            return inTurn(
              a.name,
              a.session,
              waited =>
                waited
                  ? afterWait(
                      target,
                      s => agyPane(target, s),
                      () => findAgySleeper(target, agys),
                      wakeAgyNow,
                    )
                  : wakeAgyNow(a, seen.snap),
              refusedTarget,
            )
          // Its session runs already (woken by hand, or the list the caller read was older).
          const up = piPane(target, seen.snap)
          if (up) return { ok: true, pane: up.pane_id, name: up.terminal_title_stripped ?? '', already: true }
          const agyUp = agyPane(target, seen.snap)
          if (agyUp) return { ok: true, pane: agyUp.pane_id, name: agyUp.terminal_title_stripped ?? '', already: true }
          return (
            (await wakeCodexTarget(target, seen.snap)) ?? {
              ok: false,
              error: `no session named ${String(target)} in herdr`,
            }
          )
        }
        if (s.live) return { ok: true, pane: s.pane, name: s.name, already: true }
        // Its pane closed when it went to sleep (#204): it wakes in a new tab.
        let upMeanwhile: string | null = null
        let turnRefused = false
        const onRefused = (error: string): WakeOutcome => {
          turnRefused = true
          return refusedOutcome(error)
        }
        const outcome = await inTurn(
          s.name,
          s.session,
          async (waited): Promise<WakeOutcome> => {
            if (!waited) return isFreed(s) ? wakeFreed(s.pane, seen.set) : wakeKept(s.pane, s, seen.set)
            // What the look before the wait for its turn found may be old by now (#1207): a move
            // begun on it (#1117), or a wake by hand. Looked at again.
            const again = await look()
            if (heldTarget(target, again.snap)) return { ok: false, why: 'busy', error: MOVING }
            const w = find(target, again.snap)
            if (!w) return { ok: false, why: 'line', error: `no session named ${String(target)} in herdr` }
            if (w.live) {
              upMeanwhile = w.pane
              return { ok: true, pane: w.pane }
            }
            return isFreed(w) ? wakeFreed(w.pane, again.set) : wakeKept(w.pane, w, again.set)
          },
          onRefused,
        )
        if (!outcome.ok) {
          if (!turnRefused) deps.log(`${s.name} did not wake: ${outcome.error}`)
          return { ok: false, error: outcome.error, ...((turnRefused as boolean) && { busy: true as const }) }
        }
        if (upMeanwhile) return { ok: true, pane: upMeanwhile, name: s.name, already: true }
        const pane = outcome.pane ?? s.pane
        // Reachable for SendMessage once it has registered itself again, in whichever profile.
        for (const deadline = now() + REGISTER_WAIT_MS; now() < deadline; await sleep(REGISTER_POLL_MS))
          if (liveIn(deps.profiles()).has(s.session)) break
        deps.log(`woke ${s.name} in ${pane} on request`)
        return { ok: true, pane, name: s.name }
      }),

    sleep: (target, agent) =>
      during(async (): Promise<TargetAnswer> => {
        const seen = await look()
        if (heldTarget(target, seen.snap)) return { ok: false, error: MOVING }
        if (agent === CODEX_AGENT) {
          const codex = agyPane(target, seen.snap, CODEX_AGENT)
          return codex
            ? sleepCodex(codex, seen.snap)
            : { ok: false, error: `no running Codex session named ${String(target)}` }
        }
        const s = find(target, seen.snap)
        if (!s) {
          const pi = piPane(target, seen.snap)
          if (pi) return sleepPi(pi, seen.snap)
          const agy = agyPane(target, seen.snap)
          if (agy) return sleepAgy(agy, seen.snap)
          const codex = agyPane(target, seen.snap, CODEX_AGENT)
          if (codex) return sleepCodex(codex, seen.snap)
        }
        if (!s?.live) return { ok: false, error: `no running session named ${String(target)}` }
        // Idle in its own profile's registry (#150).
        const hit = seen.hits.get(s.session)
        if (hit?.session.status !== 'idle') return { ok: false, error: `${s.name} is not idle` }
        const cwd = typeof hit.session.cwd === 'string' ? hit.session.cwd : undefined
        const why = cannotWake(hit, seen.set, deps.boardOnPath(), transcriptIn(hit, s.session))
        if (why) return { ok: false, error: `${s.name} cannot be put to sleep: ${why}` }
        const name = claudeSleepName(hit.session, s.name)
        const slept = await putDown(s.pane, { session: s.session, name, cwd, dir: hit.home.root }, seen.set)
        return slept
          ? { ok: true, pane: s.pane, name }
          : { ok: false, error: `${name} did not go to sleep (busy, or text in its input box)` }
      }),

    async reapRound() {
      if (!reaping()) {
        agyIdle.clear()
        codexIdle.clear()
        return
      }
      const seen = await look()
      if (sleepRefusals.size) {
        const live = new Set(seen.snap.panes.map(p => p.agent_session?.value))
        for (const id of sleepRefusals.keys()) if (!live.has(id)) sleepRefusals.delete(id)
      }
      const due = (await planOf(seen)).filter(p => p.sleep && !holdOf(p.pane))
      const agyDue = dueAgy(seen.snap)
      const codexDue = dueCodex(seen.snap)
      let taken = 0
      // Wake or its reaper turned off meanwhile: the sleep under way finishes, no other starts.
      for (const p of due) {
        if (!reaping() || taken >= deps.settings().reaper.maxPerRound) break
        // One that stays up takes no place in the round.
        if (await waitsForLimit(p.pane)) continue
        if (!reaping()) break
        const hit = p.session ? seen.hits.get(p.session) : undefined
        // A move may have taken the pane while an earlier one of this round went to sleep (#1117):
        // looked at again right before the pane is taken, which putDown does without a pause.
        if (!p.session || !hit || holdOf(p.pane)) continue
        const s = { session: p.session, name: claudeSleepName(hit.session, p.name), cwd: p.cwd, dir: hit.home.root }
        taken++
        await during(() => putDown(p.pane, s, seen.set)).catch(err =>
          deps.log(`sleeping ${p.name} failed: ${messageOf(err)}`),
        )
      }
      let slots = deps.settings().reaper.maxPerRound - taken
      for (const pane of agyDue) {
        if (slots <= 0 || !reaping()) break
        const id = pane.agent_session?.value
        if (!id || holdOf(pane.pane_id) || heldSession(id)) continue
        const slept = await during(() => sleepAgy(pane, seen.snap, true)).catch(err => {
          deps.log(`sleeping agy in ${pane.pane_id} failed: ${messageOf(err)}`)
        })
        if (slept?.ok) slots--
      }
      for (const pane of codexDue) {
        if (slots <= 0 || !reaping()) break
        if (holdOf(pane.pane_id)) continue
        const slept = await during(() => sleepCodex(pane, seen.snap, true)).catch(err => {
          deps.log(`sleeping Codex in ${pane.pane_id} failed: ${messageOf(err)}`)
        })
        if (slept?.ok) slots--
      }
    },

    async plan() {
      const seen = await view()
      return [...(await planOf(seen)), ...agyPlanOf(seen.snap), ...codexPlanOf(seen.snap)]
    },

    busy: () => underWay,

    wakePane: pane =>
      during(async (): Promise<WakeOutcome> => {
        if (holdOf(pane) || heldSession(sessions[pane]?.session)) return { ok: false, why: 'busy', error: MOVING }
        forgetMoved()
        const entry = sessions[pane]
        // A sleeper whose pane wake closed (#204), under its session id: it wakes in a new tab.
        if (isFreed(entry)) return wakeFreed(pane, deps.profiles())
        // Its pane given back by a look a moment ago, after the router picked it (#243): the same.
        const moved = entry
          ? undefined
          : Object.entries(sessions).find(
              ([, e]) => isFreed(e) && e.freed.pane === pane && now() - e.freed.at < JUST_FREED_MS,
            )
        if (moved)
          return holdOf(moved[0]) ? { ok: false, why: 'busy', error: MOVING } : wakeFreed(moved[0], deps.profiles())
        if (!entry || !SESSION_ID.test(entry.session)) {
          // A pi or agy sleeper whose own pane it is (#178, #631): the Telegram router types its message there.
          const snap = await snapshotNow()
          const p = Object.values(pis).find(s => piSleeperPane(snap, s)?.pane_id === pane)
          if (p) {
            const r = await wakePiNow(p, snap)
            return r.ok ? { ok: true } : { ok: false, why: 'line', error: r.error }
          }
          const a = Object.values(agys).find(s => agySleeperPane(snap, s)?.pane_id === pane)
          if (a) {
            // Held by its id: a move that waits for wake to forget it (#1129), its pane the target's no more.
            if (heldSession(a.session)) return { ok: false, why: 'busy', error: MOVING }
            const r = await wakeAgyNow(a, snap)
            return r.ok ? { ok: true } : { ok: false, why: 'line', error: r.error }
          }
          return { ok: false, why: 'line', error: `no Claude session is known in ${pane}` }
        }
        return wakeKept(pane, entry, deps.profiles())
      }),

    wakeTurn: pane => {
      const entry = sessions[pane]
      return takeTurn(entry?.name || entry?.session || pane, entry?.session)
    },

    async seen() {
      const { snap } = await look()
      // pi's and agy's sleepers in their own panes too (#178, #631): the router wakes one like a Claude session.
      const asleep: WakeSessions = {}
      for (const s of Object.values(pis)) {
        const own = piSleeperPane(snap, s)
        if (own) asleep[own.pane_id] = { session: s.session, name: s.name, title: s.name, seen_at: s.slept_at }
      }
      for (const s of Object.values(agys)) {
        const own = agySleeperPane(snap, s)
        if (own) asleep[own.pane_id] = { session: s.session, name: s.name, title: s.name, seen_at: s.slept_at }
      }
      return { snap, sessions: { ...asleep, ...claudeSessions() } }
    },

    deliver: fn => during(fn),
  }
}

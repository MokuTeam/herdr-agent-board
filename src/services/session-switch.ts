// Moving a live session to the other agent in its own pane, with its whole conversation (#1117,
// `board switch`): Claude Code to Antigravity (`agy`) and back.
//
// Which process runs what. switchSession runs in the `board switch` command's own process (or in
// the child the web board starts for a move asked on the board): the checks, the reads of the
// source into the session log and the render of the target (a session file can be hundreds of
// megabytes: never in the web board's process), the exit of the source and the start of the target
// in the pane. The card follows the new session in the web board's process (commitSwitch, through
// POST /api/switch/commit), which owns the journal and the owner watch. A move cut short is finished
// or undone by the web board (recoverSwitches): it looks at the pane, removes files and types the
// source's wake line, and never reads or renders a conversation.
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AgyWriteResult,
  newAgyIds,
  readAgyFingerprint,
  readAgyStepRows,
  removeAgyBrainAfterClean,
  removeAgyConversation,
  removeAgyWriteLeftovers,
  writeAgyConversation,
} from '../adapters/agy-conversation.ts'
import { agyImageReader } from '../adapters/agy-images.ts'
import { readCard, updateCard } from '../adapters/cards.ts'
import type { ClaudeHome } from '../adapters/claude-home.ts'
import { type FileLinesOptions, fileLines } from '../adapters/file-lines.ts'
import type { HerdrPane } from '../adapters/herdr.ts'
import { isRecord, readJson } from '../adapters/json-store.ts'
import { createNodeStore } from '../adapters/node-store.ts'
import { knobMs, pause } from '../adapters/pacing.ts'
import { asMove, moveRunsIn } from '../adapters/pane-guard.ts'
import { processStamp } from '../adapters/port-owner.ts'
import { addEntry, listEntries, listWatches, updateEntry, updateWatch } from '../adapters/schedule-store.ts'
import {
  appendSessionLog,
  mendSessionLog,
  putSessionBlobs,
  readSessionBlob,
  readSessionHead,
  readSessionLog,
  sessionLogDir,
  updateSessionHead,
} from '../adapters/session-log-store.ts'
import {
  agyTargetUsed,
  claudeSessionFile,
  claudeTargetUsed,
  cleanAgyConversation,
  dropAgyFiles,
  newestAgyDb,
  removeClaudeSession,
  writeClaudeSession,
} from '../adapters/session-switch-files.ts'
import {
  createMoveRecord,
  dropMoveRecord,
  findMoveRecords,
  listMoveRecords,
  type MoveRecord,
  type MoveSide,
  moveRecordFiles,
  moveRecordUnreadable,
  pidAlive,
  readMoveRecord,
  saveMoveRecord,
  switchesDir,
  switchUnderWay,
  tidyMoveRecords,
} from '../adapters/switch-records.ts'
import { WAKE_HOLD_LEVEL } from '../adapters/wake-api.ts'
import { askWakeToForget, peekAgySleepers, peekWakeSessions } from '../adapters/wake-files.ts'
import type { WakeHerdr } from '../adapters/wake-herdr.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { agyGate } from '../core/agy-conversation.ts'
import { STEP_STATUS } from '../core/agy-steps.ts'
import { chainOf, mapSessionEntry } from '../core/card-chain.ts'
import { keyTowardYes, trustFor } from '../core/dialogs/trust.ts'
import { t } from '../core/lang.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { LEN } from '../core/node-items.ts'
import { nodeConfig } from '../core/nodes.ts'
import type { Profile } from '../core/profiles.ts'
import { modelBack, pinnedClaudeModel, SESSION_ID } from '../core/resume.ts'
import type { ScheduleEntry } from '../core/schedule-rules.ts'
import {
  ChangedWhileReadError,
  type EventOf,
  type ImportResult,
  type LogHead,
  lostImages,
  markKey,
  mendedBy,
  modelView,
  RewoundError,
  type SessionEvent,
} from '../core/session-log.ts'
import { AGY_VIEW_LIMIT, agyViewSize, importAgy, renderAgy } from '../core/session-log-agy.ts'
import { claudeNameLines, importClaude, renderClaude } from '../core/session-log-claude.ts'
import {
  giveUpHow,
  liveBlock,
  type MoveView,
  type PaneNow,
  type Recovery,
  recoverMove,
  type SwitchAgent,
  type SwitchCaller,
  type SwitchCandidate,
  type SwitchPhase,
  type SwitchTarget,
  switchAgentOf,
  switchBlock,
  targetBlock,
} from '../core/session-switch.ts'
import { SWITCH_AGENTS, switchProfileOf, switchScheduled } from '../core/switch-block.ts'
import { hasUnprintable } from '../core/team.ts'
import type { Card } from '../core/types.ts'
import { agySleeperPane, agyWakeLine } from '../core/wake/agy.ts'
import type { ResumeLarge } from '../core/wake/config.ts'
import type { WakeMode } from '../core/wake/mode.ts'
import { clearKeyFor, plainProfile, wakeLine } from '../core/wake/rules.ts'
import { isFreed } from '../core/wake/sessions.ts'
import type { BoardWake, WakeCall } from '../integrations/wake.ts'
import { type CardMove, type CardRekeyCtx, pendingCardRekey, rekeyCard } from './card-rekey.ts'
import { keptReason, paramsOf, targetName } from './switch-held.ts'
import { type AgyOps, agyTabPlace, putAgyToSleep, waitAgyReady } from './wake/agy.ts'
import { atPrompt, freedTabPlace, putToSleep, waitReady } from './wake/pane-ops.ts'
import { closeOfPane } from './wake/start.ts'
import { openTab, type TabPlace } from './wake/tabs.ts'

/** How long the source's process has to be gone once it left its pane. */
const stopMs = (): number => knobMs('BOARD_SWITCH_STOP_MS', 10_000)
/**
 * How long the web board lets a `board switch` it started run (POST /api/session/<key>/switch)
 * before it stops it and finishes or undoes the move.
 */
export const switchRunMs = (): number => knobMs('BOARD_SWITCH_RUN_MS', 600_000)
/** How long the target has to come up in the pane, a trust dialog the owner answers included. */
export const switchReadyMs = (): number => knobMs('BOARD_SWITCH_READY_MS', 120_000)
const POLL_MS = 500
/** How many times, POLL_MS apart, a tab just opened is looked at again for its shell's prompt before it is left open. */
const NEW_TAB_LOOKS = 10

/** The move as the web board's card store takes it: the card's move and the log the card names from now on. */
export interface SwitchCommit extends CardMove {
  log: string
}
/**
 * forGood: the card's rekey refused the move with nothing moved, as the new key holds something of
 * its own. unforgotten: the card followed the target, but wake did not forget a sleeper's old session
 * (#1129): why. The record stays, with no pane, for the looks to ask wake again.
 */
export type CommitAnswer = { ok: true; unforgotten?: string } | { ok: false; error: string; forGood?: true }

/** What both a move and the end of one cut short need. */
export interface SwitchBase {
  io: WakeHerdr
  /** agy's home (adapters/agy-home.ts root). */
  agyRoot: string
  /** agy's program and arguments (launch.agy), for agy's own clean of a conversation it opened. */
  agyProgram: readonly string[]
  /** The card follows the new session: the web board's commitSwitch. */
  commit(m: SwitchCommit): Promise<CommitAnswer>
  log(line: string): void
  now(): number
  platform?: string
  /** The system's stamp of when a process started (adapters/port-owner.ts processStamp); a test's own. */
  stampOf?(pid: number): Promise<string | null>
}

export interface SwitchPorts extends SwitchBase {
  /**
   * How the source's Claude Code session file is read (adapters/file-lines.ts). A move reads it only
   * here, in the board command's own process, which gives it a full collection: the web board never
   * builds these ports (its looks and give-up read no conversation), so it never collects.
   */
  reading: FileLinesOptions
  /** How much of a conversation agy shows its model (AGY_VIEW_LIMIT); a test's own. */
  agyViewLimit?: number
  /** config.json's `wake.resumeLarge`, for a Claude target that asks (#1226); none: left to the owner. */
  resumeLarge?: ResumeLarge
  /** agy in a pane; and wake's new tabs (AgyOps is a TabOps), where a sleeper's pane was closed (#1129). */
  agyOps: AgyOps
  readCard(key: string): Card | null
  /** The Claude home of a profile folder: its running sessions and where a session's file is. */
  claudeHome(dir: string): Pick<ClaudeHome, 'liveSessions' | 'transcriptPath'>
  profiles(): readonly Profile[]
  /** What the board starts Claude Code with (launch.claude, launch.args): a --model in it is the default of every profile. */
  claudeProgram(): readonly string[]
  /** readyToSleep (services/actions.ts): the session idle in its pane, nothing in its input box. Not asked of a sleeper. */
  ready(item: SwitchItem): Promise<{ ok: true } | { ok: false; why: string }>
  schedule(): readonly ScheduleEntry[]
  /** Whether the web board is moving the card to another device now (services/move-out.ts holds); null when it does not answer. */
  leaving(key: string): Promise<boolean | null>
  /** The program that starts the target is on PATH. */
  program(agent: SwitchAgent): boolean
  boardOnPath(): boolean
  /** What `agy --version` printed; null when it could not be run. */
  agyVersion(): string | null
  /** The wake that holds the pane during the move, none, or why the move cannot go (an i18n key). */
  wakeFor(): Promise<{ wake: BoardWake | null } | { refuse: string }>
}

export interface RecoverPorts extends SwitchBase {
  wake: BoardWake | null
  /** scheduleWaitMin: how long the schedule tries an entry whose session is not on the board. */
  waitMin?: number
  /** agy in a pane, and herdr told a session's id (services/wake/agy.ts), as the move itself does. */
  agyOps?: Pick<AgyOps, 'agyProcess' | 'reportSession'>
}

/** A session as the board shows it, what a move reads of it. */
export type SwitchItem = SwitchCandidate & {
  name?: string | undefined
  profile?: string | null | undefined
  profileFolder?: string | undefined
  transcript?: string | null | undefined
}

export interface SwitchRequest {
  item: SwitchItem
  to: SwitchTarget
  model?: string | undefined
  trust: boolean
  caller: SwitchCaller
  /** How give-up names this move where it works: on a node a master claimed, on the master (MoveRecord.giveUpAt). */
  giveUpAt?: { key: string; master?: string } | undefined
  /** --allow-cut: to agy though agy may not show its model the start of the conversation. */
  allowCut?: boolean | undefined
}

export type SwitchResult =
  | {
      ok: true
      from: string
      to: string
      session: string
      log: string
      text: string
      /** What did not travel as it was, by kind: the imports' and the render's. */
      left: Record<string, number>
    }
  | {
      ok: false
      error: string
      kept?: true
      /** The refusal for agy's view (switch.err.agyCut): the move goes with --allow-cut (`allowCut` in the route's body). */
      allowCut?: true
      /**
       * It failed once it had asked the source to leave its pane, and was undone (#1119): the move
       * began. Absent on a refusal that changed nothing (the checks, the reads, agy's view, wake's
       * hold), which leaves the card as it was, and on a move kept as it is (`kept`).
       */
      begun?: true
    }

/**
 * Wake as a move must treat it (decision 1 of #1117): the board's own wake holds the pane; the
 * separate herdr-wake plugin, running or held on wake's port, refuses the move (that setup goes on
 * as it does today); wake on but not running refuses it; wake off with no plugin: nothing to hold.
 */
export async function wakeForSwitch(
  mode: WakeMode,
  wake: unknown,
  pluginInstalled: () => Promise<boolean>,
): Promise<{ wake: BoardWake | null } | { refuse: string }> {
  if (mode.kind === 'new') return isBoardWake(wake) ? { wake } : { refuse: 'switch.err.wakeDown' }
  if (mode.held) return { refuse: 'switch.err.plugin' }
  if (mode.on) return { refuse: 'switch.err.wakeDown' }
  return (await pluginInstalled().catch(() => false)) ? { refuse: 'switch.err.plugin' } : { wake: null }
}

const isBoardWake = (w: unknown): w is BoardWake =>
  typeof w === 'object' && w !== null && (w as BoardWake).mode === 'new' && typeof (w as BoardWake).hold === 'function'

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const addLeft = (into: Record<string, number>, more: Readonly<Record<string, number>>): void => {
  for (const [k, n] of Object.entries(more)) into[k] = (into[k] ?? 0) + n
}
const leftText = (left: Readonly<Record<string, number>>): string =>
  Object.entries(left)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ')
/** How many images that were not carried the answer names; each has its note in the conversation. */
const LOST_SHOWN = 10
/**
 * The images of the source session that the target shows a note for, in words (Part.lost). Taken from the
 * log, not from the reads: a move tried again reads only what is new and what was lost (readLostAgain).
 */
function lostText(events: readonly SessionEvent[], source: string): string | null {
  const lost = modelView(events).flatMap(e =>
    e.origin.session === source ? lostImages(e).map(l => ({ ...l, step: e.origin.ref })) : [],
  )
  if (!lost.length) return null
  const list = lost
    .slice(0, LOST_SHOWN)
    .map(({ name, why, step }) => t('switch.imageLost', { name, step, why: t(`switch.image.${why}`) }))
  if (lost.length > LOST_SHOWN) list.push(t('switch.imagesMore', { n: lost.length - LOST_SHOWN }))
  return t('switch.imagesLost', { count: lost.length, list: list.join('; ') })
}
const sameId = (a: string | null | undefined, b: string): boolean => !!a && a.toLowerCase() === b.toLowerCase()
/** A log id the store takes: the card's, or one made from the session the log starts with. */
const logIdOf = (card: Card | null, side: MoveSide): string =>
  typeof card?.sessionLog === 'string' && card.sessionLog ? card.sessionLog : `${side.agent}-${side.session}`

/** Where a source is read from: a Claude Code session file or an agy conversation database. */
interface Source {
  side: MoveSide
  file: string
}

type Read = ImportResult | { refuse: string; params?: Record<string, unknown> }

/**
 * The source's records after `after`, as events. The importers are synchronous and read here, in
 * the command's process (SwitchPorts.reading); never in the web board's. A Claude Code file is read
 * twice, not held. `bare`: bareSummary.
 */
function readSource(
  src: Source,
  after: string | null,
  p: Pick<SwitchPorts, 'agyRoot' | 'agyVersion' | 'reading'>,
  bare: string | null = null,
): Read {
  try {
    if (src.side.agent === CLAUDE_AGENT)
      return importClaude(() => fileLines(src.file, p.reading), { session: src.side.session, after, bare })
    // shortcut: every step row is read, the watermark's included, to check it is unchanged; rows
    // from the watermark on once the codec gives its index (#1120).
    const rows = readAgyStepRows(src.file)
    // A step still running (a background task, a subagent): what it does would not travel.
    const running = rows.find(r => r.status === STEP_STATUS.RUNNING)
    if (running) return { refuse: 'switch.err.agyRunning', params: { step: running.idx, type: running.step_type } }
    const got = importAgy(src.side.session, rows, after, agyImageReader(p.agyRoot))
    const gate = agyGate({ version: p.agyVersion(), fingerprint: readAgyFingerprint(src.file), left: got.left })
    if (!gate.ok) return { refuse: 'switch.err.agyGate', params: { reasons: gate.reasons.join('; ') } }
    return got
  } catch (err) {
    if (err instanceof RewoundError) return { refuse: 'switch.err.rewound' }
    if (err instanceof ChangedWhileReadError) return { refuse: 'switch.err.changedWhileRead' }
    throw err
  }
}

/**
 * The log's last summary, when Claude Code wrote it in this source and the log has nothing of what stood ahead
 * of it (#1502): an undone move read it before the file held that, or a board from before did not look. It is
 * before the mark, so no later read gives it. Null when there is no such summary.
 */
function bareSummary(events: readonly SessionEvent[], side: MoveSide): string | null {
  const last = events.findLast((e): e is EventOf<'summary'> => e.kind === 'summary')
  const its = last?.origin.provider === CLAUDE_AGENT && last.origin.session === side.session
  return side.agent === CLAUDE_AGENT && its && !last.before ? last.id : null
}

/** What an import gave, kept in the log: its images, its events, and the head's mark of the source. */
function keepRead(log: string, side: MoveSide, got: ImportResult, after: string | null): string | null {
  putSessionBlobs(log, got.blobs)
  if (got.mended) mendSessionLog(log, [got.mended])
  appendSessionLog(log, got.events)
  const upTo = got.upTo ?? after
  if (upTo !== null)
    updateSessionHead(log, cur => ({
      head: cur?.head ?? { provider: side.agent, session: side.session },
      marks: { ...cur?.marks, [markKey(side.agent, side.session)]: upTo },
    }))
  return upTo
}

/**
 * The images an undone move of the source could not carry, read again (#1491): their steps are in the log,
 * before the mark, so no later read gives them. The conversation is read whole, as a first move reads it, so
 * the limit for all images takes the newest first here too; what was lost gets its place in the log.
 * shortcut: an image the log carries stays when a newer one, readable only now, would have taken its room in
 * that limit, so all together may pass it by the size of those read now; count what the log carries once
 * conversations come near the limit (the largest seen holds 7.2 MB of its 12).
 */
function readLostAgain(log: string, src: Source, p: Pick<SwitchPorts, 'agyRoot'>): void {
  if (src.side.agent !== AGY_AGENT) return
  const { session } = src.side
  const lost = readSessionLog(log).events.filter(e => e.origin.session === session && lostImages(e).length)
  if (!lost.length) return
  const again = importAgy(session, readAgyStepRows(src.file), null, agyImageReader(p.agyRoot))
  putSessionBlobs(log, again.blobs)
  const ids = new Set(lost.map(e => e.id))
  mendSessionLog(
    log,
    again.events.filter(e => ids.has(e.id)),
  )
}

const sideOf = (s: MoveSide): CardMove['source'] => ({
  provider: s.agent,
  ...(s.agent === CLAUDE_AGENT && s.profile && { profile: s.profile }),
})

/** The line that starts a side in the pane. */
const lineOf = (s: MoveSide & { model?: string }): string | null =>
  s.agent === CLAUDE_AGENT ? wakeLine(s.session, s.profile ?? null, s.model) : agyWakeLine(s.session, s.model)

/**
 * Moves the session to the other agent in its pane. Refused, with nothing changed, when the card,
 * the pane, wake, the schedule, the log or agy's storage says it cannot go; once the source left its
 * pane, a failure undoes the move (the target's files removed, the source started again) unless
 * the target already runs there. A sleeper (#1129) is moved without being woken: the target starts
 * in its own pane, or in a new tab where wake closed it, as a wake would open one; a failure leaves
 * it asleep as wake keeps it.
 */
export function switchSession(p: SwitchPorts, r: SwitchRequest): Promise<SwitchResult> {
  // Its own writes into the pane pass the guard the board's other writers meet (adapters/pane-guard.ts).
  return asMove(String(r.item.pane), () => moveSession(p, r))
}

async function moveSession(p: SwitchPorts, r: SwitchRequest): Promise<SwitchResult> {
  const it = r.item
  const name = it.name || it.key.slice(0, 8)
  const no = (key: string, params: Record<string, unknown> = {}): Extract<SwitchResult, { ok: false }> => ({
    ok: false,
    error: t(key, { name, agent: it.agent ?? CLAUDE_AGENT, ...params }),
  })
  // A move of the card under way or cut short first: what else is said of the card (asleep, its
  // pane taken by the target) follows from it.
  const earlier = readMoveRecord(it.key)
  if (earlier) return heldBy(p, earlier, no)
  // The card took the target's id in a sleeper's move that waits for wake to forget the old session
  // (#1129): moved again now, that move would be left with no card to end on.
  const waiting = listMoveRecords().find(
    o =>
      o.key !== it.key &&
      waitsForWake(o) &&
      (sameId(o.target.session, it.key) || sameId(o.target.session, it.session ?? '')),
  )
  if (waiting) return heldBy(p, waiting, no)
  // Another card's move holds the pane while it shows that move's terminal (the target of a move
  // kept as it is runs there, say): that move ends first, or its look would act beside this one.
  const was = it.pane ? await p.io.pane(String(it.pane)).catch(() => null) : null
  const other = listMoveRecords().find(
    o => o.key !== it.key && o.pane === it.pane && (!o.terminal || !was?.terminal_id || o.terminal === was.terminal_id),
  )
  if (other) return heldBy(p, other, no)
  const block = switchBlock(it, r.to, r.caller)
  if (block) return no(block)
  const from = switchAgentOf(it) as SwitchAgent
  const session = String(it.session)
  let pane = String(it.pane)
  const due = switchScheduled(it.key, p.schedule())
  if (due) return no('switch.err.scheduled', { kind: due.kind, id: due.id })
  const wake = await p.wakeFor()
  if ('refuse' in wake) return no(wake.refuse)
  // What wake keeps of a sleeper is wake's to forget once the move is done (BoardWake.moved): with
  // wake off nothing would, and it could wake the old session after the move.
  const asleep = !!it.sleeping
  if (asleep && !wake.wake) return no('switch.err.asleep')
  // A wake started before it could hold a sleeper takes the hold and wakes the old session all the same (#1181).
  if (asleep && wake.wake) {
    const level = await wake.wake.holdLevel()
    if (level === null) return no('switch.err.wakeDown')
    if (level < WAKE_HOLD_LEVEL) return no('switch.err.wakeOldAsleep')
  }
  // Where a sleeper sleeps, as wake would wake it (bedOf), and its folder as wake recorded it: the
  // card shows a kept pane's shell's folder, which a cd typed there has moved on.
  const bed = asleep ? await bedOf(p, from, session) : null
  if (asleep && !bed) return no('switch.err.woke')
  const cwd = bed?.cwd || String(it.cwd)

  // The target: agy, or Claude in the profile named, the last Claude profile of the card, or the default.
  const card = p.readCard(it.key)
  const profiles = p.profiles()
  const targetProfile = switchProfileOf(r.to, chainOf(card))
  const targetDir = targetProfile ? profiles.find(x => x.id === targetProfile)?.dir : undefined
  const tb = targetBlock(r.to, {
    program: p.program(r.to.agent),
    board: p.boardOnPath(),
    ...(targetProfile && {
      profile: { known: !!targetDir, folder: !!targetDir && existsSync(targetDir), plain: plainProfile(targetProfile) },
    }),
  })
  if (tb) return no(tb, { profile: targetProfile ?? '', program: r.to.agent })

  // A sleeper runs in no pane to be idle in: wake's records say where it sleeps (bedOf).
  const live = asleep ? null : await p.ready(it)
  if (live && !live.ok) {
    if (from === AGY_AGENT && it.lostAccess?.agyPicker && (live.why === 'busy' || live.why === 'dialog'))
      return no('access.agyPicker')
    const key = liveBlock(live.why)
    return key ? no(key) : { ok: false, error: live.why }
  }

  // The source and its file.
  const sourceProfile = from === CLAUDE_AGENT && it.profile ? profiles.find(x => x.id === it.profile) : undefined
  const sourceDir = from === CLAUDE_AGENT ? (sourceProfile?.dir ?? it.profileFolder) : undefined
  const source: MoveSide = {
    agent: from,
    session,
    ...(sourceProfile && { profile: sourceProfile.id }),
    ...(sourceDir && { dir: sourceDir }),
  }
  const file =
    from === CLAUDE_AGENT
      ? it.transcript ||
        (sourceDir &&
          (p.claudeHome(sourceDir).transcriptPath(session, cwd) || claudeSessionFile(sourceDir, cwd, session))) ||
        ''
      : join(p.agyRoot, 'conversations', `${session}.db`)
  if (!file || !existsSync(file)) return no('switch.err.noTranscript', { file })
  const src: Source = { side: source, file }

  // The log: the card's, its head the source, and the mark of a session the board wrote kept.
  const log = logIdOf(card, source)
  let head: LogHead | null
  try {
    sessionLogDir(log)
    head = readSessionHead(log)
  } catch (err) {
    return no('switch.err.head', { log, why: messageOf(err) })
  }
  if (head && !(head.head.provider === from && sameId(head.head.session, session)))
    return no('switch.err.headOther', { log, head: markKey(head.head.provider, head.head.session) })
  const after = head?.marks[markKey(from, session)] ?? null
  // A conversation the board rendered has no marks of its own (agy's): read from the start, its
  // whole history would come back under new ids, past the store's check of ids.
  const rendered = (chainOf(card) ?? []).slice(1).some(l => l.provider === from && sameId(l.session, session))
  if (after === null && rendered) return no('switch.err.lostMark', { log, session })

  if (r.to.agent === AGY_AGENT) {
    const newest = newestAgyDb(p.agyRoot)
    if (!newest) return no('switch.err.agyNoDb')
    const gate = agyGate({ version: p.agyVersion(), fingerprint: readAgyFingerprint(newest) })
    if (!gate.ok) return no('switch.err.agyGate', { reasons: gate.reasons.join('; ') })
  }

  // Where a sleeper sleeps: its own pane, or none and the place of the tab wake would open. The
  // move's pane from now on; held by wake under it, or under the session id that wake keeps one with
  // no pane by.
  let at = was
  let slept: MoveRecord['slept']
  let place: TabPlace | undefined
  if (bed) {
    // The tab opens in the folder the target is written for, as wake's would (tabs.ts openTab).
    if (!bed.pane && !p.agyOps.exists(cwd)) return no('switch.err.folderGone', { cwd })
    if (bed.pane !== pane) {
      at = bed.pane ? await p.io.pane(bed.pane).catch(() => null) : null
      const there = bed.pane
        ? listMoveRecords().find(
            o =>
              o.key !== it.key &&
              o.pane === bed.pane &&
              (!o.terminal || !at?.terminal_id || o.terminal === at.terminal_id),
          )
        : undefined
      if (there) return heldBy(p, there, no)
    }
    pane = bed.pane
    moveRunsIn(pane)
    slept = { hold: bed.pane || session }
    place = bed.place
  }

  // The target's id is chosen now, so a write cut short can be found from the record.
  const ids = r.to.agent === AGY_AGENT ? newAgyIds() : undefined
  const lastClaude = r.to.agent === CLAUDE_AGENT ? chainOf(card)?.findLast(l => l.provider === CLAUDE_AGENT) : undefined
  const want = r.model ?? lastClaude?.card?.modelWant
  const target: MoveRecord['target'] = {
    agent: r.to.agent,
    session: ids?.cascade ?? randomUUID(),
    ...(targetProfile && { profile: targetProfile }),
    ...(targetDir && { dir: targetDir }),
    ...(r.model !== undefined && { model: r.model }),
    ...(want && { want }),
    ...(ids && { ids }),
  }
  const label = at?.label ?? null
  // This process's stamp, asked the way a look asks for the record's pid: the same text while it runs.
  const stamp = await (p.stampOf ?? processStamp)(process.pid).catch(() => null)
  const rec: MoveRecord = {
    v: slept ? 2 : 1,
    pid: process.pid,
    ...(stamp && { started: stamp }),
    ...(at?.terminal_id && { terminal: at.terminal_id }),
    ...(r.giveUpAt && { giveUpAt: r.giveUpAt }),
    at: p.now(),
    phase: 'checked',
    ...(r.caller.by && { by: r.caller.by }),
    key: it.key,
    name,
    pane,
    cwd,
    label,
    log,
    source,
    target,
    ...(slept && { slept }),
  }
  if (!createMoveRecord(rec))
    return moveRecordUnreadable(it.key) ? no('switch.err.unreadable', { how: giveUpHow(rec) }) : no('switch.err.moving')
  const left: Record<string, number> = {}
  let held = false
  /** The images the target shows a note for, in words, once its files are written. */
  let lost: string | null = null
  /** The answer of a move kept as it is: it may still end as done, and then nobody names them. */
  const keptWith = (error: string): SwitchResult => ({
    ok: false,
    kept: true,
    error: [error, ...(lost ? [lost] : [])].join('\n'),
  })
  try {
    // A move of the card to another device: asked once the record is there, which that move looks for
    // after its own mark, so of two begun at once one sees the other (#1169). One that ended since the
    // board was read left its mark on the card, and the session asleep here is no longer the card's.
    const leaving = await p.leaving(it.key)
    if (leaving !== false || (asleep && p.readCard(it.key)?.moved)) {
      dropMoveRecord(it.key)
      return no(leaving === null ? 'switch.err.webDown' : 'switch.err.leaving')
    }
    const logged = readSessionLog(log).events
    // Read the source while it still runs, idle: what refuses a move refuses it before it is touched.
    const first = readSource(src, after, p, bareSummary(logged, source))
    if ('refuse' in first) {
      dropMoveRecord(it.key)
      return no(first.refuse, first.params)
    }
    if (!first.events.length && after === null) {
      dropMoveRecord(it.key)
      return no('switch.err.empty')
    }
    // What agy would show its model of the log (#1120): the start of a longer one may never reach
    // it, without a word (the limit sits under agy's own cut). Measured here only, before the source
    // leaves: what a late turn adds after the source left is small beside the limit. Claude Code
    // compacts a long history by itself.
    let cut: { size: number; limit: number } | null = null
    // Tool results agy shows its model cut after their first 48 KiB (it tells the model so): said, never refused.
    let toolsCut = 0
    if (r.to.agent === AGY_AGENT) {
      const { mended } = first
      const kept = mended ? logged.map(e => (e.id === mended.id ? mendedBy(e, mended) : e)) : logged
      const have = new Set(kept.map(e => e.id))
      // The images of what was just read are not in the log yet: they come from the read.
      const view = agyViewSize(
        [...kept, ...first.events.filter(e => !have.has(e.id))],
        sha => first.blobs.get(sha) ?? readSessionBlob(log, sha) ?? undefined,
      )
      // An image the log does not hold: the target could not be written once the source left its
      // pane, and the move would be undone. Refused here, before anything is kept, held or typed,
      // --allow-cut or not.
      if (view.missing) {
        dropMoveRecord(it.key)
        return no('switch.err.imageMissing', { image: view.missing })
      }
      const size = view.bytes
      toolsCut = view.toolsCut
      const limit = p.agyViewLimit ?? AGY_VIEW_LIMIT
      if (size > limit && !r.allowCut) {
        dropMoveRecord(it.key)
        return { ...no('switch.err.agyCut', { size, limit }), allowCut: true }
      }
      if (size > limit) cut = { size, limit }
    }
    readLostAgain(log, src, p)
    const mark = keepRead(log, source, first, after)
    addLeft(left, first.left)

    if (wake.wake) {
      // Wake keeps its holds in memory, for ten minutes at most: a sleeper's move that outlives them is
      // held again at every look (recoverSwitches).
      const h = await wake.wake.hold(holdKey(rec), session)
      if (!h.ok) {
        dropMoveRecord(it.key)
        return h.old ? no('switch.err.wakeOld') : { ok: false, error: h.error }
      }
      held = true
    }

    if (slept) {
      // A sleeper has nothing to leave. Still asleep now that wake holds it, nothing of wake's wakes
      // it from here on; woken meanwhile, it is moved as a session that runs, by a move of its own.
      const now = await stillAsleep(p, source, pane)
      if (now !== 'asleep') {
        await wake.wake?.hold(slept.hold, session, true).catch(() => null)
        dropMoveRecord(it.key)
        return no(now === 'pane' ? 'switch.err.paneTaken' : 'switch.err.woke', { pane })
      }
    } else {
      // The source leaves its pane, which stays open.
      step(rec, 'exiting')
      const timing = {
        sleep: pause,
        now: p.now,
        log: p.log,
        ...(p.platform !== undefined && { platform: p.platform }),
      }
      const out =
        from === CLAUDE_AGENT
          ? (await putToSleep(p.io, { pane, session, name, profile: source.profile ?? null }, NO_MARKS, {
              ...timing,
              free: false,
            }))
            ? null
            : ''
          : await putAgyToSleep(p.agyOps, { pane, session, name }, NO_AGY_MARKS, {
              ...timing,
              boardOnPath: p.boardOnPath(),
              free: false,
            }).then(o => (o.ok ? null : o.error))
      if (out !== null) {
        await undo(p, held ? wake.wake : null, rec, false)
        return { ok: false, begun: true, error: [t('switch.err.stayed', { name }), out].filter(Boolean).join(': ') }
      }
      if (!(await stopped(p, source, pane)))
        return fail((await undo(p, held ? wake.wake : null, rec, true)).notes, no('switch.err.stuck'), rec)
    }
    step(rec, 'asleep')

    // What it wrote since, up to its exit; then the target's files.
    const second = readSource(src, mark, p)
    if ('refuse' in second)
      return fail((await undo(p, held ? wake.wake : null, rec, true)).notes, no(second.refuse, second.params), rec)
    rec.sourceUpTo = keepRead(log, source, second, mark)
    addLeft(left, second.left)
    const written = writeTarget(p, rec, left)
    if (!written.ok)
      return fail(
        (await undo(p, held ? wake.wake : null, rec, true)).notes,
        no(slept ? 'switch.err.writeAsleep' : 'switch.err.write', { target: targetName(target), why: written.error }),
        rec,
      )
    lost = written.lost

    if (slept) {
      // Woken after all by a wake under way as the move began: undone, with nothing typed.
      if ((await stillAsleep(p, source, pane)) === 'awake')
        return fail((await undo(p, held ? wake.wake : null, rec, true)).notes, no('switch.err.woke'), rec)
      // No pane: a new tab where it was, as wake would open one, recorded before anything is typed
      // there; the pane guard holds it for the move from then on.
      if (place) {
        const opened = await openTab(p.agyOps, place, await p.io.snapshot())
        pane = opened
        rec.pane = opened
        rec.slept = { ...slept, opened: true }
        saveMoveRecord(rec)
        moveRunsIn(opened)
        // Its terminal, so a pane id herdr gives out again is not taken for the move's.
        const there = await p.io.pane(opened).catch(() => null)
        if (there?.terminal_id) {
          rec.terminal = there.terminal_id
          saveMoveRecord(rec)
        }
      }
    }

    // A tab just opened gets the line as it is, its shell maybe still starting (as a wake's does).
    const fresh = !!rec.slept?.opened
    const prompt = fresh ? null : await atPrompt(p.io, pane).catch(() => null)
    const line = lineOf(target)
    if ((!fresh && !prompt) || !line)
      return fail((await undo(p, held ? wake.wake : null, rec, false)).notes, no('switch.err.paneTaken', { pane }), rec)
    // Recorded before the line is typed: a move cut short from here on may have a target starting.
    rec.typedAt = p.now()
    step(rec, 'starting')
    if (prompt) await p.io.sendKeys(pane, clearKeyFor(prompt.shell, p.platform))
    await p.io.run(pane, line)
    if (!(await targetUp(p, pane, target, r.trust, cwd))) {
      // The target's files go only when nothing of it is left: its agent not in the pane, nothing
      // in front of the shell there (an agy that is only slow), and no turn taken in them (the user's).
      const now = await p.io.pane(pane).catch(() => null)
      const keep =
        now?.agent === target.agent
          ? 'switch.err.notReadyKept'
          : targetUsedOf(rec)
            ? 'switch.err.targetUsedKept'
            : now && !(await atPrompt(p.io, pane).catch(() => null))
              ? 'switch.err.slowKept'
              : null
      if (keep) {
        p.log(`switch ${name}: ${target.agent} did not come up in ${pane} in time; the move stays open`)
        return keptWith(t(keep, { name, target: targetName(target), pane }))
      }
      return fail(
        (await undo(p, held ? wake.wake : null, rec, true)).notes,
        no(slept ? 'switch.err.notReadyAsleep' : 'switch.err.notReady', { target: targetName(target), pane }),
        rec,
      )
    }

    step(rec, 'committing')
    const done = await commitAndFinish(p, held ? wake.wake : null, rec)
    if (!done.ok) {
      const why = done.forGood ? STUCK : 'switch.err.commit'
      if (done.forGood) {
        // Ended here: only board switch --give-up ends it from now on.
        rec.kept = { why, at: p.now(), detail: done.error }
        rec.ended = p.now()
        saveMoveRecord(rec)
      }
      const error = t(why, { ...paramsOf(rec), why: done.error })
      return keptWith(done.forGood ? withWayOut(error, rec) : error)
    }
    if (done.unforgotten !== undefined) {
      // Said now, on the card too, as the looks say it from here on (keptFor: once, while it is the same).
      p.log(`switch ${name}: wake did not forget ${session}: ${done.unforgotten}`)
      rec.kept = { why: UNFORGOTTEN, at: p.now(), detail: done.unforgotten }
      rec.ended = p.now()
      saveMoveRecord(rec)
    }
    const text = [
      t('switch.ok', { name, target: targetName(target), pane, session: target.session }),
      t('switch.startsOn', {
        model:
          target.model ??
          written.back?.pin ??
          [written.back?.setting, t('switch.modelDefault', { target: targetName(target) })].filter(Boolean).join(', '),
      }),
      ...(written.back?.last !== undefined ? [t('switch.notBack', { last: written.back.last })] : []),
      ...(done.unforgotten !== undefined
        ? [t(UNFORGOTTEN, { name, target: targetName(target), why: done.unforgotten })]
        : []),
      ...(lost ? [lost] : []),
      ...(Object.keys(left).length ? [t('switch.left', { list: leftText(left) })] : []),
      ...(cut ? [t('switch.cut', cut)] : []),
      ...(toolsCut ? [t('switch.toolsCut', { count: toolsCut })] : []),
    ].join('\n')
    return { ok: true, from: it.key, to: target.session, session: target.session, log, text, left }
  } catch (err) {
    // Something threw on the way: before the source left, nothing to undo; after, the move is undone
    // as a stopped board would undo it, unless the target may already run.
    p.log(`switch ${name}: ${messageOf(err)}`)
    if (rec.phase === 'checked') {
      if (held) await wake.wake?.hold(holdKey(rec), session, true).catch(() => null)
      dropMoveRecord(it.key)
    } else if (rec.phase !== 'starting' && rec.phase !== 'committing')
      await undo(p, held ? wake.wake : null, rec, true).catch(e => p.log(`switch ${name}: undo: ${messageOf(e)}`))
    if (rec.phase === 'starting' || rec.phase === 'committing') return keptWith(messageOf(err))
    return {
      ok: false,
      error: messageOf(err),
      ...(rec.phase !== 'checked' && began(rec) && { begun: true as const }),
    }
  }
}

/**
 * A move that holds the card or its pane refuses another: under way, or kept as it is (why, and the
 * command that gives it up), or cut short and not looked at yet.
 */
async function heldBy(
  p: SwitchBase,
  rec: MoveRecord,
  no: (key: string, params?: Record<string, unknown>) => SwitchResult,
): Promise<SwitchResult> {
  if (await moveRuns(rec, p.stampOf)) return no('switch.err.moving', { name: rec.name })
  const kept = keptReason(rec)
  return kept
    ? { ok: false, error: t('switch.err.kept', { why: kept, how: giveUpHow(rec) }) }
    : no('switch.err.unfinished', { name: rec.name })
}

/**
 * Whether the move's process still runs it: its pid runs, the system's stamp of that pid is the
 * record's (the same text, no clock read), and no look found it gone. shortcut: a record with no
 * stamp (the system did not say when the move wrote it, or a record from before, whose `started`
 * was a number) or a pid the system says nothing of now goes by the pid alone: a pid given out again
 * reads as the move's until that process ends.
 */
export async function moveRuns(
  rec: MoveRecord,
  stampOf: (pid: number) => Promise<string | null> = processStamp,
): Promise<boolean> {
  if (rec.ended !== undefined || !pidAlive(rec.pid)) return false
  if (typeof rec.started !== 'string') return true
  const now = await stampOf(rec.pid).catch(() => null)
  return now === null || now === rec.started
}

/** The move's pane while it still shows the move's terminal (or herdr does not say which one); else null. */
async function ownPane(io: WakeHerdr, rec: MoveRecord): Promise<HerdrPane | null> {
  const p = await io.pane(rec.pane).catch(() => null)
  return p && (!rec.terminal || !p.terminal_id || p.terminal_id === rec.terminal) ? p : null
}

const NO_MARKS = { going() {}, slept() {}, stayed() {} }
const NO_AGY_MARKS = { going() {}, stayed() {} }

/** A failure, with what the undo could not do after it; `begun` once the move touched anything (began). */
function fail(notes: string[], refusal: SwitchResult, rec: MoveRecord): SwitchResult {
  if (refusal.ok) return refusal
  const error = notes.length ? `${refusal.error}. ${t('switch.undone', { list: notes.join('; ') })}` : refusal.error
  return { ...refusal, error, ...(began(rec) && { begun: true as const }) }
}

/**
 * Whether a failure of the move began it (#1119): a session that runs was asked out of its pane
 * before any failure past its checks; a sleeper (#1129) once its target's files were written whole
 * or a tab was opened for it, which the undo takes back. A sleeper's refusal before that (its second
 * read, a write that failed, something thrown) changed nothing.
 */
const began = (rec: MoveRecord): boolean =>
  !rec.slept || rec.phase === 'written' || rec.phase === 'starting' || rec.phase === 'committing' || !!rec.slept.opened

/** The record at its next phase. */
function step(rec: MoveRecord, phase: SwitchPhase): void {
  rec.phase = phase
  saveMoveRecord(rec)
}

/** The source's process gone: Claude's registry no longer lists it, or no agy runs in the pane. */
async function stopped(p: SwitchPorts, s: MoveSide, pane: string): Promise<boolean> {
  const deadline = p.now() + stopMs()
  for (;;) {
    const gone =
      s.agent === CLAUDE_AGENT
        ? !s.dir || !p.claudeHome(s.dir).liveSessions().has(s.session)
        : (await p.agyOps.agyProcess(pane).catch(() => null)) === null
    if (gone) return true
    if (p.now() >= deadline) return false
    await pause(POLL_MS)
  }
}

/** The key wake holds the move's session under: its pane, or a sleeper's own key (MoveRecord.slept). */
const holdKey = (rec: MoveRecord): string => rec.slept?.hold ?? rec.pane

/** Where a sleeper sleeps (#1129): its own pane, or '' and the place of the tab wake would open for it. */
interface Bed {
  pane: string
  place?: TabPlace
  /** The sleeper's folder as wake recorded it, when it did. */
  cwd?: string
}

/**
 * Where wake would wake the sleeper, from its own records (wake-sessions.json, wake-agy.json), read
 * as the board's wake reads them: Claude in the pane its entry is kept under, or in a new tab where
 * wake closed its pane (#204); agy in its own pane while it is as it was left, else in a new tab
 * (services/wake/agy.ts wakeAgy). Null when wake keeps it asleep nowhere.
 * shortcut: a wake already opening a new tab for it, its session not yet named there by herdr, is
 * not seen here (stillAsleep narrows it); ask wake for its wakes under way if two sessions show up.
 */
async function bedOf(p: SwitchPorts, from: SwitchAgent, session: string): Promise<Bed | null> {
  if (from === CLAUDE_AGENT) {
    const mine = Object.entries(peekWakeSessions()).filter(([, e]) => !!e.slept_at && sameId(e.session, session))
    const kept = mine.find(([, e]) => !isFreed(e))
    if (kept) return { pane: kept[0], ...(kept[1].cwd && { cwd: kept[1].cwd }) }
    const freed = mine.map(([, e]) => e).find(isFreed)
    return freed ? { pane: '', place: freedTabPlace(freed), ...(freed.cwd && { cwd: freed.cwd }) } : null
  }
  const s = Object.values(peekAgySleepers()).find(x => sameId(x.session, session))
  if (!s) return null
  const own = agySleeperPane(await p.io.snapshot(), s)
  const cwd = s.cwd ? { cwd: s.cwd } : {}
  return own ? { pane: own.pane_id, ...cwd } : { pane: '', place: agyTabPlace(s, s.name || AGY_AGENT), ...cwd }
}

/**
 * A sleeper as the move finds it: 'awake' when herdr shows its session in a pane or Claude's
 * registry lists it; 'pane' when its own pane runs something or shows no shell prompt (a wake under
 * way there, or the owner's); else 'asleep'.
 */
async function stillAsleep(p: SwitchPorts, s: MoveSide, pane: string): Promise<'asleep' | 'awake' | 'pane'> {
  const snap = await p.io.snapshot()
  if (snap.panes.some(x => sameId(x.agent_session?.value, s.session))) return 'awake'
  if (s.agent === CLAUDE_AGENT && s.dir && p.claudeHome(s.dir).liveSessions().has(s.session)) return 'awake'
  if (!pane) return 'asleep'
  const own = snap.panes.find(x => x.pane_id === pane)
  if (!own || own.agent) return 'pane'
  return (await atPrompt(p.io, pane).catch(() => null)) ? 'asleep' : 'pane'
}

/**
 * What a session file may hold, in bytes, to fit any Claude model's window (200k tokens the smallest)
 * beside Claude Code's own prompt and tools: half of it, at 2 bytes a token (a token is about 2.5
 * characters). shortcut: a longer conversation that would still fit counts as one that may not, so it
 * stays on the profile's default; count tokens when that turns out too strict.
 */
const ANY_WINDOW_BYTES = 200_000

/**
 * The log rendered as the target's files, written and recorded; for Claude Code with no model asked
 * for, also what it starts on (#1178, modelBack).
 */
function writeTarget(
  p: SwitchPorts,
  rec: MoveRecord,
  left: Record<string, number>,
): { ok: true; back?: ReturnType<typeof modelBack>; lost: string | null } | { ok: false; error: string } {
  const { events } = readSessionLog(rec.log)
  const blob = (sha: string) => readSessionBlob(rec.log, sha)
  const target = rec.target
  let back: ReturnType<typeof modelBack> | undefined
  if (target.agent === CLAUDE_AGENT) {
    if (!target.dir) return { ok: false, error: 'no profile folder' }
    const out = renderClaude(events, {
      log: rec.log,
      session: target.session,
      cwd: rec.cwd,
      now: new Date(p.now()).toISOString(),
      blob,
    })
    // The card's name goes along as Claude Code's own records of it (#1164): without them the
    // resumed session gets a name derived from its folder, and the card would show that one. A
    // card without a name (the record holds its key's start then) leaves the naming to Claude Code.
    const named = rec.name && rec.name !== rec.key.slice(0, 8) ? claudeNameLines(target.session, rec.name) : []
    const lines = [...out.lines, ...named]
    if (target.model === undefined) {
      back = modelBack({
        program: [...p.claudeProgram(), ...(p.profiles().find(x => x.id === target.profile)?.args ?? [])],
        profileModel: readJson(join(target.dir, 'settings.json'), isRecord)?.model,
        want: target.want,
        ran: lastClaudeModel(events),
        // With no turn in agy it is the conversation that model had.
        fits:
          events.findLast(isAnswer)?.origin.provider === CLAUDE_AGENT ||
          lines.reduce((n, l) => n + Buffer.byteLength(l), 0) <= ANY_WINDOW_BYTES,
      })
      if (back.model !== undefined) target.model = back.model
      // Not gone back to: the card does not hold it either, or the next wake would start it.
      if (back.last !== undefined) delete target.want
    }
    const w = writeClaudeSession(claudeSessionFile(target.dir, rec.cwd, target.session), lines)
    if (!w.ok) return w
    addLeft(left, out.left)
    rec.written = { claude: w.written, upTo: out.upTo }
  } else {
    const ids = target.ids
    if (!ids) return { ok: false, error: 'no conversation ids' }
    let render: ReturnType<typeof renderAgy>
    try {
      render = renderAgy(events, { ...ids, blob: sha => blob(sha) ?? undefined })
    } catch (err) {
      return { ok: false, error: messageOf(err) }
    }
    const w: AgyWriteResult = writeAgyConversation(p.agyRoot, ids, render, { cwd: rec.cwd, now: p.now() })
    if (!w.ok) return w
    addLeft(left, render.left)
    rec.written = { agy: w, upTo: render.upTo }
  }
  step(rec, 'written')
  return { ok: true, ...(back && { back }), lost: lostText(events, rec.source.session) }
}

/** Whether a model wrote `e`: agy's, or one Claude Code names. A line Claude Code made up ("No response requested.") names none. */
const isAnswer = (e: SessionEvent): e is EventOf<'assistant'> =>
  e.kind === 'assistant' && (e.origin.provider !== CLAUDE_AGENT || (!!e.model && e.model !== '<synthetic>'))

/** The model of the log's last turn in Claude Code. */
const lastClaudeModel = (events: readonly SessionEvent[]): string | undefined =>
  events.filter(isAnswer).findLast(e => e.origin.provider === CLAUDE_AGENT)?.model

/**
 * The target up in the pane on its own session id. A trust dialog of the move's folder is answered
 * Yes with --trust; one of another folder, or any without --trust, is the owner's to answer in the
 * terminal within the ready wait.
 */
async function targetUp(p: SwitchPorts, pane: string, target: MoveSide, trust: boolean, cwd: string): Promise<boolean> {
  const deadline = p.now() + switchReadyMs()
  while (p.now() < deadline) {
    const left = Math.max(1, deadline - p.now())
    const got =
      target.agent === CLAUDE_AGENT
        ? await waitReady(p.io, pane, left, { sleep: pause, now: p.now, log: p.log, resumeLarge: p.resumeLarge })
        : await waitAgyReady(p.agyOps, pane, target.session, left, { sleep: pause, now: p.now, log: p.log })
    if (got === 'timeout' || got === 'unread') return false
    if (got === 'ready') {
      const now = await p.io.pane(pane).catch(() => null)
      if (now?.agent === target.agent && sameId(now.agent_session?.value, target.session)) return true
    } else if (trust) await answerTrust(p.io, pane, target.agent, cwd)
    await pause(POLL_MS)
  }
  return false
}

/**
 * Moves the cursor of the trust dialog of `cwd` to Yes and presses Enter (as a spawn answers one,
 * services/launch/spawn-agent.ts); false when there is none to answer, or it names another folder.
 */
async function answerTrust(io: WakeHerdr, pane: string, agent: string, cwd: string): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const screen = await io.screen(pane).catch(() => '')
    const key = keyTowardYes(trustFor(screen, agent, cwd))
    if (key === null) return false
    if (key === '') {
      await io.sendKeys(pane, 'enter')
      return true
    }
    await io.sendKeys(pane, key)
  }
  return false
}

/**
 * The card follows the target in the web board, then the log's head and wake; the record goes. A
 * sleeper's old session wake does not forget (`tries` asks, or wake is off) keeps the record
 * (CommitAnswer.unforgotten).
 */
async function commitAndFinish(
  c: SwitchBase,
  wake: BoardWake | null,
  rec: MoveRecord,
  tries = rec.slept ? FORGET_TRIES : 1,
): Promise<CommitAnswer> {
  const answer = await c
    .commit(commitOf(rec, c.now()))
    .catch((err): CommitAnswer => ({ ok: false, error: messageOf(err) }))
  if (!answer.ok) return answer
  updateSessionHead(rec.log, cur => ({
    head: { provider: rec.target.agent, session: rec.target.session },
    marks: {
      ...cur?.marks,
      ...(rec.sourceUpTo != null && { [markKey(rec.source.agent, rec.source.session)]: rec.sourceUpTo }),
      ...(rec.written?.upTo != null && { [markKey(rec.target.agent, rec.target.session)]: rec.written.upTo }),
    },
  }))
  // A sleeper's old session is one wake keeps (#1129): not forgotten, it could be woken beside the
  // target, so the record stays until wake forgets it (its callers say so).
  let unforgotten: string | undefined
  if (wake) {
    let m: WakeCall = { ok: false, error: '' }
    for (let i = 0; i < tries && !m.ok; i++) {
      if (i) await pause(1_000)
      m = await wake
        .moved(holdKey(rec), rec.source.session)
        .catch((err): WakeCall => ({ ok: false, error: messageOf(err) }))
    }
    if (!m.ok && rec.slept) unforgotten = m.error
    else if (!m.ok) c.log(`switch ${rec.name}: wake did not forget ${rec.source.session}: ${m.error}`)
  } else if (rec.slept) unforgotten = t('switch.wakeIsOff')
  // A sleeper's pane loses its 💤 label, as a wake clears it: the session in it is awake.
  if (rec.pane && (await ownPane(c.io, rec))) await c.io.rename(rec.pane, rec.slept ? null : rec.label).catch(() => {})
  if (unforgotten !== undefined && rec.slept) {
    // The card and the pane are the target's: the record stays, holding no pane, only for the looks
    // to ask wake again (recoverOne commits again, which finds the card's rekey done) and to have wake
    // hold the old session meanwhile (recoverSwitches). Held by its id from now on, not by the pane
    // the target runs in, so the owner can put the target to sleep there.
    const old = rec.source.session
    const had = rec.slept.hold
    rec.slept = { ...rec.slept, hold: old }
    rec.pane = ''
    delete rec.terminal
    // Before wake is told: a look renewing the pane's hold right now finds the id in the record after
    // its renewal, and lets go of the pane (renewHold, #1181).
    saveMoveRecord(rec)
    if (wake && had !== old) {
      // Not let go of: that hold on the target's pane runs out by itself in ten minutes, and no look
      // renews it (the record names the id from here on).
      const off = await wake.hold(had, old, true).catch((err): WakeCall => ({ ok: false, error: messageOf(err) }))
      if (!off.ok) c.log(`switch ${rec.name}: wake's hold on ${had} not let go of: ${off.error}`)
      await wake.hold(old, old).catch(() => null)
    }
    return { ok: true, unforgotten }
  }
  dropMoveRecord(rec.key)
  return { ok: true }
}

/** How many times a sleeper's move asks wake to forget the old session; a look and a give-up ask once. */
const FORGET_TRIES = 3

/** Why a sleeper's move that is done is kept: wake did not forget the old session (#1129). */
const UNFORGOTTEN = 'switch.wakeUnforgotten'

/** A sleeper's move done but for wake, which did not forget the old session: its record holds no pane. */
const waitsForWake = (rec: MoveRecord): boolean => !!rec.slept && rec.phase === 'committing' && !rec.pane

/** Another pane herdr says runs the move's source session, or null (herdr not answering too). */
async function runsElsewhere(io: WakeHerdr, rec: MoveRecord): Promise<string | null> {
  const snap = await io.snapshot().catch(() => null)
  const p = snap?.panes.find(
    p => p.pane_id !== rec.pane && !!p.agent_session?.value && sameId(p.agent_session.value, rec.source.session),
  )
  return p?.pane_id ?? null
}

/**
 * The move undone: the target's files removed (never one its agent added to), the source started
 * again in the pane when `wakeSource` and the pane shows a shell, wake's hold let go of, the pane's
 * label given back, the record removed. A sleeper (#1129) is never started: with `wakeSource`, what
 * the move typed is taken back, the tab it opened is closed either way (#1181), and it sleeps on as
 * wake keeps it. What it could not do, in words.
 */
async function undo(
  c: SwitchBase,
  wake: BoardWake | null,
  rec: MoveRecord,
  wakeSource: boolean,
): Promise<{ notes: string[]; started: boolean }> {
  const notes = await removeTarget(c, rec)
  let started = false
  // herdr gave the pane's id to another terminal: nothing is typed or renamed there. A sleeper's
  // move with no pane yet has none.
  const mine = rec.pane ? await ownPane(c.io, rec) : null
  // The owner may have resumed the source in another pane meanwhile: it is not started twice.
  const elsewhere = wakeSource && !rec.slept ? await runsElsewhere(c.io, rec) : null
  if (rec.slept) {
    if (mine && (rec.slept.opened || (wakeSource && rec.typedAt !== undefined))) await putBack(c, rec, mine, notes)
  } else if (elsewhere) notes.push(`${rec.name} was not started again: it runs in pane ${elsewhere} already`)
  else if (wakeSource && !mine) notes.push(`${rec.name} was not started again: pane ${rec.pane} is gone`)
  else if (wakeSource) {
    const prompt = await c.io.pane(rec.pane).then(
      p => (p ? atPrompt(c.io, rec.pane) : null),
      () => null,
    )
    const line = lineOf(rec.source)
    if (prompt && line) {
      await c.io.sendKeys(rec.pane, clearKeyFor(prompt.shell, c.platform)).catch(() => {})
      started = await c.io.run(rec.pane, line).then(
        () => true,
        err => {
          notes.push(`${rec.name} was not started again: ${messageOf(err)}`)
          return false
        },
      )
    } else notes.push(`${rec.name} was not started again: pane ${rec.pane} shows no shell prompt`)
  }
  if (mine && !rec.slept?.opened) await c.io.rename(rec.pane, rec.label).catch(() => {})
  // The record goes before wake's hold: a look that renews the hold of a move under way and then
  // finds its record gone lets go of what it renewed (renewHold). Stopped between the two, the hold
  // runs out by itself in ten minutes.
  dropMoveRecord(rec.key)
  if (wake) {
    const r = await wake
      .hold(holdKey(rec), rec.source.session, true)
      .catch((err): WakeCall => ({ ok: false, error: messageOf(err) }))
    if (!r.ok) c.log(`switch ${rec.name}: wake's hold on ${holdKey(rec)} not let go of: ${r.error}`)
  }
  for (const n of notes) c.log(`switch ${rec.name}: ${n}`)
  return { notes, started }
}

/**
 * What a sleeper's move typed or opened taken back, once its target is gone: the tab opened for it
 * closed (its tab with it when it is alone there) while it shows a shell prompt; in its own pane, the
 * line cleared and its wake line typed again, not run, as a sleep leaves it (one the owner exited by
 * hand had none). What could not be, in words.
 */
async function putBack(c: SwitchBase, rec: MoveRecord, mine: HerdrPane, notes: string[]): Promise<void> {
  let prompt = await atPrompt(c.io, rec.pane).catch(() => null)
  const params = { name: rec.name, pane: rec.pane }
  if (rec.slept?.opened) {
    // Nothing typed there yet: opened a moment ago, its shell may still be starting.
    for (let i = 0; !prompt && rec.typedAt === undefined && i < NEW_TAB_LOOKS; i++) {
      await pause(POLL_MS)
      prompt = await atPrompt(c.io, rec.pane).catch(() => null)
    }
    if (!prompt) {
      notes.push(t('switch.undone.tabLeft', params))
      return
    }
    const snap = await c.io.snapshot().catch(() => null)
    const close = snap ? closeOfPane(snap, mine, c.platform) : ['pane', 'close', rec.pane]
    await (close[0] === 'tab' && close[2] ? c.io.closeTab(close[2]) : c.io.closePane(rec.pane)).catch(err =>
      notes.push(t('switch.undone.tabClose', { ...params, why: messageOf(err) })),
    )
    return
  }
  const line = lineOf(rec.source)
  if (rec.source.agent === CLAUDE_AGENT && peekWakeSessions()[rec.pane]?.exited) return
  if (!prompt || !line) {
    notes.push(t('switch.undone.lineLeft', params))
    return
  }
  await c.io.sendKeys(rec.pane, clearKeyFor(prompt.shell, c.platform)).catch(() => {})
  await c.io.sendText(rec.pane, line).catch(() => notes.push(t('switch.undone.lineLeft', params)))
}

/** The target's files hold more than the move wrote: its agent ran there and took turns, the user's. */
const targetUsedOf = (rec: MoveRecord): boolean => {
  const w = rec.written
  return w?.claude ? claudeTargetUsed(w.claude) : w?.agy ? agyTargetUsed(w.agy) : false
}

/** The target's files removed; what stays, in words. */
async function removeTarget(c: SwitchBase, rec: MoveRecord): Promise<string[]> {
  const w = rec.written
  const opened = rec.phase === 'starting' || rec.phase === 'committing'
  if (rec.target.agent === CLAUDE_AGENT) {
    if (w?.claude) {
      const r = removeClaudeSession(w.claude)
      return r.ok ? [] : [r.error]
    }
    // Written, and stopped before the record said so: the file under the id chosen for it, never opened.
    if (rec.target.dir && !opened)
      rmSync(claudeSessionFile(rec.target.dir, rec.cwd, rec.target.session), { force: true })
    return []
  }
  if (!w?.agy?.ok) {
    const id = rec.target.ids?.cascade
    if (!id) return []
    // A write killed before its result was recorded: what it left under the id chosen for it.
    const r = removeAgyWriteLeftovers(c.agyRoot, id)
    if (r.ok) return r.kept ? [r.kept] : []
    // Its database in place, the result not recorded yet: never opened, as the line was not typed.
    if (opened) return [r.error]
    const dbPath = join(c.agyRoot, 'conversations', `${id}.db`)
    dropAgyFiles({ ok: true, id, dbPath, brainDir: join(c.agyRoot, 'brain', id), steps: 0 })
    return []
  }
  if (opened) {
    // Turns taken in it are the user's: never cleaned (a move that sees them keeps itself open).
    if (agyTargetUsed(w.agy))
      return [`agy's conversation ${w.agy.id} holds turns the move did not write, or does not read: kept`]
    // agy may have opened it: agy's own clean removes its database and its summary, then the
    // brain folder it leaves behind goes.
    const r = await cleanAgyConversation(c.agyProgram, w.agy.id)
    if (!r.ok) {
      dropAgyFiles(w.agy)
      return [`agy's own clean of ${w.agy.id} failed (${r.error}): the files the board wrote were removed`]
    }
    const brain = removeAgyBrainAfterClean(c.agyRoot, w.agy)
    return brain.ok ? [] : [brain.error]
  }
  const r = removeAgyConversation(c.agyRoot, w.agy)
  return r.ok ? [] : [r.error]
}

/**
 * Moves cut short (their process gone) finished or undone, from what the pane and the target's
 * files show (core/session-switch.ts recoverMove); `only`: that card's alone. For the web board's
 * look at its start and on its timer, and POST /api/switch/recover: no import, no render. `again`:
 * when a target may still be starting, in how many ms to look again; `settled`: how many were
 * finished or undone. A move kept as it is is logged once, not at every look.
 */
const RECOVER_AGAIN_MS = 30_000

export async function recoverSwitches(
  c: RecoverPorts,
  only?: string,
): Promise<{ lines: string[]; again: number | null; settled: number }> {
  const lines: string[] = []
  let again: number | null = null
  let settled = 0
  for (const rec of listMoveRecords()) {
    if (only !== undefined && rec.key !== only) continue
    if (await moveRuns(rec, c.stampOf)) {
      // A sleeper's move under way: held again, as a wake started meanwhile holds nothing.
      if (renewable(rec)) await renewHold(c, rec, true)
      continue
    }
    // Never taken for a move under way again, whatever runs under its pid later.
    if (rec.ended === undefined) {
      rec.ended = c.now()
      saveMoveRecord(rec)
    }
    let over = false
    try {
      const out = await asMove(rec.pane, () => recoverOne(c, rec))
      lines.push(out.line)
      if (out.told) c.log(out.line)
      if (out.settled) settled++
      over = out.settled
      if (out.again !== null) again = Math.min(again ?? out.again, out.again)
    } catch (err) {
      // herdr not up yet at the board's start, say: looked at again in a while.
      const line = `switch ${rec.name}: the move cut short stays as it is for now: ${messageOf(err)}`
      lines.push(line)
      c.log(line)
      again = Math.min(again ?? RECOVER_AGAIN_MS, RECOVER_AGAIN_MS)
    }
    if (!over) await renewHold(c, rec)
  }
  // What a crash left beside the records goes, and the folder with it once no record is left.
  if (only === undefined) tidyMoveRecords()
  return { lines, again, settled }
}

/**
 * A sleeper's move that goes on or stays (#1129): wake holds its old session again, as a hold runs
 * out after ten minutes and a wake started again holds none; else wake could wake it beside the
 * target. A renewal wake does not answer in time leaves the hold as it is; one refused, the next look
 * asks again. A pane hold whose pane shows another terminal now (herdr gave its id out again) is let
 * go of instead: that pane is not the old session's. `running`: the move's process still runs, and
 * may let go of its hold meanwhile (its `moved`, its undo), so its record is read again on both
 * sides of the renewal.
 */
async function renewHold(c: RecoverPorts, rec: MoveRecord, running = false): Promise<void> {
  const now = rec.slept && c.wake ? readMoveRecord(rec.key) : null
  if (!c.wake || !now?.slept || (running && !renewable(now))) return
  const key = holdKey(now)
  const session = now.source.session
  if (key === now.pane && now.terminal && !(await paneShows(c.io)(now.pane, now.terminal))) {
    await c.wake.hold(key, session, true).catch(() => null)
    return
  }
  await c.wake.hold(key, session, false, true).catch(() => null)
  // Its record gone meanwhile (its undo lets go of the hold once the record is gone), or holding
  // another key: the hold just renewed would hold the target's pane for ten minutes.
  const after = running ? readMoveRecord(rec.key) : now
  if (!after || holdKey(after) !== key) await c.wake.hold(key, session, true).catch(() => null)
}

/**
 * A move under way whose hold a look renews: past its checks (`checked`: the move has no hold of its
 * own yet), not at its end (`committing`: its `moved` may come first), not ended.
 */
const renewable = (rec: MoveRecord): boolean =>
  rec.phase !== 'checked' && rec.phase !== 'committing' && rec.ended === undefined

/** What a look did with one move: its line; settled (finished or undone); told (the line is new). */
interface Looked {
  line: string
  again: number | null
  settled: boolean
  told: boolean
}

/**
 * An idle agy in the pane that herdr names no session for yet (its hook names it at the first
 * prompt): herdr is told the target's, as the move itself does (waitAgyReady), only when agy's
 * command line names it. No evidence (no process, none read, another conversation): not told, the
 * look stays unsure. Whether it was told.
 */
async function toldAgySession(c: RecoverPorts, rec: MoveRecord, now: HerdrPane): Promise<boolean> {
  if (!c.agyOps || rec.target.agent !== AGY_AGENT || now.agent !== AGY_AGENT || now.agent_session?.value) return false
  if (now.agent_status !== 'idle' && now.agent_status !== 'done') return false
  const proc = await c.agyOps.agyProcess(rec.pane).catch(() => null)
  if (!proc?.argv.some(a => sameId(a, rec.target.session))) return false
  await c.agyOps.reportSession(rec.pane, rec.target.session).catch(() => {})
  return true
}

async function recoverOne(c: RecoverPorts, rec: MoveRecord): Promise<Looked> {
  // A commit the card's rekey refuses for good is not tried again behind the owner's back: the
  // source may have been resumed since. It waits for board switch --give-up.
  if (rec.kept?.why === STUCK)
    return { line: withWayOut(keptReason(rec) ?? '', rec), again: null, settled: false, told: false }
  // Nothing but the checks ran, or a sleeper's move has no pane yet: nothing in a pane to look at.
  let now = rec.phase === 'checked' || !rec.pane ? null : await c.io.pane(rec.pane)
  // herdr gave the pane's id to another terminal: the move's pane is gone, whatever runs there now.
  if (now && rec.terminal && now.terminal_id && now.terminal_id !== rec.terminal) now = null
  if (rec.phase === 'starting' && now && (await toldAgySession(c, rec, now))) now = await c.io.pane(rec.pane)
  const pane: PaneNow = {
    gone: !now,
    runs: now?.agent
      ? { agent: now.agent, ...(now.agent_session?.value && { session: now.agent_session.value }) }
      : null,
  }
  // A target whose line was typed and that herdr names no agent for: removed only at a shell prompt.
  if (rec.phase === 'starting' && now && !now.agent) pane.shell = !!(await atPrompt(c.io, rec.pane).catch(() => null))
  const targetUsed = targetUsedOf(rec)
  const readyMs = switchReadyMs()
  const d: Recovery = recoverMove({
    phase: rec.phase,
    source: rec.source,
    target: rec.target,
    pane,
    targetUsed,
    ...(rec.typedAt !== undefined && { typed: { ago: c.now() - rec.typedAt, readyMs } }),
  })
  const params = paramsOf(rec)
  const settled = { again: null, settled: true, told: true }
  switch (d.do) {
    case 'drop': {
      if (c.wake) await c.wake.hold(holdKey(rec), rec.source.session, true).catch(() => null)
      dropMoveRecord(rec.key)
      return { line: t('switch.recover.rolledBack', { ...params, woken: '' }), ...settled }
    }
    case 'rollback': {
      const { notes, started } = await undo(c, c.wake, rec, d.wake)
      const line = t('switch.recover.rolledBack', {
        ...params,
        woken: started ? t('switch.recover.woken', params) : '',
      })
      // Neither started again nor running in the pane: the line that brings it back. A sleeper sleeps
      // on as wake keeps it.
      const runsThere = pane.runs?.agent === rec.source.agent && sameId(pane.runs.session, rec.source.session)
      const resume = lineOf(rec.source)
      const back = rec.slept
        ? t('switch.recover.asleep', params)
        : !started && !runsThere && resume && !(await runsElsewhere(c.io, rec))
          ? t('switch.recover.resume', { ...params, resume })
          : ''
      const out = [line, notes.length ? t('switch.undone', { list: notes.join('; ') }) : '', back].filter(Boolean)
      return { line: out.join('. '), ...settled }
    }
    case 'commit': {
      if (rec.phase !== 'committing') {
        rec.phase = 'committing'
        saveMoveRecord(rec)
      }
      // One ask a look: a wake that does not answer holds the switch turn only so long.
      const waited = waitsForWake(rec)
      const done = await commitAndFinish(c, c.wake, rec, 1)
      if (done.ok && done.unforgotten !== undefined)
        return {
          line: t(UNFORGOTTEN, { ...params, why: done.unforgotten }),
          ...keptFor(c, rec, UNFORGOTTEN, done.unforgotten),
        }
      if (done.ok) return { line: t(waited ? 'switch.recover.forgot' : 'switch.recover.committed', params), ...settled }
      if (done.forGood)
        return {
          line: withWayOut(t(STUCK, { ...params, why: done.error }), rec),
          ...keptFor(c, rec, STUCK, done.error),
        }
      return {
        line: t('switch.err.commit', { ...params, why: done.error }),
        ...keptFor(c, rec, 'switch.err.commit', done.error),
      }
    }
    case 'keep':
      return {
        line: t(d.why, params),
        ...keptFor(c, rec, d.why),
        again: d.why === 'switch.recover.notYet' ? Math.max(1, readyMs - (c.now() - (rec.typedAt ?? c.now()))) : null,
      }
  }
}

/** A move kept as it is: why, in its record, and whether that is new (said once, not at every look). */
function keptFor(c: RecoverPorts, rec: MoveRecord, why: string, detail?: string): Omit<Looked, 'line'> {
  const told = rec.kept?.why !== why || rec.kept.detail !== detail
  if (told) {
    rec.kept = { why, at: c.now(), ...(detail !== undefined && { detail }) }
    saveMoveRecord(rec)
  }
  return { again: null, settled: false, told }
}

/** Why a commit is kept: the card's rekey refused it for good (CommitAnswer.forGood). */
const STUCK = 'switch.err.commitStuck'

/** A stuck move's text with the command that gives it up. */
const withWayOut = (text: string, rec: MoveRecord): string =>
  `${text}. ${t('switch.giveUp.how', { how: giveUpHow(rec) })}`

/** A text of a record a card shows, or a path the board looks at: not empty, at most `most` long, nothing unprintable. */
const fits = (v: unknown, most: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= most && !hasUnprintable(v)

/**
 * A move's record as the board shows it on the card (#1119, core/session-switch.ts movesOnBoard);
 * null for one it cannot be drawn from (written by hand, or by a build of another shape). Its texts
 * are taken as a node's items take them (core/node-items.ts LEN): a key, a name, a folder, a source
 * session and a kept move's reason, none empty, none longer, nothing unprintable; the target's id
 * as the move writes it (a UUID); a time; agents it knows. Such a record costs only its own card.
 * The source session and the key are herdr's as the move found them, not checked for a shape: a
 * card of another setup may have another. The name is cut as a node's is.
 */
export function moveView(rec: MoveRecord): MoveView | null {
  const kept: unknown = rec.kept
  const agents: readonly string[] = SWITCH_AGENTS
  if (
    !fits(rec.key, LEN.key) ||
    typeof rec.name !== 'string' ||
    !rec.name.trim() ||
    !fits(rec.cwd, LEN.path) ||
    typeof rec.at !== 'number' ||
    !Number.isFinite(rec.at) ||
    !agents.includes(rec.source.agent) ||
    !agents.includes(rec.target.agent) ||
    !fits(rec.source.session, LEN.id) ||
    !SESSION_ID.test(rec.target.session) ||
    (kept !== undefined && (typeof kept !== 'object' || kept === null || !fits(rec.kept?.why, LEN.text)))
  )
    return null
  const why = keptReason(rec)
  return {
    key: rec.key,
    name: rec.name.slice(0, LEN.name),
    pane: rec.pane,
    cwd: rec.cwd,
    at: rec.at,
    phase: rec.phase,
    ...(fits(rec.terminal, LEN.id) && { terminal: rec.terminal }),
    source: { agent: rec.source.agent, session: rec.source.session },
    target: { agent: rec.target.agent, session: rec.target.session },
    ...(why !== null && { kept: { why: why.slice(0, LEN.text), how: giveUpHow(rec) } }),
  }
}

/**
 * What the web board's refresh reads of moves (#1119, server/app.ts): their records while there may
 * be one (the look at them saw their folder, the last read found one, or a move began through this
 * board within `windowMs`), else nothing, not even their folder. One card per key, from the first
 * record of it. A file it cannot draw a card from (no record, one moveView refuses or that throws, a
 * second record of a card) is left out, and said once in `log` by its name: its pane stays held while
 * it is there, with no card to say why.
 */
export function createMovesShown(
  windowMs: number,
  list: () => { file: string; rec: MoveRecord | null }[] = moveRecordFiles,
  now: () => number = Date.now,
  log: (line: string) => void = () => {},
): { read(): MoveView[] | null; seen(folder: boolean): void; begins(): void } {
  let seen = false
  let until = 0
  const told = new Set<string>()
  return {
    read() {
      if (!seen && now() >= until) return null
      const files = list()
      seen = files.length > 0
      const views: MoveView[] = []
      const keys = new Set<string>()
      for (const { file, rec } of files) {
        let view: MoveView | null = null
        try {
          view = rec && moveView(rec)
        } catch {}
        if (view && !keys.has(view.key)) {
          keys.add(view.key)
          views.push(view)
          told.delete(file)
        } else if (!told.has(file)) {
          told.add(file)
          log(
            `switch: ${file} in ${switchesDir()} is no move the board can show: no card says why its pane stays held while it is there`,
          )
        }
      }
      // A file that went, or was drawn since, is told of again should it come back wrong.
      const there = new Set(files.map(f => f.file))
      for (const file of told) if (!there.has(file)) told.delete(file)
      return views.length ? views : null
    },
    seen(folder) {
      seen = folder
    },
    begins() {
      until = now() + windowMs
    },
  }
}

/**
 * `board switch --give-up` (POST /api/switch/recover with giveUp): a move cut short that the web
 * board keeps as it is given up. It is found by its record, since the card that moved is on no board
 * while it is kept (`word`: the card's key, either session's id, the pane or the card's name). What a
 * look can still finish or undo, it does; a move whose card went with the target already is
 * finished. What it keeps is left where it is: the card, its threads and the log with the source,
 * the target as a session of its own with its files, wake's hold on the pane let go of, the pane's
 * label given back. The line says where each runs now, the line that starts the source again, and
 * what waits for it in the schedule. Never a move under way, nor one whose card's rekey stopped half
 * way.
 */
/**
 * Whether a pane still shows a move's terminal, for a record found by its pane, as the pane guard
 * reads it (adapters/pane-guard.ts): yes while herdr names that terminal there, names none, or does
 * not answer; no for another terminal or a pane herdr says is gone.
 */
export const paneShows =
  (io: Pick<WakeHerdr, 'pane'>) =>
  async (pane: string, terminal: string): Promise<boolean> => {
    const now = await io.pane(pane).catch(() => undefined)
    // herdr did not answer: the pane guard keeps the pane held then, and so the pane names the move.
    if (now === undefined) return true
    return !!now && (!now.terminal_id || now.terminal_id === terminal)
  }

/**
 * Give-up's refusal of a word that names more than one move: each one's name and the command that
 * gives it up where it works (on a node a master claimed, its @<node>:<key> on the master).
 */
export const whichMove = (word: string, recs: readonly MoveRecord[]): string =>
  t('switch.err.giveUpWhich', { key: word, list: recs.map(r => `${r.name}: ${giveUpHow(r)}`).join('; ') })

export async function giveUpMove(c: RecoverPorts, word: string): Promise<{ ok: boolean; lines: string[] }> {
  const found = await findMoveRecords(word, paneShows(c.io))
  if (found.length > 1) return { ok: false, lines: [whichMove(word, found)] }
  const rec = found[0]
  if (!rec) {
    // A record that does not read names no move to finish or undo: it goes, and its card is free.
    const broken = word.trim()
    if (!moveRecordUnreadable(broken)) return { ok: true, lines: [t('switch.giveUp.none', { key: word })] }
    dropMoveRecord(broken)
    c.log(`switch: the record of a move of ${broken} did not read and was removed`)
    return { ok: true, lines: [t('switch.gaveUp.unreadable', { key: broken })] }
  }
  const key = rec.key
  if (await moveRuns(rec, c.stampOf)) return { ok: false, lines: [t('switch.err.moving', paramsOf(rec))] }
  // The card went with the target already (the move's answer was lost): finished, nothing to give up.
  if (alreadyMoved(key, rec.target.session)) {
    const waited = waitsForWake(rec)
    const done = await commitAndFinish(c, c.wake, rec, 1)
    if (done.ok && done.unforgotten !== undefined) {
      // Wake did not forget the old session, asked once more, or is off: the record goes at the
      // owner's word, and the session is written down where wake reads it at its next look or start
      // (#1172). Its hold stays until then, ten minutes at most. Where it cannot be written, the hold
      // goes, saying plainly that wake still keeps that session, which must not be woken.
      const old = rec.source.session
      let written = true
      try {
        askWakeToForget(old, c.now())
      } catch (err) {
        written = false
        c.log(`switch ${rec.name}: ${old} could not be written down for wake to forget: ${messageOf(err)}`)
        if (c.wake) await c.wake.hold(holdKey(rec), old, true).catch(() => null)
      }
      dropMoveRecord(key)
      const line = t(written ? 'switch.gaveUp.willForget' : 'switch.gaveUp.unforgotten', {
        ...paramsOf(rec),
        session: old,
        why: done.unforgotten,
      })
      c.log(line)
      return { ok: true, lines: [line] }
    }
    if (done.ok)
      return { ok: true, lines: [t(waited ? 'switch.recover.forgot' : 'switch.recover.committed', paramsOf(rec))] }
    return { ok: false, lines: [t('switch.err.commit', { ...paramsOf(rec), why: done.error })] }
  }
  const looked = rec.kept ? { lines: [] } : await recoverSwitches(c, key)
  const left = readMoveRecord(key)
  if (!left) return { ok: true, lines: looked.lines }
  const params = paramsOf(left)
  const card = pendingCardRekey()
  if (card && card.from === key && sameId(card.to, left.target.session))
    return { ok: false, lines: [...looked.lines, t('switch.err.giveUpHalf', params)] }
  if (c.wake) {
    const r = await c.wake
      .hold(holdKey(left), left.source.session, true)
      .catch((err): WakeCall => ({ ok: false, error: messageOf(err) }))
    if (!r.ok) c.log(`switch ${left.name}: wake did not let go of ${holdKey(left)}: ${r.error}`)
  }
  const own = left.pane ? await ownPane(c.io, left) : null
  // A sleeper's 💤 label is not put over the target that runs in its pane.
  if (own) await c.io.rename(left.pane, left.slept && own.agent ? null : left.label).catch(() => {})
  dropMoveRecord(key)
  // Where each side runs now, as herdr shows it; an agy herdr names no session for, in the move's
  // own pane, is the target typed there.
  const panes = (await c.io.snapshot().catch(() => null))?.panes ?? []
  const runsIn = (s: MoveSide): string | null =>
    panes.find(p => !!p.agent_session?.value && sameId(p.agent_session.value, s.session))?.pane_id ?? null
  const source = `${targetName(left.source)} ${left.source.session}`
  const sourceAt = runsIn(left.source)
  const targetAt =
    runsIn(left.target) ?? (own?.agent === left.target.agent && !own.agent_session?.value ? left.pane : null)
  const resume = lineOf(left.source)
  const waiting = listEntries().filter(e => sameId(e.key, key)).length
  const line = [
    t('switch.gaveUp', { ...params, source, log: left.log }),
    sourceAt
      ? t('switch.gaveUp.sourceIn', { source, pane: sourceAt })
      : resume
        ? t('switch.gaveUp.sourceOff', { source, resume })
        : t('switch.gaveUp.sourceGone', { source }),
    targetAt
      ? t('switch.gaveUp.targetIn', { ...params, session: left.target.session, pane: targetAt })
      : t('switch.gaveUp.targetOff', { ...params, session: left.target.session }),
    waiting ? t('switch.gaveUp.waiting', { ...params, count: waiting, minutes: c.waitMin ?? 240 }) : '',
    !c.wake
      ? ''
      : left.slept && left.slept.hold !== left.pane
        ? t('switch.gaveUp.wakeSession', { session: left.source.session })
        : t('switch.gaveUp.wake', params),
  ]
    .filter(Boolean)
    .join('. ')
  c.log(line)
  return { ok: true, lines: [...looked.lines, line] }
}

/**
 * The move as the web board's card store takes it, from its record. One begun before an update of the
 * board has no `want` in it: a full Claude name its line had is what was asked for.
 */
const commitOf = (rec: MoveRecord, at: number): SwitchCommit => {
  const { agent, model, want } = rec.target
  const modelWant = want ?? (agent === CLAUDE_AGENT && pinnedClaudeModel(model) ? model : undefined)
  return {
    from: rec.key,
    to: rec.target.session,
    source: sideOf(rec.source),
    target: { ...sideOf(rec.target), ...(modelWant && { modelWant }) },
    at,
    log: rec.log,
  }
}

/** The card under `to` now, its chain naming `from`, and nothing under `from`: the move went through. */
const alreadyMoved = (from: string, to: string): boolean =>
  !readCard(from) && !!chainOf(readCard(to))?.some(l => sameId(l.session, from))

/**
 * POST /api/switch/commit: the card follows the move that the record of `from` names, once its
 * target runs (phase committing), as the record says it, never as the asker does. Asked again after
 * it went through, ok.
 */
export function commitRecorded(ctx: CardRekeyCtx, from: string, to: string, now: number): CommitAnswer {
  const rec = readMoveRecord(from)
  if (rec && rec.phase === 'committing' && sameId(rec.target.session, to)) return commitSwitch(ctx, commitOf(rec, now))
  if (alreadyMoved(from, to)) return { ok: true }
  return { ok: false, error: `no move of ${from} to ${to} is ready for its card` }
}

/**
 * What this board's schedule holds for a session another device moved to the other agent (#1117,
 * a master's reminders and sends for its node's session): taken to the new key. How many moved.
 */
export function scheduleFollows(from: string, to: string): number {
  const map = (k: string): string => (k === from ? to : k)
  let n = 0
  for (const e of listEntries())
    if (mapSessionEntry(e, map).changed) {
      n++
      updateEntry(e.id, cur => {
        const r = mapSessionEntry(cur, map)
        return r.changed ? r.entry : undefined
      })
    }
  for (const w of listWatches())
    if (mapSessionEntry(w, map).changed) {
      n++
      updateWatch(w.id, cur => {
        const r = mapSessionEntry(cur, map)
        return r.changed ? r.entry : undefined
      })
    }
  return n
}

/**
 * The master of this board when it is a node a master has claimed (#1117): a move of its sessions
 * runs only through that master's door. Null on a board that is no node, or one no master claimed.
 * A masters.json that cannot be read counts as claimed, as the door counts it.
 */
export function switchMaster(cfg: { node?: unknown }): string | null {
  if (!nodeConfig(cfg.node)) return null
  try {
    return createNodeStore().list()[0]?.name ?? null
  } catch {
    return '?'
  }
}

/**
 * The owner's answer to a session's thread question or decision (#1117): typed in by `tell`, or,
 * while the session is being moved to the other agent, kept in the schedule, which sends it once
 * the move ended to the session the card ends up with, as board send's message waits. `tell`'s
 * `moving`: a node said the same of its session.
 */
export async function tellAfterMove(
  key: string,
  text: string,
  tell: () => Promise<{ ok: true } | { ok: false; error: string; moving?: boolean; closed?: true }>,
  /** false: the caller queues the line itself, under its own sender (#1402). */
  keep = true,
): Promise<{ ok: true } | { ok: false; error: string; closed?: true }> {
  const queue = (): { ok: true } | { ok: false; error: string } => {
    if (!keep) return { ok: false, error: 'moving' }
    addEntry({ key, text, next: Date.now() })
    return { ok: true }
  }
  if (switchUnderWay(key)) return queue()
  const r = await tell()
  if (r.ok) return r
  return r.moving ? queue() : { ok: false, error: r.error, ...(r.closed && { closed: true }) }
}

/** The board's own wake, when that is what `w` is (services/deps.ts Deps.wake); null otherwise. */
export const boardWakeOf = (w: unknown): BoardWake | null => (isBoardWake(w) ? w : null)

/**
 * The card follows a moved session, in the web board's process (POST /api/switch/commit): the card
 * names the log, then everything under the old key moves to the new one (services/card-rekey.ts).
 * Asked again after it went through (a command stopped after the board answered), it answers ok.
 */
export function commitSwitch(ctx: CardRekeyCtx, m: SwitchCommit): CommitAnswer {
  if (alreadyMoved(m.from, m.to)) return { ok: true }
  try {
    sessionLogDir(m.log)
  } catch (err) {
    return { ok: false, error: messageOf(err) }
  }
  updateCard(m.from, c => (c && c.sessionLog !== m.log ? { ...c, sessionLog: m.log } : undefined))
  const r = rekeyCard(ctx, { from: m.from, to: m.to, source: m.source, target: m.target, at: m.at })
  if (r.ok) return { ok: true }
  // The new key holds something of its own: refused at every try, until that changes or the move is
  // given up. Refused half way, the card's rekey keeps its own marker and tries again itself.
  if (r.why === 'refused' && !r.moved.length && r.holders?.length)
    return { ok: false, error: `${r.error} (${r.holders.join(', ')})`, forGood: true }
  return { ok: false, error: r.error }
}

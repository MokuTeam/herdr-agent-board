import { blocked, scope, unavailable } from '../core/agent-policy.ts'
// Runs the schedule (schedule-store.ts) in the board's process: when an entry is due, its text goes
// into the session's prompt as "[board reminder] <text>", waking the session first when
// herdr-wake put it to sleep. On time by default: a working session gets it queued into its turn.
// A session that waits on a dialog or has the user's unsent text in its input box (and, for an
// `idle` entry, one that works) gets it once it is free, tried on every tick, up to
// `scheduleWaitMin` minutes of trying; then the run is logged as missed. A one-off entry goes
// after its run; a cron one moves to its next time.
//
// Plain one-off reminders due for one session in the same minute, with the same `idle`, go as one
// prompt, a line each with its own tag (#306): one turn of the session for all of them. Each is
// claimed, held, sent and logged as it would be alone; a cron entry, a restart, a sleep, a call's
// results and a retry-safe report always go on their own.
//
// Runs that came due while the board was off: a one-off is sent once, saying how late it is; the
// missed runs of a cron entry go as one, saying how many. Time the board was off does not count
// against the wait. An entry is claimed in its file before it is sent, so a second board (a
// restart that overlaps, a test copy) never sends the same run twice.
//
// A restart (kind 'restart') waits until the session is free (no turn, no dialog, no draft, no
// background command), has herdr-wake put it to sleep (/exit) and wake it again (resumed in its
// pane: the same conversation, MCP servers, settings, hooks and skills loaded anew), then types
// "[board reminder; restarted ...] <its note>". How far it got is kept in the entry (step), so a
// board that restarts meanwhile goes on from there. When herdr-wake refuses or fails a few times,
// or background tasks hold the session too long, the session gets "[board reminder] restart did
// not happen: <why>" instead, once it is free. The wake goes through the board's profile guard
// (actions.ts checkWake): one the board would refuse is refused before the session is put to
// sleep. A wake refused after the sleep (the pane's evidence changed, or herdr failed) leaves the
// session asleep, the safe outcome, never resumed in another account; it is tried again and
// reported after RESTART_TRIES (3) tries.
//
// A sleep (kind 'sleep', `board sleep --when-free`) waits as a restart does until the session is
// free, then has herdr-wake put it to sleep, and that is all: no wake, no note. It waits as long as
// a reminder does (`scheduleWaitMin`); herdr-wake refusing is tried RESTART_TRIES times, then the
// log says it did not happen. Asleep by other means meanwhile (the reaper, the user), it is done.
// One with `moveTo` (`board move --when-free`, #250) then moves the session to that profile.
//
// A run for a sleeping session waits for wake while wake is slow to answer (it may be waking that
// session), or while the board's own wake of one from wake's session file cannot reach herdr
// (#119, safeguard 14): tried again on every tick, without counting the wait and without counting
// the session as gone, so no reminder is missed and no cron entry dropped for it; once wake answers,
// or the session is awake, it goes as usual.
//
// An entry that carries `noWake` (a thread's event, services/work-threads.ts) never wakes a
// sleeping session: it waits, without counting the wait, and goes once the session is awake. Only
// such entries take that branch; every other one goes down the code above.
//
// A session that does not take what is due for it (#1389, core/stuck.ts): each try it does not take
// writes since when and why into the entry, and a tick tells whoever sent what waits, and the session
// picked in Settings, once a stretch (services/stuck-sessions.ts): at once when its wake failed or
// ended at a dialog, else after STUCK_MS of tries. One at work, one asleep that nothing is to wake and
// one on a device that is away are not stuck. An entry given up meanwhile is said too, in place of a line
// that still waits for its reader.
//
// Watches (#486, `board wait --probe`): while config.json's `watches` is on, each tick also runs the
// probes that are due (services/watches.ts), without asking herdr unless one is; off, no watch is
// looked at. A probe that fires turns its watch into a plain reminder, sent as above.
//
// It also closes the panes of sessions put in the archive once their time to come back from the
// page's toast is over (archive.ts closeDue): a board that restarts meanwhile does it on start.

import { type FSWatcher, mkdirSync, watch } from 'node:fs'
import { beginReport, deferReport, followReport, settleReport, verifyReport } from '../adapters/call-receipts.ts'
import { readCard } from '../adapters/cards.ts'
import { codexRunIn, type HerdrSnapshot, herdr } from '../adapters/herdr.ts'
import { incomingUploads } from '../adapters/incoming.ts'
import { dayPredecessors } from '../adapters/mokupilot-day.ts'
import { nameForCwd, nameScript } from '../adapters/name-for-cwd.ts'
import { knobMs } from '../adapters/pacing.ts'
import { archiveDir, scheduleDir } from '../adapters/paths.ts'
import {
  addEntry,
  getEntry,
  listEntries,
  listWatches,
  logRun,
  removeEntry,
  updateEntry,
} from '../adapters/schedule-store.ts'
import { serviceAnswer } from '../adapters/service-answers.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { appendSendFiles, messageEntry, sendBlocked, targetsOf, waitsUntilFree } from '../core/agent-send.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { busyForIdle } from '../core/board.ts'
import { CODEX_AGENT, isCodexItem, isCodexSession, sameCodexRun } from '../core/codex.ts'
import { CODEX_UPDATE_DIALOG } from '../core/dialogs/codex-input.ts'
import { itemProfile } from '../core/item-profile.ts'
import { assignment, routeAction } from '../core/lane-master.ts'
import { t } from '../core/lang.ts'
import { lostAccessLine } from '../core/lost-access.ts'
import { rekeyMovedEntry } from '../core/move-device.ts'
import { matchNodeKey, nodeConfig, nodeKey, parseNodeKey } from '../core/nodes.ts'
import { callTitle } from '../core/notices.ts'
import { profileLabel, sessionProfile } from '../core/profiles.ts'
import { inQuietWindow, quietWindowOf } from '../core/quiet-window.ts'
import {
  CODEX_DELIVERY_UNKNOWN,
  cleanText,
  DAY_AWAY_WHY,
  HELD_PROMPT_MS,
  LIMIT_WHY,
  NODE_OFFLINE_WHY,
  promptOf,
  type ScheduleEntry,
  type SessionRef,
  targetOf,
} from '../core/schedule-rules.ts'
import {
  dayOn,
  endsStretch,
  NO_STRETCH,
  STUCK_MS,
  sayable,
  stretchFields,
  toldWhenLost,
  withLimit,
  withoutStretch,
} from '../core/stuck.ts'
import { TURN_RESUME_KIND } from '../core/turn-resume.ts'
import type { Item } from '../core/types.ts'
import { wakeConfig } from '../core/wake/config.ts'
import { wakeOffByKey } from '../core/wake/mode.ts'
import { watchesConfig } from '../core/watches.ts'
import { nextRun, scheduleZone } from '../core/when.ts'
import { span } from '../core/when-format.ts'
import { NOTIFY_BY, threadsConfig } from '../core/work-threads.ts'
import { workdeskConfig } from '../core/workdesk.ts'
import { markPutToSleep } from '../entrypoints/thread-turn-hook.ts'
import {
  type ActionResult,
  type ContinuationHold,
  checkWake,
  continuationHeld,
  readyToSleep,
  send,
  sleepSession,
  wake,
} from './actions.ts'
import { closeDue, listArchive } from './archive.ts'
import { collect } from './board.ts'
import { veiledContinuation, veiledEntry } from './closed-veil.ts'
import { type CodexTyped, codexTookIn, codexTyped } from './codex-delivery.ts'
import { defaultDue, recordDefault } from './decisions.ts'
import type { Deps } from './deps.ts'
import { locallyRemoved } from './lane-master.ts'
import { moveAsleep, moveTarget } from './move.ts'
import type { Link } from './nodes/link.ts'
import {
  confirmPermits,
  confirmSent,
  confirmStands,
  isConfirm,
  lostAnswer,
  maybeTyped,
  noteTried,
  settleConfirms,
} from './service-answers.ts'
import { endStretch, type Picked, sentBy, tellGivenUp, tellStuck } from './stuck-sessions.ts'
import { awayRefusal } from './switch-held.ts'
import {
  CONTINUATION_KIND,
  CONTINUATION_NOTICE,
  CONTINUATION_TIMEOUT_MS,
  type ContinuationAgent,
  continuationAgent,
  continuationNoticeReady,
  continuationPrompt,
  continuationReady,
  recoverContinuations,
  retireContinuation,
  settleContinuation,
} from './thread-continuation.ts'
import { currentWakeMode } from './wake/mode.ts'
import { watchPass } from './watches.ts'
import { CARRIED_BY, lineMissed, recordOwnerPostFailure } from './work-threads.ts'
import { type Verifier, verdictMissed } from './work-verify.ts'
import { passScopedWorkdeskReminders } from './workdesk-node-reminders.ts'
import {
  deliverScheduledWorkdeskReminder,
  deliverWokenWorkdeskReminder,
  workdeskSleeperReminders,
  workdeskSleeperTarget,
} from './workdesk-worker-reminders.ts'

// A run on its way (waking a session takes up to three minutes) holds its claim this long.
const CLAIM_MS = 5 * 60_000
// How long a delivery to Codex or agy is looked for in the journal (#1151, #1725). A session at
// work may still have it in its queue: that one is looked for as long as an entry is tried (scheduleWaitMin).
const CODEX_SETTLE_MS = 10 * 60_000
// Sessions woken at once, so a board back after a night does not start every sleeper together.
const MAX_WAKING = 2
// A cron entry whose session is gone for this many runs in a row is dropped: it would wait and
// miss forever.
const GONE_RUNS = 3
// A restart herdr-wake refused or failed (to put the session to sleep, or to wake it) is tried
// again two ticks later (30 s), RESTART_TRIES times in all; background tasks hold one for
// TASKS_WAIT_MS at most. A woken session gets its note `restartSettleSec` (8) later, so the MCP
// servers it starts have a moment to connect before its turn.
const RESTART_TRIES = 3
const TASKS_WAIT_MS = 10 * 60_000

const positive = (v: unknown, fallback: number): number => (Number(v) > 0 ? Number(v) : fallback)
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A known agy reset lets delivery try again. The card keeps its warning until a turn succeeds. */
function deliveryBlock(item: Item | undefined, now: number) {
  const access = item?.lostAccess
  if (access?.source === 'agy-quota' && access.resetsAt !== null && access.resetsAt <= now) return
  return access
}

/**
 * A wake refused in a way the run waits for (safeguard 14): wake slow to answer, or the board's own
 * wake of a sleeper from wake's session file that could not reach herdr.
 */
const waitsForWake = (item: Item, r: ActionResult): boolean =>
  !r.ok && (r.wakeBusy === true || (item.fromFile === true && r.herdrDown === true))

/** A number an entry keeps (the scheduler's own fields), else undefined. */
const numberOf = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

/** What a wait that is not behind unsent text (#1327) says of it: nothing, whatever an earlier one said. */
const NOT_BEHIND_DRAFT = { draftId: undefined, draftSince: undefined, held: undefined, told: undefined }

/** What a try says of a session that did not take it (#1389): `why` in place of the wait's own, `atOnce` for a failed wake. */
type StuckAs = { why?: string; atOnce?: boolean }

/** A plain one-off reminder, which goes in one prompt with others due beside it (#306). */
const joins = (e: ScheduleEntry): boolean =>
  !e.laneRoute && !e.kind && !e.cron && !e.receipt && !e.attachments?.length && e.decision === undefined
/** What only the session it is for can take, so it does not follow a MokuPilot day to its next conversation (#1498). */
const OWN_KINDS: ReadonlySet<unknown> = new Set(['restart', 'sleep', 'verify', TURN_RESUME_KIND, CONTINUATION_KIND])
const followsDay = (e: ScheduleEntry): boolean =>
  !e.laneRoute && !OWN_KINDS.has(e.kind) && !e.codexRun && !e.terminal && e.decision === undefined

/**
 * Whether something older that waited while the MokuPilot day `item` was away (#1498) still has to go before
 * `e`; not what waits for the day to be free. `going`: what goes now, with `e` behind it.
 */
const olderHeld = (e: ScheduleEntry, item: Item | undefined, ready: ScheduleEntry[], going: ScheduleEntry[] = []) =>
  !!item?.day &&
  ready.some(
    h =>
      h.why === DAY_AWAY_WHY &&
      h.key === e.key &&
      isBefore(h, e) &&
      !going.includes(h) &&
      (!h.idle || !!e.idle || !busyForIdle(item)),
  )
/** The order entries of one session go in: by when they are due, then by when they were made. */
const isBefore = (a: ScheduleEntry, b: ScheduleEntry): boolean =>
  a.next < b.next || (a.next === b.next && (a.created ?? 0) < (b.created ?? 0))
// The texts of a joined prompt, at most: herdr gets the prompt as one argument, and Windows refuses
// a long one. What is left over goes on the next tick, as the next prompt.
const JOINED_MAX = 8000

/** How a device stands for remote delivery (#695). */
export type RemoteDeviceState = 'online' | 'offline' | 'revoked' | 'forgotten'

/** How a delivery to another device's session went (RemoteDelivery). */
export type RemoteSent =
  | { ok: true }
  | {
      ok: false
      error: string
      gone?: boolean
      asleep?: boolean
      /** With `asleep`: a MokuPilot day there that does not run now (#1498). */
      dayAway?: true
      busy?: boolean
      dialog?: boolean
      draft?: boolean
      /** With `busy`: Claude waits there for its usage limit to reset. */
      limit?: true
      /** With `draft`: which unsent text the node's input box holds (#1327), as the node's own wait would say. */
      draftId?: string
      offline?: boolean
      end?: boolean
      deliveryUnknown?: true
      /** Typed into its input box there, its Enter not confirmed (#1327); it is not typed again. */
      unsent?: true
      /** The node woke it for this and it did not come back, or a dialog is all there is of it (#1389). */
      wakeFailed?: true
      wakeRefused?: true
      /** What it was to answer is not open there any more (#1402): nothing typed. */
      closed?: true
      beforeSend?: true
      code?: 'file'
      /** Why the node holds a continuation (#1397, continuationHeld), busy too. An older node says only that. */
      held?: ContinuationHold
      /** Another Codex is in the pane there of the one it was for (`codexRun`, #1342). */
      replaced?: true
      /** Being moved to the other agent there (#1117); busy too, so it waits as for a session at work. */
      moving?: boolean
    }

/**
 * Delivery to a session of another device (#501, docs/design/nodes 10 item 5): a reminder the
 * master holds for a node's card goes to that node as the page's message does
 * (server/routes/node-proxy.ts), and the node's board types it into its own herdr.
 */
export interface RemoteDelivery {
  deviceState?(device: string): RemoteDeviceState
  archived?(device: string, key: string): boolean
  agyReceipt?(key: string, digest: string, window?: CodexTyped): Promise<boolean | undefined>
  /**
   * Whether the node's Codex took in what was typed then (#1151); undefined while the node cannot be asked,
   * false also from an older node, which has no answer to that.
   */
  codexReceipt?(key: string, typed: CodexTyped): Promise<boolean | undefined>
  /**
   * The session id the Codex `run` got in that pane of its node (#1407); false when another Codex has the pane,
   * undefined when it has none yet or the node does not say, an older one among them.
   */
  codexNow?(key: string, run: string): Promise<string | false | undefined>
  send(
    key: string,
    text: string,
    o: {
      lane?: true
      requestId: string
      attachments?: string[]
      idle: boolean
      noWake: boolean
      draft?: boolean
      /** Not the user's own message: held while Claude waits there for its usage limit. */
      holdAtLimit?: boolean
      verifyDelivery?: boolean
      continuationBudgetMs?: number
      continuationAgent?: ContinuationAgent
      codexRun?: string
      /** The questions an owner service's answer is for (#1402): the node types it only while its card shows one. */
      asked?: string[]
    },
  ): Promise<RemoteSent>
}

/**
 * Start sending due entries. `deps.cfg` is the live config: scheduleTickSec (15), scheduleWaitMin
 * (240), restartSettleSec (8). `onChange` is called after each run, so the board redraws.
 * `remote`: the delivery to another device's session while config.json has `nodes`, else null;
 * asked only for an entry whose key has a device's prefix (core/nodes.ts parseNodeKey), which
 * exists only with `nodes`. Every other entry goes as it went before.
 */
export function startScheduler({
  deps,
  onChange = () => {},
  remote,
  remoteItems,
  verify,
  workdeskNodeLink,
}: {
  deps: Deps
  onChange?: () => void
  remote?: () => RemoteDelivery | null
  /** Other devices' items from the aggregate while `nodes` is on (#675), only handed to the verifier. */
  remoteItems?: () => readonly Item[]
  /** Verified done (#492, services/work-verify.ts): its sweep on every tick, its `verify` entries. */
  verify?: Verifier
  workdeskNodeLink?: (device: string) => Pick<Link, 'fetch'> | null
}): {
  stop(): void
  /** Pause scheduled ticks during a master handover (#697). */
  pause(): void
  /** Resume scheduled ticks after a paused/rolled-back handover (#697). */
  resume(): void
  /** A device's link or revocation state changed: try its held entries at once (#695). */
  wakeDevice(device: string): void
  /** `nodes` config changed: try held entries for all held devices at once (#695). */
  wakeDevices(): void
} {
  const { cfg, log } = deps
  const withRemote = (local: Item[]): Item[] => {
    const extra = remoteItems?.()
    return extra?.length ? [...local, ...extra] : local
  }
  // Five minutes at most: setTimeout takes no more than 24 days, and a larger value runs at once.
  const tickMs = (): number => Math.min(300, Math.max(0.1, positive(cfg.scheduleTickSec, 15))) * 1000
  const patience = (): number => positive(cfg.scheduleWaitMin, 240) * 60_000
  const settleMs = (): number => Math.min(60, Number(cfg.restartSettleSec ?? 8) || 0) * 1000
  /** The sessions of the last tick, other devices' among them: who is to hear of an entry given up (#1389). */
  let onBoard: readonly Item[] = []
  /** The conversations seen as a MokuPilot day: one that is gone may go on in another (followDay). */
  const days = new Set<string>()
  const flying = new Set<string>() // sessions with a run on its way: one at a time per session
  // Only work already due at a refusal waits for a manual wake. A new message, or a new
  // scheduler after an update, gets another try. The Wake button bypasses the scheduler.
  const refusedThrough = new Map<string, number>()
  const looking = new Set<string>() // entries whose delivery to Codex or agy is being looked for (#1151, #1725)
  // Runs that went out but whose entry could not be updated (its lock was taken): the next
  // tick finishes the entry instead of sending it again.
  const delivered = new Map<string, number>() // id -> next
  const heldDevices = new Set<string>()
  const wokenDevices = new Set<string>()
  let waking = 0
  let quietNote = '' // what the log last said about the quiet window
  let timer: ReturnType<typeof setTimeout> | undefined
  let ticking = false
  let scopedWorkdesk: Promise<void> | undefined
  let stopped = false
  let paused = false
  // Watches (#486, services/watches.ts): their probes, only while config.json's `watches` is on.
  const watches = watchPass({ deps, patience, onChange })

  function workdeskDue(entry: ScheduleEntry): boolean {
    if (entry.workdeskTaskId === undefined) return true
    const watch = workdeskConfig(cfg.workdesk)
    return !!watch && !!threadsConfig(cfg.threads) && (!watch.onlyTaskId || watch.onlyTaskId === entry.workdeskTaskId)
  }

  async function tick(): Promise<void> {
    if (ticking || stopped || paused) return
    ticking = true
    try {
      if (workdeskNodeLink && cfg.workdesk && cfg.nodes && !scopedWorkdesk) {
        scopedWorkdesk = passScopedWorkdeskReminders(deps, workdeskNodeLink, () => !stopped && !paused)
          .catch(err => log(`Workdesk node reminder: ${messageOf(err)}`))
          .finally(() => {
            scopedWorkdesk = undefined
          })
      }
      const archived = await closeDue(deps, { log }).catch((err: unknown) => {
        log(`archive: ${messageOf(err)}`)
        return null
      })
      if (archived?.closed || archived?.kept) onChange()
      if (watchesConfig(cfg.watches)) void watches.pass()
      // Held dones get their verifiers, failed launches go to the owner (#492): only while threads.verify is set.
      if (verify && threadsConfig(cfg.threads)?.verify)
        await verify
          .sweep(async () => withRemote(await collect(deps)))
          .catch((err: unknown) => log(`verify: ${messageOf(err)}`))
      try {
        settleConfirms(key => flying.has(key))
      } catch (err) {
        log(`confirmations: ${messageOf(err)}`)
      }
      const now = Date.now()
      const woken = new Set(wokenDevices)
      wokenDevices.clear()
      const all = listEntries()
      if (threadsConfig(cfg.threads) && !nodeConfig(cfg.node)) {
        try {
          const via = remoteItems ? remote?.() : null
          const byKey = via && remoteItems ? new Map(remoteItems().map(item => [item.key, item])) : null
          recoverContinuations(
            deps,
            all,
            now,
            via && byKey
              ? (key, agent) => {
                  const at = parseNodeKey(key)
                  const item = byKey.get(key)
                  return !!(
                    at &&
                    item?.agent &&
                    item.session &&
                    via.deviceState?.(at.device) === 'online' &&
                    (item.agent !== agent || item.session !== at.key)
                  )
                }
              : undefined,
            via?.agyReceipt,
          )
        } catch (err) {
          log(`thread continuation recovery: ${messageOf(err)}`)
        }
      }
      heldDevices.clear()
      for (const e of all) {
        if (e.why !== NODE_OFFLINE_WHY) continue
        const at = parseNodeKey(e.key)
        if (at) heldDevices.add(at.device)
      }
      const unseen = all.filter(e => e.why === CODEX_DELIVERY_UNKNOWN && !onItsWay(e, now))
      // Also one whose result nobody wrote (its board ended): it may have gone in.
      for (const e of unseen) typedAgain(e, typedOf(e), unseen)
      let board: Promise<Item[]> | undefined
      const boardNow = (): Promise<Item[]> => (board ??= collect(deps).then(withRemote))
      for (const e of unseen) lookAgain(e, boardNow)
      // A run that waits for its session is tried again once a tick, not on every file change; a
      // restart herdr-wake refused, not before its retry time.
      const tried = (e: ScheduleEntry): boolean => typeof e.tried === 'number' && e.tried > now - tickMs() * 0.9
      const later = (e: ScheduleEntry): boolean => typeof e.retryAt === 'number' && e.retryAt > now
      const remoteWoke = (e: ScheduleEntry): boolean => {
        if (e.why !== NODE_OFFLINE_WHY) return false
        const at = parseNodeKey(e.key)
        return !!at && woken.has(at.device)
      }
      // Due: what may go now. One tried a moment ago still goes along with another due beside it.
      const ready = all.filter(
        e =>
          e.next <= now &&
          !later(e) &&
          workdeskDue(e) &&
          (e.why !== CODEX_DELIVERY_UNKNOWN || delivered.get(e.id) === e.next),
      )
      const due = ready.filter(e => !flying.has(e.key) && (!tried(e) || remoteWoke(e)))
      // The session can take other messages while an attachment is unavailable. Retry
      // those entries last, least recently tried first, so a second file gets its turn too.
      if (due.some(e => e.why === 'attachment')) {
        const priority = (e: ScheduleEntry) => (e.why === 'attachment' ? (numberOf(e.tried) ?? 1) : 0)
        due.sort((a, b) => priority(a) - priority(b))
      }
      const workdeskReminders = workdeskSleeperReminders(deps)
      if (!due.length && !workdeskReminders.length) return
      // The quiet window (core/quiet-window.ts): due runs wait for its end, not counted as waiting,
      // so nothing wakes or prompts a session by itself meanwhile.
      const quiet = quietWindowOf(cfg.quietWindow)
      if (quiet && 'error' in quiet) {
        if (quietNote !== quiet.error) log(`schedule: quietWindow ignored: ${quiet.error}`)
        quietNote = quiet.error
      } else if (quiet && inQuietWindow(quiet.window, now)) {
        const { start, end, timeZone } = quiet.window
        if (quietNote !== 'held') log(`schedule: quiet window ${start}-${end} ${timeZone}: due runs held until it ends`)
        quietNote = 'held'
        return
      } else quietNote = ''
      // Keep remote deliveries for the same session strictly FIFO when an earlier entry waits on dialog/draft/busy.
      const headBlocked = (e: ScheduleEntry): boolean =>
        ready.some(
          earlier =>
            earlier.key === e.key &&
            isBefore(earlier, e) &&
            earlier.why !== 'asleep' &&
            earlier.why !== 'attachment' &&
            (!earlier.idle || !!e.idle),
        )
      // Fresh: whether a session sleeps or works decides what happens now.
      let native: HerdrSnapshot | undefined
      const items = await collect(
        deps,
        workdeskReminders.length
          ? {
              observed: snapshot => {
                native = snapshot
              },
            }
          : {},
      )
      if (native && !paused && !stopped) {
        for (const pending of workdeskReminders) {
          if (flying.has(pending.master)) continue
          const target = workdeskSleeperTarget(deps, pending, native, items)
          if (target && waking >= MAX_WAKING) continue
          flying.add(pending.master)
          const run = target
            ? wakeForReminder(target, true).then(async result => {
                if (result.ok && !stopped && !paused) await deliverWokenWorkdeskReminder(deps, pending)
                if (!result.ok) log(result.error)
              })
            : deliverScheduledWorkdeskReminder(deps, pending, native, items)
          void run
            .catch(err => log(`Workdesk worker reminder ${pending.id}: ${messageOf(err)}`))
            .finally(() => {
              flying.delete(pending.master)
              if (target) onChange()
            })
        }
      }
      onBoard = withRemote(items)
      // They go on the next tick, in their order with what is there for that conversation already.
      if (!paused && !stopped && followDay(all)) {
        onChange()
        return
      }
      // Sessions that do not take what is due (#1389), said before the next try of each.
      if (!paused && !stopped && all.some(e => e.stuckSince !== undefined || e.about !== undefined)) {
        const said = tellStuck({
          items: onBoard,
          ...picked(),
          limit: stuckMs(),
          patience: patience(),
          held: e => !workdeskDue(e),
          now: Date.now(),
          log,
        })
        if (said) onChange()
      }
      const set = deps.profiles()
      // A session's profile: as its item on the board says, else (gone from the board) its card.
      const profileOf = (key: string): Pick<Item, 'profile' | 'profileFolder'> =>
        items.find(i => i.key === key) ?? sessionProfile(readCard(key), set.list)
      const profileIdOf = (key: string): string | undefined => itemProfile(profileOf(key), set.list)?.id
      let changed = false
      const dispatchRemote = (entry: ScheduleEntry, via: RemoteDelivery, device: string): void => {
        if (flying.has(entry.key)) return
        const remoteItem = remoteItems?.().find(i => i.key === entry.key)
        if ((!entry.kind || entry.kind === 'telegram') && !entry.receipt) {
          const devState = via.deviceState?.(device)
          if (devState === 'revoked' || devState === 'forgotten') {
            if (claim(entry.id, now)) {
              endRemote(entry, now, devState === 'revoked' ? 'node-revoked' : 'node-forgotten')
              changed = true
            }
            return
          }
          if (devState === 'offline') {
            if (holdNode(entry, now)) changed = true
            heldDevices.add(device)
            return
          }
          if (devState === 'online' && remoteItem?.dayAway) {
            holdForDay(entry, now)
            return
          }
        }
        if (headBlocked(entry) || olderHeld(entry, remoteItem, ready)) return
        // Keep FIFO: a new message gives the oldest held one a fresh attempt.
        const refused = refusedThrough.get(entry.key)
        if (
          refused !== undefined &&
          remoteItem?.sleeping &&
          !ready.some(e => e.key === entry.key && !e.noWake && Math.max(e.next, e.created ?? 0) > refused)
        ) {
          updateEntry(entry.id, e => ({ ...e, tried: now }))
          return
        }
        if (remoteItem && !remoteItem.sleeping) refusedThrough.delete(entry.key)
        flying.add(entry.key)
        let settled = false
        viaNode(entry, via, device, !!remoteItem && isCodexItem(remoteItem) && !remoteItem.day, remoteItem)
          .then(done => {
            settled = done
          })
          .catch(err => log(`schedule ${entry.id}: ${messageOf(err)}`))
          .finally(() => {
            flying.delete(entry.key)
            onChange()
            if (settled && !stopped) {
              wokenDevices.add(device)
              plan(0)
            }
          })
      }
      // A line on a stuck session (#1389) may say something else since it was read. One taken back is not
      // there to claim, so it does not go.
      for (const e of ready) if (e.alert === true) Object.assign(e, getEntry(e.id))
      for (const entry of due) {
        if (!workdeskDue(entry)) continue
        const continuation = entry.kind === CONTINUATION_KIND
        try {
          if (continuation && retireContinuation(entry)) continue
          if (entry.kind === CONTINUATION_NOTICE && !continuationNoticeReady(entry)) continue
        } catch (err) {
          log(`thread continuation ${entry.id}: ${messageOf(err)}`)
          continue
        }
        if (delivered.get(entry.id) === entry.next) {
          finish(entry)
          continue
        }
        if (cfg.codexOnly && entry.kind !== 'sleep') {
          const recipient = onBoard.find(i => i.key === entry.key)
          if (!recipient || blocked(scope(cfg), recipient.agent, recipient)) {
            if (entry.why !== unavailable)
              updateEntry(entry.id, e => ({ ...e, why: unavailable, pendingSince: e.pendingSince ?? now }))
            continue
          }
        }
        if (entry.laneRoute) {
          if (onItsWay(entry, now) || switchUnderWay(entry.key)) continue
          const node = parseNodeKey(entry.key)
          const state = node ? remote?.()?.deviceState?.(node.device) : 'online'
          const offline = node && (!state || state === 'offline')
          const target = targetsOf(onBoard).find(t => t.key === entry.key)
          const gone =
            state === 'forgotten' ||
            state === 'revoked' ||
            (target
              ? sendBlocked(target)
              : node
                ? remote?.()?.archived?.(node.device, node.key)
                : locallyRemoved(entry.key))
          if (entry.laneRoute.attempted || offline || gone || !target) {
            if (claim(entry.id, now, {}, entry))
              laneFailure(entry, now, offline ? 'offline' : gone ? 'gone' : 'missing')
            changed = true
            continue
          }
          // When the computer was away it may have supplied no card at enqueue time.
          if (waitsUntilFree(target)) entry.idle = true
          const busy = !target.sleeping && (target.status === 'working' || target.status === 'blocked')
          if (entry.laneRoute.missingSince !== undefined || (busy && entry.laneRoute.since !== undefined)) {
            const { missingSince: _, since, ...rest } = entry.laneRoute
            const available = { ...rest, ...(!busy && since !== undefined && { since }) }
            entry.laneRoute = available
            updateEntry(entry.id, e =>
              e.key === entry.key && e.laneRoute && !e.laneRoute.attempted ? { ...e, laneRoute: available } : undefined,
            )
          }
        }
        // A verifier's time limit, then its archive (#492): the board's own, nothing is typed.
        if (entry.kind === 'verify') {
          if (!verify || flying.has(entry.key)) continue
          flying.add(entry.key)
          verify
            .due(entry, withRemote(items))
            .catch(err => log(`verify ${entry.id}: ${messageOf(err)}`))
            .finally(() => {
              flying.delete(entry.key)
              onChange()
            })
          continue
        }
        const at = parseNodeKey(entry.key)
        const via = at || (!continuation && entry.why === 'gone' && remoteItems) ? (remote?.() ?? null) : null
        const retargetKey =
          !at &&
          via &&
          remoteItems &&
          entry.why === 'gone' &&
          (!entry.kind || entry.kind === 'telegram') &&
          !entry.receipt
            ? matchNodeKey(entry.key, [...items, ...remoteItems()])
            : null
        // A decision's default (#487, services/decisions.ts): only while its question is still open.
        if (entry.decision !== undefined && !retargetKey) {
          // A node session's (#781): against its card as the master sees it, only while there are nodes.
          const theirs = at && remoteItems ? remoteItems() : null
          const open = defaultDue(entry, cfg, Date.now(), theirs ? { item: k => theirs.find(i => i.key === k) } : {})
          if (open === 'wait') continue
          if (open === 'drop') {
            removeEntry(entry.id, 'cancelled')
            logRun(record(entry, now, 'cancelled', 'answered'))
            continue
          }
        }
        // Another device's session (#501): through its node, never this computer's herdr.
        if (continuation && at) {
          if (flying.has(entry.key) || headBlocked(entry)) continue
          const item = remoteItems?.().find(i => i.key === entry.key)
          if (item?.projectMasterOffline) continue
          if (via?.deviceState?.(at.device) !== 'online' || !item) {
            holdPairedContinuation(entry, now)
            continue
          }
          if (deliveryBlock(item, now)?.source === 'agy-quota') {
            refuseQuota(entry, item, now)
            changed = true
            continue
          }
          if (item.status === 'working') {
            if (entry.pendingSince !== undefined) updateEntry(entry.id, e => ({ ...e, pendingSince: undefined }))
            continue
          }
          flying.add(entry.key)
          void continueOnNode(entry, via)
            .catch(err => log(`thread continuation ${entry.id}: ${messageOf(err)}`))
            .finally(() => {
              flying.delete(entry.key)
              onChange()
            })
          continue
        }
        if (via && at) {
          const item = remoteItems?.().find(i => i.key === entry.key)
          if (item?.projectMasterOffline) continue
          if ((!entry.kind || entry.kind === 'telegram') && deliveryBlock(item, now)?.source === 'agy-quota') {
            if (entry.alert === true) continue // as below, for a session here
            refuseQuota(entry, item, now)
            changed = true
            continue
          }
          dispatchRemote(entry, via, at.device)
          continue
        }
        const agent = continuation ? continuationAgent(entry) : undefined
        const { item, other } = continuation
          ? {
              item: items.find(i => i.key === entry.key && i.session === entry.key && i.agent === agent),
              other: '' as const,
            }
          : entry.laneRoute
            ? { item: items.find(i => i.key === entry.key), other: '' as const }
            : targetOf(entry, items, profileIdOf)
        if (item?.projectMasterOffline) continue
        // A session being moved to the other agent (#1117, services/session-switch.ts): nothing is
        // typed into its pane meanwhile. The entry waits, unclaimed, and goes to the session its card
        // follows once the move ends (the card's move takes its entries along).
        if (switchUnderWay(entry.key) || (item && item.key !== entry.key && switchUnderWay(item.key))) continue
        // One-time recovery (#869): an entry held as "gone" under a node session's bare key is
        // retargeted to its full `@<node>:<key>` once, when uniquely matched on the aggregate.
        if (!item && !other && via && retargetKey) {
          const retargeted = updateEntry(entry.id, e => {
            if (e.key !== entry.key || e.why !== 'gone' || e.claim) return undefined
            const { why: _w, tried: _t, waited: _wa, gone: _g, ...rest } = e
            return { ...withoutStretch(rest), key: retargetKey }
          })
          if (retargeted) {
            log(`schedule ${entry.id}: retargeted bare key ${entry.key} -> ${retargetKey}`)
            changed = true
            if (retargeted.decision !== undefined) {
              plan(0)
              continue
            }
            const nextAt = parseNodeKey(retargeted.key)
            if (nextAt) dispatchRemote(retargeted, via, nextAt.device)
            continue
          }
        }
        if (item && !item.sleeping) refusedThrough.delete(item.key)
        const refused = item && refusedThrough.get(item.key)
        if (item?.sleeping && refused !== undefined && Math.max(entry.next, entry.created ?? 0) <= refused) {
          updateEntry(entry.id, e => ({ ...e, tried: now }))
          continue
        }
        // An entry that does not wake (`noWake`, a thread's event, services/work-threads.ts): a
        // sleeping session gets it once it is awake again, however long that takes. It waits
        // without taking the session's turn, so another entry of it (a reminder that wakes it)
        // goes as it would. So does any of a session asleep for a move to another device, which may run it
        // by now (#1529).
        if (item?.sleeping && (entry.noWake === true || awayRefusal(item))) {
          untilAwake(entry, now)
          continue
        }
        // One for a MokuPilot day that is away (#1498) waits the same way, until the day goes on or is over,
        // and then goes before what came after it.
        if (item?.dayAway) {
          holdForDay(entry, now)
          continue
        }
        // The board's own line waits an agy quota out: nobody would hear that it was refused (#1791).
        if (entry.alert === true && !entry.kind && deliveryBlock(item, now)?.source === 'agy-quota') continue
        if (olderHeld(entry, item, ready)) continue
        if (flying.has(entry.key) || (item && flying.has(item.key)) || (item?.sleeping && waking >= MAX_WAKING))
          continue
        // Other plain reminders due for this session in the same minute go with it, one prompt
        // for all of them (#306): one turn of the session, not one each.
        const more = item ? alongside(entry, item, ready, items, profileIdOf) : []
        const keys = [entry.key, item?.key, ...more.map(e => e.key)].filter((k): k is string => !!k)
        for (const k of keys) flying.add(k)
        // The session now in its pane runs in another profile: the entry waits, saying so.
        const held = other
          ? t('sched.err.profile', {
              now: profileLabel(other, set),
              was: profileLabel(profileOf(entry.key), set),
            })
          : ''
        run(entry, item, held, more)
          .catch(err => log(`schedule ${[entry, ...more].map(e => e.id).join(',')}: ${messageOf(err)}`))
          .finally(() => {
            for (const k of keys) flying.delete(k)
            onChange()
          })
      }
      if (changed) onChange()
    } catch (err) {
      log(`schedule: ${messageOf(err)}`)
    } finally {
      ticking = false
    }
  }

  /**
   * The plain reminders due for `item` in the same minute as `entry`, with the same `idle`, that go
   * with it as one prompt (#306). Only one-off reminders join: a cron entry, a restart, a sleep, a
   * call's results, a file send and a retry-safe report go on their own, as do one that waits for the session to
   * wake (`noWake`) and one that would go to another session (another profile's in its pane).
   * Claude sessions only: another agent (pi) gets each in a prompt of its own, as before.
   */
  function alongside(
    entry: ScheduleEntry,
    item: Item,
    ready: ScheduleEntry[],
    items: Item[],
    profileIdOf: (key: string) => string | undefined,
  ): ScheduleEntry[] {
    if (!joins(entry) || (item.agent !== undefined && item.agent !== 'claude')) return []
    const minute = Math.floor(entry.next / 60_000)
    let size = String(entry.text).length
    const more: ScheduleEntry[] = []
    for (const e of ready) {
      const joined =
        e !== entry &&
        joins(e) &&
        Math.floor(e.next / 60_000) === minute &&
        !!e.idle === !!entry.idle &&
        !(e.noWake === true && item.sleeping) &&
        !flying.has(e.key) &&
        delivered.get(e.id) !== e.next &&
        workdeskDue(e) &&
        targetOf(e, items, profileIdOf).item?.key === item.key &&
        !olderHeld(e, item, ready, [entry, ...more])
      if (!joined) continue
      size += String(e.text).length + 1
      if (size > JOINED_MAX) break
      more.push(e)
    }
    return more
  }

  function wakeForReminder(item: Item, exactSid = false): Promise<ActionResult> {
    waking++
    return wake(deps, item, { exactSid }).finally(() => {
      waking--
      deps.wake.forget()
    })
  }

  /**
   * `other`: why it does not go to the session now in its pane (another profile's), '' for none.
   * `more`: reminders that go with it as one prompt, a line each (alongside); claimed, sent, held
   * and logged each on its own, as `entry` is.
   */
  function refuseQuota(entry: ScheduleEntry, item: Item | undefined, now: number): void {
    if (!claim(entry.id, now)) return
    if (entry.kind === CONTINUATION_KIND) settleContinuation(entry, 'cancelled')
    const last = getEntry(entry.id)
    finish(entry, now)
    // A repeating one goes on: it is not to be sent again.
    if (last && !entry.cron) {
      givenUp({ ...last, stuckWhy: t('access.agyQuota') }, now, true)
      tellRefused(last, item, now)
    }
    logRun(record(entry, now, 'failed', t('access.agyQuota')))
  }

  async function run(
    entry: ScheduleEntry,
    item: Item | undefined,
    other: string,
    more: ScheduleEntry[] = [],
  ): Promise<void> {
    const continuation = entry.kind === CONTINUATION_KIND
    const now = Date.now()
    if (cfg.codexOnly && entry.kind !== 'sleep' && (!item || blocked(scope(cfg), item.agent, item))) {
      for (const due of [entry, ...more])
        updateEntry(due.id, e => ({
          ...e,
          claim: undefined,
          tried: now,
          pendingSince: e.pendingSince ?? now,
          why: unavailable,
        }))
      return
    }
    const access = deliveryBlock(item, now)
    if (access?.source === 'agy-quota' && (continuation || !entry.kind || entry.kind === 'telegram')) {
      for (const due of [entry, ...more]) refuseQuota(due, item, now)
      return
    }
    if (
      continuation &&
      (!threadsConfig(cfg.threads) ||
        nodeConfig(cfg.node) ||
        item?.status === 'blocked' ||
        access ||
        (item?.sleeping && deps.codex.transcriptInfo(entry.key)?.lostAccess) ||
        !continuationReady(entry, listEntries()))
    )
      return cancelContinuation(entry)
    const kept = continuation && item && continuationHeld(deps, item)
    if (kept) return holdContinuation(entry, kept, now)
    if (entry.kind === 'restart') return restart(entry, item)
    if (entry.kind === 'sleep') return sleep(entry, item)
    const receipt = entry.receipt ? verifyReport(entry) : null // Before even waking a session.
    if (receipt && receipt.state !== 'queued' && receipt.state !== 'dispatching') {
      removeEntry(entry.id)
      logRun(record(entry, Date.now(), receipt.state))
      return
    }
    // Queued for one Codex (#1342): whatever its pane holds now, it goes into that one or nowhere.
    if (entry.codexRun && entry.pane) {
      const live = await codexRunIn(entry.pane)
      if (live && !sameCodexRun(entry.codexRun, live)) return lost(entry, now)
      if (!live && item) return wait(entry, now, t('err.codexDeliveryUnavailable'), false)
    }
    // On time (the default) goes into a working session too, queued into its turn as the user's
    // own mid-turn messages are; `idle` entries wait until it is free. A dialog always waits:
    // typing would answer it.
    const held = item && !item.sleeping && (item.status === 'blocked' || (entry.idle && busyForIdle(item)))
    let why = !item ? other || 'gone' : held ? (item.status === 'blocked' ? 'dialog' : 'busy') : ''
    // All of them wait together, so they are tried together again.
    let batch = [entry, ...more]
    // The unsent text that holds them back, when that is why they wait (#1327), or Codex's update question (#1342).
    let draftId = item && stuckInUpdate(item, why)
    let stuck: StuckAs = {}
    if (item && !why) {
      batch = batch.filter(e => claim(e.id, now, {}, e))
      // Followed into the session that took its pane: the card and the log say the new one, the
      // prompt the one it was set for.
      batch = batch.map(e => {
        if (e.key === item.key) return e
        // The same Codex, named by its first prompt since: from here on its session id says which it is.
        if (e.codexRun) {
          const { codexRun: _r, ...rest } = { ...e, key: item.key, name: item.name }
          updateEntry(e.id, ({ codexRun: _c, ...s }) => ({ ...withoutStretch(s), key: item.key, name: item.name }))
          return rest
        }
        const movedFrom = e.movedFrom ?? { key: e.key, name: e.name ?? '' }
        updateEntry(e.id, s => ({
          ...withoutStretch(s),
          key: item.key,
          name: item.name,
          movedFrom: s.movedFrom ?? movedFrom,
        }))
        return { ...e, key: item.key, name: item.name, movedFrom }
      })
      const first = batch[0]
      if (!first) return
      entry = first
      let r: Awaited<ReturnType<typeof send>> = { ok: true }
      if (item.sleeping) {
        r = await wakeForReminder(item, continuation || !!entry.laneRoute)
        // Cancelled while the session woke up: nothing to send.
        if (r.ok) batch = batch.filter(e => getEntry(e.id))
        const left = batch[0]
        if (!left) return
        entry = left
        if (waitsForWake(item, r)) {
          for (const e of batch) hold(e, now)
          return
        }
        if (!r.ok && entry.laneRoute) return laneFailure(entry, now, r.wakeRefused ? 'refused' : 'offline', r.error)
        if (!r.ok && r.wakeRefused) {
          refusedThrough.set(item.key, now)
          for (const e of batch) holdRefused(e, now, r.error)
          return
        }
        if (!r.ok) stuck = wakeSays(r)
      }
      const verifyDelivery = isCodexItem(item) && !item.day
      if (r.ok && entry.receipt) {
        const state = beginReport(entry)
        if (state !== 'dispatching') {
          removeEntry(entry.id)
          logRun(record(entry, Date.now(), state))
          return
        }
      }
      // A decision's default (#487), checked again right before it is typed (a wake takes a while):
      // an answer meanwhile drops it, one on its way holds it. Such an entry goes on its own.
      if (r.ok && entry.decision !== undefined) {
        const open = defaultDue(entry, cfg, Date.now())
        if (open === 'drop') {
          removeEntry(entry.id, 'cancelled')
          logRun(record(entry, Date.now(), 'cancelled', 'answered'))
          return
        }
        if (open === 'wait') return hold(entry, now)
      }
      if (r.ok) {
        try {
          // Woken in another pane (a pi session whose own was gone, #178): the message goes there.
          const pane = r.ok && r.pane ? r.pane : item.pane
          const at = Date.now()
          const prompt = continuation
            ? continuationPrompt(veiledContinuation(entry, item))
            : batch.map(e => promptOf(veiledEntry(e, item), at)).join('\n')
          // A file send travels alone. Only that entry can be held by its copy failure.
          const files = entry.attachments
          const text = files?.length && !item.closed ? appendSendFiles(prompt, files) : prompt
          // Codex takes one entry a prompt (alongside), so what is typed is this entry's.
          const typed =
            !entry.laneRoute && verifyDelivery && !continuation && !entry.receipt
              ? codexTyped(text, item.session, at)
              : null
          if (typed && !holdCodexDelivery(entry, now, typed)) return
          let permitted = true
          // An owner service's answer (#1402) goes only while it still waits here; a default, only while no
          // service has answered its question. Both asked right before typing.
          const stale = (e: ScheduleEntry): boolean =>
            e.asked
              ? !getEntry(e.id) || (isConfirm(e.asked) && !confirmStands(e.key, e.asked))
              : typeof e.decision === 'string' && !!serviceAnswer(e.decision)
          // A yes right before typing is noted: a confirmation may be in its session from then on (#1647).
          const confirms = batch.flatMap(e => (e.asked && isConfirm(e.asked) ? e.asked : []))
          const may = () =>
            !batch.some(stale) && batch.every(e => !e.asked || !isConfirm(e.asked) || confirmPermits(e.key, e.asked))
          if (entry.laneRoute && !reserveLane(entry)) return
          r = await send(deps, { ...item, sleeping: false, pane }, text, {
            ...(files?.length &&
              item.closed && {
                prepareText: async () => appendSendFiles(prompt, await incomingUploads(item, files, entry.id)),
              }),
            ...(batch.some(e => e.asked || e.decision !== undefined) && { stillOpen: may }),
            ...(item.agent === AGY_AGENT &&
              !entry.laneRoute &&
              !continuation &&
              !entry.receipt && {
                reserveAgy: final => holdAgyDelivery(entry, codexTyped(final, item.session)),
              }),
            free: !!entry.idle,
            draft: true,
            verifyDelivery,
            codexRun: entry.codexRun,
            ...(continuation && {
              permitCodexDelivery: () =>
                (permitted =
                  !!getEntry(entry.id) &&
                  !!threadsConfig(cfg.threads) &&
                  !nodeConfig(cfg.node) &&
                  continuationReady(entry, listEntries(), text)),
            }),
            // Woken just now: herdr may name it in its pane a few seconds later (#267).
            woken: !!item.sleeping,
          })
          if (entry.laneRoute && !r.ok && laneRejected(entry, now, r)) return
          if (!permitted) return cancelContinuation(entry)
          if (!r.ok && !r.unsent && maybeTyped(confirms)) {
            if (r.busy || r.closed || r.replaced) noteTried(confirms, undefined)
            // Neither refused before typing nor held to be looked for: nobody knows.
            else if (!r.deliveryUnknown) noteTried(confirms, 0)
          }
          if (!r.ok && r.closed) {
            for (const e of batch) {
              if (!stale(e)) hold(e, now)
              else {
                removeEntry(e.id, 'cancelled')
                logRun(record(e, Date.now(), 'cancelled', 'answered'))
              }
            }
            return
          }
          if (typed && (r.ok || r.unsent)) typedAgain(entry, typed)
          if (!r.ok) stuck = sendSays(r, item)
        } catch (err) {
          for (const e of batch) if (e.asked && maybeTyped(e.asked)) noteTried(e.asked, 0)
          if (entry.receipt) settleReport(entry, 'delivery-unknown')
          throw err
        }
        if (entry.receipt && !r.ok && r.busy) {
          deferReport(entry)
          return wait(entry, now, whyNot(r), false, {}, stuck)
        }
        if (entry.receipt && !r.ok) {
          settleReport(entry, 'delivery-unknown')
          removeEntry(entry.id)
          logRun(record(entry, Date.now(), 'delivery-unknown', r.error))
          return
        }
      }
      // Typed into the input box, its Enter not confirmed (#1327): the text is there, typing it again
      // would double it. It counts as sent; the box that still holds it is what the next ones wait on.
      if (!r.ok && r.unsent) {
        for (const e of batch) sent(e, 'sent', 'typed, Enter not confirmed')
        return
      }
      if (continuation && !r.ok && !r.deliveryUnknown) settleContinuation(entry, 'retry')
      if (continuation && !r.ok && r.deliveryUnknown) return
      if (r.ok) {
        for (const e of batch) sent(e)
        return
      }
      if (r.deliveryUnknown) return
      if (r.replaced) return lost(entry, now)
      if (r.code === 'file' && entry.attachments?.length) return waitForFile(entry, now)
      why = whyNot(r)
      if (why === 'draft') draftId = r.draftId
    }
    for (const e of batch)
      wait(e, now, why, !item, item && draftId ? sinceFields(e, item, draftId, now) : NOT_BEHIND_DRAFT, stuck)
    if (item && draftId) tellSenders(item, now, why)
  }

  /** A failed copy holds just its entry. Persist the notice marker across retries and restarts. */
  function waitForFile(entry: ScheduleEntry, now: number): void {
    const from = sentBy(entry)
    let attachmentTold = entry.attachmentTold === true
    if (from && from.key !== entry.key && !attachmentTold) {
      try {
        // No name, path or message text, so even a closed sender may read this notice.
        const text = t('sched.attachment.told', { id: entry.id })
        tell(from, withLimit(text, patience(), t), now, { alert: false })
        attachmentTold = true
      } catch (err) {
        log(`schedule: attachment notice: ${messageOf(err)}`)
      }
    }
    wait(entry, now, 'attachment', false, { ...NOT_BEHIND_DRAFT, attachmentTold })
    plan(0)
  }

  /** Keep the reason visible and the work queued even past scheduleWaitMin (#1689). */
  function holdRefused(entry: ScheduleEntry, now: number, why: string): void {
    updateEntry(entry.id, e => ({
      ...e,
      ...(entry.laneRoute && { laneRoute: entry.laneRoute }),
      ...stretchFields(e, cleanText(why, 300), { now, step: 0, limit: stuckMs(), atOnce: true }),
      pendingSince: e.pendingSince ?? now,
      tried: now,
      why,
      claim: undefined,
    }))
  }

  /** How long a session may leave what is due before that is said (STUCK_MS, #1389). */
  const stuckMs = (): number => knobMs('BOARD_STUCK_MS', STUCK_MS)

  /**
   * What a refused wake says of its session (#1389): one that ran and failed is said at once, in its own
   * words. One not begun (wake or herdr not answering, no turn to start) is no word on it: as any wait.
   */
  const wakeSays = (r: { error: string; wakeFailed?: true }): StuckAs =>
    r.wakeFailed ? { why: cleanText(r.error, 300), atOnce: true } : { why: 'wake' }

  /**
   * What a refused message says of its session (#1389): with unsent text in one at work it is its turn
   * the entry waits for; a dialog in one woken for it is how that wake ended.
   */
  const sendSays = (r: { draft?: boolean; dialog?: boolean }, item: Item): StuckAs =>
    r.draft && item.status === 'working' ? { why: 'busy' } : r.dialog && item.sleeping ? { atOnce: true } : {}

  /** The time watched since the last try: a gap (the board was off, the quiet window) is not in it. */
  const watchedSince = (entry: ScheduleEntry, now: number): number =>
    typeof entry.tried === 'number' ? Math.min(now - entry.tried, 2 * tickMs() + 5000) : 0

  /** How long the same unsent text must sit in an input box before the board says so (HELD_PROMPT_MS). */
  const heldMs = (): number => knobMs('BOARD_HELD_PROMPT_MS', HELD_PROMPT_MS)

  /**
   * Codex's update question on the screen of the session an entry waits for (#1342), said in place of the
   * unsent text's fingerprint: no work ends it, so its senders are told as for a text left in the box.
   */
  const stuckInUpdate = (item: Item, why: string): string | undefined =>
    why === 'dialog' && item.question === CODEX_UPDATE_DIALOG ? CODEX_UPDATE_DIALOG : undefined

  /**
   * What a wait behind unsent text in the input box says about it (#1327): which text it is (a
   * fingerprint, never the text), since when the same one has been there (the oldest wait of the
   * session on it), and `held` once that is long enough for the card to say so and the senders to
   * be told, while the session itself is not at work.
   */
  function sinceFields(entry: ScheduleEntry, item: Item, draftId: string, now: number): Record<string, unknown> {
    const sinces = listEntries()
      .filter(e => e.key === item.key && e.draftId === draftId)
      .map(e => numberOf(e.draftSince))
      .filter((n): n is number => n !== undefined)
    const since = Math.min(now, ...sinces)
    const settled = item.status === 'done' || item.status === 'idle' || draftId === CODEX_UPDATE_DIALOG
    return {
      draftId,
      draftSince: since,
      held: settled && now - since >= heldMs(),
      // Another text is another stretch: its senders are told again.
      ...(entry.draftId !== draftId && { told: undefined }),
    }
  }

  /**
   * Whoever sent entries that unsent text in the input box has held back long is told, once for each
   * stretch of the same text: how many of theirs wait, for how long, and that the board does not clear
   * or send that text. A later message of a sender already told is not told again. A session's own
   * reminders to itself, the owner's and the board's own lines (a thread's news, watch, #1408) have no one to
   * tell; a sleeping sender is not woken for it, so it hears when it is awake. The same for those
   * Codex's update question holds back (`why` dialog).
   */
  function tellSenders(item: Item, now: number, why: string): void {
    const behind = listEntries().filter(e => e.key === item.key && e.why === why && e.held === true)
    const told = new Set(behind.filter(e => e.told !== undefined).map(e => `${sentBy(e)?.key}|${e.draftId}`))
    const bySender = new Map<string, { from: SessionRef; ids: string[]; since: number }>()
    for (const e of behind) {
      const from = sentBy(e)
      if (e.told !== undefined || !from || from.key === item.key) continue
      if (told.has(`${from.key}|${e.draftId}`)) {
        // Told already for this text: marked, not told again.
        updateEntry(e.id, x => ({ ...x, told: now }))
        continue
      }
      const at = bySender.get(from.key) ?? { from, ids: [], since: now }
      at.ids.push(e.id)
      at.since = Math.min(at.since, numberOf(e.draftSince) ?? now)
      bySender.set(from.key, at)
    }
    for (const { from, ids, since } of bySender.values()) {
      // Marked first: a notice that cannot be made is not tried again on every tick.
      for (const id of ids) updateEntry(id, e => ({ ...e, told: now }))
      try {
        const text = t(why === 'dialog' ? 'sched.update.told' : 'sched.held.told', {
          n: ids.length,
          name: item.name,
          min: Math.max(1, Math.round((now - since) / 60_000)),
        })
        tell(from, withLimit(text, patience(), t), now, { behind: item.key })
        const behindWhat = why === 'dialog' ? "Codex's update question" : 'unsent text'
        log(
          `schedule: ${from.name || from.key} told: ${ids.length} message(s) wait behind ${behindWhat} in ${item.name}`,
        )
      } catch (err) {
        log(`schedule: telling ${from.name || from.key}: ${messageOf(err)}`)
      }
    }
  }

  /**
   * A pane named by the user's name-for-folder script (#307, adapters/name-for-cwd.ts) gets that
   * name back after a restart's wake, which leaves it without one. No script, no folder, no name
   * printed, or herdr failing: nothing, as before.
   */
  async function nameAgain(item: Item): Promise<void> {
    const { pane, cwd } = item
    if (!pane || !cwd) return
    const script = nameScript()
    if (!script) return
    const name = await nameForCwd(script, cwd)
    if (!name) return
    await herdr(['agent', 'rename', pane, name]).catch(err =>
      log(`restart ${item.name}: ${pane} not named ${name}: ${messageOf(err)}`),
    )
  }

  const whyNot = (r: { draft?: boolean; dialog?: boolean; limit?: true; busy?: boolean; error: string }): string =>
    r.draft ? 'draft' : r.dialog ? 'dialog' : r.limit ? LIMIT_WHY : r.busy ? 'busy' : r.error

  function cancelContinuation(entry: ScheduleEntry): void {
    settleContinuation(entry, 'cancelled')
    removeEntry(entry.id, 'cancelled')
  }

  /** Its session is not to be prompted now (#1397): tried again as long as any entry is, then its creator is told. */
  function holdContinuation(entry: ScheduleEntry, held: ContinuationHold, now: number): void {
    if (held === 'asleep') cancelContinuation(entry)
    else wait(entry, now, held, false)
  }

  function holdPairedContinuation(entry: ScheduleEntry, now: number): void {
    // `why`: its session was what it waited for (holdContinuation), so the device's time begins now.
    const since = entry.why === undefined ? entry.pendingSince : undefined
    if (typeof since !== 'number') updateEntry(entry.id, e => ({ ...e, pendingSince: now, why: undefined }))
    else if (now - since >= CONTINUATION_TIMEOUT_MS && continuationReady(entry, listEntries()))
      settleContinuation(entry, 'missed')
  }

  async function continueOnNode(entry: ScheduleEntry, via: RemoteDelivery): Promise<void> {
    const agent = continuationAgent(entry)
    if (!agent) return
    const to = onBoard.find(i => i.key === entry.key)
    const text = continuationPrompt(veiledContinuation(entry, to))
    if (!continuationReady(entry, listEntries(), text)) return
    // Reserve before crossing the link. A crash or an unconfirmed response never re-enters send.
    const result = await via.send(entry.key, text, {
      requestId: `${entry.id}-${entry.next}`,
      idle: true,
      noWake: false,
      verifyDelivery: true,
      continuationBudgetMs: CONTINUATION_TIMEOUT_MS,
      ...(agent !== CODEX_AGENT && { continuationAgent: agent }),
    })
    // A pre-link refusal or explicit busy response proves the native input was never inserted.
    if (result.ok || result.deliveryUnknown) return
    if (result.beforeSend || result.held || (agent !== AGY_AGENT && result.busy)) settleContinuation(entry, 'retry')
    if (result.beforeSend) holdPairedContinuation(entry, Date.now())
    else if (result.held) holdContinuation(entry, result.held, Date.now())
    else if (result.busy && entry.pendingSince !== undefined)
      updateEntry(entry.id, e => ({ ...e, pendingSince: undefined }))
  }

  /**
   * A plain reminder for another device's session, sent through its node, which types it into its
   * own herdr (waking it unless `noWake`). A restart, a sleep or a call's results is the node's own
   * scheduler's to run: held here as for a session not on this board. The request's id is the run's,
   * so a run sent twice is typed once. Returns whether the entry finished, so another can go next.
   */
  async function viaNode(
    entry: ScheduleEntry,
    via: RemoteDelivery,
    device: string,
    codex: boolean,
    remoteItem?: Item,
  ): Promise<boolean> {
    const now = Date.now()
    // The pane its thread was handed to holds another session's terminal by now (#1446).
    const other = entry.terminal && remoteItem?.terminal && remoteItem.terminal !== entry.terminal
    if ((entry.kind && entry.kind !== 'telegram' && entry.kind !== CONTINUATION_NOTICE) || entry.receipt || other) {
      wait(entry, now, 'gone', true)
      return false
    }
    if (!claim(entry.id, now, {}, entry)) return false
    if (entry.codexRun && remoteItem?.codexRun && !sameCodexRun(entry.codexRun, remoteItem.codexRun)) {
      lost(entry, now)
      return true
    }
    const text = promptOf(veiledEntry(entry, remoteItem), Date.now())
    const typed = codexTyped(text, remoteItem?.session)
    if (entry.laneRoute && !reserveLane(entry)) return false
    if (!entry.laneRoute && codex && !holdCodexDelivery(entry, now, typed)) return false
    const agy = remoteItem?.agent === AGY_AGENT
    if (!entry.laneRoute && agy && !holdAgyDelivery(entry, typed)) return false
    // What an earlier try left unknown stays so, whatever this one is told (#1647).
    const before = maybeTyped(entry.asked ?? [])
    const r = await via.send(entry.key, text, {
      ...(entry.laneRoute && { lane: true }),
      // An owner service's answer (#1402) keeps one id over all its tries: a reply lost on the way, and
      // the node answers the next one without typing it again.
      ...(entry.attachments && { attachments: entry.attachments }),
      requestId: entry.asked ? entry.id : `${entry.id}-${entry.next}`,
      idle: !!entry.idle,
      noWake: entry.noWake === true,
      // Another session's words go in while this one works (#1677): not together with the user's unsent text.
      ...((entry.kind === 'telegram' ||
        entry.asked ||
        (!entry.idle && (entry.replyBy === 'board' || entry.by === NOTIFY_BY))) && { draft: true }),
      holdAtLimit: true,
      verifyDelivery: true,
      ...(entry.codexRun && { codexRun: entry.codexRun }),
      ...(entry.asked && { asked: entry.asked }),
    })
    if (entry.laneRoute && !r.ok && laneRejected(entry, now, r)) return true
    if (!entry.laneRoute && (codex || agy) && (r.ok || r.unsent)) typedAgain(entry, typed)
    if (!before && !r.ok && !r.unsent && (r.busy || r.closed || r.replaced)) noteTried(entry.asked ?? [], undefined)
    // The node shows that question as closed: the answer is not typed there, now or later (#1402).
    if (!r.ok && r.closed) {
      removeEntry(entry.id, 'cancelled')
      logRun(record(entry, now, 'cancelled', 'answered'))
      lostAnswer(entry.asked ?? [])
      return true
    }
    if (r.ok) {
      sent(entry)
      return true
    }
    // Typed into its input box there, its Enter not confirmed (#1327): it is there, not typed again.
    if (r.unsent) {
      sent(entry, 'sent', 'typed, Enter not confirmed')
      return true
    }
    if (r.deliveryUnknown) {
      if (agy) typedAgain(entry, typed)
      else holdCodexDelivery(entry, now, typed)
      return false
    }
    if (r.replaced) {
      lost(entry, now)
      return true
    }
    if (r.offline) {
      holdNode(entry, now)
      heldDevices.add(device)
      return false
    }
    if (r.end) {
      endRemote(entry, now, r.error)
      return true
    }
    // The Codex it is for may have its session id by now, and its card there another key with it (#1407).
    if (r.gone && entry.codexRun) {
      const named = await via.codexNow?.(entry.key, entry.codexRun)
      if (named === false) lost(entry, now)
      // Nothing was typed, so it is due as before.
      else if (named)
        follow(entry, named, { why: undefined, tried: undefined, claim: undefined, codexTyped: undefined })
      if (named !== undefined) return true
    }
    // One for a pane's terminal (#1446) waits on: a session may still start there, and else its giver is told.
    // One for a MokuPilot day (#1498) waits too: the day may go on there in a new conversation.
    if (r.gone && entry.why === NODE_OFFLINE_WHY && !entry.terminal && !days.has(entry.key)) {
      if (entry.codexRun) lost(entry, now)
      else endRemote(entry, now, 'gone')
      return true
    }
    if (r.wakeRefused) {
      refusedThrough.set(entry.key, now)
      holdRefused(entry, now, r.error)
      return false
    }
    if (r.asleep) {
      if (r.dayAway) holdForDay(entry, now)
      else untilAwake(entry, now)
      return false
    }
    // Offline hold time never counts against scheduleWaitMin once the node is back.
    const base = entry.why === NODE_OFFLINE_WHY ? { ...entry, tried: undefined } : entry
    if (r.code === 'file' && entry.attachments?.length) {
      waitForFile(base, now)
      return true
    }
    // Behind unsent text in the node's input box (#1327): held and told as a session of this board is.
    // One in Codex's update question (#1342) waits for a dialog there, though a "when free" entry hears "busy".
    const asked = remoteItem && r.busy ? stuckInUpdate(remoteItem, 'dialog') : undefined
    const why = r.gone ? 'gone' : asked ? 'dialog' : whyNot(r)
    const draftId = why === 'draft' ? r.draftId : asked
    // The device is back: what waits behind this entry waits for the session now, and is counted with it
    // (#1389). Of a session gone from there each entry ends by itself, by its hold (above).
    if (!r.gone) backOnline(entry.key)
    wait(
      base,
      now,
      why,
      !!r.gone,
      remoteItem && draftId ? sinceFields(entry, remoteItem, draftId, now) : NOT_BEHIND_DRAFT,
      remoteStuck(r, remoteItem),
    )
    if (remoteItem && draftId) tellSenders(remoteItem, now, why)
    return false
  }

  /** The entries of `key` held for its device (holdNode), its hold over: not tried since, so none of it counts. */
  function backOnline(key: string): void {
    for (const e of listEntries())
      if (e.key === key && e.why === NODE_OFFLINE_WHY)
        updateEntry(e.id, x => (x.why === NODE_OFFLINE_WHY ? { ...x, why: undefined, tried: undefined } : undefined))
  }

  /** What a node's refusal says of its session (#1389), as run() has it for one of this computer. */
  function remoteStuck(r: Extract<RemoteSent, { ok: false }>, item: Item | undefined): StuckAs {
    if (r.draft && item?.status === 'working') return { why: 'busy' }
    // At once only on the node's word that a wake ran. Anything else (no turn to start there, another
    // message on its way, no answer in time, an older node) may be a session that comes up a minute
    // later. Its own words may be of its send then, which can quote the message: a word of ours.
    if (r.wakeFailed) return r.dialog ? { atOnce: true } : wakeSays(r)
    return item?.sleeping && !r.gone && !r.busy ? { why: 'node' } : {}
  }

  /** ScheduleEntry keepLimit; an entry an older version wrote says it by who it came from. */
  const keepsLimit = (e: ScheduleEntry): boolean => e.keepLimit ?? !!e.from

  /**
   * A restart, as far as it can go now (see the top of the file). Each step is written to the
   * entry before it starts: a board that stops halfway leaves the session asleep at worst, and
   * the next one wakes it.
   */
  async function restart(entry: ScheduleEntry, item: Item | undefined): Promise<void> {
    const now = Date.now()
    // Only the session that asked: targetOf does not follow a restart to another one in its pane.
    if (!item) return wait(entry, now, 'gone', true)
    // Put to sleep by this restart already: what is left is waking it, if it still sleeps, and the note.
    const slept = entry.step === 'wake' || entry.step === 'note'
    if (!entry.failed && !item.sleeping && !slept) {
      if (!item.session) return giveUp(entry, t('err.notClaude', { name: item.name }))
      // The new wake has no wakeUrl; the old path needs it, as today (wake off in config.json says so).
      if (!cfg.wakeUrl && currentWakeMode(cfg).kind !== 'new')
        return giveUp(entry, wakeOffByKey(cfg) ? t('err.wakeOff') : t('err.restart.noWake'))
      // Before anything is put to sleep: the wake that ends the restart must be one the board
      // makes (its profile guard). One it refuses is refused now; herdr not answering waits.
      const guard = await checkWake(deps, item)
      if (!guard.ok) return guard.refused ? giveUp(entry, guard.error) : wait(entry, now, guard.error, false)
      const ready = await readyToSleep(deps, item, { keepLimit: keepsLimit(entry) })
      // Background tasks hold it TASKS_WAIT_MS at most, counted from when they began to: a hold
      // for any other reason starts that count over.
      if (!ready.ok && ready.why === 'tasks') {
        const since = numberOf(entry.tasksSince) ?? now
        return now - since >= TASKS_WAIT_MS
          ? giveUp(entry, t('err.restart.tasks'))
          : wait(entry, now, 'tasks', false, { tasksSince: since })
      }
      if (!ready.ok) return wait(entry, now, ready.why, false, { tasksSince: undefined })
      if (!claim(entry.id, now, { step: 'sleep', tasksSince: undefined })) return
      // herdr's status as just read, not the tick's: a turn that ended meanwhile is not "working".
      const asleep = await sleepSession(deps, { ...item, status: ready.status }).finally(() => deps.wake.forget())
      if (!asleep.ok) return retry(entry, asleep.error)
      entry =
        updateEntry(entry.id, e => ({
          ...e,
          step: 'wake',
          attempts: undefined,
          claim: { pid: process.pid, at: Date.now() },
        })) ?? entry
      item = { ...item, sleeping: true }
    } else if (!claim(entry.id, now)) return
    if (item.sleeping) {
      // Asleep: put to sleep just now, or before (by a board that stopped halfway, the reaper, by
      // hand). Waking it is what restarts it, so a restart that had given up is one after all.
      // One this restart just put to sleep is woken whatever MAX_WAKING says: it is the board's doing.
      waking++
      const woke = await wake(deps, item).finally(() => {
        waking--
        deps.wake.forget()
      })
      if (!woke.ok && woke.wakeRefused) {
        refusedThrough.set(item.key, now)
        return holdRefused(entry, now, woke.error)
      }
      if (!woke.ok) return waitsForWake(item, woke) ? hold(entry, now) : retry(entry, woke.error, true, wakeSays(woke))
      const noted = updateEntry(entry.id, e => ({
        ...e,
        step: 'note',
        failed: undefined,
        attempts: undefined,
        claim: { pid: process.pid, at: Date.now() },
      }))
      // Cancelled meanwhile: it is up again, with nothing to type.
      if (!noted) return
      entry = noted
      // Woken in a new tab when its pane was closed as it went to sleep (#204): the note goes there.
      item = { ...item, sleeping: false, ...(woke.pane && { pane: woke.pane }) }
      await new Promise(resolve => setTimeout(resolve, settleMs()))
      await nameAgain(item)
      if (stopped || !getEntry(entry.id)) return
    }
    const verifyDelivery = isCodexItem(item) && !item.day
    const text = promptOf(veiledEntry(entry, item), Date.now())
    const typed = codexTyped(text, item.session)
    if (verifyDelivery && !holdCodexDelivery(entry, now, typed)) return
    const r = await send(deps, item, text, {
      free: true,
      draft: true,
      verifyDelivery,
      ...(item.agent === AGY_AGENT && { woken: true, reserveAgy: () => holdAgyDelivery(entry, typed) }),
    })
    if (verifyDelivery && (r.ok || r.unsent)) typedAgain(entry, typed)
    // Typed in with its Enter unconfirmed (#1327) counts as typed: not again.
    if (!r.ok && !r.unsent) {
      if (!r.deliveryUnknown) wait(entry, now, whyNot(r), false)
      return
    }
    const failed = typeof entry.failed === 'string' ? entry.failed : ''
    return failed ? sent(entry, 'failed', failed) : sent(entry)
  }

  /** A sleep, once the session is free (see the top of the file). */
  async function sleep(entry: ScheduleEntry, item: Item | undefined): Promise<void> {
    const now = Date.now()
    // Only the session it was asked for: targetOf does not follow a sleep to another one in its pane.
    if (!item) return wait(entry, now, 'gone', true)
    if (item.sleeping) {
      if (claim(entry.id, now)) await moved(entry, item, false)
      return
    }
    const ready = await readyToSleep(deps, item, { keepLimit: keepsLimit(entry) })
    if (!ready.ok) return ready.profile ? giveUp(entry, ready.why) : wait(entry, now, ready.why, false)
    if (!claim(entry.id, now)) return
    // herdr's status as just read, not the tick's: a turn that ended meanwhile is not "working".
    const asleep = await sleepSession(deps, { ...item, status: ready.status }).finally(() => deps.wake.forget())
    return asleep.ok ? moved(entry, { ...item, sleeping: true }, true) : retry(entry, asleep.error)
  }

  /**
   * A sleep done. One that is a move (`moveTo`, `board move --when-free`, #250): the session,
   * asleep now, moved to that profile (services/move.ts), and woken again when it was awake; the
   * log says how the move went. A move refused leaves it asleep, in the profile it was in.
   */
  async function moved(entry: ScheduleEntry, item: Item, wasAwake: boolean): Promise<void> {
    const id = typeof entry.moveTo === 'string' ? entry.moveTo : ''
    if (!id) {
      if (entry.self !== true) markPutToSleep(cfg, entry.key)
      return sent(entry)
    }
    const to = moveTarget(deps, id)
    const r =
      'error' in to
        ? { ok: false as const, error: to.error }
        : await moveAsleep(deps, item, to.profile, { wakeAfter: wasAwake })
    if (r.ok) return sent(entry, 'sent', `moved to ${id}${r.notes.length ? `: ${r.notes.join(', ')}` : ''}`)
    removeEntry(entry.id)
    logRun(record(entry, Date.now(), 'failed', cleanText(`not moved to ${id}: ${r.error}`, 300)))
  }

  /**
   * herdr-wake refused or failed: tried again in a while, RESTART_TRIES times in all. Then the
   * session hears why; one that could not be woken sleeps on (a message wakes it), and only the
   * log says so. The time is taken now: a sleep or a wake can take minutes to fail.
   */
  function retry(entry: ScheduleEntry, why: string, asleep = false, stuck?: StuckAs): void {
    const now = Date.now()
    const attempts = (numberOf(entry.attempts) ?? 0) + 1
    if (attempts < RESTART_TRIES) {
      updateEntry(entry.id, e => ({
        ...e,
        attempts,
        retryAt: now + 2 * tickMs(),
        step: asleep ? e.step : undefined,
        pendingSince: e.pendingSince ?? now,
        tried: now,
        why,
        claim: undefined,
        ...(stuck &&
          stretchFields(e, stuck.why ?? 'other', { now, step: 0, limit: stuckMs(), atOnce: stuck.atOnce === true })),
      }))
      return
    }
    if (!asleep) {
      giveUp(entry, why)
      return
    }
    removeEntry(entry.id)
    logRun(record(entry, now, 'failed', why))
  }

  /**
   * A restart that will not happen: the entry stays only to tell the session why, once it is
   * free. One the user asked for on the board is the user's to hear about (the log, a toast on
   * the page): the session did not ask, so nothing is typed into it. The reason comes from
   * herdr-wake too, and goes into a terminal: no control characters. A sleep that will not happen
   * is only logged too: the session it is for did not ask either.
   */
  function giveUp(entry: ScheduleEntry, reason: string): void {
    const why = cleanText(reason, 300)
    if (entry.by === 'user' || entry.kind === 'sleep') {
      removeEntry(entry.id)
      logRun(record(entry, Date.now(), 'failed', why))
      return
    }
    updateEntry(entry.id, e => {
      const { step, attempts, retryAt, tasksSince, claim, tried, ...rest } = e
      return { ...rest, failed: why }
    })
  }

  // Persist before crossing either transport. After a crash, even a missing
  // card is no longer proof that this prompt never reached the master.
  function reserveLane(entry: ScheduleEntry) {
    return !!updateEntry(entry.id, e =>
      e.key === entry.key &&
      e.laneRoute &&
      !e.laneRoute.attempted &&
      (e.claim as { pid: number } | undefined)?.pid === process.pid
        ? { ...e, laneRoute: { ...e.laneRoute, attempted: true } }
        : undefined,
    )
  }
  function laneRejected(entry: ScheduleEntry, now: number, r: Extract<RemoteSent | ActionResult, { ok: false }>) {
    if (!r.unsent && !r.deliveryUnknown) {
      if (r.wakeRefused) {
        laneFailure(entry, now, 'refused', r.error)
        return true
      }
      if (r.replaced || ('gone' in r && r.gone)) {
        laneFailure(entry, now, r.replaced ? 'gone' : 'missing')
        return true
      }
      if (r.wakeFailed || ('beforeSend' in r && r.beforeSend && r.offline)) {
        laneFailure(entry, now, 'offline')
        return true
      }
      if (r.busy || r.draft || r.dialog || r.asleep || r.code === 'file') {
        // Ordinary holds use the existing retry, draft and file rules.
        return !updateEntry(entry.id, e =>
          e.key === entry.key && e.laneRoute
            ? {
                ...e,
                laneRoute: { lane: e.laneRoute.lane, backup: !!e.laneRoute.backup, closed: !!e.laneRoute.closed },
              }
            : undefined,
        )
      }
    }
    laneFailure(entry, now, 'unknown')
    return true
  }
  function laneFailure(
    entry: ScheduleEntry,
    now: number,
    state: 'offline' | 'gone' | 'missing' | 'refused' | 'unknown',
    reason = '',
  ) {
    const route = entry.laneRoute
    if (!route) return
    const action = state === 'unknown' ? 'unknown' : routeAction(route, state === 'refused' ? 'gone' : state, now)
    if (state === 'refused') refusedThrough.set(entry.key, now)
    if (action === 'hold' && state === 'offline') {
      const { missingSince: _, ...away } = route
      updateEntry(entry.id, e =>
        e.key === entry.key
          ? { ...e, claim: undefined, tried: now, laneRoute: { ...away, since: route.since ?? now } }
          : undefined,
      )
      return
    }
    const roles = assignment(cfg.categories, route.lane)
    const from = entry.from
    if (
      !cfg.codexOnly &&
      action === 'backup' &&
      !route.backup &&
      roles?.master === entry.key &&
      roles.backup &&
      from &&
      roles.backup !== from.key &&
      roles.backup !== entry.key
    ) {
      const target = targetsOf(onBoard).find(t => t.key === roles.backup)
      const sender = onBoard.find(i => i.key === from.key)
      const next = onBoard.find(i => i.key === roles.backup)
      const allowed =
        !(route.closed || sender?.closed) ||
        (sender?.profile &&
          sender.profile === next?.profile &&
          sender.device === next.device &&
          sender.category === next.category &&
          sender.category === route.lane.split('/')[0])
      if (target && allowed && !sendBlocked(target)) {
        const message = messageEntry(target, entry.text, { ...from, device: entry.fromDevice ?? '' }, now)
        updateEntry(entry.id, e =>
          e.key === entry.key
            ? {
                ...message,
                id: e.id,
                ...(e.created && { created: e.created }),
                ...(e.attachments && { attachments: e.attachments }),
                laneRoute: { lane: route.lane, closed: !!route.closed, backup: true },
              }
            : undefined,
        )
        return
      }
    }
    // A refusal stays held until a fresh message or a manual wake (#1689).
    // A gap without a usable backup follows the ordinary gone wait policy.
    if (action !== 'unknown') {
      if (state === 'refused') return holdRefused(entry, now, reason)
      if (state === 'missing')
        return wait(entry, now, 'gone', true, {
          laneRoute: {
            lane: route.lane,
            closed: route.closed,
            backup: route.backup,
            missingSince: route.missingSince ?? now,
          },
        })
      if (state === 'offline') {
        updateEntry(entry.id, e =>
          e.key === entry.key ? { ...e, claim: undefined, tried: now, laneRoute: route } : undefined,
        )
        return
      }
    }
    const unknown = action === 'unknown'
    finish(entry, now)
    logRun(record(entry, now, unknown ? 'delivery-unknown' : 'failed'))
    if (from)
      tell(
        from,
        unknown
          ? `Delivery to ${route.lane} unconfirmed. No retry or forwarding.`
          : `No reachable recipient for ${route.lane}. Nothing sent.`,
        now,
        { alert: false },
      )
  }

  /**
   * Taken for this process, unless another board holds a fresh claim or it was handled already.
   * Legacy delivery is at least once; receipt-backed exports refuse replay after dispatch starts.
   * A legacy board that dies between typing the text and finish() leaves
   * its claim, and the run goes out again once that claim expires (CLAIM_MS). `extra` goes into
   * the entry with the claim (a restart's step).
   */
  function claim(id: string, now: number, extra: Record<string, unknown> = {}, expected?: ScheduleEntry): boolean {
    return !!updateEntry(id, e => {
      if (e.next > now) return undefined
      if (expected?.laneRoute && (expected.key !== e.key || expected.laneRoute.attempted !== e.laneRoute?.attempted))
        return undefined
      const held = e.claim as { pid: number; at: number } | undefined
      if (held && held.pid !== process.pid && now - held.at < CLAIM_MS) return undefined
      return { ...e, ...extra, claim: { pid: process.pid, at: now } }
    })
  }

  /** Gone out; `result` 'failed' for the note that a restart did not happen, `why` its reason. */
  function sent(entry: ScheduleEntry, result = 'sent', why?: string): void {
    const now = Date.now()
    if (entry.receipt) settleReport(entry, 'sent')
    // A default typed in is recorded as the default's (services/decisions.ts recordDefault).
    if (entry.decision !== undefined) recordDefault(entry, now, log)
    delivered.set(entry.id, entry.next)
    if (entry.asked) confirmSent(entry.asked)
    finish(entry, now)
    // It took something: what it did not take before is over (#1389). A sleep is not taken by it.
    if (entry.kind !== 'sleep') endStretch(entry.key)
    logRun(record(entry, now, result, why))
    if (entry.laneRoute?.backup && entry.from)
      tell(entry.from, `Delivered to backup ${entry.name || entry.key} for ${entry.laneRoute.lane}.`, now, {
        alert: false,
      })
  }

  /** After a run went out: a one-off goes, a cron entry moves on. */
  function finish(entry: ScheduleEntry, now = Date.now()): void {
    try {
      if (entry.cron) updateEntry(entry.id, e => settle(e, now, { lastRun: now, runs: (Number(e.runs) || 0) + 1 }))
      else removeEntry(entry.id)
      delivered.delete(entry.id)
    } catch (err) {
      log(`schedule ${entry.id}: ${messageOf(err)}`)
    }
  }

  // A call's results go into the log by their title: the report itself is the session's now.
  // A restart says who asked for it: the page tells the user how one of theirs went.
  const record = (entry: ScheduleEntry, at: number, result: string, why?: string): Record<string, unknown> => ({
    id: entry.id,
    key: entry.key,
    name: entry.name,
    text: entry.kind === 'call' || entry.kind === 'call-start' ? callTitle(entry.text) : entry.text,
    ...(entry.kind && { kind: entry.kind }),
    ...(entry.kind === 'restart' && { by: entry.by }),
    // The owner's thread entries this line carried (#1680): their thread says whether they arrived.
    ...(entry.ownerPosts?.length && { ownerPosts: entry.ownerPosts.map(({ thread, seq }) => ({ thread, seq })) }),
    cron: entry.cron,
    due: entry.next,
    at,
    result,
    why,
  })

  /**
   * Not sent this time: try again on the next tick, or log it as missed once the wait is over.
   * `gone`: its session is not on the board (none in its pane, or one in another profile).
   * `extra` goes into the entry (when background tasks began to hold a restart). `stuck`: what it says
   * of the session (#1389), where that is not `why`.
   */
  function wait(
    entry: ScheduleEntry,
    now: number,
    why: string,
    gone: boolean,
    extra: Record<string, unknown> = {},
    stuck: StuckAs = {},
  ): void {
    // Only time spent trying counts: a gap (the board was off) is not waiting. Nor is a usage limit's
    // wait, which ends by itself and may outlast scheduleWaitMin (a 5-hour or a weekly one).
    const step = why === LIMIT_WHY ? 0 : watchedSince(entry, now)
    const waited = (Number(entry.waited) || 0) + step
    // Its own words only where they are the board's (`gone`: another profile's session in its pane).
    const say = stuck.why ?? (gone ? why : sayable(why))
    if (endsStretch(say) && entry.stuckSince !== undefined) endStretch(entry.key)
    if (waited < patience()) {
      updateEntry(entry.id, e => ({
        ...e,
        ...extra,
        ...(why === 'attachment'
          ? NO_STRETCH
          : stretchFields(e, say, { now, step, limit: stuckMs(), atOnce: stuck.atOnce === true })),
        // A line on a stuck session (#1389) is worth one wake that fails, not one a tick: then it waits.
        ...(e.alert === true && stuck.atOnce && { noWake: true }),
        pendingSince: e.pendingSince ?? now,
        tried: now,
        waited,
        why,
        claim: undefined,
      }))
      return
    }
    const goneRuns = gone ? (Number(entry.gone) || 0) + 1 : 0
    const drop = !entry.cron || goneRuns >= GONE_RUNS
    const last = getEntry(entry.id)
    if (drop && entry.kind === CONTINUATION_KIND) settleContinuation(entry, 'missed')
    if (drop) removeEntry(entry.id, 'missed')
    else
      updateEntry(entry.id, e =>
        settle(e, now, { missed: (Number(e.missed) || 0) + 1, ...(goneRuns && { gone: goneRuns }) }),
      )
    logRun({
      ...record(entry, now, entry.cron && drop ? 'dropped' : 'missed', why),
      ...(entry.cron && drop && { n: goneRuns }),
    })
    // The Codex it was for never answered to it (#1342); one at work or in a dialog all that time is there.
    const own = drop && toldWhenLost(entry, why)
    // A repeating one that only moves to its next time is not to be sent again (#1389).
    if (drop) givenUp(last, now, own)
    if (own) tellLost(entry, now)
    if (drop && Array.isArray(entry.ownerPosts) && entry.ownerPosts.length && threadsConfig(cfg.threads)) {
      if (recordOwnerPostFailure(entry, why, now, log)) onChange()
    }
    if (drop && verdictMissed(entry, threadsConfig(cfg.threads), now, log)) onChange()
    if (drop) lineMissed(entry, threadsConfig(cfg.threads), log)
  }

  /**
   * The Codex of a node an entry is for has its session id by now (#1407): from here on that says which it is, as
   * for one of this computer.
   */
  function follow(entry: ScheduleEntry, session: string, state: Partial<ScheduleEntry> = {}): void {
    const at = parseNodeKey(entry.key)
    if (!at) return
    const key = nodeKey(at.device, session)
    const name = remoteItems?.().find(i => i.key === key)?.name
    updateEntry(entry.id, ({ codexRun: _, ...e }) => ({ ...withoutStretch(e), ...state, key, ...(name && { name }) }))
  }

  /** Share Codex's persisted digest and time window. Only the journal used for the lookup differs. */
  function holdAgyDelivery(entry: ScheduleEntry, typed: CodexTyped): boolean {
    const held = updateEntry(entry.id, e =>
      e.next === entry.next && e.key === entry.key && (e.claim as { pid: number } | undefined)?.pid === process.pid
        ? {
            ...e,
            pendingSince: e.pendingSince ?? typed.at,
            why: CODEX_DELIVERY_UNKNOWN,
            agyPending: true,
            codexTyped: typed,
          }
        : undefined,
    )
    if (held && !parseNodeKey(entry.key)) typedAgain(held, typed)
    return !!held
  }

  /**
   * Persist before submitting. After a crash or an uncertain result it is never typed again: lookAgain settles
   * it by `typed`, what goes in and when.
   */
  function holdCodexDelivery(entry: ScheduleEntry, now: number, typed: CodexTyped): boolean {
    return !!updateEntry(entry.id, e => ({
      ...e,
      pendingSince: e.pendingSince ?? now,
      why: CODEX_DELIVERY_UNKNOWN,
      codexTyped: typed,
    }))
  }

  /**
   * What `entry` had typed went in, or may have: for an equal text typed into that session before it, what shows
   * from then on is no proof. One that was turned away (a draft, a busy session) ends no such time.
   */
  function typedAgain(entry: ScheduleEntry, typed: CodexTyped, among = listEntries()): void {
    for (const e of among) {
      if (e.why !== CODEX_DELIVERY_UNKNOWN || e.id === entry.id || e.key !== entry.key) continue
      const before = typedOf(e)
      // Codex's is looked for by its words (#1786), agy's by the whole text.
      const equal = before.digest === typed.digest || (!e.agyPending && !!before.words && before.words === typed.words)
      if (equal && before.at < typed.at && typed.at < (before.until ?? Infinity))
        updateEntry(e.id, x => ({ ...x, codexTyped: { ...before, until: typed.at } }))
    }
  }

  /** What was typed for a held entry; for one held by an older version, what it would have typed then. */
  function typedOf(entry: ScheduleEntry): CodexTyped {
    const at = numberOf(entry.pendingSince) ?? entry.next
    return (entry.codexTyped as CodexTyped | undefined) ?? codexTyped(promptOf(entry, at), null, at)
  }

  /** A held delivery that a run, another look or another board has in hand now. */
  function onItsWay(held: ScheduleEntry, now: number): boolean {
    const claimed = held.claim as { pid: number; at: number } | undefined
    if (held.next > now || looking.has(held.id) || flying.has(held.key) || delivered.get(held.id) === held.next)
      return true
    return !!claimed && claimed.pid !== process.pid && now - claimed.at < CLAIM_MS
  }

  /**
   * A delivery to Codex or agy (#1151, #1725), looked for again in the journal, where a
   * session that had to resume first writes it later. Found: sent. Not found for CODEX_SETTLE_MS: over, its
   * sender told once. It is never typed again. `boardNow`: the sessions, collected once for a tick's looks.
   */
  function lookAgain(held: ScheduleEntry, boardNow: () => Promise<Item[]>): void {
    looking.add(held.id)
    settleDelivery(held, boardNow)
      .then(settled => {
        if (settled) onChange()
      })
      .catch(err => log(`schedule ${held.id}: ${messageOf(err)}`))
      .finally(() => looking.delete(held.id))
  }

  async function settleDelivery(held: ScheduleEntry, boardNow: () => Promise<Item[]>): Promise<boolean> {
    const at = parseNodeKey(held.key)
    if (at && remote?.()?.deviceState?.(at.device) === 'offline') return false
    // Typed into a node's Codex as its first prompt: from the next tick looked for by the session id it got (#1407).
    if (held.codexRun && at) {
      const named = await remote?.()?.codexNow?.(held.key, held.codexRun)
      if (named) {
        follow(held, named)
        return true
      }
    }
    // As it is now: typedAgain may have ended its time a moment ago.
    const typed = typedOf(getEntry(held.id) ?? held)
    const target = async () => targetOf(held, await boardNow(), () => undefined).item
    // A session's card is keyed by its id, which says it also when the session has left the board.
    const key = at?.key ?? held.key
    const agy = held.agyPending === true
    let took: boolean | undefined
    if (agy) took = !!held.codexTyped && (await agyTookIn(held.key, typed))
    else {
      const session = typed.session ?? (isCodexSession(key) ? key : (await target())?.session)
      took = session ? await tookIn(held.key, { ...typed, session }) : false
    }
    if (took === undefined) return false
    const waited = Date.now() - typed.at
    const limit = knobMs(agy ? 'BOARD_AGY_SETTLE_MS' : 'BOARD_CODEX_SETTLE_MS', CODEX_SETTLE_MS)
    if (!took) {
      if (waited < limit) return false
      const status = (await target())?.status
      if ((status === 'working' || status === 'blocked') && waited < patience()) return false
    }
    // Cancelled, or settled by another board, meanwhile.
    const entry = getEntry(held.id)
    if (stopped || entry?.why !== CODEX_DELIVERY_UNKNOWN || entry.next !== held.next) return false
    const failed = typeof entry.failed === 'string' ? entry.failed : ''
    // An equal prompt submitted during a remote lookup may have closed this receipt window.
    if (agy && (flying.has(entry.key) || typedOf(entry).until !== typed.until)) return false
    if (took) sent(entry, failed ? 'failed' : 'sent', failed || undefined)
    // The restart itself is done: only its note was not seen.
    else if (!agy && entry.kind === 'restart')
      sent(entry, failed ? 'failed' : 'sent', failed || 'its note was not confirmed')
    else unconfirmed(entry, Date.now(), agy ? undefined : waited)
    return true
  }

  function agyTookIn(key: string, typed: CodexTyped): Promise<boolean | undefined> | boolean {
    if (!typed.session) return false
    if (parseNodeKey(key)) return remote?.()?.agyReceipt?.(key, typed.digest, typed) ?? false
    return deps.agy.userInputAt(typed.session, typed.digest, typed.at, typed.until) !== undefined
  }

  function tookIn(key: string, typed: CodexTyped): Promise<boolean | undefined> | boolean {
    if (parseNodeKey(key)) return remote?.()?.codexReceipt?.(key, typed) ?? false
    return codexTookIn(deps.codex.transcriptPath(typed.session ?? null), typed)
  }

  /** A delivery to Codex or agy nothing confirms (#1151, #1725): the entry ends, a repeating one goes on to its next time. */
  function unconfirmed(entry: ScheduleEntry, now: number, waited?: number): void {
    if (entry.cron) updateEntry(entry.id, e => settle(e, now, { missed: (Number(e.missed) || 0) + 1 }))
    else removeEntry(entry.id, 'missed')
    logRun(record(entry, now, CODEX_DELIVERY_UNKNOWN))
    if (Array.isArray(entry.ownerPosts) && entry.ownerPosts.length && threadsConfig(cfg.threads))
      recordOwnerPostFailure(entry, CODEX_DELIVERY_UNKNOWN, now, log)
    const from = sentBy(entry)
    // One of its own is in the log: a line on it would go the same way.
    if (!from || from.key === entry.key || entry.alert === true) return
    const text = entry.text.length > 200 ? `${entry.text.slice(0, 200)}…` : entry.text
    const name = entry.name || entry.key
    tell(
      from,
      waited === undefined
        ? t('sched.agyUnconfirmed.told', { name, text })
        : t('sched.codexUnconfirmed.told', { name, after: span(waited, t), text }),
      now,
    )
    log(`schedule: ${from.name || from.key} told: its message to ${entry.name || entry.key} was not confirmed`)
  }

  /**
   * Waiting for wake (safeguard 14): tried again on the next tick, the wait not counted and the
   * session not gone, so it is never missed nor dropped for this; a restart keeps its step.
   */
  function hold(entry: ScheduleEntry, now: number): void {
    updateEntry(entry.id, e => ({
      ...e,
      ...stretchFields(e, 'wake', { now, step: watchedSince(entry, now), limit: stuckMs() }),
      pendingSince: e.pendingSince ?? now,
      tried: now,
      why: 'wake',
      claim: undefined,
    }))
  }

  /**
   * Waiting for an offline node (#695): tried again on the next tick or when the node comes back,
   * the wait not counted and the session not marked gone, so it is never missed nor dropped while
   * the device is away. Records a held notice once per hold transition for owner thread posts (#693).
   */
  function holdNode(entry: ScheduleEntry, now: number): boolean {
    let became = false
    updateEntry(entry.id, e => {
      const held = e.claim as { pid: number; at: number } | undefined
      if (held && held.pid !== process.pid && now - held.at < CLAIM_MS) return undefined
      became = e.why !== NODE_OFFLINE_WHY
      return {
        ...e,
        pendingSince: e.pendingSince ?? now,
        tried: now,
        why: NODE_OFFLINE_WHY,
        claim: undefined,
      }
    })
    if (became && Array.isArray(entry.ownerPosts) && entry.ownerPosts.length && threadsConfig(cfg.threads)) {
      if (recordOwnerPostFailure(entry, 'node-offline', now, log)) onChange()
    }
    return became
  }

  /**
   * End a remote entry immediately as missed (revoked or forgotten device, or session gone from
   * the node's payload after it returns, #695).
   */
  function endRemote(entry: ScheduleEntry, now: number, why: string, own = false): boolean {
    const ended = removeEntry(entry.id, 'missed')
    if (ended) {
      givenUp(ended, now, own)
      logRun(record(entry, now, 'missed', why))
      if (Array.isArray(entry.ownerPosts) && entry.ownerPosts.length && threadsConfig(cfg.threads)) {
        if (recordOwnerPostFailure(entry, why, now, log)) onChange()
      }
    }
    return !!ended
  }

  /** Who hears of stuck sessions beside the senders: read anew for each line, as the day's session changes (#1447). */
  const picked = (): Picked => ({
    alertTo: wakeConfig(cfg.wake).alertTo,
    day: dayOn(onBoard, device => remote?.()?.deviceState?.(device) === 'online'),
  })

  /** An entry thrown away (#1389): who was to hear that it waits hears that. `own`: its sender is told by tellLost. */
  function givenUp(entry: ScheduleEntry | null, now: number, own = false): void {
    if (entry) tellGivenUp(entry, { items: onBoard, ...picked(), own, now, log })
  }

  /** The Codex a message was queued for is gone, or another one has its pane (#1342): missed at once, its sender told. */
  function lost(entry: ScheduleEntry, now: number): void {
    if (endRemote(entry, now, 'gone', true)) tellLost(entry, now)
  }

  /** How a message given back to its sender began. */
  const startOf = (text: string): string => (text.length > 200 ? `${text.slice(0, 200)}…` : text)

  /** Refused for an agy quota, on its first try (#1791): its sender, or who pinged the session in a thread, hears that. */
  function tellRefused(entry: ScheduleEntry, item: Item | undefined, now: number): void {
    const from = sentBy(entry)
    const access = item?.lostAccess
    if (!from || from.key === entry.key || !access || entry.kind === CONTINUATION_KIND) return
    const name = item.name || entry.name || entry.key
    try {
      const why = lostAccessLine(access, null, t, now)
      tell(from, t('sched.agyQuota.told', { name, why, text: startOf(entry.text) }), now)
      log(`schedule: ${from.name || from.key} told: its message was refused for the quota of ${name}`)
    } catch (err) {
      log(`schedule: telling ${from.name || from.key}: ${messageOf(err)}`)
    }
  }

  function tellLost({ from, name, key, by, text }: ScheduleEntry, now: number): void {
    if (!from || from.key === key || by === 'user') return
    try {
      tell(from, t('sched.codexGone.told', { name: name || key, text: startOf(text) }), now)
      log(`schedule: ${from.name || from.key} told: its message did not reach the Codex it was for (${name || key})`)
    } catch (err) {
      log(`schedule: telling ${from.name || from.key}: ${messageOf(err)}`)
    }
  }

  /** A line for whoever sent an entry, once it is free; a sleeping one is not woken for it. */
  function tell(from: SessionRef, text: string, now: number, more: { behind?: string; alert?: false } = {}): void {
    addEntry(
      {
        key: from.key,
        name: from.name,
        text,
        at: now,
        next: now,
        idle: true,
        noWake: true,
        by: 'agent',
        alert: true,
        ...more,
      },
      { overCap: true },
    )
  }

  /**
   * What waits for a conversation a MokuPilot day had before goes to the one it has now (#1498), as the
   * day's watches and threads do (services/day-watches.ts), with threads on or off. Each keeps its id, so
   * it goes once; a retry-safe report's receipt says where it went (#1537). What a session that is still on
   * the board waits for stays its own. How many went, or ended as sent there already.
   */
  function followDay(all: readonly ScheduleEntry[]): number {
    for (const i of onBoard) if (i.day) days.add(i.key)
    const there = new Set(onBoard.flatMap(i => [i.key, i.session ?? '']))
    const threads = !!threadsConfig(cfg.threads)
    // A line on what waits for the owner goes with its watch, or not at all (work-threads.ts carryWatches).
    const left = all.filter(e => !there.has(e.key) && followsDay(e) && !(threads && e.by === 'asks'))
    if (!left.length) return 0
    const now = Date.now()
    let moved = 0
    let ended = 0
    let receipts = true
    /** A retry-safe report goes with its receipt or not at all (#1537); one failure is enough for a tick. */
    const receiptGoes = (e: ScheduleEntry, to: string): boolean => {
      if (!receipts || e.claim) return false
      try {
        const how = followReport(e, to)
        if (how === 'there') {
          removeEntry(e.id)
          logRun(record(e, now, 'cancelled', 'sent there already'))
          ended++
        }
        return how === 'goes'
      } catch (err) {
        receipts = false
        log(`schedule ${e.id}: ${messageOf(err)}`)
        return false
      }
    }
    for (const day of onBoard) {
      if (!day.day || !day.session) continue
      const before = moved
      const from = new Set(day.device ? day.dayFrom : dayPredecessors(day.session))
      for (const waits of left) {
        const { id, key } = waits
        if (!from.has(key) || (waits.receipt && !receiptGoes(waits, day.key))) continue
        const went = updateEntry(id, e => {
          const next = e.claim ? undefined : rekeyMovedEntry(e, key, day.key, { name: day.name })
          return (
            next && {
              ...next,
              // Not the conversation's own pending line, which its next event replaces.
              ...((e.by === 'threads' || e.by === 'asks') && { by: CARRIED_BY }),
              ...(e.next <= now && { why: DAY_AWAY_WHY, pendingSince: e.pendingSince ?? now }),
            }
          )
        })
        if (went) moved++
      }
      if (moved > before)
        log(`schedule: ${moved - before} entries of the day's earlier conversations go to ${day.name || day.key}`)
    }
    return moved + ended
  }

  /**
   * A `noWake` entry for a sleeping session: tried again on the next tick, the wait not counted,
   * so it is never missed for this; it goes once the session is awake. `why`: another wait of that kind.
   */
  function untilAwake(entry: ScheduleEntry, now: number, why = 'asleep'): void {
    updateEntry(entry.id, e => ({
      ...e,
      ...NO_STRETCH,
      pendingSince: e.pendingSince ?? now,
      tried: now,
      why,
      claim: undefined,
    }))
  }

  /** One for a MokuPilot day that is away (#1498): written once, and due at every tick until the day is back. */
  function holdForDay(entry: ScheduleEntry, now: number): void {
    if (entry.why !== DAY_AWAY_WHY || entry.claim) untilAwake(entry, now, DAY_AWAY_WHY)
  }

  /** A cron entry after a run: its next time, the waiting fields cleared. */
  function settle(e: ScheduleEntry, now: number, counts: Record<string, unknown>): ScheduleEntry | undefined {
    const { pendingSince, tried, waited, why, claim, gone, draftId, draftSince, held, told, codexTyped: _, ...left } = e
    if (left.agyPending) delete left.agyPending
    // On the owner's clock (#806): config.json's time.zone, else this computer's.
    const next = e.cron ? nextRun(e.cron, now, scheduleZone(cfg.time)) : null
    // Missed, and due again soon: still the stretch it was told in (#1389).
    const rest = 'missed' in counts && next !== null && next - now <= STUCK_MS ? left : withoutStretch(left)
    // null deletes the file; the store's type only names the "no change" case.
    return (next === null ? null : { ...rest, ...counts, next }) as ScheduleEntry | undefined
  }

  // The next tick comes at the soonest due time, or after tickMs at the latest.
  function plan(ms: number): void {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(loop, Math.max(50, ms))
  }
  async function loop(): Promise<void> {
    await tick()
    const now = Date.now()
    // An archived session whose pane is to close counts as an entry.
    const closing = listArchive()
      .filter(r => r.state === 'closing')
      .map(r => r.closeAt)
    // A watch's next check counts while watches are on.
    const checks = watchesConfig(cfg.watches) ? listWatches().map(w => w.next) : []
    const soonest = Math.min(...[...listEntries().map(e => e.next), ...closing, ...checks].filter(at => at > now))
    plan(Math.min(tickMs(), soonest - now + 50))
  }
  // A new entry, or a session put in the archive, may be due sooner than the next tick.
  const watchers: FSWatcher[] = []
  let watchTimer: ReturnType<typeof setTimeout> | undefined
  for (const dir of [scheduleDir(), archiveDir()]) {
    try {
      mkdirSync(dir, { recursive: true })
      const watcher = watch(dir, () => {
        clearTimeout(watchTimer)
        watchTimer = setTimeout(() => plan(0), 300)
      })
      // On Windows a watched folder that is deleted errors (EPERM); unhandled, that ends the
      // board. The ticks go on without it.
      watcher.on('error', () => watcher.close())
      watchers.push(watcher)
    } catch {}
  }
  plan(1000)

  return {
    stop() {
      stopped = true
      watches.stop()
      clearTimeout(timer)
      clearTimeout(watchTimer)
      for (const w of watchers) w.close()
    },
    pause() {
      paused = true
      clearTimeout(timer)
    },
    resume() {
      if (stopped || !paused) return
      paused = false
      plan(0)
    },
    wakeDevice(device) {
      if (stopped || !heldDevices.has(device)) return
      wokenDevices.add(device)
      plan(0)
    },
    wakeDevices() {
      if (stopped || !heldDevices.size) return
      for (const device of heldDevices) wokenDevices.add(device)
      plan(0)
    },
  }
}

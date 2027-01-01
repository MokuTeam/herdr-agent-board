import { blocked, scope, unavailable } from '../core/agent-policy.ts'
// What the board can do to a session, shared by the terminal board and the web board. Each
// returns { ok: true } or { ok: false, error } with a message for the user.

import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { readCard } from '../adapters/cards.ts'
import {
  agentGet,
  asAgent,
  type HerdrAgent,
  type HerdrSnapshot,
  herdr,
  herdrText,
  nativeBoardSid,
  paneTerminals,
  snapshot,
} from '../adapters/herdr.ts'
import { currentDay, reportToDay } from '../adapters/mokupilot-day.ts'
import { pause } from '../adapters/pacing.ts'
import { possibleProfilePanes, provenProfilePanes } from '../adapters/profile-panes.ts'
import { boardOnPath } from '../adapters/resume-report.ts'
import { listEntries } from '../adapters/schedule-store.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { peekAgySleepers, peekPiSleepers, peekWakeSessions, wakeCodexFile, wakeLog } from '../adapters/wake-files.ts'
import { cliWakeHerdr } from '../adapters/wake-herdr.ts'
import { canSendNowAgent } from '../core/agent-send.ts'
import { AGY_AGENT, isAgyItem } from '../core/agy.ts'
import { attentionOf, claudeTurnStopped } from '../core/board.ts'
import { hasClosedProfile } from '../core/closed-view.ts'
import { CODEX_AGENT, codexInputReady, codexOpenElsewhere, isCodexItem, isCodexSession } from '../core/codex.ts'
import { agyDraft } from '../core/dialogs/agy-dialogs.ts'
import { codexChoiceDialog, codexDraft, codexKeyedDialog } from '../core/dialogs/codex-input.ts'
import { choiceDialog, inputDraft, limitWait, stillPasting, stripAnsi } from '../core/dialogs/input-box.ts'
import { piDraft } from '../core/dialogs/pi-dialogs.ts'
import { parseDialog } from '../core/dialogs/questions.ts'
import { itemProfile } from '../core/item-profile.ts'
import { t } from '../core/lang.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { sameDir } from '../core/launch/names.ts'
import { boardNotice } from '../core/notices.ts'
import { onServer } from '../core/on-server.ts'
import { isPiItem, PI_AGENT, piTurnOver } from '../core/pi.ts'
import {
  absoluteProfileDir,
  defaultProfileDir,
  mayWake,
  type ProfileSet,
  profileForDir,
  profileLabel,
} from '../core/profiles.ts'
import { LIMIT_WHY } from '../core/schedule-rules.ts'
import { waitWords } from '../core/start-gate.ts'
import { holdsFor, namesImage } from '../core/typed-in.ts'
import type { AgentStatus, Config, Item } from '../core/types.ts'
import { wakeConfig } from '../core/wake/config.ts'
import type { FreedPlace } from '../core/wake/freed.ts'
import { wakeOffByKey } from '../core/wake/mode.ts'
import { canWake, plainProfile } from '../core/wake/rules.ts'
import { RESUME_REFUSED } from '../core/wake/screens.ts'
import { markPutToSleep } from '../entrypoints/thread-turn-hook.ts'
import { herdrWakeAnswers, type SleepProvider } from '../integrations/herdr-wake.ts'
import { raiseTerminal } from '../integrations/terminal-window.ts'
import type { BoardWake } from '../integrations/wake.ts'
import { readyAgyDraft, submitAgy } from './agy-delivery.ts'
import { type AgyWayPane, type AgyWayTiming, agyWayHeld, clearAgyWay } from './agy-way.ts'
import { submitCodexReminder } from './codex-delivery.ts'
import type { Deps } from './deps.ts'
import { holdsItsLine, settlePaste } from './paste.ts'
import { awayRefusal } from './switch-held.ts'
import { cancelTeachDialog } from './teach-dialog.ts'
import { defaultAgyOps, retryCodexLock, wakeAgy } from './wake/agy.ts'
import { defaultCodexOps } from './wake/codex.ts'
import { followFiles } from './wake/follow.ts'
import { PROFILE_NOT_PLAIN, type WakeOutcome, wakeInPane } from './wake/pane-ops.ts'
import { defaultPiOps, readPiTail, wakePi } from './wake/pi.ts'
import { defaultTabOps, openTab } from './wake/tabs.ts'

/**
 * `busy` (plus `dialog` or `draft`) says send refused because the session is occupied, not broken.
 * `code: 'stale'` with `dialog`: herdr says it waits in a dialog, but its screen shows none (#164).
 * A wake refused because wake is slow to answer (it may be waking that very session: nothing was
 * typed) says `wakeBusy`; the board's own wake that failed on a herdr call says `herdrDown`. A
 * reminder waits for either without counting the wait (services/scheduler.ts). `wakeFailed` (#1389):
 * a wake ran and the session did not come back, or one the board may not make; any other refusal of a
 * sleeping session is no word on the session itself. `draftId`: with
 * `draft`, for a Claude session, what the unsent text in its input box is (heldDraft), so a wait can
 * tell the same text from a new one. `unsent` (#1327): the message is typed into the input box and stays there, its
 * Enter did not go through; it is not typed again (`deliveryUnknown` as well).
 */
export type ActionResult =
  | { ok: true; pane?: string; codexDeliveryConfirmed?: true; agyQueued?: true }
  | {
      ok: false
      error: string
      busy?: boolean
      dialog?: boolean
      draft?: boolean
      draftId?: string
      /** Held, with `busy`: Claude waits there for its usage limit to reset, so nothing but the user's own goes in. */
      limit?: true
      unsent?: true
      code?: 'stale' | 'file'
      wakeBusy?: boolean
      herdrDown?: boolean
      wakeFailed?: true
      wakeRefused?: true
      /** Held asleep for a move to another device (#1529): a reminder waits, uncounted, until that is over. */
      asleep?: true
      unsupported?: boolean
      deliveryUnknown?: true
      /** Another Codex is in the pane of the one it was for (`codexRun`, #1342): nothing typed, now or later. */
      replaced?: true
      /** What it was to answer is not open any more (`stillOpen`, #1402): nothing typed, now or later. */
      closed?: true
    }

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** A wake of the board's own that ran and did not bring the session back. */
const notWoken = (name: string, why: string): ActionResult => ({
  ok: false,
  wakeFailed: true,
  ...(why === RESUME_REFUSED && { wakeRefused: true as const }),
  error: t('err.wake', { name, why }),
})

// What the unsent text in an input box is, to tell the same text from another across tries (#1327): a
// fingerprint with a salt of this process alone, so it tells nothing of the text to whoever reads it in
// a schedule file or the page (a board that restarts counts the same text anew), spaces ignored (a
// pane resized wraps it differently).
const DRAFT_SALT = randomBytes(16)
const heldDraft = (draft: string | null): { draftId?: string } =>
  draft
    ? { draftId: createHash('sha256').update(DRAFT_SALT).update(draft.replace(/\s+/g, '')).digest('hex').slice(0, 16) }
    : {}

/** The new wake (integrations/wake.ts), which says whether it answers; herdr-wake's provider does not. */
const isBoardWake = (w: SleepProvider): w is BoardWake => 'reach' in w

/**
 * The new wake while the board talks to it (call 4: on, and its start ran), else null: the old
 * path. With wake off nothing is looked at, so the old path asks nothing new.
 */
function newWake(deps: Pick<Deps, 'cfg' | 'wake'>): BoardWake | null {
  if (!wakeConfig(deps.cfg.wake).enabled) return null
  const w = deps.wake
  return isBoardWake(w) ? w : null
}

/** Whether the wake the board talks to puts pi sessions to sleep (#178): the board's own; the separate plugin does not. */
export const wakeSleepsPi = (deps: Pick<Deps, 'cfg' | 'wake'>): boolean => newWake(deps) !== null

/** Whether the wake the board talks to puts Antigravity (`agy`) sessions to sleep (#631): the board's own; the separate plugin does not. */
export const wakeSleepsAgy = (deps: Pick<Deps, 'cfg' | 'wake'>): boolean => newWake(deps) !== null

/**
 * An Antigravity (`agy`) session can be woken (#631): `board` on PATH, which `board resume --agy`
 * runs, and its conversation still on disk.
 */
function canWakeAgy(deps: Deps, item: Pick<Item, 'name'> & Partial<Pick<Item, 'session'>>): WakeGuard {
  if (!boardOnPath()) return { ok: false, refused: true, error: t('err.canWake.board', { name: item.name }) }
  if (!item.session || !deps.agy.hasConversation(item.session))
    return { ok: false, refused: true, error: t('err.agyConversationGone', { name: item.name }) }
  return { ok: true }
}

/**
 * The pane the session runs in already, as `snap` shows it: woken while this wake waited for its turn (by
 * the other board, by wake, by hand). It is not started a second time on its file then.
 */
const upIn = (snap: HerdrSnapshot, agent: string, session: Item['session']): string | undefined =>
  session
    ? snap.panes.find(p => p.agent === agent && p.agent_session?.value?.toLowerCase() === session.toLowerCase())
        ?.pane_id
    : undefined

/**
 * The board wakes a sleeping `agy` session itself, as wake does (`services/wake/agy.ts`), while
 * wake does not answer: from `wake-agy.json` (read only), in its own pane or a new tab.
 */
function wakeAgyHere(deps: Deps, item: Item): Promise<ActionResult> {
  return inTurnHere(deps, item, () => wakeAgyHereNow(deps, item))
}

async function wakeAgyHereNow(deps: Deps, item: Item): Promise<ActionResult> {
  const codex = isCodexItem(item)
  const sleeper = item.session ? peekAgySleepers(codex ? wakeCodexFile() : undefined)[item.session] : undefined
  if (!sleeper) return { ok: false, error: t('err.wake', { name: item.name, why: t('err.sleep.unknownToWake') }) }
  const timeoutMs = wakeConfig(deps.cfg.wake).wakeTimeoutSec * 1000
  try {
    const snap = await snapshot()
    // A Codex that is up already is found by wakeAgy itself, by its session too.
    const up = codex ? undefined : upIn(snap, AGY_AGENT, item.session)
    if (up) return { ok: true, pane: up }
    const outcome = await wakeAgy(
      codex ? defaultCodexOps(cliWakeHerdr, deps.codex) : defaultAgyOps(cliWakeHerdr, deps.agy),
      sleeper,
      snap,
      {
        timeoutMs,
        closedProfiles: hasClosedProfile({ profiles: deps.cfg.profiles }),
        log: text => deps.log(`wake: ${text}`),
      },
    )
    if (!outcome.ok) {
      deps.log(`wake: ${item.name} (${codex ? CODEX_AGENT : AGY_AGENT}) did not wake: ${outcome.error}`)
      return notWoken(item.name, outcome.error)
    }
    deps.log(`wake: woke ${item.name} (${codex ? CODEX_AGENT : AGY_AGENT}) in ${outcome.pane} from the board`)
    return { ok: true, pane: outcome.pane }
  } catch (err) {
    const why = messageOf(err)
    deps.log(`wake: ${item.name} (${codex ? CODEX_AGENT : AGY_AGENT}) did not wake: ${why}`)
    return { ok: false, herdrDown: true, error: t('err.wake', { name: item.name, why }) }
  }
}

/**
 * A sleeping pi session can be woken (#178): `board` on PATH, which the wake line runs, and its
 * session file still there.
 */
function canWakePi(item: Pick<Item, 'name'> & Partial<Pick<Item, 'session'>>): WakeGuard {
  if (!boardOnPath()) return { ok: false, refused: true, error: t('err.canWake.board', { name: item.name }) }
  if (!item.session || !existsSync(item.session))
    return { ok: false, refused: true, error: t('err.piFileGone', { name: item.name }) }
  return { ok: true }
}

/**
 * The board wakes a sleeping pi session itself, as wake does (services/wake/pi.ts), while wake
 * does not answer: from wake's pi file (read only), in its own pane or a new tab. Where it woke is
 * in the answer; wake's next round, once it answers, forgets the sleeper.
 */
function wakePiHere(deps: Deps, item: Item): Promise<ActionResult> {
  return inTurnHere(deps, item, () => wakePiHereNow(deps, item))
}

async function wakePiHereNow(deps: Deps, item: Item): Promise<ActionResult> {
  const sleeper = item.session ? peekPiSleepers()[item.session] : undefined
  if (!sleeper) return { ok: false, error: t('err.wake', { name: item.name, why: t('err.sleep.unknownToWake') }) }
  const timeoutMs = wakeConfig(deps.cfg.wake).wakeTimeoutSec * 1000
  try {
    const snap = await snapshot()
    const up = upIn(snap, PI_AGENT, item.session)
    if (up) return { ok: true, pane: up }
    const outcome = await wakePi(defaultPiOps(cliWakeHerdr), sleeper, snap, {
      timeoutMs,
      closedProfiles: hasClosedProfile({ profiles: deps.cfg.profiles }),
      log: text => deps.log(`wake: ${text}`),
    })
    if (!outcome.ok) return notWoken(item.name, outcome.error)
    deps.log(`wake: woke ${item.name} (pi) in ${outcome.pane} from the board`)
    return { ok: true, pane: outcome.pane }
  } catch (err) {
    return { ok: false, herdrDown: true, error: t('err.wake', { name: item.name, why: messageOf(err) }) }
  }
}

/** A sleeper from wake's session file while wake is off: the board wakes it itself (call 28, H1). */
const offFileSleeper = (cfg: Config, item: Partial<Pick<Item, 'fromFile'>>): boolean =>
  item.fromFile === true && !wakeConfig(cfg.wake).enabled

/**
 * The folder and the `--profile` id the board's own wake, and its guard, take for a session: its
 * profile as the board knows it (core/item-profile.ts), else as wake's session file has it for its
 * pane (read only: the wake process is the file's one writer); an entry without a folder is the
 * default folder's, as the old plugin read only that one (services/wake/engine.ts). As the wake
 * process does, a default folder's id that is not a plain word stays off the line: `board resume`
 * then takes the folder from the session's card.
 */
function wakeTarget(
  item: Pick<Item, 'pane' | 'profile' | 'profileFolder'> & Partial<Pick<Item, 'session'>>,
  set: ProfileSet,
): { dir: string | null; profile: string | null } {
  const line = (dir: string, id: string | null) => ({
    dir,
    profile: id && !plainProfile(id) && sameDir(dir, defaultProfileDir(homedir())) ? null : id,
  })
  const own = itemProfile(item, set.list)
  if (own) return line(own.dir, own.id)
  if (item.profileFolder) return line(item.profileFolder, profileForDir(set.list, item.profileFolder)?.id ?? null)
  // One whose pane wake closed is under its session id (#204).
  const key = item.pane || item.session
  const entry = key ? peekWakeSessions()[key] : undefined
  if (!entry || entry.session !== item.session) return { dir: null, profile: null }
  const dir = entry.profileDir ?? defaultProfileDir(homedir())
  // The id the profile has now, as the wake process takes it: the entry's may be from before a rename.
  return line(dir, profileForDir(set.list, dir)?.id ?? null)
}

/**
 * Call 19 with the board's own or the new wake, which set the session's profile themselves: the
 * "can wake" rule (safeguard 10): `board` on PATH, the session's profile folder known, its
 * transcript in that folder; and a profile id the wake line can carry.
 */
function canWakeAgain(
  deps: Deps,
  item: Pick<Item, 'name' | 'pane' | 'profile' | 'profileFolder'> & Partial<Pick<Item, 'session' | 'cwd'>>,
  set: ProfileSet,
): WakeGuard {
  const { dir, profile } = wakeTarget(item, set)
  const folder = absoluteProfileDir(dir, homedir())
  let found: string | null = null
  try {
    if (folder && item.session) found = deps.homes.forDir(folder).transcriptPath(item.session, item.cwd ?? '')
  } catch {} // a folder Windows refuses to read (EPERM) has no transcript the wake could use
  const why = canWake({ boardOnPath: boardOnPath(), profileDir: folder, transcript: found })
  if (why) return { ok: false, refused: true, error: t(`err.canWake.${why}`, { name: item.name }) }
  if (profile !== null && !plainProfile(profile))
    return { ok: false, refused: true, error: t('err.wake', { name: item.name, why: PROFILE_NOT_PLAIN }) }
  return { ok: true }
}

/**
 * Call 28: the board wakes the session itself, as wake does (services/wake/pane-ops.ts): the
 * prompt line cleared by the pane's shell, `board resume <id> --profile <id>` run in it, the
 * development-channels warning confirmed, until Claude is ready; then its 💤 label cleared. The
 * board does not write wake's session file: `collect` leaves the sleeper out once its pane runs
 * Claude again, and wake's next round marks it awake. A second wake of it, waiting on the first
 * (withPane), finds it up: done, as the old router answers `already`. One whose pane wake closed
 * (#204) wakes in a new tab where it was (services/wake/tabs.ts), as wake would wake it; wake's
 * next round, once it answers, forgets it as asleep.
 */
async function wakeHere(deps: Deps, item: Item): Promise<ActionResult> {
  const freed = !item.pane && item.session ? peekWakeSessions()[item.session]?.freed : undefined
  if (!item.pane && !freed) return { ok: false, error: t('err.noPane') }
  if (!freed) return wakeHereIn(deps, item, null)
  // One new tab per session: a second wake while the first is on its way waits for it.
  const session = item.session ?? ''
  const under = opening.get(session)
  if (under) return under
  const run = wakeHereIn(deps, item, freed).finally(() => opening.delete(session))
  opening.set(session, run)
  return run
}

/** Sleepers whose pane wake closed that the board is waking in a new tab now, by session id. */
const opening = new Map<string, Promise<ActionResult>>()

/** wakeHere in the item's pane, or for one whose pane wake closed (`freed`) in a new tab. */
function wakeHereIn(deps: Deps, item: Item, freed: FreedPlace | null): Promise<ActionResult> {
  const listed = (): boolean => Object.values(peekWakeSessions()).some(e => e.session === item.session)
  const before = listed()
  return inTurnHere(deps, item, () => wakeHereNow(deps, item, freed, () => before && !listed()))
}

/**
 * `fn`, a wake by the board while wake does not answer, in its turn of the start gate first (#1207):
 * one queue with the wake process's wakes and the board's starts. Without a gate, at once.
 */
async function inTurnHere(deps: Deps, item: Item, fn: () => Promise<ActionResult>): Promise<ActionResult> {
  if (!deps.startGate) return fn()
  const turn = await deps.startGate.take({
    kind: 'wake',
    name: item.name,
    ...(item.session && { session: item.session }),
    onWait: w => deps.log(`wake: ${item.name} waits to wake: ${waitWords(w)}`),
  })
  // Busy, not failed: a restart or a reminder that asked tries again later (scheduler.ts).
  if (!turn.ok) return { ok: false, wakeBusy: true, error: t('err.wake', { name: item.name, why: turn.error }) }
  try {
    return await fn()
  } finally {
    turn.release()
  }
}

/** `moved`: whether it moved to another device while it waited for its turn (#681): no second one starts here then. */
async function wakeHereNow(
  deps: Deps,
  item: Item,
  freed: FreedPlace | null,
  moved: () => boolean,
): Promise<ActionResult> {
  const { profile } = wakeTarget(item, deps.profiles())
  const { wakeTimeoutSec, resumeLarge } = wakeConfig(deps.cfg.wake)
  const timeoutMs = wakeTimeoutSec * 1000
  let outcome: WakeOutcome
  let pane = item.pane ?? ''
  try {
    if (freed) {
      const snap = await snapshot()
      // Up already (woken by hand, or by wake meanwhile): there.
      const up = upIn(snap, 'claude', item.session)
      if (up) return { ok: true, pane: up }
      if (moved()) return { ok: false, error: t('err.noPane') }
      pane = await openTab(
        defaultTabOps(path => existsSync(path)),
        {
          ...(freed.workspace !== undefined && { workspace: freed.workspace }),
          ...(freed.workspaceLabel !== undefined && { workspaceLabel: freed.workspaceLabel }),
          cwd: item.cwd,
          label: item.name,
          ...(freed.tabLabel !== undefined && { tabLabel: freed.tabLabel }),
          ...(freed.worktree && { worktree: freed.worktree }),
        },
        snap,
      )
      deps.log(
        `wake: ${item.name} wakes in a new tab, ${pane}: its pane ${freed.pane} was closed when it went to sleep`,
      )
      followed(deps, () => followFiles.paneOpened(item.session ?? '', pane))
    } else if (moved()) return { ok: false, error: t('err.noPane') }
    const kept = peekWakeSessions()[pane]
    const exited = kept?.session === item.session && kept?.exited
    const target = { pane, session: item.session ?? '', profile, exited }
    outcome = await wakeInPane(cliWakeHerdr, target, {
      timeoutMs,
      closedProfiles: hasClosedProfile({ profiles: deps.cfg.profiles }),
      resumeLarge,
      name: item.name,
      log: text => deps.log(`wake: ${text}`),
      ...(freed && { fresh: true }),
    })
    if (outcome.ok && outcome.already) return { ok: true }
  } catch (err) {
    return { ok: false, herdrDown: true, error: t('err.wake', { name: item.name, why: messageOf(err) }) }
  }
  if (!outcome.ok) return notWoken(item.name, outcome.error)
  if (!freed) await cliWakeHerdr.rename(pane, null).catch(() => {})
  deps.log(`wake: woke ${item.name} in ${pane} from the board`)
  return freed ? { ok: true, pane } : { ok: true }
}

/** The schedule not following a session to its new pane is logged: the wake goes on. */
function followed(deps: Deps, what: () => void): void {
  try {
    what()
  } catch (err) {
    deps.log(`wake: could not update the schedule: ${messageOf(err)}`)
  }
}

/** Wake turned off in config.json, where today's path would refuse too (H1). */
const wakeIsOff = (): { ok: false; why: string; error: string } => ({ ok: false, why: 'off', error: t('err.wakeOff') })

/**
 * Whether the board may have herdr-wake wake a session, by core/profiles.ts mayWake: the board's
 * own profile, or a pane the board opened in the session's profile, as herdr shows it now; never a
 * pane the board opened in another one. `refused`: the profile guard said no (the reason in
 * `error`); without it herdr did not answer the question. `set`: the profiles with the board's own
 * (the CLI asks for a board in another process: its own env may be the session's, not the board's).
 * Where the new wake or the board itself does the waking (a sleeper from wake's file while wake is
 * off, or the new wake on), each sets the profile itself: the guard is the "can wake" rule then
 * (call 19), which needs the session's id and folder.
 */
export type WakeGuard = { ok: true } | { ok: false; error: string; refused: boolean }

export async function checkWake(
  deps: Deps,
  item: Pick<Item, 'name' | 'pane' | 'profile' | 'profileFolder'> &
    Partial<Pick<Item, 'session' | 'cwd' | 'fromFile' | 'agent' | 'sleeping' | 'projectMasterOffline'>>,
  set: ProfileSet = deps.profiles(),
): Promise<WakeGuard> {
  if (item.projectMasterOffline) return { ok: false, refused: true, error: t('projectMaster.offline') }
  // A sleeping pi session wakes in the account it slept with, which wake kept (#178).
  if (item.sleeping && isPiItem(item)) return canWakePi(item)
  // An Antigravity (`agy`) session needs no Claude profile, only `board` on PATH and its conversation (#631).
  if (isCodexItem(item)) {
    if (!boardOnPath()) return { ok: false, refused: true, error: t('err.canWake.board', { name: item.name }) }
    if (!item.session || !deps.codex.transcriptPath(item.session))
      return { ok: false, refused: true, error: t('archive.err.noTranscript', { name: item.name }) }
    return { ok: true }
  }
  if (isAgyItem(item)) return canWakeAgy(deps, item)
  if (offFileSleeper(deps.cfg, item) || newWake(deps)) return canWakeAgain(deps, item, set)
  // The board's records first, without asking herdr: the board's own profile in a pane no record
  // puts in another one wakes with the same herdr calls as before profiles.
  let check = mayWake(item, set, new Map(), item.pane ? possibleProfilePanes(new Map([[item.pane, null]])) : new Map())
  // Not the board's own profile, or a record puts the pane in another one: herdr is asked which
  // terminal each pane holds, as a record vouches only for the terminal the board opened, and
  // stops blocking only once herdr shows the pane holds another one.
  if (!check.ok && item.pane) {
    try {
      const live = paneTerminals(await snapshot())
      check = mayWake(item, set, provenProfilePanes(live), possibleProfilePanes(live))
    } catch (err) {
      return { ok: false, refused: false, error: t('err.wake', { name: item.name, why: messageOf(err) }) }
    }
  }
  if (check.ok) return { ok: true }
  const error = check.pane
    ? t('err.wakePane', { profile: check.pane })
    : t('err.wakeProfile', { profile: check.profile })
  return { ok: false, refused: true, error }
}

/**
 * Wake a session herdr-wake put to sleep (takes 10 to 30 s), only where it resumes in the
 * session's own profile (checkWake). Focus, a message, a reminder and a restart wake through
 * here, so they are refused alike. On the old path herdr-wake at wakeUrl wakes it, as today; the
 * new wake wakes it while it answers. The board wakes it itself (call 28) when it is a sleeper
 * from wake's session file and wake is off, or when the new wake is on but nothing listens on its
 * port; never while the new wake took the question but is slow to answer: it may be waking that
 * very session, so nothing is typed (`wakeBusy`).
 */
export async function wake(deps: Deps, item: Item, { exactSid = false } = {}): Promise<ActionResult> {
  if (blocked(scope(deps.cfg), item.agent, item)) return { ok: false, error: unavailable }
  if (item.projectMasterOffline) return { ok: false, error: t('projectMaster.offline') }
  const away = awayRefusal(item)
  if (away) return { ok: false, error: away, busy: true, asleep: true }
  // Address-bound reminders use the board's local SID-based resume. The HTTP router also
  // accepts pane and name aliases, which must not resolve an exact SID to another sleeper.
  if (exactSid && item.agent === 'claude') {
    const check = canWakeAgain(deps, item, deps.profiles())
    return check.ok ? wakeHere(deps, item) : { ok: false, wakeFailed: true, error: check.error }
  }
  const check = await checkWake(deps, item)
  if (!check.ok) return { ok: false, error: check.error, ...(check.refused && { wakeFailed: true as const }) }
  if (isPiItem(item)) return wakePiItem(deps, item)
  if (isCodexItem(item) && exactSid) return wakeAgyHere(deps, item)
  if (isAgyItem(item) || isCodexItem(item)) return wakeAgyItem(deps, item)
  if (offFileSleeper(deps.cfg, item)) return wakeHere(deps, item)
  const fresh = newWake(deps)
  if (!fresh) return deps.wake.wake(item)
  const reach = await fresh.reach()
  if (reach === 'slow') return { ok: false, wakeBusy: true, error: t('err.wakeBusy', { name: item.name }) }
  return reach === 'up' ? fresh.wake(item) : wakeHere(deps, item)
}

/**
 * A sleeping pi session woken (#178): by the board's wake while it answers, else by the board
 * itself (wakePiHere); never while wake took the question but is slow to answer. Where it woke is
 * in the answer: a new tab when its pane was not as it was left.
 */
async function wakePiItem(deps: Deps, item: Item): Promise<ActionResult> {
  const fresh = newWake(deps)
  if (fresh) {
    const reach = await fresh.reach()
    if (reach === 'slow') return { ok: false, wakeBusy: true, error: t('err.wakeBusy', { name: item.name }) }
    if (reach === 'up') return fresh.wake(item)
  }
  return wakePiHere(deps, item)
}

/**
 * A sleeping Antigravity (`agy`) session woken (#631): by the board's wake while it answers, else
 * by the board itself (`wakeAgyHere`); never while wake took the question but is slow to answer.
 */
async function wakeAgyItem(deps: Deps, item: Item): Promise<ActionResult> {
  const fresh = newWake(deps)
  if (fresh) {
    const reach = await fresh.reach()
    if (reach === 'slow') return { ok: false, wakeBusy: true, error: t('err.wakeBusy', { name: item.name }) }
    if (reach === 'up') return fresh.wake(item)
  }
  return wakeAgyHere(deps, item)
}

/**
 * Whether the wake that puts sessions to sleep answers, which a sleep and a restart need: { ok }
 * or { ok: false, why, error }, error a message for the user. The new wake while the board talks
 * to it: why 'down' or 'slow'. Else herdr-wake at wakeUrl, as today: why the reason as it came
 * (empty when wakeUrl is not set); but 'off' when config.json's own `wake` key turns wake off (H1).
 */
export async function wakeAnswers(
  deps: Pick<Deps, 'cfg' | 'wake'>,
): Promise<{ ok: true } | { ok: false; why: string; error: string }> {
  const fresh = newWake(deps)
  if (fresh) {
    const reach = await fresh.reach()
    if (reach === 'up') return { ok: true }
    return { ok: false, why: reach, error: t('err.wakeNoAnswer', { port: wakeConfig(deps.cfg.wake).port }) }
  }
  const url = deps.cfg.wakeUrl
  if (!url) return wakeOffByKey(deps.cfg) ? wakeIsOff() : { ok: false, why: '', error: t('err.restart.noWake') }
  const r = await herdrWakeAnswers(String(url))
  if (r.ok) return r
  return wakeOffByKey(deps.cfg)
    ? wakeIsOff()
    : { ok: false, why: r.why, error: t('err.restart.wakeDown', { url, why: r.why }) }
}

/**
 * Whether a session can be put to sleep now, for a restart: { ok, status } (herdr's status as just
 * read) or { ok: false, why }, why being 'gone' (another session in its pane), 'busy' (herdr or
 * Claude says it works), 'dialog', 'draft' (the user's unsent text in its input box), 'tasks' (its
 * turn is over but a background command or a Monitor still runs: Claude's own registry says
 * `shell`, and herdr-wake keeps such a session up), or herdr's error. The registry is the one of
 * the session's own profile (its Claude home, deps.homes), the folder it reported when no profile
 * has it; a session whose profile is not known at all is not put to sleep (checkWake refuses it),
 * which `profile` says (the archive tells that refusal apart, services/archive.ts).
 */
export async function readyToSleep(
  deps: Deps,
  item: Pick<Item, 'pane' | 'session' | 'profile' | 'profileFolder'> & Partial<Pick<Item, 'agent' | 'name'>>,
  // `keepLimit`: somebody other than the user asks, so a session waiting for its usage limit stays up
  // ('limit'): /exit would drop Claude's own continuation.
  { keepLimit = false }: { keepLimit?: boolean } = {},
): Promise<{ ok: true; status: AgentStatus } | { ok: false; why: string; profile?: true }> {
  if (isPiItem(item)) return readyPiToSleep(item)
  if (isCodexItem(item)) return readyCodexToSleep(item)
  if (isAgyItem(item)) return readyAgyToSleep(deps, item)
  const set = deps.profiles()
  const dir = itemProfile(item, set.list)?.dir ?? item.profileFolder
  if (!dir) return { ok: false, why: t('err.wakeProfile', { profile: profileLabel(item, set) }), profile: true }
  try {
    const agent = item.pane ? await agentGet(item.pane) : null
    if (!agent || agent.session !== (item.session ?? null)) return { ok: false, why: 'gone' }
    if (agent.status === 'blocked') return { ok: false, why: 'dialog' }
    if (agent.status === 'working') return { ok: false, why: 'busy' }
    const working = claudeAtWork(deps, item.session, dir)
    if (working) return { ok: false, why: working }
    const screen = await herdrText(
      ['agent', 'read', item.pane ?? '', '--source', 'recent', '--lines', '40', '--ansi'],
      10_000,
    )
    if (keepLimit && limitWait(screen)) return { ok: false, why: LIMIT_WHY }
    const draft = inputDraft(screen)
    if (draft === null) return { ok: false, why: 'dialog' }
    return draft === '' ? { ok: true, status: agent.status } : { ok: false, why: 'draft' }
  } catch (err) {
    return { ok: false, why: t('err.restart.herdr', { why: messageOf(err) }) }
  }
}

/**
 * Whether the account takes work again although `item` still shows its wait for the usage limit (an
 * early reset leaves that line up until Claude's own time). Said by another session of the same profile
 * and model on this computer: a real reply to a turn begun after the latest refusal any session of the
 * profile got. A limit can be one model's, so another model's reply says nothing; a subagent's and a
 * `<synthetic>` line are not the session's model (core/transcript.ts).
 */
function limitOver(deps: Deps, item: Item): boolean {
  const dir = itemProfile(item, deps.profiles().list)?.dir ?? item.profileFolder
  if (!dir || !item.session) return false
  const home = deps.homes.forDir(dir)
  const mine = home.transcriptInfo(item.transcript ?? home.transcriptPath(item.session, item.cwd ?? ''))
  if (mine?.lostAccess?.kind !== 'limit' || !mine.model) return false
  let refused = mine.lostAccess.at
  let answered = 0
  for (const [id, s] of home.liveSessions()) {
    const info = id === item.session ? null : home.transcriptInfo(home.transcriptPath(id, s.cwd ?? ''))
    if (!info) continue
    // Most limits are the account's: a later refusal of any model, or of none yet, closes it again.
    if (info.lostAccess?.kind === 'limit') refused = Math.max(refused, info.lostAccess.at)
    else if (!info.lostAccess && info.model === mine.model) {
      const asked = readCard(id)?.lastPromptAt ?? 0
      if (asked && (info.modelAt ?? 0) > asked) answered = Math.max(answered, asked)
    }
  }
  return answered > refused
}

/** What Claude's own registry in `dir` says a session is at: 'busy' a turn, 'tasks' a background command or a Monitor. */
function claudeAtWork(deps: Deps, session: string | null | undefined, dir: string): 'busy' | 'tasks' | null {
  const status = session ? deps.homes.forDir(dir).liveSessions().get(session)?.status : undefined
  return status === 'busy' ? 'busy' : status === 'shell' ? 'tasks' : null
}

/** Why a continuation is not typed now (continuationHeld): it waits for the end of that, but `asleep` ends it. */
export type ContinuationHold = 'asleep' | 'sleep' | 'busy' | 'tasks' | 'question'

const HOLDS: ReadonlySet<unknown> = new Set<ContinuationHold>(['asleep', 'sleep', 'tasks', 'question'])
/** A node's word for one, but `busy`: that is a session at work, as an older node says of every one. */
export const isHold = (v: unknown): v is ContinuationHold => HOLDS.has(v)

/**
 * Why a session whose turn is over does not get its thread's continuation (#1397), null when it does.
 * Somebody else put it to sleep (`asleep`: not at all) or asked for that (`sleep`: once it is taken back).
 * For Claude Code also: its registry says it is at work, as readyToSleep asks (a background command that
 * ends starts a turn itself), or its last words are a question its card shows (core/board.ts
 * attentionOf), until it is answered or taken off the card.
 */
export function continuationHeld(deps: Deps, item: Item): ContinuationHold | null {
  const card = readCard(item.key)
  if (card?.putToSleep) return 'asleep'
  // Its own, or a move (`moveTo`), which wakes it again: neither holds it.
  if (listEntries().some(e => e.kind === 'sleep' && e.key === item.key && e.self !== true && e.moveTo === undefined))
    return 'sleep'
  if (item.agent !== CLAUDE_AGENT) return null
  const dir = itemProfile(item, deps.profiles().list)?.dir ?? item.profileFolder
  const working = dir && !item.sleeping ? claudeAtWork(deps, item.session, dir) : null
  if (working) return working
  // Not the item's own `attention`: herdr can still say it works (`promptFree`).
  const home = deps.homes.forDir(item.claudeRoot ?? deps.claude.root)
  const info = home.transcriptInfo(item.transcript ?? null)
  return attentionOf('idle', card, info) === 'question' ? 'question' : null
}

/** Recheck the standard sleep gates after an explicit dialog cancellation. */
export async function readyForExplicitSleep(
  deps: Deps,
  item: Item,
  opts: { keepLimit?: boolean } = {},
): ReturnType<typeof readyToSleep> {
  const ready = await readyToSleep(deps, item, opts)
  if (ready.ok || ready.why !== 'dialog') return ready
  const samePane = await cancelTeachDialog(deps, item)
  if (!samePane) return ready
  const again = await readyToSleep(deps, item, opts)
  if (again.ok && (!['idle', 'done'].includes(again.status) || !(await samePane()))) return { ok: false, why: 'gone' }
  return again
}

/** The card's Sleep: the owner's, so nothing a thread had ready for the session wakes it again (#1397). */
export async function explicitSleepSession(deps: Deps, item: Item): Promise<ActionResult> {
  const slept = await sleepAsked(deps, item)
  if (slept.ok) markPutToSleep(deps.cfg, item.key)
  return slept
}

async function sleepAsked(deps: Deps, item: Item): Promise<ActionResult> {
  if (item.agent !== 'claude' || item.sleeping || !item.pane || !item.session || item.status === 'working')
    return sleepSession(deps, item)
  if (wakeOffByKey(deps.cfg)) {
    const up = await wakeAnswers(deps)
    if (!up.ok) return { ok: false, error: up.error }
  }
  const ready = await readyForExplicitSleep(deps, item)
  if (!ready.ok) {
    return {
      ok: false,
      error: t(ready.why === 'dialog' ? 'err.sleepBlocked' : 'err.restart.herdr', { name: item.name, why: ready.why }),
    }
  }
  return sleepSession(deps, { ...item, status: ready.status })
}

/**
 * readyToSleep for a pi session (#178), as wake checks it before it stops pi: herdr shows it in its
 * pane on its session file and not at work nor in a dialog, its last turn is over in its file, and
 * nothing is typed in its input box. Its account is wake's to keep, so its profile is not asked.
 */
async function readyPiToSleep(
  item: Pick<Item, 'pane' | 'session'>,
): Promise<{ ok: true; status: AgentStatus } | { ok: false; why: string }> {
  try {
    const agent = item.pane ? await agentGet(item.pane) : null
    if (!agent || agent.session !== (item.session ?? null)) return { ok: false, why: 'gone' }
    if (agent.status === 'blocked') return { ok: false, why: 'dialog' }
    if (agent.status === 'working') return { ok: false, why: 'busy' }
    const lines = item.session ? readPiTail(item.session) : null
    if (!lines || !piTurnOver(lines)) return { ok: false, why: 'busy' }
    const draft = piDraft(await herdrText(['pane', 'read', item.pane ?? '', '--source', 'visible'], 10_000))
    if (draft === null) return { ok: false, why: 'dialog' }
    return draft === '' ? { ok: true, status: agent.status } : { ok: false, why: 'draft' }
  } catch (err) {
    return { ok: false, why: t('err.restart.herdr', { why: messageOf(err) }) }
  }
}

const WAY_TIMING: AgyWayTiming = { sleep: pause, now: Date.now, log: wakeLog }
const agyWay = (pane: string, source: string[], mine: (agent: HerdrAgent) => boolean): AgyWayPane => ({
  id: pane,
  free: async () => {
    const agent = await agentGet(pane)
    return agent?.kind === AGY_AGENT && (agent.status === 'idle' || agent.status === 'done') && mine(agent)
  },
  read: () => herdrText(['agent', 'read', pane, ...source, '--ansi'], 10_000),
  type: text => herdr(['pane', 'send-text', pane, text], 10_000),
  key: key => herdr(['agent', 'send-keys', pane, key], 10_000),
})

/**
 * readyToSleep for an Antigravity (`agy`) session (#631): herdr shows it in its pane on its
 * conversation UUID and not at work nor in a dialog, no subagent helpers are running, and nothing
 * is typed in its input box. No Claude profile is needed.
 */
async function readyAgyToSleep(
  deps: Deps,
  item: Pick<Item, 'pane' | 'session'> & Partial<Pick<Item, 'name'>>,
): Promise<{ ok: true; status: AgentStatus } | { ok: false; why: string }> {
  try {
    const pane = item.pane
    const agent = pane ? await agentGet(pane) : null
    const actualSession = agent?.session ? (deps.agy.rootSession(agent.session, true) ?? agent.session) : null
    if (!agent || agent.kind !== AGY_AGENT || actualSession !== (item.session ?? null))
      return { ok: false, why: 'gone' }
    if (agent.status === 'blocked') return { ok: false, why: 'dialog' }
    if (agent.status !== 'idle' && agent.status !== 'done') return { ok: false, why: 'busy' }
    if (item.session && (deps.agy.hasRunningSubagent(item.session, true) || deps.agy.hasRunningBgTask(item.session)))
      return { ok: false, why: 'tasks' }
    let agentStatus = agent.status
    const way = agyWay(pane ?? '', ['--source', 'recent', '--lines', '40'], a => a.session === agent.session)
    let screen = await way.read()
    if (pane && agyWayHeld(screen)) {
      screen = await clearAgyWay(way, `${item.name || pane} (${pane})`, WAY_TIMING)
      const after = await agentGet(pane)
      const afterSession = after?.session ? (deps.agy.rootSession(after.session, true) ?? after.session) : null
      if (!after || after.kind !== AGY_AGENT || afterSession !== (item.session ?? null))
        return { ok: false, why: 'gone' }
      if (after.status === 'blocked') return { ok: false, why: 'dialog' }
      if (after.status !== 'idle' && after.status !== 'done') return { ok: false, why: 'busy' }
      if (item.session && (deps.agy.hasRunningSubagent(item.session, true) || deps.agy.hasRunningBgTask(item.session)))
        return { ok: false, why: 'tasks' }
      agentStatus = after.status
    }
    const draft = agyDraft(screen)
    if (draft === null) return { ok: false, why: 'dialog' }
    return draft === '' ? { ok: true, status: agentStatus } : { ok: false, why: 'draft' }
  } catch (err) {
    return { ok: false, why: t('err.restart.herdr', { why: messageOf(err) }) }
  }
}

async function readyCodexToSleep(
  item: Pick<Item, 'pane' | 'session'>,
): Promise<{ ok: true; status: AgentStatus } | { ok: false; why: string }> {
  try {
    const agent = item.pane ? await agentGet(item.pane) : null
    if (
      !agent ||
      agent.kind !== CODEX_AGENT ||
      !item.session ||
      !isCodexSession(item.session) ||
      agent.session?.toLowerCase() !== item.session.toLowerCase()
    )
      return { ok: false, why: 'gone' }
    if (agent.status === 'blocked') return { ok: false, why: 'dialog' }
    if (agent.status !== 'idle' && agent.status !== 'done') return { ok: false, why: 'busy' }
    const draft = codexDraft(
      await herdrText(['agent', 'read', item.pane ?? '', '--source', 'visible', '--ansi'], 10_000),
    )
    if (draft === null) return { ok: false, why: 'dialog' }
    return draft === '' ? { ok: true, status: agent.status } : { ok: false, why: 'draft' }
  } catch (err) {
    return { ok: false, why: t('err.restart.herdr', { why: messageOf(err) }) }
  }
}

/**
 * Put a session to sleep through herdr-wake, as its reaper does after an idle hour: Claude exits,
 * the pane stays as "💤 <name>". Only an idle session; herdr-wake refuses one that works, has
 * background tasks or text in its input box. Refused as wake being off when config.json turns it
 * off and herdr-wake does not answer at wakeUrl (H1; wakeAnswers).
 */
export async function sleepSession(deps: Deps, item: Item): Promise<ActionResult> {
  if (item.sleeping) return { ok: true }
  if (!item.session || !item.pane) return { ok: false, error: t('err.notClaude', { name: item.name }) }
  if (item.status === 'working' || item.status === 'blocked') {
    return {
      ok: false,
      error: t(item.status === 'working' ? 'err.sleepWorking' : 'err.sleepBlocked', { name: item.name }),
    }
  }
  if (isCodexItem(item) && !newWake(deps)) return { ok: false, error: t('err.restart.noWake') }
  if (wakeOffByKey(deps.cfg)) {
    const up = await wakeAnswers(deps)
    if (!up.ok) return { ok: false, error: up.error }
  }
  return deps.wake.sleep(item)
}

/** How often a message to a session just woken asks whether herdr names it yet. */
export const NAMED_POLL_MS = 500
const NAMED_WAIT_MS = 15_000

/**
 * How long a message to a session just woken waits for herdr to name it in its pane:
 * BOARD_NAMED_WAIT_MS (tests only, unset in production) when a whole number of ms, else 15 s.
 */
export function namedWaitMs(): number {
  const ms = Number(process.env.BOARD_NAMED_WAIT_MS)
  return Number.isInteger(ms) && ms >= 0 ? ms : NAMED_WAIT_MS
}

/** Whether a Claude or Codex pane shows a startup dialog now; one whose screen cannot be read does not. */
async function inStartupDialog(pane: string, kind: string | null): Promise<boolean> {
  if (kind !== 'claude' && kind !== CODEX_AGENT) return false
  const screen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000).catch(() => null)
  return kind === 'claude' ? choiceDialog(screen) : codexKeyedDialog(screen)
}

/**
 * herdr's agent in the pane a wake just brought the session back to (#267). herdr names the
 * session there only once its own SessionStart hook reported it (a PowerShell script on Windows),
 * which can come seconds after Claude is up and idle, all a wake waits for: while the pane's agent
 * has no session, it is asked again. No agent, another session, or none by the deadline is
 * answered as it is. No name comes before a startup dialog is answered (#1367): an agent whose
 * screen shows one is answered at once, as blocked whatever herdr says.
 */
async function namedAgent(pane: string, session: string | null): Promise<HerdrAgent | null> {
  for (const deadline = Date.now() + namedWaitMs(); ; await pause(NAMED_POLL_MS)) {
    const agent = await agentGet(pane)
    if (!agent || agent.session || !session) return agent
    if (await inStartupDialog(pane, agent.kind)) return { ...agent, status: 'blocked' }
    if (Date.now() >= deadline) return agent
  }
}

/** Focus the session's pane in herdr, waking it first; `raise` also brings the terminal window up. */
export async function focus(
  deps: Deps,
  item: Item,
  { raise = false }: { raise?: boolean } = {},
): Promise<ActionResult> {
  // A sleeping session whose pane is gone wakes in a new tab: pi's (#178), Claude's that wake closed (#204).
  if (!item?.pane && !item?.sleeping) return { ok: false, error: t('err.noPane') }
  let pane = item.pane
  if (item.sleeping) {
    const r = await wake(deps, item)
    if (!r.ok) return r
    pane = r.pane ?? pane
  }
  if (!pane) return { ok: false, error: t('err.noPane') }
  try {
    await herdr(['agent', 'focus', pane])
  } catch (err) {
    return { ok: false, error: t('err.focus', { name: item.name, why: messageOf(err) }) }
  }
  if (raise) raiseTerminal(deps.cfg)
  return { ok: true }
}

/**
 * The message typed, its pictures still being read: Claude Code's Enter once the paste is over
 * (services/paste.ts). One still in the box at the end says so, rather than that it went.
 */
async function enterAfterPaste(pane: string, text: string, name: string): Promise<ActionResult> {
  const end = await settlePaste(
    {
      screen: () => herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000).catch(() => null),
      enter: () => herdr(['pane', 'send-keys', pane, 'enter']).then(() => {}),
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      now: () => Date.now(),
    },
    text,
  )
  if (end === 'taken') return { ok: true }
  return { ok: false, error: t(end === 'pasting' ? 'err.pasteSlow' : 'err.pasteHeld', { name }) }
}

/**
 * What the agent's own input box holds when its screen shows that box and no dialog: Claude's
 * (inputDraft) or pi's (piDraft); null when a dialog, or anything the board cannot read, is there.
 */
async function shownDraft(pane: string, kind: string): Promise<string | null> {
  const screen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000).catch(() => null)
  if (screen === null || parseDialog(screen, kind)) return null
  return kind === PI_AGENT ? piDraft(screen) : kind === AGY_AGENT ? agyDraft(screen) : inputDraft(screen)
}

/** How long sendAnyway waits for its text to show in the input box before it gives up on Enter. */
const ANYWAY_SHOWN_MS = 3000
const sameWords = (a: string, b: string): boolean => a.replace(/\s+/g, '') === b.replace(/\s+/g, '')

/**
 * The message (one line, no control characters) typed into an empty input box herdr wrongly takes
 * for a dialog (#164): `agent prompt` refuses a pane herdr calls blocked, so the text goes with
 * `pane send-text`, and Enter only once the box shows it, still with no dialog over it. Otherwise
 * it stays typed there, unsent.
 */
async function sendAnyway(pane: string, kind: string, text: string, name: string): Promise<ActionResult> {
  await herdr(['pane', 'send-text', pane, /^-/.test(text) ? ` ${text}` : text], 10_000)
  for (const end = Date.now() + ANYWAY_SHOWN_MS; ; await pause(100)) {
    const draft = await shownDraft(pane, kind)
    if (draft !== null && sameWords(draft, text)) break
    if (Date.now() >= end) return { ok: false, error: t('err.anywayUnsent', { name }) }
  }
  await herdr(['agent', 'send-keys', pane, 'enter'], 10_000)
  return { ok: true }
}

/**
 * A message for a MokuPilot day session (#331): into its day's inbox, which MokuPilot types into
 * the session as a report from the sender, one turn after another (a reminder set to wait until the
 * session is free waits in the scheduler). Only the day that runs now, and only while it is still
 * this session's.
 */
function toDay(item: Item, text: string): ActionResult {
  const day = currentDay()
  if (!day || !item.session || day.session.toLowerCase() !== item.session.toLowerCase())
    return { ok: false, error: t('err.dayOver', { name: item.name }) }
  // Its heartbeat stopped (#1498), maybe since the last refresh: an entry waits for it, none is given up.
  if (day.away) return { ok: false, busy: true, error: t('err.dayAway', { name: item.name }) }
  try {
    reportToDay(day.folder, boardNotice(text) ? 'agent board' : 'the user, on the agent board', text)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: t('err.send', { name: item.name, why: messageOf(err) }) }
  }
}

/** How long a message from the page waits, in all, for a Codex to leave its lock screen (#1622). */
const LOCK_WAIT_MS = 5000

/** How often, and how many times, the box is looked at after a message that names a picture was typed. */
const ENTER_EVERY_MS = 500
const ENTER_CHECKS = 8
const ENTER_AGAIN = 2

/**
 * A message that names a picture goes in with its Enter in one paste. In #1327 such a message stayed
 * typed in the input box, its path shown as an "[Image #N]" mark, with no Enter, and held the session's
 * queue for an hour. Why the Enter was lost was not seen (the picture's read, or the session compacting
 * while idle, are the suspects), so what follows is a check of the outcome, not a fix of a known cause.
 *
 * Only for a box that was empty before the message went in: with text of the user's in it, an Enter
 * of the board's would send that too. The input box is read until it is empty on two reads in a row,
 * which is a message sent (a picture's mark may still come after the first). The board's own text still
 * in it, all of it and nothing else, on two reads in a row and once more just before, gets one more
 * Enter, up to ENTER_AGAIN times, and never in the last read (that one would go unchecked). A box under
 * a dialog is waited out; one with other text, the message and more, or more pictures than it names, is
 * left alone: not the board's text. Nothing is ever cleared. Null when it went in, or the screen cannot
 * say; else the message is typed and unsent, as a refusal that is no reason to type it again.
 *
 * shortcut: only a message that names a picture is looked at, as that is what was seen to go wrong, and
 * only for ENTER_CHECKS * ENTER_EVERY_MS (4 s). Any other prompt that stays unsent is caught by the
 * wait behind it (services/scheduler.ts sinceFields). Upgrade to every Claude send if it shows up there.
 */
async function enterAfterPicture(
  deps: Pick<Deps, 'log'>,
  pane: string,
  name: string,
  text: string,
): Promise<Extract<ActionResult, { ok: false }> | null> {
  const unsent = (why: string): Extract<ActionResult, { ok: false }> => {
    deps.log(`message ${name}: typed but not sent, ${why}`)
    return { ok: false, error: t('err.enterLost', { name }), unsent: true, deliveryUnknown: true }
  }
  const holds = holdsFor(text)
  const look = async (): Promise<'empty' | 'whole' | 'part' | 'other' | 'covered'> => {
    const draft = inputDraft(await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000))
    return draft === null ? 'covered' : holds(draft)
  }
  let last: 'empty' | 'whole' | 'part' | 'other' | 'covered' = 'covered'
  let seen = 0
  let empty = 0
  let pressed = 0
  for (let i = 0; i < ENTER_CHECKS; i++) {
    await pause(ENTER_EVERY_MS)
    let at: Awaited<ReturnType<typeof look>>
    try {
      at = await look()
    } catch {
      return null
    }
    last = at
    empty = at === 'empty' ? empty + 1 : 0
    if (empty >= 2) {
      if (pressed) deps.log(`message ${name}: sent after Enter again (${pressed})`)
      return null
    }
    seen = at === 'whole' ? seen + 1 : 0
    if (seen < 2 || pressed >= ENTER_AGAIN || i >= ENTER_CHECKS - 1) continue
    try {
      // The Enter that was lost may have landed since: it is pressed on what the screen shows now.
      if ((await look()) !== 'whole') {
        seen = 0
        continue
      }
      await herdr(['agent', 'send-keys', pane, 'enter'], 10_000)
    } catch (err) {
      return unsent(`Enter again failed (${messageOf(err)})`)
    }
    pressed++
    seen = 0
    deps.log(`message ${name}: its text stayed in the input box, Enter pressed again (${pressed})`)
  }
  if (last !== 'whole' && last !== 'part') return null
  return unsent(
    `the input box still holds ${last === 'whole' ? 'all of it' : 'part of it'} after ${pressed} Enter again`,
  )
}

/**
 * Type a message into the session's prompt, waking it first. Refused while it waits for a
 * decision, Claude's visible screen has no recognizable input box or Codex's shows a dialog, even
 * if herdr says idle.
 * With `free`, also while it works (instead of queueing into its turn); with `draft`, also while
 * the user has unsent text in its input box (the scheduler's guards). Those refusals say `busy`,
 * plus `dialog` or `draft` for those two. `pictures`: the message carries paths Claude Code takes
 * in as pictures; on the board's own server, it is answered once the message is out of Claude's
 * input box (services/paste.ts). `woken`: the caller woke the session itself just now (the
 * scheduler), so herdr may not name it in its pane yet. `probe` (auto-compact, #378): every check,
 * nothing typed, for a sleeping session nothing at all (it is not woken).
 * `boundTerminal` pins a Board event to the original native SID and terminal. It cannot wake
 * a sleeper or follow a session to another pane.
 * `look` (the page's messages, #164): herdr says the session waits in a dialog, yet a Claude or
 * pi screen shows its own input box and no dialog: refused with `code: 'stale'`, which the page
 * offers to send anyway. `anyway`: then typed all the same (sendAnyway), the screen checked again
 * first. A screen the board cannot read stays a dialog.
 */
export async function send(
  deps: Deps,
  item: Item,
  message: string,
  {
    free = false,
    draft: guardDraft = false,
    pictures = false,
    holdAtLimit = false,
    woken = false,
    probe = false,
    boundTerminal,
    look = false,
    anyway = false,
    verifyDelivery = false,
    permitCodexDelivery,
    permitAgyDelivery,
    reserveAgy,
    canContinueAgy,
    requireAgent,
    codexRun,
    stillOpen,
    allowedNow,
    prepareText,
  }: {
    free?: boolean
    draft?: boolean
    pictures?: boolean
    /** Refused while Claude waits for its usage limit, as with `draft`, without the guard against unsent text. */
    holdAtLimit?: boolean
    woken?: boolean
    probe?: boolean
    boundTerminal?: string
    look?: boolean
    anyway?: boolean
    verifyDelivery?: boolean
    permitCodexDelivery?: () => boolean
    permitAgyDelivery?: () => Promise<boolean>
    reserveAgy?: (text: string) => boolean
    canContinueAgy?: () => boolean
    requireAgent?: string
    /** With `verifyDelivery`, for a Codex with no session id yet: which one the message is for (#1342). */
    codexRun?: string | undefined
    /** Asked again right before typing: false, and nothing goes in (#1402). */
    stillOpen?: (() => boolean) | undefined
    /** The same for what must be asked elsewhere, a node's confirmation (#1647). */
    allowedNow?: () => Promise<boolean>
    /** Resolve closed-profile attachments only after a wake and the final input checks. */
    prepareText?: () => Promise<string>
  } = {},
): Promise<ActionResult> {
  if (blocked(scope(deps.cfg), item.agent, item)) return { ok: false, error: unavailable }
  if (item.projectMasterOffline) return { ok: false, error: t('projectMaster.offline') }
  let text = String(message ?? '').trim()
  const prepared = async () => {
    try {
      if (prepareText) text = await prepareText()
      return null
    } catch {
      return { ok: false, code: 'file', error: t('msg.err.copy') } as const
    }
  }
  if (!text) return { ok: false, error: t('err.emptyMessage') }
  const changed = (): Extract<ActionResult, { ok: false }> => ({
    ok: false,
    error: t('err.sessionChanged', { name: item.name }),
  })
  const inDialog = (): Extract<ActionResult, { ok: false }> => ({
    ok: false,
    busy: true,
    dialog: true,
    error: t('err.blocked', { name: item.name }),
  })
  if (boundTerminal !== undefined && (!item.session || !item.pane || item.day || item.sleeping)) return changed()
  const closed = (): ActionResult => ({ ok: false, closed: true, error: t('svc.undelivered') })
  if (item?.day) {
    if (allowedNow && !(await allowedNow())) return closed()
    if (stillOpen && !stillOpen()) return closed()
    return (prepareText && (await prepared())) || toDay(item, text)
  }
  // Being moved to the other agent (#1117): nothing typed, it waits as for a session at work.
  if (item?.key && switchUnderWay(item.key))
    return { ok: false, error: t('switch.moving', { name: item.name }), busy: true }
  // A sleeping session whose pane is gone wakes in a new tab: pi's (#178), Claude's that wake closed (#204).
  if (!item?.pane && !item?.sleeping) return { ok: false, error: t('err.noPane') }
  const expectedSession = item.session ?? null
  if (verifyDelivery && isCodexItem(item)) {
    if (expectedSession && !isCodexSession(expectedSession))
      return { ok: false, error: t('err.codexDeliveryUnavailable') }
    // A Codex that has had no prompt has no session id yet, its first one names it: until then the message
    // must say which Codex it is for (#1342).
    if (!expectedSession && !codexRun) return { ok: false, error: t('err.codexDeliveryUnavailable') }
  }
  /** Whether herdr names a session in the pane that is not the one which runs there (#1496, pane-keeper.ts). */
  const misnamed = (agent: HerdrAgent | null): boolean => {
    if (!pane || agent?.kind !== CLAUDE_AGENT || !agent.session) return false
    return !!deps.panes?.holder(pane, agent.session, () => {
      const { inheritedDir, list } = deps.profiles()
      return deps.homes.liveSessions([inheritedDir, ...list.map(p => p.dir)])
    })
  }
  const refused = (agent: HerdrAgent | null): Extract<ActionResult, { ok: false }> | null => {
    // Until herdr has been put right nothing is typed there: it waits as for a session at work.
    if (agent && blocked(scope(deps.cfg), agent.kind, item)) return { ok: false, error: unavailable }
    if (misnamed(agent)) return { ...changed(), busy: true }
    const actualSession =
      agent?.kind === AGY_AGENT && agent.session && agent.session !== expectedSession
        ? (deps.agy.rootSession(agent.session, true) ?? agent.session)
        : (agent?.session ?? null)
    if (
      !agent ||
      actualSession !== expectedSession ||
      (permitAgyDelivery &&
        (agent.session !== expectedSession ||
          agent.kind !== AGY_AGENT ||
          deps.agy.rootSession(expectedSession, true) !== expectedSession))
    )
      return changed()
    if (permitAgyDelivery && agent.status !== 'idle' && agent.status !== 'done')
      return { ok: false, busy: true, error: t('err.working', { name: item.name }) }
    if (agent.status === 'blocked') return inDialog()
    if (
      free &&
      ((agent.status === 'working' &&
        !(
          (agent.kind ?? item.agent) === 'claude' &&
          expectedSession &&
          claudeTurnStopped(readCard(expectedSession))
        )) ||
        (agent.kind === AGY_AGENT && expectedSession && deps.agy.hasRunningSubagent(expectedSession, true)))
    )
      return { ok: false, busy: true, error: t('err.working', { name: item.name }) }
    return null
  }
  let lockSeen = false
  /**
   * Codex's "open in another app" screen takes single keys (`f` makes a fork), so no message goes in there
   * (#1622): the key that looks again is pressed, as a wake does. The refusal while the session is held, null once
   * the screen is another. A scheduled message does not wait for that: it is marked as typed meanwhile, which a
   * board that restarts goes by, and its next try finds the session up.
   */
  const pastLock = async (at: string): Promise<ActionResult | null> => {
    lockSeen = true
    if (probe || boundTerminal !== undefined || !expectedSession) return inDialog()
    const again = await retryCodexLock(defaultCodexOps(cliWakeHerdr, deps.codex), at, expectedSession, {
      timeoutMs: guardDraft ? 0 : LOCK_WAIT_MS,
      sleep: pause,
    })
    return !again || again.ok ? null : { ...inDialog(), error: t('err.wake', { name: item.name, why: again.error }) }
  }
  const codexScreen = (at: string) => herdrText(['agent', 'read', at, '--source', 'visible', '--ansi'], 10_000)
  let pane = item.pane
  if (item.sleeping && probe) return { ok: false, busy: true, error: t('err.sessionChanged', { name: item.name }) }
  if (item.sleeping) {
    const r = await wake(deps, item)
    if (!r.ok) return r
    pane = r.pane ?? pane
  }
  if (!pane) return { ok: false, error: t('err.noPane') }
  let prompting = false
  // Whether a Claude input box was empty just before the message went in (#1327).
  let emptyBefore = false
  try {
    // Only a session just woken waits for its name, whoever woke it: once its agent is up, its card is
    // awake before herdr names it (`unnamed`, #1360). pi's names its session file at once. The card's
    // own `blocked` is not asked: it stands for some seconds after a startup dialog is answered (#1367).
    const waking = item.sleeping || woken || item.unnamed
    const named = waking && !isPiItem(item)
    let agent = named ? await namedAgent(pane, expectedSession) : await agentGet(pane)
    // In a startup dialog (#1252): the session is the card's, herdr only does not name it yet.
    if (named && expectedSession && agent && !agent.session && agent.status === 'blocked') return inDialog()
    // Recheck after wake too: the pane may now host a different session.
    let before = refused(agent)
    // herdr may call Codex's lock screen `blocked` too.
    if (before?.dialog && agent?.kind === CODEX_AGENT && codexOpenElsewhere(await codexScreen(pane).catch(() => ''))) {
      const held = await pastLock(pane)
      if (held) return held
      agent = await agentGet(pane)
      before = refused(agent)
    }
    const kind = agent?.kind === 'claude' || agent?.kind === PI_AGENT || agent?.kind === AGY_AGENT ? agent.kind : null
    if (before?.dialog && look && kind && boundTerminal === undefined && !probe) {
      // Only an empty input box with no dialog over it: text in the box may be a frame the board
      // does not know, or the user's own.
      if ((await shownDraft(pane, kind)) !== '') return before
      // send-text types every character as it is: a line break could submit half the message.
      const typeable = [...text].every(c => c >= ' ' && c !== '\x7f')
      if (!anyway || !typeable)
        return { ...before, error: t('err.blockedNoDialog', { name: item.name }), ...(typeable && { code: 'stale' }) }
      if (kind === AGY_AGENT && waking && (await readyAgyDraft(pane, true)) !== '') return before
      const fresh = await agentGet(pane)
      if (!fresh || fresh.session !== expectedSession || fresh.kind !== kind) return changed()
      if (fresh.status === 'blocked') {
        // The screen once more, right before typing: a dialog that came up meanwhile gets nothing.
        if ((await shownDraft(pane, kind)) !== '') return before
        if (kind === AGY_AGENT) return await submitAgy(deps, pane, expectedSession, fresh, text, () => true)
        return await sendAnyway(pane, kind, text, item.name)
      }
      // herdr no longer says blocked: the usual send below.
    } else if (before) return before
    if (requireAgent) {
      const actualKind = agent?.kind ?? item.agent ?? null
      if (actualKind !== requireAgent) {
        const label = actualKind || 'unknown agent'
        return { ok: false, unsupported: true, error: `${label} does not support --now` }
      }
    }
    const claude = agent?.kind === 'claude' || item.agent === 'claude'
    // Pictures to Claude on the board's own server: the Enter is the board's, once the paste is over.
    const settle = pictures && claude && onServer(deps.cfg)
    let typed = false
    if (claude) {
      // Herdr can miss a dialog (e.g. Teach auto mode). Require the visible prompt for every
      // send; recent scrollback could still contain an old input box. Only scheduled messages
      // also refuse a draft: Enter would send both it and the reminder.
      const screen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000)
      const draft = inputDraft(screen)
      // Typed now it would only hit the limit again, unless it has reset early (limitOver). What the
      // user sends themselves goes in all the same.
      if ((guardDraft || holdAtLimit) && limitWait(screen) && !limitOver(deps, item))
        return { ok: false, busy: true, limit: true, error: t('err.limitWait', { name: item.name }) }
      if (draft === null || (guardDraft && draft !== '')) {
        return {
          ok: false,
          busy: true,
          draft: draft !== null,
          dialog: draft === null,
          error: t(draft === null ? 'err.blocked' : 'err.draft', { name: item.name }),
          ...heldDraft(draft),
        }
      }
      emptyBefore = draft === ''
      // The screen read can take time. Do not send to a replacement session, or one herdr now
      // knows is blocked (or working, for an idle-only reminder).
      const fresh = await agentGet(pane)
      const after = refused(fresh)
      if (after) return after
      if (fresh?.kind !== agent?.kind) return { ok: false, error: t('err.sessionChanged', { name: item.name }) }
      // A message of the board's still in the box, or its pictures still being read (sent again
      // from the thread): it is not typed twice, only its Enter is missing.
      typed = settle && ((!!draft && holdsItsLine(draft, text)) || stillPasting(screen))
    } else if (agent?.kind === AGY_AGENT || item.agent === AGY_AGENT) {
      let draft = await readyAgyDraft(pane, !!waking)
      // The survey and the end of a terminal's answer wait for nobody (#1779, #1781). A probe types nothing.
      if (draft !== '' && !probe) {
        const way = agyWay(pane, ['--source', 'visible'], a => !refused(a))
        if (agyWayHeld(await way.read())) {
          await clearAgyWay(way, `${item.name || pane} (${pane})`, WAY_TIMING)
          draft = await readyAgyDraft(pane, !!waking)
        }
      }
      if (draft !== '') {
        return {
          ok: false,
          busy: true,
          draft: draft !== null,
          dialog: draft === null,
          error: t(draft === null ? 'err.blocked' : 'err.draft', { name: item.name }),
          ...heldDraft(draft),
        }
      }
      const fresh = await agentGet(pane)
      const after = refused(fresh)
      if (after) return after
      if (fresh?.kind !== AGY_AGENT || fresh.kind !== agent?.kind) return changed()
      agent = fresh
    }
    if (boundTerminal !== undefined) {
      // A fresh native snapshot checks both identities together, after any screen read.
      const current = await snapshot()
      const matches = current.panes.filter(p => p.agent_session?.value === expectedSession)
      const [target] = matches
      if (
        matches.length !== 1 ||
        target?.pane_id !== pane ||
        target.terminal_id !== boundTerminal ||
        target.agent !== item.agent ||
        nativeBoardSid(target) !== expectedSession
      )
        return changed()
      const blocked = refused(asAgent({ agent: target }))
      if (blocked) return blocked
      if (target.agent_status !== 'idle' && target.agent_status !== 'done') return changed()
    }
    // herdr can call Codex idle in a startup dialog, and one resumed by its id has its session from its
    // command line before the dialog is answered (#1367): every message looks for a dialog, as Enter
    // would answer it. Codex has the same trouble with a draft, which Enter sends together with the
    // text: only a scheduled message looks for one. It waits and looks again, so a draft that reads like
    // an option may count as a dialog there. Any other message is refused for good: codexKeyedDialog.
    if (agent?.kind === CODEX_AGENT || item.agent === CODEX_AGENT) {
      let screen = await codexScreen(pane)
      if (codexOpenElsewhere(screen)) {
        const held = await pastLock(pane)
        if (held) return held
        screen = await codexScreen(pane)
      }
      // Back on that screen, or on one that cannot be seen: nothing goes in.
      if (lockSeen && (!stripAnsi(screen).trim() || codexOpenElsewhere(screen))) return inDialog()
      if (guardDraft ? codexChoiceDialog(screen) : codexKeyedDialog(screen)) return { ...inDialog(), draft: false }
      if (guardDraft && codexDraft(screen))
        return { ok: false, busy: true, draft: true, error: t('err.draft', { name: item.name }) }
      // One just started drops what is typed before its hooks are done and its input field is up (#1342).
      if (verifyDelivery && !expectedSession && !codexInputReady(stripAnsi(screen)))
        return { ok: false, busy: true, error: t('err.working', { name: item.name }) }
      // As for Claude: the read can take time, and the pane may hold a dialog or another session by now.
      const fresh = await agentGet(pane)
      const after = refused(fresh)
      if (after) return after
      if (fresh?.kind !== agent?.kind) return changed()
    }
    if (probe) return { ok: true }
    if (allowedNow && !(await allowedNow())) return closed()
    if (stillOpen && !stillOpen()) return closed()
    if (verifyDelivery && isCodexItem(item)) {
      let refused = false
      // Asked again inside, after Codex's own reads and right before it types.
      const may = async () => {
        refused = (!!allowedNow && !(await allowedNow())) || (!!stillOpen && !stillOpen())
        return !refused && (permitCodexDelivery?.() ?? true)
      }
      const permit = allowedNow || stillOpen ? may : permitCodexDelivery
      const typed = await submitCodexReminder(deps, item, pane, text, free, permit, codexRun)
      return refused ? closed() : typed
    }
    if (permitAgyDelivery) {
      const draft = await readyAgyDraft(pane, false)
      if (draft !== '')
        return {
          ok: false,
          busy: true,
          draft: draft !== null,
          dialog: draft === null,
          error: t(draft === null ? 'err.blocked' : 'err.draft', { name: item.name }),
        }
      const after = refused(await agentGet(pane))
      if (after) return after
      // Claim after the final prompt and identity checks. Any prompt error after this is ambiguous.
      if (!(await permitAgyDelivery()) || !canContinueAgy?.()) return changed()
    }
    // A thread's continuation typed into Claude Code (Codex's asks inside submitCodexReminder): its
    // consent is read again after the screen reads above.
    if (permitCodexDelivery && !permitCodexDelivery()) return changed()
    // Asked once more after the screen reads above.
    if (allowedNow && !(await allowedNow())) return closed()
    if (stillOpen && !stillOpen()) return closed()
    if (prepareText) {
      const error = await prepared()
      if (error) return error
    }
    // This read and prompt are separate CLI calls, not an atomic identity check and send.
    // A leading dash would be read as an option by the herdr CLI.
    if (agent?.kind === AGY_AGENT) {
      // File preparation and a remote permit can outlive the empty box checked above.
      if (prepareText || permitAgyDelivery || allowedNow) {
        const fresh = await agentGet(pane)
        const after = refused(fresh)
        if (after) return after
        if (fresh?.kind !== AGY_AGENT || (await readyAgyDraft(pane, false)) !== '') return changed()
        agent = fresh
      }
      // The page can queue a message behind the current turn. A node's scheduled send also
      // uses the page endpoint, with holdAtLimit, and still needs a receipt for the scheduler.
      if (look && !holdAtLimit && !waking && agent.status === 'working') {
        try {
          await cliWakeHerdr.prompt(pane, text)
          return { ok: true, agyQueued: true }
        } catch {
          return { ok: false, deliveryUnknown: true, error: t('err.agyDeliveryUnknown') }
        }
      }
      if (reserveAgy && !reserveAgy(text)) return changed()
      return await submitAgy(
        deps,
        pane,
        expectedSession,
        agent,
        text,
        async () =>
          (!allowedNow || (await allowedNow())) && (!stillOpen || stillOpen()) && (!canContinueAgy || canContinueAgy()),
      )
    }
    prompting = true
    if (!typed) await herdr(['agent', 'prompt', pane, /^-/.test(text) ? ` ${text}` : text])
    // Pictures on the board's own server: its Enter once the paste is over (enterAfterPaste).
    if (settle) return await enterAfterPaste(pane, text, item.name)
    // A picture's path in it: the Enter that went with the paste is looked for (#1327).
    if (emptyBefore && (agent?.kind === 'claude' || item.agent === 'claude') && namesImage(text)) {
      const unsent = await enterAfterPicture(deps, pane, item.name, text)
      if (unsent) return unsent
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: t('err.send', { name: item.name, why: messageOf(err) }),
      ...(requireAgent && prompting && { deliveryUnknown: true as const }),
    }
  }
}

export type UrgentResult =
  | { ok: true }
  | {
      ok: false
      error: string
      why: string
      code?: 'file'
      busy?: boolean
      dialog?: boolean
      draft?: boolean
      unsupported?: boolean
      deliveryUnknown?: true
    }

/**
 * Type an urgent message (`board send --now`, #1126) into a live Claude Code pane via `send()`,
 * even mid-turn, preserving multi-line text and file paths. Sleeping sessions, unsupported
 * harnesses, open dialogs, and input-box drafts fall back to the normal queue.
 */
export async function sendUrgent(
  deps: Deps,
  item: Item,
  message: string,
  prepareText?: () => Promise<string>,
): Promise<UrgentResult> {
  if (item.projectMasterOffline) {
    const error = t('projectMaster.offline')
    return { ok: false, error, why: error, unsupported: true }
  }
  const text = String(message ?? '').trim()
  if (!text) return { ok: false, error: t('err.emptyMessage'), why: 'empty message' }
  if (item.day || item.call || item.service || (!item.pane && !item.sleeping))
    return { ok: false, error: t('err.noPane'), why: 'session has no pane', unsupported: true }
  if (item.agent && !canSendNowAgent(item.agent)) {
    return {
      ok: false,
      error: `${item.agent} does not support --now`,
      why: `${item.agent} does not support --now`,
      unsupported: true,
    }
  }
  if (item.sleeping) return { ok: false, error: `${item.name} is asleep`, why: 'session is asleep' }

  const r = await send(deps, item, text, {
    free: false,
    draft: true,
    requireAgent: 'claude',
    ...(prepareText && { prepareText }),
  })
  if (r.ok) return { ok: true }
  const why = r.dialog
    ? 'dialog open'
    : r.draft
      ? 'draft in input box'
      : r.error === t('err.sessionChanged', { name: item.name })
        ? 'session changed in pane'
        : r.error
  return {
    ok: false,
    error: r.error,
    ...(r.code === 'file' && { code: 'file' as const }),
    why,
    ...(r.busy && { busy: true }),
    ...(r.dialog && { dialog: true }),
    ...(r.draft && { draft: true }),
    ...(r.unsupported && { unsupported: true }),
    ...(r.deliveryUnknown && { deliveryUnknown: true as const }),
  }
}

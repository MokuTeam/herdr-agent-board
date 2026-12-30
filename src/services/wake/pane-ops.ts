// Waking a sleeping session in its pane and putting a running one to sleep there: what the wake
// process and the board's own wake both do, ported from herdr-wake's router.mjs (wake, waitReady,
// putToSleep, withPane). The one line typed is `board resume <id> --profile <id>`, which goes to
// the session's folder itself, so there is no `cd` (call 17); the prompt line is cleared first by
// the pane's shell, not by this process's OS (call 18). Nothing is typed into a pane whose
// foreground or input box cannot be read, and no session is woken where the line would lose its
// profile. A session put to sleep gives its pane back where it can (#204, core/wake/freed.ts): once
// Claude has left, the pane is closed, and its tab with it when only herdr-sidebar's panes are
// beside it; it wakes in a new tab then (services/wake/tabs.ts), the line run as the shell starts.
import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir } from 'node:os'
import type { HerdrSnapshot } from '../../adapters/herdr.ts'
import type { WakeHerdr } from '../../adapters/wake-herdr.ts'
import { resumeQuestion } from '../../core/dialogs/claude-resume.ts'
import { inputDraft } from '../../core/dialogs/input-box.ts'
import { sameDir } from '../../core/launch/names.ts'
import { defaultProfileDir, type ProfileSet, profileForDir } from '../../core/profiles.ts'
import {
  type FreedPlace,
  type FreeRules,
  freePlan,
  promptIdle,
  promptRows,
  promptShows,
  tabFocused,
} from '../../core/wake/freed.ts'
import { clearKeyFor, isPosixShell, plainProfile, RESET_KEYS_LINE, wakeLine } from '../../core/wake/rules.ts'
import {
  isChannelsWarning,
  isExitTasksDialog,
  isLineNotFound,
  isTrustDialog,
  RESUME_REFUSED,
} from '../../core/wake/screens.ts'
import { isFreed, type WakeEntry } from '../../core/wake/sessions.ts'
import type { Follow } from './follow.ts'
import { type WakePermit, wakePermit } from './permit.ts'
import { largeResume, type ResumeAnswer } from './resume-large.ts'
import { openTab, type TabOps, type TabPlace } from './tabs.ts'

/** Woken, with the pane it woke in when that is another than the one asked for (a new tab, #204). */
export type WakeOutcome =
  | { ok: true; pane?: string; already?: true }
  | { ok: false; why: 'busy' | 'timeout' | 'trust' | 'blocked' | 'line' | 'away' | 'refused' | 'login'; error: string }

/** The clock and the log, for tests; the real ones by default. */
export interface Timing {
  sleep?(ms: number): Promise<void>
  now?(): number
  log?(text: string): void
}

/** How often a waking pane is looked at. */
const READY_POLL_MS = 1500
/** The development-channels warning gets Enter at most this often, this far apart. */
const MAX_CONFIRMS = 3
const CONFIRM_GAP_MS = 5000
/** "command not found" counts only this long after the wake line: until then its echo may not be there. */
const NOT_FOUND_AFTER_MS = 3000
/** How long Claude has to leave after /exit, looked at each second. */
const EXIT_WAIT_MS = 30_000
const EXIT_POLL_MS = 1000
/** On Windows, pwsh may still be reaping the agent's wrapper or drawing its prompt right after /exit. */
const WIN_SETTLE_MS = 5000
const WIN_SETTLE_POLL_MS = 300
/** The 💤 label before the wake line is typed at the prompt. */
const TYPE_AFTER_RENAME_MS = 500
/** herdr may answer for a pane it has just closed: asked this many times more, this far apart. */
const GONE_CHECKS = 2
const GONE_WAIT_MS = 500

const ERRORS = {
  refused: RESUME_REFUSED,
  busy: 'its pane runs another program',
  timeout: 'it did not start in time',
  unread: 'it did not get ready in time: herdr could not show its screen',
  trust: 'it asks whether to trust the folder: answer in its terminal',
  blocked: 'it waits for an answer in its terminal',
  line: 'command not found: its shell did not run board resume',
} as const
const NOT_A_SESSION = 'it is not a Claude session that board resume can wake'
/** Why a session whose profile id the wake line cannot carry is not woken (and, in the engine, not put to sleep). */
export const PROFILE_NOT_PLAIN = 'its profile id is not a plain word'

function clock(t: Timing = {}): Required<Timing> {
  return {
    sleep: ms => (t.sleep ? t.sleep(ms) : new Promise(resolve => setTimeout(resolve, ms))),
    now: () => (t.now ? t.now() : Date.now()),
    log: text => t.log?.(text),
  }
}

/**
 * The line that wakes the session, or why there is none: not a session id (pi's and Codex's
 * `pane-<id>` keys), or a profile id that `--profile` cannot carry: without it the session would
 * wake in its card's or the pane's shell's profile, not surely its own.
 */
export function lineFor(session: string, profile: string | null | undefined): { line: string } | { error: string } {
  const line = wakeLine(session, profile)
  if (line === null) return { error: NOT_A_SESSION }
  if (typeof profile === 'string' && !plainProfile(profile)) return { error: PROFILE_NOT_PLAIN }
  return { line }
}

/**
 * The pane is at its shell's prompt: herdr gives the shell's pid, and every foreground process it
 * lists, named or not, has that pid. An empty list passes, as in router.mjs: herdr then shows no
 * program in front of the shell. The shell's name, for its clear key, and its pid.
 */
export async function atPrompt(io: WakeHerdr, pane: string): Promise<{ shell: string | null; pid: number } | null> {
  const info = await io.processInfo(pane)
  if (info.shellPid === null || info.foreground.some(p => p.pid !== info.shellPid)) return null
  return { shell: info.shell, pid: info.shellPid }
}

/** A pane held by a withPane call, until its `fn` has ended. */
interface Hold {
  readonly pane: string
  over: boolean
}
/** The holds of the withPane calls the current async context runs inside. */
const holding = new AsyncLocalStorage<readonly Hold[]>()
/** Pane → the end of its last queued operation. */
const locks = new Map<string, Promise<void>>()

/**
 * One operation per pane at a time, in this process: `fn` starts once the pane's earlier ones
 * have ended, whether they failed or not. A call inside an operation that holds the pane already
 * (wakeInPane or putToSleep inside the caller's own withPane) runs `fn` at once, as part of it;
 * work that operation leaves running after it ends queues like any other.
 */
export function withPane<T>(pane: string, fn: () => Promise<T>): Promise<T> {
  const outer = holding.getStore()?.filter(h => !h.over) ?? []
  if (outer.some(h => h.pane === pane)) return fn()
  const hold: Hold = { pane, over: false }
  const next = (locks.get(pane) ?? Promise.resolve())
    .then(() => holding.run([...outer, hold], fn))
    .finally(() => {
      hold.over = true
    })
  const ended = next.then(
    () => {},
    () => {},
  )
  locks.set(pane, ended)
  void ended.then(() => {
    if (locks.get(pane) === ended) locks.delete(pane)
  })
  return next
}

/** Whether an operation of this process holds the pane now (withPane), or waits for it. */
export const paneBusy = (pane: string): boolean => locks.has(pane)

/**
 * Waits until the pane's Claude is ready for input: 'ready', 'trust', 'blocked' or 'timeout'
 * ('timeout' at once when herdr no longer has the pane: it will not start there).
 * Sessions started with development channels first ask for a confirmation; that one dialog gets
 * Enter here, and the large-session resume question its answer by `resumeLarge` (resume-large.ts),
 * the wait then lasting while the summary is made. The folder trust question, and any other, is
 * left to the user. `typed`: the session whose wake line was just run in a POSIX shell; 'line' once
 * that shell answers it with "command not found". A pane or a screen herdr could not show says nothing
 * and is read again on the next look; 'unread' when the time is up and the last look had none.
 */
export async function waitReady(
  io: WakeHerdr,
  pane: string,
  timeoutMs: number,
  t?: Timing & ResumeAnswer & { typed?: string; permit?: WakePermit | undefined },
): Promise<'ready' | 'trust' | 'blocked' | 'timeout' | 'unread' | 'line' | 'refused'> {
  const { sleep, now, log } = clock(t)
  const resume = largeResume(io, pane, { resumeLarge: t?.resumeLarge, name: t?.name, now })
  let confirms = 0
  let lastConfirm: number | null = null
  let idleUnconfirmed = false
  let unread = false
  const since = now()
  for (let deadline = now() + timeoutMs; now() < deadline; await sleep(READY_POLL_MS)) {
    idleUnconfirmed = false
    unread = false
    const p = await io.pane(pane).catch(() => 'unread' as const)
    if (p === 'unread') {
      unread = true
      continue
    }
    if (!p) return 'timeout'
    if (p.agent !== 'claude') {
      if (!p.agent && t?.permit && (await t.permit.refused(io, pane))) return 'refused'
      if (!t?.typed || now() - since < NOT_FOUND_AFTER_MS) continue
      if (isLineNotFound(await io.screen(pane).catch(() => ''), t.typed)) return 'line'
      continue
    }
    const held = await resume.hold(p.agent_status)
    if (held === 'unread') {
      unread = true
      continue
    }
    if (held !== null) {
      deadline = Math.max(deadline, held)
      continue
    }
    if (p.agent_status === 'idle' || p.agent_status === 'done') {
      if (resume.answers) {
        const screen = await io.screen(pane).catch(() => null)
        if (screen === null) {
          unread = true
          continue
        }
        const answered = await resume.answer(screen)
        if (answered !== null) {
          deadline = Math.max(deadline, answered)
          continue
        }
        if (resumeQuestion(screen) !== null) return 'blocked'
        if (!resume.answered && inputDraft(screen) === null) {
          idleUnconfirmed = true
          continue
        }
      }
      return 'ready'
    }
    if (p.agent_status !== 'blocked' || (lastConfirm !== null && now() - lastConfirm < CONFIRM_GAP_MS)) continue
    const screen = await io.screen(pane).catch(() => null)
    if (screen === null) {
      unread = true
      continue
    }
    if (isTrustDialog(screen)) return 'trust'
    const answered = await resume.answer(screen)
    if (answered !== null) {
      deadline = Math.max(deadline, answered)
      continue
    }
    if (confirms >= MAX_CONFIRMS || !isChannelsWarning(screen)) return 'blocked'
    log(`confirming the development channels warning in ${pane}`)
    await io.sendKeys(pane, 'enter')
    confirms++
    lastConfirm = now()
  }
  if (unread) log(`herdr could not show the screen of ${pane}`)
  return idleUnconfirmed ? 'ready' : unread ? 'unread' : 'timeout'
}

export function wakeProfileFor(
  set: ProfileSet,
  dir: string | undefined,
  platform: string = process.platform,
): string | null {
  if (!dir) return null
  const id = profileForDir(set.list, dir)?.id
  if (!id) return null
  return plainProfile(id) || !sameDir(dir, defaultProfileDir(homedir(), platform)) ? id : null
}

/**
 * Where a Claude sleeper whose pane wake closed (#204) comes back: a new tab where it was, under its
 * tab's label (tabs.ts openTab). A move of it to the other agent opens the same (#1129).
 */
export function freedTabPlace(entry: WakeEntry & { freed: FreedPlace }): TabPlace {
  const was = entry.freed
  return {
    ...(was.workspace !== undefined && { workspace: was.workspace }),
    ...(was.workspaceLabel !== undefined && { workspaceLabel: was.workspaceLabel }),
    cwd: entry.cwd ?? '',
    label: entry.name || entry.title || 'claude',
    ...(was.tabLabel !== undefined && { tabLabel: was.tabLabel }),
    ...(was.worktree && { worktree: was.worktree }),
  }
}

export interface WakeClaudeEntryOpts {
  herdr: WakeHerdr
  profiles: ProfileSet
  tabs: TabOps
  follow: Follow
  timeoutMs: number
  platform?: string
  timing?: Timing
  resumeLarge?: ResumeAnswer['resumeLarge']
  reuseLive?: boolean
  snapshot?: () => Promise<HerdrSnapshot>
  onOpened?: (pane: string) => void
  onAwake?: (pane: string, wasFreed: boolean) => Promise<void> | void
}

/**
 * Shared Claude wake helper for a kept or #204 freed session entry: validates the wake line before
 * opening any tab, optionally reuses a live pane when `reuseLive` is set, updates schedule/card
 * follow state, and invokes `wakeInPane`.
 */
export async function wakeClaudeEntry(
  pane: string,
  entry: WakeEntry | undefined,
  session: string,
  opts: WakeClaudeEntryOpts,
): Promise<WakeOutcome> {
  const platform = opts.platform ?? process.platform
  const dir = entry?.profileDir ?? defaultProfileDir(homedir(), platform)
  const profile = wakeProfileFor(opts.profiles, dir, platform)

  const closedProfiles = opts.profiles.list.some(p => p.closed === true)
  if (entry && isFreed(entry)) {
    const found = lineFor(entry.session, profile)
    if ('error' in found) return { ok: false, why: 'line', error: found.error }
    const snap = await (opts.snapshot ? opts.snapshot() : opts.herdr.snapshot())
    if (opts.reuseLive) {
      const up = snap.panes.find(p => p.agent === 'claude' && p.agent_session?.value === entry.session)
      if (up) return { ok: true, pane: up.pane_id, already: true }
    }
    const name = entry.name || entry.title || ''
    const openedPane = await openTab(opts.tabs, freedTabPlace(entry), snap)
    opts.onOpened?.(openedPane)
    try {
      opts.follow.paneOpened(entry.session, openedPane)
    } catch (err) {
      opts.timing?.log?.(`could not update the schedule: ${err instanceof Error ? err.message : String(err)}`)
    }
    const woke = await wakeInPane(
      opts.herdr,
      { pane: openedPane, session: entry.session, profile },
      {
        ...opts.timing,
        closedProfiles,
        timeoutMs: opts.timeoutMs,
        platform,
        fresh: true,
        resumeLarge: opts.resumeLarge,
        name,
      },
    )
    if (!woke.ok) {
      await opts.herdr.rename(openedPane, `💤 ${name}`).catch(() => {})
      return woke
    }
    const finalPane = woke.pane ?? openedPane
    await opts.onAwake?.(finalPane, true)
    return { ok: true, pane: finalPane }
  }

  const woke = await wakeInPane(
    opts.herdr,
    { pane, session: entry?.session ?? session, profile, exited: entry?.exited },
    {
      ...opts.timing,
      closedProfiles,
      timeoutMs: opts.timeoutMs,
      platform,
      resumeLarge: opts.resumeLarge,
      name: entry?.name || entry?.title,
    },
  )
  if (!woke.ok) return woke
  await opts.onAwake?.(woke.pane ?? pane, false)
  return woke
}

/**
 * Resumes the pane's sleeping session with `board resume` in its profile and waits until Claude
 * is ready for input. Only into a pane at its shell's prompt: the line is cleared by that shell's
 * key, for an `exited` one in a POSIX shell the keyboard modes reset (RESET_KEYS_LINE), then the
 * one line run; herdr's errors are thrown. A pane just opened for it (`fresh`, a new
 * tab, #204) gets the line as it is, its shell maybe still starting. Holds the pane (withPane)
 * itself; a caller that does more in the pane right after (the Telegram router types its message)
 * runs both inside its own withPane, which this joins.
 */
export async function wakeInPane(
  io: WakeHerdr,
  target: { pane: string; session: string; profile?: string | null; exited?: boolean | undefined },
  o: Timing & ResumeAnswer & { timeoutMs: number; platform?: string; fresh?: boolean; closedProfiles?: boolean },
): Promise<WakeOutcome> {
  const found = lineFor(target.session, target.profile)
  if ('error' in found) return { ok: false, why: 'line', error: found.error }
  return withPane(target.pane, async () => {
    const prompt = o.fresh ? null : await atPrompt(io, target.pane)
    if (!o.fresh && !prompt) {
      // It may be up already: woken by hand, or by another process since the caller looked.
      const now = await io.pane(target.pane)
      if (now?.agent === 'claude' && now.agent_session?.value === target.session) return { ok: true, already: true }
      return { ok: false, why: 'busy', error: ERRORS.busy }
    }
    clock(o).log(`waking ${target.session} in ${target.pane}`)
    if (prompt) await io.sendKeys(target.pane, clearKeyFor(prompt.shell, o.platform))
    // Only a Claude that ended on its own, or was killed, leaves its keyboard modes on (#1209).
    const resettable = !!prompt && isPosixShell(prompt.shell)
    if (resettable && target.exited) await io.run(target.pane, RESET_KEYS_LINE)
    using permit = o.closedProfiles ? wakePermit(found.line, o.timeoutMs) : undefined
    if (permit) await permit.arm(io, target.pane)
    await io.run(target.pane, found.line)
    // A new tab's shell is not known yet: by the OS then.
    const posix = prompt ? resettable : (o.platform ?? process.platform) !== 'win32'
    const state = await waitReady(io, target.pane, o.timeoutMs, {
      ...o,
      permit,
      ...(posix && { typed: target.session }),
    })
    if (state === 'line') {
      clock(o).log(`waking ${target.session} in ${target.pane} failed: ${ERRORS.line}`)
      // Whatever left the modes on, the next try finds them reset.
      if (resettable) await io.run(target.pane, RESET_KEYS_LINE)
    }
    if (state === 'ready') return { ok: true }
    return { ok: false, why: state === 'unread' ? 'timeout' : state, error: ERRORS[state] }
  })
}

/** What putToSleep tells its caller on the way, for the session file. */
export interface SleepMarks {
  /** /exit is about to be typed. */
  going(now: number): void
  /** Claude left the pane: asleep. */
  slept(now: number): void
  /** It stays up (background tasks, did not exit in time, herdr failed on the way). */
  stayed(): void
  /** Its pane is about to be closed (#204): keep it as asleep there, by its session id. */
  freeing?(place: FreedPlace): void
  /** Its pane is still there after the close: back under its pane. */
  kept?(): void
}

/** What freePane tells its caller: the record moved before the close, and back if the pane stays. */
export type FreeMarks = Required<Pick<SleepMarks, 'freeing' | 'kept'>>

/**
 * Freezes/settles a shell pane check right after an agent exits on Windows: pwsh may still be
 * unwinding its wrapper or drawing the prompt (`promptIdle`), and child processes are verified via
 * `alone` (herdr omits them on Windows). Non-Windows returns `atPrompt` + `promptIdle` immediately.
 */
async function readyToFree(io: WakeHerdr, target: { pane: string; session: string }, o: FreeOptions): Promise<boolean> {
  const win = (o.platform ?? process.platform) === 'win32'
  const check = async (): Promise<boolean> => {
    const prompt = await atPrompt(io, target.pane)
    if (!prompt || !promptIdle(await io.screen(target.pane), target.session)) return false
    if (win && o.alone) return (await o.alone(prompt.pid)) === true
    return true
  }
  if (!win || !o.waitSettle) return check()
  const getNow = o.clockNow ?? (() => o.now)
  if (!freePlan(await io.snapshot(), target.pane, getNow(), o)) return false
  for (const deadline = getNow() + WIN_SETTLE_MS; ; ) {
    if (await check()) return true
    if (getNow() >= deadline) return false
    await o.sleep(WIN_SETTLE_POLL_MS)
  }
}

/**
 * Wait until the pane is at its shell's prompt: one immediate check outside Windows; on Windows,
 * polls briefly so a slow `pwsh` prompt still receives the wake line (#888).
 */
export async function waitPrompt(
  io: WakeHerdr,
  pane: string,
  c: Required<Timing>,
  platform: string = process.platform,
): Promise<{ shell: string | null; pid: number } | null> {
  const first = await atPrompt(io, pane).catch(() => null)
  if (first || platform !== 'win32') return first
  for (const deadline = c.now() + WIN_SETTLE_MS; c.now() < deadline; ) {
    await c.sleep(WIN_SETTLE_POLL_MS)
    const next = await atPrompt(io, pane).catch(() => null)
    if (next) return next
  }
  return null
}

/**
 * Closes a sleeper's pane, or its tab when only herdr-sidebar's panes are beside it, where
 * core/wake/freed.ts freePlan allows on a snapshot taken right before the close: only while the
 * pane is at its shell's prompt with nothing started in it, and its screen shows an empty prompt or
 * the session's wake line (promptIdle). `freeing` comes before the close, so a wake that stops
 * meanwhile keeps the sleeper; a close that fails may have closed all the same, so herdr is asked
 * after it, and again a moment later while it still shows the pane (an answer from before the close
 * took effect): the pane there each time, `kept` follows and null comes back; gone, or herdr not
 * saying, where it comes back.
 */
export async function freePane(
  io: WakeHerdr,
  target: { pane: string; session: string },
  marks: FreeMarks,
  o: FreeOptions,
): Promise<FreedPlace | null> {
  if (!(await readyToFree(io, target, o))) return null
  return closeFreed(io, target.pane, marks, { ...o, now: o.clockNow ? o.clockNow() : o.now })
}

export type FreeOptions = FreeRules & {
  now: number
  log(text: string): void
  sleep(ms: number): Promise<void>
  platform?: string
  waitSettle?: boolean
  alone?: (shellPid: number) => Promise<boolean | null>
  clockNow?: () => number
}

/** freePane once its shell is judged: the close where freePlan allows it, on a snapshot taken now. */
async function closeFreed(io: WakeHerdr, pane: string, marks: FreeMarks, o: FreeOptions): Promise<FreedPlace | null> {
  const plan = freePlan(await io.snapshot(), pane, o.now, o)
  if (!plan || o.keepPane?.()) return null
  marks.freeing(plan.place)
  try {
    if ('tab' in plan.close) await io.closeTab(plan.close.tab)
    else await io.closePane(plan.close.pane)
  } catch (err) {
    o.log(`closing ${pane}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const there = (): Promise<boolean> =>
    io.pane(pane).then(
      p => p !== null,
      () => false,
    )
  let still = await there()
  for (let i = 0; still && i < GONE_CHECKS; i++) {
    await o.sleep(GONE_WAIT_MS)
    still = await there()
  }
  if (!still) return plan.place
  marks.kept()
  return null
}

/**
 * What lookAgain made of a kept sleeper's pane: given back; kept with its wake line at its prompt
 * (a later look may give it back), or with the line typed again there; kept for good (nothing about
 * this shell changes that by itself); no answer yet (a shell still starting: ask again); left alone
 * while the user looks at its tab.
 */
export type LookedAt = 'freed' | 'line' | 'typed' | 'kept' | 'later' | 'focused'

/**
 * A sleeper kept in its pane, looked at again (#243): its pane given back as freePane gives it, now
 * that what kept it may have gone (its tab no longer looked at, the tabs before it closed, nobody
 * else coming back to its workspace). Only while its shell is as a sleep left it: its last prompt
 * holds its wake line, nothing run there since.
 *
 * In a pane herdr gave a new terminal (`restored`) an empty prompt will do too, but only in a shell
 * that has just started: another shell process than the one noted in that pane (`shellPid`; herdr's
 * live handoff gives a pane a new terminal and keeps its shell), one prompt row on its screen
 * (anything run there shows more, its commands, a remote shell's or a REPL's prompt, unless the
 * screen was cleared since), and, where herdr does not list a program the shell started (Windows),
 * nothing started under it in the process table (`alone`: null when that cannot be read, 'later').
 * A pane that stays then gets its wake line typed again (`line`, none for a session the user
 * exited) as a sleep leaves it ('typed'), but never while the user looks at its tab ('focused', on
 * a snapshot taken right before the typing). The screen is read first: a restored shell that shows
 * no prompt yet is still starting ('later').
 */
export async function lookAgain(
  io: WakeHerdr,
  target: { pane: string; session: string; line: string | null; shellPid?: number },
  marks: FreeMarks,
  o: FreeOptions & { restored: boolean; alone?: (shellPid: number) => Promise<boolean | null> },
): Promise<LookedAt> {
  const { pane, session, line } = target
  const screen = await io.screen(pane)
  const shows = promptShows(screen, session)
  if (shows === 'none') return o.restored ? 'later' : 'kept'
  if (shows === 'other') return 'kept'
  const prompt = await atPrompt(io, pane)
  if (!prompt) return 'kept'
  if (shows === 'empty') {
    if (!o.restored || prompt.pid === target.shellPid || promptRows(screen) !== 1) return 'kept'
    const alone = o.alone ? await o.alone(prompt.pid) : true
    if (alone === null) return 'later'
    if (!alone) return 'kept'
  }
  if (await closeFreed(io, pane, marks, o)) return 'freed'
  if (shows === 'line') return 'line'
  if (line === null || !(await atPrompt(io, pane))) return 'kept'
  if (tabFocused(await io.snapshot(), pane)) return 'focused'
  await io.sendText(pane, line)
  return 'typed'
}

/** Types /exit and waits for Claude to leave: 'slept', 'tasks' (Esc pressed on that dialog) or 'up'. */
async function exitClaude(
  io: WakeHerdr,
  pane: string,
  { sleep, now }: Required<Timing>,
): Promise<'slept' | 'tasks' | 'up'> {
  await io.prompt(pane, '/exit')
  for (const deadline = now() + EXIT_WAIT_MS; now() < deadline; await sleep(EXIT_POLL_MS)) {
    const after = await io.pane(pane)
    if (!after) return 'up'
    // "The following will stop when you exit": it runs background work after all. Stay.
    if (after.agent === 'claude' && after.agent_status === 'blocked' && isExitTasksDialog(await io.screen(pane))) {
      await io.sendKeys(pane, 'esc')
      return 'tasks'
    }
    if (!after.agent) return 'slept'
  }
  return 'up'
}

/**
 * /exit an idle session, then give its pane back (`free`, freePane: `freeing` follows, and `kept`
 * when the pane stays), or leave it marked `💤 <name>` with the wake line typed at its prompt, not
 * run. Holds the pane (withPane)
 * itself, or joins its caller's hold of it. Refuses (false, no /exit) unless the session could be
 * woken by that line, and the pane holds Claude with this session, idle or done, with an empty
 * input box it can read. After `going`, `slept` or `stayed` follows, even when herdr fails.
 */
export async function putToSleep(
  io: WakeHerdr,
  target: { pane: string; session: string; name: string; profile?: string | null },
  marks: SleepMarks,
  t?: Timing & {
    free?: FreeRules | false
    platform?: string
    alone?: (shellPid: number) => Promise<boolean | null>
  },
): Promise<boolean> {
  const found = lineFor(target.session, target.profile)
  if ('error' in found) return false
  const c = clock(t)
  const { pane, name } = target
  return withPane(pane, async () => {
    const cur = await io.pane(pane)
    if (cur?.agent !== 'claude' || cur.agent_session?.value !== target.session) return false
    if (cur.agent_status !== 'idle' && cur.agent_status !== 'done') return false
    if (inputDraft(await io.inputBox(pane)) !== '') return false
    marks.going(c.now())
    let end: 'slept' | 'tasks' | 'up'
    try {
      end = await exitClaude(io, pane, c)
    } catch (err) {
      marks.stayed()
      throw err
    }
    if (end !== 'slept') {
      marks.stayed()
      c.log(
        end === 'tasks'
          ? `${name} in ${pane} has background tasks, left it running`
          : `${name} in ${pane} did not exit`,
      )
      return false
    }
    marks.slept(c.now())
    if (t?.free) {
      const free = { freeing: marks.freeing ?? (() => {}), kept: marks.kept ?? (() => {}) }
      const place = await freePane(io, { pane, session: target.session }, free, {
        ...t.free,
        now: c.now(),
        clockNow: c.now,
        log: c.log,
        sleep: c.sleep,
        ...(t.platform !== undefined && { platform: t.platform }),
        waitSettle: true,
        ...(t.alone !== undefined && { alone: t.alone }),
      }).catch(err => {
        c.log(`${name}: its pane ${pane} could not be closed: ${err instanceof Error ? err.message : String(err)}`)
        return null
      })
      if (place) {
        c.log(`put ${name} to sleep, its pane ${pane} closed`)
        return true
      }
    }
    await io.rename(pane, `💤 ${name}`).catch(() => {})
    await c.sleep(TYPE_AFTER_RENAME_MS)
    // Typed for the user to run, only at the shell's prompt (nothing else took the pane meanwhile).
    const prompt = await waitPrompt(io, pane, c, t?.platform)
    if (prompt) await io.sendText(pane, found.line).catch(() => {})
    c.log(`put ${name} to sleep in ${pane}`)
    return true
  })
}

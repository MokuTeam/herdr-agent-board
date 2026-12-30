// Putting an Antigravity CLI (`agy`) session to sleep in its pane, and waking it there or in a new
// tab (#631, part of #127): what the wake process does for `agy`, and the board itself while wake
// does not answer. To sleep, `agy` must be idle (herdr says idle/done, no running subagent helpers,
// input box empty); what brings it back is kept first (`going`), then `/exit` is sent cleanly (with
// `Ctrl+D Ctrl+D` fallback if `/exit` does not take), and the pane is left `💤 <name>` with
// `board resume --agy <id>` typed at its prompt. To wake, that line is run in the sleeper's own
// pane while it is a shell as it was left, else in a new tab of its workspace (or a new workspace
// when that is gone too), until herdr shows `agy` back and idle; if herdr has not yet observed a
// `PreInvocation` hook for the resumed conversation, its session id is reported so the board and
// scheduler see the resumed UUID immediately.
import { existsSync } from 'node:fs'
import { type AgyHome, createAgyHome } from '../../adapters/agy-home.ts'
import { type AgyProcess, agyProcessIn } from '../../adapters/agy-processes.ts'
import { commandLineSession, type HerdrPane, herdrText } from '../../adapters/herdr.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { cliWakeHerdr, type WakeHerdr } from '../../adapters/wake-herdr.ts'
import { AGY_AGENT } from '../../core/agy.ts'
import { CODEX_AGENT, codexLockKeys, codexOpenElsewhere, codexPromptAt } from '../../core/codex.ts'
import { agyDraft, agyFeedbackSurvey } from '../../core/dialogs/agy-dialogs.ts'
import { codexHooksMenu } from '../../core/dialogs/codex-input.ts'
import { stripAnsi } from '../../core/dialogs/input-box.ts'
import { stillTyped } from '../../core/launch/spawn-args.ts'
import {
  type AgySleeper,
  type AgySnapshot,
  agyReportArgs,
  agyResumeArgv,
  agySleeperPane,
  agySleepLabel,
  agyWakeLine,
} from '../../core/wake/agy.ts'
import type { FreedPlace, FreeRules } from '../../core/wake/freed.ts'
import { CANNOT_WAKE, clearKeyFor } from '../../core/wake/rules.ts'
import { RESUME_REFUSED } from '../../core/wake/screens.ts'
import { atPrompt, freePane, type Timing, type WakeOutcome, waitPrompt, withPane } from './pane-ops.ts'
import { type WakePermit, wakePermit } from './permit.ts'
import { defaultTabOps, openTab, type TabOps, type TabPlace } from './tabs.ts'

interface ShellAgentOps extends TabOps {
  herdr: WakeHerdr
  hasConversation(session: string): boolean
  platform?: string
}

/** What Antigravity's terminal and resume command need. */
export interface AgyOps extends ShellAgentOps {
  codex?: never
  /** `agy` in the pane, from herdr's process-info; null when unavailable. */
  agyProcess(pane: string): Promise<AgyProcess | null>
  hasRunningHelpers(session: string): boolean
  /** Report the resumed conversation UUID when its PreInvocation hook has not run yet. */
  reportSession(pane: string, session: string): Promise<void>
  /**
   * The conversation's title (its preview when it has none, '' when neither) as the board reads it
   * for an agy card's name: part of the name a session goes to sleep under (#1180).
   */
  sessionTitle(session: string): string
  sessionNativeTitle?: (session: string) => string
  /** Last activity timestamp (ms) for the conversation, or null when unknown. */
  lastActivity?(session: string): number | null
}

/** Codex readiness requires a session ID, reported by herdr or verified from foreground argv. */
export interface CodexOps extends ShellAgentOps {
  codex: { line(session: string): string | null; draft(screen: string): string | null }
  /** Last activity timestamp (ms) for the conversation, or null when unknown. */
  lastActivity?(session: string): number | null
}

type SleeperOps = AgyOps | CodexOps

/** What putAgyToSleep tells its caller on the way, for wake's agy file. */
export interface AgySleepMarks {
  /** `agy` is about to exit: keep the sleeper. */
  going(sleeper: AgySleeper): void
  /** It stays up (`agy` did not exit, or herdr failed on the way): forget it. */
  stayed(): void
  /** Its pane is about to be closed (#204, #888): keep where it comes back. */
  freeing?(place: FreedPlace): void
  /** Its pane stayed after the close: drop its freed place. */
  kept?(): void
}

/** How long `agy` has to leave after `/exit` (and `Ctrl+D Ctrl+D` fallback). */
const EXIT_WAIT_MS = 15_000
const EXIT_POLL_MS = 500
/** If `/exit` did not exit by this mark while `agy` stays idle, try `Ctrl+D Ctrl+D`. */
const CTRL_D_AFTER_MS = 6000
const CTRL_D_GAP_MS = 400
/** The 💤 label before the wake line is typed at the prompt. */
const TYPE_AFTER_RENAME_MS = 500
/** How often a waking pane is looked at. */
const READY_POLL_MS = 1000
/** How many looks, READY_POLL_MS apart, Codex has to leave its lock screen after `r`. */
const LOCK_RETRY_LOOKS = 5
/** How long putAgyToSleep waits for the prompt after dismissing the HaTS feedback survey. */
const SURVEY_DISMISS_WAIT_MS = 3000
const SURVEY_DISMISS_POLL_MS = 200

const ERRORS = {
  refused: RESUME_REFUSED,
  timeout: 'it did not start in time',
  blocked: 'it waits for an answer in its terminal',
  locked: 'this conversation is open in another app',
} as const

const stalled = (err: unknown): boolean => isRecord(err) && /agent_prompt_stalled/.test(`${err.code} ${err.message}`)

function clock(t: Timing = {}): Required<Timing> {
  return {
    sleep: ms => (t.sleep ? t.sleep(ms) : new Promise(resolve => setTimeout(resolve, ms))),
    now: () => (t.now ? t.now() : Date.now()),
    log: text => t.log?.(text),
  }
}

export type AgySleepOutcome = { ok: true; sleeper: AgySleeper } | { ok: false; error: string }

/**
 * What came of `/exit`: 'free' it left and its pane is at the shell's prompt, 'left' Codex is gone but
 * its pane is not at a prompt or is gone too (#1726), 'up' it had not left when the wait ended.
 */
type Exit = 'free' | 'left' | 'up'

/** Sends `/exit` to an idle `agy` pane (retrying Enter if completion held it, then `Ctrl+D Ctrl+D`), waiting for `!p.agent`. */
async function exitAgy(
  io: WakeHerdr,
  pane: string,
  c: Required<Timing>,
  kind = String(AGY_AGENT),
  session?: string,
): Promise<Exit> {
  try {
    await io.prompt(pane, '/exit')
  } catch (err) {
    // `/exit` runs locally without a model turn: herdr can report agent_prompt_stalled.
    if (!stalled(err)) throw err
  }
  const start = c.now()
  let retriedEnter = false
  let sentCtrlD = false
  for (const deadline = start + EXIT_WAIT_MS; c.now() < deadline; await c.sleep(EXIT_POLL_MS)) {
    const p = await io.pane(pane)
    if (!p) return session ? 'left' : 'up'
    if (!p.agent) {
      if (!session || (await atPrompt(io, pane))) return 'free'
      continue
    }
    if (p.agent !== kind || (session && p.agent_session?.value !== session)) return 'up'
    if (session && p.agent_status === 'blocked') return 'up'
    const elapsed = c.now() - start
    if (!retriedEnter && elapsed >= EXIT_POLL_MS) {
      retriedEnter = true
      const screen = await io.screen(pane).catch(() => '')
      if (session ? codexPromptAt(screen, '/exit') === 'typed' : stillTyped(screen, '/exit'))
        await io.sendKeys(pane, 'enter').catch(() => {})
    }
    if (
      !session &&
      !sentCtrlD &&
      elapsed >= CTRL_D_AFTER_MS &&
      (p.agent_status === 'idle' || p.agent_status === 'done')
    ) {
      sentCtrlD = true
      await io.sendKeys(pane, 'ctrl+d').catch(() => {})
      await c.sleep(CTRL_D_GAP_MS)
      // Re-check before the second Ctrl+D so a shell that already got the pane back never receives it.
      const mid = await io.pane(pane)
      if (!mid) return 'up'
      if (!mid.agent) return 'free'
      if (mid.agent !== AGY_AGENT) return 'up'
      await io.sendKeys(pane, 'ctrl+d').catch(() => {})
    }
  }
  const last = await io.pane(pane)
  if (!last) return session ? 'left' : 'up'
  if (last.agent) return 'up'
  return !session || (await atPrompt(io, pane)) ? 'free' : 'left'
}

async function dismissSurvey(
  io: WakeHerdr,
  pane: string,
  name: string,
  screen: string,
  c: Required<Timing>,
): Promise<string> {
  await io.sendText(pane, '0')
  c.log(`dismissed feedback survey in ${name} (${pane})`)
  let next = screen
  for (const deadline = c.now() + SURVEY_DISMISS_WAIT_MS; c.now() < deadline; ) {
    await c.sleep(SURVEY_DISMISS_POLL_MS)
    next = await io.inputBox(pane).catch(() => next)
    if (!agyFeedbackSurvey(next) && agyDraft(next) !== null) return next
  }
  return next
}

/**
 * Puts the Antigravity session in `target.pane` to sleep: only one herdr shows there on that
 * conversation UUID, idle or done, with no running subagents and an empty input box, whose
 * conversation exists on disk and which `board resume --agy <id>` can bring back (`board` on PATH).
 * Holds the pane (`withPane`).
 */
export async function putAgyToSleep(
  ops: SleeperOps,
  target: { pane: string; session: string; name: string; workspaceLabel?: string },
  marks: AgySleepMarks,
  t: Timing & {
    boardOnPath: boolean
    reaper?: boolean
    free?: FreeRules | false
    platform?: string
    alone?: (shellPid: number) => Promise<boolean | null>
  },
): Promise<AgySleepOutcome> {
  const c = clock(t)
  const { pane, session, name } = target
  const no = (error: string): AgySleepOutcome => ({ ok: false, error })
  const kind = ops.codex ? 'codex' : AGY_AGENT
  const line = ops.codex ? ops.codex.line(session) : agyWakeLine(session)
  if (!line)
    return no(`${name} cannot be put to sleep: it has no ${ops.codex ? 'Codex' : 'Antigravity'} conversation id`)
  if (!t.boardOnPath) return no(`${name} cannot be put to sleep: ${CANNOT_WAKE.board}`)
  if (!ops.hasConversation(session)) return no(`${name} cannot be put to sleep: ${CANNOT_WAKE.transcript}`)
  return withPane(pane, async () => {
    const cur = await ops.herdr.pane(pane)
    if (cur?.agent !== kind || cur.agent_session?.value !== session) return no(`no running session named ${pane}`)
    if (cur.agent_status !== 'idle' && cur.agent_status !== 'done') return no(`${name} is not idle`)
    if (!ops.codex && ops.hasRunningHelpers(session))
      return no(`${name} is not idle (subagents or background tasks are still running)`)
    let screen = await ops.herdr.inputBox(pane)
    if (!ops.codex && agyFeedbackSurvey(screen)) {
      screen = await dismissSurvey(ops.herdr, pane, name, screen, c)
      const after = await ops.herdr.pane(pane)
      if (after?.agent !== kind || after.agent_session?.value !== session) return no(`no running session named ${pane}`)
      if (after.agent_status !== 'idle' && after.agent_status !== 'done') return no(`${name} is not idle`)
      if (ops.hasRunningHelpers(session))
        return no(`${name} is not idle (subagents or background tasks are still running)`)
    }
    const draft = (ops.codex?.draft ?? agyDraft)(screen)
    if (draft !== '') return no(`${name} did not go to sleep (busy, or text in its input box)`)
    const proc = ops.codex ? null : await ops.agyProcess(pane).catch(() => null)
    const argv = proc?.argv ?? []
    if (!ops.codex && argv.length) {
      const resume = agyResumeArgv(argv, session)
      if ('error' in resume) return no(`${name} cannot be put to sleep: ${resume.error}`)
    }
    const sleeper: AgySleeper = {
      session,
      name,
      pane,
      ...(cur.workspace_id !== undefined && { workspace: cur.workspace_id }),
      ...(target.workspaceLabel && { workspaceLabel: target.workspaceLabel }),
      cwd: cur.cwd ?? '',
      argv,
      slept_at: c.now(),
    }
    marks.going(sleeper)
    let exit: Exit
    try {
      exit = await exitAgy(ops.herdr, pane, c, kind, ops.codex ? session : undefined)
    } catch (err) {
      marks.stayed()
      throw err
    }
    if (exit === 'up') {
      marks.stayed()
      if (!t.reaper) c.log(`${name} (${kind}) in ${pane} did not exit`)
      return no(`${name} did not go to sleep (${ops.codex ? 'Codex' : 'Antigravity'} did not exit)`)
    }
    if (exit === 'left') {
      // Codex is gone, so its session sleeps. What is in front of the shell is not ours to close, and
      // no line is typed into it: the wake opens a tab when the pane is still not free then.
      await ops.herdr.rename(pane, agySleepLabel(sleeper)).catch(() => {})
      c.log(`put ${name} (${kind}) to sleep in ${pane}, which is not at its prompt`)
      return { ok: true, sleeper }
    }
    const platform = t.platform ?? ops.platform
    if (t.free) {
      const free = { freeing: marks.freeing ?? (() => {}), kept: marks.kept ?? (() => {}) }
      const place = await freePane(ops.herdr, { pane, session }, free, {
        ...t.free,
        now: c.now(),
        clockNow: c.now,
        log: c.log,
        sleep: c.sleep,
        ...(platform !== undefined && { platform }),
        waitSettle: true,
        ...(t.alone !== undefined && { alone: t.alone }),
      }).catch(err => {
        c.log(`${name}: its pane ${pane} could not be closed: ${err instanceof Error ? err.message : String(err)}`)
        return null
      })
      if (place) {
        c.log(`put ${name} (${kind}) to sleep, its pane ${pane} closed`)
        return { ok: true, sleeper: { ...sleeper, freed: place } }
      }
    }
    await ops.herdr.rename(pane, agySleepLabel(sleeper)).catch(() => {})
    await c.sleep(TYPE_AFTER_RENAME_MS)
    const prompt = await waitPrompt(ops.herdr, pane, c, platform)
    if (prompt) await ops.herdr.sendText(pane, line).catch(() => {})
    c.log(`put ${name} (${kind}) to sleep in ${pane}`)
    return { ok: true, sleeper }
  })
}

/**
 * Waits until herdr shows `agy` in the pane, free: 'ready'; 'blocked' when it waits for an answer
 * there; 'timeout' when time is up or herdr no longer has the pane. Because herdr's own `agy`
 * integration reports `agent_session` only on `PreInvocation`, an idle `agy` pane with no
 * `agent_session` yet gets `reportSession(pane, session)` so herdr associates it immediately.
 */
export async function waitAgyReady(
  ops: Pick<AgyOps, 'herdr' | 'reportSession' | 'codex'> | Pick<CodexOps, 'herdr' | 'codex'>,
  pane: string,
  session: string,
  timeoutMs: number,
  t?: Timing,
  permit?: WakePermit,
): Promise<'ready' | 'refused' | 'blocked' | 'locked' | 'timeout'> {
  const { sleep, now } = clock(t)
  const want = session.toLowerCase()
  for (const deadline = now() + timeoutMs; now() < deadline; await sleep(READY_POLL_MS)) {
    const p = ops.codex ? await ops.herdr.pane(pane, { verifyCodexResume: true }) : await ops.herdr.pane(pane)
    if (!p) return 'timeout'
    if (!p.agent && permit && (await permit.refused(ops.herdr, pane))) return 'refused'
    if (p.agent !== (ops.codex ? 'codex' : AGY_AGENT)) continue
    const got = p.agent_session?.value
    if (got && got.toLowerCase() !== want) continue
    if (ops.codex) {
      const screen = await ops.herdr.screen(pane).catch(() => '')
      if (codexOpenElsewhere(screen)) return 'locked'
      // The owner's to answer (#1565), also while herdr calls it idle.
      if (codexHooksMenu(screen)) return 'blocked'
    }
    if (p.agent_status === 'idle' || p.agent_status === 'done') {
      if (!got) {
        if (ops.codex) continue
        await ops.reportSession(pane, session).catch(() => {})
      }
      return 'ready'
    }
    if (p.agent_status === 'blocked') return 'blocked'
  }
  return 'timeout'
}

/**
 * A Codex pane seen on "This conversation is open in another app" stays on it when the session is free again:
 * only the key `r` looks again (#1622). Pressed once, and only on that very screen, read just before: `f` there
 * makes a fork, so no text may go in. Null when the pane shows another screen by now, else how the session came
 * out within `timeoutMs` (0: the key is pressed, nothing is waited for). A read that fails or is empty shows no
 * other screen: still locked.
 */
export async function retryCodexLock(
  ops: Pick<CodexOps, 'herdr' | 'codex'>,
  pane: string,
  session: string,
  t: Timing & { timeoutMs: number },
): Promise<AgyWakeOutcome | null> {
  const c = clock(t)
  const left = (screen: string): boolean => !!screen.trim() && !codexOpenElsewhere(screen)
  const read = (): Promise<string> => ops.herdr.screen(pane).catch(() => '')
  return withPane(pane, async () => {
    const shown = await read()
    if (left(shown)) return null
    let state: Awaited<ReturnType<typeof waitAgyReady>> = 'locked'
    if (codexLockKeys(shown)) {
      await ops.herdr.sendKeys(pane, 'r')
      const end = c.now() + t.timeoutMs
      for (let i = 0; state === 'locked' && i < LOCK_RETRY_LOOKS && c.now() < end; i++) {
        await c.sleep(Math.min(READY_POLL_MS, end - c.now()))
        if (left(await read())) state = await waitAgyReady(ops, pane, session, end - c.now(), t)
      }
    }
    return state === 'ready' ? { ok: true, pane } : { ok: false, why: state, error: ERRORS[state] }
  })
}

/** A queued pane run can leave the resume line in the shell. Submit that exact line once. */
async function runCodexWakeLine(
  io: WakeHerdr,
  pane: string,
  line: string,
  shell: Awaited<ReturnType<typeof atPrompt>>,
  terminal: string | undefined,
  c: Required<Timing>,
): Promise<void> {
  await io.run(pane, line)
  if (!shell || !terminal) return
  await c.sleep(READY_POLL_MS)
  if ((await atPrompt(io, pane))?.pid !== shell.pid) return
  const visible =
    stripAnsi(await io.screen(pane))
      .trimEnd()
      .split('\n')
      .at(-1) ?? ''
  if (!visible.endsWith(line) || !/[%$#>] $/.test(visible.slice(0, -line.length))) return
  const current = await io.pane(pane)
  if (!current || current.agent || current.terminal_id !== terminal) return
  if ((await atPrompt(io, pane))?.pid !== shell.pid) return
  await io.sendKeys(pane, 'enter')
}

/**
 * Where an agy (or Codex) sleeper wakes when its own pane is not as it was left: a new tab where it
 * was, by where wake closed its pane, else by the workspace it slept in (tabs.ts openTab). `label`:
 * its name, or the agent's. A move of it to the other agent opens the same (#1129).
 */
export function agyTabPlace(sleeper: AgySleeper, label: string): TabPlace {
  const was = sleeper.freed
  const workspace = was?.workspace ?? sleeper.workspace
  const workspaceLabel = was?.workspaceLabel ?? sleeper.workspaceLabel
  return {
    ...(workspace !== undefined && { workspace }),
    ...(workspaceLabel !== undefined && { workspaceLabel }),
    cwd: sleeper.cwd,
    label,
    ...(was?.tabLabel !== undefined && { tabLabel: was.tabLabel }),
    ...(was?.worktree && { worktree: was.worktree }),
  }
}

export type AgyWakeOutcome =
  | { ok: true; pane: string; already?: true }
  | Exclude<WakeOutcome, { ok: true }>
  | { ok: false; why: 'locked'; error: string }

/**
 * Any pane already running Codex on `session`, preferring a healthy one over one stopped at
 * Codex's lock screen. The panes the snapshot gives that session come first, each verified again.
 * Then those whose session herdr does not name itself: what the snapshot says of them comes from
 * their command line and may be 10 s old, from before this Codex started there (#1303).
 */
async function findRunningCodexPane(
  io: WakeHerdr,
  snap: Pick<AgySnapshot, 'panes'>,
  session: string,
): Promise<{ pane: HerdrPane; locked: boolean } | null> {
  const want = session.toLowerCase()
  const runs = (p: HerdrPane): boolean => p.agent === CODEX_AGENT && p.agent_session?.value?.toLowerCase() === want
  const unsure = (p: HerdrPane): boolean =>
    p.agent === CODEX_AGENT && !runs(p) && (!p.agent_session?.value || !!commandLineSession(p))
  const panes = snap.panes as HerdrPane[]
  let firstLocked: HerdrPane | null = null
  for (const p of [...panes.filter(runs), ...panes.filter(unsure)]) {
    const checked = await io.pane(p.pane_id, { verifyCodexResume: true }).catch(() => p)
    if (!checked || !runs(checked)) continue
    const screen = await io.screen(checked.pane_id).catch(() => '')
    if (!codexOpenElsewhere(screen)) return { pane: checked, locked: false }
    firstLocked ??= checked
  }
  return firstLocked ? { pane: firstLocked, locked: true } : null
}

async function closeOpenedTab(
  io: WakeHerdr,
  pane: string,
  label: string,
  kind: string,
  c: Required<Timing>,
): Promise<void> {
  await withPane(pane, async () => {
    try {
      const current = await io.pane(pane).catch(() => null)
      if (current?.tab_id) await io.closeTab(current.tab_id).catch(() => io.closePane(pane))
      else await io.closePane(pane)
      c.log(`closed tab for ${label} (${kind}) (${pane}): ${ERRORS.locked}`)
    } catch (err) {
      c.log(`could not close tab for ${label} (${kind}) (${pane}): ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}

/**
 * Wakes the sleeper with `board resume --agy <id>`: in its own pane while it is a shell as it was
 * left, at its prompt (the line cleared first by that shell's key); else in a new tab of its
 * workspace, in its folder (the home folder when that is gone). Then waits until `agy` is back and
 * idle (`waitAgyReady`). Where it woke is in the answer.
 */
export async function wakeAgy(
  ops: SleeperOps,
  sleeper: AgySleeper,
  snap: AgySnapshot,
  o: Timing & { timeoutMs: number; closedProfiles?: boolean },
): Promise<AgyWakeOutcome> {
  const c = clock(o)
  const kind = ops.codex ? 'codex' : AGY_AGENT
  const line = ops.codex ? ops.codex.line(sleeper.session) : agyWakeLine(sleeper.session)
  if (!line)
    return {
      ok: false,
      why: 'line',
      error: `it has no ${ops.codex ? 'Codex' : 'Antigravity'} conversation id to wake it by`,
    }
  if (!ops.hasConversation(sleeper.session)) return { ok: false, why: 'line', error: 'its conversation is gone' }
  const label = sleeper.name || kind
  const activeSnap = ops.codex ? await ops.herdr.snapshot().catch(() => snap) : snap
  if (ops.codex) {
    const existing = await findRunningCodexPane(ops.herdr, activeSnap, sleeper.session)
    if (existing) {
      if (existing.locked) {
        c.log(`existing pane ${existing.pane.pane_id} for ${label} (${kind}) is locked: ${ERRORS.locked}`)
        const again = await retryCodexLock(ops, existing.pane.pane_id, sleeper.session, o)
        if (again) return again
      }
      const st = existing.pane.agent_status
      if (st === 'idle' || st === 'done' || st === 'working') {
        c.log(`reusing existing pane ${existing.pane.pane_id} for ${label} (${kind})`)
        return { ok: true, pane: existing.pane.pane_id, already: true }
      }
      if (st === 'blocked') return { ok: false, why: 'blocked', error: ERRORS.blocked }
      c.log(`waiting on existing pane ${existing.pane.pane_id} for ${label} (${kind})`)
      const state = await waitAgyReady(ops, existing.pane.pane_id, sleeper.session, o.timeoutMs, o)
      return state === 'ready'
        ? { ok: true, pane: existing.pane.pane_id }
        : { ok: false, why: state, error: ERRORS[state] }
    }
  }
  const own = agySleeperPane(activeSnap, sleeper)
  using permit = o.closedProfiles ? wakePermit(line, o.timeoutMs) : undefined
  let pane: string | null = null
  if (own) {
    pane = await withPane(own.pane_id, async () => {
      const current = ops.codex ? await ops.herdr.pane(own.pane_id) : null
      if (ops.codex && (!current || current.agent || current.label !== agySleepLabel(sleeper))) return null
      const prompt = await atPrompt(ops.herdr, own.pane_id)
      if (!prompt) return null
      c.log(`waking ${label} (${kind}) in ${own.pane_id}`)
      await ops.herdr.sendKeys(own.pane_id, clearKeyFor(prompt.shell, ops.platform))
      if (permit) await permit.arm(ops.herdr, own.pane_id)
      if (ops.codex) await runCodexWakeLine(ops.herdr, own.pane_id, line, prompt, current?.terminal_id, c)
      else await ops.herdr.run(own.pane_id, line)
      return own.pane_id
    })
  }
  let opened = false
  if (!pane) {
    const fresh = await openTab(ops, agyTabPlace(sleeper, label), activeSnap)
    opened = true
    c.log(`waking ${label} (${kind}) in a new tab, ${fresh}: its pane ${sleeper.pane} is not as it was left`)
    await withPane(fresh, async () => {
      if (permit) await permit.arm(ops.herdr, fresh)
      if (!ops.codex) return ops.herdr.run(fresh, line)
      const current = await ops.herdr.pane(fresh)
      return runCodexWakeLine(ops.herdr, fresh, line, await atPrompt(ops.herdr, fresh), current?.terminal_id, c)
    })
    pane = fresh
  }
  const state = await waitAgyReady(ops, pane, sleeper.session, o.timeoutMs, o, permit)
  if (state === 'locked' && opened) await closeOpenedTab(ops.herdr, pane, label, kind, c)
  if (state !== 'ready') return { ok: false, why: state, error: ERRORS[state] }
  return { ok: true, pane }
}

/** Report an `agy` conversation id to herdr. */
export async function reportAgySession(pane: string, session: string, transcriptPath?: string | null): Promise<void> {
  await herdrText(agyReportArgs(pane, session, transcriptPath), 5000)
}

/** AgyOps for real: herdr's CLI, `agy`'s home on disk, and new tabs. */
export function defaultAgyOps(herdr: WakeHerdr = cliWakeHerdr, agy: AgyHome = createAgyHome()): AgyOps {
  return {
    ...defaultTabOps(path => existsSync(path)),
    herdr,
    agyProcess: pane => agyProcessIn(pane),
    hasConversation: session => agy.hasConversation(session),
    hasRunningHelpers: session => agy.hasRunningSubagent(session, true) || agy.hasRunningBgTask(session),
    reportSession: (pane, session) => reportAgySession(pane, session, agy.transcriptPath(session)),
    sessionTitle: session => agy.sessionTitle(session),
    sessionNativeTitle: session => agy.sessionNativeTitle(session),
    lastActivity: session => agy.transcriptInfo(session)?.activity ?? null,
  }
}

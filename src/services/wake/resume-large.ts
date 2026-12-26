// The board's answer to Claude's large-session resume question (#1226, core/dialogs/claude-resume.ts)
// by config.json's `wake.resumeLarge`, in each wait for a Claude the board resumes: a wake, a
// launch from the archive or a fork, `spawn-agent --resume`, a move to Claude. One per wait. Its
// answer goes to wake.log, whichever process waits: the board's launcher drops what spawn-agent
// writes to stderr. When `resumeLarge` is `summary` or `full`, it reads `blocked`, `idle` and
// `done` screens (herdr can report `idle` while the question is up, #1293); before an answer,
// idle/done waits stay pending until the input box is drawn or the question appears (#1295). A
// screen herdr could not show says neither, so it is read again on the wait's next look (#1433). In
// `ask`, it reads nothing.
import { wakeLog } from '../../adapters/wake-files.ts'
import { compacting, resumeQuestion } from '../../core/dialogs/claude-resume.ts'
import { inputDraft } from '../../core/dialogs/input-box.ts'
import type { ResumeLarge } from '../../core/wake/config.ts'

/** Keys for one question at most: a digit that only moved the cursor takes Enter after it. */
const MAX_KEYS = 3
/** herdr, and the screen, may still show the question this long after a key. */
const SETTLE_MS = 5000
/** While the answer is worked on, the wait's end is kept this far ahead. */
const HOLD_MS = 60_000
// shortcut: a compaction that takes longer than this fails the wait as a timeout; raise it, or make
// it a setting, when sessions take longer.
export const COMPACT_LIMIT_MS = 10 * 60_000

export type ResumeAnswerMode = 'summary' | 'full'
export type ResumeAction = { kind: 'keys'; value: 'enter' } | { kind: 'text'; value: '1' | '2' }

export const isResumeAnswerMode = (mode: ResumeLarge | undefined): mode is ResumeAnswerMode =>
  mode === 'summary' || mode === 'full'

/** The key or digit that picks the setting's answer, never option 3. */
export function resumeAnswerAction(mode: ResumeAnswerMode, cursor: number): ResumeAction {
  const want = mode === 'summary' ? 1 : 2
  return cursor === want ? { kind: 'keys', value: 'enter' } : { kind: 'text', value: String(want) as '1' | '2' }
}

/** Records one answer to wake.log in the format shared by waits and the safety net. */
export function logResumeAnswer(pane: string, mode: ResumeAnswerMode, name?: string): void {
  const where = name && name !== pane ? `${name} (${pane})` : pane
  wakeLog(`answered the large-session resume question in ${where}: ${mode}`)
}

export interface ResumeIo {
  screen(pane: string): Promise<string>
  sendKeys(pane: string, key: string): Promise<void>
  sendText(pane: string, text: string): Promise<void>
}

/** What a wait needs to answer the question; no mode (or `ask`) leaves it to a person. */
export interface ResumeAnswer {
  resumeLarge?: ResumeLarge | undefined
  /** The session's name, for the log. */
  name?: string | undefined
}

/**
 * Each method gives the time the wait should last until at least (ms, as `now` tells it), or null:
 * nothing to do with the question, the wait judges the pane as it did. 'unread': herdr could not show
 * the screen, so nothing is known of the pane; the wait looks again, no longer than it would have.
 */
export function largeResume(io: ResumeIo, pane: string, o: ResumeAnswer & { now(): number }) {
  const mode = isResumeAnswerMode(o.resumeLarge) ? o.resumeLarge : null
  const answers = mode !== null
  let first: number | null = null
  let last = 0
  let keys = 0
  const until = (): number => Math.min(o.now() + HOLD_MS, (first ?? o.now()) + COMPACT_LIMIT_MS)

  /** On a blocked, idle or done pane's screen: the setting's answer, when the question is there. Never option 3. */
  async function answer(screen: string): Promise<number | null> {
    if (!mode || keys >= MAX_KEYS) return null
    const cursor = resumeQuestion(screen)
    if (cursor === null) return null
    const action = resumeAnswerAction(mode, cursor)
    if (action.kind === 'keys') await io.sendKeys(pane, action.value)
    else await io.sendText(pane, action.value)
    keys++
    last = o.now()
    if (first === null) {
      first = last
      logResumeAnswer(pane, mode, o.name)
    }
    return until()
  }

  /** Before herdr's status is judged: the screen settling after a key, the summary being made. */
  async function hold(status: string | undefined): Promise<number | 'unread' | null> {
    if (first === null) return null
    if (o.now() - last < SETTLE_MS) return until()
    if (o.resumeLarge !== 'summary' || o.now() >= first + COMPACT_LIMIT_MS) return null
    if (status === 'working') return until()
    const screen = await io.screen(pane).catch(() => null)
    if (screen === null) return 'unread'
    return compacting(screen) ? until() : null
  }

  return {
    answers,
    get answered() {
      return first !== null
    },
    answer,
    hold,
    /** Both, for a wait with no dialogs of its own to tell apart first. */
    async step(status: string | undefined): Promise<number | 'blocked' | 'waiting' | 'unread' | null> {
      const held = await hold(status)
      if (held !== null) return held
      if (!answers || (status !== 'blocked' && status !== 'idle' && status !== 'done')) return null
      const screen = await io.screen(pane).catch(() => null)
      if (screen === null) return 'unread'
      const answered = await answer(screen)
      if (answered !== null) return answered
      if (resumeQuestion(screen) !== null) return 'blocked'
      return (status === 'idle' || status === 'done') && first === null && inputDraft(screen) === null
        ? 'waiting'
        : null
    },
  }
}

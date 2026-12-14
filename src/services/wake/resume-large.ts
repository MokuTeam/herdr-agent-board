// The board's answer to Claude's large-session resume question (#1226, core/dialogs/claude-resume.ts)
// by config.json's `wake.resumeLarge`, in each wait for a Claude the board resumes: a wake, a
// launch from the archive or a fork, `spawn-agent --resume`, a move to Claude. One per wait. Its
// answer goes to wake.log, whichever process waits: the board's launcher drops what spawn-agent
// writes to stderr. Until it has pressed a key it only reads a blocked pane's screen.
import { wakeLog } from '../../adapters/wake-files.ts'
import { compacting, resumeQuestion } from '../../core/dialogs/claude-resume.ts'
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
 * nothing to do with the question, the wait judges the pane as it did.
 */
export function largeResume(io: ResumeIo, pane: string, o: ResumeAnswer & { now(): number }) {
  const answers = o.resumeLarge === 'summary' || o.resumeLarge === 'full'
  let first: number | null = null
  let last = 0
  let keys = 0
  const until = (): number => Math.min(o.now() + HOLD_MS, (first ?? o.now()) + COMPACT_LIMIT_MS)

  /** On a blocked pane's screen: the setting's answer, when the question is there. Never option 3. */
  async function answer(screen: string): Promise<number | null> {
    if (!answers || keys >= MAX_KEYS) return null
    const cursor = resumeQuestion(screen)
    if (cursor === null) return null
    const want = o.resumeLarge === 'summary' ? 1 : 2
    if (cursor === want) await io.sendKeys(pane, 'enter')
    else await io.sendText(pane, String(want))
    keys++
    last = o.now()
    if (first === null) {
      first = last
      const where = o.name ? `${o.name} (${pane})` : pane
      wakeLog(`answered the large-session resume question in ${where}: ${o.resumeLarge}`)
    }
    return until()
  }

  /** Before herdr's status is judged: the screen settling after a key, the summary being made. */
  async function hold(status: string | undefined): Promise<number | null> {
    if (first === null) return null
    if (o.now() - last < SETTLE_MS) return until()
    if (o.resumeLarge !== 'summary' || o.now() >= first + COMPACT_LIMIT_MS) return null
    return status === 'working' || compacting(await io.screen(pane)) ? until() : null
  }

  return {
    answer,
    hold,
    /** Both, for a wait with no dialogs of its own to tell apart first. */
    async step(status: string | undefined): Promise<number | null> {
      const held = await hold(status)
      if (held !== null || status !== 'blocked' || !answers) return held
      return answer(await io.screen(pane))
    },
  }
}

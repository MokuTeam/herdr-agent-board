// What keeps an idle Antigravity (`agy`) session from being written to though nobody asked or typed
// anything: its feedback survey (#1202, #1779) and the end of a terminal's answer left in its input box
// (#1781). A send, a sleep and a restart clear both here first, and never touch any other text.
import { agyDraft, agyFeedbackSurvey, agyReplyTail } from '../core/dialogs/agy-dialogs.ts'
import { withPane } from './wake/pane-ops.ts'

const CLEARED_WAIT_MS = 3000
const CLEARED_POLL_MS = 200

/** The pane as its caller reads it and types into it. */
export interface AgyWayPane {
  id: string
  /** Whether the caller's own agy session is still there, idle or done. */
  free(): Promise<boolean>
  read(): Promise<string>
  type(text: string): Promise<unknown>
  key(key: string): Promise<unknown>
}

export interface AgyWayTiming {
  sleep(ms: number): Promise<unknown>
  now(): number
  log(text: string): void
}

/** Whether there is anything to clear on that screen. */
export const agyWayHeld = (screen: string): boolean => agyReplyTail(screen) || agyFeedbackSurvey(screen)

/**
 * Clears what the pane's screen holds of the two and answers the screen after that. What did not go in
 * time is still on it, so the caller sees the text or the dialog as before. Holds the pane (withPane) and
 * reads it again right before each key: two sends at once press 0 once. `who`: the session, for the log.
 *
 * shortcut: another process (`board sleep`) does not see that hold, only the fresh read; a lock on file
 * if a second 0 ever lands in a box.
 */
export const clearAgyWay = (pane: AgyWayPane, who: string, t: AgyWayTiming): Promise<string> =>
  withPane(pane.id, async () => {
    const steps = [
      [agyReplyTail, () => pane.key('ctrl+u'), `cleared the end of a terminal's answer from the input box of ${who}`],
      [agyFeedbackSurvey, () => pane.type('0'), `dismissed feedback survey in ${who}`],
    ] as const
    let shown = ''
    for (const [held, clear, done] of steps) {
      const free = await pane.free()
      shown = await pane.read()
      if (!free || !held(shown)) continue
      await clear()
      t.log(done)
      for (const end = t.now() + CLEARED_WAIT_MS; t.now() < end; ) {
        await t.sleep(CLEARED_POLL_MS)
        shown = await pane.read().catch(() => shown)
        if (!held(shown) && (agyDraft(shown) !== null || agyFeedbackSurvey(shown))) break
      }
    }
    return shown
  })

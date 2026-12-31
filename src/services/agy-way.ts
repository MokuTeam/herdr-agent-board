// What keeps an idle Antigravity (`agy`) session from being written to though nobody asked or typed
// anything: its feedback survey (#1202, #1779) and the end of a terminal's answer left in its input box
// (#1781). A send, a sleep and a restart clear both here first, and never touch any other text.
import { agyDraft, agyFeedbackSurvey, agyReplyTail } from '../core/dialogs/agy-dialogs.ts'

const CLEARED_WAIT_MS = 3000
const CLEARED_POLL_MS = 200

/** The pane as its caller reads it and types into it. */
export interface AgyWayPane {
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
 * Clears what `screen`, read just now from a pane whose agy is idle or done, holds of the two, and
 * answers the screen after that. What did not go in time is still on it, so the caller sees the text
 * or the dialog as before. `who`: the session, for the log.
 */
export async function clearAgyWay(pane: AgyWayPane, who: string, screen: string, t: AgyWayTiming): Promise<string> {
  let shown = screen
  async function gone(held: (screen: string) => boolean): Promise<void> {
    for (const end = t.now() + CLEARED_WAIT_MS; t.now() < end; ) {
      await t.sleep(CLEARED_POLL_MS)
      shown = await pane.read().catch(() => shown)
      if (!held(shown) && (agyDraft(shown) !== null || agyFeedbackSurvey(shown))) return
    }
  }
  if (agyReplyTail(shown)) {
    await pane.key('ctrl+u')
    t.log(`cleared the end of a terminal's answer from the input box of ${who}`)
    await gone(agyReplyTail)
  }
  if (agyFeedbackSurvey(shown)) {
    await pane.type('0')
    t.log(`dismissed feedback survey in ${who}`)
    await gone(agyFeedbackSurvey)
  }
  return shown
}

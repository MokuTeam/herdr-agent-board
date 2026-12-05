// Moves given up from this page (#1119): the card that moved stays drawn from the move's record until
// the refresh the give-up asked for lands, and meanwhile the page does not show it as kept.
import type { ItemSwitching } from '../../../src/core/switch-block.ts'
import { Store } from './store.ts'

/** How long a give-up waits for the board to drop the card's move before the page shows it again. */
export const GAVE_UP_MS = 60_000

/** The cards whose kept move was given up here, by key, with when. */
export const gaveUpMoves = new Store<ReadonlyMap<string, number>>(new Map())

export function markGaveUp(key: string, at = Date.now()): void {
  gaveUpMoves.set(new Map([...gaveUpMoves.get(), [key, at]]))
}

/** Those the board dropped the move of (or no longer shows), and those it did not in GAVE_UP_MS, go. */
export function settleGaveUp(
  items: readonly { key: string; switching?: ItemSwitching | undefined }[],
  now = Date.now(),
): void {
  const was = gaveUpMoves.get()
  if (!was.size) return
  const next = new Map(
    [...was].filter(([key, at]) => now - at < GAVE_UP_MS && !!items.find(i => i.key === key)?.switching?.kept),
  )
  if (next.size !== was.size) gaveUpMoves.set(next)
}

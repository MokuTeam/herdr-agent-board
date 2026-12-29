// Replies in the thread: where their buttons are, and the message a quote is of (core/message-front.ts)
// among the turns read so far. Pure.
import { type FrontQuote, quotes, whenText, withoutFront } from '../../../src/core/message-front.ts'

/** A computer's page or a tablet's: a phone's, upright or on its side, has no buttons on the messages and no emoji button. */
export const DESK_PAGE_QUERY = '(min-width: 761px) and (pointer: fine), (min-width: 761px) and (min-height: 501px)'

interface Turn {
  role: string
  at?: number
  text?: unknown
}

/**
 * The quote's message and which it is of the ones with its side and its time; null when it is not
 * loaded. The time was written by the computer the message was sent from: the turn that has it, else
 * the newest with those words before the quote.
 */
export function quotedTurn(
  turns: readonly Turn[],
  quote: FrontQuote,
  before = Number.POSITIVE_INFINITY,
): { at: number; nth: number } | null {
  const same = turns.filter(
    (m): m is Turn & { at: number; text: string } =>
      m.role === quote.role && !!m.at && typeof m.text === 'string' && quotes(quote.text, quote.role, m.text),
  )
  const timed = same.filter(m => whenText(m.at, 'ru') === quote.when || whenText(m.at, 'en') === quote.when)
  const found = timed.at(-1) ?? (quote.text ? same.filter(m => m.at < before).at(-1) : undefined)
  if (!found) return null
  const nth = turns.filter(m => m.role === found.role && m.at === found.at).indexOf(found)
  return { at: found.at, nth }
}

/** Whether any of these texts says something before its words: only then the thread marks where its messages are. */
export const anyQuote = (texts: Iterable<unknown>): boolean => {
  for (const text of texts) if (typeof text === 'string' && withoutFront(text) !== text) return true
  return false
}

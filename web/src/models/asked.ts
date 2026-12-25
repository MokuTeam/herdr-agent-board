// The question a session ended its turn with, as the panel answers it (#1633): which one an answer is
// for, and whether it is plainly a yes-or-no question.
import type { Item } from '../../../src/core/types.ts'

/** The question an answer was written for: its sentence and the message it ends (both off the card). */
export interface Asked {
  question: string
  last: string
}

export const askedOf = (item: Pick<Item, 'question' | 'lastText'>): Asked => ({
  question: item.question ?? '',
  last: item.lastText ?? '',
})

export const askedKey = (a: Asked): string => JSON.stringify([a.question, a.last])

// Openings that only a yes-or-no question has: a Russian infinitive or one of a few words, an English
// modal. Anything else gets the field alone.
const RU =
  /^(?:а\s+|и\s+|мне\s+)?(?:\p{L}+(?:ть|ти|чь)(?:ся)?|можно|нужно|надо|стоит|хотите|хочешь|согласны|согласен|подтверждаете|подтверждаешь|готовы|готов|запускаю|делаю|продолжаю)(?!\p{L})/iu
const EN = /^(?:(?:should|shall|can|may) (?:i|we)|do you want|would you like|want me to|is it ok|ok to)\b/i
// A choice, or a question word of its own: "yes" answers neither.
const RU_OPEN =
  /(?<!\p{L})(?:или|либо|что|какой|какая|какое|какие|каким|каком|где|куда|откуда|когда|почему|зачем|сколько|кто|кому|чей|чем)(?!\p{L})/iu
const EN_OPEN = /\b(?:or|what|which|where|when|why|who|how)\b/i

/** The words the two buttons send, in the question's language; null unless it is plainly yes-or-no. */
export function yesNo(question: string): { yes: string; no: string } | null {
  const q = question.trim()
  if (!q.endsWith('?') || q.indexOf('?') !== q.length - 1) return null
  // The sentence that asks: what came before it only sets it up.
  const asks = q.split(/(?<=[.!…:])\s+/).pop() ?? q
  if (RU.test(asks) && !RU_OPEN.test(asks)) return { yes: 'Да', no: 'Нет' }
  if (EN.test(asks) && !EN_OPEN.test(asks)) return { yes: 'Yes', no: 'No' }
  return null
}

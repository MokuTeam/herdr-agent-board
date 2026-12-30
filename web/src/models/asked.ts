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

export const replyTarget = (item: Item): string => JSON.stringify([item.device, item.key, item.session])

/** Typed into a question's block and not sent, by session, with the question it was typed for. */
export const typed = new Map<string, { of: string; text: string }>()

// Openings that only a yes-or-no question has: a Russian infinitive or one of a few words, an English
// modal. Anything else gets the field alone: one click sends, so when unsure there are no buttons.
const RU =
  /^(?:а\s+|и\s+|мне\s+)?(?:\p{L}+(?:ть|ти|чь)(?:ся)?|можно|нужно|надо|стоит|хотите|хочешь|согласны|согласен|подтверждаете|подтверждаешь|готовы|готов|запускаю|делаю|продолжаю)(?!\p{L})/iu
const EN = /^(?:(?:should|shall|can|may) (?:i|we)|do you want|would you like|want me to|is it ok|ok to)\b/i
// A choice, or a question word of its own, anywhere in the question: "yes" answers neither.
const RU_OPEN =
  /(?<!\p{L})(?:или|либо|как(?:ой|ая|ое|ие|ую|ого|ому|им|ими|ом|их)?|котор(?:ый|ая|ое|ые|ую|ого|ому|ым|ыми|ом|ой|ых)|каков[аоы]?|что|чего|чему|чем|кто|кого|кому|кем|ком|чей|чья|чье|чьи|чью|чьего|чьей|чьих|где|куда|откуда|когда|почему|отчего|зачем|сколько|скольких|насколько)(?!\p{L})/iu
const EN_OPEN = /\b(?:or|what|which|where|when|why|who|whom|whose|how)\b/i
// Things named one after another, a choice without "or".
const RU_LIST = /,\s*\p{L}+(?:ть|ти|чь)(?:ся)?(?!\p{L})/iu

/** The words the two buttons send, in the question's language; null unless it is plainly yes-or-no. */
export function yesNo(question: string): { yes: string; no: string } | null {
  const q = question.trim()
  if (!q.endsWith('?') || q.indexOf('?') !== q.length - 1) return null
  // The sentence that asks: what came before it only sets it up.
  const asks = q.split(/(?<=[.!…:])\s+/).pop() ?? q
  const all = q.replace(/ё/giu, 'е')
  if (RU.test(asks) && !RU_OPEN.test(all) && !RU_LIST.test(asks)) return { yes: 'Да', no: 'Нет' }
  if (EN.test(asks) && !EN_OPEN.test(all) && !asks.includes(',')) return { yes: 'Yes', no: 'No' }
  return null
}

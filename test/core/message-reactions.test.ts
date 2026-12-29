// The owner's reactions to messages of a thread (core/message-reactions.ts): what is on a message,
// and what the next message tells the session of.
import { describe, expect, test } from 'bun:test'
import { frontLines, withFront } from '../../src/core/message-front.ts'
import {
  type KeptReaction,
  MOST_ON_MESSAGE,
  reactedTo,
  reactionsOn,
  saidOf,
  TOLD_AT_ONCE,
  toTell,
  withReaction,
} from '../../src/core/message-reactions.ts'

const long = 'Готово: «всё» сделано. '.repeat(20)
const said = reactedTo({ role: 'assistant', at: 1000, text: long })
let n = 0
const add = (list: readonly KeptReaction[], emoji: string, to = said, session = 's1') =>
  withReaction(list, { session, said: to, emoji, remove: false }, { id: `r${++n}`, now: ++n })

describe('on a message', () => {
  test('one of a kind, taken off again, other sessions and messages left alone', () => {
    const one = add([], '👍')
    expect(add(one, '👍')).toBe(one)
    const list = add(add(one, '🔥'), '👍', { ...said, at: 2000 })
    const other = add(list, '👍', said, 's2')
    const off = withReaction(other, { session: 's1', said, emoji: '👍', remove: true }, { id: 'x', now: 9 })
    expect(off.map(r => [r.session, r.at, r.emoji])).toEqual([
      ['s1', 1000, '🔥'],
      ['s1', 2000, '👍'],
      ['s2', 1000, '👍'],
    ])
    expect(withReaction(off, { session: 's1', said, emoji: '👍', remove: true }, { id: 'x', now: 9 })).toBe(off)
  })
  test('no more than a message takes', () => {
    let list: readonly KeptReaction[] = []
    for (let i = 0; i < MOST_ON_MESSAGE + 3; i++) list = add(list, String.fromCodePoint(0x1f600 + i))
    expect(list).toHaveLength(MOST_ON_MESSAGE)
  })
  test('is found by its side, its time and its beginning', () => {
    const list = add([], '👍')
    expect(reactionsOn(list, { role: 'assistant', at: 1000, text: long })).toHaveLength(1)
    expect(reactionsOn(list, { role: 'user', at: 1000, text: long })).toHaveLength(0)
    expect(reactionsOn(list, { role: 'assistant', at: 1001, text: long })).toHaveLength(0)
    // The text blocks of one pi message share its time.
    expect(reactionsOn(list, { role: 'assistant', at: 1000, text: 'Другой' })).toHaveLength(0)
    expect(reactionsOn(list, { role: 'tool', at: 1000, text: long })).toHaveLength(0)
  })
  test('of the owner’s own goes by its words, whatever stood before them', () => {
    const text = withFront(frontLines([], { role: 'assistant', at: 5, text: 'готово' }, 'ru'), 'делай')
    expect(reactedTo({ role: 'user', at: 7, text }).text).toBe('делай')
    expect(
      reactionsOn(add([], '👍', reactedTo({ role: 'user', at: 7, text })), { role: 'user', at: 7, text }),
    ).toHaveLength(1)
  })
})

describe('told with the next message', () => {
  test('by message, the oldest first; not the told ones, nor what a message on its way carries', () => {
    const second = { ...said, at: 2000, text: 'два' }
    const list = add(add(add(add([], '👍'), '🔥', second), '❤️'), '👀')
    const [thumb, fire, heart] = list as [KeptReaction, KeptReaction, KeptReaction]
    expect(toTell(list).reacted).toEqual([
      { ...said, emojis: ['👍', '❤️', '👀'] },
      { ...second, emojis: ['🔥'] },
    ])
    expect(toTell(list).ids).toHaveLength(4)
    const rest = toTell(
      list.map(r => (r === thumb ? { ...r, told: 5 } : r)),
      new Set([fire.id, heart.id]),
    )
    expect(rest.reacted).toEqual([{ ...said, emojis: ['👀'] }])
    expect(toTell([])).toEqual({ reacted: [], ids: [] })
  })
  test('some at a time', () => {
    let list: readonly KeptReaction[] = []
    for (let i = 1; i <= TOLD_AT_ONCE + 2; i++) list = add(list, '👍', { ...said, at: i })
    expect(toTell(list).reacted).toHaveLength(TOLD_AT_ONCE)
    expect(toTell(list, new Set(toTell(list).ids)).reacted.map(m => m.at)).toEqual([TOLD_AT_ONCE + 1, TOLD_AT_ONCE + 2])
  })
})

test('a request names a message or nothing', () => {
  expect(saidOf({ role: 'assistant', at: 1000, text: long })).toEqual(said)
  expect(saidOf(said)).toEqual(said)
  for (const bad of [
    null,
    [],
    {},
    { ...said, role: 'tool' },
    { ...said, at: '1' },
    { ...said, at: 0 },
    { ...said, text: 1 },
  ])
    expect(saidOf(bad)).toBeNull()
})

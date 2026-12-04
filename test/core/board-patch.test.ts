// What changed from one board payload to the next (core/board-patch.ts, #1075): a patch applied to
// the board before gives the board after, one that does not fit gives null, and on a board of 121
// cards a usual update is a small part of the payload.
import { expect, test } from 'bun:test'
import { applyBoardPatch, boardPatcher, diffBoard } from '../../src/core/board-patch.ts'

type Card = Record<string, unknown> & { key: string }
type Board = Record<string, unknown> & { items: Card[] }

const card = (n: number): Card => ({
  key: n % 3 ? `session-${n}` : `@node:pane-${n}`,
  name: `Карточка ${n} 100% C:\\work\\with space`,
  cwd: `/home/user/work/project-${n}`,
  column: 'idle',
  doing: 'reading the logs of the last run '.repeat(4),
  lastText: 'what the session said last, at some length. '.repeat(40),
  lastAt: 1_000_000 + n,
  contextPct: 10,
})

const board = (cards: Card[]): Board => ({
  version: '1',
  stale: false,
  lastSuccessfulRefreshAt: 1,
  items: cards,
  categories: [{ id: 'other', title: 'Other' }],
  schedules: [],
})

/** As the wire carries it: what JSON drops is gone. */
const sent = <T>(value: T): T => JSON.parse(JSON.stringify(value))

function roundTrip(prev: Board, next: Board) {
  const patch = sent(diffBoard(prev, next))
  expect(patch).not.toBeNull()
  expect(applyBoardPatch(prev, patch)).toEqual(next)
  return patch as NonNullable<typeof patch>
}

test('a changed card goes as its changed fields, and the others stay the same objects', () => {
  const prev = board([card(1), card(2), card(3)])
  const next = sent(prev)
  const second = next.items[1] as Card
  second.contextPct = 11
  second.wait = 'CI'
  delete second.doing
  next.lastSuccessfulRefreshAt = 2
  const patch = roundTrip(prev, next)
  expect(patch).toEqual({
    set: { lastSuccessfulRefreshAt: 2 },
    cards: [{ key: 'session-2', set: { contextPct: 11, wait: 'CI' }, unset: ['doing'] }],
  })
  const applied = applyBoardPatch(prev, patch) as Board
  expect(applied.items[0]).toBe(prev.items[0] as Card)
  expect(applied.categories).toBe(prev.categories)
  // The board before is left as it was.
  expect(prev.items[1]?.contextPct).toBe(10)
})

test('cards that come, go and move; fields of the board that come and go', () => {
  const prev = { ...board([card(1), card(2), card(3)]), remote: { on: true } }
  const next: Board = { ...board([card(3), card(4), card(1)]), watches: true }
  const patch = roundTrip(prev, next)
  expect(patch.order).toEqual(['@node:pane-3', 'session-4', 'session-1'])
  expect(patch.cards?.map(c => c.key)).toEqual(['session-4'])
  expect(patch.unset).toEqual(['remote'])
  expect(patch.set).toEqual({ watches: true })
  expect(roundTrip(next, board([])).order).toEqual([])
  expect(roundTrip(board([card(1)]), board([card(1)]))).toEqual({})
})

test('no patch for boards whose cards have no key of their own', () => {
  expect(diffBoard(board([card(1), card(1)]), board([card(1)]))).toBeNull()
  expect(diffBoard(board([card(1)]), { items: [{ name: 'x' }] })).toBeNull()
  expect(diffBoard({}, board([]))).toBeNull()
})

test('a patch that does not fit the board before it gives null', () => {
  const base = board([card(1)])
  for (const patch of [
    null,
    'x',
    { set: 1 },
    { unset: 'items' },
    { cards: {} },
    { cards: [{ set: { a: 1 } }] },
    { cards: [{ key: 'session-2', set: { a: 1 } }] },
    { cards: [{ key: 'session-1', set: { key: 'other' } }] },
    { order: ['session-1', 'session-2'] },
    { order: [1] },
  ])
    expect(applyBoardPatch(base, patch)).toBeNull()
  expect(applyBoardPatch(null, {})).toBeNull()
})

test('121 cards: a usual update is under 1% of the payload', () => {
  const prev = board(Array.from({ length: 121 }, (_, n) => card(n)))
  const next = sent(prev)
  next.lastSuccessfulRefreshAt = 2
  for (const n of [4, 40, 90]) Object.assign(next.items[n] as Card, { lastAt: 2_000_000, contextPct: 11 })
  const whole = JSON.stringify(next)
  const patch = boardPatcher()(JSON.stringify(prev), whole)
  expect(whole.length).toBeGreaterThan(250_000)
  expect((patch as string).length).toBeLessThan(whole.length / 100)
  expect(applyBoardPatch(prev, JSON.parse(patch as string))).toEqual(next)
})

test('a patch no shorter than the payload is not made: the payload goes whole', () => {
  const patcher = boardPatcher()
  const one = JSON.stringify({ items: [{ key: 'a', n: 1 }] })
  const two = JSON.stringify({ items: [{ key: 'b', n: 2 }] })
  expect(patcher(one, two)).toBeNull()
  // Nor from a text that is no board.
  expect(patcher('{}', two)).toBeNull()
})

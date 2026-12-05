// What the board shows of a move to the other agent (#1119, core/session-switch.ts movesOnBoard): the
// card that moves carries its move and is drawn from the record where herdr shows it nowhere; what
// starts in its pane meanwhile is not a card of its own; a kept move hides nothing.
import { describe, expect, test } from 'bun:test'
import { type MoveCandidate, type MoveView, movesOnBoard } from '../../src/core/session-switch.ts'

const K = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const T = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const AT = 1_765_000_000_000

const move = (over: Partial<MoveView> = {}): MoveView => ({
  key: K,
  name: 'Счёт 50%',
  pane: 'w1:p1',
  cwd: 'C:\\Users\\o w\\Проект',
  at: AT,
  phase: 'asleep',
  terminal: 'term-1',
  source: { agent: 'claude', session: K },
  target: { agent: 'agy', session: T },
  ...over,
})

const card = (key: string, pane: string | null, over: Partial<MoveCandidate> = {}): MoveCandidate => ({
  key,
  session: key.startsWith('pane-') ? null : key,
  pane,
  ...over,
})

const NONE = new Set<string>()
const shows = (term: string | null) => () => term

describe('a move under way', () => {
  test('the source left its pane: the card is drawn from the record and carries the move', () => {
    const other = card('pane-w1:p2', 'w1:p2')
    const out = movesOnBoard([move()], [other], NONE, shows('term-1'))
    expect(out.draw).toEqual([move()])
    expect([...out.hide]).toEqual([])
    expect(Object.fromEntries(out.marks)).toEqual({ [K]: { to: 'agy', phase: 'asleep', at: AT } })
  })

  test('the source still in its pane: its card carries the move, none drawn', () => {
    const out = movesOnBoard([move({ phase: 'exiting' })], [card(K, 'w1:p1')], NONE, shows('term-1'))
    expect(out.draw).toEqual([])
    expect([...out.hide]).toEqual([])
    expect(out.marks.get(K)).toEqual({ to: 'agy', phase: 'exiting', at: AT })
  })

  test("the target starting in the pane, under its own key or the pane's, is no card of its own", () => {
    const items = [card(T.toUpperCase(), 'w1:p9'), card('pane-w1:p1', 'w1:p1'), card('pane-w1:p2', 'w1:p2')]
    const out = movesOnBoard([move({ phase: 'starting' })], items, NONE, shows('term-1'))
    expect(out.draw.map(m => m.key)).toEqual([K])
    expect([...out.hide].sort()).toEqual([T.toUpperCase(), 'pane-w1:p1'].sort())
  })

  test('a pane herdr gave out again, and a sleeper that only remembers the pane, are left alone', () => {
    const sleeper = card('5a6b7c8d-1e2f-4a3b-9c4d-5e6f7a8b9c0d', 'w1:p1', { sleeping: true })
    const now = card('pane-w1:p1', 'w1:p1')
    expect([...movesOnBoard([move()], [sleeper, now], NONE, shows('term-2')).hide]).toEqual([])
    expect([...movesOnBoard([move()], [sleeper, now], NONE, shows('term-1')).hide]).toEqual(['pane-w1:p1'])
    // herdr does not say which terminal, or the move did not note one: by the pane.
    expect([...movesOnBoard([move()], [now], NONE, shows(null)).hide]).toEqual(['pane-w1:p1'])
    expect([...movesOnBoard([move({ terminal: undefined })], [now], NONE, shows('term-2')).hide]).toEqual([
      'pane-w1:p1',
    ])
  })

  test("a sleeper's move with no pane yet (#1129): its card carries the move; only the target's session is hidden", () => {
    const sleeper = card(K, null, { sleeping: true })
    // A card that runs where herdr names no pane (MokuPilot's day session, say).
    const paneless = card('5a6b7c8d-1e2f-4a3b-9c4d-5e6f7a8b9c0d', '')
    const target = card(T, 'w2:p5')
    const out = movesOnBoard([move({ pane: '', terminal: undefined })], [sleeper, paneless, target], NONE, shows(null))
    expect(out.draw).toEqual([])
    expect([...out.hide]).toEqual([T])
    expect(out.marks.get(K)).toEqual({ to: 'agy', phase: 'asleep', at: AT })
  })

  test('once the card followed the target, the target carries the move until its record goes', () => {
    const out = movesOnBoard([move({ phase: 'committing' })], [card(T, 'w1:p1')], new Set([K]), shows('term-1'))
    expect(out.draw).toEqual([])
    expect([...out.hide]).toEqual([])
    expect(Object.fromEntries(out.marks)).toEqual({ [T]: { to: 'agy', phase: 'committing', at: AT } })
  })
})

describe('a move kept as it is', () => {
  const kept = { why: 'The move stopped: Тест 50%', how: `board switch ${K} --give-up` }

  test('the card that moved is drawn with why and how to give it up; the target runs as a card of its own', () => {
    const target = card(T, 'w1:p1')
    const out = movesOnBoard([move({ phase: 'written', kept })], [target], NONE, shows('term-1'))
    expect(out.draw.map(m => m.key)).toEqual([K])
    expect([...out.hide]).toEqual([])
    expect(out.marks.get(K)).toEqual({ to: 'agy', phase: 'written', at: AT, kept })
  })

  test('a move back to Claude Code: the same, the other way', () => {
    const back = move({ source: { agent: 'agy', session: T }, target: { agent: 'claude', session: K }, key: T, kept })
    const out = movesOnBoard([back], [card(K, 'w1:p1')], NONE, shows('term-1'))
    expect(out.draw.map(m => m.key)).toEqual([T])
    expect(out.marks.get(T)?.to).toBe('claude')
  })
})

test('no moves: nothing drawn, hidden or marked', () => {
  const out = movesOnBoard([], [card(K, 'w1:p1')], NONE, shows('term-1'))
  expect([out.draw, [...out.hide], [...out.marks]]).toEqual([[], [], []])
})

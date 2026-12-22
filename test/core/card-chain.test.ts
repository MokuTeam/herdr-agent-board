import { expect, test } from 'bun:test'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import {
  type CardMoveFacts,
  chainOf,
  chainView,
  earlierSessions,
  mapArchiveLinks,
  mapCardLinks,
  mapSessionEntry,
  movedCard,
  restoredCards,
} from '../../src/core/card-chain.ts'
import { sessionKeyMap } from '../../src/core/db-rekey.ts'
import type { JournalPrior } from '../../src/core/journal.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import type { Todo } from '../../src/core/todos.ts'
import type { Card } from '../../src/core/types.ts'

const OLD = '0f8fad5b-d9cb-469f-a165-70867728950e'
const NEW = '7c1e2a40-93b5-4f0e-8d2a-1b2c3d4e5f60'
const THIRD = 'pane-w2:p3'

const old: Card = {
  key: OLD,
  category: 'atlas',
  name: 'Fix the parser',
  doing: 'reading',
  doingAt: 10,
  pin: 'me',
  favorite: true,
  todos: [{ id: 't1', text: 'one', owner: 'user', by: 'user', at: 5 } as Todo],
  parent: 'pane-w1:p1',
  asking: { id: 'toolu_01', detail: 'Which one?', questions: null, at: 12 },
  profile: 'work',
  profileDir: '/home/anna/.claude-work',
  briefedAt: 3,
  briefV: 4,
  presenceSeen: 7,
  midTurn: { session: OLD, startedAt: 11 },
  updatedAt: 20,
}
const hook: Card = {
  key: NEW,
  category: 'other',
  name: 'agy',
  profile: 'agy-main',
  briefedAt: 30,
  briefV: 1,
  updatedAt: 31,
}
const move: CardMoveFacts = {
  from: OLD,
  to: NEW,
  source: { provider: 'claude', profile: 'work' },
  target: { provider: 'agy' },
  at: 40,
}
const journal: JournalPrior = { state: null, moves: [7], took: true }

test('movedCard: what the owner set moves, the old session keeps its own, the new one brings its own', () => {
  const card = movedCard(old, hook, move, journal)
  expect(card).toEqual({
    key: NEW,
    category: 'atlas',
    name: 'Fix the parser',
    doing: 'reading',
    doingAt: 10,
    pin: 'me',
    favorite: true,
    todos: [{ id: 't1', text: 'one', owner: 'user', by: 'user', at: 5 } as Todo],
    parent: 'pane-w1:p1',
    asking: { id: '', detail: 'Which one?', questions: null, at: 12 },
    profile: 'agy-main',
    briefedAt: 30,
    briefV: 1,
    updatedAt: 40,
    chain: [
      {
        provider: 'claude',
        profile: 'work',
        session: OLD,
        to: 40,
        card: {
          profile: 'work',
          profileDir: '/home/anna/.claude-work',
          briefedAt: 3,
          briefV: 4,
          presenceSeen: 7,
          midTurn: { session: OLD, startedAt: 11 },
          updatedAt: 20,
        },
        askingId: 'toolu_01',
      },
      { provider: 'agy', session: NEW, from: 40, prior: { card: hook, journal } },
    ],
  })
  expect(chainView(chainOf(card) ?? [])).toEqual([
    { provider: 'claude', profile: 'work', session: OLD, to: 40 },
    { provider: 'agy', session: NEW, from: 40 },
  ])
})

test('restoredCards is the way back: the old card as it was, and what the new key held', () => {
  const back = restoredCards(movedCard(old, hook, move, journal))
  expect(back).toEqual({ key: OLD, card: old, prior: { card: hook, journal } })
  expect(restoredCards(movedCard(old, null, move))).toEqual({ key: OLD, card: old, prior: {} })
  expect(restoredCards(old)).toBeNull()
})

test('a second move adds a link, and two ways back end where the card began', () => {
  const first = movedCard(old, hook, move, journal)
  const second = movedCard(first, null, {
    ...move,
    from: NEW,
    to: THIRD,
    source: { provider: 'agy' },
    target: { provider: 'codex' },
    at: 50,
  })
  expect(chainView(chainOf(second) ?? []).map(l => [l.session, l.from, l.to])).toEqual([
    [OLD, undefined, 40],
    [NEW, 40, 50],
    [THIRD, 50, undefined],
  ])
  expect(second.key).toBe(THIRD)
  const one = restoredCards(second)
  expect(one?.key).toBe(NEW)
  expect(one?.card).toEqual(first)
  const two = one && restoredCards(one.card)
  expect(two?.card).toEqual(old)
})

test("an agy conversation's quota marks stay with it, and come back with it (#1356)", () => {
  const marks = (step: number, pane: string) => ({
    agyTurnSteps: step,
    agyQuotaStep: step,
    agyQuotaTurn: { step, pane, terminal: `term-${step}`, sequence: step + 1, before: [`before-${step}`] },
    agyQuotaSeen: [`seen-${step}`],
  })
  const agyOld: Card = { ...old, ...marks(500, 'w1:p1') }
  const agyNew: Card = { ...hook, ...marks(40, 'w1:p2') }
  // To an agy session, from Claude and from another agy one: the marks its own start hook wrote.
  for (const from of [old, agyOld]) {
    const moved = movedCard(from, agyNew, move)
    expect(moved).toMatchObject(marks(40, 'w1:p2'))
    expect(restoredCards(moved)).toEqual({ key: OLD, card: from, prior: { card: agyNew } })
  }
  // To one that has none yet, or to Claude: none go along.
  for (const target of [hook, null]) {
    const moved = movedCard(agyOld, target, move)
    expect(Object.keys(moved).filter(k => k.startsWith('agy'))).toEqual([])
    expect(restoredCards(moved)?.card).toEqual(agyOld)
  }
})

test('earlierSessions: the earlier links without a card of their own, nothing for a board without chains', () => {
  const head = movedCard(old, null, move)
  expect(earlierSessions(new Map([[NEW, head]]))).toEqual(new Set([OLD]))
  // An old session woken by hand writes its own card: it is a card again (a fork of the past).
  expect(
    earlierSessions(
      new Map([
        [NEW, head],
        [OLD, { key: OLD }],
      ]),
    ),
  ).toEqual(new Set())
  expect(
    earlierSessions(
      new Map([
        [OLD, old],
        [NEW, hook],
      ]),
    ),
  ).toEqual(new Set())
})

test('mapSessionEntry moves owner post targets and a bare-key replyTo; a name with a ref stays', () => {
  const map = sessionKeyMap(OLD, NEW)
  const e: ScheduleEntry = {
    id: 'a1b2c3',
    key: 'x',
    text: 't',
    next: 1,
    replyTo: OLD,
    ownerPosts: [{ thread: 'th', key: 'atlas-1', target: { key: OLD, name: 'Anna' } }],
  }
  expect(mapSessionEntry(e, map)).toEqual({
    entry: { ...e, replyTo: NEW, ownerPosts: [{ thread: 'th', key: 'atlas-1', target: { key: NEW, name: 'Anna' } }] },
    changed: true,
  })
  const named = { ...e, replyTo: 'Anna [0f8fad5b]', ownerPosts: [] }
  expect(mapSessionEntry(named, map)).toEqual({ entry: named, changed: false })
})

test('mapCardLinks and mapArchiveLinks move the links to the one session', () => {
  const map = sessionKeyMap(OLD, NEW)
  const child: Card = { key: 'c', parent: OLD, handoffFrom: { key: OLD, name: 'A', agent: 'claude', at: 1 } }
  expect(mapCardLinks(child, map)).toEqual({
    card: { key: 'c', parent: NEW, handoffFrom: { key: NEW, name: 'A', agent: 'claude', at: 1 } },
    changed: true,
  })
  expect(mapCardLinks({ key: 'd', parent: 'other' }, map).changed).toBe(false)
  const r = {
    key: 'r',
    session: 'r',
    from: { key: OLD, name: 'A' },
    handoffTo: { key: OLD, name: 'A', agent: 'claude', at: 1 },
    held: [{ id: 'aaaaaa', key: 'r', text: 't', next: 1, from: { key: OLD, name: 'A' } }],
  } as unknown as ArchiveRecord
  const out = mapArchiveLinks(r, map)
  expect(out.changed).toBe(true)
  expect(JSON.stringify(out.record)).not.toContain(OLD)
  expect(mapArchiveLinks(out.record, sessionKeyMap(NEW, OLD)).record).toEqual(r)
})

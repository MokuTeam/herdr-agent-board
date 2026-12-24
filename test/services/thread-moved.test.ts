// A session that moved (to another device, to the other agent) and the entries it wrote under the key
// it had before (#1418): they stay its own, so no line and no `board thread changes` tells it of them.
import { beforeEach, describe, expect, test } from 'bun:test'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { rewriteDbKeys } from '../../src/adapters/db-rekey.ts'
import { listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { entriesOf, getThread, rekeySession } from '../../src/adapters/work-thread-store.ts'
import { sessionKeyMap } from '../../src/core/db-rekey.ts'
import type { SessionParty, ThreadHead } from '../../src/core/work-threads.ts'
import { scheduleFollows } from '../../src/services/session-switch.ts'
import { changesFor, newThread, type PostInput, postEntry, type ThreadsCtx } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const session = (key: string, name: string): SessionParty => ({ kind: 'session', key, name })
const CFG = { agents: true, gapSec: 60, share: true, verify: null }
const lead = session('11111111-1111-4111-8111-111111111111', 'lead')
const ben = session('22222222-2222-4222-8222-222222222222', 'ben')
const cleo = session('pane-wP:p2', 'клео 100%')
const AGY = '33333333-3333-4333-8333-333333333333'
const MORE = '. More: board thread changes'

let db: BoardDb
let now = 0
beforeEach(() => {
  isolatedHome()
  db = openDb({ create: true }) as BoardDb
  now = Date.parse('2026-12-17T10:00:00Z')
})

const by = (actor: SessionParty): ThreadsCtx => {
  now += 1000
  return { db, cfg: CFG, actor, now }
}
const live = (h: ThreadHead): ThreadHead => getThread(db, h.id) as ThreadHead
const make = (from: SessionParty, title: string, to?: SessionParty): ThreadHead =>
  newThread(by(from), { lane: 'atlas', title, ...(to && { to }) }).head
const post = (actor: SessionParty, h: ThreadHead, input: PostInput) => postEntry(by(actor), live(h), input)
const pending = (key: string) => listEntries().filter(e => e.key === key && e.by === 'threads')
const lines = (key: string): string[] => pending(key).map(e => e.text)
const deliver = (key: string): void => {
  for (const e of pending(key)) removeEntry(e.id)
}

/** To another device, or to the other agent of a node's session: threads and schedule follow the key. */
const follow = (from: string, to: string): void => {
  db.write('test', tx => rekeySession(tx, from, to, ben.name))
  scheduleFollows(from, to)
}
/** To the other agent on this computer (services/card-rekey.ts): every key in the database is rewritten. */
const switchHere = (from: string, to: string): void => {
  db.write('test', tx => rewriteDbKeys(tx.db, sessionKeyMap(from, to)))
  scheduleFollows(from, to)
}
type Move = [(from: string, to: string) => void, string]
const MOVES: [string, Move[]][] = [
  ['to another device', [[follow, `@laptop:${ben.key}`]]],
  [
    'to one device, then to another',
    [
      [follow, `@laptop:${ben.key}`],
      [follow, `@server-1:${ben.key}`],
    ],
  ],
  [
    'to another device and back',
    [
      [follow, `@laptop:${ben.key}`],
      [follow, ben.key],
    ],
  ],
  [
    'to another device, then to the other agent there',
    [
      [follow, `@laptop:${ben.key}`],
      [follow, `@laptop:${AGY}`],
    ],
  ],
  [
    'to another device and back, then to the other agent here',
    [
      [follow, `@laptop:${ben.key}`],
      [follow, ben.key],
      [switchHere, AGY],
    ],
  ],
]
/** Makes the moves; the key the session has then. */
const go = (moves: Move[]): string => {
  let key = ben.key
  for (const [move, to] of moves) {
    move(key, to)
    key = to
  }
  return key
}

describe.each(MOVES)('moved %s', (_what, moves) => {
  test.each([true, false])('its own changes are never told to it (a line pending: %p)', waits => {
    const given = make(ben, 'Map the prices', cleo)
    const own = make(ben, 'Tax rates')
    post(cleo, given, { status: 'doing', summary: 'on it' })
    if (!waits) deliver(ben.key)
    post(ben, own, { status: 'doing', summary: 'my own' })
    const key = go(moves)
    post(cleo, given, { status: 'waiting', waitingOn: 'the sheet' })
    expect(lines(key)).toEqual([`atlas-1 waiting: the sheet${MORE}`])
    // What it writes under the key it has now is its own too, and another's word there is news.
    post(session(key, 'ben'), own, { summary: 'half of it' })
    expect(lines(key)).toEqual([`atlas-1 waiting: the sheet${MORE}`])
    expect(entriesOf(db, own.id).at(-1)?.author).toEqual(session(key, 'ben'))
  })

  test('board thread changes lists what others wrote, not its own', () => {
    const given = make(ben, 'Map the prices', cleo)
    const own = make(ben, 'Tax rates')
    changesFor(by(ben), ben.key)
    post(ben, own, { status: 'doing', summary: 'my own' })
    post(ben, given, { text: 'start with 2019' })
    post(cleo, given, { status: 'doing', summary: 'on it' })
    const key = go(moves)
    const { changes } = changesFor(by(session(key, 'ben')), key)
    expect(changes.map(c => [c.head.key, c.entries])).toEqual([['atlas-1', 1]])
  })

  test('a hand-over it was not told of yet still says so', () => {
    make(lead, 'Map the prices', ben)
    const key = go(moves)
    make(lead, 'Tax rates', session(key, 'ben'))
    expect(lines(key)).toEqual([
      `atlas-1 (handed to you) doing: Map the prices · atlas-2 (handed to you) doing: Tax rates${MORE}`,
    ])
  })
})

test('a session started again under the key it had is somebody else: its words are news', () => {
  const own = make(ben, 'Tax rates')
  post(ben, own, { status: 'doing', summary: 'my own' })
  const key = go([[follow, `@laptop:${ben.key}`]])
  post(ben, own, { status: 'waiting', waitingOn: 'the rates' })
  expect(lines(key)).toEqual([`atlas-1 waiting: the rates${MORE}`])
})

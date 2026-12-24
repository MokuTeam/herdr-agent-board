// What the web board's refresh asks of board.db (#1463, adapters/db.ts sinceWritten): asked once while
// nobody writes, and what another process wrote is there at the very next refresh. The board keeps one
// connection for its life; every `board` command writes through its own.
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { readCard } from '../../src/adapters/cards.ts'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { listEntries } from '../../src/adapters/schedule-store.ts'
import { getThread } from '../../src/adapters/work-thread-store.ts'
import type { Card, Item } from '../../src/core/types.ts'
import type { Party, SessionParty, ThreadHead } from '../../src/core/work-threads.ts'
import { askDecision, closeCardDecision, decisionsPayload } from '../../src/services/decisions.ts'
import { tellOwnerWatchers } from '../../src/services/owner-watch.ts'
import { paneThreadTick } from '../../src/services/pane-threads.ts'
import {
  keepThreadsDb,
  newThread,
  postEntry,
  threadsLine,
  watch,
  withThreadsDb,
} from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'

const CFG = { agents: true, gapSec: 60, share: true, verify: null }
const session = (key: string, name: string): SessionParty => ({ kind: 'session', key, name })
const day = session('dddddddd-0000-4000-8000-00000000000d', 'day')
const anna = session('aaaaaaaa-0000-4000-8000-00000000000a', 'anna')
const NEW = '22222222-2222-4222-8222-222222222222'
const pane: Party = { kind: 'session', key: 'pane-w5:pNZ', name: 'w5:pNZ', terminal: 't-1' }
const item = (p: SessionParty, over: Partial<Item> = {}): Item =>
  ({ key: p.key, session: p.key, name: p.name, attention: '', agent: 'claude', ...over }) as Item

function board() {
  isolatedHome()
  keepThreadsDb(true)
  onTestFinished(() => keepThreadsDb(false))
  let now = Date.parse('2026-12-24T10:00:00Z')
  const items = [item(day), item(anna)]
  const paneTick = paneThreadTick()
  /** The parts of a refresh that ask the database, on the connection the board keeps. */
  const refresh = () => {
    now += 2000
    const cards = new Map([[anna.key, readCard(anna.key) ?? {}]]) as Map<string, Card>
    const decisions = decisionsPayload(items, cards, { now, defaults: true, seen: 0 })
    return withThreadsDb(true, db => {
      if (!db) throw new Error('no database')
      paneTick({ db, cfg: CFG, items, now, waitMin: 240 })
      tellOwnerWatchers({ db, cfg: CFG, items, cards: () => cards, now })
      return { decisions, needsOwner: threadsLine(db).needsOwner }
    })
  }
  /** As a `board` command does it: a connection of its own, open for the one write. */
  const elsewhere = <T>(fn: (db: BoardDb) => T): T => {
    const db = openDb({ create: true }) as BoardDb
    try {
      return fn(db)
    } finally {
      db.close()
    }
  }
  const by = (db: BoardDb, actor: Party) => {
    now += 1000
    return { db, cfg: CFG, actor, now }
  }
  return { items, refresh, elsewhere, by, now: () => now }
}

test('a refresh with nothing written since the last one reads no thread, watch or decision again', () => {
  const { refresh, elsewhere, by } = board()
  elsewhere(db => {
    watch(by(db, day), { session: day, target: 'owner', what: 'all', idle: false, wake: false })
    const { head } = newThread(by(db, anna), { lane: 'atlas', title: 'Prices' })
    postEntry(by(db, anna), head, { status: 'owner', text: 'which year?', waitingOn: 'which year?' })
  })
  refresh()
  refresh()
  const asked = withThreadsDb(true, db => {
    const spy = spyOn((db as BoardDb).db, 'query')
    refresh()
    const sql = spy.mock.calls.map(([q]) => String(q))
    spy.mockRestore()
    return sql.filter(q => /FROM (threads|thread_watch|decisions|\()/.test(q))
  })
  expect(asked).toEqual([])
})

test('what another process writes is in the next refresh: a thread on the owner, one handed to a pane, a decision', () => {
  const { items, refresh, elsewhere, by, now } = board()
  const told = () => listEntries().filter(e => e.key === day.key && e.by === 'asks')
  elsewhere(db => watch(by(db, day), { session: day, target: 'owner', what: 'all', idle: false, wake: false }))
  refresh()
  expect([refresh().needsOwner, told().length]).toEqual([0, 0])

  const head = elsewhere(db => newThread(by(db, anna), { lane: 'atlas', title: 'Prices' }).head)
  refresh()
  elsewhere(db => postEntry(by(db, anna), head, { status: 'owner', text: 'which year?', waitingOn: 'which year?' }))
  expect(refresh().needsOwner).toBe(1)
  expect(told()[0]?.text).toContain('which year?')
  elsewhere(db => postEntry(by(db, anna), getThread(db, head.id) as ThreadHead, { status: 'doing', text: '2019' }))
  expect(refresh().needsOwner).toBe(0)

  const handed = elsewhere(db => newThread(by(db, anna), { lane: 'atlas', title: 'Map', to: pane }).head)
  items.push(item(session(NEW, 'mapper'), { pane: 'w5:pNZ', terminal: 't-1' }))
  refresh()
  expect(elsewhere(db => getThread(db, handed.id)?.assignee)).toEqual(session(NEW, 'mapper'))

  expect(refresh().decisions.defaulted).toEqual([])
  const question = 'Merge now or later?'
  const spec = { question, options: ['Now', 'Later'], recommend: 1, defaultMs: 3_600_000 }
  const { id } = elsewhere(db =>
    askDecision(db, { key: anna.key, name: 'anna', lane: 'atlas', spec, ask: question, now: now() }),
  )
  expect(refresh().decisions.items.map(d => [d.id, d.question])).toEqual([[id, question]])
  elsewhere(db =>
    closeCardDecision(
      db,
      anna.key,
      { answer: 'Now', answeredBy: 'default', via: 'default', at: now() },
      { id, ask: true },
    ),
  )
  expect(refresh().decisions.defaulted.map(d => [d.id, d.answer])).toEqual([[id, 'Now']])
})

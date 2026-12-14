import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addBoardEvent as addCalEvent } from '../../src/adapters/calendar-store.ts'
import { readCard, rewriteCard, sameCardFile, writeCard } from '../../src/adapters/cards.ts'
import { openDb } from '../../src/adapters/db.ts'
import { countDbKeys, rewriteDbKeys } from '../../src/adapters/db-rekey.ts'
import { insertDecision } from '../../src/adapters/decision-store.ts'
import { fileKeyJournal, journalStore, openJournalDb } from '../../src/adapters/journal-store.ts'
import { stateDir } from '../../src/adapters/paths.ts'
import { changeSpawns, readSpawns, reserveSpawn, spawnLedgerFile } from '../../src/adapters/spawn-ledger.ts'
import { addEntry as addTimeEntry } from '../../src/adapters/time-store.ts'
import { appendEntry, createThread, moveCursor, putWatch } from '../../src/adapters/work-thread-store.ts'
import { sessionKeyMap } from '../../src/core/db-rekey.ts'
import type { Move, StateRow } from '../../src/core/journal.ts'
import type { TimeConfig } from '../../src/core/time.ts'
import { hasThreadTurn, moveThreadTurn } from '../../src/services/thread-stop.ts'
import { isolatedHome } from '../support/env.ts'
import { dbRows } from '../support/state-dump.ts'

// Keys of every shape a card can have (#1118).
const SHAPES = [
  '0f8fad5b-d9cb-469f-a165-70867728950e',
  '7c1e2a40-93b5-4f0e-8d2a-1b2c3d4e5f60',
  'pane-w2:p3',
  'my card name',
  'карточка',
  '50% done',
]
const OTHER = '11111111-2222-3333-4444-555555555555'
const NEW = 'b9c068ec-1111-4222-8333-944455556666'

const TIME_CFG: TimeConfig = {
  zone: 'UTC',
  excludeTags: [],
  masterPattern: null,
  billingMasters: [],
  clients: {
    atlas: {
      on: true,
      projects: ['core'],
      retired: [],
      billable: true,
      nonBillable: [],
      systems: [],
      projectSystems: {},
      ref: '',
      zone: null,
      billing: [],
    },
  },
  problems: [],
}

const holds = (rows: Record<string, unknown[]>, key: string): string[] =>
  Object.entries(rows)
    .filter(([, list]) => JSON.stringify(list).includes(JSON.stringify(key).slice(1, -1)))
    .map(([table]) => table)

test('rewriteDbKeys moves one session in every table, merges nothing else, and goes back exactly', () => {
  for (const from of SHAPES) {
    isolatedHome()
    const db = openDb({ path: join(stateDir(), 'board.db'), create: true })
    if (!db) throw new Error('no db')
    try {
      const me = { kind: 'session' as const, key: from, name: 'Anna' }
      const other = { kind: 'session' as const, key: OTHER, name: 'Ben' }
      db.write('test', tx => {
        const t = createThread(tx, {
          lane: 'atlas',
          title: 'Work',
          status: 'doing',
          author: me,
          assignee: other,
          at: 1,
        })
        appendEntry(tx, t.head.id, { at: 2, author: other, type: 'note', text: 'x', set: { assignee: me } })
        putWatch(tx, { session: from, name: 'Anna', target: t.head.id, what: 'all', idle: false, wake: true }, 3)
        putWatch(tx, { session: OTHER, name: 'Ben', target: t.head.id, what: 'status', idle: false, wake: false }, 3)
        moveCursor(tx, from, { seq: 1, at: 4, asked: 0 })
      })
      insertDecision(db, { id: 'd1', session: from, name: 'Anna', question: 'Ship?', askedAt: 5 }, 'test')
      addTimeEntry(
        db,
        TIME_CFG,
        { client: 'atlas', project: 'core', description: 'w', start: 0, stop: 60_000, startGiven: true },
        { key: from, name: 'Anna' },
        6,
      )
      addCalEvent(db, { key: from, name: 'Anna' }, { title: 'Standup', start: 10_000, end: 20_000 }, 7)

      const before = dbRows(db.db)
      expect(holds(before, from).length).toBeGreaterThan(5)
      expect(countDbKeys(db.db, sessionKeyMap(NEW, `${NEW}!`)).total).toBe(0)
      const planned = countDbKeys(db.db, sessionKeyMap(from, NEW)).total
      expect(planned).toBeGreaterThan(5)

      // A throw inside the transaction leaves every row as it was.
      expect(() =>
        db.write('test', tx => {
          rewriteDbKeys(tx.db, sessionKeyMap(from, NEW))
          throw new Error('stop')
        }),
      ).toThrow('stop')
      expect(dbRows(db.db)).toEqual(before)

      const moved = db.write('test', tx => rewriteDbKeys(tx.db, sessionKeyMap(from, NEW)))
      expect(moved.total).toBe(planned)
      const after = dbRows(db.db)
      expect(holds(after, from)).toEqual([])
      expect(holds(after, OTHER)).toEqual(holds(before, OTHER))
      expect(db.write('test', tx => rewriteDbKeys(tx.db, sessionKeyMap(from, NEW))).total).toBe(0)

      db.write('test', tx => rewriteDbKeys(tx.db, sessionKeyMap(NEW, from)))
      expect(dbRows(db.db)).toEqual(before)
    } finally {
      db.close()
    }
  }
})

const state = (name: string, at: number): StateRow => ({
  kind: 'work',
  line: name,
  name,
  lane: 'atlas',
  at,
  gone: null,
})
const move = (key: string, at: number): Move => ({ key, kind: 'work', line: 'x', name: 'n', lane: 'atlas', at })

test('journal.db: a card moved to a key with rows of its own, then back, ends as it began', () => {
  for (const from of SHAPES) {
    isolatedHome()
    const db = openJournalDb(true)
    if (!db) throw new Error('no journal')
    try {
      const s = journalStore(db)
      s.record(
        [move(from, 1), move(OTHER, 2), move(NEW, 3)],
        new Map([
          [from, state('old', 1)],
          [OTHER, state('other', 2)],
          [NEW, state('hook', 3)],
        ]),
      )
      const before = dbRows(db.db, [])
      const prior = s.priorOf(from, NEW)
      expect(prior).toEqual({ state: state('hook', 3), moves: [3], took: true })
      s.rekey(from, NEW)
      expect(holds(dbRows(db.db, []), from)).toEqual([])
      expect(s.states().get(NEW)).toEqual(state('old', 1))
      expect(s.movesSince(0).map(m => m.key)).toEqual([NEW, OTHER, NEW])
      s.rekey(from, NEW)
      s.rekeyBack(NEW, from, prior)
      expect(dbRows(db.db, [])).toEqual(before)
      s.rekeyBack(NEW, from, prior)
      expect(dbRows(db.db, [])).toEqual(before)
    } finally {
      db.close()
    }
  }
})

test('journal.db: a card with no state on record leaves the new key its own; no file, nothing made', () => {
  isolatedHome()
  expect(fileKeyJournal.prior('a', 'b')).toBeNull()
  fileKeyJournal.rekey('a', 'b')
  expect(existsSync(join(stateDir(), 'journal.db'))).toBe(false)
  const db = openJournalDb(true)
  if (!db) throw new Error('no journal')
  db.close()
  const s = (run: (j: ReturnType<typeof journalStore>) => void) => {
    const d = openJournalDb(false)
    if (!d) throw new Error('no journal')
    try {
      run(journalStore(d))
    } finally {
      d.close()
    }
  }
  s(j => j.record([move('a', 1)], new Map([['b', state('hook', 2)]])))
  const prior = fileKeyJournal.prior('a', 'b')
  expect(prior).toEqual({ state: state('hook', 2), moves: [], took: false })
  fileKeyJournal.rekey('a', 'b')
  s(j => expect([...j.states().keys()]).toEqual(['b']))
  if (prior) fileKeyJournal.rekeyBack('b', 'a', prior)
  s(j => {
    expect(j.movesSince(0).map(m => m.key)).toEqual(['a'])
    expect(j.states().get('b')).toEqual(state('hook', 2))
  })
})

test('rewriteCard writes the card as given, with no time stamped; sameCardFile tells keys that share a file', () => {
  isolatedHome()
  writeCard('k1', { category: 'atlas' })
  const saved = readCard('k1')
  rewriteCard('k1', c => c && { ...c, parent: 'p' })
  expect(readCard('k1')).toEqual({ ...saved, parent: 'p' })
  rewriteCard('k1', () => null)
  expect(readCard('k1')).toBeNull()
  expect(sameCardFile('my card', 'my_card')).toBe(true)
  expect(sameCardFile('карточка', '________')).toBe(true)
  expect(sameCardFile(SHAPES[0] as string, NEW)).toBe(false)
})

test('changeSpawns changes the ledger under its lock and makes none where there is none', () => {
  isolatedHome()
  changeSpawns(() => [])
  expect(existsSync(spawnLedgerFile())).toBe(false)
  const { id } = reserveSpawn({ session: 'a' }, 'child', Date.now(), () => ({ ok: true }))
  changeSpawns(entries => entries.map(e => ({ ...e, by: { session: 'b' } })))
  expect(readSpawns().map(e => [e.id, e.by.session])).toEqual([[String(id), 'b']])
  const bytes = readFileSync(spawnLedgerFile(), 'utf8')
  changeSpawns(() => undefined)
  expect(readFileSync(spawnLedgerFile(), 'utf8')).toBe(bytes)
})

test('moveThreadTurn renames a turn file to the new key, never over one the new key has', () => {
  isolatedHome()
  const dir = join(stateDir(), 'thread-turns')
  mkdirSync(dir, { recursive: true })
  const at = (key: string) => join(dir, `${createHash('sha256').update(key).digest('hex')}.json`)
  expect(moveThreadTurn('a', 'b')).toBe(false)
  writeFileSync(at('a'), '{"cursor":1,"sent":[]}')
  expect(moveThreadTurn('a', 'b')).toBe(true)
  expect([hasThreadTurn('a'), hasThreadTurn('b')]).toEqual([false, true])
  writeFileSync(at('a'), '{"cursor":2,"sent":[]}')
  expect(moveThreadTurn('a', 'b')).toBe(false)
  expect(readFileSync(at('b'), 'utf8')).toBe('{"cursor":1,"sent":[]}')
})

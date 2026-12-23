// A card and an archive record have a file no other key's can be (#1123), and every file a version
// before wrote is still found, read and written where it is.
import { expect, onTestFinished, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  archivedFiles,
  getArchived,
  isArchived,
  listArchive,
  removeSessionFiles,
  updateArchived,
} from '../../src/adapters/archive-store.ts'
import { allCards, changeTodos, readCard, removeCard, updateCard, writeCard } from '../../src/adapters/cards.ts'
import { archiveDir, cardsDir } from '../../src/adapters/paths.ts'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import { isolatedHome } from '../support/env.ts'

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const PI = 'C:\\Users\\anna w\\.pi\\sessions\\Тест 50%.jsonl'

/** The name every version before gave a key's file, and how it read and wrote it. */
const nameBefore = (key: string): string => `${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`
const readBefore = (dir: string, key: string) => {
  const file = join(dir, nameBefore(key))
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}
function writeBefore(dir: string, key: string, record: object): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, nameBefore(key)), JSON.stringify(record))
}
const namesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])

const record = (key: string, name: string, more: Partial<ArchiveRecord> = {}): ArchiveRecord =>
  ({ key, session: key, name, state: 'archived', archivedAt: 1, held: [], ...more }) as ArchiveRecord
const held = (id: string, key: string) => ({ id, key, text: id, next: 1 }) as ArchiveRecord['held'][number]

// Every pair had one file in every version before; the last two only on a disk blind to case.
const PAIRS: [string, string][] = [
  ['a b', 'a_b'],
  ['a_b', 'a b'],
  ['карточка', 'сессия_1'],
  ['50% done', '50__done'],
  ['@server-2:pane-w1', '_server-2_pane-w1'],
  ['pane-w1:p2', 'pane-w1.p2'],
  ['\ud800', '\ud801'],
  ['pane-w1:pA', 'pane-w1:pa'],
  ['Atlas', 'atlas'],
]

test('two keys that had one file keep separate cards and archive records', () => {
  for (const [a, b] of PAIRS) {
    isolatedHome()
    writeCard(a, { name: 'one', category: 'atlas' })
    writeCard(b, { name: 'two' })
    changeTodos(a, { op: 'add', text: 'only the first', owner: 'user', by: 'user' })
    updateCard(b, c => (c ? { ...c, favorite: true } : undefined))
    expect([a, readCard(a)]).toMatchObject([a, { key: a, name: 'one', category: 'atlas' }])
    expect([b, readCard(b)]).toEqual([b, { key: b, name: 'two', favorite: true, updatedAt: expect.any(Number) }])
    expect([...allCards().keys()].sort()).toEqual([a, b].sort())

    updateArchived(a, () => record(a, 'one'))
    expect([isArchived(archivedFiles(), a), isArchived(archivedFiles(), b), getArchived(b)]).toEqual([
      true,
      false,
      null,
    ])
    updateArchived(b, r => r ?? record(b, 'two', { archivedAt: 2 }))
    expect(listArchive().map(r => [r.key, r.name])).toEqual([
      [b, 'two'],
      [a, 'one'],
    ])

    // One gone, the other stays.
    removeSessionFiles(a)
    updateArchived(a, () => null)
    expect([readCard(a), getArchived(a), isArchived(archivedFiles(), a)]).toEqual([null, null, false])
    expect([readCard(b)?.name, getArchived(b)?.name, isArchived(archivedFiles(), b)]).toEqual(['two', 'two', true])
  }
})

test('no two names differ only in case, and every system takes them, whatever the key', () => {
  isolatedHome()
  const long = `/home/anna/.pi/agent/sessions/${'deep-folder/'.repeat(40)}2026-12-01_${SID}.jsonl`
  const keys = [
    ...new Set(PAIRS.flat()),
    PI,
    long,
    `${long}x`,
    'x'.repeat(400),
    'con',
    'NUL',
    'com1',
    'aux:1',
    'a.',
    'a ',
  ]
  for (const key of keys) writeCard(key, { name: key })
  for (const key of keys) expect(readCard(key)).toMatchObject({ key, name: key })
  const names = namesIn(cardsDir()).filter(n => n !== 'Atlas.json' && n !== 'atlas.json')
  expect(names).toHaveLength(keys.length - 2)
  expect(new Set(names.map(n => n.toLowerCase())).size).toBe(names.length)
  for (const n of names) {
    expect(n).toMatch(/^[A-Za-z0-9_~-]+\.json$/)
    expect(n.length).toBeLessThan(120)
    expect(n).not.toMatch(/^(con|prn|aux|nul|com\d|lpt\d)\./i)
  }
})

test('a key the old name did not change keeps its file name', () => {
  isolatedHome()
  for (const key of [SID, 'pane-12', 'a_b', 's1', 'x'.repeat(200)]) {
    writeCard(key, { name: 'n' })
    updateArchived(key, () => record(key, 'n'))
    expect(readBefore(cardsDir(), key)).toMatchObject({ key, name: 'n' })
    expect(readBefore(archiveDir(), key)).toMatchObject({ key, name: 'n' })
  }
  expect(namesIn(cardsDir())).toHaveLength(5)
  expect(namesIn(archiveDir())).toHaveLength(5)
})

test('a file a version before wrote is read and written where it is, so that version finds it after a rollback', () => {
  isolatedHome()
  for (const key of ['pane-w1:p2', PI, 'карточка', 'con', SID]) {
    writeBefore(cardsDir(), key, { key, name: 'Anna', category: 'atlas', futureField: 7, updatedAt: 1 })
    writeBefore(archiveDir(), key, record(key, 'Anna', { held: [held('r1', key)] }))
  }
  const names = [namesIn(cardsDir()), namesIn(archiveDir())]
  for (const key of ['pane-w1:p2', PI, 'карточка', 'con', SID]) {
    expect(readCard(key)).toMatchObject({ name: 'Anna', category: 'atlas' })
    expect([isArchived(archivedFiles(), key), getArchived(key)?.held.length]).toEqual([true, 1])
    writeCard(key, { doing: 'reading' })
    updateArchived(key, r => r && { ...r, note: 'kept' })
    expect(readBefore(cardsDir(), key)).toMatchObject({ key, name: 'Anna', futureField: 7, doing: 'reading' })
    expect(readBefore(archiveDir(), key)).toMatchObject({ key, name: 'Anna', note: 'kept', held: [{ id: 'r1' }] })
  }
  expect([namesIn(cardsDir()), namesIn(archiveDir())]).toEqual(names)
  removeCard('карточка')
  expect(readCard('карточка')).toBeNull()
  expect(namesIn(cardsDir())).toHaveLength(4)
})

test('a file two keys share is the one its record names; the other starts clean and nothing of the first is touched', () => {
  // On a disk blind to case the file of "Atlas" is what a read of "atlas" gets: the last pair is that.
  for (const [mine, other] of [...PAIRS.slice(0, 2), ['Atlas', 'atlas'] as [string, string]]) {
    isolatedHome()
    const card = { key: mine, name: 'Anna', category: 'atlas', updatedAt: 1 }
    writeBefore(cardsDir(), other, card)
    writeBefore(archiveDir(), other, record(mine, 'Anna'))
    expect([readCard(other), getArchived(other), isArchived(archivedFiles(), other)]).toEqual([null, null, false])
    removeCard(other)
    updateArchived(other, () => null)
    expect(writeCard(other, { name: 'Ben' })).toEqual({ key: other, name: 'Ben', updatedAt: expect.any(Number) })
    updateArchived(other, r => r ?? record(other, 'Ben'))
    writeCard(other, { doing: 'x' })
    expect(readBefore(cardsDir(), other)).toEqual(card)
    expect(readBefore(archiveDir(), other)).toEqual(record(mine, 'Anna'))
    expect(readCard(other)).toMatchObject({ key: other, name: 'Ben', doing: 'x' })
    expect(getArchived(other)?.name).toBe('Ben')
    expect(namesIn(cardsDir())).toHaveLength(2)
  }
})

test('a second file a version before wrote beside a new one is read with it as one, and the next write leaves one', () => {
  isolatedHome()
  const key = 'pane-w1:p2'
  writeCard(key, { name: 'Anna', category: 'atlas' })
  changeTodos(key, { op: 'add', text: 'first', owner: 'user', by: 'user' })
  updateArchived(key, () => record(key, 'Anna', { note: 'old', held: [held('r1', key), held('r2', key)] }))
  // The board not restarted yet, or the version before after a rollback, knows only the old name.
  const later = Date.now() + 1000
  const second = { id: 't2', text: 'second', owner: 'user', by: 'user', at: later }
  writeBefore(cardsDir(), key, { key, category: 'acme', todos: [second], updatedAt: later })
  writeBefore(archiveDir(), key, record(key, 'Anna', { archivedAt: 5, held: [held('r2', key), held('r3', key)] }))

  const joined = { key, name: 'Anna', category: 'acme', todos: [{ text: 'first' }, { text: 'second' }] }
  expect(readCard(key)).toMatchObject(joined)
  expect([...allCards().values()]).toMatchObject([joined])
  expect(listArchive()).toMatchObject([
    { note: 'old', archivedAt: 5, held: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] },
  ])
  expect(namesIn(cardsDir())).toHaveLength(2)

  // A change that writes nothing leaves both.
  updateCard(key, () => undefined)
  expect(namesIn(cardsDir())).toHaveLength(2)
  writeCard(key, { category: '' })
  updateArchived(key, r => r && { ...r, note: 'new' })
  expect(namesIn(cardsDir())).toEqual([nameBefore(key)])
  expect(namesIn(archiveDir())).toEqual([nameBefore(key)])
  expect(readCard(key)).toMatchObject({ name: 'Anna', todos: [{ text: 'first' }, { text: 'second' }] })
  expect(readCard(key)?.category).toBeUndefined()
  expect(getArchived(key)).toMatchObject({ note: 'new', held: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] })
})

test('a key removed with both its files there does not come back', () => {
  isolatedHome()
  const key = 'pane-w1:p2'
  writeCard(key, { name: 'Anna' })
  updateArchived(key, () => record(key, 'Anna'))
  writeBefore(cardsDir(), key, { key, category: 'acme', updatedAt: 1 })
  writeBefore(archiveDir(), key, record(key, 'Anna', { archivedAt: 5 }))
  removeCard(key)
  updateArchived(key, () => null)
  expect([readCard(key), allCards().size, getArchived(key), listArchive()]).toEqual([null, 0, null, []])
})

test('a write waits for the lock a version before takes on the file it shares with it', () => {
  isolatedHome()
  const key = 'pane-w1:p2'
  writeBefore(cardsDir(), key, { key, name: 'Anna', updatedAt: 1 })
  mkdirSync(join(cardsDir(), `${nameBefore(key)}.lock`))
  const was = process.env.BOARD_LOCK_TIMEOUT_MS
  process.env.BOARD_LOCK_TIMEOUT_MS = '50'
  onTestFinished(() => {
    if (was === undefined) delete process.env.BOARD_LOCK_TIMEOUT_MS
    else process.env.BOARD_LOCK_TIMEOUT_MS = was
  })
  expect(() => writeCard(key, { name: 'Ben' })).toThrow(/Timed out waiting for lock/)
  expect(readCard(key)?.name).toBe('Anna')
})

// The reader of a folder's records (#1450): a file is read once and again only when it changed, and
// what anybody wrote is there at the next call. Counted by JSON.parse: one a file read.
import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { archivedFiles, listArchive, updateArchived } from '../../src/adapters/archive-store.ts'
import { allCards, readCard, removeCard, shownCards, writeCard } from '../../src/adapters/cards.ts'
import { folderTouched, folderUnwatched } from '../../src/adapters/folder-records.ts'
import { archiveDir, cardsDir, scheduleDir } from '../../src/adapters/paths.ts'
import {
  addEntry,
  addWatch,
  listEntries,
  listWatches,
  removeEntry,
  updateEntry,
  watchesDir,
} from '../../src/adapters/schedule-store.ts'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import { isolatedHome } from '../support/env.ts'

const spies: { mockRestore(): void }[] = []
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})
/** How many files `run` parsed. */
function parsed(run: () => void): number {
  const spy = spyOn(JSON, 'parse')
  spies.push(spy)
  run()
  const n = spy.mock.calls.length
  spy.mockRestore()
  return n
}
/** Long enough for a file's time to tell a later write apart (folder-records.ts settled), on a disk that keeps parts of a second. */
const settle = (): Promise<void> => Bun.sleep(80)

const KEYS = [
  '0f8fad5b-d9cb-469f-a165-70867728950e',
  'pane-w1:p2',
  '@laptop:pane-w1:p2',
  'C:\\Users\\anna w\\.pi\\sessions\\Тест 50%.jsonl',
  'a b',
  'a_b',
]
const record = (key: string): ArchiveRecord =>
  ({ key, session: key, name: 'old', state: 'archived', archivedAt: 1, held: [] }) as unknown as ArchiveRecord

test('cards, the archive, the schedule and the watches nobody wrote to are read once', async () => {
  isolatedHome()
  for (const key of KEYS) writeCard(key, { name: key })
  for (const key of KEYS) updateArchived(key, () => record(key))
  for (let i = 0; i < 6; i++) addEntry({ key: `s${i}`, text: 'later', next: Date.now() + 1e8 })
  const probe = { cmd: 'false', everyMs: 600_000, timeoutMs: 20_000, silenceMs: 86_400_000 }
  addWatch({ key: 's1', name: 'one', text: 'wait', next: Date.now() + 1e8, cwd: '/', probe })
  await settle()
  const look = (): unknown[] => [
    [...allCards()],
    listArchive(),
    listEntries().map(e => e.id),
    listWatches().map(w => w.id),
  ]
  const first = look()
  expect(first.map(x => (x as unknown[]).length)).toEqual([6, 6, 6, 1])
  let again: unknown[] = []
  expect(parsed(() => (again = look()))).toBe(0)
  expect(again).toEqual(first)
  // Also when every file is looked at: they are the same files.
  for (const dir of [cardsDir(), archiveDir(), scheduleDir(), watchesDir()]) folderTouched(dir)
  expect(parsed(() => (again = look()))).toBe(0)
  expect(again).toEqual(first)
})

test('one card written reads that one again, not the others', async () => {
  isolatedHome()
  for (const key of KEYS) writeCard(key, { doing: 'before' })
  await settle()
  allCards()
  writeCard(KEYS[0] as string, { doing: 'after' })
  let cards = allCards()
  expect(parsed(() => (cards = allCards()))).toBeLessThanOrEqual(1)
  expect(KEYS.map(key => cards.get(key)?.doing)).toEqual(['after', ...KEYS.slice(1).map(() => 'before')])
  expect(cards.get(KEYS[0] as string)).toEqual(readCard(KEYS[0] as string) as NonNullable<ReturnType<typeof readCard>>)
})

test('every write is in the next look, however soon after the last one and at the same length', () => {
  isolatedHome()
  writeCard('other', { doing: 'x' })
  for (let i = 100; i < 400; i++) {
    writeCard('s1', { doing: `step ${i}` })
    expect(allCards().get('s1')?.doing).toBe(`step ${i}`)
  }
  const e = addEntry({ key: 's1', text: 'ping', next: 5 })
  for (let next = 100; next < 400; next++) {
    updateEntry(e.id, x => ({ ...x, next }))
    expect(listEntries().map(x => x.next)).toEqual([next])
  }
})

test('a record another program put in place, a new one and one gone show at the next look', async () => {
  isolatedHome()
  for (const key of ['s1', 's2']) writeCard(key, { name: 'one' })
  const e = addEntry({ key: 's1', text: 'ping', next: 5 })
  await settle()
  expect([allCards().size, listEntries().length]).toEqual([2, 1])
  // As another process writes it: a file beside it, renamed over it, with the old one's time and length.
  const file = join(cardsDir(), 's1.json')
  const at = new Date(Date.now() - 60_000)
  writeFileSync(`${file}.tmp`, readFileSync(file, 'utf8').replace('"one"', '"two"'))
  utimesSync(`${file}.tmp`, at, at)
  renameSync(`${file}.tmp`, file)
  expect(allCards().get('s1')?.name).toBe('two')
  removeCard('s2')
  removeEntry(e.id)
  expect([[...allCards().keys()], listEntries()]).toEqual([['s1'], []])
  writeCard('s3', { name: 'three' })
  expect([...allCards().keys()].sort()).toEqual(['s1', 's3'])
  rmSync(cardsDir(), { recursive: true })
  expect(allCards().size).toBe(0)
  writeCard('s4', { name: 'four' })
  expect([...allCards().keys()]).toEqual(['s4'])
})

test('a file written into in place shows once its watcher says so, and without one within the second', async () => {
  isolatedHome()
  writeCard('s1', { name: 'one' })
  const file = join(cardsDir(), 's1.json')
  await settle()
  allCards()
  await settle()
  expect(allCards().get('s1')?.name).toBe('one')
  writeFileSync(file, readFileSync(file, 'utf8').replace('"one"', '"two"'))
  await Bun.sleep(1000)
  expect(allCards().get('s1')?.name).toBe('two')
  await settle()
  allCards()
  writeFileSync(file, readFileSync(file, 'utf8').replace('"two"', '"six"'))
  folderTouched(cardsDir())
  expect(allCards().get('s1')?.name).toBe('six')
  // Caught half written, it is no card; whole again, it is.
  const whole = readFileSync(file, 'utf8')
  writeFileSync(file, whole.slice(0, 9))
  folderTouched(cardsDir())
  expect(allCards().size).toBe(0)
  writeFileSync(file, whole)
  folderTouched(cardsDir())
  expect(allCards().get('s1')?.name).toBe('six')
})

test('the map and the list are the caller’s own', () => {
  isolatedHome()
  mkdirSync(cardsDir(), { recursive: true })
  writeCard('s1', { name: 'one' })
  addEntry({ key: 's1', text: 'ping', next: 5 })
  allCards().delete('s1')
  listEntries().pop()
  expect([allCards().size, listEntries().length]).toEqual([1, 1])
})

test('a record is the caller’s own too: what it writes into one, nobody else reads (#1450)', async () => {
  isolatedHome()
  writeCard('s1', { name: 'one' })
  updateArchived('s2', () => record('s2'))
  addEntry({ key: 's1', text: 'ping', next: 5 })
  const probe = { cmd: 'false', everyMs: 600_000, timeoutMs: 20_000, silenceMs: 86_400_000 }
  addWatch({ key: 's1', name: 'one', text: 'wait', next: 5, cwd: '/', probe })
  const look = () => [allCards().get('s1'), listArchive()[0], listEntries()[0], listWatches()[0]]
  await settle() // from here on nothing is read again
  const before = structuredClone(look())
  // As the scheduler does with a line that may say something else by now.
  for (const r of look()) Object.assign(r as object, { name: 'written', extra: true })
  expect(look()).toEqual(before)
})

/** A file put in place as another process does: beside it, renamed over it. Nobody here is told. */
function elsewhere(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(value))
  renameSync(`${path}.tmp`, path)
}

test('the names of the archive are listed again after a second where the folder keeps no time of its changes', async () => {
  isolatedHome()
  updateArchived('s1', () => record('s1'))
  const old = new Date(Date.now() - 60_000)
  utimesSync(archiveDir(), old, old)
  expect([...archivedFiles()]).toEqual(['s1.json'])
  elsewhere(join(archiveDir(), 's2.json'), record('s2'))
  utimesSync(archiveDir(), old, old) // as on FAT: the folder's time says nothing
  await Bun.sleep(1000)
  expect([...archivedFiles()].sort()).toEqual(['s1.json', 's2.json'])
  // With a watcher at once, whatever the folder's time says.
  elsewhere(join(archiveDir(), 's3.json'), record('s3'))
  utimesSync(archiveDir(), old, old)
  folderTouched(archiveDir(), 's3.json')
  expect(archivedFiles().has('s3.json')).toBe(true)
})

test('for what is shown only the files the watcher named are looked at, and a write nobody named is found', async () => {
  isolatedHome()
  for (const key of ['s1', 's2', 's3', 's4']) writeCard(key, { name: 'one' })
  const card = (key: string) => join(cardsDir(), `${key}.json`)
  const named = (key: string) => shownCards().get(key)?.name
  shownCards()
  folderTouched(cardsDir(), 's1.json') // its first word: what was written before it, nobody named
  shownCards()
  await settle()
  shownCards()
  // A write as its watcher tells it: the lock, the file beside, the record. A file changed in place
  // and not named yet is read only where every file is looked at: that is how the test counts.
  elsewhere(card('s1'), { key: 's1', name: 'two' })
  for (const key of ['s2', 's3', 's4']) writeFileSync(card(key), JSON.stringify({ key, name: 'own' }))
  for (const name of ['s1.json.lock', 's1.json.9.tmp', 's1.json']) folderTouched(cardsDir(), name)
  expect(parsed(() => expect(named('s1')).toBe('two'))).toBe(process.platform === 'linux' ? 1 : 4)
  for (const key of ['s2', 's3', 's4']) folderTouched(cardsDir(), `${key}.json`)
  expect(['s2', 's3', 's4'].map(named)).toEqual(['own', 'own', 'own'])
  // Two at once, one of them gone and one new.
  rmSync(card('s2'))
  elsewhere(card('s5'), { key: 's5', name: 'new' })
  for (const name of ['s2.json', 's5.json']) folderTouched(cardsDir(), name)
  expect([...shownCards().keys()].sort()).toEqual(['s1', 's3', 's4', 's5'])
  // Named late: another's name came first.
  elsewhere(card('s3'), { key: 's3', name: 'two' })
  folderTouched(cardsDir(), 's1.json')
  shownCards()
  folderTouched(cardsDir(), 's3.json')
  expect(named('s3')).toBe('two')
  // Not named at all: the folder's time tells.
  await settle()
  shownCards()
  elsewhere(card('s4'), { key: 's4', name: 'two' })
  expect(named('s4')).toBe('two')
  // Nobody names files once the watcher ended.
  folderUnwatched(cardsDir())
  shownCards()
  elsewhere(card('s4'), { key: 's4', name: 'three' })
  writeCard('s1', { name: 'three' })
  expect([named('s1'), named('s4')]).toEqual(['three', 'three'])
})

test('what decides about a write sees another process’s write before the watcher named it (#1463)', async () => {
  isolatedHome()
  const at = Date.now() + 1e8
  const probe = { cmd: 'false', everyMs: 600_000, timeoutMs: 20_000, silenceMs: 86_400_000 }
  const own = (n: string) => {
    writeCard(`own${n}`, { name: n })
    updateArchived(`own${n}`, () => record(`own${n}`))
    addEntry({ key: `own${n}`, text: 'later', next: at })
    addWatch({ key: `own${n}`, name: n, text: 'wait', next: at, cwd: '/', probe })
  }
  const keys = () => [
    [...allCards().keys()].sort(),
    listArchive()
      .map(r => r.key)
      .sort(),
    listEntries()
      .map(e => e.key)
      .sort(),
    listWatches()
      .map(w => w.key)
      .sort(),
  ]
  own('1')
  const [entry, watch] = [listEntries()[0], listWatches()[0]]
  const dirs = [cardsDir(), archiveDir(), scheduleDir(), watchesDir()]
  for (const dir of dirs) folderTouched(dir, 'x.json') // watched from here on
  keys()
  await settle()
  keys()
  // The board writes, another process right after it, and the board has not come back to its watcher:
  // it is told of its own write alone.
  own('2')
  elsewhere(join(cardsDir(), 'other.json'), { key: 'other' })
  elsewhere(join(archiveDir(), 'other.json'), record('other'))
  elsewhere(join(scheduleDir(), 'abcdef.json'), { ...entry, id: 'abcdef', key: 'other' })
  elsewhere(join(watchesDir(), 'abcdef.json'), { ...watch, id: 'abcdef', key: 'other' })
  await settle()
  shownCards() // a look for the page in between leaves nothing out of the next one
  expect(keys()).toEqual(dirs.map(() => ['other', 'own1', 'own2']))
  expect([...shownCards().keys()].sort()).toEqual(['other', 'own1', 'own2'])
})

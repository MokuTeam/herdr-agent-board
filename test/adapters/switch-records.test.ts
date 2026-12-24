// The records of moves to the other agent (#1117, src/adapters/switch-records.ts) as files: a record
// is written whole and for its owner only, one that does not read is no move under way, and what a
// crash left beside the records does not keep the folder, which the web board looks at while it is
// there (#1162).
import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createMoveRecord,
  dropMoveRecord,
  listMoveRecords,
  type MoveRecord,
  readMoveRecord,
  saveMoveRecord,
  switchesDir,
  switchUnderWay,
} from '../../src/adapters/switch-records.ts'
import { isolatedHome } from '../support/env.ts'

// Keys of the shapes a card has: a session id, a pane key, a name with spaces, Cyrillic and %.
const KEYS = ['0f8fad5b-d9cb-469f-a165-70867728950e', 'pane-w2:p3', 'Счёт 50% done'] as const
const KEY = KEYS[0]
const record = (key: string): MoveRecord => ({
  v: 1,
  pid: process.pid,
  at: 1,
  phase: 'checked',
  key,
  name: 'Billing',
  pane: 'w1:p1',
  cwd: '/work/Проект x 50%',
  label: null,
  log: `claude-${key}`,
  source: { agent: 'claude', session: key },
  target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
})
/** The record files in the folder, as their names. */
const files = (): string[] => readdirSync(switchesDir()).sort()
/** The id of a process that has ended. */
const endedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid

test('a record is written whole, for its owner only, once: a second move of the card is refused, nothing is left beside it', () => {
  isolatedHome()
  for (const key of KEYS) {
    expect(createMoveRecord(record(key))).toBe(true)
    expect(createMoveRecord({ ...record(key), name: 'Other' })).toBe(false)
    expect(readMoveRecord(key)).toEqual(record(key))
    expect(switchUnderWay(key)).toBe(true)
  }
  expect(files()).toHaveLength(KEYS.length)
  expect(files().every(n => /^[0-9a-f]{32}\.json$/.test(n))).toBe(true)
  if (process.platform !== 'win32')
    for (const n of files()) expect(statSync(join(switchesDir(), n)).mode & 0o777).toBe(0o600)
  for (const key of KEYS) dropMoveRecord(key)
  expect(existsSync(switchesDir())).toBe(false)
  expect(switchUnderWay(KEY)).toBe(false)
})

test('a record that does not read is no move under way: its card is not held back, and no new move starts until it is dropped', () => {
  isolatedHome()
  expect(createMoveRecord(record(KEY))).toBe(true)
  const file = join(switchesDir(), files()[0] as string)
  // Cut short as a write in place leaves it, empty, and JSON that is no record.
  for (const text of ['{"v":1,"pid":4242,"key":"0f8f', '', '{"v":2}', '[]']) {
    writeFileSync(file, text)
    expect(switchUnderWay(KEY)).toBe(false)
    expect(readMoveRecord(KEY)).toBeNull()
    expect(listMoveRecords()).toEqual([])
    expect(createMoveRecord(record(KEY))).toBe(false)
  }
  dropMoveRecord(KEY)
  expect(existsSync(switchesDir())).toBe(false)
  expect(createMoveRecord(record(KEY))).toBe(true)
  expect(switchUnderWay(KEY)).toBe(true)
})

test("a sleeper's record (#1181): read here in its own version and in 1, which a build in between wrote; refused by a board that knows only 1", () => {
  isolatedHome()
  for (const v of [1, 2] as const) {
    const rec: MoveRecord = { ...record(KEY), v, slept: { hold: 'w1:p1' } }
    expect(createMoveRecord(rec)).toBe(true)
    expect(readMoveRecord(KEY)).toEqual(rec)
    dropMoveRecord(KEY)
  }
  // One from a build to come is not read as this one's.
  expect(createMoveRecord({ ...record(KEY), v: 3 as unknown as 2 })).toBe(true)
  expect(readMoveRecord(KEY)).toBeNull()
})

test("temporary files a crash left go with the next drop, and the folder with them; a running writer's file stays", () => {
  isolatedHome()
  const gone = endedPid()
  expect(createMoveRecord(record(KEY))).toBe(true)
  const a = files()[0] as string
  expect(createMoveRecord(record(KEYS[1]))).toBe(true)
  const b = files().find(n => n !== a) as string
  const dir = switchesDir()
  // A save and a creation cut short by a process that is gone, one of this process, one of a process that runs.
  const left = [`${a}.${gone}.tmp`, `${b}.${gone}.new`, `${a}.${process.pid}.tmp`]
  const running = `${b}.${process.ppid}.tmp`
  for (const n of [...left, running]) writeFileSync(join(dir, n), '{"v":1')
  // What is not a record's temporary file is not the board's to remove.
  writeFileSync(join(dir, 'notes.txt'), 'x')

  // Beside them the records work as before.
  saveMoveRecord({ ...record(KEY), phase: 'exiting' })
  expect(readMoveRecord(KEY)?.phase).toBe('exiting')
  expect(listMoveRecords()).toHaveLength(2)

  dropMoveRecord(KEY)
  expect(files()).toEqual([b, running, 'notes.txt'].sort())
  expect(switchUnderWay(KEYS[1])).toBe(true)
})

test('the last record dropped: the folder goes although a crash left a temporary file in it', () => {
  isolatedHome()
  expect(createMoveRecord(record(KEY))).toBe(true)
  const name = files()[0] as string
  writeFileSync(join(switchesDir(), `${name}.${endedPid()}.tmp`), '{"v":1')
  dropMoveRecord(KEY)
  expect(existsSync(switchesDir())).toBe(false)
})

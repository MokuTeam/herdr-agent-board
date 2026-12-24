// A read of an agy database that agy writes meanwhile (adapters/agy-db.ts, #1130).
import { Database } from 'bun:sqlite'
import { expect, onTestFinished, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgyDb } from '../../src/adapters/agy-db.ts'

function database(): { dir: string; file: string; agy: Database } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-db-'))
  const file = join(dir, 'c.db')
  const agy = new Database(file)
  onTestFinished(() => {
    agy.close()
    rmSync(dir, { recursive: true, force: true })
  })
  agy.run('PRAGMA journal_mode = WAL')
  agy.run('CREATE TABLE t (n)')
  agy.run('INSERT INTO t VALUES (1)')
  return { dir, file, agy }
}
const checkpoint = (db: Database): void => void db.query('PRAGMA wal_checkpoint(TRUNCATE)').all()
const count = (db: Database): number => (db.query('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n

test('a file written under the read is read again; one written under every try is an error, not half an answer', () => {
  const { file, agy } = database()
  checkpoint(agy)
  const write = () => {
    agy.run('INSERT INTO t VALUES (2)')
    checkpoint(agy)
  }
  let calls = 0
  const once = readAgyDb(file, db => {
    if (!calls++) write()
    return count(db)
  })
  expect({ calls, once }).toEqual({ calls: 2, once: 2 })
  calls = 0
  expect(() =>
    readAgyDb(file, db => {
      calls++
      write()
      return count(db)
    }),
  ).toThrow('was written while it was read, 3 times')
  expect(calls).toBe(3)
})

test('a copy agy wrote under is made again before anything reads it; what it writes after the copy costs nothing', () => {
  // The checkpoint takes the log into the file; without one the log starts over, and the file stays as it was.
  for (const starts of [false, true]) {
    const { file, agy } = database()
    const write = () => {
      agy.run('INSERT INTO t VALUES (2)')
      if (!starts) void agy.query('PRAGMA wal_checkpoint(PASSIVE)').all()
    }
    // All of the log is in the file already: the next write begins it again.
    if (starts) void agy.query('PRAGMA wal_checkpoint(PASSIVE)').all()
    const was = statSync(file).mtimeMs
    let copies = 0
    let calls = 0
    const got = readAgyDb(
      file,
      db => {
        calls++
        write()
        checkpoint(agy)
        return count(db)
      },
      (from, to, mode) => {
        copyFileSync(from, to, mode)
        if (!copies++) write()
        if (starts) expect(statSync(file).mtimeMs).toBe(was)
      },
    )
    expect({ starts, copies, calls, got }).toEqual({ starts, copies: 4, calls: 1, got: 2 })
  }
  const { file, agy } = database()
  let calls = 0
  expect(() =>
    readAgyDb(
      file,
      () => calls++,
      (from, to, mode) => {
        copyFileSync(from, to, mode)
        agy.run('INSERT INTO t VALUES (2)')
        void agy.query('PRAGMA wal_checkpoint(PASSIVE)').all()
      },
    ),
  ).toThrow('was written while it was read, 3 times')
  expect(calls).toBe(0)
})

test('a transaction written without a log is not read half done; an empty journal is nothing', () => {
  for (const log of [false, true]) {
    const { file, agy } = database()
    if (!log) checkpoint(agy)
    writeFileSync(`${file}-journal`, '')
    expect(readAgyDb(file, count)).toBe(1)
    writeFileSync(`${file}-journal`, 'pages')
    expect(() => readAgyDb(file, count)).toThrow('in the middle of a transaction')
    rmSync(`${file}-journal`)
  }
})

test('what agy adds to its log meanwhile is no reason to read again', () => {
  const { file, agy } = database()
  let calls = 0
  const got = readAgyDb(file, db => {
    calls++
    agy.run('INSERT INTO t VALUES (2)')
    return count(db)
  })
  expect({ calls, got }).toEqual({ calls: 1, got: 1 })
  expect(readAgyDb(file, count)).toBe(2)
})

test("an error of the read is the caller's, thrown once; no file, no database made", () => {
  const { dir, file, agy } = database()
  checkpoint(agy)
  let calls = 0
  expect(() =>
    readAgyDb(file, db => {
      calls++
      return db.query('SELECT * FROM missing').all()
    }),
  ).toThrow('no such table')
  expect(calls).toBe(1)
  const before = readdirSync(dir)
  expect(() => readAgyDb(join(dir, 'other.db'), count)).toThrow()
  expect(readdirSync(dir)).toEqual(before)
})

test('no copy of a conversation stays in the temp folder', () => {
  const { dir, file } = database()
  const temp = join(dir, 'temp')
  mkdirSync(temp)
  // A folder of its own: tests beside this one read agy's databases too.
  const names = ['TMPDIR', 'TEMP', 'TMP']
  const env = names.map(n => process.env[n])
  onTestFinished(() => {
    names.forEach((n, i) => {
      if (env[i] === undefined) delete process.env[n]
      else process.env[n] = env[i]
    })
  })
  for (const n of names) process.env[n] = temp
  expect(readAgyDb(file, db => [count(db), readdirSync(temp).length])).toEqual([1, 1])
  expect(() =>
    readAgyDb(file, () => {
      throw new Error('stop')
    }),
  ).toThrow('stop')
  expect(readdirSync(temp)).toEqual([])
})

import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, onTestFinished, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupAgyClone,
  clearAgyForkCache,
  cloneAgyConversation,
  probeAgyForkSync,
} from '../../src/adapters/agy-fork.ts'
import { createAgyHome } from '../../src/adapters/agy-home.ts'

const SRC_ID = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
const DST_ID = '29ac1884-8d2a-4f4e-9f0c-dfbeaf303222'
const SRC_TRAJ = 'aaaaaaaa-1111-2222-3333-444444444444'

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-agy-fork-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function seedConversationDb(root: string, id: string, opts: { wal?: boolean; trajectoryId?: string } = {}): string {
  const convDir = join(root, 'conversations')
  mkdirSync(convDir, { recursive: true })
  const file = join(convDir, `${id}.db`)
  const db = new Database(file)
  if (opts.wal) db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE trajectory_meta (id INTEGER PRIMARY KEY, trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE executor_metadata (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE battle_mode_infos (id INTEGER PRIMARY KEY, data BLOB);
  `)
  db.query('INSERT INTO trajectory_meta (id, trajectory_id, cascade_id) VALUES (1, ?, ?)').run(
    opts.trajectoryId ?? SRC_TRAJ,
    id,
  )
  db.query('INSERT INTO steps (idx, data) VALUES (0, ?), (1, ?)').run(
    Buffer.from('step-0-user'),
    Buffer.from('step-1-model'),
  )
  db.close(false)
  return file
}

afterEach(() => {
  clearAgyForkCache()
})

describe('adapters/agy-fork', () => {
  test('cloneAgyConversation clones a WAL DB while a writer stays open, writes parent_references, leaves source untouched, and cleans up', () => {
    const root = tempRoot()
    const srcDb = seedConversationDb(root, SRC_ID, { wal: true })
    // Hold an active WAL writer open with an extra row so WAL frames exist during VACUUM INTO.
    const writer = new Database(srcDb)
    writer.query('INSERT INTO steps (idx, data) VALUES (2, ?)').run(Buffer.from('step-2-wal-frame'))
    const srcBytesBefore = readFileSync(srcDb)

    let clonedDb: Database | null = null
    try {
      const res = cloneAgyConversation(SRC_ID, { root, newSessionId: DST_ID })
      expect(res).toEqual({
        ok: true,
        id: DST_ID,
        dbPath: join(root, 'conversations', `${DST_ID}.db`),
        brainDir: join(root, 'brain', DST_ID),
      })

      expect(existsSync(join(root, 'brain', DST_ID, '.user_uploaded'))).toBe(true)
      expect(existsSync(join(root, 'brain', DST_ID, 'scratch'))).toBe(true)

      clonedDb = new Database(join(root, 'conversations', `${DST_ID}.db`), { readonly: true })
      const meta = clonedDb.query('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1').get() as {
        trajectory_id: string
        cascade_id: string
      }
      expect(meta.cascade_id).toBe(DST_ID)
      expect(meta.trajectory_id).not.toBe(SRC_TRAJ)
      const count = clonedDb.query('SELECT COUNT(*) AS n FROM steps').get() as { n: number }
      expect(count.n).toBe(3)
      clonedDb.close(false)
      clonedDb = null

      // AgyHome reads parent_references from the cloned conversation DB.
      expect(createAgyHome(root).forkParent(DST_ID)).toBe(SRC_ID)

      // Original DB remains untouched.
      const srcMeta = writer.query('SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1').get() as {
        trajectory_id: string
        cascade_id: string
      }
      const srcRefs = writer.query('SELECT COUNT(*) AS n FROM parent_references').get() as { n: number }
      expect(srcMeta).toEqual({ trajectory_id: SRC_TRAJ, cascade_id: SRC_ID })
      expect(srcRefs.n).toBe(0)
      expect(readFileSync(srcDb).equals(srcBytesBefore)).toBe(true)
    } finally {
      clonedDb?.close(false)
      writer.close(false)
    }

    cleanupAgyClone(root, DST_ID)
    expect(existsSync(join(root, 'conversations', `${DST_ID}.db`))).toBe(false)
    expect(existsSync(join(root, 'brain', DST_ID))).toBe(false)
  })

  test('cloneAgyConversation returns explicit errors for missing and incompatible databases', () => {
    const root = tempRoot()
    expect(cloneAgyConversation('not-a-uuid', { root })).toMatchObject({ ok: false, code: 'no-db' })
    expect(cloneAgyConversation(SRC_ID, { root })).toMatchObject({ ok: false, code: 'no-db' })

    const convDir = join(root, 'conversations')
    mkdirSync(convDir, { recursive: true })
    const badDb = new Database(join(convDir, `${SRC_ID}.db`))
    badDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);')
    badDb.close(false)
    expect(cloneAgyConversation(SRC_ID, { root })).toMatchObject({ ok: false, code: 'incompatible' })

    const emptyMetaRoot = tempRoot()
    mkdirSync(join(emptyMetaRoot, 'conversations'), { recursive: true })
    const noRowDb = new Database(join(emptyMetaRoot, 'conversations', `${SRC_ID}.db`))
    noRowDb.exec(
      'CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT); CREATE TABLE steps (idx INTEGER); CREATE TABLE parent_references (idx INTEGER, data BLOB);',
    )
    noRowDb.close(false)
    expect(cloneAgyConversation(SRC_ID, { root: emptyMetaRoot })).toMatchObject({ ok: false, code: 'incompatible' })
  })

  test('probeAgyForkSync gates version >= 1.5.18, missing binary, and session-picking launcher', () => {
    const dir = tempRoot()
    const binDir = join(dir, 'bin')
    mkdirSync(binDir, { recursive: true })
    const fakeAgy = join(binDir, 'agy')
    writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.19"\n')
    chmodSync(fakeAgy, 0o755)

    const env = { PATH: binDir, HOME: dir }
    expect(probeAgyForkSync(undefined, { env, home: dir, platform: 'linux' })).toEqual({
      ok: true,
      version: '1.5.19',
      executable: fakeAgy,
      program: ['agy'],
    })

    clearAgyForkCache()
    writeFileSync(fakeAgy, '#!/bin/sh\necho "1.5.17"\n')
    expect(probeAgyForkSync(undefined, { env, home: dir, platform: 'linux' })).toEqual({
      ok: false,
      reason: 'old',
      version: '1.5.17',
    })

    clearAgyForkCache()
    expect(probeAgyForkSync(undefined, { env: { PATH: '', HOME: dir }, home: dir, platform: 'linux' })).toEqual({
      ok: false,
      reason: 'missing',
    })

    expect(probeAgyForkSync({ agy: `agy --conversation ${SRC_ID}` }, { env, home: dir, platform: 'linux' })).toEqual({
      ok: false,
      reason: 'launcher',
    })
  })
})

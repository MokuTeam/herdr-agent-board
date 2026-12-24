// agy's conversation databases on disk (#1108, #1116, adapters/agy-conversation.ts): a conversation the
// board writes has agy's own schema, holds exactly the rendered steps, and leaves every other file of
// the agy home as it was. Every database here is built in a temp folder.
import { Database } from 'bun:sqlite'
import { describe, expect, onTestFinished, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  type AgyWriteResult,
  newAgyIds,
  readAgyFingerprint,
  readAgyStepRows,
  readAgyWorkspace,
  removeAgyBrainAfterClean,
  removeAgyConversation,
  removeAgyWriteLeftovers,
  writeAgyConversation,
} from '../../src/adapters/agy-conversation.ts'
import * as jsonStore from '../../src/adapters/json-store.ts'
import { AGY_SCHEMA, agyGate, fingerprintProblems } from '../../src/core/agy-conversation.ts'
import { encodeStep, plannerStep, userInputStep } from '../../src/core/agy-steps.ts'
import { decodeFields, encodeFields, messageField, stringField, stringOf } from '../../src/core/protobuf.ts'
import { blobName, type SessionEvent } from '../../src/core/session-log.ts'
import { importAgy, renderAgy } from '../../src/core/session-log-agy.ts'

const SRC = '4c3b2a19-0000-4000-8000-0000000000aa'
const ids = {
  cascade: '5d4c3b2a-0000-4000-8000-0000000000bb',
  trajectory: '6e5d4c3b-0000-4000-8000-0000000000cc',
  execution: '7f6e5d4c-0000-4000-8000-0000000000dd',
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const SHOT = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 4, 5, 6])
const at = (s: number) => new Date(Date.parse('2026-12-04T10:00:00.000Z') + s * 1000).toISOString()
const base = (ref: string, s: number) => ({
  id: `claude:${SRC}:${ref}`,
  at: at(s),
  origin: { provider: 'claude', session: SRC, ref },
})
const log: SessionEvent[] = [
  {
    ...base('u1', 0),
    kind: 'user',
    parts: [
      { type: 'text', text: 'Show me chip.png, it looks like this one' },
      { type: 'image', mime: 'image/png', blob: blobName(SHOT) },
    ],
  },
  {
    ...base('a1', 1),
    kind: 'assistant',
    text: '',
    calls: [{ id: 'toolu_01', name: 'Read', input: { file_path: 'chip.png' } }],
  },
  {
    ...base('r1', 2),
    kind: 'tool_result',
    call: 'toolu_01',
    parts: [{ type: 'image', mime: 'image/png', blob: blobName(PNG) }],
  },
  { ...base('a2', 3), kind: 'assistant', text: 'A green chip.', calls: [] },
]
const blobs = new Map([
  [blobName(PNG), PNG],
  [blobName(SHOT), SHOT],
])
const render = () => renderAgy(log, { ...ids, blob: name => blobs.get(name) })

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'board-agy-conv-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** An agy home with a conversation of agy's own and its conversation_summaries.db, to see they stay as they were. */
function seedHome(root: string): () => Record<string, string> {
  mkdirSync(join(root, 'conversations'), { recursive: true })
  const other = join(root, 'conversations', `${SRC}.db`)
  const db = new Database(other)
  for (const sql of AGY_SCHEMA) db.exec(sql)
  db.close(false)
  const summaries = join(root, 'conversation_summaries.db')
  const s = new Database(summaries)
  s.exec('CREATE TABLE summaries (id text, data blob)')
  s.query('INSERT INTO summaries VALUES (?, ?)').run(SRC, new Uint8Array([1, 2]))
  s.close(false)
  mkdirSync(join(root, 'brain', SRC), { recursive: true })
  writeFileSync(join(root, 'brain', SRC, 'note.md'), 'mine')
  const snap = () =>
    Object.fromEntries(
      [other, summaries, join(root, 'brain', SRC, 'note.md')].map(p => [
        p,
        `${statSync(p).mtimeMs}:${readFileSync(p).toString('hex')}`,
      ]),
    )
  return snap
}

describe('writeAgyConversation', () => {
  test("a new conversation with agy's schema, the rendered steps and transcript, and nothing else touched", () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    const r = render()
    const cwd = join(root, 'my proj', 'Проект 50%')
    const res = writeAgyConversation(root, ids, r, { cwd, now: Date.parse('2026-12-04T11:00:00.000Z') })
    expect(res).toEqual({
      ok: true,
      steps: 4,
      id: ids.cascade,
      dbPath: join(root, 'conversations', `${ids.cascade}.db`),
      brainDir: join(root, 'brain', ids.cascade),
    })
    if (!res.ok) return
    expect(snap()).toEqual(before)
    expect(readdirSync(join(root, 'conversations')).sort()).toEqual([`${SRC}.db`, `${ids.cascade}.db`].sort())

    // The file: agy's page size, WAL in its header (bytes 18 and 19), no log beside it, 0600.
    const head = readFileSync(res.dbPath).subarray(0, 20)
    expect([head.readUInt16BE(16), head[18], head[19]]).toEqual([32768, 2, 2])
    if (process.platform !== 'win32') expect(statSync(res.dbPath).mode & 0o777).toBe(0o600)

    const db = new Database(res.dbPath, { readonly: true })
    const master = db.query('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid').all() as {
      sql: string
    }[]
    const counts = ['gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos'].map(
      t => (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n,
    )
    const meta = db.query('SELECT * FROM trajectory_meta').all()
    const blob = db.query('SELECT id, data FROM trajectory_metadata_blob').get() as { id: string; data: Uint8Array }
    const userVersion = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
    db.close(false)
    expect(master.map(m => m.sql)).toEqual([...AGY_SCHEMA])
    expect(counts).toEqual([0, 0, 0, 0])
    expect(userVersion).toBe(1)
    expect(meta).toEqual([{ trajectory_id: ids.trajectory, cascade_id: ids.cascade, trajectory_type: 4, source: 17 }])
    expect(blob.id).toBe('main')
    expect(stringOf(decodeFields(blob.data), 7)).toBe(pathToFileURL(cwd).href)
    expect(stringOf(decodeFields(blob.data), 6)).toBe(ids.cascade)

    // The steps read back as written, and import as the events.
    const rows = readAgyStepRows(res.dbPath)
    expect(rows).toEqual(r.rows)
    expect(readAgyStepRows(res.dbPath, 2).map(x => x.idx)).toEqual([2, 3])
    const back = importAgy(ids.cascade, rows, null)
    expect(back.events.map(e => e.kind)).toEqual(['user', 'assistant', 'tool_result', 'assistant'])
    expect(back.events[0]).toMatchObject({ parts: log[0]?.kind === 'user' ? log[0].parts : [] })
    expect(back.blobs).toEqual(blobs)
    expect(back.left).toEqual({})
    expect(fingerprintProblems(readAgyFingerprint(res.dbPath))).toEqual([])
    expect(agyGate({ version: '1.5.24', fingerprint: readAgyFingerprint(res.dbPath), left: back.left }).ok).toBe(true)

    // The brain folder: both transcripts with the rendered lines, the folders agy keeps.
    const logs = join(res.brainDir, '.system_generated', 'logs')
    const lines = `${r.transcript.join('\n')}\n`
    expect(readFileSync(join(logs, 'transcript.jsonl'), 'utf8')).toBe(lines)
    expect(readFileSync(join(logs, 'transcript_full.jsonl'), 'utf8')).toBe(lines)
    expect(['.user_uploaded', 'scratch'].map(d => statSync(join(res.brainDir, d)).isDirectory())).toEqual([true, true])
  })

  test('the database goes into place through renameWithRetry, as the other stores', () => {
    const root = tempRoot()
    const rename = spyOn(jsonStore, 'renameWithRetry')
    onTestFinished(() => rename.mockRestore())
    const res = writeAgyConversation(root, ids, render(), { cwd: root })
    if (!res.ok) throw new Error(res.error)
    expect(rename.mock.calls).toEqual([
      [join(root, 'conversations', `.board-${ids.cascade}-${process.pid}.db.tmp`), res.dbPath],
    ])
  })

  test('an id already there, not an id, a relative workspace and no steps are refused without writing', () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    const r = render()
    const taken = writeAgyConversation(root, { ...ids, cascade: SRC }, r, { cwd: root })
    expect(taken).toEqual({ ok: false, error: `conversation ${SRC} already exists` })
    mkdirSync(join(root, 'brain', ids.cascade))
    expect(writeAgyConversation(root, ids, r, { cwd: root })).toEqual({
      ok: false,
      error: `conversation ${ids.cascade} already exists`,
    })
    rmSync(join(root, 'brain', ids.cascade), { recursive: true })
    expect(writeAgyConversation(root, { ...ids, cascade: '../x' }, r, { cwd: root }).ok).toBe(false)
    expect(writeAgyConversation(root, ids, r, { cwd: 'relative/dir' }).ok).toBe(false)
    expect(writeAgyConversation(root, ids, { ...r, rows: [] }, { cwd: root }).ok).toBe(false)
    expect(snap()).toEqual(before)
    expect(readdirSync(join(root, 'conversations'))).toEqual([`${SRC}.db`])
    expect(readdirSync(join(root, 'brain'))).toEqual([SRC])
  })

  test('a conversation that does not read back as known is removed again, and says why', () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    const step = userInputStep(0, Date.parse(at(0)), ids, 'hi')
    const odd = { ...step, payload: [...(step.payload ?? []), messageField(300, [stringField(1, 'new')])] }
    const r = { rows: [encodeStep(odd)], transcript: ['{}'], upTo: null, left: {} }
    const res = writeAgyConversation(root, ids, r, { cwd: root })
    expect(res).toEqual({
      ok: false,
      error: 'the conversation read back differs: 1 step(s) hold the field 14:300, which the board does not know',
    })
    expect(existsSync(join(root, 'conversations', `${ids.cascade}.db`))).toBe(false)
    expect(existsSync(join(root, 'brain', ids.cascade))).toBe(false)
    expect(readdirSync(join(root, 'conversations'))).toEqual([`${SRC}.db`])
    expect(snap()).toEqual(before)
  })

  test('fresh ids are new conversation ids', () => {
    const a = newAgyIds()
    const b = newAgyIds()
    expect(new Set([a.cascade, a.trajectory, a.execution, b.cascade]).size).toBe(4)
  })
})

describe('readAgyFingerprint', () => {
  test("a database that is not agy's schema names what differs", () => {
    const root = tempRoot()
    const path = join(root, 'x.db')
    const db = new Database(path)
    for (const sql of AGY_SCHEMA)
      db.exec(
        sql.replace(
          '`step_format` integer NOT NULL DEFAULT 0,',
          '`step_format` integer NOT NULL DEFAULT 0,`extra` text,',
        ),
      )
    db.query('INSERT INTO steps (idx, step_type, step_payload) VALUES (0, 999, ?)').run(encodeFields([]))
    db.exec('PRAGMA user_version = 3')
    db.close(false)
    const fp = readAgyFingerprint(path)
    expect(fp.userVersion).toBe(3)
    expect(fp.stepTypes).toEqual([999])
    expect(fp.tables.steps?.at(-1)).toBe('extra text 0 null 0')
    expect(fingerprintProblems(fp)).toHaveLength(3)
    // Reading leaves the file as it was.
    expect(readdirSync(root)).toEqual(['x.db'])
  })
})

test('a planner step carries a foreign call as it is', () => {
  const step = plannerStep(0, 0, ids, '', [{ id: 'toolu_9', name: 'Bash', args: '{"command":"ls"}' }])
  expect(importAgy(ids.cascade, [encodeStep(step)], null).events).toMatchObject([
    { calls: [{ id: 'toolu_9', name: 'Bash', input: { command: 'ls' } }] },
  ])
})

describe('readAgyWorkspace', () => {
  test("the folder of a conversation the board wrote, and of one written agy's way; '' when there is none", () => {
    const root = tempRoot()
    const cwd = join(root, 'my proj', 'Проект 50%')
    const res = writeAgyConversation(root, ids, render(), { cwd })
    expect(res.ok && readAgyWorkspace(res.dbPath)).toBe(cwd)
    // Only field 1.1, as some of agy's own blobs: still found. No blob: ''.
    const path = join(root, 'other.db')
    const db = new Database(path)
    for (const sql of AGY_SCHEMA) db.exec(sql)
    db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      encodeFields([messageField(1, [stringField(1, pathToFileURL(root).href)])]),
    )
    db.close(false)
    expect(readAgyWorkspace(path)).toBe(root)
    const empty = join(root, 'empty.db')
    const e = new Database(empty)
    for (const sql of AGY_SCHEMA) e.exec(sql)
    e.close(false)
    expect(readAgyWorkspace(empty)).toBe('')
  })
})

describe('removeAgyConversation', () => {
  /** What a move record keeps of a write: the result as JSON, read back after a restart. */
  const saved = (res: AgyWriteResult): AgyWriteResult => JSON.parse(JSON.stringify(res))

  test('a saved write result removes the conversation with its -wal, -shm and brain folder, and nothing else', () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    const res = writeAgyConversation(root, ids, render(), { cwd: root })
    if (!res.ok) throw new Error(res.error)
    expect(res.steps).toBe(4)
    // As a read by a version before #1130 left them beside it.
    for (const end of ['-wal', '-shm']) writeFileSync(`${res.dbPath}${end}`, '')
    expect(removeAgyConversation(root, saved(res))).toEqual({ ok: true })
    expect(readdirSync(join(root, 'conversations'))).toEqual([`${SRC}.db`])
    expect(readdirSync(join(root, 'brain'))).toEqual([SRC])
    expect(snap()).toEqual(before)
    expect(removeAgyConversation(root, saved(res))).toEqual({
      ok: false,
      error: `conversation ${ids.cascade} has no database at ${res.dbPath}`,
    })
  })

  test('refused, with the reason, when agy added a step, sent a request or ran a tool', () => {
    for (const [sql, error] of [
      [
        'INSERT INTO steps (idx, step_type, status) VALUES (4, 14, 3)',
        `conversation ${ids.cascade} holds 5 steps, 4 were written: agy has run it`,
      ],
      [
        "INSERT INTO gen_metadata (idx, data) VALUES (0, x'01')",
        `conversation ${ids.cascade} has 1 rows in gen_metadata and 0 in executor_metadata: agy has run it`,
      ],
      [
        "INSERT INTO executor_metadata (idx, data) VALUES (0, x'01')",
        `conversation ${ids.cascade} has 0 rows in gen_metadata and 1 in executor_metadata: agy has run it`,
      ],
    ] as const) {
      const root = tempRoot()
      const res = writeAgyConversation(root, ids, render(), { cwd: root })
      if (!res.ok) throw new Error(res.error)
      const db = new Database(res.dbPath)
      db.exec(sql)
      db.close(false)
      expect(removeAgyConversation(root, saved(res))).toEqual({ ok: false, error })
      expect([existsSync(res.dbPath), existsSync(res.brainDir)]).toEqual([true, true])
    }
  })

  test('refused when the paths are not the ones the root gives for the id, or there is nothing to count', () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const res = writeAgyConversation(root, ids, render(), { cwd: root })
    if (!res.ok) throw new Error(res.error)
    const other = tempRoot()
    const outside = [
      removeAgyConversation(other, res),
      removeAgyConversation(root, { ...res, dbPath: join(other, 'conversations', `${ids.cascade}.db`) }),
      removeAgyConversation(root, { ...res, brainDir: join(root, 'brain', SRC) }),
      removeAgyConversation(root, { ...res, id: SRC }),
      removeAgyConversation(root, { ...res, id: '../x', dbPath: join(root, 'x.db') }),
      removeAgyConversation(root, { ...res, steps: 0 }),
      removeAgyConversation(root, { ok: false, error: 'x' }),
    ]
    expect(outside.map(r => r.ok)).toEqual([false, false, false, false, false, false, false])
    expect(!outside[0]?.ok && outside[0]?.error).toBe(
      `conversation ${ids.cascade}: ${res.dbPath} and ${res.brainDir} are not its database and brain folder under ${other}`,
    )
    expect([existsSync(res.dbPath), existsSync(res.brainDir)]).toEqual([true, true])
    expect(Object.keys(snap())).toHaveLength(3)
  })
})

describe('removeAgyWriteLeftovers', () => {
  const OTHER = '8a7b6c5d-0000-4000-8000-0000000000ee'
  /** What a write killed before its rename leaves: temp files of the id and a brain folder part made. */
  function leftovers(root: string, id: string): void {
    const conv = join(root, 'conversations')
    mkdirSync(conv, { recursive: true })
    for (const name of [`.board-${id}-123.db.tmp`, `.board-${id}-123.db.tmp-wal`, `.board-${id}-456.db.tmp-journal`])
      writeFileSync(join(conv, name), 'x')
    const logs = join(root, 'brain', id, '.system_generated', 'logs')
    mkdirSync(logs, { recursive: true })
    mkdirSync(join(root, 'brain', id, 'scratch'))
    writeFileSync(join(logs, 'transcript.jsonl'), '{"step_index":0}\n')
  }

  test("removes the id's temp files and its brain folder, and nothing of another id", () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    leftovers(root, ids.cascade)
    writeFileSync(join(root, 'conversations', `.board-${OTHER}-123.db.tmp`), 'x')
    const res = removeAgyWriteLeftovers(root, ids.cascade)
    expect(res).toEqual({
      ok: true,
      removed: [
        join(root, 'conversations', `.board-${ids.cascade}-123.db.tmp`),
        join(root, 'conversations', `.board-${ids.cascade}-123.db.tmp-wal`),
        join(root, 'conversations', `.board-${ids.cascade}-456.db.tmp-journal`),
        join(root, 'brain', ids.cascade),
      ],
    })
    expect(readdirSync(join(root, 'conversations')).sort()).toEqual([`.board-${OTHER}-123.db.tmp`, `${SRC}.db`])
    expect(readdirSync(join(root, 'brain'))).toEqual([SRC])
    expect(snap()).toEqual(before)
    expect(removeAgyWriteLeftovers(root, ids.cascade)).toEqual({ ok: true, removed: [] })
  })

  test('refused for an id that is not one and for a conversation that has a database', () => {
    const root = tempRoot()
    leftovers(root, ids.cascade)
    expect(removeAgyWriteLeftovers(root, '../brain')).toEqual({
      ok: false,
      error: 'not an agy conversation id: ../brain',
    })
    expect(removeAgyWriteLeftovers(root, '').ok).toBe(false)
    const written = writeAgyConversation(root, { ...ids, cascade: OTHER }, render(), { cwd: root })
    if (!written.ok) throw new Error(written.error)
    writeFileSync(join(root, 'conversations', `.board-${OTHER}-9.db.tmp`), 'x')
    expect(removeAgyWriteLeftovers(root, OTHER)).toEqual({
      ok: false,
      error: `conversation ${OTHER} has a database at ${written.dbPath}: it is not a leftover`,
    })
    expect(existsSync(join(root, 'conversations', `.board-${OTHER}-9.db.tmp`))).toBe(true)
    expect(existsSync(written.brainDir)).toBe(true)
    // A -wal without its database is refused too.
    writeFileSync(join(root, 'conversations', `${ids.cascade}.db-wal`), '')
    expect(removeAgyWriteLeftovers(root, ids.cascade).ok).toBe(false)
    expect(existsSync(join(root, 'brain', ids.cascade))).toBe(true)
  })

  test('a brain folder holding anything the writer does not create stays, and says why', () => {
    const root = tempRoot()
    leftovers(root, ids.cascade)
    const brain = join(root, 'brain', ids.cascade)
    writeFileSync(join(brain, 'scratch', 'notes.md'), 'mine')
    const res = removeAgyWriteLeftovers(root, ids.cascade)
    expect(res).toMatchObject({
      ok: true,
      kept: `${brain} holds ${join('scratch', 'notes.md')}, which the writer does not create`,
    })
    expect(res.ok && res.removed).toHaveLength(3)
    expect(readFileSync(join(brain, 'scratch', 'notes.md'), 'utf8')).toBe('mine')
    rmSync(join(brain, 'scratch', 'notes.md'))
    if (process.platform !== 'win32') {
      symlinkSync(root, join(brain, '.user_uploaded'))
      expect(removeAgyWriteLeftovers(root, ids.cascade)).toMatchObject({
        ok: true,
        kept: `${brain} holds .user_uploaded, which the writer does not create`,
      })
      expect(existsSync(join(root, 'conversations'))).toBe(true)
    }
  })
})

describe('removeAgyBrainAfterClean', () => {
  /** A written conversation after agy ran it and its clean removed the database: brain/<id>/ with agy's files. */
  function cleaned(root: string) {
    const res = writeAgyConversation(root, ids, render(), { cwd: root })
    if (!res.ok) throw new Error(res.error)
    const logs = join(res.brainDir, '.system_generated', 'logs')
    for (const dir of ['transcript', 'transcript_full']) {
      mkdirSync(join(logs, 'chunks', dir), { recursive: true })
      writeFileSync(join(logs, 'chunks', dir, '00000000.jsonl'), '{}\n')
    }
    const messages = join(res.brainDir, '.system_generated', 'messages')
    mkdirSync(join(messages, 'undelivered'), { recursive: true })
    writeFileSync(join(messages, `${SRC}.json`), '{}')
    writeFileSync(join(messages, 'read.json'), '[]')
    for (const x of ['', '-wal', '-shm']) rmSync(`${res.dbPath}${x}`, { force: true })
    return JSON.parse(JSON.stringify(res)) as AgyWriteResult & { ok: true }
  }

  test("removes the folder whole with agy's files in it, and leaves what a symlink in it points to", () => {
    const root = tempRoot()
    const snap = seedHome(root)
    const before = snap()
    const res = cleaned(root)
    const outside = tempRoot()
    writeFileSync(join(outside, 'keep.txt'), 'outside')
    if (process.platform !== 'win32') {
      symlinkSync(outside, join(res.brainDir, 'scratch', 'linked-dir'))
      symlinkSync(join(outside, 'keep.txt'), join(res.brainDir, '.user_uploaded', 'linked-file'))
    }
    expect(removeAgyBrainAfterClean(root, res)).toEqual({ ok: true, removed: true })
    expect(existsSync(res.brainDir)).toBe(false)
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside')
    expect(readdirSync(join(root, 'brain'))).toEqual([SRC])
    expect(snap()).toEqual(before)
    expect(removeAgyBrainAfterClean(root, res)).toEqual({ ok: true, removed: false })
  })

  test('refused while the database or its -wal is there, for paths the root does not give, and for an id that is not one', () => {
    const root = tempRoot()
    const res = writeAgyConversation(root, ids, render(), { cwd: root })
    if (!res.ok) throw new Error(res.error)
    expect(removeAgyBrainAfterClean(root, res)).toEqual({
      ok: false,
      error: `conversation ${ids.cascade} still has ${res.dbPath}: agy's clean has not run`,
    })
    rmSync(res.dbPath)
    writeFileSync(`${res.dbPath}-wal`, '')
    expect(removeAgyBrainAfterClean(root, res)).toEqual({
      ok: false,
      error: `conversation ${ids.cascade} still has ${res.dbPath}-wal: agy's clean has not run`,
    })
    rmSync(`${res.dbPath}-wal`)
    const other = tempRoot()
    const refused = [
      removeAgyBrainAfterClean(other, res),
      removeAgyBrainAfterClean(root, { ...res, brainDir: join(root, 'brain', SRC) }),
      removeAgyBrainAfterClean(root, { ...res, dbPath: join(other, 'conversations', `${ids.cascade}.db`) }),
      removeAgyBrainAfterClean(root, {
        ...res,
        id: '..',
        dbPath: join(root, 'conversations', '...db'),
        brainDir: root,
      }),
      removeAgyBrainAfterClean(root, { ok: false, error: 'x' }),
    ]
    expect(refused.map(r => r.ok)).toEqual([false, false, false, false, false])
    expect(!refused[0]?.ok && refused[0]?.error).toBe(
      `conversation ${ids.cascade}: ${res.dbPath} and ${res.brainDir} are not its database and brain folder under ${other}`,
    )
    expect(!refused[3]?.ok && refused[3]?.error).toBe('not an agy conversation id: ..')
    expect(existsSync(res.brainDir)).toBe(true)
  })

  test('refused when brain/<id> is a symlink or not a folder', () => {
    const root = tempRoot()
    const res = cleaned(root)
    const outside = tempRoot()
    writeFileSync(join(outside, 'keep.txt'), 'outside')
    rmSync(res.brainDir, { recursive: true })
    if (process.platform !== 'win32') {
      symlinkSync(outside, res.brainDir)
      expect(removeAgyBrainAfterClean(root, res)).toEqual({
        ok: false,
        error: `${res.brainDir} is a symlink, not the conversation's folder`,
      })
      expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('outside')
      rmSync(res.brainDir)
    }
    writeFileSync(res.brainDir, 'a file')
    expect(removeAgyBrainAfterClean(root, res)).toEqual({ ok: false, error: `${res.brainDir} is not a folder` })
    expect(readFileSync(res.brainDir, 'utf8')).toBe('a file')
  })
})

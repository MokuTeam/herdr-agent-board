// agy's conversation databases for the session log (#1108, #1116): read the steps of a conversation
// (read only, as agy-home does), read the fingerprint the gate checks, and write a new conversation
// from a render: `conversations/<id>.db` made from agy's schema (core/agy-conversation.ts), never a
// copy of another conversation, and `brain/<id>/` with the transcript.jsonl lines agy does not write
// for steps it did not run. Only a new id is written; another conversation and conversation_summaries.db
// are never opened for writing (agy adds its row there when it first opens the conversation). What
// was written is read back and compared before it counts; a write that does not hold is removed.
import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isAgySession } from '../core/agy.ts'
import {
  AGY_PAGE_SIZE,
  AGY_SCHEMA,
  AGY_USER_VERSION,
  type AgyFingerprint,
  columnPrint,
  fingerprintProblems,
  TRAJECTORY_SOURCE,
  TRAJECTORY_TYPE,
  trajectoryMetadataBlob,
  unknownLeft,
} from '../core/agy-conversation.ts'
import { type AgyStepRow, STEP_COLUMNS, type StepIds } from '../core/agy-steps.ts'
import { decodeFields, messageOf, stringOf } from '../core/protobuf.ts'
import { type AgyRender, importAgy } from '../core/session-log-agy.ts'
import { cleanupAgyClone } from './agy-fork.ts'
import { renameWithRetry } from './json-store.ts'

/** The start of the name of a database the writer has not put into place yet: `.board-<id>-<pid>.db.tmp`. */
const TMP_PREFIX = '.board-'

/** What the writer puts in brain/<id>/, folders and files, relative to it. */
const BRAIN_DIRS = new Set(['.system_generated', join('.system_generated', 'logs'), '.user_uploaded', 'scratch'])
const BRAIN_FILES = new Set([
  join('.system_generated', 'logs', 'transcript.jsonl'),
  join('.system_generated', 'logs', 'transcript_full.jsonl'),
])

const SELECT_STEPS = `SELECT ${STEP_COLUMNS.join(', ')} FROM steps WHERE idx >= ? ORDER BY idx`

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The steps of the conversation database at `dbPath` from index `fromIdx` on, read only. */
export function readAgyStepRows(dbPath: string, fromIdx = 0): AgyStepRow[] {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query(SELECT_STEPS).all(fromIdx) as AgyStepRow[]
  } finally {
    db.close(false)
  }
}

function fingerprintOf(db: Database): AgyFingerprint {
  const userVersion = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version
  const names = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[]
  const tables: Record<string, string[]> = {}
  for (const { name } of names) {
    const cols = db.query(`PRAGMA table_info(${JSON.stringify(name)})`).all() as Parameters<typeof columnPrint>[0][]
    tables[name] = cols.map(columnPrint)
  }
  const stepTypes = tables.steps
    ? (db.query('SELECT DISTINCT step_type FROM steps ORDER BY step_type').all() as { step_type: number }[]).map(
        r => r.step_type,
      )
    : []
  return { userVersion, tables, stepTypes }
}

/** The fingerprint the gate checks of the conversation database at `dbPath`, read only. */
export function readAgyFingerprint(dbPath: string): AgyFingerprint {
  const db = new Database(dbPath, { readonly: true })
  try {
    return fingerprintOf(db)
  } finally {
    db.close(false)
  }
}

/** Fresh ids for a conversation the board writes. */
export function newAgyIds(): StepIds {
  return { cascade: randomUUID(), trajectory: randomUUID(), execution: randomUUID() }
}

/** A conversation written: its id, where it is and how many steps it holds, all a move record needs to remove it again. */
export type AgyWriteResult =
  | { ok: true; id: string; dbPath: string; brainDir: string; steps: number }
  | { ok: false; error: string }

const same = (a: Uint8Array | null, b: Uint8Array | null): boolean =>
  a === null || b === null ? a === b : Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0

const transcriptText = (lines: readonly string[]): string => (lines.length ? `${lines.join('\n')}\n` : '')

/**
 * Write `render` as the new conversation `ids.cascade` under the agy root `root`, its workspace
 * `cwd`: the database (0600, as agy's own), brain/<id>/.system_generated/logs/transcript.jsonl and
 * transcript_full.jsonl, and the empty .user_uploaded and scratch folders. Refused when the id is not a
 * new conversation id. Read back and compared before it returns ok; removed again when it does not hold.
 */
export function writeAgyConversation(
  root: string,
  ids: StepIds,
  render: AgyRender,
  o: { cwd: string; now?: number },
): AgyWriteResult {
  const id = ids.cascade
  if (!isAgySession(id)) return { ok: false, error: `not an agy conversation id: ${id}` }
  if (!isAbsolute(o.cwd)) return { ok: false, error: `the workspace is not an absolute path: ${o.cwd}` }
  if (!render.rows.length) return { ok: false, error: 'there are no steps to write' }
  const convDir = join(root, 'conversations')
  const dbPath = join(convDir, `${id}.db`)
  const brainDir = join(root, 'brain', id)
  for (const p of [dbPath, `${dbPath}-wal`, brainDir])
    if (existsSync(p)) return { ok: false, error: `conversation ${id} already exists` }

  const tmp = join(convDir, `${TMP_PREFIX}${id}-${process.pid}.db.tmp`)
  const tmpFiles = [tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]
  const blob = trajectoryMetadataBlob({
    cascade: id,
    workspaceUri: pathToFileURL(o.cwd).href,
    createdAt: o.now ?? Date.now(),
    id: randomUUID(),
  })
  const transcript = transcriptText(render.transcript)
  let wrote = false
  try {
    mkdirSync(convDir, { recursive: true, mode: 0o755 })
    for (const f of tmpFiles) rmSync(f, { force: true })
    const db = new Database(tmp)
    try {
      db.exec(`PRAGMA page_size = ${AGY_PAGE_SIZE}`)
      db.transaction(() => {
        for (const sql of AGY_SCHEMA) db.exec(sql)
        db.query(
          'INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, ?, ?)',
        ).run(ids.trajectory, id, TRAJECTORY_TYPE, TRAJECTORY_SOURCE)
        db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(blob)
        const insert = db.query(
          `INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?').join(', ')})`,
        )
        for (const row of render.rows) insert.run(...STEP_COLUMNS.map(c => row[c]))
      })()
      db.exec(`PRAGMA user_version = ${AGY_USER_VERSION}`)
      db.exec('PRAGMA journal_mode = WAL')
    } finally {
      db.close(false)
    }
    // The last connection to close checkpoints the WAL and removes it: the file alone is the database.
    if (existsSync(`${tmp}-wal`)) throw new Error('the new database kept a write-ahead log after closing')
    chmodSync(tmp, 0o600)
    wrote = true
    const logs = join(brainDir, '.system_generated', 'logs')
    mkdirSync(logs, { recursive: true, mode: 0o755 })
    mkdirSync(join(brainDir, '.user_uploaded'), { mode: 0o755 })
    mkdirSync(join(brainDir, 'scratch'), { mode: 0o755 })
    writeFileSync(join(logs, 'transcript.jsonl'), transcript, { mode: 0o644, flag: 'wx' })
    writeFileSync(join(logs, 'transcript_full.jsonl'), transcript, { mode: 0o644, flag: 'wx' })
    const problems = checkWritten(tmp, logs, ids, render, blob, transcript)
    if (problems.length) throw new Error(`the conversation read back differs: ${problems.join('; ')}`)
    // Last, so agy never lists a conversation that is not whole.
    renameWithRetry(tmp, dbPath)
    return { ok: true, id, dbPath, brainDir, steps: render.rows.length }
  } catch (err) {
    for (const f of tmpFiles) rmSync(f, { force: true })
    if (wrote) cleanupAgyClone(root, id)
    return { ok: false, error: errorText(err) }
  }
}

/** How the written conversation differs from what was meant to be written; empty when it does not. */
function checkWritten(
  dbPath: string,
  logs: string,
  ids: StepIds,
  render: AgyRender,
  blob: Uint8Array,
  transcript: string,
): string[] {
  const out: string[] = []
  if (process.platform !== 'win32' && (statSync(dbPath).mode & 0o777) !== 0o600) out.push('the database is not 0600')
  // Not read only: a read-only connection to a WAL database leaves its -wal and -shm behind.
  const db = new Database(dbPath)
  let rows: AgyStepRow[]
  try {
    const fp = fingerprintOf(db)
    out.push(...fingerprintProblems(fp))
    for (const table of ['gen_metadata', 'executor_metadata', 'parent_references', 'battle_mode_infos']) {
      const n = (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      if (n) out.push(`${table} has ${n} rows`)
    }
    const meta = db.query('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta').all()
    if (
      JSON.stringify(meta) !==
      JSON.stringify([
        {
          trajectory_id: ids.trajectory,
          cascade_id: ids.cascade,
          trajectory_type: TRAJECTORY_TYPE,
          source: TRAJECTORY_SOURCE,
        },
      ])
    )
      out.push('trajectory_meta differs')
    const blobs = db.query('SELECT id, data FROM trajectory_metadata_blob').all() as { id: string; data: Uint8Array }[]
    if (blobs.length !== 1 || blobs[0]?.id !== 'main' || !same(blobs[0].data, blob))
      out.push('trajectory_metadata_blob differs')
    rows = db.query(SELECT_STEPS).all(0) as AgyStepRow[]
  } finally {
    db.close(false)
  }
  if (existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`)) out.push('the database kept a -wal or -shm file')
  if (rows.length !== render.rows.length) out.push(`${rows.length} steps read back, ${render.rows.length} written`)
  render.rows.forEach((want, i) => {
    const got = rows[i]
    if (
      !got ||
      STEP_COLUMNS.some(c =>
        typeof want[c] === 'number'
          ? got[c] !== want[c]
          : !same(got[c] as Uint8Array | null, want[c] as Uint8Array | null),
      )
    )
      out.push(`step ${want.idx} differs`)
  })
  out.push(...unknownLeft(importAgy(ids.cascade, rows, null).left))
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl'])
    if (readFileSync(join(logs, name), 'utf8') !== transcript) out.push(`${name} differs`)
  return out
}

/**
 * The workspace folder of the conversation database at `dbPath`, from its trajectory_metadata_blob
 * (field 7, else 1.1), read only; '' when it has none. For a conversation agy has not opened yet, which
 * has no row in conversation_summaries.db for agy-home's sessionCwd to read.
 */
export function readAgyWorkspace(dbPath: string): string {
  let data: Uint8Array | undefined
  const db = new Database(dbPath, { readonly: true })
  try {
    data = (
      db.query("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get() as { data: Uint8Array } | null
    )?.data
  } finally {
    db.close(false)
  }
  if (!data) return ''
  try {
    const fields = decodeFields(data)
    const uri = stringOf(fields, 7) || stringOf(messageOf(fields, 1) ?? [], 1)
    return uri.startsWith('file://') ? fileURLToPath(uri) : ''
  } catch {
    return ''
  }
}

/**
 * Remove a conversation writeAgyConversation wrote that agy has not run: its database with the -wal
 * and -shm files and its brain folder. `written` is what the write returned, as a move record keeps it
 * (nothing is held in memory, so it works after a restart). Removed only when the paths are the ones
 * `root` gives for that id, the conversation holds exactly the steps written, and gen_metadata and
 * executor_metadata are empty: otherwise agy has run it, and what it added is the user's. Each refusal
 * says why. Checked on agy 1.5.24 (#1116): for a written conversation the owner had used, this refused
 * with "holds 23 steps, 20 were written: agy has run it", and removeAgyWriteLeftovers refused it while
 * its database was there; both answers were right. Such a conversation is rolled back with agy's own
 * `agy conversations clean --yes <id>`, then removeAgyBrainAfterClean.
 */
export function removeAgyConversation(
  root: string,
  written: AgyWriteResult,
): { ok: true } | { ok: false; error: string } {
  if (!written.ok) return { ok: false, error: 'nothing was written' }
  const id = written.id
  if (!isAgySession(id)) return { ok: false, error: `not an agy conversation id: ${id}` }
  const dbPath = join(root, 'conversations', `${id}.db`)
  const brainDir = join(root, 'brain', id)
  if (written.dbPath !== dbPath || written.brainDir !== brainDir)
    return {
      ok: false,
      error: `conversation ${id}: ${written.dbPath} and ${written.brainDir} are not its database and brain folder under ${root}`,
    }
  if (!Number.isSafeInteger(written.steps) || written.steps < 1)
    return { ok: false, error: `conversation ${id}: ${written.steps} is not a number of steps written` }
  if (!existsSync(dbPath)) return { ok: false, error: `conversation ${id} has no database at ${dbPath}` }
  let steps: number
  let requests: number
  let executor: number
  try {
    const db = new Database(dbPath, { readonly: true })
    try {
      const count = (table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
      steps = count('steps')
      requests = count('gen_metadata')
      executor = count('executor_metadata')
    } finally {
      db.close(false)
    }
  } catch (err) {
    return { ok: false, error: `conversation ${id} could not be read: ${errorText(err)}` }
  }
  if (steps !== written.steps)
    return {
      ok: false,
      error: `conversation ${id} holds ${steps} steps, ${written.steps} were written: agy has run it`,
    }
  if (requests || executor)
    return {
      ok: false,
      error: `conversation ${id} has ${requests} rows in gen_metadata and ${executor} in executor_metadata: agy has run it`,
    }
  cleanupAgyClone(root, id)
  if ([dbPath, `${dbPath}-wal`, `${dbPath}-shm`, brainDir].some(p => existsSync(p)))
    return { ok: false, error: `conversation ${id} could not be removed whole` }
  return { ok: true }
}

/** The first entry of brain/<id>/ the writer does not create (a symlink is never one of its own), or null. */
function foreignBrainEntry(brainDir: string, rel = ''): string | null {
  for (const name of readdirSync(join(brainDir, rel))) {
    const entry = rel ? join(rel, name) : name
    const st = lstatSync(join(brainDir, entry))
    if (st.isDirectory() && BRAIN_DIRS.has(entry)) {
      const inner = foreignBrainEntry(brainDir, entry)
      if (inner) return inner
    } else if (!(st.isFile() && BRAIN_FILES.has(entry))) return entry
  }
  return null
}

export type AgyLeftoversResult = { ok: true; removed: string[]; kept?: string } | { ok: false; error: string }

/**
 * Remove what a write of conversation `id` left when the process died before the database was put in
 * place, for a recovery that knows the id it planned: the temp database files of that id in
 * conversations/ and brain/<id>/ when it holds nothing but what the writer creates. Refused unless
 * `id` is a conversation id and conversations/<id>.db is not there (so agy never had it). A brain
 * folder holding anything else stays, and `kept` says why.
 */
export function removeAgyWriteLeftovers(root: string, id: string): AgyLeftoversResult {
  if (!isAgySession(id)) return { ok: false, error: `not an agy conversation id: ${id}` }
  const convDir = join(root, 'conversations')
  const dbPath = join(convDir, `${id}.db`)
  if (existsSync(dbPath) || existsSync(`${dbPath}-wal`))
    return { ok: false, error: `conversation ${id} has a database at ${dbPath}: it is not a leftover` }
  const removed: string[] = []
  try {
    const temp = new RegExp(`^${TMP_PREFIX.replace('.', '\\.')}${id}-\\d+\\.db\\.tmp(-wal|-shm|-journal)?$`)
    const names = existsSync(convDir) ? readdirSync(convDir).filter(name => temp.test(name)) : []
    for (const name of names.sort()) {
      rmSync(join(convDir, name), { force: true })
      removed.push(join(convDir, name))
    }
    const brainDir = join(root, 'brain', id)
    if (!existsSync(brainDir)) return { ok: true, removed }
    const foreign = lstatSync(brainDir).isDirectory() ? foreignBrainEntry(brainDir) : '.'
    if (foreign) return { ok: true, removed, kept: `${brainDir} holds ${foreign}, which the writer does not create` }
    rmSync(brainDir, { recursive: true, force: true })
    removed.push(brainDir)
    return { ok: true, removed }
  } catch (err) {
    return { ok: false, error: `the leftovers of conversation ${id} could not be removed: ${errorText(err)}` }
  }
}

/**
 * Remove brain/<id>/ of a conversation the board wrote, after agy's own `agy conversations clean --yes
 * <id>` removed it: agy 1.5.24's clean deletes conversations/<id>.db and its row in
 * conversation_summaries.db and leaves brain/<id>/ behind, holding agy's own files too (transcripts,
 * their chunks, messages). `written` is the saved write result, the proof the board wrote it. Refused
 * unless the id is a conversation id, the result's paths are the ones `root` gives for it, and
 * conversations/<id>.db and its -wal are gone (the clean ran), and when brain/<id> is a symlink or not a
 * folder. Removes the folder whole, whatever agy put in it, without following a symlink inside it.
 */
export function removeAgyBrainAfterClean(
  root: string,
  written: AgyWriteResult,
): { ok: true; removed: boolean } | { ok: false; error: string } {
  if (!written.ok) return { ok: false, error: 'nothing was written' }
  const id = written.id
  if (!isAgySession(id)) return { ok: false, error: `not an agy conversation id: ${id}` }
  const dbPath = join(root, 'conversations', `${id}.db`)
  const brainDir = join(root, 'brain', id)
  if (written.dbPath !== dbPath || written.brainDir !== brainDir)
    return {
      ok: false,
      error: `conversation ${id}: ${written.dbPath} and ${written.brainDir} are not its database and brain folder under ${root}`,
    }
  for (const p of [dbPath, `${dbPath}-wal`])
    if (existsSync(p)) return { ok: false, error: `conversation ${id} still has ${p}: agy's clean has not run` }
  let brain: ReturnType<typeof lstatSync> | undefined
  try {
    brain = lstatSync(brainDir)
  } catch {
    return { ok: true, removed: false }
  }
  if (brain.isSymbolicLink()) return { ok: false, error: `${brainDir} is a symlink, not the conversation's folder` }
  if (!brain.isDirectory()) return { ok: false, error: `${brainDir} is not a folder` }
  try {
    // rm does not follow symlinks: one inside the folder is removed as a link, what it points to stays.
    rmSync(brainDir, { recursive: true, force: true })
  } catch (err) {
    return { ok: false, error: `${brainDir} could not be removed: ${errorText(err)}` }
  }
  return { ok: true, removed: true }
}

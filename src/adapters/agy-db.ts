// agy's databases (conversations/<id>.db, conversation_summaries.db), read without leaving anything in
// agy's folder or standing in its way (#1130).
//
// They are in WAL mode, where a read-only connection is not enough. Beside a database nobody has open
// SQLite makes <file>-wal and <file>-shm for it and cannot take them away again. Beside one agy has
// open it takes locks: an agy that closes its database at that moment leaves its log behind, one that
// opens it can be told it is locked. So no connection of the board's is open on a file agy may write:
//
// - without a log, or with an empty one, the file is the whole database. It is opened as immutable:
//   SQLite takes no lock and makes no file.
// - with a log that holds something (agy is at work, or was stopped at it) the file and its log are
//   copied into a temporary folder and read there. That is the whole database each time: who asks
//   again and again keeps the answers (agy-home.ts readAgain).
//
// agy can write the file meanwhile (a checkpoint), or start its log over, so a copy, or a read of the
// file itself, counts only when both are the same after it as before. The log may grow: what it holds
// past its last whole transaction is not read.
import { Database, constants as sqlite } from 'bun:sqlite'
import { closeSync, constants, copyFileSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** How often a read starts again when agy wrote the file under it. */
const TRIES = 3

/**
 * The database at `file` as it is without its log: no lock taken, no file made. SQLite takes no host in
 * a file URL, so the one of a Windows share (file://server/share) goes into the path.
 */
export const openImmutable = (file: string): Database =>
  new Database(
    `${pathToFileURL(file).href.replace(/^file:\/\/(?=[^/])/, 'file:////')}?mode=ro&immutable=1`,
    sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
  )

/** The header of the file's log, new each time the log starts over; '' without a log or with an empty one. */
function logHeader(file: string): string {
  let fd: number
  try {
    fd = openSync(`${file}-wal`, 'r')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return ''
    throw err
  }
  try {
    const head = Buffer.alloc(32)
    return head.toString('hex', 0, readSync(fd, head, 0, head.length, 0))
  } finally {
    closeSync(fd)
  }
}

/** The file as it is now, and its log's header. Throws in the middle of a transaction written without a log. */
function stateOf(file: string): { stamp: string; log: string } {
  if (statSync(`${file}-journal`, { throwIfNoEntry: false })?.size)
    throw new Error(`${file} is in the middle of a transaction (-journal)`)
  const st = statSync(file)
  const log = logHeader(file)
  return { stamp: `${st.ino}:${st.size}:${st.mtimeMs}:${log}`, log }
}

/**
 * What `read` gives of agy's database at `file`; called again when agy wrote the file under it. Throws
 * what `read` throws, and when there is no such file or it changed under every try. `copy`: a test's own.
 */
export function readAgyDb<T>(file: string, read: (db: Database) => T, copy = copyFileSync): T {
  for (let left = TRIES; left > 0; left--) {
    const { stamp, log } = stateOf(file)
    const same = () => stateOf(file).stamp === stamp
    if (log) {
      const dir = mkdtempSync(join(tmpdir(), 'board-agy-'))
      try {
        const to = join(dir, 'copy.db')
        try {
          copy(file, to, constants.COPYFILE_FICLONE)
          copy(`${file}-wal`, `${to}-wal`, constants.COPYFILE_FICLONE)
        } catch (err) {
          if (same()) throw err
        }
        if (!same()) continue
        using db = new Database(to, { readonly: true })
        return read(db)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    let done: { value: T } | { error: unknown }
    try {
      using db = openImmutable(file)
      done = { value: read(db) }
    } catch (error) {
      done = { error }
    }
    // Changed: neither the answer nor the error is the database's.
    if (!same()) continue
    if ('error' in done) throw done.error
    return done.value
  }
  throw new Error(`${file} was written while it was read, ${TRIES} times`)
}

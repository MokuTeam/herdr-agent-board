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
//   copied into a temporary folder and read there.
//
// agy can write the file meanwhile (a checkpoint), so a read counts only when the file is the same
// after it as before. The log may grow: what it holds past its last whole transaction is not read.
import { Database, constants as sqlite } from 'bun:sqlite'
import { constants, copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** How often a read starts again when agy wrote the file under it. */
const TRIES = 3

/** The database at `file` as it is without its log: no lock taken, no file made. */
export const openImmutable = (file: string): Database =>
  new Database(`${pathToFileURL(file).href}?mode=ro&immutable=1`, sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI)

const logged = (file: string): boolean => !!statSync(`${file}-wal`, { throwIfNoEntry: false })?.size

/** The file as it is now, and whether it has a log. */
function stampOf(file: string): string {
  const st = statSync(file)
  return `${st.ino}:${st.size}:${st.mtimeMs}:${logged(file)}`
}

// shortcut: the whole database is copied for each read while agy is at work (46 MB, the longest of
// 300 conversations, in 9 ms); keep one copy for the reads of a refresh when they grow far past that.
function readCopy<T>(file: string, read: (db: Database) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'board-agy-'))
  try {
    const copy = join(dir, 'copy.db')
    copyFileSync(file, copy, constants.COPYFILE_FICLONE)
    copyFileSync(`${file}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE)
    using db = new Database(copy, { readonly: true })
    return read(db)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * What `read` gives of agy's database at `file`; called again when agy wrote the file meanwhile. Throws
 * what `read` throws, and when there is no such file or it changed under every try.
 */
export function readAgyDb<T>(file: string, read: (db: Database) => T): T {
  for (let left = TRIES; left > 0; left--) {
    const before = stampOf(file)
    let done: { value: T } | { error: unknown }
    try {
      if (logged(file)) done = { value: readCopy(file, read) }
      else {
        using db = openImmutable(file)
        done = { value: read(db) }
      }
    } catch (error) {
      done = { error }
    }
    // Changed: neither the answer nor the error is the database's.
    if (stampOf(file) !== before) continue
    if ('error' in done) throw done.error
    return done.value
  }
  throw new Error(`${file} was written while it was read, ${TRIES} times`)
}

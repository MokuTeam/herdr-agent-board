// JSON files shared by several processes (cards, schedule entries): read with a type guard,
// changed under a lock. Every file is written whole by a temp file and a rename, and handed to the
// disk (fsync) before the rename (#1232): without it, a power cut or a crash of the system can keep
// the rename and lose the data, which leaves a file of the right size full of zeros.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { fileWritten } from './folder-records.ts'
import { knobMs } from './pacing.ts'

export type Guard<T> = (value: unknown) => value is T

/** A plain JSON object (not null, not an array). */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const errorCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code

/** A JSON file's contents, or null when it is missing, unreadable or not what `guard` accepts. */
export function readJson<T>(path: string, guard: Guard<T>): T | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return guard(value) ? value : null
  } catch {
    return null
  }
}

// An atomic mkdir serializes the whole read/merge/rename across processes. A writer holds the
// lock for milliseconds, so one older than LOCK_STALE_MS was left by a process killed mid-write
// (a closed terminal, a hook cut off): it is taken over, or that file could never be written
// again. Two writers taking over the same dead lock at the same instant is the one race left.
const LOCK_TIMEOUT_MS = 2000
const LOCK_STALE_MS = 30_000
/** The code of lockFile's refusal (lockBusy). */
const LOCK_BUSY = 'ELOCKBUSY'
const pause = new Int32Array(new SharedArrayBuffer(4))

function lockAge(lock: string): number {
  try {
    return Date.now() - statSync(lock).mtimeMs
  } catch {
    return 0 // gone already: the next mkdir tells
  }
}

function lockFile(path: string, recoverStale = true, timeoutMs = LOCK_TIMEOUT_MS): () => void {
  const lock = `${path}.lock`
  // BOARD_LOCK_TIMEOUT_MS (tests only): a test of a lock that stays held needs the refusal, not the 2 s.
  const deadline = performance.now() + knobMs('BOARD_LOCK_TIMEOUT_MS', timeoutMs)
  for (;;) {
    try {
      mkdirSync(lock)
      return () => rmdirSync(lock)
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err
      if (recoverStale && lockAge(lock) > LOCK_STALE_MS) {
        try {
          rmdirSync(lock)
        } catch {}
        continue
      }
      if (performance.now() >= deadline) {
        throw Object.assign(new Error(`Timed out waiting for lock: ${lock}`), { code: LOCK_BUSY })
      }
      Atomics.wait(pause, 0, 0, 10)
    }
  }
}

/** Whether `err` is lockFile's refusal: another still held the lock when its wait ran out. */
export const lockBusy = (err: unknown): boolean => errorCode(err) === LOCK_BUSY

/**
 * `fn` under `path`'s lock, the one updateJson takes: a writer in another process that takes it
 * too waits until `fn` is done (config.json's edits: config-file.ts withConfigFile). `timeoutMs`:
 * how long it waits for the lock (blocking) before it throws (lockBusy).
 */
export function withLock<T>(path: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
  const unlock = lockFile(path, true, timeoutMs)
  try {
    return fn()
  } finally {
    unlock()
  }
}

const RENAME_TRIES = 10
const RENAME_RETRY_MS = 20

/**
 * Rename over an existing file. On Windows that can fail for a moment with EPERM/EBUSY/EACCES
 * while a virus scanner, the indexer or a reader still has the target or the fresh temp file
 * open, so those are retried briefly (about 200 ms at most) before the error is passed on.
 */
export function renameWithRetry(from: string, to: string, rename: (a: string, b: string) => void = renameSync): void {
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to)
      fileWritten(to)
      return
    } catch (err) {
      const code = errorCode(err)
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!transient || attempt >= RENAME_TRIES) throw err
      Atomics.wait(pause, 0, 0, RENAME_RETRY_MS)
    }
  }
}

/** What fsync answers on a file system that does not have it. */
const NO_FSYNC: ReadonlySet<unknown> = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])

/**
 * `data` in a file of its own at `path` (`flag` 'w', or 'wx': only where there is none), handed to the
 * disk (fsync) before it is closed, so the rename that follows never leaves a file of zeros. `sync`
 * false: no fsync, for a file whose loss costs nothing and that is written too often to wait for the
 * disk each time. `mode`: as writeFileSync takes it, for a file it makes.
 */
export function writeSynced(path: string, data: string | Uint8Array, mode?: number, flag = 'w', sync = true): void {
  const fd = openSync(path, flag, mode)
  try {
    writeFileSync(fd, data)
    if (sync)
      try {
        fsyncSync(fd)
      } catch (err) {
        // A file system with no fsync (some network, FUSE or 9p mounts) is written as before.
        if (!NO_FSYNC.has(errorCode(err))) throw err
      }
  } finally {
    closeSync(fd)
  }
}

/**
 * The folder of `path` handed to the disk after a rename or a link in it, so the new name lasts too
 * (POSIX, best effort: Windows opens no folder, and NTFS logs the rename itself).
 */
export function syncFolder(path: string): void {
  if (process.platform === 'win32') return
  try {
    const fd = openSync(dirname(path), 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {}
}

function unlinkIfThere(path: string): void {
  try {
    unlinkSync(path)
    fileWritten(path)
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err
  }
}

/**
 * Write `text` to a temp file beside `path`, hand it to the disk (writeSynced), then rename it over
 * `path` (renameWithRetry), so a reader never sees half a file and a crash never leaves zeros. When
 * that fails, the temp file goes too and the error is passed on. `mode` (POSIX): the permissions the
 * file gets, the ones it had for a file only its owner may read; without it, as before. `sync` false:
 * no fsync, for a cache written on every refresh whose loss costs nothing (writeSynced).
 */
export function replaceFile(
  path: string,
  text: string | Uint8Array,
  rename: (a: string, b: string) => void = renameSync,
  mode?: number,
  sync = true,
): void {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeSynced(tmp, text, mode, 'w', sync)
    // The umask may have taken bits off.
    if (mode !== undefined) chmodSync(tmp, mode)
    renameWithRetry(tmp, path, rename)
    if (sync) syncFolder(path)
  } catch (err) {
    unlinkIfThere(tmp)
    throw err
  }
}

/**
 * `text` written to `path` only where there is no file yet, and whole: to a temporary file beside it,
 * handed to the disk (writeSynced), then linked to its name, which fails when a file is there, so a
 * reader never sees half of it.
 * False when a file is there. Where the file system has no hard links, written in place ('wx'). A
 * temporary file a crash left behind is not `path`: it stands in no one's way. `mode` (POSIX): the
 * permissions the file gets; without it, as before.
 */
export function createFile(path: string, text: string, mode?: number): boolean {
  const tmp = `${path}.${process.pid}.new`
  try {
    writeSynced(tmp, text, mode)
  } catch (err) {
    unlinkIfThere(tmp)
    throw err
  }
  try {
    linkSync(tmp, path)
    fileWritten(path)
    syncFolder(path)
    return true
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
  try {
    writeSynced(path, text, mode, 'wx')
    fileWritten(path)
    syncFolder(path)
    return true
  } catch (err) {
    if (errorCode(err) === 'EEXIST') return false
    throw err
  }
}

/**
 * `mode`: the permissions a written file gets (POSIX; 0o600 for call receipts). `recoverStale`
 * false: a lock left by a writer that died is never taken over, however old (call-receipts.ts).
 * `sync` false: no fsync, for a file whose loss costs nothing (replaceFile).
 */
export type UpdateOptions = { mode?: number; recoverStale?: boolean; sync?: boolean }

/**
 * Read, change and save a JSON file under its lock, so writers in other processes never lose
 * each other's fields. `change(current)` gets the contents (null when there is no file or it
 * is not what `guard` accepts) and returns the new contents, null to delete the file, or
 * undefined to leave it as it is. Returns what `change` returned.
 */
export function updateJson<T>(
  path: string,
  change: (current: T | null) => T,
  guard: Guard<T>,
  options?: UpdateOptions,
): T
export function updateJson<T>(
  path: string,
  change: (current: T | null) => T | null | undefined,
  guard: Guard<T>,
  options?: UpdateOptions,
): T | null | undefined
export function updateJson<T>(
  path: string,
  change: (current: T | null) => T | null | undefined,
  guard: Guard<T>,
  { mode, recoverStale = true, sync = true }: UpdateOptions = {},
): T | null | undefined {
  const unlock = lockFile(path, recoverStale)
  const tmp = `${path}.${process.pid}.tmp`
  try {
    const next = change(readJson(path, guard))
    if (next === null) {
      unlinkIfThere(path)
    } else if (next !== undefined) {
      writeSynced(tmp, JSON.stringify(next), mode, 'w', sync)
      renameWithRetry(tmp, path)
      if (sync) syncFolder(path)
    }
    return next
  } finally {
    try {
      unlinkIfThere(tmp)
    } finally {
      unlock()
    }
  }
}

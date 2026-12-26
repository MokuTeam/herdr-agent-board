// The records of a folder that holds one JSON file each: the cards and the archive (key-files.ts), the
// schedule and its watches (schedule-store.ts). The web board asks for all of them several times a
// second, and most are files nobody has written to for days, so a file is read again only once it is
// another one than at the last look, and a folder nothing was written to answers without a look at
// its files (#1450). For what is only shown, a watcher that names the files that were written is taken
// at its word, and those alone are looked at (#1463).
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, normalize, sep } from 'node:path'
import type { Guard } from './json-store.ts'

/** A file as it was last read: what tells it from another one, and its record (null: not one). */
interface Seen<T> {
  /** When it was looked at, just before the read. */
  at: number
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
  record: T | null
}

/**
 * Whether what was looked at `at` had changed long enough before for a change after the look to show
 * in its time: a disk keeps times to 2 s at the coarsest (FAT), one that keeps parts of a second to a
 * tick of the system's clock.
 */
const settled = (changedMs: number, at: number): boolean => at - changedMs > (changedMs % 1000 ? 50 : 3000)

/**
 * How long a folder that did not change answers for its files. Every write of the board puts a new
 * file in the old one's place, which changes the folder. Only a program that writes into the file
 * itself (an editor, by hand) does not: folderTouched finds that at once. Where it has not been
 * called (a command, a disk that reports no changes), the first look after a second does.
 */
const FOLDER_MS = 1000
const WATCHED_MS = 10_000

/**
 * Only on Linux is a watcher taken at its word for which files were written: inotify names each one, in
 * order, within milliseconds, and the board refreshes for it as for any other change. Elsewhere, and
 * where the folder changed and no file was named, the look is at every file, as it is every WATCHED_MS.
 * Until this process gets to that word, what another one just wrote is missing: enough for what is
 * shown, which is made again on it, never for what decides about a write.
 * shortcut: what another computer writes to a network disk is named to nobody here, so beside a write
 * of this one it can show WATCHED_MS late, when computers are to share a state folder.
 */
const NAMES_FILES = process.platform === 'linux'

/** Who wrote: the folder's watcher saw it, the watcher ended, or this process itself. */
type Source = 'watcher' | 'ended' | 'here'
const caches = new Set<(folder: string, name: string | null, source: Source) => void>()

const tell = (folder: string, name: string | null, source: Source): void => {
  const dir = normalize(folder)
  for (const touched of caches) touched(dir, name, source)
}

/**
 * Something in the folder was written to, its watcher says: `name` is the file. Without one the next
 * look is at every file.
 */
export const folderTouched = (folder: string, name: string | null = null): void => tell(folder, name, 'watcher')

/** The folder's watcher ended: what is written from now on is not named any more. */
export const folderUnwatched = (folder: string): void => tell(folder, null, 'ended')

/** This process wrote, replaced or removed the file: known before the watcher says it. */
export const fileWritten = (path: string): void => {
  if (caches.size) tell(dirname(path), basename(path), 'here')
}

/**
 * A reader of the names in a folder that `named` takes, listed again only when the folder changed, or
 * after as long as folderRecords trusts it: a disk may keep no time of a folder's changes (FAT).
 */
export function folderNames(named: (name: string) => boolean): (dir: string) => ReadonlySet<string> {
  let last: { dir: string; at: number; changedMs: number; names: ReadonlySet<string> } | null = null
  let watched = ''
  caches.add((folder, _name, source) => {
    if (!last || folder !== normalize(last.dir)) return
    if (source !== 'here') watched = source === 'watcher' ? last.dir : ''
    last = null
  })
  return dir => {
    const at = Date.now()
    try {
      const changedMs = statSync(dir).mtimeMs
      const age = last?.dir === dir ? at - last.at : -1
      const trusted = age >= 0 && age < (watched === dir ? WATCHED_MS : FOLDER_MS)
      if (last && trusted && last.changedMs === changedMs && settled(changedMs, last.at)) return last.names
      last = { dir, at, changedMs, names: new Set(readdirSync(dir).filter(named)) }
      return last.names
    } catch {
      last = null
      return new Set()
    }
  }
}

/**
 * A reader of a folder's records by file name: `named` says which files are records, `guard` what a
 * record is. The records, and the map while nothing changed, are the same objects at every call:
 * whoever gets one never changes it. A call sees every write that ended before it, whoever made it;
 * one with `shown` may miss another process's of the last moment (NAMES_FILES).
 */
export function folderRecords<T>(named: (name: string) => boolean, guard: Guard<T>) {
  let folder = ''
  let files = new Map<string, Seen<T>>()
  let records: ReadonlyMap<string, T> = new Map()
  /** The last look: when, at which folder, and when that had changed. */
  let last: { at: number; changedMs: number; ino: number } | null = null
  /** When every file was looked at last, and whether only named ones have been since. */
  let wholeAt = 0
  let partial = false
  let watched = false
  /** Whether anybody said something was written since the last look, and the records' files among it. */
  let told = false
  const written = new Set<string>()
  caches.add((dir, name, source) => {
    if (!folder || dir !== normalize(folder)) return
    const was = watched
    if (source !== 'here') watched = source === 'watcher'
    // What was written before the watcher began, nobody named.
    if (name === null || watched !== was) last = null
    told = true
    if (name !== null && named(name)) written.add(name)
  })

  /** The file as it is now, read only when it is another one than before; null when it is gone. */
  function look(path: string, had: Seen<T> | undefined): Seen<T> | null {
    // Before the read: a file replaced in between is then another one at the next look.
    const at = Date.now()
    const st = statSync(path, { throwIfNoEntry: false })
    if (!st) return null
    const { mtimeMs, ctimeMs, size, ino } = st
    if (
      had &&
      had.mtimeMs === mtimeMs &&
      had.ctimeMs === ctimeMs &&
      had.size === size &&
      had.ino === ino &&
      settled(Math.max(mtimeMs, ctimeMs), had.at)
    )
      return had
    const text = readFileSync(path, 'utf8')
    let record: T | null = null
    try {
      const value: unknown = JSON.parse(text)
      if (guard(value)) record = value
    } catch {}
    return { at, mtimeMs, ctimeMs, size, ino, record }
  }

  return (dir: string, shown = false): ReadonlyMap<string, T> => {
    if (dir !== folder) {
      folder = dir
      files = new Map()
      records = new Map()
      last = null
      watched = false
      told = false
      written.clear()
    }
    const at = Date.now()
    let names: Iterable<string>
    let changedMs: number
    let ino: number
    let now: Map<string, Seen<T>>
    try {
      ;({ mtimeMs: changedMs, ino } = statSync(dir))
      // Another folder at the same path: its watcher is still at the one before.
      if (last && last.ino !== ino) {
        last = null
        watched = false
      }
      const age = at - wholeAt
      const trusted = last && age >= 0 && age < (watched ? WATCHED_MS : FOLDER_MS) ? last : null
      const current = trusted && !told && trusted.changedMs === changedMs && settled(changedMs, trusted.at)
      if (current && (shown || !partial)) return records
      const some = shown && !!trusted && told && watched && NAMES_FILES
      names = some ? [...written] : readdirSync(dir)
      // The files nobody wrote to stay as they were looked at.
      now = some ? new Map(files) : new Map()
      if (!some) wholeAt = at
      partial = some
      told = false
      written.clear()
    } catch {
      last = null
      watched = false
      return new Map()
    }
    let same = true
    let whole = true
    for (const name of names) {
      if (!named(name)) continue
      const had = files.get(name)
      try {
        const file = look(dir + sep + name, had)
        if (file) now.set(name, file)
        else now.delete(name)
        if (file !== (had ?? null)) same = false
      } catch {
        now.delete(name)
        whole = false // not readable just now: left out this once, as before, and read again at the next call
      }
    }
    if (!same || !whole || now.size !== files.size) {
      const found = new Map<string, T>()
      for (const [name, file] of now) if (file.record) found.set(name, file.record)
      records = found
    }
    files = now
    last = whole ? { at, changedMs, ino } : null
    return records
  }
}

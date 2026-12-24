// The records of a folder that holds one JSON file each: the cards and the archive (key-files.ts), the
// schedule and its watches (schedule-store.ts). The web board asks for all of them several times a
// second, and most are files nobody has written to for days, so a file is read again only once it is
// another one than at the last look, and a folder nothing was written to answers without a look at
// its files (#1450).
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { sep } from 'node:path'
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

const caches = new Set<(folder: string) => void>()

/** Something in the folder was written to (its watcher says so): the next look is at every file. */
export function folderTouched(folder: string): void {
  for (const touched of caches) touched(folder)
}

/** A reader of the names in a folder that `named` takes, listed again only when the folder changed. */
export function folderNames(named: (name: string) => boolean): (dir: string) => ReadonlySet<string> {
  let last: { dir: string; at: number; changedMs: number; names: ReadonlySet<string> } | null = null
  return dir => {
    const at = Date.now()
    try {
      const changedMs = statSync(dir).mtimeMs
      if (last?.dir === dir && last.changedMs === changedMs && settled(changedMs, last.at)) return last.names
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
 * whoever gets one never changes it.
 */
export function folderRecords<T>(named: (name: string) => boolean, guard: Guard<T>) {
  let folder = ''
  let files = new Map<string, Seen<T>>()
  let records: ReadonlyMap<string, T> = new Map()
  let last: { at: number; changedMs: number } | null = null
  let watched = false
  caches.add(dir => {
    if (dir !== folder) return
    last = null
    watched = true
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

  return (dir: string): ReadonlyMap<string, T> => {
    if (dir !== folder) {
      folder = dir
      files = new Map()
      records = new Map()
      last = null
      watched = false
    }
    const at = Date.now()
    let names: string[]
    let changedMs: number
    try {
      changedMs = statSync(dir).mtimeMs
      const age = last ? at - last.at : -1
      const trusted = age >= 0 && age < (watched ? WATCHED_MS : FOLDER_MS)
      if (last && trusted && last.changedMs === changedMs && settled(changedMs, last.at)) return records
      names = readdirSync(dir)
    } catch {
      last = null
      return new Map()
    }
    const now = new Map<string, Seen<T>>()
    let same = true
    let whole = true
    for (const name of names) {
      if (!named(name)) continue
      try {
        const had = files.get(name)
        const file = look(dir + sep + name, had)
        if (file) now.set(name, file)
        if (file !== had) same = false
      } catch {
        whole = false // not readable just now: left out this once, as before, and read again at the next call
      }
    }
    if (!same || !whole || now.size !== files.size) {
      const found = new Map<string, T>()
      for (const [name, file] of now) if (file.record) found.set(name, file.record)
      records = found
    }
    files = now
    last = whole ? { at, changedMs } : null
    return records
  }
}

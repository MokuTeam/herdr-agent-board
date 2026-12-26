// A folder of records, one JSON file per session key: the cards (cards.ts) and the archive
// (archive-store.ts). How a key's file is called, and whose a file is (#1123).
//
// Every version before named a file after its key with each character outside [A-Za-z0-9_-] as `_`,
// so two keys could share one file ("a b" and "a_b", any two names in another alphabet of the same
// length), and on a disk blind to case two keys that differ in case do. Now:
//
// - whose a file is, its record says;
// - a key goes by that plain name, where a version before looks too, while the file is free or its own;
// - only a key whose plain name another key's record holds, or one no file name can hold, gets a name
//   of its own, with a hash of the key in it, that no other key can have.
//
// So a key can come to have two files: under its own name, and under the plain one, written by a
// version before or since the other key left it. The two are read as one (merged), and a write joins
// them under the plain name before it changes anything.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileWritten, folderNames, folderRecords } from './folder-records.ts'
import { type Guard, isRecord, readJson, replaceFile, updateJson, withLock } from './json-store.ts'

/** The key with every character a plain name cannot hold as `_`. */
const safe = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, '_')

/** The name every version before gave a key's file. */
export const plainName = (key: string): string => `${safe(String(key))}.json`

/** Names Windows keeps for devices, whatever extension follows. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i
// A file name holds 255 characters; `.json` and the `.<pid>.tmp` of a write take up to 17 of them.
const PLAIN_MAX = 238

/** Whether every system takes the key's plain name. */
const fits = (key: string): boolean => key.length <= PLAIN_MAX && !DEVICE.test(safe(key))

/**
 * The key's own name: how it starts, for a person who looks, and a hash of the whole key. No plain
 * name has a `~`. The hash is of the key as JSON: in UTF-8 every lone half of a surrogate pair is the same.
 */
const ownName = (key: string): string =>
  `${safe(key).slice(0, 60)}~${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)}.json`

/**
 * Whether the record under the key's plain name is the key's. For a key that name does not change it
 * is, unless the record names another key the same file could be for; any other key must be named by it.
 */
function owns(record: { key?: unknown }, key: string): boolean {
  if (record.key === key) return true
  if (safe(key) !== key) return false
  return typeof record.key !== 'string' || safe(record.key).toLowerCase() !== key.toLowerCase()
}

const entries = (v: unknown): v is { id: string }[] =>
  Array.isArray(v) && v.every(x => isRecord(x) && typeof x.id === 'string')

/**
 * Two records of one key as one: every field either has, the newer's where both do, and lists of
 * entries with an id (tasks, held reminders, secret requests) joined, so nothing either holds is lost.
 */
function merged<T extends object>(a: T, b: T, at: (r: T) => number): T {
  const [older, newer] = at(a) <= at(b) ? [a, b] : [b, a]
  const out = { ...older, ...newer } as Record<string, unknown>
  for (const [k, had] of Object.entries(older)) {
    const now = out[k]
    if (entries(had) && entries(now)) out[k] = [...had.filter(x => !now.some(y => y.id === x.id)), ...now]
  }
  return out as T
}

/** The records of a folder: `guard` is what a record is, `at` when it was last written (merged). */
export function keyFiles<T extends { key?: unknown }>(dir: () => string, guard: Guard<T>, at: (r: T) => number) {
  const plainFile = (key: string): string => join(dir(), plainName(key))
  const ownFile = (key: string): string => join(dir(), ownName(key))
  /** The record under the plain name, when it is the key's. */
  const atPlain = (key: string): T | null => {
    const r = readJson(plainFile(key), guard)
    return r && owns(r, key) ? r : null
  }

  const isName = (name: string): boolean => name.endsWith('.json')
  const listed = folderNames(isName)
  const records = folderRecords(isName, guard)
  /** What `all` made of the folder's records last, and of which. */
  let made: { of: ReadonlyMap<string, T>; byKey: Map<string, T> } | null = null

  function read(raw: string): T | null {
    const key = String(raw)
    // shortcut: a key its plain name does not change is read there alone, as before, and a second file
    // of it is joined at the next write only; no real key of that kind has shared its name yet.
    const alone = safe(key) === key ? atPlain(key) : null
    if (alone) return alone
    // The own file first: a write that joins the two saves the plain one before the other goes.
    const own = readJson(ownFile(key), guard)
    const plain = atPlain(key)
    return own && plain ? merged(own, plain, at) : (own ?? plain)
  }

  /** The file names of the records. */
  const names = (): ReadonlySet<string> => listed(dir())

  /**
   * The key's file under its own name taken into the plain one, unless that is another key's, and
   * nothing else changed. It is gone before the caller's change, or the caller's write fails: one left
   * behind would bring back at the next write what this change takes out.
   */
  function joinFiles(key: string): void {
    if (!existsSync(ownFile(key))) return
    withLock(plainFile(key), () => {
      const saved = readJson(plainFile(key), guard)
      if (saved ? !owns(saved, key) : !fits(key)) return
      updateJson(
        ownFile(key),
        (own: T | null) => {
          if (!own) return undefined
          replaceFile(plainFile(key), JSON.stringify(saved ? merged(own, saved, at) : own))
          return null
        },
        guard,
      )
    })
  }

  return {
    /** The key's record, or null. */
    read,

    names,

    /** Whether one of `listed` (names) is the key's record. */
    has(listed: ReadonlySet<string>, raw: string): boolean {
      const key = String(raw)
      if (listed.has(ownName(key))) return true
      if (!listed.has(plainName(key))) return false
      const r = readJson(plainFile(key), guard)
      return !r || owns(r, key)
    },

    /**
     * Every record by the key it names. The map and each record are the caller's own; what is inside a
     * record is not, and `shown` is for what is only shown (folder-records.ts).
     */
    all(shown = false): Map<string, T> {
      const of = records(dir(), shown)
      if (made?.of !== of) {
        const byKey = new Map<string, T>()
        for (const r of of.values()) {
          if (typeof r.key !== 'string' || !r.key) continue
          byKey.set(r.key, byKey.has(r.key) ? (read(r.key) ?? r) : r)
        }
        made = { of, byKey }
      }
      const out = new Map<string, T>()
      for (const [key, r] of made.byKey) out.set(key, { ...r })
      return out
    },

    /** json-store.ts updateJson on the key's record, in the file it is in, or in a new one. */
    update(raw: string, change: (current: T | null) => T | null | undefined): T | null | undefined {
      const key = String(raw)
      mkdirSync(dir(), { recursive: true })
      if (fits(key) || atPlain(key)) {
        joinFiles(key)
        let taken = false
        const next = updateJson(
          plainFile(key),
          (saved: T | null) => {
            // Under the lock: of two keys that come to a free name at once, the second finds the first's record.
            taken = saved ? !owns(saved, key) : !fits(key)
            return taken ? undefined : change(saved)
          },
          guard,
        )
        if (!taken) return next
      }
      return updateJson(ownFile(key), change, guard)
    },

    /** The key's record gone; a file that is another key's stays. None there is no error. */
    remove(raw: string): void {
      const key = String(raw)
      const r = readJson(plainFile(key), guard)
      // The own file first, or a write in between would join it to the plain one again.
      for (const file of [ownFile(key), ...(!r || owns(r, key) ? [plainFile(key)] : [])])
        try {
          unlinkSync(file)
          fileWritten(file)
        } catch {}
    },
  }
}

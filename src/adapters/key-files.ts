// A folder of records, one JSON file per session key: the cards (cards.ts) and the archive
// (archive-store.ts). How a key's file is called, and whose a file is (#1123).
//
// Every version before named a file after its key with each character outside [A-Za-z0-9_-] as `_`,
// so two keys could share one file ("a b" and "a_b", any two names in another alphabet of the same
// length), and on a disk blind to case two keys that differ in case do. Now:
//
// - a key that name does not change keeps it;
// - any other key gets a name of its own, with a hash of the key in it, that no other key can have;
// - a file under the plain name stays where it is, and is read and written there, for as long as its
//   record says it is the key's: nothing is renamed, and a version before still finds it;
// - whose a shared file is, its record says. The other key starts clean under its own name.
//
// A version before that runs beside this one (a board not restarted yet, an update taken back) does
// not look under a key's own name, and may write a second file of the key under the plain one. The
// two are read as one (merged), and the next write leaves one file, the plain one.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { type Guard, isRecord, readJson, updateJson } from './json-store.ts'

/** The key with every character a plain name cannot hold as `_`. */
const safe = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, '_')

/** The name every version before gave a key's file. */
export const plainName = (key: string): string => `${safe(String(key))}.json`

/** Names Windows keeps for devices, whatever extension follows. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i
// A file name holds 255 characters, the lock's and the temporary file's endings among them.
const PLAIN_MAX = 200

/** Whether a new file of the key goes under its plain name: no character of it was changed, and every system takes it. */
const keepsPlain = (key: string): boolean => safe(key) === key && key.length <= PLAIN_MAX && !DEVICE.test(key)

/**
 * The key's own name: how it starts, for a person who looks, and a hash of the whole key. No plain
 * name has a `~`. The hash is of the key as JSON: in UTF-8 every lone half of a surrogate pair is the same.
 */
const ownName = (key: string): string =>
  `${safe(key).slice(0, 60)}~${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)}.json`

/**
 * Whether the record under the key's plain name is the key's. For a key that keeps that name it is,
 * unless the record names another key the same file could be for; any other key must be named by it.
 */
function owns(record: { key?: unknown }, key: string): boolean {
  if (record.key === key) return true
  if (!keepsPlain(key)) return false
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

  function read(raw: string): T | null {
    const key = String(raw)
    // shortcut: a key that keeps its plain name has a second file only where another key's record had
    // its name, and that file is not joined once the plain one is the key's; join it here and in
    // update when keys that differ only in such characters or in case turn up in use.
    if (keepsPlain(key)) return atPlain(key) ?? readJson(ownFile(key), guard)
    // The own file first: a write that joins the two saves the plain one before the other goes.
    const own = readJson(ownFile(key), guard)
    const plain = atPlain(key)
    return own && plain ? merged(own, plain, at) : (own ?? plain)
  }

  /** The file names of the records. */
  function names(): string[] {
    const folder = dir()
    try {
      return readdirSync(folder).filter(n => n.endsWith('.json'))
    } catch {
      return []
    }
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
      return r ? owns(r, key) : keepsPlain(key)
    },

    /** Every record by the key it names. */
    all(): Map<string, T> {
      const out = new Map<string, T>()
      for (const name of names()) {
        const r = readJson(join(dir(), name), guard)
        if (typeof r?.key !== 'string' || !r.key) continue
        out.set(r.key, out.has(r.key) ? (read(r.key) ?? r) : r)
      }
      return out
    },

    /** json-store.ts updateJson on the key's record, in the file it is in, or in a new one. */
    update(raw: string, change: (current: T | null) => T | null | undefined): T | null | undefined {
      const key = String(raw)
      mkdirSync(dir(), { recursive: true })
      const plain = plainFile(key)
      const own = ownFile(key)
      const keeps = keepsPlain(key)
      if (keeps || atPlain(key)) {
        let elsewhere = false
        let spare: T | null = null
        const next = updateJson(
          plain,
          (saved: T | null) => {
            // Under the lock: the file can have gone, or have come to be another key's, since.
            elsewhere = saved ? !owns(saved, key) : !keeps || existsSync(own)
            if (elsewhere) return undefined
            if (!keeps) spare = readJson(own, guard)
            return change(saved && spare ? merged(spare, saved, at) : saved)
          },
          guard,
        )
        if (!elsewhere) {
          if (spare && next !== undefined) dropSpare(own, spare)
          return next
        }
      }
      return updateJson(own, change, guard)
    },

    /** The key's record gone; a file that is another key's stays. None there is no error. */
    remove(raw: string): void {
      const key = String(raw)
      const r = readJson(plainFile(key), guard)
      for (const file of [...((r ? owns(r, key) : keepsPlain(key)) ? [plainFile(key)] : []), ownFile(key)])
        try {
          unlinkSync(file)
        } catch {}
    },
  }

  /** The second file of a key whose record is whole in the plain one now, unless somebody wrote it since. */
  function dropSpare(file: string, joined: T): void {
    const was = JSON.stringify(joined)
    try {
      updateJson(file, cur => (cur && JSON.stringify(cur) === was ? null : undefined), guard)
    } catch {} // Locked: it is joined again at the next write.
  }
}

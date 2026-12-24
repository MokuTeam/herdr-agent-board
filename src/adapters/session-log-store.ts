// The session logs on disk (#1108, #1115, core/session-log.ts): a folder per log in the state
// folder's session-logs/, made at a session's first move.
//
//   events.jsonl   one event per line, only ever added to; a lost image read later takes its note's place,
//                  and a summary gets what stood ahead of it
//   blobs/<sha256> the bytes of an image an event names
//   head.json      the native session that is the head, and the watermark of each native session
//
// Each file is written to a temp file and renamed over the old one, so a crash leaves either the
// old file or the new one. A conversation is private: files 0600, folders 0700.
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  blobName,
  eventLine,
  isLogHead,
  isSessionEvent,
  type LogHead,
  mendedBy,
  readEventLines,
  type SessionEvent,
} from '../core/session-log.ts'
import { renameWithRetry, replaceFile, syncFolder, withLock, writeSynced } from './json-store.ts'
import { sessionLogsDir } from './paths.ts'

const PRIVATE = 0o600
const LOG_ID = /^[A-Za-z0-9_-]{1,128}$/
const BLOB = /^[0-9a-f]{64}$/

/** A log's folder; a log id is the board's own, letters, digits, `_` and `-` only. */
export function sessionLogDir(id: string): string {
  if (!LOG_ID.test(id)) throw new Error(`not a session log id: ${JSON.stringify(id)}`)
  return join(sessionLogsDir(), id)
}

const made = (dir: string): string => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
const eventsFile = (id: string): string => join(sessionLogDir(id), 'events.jsonl')
const headFile = (id: string): string => join(sessionLogDir(id), 'head.json')
const blobFile = (id: string, sha: string): string => {
  if (!BLOB.test(sha)) throw new Error(`not a blob name: ${JSON.stringify(sha)}`)
  return join(sessionLogDir(id), 'blobs', sha)
}

const readText = (path: string): string => {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return ''
    throw err
  }
}

/** An event's line. What is written must read back as the same event: JSON drops an undefined, turns NaN into null. */
function checkedLine(e: SessionEvent): string {
  const line = isSessionEvent(e) ? eventLine(e) : ''
  const back: unknown = line ? JSON.parse(line) : null
  if (!isSessionEvent(back) || !Bun.deepEquals(back, e))
    throw new Error(`not a session event as a line reads it back: ${String(JSON.stringify(e)).slice(0, 200)}`)
  return line
}

/** A log's events in order (none when it has no file), and how many lines were not an event. */
export const readSessionLog = (id: string): { events: SessionEvent[]; bad: number } =>
  readEventLines(readText(eventsFile(id)))

/**
 * Add events at the end of a log, under its lock; an event whose id the log already holds is left
 * out, so an import read twice adds nothing twice. Throws, writing nothing, when one is not an
 * event. Returns how many were added.
 *
 * shortcut: each call rewrites the whole file through a temp file, which is what keeps a crash from
 * leaving half a line; fine for a log written once per move, an append with a repair of a cut last
 * line once logs are written often.
 */
export function appendSessionLog(id: string, events: readonly SessionEvent[]): number {
  const written = events.map(e => ({ id: e.id, line: checkedLine(e) }))
  const path = join(made(sessionLogDir(id)), 'events.jsonl')
  return withLock(path, () => {
    const text = readText(path)
    const known = new Set(readEventLines(text).events.map(e => e.id))
    const lines: string[] = []
    for (const e of written) {
      if (known.has(e.id)) continue
      known.add(e.id)
      lines.push(e.line)
    }
    if (!lines.length) return 0
    const head = text && !text.endsWith('\n') ? `${text}\n` : text
    replaceFile(path, `${head}${lines.join('\n')}\n`, undefined, PRIVATE)
    return lines.length
  })
}

/**
 * Give the log's events what `again`, the same records read once more, has and they lack (mendedBy): the
 * images where they hold a note of a lost one (#1491), what stood ahead of a summary (#1502). Each keeps
 * its line and its id, so a log never holds a step twice and reads as any other; every other line stays as
 * it is, one that is no event too.
 */
export function mendSessionLog(id: string, again: readonly SessionEvent[]): void {
  const path = eventsFile(id)
  const byId = new Map(again.map(e => [e.id, e]))
  withLock(path, () => {
    const text = readText(path)
    const mended = text
      .split('\n')
      .map(line => {
        const held = readEventLines(line).events[0]
        const read = held && byId.get(held.id)
        return read ? checkedLine(mendedBy(held, read)) : line
      })
      .join('\n')
    if (mended !== text) replaceFile(path, mended, undefined, PRIVATE)
  })
}

/** Save the bytes of images, each under the sha256 it is named by; one already there is not written again. Throws on a name that does not fit its bytes. */
export function putSessionBlobs(id: string, blobs: ReadonlyMap<string, Uint8Array>): void {
  for (const [sha, bytes] of blobs) if (blobName(bytes) !== sha) throw new Error(`blob ${sha} does not fit its bytes`)
  if (!blobs.size) return
  made(join(sessionLogDir(id), 'blobs'))
  let written: string | null = null
  for (const [sha, bytes] of blobs) {
    const path = blobFile(id, sha)
    if (readSessionBlob(id, sha)) continue
    const tmp = `${path}.${process.pid}.tmp`
    // on disk before it takes its name: a crash never leaves a blob of zeros (json-store.ts writeSynced)
    writeSynced(tmp, bytes, PRIVATE)
    chmodSync(tmp, PRIVATE)
    renameWithRetry(tmp, path)
    written = path
  }
  // The folder once, after the last name it got.
  if (written) syncFolder(written)
}

/** The bytes of a blob, or null when it is missing or its bytes no longer fit its name. */
export function readSessionBlob(id: string, sha: string): Uint8Array | null {
  try {
    const bytes = new Uint8Array(readFileSync(blobFile(id, sha)))
    return blobName(bytes) === sha ? bytes : null
  } catch {
    return null
  }
}

/**
 * A log's head.json, or null when there is none. Throws when it is there but is not a LogHead: the
 * marks in it are the only record of how far each native session was read, so a head that cannot
 * be read is never taken for none (a fresh head would be written over every mark).
 */
export function readSessionHead(id: string): LogHead | null {
  const path = headFile(id)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null
    throw err
  }
  let head: unknown
  try {
    head = JSON.parse(text)
  } catch {}
  if (!isLogHead(head)) throw new Error(`${path} is there but cannot be read as a log head`)
  return head
}

/**
 * Change a log's head.json under its lock: `change` gets the current one (null when there is none)
 * and returns the new one, or undefined to leave it. Returns what it returned. Throws, changing
 * nothing, when the head is there but cannot be read (readSessionHead).
 */
export function updateSessionHead(
  id: string,
  change: (current: LogHead | null) => LogHead | undefined,
): LogHead | undefined {
  const path = join(made(sessionLogDir(id)), 'head.json')
  return withLock(path, () => {
    const next = change(readSessionHead(id))
    if (next !== undefined) replaceFile(path, JSON.stringify(next), undefined, PRIVATE)
    return next
  })
}

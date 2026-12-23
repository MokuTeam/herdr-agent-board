// Files on the bridge's disk (#389): what came in, opened, for the module to copy into a session's
// folder, and what goes out, sealed, until the hub has it. Everything is 0600 in 0700 folders.
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { safeName } from '../../src/core/upload-name.ts'
import { writePrivate } from './files.ts'

const HOUR = 3600_000
export const KEEP_MS = 7 * 24 * HOUR
/** What the folder of received files may hold in all. */
export const MAX_KEPT = 1024 ** 3

export interface FileBox {
  save(id: string, name: string, bytes: Uint8Array): { path: string } | { why: string }
  putUp(blob: string, sealed: Uint8Array): string
  /** Drops received files older than KEEP_MS and, after an hour, sealed ones no upload waits for. */
  sweep(now: number, waiting: Set<string>): void
}

export function createFileBox(dir: string): FileBox {
  const [inDir, upDir] = [join(dir, 'in'), join(dir, 'up')]
  for (const d of [dir, inDir, upDir]) mkdirSync(d, { recursive: true, mode: 0o700 })
  const listed = (d: string) => readdirSync(d).map(n => join(d, n))
  const older = (p: string, now: number, ms: number) => now - statSync(p).mtimeMs > ms
  return {
    save: (id, name, bytes) => {
      try {
        if (listed(inDir).reduce((n, p) => n + statSync(p).size, bytes.length) > MAX_KEPT) return { why: 'full' }
        const path = join(inDir, `${id}-${safeName(name)}`)
        writePrivate(path, bytes)
        return { path }
      } catch {
        return { why: 'disk' }
      }
    },
    putUp: (blob, sealed) => {
      const path = join(upDir, blob)
      writePrivate(path, sealed)
      return path
    },
    sweep: (now, waiting) => {
      for (const p of listed(inDir)) if (older(p, now, KEEP_MS)) rmSync(p, { force: true })
      for (const p of listed(upDir)) if (!waiting.has(p) && older(p, now, HOUR)) rmSync(p, { force: true })
    },
  }
}

/** A file the module handed over, read through one descriptor: a plain file, no link, at most `max`. */
export function readHanded(path: string, max: number): { bytes: Uint8Array } | { why: string } {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return { why: 'the file could not be read' }
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return { why: 'it is not a file' }
    if (st.size === 0) return { why: 'the file is empty' }
    if (st.size > max) return { why: tooLarge(max) }
    const bytes = new Uint8Array(st.size)
    let at = 0
    while (at < bytes.length) {
      const n = readSync(fd, bytes, at, bytes.length - at, at)
      if (n === 0) return { why: 'the file changed while it was read' }
      at += n
    }
    return { bytes }
  } finally {
    closeSync(fd)
  }
}

export const tooLarge = (max: number): string => `the file is larger than ${Math.floor(max / 1024 / 1024)} MB`

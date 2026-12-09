// Whether a session scheduled work for itself (core/wake/reaper.ts scheduledIn), from its Claude
// transcript. A transcript reaches hundreds of megabytes, and read whole, as a string and then as its
// lines, one look held two to three times its size in the wake process (#1207: 2 GB on 2026-12-09).
// So it is read asynchronously in chunks of a megabyte, so the reaper's round never blocks the wake
// process, and only from where the last look stopped, as Claude Code appends to it: read again from
// its start only when it was written anew (another file, not grown, or the 64 bytes before that
// point not the ones it had). Only the lines that name a schedule tool are decoded. What is kept per transcript is where
// the read stopped and the time of the last schedule, so the 7-day window is counted at every look,
// not frozen at the read.
import { type FileHandle, open } from 'node:fs/promises'
import { lastScheduledAt, scheduleLive } from '../core/wake/reaper.ts'

/** The bytes read at a time. */
const CHUNK = 1 << 20
/**
 * A line longer than this is passed over without being kept.
 * shortcut: a schedule call on a longer line is missed; Claude Code writes each tool call on a line of
 * its own, a few KB long; keep more if one ever comes on a longer line.
 */
export const LONGEST_LINE = 32 << 20
/** What a line holds to be read as a schedule call (core/wake/reaper.ts SCHEDULE_CALL), as bytes. */
const TOOLS = [Buffer.from('"name":"CronCreate"'), Buffer.from('"name":"ScheduleWakeup"')]
/** The bytes before where a read stopped, kept to tell a transcript that grew from one written anew. */
const MARK = 64
/**
 * The bytes one look reads at most: a transcript longer than this, new to wake, is read over several
 * looks (one per reaper round), so a round never spends long on one file. It is kept up (scheduled)
 * until it was read through.
 */
const READ_PER_LOOK = 64 << 20

/** One transcript as last read. */
interface Look {
  ino: number
  mtimeMs: number
  size: number
  /** Where the read stopped: the end of the last whole line. */
  offset: number
  /** The bytes just before `offset`. */
  mark: Buffer
  /** The last schedule's time, or null. */
  at: number | null
  /** Read to its end (else the next look reads on from `offset`). */
  done: boolean
}

/** Each transcript read, by path. */
const looks = new Map<string, Look>()

const later = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : Math.max(a, b))

/** The last schedule on a line, when it names a schedule tool at all (bytes looked at first). */
const lineAt = (line: Buffer): number | null =>
  TOOLS.some(t => line.includes(t)) ? lastScheduledAt(line.toString('utf8')) : null

/** The bytes before `offset`, MARK at most. */
async function markAt(fh: FileHandle, offset: number): Promise<Buffer> {
  const n = Math.min(MARK, offset)
  const buf = Buffer.alloc(n)
  if (n) await fh.read(buf, 0, n, offset - n)
  return buf
}

/**
 * The last schedule in the bytes from `from` to `to`, a line at a time, and where the last whole
 * line ends. A line the read ends inside is looked at too, but not passed: the next look reads it
 * again once it is whole.
 */
async function scan(fh: FileHandle, from: number, to: number): Promise<{ offset: number; at: number | null }> {
  const buf = Buffer.allocUnsafe(CHUNK)
  let at: number | null = null
  // The bytes of a line begun in an earlier chunk; none kept once it is longer than LONGEST_LINE.
  let begun: Buffer[] = []
  let begunBytes = 0
  let skipping = false
  let offset = from
  for (let pos = from; pos < to; ) {
    const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, to - pos), pos)
    if (!bytesRead) break
    const bytes = buf.subarray(0, bytesRead)
    let start = 0
    for (let nl = bytes.indexOf(10); nl !== -1; nl = bytes.indexOf(10, start)) {
      if (!skipping && begunBytes + nl - start <= LONGEST_LINE) {
        const end = bytes.subarray(start, nl)
        at = later(at, lineAt(begun.length ? Buffer.concat([...begun, end]) : end))
      }
      begun = []
      begunBytes = 0
      skipping = false
      start = nl + 1
      offset = pos + start
    }
    if (start < bytesRead && !skipping) {
      begunBytes += bytesRead - start
      if (begunBytes > LONGEST_LINE) {
        skipping = true
        begun = []
      } else begun.push(Buffer.from(bytes.subarray(start))) // copied: the buffer is read into again
    }
    pos += bytesRead
  }
  if (begun.length) at = later(at, lineAt(Buffer.concat(begun)))
  return { offset, at }
}

/**
 * scheduledIn() on the transcript, read asynchronously from where the last look stopped (from its
 * start when it is new, or was written anew), `readMax` bytes at most per look (READ_PER_LOOK); the
 * last schedule's time kept by path, the window judged against `now` on every call; null -> false;
 * a file that cannot be read, or not read through yet -> true (kept up, as before).
 */
export async function scheduledJobs(
  path: string | null,
  now: number = Date.now(),
  { readMax = READ_PER_LOOK }: { readMax?: number } = {},
): Promise<boolean> {
  if (!path) return false
  let fh: FileHandle | undefined
  try {
    fh = await open(path, 'r')
    const { ino, mtimeMs, size } = await fh.stat()
    let last = looks.get(path)
    if (!last?.done || last.ino !== ino || last.mtimeMs !== mtimeMs || last.size !== size) {
      // On from where the last look stopped when the file only grew since, or that look stopped
      // short of its end; from the start when it is another file (rotated), shrank, or the bytes
      // before that point are not the ones read (written anew).
      const goOn =
        !!last &&
        last.ino === ino &&
        (size > last.size || (!last.done && size === last.size)) &&
        (await markAt(fh, last.offset)).equals(last.mark)
      const from = goOn && last ? last.offset : 0
      const to = Math.min(size, from + readMax)
      const found = await scan(fh, from, to)
      // No line ended in what this look read (one longer than readMax): the next look goes on from
      // where this one stopped, so every look gets further.
      const offset = found.offset === from && to < size ? to : found.offset
      last = {
        ino,
        mtimeMs,
        size,
        offset,
        mark: await markAt(fh, offset),
        at: goOn && last ? later(last.at, found.at) : found.at,
        done: to === size,
      }
      looks.set(path, last)
    }
    return !last.done || scheduleLive(last.at, now)
  } catch {
    return true
  } finally {
    await fh?.close().catch(() => {})
  }
}

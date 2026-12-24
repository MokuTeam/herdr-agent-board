// A large file read a line at a time (#1120): a Claude Code session file reaches hundreds of
// megabytes, and the import that reads it (core/session-log-claude.ts importClaude) runs in a
// command's own process under a memory limit.
import { closeSync, openSync, readSync } from 'node:fs'

const CHUNK = 1 << 20

/**
 * The bytes read between two collections, when the caller asks for them (FileLinesOptions.collect).
 * Measured on a 577 MB session file whose longest lines are 12 to 16.5 M characters, imported by
 * importClaude under MemoryMax=1G (Bun 1.4.3, Linux, peak RSS, without a watermark and with it at
 * the last record): 889 MB without a collection; 346 and 317 MB with one every 32 MB, in 5.2 s;
 * 302 and 299 MB every 16 MB, in 5.9 s; 286 and 271 MB every 8 MB, in 6.3 to 7.4 s. An eden
 * collection every 32 MB left it at 574 MB. What stays is the result and the reading of the longest
 * lines, not the interval.
 */
export const COLLECT_EVERY = 16 << 20

/** A full garbage collection, for FileLinesOptions.collect. */
export const fullCollection = (): void => Bun.gc(true)

/** Options of fileLines. */
export interface FileLinesOptions {
  /**
   * Called at the end of a line once `every` bytes were read since it was last called, never
   * inside a line. For a short-lived command's process that reads a large file under a memory
   * limit, such as an import of a session file, pass fullCollection: JSC frees the garbage of what
   * the import parses late and does not see the cgroup's limit, so the process would be killed
   * before it collected. Never in the web board's process: a full collection stops the whole
   * process while it runs. Left out, nothing is collected.
   */
  collect?: () => void
  /** The bytes read between two calls of `collect`: COLLECT_EVERY. */
  every?: number
  /** The bytes read at a time. */
  chunk?: number
  /** Only the lines with this text in them, looked for in their bytes: the others are never made a string (#1217). */
  having?: string
}

/**
 * The lines of a file, without their line breaks; the last one also when the file does not end in
 * one. The same lines as a streaming TextDecoder split at '\n' (a byte order mark taken off the
 * first line only, bytes that are not UTF-8 as U+FFFD), but each line is decoded once from its
 * bytes: a line longer than a chunk is joined as bytes, not copied again as text on every chunk.
 * A collection only when the caller asks for one (FileLinesOptions.collect).
 */
export function* fileLines(
  path: string,
  { collect, every = COLLECT_EVERY, chunk = CHUNK, having }: FileLinesOptions = {},
): Generator<string> {
  const fd = openSync(path, 'r')
  const buf = Buffer.allocUnsafe(chunk)
  // Each line is decoded on its own: only the file's first one may lose a byte order mark.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  let first = true
  const text = (bytes: Uint8Array): string => {
    const s = decoder.decode(bytes)
    if (!first) return s
    first = false
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
  }
  // The bytes of a line begun in an earlier chunk.
  let begun: Uint8Array[] = []
  let read = 0
  try {
    for (;;) {
      const got = readSync(fd, buf, 0, chunk, null)
      if (!got) break
      read += got
      const bytes = buf.subarray(0, got)
      let from = 0
      for (let nl = bytes.indexOf(10); nl !== -1; nl = bytes.indexOf(10, from)) {
        const end = bytes.subarray(from, nl)
        from = nl + 1
        const line = begun.length ? Buffer.concat([...begun, end]) : end
        begun = []
        if (!having || line.includes(having)) yield text(line)
        else first = false
        if (collect && read >= every) {
          read = 0
          collect()
        }
      }
      // Copied: the buffer is read into again.
      if (from < got) begun.push(Buffer.from(bytes.subarray(from)))
    }
    const last = Buffer.concat(begun)
    if (last.length && (!having || last.includes(having))) yield text(last)
  } finally {
    closeSync(fd)
  }
}

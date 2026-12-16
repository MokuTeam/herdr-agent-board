// An older page of a Claude session's conversation, read backwards from a place in its transcript
// (core/thread-pages.ts). Transcripts grow to hundreds of MB, with single lines of several MB (a
// picture in base64), so the file is never read whole: chunks from that place back until the page
// is full, at most PAGE_BYTES of them for one page; a page that ran into that limit brings what it
// found and goes on from there when asked again. The reads are async, and what is parsed at once is
// held by the same limit, so one page does not hold up the board.
import { open } from 'node:fs/promises'
import { likelyMessages, lineStart, type OlderPage, PAGE_MESSAGES, pageStart } from '../core/thread-pages.ts'
import {
  type ConversationOptions,
  fitThread,
  type PlacedLines,
  parseConversation,
  placedTurns,
  type ToolTurn,
} from '../core/transcript.ts'
import { lineStarts, onceKey } from './claude-home.ts'

const CHUNK = 512 << 10
/** Read back for one page at most, once it holds a whole line. */
export const PAGE_BYTES = 4 << 20
/** A line longer than this is passed over: its turn is not shown. */
export const LINE_BYTES = 32 << 20
/** Read on from the page's end at most, for the results of its last calls. */
export const RESULT_BYTES = 4 << 20

const NEWLINE = 10

type File = Awaited<ReturnType<typeof open>>

async function bytesAt(fh: File, from: number, to: number): Promise<Buffer> {
  const buf = Buffer.alloc(to - from)
  let got = 0
  while (got < buf.length) {
    const { bytesRead } = await fh.read(buf, got, buf.length - got, from + got)
    if (!bytesRead) break
    got += bytesRead
  }
  return buf.subarray(0, got)
}

/**
 * The page of turns before `before` in the transcript at `path`. Its turns end with the last whole
 * line before that offset; one in the middle of a line (a line passed over) is as good as at its start.
 */
export async function readOlderTurns(
  path: string,
  before: number,
  opts: ConversationOptions = {},
  messages = PAGE_MESSAGES,
): Promise<OlderPage> {
  const fh = await open(path, 'r')
  try {
    const pieces: PlacedLines[] = [] // oldest first
    let held: Buffer[] = [] // a line's end whose beginning is not read yet
    let at = before // read back to here
    let begin = before // whole lines from here
    let ended = false // past the line `before` may be in the middle of
    let found = 0
    let want = messages
    for (;;) {
      const from = Math.max(0, at - CHUNK)
      let chunk = await bytesAt(fh, from, at)
      at = from
      if (!ended) {
        const end = chunk.lastIndexOf(NEWLINE) + 1
        ended = end > 0
        chunk = chunk.subarray(0, end)
      }
      const first = at > 0 ? chunk.indexOf(NEWLINE) + 1 : 0
      if (at > 0 && !first) {
        if (chunk.length) held.unshift(chunk)
      } else {
        const whole = Buffer.concat([chunk.subarray(first), ...held])
        held = first ? [chunk.subarray(0, first)] : []
        begin = at + first
        const piece = { lines: whole.toString('utf8').split('\n'), starts: lineStarts(whole, 0, begin) }
        // What follows its last line break is no line: the next piece begins there.
        piece.lines.pop()
        piece.starts.pop()
        pieces.unshift(piece)
        found += likelyMessages(piece.lines)
      }
      const start = at === 0
      const spent = before - at
      const enough = start || spent >= (begin < before ? PAGE_BYTES : LINE_BYTES)
      if (!enough && found < want) continue
      // No whole line in all that: the next page goes on from inside it.
      if (begin >= before) return { conversation: [], places: [], before: at > 0 ? at : null }
      const calls = new Map<string, ToolTurn>()
      const lines = {
        lines: pieces.flatMap(p => p.lines),
        starts: pieces.flatMap(p => p.starts),
      }
      const { turns, places } = placedTurns(lines, onceKey, { ...opts, calls })
      const cut = pageStart(turns, messages)
      if (cut < 0 && !enough) {
        want = found + messages // fewer than they looked: further back
        continue
      }
      const i = cut < 0 ? 0 : lineStart(places, cut)
      const next = i > 0 ? (places[i]?.pos ?? begin) : begin
      const page = turns.slice(i)
      const open = new Map([...calls].filter(([, call]) => !call.done && page.includes(call)))
      if (open.size) await settle(fh, before, open, calls, opts)
      return { conversation: fitThread(page), places: places.slice(i), before: next > 0 ? next : null }
    }
  } finally {
    await fh.close()
  }
}

/**
 * Gives the calls in `open`, the page's without a result in it, the results that came after it: they
 * are in the lines that follow, near the call (calls made together, a question's answer).
 */
async function settle(
  fh: File,
  from: number,
  open: ReadonlyMap<string, ToolTurn>,
  calls: Map<string, ToolTurn>,
  opts: ConversationOptions,
): Promise<void> {
  let held: Buffer[] = []
  for (let at = from; at < from + RESULT_BYTES; at += CHUNK) {
    const chunk = await bytesAt(fh, at, at + CHUNK)
    const end = chunk.lastIndexOf(NEWLINE) + 1
    if (end) {
      const lines = Buffer.concat([...held, chunk.subarray(0, end)])
        .toString('utf8')
        .split('\n')
      held = []
      const ids = [...open.keys()]
      const results = lines.filter(l => l.includes('"tool_result"') && ids.some(id => l.includes(id)))
      if (results.length) parseConversation(results, Number.POSITIVE_INFINITY, { ...opts, calls })
      if ([...open.values()].every(call => call.done)) return
    }
    held.push(chunk.subarray(end))
    if (chunk.length < CHUNK) return
  }
}

// Claude Code's session files and the session log (#1108, #1115): the importer (the lines of a
// session file in, the events the model saw out) and the renderer (events in, the lines of a new
// session file out). Pure: the caller reads and writes the files.
//
// How the importer's rules were checked, to do again for a new Claude Code version: a session file
// also records each API request it made ('api-request' lines, without agentId for the main thread,
// querySource repl_main_thread or sdk; a request's messages are the first `keep` hashes of its
// `base` request's list, rebuilt the same way, then its `tail`, each hash an 'api-request-blob'
// line). For each session file, take the last such request whose blobs are all in the file, import
// the lines before the first assistant record after it (its response), and compare the model view
// of the events with the request's messages: the tool_use ids in order, the tool_result ids in
// order, the assistant texts, the number of images, and the user texts (each text of a user message
// is an event's text, wraps one, lies inside one, or is a <system-reminder> of an attachment the
// importer leaves out; each event's text is in a user message, a tool_result (a task notification
// absorbed mid turn) or a system message). System messages, harness context Claude Code joins into
// one text without the reminder tags, are not compared otherwise. Read the files one at a time,
// line by line. On 2026-12-04, the 60 most recent files of one machine (every one with records of
// Claude Code 2.1.330, some of older versions back to 2.1.283): 47 compared (1156 tool calls, 25
// with a compaction), all 47 the same; 12 had no request with all its blobs in the file; 1 (549 MB)
// was not compared.
import { atLeast } from './node-plan.ts'
import {
  blobName,
  type Call,
  ChangedWhileReadError,
  type EventBody,
  type EventOf,
  eventId,
  type ImportResult,
  isSessionEvent,
  leave,
  modelView,
  type Origin,
  oneLine,
  type Part,
  RewoundError,
  type SessionEvent,
} from './session-log.ts'

export const CLAUDE = 'claude'
/** The extra key every rendered record carries: the log, the events it holds, and the tool ids it rewrote (clean to original). */
export const LOG_KEY = 'boardLog'
/** The type of the first line of a rendered file, which names the log. */
export const LOG_LINE = 'board-session-log'

type Rec = Record<string, unknown>
const CHAIN_TYPES = new Set(['user', 'assistant', 'attachment', 'system'])
const rec = (v: unknown): Rec | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** A record's kind as `left` counts it: its type, with the subtype or attachment type. */
const kindOf = (r: Rec): string => {
  const att = rec(r.attachment)
  return [str(r.type) || 'untyped', str(r.subtype) || str(att?.type)].filter(Boolean).join(':')
}

/**
 * What a rendered record holds of each of its events besides the content the record itself
 * carries: the event without its parts, text and calls (its id, origin, kind and the like). When
 * the record could not print the parts or calls as they were (an image Claude does not take, a
 * call input that is not an object), the head keeps them too, and an import takes them from it.
 */
export type EventHead = SessionEvent extends infer E
  ? E extends SessionEvent
    ? Omit<E, 'parts' | 'text' | 'calls' | 'before'>
    : never
  : never
/** Our mark on a rendered record: the log, the heads of the events it holds, and the tool ids it rewrote (clean to original). */
export interface LogMark {
  log: string
  events: EventHead[]
  ids?: Record<string, string>
}
const markOf = (r: Rec): { events: Rec[]; ids: Record<string, string> } | null => {
  const m = rec(r[LOG_KEY])
  if (!m || !Array.isArray(m.events)) return null
  // No events: a record of results the render made up for calls that had none.
  const events = list(m.events)
    .map(rec)
    .filter((e): e is Rec => !!e && typeof e.id === 'string' && !!e.id)
  const ids: Record<string, string> = {}
  for (const [k, v] of Object.entries(rec(m.ids) ?? {})) if (typeof v === 'string') ids[k] = v
  return { events, ids }
}

// A line that starts with a type of no chain record (api-request-blob, the largest, and the like) is
// skipped unread: the records of the chain start with their parentUuid or their type.
const NOT_CHAIN = /^\{"type":"(?!(?:user|assistant|attachment|system)")/

/**
 * A line as a record that can be on the chain, or null; a line that is not a JSON object is
 * counted. toolUseResult (a copy of a tool's result for the terminal) is let go at once.
 */
function recordOf(line: string, left: Record<string, number>): Rec | null {
  if (!line.trim() || NOT_CHAIN.test(line)) return null
  let r: Rec | null = null
  try {
    r = rec(JSON.parse(line))
  } catch {}
  if (!r) {
    leave(left, 'unreadable line')
    return null
  }
  // A record of the chain has a parentUuid (null on the first); the lines without one (titles,
  // modes, queue operations, file history) say nothing the model saw.
  if (!('parentUuid' in r) && !CHAIN_TYPES.has(str(r.type))) return null
  delete r.toolUseResult
  return r
}

/** A record that can be on the chain: its uuid, its parent, whether it is a helper's, its line, and itself when it gives no event (slim). */
interface Place {
  uuid: string
  parent: string
  side: boolean
  line: number
  slim: Rec | null
}

/** A request of the main thread or a helper as the file records it: `keep` messages of `base`, then `tail`, by hash. */
interface Request {
  base: string
  keep: number
  tail: string[]
  line: number
  main: boolean
}
const REQUEST = '{"type":"api-request",'
const REQUEST_BLOB = '{"type":"api-request-blob",'

/** Note the request a line records, if it is one. */
function noteRequest(line: string, at: number, requests: Map<string, Request>): void {
  if (!line.startsWith(REQUEST)) return
  let r: Rec | null = null
  try {
    r = rec(JSON.parse(line))
  } catch {}
  if (!r) return
  requests.set(str(r.id), {
    base: str(r.base),
    keep: Number(r.keep) || 0,
    tail: list(r.tail).map(str),
    line: at,
    main: !r.agentId && /^(repl_main_thread|sdk)/.test(str(r.querySource)),
  })
}

/** The hashes of a request's messages, in order; null when a request it is built on is not in the file. */
function hashesOf(request: Request, requests: ReadonlyMap<string, Request>): string[] | null {
  const out: string[][] = []
  let limit = Number.POSITIVE_INFINITY
  for (let q = request; ; ) {
    const keep = q.base ? q.keep : 0
    if (Number.isFinite(limit) && keep + q.tail.length < limit) return null
    if (limit > keep) out.unshift(q.tail.slice(0, limit - keep))
    limit = Math.min(limit, keep)
    if (!limit) return out.flat()
    const base = requests.get(q.base)
    if (!base || base.line >= q.line) return null
    q = base
  }
}

/** The first Claude Code that shows its model messages ahead of a compaction's summary (none of 38 sessions of an older one, 79 of 87 since). */
const KEEPS_BEFORE = '2.1.337'
/** The start of the reminder ahead of those messages. Another reminder (project rules, a memory) may quote its words further on. */
const KEPT_REMINDER = /^<system-reminder>\s*This conversation was compacted\./

/**
 * What Claude Code showed its model ahead of a compaction's summary (#1502): a reminder that says so, the
 * user's messages and the closing replies, a few calls, long ones cut and gaps marked. Which ones it takes the
 * boundary does not say, and nothing else in the file does, but the first request after the summary holds them
 * as they were sent, and every later one the same. The messages of that request from the reminder to the summary, as
 * the lines of a session of their own; none when it has no such reminder; null when the file does not have
 * the request (none was made yet) or a message of it up to the summary.
 */
function keptBefore(
  summary: string,
  line: number,
  index: { requests: ReadonlyMap<string, Request>; read: number },
  again: () => Iterable<string>,
): string[] | null {
  const request = [...index.requests.values()].find(r => r.main && r.line > line)
  const hashes = request && hashesOf(request, index.requests)
  if (!hashes) return null
  const want = new Set(hashes)
  const messages = new Map<string, Rec | null>()
  let n = 0
  for (const l of again()) {
    if (n++ >= index.read || messages.size === want.size) break
    const hash = l.startsWith(REQUEST_BLOB) && /"hash":"([^"]+)"/.exec(l.slice(0, 400))?.[1]
    if (!hash || !want.has(hash) || messages.has(hash)) continue
    try {
      messages.set(hash, rec(rec(JSON.parse(l))?.message))
    } catch {}
  }
  const out: string[] = []
  let on = false
  for (const hash of hashes) {
    const m = messages.get(hash)
    if (!m) return null
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : list(m.content)
    const texts = blocks.map(b => (rec(b)?.type === 'text' ? str(rec(b)?.text) : ''))
    const end = texts.indexOf(summary)
    const from: number = on ? 0 : texts.findIndex(x => KEPT_REMINDER.test(x))
    const kept = from < 0 ? [] : blocks.slice(from, end < 0 ? undefined : end)
    on ||= kept.length > 0
    if (kept.length) {
      const parentUuid = out.length ? String(out.length - 1) : null
      const message = { role: m.role, content: kept }
      out.push(JSON.stringify({ type: m.role, uuid: String(out.length), parentUuid, message }))
    }
    if (end >= 0) return out
  }
  return null
}

/**
 * The first read: the place of every record that can be on the chain, with the record itself slim
 * when it gives no event (its line is not parsed again), and in `whole` the records that give
 * events when the lines cannot be read again. Counted: lines that are not a JSON object, and a
 * helper's records after the first record of `after` (older Claude Code wrote them here; they are
 * never on the main chain). `requests`: the API requests the file records, by id, in its order.
 * `read`: how many lines there were.
 */
function indexLines(
  lines: Iterable<string>,
  after: string | null,
  whole: Map<number, Rec> | null,
  left: Record<string, number>,
): { places: Place[]; requests: Map<string, Request>; read: number; helpers: number } {
  const places: Place[] = []
  const requests = new Map<string, Request>()
  let read = 0
  let helpers = 0
  let past = !after
  for (const line of lines) {
    const r = recordOf(line, left)
    if (r) {
      if (past && r.isSidechain === true) helpers++
      if (after && r.uuid === after) past = true
      const gives = carries(r)
      const parent = str(r.parentUuid) || str(r.logicalParentUuid)
      places.push({ uuid: str(r.uuid), parent, side: r.isSidechain === true, line: read, slim: gives ? null : slim(r) })
      if (gives) whole?.set(read, r)
    } else noteRequest(line, read, requests)
    read++
  }
  return { places, requests, read, helpers }
}

/**
 * The records of the chain, in its order: from `whole` when the lines were read once. Else the
 * lines are read again, as many as the first read found (a file that grew since is read as it
 * was), and only those of records that give events are parsed; a record the file holds before the
 * one it follows on the chain waits for it. A record not where the first read found it (the
 * file was rewritten or cut, or `again` gave an iterator already read) throws ChangedWhileReadError.
 */
function* chainRecords(
  chain: readonly Place[],
  again: (() => Iterable<string>) | null,
  whole: ReadonlyMap<number, Rec>,
  read: number,
): Generator<Rec> {
  if (!again) {
    for (const p of chain) yield p.slim ?? (whole.get(p.line) as Rec)
    return
  }
  const place = (i: number): Place => chain[i] as Place
  // The chain indexes of the records to parse, in the order of their lines.
  const order = chain.flatMap((p, i) => (p.slim ? [] : [i])).sort((a, b) => place(a).line - place(b).line)
  const parsed = new Map<number, Rec>()
  let next = 0
  // The chain's next record, once it is at hand.
  const take = (): Rec | undefined => {
    const r = chain[next]?.slim ?? parsed.get(next)
    if (r) {
      parsed.delete(next)
      next++
    }
    return r
  }
  for (let r = take(); r; r = take()) yield r
  let k = 0
  let n = 0
  for (const line of again()) {
    if (next >= chain.length || n >= read) break
    const i = order[k]
    if (i !== undefined && place(i).line === n) {
      k++
      const r = recordOf(line, {})
      if (!r || r.uuid !== place(i).uuid) throw new ChangedWhileReadError(place(i).uuid)
      parsed.set(i, r)
      for (let w = take(); w; w = take()) yield w
    }
    n++
  }
  if (next < chain.length) throw new ChangedWhileReadError(place(next).uuid)
}

/** Whether a record can give an event, so the importer reads more of it than its place and kind. */
const carries = (r: Rec): boolean => {
  if (r.isSidechain === true) return false
  if (r.type === 'user' || r.type === 'assistant') return r.isVirtual !== true
  if (r.type === 'system') return r.subtype === 'local_command' || r.subtype === 'compact_boundary'
  const att = rec(r.attachment)
  return att?.type === 'queued_command' || att?.type === 'file' || (att?.type === 'poll_events' && !att.deliveredVia)
}

// Of a record that gives no event, what the importer reads: its place on the chain and its kind.
// The rest (a virtual call's input and result, an attachment's text) is let go at once: a session
// file reaches hundreds of megabytes, most of it such records.
const PLACE = ['type', 'subtype', 'uuid', 'parentUuid', 'logicalParentUuid', 'isSidechain', 'isVirtual', 'timestamp']
const slim = (r: Rec): Rec => {
  const out: Rec = {}
  for (const k of [...PLACE, LOG_KEY]) if (k in r) out[k] = r[k]
  const att = rec(r.attachment)
  if (att) out.attachment = { type: att.type, deliveredVia: att.deliveredVia }
  return out
}

/**
 * The main chain the model saw, oldest first: from the last record that is not a helper's, back by
 * parentUuid, and past a compaction (a boundary has no parent) by its logicalParentUuid.
 */
function mainChain(places: readonly Place[], left: Record<string, number>): Place[] {
  const byUuid = new Map<string, Place>()
  let leaf: Place | undefined
  for (const p of places) {
    if (!p.uuid) continue
    byUuid.set(p.uuid, p)
    if (!p.side) leaf = p
  }
  const chain: Place[] = []
  const seen = new Set<string>()
  for (let cur = leaf; cur && !seen.has(cur.uuid); ) {
    seen.add(cur.uuid)
    chain.push(cur)
    if (!cur.parent) break
    cur = byUuid.get(cur.parent)
    if (!cur) leave(left, 'missing parent')
  }
  return chain.reverse()
}

/**
 * The parts of a content array's text and image blocks; images go to `blobs`, any other block is counted. A
 * document (a PDF) and a tool a search loaded leave a line in their place (#1174): such a result often holds
 * nothing else, and the target's model would take it for an empty one.
 */
function partsOf(
  blocks: readonly unknown[],
  blobs: Map<string, Uint8Array>,
  left: Record<string, number>,
  where: string,
): Part[] {
  const parts: Part[] = []
  for (const raw of blocks) {
    const b = rec(raw)
    if (b?.type === 'text') parts.push({ type: 'text', text: str(b.text) })
    else if (b?.type === 'image') {
      const src = rec(b.source)
      if (src?.type === 'base64' && str(src.data)) {
        const bytes = Uint8Array.from(Buffer.from(str(src.data), 'base64'))
        const blob = blobName(bytes)
        blobs.set(blob, bytes)
        parts.push({ type: 'image', mime: str(src.media_type) || 'application/octet-stream', blob })
      } else leave(left, `${where}:image:${str(src?.type) || 'unknown'}`)
    } else {
      leave(left, `${where}:${str(b?.type) || typeof raw}`)
      const name = oneLine(str(b?.title)) || oneLine(str(rec(b?.source)?.media_type)) || 'no name'
      if (b?.type === 'document') parts.push({ type: 'text', text: `[Document not carried over: ${name}]` })
      else if (b?.type === 'tool_reference')
        parts.push({ type: 'text', text: `[Tool definition not carried over: ${oneLine(str(b.tool_name))}]` })
    }
  }
  return parts
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : list(content)
        .map(b => (rec(b)?.type === 'text' ? str(rec(b)?.text) : ''))
        .filter(Boolean)
        .join('\n')

const EPOCH = '1970-01-01T00:00:00.000Z'

/** The lines of a session file: its text, its lines, or a function that gives either anew on each call (importClaude says which is read how). */
export type ClaudeLines = string | Iterable<string> | (() => string | Iterable<string>)
/** A text as its lines; lines as they are. */
const asLines = (v: string | Iterable<string>): Iterable<string> => (typeof v === 'string' ? v.split('\n') : v)

/** Options of importClaude. */
export interface ClaudeImport {
  /** The native session: the file's name without .jsonl. */
  session: string
  /** The watermark: the uuid of the last record an earlier import read or a render wrote. */
  after?: string | null
  /**
   * The id of a summary before the watermark that an earlier import gave without `before`: still the last one,
   * it is looked at again, and given in `mended` when the file holds that now, or counted as the first time.
   */
  bare?: string | null
}

/**
 * The events of a Claude Code session file after the watermark, as the model saw them.
 *
 * - The main chain only (mainChain); helpers' transcripts are their own files and are not carried.
 * - A compaction: the history before the boundary stays in the log as it was; the isCompactSummary
 *   record becomes a summary event whose upTo is the last event before the records Claude Code
 *   kept verbatim (compactMetadata.preservedMessages, or preservedSegment.headUuid). The last one also
 *   holds, in `before`, what the model was shown ahead of it (keptBefore), or `kept_before_summary`
 *   is counted when the file cannot say.
 * - isVirtual records are skipped: Code Mode writes a script's inner calls as virtual pairs for
 *   the transcript view, and they never go to the model.
 * - Assistant records of one message.id are one assistant event (its text and parallel calls), at
 *   the place of its first record; thinking is dropped.
 * - A user record gives a tool_result event per tool_result block, then a user event of its text
 *   and images; isMeta user records (a skill's body, a peer's message) are note events.
 * - Attachments are harness context the target's harness gives again, dropped and counted, except
 *   queued_command (a message sent while the agent worked: a user event, a note when it was not
 *   the owner's), file (a file named with @ or read again after a compaction, sent to the model as
 *   user text: a note of that text, or for an image a user event with a line that says what it is)
 *   and a poll_events of the harness' own Poll call (Code Mode: an assistant event with the call
 *   poll_<the uuid of the first record of the message it follows> and its result). A poll_events
 *   delivered through the model's own Poll call repeats that call's result.
 * - Records a render wrote (LOG_KEY) give back the events they print, ids and all (a store holds
 *   each id once), and a tool id they rewrote is mapped back in the results Claude Code added.
 * - system:local_command records (a slash command and its output) are notes: Claude Code sends them.
 *
 * `blobs`: the images the returned events name, and only those. An image before the watermark is
 * in the log already, with the events that name it; one no returned event holds (in a queued
 * message that becomes a note, counted in `left`, or in a rendered record that cannot be read
 * back) is not kept either.
 *
 * `upTo`: the last record of the chain, the watermark for the next import. Throws RewoundError
 * when `after` is no longer on the chain. Every record of the chain after the watermark that
 * gives no event, and every block left out of one that does, is counted in `left` by kind.
 *
 * The source: a function is called twice (each time it gives the text or its lines), a string or
 * an array is read twice, and once more for a compaction after the watermark (keptBefore). The first read
 * keeps an index of the records that can be on the chain (where each is, and a record that gives
 * no event slim); the second parses only the lines of the chain's records that give events, as
 * many lines as the first read found. So a session file is never held whole, only the index, the
 * events and their blobs. A file that only grew between the reads is read as it was at the first.
 * A second read that does not give the lines of the first (the file was rewritten or cut, or the
 * function did not return a fresh iterable) throws ChangedWhileReadError; a file gone between the
 * reads is the reader's own error. Any other iterable (a generator) can be read once: the records
 * that give events are held until the import ends.
 */
export function importClaude(lines: ClaudeLines, { session, after = null, bare = null }: ClaudeImport): ImportResult {
  const left: Record<string, number> = {}
  const blobs = new Map<string, Uint8Array>()
  const source = typeof lines === 'function' ? lines : asLines(lines)
  const again = typeof source === 'function' ? () => asLines(source()) : Array.isArray(source) ? () => source : null
  const whole = new Map<number, Rec>()
  const index = indexLines(again ? again() : (source as Iterable<string>), after, again ? null : whole, left)
  const chain = mainChain(index.places, left)
  index.places.length = 0 // the records off the chain go
  const start = after ? chain.findIndex(p => p.uuid === after) + 1 : 0
  if (after && start === 0) throw new RewoundError(after)
  if (index.helpers) leave(left, 'sidechain', index.helpers)
  // Every record is turned into events (so a summary's upTo can name an event before the watermark);
  // only those after it are returned, and only their records are counted in `left`.
  const counted: Record<string, number> = {}
  const events: SessionEvent[] = []
  const fresh = new Set<SessionEvent>()
  // The bytes of a returned event's images, from the record that holds them: the result holds no others.
  const keepImages = (e: SessionEvent, found: ReadonlyMap<string, Uint8Array>): void => {
    if (e.kind !== 'user' && e.kind !== 'tool_result') return
    for (const p of e.parts) {
      if (p.type !== 'image') continue
      const bytes = found.get(p.blob)
      if (bytes) blobs.set(p.blob, bytes)
    }
  }
  // The chain index of the record each event came from, and the summaries whose upTo is named once
  // it is known which events are kept (a thinking-only message is not).
  const where = new Map<SessionEvent, number>()
  const summaries: { summary: EventOf<'summary'>; until: number; version: string }[] = []
  const assistants = new Map<string, EventOf<'assistant'>>()
  const firstOfMessage = new Map<string, string>()
  const ids: Record<string, string> = {}
  let boundary: Rec | null = null
  let boundaryAt = -1
  // The last assistant record of the chain before the one read now: the message a harness Poll follows.
  let lastAssistant: { message: string; uuid: string } | null = null
  let at = EPOCH

  // One record of the chain: its events, or what it leaves out counted.
  const step = (r: Rec, i: number): void => {
    const isNew = i >= start
    const count = (kind: string, n = 1) => isNew && leave(counted, kind, n)
    const uuid = str(r.uuid)
    if (Number.isFinite(Date.parse(str(r.timestamp)))) at = str(r.timestamp)
    const origin: Origin = { provider: CLAUDE, session, ref: uuid }
    // The images this record holds: those of its returned events go into the result with them.
    const found = new Map<string, Uint8Array>()
    let n = 0
    const add = (e: EventBody): SessionEvent => {
      const ev = { id: eventId(origin, n++), at, origin, ...e } as SessionEvent
      events.push(ev)
      if (isNew) {
        fresh.add(ev)
        keepImages(ev, found)
      }
      where.set(ev, i)
      return ev
    }
    // A record a render wrote: its events come back as they were in the log, ids and all.
    const mark = markOf(r)
    if (mark) {
      Object.assign(ids, mark.ids)
      const back = unrender(r, mark.events, ids, found)
      for (const ev of back) {
        events.push(ev)
        if (isNew) {
          fresh.add(ev)
          keepImages(ev, found)
        }
        where.set(ev, i)
        if (ev.kind === 'assistant') {
          const msgId = str(rec(r.message)?.id) || uuid
          firstOfMessage.set(msgId, uuid)
          assistants.set(msgId, ev)
        }
      }
      if (back.length < mark.events.length) count('rendered record unreadable', mark.events.length - back.length)
      return
    }
    const type = str(r.type)
    const message = rec(r.message)
    if ((type === 'user' || type === 'assistant') && r.isVirtual === true) {
      count('virtual')
      return
    }
    if (type === 'assistant') {
      if (r.isApiErrorMessage === true) {
        count('assistant:api error')
        return
      }
      const msgId = str(message?.id) || uuid
      let ev = assistants.get(msgId)
      const text: string[] = []
      const calls: Call[] = []
      for (const raw of list(message?.content)) {
        const b = rec(raw)
        if (b?.type === 'text' && str(b.text)) text.push(str(b.text))
        else if (b?.type === 'tool_use') {
          // An event's call always has an input (a line without one would not read back as an event).
          if (b.input === undefined) count('assistant:tool_use without an input')
          calls.push({ id: str(b.id), name: str(b.name), input: b.input === undefined ? {} : b.input })
        } else if (b?.type === 'thinking' || b?.type === 'redacted_thinking') count('thinking')
        else if (b?.type !== 'text') count(`assistant:${str(b?.type) || typeof raw}`)
      }
      if (!ev) {
        firstOfMessage.set(msgId, uuid)
        const model = str(message?.model)
        ev = add({ kind: 'assistant', ...(model && { model }), text: '', calls: [] }) as EventOf<'assistant'>
        assistants.set(msgId, ev)
      } else if (isNew && !fresh.has(ev)) count('assistant:joined to an event before the watermark')
      if (text.length) ev.text = ev.text ? `${ev.text}\n\n${text.join('\n\n')}` : text.join('\n\n')
      ev.calls.push(...calls)
      return
    }
    if (type === 'user') {
      const content = message?.content
      if (r.isCompactSummary === true) {
        const summary = add({ kind: 'summary', text: textOf(content) }) as EventOf<'summary'>
        if (boundary)
          summaries.push({
            summary,
            until: summaryUntil(boundary, boundaryAt, chain, i),
            version: str(boundary.version),
          })
        boundary = null
        return
      }
      if (r.isMeta === true) {
        const source = str(rec(r.origin)?.kind) || (r.sourceToolUseID ? 'skill' : 'meta')
        const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : list(content)
        const parts = partsOf(blocks, new Map(), isNew ? counted : {}, 'meta')
        const images = parts.filter(p => p.type === 'image').length
        if (images) count('meta:image', images)
        const text = parts.flatMap(p => (p.type === 'text' ? [p.text] : [])).join('\n')
        if (text) add({ kind: 'note', text, source })
        else count('user:empty meta')
        return
      }
      if (typeof content === 'string') {
        add({ kind: 'user', parts: [{ type: 'text', text: content }] })
        return
      }
      const rest: unknown[] = []
      for (const raw of list(content)) {
        const b = rec(raw)
        if (b?.type !== 'tool_result') {
          rest.push(raw)
          continue
        }
        const c = b.content
        const parts =
          typeof c === 'string'
            ? [{ type: 'text' as const, text: c }]
            : partsOf(list(c), found, isNew ? counted : {}, 'tool_result')
        const call = str(b.tool_use_id)
        add({ kind: 'tool_result', call: ids[call] ?? call, parts, ...(b.is_error === true && { error: true }) })
      }
      if (rest.length) {
        const parts = partsOf(rest, found, isNew ? counted : {}, 'user')
        if (parts.length) add({ kind: 'user', parts })
      }
      return
    }
    if (type === 'attachment') {
      const a = rec(r.attachment)
      const kind = str(a?.type)
      if (kind === 'queued_command') {
        const prompt = a?.prompt
        const parts =
          typeof prompt === 'string'
            ? [{ type: 'text' as const, text: prompt }]
            : partsOf(list(prompt), found, isNew ? counted : {}, 'queued_command')
        const from = str(rec(a?.origin)?.kind)
        if (!parts.length) count('attachment:queued_command:empty')
        else if (a?.isMeta === true || str(a?.commandMode) !== 'prompt' || (from && from !== 'human')) {
          const images = parts.filter(p => p.type === 'image').length
          if (images) count('queued_command:image', images)
          // Of the parts, not the prompt: what a document left is a line there.
          const text = textOf(parts)
          if (text) add({ kind: 'note', text, source: `queued:${from || str(a?.commandMode)}` })
          else count('attachment:queued_command:empty')
        } else add({ kind: 'user', parts })
        return
      }
      // A file the user named with @, or one Claude Code read again after a compaction: the model got
      // its content as user text (`rendered`), and the target's harness does not give it again.
      if (kind === 'file') {
        const text = list(r.rendered)
          .map(x => str(rec(x)?.content))
          .filter(Boolean)
          .join('\n')
        const content = rec(a?.content)
        const image = rec(content?.file)
        if (text) add({ kind: 'note', text, source: 'file' })
        // An image has no text: the model got it as an image of a user message, which is not the user's own.
        else if (content?.type === 'image' && str(image?.base64)) {
          const source = { type: 'base64', media_type: image?.type, data: image?.base64 }
          // A path is cut later than a name: its end is the file.
          const path = oneLine(str(a?.displayPath) || str(a?.filename), 300)
          const label = `[The image file ${path}, as Claude Code showed it]`
          add({
            kind: 'user',
            parts: partsOf(
              [
                { type: 'text', text: label },
                { type: 'image', source },
              ],
              found,
              {},
              kind,
            ),
          })
        } else count('attachment:file:not rendered')
        return
      }
      if (kind === 'poll_events' && !a?.deliveredVia) {
        const anchor = pollAnchor(lastAssistant, firstOfMessage, assistants)
        if (anchor === null) {
          count('attachment:poll_events:no assistant before it')
          return
        }
        // The message it follows called Poll itself: the events went into that call's result.
        if (anchor === false) {
          count('attachment:poll_events:model Poll')
          return
        }
        const call = `poll_${anchor}`
        add({ kind: 'assistant', text: '', calls: [{ id: call, name: 'Poll', input: {} }] })
        const envelopes = list(a?.envelopes).map(e => (typeof e === 'string' ? e : JSON.stringify(e)))
        // media: per envelope, the images (and documents) it delivered.
        const media = partsOf(list(a?.media).flatMap(list), found, isNew ? counted : {}, 'poll_events')
        add({ kind: 'tool_result', call, parts: [{ type: 'text', text: envelopes.join('\n') }, ...media] })
        return
      }
      count(
        kind === 'poll_events' ? `attachment:poll_events:${str(a?.deliveredVia)}` : `attachment:${kind || 'untyped'}`,
      )
      return
    }
    if (type === 'system' && r.subtype === 'local_command' && str(r.content)) {
      add({ kind: 'note', text: str(r.content), source: 'command' })
      return
    }
    if (type === 'system' && r.subtype === 'compact_boundary') {
      boundary = r
      boundaryAt = i
    }
    count(kindOf(r))
  }
  let i = 0
  for (const r of chainRecords(chain, again, whole, index.read)) {
    const from = events.length
    const message = str(rec(r.message)?.id) || str(r.uuid)
    step(r, i)
    if (i < start) {
      for (const e of events.slice(from)) if (e.id !== bare) shed(e)
      // The message an assistant record before the watermark went on.
      const joined = r.type === 'assistant' && assistants.get(message)
      if (joined) shed(joined)
    }
    if (r.type === 'assistant' && r.isVirtual !== true && r.isApiErrorMessage !== true)
      lastAssistant = { message, uuid: str(r.uuid) }
    i++
  }

  // An assistant record holding nothing but thinking gives no event.
  const kept = (e: SessionEvent): boolean => !(e.kind === 'assistant' && !e.text && !e.calls.length)
  // A summary covers up to the last kept event before the records its compaction kept verbatim.
  for (const { summary, until } of summaries) {
    const last = events.findLast(e => (where.get(e) ?? until) < until && kept(e))
    if (last) summary.upTo = last.id
  }
  // What the model was shown ahead of the last one, the only summary of the view.
  const latest = summaries.at(-1)
  let mended: SessionEvent | undefined
  if (latest && (fresh.has(latest.summary) || latest.summary.id === bare)) {
    const { summary, version } = latest
    const line = chain[where.get(summary) as number]?.line as number
    const before = again && keptBefore(summary.text, line, index, again)
    if (before?.length) {
      const got = importClaude(before, { session })
      const { at, origin } = summary
      summary.before = got.events.map((e, k) => ({ ...e, id: eventId(origin, k + 1), at, origin }))
      for (const [sha, bytes] of got.blobs) blobs.set(sha, bytes)
      for (const [k, v] of Object.entries(got.left)) leave(counted, k, v)
      if (!fresh.has(summary)) mended = summary
    } else if (!before && atLeast(version, KEEPS_BEFORE)) leave(counted, 'kept_before_summary')
  }
  const out = events.filter(e => fresh.has(e) && kept(e))
  const empty = [...fresh].filter(e => !kept(e)).length
  if (empty) leave(counted, 'assistant:thinking only', empty)
  for (const [k, v] of Object.entries(counted)) leave(left, k, v)
  const upTo = str(chain[chain.length - 1]?.uuid) || after || null
  return { events: out, blobs, upTo, left, ...(mended && { mended }) }
}

/**
 * An event before the watermark once its record is read: never returned, it is kept only for what
 * the records after it and the summaries read (its id and kind, an assistant's text, the ids and
 * names of its calls). Its parts, its other text and its calls' inputs go.
 */
function shed(e: SessionEvent): void {
  if (e.kind === 'assistant') e.calls = e.calls.map(c => ({ id: c.id, name: c.name, input: null }))
  else if (e.kind === 'user' || e.kind === 'tool_result') e.parts = []
  else e.text = ''
}

/** The chain index of the first record a compaction kept verbatim, or of its boundary (at `at`) when it kept none. */
function summaryUntil(boundary: Rec, at: number, chain: readonly Place[], here: number): number {
  const meta = rec(boundary.compactMetadata)
  const kept = list(rec(meta?.preservedMessages)?.uuids).filter((u): u is string => typeof u === 'string')
  const head = kept[0] ?? str(rec(meta?.preservedSegment)?.headUuid)
  const first = head ? chain.findIndex(p => p.uuid === head) : -1
  return first >= 0 && first < here ? first : at
}

/**
 * The uuid of the first record of the assistant message a harness Poll follows (`last`: the
 * record of it nearest before the Poll that the model saw), false when that message called Poll
 * itself, null when there is none.
 */
function pollAnchor(
  last: { message: string; uuid: string } | null,
  firstOfMessage: ReadonlyMap<string, string>,
  assistants: ReadonlyMap<string, EventOf<'assistant'>>,
): string | false | null {
  if (!last) return null
  if (assistants.get(last.message)?.calls.some(c => c.name === 'Poll' && !c.id.startsWith('poll_'))) return false
  return firstOfMessage.get(last.message) ?? last.uuid
}

/** The events a rendered record holds, from the heads in its mark and the content of the record. */
const pick = (r: Rec, key: string): Rec => (key in r ? { [key]: r[key] } : {})

function unrender(
  r: Rec,
  heads: readonly Rec[],
  ids: Readonly<Record<string, string>>,
  blobs: Map<string, Uint8Array>,
): SessionEvent[] {
  const content = rec(r.message)?.content
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : list(content)
  const results = blocks.map(rec).filter(b => b?.type === 'tool_result')
  const none: Record<string, number> = {}
  const out: SessionEvent[] = []
  heads.forEach((head, k) => {
    let body: Rec = {}
    if (head.kind === 'assistant') {
      const text = blocks.map(rec).filter(b => b?.type === 'text')
      const calls = blocks.map(rec).filter(b => b?.type === 'tool_use')
      body = {
        text: text.map(b => str(b?.text)).join('\n\n'),
        calls: calls.map(b => ({ id: ids[str(b?.id)] ?? str(b?.id), name: str(b?.name), input: b?.input })),
      }
    } else if (head.kind === 'tool_result') {
      const b = results[k]
      const c = b?.content
      body = {
        parts: !b
          ? partsOf(blocks.slice(1), blobs, none, 'rendered') // a result whose call is not in the file: text after our label
          : typeof c === 'string'
            ? [{ type: 'text', text: c }]
            : partsOf(list(c), blobs, none, 'rendered'),
      }
    } else if (head.kind === 'user') body = { parts: partsOf(blocks, blobs, none, 'rendered') }
    else body = { text: head.kind === 'note' ? unwrapNote(textOf(content), head) : textOf(content) }
    // Content the record could not print as it was is in the mark itself.
    const ev: unknown = { ...head, ...body, ...pick(head, 'parts'), ...pick(head, 'calls') }
    if (isSessionEvent(ev)) out.push(ev)
  })
  return out
}

// ---------------------------------------------------------------------------------------- render

const ID_OK = /^[a-zA-Z0-9_-]{1,64}$/
/** The image types the API takes. */
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
/** The key a call input that is not an object is written under. */
export const INPUT_KEY = 'input'
const sha = (s: string): string => blobName(new TextEncoder().encode(s))

/**
 * A tool id as Claude accepts it: as it is when it is 1 to 64 of [a-zA-Z0-9_-], or else its other
 * characters as `_`, cut to 40, and 16 hex digits of its sha256, so two ids never become one.
 */
export const claudeToolId = (id: string): string =>
  ID_OK.test(id) ? id : `${id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_${sha(id).slice(0, 16)}`

/**
 * The text a rendered note shows Claude. A note from another provider's harness would read as if
 * the user had typed it, so it goes inside a reminder that says where it came from; a note from
 * Claude Code keeps its text as it was.
 */
const noteWrap = (provider: string, source: string): [string, string] => [
  `<system-reminder>\nA note from the harness of the agent this session ran in before (${provider}, source: ${source}). The user did not write it.\n\n`,
  '\n</system-reminder>',
]
const wrapNote = (e: EventOf<'note'>): string => {
  if (e.origin.provider === CLAUDE) return e.text
  const [pre, post] = noteWrap(e.origin.provider, e.source)
  return `${pre}${e.text}${post}`
}
/** The note's own text again, from a record the render wrote: the wrapper wrapNote put around it taken off. */
const unwrapNote = (text: string, head: Rec): string => {
  const provider = str(rec(head.origin)?.provider)
  if (provider === CLAUDE) return text
  const [pre, post] = noteWrap(provider, str(head.source))
  return text.length >= pre.length + post.length && text.startsWith(pre) && text.endsWith(post)
    ? text.slice(pre.length, text.length - post.length)
    : text
}

/** A uuid derived from `seed` (the layout of a version 4 uuid), so a render is the same every time. */
const uuidOf = (seed: string): string => {
  const h = sha(seed)
  const variant = ((Number.parseInt(h[16] ?? '0', 16) & 3) | 8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** An event without its content: what a rendered record's mark keeps of it. */
const headOf = (e: SessionEvent): EventHead => {
  const head: Rec = { ...e }
  delete head.parts
  delete head.text
  delete head.calls
  delete head.before // records of their own, ahead of the summary's
  return head as EventHead
}

/** Options of renderClaude. */
export interface ClaudeRender {
  /** The log the file prints. */
  log: string
  /** The new native session: the file's name and every record's sessionId. */
  session: string
  /** The folder the session runs in. */
  cwd: string
  /** When the render is made (ISO 8601), for the first line. */
  now: string
  /** The bytes of an image an event names, by sha256. */
  blob: (sha: string) => Uint8Array | null | undefined
}

/** A new session file: its lines (without line breaks), the uuid of its last record (the watermark), and what could not be printed as it was. */
export interface ClaudeRendered {
  lines: string[]
  upTo: string | null
  left: Record<string, number>
}

/**
 * Claude Code's own records of a session's name, as it writes them at a session's start and again
 * after a turn (#1164; Claude Code 2.1.337). A session resumed from a file that ends with them
 * carries the name; without them Claude Code derives one from the folder. They carry no uuid, as
 * Claude Code's own do: no part of the conversation, and the next turn links past them.
 */
export const claudeNameLines = (session: string, name: string): string[] => [
  JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: session }),
  JSON.stringify({ type: 'agent-name', agentName: name, sessionId: session }),
]

/**
 * The lines of a new Claude Code session file that holds the model's view of a log (modelView).
 * The first line is ours (LOG_LINE) and names the log; then user and assistant records chained by
 * parentUuid (null on the first), each with its events' heads under LOG_KEY. An assistant event
 * is one record; all results of its calls follow it in one user record, whatever stood between
 * them in the log after it, and a call without a result gets an error result made up for it. A tool id Claude would refuse is rewritten (claudeToolId) the same way
 * in the call and its result, the original kept in the mark. A summary is a user record with
 * isCompactSummary, a note one with isMeta (both kept and sent to the model by Claude Code); a note
 * from another provider's harness is wrapped in a reminder that says so (wrapNote).
 * Record uuids are derived from the session, so the same events and options give the same lines.
 * The session's name is not among them (claudeNameLines).
 *
 * Counted in `left`, not printed as they were: a result whose call is not before it (printed as
 * user text after a label), an image whose bytes are missing or of a type the API does not take
 * (a line of text in its place), a call input that is not an object ({} for none, else the value
 * under INPUT_KEY), an event with nothing to print, and a call without a result (an error result
 * in its place). The mark keeps the parts and calls that were not printed as they were.
 */
export function renderClaude(events: readonly SessionEvent[], o: ClaudeRender): ClaudeRendered {
  const view = modelView(events)
  const left: Record<string, number> = {}
  const lines = [
    JSON.stringify({ type: LOG_LINE, v: 1, log: o.log, sessionId: o.session, at: o.now, events: view.length }),
  ]
  let parent: string | null = null
  let n = 0
  const put = (
    type: 'user' | 'assistant',
    message: Rec,
    heads: EventHead[],
    at: string,
    extra: Rec = {},
    ids: Record<string, string> = {},
  ) => {
    const uuid = uuidOf(`${o.session}:${n++}`)
    const mark: LogMark = { log: o.log, events: heads, ...(Object.keys(ids).length && { ids }) }
    const record = {
      parentUuid: parent,
      isSidechain: false,
      userType: 'external',
      cwd: o.cwd,
      sessionId: o.session,
      type,
      ...extra,
      message,
      uuid,
      timestamp: at,
      [LOG_KEY]: mark,
    }
    lines.push(JSON.stringify(record))
    parent = uuid
  }
  // Whether the parts or calls last printed differ from the event's: its head then keeps them. Only
  // ever set within one print (headWith clears it before), so a later part that prints fine keeps it.
  let altered = false
  const blocks = (parts: readonly Part[]): Rec[] =>
    parts.map(p => {
      if (p.type === 'text') return { type: 'text', text: p.text }
      // The API refuses an image of another type in every request after it.
      if (!IMAGE_TYPES.has(p.mime)) {
        altered = true
        leave(left, 'image of a type Claude does not take')
        return { type: 'text', text: `[a file of type ${p.mime}, ${p.blob}: Claude does not take it as an image]` }
      }
      const bytes = o.blob(p.blob)
      if (!bytes) {
        altered = true
        leave(left, 'image without its bytes')
        return { type: 'text', text: `[image ${p.mime} ${p.blob}: its bytes are missing]` }
      }
      return {
        type: 'image',
        source: { type: 'base64', media_type: p.mime, data: Buffer.from(bytes).toString('base64') },
      }
    })
  const single = (parts: readonly Part[]): string | Rec[] =>
    parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : blocks(parts)
  // The head of an event with parts, with them when they were not printed as they were.
  const headWith = (e: EventOf<'user'> | EventOf<'tool_result'>, print: () => unknown): [unknown, EventHead] => {
    altered = false
    const printed = print()
    return [printed, altered ? Object.assign(headOf(e), { parts: e.parts }) : headOf(e)]
  }
  const done = new Set<number>()

  // One event of the view: its record, or with its results the two records of an assistant event.
  const step = (e: SessionEvent, i: number): void => {
    if (done.has(i)) return
    if (e.kind === 'assistant') {
      if (!e.text && !e.calls.length) {
        leave(left, 'assistant event with nothing in it')
        return
      }
      const ids: Record<string, string> = {}
      const content: Rec[] = e.text ? [{ type: 'text', text: e.text }] : []
      let inputs = false
      for (const c of e.calls) {
        const id = claudeToolId(c.id)
        if (id !== c.id) ids[id] = c.id
        // The API takes only an object: {} for none, any other value under one key.
        let input = rec(c.input)
        if (!input) {
          leave(left, 'call input not an object')
          inputs = true
          input = c.input === null || c.input === undefined ? {} : { [INPUT_KEY]: c.input }
        }
        content.push({ type: 'tool_use', id, name: c.name, input })
      }
      const message = {
        id: `msg_board_${sha(`${o.session}:${e.id}`).slice(0, 24)}`,
        type: 'message',
        role: 'assistant',
        model: e.model || 'unknown',
        content,
        stop_reason: e.calls.length ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }
      put('assistant', message, [inputs ? Object.assign(headOf(e), { calls: e.calls }) : headOf(e)], e.at, {}, ids)
      // Its results: those of its calls before the next assistant event, together.
      const calls = new Set(e.calls.map(c => c.id))
      const results: EventOf<'tool_result'>[] = []
      for (let k = i + 1; k < view.length && view[k]?.kind !== 'assistant'; k++) {
        const r = view[k]
        if (r?.kind !== 'tool_result' || !calls.has(r.call) || done.has(k)) continue
        results.push(r)
        done.add(k)
        calls.delete(r.call)
      }
      // A call without a result gets one made up, after the real ones: the API refuses a tool_use
      // whose result does not follow it. The mark holds only the real ones, so it is not imported.
      if (calls.size) leave(left, 'call without a result', calls.size)
      const printed = results.map(r => headWith(r, () => single(r.parts)))
      const content2 = [
        ...results.map((r, k) => ({
          type: 'tool_result',
          tool_use_id: claudeToolId(r.call),
          content: printed[k]?.[0],
          ...(r.error && { is_error: true }),
        })),
        ...[...calls].map(c => ({
          type: 'tool_result',
          tool_use_id: claudeToolId(c),
          content: 'The result of this call was not recorded.',
          is_error: true,
        })),
      ]
      if (content2.length)
        put(
          'user',
          { role: 'user', content: content2 },
          printed.map(p => p[1]),
          results[results.length - 1]?.at ?? e.at,
        )
      return
    }
    if (e.kind === 'tool_result') {
      leave(left, 'tool_result without its call')
      const label = {
        type: 'text',
        text: `[The result of tool call ${e.call}, whose call is not in this conversation]`,
      }
      const [content, head] = headWith(e, () => [label, ...blocks(e.parts)])
      put('user', { role: 'user', content }, [head], e.at)
      return
    }
    if (e.kind === 'user') {
      if (!e.parts.length) {
        leave(left, 'user event with nothing in it')
        return
      }
      const [content, head] = headWith(e, () => single(e.parts))
      put('user', { role: 'user', content }, [head], e.at)
      return
    }
    if (e.kind === 'summary')
      put('user', { role: 'user', content: e.text }, [headOf(e)], e.at, { isCompactSummary: true })
    else put('user', { role: 'user', content: wrapNote(e) }, [headOf(e)], e.at, { isMeta: true })
  }
  view.forEach(step)
  return { lines, upTo: parent, left }
}

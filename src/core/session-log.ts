// The session log (#1108, #1115): a provider-neutral record of a conversation that moves between
// agents, Claude Code and Antigravity (agy). One event per line, append only, images as blobs named
// by the sha256 of their bytes. An importer turns a provider's native records into events, a
// renderer turns the model's view of a log into a new native session (session-log-claude.ts, the
// agy codec). Pure: the files live with adapters/session-log-store.ts.
import { createHash } from 'node:crypto'

/**
 * A piece of a message: text, or an image whose bytes are the blob named by their sha256 (hex). A text
 * with `lost` stands where an image was that could not be carried, and says so.
 */
export type Part = { type: 'text'; text: string; lost?: LostImage } | { type: 'image'; mime: string; blob: string }

/** An image that could not be carried: what to call it and why, a key of switch.image.* (#1475). */
export interface LostImage {
  name: string
  why: string
}

/** Where an event came from: the provider, its native session, and the record (a Claude record uuid, an agy step index). */
export interface Origin {
  provider: string
  session: string
  ref: string
}

/** A tool call in the words of the provider that made it (`origin.provider`): name, id and input as it had them. */
export interface Call {
  id: string
  name: string
  input: unknown
}

/** What every event has: its id (eventId), when it happened (ISO 8601) and where it came from. */
export interface Base {
  id: string
  at: string
  origin: Origin
}

export type SessionEvent =
  | (Base & { kind: 'user'; parts: Part[] })
  | (Base & { kind: 'assistant'; model?: string; text: string; calls: Call[] })
  | (Base & { kind: 'tool_result'; call: string; parts: Part[]; error?: boolean })
  // A compaction: covers every event up to and including upTo (without it, every event before it). `before`:
  // what the harness showed the model again ahead of the summary, cut and picked by it (#1502).
  | (Base & { kind: 'summary'; text: string; upTo?: string; before?: SessionEvent[] })
  // Text the harness showed the model that the work depends on (a skill's body, a command's output).
  | (Base & { kind: 'note'; text: string; source: string })

export type EventKind = SessionEvent['kind']
export type EventOf<K extends EventKind> = Extract<SessionEvent, { kind: K }>
/** An event without what Base gives it: what an importer fills in per kind. */
export type EventBody = SessionEvent extends infer E ? (E extends SessionEvent ? Omit<E, keyof Base> : never) : never

/**
 * What an importer returns: the events after the watermark it was given; the image bytes they
 * name, by sha256, and no others (the blobs of the events before the watermark went into the log
 * with them); the native watermark it reached (a Claude record uuid, what the agy codec
 * writes for a step), null when the source had nothing; and how many of each kind of native
 * record or block it left out. Nothing is dropped without being counted in `left`, or, an image kept in a
 * file that cannot be carried, named in its place (Part.lost).
 */
export interface ImportResult {
  events: SessionEvent[]
  blobs: Map<string, Uint8Array>
  upTo: string | null
  left: Record<string, number>
  /** An event an earlier import gave, with what the source holds of it only now (mendedBy). */
  mended?: SessionEvent
}

/**
 * The native history no longer holds the watermark of the last import or render: it was rewound
 * (or edited) to before it. A move from it is refused, since what follows is a fork of the log.
 */
export class RewoundError extends Error {
  constructor(readonly watermark: string) {
    super(`the session's history no longer holds ${watermark}, the point the log was last read to`)
    this.name = 'RewoundError'
  }
}

/**
 * The second read of one import did not give the lines of the first: a record is not where the
 * first read found it. The session file was rewritten or cut between the reads, or the source did
 * not give its lines anew (a function that returned an iterator it had given before). Reading the
 * file again can succeed; `ref` names the record the second read did not find.
 */
export class ChangedWhileReadError extends Error {
  constructor(readonly ref: string) {
    super(
      `the second read of the session's history did not give the lines of the first (at ${ref}): the file was rewritten or cut, or the source did not give its lines anew`,
    )
    this.name = 'ChangedWhileReadError'
  }
}

/**
 * head.json: the native session that is the head of the log now, and how far the log has read or
 * written each native session of it (the watermark an importer takes as `after`), by markKey.
 */
export interface LogHead {
  head: { provider: string; session: string }
  marks: Record<string, string>
}

/** The key of a native session in LogHead.marks. */
export const markKey = (provider: string, session: string): string => `${provider}:${session}`

/** Whether `v` is a LogHead: a head with a provider and a session, and string watermarks. */
export const isLogHead = (v: unknown): v is LogHead =>
  isRec(v) &&
  isRec(v.head) &&
  isText(v.head.provider, 1) &&
  isText(v.head.session, 1) &&
  isRec(v.marks) &&
  Object.values(v.marks).every(isStr)

/** One more of `kind` left out. */
export const leave = (left: Record<string, number>, kind: string, n = 1): void => {
  left[kind] = (left[kind] ?? 0) + n
}

/** A name from a session (a file's, a document's title) as one line of at most `max` characters, without control or invisible ones, so a line that quotes it stays one. */
export const oneLine = (name: string, max = 80): string =>
  [...name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim()].slice(0, max).join('')

/** An event's id, derived from its native record: the same record always gives the same id. `n`: the record's nth event after its first. */
export const eventId = (origin: Origin, n = 0): string =>
  `${origin.provider}:${origin.session}:${origin.ref}${n ? `#${n}` : ''}`

/** The images of an event that could not be carried, each a note in its place (Part.lost). */
export const lostImages = (e: SessionEvent): LostImage[] =>
  e.kind === 'user' || e.kind === 'tool_result'
    ? e.parts.flatMap(p => (p.type === 'text' && p.lost ? [p.lost] : []))
    : []

/**
 * `held` with what `again`, the same record read once more, has in place of each note of a lost image
 * (#1491): the image, or a note with today's reason; and a summary with what stood ahead of it, when it has
 * none (#1502). What `held` carries already stays as it is.
 */
export function mendedBy(held: SessionEvent, again: SessionEvent): SessionEvent {
  if (held.kind === 'summary' && again.kind === 'summary' && !held.before && again.before)
    return { ...held, before: again.before }
  if (!('parts' in held) || !('parts' in again) || held.parts.length !== again.parts.length) return held
  const parts = held.parts.map((p, i) => (p.type === 'text' && p.lost ? (again.parts[i] ?? p) : p))
  return { ...held, parts }
}

/** The name of a blob: the sha256 of its bytes, in hex. */
export const blobName = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isText = (v: unknown, min = 0): v is string => isStr(v) && v.length >= min
const BLOB = /^[0-9a-f]{64}$/

const isPart = (v: unknown): v is Part =>
  isRec(v) &&
  ((v.type === 'text' &&
    isStr(v.text) &&
    (v.lost === undefined || (isRec(v.lost) && isStr(v.lost.name) && isStr(v.lost.why)))) ||
    (v.type === 'image' && isText(v.mime, 1) && isStr(v.blob) && BLOB.test(v.blob)))
const isParts = (v: unknown): v is Part[] => Array.isArray(v) && v.every(isPart)
// An input of undefined is not written to a line at all: such a call would not read back.
const isCall = (v: unknown): v is Call => isRec(v) && isText(v.id, 1) && isStr(v.name) && v.input !== undefined
const isOrigin = (v: unknown): v is Origin =>
  isRec(v) && isText(v.provider, 1) && !v.provider.includes(':') && isText(v.session, 1) && isText(v.ref, 1)

/** Whether `id` is one `origin` gives: eventId(origin), or it with #n. */
const idFits = (id: string, origin: Origin): boolean => {
  const base = eventId(origin)
  return id === base || (id.startsWith(`${base}#`) && /^[1-9]\d*$/.test(id.slice(base.length + 1)))
}

/** Whether `v` is an event as this module writes it: its id derived from its origin, its fields of the right types. */
export function isSessionEvent(v: unknown): v is SessionEvent {
  if (!isRec(v) || !isText(v.id, 1) || !isStr(v.at) || !Number.isFinite(Date.parse(v.at))) return false
  if (!isOrigin(v.origin) || !idFits(v.id, v.origin)) return false
  switch (v.kind) {
    case 'user':
      return isParts(v.parts)
    case 'assistant':
      return (
        isStr(v.text) && Array.isArray(v.calls) && v.calls.every(isCall) && (v.model === undefined || isStr(v.model))
      )
    case 'tool_result':
      return isText(v.call, 1) && isParts(v.parts) && (v.error === undefined || typeof v.error === 'boolean')
    case 'summary':
      return (
        isStr(v.text) &&
        (v.upTo === undefined || isText(v.upTo, 1)) &&
        (v.before === undefined || (Array.isArray(v.before) && v.before.every(isSessionEvent)))
      )
    case 'note':
      return isStr(v.text) && isStr(v.source)
    default:
      return false
  }
}

/** One event as a line of events.jsonl, without the line break. */
export const eventLine = (e: SessionEvent): string => JSON.stringify(e)

/**
 * The events of an events.jsonl text, in order, and how many lines were not one (not JSON, or not
 * what isSessionEvent accepts; a line cut short by a crash is one of them). Empty lines are skipped.
 */
export function readEventLines(text: string): { events: SessionEvent[]; bad: number } {
  const events: SessionEvent[] = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let v: unknown
    try {
      v = JSON.parse(line)
    } catch {
      bad++
      continue
    }
    if (isSessionEvent(v)) events.push(v)
    else bad++
  }
  return { events, bad }
}

/**
 * What the model sees of a log: its last summary, with what the harness showed ahead of it
 * (`before`), then every event after that summary's upTo (the events the compaction kept verbatim
 * and those after it), or every event when there is no summary. A summary whose upTo is not in the log covers the events before it. The raw events
 * before a summary stay in the log; they are only left out of the view.
 */
export function modelView(events: readonly SessionEvent[]): SessionEvent[] {
  const at = events.findLastIndex(e => e.kind === 'summary')
  const summary = events[at]
  if (summary?.kind !== 'summary') return [...events]
  const upTo = summary.upTo === undefined ? -1 : events.findIndex(e => e.id === summary.upTo)
  return [...(summary.before ?? []), summary, ...events.slice(upTo >= 0 ? upTo + 1 : at + 1).filter(e => e !== summary)]
}

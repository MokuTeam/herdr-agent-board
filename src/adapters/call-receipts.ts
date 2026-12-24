// Opt-in idempotency for call exports (`board call-report --report-id`). This journals transport
// attempts, not agent execution. No automatic expiry: forgetting a report id would make an old
// retry unsafe to replay. One journal for the board, whatever profile a session runs in: a report
// is keyed by its session's UUID, which no two profiles share.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'

export const receiptsFile = (): string => join(stateDir(), 'call-receipts.json')
export const MAX_RECEIPTS = 1000
export const MAX_REPORT_BYTES = 1024 * 1024
const REPORT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH = /^[0-9a-f]{64}$/
const ENTRY_ID = /^[0-9a-f]{6}$/
const STATES = ['queued', 'dispatching', 'sent', 'delivery-unknown', 'cancelled', 'missed'] as const
export type ReceiptState = (typeof STATES)[number]
const isState = (s: unknown): s is ReceiptState => STATES.some(state => state === s)

export type ReceiptKind = 'start' | 'end'

export interface CallStartMeta {
  start: string
  fork?: string
  title?: string
  harness?: 'claude' | 'agy'
}

/** A report's, call-start's, or call-end's session and id; `key` is the journal's key for the pair (and kind). */
export type ReportKey = { key: string; session: string; reportId: string; kind?: ReceiptKind }
/** The same with the hash of the report's full normalized text: a queue entry's `receipt`. */
export type ReportIdentity = ReportKey & { hash: string }
/** A journal record: the identity, its queue entry, and how far its delivery got. */
export type Receipt = ReportIdentity & {
  entryId: string
  state: ReceiptState
  callMeta?: CallStartMeta
  /** The conversations its MokuPilot day went on in while it waited (#1537), the one it is for now last. */
  went?: string[]
  /** The record of the same report that its day's next conversation had already (#1537): this one ended, that one goes. */
  same?: string
  createdAt?: number
  updatedAt?: number
  [extra: string]: unknown
}
type Journal = { version: 1; records: Record<string, Receipt>; [extra: string]: unknown }
/** A queue entry as far as receipts go: its id, its session's key and the identity it carries. */
export type ReceiptEntry = { id: string; key: string; receipt?: unknown }

export const reportHash = (text: string): string => createHash('sha256').update(text).digest('hex')

/** A report's session (lower-cased) and id, checked; with `hash`, the identity an entry carries. */
export function reportIdentity(session: string, reportId: string): ReportKey
export function reportIdentity(session: string, reportId: string, hash: string): ReportIdentity
export function reportIdentity(session: string, reportId: string, hash?: string): ReportKey | ReportIdentity {
  if (!UUID.test(session) || !REPORT_ID.test(reportId))
    throw new Error(
      'report-id must be 1–128 letters, digits, dots, colons, underscores or hyphens; session must be a UUID',
    )
  const lower = session.toLowerCase()
  const key = reportHash(`${lower}\n${reportId}`)
  return hash === undefined ? { key, session: lower, reportId } : { key, session: lower, reportId, hash }
}

/** A call-start's session (lower-cased) and call-id, checked; with `hash`, the identity an entry carries. */
export function callStartIdentity(session: string, callId: string): ReportKey
export function callStartIdentity(session: string, callId: string, hash: string): ReportIdentity
export function callStartIdentity(session: string, callId: string, hash?: string): ReportKey | ReportIdentity {
  if (!UUID.test(session) || !REPORT_ID.test(callId))
    throw new Error(
      'call-id must be 1-128 letters, digits, dots, colons, underscores or hyphens; session must be a UUID',
    )
  const lower = session.toLowerCase()
  const key = reportHash(`${lower}\nstart\n${callId}`)
  return hash === undefined
    ? { key, session: lower, reportId: callId, kind: 'start' }
    : { key, session: lower, reportId: callId, hash, kind: 'start' }
}

/** A call-end's session (lower-cased) and call-id, checked; with `hash`, the identity an entry carries. */
export function callEndIdentity(session: string, callId: string): ReportKey
export function callEndIdentity(session: string, callId: string, hash: string): ReportIdentity
export function callEndIdentity(session: string, callId: string, hash?: string): ReportKey | ReportIdentity {
  if (!UUID.test(session) || !REPORT_ID.test(callId))
    throw new Error(
      'call-id must be 1-128 letters, digits, dots, colons, underscores or hyphens; session must be a UUID',
    )
  const lower = session.toLowerCase()
  const key = reportHash(`${lower}\nend\n${callId}`)
  return hash === undefined
    ? { key, session: lower, reportId: callId, kind: 'end' }
    : { key, session: lower, reportId: callId, hash, kind: 'end' }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')
const isKind = (v: unknown): v is ReceiptKind => v === 'start' || v === 'end'
/** The identity a queue entry carries, as read from its file: a field that is not text is ''. */
function identityOf(entry: ReceiptEntry): ReportIdentity {
  const r = isRecord(entry.receipt) ? entry.receipt : {}
  return {
    key: text(r.key),
    session: text(r.session),
    reportId: text(r.reportId),
    hash: text(r.hash),
    ...(isKind(r.kind) && { kind: r.kind }),
  }
}

const isReceipt = (key: string, r: unknown): r is Receipt =>
  isRecord(r) &&
  (r.kind === undefined || isKind(r.kind)) &&
  typeof r.hash === 'string' &&
  HASH.test(r.hash) &&
  typeof r.session === 'string' &&
  UUID.test(r.session) &&
  r.session === r.session.toLowerCase() &&
  typeof r.reportId === 'string' &&
  REPORT_ID.test(r.reportId) &&
  key === (r.kind ? reportHash(`${r.session}\n${r.kind}\n${r.reportId}`) : reportHash(`${r.session}\n${r.reportId}`)) &&
  r.key === key &&
  typeof r.entryId === 'string' &&
  ENTRY_ID.test(r.entryId) &&
  (r.went === undefined || (Array.isArray(r.went) && r.went.every(k => typeof k === 'string'))) &&
  (r.same === undefined || (typeof r.same === 'string' && HASH.test(r.same))) &&
  isState(r.state)
const isJournal = (v: unknown): v is Journal =>
  isRecord(v) && v.version === 1 && isRecord(v.records) && Object.entries(v.records).every(([k, r]) => isReceipt(k, r))

/** The journal as read (null: none, or not one): none yet is empty; anything else is refused. */
function validate(saved: Journal | null): Journal {
  if (saved) return saved
  if (!existsSync(receiptsFile())) return { version: 1, records: {} }
  throw new Error('call receipt journal is missing or corrupt; refusing automatic replay')
}

/** `fn` on the journal's records, under its lock, then saved (0600); returns what `fn` returned. */
function change<T>(fn: (records: Record<string, Receipt>) => T): T {
  mkdirSync(stateDir(), { recursive: true })
  let result: { value: T } | undefined
  try {
    updateJson(
      receiptsFile(),
      (saved: Journal | null) => {
        const journal = validate(saved)
        result = { value: fn(journal.records) }
        return journal
      },
      isJournal,
      { mode: 0o600, recoverStale: false },
    )
  } catch (err) {
    if (err instanceof Error && /Timed out waiting for lock:/.test(err.message))
      err.message += '; stop receipt writers and reconcile interrupted exports before removing a stale receipt lock'
    throw err
  }
  if (!result) throw new Error('call receipt journal was not changed')
  return result.value
}

const mark = (saved: Receipt, state: ReceiptState): void => {
  saved.state = state
  saved.updatedAt = Date.now()
}

/**
 * The record of a session's report: the one sent to it, else the one that went on to it with its MokuPilot
 * day (#1537), so the same report sent again by either conversation's id is that one, not another.
 */
const recordFor = (records: Record<string, Receipt>, id: ReportKey): Receipt | undefined =>
  records[id.key] ??
  Object.values(records).find(r => r.reportId === id.reportId && r.kind === id.kind && r.went?.includes(id.session))

/** The record whose entry is the report of `r`: itself, or the one it ended for (`same`). */
function standing(records: Record<string, Receipt>, r: Receipt): Receipt {
  const other = r.same ? records[r.same] : undefined
  return other ? standing(records, other) : r
}

/** `r` as its sender is told of it: under the session it was sent to, with how far the report got (`standing`). */
function told(records: Record<string, Receipt>, r: Receipt): Receipt {
  const at = standing(records, r)
  return at === r ? r : { ...at, session: r.session, went: [...(r.went ?? []), ...(at.went ?? [])] }
}

/** Whether the report of `saved` is for the session `key`: the one it was sent to, or one it went on to. */
const isFor = (saved: Receipt, key: string): boolean => key === saved.session || !!saved.went?.includes(key)

export function getReceipt(session: string, reportId: string, kind?: ReceiptKind): Receipt | null {
  const id =
    kind === 'start'
      ? callStartIdentity(session, reportId)
      : kind === 'end'
        ? callEndIdentity(session, reportId)
        : reportIdentity(session, reportId)
  const { records } = validate(readJson(receiptsFile(), isJournal))
  const saved = recordFor(records, id)
  return saved ? told(records, saved) : null
}

/** The receipt of the call's start that the first of `sessions` to have one got. */
export function callStartAmong(sessions: readonly string[], callId: string): Receipt | null {
  for (const s of sessions) {
    const receipt = UUID.test(s) ? getReceipt(s, callId, 'start') : null
    if (receipt) return receipt
  }
  return null
}

/** A report's receipt as the command and the board's API give it; `followedTo` only for one that went on (#1537). */
export type ReportReceiptJson = Pick<Receipt, 'reportId' | 'session' | 'entryId' | 'state'> & {
  reused: boolean
  followedTo?: string
}
export function reportReceiptJson(receipt: Receipt & { reused?: boolean }): ReportReceiptJson {
  const { reportId, session, entryId, state, reused } = receipt
  return { reportId, session, entryId, state, reused: !!reused, ...followedTo(receipt) }
}

/** The conversation a report went on to with its MokuPilot day (#1537), for its receipt's JSON. */
export function followedTo(receipt: Receipt): { followedTo?: string } {
  const to = receipt.went?.at(-1)
  return to ? { followedTo: to } : {}
}

/** Find a stored `call-start` receipt by `callId` across sessions when `--session` is omitted. */
export function findCallStartByCallId(callId: string): { receipt: Receipt } | { ambiguous: string[] } | null {
  if (!REPORT_ID.test(callId)) return null
  const records = validate(readJson(receiptsFile(), isJournal)).records
  const matches = Object.values(records).filter(r => r.kind === 'start' && r.reportId === callId && !r.same)
  if (matches.length === 1 && matches[0]) return { receipt: matches[0] }
  if (matches.length > 1) return { ambiguous: matches.map(m => m.session) }
  return null
}

/** The report file for a retry-safe report: more than MAX_REPORT_BYTES is refused unread. */
export function readReport(file: string): string {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1)
    let size = 0
    let count: number
    do {
      count = readSync(fd, buffer, size, buffer.length - size, null)
      size += count
    } while (count && size < buffer.length)
    if (size > MAX_REPORT_BYTES) throw new Error(`report exceeds ${MAX_REPORT_BYTES} bytes`)
    return buffer.subarray(0, size).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/** The schedule as enqueueReport sees it (given by the caller: the schedule store settles receipts). */
export type ReportQueue = {
  findEntry(key: string): ReceiptEntry | undefined
  createEntry(identity: ReportIdentity): { id: string }
}

// createEntry runs under the receipt journal lock. A crash between entry creation and journal
// persistence leaves an orphan, recovered as unknown rather than silently risking a replay.
export function enqueueReport(
  identity: ReportIdentity,
  { findEntry, createEntry }: ReportQueue,
): Receipt & { reused?: boolean } {
  return change(records => {
    const saved = recordFor(records, identity)
    if (saved) {
      if (saved.hash !== identity.hash)
        throw new Error(
          identity.kind === 'start'
            ? 'call-id conflict: details differ from the original call-start; use a new call-id'
            : identity.kind === 'end'
              ? 'call-id conflict: details differ from the original call-end; use a new call-id'
              : 'report-id conflict: content differs from the original export; use a new revision id',
        )
      const at = standing(records, saved)
      if (at.state === 'queued' && !findEntry(at.key)) mark(at, 'delivery-unknown')
      return { ...told(records, saved), reused: true }
    }
    if (Object.keys(records).length >= MAX_RECEIPTS)
      throw new Error(
        `call receipt limit (${MAX_RECEIPTS}) reached; archive/reconcile receipts explicitly, no ids were evicted`,
      )
    const orphan = findEntry(identity.key)
    if (orphan && identityOf(orphan).hash !== identity.hash)
      throw new Error('report-id conflict with an existing queued export')
    const entry = orphan ?? createEntry(identity)
    const now = Date.now()
    const receipt: Receipt = {
      ...identity,
      entryId: entry.id,
      state: orphan ? 'delivery-unknown' : 'queued',
      createdAt: now,
      updatedAt: now,
    }
    records[identity.key] = receipt
    return receipt
  })
}

function isCallStartMeta(v: unknown): v is CallStartMeta {
  return isRecord(v) && typeof v.start === 'string' && v.start.length > 0
}

export interface CallStartEnqueueResult {
  receipt: Receipt & { reused?: boolean }
  reused: boolean
  updated: boolean
  updatedInPlace: boolean
  filledFork: string | null
  mergedMeta: CallStartMeta
}

/**
 * Atomic idempotent enqueue for `call-start --call-id`. A repeat with the same `callId` fills in
 * missing optional fields (`fork`, `title`, `harness`), updates a still-queued entry in place, or
 * reports `updatedInPlace: false` so the caller can deliver a short follow-up line.
 */
export function enqueueCallStartReceipt(opts: {
  session: string
  callId: string
  meta: CallStartMeta
  buildText(meta: CallStartMeta): string
  findEntry(key: string): ReceiptEntry | undefined
  createEntry(identity: ReportIdentity, text: string): { id: string }
  updateQueuedEntry(entryId: string, text: string, identity: ReportIdentity): boolean
}): CallStartEnqueueResult {
  const baseKey = callStartIdentity(opts.session, opts.callId)
  return change(records => {
    const found = recordFor(records, baseKey)
    if (found) {
      const saved = standing(records, found)
      const prev: CallStartMeta = isCallStartMeta(saved.callMeta)
        ? {
            start: saved.callMeta.start,
            ...(typeof saved.callMeta.fork === 'string' && { fork: saved.callMeta.fork }),
            ...(typeof saved.callMeta.title === 'string' && { title: saved.callMeta.title }),
            ...(saved.callMeta.harness && { harness: saved.callMeta.harness }),
          }
        : { start: opts.meta.start }
      const pMs = Date.parse(prev.start)
      const nMs = Date.parse(opts.meta.start)
      if (Number.isFinite(pMs) && Number.isFinite(nMs) && pMs !== nMs) {
        throw new Error('call-id conflict: start time differs from the original call-start; use a new call-id')
      }
      if (prev.fork && opts.meta.fork && prev.fork !== opts.meta.fork) {
        throw new Error('call-id conflict: fork differs from the original call-start; use a new call-id')
      }
      if (prev.title && opts.meta.title && prev.title !== opts.meta.title) {
        throw new Error('call-id conflict: title differs from the original call-start; use a new call-id')
      }
      if (prev.harness && opts.meta.harness && prev.harness !== opts.meta.harness) {
        throw new Error('call-id conflict: harness differs from the original call-start; use a new call-id')
      }
      const filledFork = !prev.fork && opts.meta.fork ? opts.meta.fork : null
      const filledTitle = !prev.title && opts.meta.title ? opts.meta.title : null
      const filledHarness = !prev.harness && opts.meta.harness ? opts.meta.harness : null
      const updated = !!(filledFork || filledTitle || filledHarness)
      if (!updated) {
        if (saved.state === 'queued' && !opts.findEntry(saved.key)) mark(saved, 'delivery-unknown')
        return {
          receipt: { ...told(records, found), reused: true },
          reused: true,
          updated: false,
          updatedInPlace: false,
          filledFork: null,
          mergedMeta: prev,
        }
      }
      const mergedMeta: CallStartMeta = {
        start: prev.start,
        ...((prev.fork || opts.meta.fork) && { fork: prev.fork || opts.meta.fork }),
        ...((prev.title || opts.meta.title) && { title: prev.title || opts.meta.title }),
        ...((prev.harness || opts.meta.harness) && { harness: prev.harness || opts.meta.harness }),
      }
      const nextText = opts.buildText(mergedMeta)
      const nextHash = reportHash(nextText)
      const nextIdentity = callStartIdentity(saved.session, saved.reportId, nextHash)
      saved.callMeta = mergedMeta
      saved.updatedAt = Date.now()
      let updatedInPlace = false
      if (saved.state === 'queued') {
        if (!opts.findEntry(saved.key)) {
          mark(saved, 'delivery-unknown')
        } else if (opts.updateQueuedEntry(saved.entryId, nextText, nextIdentity)) {
          saved.hash = nextHash
          updatedInPlace = true
        }
      }
      return {
        receipt: { ...told(records, found), reused: true },
        reused: true,
        updated: true,
        updatedInPlace,
        filledFork,
        mergedMeta,
      }
    }

    if (Object.keys(records).length >= MAX_RECEIPTS) {
      throw new Error(
        `call receipt limit (${MAX_RECEIPTS}) reached; archive/reconcile receipts explicitly, no ids were evicted`,
      )
    }
    const textBody = opts.buildText(opts.meta)
    const identity = callStartIdentity(opts.session, opts.callId, reportHash(textBody))
    const orphan = opts.findEntry(identity.key)
    if (orphan && identityOf(orphan).hash !== identity.hash) {
      throw new Error('call-id conflict with an existing queued call-start')
    }
    const entry = orphan ?? opts.createEntry(identity, textBody)
    const now = Date.now()
    const receipt: Receipt = {
      ...identity,
      entryId: entry.id,
      state: orphan ? 'delivery-unknown' : 'queued',
      callMeta: opts.meta,
      createdAt: now,
      updatedAt: now,
    }
    records[identity.key] = receipt
    return {
      receipt,
      reused: false,
      updated: false,
      updatedInPlace: false,
      filledFork: null,
      mergedMeta: opts.meta,
    }
  })
}

export function verifyReport(entry: ReceiptEntry): Receipt {
  const identity = identityOf(entry)
  const saved = validate(readJson(receiptsFile(), isJournal)).records[identity.key]
  if (
    !saved ||
    saved.key !== identity.key ||
    saved.hash !== identity.hash ||
    saved.kind !== identity.kind ||
    saved.entryId !== entry.id ||
    !isFor(saved, entry.key)
  )
    throw new Error('call receipt does not match its queue identity; refusing dispatch')
  return saved
}

/** The entry's record when it is the one the entry carries, every field alike; else undefined. */
function recordOf(records: Record<string, Receipt>, entry: ReceiptEntry): Receipt | undefined {
  const identity = identityOf(entry)
  const saved = records[identity.key]
  const same =
    saved &&
    saved.hash === identity.hash &&
    saved.kind === identity.kind &&
    saved.entryId === entry.id &&
    isFor(saved, entry.key) &&
    identity.session === saved.session &&
    identity.reportId === saved.reportId
  return same ? saved : undefined
}

/** Whether `other` says all that `saved` does: the same text, or a call-start with its details and maybe more. */
function says(other: Receipt, saved: Receipt): boolean {
  if (other.hash === saved.hash) return true
  const [had, has] = [saved.callMeta, other.callMeta]
  if (saved.kind !== 'start' || !isCallStartMeta(had) || !isCallStartMeta(has)) return false
  return (['start', 'fork', 'title', 'harness'] as const).every(k => had[k] === undefined || had[k] === has[k])
}

/**
 * The report in `entry` goes on to `to`, the next conversation of the MokuPilot day it waits for (#1537).
 * The receipt keeps the session it was sent to, where its sender looks. Written before the entry is
 * moved: a crash in between leaves an entry that is moved again. 'there': its sender sent it to `to` as well
 * before it went on, so this one ends and its receipt says what becomes of that one; one that was cancelled
 * or missed there, or says something else under the id, does not stand in its way. null for one on its way or done.
 */
export function followReport(entry: ReceiptEntry, to: string): 'goes' | 'there' | null {
  return change(records => {
    const saved = recordOf(records, entry)
    if (saved?.state !== 'queued') return null
    const there = Object.values(records).find(
      r =>
        r !== saved &&
        r.reportId === saved.reportId &&
        r.kind === saved.kind &&
        r.state !== 'cancelled' &&
        r.state !== 'missed' &&
        isFor(r, to) &&
        says(r, saved),
    )
    saved.went = [...(saved.went ?? []).filter(k => k !== to), to]
    if (there) saved.same = there.key
    mark(saved, there ? 'cancelled' : 'queued')
    return there ? 'there' : 'goes'
  })
}

export function beginReport(entry: ReceiptEntry): ReceiptState {
  return change(records => {
    const saved = recordOf(records, entry)
    if (!saved) throw new Error('call receipt does not match its queue entry; refusing dispatch')
    if (saved.state === 'queued') mark(saved, 'dispatching')
    else if (saved.state === 'dispatching') mark(saved, 'delivery-unknown')
    return saved.state
  })
}

export function settleReport(entry: ReceiptEntry, state: ReceiptState): ReceiptState | undefined {
  if (!entry.receipt) return undefined
  if (!isState(state)) throw new Error('invalid call receipt state')
  return change(records => {
    const saved = recordOf(records, entry)
    if (!saved) throw new Error('call receipt does not match its queue entry')
    // Cancellation cannot unsend a dispatch already in progress. Keep terminal receipts immutable.
    if (saved.state === 'queued') mark(saved, state)
    else if (saved.state === 'dispatching') mark(saved, state === 'sent' ? 'sent' : 'delivery-unknown')
    return saved.state
  })
}

// Only the send() busy/draft/dialog guards prove that no prompt command was attempted.
export function deferReport(entry: ReceiptEntry): ReceiptState {
  return change(records => {
    const identity = identityOf(entry)
    const saved = records[identity.key]
    if (
      !saved ||
      saved.entryId !== entry.id ||
      saved.hash !== identity.hash ||
      saved.kind !== identity.kind ||
      !isFor(saved, entry.key)
    )
      throw new Error('call receipt does not match its queue entry')
    if (saved.state === 'dispatching') mark(saved, 'queued')
    return saved.state
  })
}

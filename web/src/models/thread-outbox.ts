// The owner's messages to a thread on their way (#1680): each shows in the feed at once with where it
// stands, and is kept in the browser until the thread shows it, so closing the window loses nothing.
// One number (a UUID) goes with every try of a message, and the board that writes gives it to the
// entry, so a repeat of one already written writes nothing more.
import type { Delivery, ThreadEntryView } from '../../../src/core/work-threads.ts'
import { ApiError, answerLost } from '../api/client.ts'
import { isOwnerParty } from './work-threads.ts'

export interface OutFile {
  path: string
  name: string
}

export interface OutMessage {
  id: string
  thread: string
  op: 'post' | 'answer'
  text: string
  files: OutFile[]
  replyTo?: string
  at: number
  /** The newest entry the thread had when it was written: the message comes after it. */
  after: number
  /** checking: no answer came, the thread is being asked by the number; unknown: it could not be asked. */
  state: 'sending' | 'sent' | 'failed' | 'checking' | 'unknown'
  /** No answer came and the thread did not have it: a repeat asks once more first. */
  lost?: boolean
  why?: string
  /** Tries the board refused: each asks the relay anew (it would answer the same refusal again). */
  refused: number
  /** Once sent: the entry's id and where it is on its way to the agent; none: it wakes nobody. */
  entry?: string
  agent?: Delivery
}

/**
 * Whether a failed try surely wrote nothing: the board's own refusal, or a node whose master was not
 * there to ask. A lost answer, a server error or a confirmation left waiting may have written it.
 */
export function surelyNotWritten(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  // core/master-relay.ts RELAY_ERRORS.offline; not imported: that module would bring node:crypto into the page.
  if (err.reply.error === 'node-master-offline') return true
  if (['confirm', 'cancelled', 'blocked'].includes(String(err.reply.error))) return false
  return !answerLost(err) && err.status >= 400 && err.status < 500
}

/** What the board's answer says of the message's way to the agent; a board before #1680 says nothing. */
export function agentOf(op: OutMessage['op'], reply: Record<string, unknown>): Delivery | undefined {
  if (op === 'answer') return reply.told === true ? 'delivered' : reply.told === false ? 'failed' : 'unknown'
  if (reply.wake === 'queued') return 'waiting'
  if (reply.wake === 'failed') return 'failed'
  return reply.wake === 'none' ? undefined : 'unknown'
}

/**
 * The thread's entry that is this message, or null. By the number; a board before #1680 gave its
 * own, so then by the id it answered with, or, with no answer, by the owner's same words written since.
 */
export function entryOfMessage(m: OutMessage, entries: readonly ThreadEntryView[]): ThreadEntryView | null {
  return (
    entries.find(e => e.id === m.id || e.id === m.entry) ??
    (m.state === 'checking' || m.state === 'unknown'
      ? entries.find(
          e =>
            isOwnerParty(e.author) && e.seq > m.after && e.text === m.text && (e.files?.length ?? 0) === m.files.length,
        )
      : undefined) ??
    null
  )
}

const KEY = 'board-thread-outbox'

const isMessage = (v: unknown): v is OutMessage => {
  const m = v as OutMessage
  return (
    typeof m === 'object' &&
    m !== null &&
    typeof m.id === 'string' &&
    typeof m.thread === 'string' &&
    typeof m.text === 'string' &&
    Array.isArray(m.files)
  )
}

/** What the browser kept; a message with no end then has no answer to come any more: it is asked about. */
export function readKept(storage: Pick<Storage, 'getItem'>): OutMessage[] {
  try {
    const list: unknown = JSON.parse(storage.getItem(KEY) ?? '[]')
    return Array.isArray(list)
      ? list
          .filter(isMessage)
          .map(m => (m.state === 'sending' || m.state === 'unknown' ? { ...m, state: 'checking' as const } : m))
      : []
  } catch {
    return []
  }
}

/** localStorage may be missing or refuse (a private window): then the list lives while the page does. */
export function writeKept(storage: Pick<Storage, 'setItem' | 'removeItem'>, list: readonly OutMessage[]): void {
  try {
    if (list.length) storage.setItem(KEY, JSON.stringify(list))
    else storage.removeItem(KEY)
  } catch {}
}

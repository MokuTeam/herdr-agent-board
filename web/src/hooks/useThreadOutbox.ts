// The page's one outbox for thread messages (#1680, models/thread-outbox.ts): it outlives the panel,
// so a message goes on its way, and says how it went, with the window closed.
import { useEffect, useSyncExternalStore } from 'react'
import type { Delivery, ThreadEntryView } from '../../../src/core/work-threads.ts'
import { ApiError, api, errorText, postJson, replyOf } from '../api/client.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { newDraftId } from '../models/drafts.ts'
import { ownerPost } from '../models/team-confirm.ts'
import {
  agentOf,
  entryOfMessage,
  type OutFile,
  type OutMessage,
  readClaimed,
  readKept,
  surelyNotWritten,
  writeClaimed,
  writeKept,
} from '../models/thread-outbox.ts'
import { useHoldReload } from './useHoldReload.ts'

/** A try with no answer in this long is one of unknown end (the relay gives up on its master sooner). */
const ANSWER_MS = 45_000

interface State {
  list: readonly OutMessage[]
  /** Entries this page sent, by id: "Sent" shows under them, with where the answer left them. */
  sent: ReadonlyMap<string, Delivery | undefined>
  /** Moves when the thread is to be read again. */
  version: number
}

let state: State | null = null
const listeners = new Set<() => void>()
const storage = {
  getItem: (k: string) => localStorage.getItem(k),
  setItem: (k: string, v: string) => localStorage.setItem(k, v),
  removeItem: (k: string) => localStorage.removeItem(k),
}
const now = (): State => {
  state ??= { list: readKept(storage), sent: new Map(), version: 0 }
  return state
}
const set = (next: Partial<State>): void => {
  state = { ...now(), ...next }
  if (next.list) writeKept(storage, state.list)
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
/** This entry is one of the page's messages: no other one is it (#1682). */
const claim = (id: string): void => {
  const had = readClaimed(storage)
  if (!had.includes(id)) writeClaimed(storage, [...had, id])
}
/** The entries that other messages than `m` are, or will be by their number. */
export function takenFrom(m: OutMessage): Set<string> {
  const taken = new Set(readClaimed(storage))
  for (const x of now().list) if (x.id !== m.id) for (const id of [x.id, x.entry]) if (id) taken.add(id)
  return taken
}
const put = (m: OutMessage) => {
  if (m.entry) claim(m.entry)
  set({ list: now().list.map(x => (x.id === m.id ? m : x)) })
}
const drop = (id: string) => set({ list: now().list.filter(x => x.id !== id) })

/** Reads the thread again (a message still on its way to the agent). */
export const rereadThread = (): void => set({ version: now().version + 1 })

/** Tests only: the page as just loaded. */
export function forgetOutbox(): void {
  state = null
  asking.clear()
}

/** The thread's entry that is this message: null when it has none, undefined when it could not be read. */
async function written(m: OutMessage): Promise<ThreadEntryView | null | undefined> {
  const view = await api
    .get(
      `/api/threads/${encodeURIComponent(m.thread)}?full=1`,
      (v: unknown): v is { entries: ThreadEntryView[] } => Array.isArray((v as { entries?: unknown } | null)?.entries),
      { cache: 'no-store', signal: AbortSignal.timeout(ANSWER_MS) },
    )
    .catch(() => null)
  return view ? entryOfMessage(m, view.entries, takenFrom(m)) : undefined
}

/** The messages being asked about now. */
const asking = new Set<string>()

/** After no answer (#1680): the thread is asked whether it has the message, before any repeat is offered. */
async function check(id: string): Promise<void> {
  const m = now().list.find(x => x.id === id)
  if (m?.state !== 'checking' || asking.has(id)) return
  asking.add(id)
  const had = await written(m)
  asking.delete(id)
  // Taken back, or found by the feed, meanwhile.
  if (now().list.find(x => x.id === id)?.state !== 'checking') return
  if (had) put({ ...m, state: 'sent', entry: had.id, agent: had.delivery ?? 'unknown' })
  else put(had === null ? { ...m, state: 'failed', lost: true, why: '' } : { ...m, state: 'unknown' })
  rereadThread()
}

/** The thread has these: they leave the outbox, and keep "Sent" under them. */
export function settleOutbox(thread: string, entries: readonly ThreadEntryView[]): void {
  const sent = new Map(now().sent)
  const list = now().list.filter(m => {
    if (m.thread !== thread) return true
    const e = entryOfMessage(m, entries, takenFrom(m))
    if (e) {
      claim(e.id)
      sent.set(e.id, m.state === 'sent' ? m.agent : 'unknown')
    }
    return !e
  })
  if (list.length !== now().list.length) set({ list, sent })
}

export interface Draft {
  thread: string
  op: OutMessage['op']
  text: string
  files: OutFile[]
  replyTo?: string
  after: number
}

async function post(path: string, body: unknown, idem: string): Promise<Record<string, unknown>> {
  const res = await postJson(path, body, {
    headers: { 'idempotency-key': idem },
    signal: AbortSignal.timeout(ANSWER_MS),
  })
  const value = await replyOf(res)
  const reply = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  if (!res.ok || reply.ok === false) throw new ApiError(res.status, reply)
  return reply
}

export interface ThreadOutbox extends State {
  /** `shared`: the thread goes to peers, so the write is the owner's, through the passkey (#394). */
  send(draft: Draft, shared: boolean): void
  retry(id: string, shared: boolean): void
  remove(id: string): OutMessage | undefined
}

export function useThreadOutbox(onSent?: (reply: Record<string, unknown>) => void): ThreadOutbox {
  const t = useT()
  const s = useSyncExternalStore(subscribe, now, now)
  useHoldReload(s.list.some(m => m.state === 'sending'))
  // What an earlier page left with no end.
  useEffect(() => {
    for (const m of now().list) if (m.state === 'checking') void check(m.id)
  }, [])

  async function go(m: OutMessage, shared: boolean): Promise<void> {
    const path = `/api/threads/${encodeURIComponent(m.thread)}`
    const body = {
      op: m.op,
      requestId: m.id,
      text: m.text,
      ...(m.op === 'post' && { files: m.files.map(f => f.path) }),
      ...(m.replyTo && { replyTo: m.replyTo }),
    }
    try {
      const reply = shared ? await ownerPost(path, body) : await post(path, body, `${m.id}-${m.refused}`)
      const entry = (reply.entry as { id?: unknown } | undefined)?.id
      const agent = agentOf(m.op, reply)
      put({ ...m, state: 'sent', ...(typeof entry === 'string' && { entry }), ...(agent && { agent }) })
      onSent?.(reply)
    } catch (err) {
      if (surelyNotWritten(err)) put({ ...m, state: 'failed', why: errorText(err, t), refused: m.refused + 1 })
      else {
        put({ ...m, state: 'checking', why: '' })
        return check(m.id)
      }
    }
    rereadThread()
  }

  return {
    ...s,
    send(draft, shared) {
      const m: OutMessage = { ...draft, id: newDraftId(), at: Date.now(), state: 'sending', refused: 0 }
      set({ list: [...now().list, m] })
      void go(m, shared)
    },
    retry(id, shared) {
      const m = now().list.find(x => x.id === id)
      if (!m || (m.state !== 'failed' && m.state !== 'unknown')) return
      const next: OutMessage = { ...m, state: 'sending', why: '' }
      put(next)
      // One that may have been written is looked for first: a board before #1680 cannot tell by the number.
      void (async () => {
        const had = m.state === 'unknown' || m.lost ? await written({ ...m, state: 'unknown' }) : null
        if (!had) return go(next, shared)
        put({ ...next, state: 'sent', entry: had.id, agent: had.delivery ?? 'unknown' })
        rereadThread()
      })()
    },
    remove(id) {
      const m = now().list.find(x => x.id === id)
      if (m) drop(id)
      return m
    },
  }
}

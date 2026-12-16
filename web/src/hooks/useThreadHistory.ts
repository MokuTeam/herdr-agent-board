// The open session's conversation further back than its detail's window (models/thread-history.ts):
// older pages are read one at a time as the reader comes near what is not read yet, and put in
// above what they are reading, which stays where it is. Closed, switched to another session or
// opened again, it starts over with the detail alone, and a page still on its way is dropped.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { api, type SessionDetail } from '../api/client.ts'
import type { ConversationScroll } from '../models/conversation-scroll.ts'
import { gapNear, holdPlace } from '../models/reading-place.ts'
import { follow, type ReadThread, withPage } from '../models/thread-history.ts'
import type { DetailSnapshot } from './useSessionDetail.ts'

/** A page not here after this long did not come: the line offers to try again. */
const PAGE_TIMEOUT_MS = 15_000

export interface OlderState {
  /** The gap being read, by its offset. */
  loading: number | null
  /** The gap whose page did not come: read again only when asked. */
  failed: number | null
}

const IDLE: OlderState = { loading: null, failed: null }

export interface ThreadHistoryApi {
  /** Null when the detail is all there is to show (another agent's session, an older board). */
  thread: ReadThread | null
  older: OlderState
  /** The conversation was scrolled. */
  scrolled(box: HTMLElement): void
  retry(before: number): void
}

interface State {
  key: string | null
  opened: number
  data: SessionDetail | null
  thread: ReadThread | null
  older: OlderState
}

export function useThreadHistory(
  detail: DetailSnapshot,
  ui: { open: string | null; opened: number },
  body: RefObject<HTMLElement | null>,
  scroll: ConversationScroll,
): ThreadHistoryApi {
  const { open, opened } = ui
  const [kept, setState] = useState<State>({ key: null, opened, data: null, thread: null, older: IDLE })
  let state = kept
  // A new detail joins what was read in the same draw: its window alone is never shown between.
  if (state.key !== detail.key || state.opened !== opened || state.data !== detail.data) {
    const { key, data } = detail
    const was = state.key === key && state.opened === opened ? state : null
    const thread = data && follow(was?.thread ?? null, data, scroll.atFoot)
    const same = !!thread && thread.file === was?.thread?.file
    state = { key, opened, data, thread, older: same && was ? was.older : IDLE }
    setState(state)
  }
  const latest = useRef(state)
  useLayoutEffect(() => {
    latest.current = state
  })

  const asking = useRef<AbortController | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: closed, switched or opened again is when to drop it
  useLayoutEffect(
    () => () => {
      asking.current?.abort()
      asking.current = null
    },
    [open, opened],
  )

  const [{ read, look }] = useState(() => {
    async function read(before: number): Promise<void> {
      const { key, thread } = latest.current
      if (asking.current || !key || !thread) return
      const ask = new AbortController()
      asking.current = ask
      const timer = setTimeout(() => ask.abort(), PAGE_TIMEOUT_MS)
      const say = (older: OlderState) => setState(s => (s.key === key ? { ...s, older } : s))
      say({ loading: before, failed: null })
      const page = await api
        .older(key, { before, file: thread.file }, ask.signal)
        .then(p => (p.before === null || p.before < before ? p : null))
        .catch(() => null)
      clearTimeout(timer)
      // Dropped meanwhile: another session, or this one from the start.
      if (asking.current !== ask) return
      if (!page) {
        asking.current = null
        return say({ loading: null, failed: before })
      }
      const box = body.current
      const putBack = box && !scroll.atFoot ? holdPlace(box) : null
      flushSync(() =>
        setState(s =>
          s.key === key && s.thread?.file === thread.file
            ? { ...s, thread: withPage(s.thread, before, page), older: IDLE }
            : s,
        ),
      )
      putBack?.()
      // Only now, with the reader where they were, is it known whether more is near.
      asking.current = null
      look(box, null)
    }

    function look(box: HTMLElement | null, towards: 'up' | 'down' | null): void {
      const { thread, older } = latest.current
      if (!box || asking.current || !thread?.pieces.some(p => p.before !== null)) return
      const before = gapNear(box, towards)
      if (before !== null && before !== older.failed) void read(before)
    }
    return { read, look }
  })

  // In sight without a scroll: a conversation shorter than its box, a page that brought little.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a draw of the thread is when to look
  useEffect(() => {
    if (open !== null) look(body.current, null)
  }, [look, open, body, state])

  const top = useRef(0)
  const scrolled = useCallback(
    (box: HTMLElement) => {
      const moved = box.scrollTop - top.current
      top.current = box.scrollTop
      look(box, moved < 0 ? 'up' : moved > 0 ? 'down' : null)
    },
    [look],
  )
  return { thread: state.thread, older: state.older, scrolled, retry: read }
}

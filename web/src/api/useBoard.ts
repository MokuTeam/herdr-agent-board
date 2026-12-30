// The live board: the event stream plus an uncached snapshot (models/lifecycle.ts), suspended
// while the page is hidden, offline or not drawn (models/drawn.ts) and resumed when it is back.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { drafts } from '../models/drafts.ts'
import { watchDrawn } from '../models/drawn.ts'
import { boardConnection } from '../models/lifecycle.ts'
import { nextRetryMs, remotePage, UNPAIRED } from '../models/remote-page.ts'
import { type CalOpen, listenForCalOpens, listenForReveals, type Reveal } from '../models/reveal.ts'
import { listenForTeamOpens, type TeamOpen } from '../models/team.ts'
import { unsent, watchTyping } from '../models/unsent.ts'
import { listenForThreadOpens, type ThreadOpen } from '../models/work-threads.ts'
import { api, type BoardPayload, isBoardPayload } from './client.ts'

export interface LiveBoard {
  data: BoardPayload | null
  connected: boolean
  /** The connection dropped (or was suspended) since the page loaded: the dot says it reconnects. */
  dropped: boolean
  /** What goes through herdr (a message, going to a session, waking, sleep) also needs fresh herdr data. */
  canMutate: boolean
  /** Edits the board keeps itself (cards, lanes, language, files) need only the board. */
  canEdit: boolean
  /** Opens a new stream and snapshot, unless the page is hidden, offline or not drawn. */
  resume(): void
  /**
   * The last session the board was asked to show (a notification clicked: the stream's `reveal`
   * event), one the board had; `n` tells two asks for the same session apart.
   */
  reveal: Reveal | null
  /** The last calendar event a reminder's Open on the desktop asked for (#335: the stream's `cal-open`). */
  calOpen: CalOpen | null
  /** The last team thread a notification's click asked for (#355: the stream's `team-open`). */
  teamOpen: TeamOpen | null
  /** The last thread `board thread open` or a link outside asked for (#392: the stream's `thread-open`). */
  threadOpen: ThreadOpen | null
  /** The board is of a newer version than the page, which waits with its reload for what is not sent yet (#451). */
  updateWaits: boolean
}

/** ms between two looks at whether what held the reload is sent or removed. */
const UNSENT_LOOK_MS = 1000

const pageAway = () => document.hidden || navigator.onLine === false

export function useBoard(): LiveBoard {
  const [data, setData] = useState<BoardPayload | null>(null)
  const [connected, setConnected] = useState(false)
  const [dropped, setDropped] = useState(false)
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [calOpen, setCalOpen] = useState<CalOpen | null>(null)
  const [teamOpen, setTeamOpen] = useState<TeamOpen | null>(null)
  const [threadOpen, setThreadOpen] = useState<ThreadOpen | null>(null)
  const [updateWaits, setUpdateWaits] = useState(false)
  const resumeRef = useRef<() => void>(() => {})

  useEffect(() => {
    let started = false
    // A fatal EventSource error (such as a 502 when opening the stream) needs a new stream.
    // Retry on desktop and remote pages; EventSource handles its own transient errors.
    let retry: ReturnType<typeof setTimeout> | undefined
    let wait: number | null = null
    const reopen = () => {
      if (retry) return
      wait = nextRetryMs(wait)
      retry = setTimeout(() => {
        retry = undefined
        resumeRef.current()
      }, wait)
    }
    // The board as it came last, before React draws it: a `reveal` right after it goes by it.
    let latest: BoardPayload | null = null
    const connection = boardConnection({
      source: () => {
        // The board whole first, then what changes in it (#1075).
        const stream = new EventSource('/api/events?delta=1')
        // A notification clicked while this page is open (entrypoints/web-open.ts through /api/reveal).
        listenForReveals(stream, () => latest, setReveal)
        listenForCalOpens(stream, setCalOpen)
        listenForTeamOpens(stream, setTeamOpen)
        listenForThreadOpens(stream, setThreadOpen)
        // In a phone's browser: unpaired on the computer, the board says so as it ends the stream.
        if (remotePage()) {
          stream.addEventListener('unpaired', () => dispatchEvent(new Event(UNPAIRED)))
        }
        stream.addEventListener('error', () => {
          if (stream.readyState === EventSource.CLOSED) reopen()
        })
        return stream
      },
      snapshot: signal => api.board(signal),
      readable: isBoardPayload,
      // The page's own files changed (the plugin was updated): load the new page.
      reload: () => location.reload(),
      held() {
        const held = unsent()
        setUpdateWaits(held)
        return held
      },
      data(value) {
        if (!isBoardPayload(value)) return
        const board: BoardPayload = value
        const complete =
          !value.stale &&
          !value.devices?.some(
            d =>
              d.kind !== null &&
              (d.link?.state !== 'online' || !d.payloadAt || !board.items.some(i => i.device === d.id)),
          )
        drafts.observe(value.items, complete)
        latest = value
        setData(value)
      },
      connected(value) {
        setConnected(value)
        if (value) wait = null
        // The first resume closes a stream that never was: that is no drop.
        if (!value && started) setDropped(true)
      },
    })
    // On show but not drawn (a window covered by another one, #333): suspended as while hidden,
    // until a frame comes again (models/drawn.ts).
    let undrawn = false
    const resume = () => {
      if (pageAway() || undrawn) return
      clearTimeout(retry)
      retry = undefined
      connection.resume()
    }
    const suspend = () => connection.suspend()
    const visibility = () => (document.hidden ? suspend() : resume())
    resumeRef.current = resume
    addEventListener('pageshow', resume)
    addEventListener('online', resume)
    addEventListener('offline', suspend)
    document.addEventListener('visibilitychange', visibility)
    const drawn =
      typeof requestAnimationFrame === 'function'
        ? watchDrawn({
            undrawn() {
              undrawn = true
              suspend()
            },
            drawn() {
              undrawn = false
              resume()
            },
          })
        : null
    const stopTyping = watchTyping(document)
    resume()
    started = true
    return () => {
      stopTyping()
      removeEventListener('pageshow', resume)
      removeEventListener('online', resume)
      removeEventListener('offline', suspend)
      document.removeEventListener('visibilitychange', visibility)
      drawn?.stop()
      started = false
      clearTimeout(retry)
      suspend()
    }
  }, [])

  const resume = useCallback(() => resumeRef.current(), [])
  // Nothing holds the page any more: a new stream's first board reloads it. So it never reloads
  // while the board is away, into the browser's error page.
  useEffect(() => {
    if (!updateWaits) return
    const timer = setInterval(() => {
      if (unsent()) return
      setUpdateWaits(false)
      resume()
    }, UNSENT_LOOK_MS)
    return () => clearInterval(timer)
  }, [updateWaits, resume])
  const canMutate = connected && data?.stale === false && data.lastSuccessfulRefreshAt != null
  return useMemo(
    () => ({
      data,
      connected,
      dropped,
      canMutate,
      canEdit: connected,
      resume,
      reveal,
      calOpen,
      teamOpen,
      threadOpen,
      updateWaits,
    }),
    [data, connected, dropped, canMutate, resume, reveal, calOpen, teamOpen, threadOpen, updateWaits],
  )
}

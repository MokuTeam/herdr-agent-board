// Shows a session a notification was about (src/entrypoints/web-open.ts): its sheet, and its card
// in view. Asked through the event stream while the page is open (api/useBoard.ts `reveal`), or by
// the address of a page opened for it (#session=<key>), shown once the board is in.
import { useEffect, useRef } from 'react'
import { useT } from '../i18n/I18nProvider.tsx'
import { revealStep, sessionInHash } from '../models/reveal.ts'
import { sessionTarget } from '../models/session-links.ts'
import { reducedMotion } from '../models/spring.ts'
import { boardLinkOf } from '../models/work-threads.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useLatest } from './useLatest.ts'

export function useReveal(): void {
  const { data, reveal, ui, dispatch, toast } = useBoardContext()
  const t = useT()
  const latest = useLatest({ data, open: ui.open, dispatch, toast, t })
  const pending = useRef<string | null>(null)

  // A folded card only mounts once the sheet opens (#1308).
  useEffect(() => {
    if (ui.open && pending.current === ui.open) scrollToCard(ui.open)
    pending.current = null
  }, [ui.open])

  const ready = !!data
  // Initial address, hash navigation and same-page clicks share one exact lookup, even with threads off.
  useEffect(() => {
    if (!ready) return
    function follow(hash: string) {
      const board = latest.current
      if (!board.data) return
      const key = sessionTarget(hash, board.data)
      if (!key) return board.toast(board.t('link.missingSession'), true)
      // A deliberate link can switch chats. Stream notifications only scroll while a chat is open.
      if (board.open !== key) board.dispatch({ type: 'open', key })
      pending.current = !scrollToCard(key) && board.open !== key ? key : null
    }
    function onHash() {
      const hash = location.hash
      if (!sessionInHash(hash)) return
      history.replaceState(history.state, '', location.pathname + location.search)
      follow(hash)
    }
    function onClick(e: MouseEvent) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href]') : null
      if (!a) return
      const link = boardLinkOf(a.href, location)
      if (!link || !('session' in link)) return
      e.preventDefault()
      e.stopPropagation()
      follow(new URL(a.href, location.origin).hash)
    }
    onHash()
    addEventListener('hashchange', onHash)
    document.addEventListener('click', onClick, true)
    return () => {
      removeEventListener('hashchange', onHash)
      document.removeEventListener('click', onClick, true)
    }
  }, [ready, latest])

  // Told while open.
  useEffect(() => {
    if (reveal) pending.current = show(latest.current, reveal.key)
  }, [reveal, latest])
}

type Board = Pick<ReturnType<typeof useBoardContext>, 'data' | 'dispatch'> & { open: string | null }

function show({ data, open, dispatch }: Board, key: string): string | null {
  const step = revealStep(key, data?.items ?? [], open)
  if (!step) return null
  if (step.openSheet) dispatch({ type: 'open', key })
  return !scrollToCard(key) && step.openSheet ? key : null
}

function scrollToCard(key: string): boolean {
  const card = document.querySelector(`.card[data-key="${CSS.escape(key)}"]`)
  if (!card) return false
  card.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' })
  return true
}

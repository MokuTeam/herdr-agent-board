// Shows a session a notification was about (src/entrypoints/web-open.ts): its sheet, and its card
// in view. Asked through the event stream while the page is open (api/useBoard.ts `reveal`), or by
// the address of a page opened for it (#session=<key>), shown once the board is in.
import { useEffect, useRef } from 'react'
import { revealStep, sessionInHash } from '../models/reveal.ts'
import { reducedMotion } from '../models/spring.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useLatest } from './useLatest.ts'

export function useReveal(): void {
  const { data, reveal, ui, dispatch } = useBoardContext()
  const latest = useLatest({ data, open: ui.open, dispatch })
  const onLoad = useRef<string | null>(null)
  const pending = useRef<string | null>(null)

  // A folded card only mounts once the sheet opens (#1308).
  useEffect(() => {
    if (ui.open && pending.current === ui.open) scrollToCard(ui.open)
    pending.current = null
  }, [ui.open])

  // The page opened for a session: its address says which (read as the page starts)…
  useEffect(() => {
    onLoad.current = sessionInHash(location.hash)
  }, [])
  // …shown once the board is in, and the address forgets it.
  useEffect(() => {
    const key = onLoad.current
    if (!data || !key) return
    onLoad.current = null
    history.replaceState(history.state, '', location.pathname + location.search)
    pending.current = show(latest.current, key)
  }, [data, latest])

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

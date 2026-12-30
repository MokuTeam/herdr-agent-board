// Shows a session a notification was about (src/entrypoints/web-open.ts): its sheet, and its card
// in view. Asked through the event stream while the page is open (api/useBoard.ts `reveal`), or by
// the address of a page opened for it (#session=<key>), shown once the board is in.
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useT } from '../i18n/I18nProvider.tsx'
import { revealStep, sessionInHash } from '../models/reveal.ts'
import { sameTarget } from '../models/sheet.ts'
import { reducedMotion } from '../models/spring.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { chatEditing } from './useBoardKeys.ts'
import { useLatest } from './useLatest.ts'

export function useReveal(): void {
  const board = useBoardContext()
  const { data, reveal, ui, dispatch, toast } = board
  const latest = useLatest(board)
  const t = useT()
  const selectedAt = useRef(0)
  const handled = useRef(0)
  const lastClick = useRef(0)
  const pending = useRef<string | null>(null)
  const onLoad = useRef<string | null>(null)

  useLayoutEffect(() => {
    if (ui.opened) selectedAt.current = Date.now()
    if (ui.open && pending.current === ui.open) scrollToCard(ui.open)
    pending.current = null
  }, [ui.open, ui.opened])

  useEffect(() => {
    onLoad.current = sessionInHash(location.hash)
  }, [])
  useEffect(() => {
    if (!data) return
    const hash = onLoad.current
    if (hash) {
      onLoad.current = null
      history.replaceState(history.state, '', location.pathname + location.search)
      if (!ui.opened && !ui.open) {
        const selected = data.items.find(i => i.key === hash)
        dispatch({ type: 'open', key: hash, selected })
        pending.current = scrollToCard(hash) ? null : hash
        return
      }
    }
    if (!reveal || handled.current === reveal.n) return
    const { key, clickedAt } = reveal
    const item = data.items.find(i => i.key === key)
    if (!item || data.stale) return
    handled.current = reveal.n
    if (clickedAt !== undefined) {
      if (clickedAt <= lastClick.current || clickedAt <= selectedAt.current || clickedAt > Date.now() + 15000) return
      lastClick.current = clickedAt
      if (item.session !== reveal.session || item.device !== reveal.device) {
        toast(t('detail.targetChanged'), true)
        return
      }
    }
    if (ui.open === key) {
      scrollToCard(key)
      return
    }
    const open = () => {
      const current = latest.current
      const live = current.data?.items.find(i => i.key === key)
      if (current.data?.stale || !live || !sameTarget(item, live)) return current.toast(t('detail.targetChanged'), true)
      pending.current = scrollToCard(key) ? null : key
      current.dispatch({ type: 'open', key, selected: live })
    }
    const age = clickedAt === undefined ? Infinity : Date.now() - clickedAt
    if (revealStep(key, data.items, ui.open, age >= 0 && age < 15000, !!ui.open && chatEditing())?.openSheet) open()
    else if (clickedAt !== undefined)
      toast(t('toast.openChat', { name: item.name }), false, { ms: 15000, action: { label: t('ql.open'), run: open } })
    else scrollToCard(key)
  }, [data, reveal, ui.open, ui.opened, dispatch, toast, t, latest])
}

function scrollToCard(key: string): boolean {
  const card = document.querySelector(`.card[data-key="${CSS.escape(key)}"]`)
  if (!card) return false
  card.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'auto' : 'smooth' })
  return true
}

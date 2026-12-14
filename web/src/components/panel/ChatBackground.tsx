import { type PointerEvent, useRef } from 'react'
import { outsidePanelPress, type Press, panelPress } from '../../models/click-away.ts'

// A press that puts away a transient control belongs only to that control.
const busy = () =>
  document.querySelector(
    ':is(.menu, .layout-menu, .ql:not(.term-side), .fork-pop, .rename, .limits-pop, .setup-pop):not([hidden]), #sheet :is(.slash-menu, .slash-hint, .armed, [role="alertdialog"])',
  )

export function ChatBackground({ close }: { close(): void }) {
  const gesture = useRef<{ id: number; down: Press; lifted: boolean } | null>(null)
  const cancel = () => {
    gesture.current = null
  }
  const track = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current
    if (!g || g.id !== e.pointerId || !outsidePanelPress(g.down, e, '.sheet')) cancel()
  }
  return (
    // Keep the shield until click, so lifting a finger cannot activate the card underneath.
    <div
      className="card-window-scrim"
      aria-hidden="true"
      onPointerDown={e => {
        const down = panelPress(e, '.sheet')
        gesture.current = down && e.isPrimary && !busy() ? { id: e.pointerId, down, lifted: false } : null
      }}
      onPointerMove={track}
      onPointerLeave={() => {
        if (!gesture.current?.lifted) cancel()
      }}
      onPointerCancel={cancel}
      onPointerUp={e => {
        track(e)
        // Touch implicitly captures the pointer even when it ends inside the chat.
        if (document.elementFromPoint(e.clientX, e.clientY) !== e.currentTarget) cancel()
        if (gesture.current) gesture.current.lifted = true
      }}
      onWheel={cancel}
      onDragEnter={cancel}
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        cancel()
        e.preventDefault()
      }}
      onClick={e => {
        e.stopPropagation()
        const g = gesture.current
        cancel()
        if (g?.lifted && e.detail && !busy() && outsidePanelPress(g.down, e, '.sheet')) close()
      }}
    />
  )
}

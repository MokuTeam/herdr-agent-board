// Team's emoji picker (components/team/TeamReactions.tsx) for the session's thread and its message box,
// over the button it opens from: on the page itself, for the thread's box would cut it. What is pressed
// or clicked in it stays in it; Escape gives the focus back to the button.
import { type SyntheticEvent, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { EmojiPicker } from '../team/TeamReactions.tsx'

const GAP = 6
const EDGE = 8

const stay = (e: SyntheticEvent) => e.stopPropagation()

export function EmojiPopover({
  anchor,
  side = 'end',
  active,
  onPick,
  onClose,
}: {
  anchor: HTMLElement
  /** The edge it shares with its button: a bubble's corner has the room before it, the message box after it. */
  side?: 'start' | 'end'
  active?: ReadonlySet<string>
  onPick(emoji: string): void
  onClose(): void
}) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const place = () => {
      const el = box.current
      if (!el) return
      const at = anchor.getBoundingClientRect()
      const { width, height } = el.getBoundingClientRect()
      const want = side === 'end' ? at.right - width : at.left
      const left = Math.max(EDGE, Math.min(want, window.innerWidth - width - EDGE))
      // Over the button, held by its foot: a search that finds less makes it shorter.
      const over = at.top - GAP - height >= EDGE
      el.style.left = `${left}px`
      el.style.bottom = over ? `${window.innerHeight - at.top + GAP}px` : 'auto'
      el.style.top = over
        ? 'auto'
        : `${Math.max(EDGE, Math.min(at.bottom + GAP, window.innerHeight - height - EDGE))}px`
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchor, side])
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: it only keeps the picker's own events from the sheet and the board's keys
    <div
      ref={box}
      className="emoji-pop"
      onClick={stay}
      onPointerDown={stay}
      onKeyDown={e => {
        e.stopPropagation()
        if (e.key === 'Escape') anchor.focus()
      }}
    >
      <EmojiPicker {...(active && { active })} ignore={el => anchor.contains(el)} onPick={onPick} onClose={onClose} />
    </div>,
    document.body,
  )
}

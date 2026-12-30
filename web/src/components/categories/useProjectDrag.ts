// Groups have different heights, and an empty group has no row to drop on.
// Measure the visible slots as the panel scrolls, leaving the list itself still.
import { type PointerEvent, type RefObject, useEffect, useRef, useState } from 'react'
import type { BoardCategory, BoardSubLane } from '../../../../src/core/payload.ts'
import { useLatest } from '../../hooks/useLatest.ts'

export type Destination = { group: string; before: string | null; sub?: string }
type Drag = { project: BoardCategory; part?: BoardSubLane | undefined; x: number; y: number; to: Destination | null }

function destination(list: HTMLElement, x: number, y: number, id: string, part?: BoardSubLane): Destination | null {
  const viewport = list.parentElement?.getBoundingClientRect()
  if (!viewport || x < viewport.left || x > viewport.right || y < viewport.top || y > viewport.bottom) return null
  const branch = [...list.querySelectorAll<HTMLElement>('.cat-parts')].find(el => {
    const rect = el.getBoundingClientRect()
    return y >= rect.top && y <= rect.bottom
  })
  // A part can only land in its own list. A project cannot land inside one.
  if (part) {
    if (!branch || branch.dataset.parent !== id || x < branch.getBoundingClientRect().left) return null
    const before = [...branch.querySelectorAll<HTMLElement>('.cat-part.movable')].find(el => {
      const rect = el.getBoundingClientRect()
      return el.dataset.sub !== part.id && y < rect.top + rect.height / 2
    })
    return { group: '', sub: part.id, before: before?.dataset.sub ?? null }
  }
  if (branch && x >= branch.getBoundingClientRect().left) return null
  const sections = [...list.querySelectorAll<HTMLElement>('.cat-section')]
  const section = sections.find(el => y <= el.getBoundingClientRect().bottom + 4) ?? sections.at(-1)
  if (!section) return null
  const before = [...section.querySelectorAll<HTMLElement>('.cat-project.movable')].find(el => {
    const rect = el.getBoundingClientRect()
    return el.dataset.id !== id && y < rect.top + rect.height / 2
  })
  return { group: section.dataset.group ?? '', before: before?.dataset.id ?? null }
}

export function useProjectDrag(
  list: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  move: (project: BoardCategory, to: Destination) => void,
) {
  const [drag, setDrag] = useState<Drag | null>(null)
  const ghost = useRef<HTMLDivElement>(null)
  const release = useRef<(() => void) | null>(null)
  const latest = useLatest(move)
  useEffect(() => {
    if (!enabled) release.current?.()
    return () => release.current?.()
  }, [enabled])

  function start(e: PointerEvent<HTMLButtonElement>, project: BoardCategory, part?: BoardSubLane) {
    const root = list.current
    const scroller = root?.parentElement
    if (!enabled || !root || !scroller || e.button !== 0 || release.current) return
    e.preventDefault()
    const grip = e.currentTarget
    const pointer = e.pointerId
    grip.setPointerCapture(pointer)
    const top = scroller.scrollTop
    let x = e.clientX,
      y = e.clientY,
      frame = 0
    // Pointer motion within a slot need not redraw every project's settings.
    let slot: Destination | null | undefined
    const draw = () => {
      const to = destination(root, x, y, project.id, part)
      if (ghost.current) {
        ghost.current.style.left = `${x + 10}px`
        ghost.current.style.top = `${y - 17}px`
      }
      if (slot !== undefined && slot?.group === to?.group && slot?.before === to?.before) return
      slot = to
      setDrag({ project, part, x, y, to })
    }
    function scroll() {
      if (!scroller) return
      const rect = scroller.getBoundingClientRect()
      const speed = Math.max(-16, Math.min(16, Math.min(0, y - rect.top - 38) + Math.max(0, y - rect.bottom + 38)))
      if (speed && y >= rect.top && y <= rect.bottom) {
        scroller.scrollTop += speed
        draw()
      }
      frame = requestAnimationFrame(scroll)
    }
    function track(ev: globalThis.PointerEvent) {
      if (ev.pointerId !== pointer) return
      x = ev.clientX
      y = ev.clientY
      draw()
    }
    function finish(ev: globalThis.PointerEvent) {
      if (ev.pointerId !== pointer || !root) return
      const to = destination(root, ev.clientX, ev.clientY, project.id, part)
      if (!to) return cancel()
      detach()
      latest.current(project, to)
    }
    function onEscape(ev: KeyboardEvent) {
      if (ev.key !== 'Escape') return
      ev.preventDefault()
      ev.stopPropagation()
      cancel()
    }
    function cancel() {
      detach()
      if (scroller) scroller.scrollTop = top
    }
    function detach() {
      cancelAnimationFrame(frame)
      grip.removeEventListener('pointermove', track)
      grip.removeEventListener('pointerup', finish)
      grip.removeEventListener('lostpointercapture', cancel)
      window.removeEventListener('keydown', onEscape, true)
      window.removeEventListener('blur', cancel)
      if (grip.hasPointerCapture(pointer)) grip.releasePointerCapture(pointer)
      release.current = null
      setDrag(null)
    }
    release.current = cancel
    grip.addEventListener('pointermove', track)
    grip.addEventListener('pointerup', finish)
    grip.addEventListener('lostpointercapture', cancel)
    window.addEventListener('keydown', onEscape, true)
    window.addEventListener('blur', cancel)
    draw()
    frame = requestAnimationFrame(scroll)
  }
  return { drag, start, ghost }
}

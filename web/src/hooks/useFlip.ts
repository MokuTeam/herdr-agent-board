// Every change of place animates with a spring from where the card is on screen (FLIP): the
// cards are measured right before React commits (during the render, the DOM still the old one),
// and after the commit each card that moved starts from where it was, a spring in flight
// included, and springs into its new place. New cards materialize with a little scale and fade.
import { type RefObject, useLayoutEffect, useRef } from 'react'
import { appearing } from '../models/board-view.ts'
import { reducedMotion, Spring } from '../models/spring.ts'

/** The springs of a card's offset from its layout place. */
interface Motion {
  x: Spring
  y: Spring
  apply(): void
}

const NO_ALIASES: ReadonlyMap<string, string> = new Map()

/** The cards in the board by key (the drag's ghost is outside it). */
function cardsIn(root: HTMLElement): Map<string, HTMLElement> {
  const cards = new Map<string, HTMLElement>()
  for (const el of root.querySelectorAll<HTMLElement>('.card[data-key]'))
    if (el.dataset.key) cards.set(el.dataset.key, el)
  return cards
}

/** Where every card on show is on screen now; nothing with reduced motion. */
function measure(root: HTMLElement | null): Map<string, DOMRect> {
  const rects = new Map<string, DOMRect>()
  if (!root || reducedMotion.matches) return rects
  for (const [key, el] of cardsIn(root))
    if (el.isConnected && el.offsetParent) rects.set(key, el.getBoundingClientRect())
  return rects
}

function motionOf(el: HTMLElement, motions: WeakMap<HTMLElement, Motion>): Motion {
  const known = motions.get(el)
  if (known) return known
  const apply = () => {
    if (!x.moving && !y.moving && !x.value && !y.value) {
      el.style.transform = ''
      el.classList.remove('moving')
    } else el.style.transform = `translate3d(${x.value}px, ${y.value}px, 0)`
  }
  const x: Spring = new Spring({ damping: 1, response: 0.42, precision: 0.2, onUpdate: apply, onRest: apply })
  const y: Spring = new Spring({ damping: 1, response: 0.42, precision: 0.2, onUpdate: apply, onRest: apply })
  const motion = { x, y, apply }
  motions.set(el, motion)
  return motion
}

export interface FlipCardRect {
  el: HTMLElement
  id: string
  left: number
  top: number
  width: number
  height: number
  slide: number
  lift: number
}

export interface FlipSnapshot {
  time: number
  scrollX: number
  scrollY: number
  cards: FlipCardRect[]
}

export interface FlipObserver {
  beforeWrite?(): void
  afterWrite(snap: FlipSnapshot): void
}

const flipObservers = new Set<FlipObserver>()

/** Subscribe to post-commit FLIP card rects so effect layers avoid duplicate layout reads (#1261). */
export function observeFlip(observer: FlipObserver): () => void {
  flipObservers.add(observer)
  return () => {
    flipObservers.delete(observer)
  }
}

/** Cards that changed place start from where they were on screen and spring into the new one. */
function flip(cards: Map<string, HTMLElement>, first: Map<string, DOMRect>, motions: WeakMap<HTMLElement, Motion>) {
  // A column can move dozens of frosted cards together. Read every destination before the
  // first style change, or the next card can make the browser recalculate all that styling.
  const moving: { el: HTMLElement; dx: number; dy: number }[] = []
  const capture = flipObservers.size > 0 && !reducedMotion.matches
  let canSnap = capture
  let scrollX = 0
  let scrollY = 0
  const snapCards: FlipCardRect[] = []
  if (canSnap) {
    scrollX = window.scrollX || 0
    scrollY = window.scrollY || 0
    for (const el of cards.values()) {
      if (el.style.scale !== '') {
        canSnap = false
        break
      }
    }
  }
  if (canSnap) {
    for (const [key, el] of cards) {
      if (!el.offsetParent) continue
      const after = el.getBoundingClientRect()
      const m = motions.get(el)
      const oldX = m ? m.x.value : 0
      const oldY = m ? m.y.value : 0
      const before = first.get(key)
      if (before) {
        const dx = before.left - after.left
        const dy = before.top - after.top
        if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) moving.push({ el, dx, dy })
      }
      if (!el.classList.contains('placeholder')) {
        snapCards.push({
          el,
          id: key,
          left: after.left + scrollX - oldX,
          top: after.top + scrollY - oldY,
          width: after.width,
          height: after.height,
          slide: oldX,
          lift: oldY,
        })
      }
    }
    for (const obs of flipObservers) obs.beforeWrite?.()
  } else {
    for (const [key, before] of first) {
      const el = cards.get(key)
      if (!el?.offsetParent) continue
      const after = el.getBoundingClientRect()
      const dx = before.left - after.left
      const dy = before.top - after.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      moving.push({ el, dx, dy })
    }
  }
  for (const { el, dx, dy } of moving) {
    const m = motionOf(el, motions)
    el.classList.add('moving')
    m.x.value += dx
    m.y.value += dy
    m.apply() // this frame already, or it would flash at its new place
    m.x.to(0)
    m.y.to(0)
  }
  if (canSnap) {
    for (let i = 0; i < snapCards.length; i++) {
      const sc = snapCards[i]
      if (!sc) continue
      const m = motions.get(sc.el)
      if (m && (m.x.moving || m.y.moving || m.x.value || m.y.value)) {
        sc.slide = m.x.value
        sc.lift = m.y.value
      } else {
        sc.slide = 0
        sc.lift = 0
      }
    }
    const snap: FlipSnapshot = { time: performance.now(), scrollX, scrollY, cards: snapCards }
    for (const obs of flipObservers) obs.afterWrite(snap)
  }
}

/** A new card (or schedule entry) materializes: a little scale and fade, critically damped. */
export function appear(el: HTMLElement): void {
  if (reducedMotion.matches) return
  const s = new Spring({
    value: 0,
    damping: 1,
    response: 0.35,
    precision: 0.002,
    onUpdate: v => {
      el.style.opacity = String(v)
      el.style.scale = String(0.96 + 0.04 * v)
    },
    onRest: () => {
      el.style.opacity = ''
      el.style.scale = ''
    },
  })
  s.to(1)
}

/**
 * FLIP for the cards inside `container`; `keys` are the cards rendered. `aliases` (a card's key ->
 * the key of a card it takes over on screen) keep a takeover from materializing anew. `comeBack`:
 * a new card that arrives its own way (back from the archive, out of its button) — true when it did.
 */
export function useFlip(
  container: RefObject<HTMLElement | null>,
  keys: string[],
  aliases: ReadonlyMap<string, string> = NO_ALIASES,
  comeBack?: (key: string, el: HTMLElement) => boolean,
  appearLimit = Infinity,
): void {
  const motions = useRef(new WeakMap<HTMLElement, Motion>())
  const shown = useRef<ReadonlySet<string> | null>(null)
  const first = useRef(new Map<string, DOMRect>())
  // Before the commit: React has not touched the DOM yet, so this is where the cards are now.
  first.current = measure(container.current)

  useLayoutEffect(() => {
    const root = container.current
    if (!root) return
    const cards = cardsIn(root)
    flip(cards, first.current, motions.current)
    // Archive returns have their own motion even when a large batch skips the fade.
    const added = appearing(keys, shown.current, aliases)
    for (const key of added) {
      const el = cards.get(key)
      if (el && !comeBack?.(key, el) && added.length <= appearLimit) appear(el)
    }
    shown.current = new Set(keys)
    // React writes `class` whole when it changes: a card still in flight keeps `moving`.
    for (const el of cards.values()) {
      const m = motions.current.get(el)
      if (m && (m.x.moving || m.y.moving)) el.classList.add('moving')
    }
  })
}

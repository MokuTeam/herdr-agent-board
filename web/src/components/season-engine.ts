// The same clock, power budget and visibility/input lifecycle for every season. A renderer
// returns false when even its last particles have settled. No React render per frame.
import { SeasonClock } from '../models/season-clock.ts'
import { IDLE_TIMEOUT_MS, MAX_DT, shouldAnimateSnow } from '../models/season-pace.ts'
import { PHONE_QUERY } from '../models/winter-choice.ts'
import { slowFrames } from '../state/snow.ts'
import { seasonTier } from './season-tier.ts'

// These dimensions are part of the renderer. If a phone misses snow.css, an in-flow
// canvas as tall as the page would increase its own next measurement indefinitely (#1262).
export const seasonAnchor = { position: 'relative', height: 0, pointerEvents: 'none' } as const
export const seasonSheet = { position: 'absolute', top: 0, left: 0, overflow: 'hidden' } as const
// As wide as window.innerWidth, which the effects are drawn for: 100% leaves out the scroll bar, and
// ice that moved with its card lay up to a scroll bar's width left of its place (#1636).
export const seasonViewport = { position: 'fixed', inset: 0, width: '100vw', height: '100%' } as const

const coarsePointer = () => window.matchMedia?.('(any-pointer: coarse)')
export const touchScreen = () => coarsePointer()?.matches

/** The low-latency path can bypass normal compositing on Android. Even full-quality
 * effects over a touch screen need the browser to blend the cards and the transparent pixels. */
export function seasonContext(canvas: HTMLCanvasElement) {
  return canvas.getContext('2d', { alpha: true, desynchronized: !touchScreen() })
}

export type WinterContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

// Let the compositor scroll the ice and heaps independently of falling flakes on touch
// screens. A reduced-motion change can reuse a node, but it can only be transferred once.
const surfaces = new WeakMap<HTMLCanvasElement, OffscreenCanvas>()

export function backingSurface(element: HTMLCanvasElement) {
  return surfaces.get(element) ?? element
}

export function winterSurface(element: HTMLCanvasElement) {
  let canvas = surfaces.get(element)
  if (!canvas && touchScreen() && window.OffscreenCanvasRenderingContext2D && element.transferControlToOffscreen) {
    try {
      canvas = element.transferControlToOffscreen()
      surfaces.set(element, canvas)
    } catch {
      // Some browsers expose the API but refuse a transfer after a context was bound.
    }
  }
  // A 0 × 0 OffscreenCanvas submits no frame. Chromium then holds the old full-size
  // image and can flash it on wake. A single transparent pixel replaces that image.
  if (canvas) return { canvas, ctx: canvas.getContext('2d', { alpha: true }), emptySize: 1 }
  return { canvas: element, ctx: seasonContext(element), emptySize: 0 }
}

export function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return false
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'dark') return true
  if (explicit === 'light') return false
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

const inputs = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove', 'focus']

/**
 * Where an element lies in the document by the layout alone: a card that scales in, flies to a new
 * place or is dragged has a transform, and its effects belong where the card comes to rest.
 */
export function placeOf(
  el: HTMLElement,
  cache?: Map<HTMLElement, { left: number; top: number }>,
): { left: number; top: number } {
  if (cache) {
    const hit = cache.get(el)
    if (hit) return hit
    const parent = el.offsetParent as HTMLElement | null
    const base = parent ? placeOf(parent, cache) : null
    const pos = { left: el.offsetLeft + (base ? base.left : 0), top: el.offsetTop + (base ? base.top : 0) }
    cache.set(el, pos)
    return pos
  }
  let left = 0
  let top = 0
  for (let at: HTMLElement | null = el; at; at = at.offsetParent as HTMLElement | null) {
    left += at.offsetLeft
    top += at.offsetTop
  }
  return { left, top }
}

interface Renderer {
  wind?: boolean
  snow?: boolean
  enabled(): boolean
  light(): boolean
  auto(): boolean
  /** A dry winter wakes only for the brush, flying ice and snowblower. */
  needsFrame?(): boolean
  reduced: boolean
  frame(now: number, dt: number, awake: boolean, scrollX: number, scrollY: number): boolean | 'worker'
  show?(): void
  hide?(): void
  unlock?(): void
}

export function seasonEngine(canvas: HTMLCanvasElement, renderer: Renderer) {
  const touch = coarsePointer()
  const phone = window.matchMedia?.(PHONE_QUERY)
  // useFlip keeps the class until the springs settle. The live collection
  // follows newly mounted cards without measuring the board on each tick.
  const moving = renderer.snow ? document.getElementsByClassName('card moving') : null
  const clock = new SeasonClock(
    !renderer.reduced && seasonTier().software,
    () =>
      !!(touch?.matches || phone?.matches || (moving && (moving[0] || document.body.classList.contains('dragging')))),
    renderer.snow ? 'snow' : renderer.wind ? 'wind' : undefined,
    () => !!(touch?.matches || phone?.matches),
  )
  const root = document.documentElement
  let request = 0
  let idleTimer = 0
  let lastInput = performance.now()
  let disposed = false

  function awake(now: number) {
    return (
      now >= clock.restUntil &&
      shouldAnimateSnow({
        enabled: renderer.enabled(),
        hidden: document.hidden,
        idleMs: now - lastInput,
        reducedMotion: renderer.reduced,
      })
    )
  }

  function tick(now: number) {
    request = 0
    if (disposed || document.hidden) return
    const x = window.scrollX || 0
    const y = window.scrollY || 0
    const choice = clock.frame(now, x, y, renderer.light(), renderer.auto(), performance.now() - now)
    if (choice === 'light') slowFrames.set(true)
    if (choice === 'retry') {
      console.debug('Seasons: trying full effects again')
      slowFrames.set(false)
    }
    if (choice === 'rest') root.dataset.snowRest = '1'
    const dt = clock.gap ? Math.min(clock.gap / 1000, MAX_DT) : 1 / 60
    const next = renderer.frame(now, dt, awake(now), x, y)
    if (!next || disposed) canvas.hidden = true
    else if (next === 'worker') {
      // The worker draws independently. Wake the page for the idle fade or on input.
      idleTimer = window.setTimeout(
        () => {
          idleTimer = 0
          clock.resume()
          request = requestAnimationFrame(tick)
        },
        lastInput + IDLE_TIMEOUT_MS - performance.now(),
      )
    } else request = requestAnimationFrame(tick)
  }

  function start() {
    if (request || disposed || renderer.reduced || document.hidden) return
    // Disabled renderers may still have a short fade to finish.
    if (renderer.enabled() && !awake(performance.now())) return
    if (renderer.enabled() && renderer.needsFrame?.() === false) {
      if (!canvas.hidden) canvas.hidden = true
      return
    }
    if (idleTimer) {
      window.clearTimeout(idleTimer)
      idleTimer = 0
    }
    delete root.dataset.snowRest
    canvas.hidden = false
    clock.resume()
    request = requestAnimationFrame(tick)
  }

  function wake(e?: Event) {
    const now = performance.now()
    const scroll = e?.type === 'wheel' || e?.type === 'touchmove'
    if (scroll && request) clock.gesture(now)
    if ((e?.type === 'pointermove' || scroll) && (request || idleTimer) && now - lastInput < 1000) return
    lastInput = now
    if (e?.type === 'pointerdown' || e?.type === 'keydown') renderer.unlock?.()
    start()
  }

  function stop() {
    if (idleTimer) window.clearTimeout(idleTimer)
    idleTimer = 0
    if (request) cancelAnimationFrame(request)
    request = 0
    clock.resume()
    renderer.hide?.()
  }

  function visibility() {
    if (document.hidden) {
      stop()
      // Back in the middle of a rest nothing is drawn, and the last picture would stay over the page (#1636).
      if (!renderer.reduced) canvas.hidden = true
    } else {
      clock.resume()
      renderer.show?.()
      wake()
    }
  }

  if (!renderer.reduced) for (const event of inputs) window.addEventListener(event, wake, { passive: true })
  document.addEventListener('visibilitychange', visibility)
  return {
    clock,
    start,
    wake,
    get running() {
      return request !== 0
    },
    dispose() {
      disposed = true
      stop()
      slowFrames.set(false)
      delete root.dataset.snowRest
      for (const event of inputs) window.removeEventListener(event, wake)
      document.removeEventListener('visibilitychange', visibility)
    },
  }
}

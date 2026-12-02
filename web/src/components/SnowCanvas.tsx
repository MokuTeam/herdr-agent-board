// Full-viewport snowfall overlay (pointer-events: none): soft depth-layered flakes, rounded
// card-top snowdrifts with edge spill, theme-aware shading, zero per-frame layout reads, and
// automatic pause on hidden tabs, idle windows, or prefers-reduced-motion.

import { useEffect, useRef, useState } from 'react'
import {
  CARD_EDGE_INSET,
  type CardPile,
  type CardRect,
  createSnowWorld,
  flakeOpacity,
  IDLE_TIMEOUT_MS,
  resolveSnowEnabled,
  SNOW_KEY,
  type SnowWorld,
  seedStaticSnow,
  shouldAnimateSnow,
  stepSnow,
  syncCardRects,
} from '../models/snow.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { storage } from '../state/storage.ts'
import { Store, useStore } from '../state/store.ts'

const snowRev = new Store(0)

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)')
    setReduced(mql.matches)
    const onChange = () => setReduced(mql.matches)
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }, [])
  return reduced
}

/** Persist the Snow toggle for this browser and notify subscribers immediately. */
export function setSnowEnabled(enabled: boolean): void {
  storage.set(SNOW_KEY, enabled ? '1' : '0')
  snowRev.set(snowRev.get() + 1)
}

/** Reactive snow preference: explicit localStorage choice, else winter default unless reduced motion. */
export function useSnowEnabled(): boolean {
  useStore(snowRev)
  const reducedMotion = useReducedMotion()
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SNOW_KEY) snowRev.set(snowRev.get() + 1)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])
  return resolveSnowEnabled(storage.read(SNOW_KEY), { reducedMotion })
}

function isDarkTheme(): boolean {
  if (typeof document === 'undefined') return false
  const explicit = document.documentElement.dataset.theme
  if (explicit === 'dark') return true
  if (explicit === 'light') return false
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

function makeFlakeSprite(dark: boolean): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const size = 32
  const off = document.createElement('canvas')
  off.width = size
  off.height = size
  const ctx = off.getContext('2d')
  if (!ctx) return null
  const c = size / 2
  const grad = ctx.createRadialGradient(c, c, 0, c, c, c)
  if (dark) {
    grad.addColorStop(0, 'rgba(246, 250, 255, 1)')
    grad.addColorStop(0.45, 'rgba(232, 242, 255, 0.72)')
    grad.addColorStop(1, 'rgba(210, 228, 255, 0)')
  } else {
    grad.addColorStop(0, 'rgba(132, 170, 216, 0.94)')
    grad.addColorStop(0.42, 'rgba(160, 194, 232, 0.72)')
    grad.addColorStop(1, 'rgba(188, 214, 242, 0)')
  }
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, size, size)
  return off
}

function traceSmoothCurve(ctx: CanvasRenderingContext2D, pts: readonly { x: number; y: number }[]): void {
  if (pts.length < 2) return
  const first = pts[0]
  if (!first) return
  ctx.moveTo(first.x, first.y)
  for (let i = 1; i < pts.length - 1; i++) {
    const cur = pts[i]
    const next = pts[i + 1]
    if (!cur || !next) continue
    const midX = (cur.x + next.x) * 0.5
    const midY = (cur.y + next.y) * 0.5
    ctx.quadraticCurveTo(cur.x, cur.y, midX, midY)
  }
  const last = pts[pts.length - 1]
  if (last) ctx.lineTo(last.x, last.y)
}

function drawPile(ctx: CanvasRenderingContext2D, rect: CardRect, pile: CardPile, dark: boolean): void {
  const bins = pile.bins
  const n = bins.length
  if (n === 0) return

  let maxH = 0
  for (let i = 0; i < n; i++) {
    const h = bins[i] ?? 0
    if (h > maxH) maxH = h
  }
  if (maxH < 0.25) return

  const innerLeft = rect.left + CARD_EDGE_INSET
  const innerWidth = Math.max(1, rect.width - CARD_EDGE_INSET * 2)
  const baseY = rect.top + 0.6
  const pts: { x: number; y: number }[] = [{ x: rect.left + 3, y: baseY }]
  for (let i = 0; i < n; i++) {
    const x = innerLeft + ((i + 0.5) / n) * innerWidth
    const y = rect.top - (bins[i] ?? 0)
    pts.push({ x, y })
  }
  pts.push({ x: rect.right - 3, y: baseY })

  ctx.save()
  ctx.beginPath()
  traceSmoothCurve(ctx, pts)
  ctx.closePath()

  const grad = ctx.createLinearGradient(0, rect.top - maxH, 0, baseY)
  if (dark) {
    grad.addColorStop(0, 'rgba(244, 248, 255, 0.92)')
    grad.addColorStop(1, 'rgba(206, 220, 242, 0.76)')
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)'
    ctx.shadowBlur = 2
    ctx.shadowOffsetY = 1
  } else {
    grad.addColorStop(0, 'rgba(248, 252, 255, 0.98)')
    grad.addColorStop(0.6, 'rgba(216, 230, 246, 0.94)')
    grad.addColorStop(1, 'rgba(184, 208, 234, 0.9)')
    ctx.shadowColor = 'rgba(72, 108, 152, 0.22)'
    ctx.shadowBlur = 3
    ctx.shadowOffsetY = 1
  }
  ctx.fillStyle = grad
  ctx.fill()

  // Specular top crest rim without base stroke so the drift blends onto the card top edge.
  ctx.shadowBlur = 0
  ctx.shadowOffsetY = 0
  ctx.beginPath()
  traceSmoothCurve(ctx, pts)
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.85)' : 'rgba(132, 166, 208, 0.58)'
  ctx.lineWidth = dark ? 0.75 : 0.9
  ctx.stroke()
  ctx.restore()
}

function renderWorld(
  ctx: CanvasRenderingContext2D,
  world: SnowWorld,
  sprite: HTMLCanvasElement | null,
  dark: boolean,
  dpr: number,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, world.width, world.height)

  // Far background flakes first (behind piles for subtle parallax).
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f || f.depth >= 0.45) continue
    const alpha = flakeOpacity(f, world.height)
    if (alpha <= 0.01) continue
    drawFlake(ctx, f.x, f.y, f.radius, alpha, sprite, dark)
  }

  for (let i = 0; i < world.rects.length; i++) {
    const rect = world.rects[i]
    if (!rect || rect.top < world.toolbarBottom || rect.top > world.height + 16) continue
    const pile = world.piles.get(rect.id)
    if (pile) drawPile(ctx, rect, pile, dark)
  }

  // Mid and foreground flakes in front of piles.
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f || f.depth < 0.45) continue
    const alpha = flakeOpacity(f, world.height)
    if (alpha <= 0.01) continue
    drawFlake(ctx, f.x, f.y, f.radius, alpha, sprite, dark)
  }
}

function drawFlake(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  alpha: number,
  sprite: HTMLCanvasElement | null,
  dark: boolean,
): void {
  ctx.globalAlpha = alpha
  if (sprite) {
    const d = radius * 2.4
    ctx.drawImage(sprite, x - d * 0.5, y - d * 0.5, d, d)
  } else {
    ctx.fillStyle = dark ? '#eef4ff' : '#9abbe0'
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

export function SnowCanvas() {
  const enabled = useSnowEnabled()
  const reducedMotion = useReducedMotion()
  const { data, ui, dropped } = useBoardContext()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const measureTriggerRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!enabled) return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = window.innerWidth || 0
    const height = window.innerHeight || 0
    canvas.width = Math.max(1, Math.floor(width * dpr))
    canvas.height = Math.max(1, Math.floor(height * dpr))

    const world = createSnowWorld(width, height, { prefill: !reducedMotion })
    let dark = isDarkTheme()
    let sprite = makeFlakeSprite(dark)
    let rafId = 0
    let lastFrameAt = 0
    let lastInputAt = performance.now()
    let measureQueued = false
    let disposed = false

    const drawStatic = () => {
      seedStaticSnow(world)
      renderWorld(ctx, world, sprite, dark, dpr)
    }

    const measureCards = () => {
      measureQueued = false
      if (disposed) return
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2)
      const nextW = window.innerWidth || 0
      const nextH = window.innerHeight || 0
      if (nextDpr !== dpr || nextW !== world.width || nextH !== world.height) {
        dpr = nextDpr
        world.width = nextW
        world.height = nextH
        canvas.width = Math.max(1, Math.floor(nextW * dpr))
        canvas.height = Math.max(1, Math.floor(nextH * dpr))
      }

      const toolbarBottom = document.querySelector('.toolbar')?.getBoundingClientRect().bottom ?? 0
      const rects: CardRect[] = []
      const cards = document.querySelectorAll<HTMLElement>('#board .card:not(.placeholder)')
      for (let i = 0; i < cards.length; i++) {
        const el = cards[i]
        if (!el) continue
        const id = el.dataset.key
        if (!id) continue
        const r = el.getBoundingClientRect()
        if (r.width < 20 || r.height < 10) continue
        rects.push({ id, left: r.left, right: r.right, top: r.top, width: r.width })
      }
      syncCardRects(world, rects, toolbarBottom)
      if (reducedMotion) drawStatic()
    }

    const scheduleMeasure = () => {
      if (disposed || measureQueued) return
      measureQueued = true
      queueMicrotask(measureCards)
    }
    measureTriggerRef.current = scheduleMeasure

    const tick = (now: number) => {
      rafId = 0
      if (disposed) return
      const idleMs = now - lastInputAt
      if (!shouldAnimateSnow({ enabled: true, hidden: document.hidden, idleMs, reducedMotion })) {
        lastFrameAt = 0
        return
      }
      const dt = lastFrameAt ? (now - lastFrameAt) / 1000 : 1 / 60
      lastFrameAt = now
      stepSnow(world, dt)
      renderWorld(ctx, world, sprite, dark, dpr)
      rafId = requestAnimationFrame(tick)
    }

    const ensureRunning = () => {
      if (disposed || reducedMotion || rafId !== 0) return
      const now = performance.now()
      if (!shouldAnimateSnow({ enabled: true, hidden: document.hidden, idleMs: now - lastInputAt, reducedMotion })) {
        return
      }
      lastFrameAt = 0
      rafId = requestAnimationFrame(tick)
    }

    const stopLoop = () => {
      if (rafId !== 0) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      lastFrameAt = 0
    }

    const onInput = (e: Event) => {
      const now = performance.now()
      if (e.type === 'pointermove' && rafId !== 0 && now - lastInputAt < 1000) return
      lastInputAt = now
      ensureRunning()
    }

    const onScrollOrResize = () => {
      const now = performance.now()
      lastInputAt = now
      scheduleMeasure()
      ensureRunning()
    }

    const onVisibility = () => {
      if (document.hidden) {
        stopLoop()
      } else {
        lastInputAt = performance.now()
        scheduleMeasure()
        ensureRunning()
      }
    }

    const refreshTheme = () => {
      const nextDark = isDarkTheme()
      if (nextDark === dark) return
      dark = nextDark
      sprite = makeFlakeSprite(dark)
      if (reducedMotion) renderWorld(ctx, world, sprite, dark, dpr)
    }

    measureCards()
    if (!reducedMotion) {
      ensureRunning()
    }

    const observer = new MutationObserver(refreshTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const schemeMql = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    schemeMql?.addEventListener?.('change', refreshTheme)

    let layoutResize: ResizeObserver | null = null
    if (typeof ResizeObserver === 'function') {
      layoutResize = new ResizeObserver(scheduleMeasure)
      for (const el of [
        document.getElementById('board'),
        document.querySelector('.page'),
        document.querySelector('.toolbar'),
      ]) {
        if (el) layoutResize.observe(el)
      }
    }

    const idleCheck = setInterval(() => {
      if (rafId !== 0 && performance.now() - lastInputAt >= IDLE_TIMEOUT_MS) stopLoop()
    }, 15_000)

    window.addEventListener('resize', onScrollOrResize, { passive: true })
    window.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true })
    window.addEventListener('pointerdown', onInput, { passive: true })
    window.addEventListener('pointermove', onInput, { passive: true })
    window.addEventListener('keydown', onInput, { passive: true })
    window.addEventListener('wheel', onInput, { passive: true })
    window.addEventListener('touchstart', onInput, { passive: true })
    window.addEventListener('focus', onInput, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      disposed = true
      measureTriggerRef.current = null
      stopLoop()
      clearInterval(idleCheck)
      observer.disconnect()
      schemeMql?.removeEventListener?.('change', refreshTheme)
      layoutResize?.disconnect()
      window.removeEventListener('resize', onScrollOrResize)
      window.removeEventListener('scroll', onScrollOrResize, { capture: true })
      window.removeEventListener('pointerdown', onInput)
      window.removeEventListener('pointermove', onInput)
      window.removeEventListener('keydown', onInput)
      window.removeEventListener('wheel', onInput)
      window.removeEventListener('touchstart', onInput)
      window.removeEventListener('focus', onInput)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, reducedMotion])

  // Coalesced re-measure when board items, banners, or filters change without polling in rAF.
  // biome-ignore lint/correctness/useExhaustiveDependencies: board layout inputs trigger re-measurement
  useEffect(() => {
    if (!enabled) return
    measureTriggerRef.current?.()
  }, [enabled, data, dropped, ui.filter, ui.sleepers, ui.column, ui.query])

  if (!enabled) return null

  return (
    <canvas
      ref={canvasRef}
      className="snow-canvas"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        zIndex: 15,
        pointerEvents: 'none',
        userSelect: 'none',
      }}
    />
  )
}

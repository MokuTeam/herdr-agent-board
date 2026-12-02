// Full-viewport snowfall overlay (pointer-events: none): 3 depth-layered soft round sprites,
// fade-in/out, thin translucent card-top snowdrifts, shake-off burst on card move, done snow cap
// with soft corner overhangs and one-time glint, zero per-frame layout reads, and automatic pause
// on hidden tabs, idle windows, or prefers-reduced-motion.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  CARD_EDGE_INSET,
  type CardCol,
  type CardPile,
  type CardRect,
  createSnowWorld,
  FADE_IN_SEC,
  FADE_OUT_SEC,
  type FlakeLayer,
  flakeOpacity,
  frostTransitionFrom,
  IDLE_TIMEOUT_MS,
  resolveSnowEnabled,
  SNOW_KEY,
  type SnowWorld,
  seedStaticSnow,
  shouldAnimateSnow,
  smoothFade,
  stepFade,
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

type SpriteTriple = readonly [HTMLCanvasElement | null, HTMLCanvasElement | null, HTMLCanvasElement | null]

function makeLayerSprite(dark: boolean, layer: FlakeLayer): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const size = 40
  const off = document.createElement('canvas')
  off.width = size
  off.height = size
  const ctx = off.getContext('2d')
  if (!ctx) return null

  const c = size * 0.5
  const coreStop = layer === 0 ? 0.32 : layer === 1 ? 0.46 : 0.56
  const midStop = layer === 0 ? 0.68 : layer === 1 ? 0.74 : 0.78

  if (dark) {
    const outer = size * 0.35
    const grad = ctx.createRadialGradient(c, c, 0, c, c, outer)
    grad.addColorStop(0, 'rgba(255, 255, 255, 1)')
    grad.addColorStop(coreStop, 'rgba(255, 255, 255, 0.96)')
    grad.addColorStop(midStop, 'rgba(246, 250, 255, 0.56)')
    grad.addColorStop(1, 'rgba(240, 246, 255, 0)')
    ctx.fillStyle = grad
    ctx.beginPath()
    ctx.arc(c, c, outer, 0, Math.PI * 2)
    ctx.fill()
    return off
  }

  // Light theme: smaller outer fraction (0.30) gives ample canvas padding for a soft cool downward
  // shadow crescent underneath an upward-shifted bright white snow disc so it reads on #fff / #f5f5f5
  // without a hard ring outline.
  const outer = size * 0.3
  const shadowY = c + 3.0
  const shadowR = outer * 1.16
  const sgrad = ctx.createRadialGradient(c, shadowY, 0, c, shadowY, shadowR)
  sgrad.addColorStop(0, 'rgba(60, 92, 138, 0.78)')
  sgrad.addColorStop(0.48, 'rgba(82, 114, 158, 0.5)')
  sgrad.addColorStop(0.82, 'rgba(106, 136, 178, 0.18)')
  sgrad.addColorStop(1, 'rgba(124, 152, 190, 0)')
  ctx.fillStyle = sgrad
  ctx.beginPath()
  ctx.arc(c, shadowY, shadowR, 0, Math.PI * 2)
  ctx.fill()

  const snowY = c - 0.6
  const grad = ctx.createRadialGradient(c, snowY, 0, c, snowY, outer)
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)')
  grad.addColorStop(coreStop, 'rgba(248, 252, 255, 0.98)')
  grad.addColorStop(midStop, 'rgba(216, 232, 250, 0.8)')
  grad.addColorStop(1, 'rgba(202, 222, 246, 0)')
  ctx.fillStyle = grad
  ctx.beginPath()
  ctx.arc(c, snowY, outer, 0, Math.PI * 2)
  ctx.fill()
  return off
}

function makeFlakeSprites(dark: boolean): SpriteTriple {
  return [makeLayerSprite(dark, 0), makeLayerSprite(dark, 1), makeLayerSprite(dark, 2)]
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

function traceDoneCapPath(ctx: CanvasRenderingContext2D, rect: CardRect, bins: readonly number[]): void {
  const n = bins.length
  const innerLeft = rect.left + CARD_EDGE_INSET
  const innerWidth = Math.max(1, rect.width - CARD_EDGE_INSET * 2)
  const pts: { x: number; y: number }[] = [
    { x: rect.left - 3.0, y: rect.top + 4.4 },
    { x: rect.left + 1.5, y: rect.top - 1.4 },
  ]
  for (let i = 0; i < n; i++) {
    pts.push({
      x: innerLeft + ((i + 0.5) / n) * innerWidth,
      y: rect.top - (bins[i] ?? 0),
    })
  }
  pts.push({ x: rect.right - 1.5, y: rect.top - 1.4 })
  pts.push({ x: rect.right + 3.0, y: rect.top + 4.4 })

  ctx.beginPath()
  traceSmoothCurve(ctx, pts)
  ctx.quadraticCurveTo(rect.right - 0.5, rect.top + 5.2, rect.right - 7, rect.top + 2.2)
  ctx.lineTo(rect.left + 7, rect.top + 2.2)
  ctx.quadraticCurveTo(rect.left + 0.5, rect.top + 5.2, rect.left - 3.0, rect.top + 4.4)
  ctx.closePath()
}

function drawPile(
  ctx: CanvasRenderingContext2D,
  rect: CardRect,
  pile: CardPile,
  dark: boolean,
  masterAlpha: number,
): void {
  const bins = pile.bins
  const n = bins.length
  if (n === 0 || masterAlpha <= 0.01) return

  let maxH = 0
  for (let i = 0; i < n; i++) {
    const h = bins[i] ?? 0
    if (h > maxH) maxH = h
  }
  if (maxH < 0.2) return

  const innerLeft = rect.left + CARD_EDGE_INSET
  const innerWidth = Math.max(1, rect.width - CARD_EDGE_INSET * 2)
  const baseY = rect.top + 1.1

  ctx.save()
  ctx.globalAlpha = masterAlpha

  if (pile.isDoneCap) {
    traceDoneCapPath(ctx, rect, bins)
    if (dark) {
      const grad = ctx.createLinearGradient(0, rect.top - maxH, 0, rect.top + 4)
      grad.addColorStop(0, 'rgba(255, 255, 255, 0.96)')
      grad.addColorStop(0.55, 'rgba(238, 244, 252, 0.92)')
      grad.addColorStop(1, 'rgba(196, 212, 234, 0.82)')
      ctx.shadowColor = 'rgba(0, 0, 0, 0.42)'
      ctx.shadowBlur = 4
      ctx.shadowOffsetY = 2
      ctx.fillStyle = grad
      ctx.fill()
    } else {
      // Soft ambient halo beneath the upper rim so pure white snow reads cleanly on #f6f6f4 without an outline.
      ctx.save()
      ctx.shadowColor = 'rgba(72, 104, 148, 0.44)'
      ctx.shadowBlur = 4
      ctx.shadowOffsetY = 0.8
      ctx.fillStyle = 'rgba(216, 232, 252, 0.72)'
      ctx.fill()
      ctx.restore()

      const grad = ctx.createLinearGradient(0, rect.top - maxH, 0, rect.top + 4)
      grad.addColorStop(0, 'rgba(255, 255, 255, 1)')
      grad.addColorStop(0.5, 'rgba(240, 248, 255, 0.98)')
      grad.addColorStop(0.84, 'rgba(198, 220, 244, 0.96)')
      grad.addColorStop(1, 'rgba(168, 198, 232, 0.94)')
      ctx.shadowColor = 'rgba(62, 92, 134, 0.48)'
      ctx.shadowBlur = 6
      ctx.shadowOffsetY = 2.6
      ctx.fillStyle = grad
      ctx.fill()
    }

    // One-time quiet diagonal glint sweeping across the cap when entering done.
    if (pile.glint && pile.glint.duration > 0) {
      const p = Math.max(0, Math.min(1, pile.glint.elapsed / pile.glint.duration))
      const envelope = Math.sin(p * Math.PI)
      if (envelope > 0.01) {
        ctx.save()
        ctx.shadowBlur = 0
        ctx.shadowOffsetY = 0
        traceDoneCapPath(ctx, rect, bins)
        ctx.clip()
        const sweepX = rect.left - 36 + p * (rect.width + 72)
        const glintGrad = ctx.createLinearGradient(sweepX - 22, rect.top - maxH, sweepX + 22, rect.top + 4)
        glintGrad.addColorStop(0, 'rgba(255, 255, 255, 0)')
        glintGrad.addColorStop(0.5, `rgba(255, 255, 255, ${(0.55 * envelope).toFixed(3)})`)
        glintGrad.addColorStop(1, 'rgba(255, 255, 255, 0)')
        ctx.fillStyle = glintGrad
        ctx.fillRect(rect.left - 4, rect.top - maxH - 2, rect.width + 8, maxH + 8)
        ctx.restore()
      }
    }

    ctx.restore()
    return
  }

  const pts: { x: number; y: number }[] = [{ x: rect.left + 3, y: baseY }]
  for (let i = 0; i < n; i++) {
    pts.push({
      x: innerLeft + ((i + 0.5) / n) * innerWidth,
      y: rect.top - (bins[i] ?? 0),
    })
  }
  pts.push({ x: rect.right - 3, y: baseY })

  ctx.beginPath()
  traceSmoothCurve(ctx, pts)
  ctx.closePath()

  const grad = ctx.createLinearGradient(0, rect.top - maxH, 0, baseY)
  if (dark) {
    grad.addColorStop(0, 'rgba(252, 254, 255, 0.88)')
    grad.addColorStop(0.6, 'rgba(232, 240, 252, 0.78)')
    grad.addColorStop(1, 'rgba(190, 206, 228, 0.58)')
    ctx.shadowColor = 'rgba(0, 0, 0, 0.32)'
    ctx.shadowBlur = 3
    ctx.shadowOffsetY = 1.5
  } else {
    grad.addColorStop(0, 'rgba(255, 255, 255, 0.98)')
    grad.addColorStop(0.55, 'rgba(236, 245, 255, 0.94)')
    grad.addColorStop(1, 'rgba(192, 214, 238, 0.88)')
    ctx.shadowColor = 'rgba(72, 100, 140, 0.34)'
    ctx.shadowBlur = 4
    ctx.shadowOffsetY = 1.8
  }
  ctx.fillStyle = grad
  ctx.fill()
  ctx.restore()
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
  if (alpha <= 0.01) return
  ctx.globalAlpha = dark ? alpha : Math.min(0.98, alpha ** 0.52)
  if (sprite) {
    const d = radius * (dark ? 2.86 : 3.33)
    ctx.drawImage(sprite, x - d * 0.5, y - d * 0.5, d, d)
  } else {
    ctx.fillStyle = dark ? '#ffffff' : '#eef4fc'
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

function renderWorld(
  ctx: CanvasRenderingContext2D,
  world: SnowWorld,
  sprites: SpriteTriple,
  dark: boolean,
  dpr: number,
  masterAlpha: number,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, world.width, world.height)
  if (masterAlpha <= 0.01) return

  // Layer 0 (far) behind card piles for subtle depth.
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f) continue
    if (f.layer !== 0) continue
    drawFlake(ctx, f.x, f.y, f.radius, flakeOpacity(f, world.height) * masterAlpha, sprites[0], dark)
  }

  for (let i = 0; i < world.rects.length; i++) {
    const rect = world.rects[i]
    if (!rect || rect.top < world.toolbarBottom || rect.top > world.height + 16) continue
    const pile = world.piles.get(rect.id)
    if (pile) drawPile(ctx, rect, pile, dark, masterAlpha)
  }

  // Layers 1 and 2 (mid and near) in front of card piles.
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f) continue
    if (f.layer === 0) continue
    drawFlake(ctx, f.x, f.y, f.radius, flakeOpacity(f, world.height) * masterAlpha, sprites[f.layer], dark)
  }

  // Short-lived burst flakes shaken loose when cards move.
  for (let i = 0; i < world.burstFlakes.length; i++) {
    const b = world.burstFlakes[i]
    if (!b) continue
    const lifeFade = Math.max(0, 1 - (b.life ?? 0) / Math.max(0.01, b.maxLife ?? 1))
    const alpha = flakeOpacity(b, world.height) * lifeFade * masterAlpha
    drawFlake(ctx, b.x, b.y, b.radius, alpha, sprites[b.layer], dark)
  }
}

function applyFrostFromClass(el: HTMLElement, from: CardCol): string {
  for (const cls of Array.from(el.classList)) {
    if (cls.startsWith('snow-from-')) el.classList.remove(cls)
  }
  switch (from) {
    case 'work':
      el.classList.add('snow-from-work')
      return 'snow-from-work'
    case 'me':
      el.classList.add('snow-from-me')
      return 'snow-from-me'
    case 'ext':
      el.classList.add('snow-from-ext')
      return 'snow-from-ext'
    case 'done':
      el.classList.add('snow-from-done')
      return 'snow-from-done'
    case 'idle':
      el.classList.add('snow-from-idle')
      return 'snow-from-idle'
  }
}

export function SnowCanvas() {
  const enabled = useSnowEnabled()
  const reducedMotion = useReducedMotion()
  const { data, ui, dropped } = useBoardContext()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const measureTriggerRef = useRef<(() => void) | null>(null)
  const ensureRunningRef = useRef<(() => void) | null>(null)
  const frostColsRef = useRef(new Map<string, CardCol>())
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  const [fadingOut, setFadingOut] = useState(false)
  const prevEnabledRef = useRef(enabled)
  useEffect(() => {
    if (prevEnabledRef.current && !enabled && !reducedMotion) {
      setFadingOut(true)
      ensureRunningRef.current?.()
    } else if (enabled || reducedMotion) {
      setFadingOut(false)
    }
    prevEnabledRef.current = enabled
  }, [enabled, reducedMotion])

  useEffect(() => {
    if (typeof document === 'undefined') return
    if (enabled) document.documentElement.dataset.snow = '1'
    else delete document.documentElement.dataset.snow
    return () => {
      delete document.documentElement.dataset.snow
    }
  }, [enabled])

  const mounted = enabled || (fadingOut && !reducedMotion)

  useEffect(() => {
    if (!mounted) return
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
    let sprites = makeFlakeSprites(dark)
    let rafId = 0
    let lastFrameAt = 0
    let lastInputAt = performance.now()
    let measureQueued = false
    let flipTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false

    const drawStatic = () => {
      seedStaticSnow(world)
      renderWorld(ctx, world, sprites, dark, dpr, 1)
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
        const col = (el.dataset.col as CardCol | undefined) ?? 'idle'
        rects.push({
          id,
          left: r.left,
          right: r.right,
          top: r.top,
          width: r.width,
          col,
          moving: el.classList.contains('moving'),
        })
      }
      syncCardRects(world, rects, toolbarBottom, { x: window.scrollX || 0, y: window.scrollY || 0 }, { reducedMotion })
      if (document.querySelector('#board .card.moving')) {
        clearTimeout(flipTimer)
        flipTimer = setTimeout(scheduleMeasure, 100)
      }
      if (reducedMotion) {
        drawStatic()
      } else if (rafId === 0 && world.fade <= 0.001) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, world.width, world.height)
      }
    }

    const scheduleMeasure = () => {
      if (disposed || measureQueued) return
      measureQueued = true
      queueMicrotask(measureCards)
    }
    const scheduleSettleMeasure = () => {
      scheduleMeasure()
      clearTimeout(flipTimer)
      flipTimer = setTimeout(scheduleMeasure, 420)
    }
    measureTriggerRef.current = scheduleSettleMeasure

    const tick = (now: number) => {
      rafId = 0
      if (disposed) return
      const isEnabled = enabledRef.current
      const wantActive =
        isEnabled &&
        shouldAnimateSnow({ enabled: true, hidden: document.hidden, idleMs: now - lastInputAt, reducedMotion })
      const dt = lastFrameAt ? (now - lastFrameAt) / 1000 : 1 / 60
      lastFrameAt = now

      world.fade = stepFade(world.fade, wantActive ? 1 : 0, dt, FADE_IN_SEC, isEnabled ? FADE_OUT_SEC : 0.45)

      if (!wantActive && world.fade <= 0.001) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, world.width, world.height)
        lastFrameAt = 0
        if (!isEnabled) setFadingOut(false)
        return
      }

      stepSnow(world, dt)
      renderWorld(ctx, world, sprites, dark, dpr, smoothFade(world.fade))
      rafId = requestAnimationFrame(tick)
    }

    const ensureRunning = () => {
      if (disposed || reducedMotion || rafId !== 0) return
      const now = performance.now()
      const isEnabled = enabledRef.current
      if (
        isEnabled &&
        !shouldAnimateSnow({ enabled: true, hidden: document.hidden, idleMs: now - lastInputAt, reducedMotion })
      ) {
        return
      }
      if (!isEnabled && world.fade <= 0.001) {
        setFadingOut(false)
        return
      }
      lastFrameAt = 0
      rafId = requestAnimationFrame(tick)
    }
    ensureRunningRef.current = ensureRunning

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

    const onResize = () => {
      scheduleMeasure()
    }

    const onScroll = (e: Event) => {
      const target = e.target
      if (
        target === window ||
        target === document ||
        target === document.documentElement ||
        target === document.body ||
        (target instanceof Element && target.id === 'board')
      ) {
        scheduleMeasure()
      }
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
      sprites = makeFlakeSprites(dark)
      if (reducedMotion) {
        renderWorld(ctx, world, sprites, dark, dpr, 1)
      } else if (rafId === 0 && world.fade <= 0.001) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        ctx.clearRect(0, 0, world.width, world.height)
      }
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
      if (rafId !== 0 && performance.now() - lastInputAt >= IDLE_TIMEOUT_MS) ensureRunning()
    }, 15_000)

    window.addEventListener('resize', onResize, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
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
      ensureRunningRef.current = null
      stopLoop()
      clearTimeout(flipTimer)
      clearInterval(idleCheck)
      observer.disconnect()
      schemeMql?.removeEventListener?.('change', refreshTheme)
      layoutResize?.disconnect()
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('pointerdown', onInput)
      window.removeEventListener('pointermove', onInput)
      window.removeEventListener('keydown', onInput)
      window.removeEventListener('wheel', onInput)
      window.removeEventListener('touchstart', onInput)
      window.removeEventListener('focus', onInput)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [mounted, reducedMotion])

  // Tag remounted/updated cards with their previous column before paint so CSS frost transitions run.
  // biome-ignore lint/correctness/useExhaustiveDependencies: board items and filters trigger column moves
  useLayoutEffect(() => {
    const known = frostColsRef.current
    if (!mounted) {
      known.clear()
      return
    }
    const cards = document.querySelectorAll<HTMLElement>('#board .card:not(.placeholder)')
    const alive = new Set<string>()
    for (let i = 0; i < cards.length; i++) {
      const el = cards[i]
      if (!el) continue
      const id = el.dataset.key
      if (!id) continue
      alive.add(id)
      const col = (el.dataset.col as CardCol | undefined) ?? 'idle'
      const from = frostTransitionFrom(known.get(id), col)
      known.set(id, col)
      if (from && !reducedMotion) {
        const cls = applyFrostFromClass(el, from)
        const onDone = (e: AnimationEvent) => {
          if (e.target !== el || !e.animationName.startsWith('snow-')) return
          el.classList.remove(cls)
          el.removeEventListener('animationend', onDone)
        }
        el.addEventListener('animationend', onDone)
      }
    }
    for (const id of known.keys()) {
      if (!alive.has(id)) known.delete(id)
    }
  }, [mounted, reducedMotion, data, dropped, ui.filter, ui.sleepers, ui.column, ui.query])

  // Coalesced re-measure when board items, banners, or filters change without polling in rAF.
  // biome-ignore lint/correctness/useExhaustiveDependencies: board layout inputs trigger re-measurement
  useEffect(() => {
    if (!mounted) return
    measureTriggerRef.current?.()
  }, [mounted, data, dropped, ui.filter, ui.sleepers, ui.column, ui.query])

  if (!mounted) return null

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

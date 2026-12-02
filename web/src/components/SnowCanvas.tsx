// The snow on the board (#1053, #1058), in two layers that never draw into each other.
//
// The heaps: a canvas inside the page, as long as the page, so it scrolls with the cards the way
// the cards do, with no work here. One pixel per CSS px, whatever the screen: the model paints a
// heap as a smoothed surface (models/snow.ts, paintTile), and only the tiles that changed are put
// again, a bounded number of them a frame.
// The flakes: a canvas fixed to the window, which a scroll does not move at all.
//
// The cards are measured when layout changes (the page or a column changes size, the board
// draws anew), never on a scroll and never in a frame: a frame reads one number, how far the
// page is scrolled, to tell what lies under a flake. Frames run only while the tab is visible,
// somebody was here in the last three minutes and the computer keeps up with them (#1065); with
// reduced motion there are none.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FROST_KINDS, type FrostKind, type FrostPicture, type FrostTheme, frostPictures } from '../models/frost.ts'
import {
  BRUSH_RADIUS_PX,
  brushSnow,
  type CardCol,
  type CardRect,
  CELL,
  createSnowWorld,
  drainDirty,
  FADE_IN_SEC,
  FADE_OUT_SEC,
  type FlakeLayer,
  flakeOpacity,
  floorInView,
  frostTransitionFrom,
  IDLE_TIMEOUT_MS,
  MAX_COLS,
  markAllDirty,
  paintTile,
  resizeGrid,
  resolveSnowEnabled,
  SCALE,
  SLOW_REST_MS,
  SNOW_KEY,
  type SnowPace,
  type SnowWorld,
  seedStaticSnow,
  shouldAnimateSnow,
  smoothFade,
  stepFade,
  stepSnow,
  syncCards,
  TILE,
  TILES_PER_FRAME,
  tileBudget,
  tooSlow,
} from '../models/snow.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { storage } from '../state/storage.ts'
import { Store, useStore } from '../state/store.ts'

/** A page that changes width (a panel docking, the window dragged) gets its heaps back once it holds still this long. */
const RELAYOUT_MS = 160
/** Grains still in the air when the window goes idle get this long to land. */
const LAND_MS = 4000
/**
 * The snow is drawn 30 times a second, whatever the screen's rate: the fastest flake falls 39 px a
 * second, and each drawing has the browser put the whole window together again (#1065). A little
 * under two 60 Hz frames, so every second one draws.
 * shortcut: a screen slower than 60 Hz also draws in every second frame (20 a second at 40 Hz);
 * pace the drawings by the screen's own frame when somebody with such a screen minds.
 */
const DRAW_FRAME_MS = 1000 / 30 - 3

/** Tile side in CSS/canvas px, tile rows per heap strip (1280 px), and overlap pad rows clipped to avoid zoom seams. */
const TILE_PX = TILE * SCALE
const STRIP_TILES = 40
const STRIP_PX = STRIP_TILES * TILE_PX
const STRIP_PAD = 20
const STRIP_VIS_MARGIN = 128
const STRIP_WARM_DRAWS = 5

function releaseCanvas(c: HTMLCanvasElement): void {
  c.width = 0
  c.height = 0
  c.hidden = true
}

function releaseSprites(sprites: SpriteTriple): void {
  for (const s of sprites) {
    if (s) {
      s.width = 0
      s.height = 0
    }
  }
}

function stripHasNearGrains(world: SnowWorld, stripIndex: number): boolean {
  const { tilesX, tilesY, tileGrains } = world
  if (tilesX === 0 || tilesY === 0) return false
  const ty0 = Math.max(0, stripIndex * STRIP_TILES - 1)
  const ty1 = Math.min(tilesY - 1, (stripIndex + 1) * STRIP_TILES)
  const start = ty0 * tilesX
  const end = (ty1 + 1) * tilesX
  for (let i = start; i < end; i++) {
    if ((tileGrains[i] as number) > 0) return true
  }
  return false
}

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

  // Light theme: white would vanish on a white card, so a flake is a soft cool dot, paler at its heart.
  const outer = size * 0.35
  const grad = ctx.createRadialGradient(c, c, 0, c, c, outer)
  grad.addColorStop(0, 'rgba(198, 214, 240, 1)')
  grad.addColorStop(coreStop, 'rgba(176, 197, 230, 0.94)')
  grad.addColorStop(midStop, 'rgba(160, 184, 222, 0.5)')
  grad.addColorStop(1, 'rgba(150, 176, 216, 0)')
  ctx.fillStyle = grad
  ctx.beginPath()
  ctx.arc(c, c, outer, 0, Math.PI * 2)
  ctx.fill()
  return off
}

function makeFlakeSprites(dark: boolean): SpriteTriple {
  return [makeLayerSprite(dark, 0), makeLayerSprite(dark, 1), makeLayerSprite(dark, 2)]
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
  ctx.globalAlpha = dark ? alpha : Math.min(0.98, alpha ** 0.7)
  if (sprite) {
    const d = radius * 2.86
    ctx.drawImage(sprite, x - d * 0.5, y - d * 0.5, d, d)
  } else {
    ctx.fillStyle = dark ? '#ffffff' : '#eef4fc'
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

function drawFlakes(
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
  const fadeBottom = !floorInView(world)
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f) continue
    drawFlake(ctx, f.x, f.y, f.radius, flakeOpacity(f, world.height, fadeBottom) * masterAlpha, sprites[f.layer], dark)
  }
}

/**
 * Where an element lies in the document by the layout alone: a card that scales in, flies to a new
 * place or is dragged has a transform, and its heap belongs where the card comes to rest.
 */
function placeOf(el: HTMLElement): { left: number; top: number } {
  let left = 0
  let top = 0
  for (let at: HTMLElement | null = el; at; at = at.offsetParent as HTMLElement | null) {
    left += at.offsetLeft
    top += at.offsetTop
  }
  return { left, top }
}

const TRANSLATE3D_PX = /^translate3d\(([-\d.eE+]+)px,\s*([-\d.eE+]+)px,/

/** How far from its place a card in flight is drawn (hooks/useFlip.ts moves it with a transform). */
export function flight(el: HTMLElement): { slide: number; lift: number } {
  if (!el.classList.contains('moving')) return { slide: 0, lift: 0 }
  const inline = el.style.transform
  if (inline) {
    const match = TRANSLATE3D_PX.exec(inline)
    if (match) return { slide: Number(match[1]), lift: Number(match[2]) }
  }
  if (typeof DOMMatrixReadOnly !== 'function') return { slide: 0, lift: 0 }
  const m = new DOMMatrixReadOnly(getComputedStyle(el).transform)
  return { slide: m.m41, lift: m.m42 }
}

/** The stylesheet's rule of each state of frost: the one that names it in --snow-frost (styles/snow.css). */
function frostRules(): Map<FrostKind, CSSStyleDeclaration> {
  const found = new Map<FrostKind, CSSStyleDeclaration>()
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList
    try {
      rules = sheet.cssRules
    } catch {
      // A stylesheet of another origin is not ours to read.
      continue
    }
    for (const rule of Array.from(rules)) {
      const style = (rule as Partial<CSSStyleRule>).style
      const kind = style?.getPropertyValue('--snow-frost').trim() as FrostKind | undefined
      if (style && kind && FROST_KINDS.includes(kind)) found.set(kind, style)
    }
  }
  return found
}

/**
 * The frost of every state, drawn into pictures and written into the stylesheet's rules
 * (styles/snow.css says why not through a variable): the filter and the masks run here, a few
 * small pictures a state, and never for a card (#1067). They are drawn for the theme, the screen's
 * density and the width of a card, so a card copies them pixel for pixel (models/frost.ts), and
 * again when one of the three changes: at once for the theme, and for a width once it has held
 * still. All the states change hands together. A state whose pictures cannot be drawn keeps those
 * it has, or stays without crystals; the ring around the card stays.
 */
function frostPainter(): { fit(cardWidth?: number): void; stop(): void } {
  const rules = frostRules()
  // The pictures in the rules, to let go of when others take their place.
  const drawn = new Map<FrostKind, string[]>()
  let live = true
  let width = 0
  let wanted = ''
  let have = ''
  let run = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const bitmap = async (scratch: HTMLCanvasElement, { width, height, svg }: FrostPicture): Promise<string> => {
    const img = new Image()
    try {
      await new Promise((loaded, failed) => {
        img.onload = loaded
        img.onerror = failed
        img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
      })
      scratch.width = width
      scratch.height = height
      const ctx = scratch.getContext('2d')
      if (!ctx) throw new Error('no canvas')
      ctx.clearRect(0, 0, width, height)
      ctx.drawImage(img, 0, 0, width, height)
      const blob = await new Promise<Blob | null>(done => scratch.toBlob(done))
      if (!blob) throw new Error('no picture')
      return URL.createObjectURL(blob)
    } finally {
      img.onload = null
      img.onerror = null
    }
  }

  const letGo = (urls: readonly string[] = []) => {
    for (const url of urls) URL.revokeObjectURL(url)
  }

  const draw = async (theme: FrostTheme, density: number, cardWidth: number): Promise<void> => {
    const mine = ++run
    const fresh = new Map<FrostKind, string[]>()
    const scratch = document.createElement('canvas')
    try {
      for (const kind of rules.keys()) {
        const urls: string[] = []
        try {
          for (const picture of frostPictures(kind, theme, density, cardWidth)) {
            urls.push(await bitmap(scratch, picture))
          }
          fresh.set(kind, urls)
        } catch {
          letGo(urls)
        }
        if (!live || mine !== run) break
      }
    } finally {
      scratch.width = 0
      scratch.height = 0
    }
    // Put away meanwhile, or the card's width moved on: these are nobody's.
    if (!live || mine !== run) {
      for (const urls of fresh.values()) letGo(urls)
      return
    }
    for (const [kind, urls] of fresh) {
      rules.get(kind)?.setProperty('background-image', urls.map(url => `url("${url}")`).join(', '))
      letGo(drawn.get(kind))
      drawn.set(kind, urls)
    }
  }

  return {
    fit(cardWidth) {
      if (cardWidth) width = cardWidth
      if (!live || rules.size === 0 || width === 0) return
      const theme: FrostTheme = isDarkTheme() ? 'dark' : 'light'
      const density = window.devicePixelRatio || 1
      const next = `${theme} ${density} ${width}`
      if (next === wanted) return
      wanted = next
      clearTimeout(timer)
      if (next === have) return
      // The first pictures and another theme's at once; another width's when the window has
      // stopped being dragged.
      timer = setTimeout(
        () => {
          have = next
          void draw(theme, density, width)
        },
        have && cardWidth ? RELAYOUT_MS : 0,
      )
    },
    stop() {
      live = false
      clearTimeout(timer)
      for (const style of rules.values()) style.removeProperty('background-image')
      for (const urls of drawn.values()) letGo(urls)
      drawn.clear()
    },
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

interface HeapStrip {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D | null
  topPx: number
  padTop: number
  padBottom: number
  wantW: number
  wantH: number
  allocW: number
  allocH: number
  warmLeft: number
  inView: boolean
}

export function SnowCanvas() {
  const enabled = useSnowEnabled()
  const reducedMotion = useReducedMotion()
  const { data, ui, dropped } = useBoardContext()
  const anchorRef = useRef<HTMLDivElement>(null)
  const heapsRef = useRef<HTMLDivElement>(null)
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
      heapsRef.current?.classList.add('away')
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
    const anchor = anchorRef.current
    const heaps = heapsRef.current
    const canvas = canvasRef.current
    if (!anchor || !heaps || !canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const page = anchor.parentElement ?? document.body
    const root = document.documentElement
    const frost = frostPainter()

    let dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = window.innerWidth || 0
    const height = window.innerHeight || 0
    const world = createSnowWorld(width, height, { prefill: !reducedMotion })
    if (reducedMotion) seedStaticSnow(world)

    const origin = { x: 0, y: 0 }
    const strips: HeapStrip[] = []
    const stripObserver =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            entries => {
              for (let i = 0; i < entries.length; i++) {
                const entry = entries[i]
                if (!entry) continue
                const s = strips.find(strip => strip.canvas === entry.target)
                if (!s) continue
                s.inView = entry.isIntersecting
                if (s.warmLeft === 0) {
                  const op = s.inView ? '' : '0'
                  if (s.canvas.style.opacity !== op) s.canvas.style.opacity = op
                }
              }
            },
            { rootMargin: `${STRIP_VIS_MARGIN}px 0px` },
          )
        : null
    const syncStripVisibility = (stepWarm = false) => {
      if (!stripObserver) return
      const viewTop = world.viewY - STRIP_VIS_MARGIN
      const viewBot = world.viewY + world.height + STRIP_VIS_MARGIN
      for (let i = 0; i < strips.length; i++) {
        const s = strips[i]
        if (!s) continue
        s.inView = s.topPx + s.wantH > viewTop && s.topPx < viewBot
        if (stepWarm && s.allocW > 0 && s.warmLeft > 0) s.warmLeft--
        const op = s.warmLeft === 0 && !s.inView ? '0' : ''
        if (s.canvas.style.opacity !== op) s.canvas.style.opacity = op
      }
    }
    const releaseStrip = (s: HeapStrip) => {
      releaseCanvas(s.canvas)
      s.allocW = 0
      s.allocH = 0
      s.warmLeft = 0
      if (s.canvas.style.opacity !== '') s.canvas.style.opacity = ''
    }
    const createStrip = (): HeapStrip => {
      const c = document.createElement('canvas')
      c.hidden = true
      c.width = 0
      c.height = 0
      heaps.appendChild(c)
      stripObserver?.observe(c)
      return {
        canvas: c,
        ctx: c.getContext('2d'),
        topPx: -1,
        padTop: 0,
        padBottom: 0,
        wantW: 0,
        wantH: 0,
        allocW: 0,
        allocH: 0,
        warmLeft: 0,
        inView: true,
      }
    }
    const baseStrip = createStrip()
    strips.push(baseStrip)
    if (!baseStrip.ctx) return
    const tile = baseStrip.ctx.createImageData(TILE_PX, TILE_PX)

    const ensureFlakesSize = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2)
      const w = Math.max(1, Math.floor(world.width * dpr))
      const h = Math.max(1, Math.floor(world.height * dpr))
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w
        canvas.height = h
      }
    }
    const releaseFlakes = () => {
      releaseCanvas(canvas)
    }

    if (document.hidden) releaseFlakes()
    else ensureFlakesSize()

    // Where the page's corner is in the document: what a scroll does not change.
    const watched = new WeakSet<Element>()
    let dark = isDarkTheme()
    let sprites = makeFlakeSprites(dark)
    let rafId = 0
    let drainId = 0
    let drainAt = 0
    let lastDrawAt = 0
    const pace: SnowPace = { avg: 0, n: 0 }
    // Too slow to keep falling (tooSlow): no snow until then.
    let restUntil = 0
    let lastFrameAt = 0
    let lastInputAt = performance.now()
    let lastAwakeAt = lastInputAt
    let measureQueued = false
    let hadCards = false
    let stale = false
    let relayoutTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    let brushAt: { x: number; y: number } | undefined

    const clearStrips = () => {
      for (const s of strips) {
        if (s.allocW > 0 || !s.canvas.hidden) releaseStrip(s)
      }
    }

    const syncStrips = (wantW: number, needed: number) => {
      const keepDom = Math.max(1, needed)
      while (strips.length < keepDom) strips.push(createStrip())
      while (strips.length > keepDom) {
        const drop = strips.pop()
        if (drop) {
          stripObserver?.unobserve(drop.canvas)
          releaseCanvas(drop.canvas)
          drop.canvas.remove()
        }
      }
      for (let i = 0; i < strips.length; i++) {
        const s = strips[i]
        if (!s) continue
        if (i < needed) {
          const padTop = i > 0 ? STRIP_PAD : 0
          const padBottom = STRIP_PAD
          const topPx = i * STRIP_PX - padTop
          const wantH = STRIP_PX + padTop + padBottom
          if (s.topPx !== topPx || s.padTop !== padTop || s.padBottom !== padBottom) {
            s.topPx = topPx
            s.padTop = padTop
            s.padBottom = padBottom
            s.canvas.style.top = `${topPx}px`
            s.canvas.style.clipPath = `inset(${padTop}px 0px ${padBottom}px 0px)`
          }
          if (s.wantW !== wantW || s.wantH !== wantH) {
            s.wantW = wantW
            s.wantH = wantH
            s.canvas.style.width = `${wantW}px`
            s.canvas.style.height = `${wantH}px`
            if (s.allocW > 0 && (s.allocW !== wantW || s.allocH !== wantH)) releaseStrip(s)
          }
        } else {
          s.wantW = 0
          s.wantH = 0
          if (s.allocW > 0 || !s.canvas.hidden) releaseStrip(s)
        }
      }
      syncStripVisibility()
    }

    const allocateStrip = (idx: number) => {
      const s = strips[idx]
      if (s?.allocW !== 0 || s.wantW <= 0 || s.wantH <= 0) return
      s.canvas.width = s.wantW
      s.canvas.height = s.wantH
      s.canvas.hidden = false
      s.allocW = s.wantW
      s.allocH = s.wantH
      s.warmLeft = STRIP_WARM_DRAWS
      if (s.canvas.style.opacity !== '') s.canvas.style.opacity = ''
      const prev = idx > 0 ? strips[idx - 1] : undefined
      if (prev && prev.allocW === s.allocW && s.padTop > 0) {
        s.ctx?.drawImage(
          prev.canvas,
          0,
          prev.padTop + STRIP_PX - s.padTop,
          s.allocW,
          s.padTop,
          0,
          0,
          s.allocW,
          s.padTop,
        )
      }
      const next = idx + 1 < strips.length ? strips[idx + 1] : undefined
      if (next && next.allocW === s.allocW && s.padBottom > 0) {
        s.ctx?.drawImage(
          next.canvas,
          0,
          next.padTop,
          s.allocW,
          s.padBottom,
          0,
          s.padTop + STRIP_PX,
          s.allocW,
          s.padBottom,
        )
      }
    }

    const paintTileToStrip = (t: number, touched?: Set<number>) => {
      const tx = t % world.tilesX
      const ty = (t / world.tilesX) | 0
      const sIdx = (ty / STRIP_TILES) | 0
      const strip = strips[sIdx]
      if (!strip || strip.wantW <= 0 || strip.wantH <= 0) return
      const localRow = ty - sIdx * STRIP_TILES
      const localY = strip.padTop + localRow * TILE_PX
      if (localY >= strip.padTop + STRIP_PX) return
      const hasPixels = paintTile(world, t, tile.data, dark)
      if (strip.allocW === 0) {
        if (!hasPixels) return
        allocateStrip(sIdx)
      }
      strip.ctx?.putImageData(tile, tx * TILE_PX, localY)
      if (localRow === 0 && sIdx > 0) {
        const prev = strips[sIdx - 1]
        if (prev && prev.allocW > 0 && prev.padBottom > 0) {
          prev.ctx?.putImageData(tile, tx * TILE_PX, prev.padTop + STRIP_PX, 0, 0, TILE_PX, prev.padBottom)
        }
      } else if (localRow === STRIP_TILES - 1 && sIdx + 1 < strips.length) {
        const next = strips[sIdx + 1]
        if (next && next.allocW > 0 && next.padTop > 0) {
          const dirtyY = TILE_PX - next.padTop
          next.ctx?.putImageData(tile, tx * TILE_PX, -dirtyY, 0, dirtyY, TILE_PX, next.padTop)
        }
      }
      touched?.add(sIdx)
    }

    const releaseEmptyTouched = (touched: Set<number>) => {
      for (const sIdx of touched) {
        const strip = strips[sIdx]
        if (strip && strip.allocW > 0 && !stripHasNearGrains(world, sIdx)) {
          releaseStrip(strip)
          const prev = sIdx > 0 ? strips[sIdx - 1] : undefined
          if (prev && prev.allocW > 0 && prev.padBottom > 0) {
            prev.ctx?.clearRect(0, prev.padTop + STRIP_PX, prev.allocW, prev.padBottom)
          }
          const next = sIdx + 1 < strips.length ? strips[sIdx + 1] : undefined
          if (next && next.allocW > 0 && next.padTop > 0) {
            next.ctx?.clearRect(0, 0, next.allocW, next.padTop)
          }
        }
      }
    }

    /**
     * The tiles that changed: painted by the model, put on their strip canvas. With `most`, at most
     * that many and for no longer than a frame can spare; the rest are drawn in the frames after it.
     */
    const drawHeaps = (most?: number, frameMs = 0) => {
      if (world.wiped) {
        clearStrips()
        world.wiped = false
      }
      const touched = new Set<number>()
      const until = performance.now() + tileBudget(frameMs)
      drainDirty(
        world,
        t => paintTileToStrip(t, touched),
        most,
        most === undefined ? undefined : () => performance.now() >= until,
      )
      releaseEmptyTouched(touched)
    }

    /** With no frame loop running, what changed is still drawn a frame's share at a time, not all in one task. */
    const drawSoon = () => {
      if (disposed || rafId !== 0 || drainId !== 0) return
      drainId = requestAnimationFrame(now => {
        drainId = 0
        if (disposed || rafId !== 0) return
        drawHeaps(TILES_PER_FRAME, drainAt === 0 ? 0 : now - drainAt)
        drainAt = now
        if (world.dirtyLen > 0 || world.wiped) drawSoon()
        else drainAt = 0
      })
    }

    const measure = (settled = false) => {
      measureQueued = false
      if (disposed) return
      if (document.hidden) {
        stale = true
        return
      }
      stale = false
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2)
      const nextW = window.innerWidth || 0
      const nextH = window.innerHeight || 0
      if (nextDpr !== dpr || nextW !== world.width || nextH !== world.height) {
        dpr = nextDpr
        world.width = nextW
        world.height = nextH
        if (!canvas.hidden || reducedMotion) ensureFlakesSize()
      }

      // The layer starts where it lies in the page, over the board and under the toolbar: when the
      // toolbar folds or a banner comes, it moves with the cards and no heap has to (#1065).
      // Found the way the cards are, by the layout alone: a scroll the browser makes while the
      // toolbar folds (scroll anchoring) is then in neither, and no card seems to have moved.
      const at = placeOf(anchor)
      origin.x = at.left
      origin.y = at.top
      world.toolbarBottom = document.querySelector('.toolbar')?.getBoundingClientRect().bottom ?? 0
      // Down to the page's end, and to the window's bottom when the page is shorter: that is the floor.
      const layerW = anchor.offsetWidth
      const pageEnd = placeOf(page).top + page.offsetHeight
      const layerH = Math.max(pageEnd, nextH) - origin.y

      if (!settled && world.cols !== 0 && Math.min(MAX_COLS, Math.ceil(layerW / CELL)) !== world.cols) {
        // The page is changing width: the heaps step aside and come back where the cards end up.
        heaps.classList.add('away')
        clearTimeout(relayoutTimer)
        relayoutTimer = setTimeout(() => measure(true), RELAYOUT_MS)
        return
      }

      const sized = resizeGrid(world, layerW, layerH)
      world.viewX = (window.scrollX || 0) - origin.x
      world.viewY = (window.scrollY || 0) - origin.y
      const heapW = world.cols * SCALE
      const neededStrips =
        world.cols > 0 && world.rows > 0
          ? Math.min(
              Math.ceil((world.rows * SCALE + 2 * SCALE) / STRIP_PX),
              Math.ceil((world.capRows * SCALE) / STRIP_PX),
            )
          : 0
      syncStrips(heapW, neededStrips)
      heaps.style.width = `${layerW}px`
      heaps.style.height = `${layerH}px`

      const rects: CardRect[] = []
      let frostLead: HTMLElement | undefined
      const cards = document.querySelectorAll<HTMLElement>('#board .card:not(.placeholder)')
      for (let i = 0; i < cards.length; i++) {
        const el = cards[i]
        if (!el) continue
        const id = el.dataset.key
        if (!id) continue
        const width = el.offsetWidth
        const height = el.offsetHeight
        if (width < 20 || height < 10) continue
        if (!frostLead || (el.dataset.col === 'idle' && frostLead.dataset.col !== 'idle')) frostLead = el
        const at = placeOf(el)
        const { slide, lift } = flight(el)
        rects.push({
          id,
          left: at.left - origin.x,
          top: at.top - origin.y,
          width,
          height,
          col: (el.dataset.col as CardCol | undefined) ?? 'idle',
          slide,
          lift,
        })
      }
      // The frost is drawn for the width of an idle card, as its pictures span it (models/frost.ts):
      // the width it is laid out at, whatever a press or a flight does to it.
      // shortcut: one width for the board, a card of another width stretches the pictures a
      // little; draw them a width when the columns stop being equally wide.
      if (frostLead) frost.fit(frostLead.clientWidth)
      // With no frames running, what changed is simply there: nothing pours.
      world.still = reducedMotion || rafId === 0
      syncCards(world, rects, { seed: sized === 'reset' || !hadCards })
      if (rects.length) hadCards = true
      if (reducedMotion) {
        ensureFlakesSize()
        canvas.hidden = false
        drawFlakes(ctx, world, sprites, dark, dpr, 1)
      }
      if (world.dirtyLen > 0 || world.wiped) drawSoon()
      if (enabledRef.current) heaps.classList.remove('away')

      // A card that grows moves the ones under it without the page changing size: its column does.
      if (layoutResize) {
        for (const col of document.querySelectorAll('#board .col')) {
          if (watched.has(col)) continue
          watched.add(col)
          layoutResize.observe(col)
        }
      }
    }

    const scheduleMeasure = () => {
      if (disposed || measureQueued) return
      measureQueued = true
      queueMicrotask(measure)
    }
    measureTriggerRef.current = scheduleMeasure

    const tick = (now: number) => {
      rafId = 0
      if (disposed) return
      const isEnabled = enabledRef.current
      const awake =
        isEnabled &&
        now >= restUntil &&
        shouldAnimateSnow({ enabled: true, hidden: document.hidden, idleMs: now - lastInputAt, reducedMotion })
      if (awake) lastAwakeAt = now
      const gap = lastFrameAt ? now - lastFrameAt : 0
      const dt = gap ? gap / 1000 : 1 / 60
      lastFrameAt = now

      world.fade = stepFade(world.fade, awake ? 1 : 0, dt, FADE_IN_SEC, isEnabled ? FADE_OUT_SEC : 0.45)

      if (!awake && world.fade <= 0.001 && (!isEnabled || world.nextLen === 0 || now - lastAwakeAt > LAND_MS)) {
        if (!isEnabled || document.hidden) {
          releaseFlakes()
        } else {
          // Keep the flake canvas backing store across slow-computer rest and idle pause so waking
          // does not reallocate Chrome's 3-buffer canvas ring and add long Commit tasks.
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
          ctx.clearRect(0, 0, world.width, world.height)
          canvas.hidden = true
        }
        lastFrameAt = 0
        lastDrawAt = 0
        // The last frame for now: whatever is still waiting to be drawn is drawn in the frames after it.
        drawSoon()
        if (!isEnabled) setFadingOut(false)
        return
      }

      world.still = false
      world.viewX = (window.scrollX || 0) - origin.x
      world.viewY = (window.scrollY || 0) - origin.y
      stepSnow(world, dt)
      // The screen's frames tell a computer that cannot keep up, not the drawings: on a 40 Hz screen
      // every second frame comes 50 ms after the last on any computer.
      if (gap !== 0 && tooSlow(pace, gap)) {
        // Heaps and frost go with the flakes (styles/snow.css): the board is drawn as without snow.
        restUntil = now + SLOW_REST_MS
        root.dataset.snowRest = '1'
      }
      const due = now - lastDrawAt >= DRAW_FRAME_MS
      syncStripVisibility(due)
      if (due) {
        lastDrawAt = now
        ensureFlakesSize()
        drawFlakes(ctx, world, sprites, dark, dpr, smoothFade(world.fade))
      }
      // The heaps in the same frames as the flakes. A heap in flight is drawn in every frame (its
      // tiles do not wait), and so is a board that changed all over, until it is drawn.
      drawHeaps(due || world.dirtyLen > TILES_PER_FRAME ? TILES_PER_FRAME : 0, gap)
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
      if (isEnabled && now < restUntil) return
      delete root.dataset.snowRest
      ensureFlakesSize()
      canvas.hidden = false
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
      lastDrawAt = 0
    }

    const onInput = (e: Event) => {
      const now = performance.now()
      if ((e.type === 'pointermove' || e.type === 'wheel') && rafId !== 0 && now - lastInputAt < 1000) return
      lastInputAt = now
      ensureRunning()
    }

    /** The mouse through a heap ploughs it: along its whole way since the last event, not only where it is now. */
    const onBrush = (e: PointerEvent) => {
      const from = brushAt
      brushAt = { x: e.clientX, y: e.clientY }
      if (rafId === 0 || e.pointerType !== 'mouse' || !enabledRef.current) return
      if (!(e.target instanceof Element) || !e.target.closest('#board')) return
      const dx = from ? e.clientX - from.x : 0
      const dy = from ? e.clientY - from.y : 0
      const steps = Math.max(1, Math.min(8, Math.ceil(Math.hypot(dx, dy) / BRUSH_RADIUS_PX)))
      const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0
      const left = (window.scrollX || 0) - origin.x
      const top = (window.scrollY || 0) - origin.y
      for (let n = 1; n <= steps; n++) {
        const t = n / steps
        brushSnow(world, e.clientX - dx * (1 - t) + left, e.clientY - dy * (1 - t) + top, BRUSH_RADIUS_PX, dir)
      }
    }

    const onVisibility = () => {
      if (document.hidden) {
        stopLoop()
        releaseFlakes()
      } else {
        lastInputAt = performance.now()
        if (stale) scheduleMeasure()
        if (reducedMotion) {
          ensureFlakesSize()
          canvas.hidden = false
          drawFlakes(ctx, world, sprites, dark, dpr, 1)
        }
        ensureRunning()
      }
    }

    const refreshTheme = () => {
      const nextDark = isDarkTheme()
      if (nextDark === dark) return
      dark = nextDark
      frost.fit()
      const prevSprites = sprites
      sprites = makeFlakeSprites(dark)
      releaseSprites(prevSprites)
      world.wiped = true
      markAllDirty(world)
      if (reducedMotion && !document.hidden) {
        ensureFlakesSize()
        canvas.hidden = false
        drawFlakes(ctx, world, sprites, dark, dpr, 1)
      }
      drawSoon()
    }

    const layoutResize = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMeasure) : null
    for (const el of [document.getElementById('board'), page, document.querySelector('.toolbar')]) {
      if (el) layoutResize?.observe(el)
    }

    measure()
    if (!reducedMotion) ensureRunning()

    const observer = new MutationObserver(refreshTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const schemeMql = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    schemeMql?.addEventListener?.('change', refreshTheme)

    const idleCheck = setInterval(() => {
      if (rafId !== 0 && performance.now() - lastInputAt >= IDLE_TIMEOUT_MS) ensureRunning()
    }, 15_000)

    // No scroll listener: the heaps scroll with the page, and the flakes do not scroll.
    window.addEventListener('resize', scheduleMeasure, { passive: true })
    window.addEventListener('pointerdown', onInput, { passive: true })
    window.addEventListener('pointermove', onInput, { passive: true })
    window.addEventListener('pointermove', onBrush, { passive: true })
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
      frost.stop()
      releaseFlakes()
      clearStrips()
      stripObserver?.disconnect()
      for (const s of strips) s.canvas.remove()
      strips.length = 0
      releaseSprites(sprites)
      if (drainId !== 0) cancelAnimationFrame(drainId)
      delete root.dataset.snowRest
      clearTimeout(relayoutTimer)
      clearInterval(idleCheck)
      observer.disconnect()
      schemeMql?.removeEventListener?.('change', refreshTheme)
      layoutResize?.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      window.removeEventListener('pointerdown', onInput)
      window.removeEventListener('pointermove', onInput)
      window.removeEventListener('pointermove', onBrush)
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

  // The cards again when the board draws anew (a card moved, a filter): once, after the commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: board layout inputs trigger re-measurement
  useEffect(() => {
    if (!mounted) return
    measureTriggerRef.current?.()
  }, [mounted, data, dropped, ui.filter, ui.sleepers, ui.column, ui.query])

  if (!mounted) return null

  return (
    <div ref={anchorRef} className="snow-layer" aria-hidden="true">
      <div ref={heapsRef} className="snow-heaps away" />
      <canvas ref={canvasRef} className="snow-canvas" />
    </div>
  )
}

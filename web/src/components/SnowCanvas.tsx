// Winter on the shared season clock (#1053, #1058, #1223). Ice and heaps are page layers.
// A tall board keeps a band of pixels around the viewport while the model remembers the whole
// grid. Only changed tiles are painted (models/snow.ts, paintTile), in bounded batches. Flakes
// and flying ice share a separate window-sized canvas.
//
// The cards are measured when layout changes (the page or a column changes size, the board
// draws anew), never on a scroll and never in a frame: a frame reads how far the
// page is scrolled, to tell what lies under a flake. Frames run only while the tab is visible,
// somebody was here in the last three minutes and the computer keeps up with them (#1065); with
// reduced motion there are none. A board that scrolls sideways takes the heaps and the ice along
// with its cards (snow-sideways.ts).

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { type FlipSnapshot, observeFlip } from '../hooks/useFlip.ts'
import { useOptionalT } from '../i18n/I18nProvider.tsx'
import { FROST_KINDS, type FrostKind, type FrostPicture, type FrostTheme, frostPictures } from '../models/frost.ts'
import {
  ageIcicles,
  clearDynamicIcicles,
  createIcicleWorld,
  FAST_GROWTH_SCALE,
  iceReviewAges,
  iciclesHasDynamic,
  iciclesInFlight,
  isFastIcicles,
  MARK_BOTTOM_LEFT,
  MARK_BOTTOM_RIGHT,
  MARK_SIDE_LEFT,
  MARK_SIDE_RIGHT,
  stepIcicles,
  swipeIcicles,
  syncIcicles,
  tapSnapIcicle,
} from '../models/icicles.ts'
import { FADE_IN_SEC, FADE_OUT_SEC, smoothFade, stepFade, viewScale } from '../models/season-pace.ts'
import {
  alongX,
  BRUSH_RADIUS_PX,
  brushSnow,
  type CardCol,
  type CardRect,
  CELL,
  type ClearEasterEgg,
  clearFloorRange,
  createSnowWorld,
  drainDirty,
  FLAKE_VARIANTS,
  type Flake,
  type FlakeLayer,
  fadeClearFloor,
  finishFloorClear,
  flakeOpacity,
  floorInView,
  floorMaxHeight,
  frostTransitionFrom,
  grainsBusy,
  iceLayerScale,
  MAX_COLS,
  markAllDirty,
  paintTile,
  planClearPasses,
  puffSnow,
  resizeGrid,
  rollClearEasterEgg,
  SCALE,
  type SnowWorld,
  seedStaticSnow,
  setSnowWeather,
  snowBandHeight,
  snowBandTop,
  stepFloorFade,
  stepSnow,
  syncCards,
  TILE,
  TILES_PER_FRAME,
  tileBudget,
} from '../models/snow.ts'
import {
  type Ball,
  GRAVITY,
  openStretches,
  type Post,
  type Wobble as SpringVar,
  stepWobble as stepSpringVar,
  wakeYard,
} from '../models/snowball.ts'
import { figureOf, kept, LINES, lookOf, pickLook } from '../models/snowman.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { phoneNow, useIciclesEnabled, useReducedMotion, useSnowEnabled, useSnowQuality } from '../state/snow.ts'
import { snowPace } from '../state/tree.ts'
import { changeWinter, useWinter } from '../state/winter.ts'
import { FROG_H, FROG_W } from './FrogFigure.tsx'
import {
  createIceTinkle,
  createIcicleSpriteCache,
  disposeIcicleSprites,
  drawDynamicIcicles,
  drawStaticIcicles,
  forgetStaticIcicles,
  scrollStaticIcicles,
} from './IcicleRenderer.ts'
import { useBellsEnabled } from './SleighBells.tsx'
import { CHUTE_OFFSET_X, CHUTE_OFFSET_Y, FROG_MARGIN, SNOWMAN_GAP, SNOWMAN_W, SnowFrog } from './SnowFrog.tsx'
import { type HatState, SnowmanFigure } from './Snowman.tsx'
import { type Placed, type SnowYard, snowYard } from './SnowYard.ts'
import {
  isDarkTheme,
  placeOf,
  seasonAnchor,
  seasonEngine,
  seasonSheet,
  seasonViewport,
  touchScreen,
  type WinterContext,
  winterSurface,
} from './season-engine.ts'
import { particleScale, seasonTier, snowCount } from './season-tier.ts'
import { sidewaysSnow } from './snow-sideways.ts'

/** The floor's own canvas, while a board scrolls sideways (snow-sideways.ts): in the layer, as the sheets are. */
const floorSheet = { position: 'absolute', left: 0 } as const
/** A page that changes width (a panel docking, the window dragged) gets its heaps back once it holds still this long. */
const RELAYOUT_MS = 160
/** Grains still in the air when the window goes idle get this long to land. */
const LAND_MS = 4000
const INTERACTIVE_SEL = '.card, button, a, input, textarea, select, [role="button"]'
/**
 * How much longer than its layer the ice canvas is made (px), and may stay: a page that grows or
 * shrinks by a few px (the toolbar folding, a card's second line) keeps its canvas, as a new one
 * draws all the ice again (#1206).
 */
const ICE_SPARE_PX = 64
// A card can move to another column and back. Keep both buffers through the dip.
const SHRINK_AFTER_PX = 384
/** A couple of grains settling need no full-size canvas commit for each two-pixel step. */
const SETTLE_PAINT_MS = 160
/** Longer than the frost takes to come over the cards (styles/snow.css, snow-comes). */
const COMES_MS = 1500
/** So long somebody has looked away before a snowman stands the other way. */
const AWAY_MS = 20_000

interface FrogActions {
  press(down: boolean): void
  click(): void
  /** The hand moves over her, pressed or not. */
  rub(x: number, down: boolean): void
  key(e: ReactKeyboardEvent): void
}
const NO_FROG: FrogActions = { press() {}, click() {}, rub() {}, key() {} }

export const FLAKE_ATLAS_SRC = 'snowflakes.png'
export const FLAKE_CELL_HI = 40
export const FLAKE_CELL_LO = 20
export const FLAKE_LO_Y = 40
const FLAKE_SPRITE_SCALE = 3.2

let cachedAtlasSource: HTMLImageElement | null = null
let loadingAtlasPromise: Promise<HTMLImageElement | null> | null = null

/** Clear the cached snowflake atlas image (used by tests between mounts). */
export function resetFlakeAtlasCache(): void {
  cachedAtlasSource = null
  loadingAtlasPromise = null
}

function loadFlakeAtlasSource(): Promise<HTMLImageElement | null> {
  if (cachedAtlasSource) return Promise.resolve(cachedAtlasSource)
  if (typeof document === 'undefined') return Promise.resolve(null)
  if (loadingAtlasPromise) return loadingAtlasPromise
  loadingAtlasPromise = new Promise<HTMLImageElement | null>(resolve => {
    const img = document.createElement('img')
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (ok && img.naturalWidth > 0 && img.naturalHeight > 0) {
        cachedAtlasSource = img
        resolve(img)
      } else {
        loadingAtlasPromise = null
        resolve(null)
      }
    }
    img.decoding = 'async'
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().then(
          () => finish(true),
          () => finish(false),
        )
      } else {
        finish(true)
      }
    }
    img.onerror = () => finish(false)
    img.src = FLAKE_ATLAS_SRC
    if (img.complete && img.naturalWidth > 0) finish(true)
  })
  return loadingAtlasPromise
}

/**
 * Produce one theme-calibrated snowflake atlas from the white alpha-mask sheet.
 * Runs once at load and once on theme change, never per frame.
 */
export function tintFlakeAtlas(
  source: CanvasImageSource & { width: number; height: number; naturalWidth?: number; naturalHeight?: number },
  dark: boolean,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const w = source.naturalWidth && source.naturalWidth > 0 ? source.naturalWidth : source.width
  const h = source.naturalHeight && source.naturalHeight > 0 ? source.naturalHeight : source.height
  if (w <= 0 || h <= 0) return null
  const out = document.createElement('canvas')
  out.width = w
  out.height = h
  const ctx = out.getContext('2d')
  if (!ctx) return null

  const drawRows = (paintRow: (blur: number) => void) => {
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, w, FLAKE_LO_Y)
    ctx.clip()
    paintRow(dark ? 1.2 : 1.6)
    ctx.restore()

    if (h > FLAKE_LO_Y) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, FLAKE_LO_Y, w, h - FLAKE_LO_Y)
      ctx.clip()
      paintRow(dark ? 0.8 : 1.0)
      ctx.restore()
    }
  }

  if (dark) {
    drawRows(blur => {
      ctx.shadowColor = 'rgba(214, 234, 255, 0.35)'
      ctx.shadowBlur = blur
      ctx.drawImage(source, 0, 0)
      ctx.shadowBlur = 0
      ctx.drawImage(source, 0, 0)
    })
    return out
  }

  const mask = document.createElement('canvas')
  mask.width = w
  mask.height = h
  const mctx = mask.getContext('2d')
  if (!mctx) return null
  mctx.drawImage(source, 0, 0)
  mctx.globalCompositeOperation = 'source-in'
  mctx.fillStyle = '#7fa5d6'
  mctx.fillRect(0, 0, w, h)

  drawRows(blur => {
    ctx.shadowColor = 'rgba(84, 126, 186, 0.45)'
    ctx.shadowBlur = blur
    ctx.drawImage(mask, 0, 0)
    ctx.shadowBlur = 0
    ctx.drawImage(mask, 0, 0)
    ctx.globalAlpha = 0.25
    ctx.drawImage(source, 0, 0)
    ctx.globalAlpha = 1
  })
  mask.width = 0
  mask.height = 0
  return out
}

type FlakeSprite = HTMLCanvasElement | ImageBitmap
type SpriteTriple = [FlakeSprite | null, FlakeSprite | null, FlakeSprite | null]

function releaseSprite(s: FlakeSprite | null | undefined): void {
  if (!s) return
  if (typeof ImageBitmap !== 'undefined' && s instanceof ImageBitmap) {
    s.close()
    return
  }
  if ('getContext' in s) {
    s.width = 0
    s.height = 0
  }
}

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
  ctx: WinterContext,
  x: number,
  y: number,
  radius: number,
  alpha: number,
  sprite: FlakeSprite | null,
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
}

function drawFlakeSprite(
  ctx: WinterContext,
  atlas: FlakeSprite,
  f: Flake,
  alpha: number,
  dark: boolean,
  dpr: number,
): void {
  const d = f.radius * FLAKE_SPRITE_SCALE
  const half = d * 0.5
  const useLo = d * dpr <= FLAKE_CELL_LO
  const cell = useLo ? FLAKE_CELL_LO : FLAKE_CELL_HI
  const sx = (f.variant % FLAKE_VARIANTS) * cell
  const sy = useLo ? FLAKE_LO_Y : 0
  const cos = Math.cos(f.angle) * dpr
  const sin = Math.sin(f.angle) * dpr
  ctx.globalAlpha = dark ? alpha : Math.min(0.98, alpha ** 0.7)
  ctx.setTransform(cos, sin, -sin, cos, f.x * dpr, f.y * dpr)
  ctx.drawImage(atlas, sx, sy, cell, cell, -half, -half, d, d)
}

function drawFlakes(
  ctx: WinterContext,
  world: SnowWorld,
  sprites: SpriteTriple,
  flakeAtlas: FlakeSprite | null,
  dark: boolean,
  dpr: number,
  masterAlpha: number,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, world.width, world.height)
  if (masterAlpha <= 0.01) return
  const fadeBottom = !floorInView(world)
  // Pass 1: unrotated far-layer dots (plus all flakes when atlas has not loaded yet).
  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f || (flakeAtlas && f.layer > 0)) continue
    const alpha = flakeOpacity(f, world.height, fadeBottom) * masterAlpha
    drawFlake(ctx, f.x, f.y, f.radius, alpha, sprites[f.layer], dark)
  }
  // Pass 2: rotated mid/foreground flake atlas sprites, batching transform work away from dots.
  if (flakeAtlas) {
    let drewSprite = false
    for (let i = 0; i < world.flakes.length; i++) {
      const f = world.flakes[i]
      if (!f || f.layer === 0) continue
      const alpha = flakeOpacity(f, world.height, fadeBottom) * masterAlpha
      if (alpha <= 0.01) continue
      drawFlakeSprite(ctx, flakeAtlas, f, alpha, dark, dpr)
      drewSprite = true
    }
    if (drewSprite) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }
  if (world.sprayCount > 0) {
    const spraySprite = sprites[2] ?? sprites[1]
    for (let i = 0; i < world.sprayCount; i++) {
      const sx = (world.sprayX[i] as number) - world.viewX
      const sy = (world.sprayY[i] as number) - world.viewY
      if (sx < -20 || sx > world.width + 20 || sy < -20 || sy > world.height + 20) continue
      const t = Math.min(1, (world.sprayAge[i] as number) / Math.max(0.01, world.sprayLife[i] as number))
      drawFlake(ctx, sx, sy, world.sprayR[i] as number, (1 - t) ** 1.4 * 0.92 * masterAlpha, spraySprite, dark)
    }
  }
  ctx.globalAlpha = 1
}

const TRANSLATE3D_PX = /^translate3d\(([-\d.eE+]+)px,\s*([-\d.eE+]+)px,/

/**
 * What a card shows near its lower corners and sides that its frost keeps off: a device mark in a
 * bottom corner or a device stripe along a side (nodes.css, core/device-marker.ts), and the accent
 * along a waiting card's left edge (design-system.css .card[data-col="me"]).
 */
function frostMarks(el: HTMLElement, col: CardCol): number {
  let marks = col === 'me' ? MARK_SIDE_LEFT : 0
  const corner = el.getElementsByClassName('card-device-corner')[0]
  if (corner && !corner.classList.contains('at-top-left') && !corner.classList.contains('at-top-right')) {
    marks |= corner.classList.contains('at-bottom-left') ? MARK_BOTTOM_LEFT : MARK_BOTTOM_RIGHT
  }
  const stripe = el.getElementsByClassName('card-device-stripe')[0]
  if (stripe?.classList.contains('at-left')) marks |= MARK_SIDE_LEFT
  if (stripe?.classList.contains('at-right')) marks |= MARK_SIDE_RIGHT
  return marks
}

/** The cards' corner radius as the page draws it (px), undefined when it does not say. */
function cornerRadius(el: HTMLElement): number | undefined {
  if (typeof getComputedStyle !== 'function') return undefined
  const r = Number.parseFloat(getComputedStyle(el).borderBottomLeftRadius)
  return Number.isFinite(r) && r > 0 ? r : undefined
}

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

  const bitmap = async ({ width, height, svg }: FrostPicture): Promise<string> => {
    const img = new Image()
    await new Promise((loaded, failed) => {
      img.onload = loaded
      img.onerror = failed
      img.src = `data:image/svg+xml,${encodeURIComponent(svg)}`
    })
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('no canvas')
    ctx.drawImage(img, 0, 0, width, height)
    const blob = await new Promise<Blob | null>(done => canvas.toBlob(done))
    canvas.width = 0
    canvas.height = 0
    if (!blob) throw new Error('no picture')
    return URL.createObjectURL(blob)
  }

  const letGo = (urls: readonly string[] = []) => {
    for (const url of urls) URL.revokeObjectURL(url)
  }

  const draw = async (theme: FrostTheme, density: number, cardWidth: number): Promise<void> => {
    const mine = ++run
    const fresh = new Map<FrostKind, string[]>()
    for (const kind of rules.keys()) {
      const urls: string[] = []
      try {
        for (const picture of frostPictures(kind, theme, density, cardWidth)) urls.push(await bitmap(picture))
        fresh.set(kind, urls)
      } catch {
        letGo(urls)
      }
      if (!live || mine !== run) break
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
      const density = Math.min(2, window.devicePixelRatio || 1)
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
  el.classList.remove('snow-from-work', 'snow-from-me', 'snow-from-ext', 'snow-from-done', 'snow-from-idle')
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

export function SnowCanvas({
  intensity = 1,
  snowDepthCm,
  crosswind,
}: {
  intensity?: number
  snowDepthCm?: number | undefined
  crosswind?: number | undefined
} = {}) {
  const enabled = useSnowEnabled(true)
  const windRef = useRef(crosswind)
  windRef.current = crosswind
  const intensityRef = useRef(intensity)
  intensityRef.current = intensity
  const depthRef = useRef(snowDepthCm)
  depthRef.current = snowDepthCm
  const iciclesEnabled = useIciclesEnabled()
  const { light, auto } = useSnowQuality()
  const bellsEnabled = useBellsEnabled()
  const reducedMotion = useReducedMotion()
  const t = useOptionalT()
  const clearLabel = t ? t('snow.clearFloor') : 'Clear floor snow'
  const { data, ui, dropped } = useBoardContext()
  // When each card last worked or went to sleep (item.activity), which its ice grows from (#1203);
  // read by the measure, which runs again whenever the board's data changes.
  const coldByKey = useMemo(() => {
    const byKey = new Map<string, number>()
    for (const item of data?.items ?? []) if (item.activity) byKey.set(item.key, item.activity)
    return byKey
  }, [data?.items])
  const coldByKeyRef = useRef(coldByKey)
  coldByKeyRef.current = coldByKey
  const anchorRef = useRef<HTMLDivElement>(null)
  const heapsRef = useRef<HTMLDivElement>(null)
  const heapCanvasRef = useRef<HTMLCanvasElement>(null)
  const floorCanvasRef = useRef<HTMLCanvasElement>(null)
  const iciclesRef = useRef<HTMLDivElement>(null)
  const icicleCanvasRef = useRef<HTMLCanvasElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const frogStageRef = useRef<HTMLDivElement>(null)
  const frogTrackRef = useRef<HTMLDivElement>(null)
  const frogBtnRef = useRef<HTMLButtonElement>(null)
  const augerRef = useRef<SVGGElement>(null)
  const wheelFrontRef = useRef<SVGGElement>(null)
  const wheelBackRef = useRef<SVGGElement>(null)
  const beanieRef = useRef<SVGGElement>(null)
  const armDriveRef = useRef<SVGGElement>(null)
  const armWaveRef = useRef<SVGGElement>(null)
  const sparkleRef = useRef<SVGGElement>(null)
  const snowmanRef = useRef<HTMLDivElement>(null)
  const frogActionsRef = useRef<FrogActions>(NO_FROG)
  const measureTriggerRef = useRef<(() => void) | null>(null)
  const ensureRunningRef = useRef<(() => void) | null>(null)
  const frostColsRef = useRef(new Map<string, CardCol>())
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const iciclesOnRef = useRef(iciclesEnabled)
  iciclesOnRef.current = iciclesEnabled
  const bellsOnRef = useRef(bellsEnabled)
  bellsOnRef.current = bellsEnabled
  const lightRef = useRef(light)
  lightRef.current = light
  // Slow frames bring the light winter only where the owner left the choice to the board.
  const lightByPaceRef = useRef(true)
  lightByPaceRef.current = auto
  const lightTriggerRef = useRef<(() => void) | null>(null)
  const icicleToggleTriggerRef = useRef<((on: boolean) => void) | null>(null)
  const filterChangedRef = useRef(false)

  // What was built from the floor's snow (#1414), where it stands on this page, and the hats of those
  // built here just now.
  const winter = useWinter(enabled)
  const winterRef = useRef(winter)
  winterRef.current = winter
  const tRef = useRef(t)
  tRef.current = t
  const [placed, setPlaced] = useState<readonly Placed[]>([])
  const [hats, setHats] = useState<Readonly<Record<string, HatState>>>({})
  const stripRef = useRef<HTMLDivElement>(null)
  const ballsRef = useRef<HTMLDivElement>(null)
  const sayRef = useRef<HTMLDivElement>(null)
  const yardRef = useRef<SnowYard | null>(null)
  const placeTriggerRef = useRef<(() => void) | null>(null)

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
    if (!enabled) return
    const root = document.documentElement
    root.dataset.snow = '1'
    // The cards were there before the snow (#1460): their frost comes over them, it does not pop up.
    root.dataset.snowComes = '1'
    const come = setTimeout(() => delete root.dataset.snowComes, COMES_MS)
    return () => {
      clearTimeout(come)
      delete root.dataset.snow
      delete root.dataset.snowComes
    }
  }, [enabled])

  // Which winter the page shows, for whoever looks (a test, a measurement): the light one is marked.
  useEffect(() => {
    if (typeof document === 'undefined') return
    if (enabled && light) document.documentElement.dataset.snowLight = '1'
    else delete document.documentElement.dataset.snowLight
    return () => {
      delete document.documentElement.dataset.snowLight
    }
  }, [enabled, light])

  const mounted = enabled || (fadingOut && !reducedMotion)

  useEffect(() => {
    if (!mounted) return
    const anchor = anchorRef.current
    const heaps = heapsRef.current
    const heapElement = heapCanvasRef.current
    const floorCanvas = floorCanvasRef.current
    const icicleLayer = iciclesRef.current
    const icicleElement = icicleCanvasRef.current
    const canvas = canvasRef.current
    if (!anchor || !heaps || !heapElement || !floorCanvas || !icicleLayer || !icicleElement || !canvas) return
    const { canvas: viewport, ctx: overlay } = winterSurface(canvas)
    const { canvas: heapCanvas, ctx: heapCtx } = winterSurface(heapElement)
    const { canvas: icicleCanvas, ctx: icicleCtx, emptySize: emptyIce } = winterSurface(icicleElement)
    if (!overlay || !heapCtx) return
    const ctx = overlay
    const page = anchor.parentElement ?? document.body
    const frost = frostPainter()

    const width = window.innerWidth || 0
    const height = window.innerHeight || 0
    const heapPx = SCALE / CELL
    const software = !reducedMotion && seasonTier().software
    const softwareDesktop = () => software && !phoneNow() && !touchScreen()
    const snowScale = (dpr: number, w: number, h: number) =>
      reducedMotion
        ? viewScale(dpr, lightRef.current, w, h)
        : particleScale(dpr, lightRef.current, w, h, softwareDesktop())
    let dpr = snowScale(window.devicePixelRatio || 1, width, height)
    let icicleDpr = dpr
    // Page-space canvases cover a sliding band on long boards.
    let iceW = 0
    let iceH = 0
    let bandTop = 0
    let bandH = 0
    let banded = false

    // Scale the actual count, including on a small screen that never reaches MAX_FLAKES.
    const count = (w: number, h: number) => snowCount(w, h, lightRef.current, intensityRef.current, softwareDesktop())
    const world = createSnowWorld(width, height, {
      prefill: !reducedMotion,
      maxFlakes: count(width, height),
    })
    // Keep the full-screen backing store only while something flies through it.
    // A few grains can still be settling on the page long after the sky clears.
    const sizeOverlay = (needed: boolean) => {
      const w = needed ? Math.max(1, Math.floor(world.width * dpr)) : 1
      const h = needed ? Math.max(1, Math.floor(world.height * dpr)) : 1
      if (viewport.width === w && viewport.height === h) return
      viewport.width = w
      viewport.height = h
      // Chromium leaves a desynchronized canvas's last picture on the screen until something is drawn
      // on it again, which at 0 × 0 nothing can be. Without this one clear pixel the ice of the last
      // ride came back over the cards each time the mouse woke the layer (#1636).
      if (!needed) ctx.clearRect(0, 0, 1, 1)
    }
    let staticFlakesDirty = reducedMotion
    const boardEl = document.getElementById('board')
    const sideways = sidewaysSnow(world, {
      board: boardEl,
      heaps,
      heapCanvas: heapElement,
      heapCtx,
      heapSurface: heapCanvas,
      icicles: icicleLayer,
      icicleCanvas: icicleElement,
      floorCanvas,
    })
    const fastIcicles = isFastIcicles(typeof window !== 'undefined' ? window.location.search : '')
    // A review of the ice (?icicles=age): the cards look cold for these ages in turn (#1203).
    const reviewAges = iceReviewAges(typeof window !== 'undefined' ? window.location.search : '')
    const icicles = createIcicleWorld({
      growthScale: fastIcicles ? FAST_GROWTH_SCALE : 1,
      still: reducedMotion || lightRef.current,
      plain: lightRef.current,
    })
    const icicleSprites = createIcicleSpriteCache()
    const releaseIce = () => {
      if (icicleCanvas.width === emptyIce && icicleCanvas.height === emptyIce) return
      icicleCanvas.width = emptyIce
      icicleCanvas.height = emptyIce
      disposeIcicleSprites(icicleSprites)
    }
    let scrollingNow = () => false
    /** The static ice layer up to date: only what changed on it is drawn (drawStaticIcicles). */
    const paintIce = (scrolling = scrollingNow()) => {
      if (icicleCtx)
        drawStaticIcicles(icicleCtx, icicles, icicleSprites, dark, icicleDpr, iceW, iceH, bandTop, scrolling)
    }
    const tinkle = createIceTinkle()
    const tile = heapCtx.createImageData(TILE * SCALE, TILE * SCALE)
    // Where the page's corner is in the document: what a scroll does not change.
    const origin = { x: 0, y: 0 }
    const watched = new WeakSet<Element>()
    let dark = isDarkTheme()
    let spriteGen = 0
    let sprites: SpriteTriple = [null, null, null]
    let atlasSource: HTMLImageElement | null = null
    let flakeAtlas: FlakeSprite | null = null
    const promoteSprites = (triple: SpriteTriple) => {
      for (let i = 0; i < 3; i++) releaseSprite(sprites[i])
      sprites = triple
      if (typeof createImageBitmap !== 'function') return
      const gen = spriteGen
      for (let i = 0; i < 3; i++) {
        const src = triple[i]
        if (!src || !(src instanceof HTMLCanvasElement)) continue
        void createImageBitmap(src).then(
          bmp => {
            if (disposed || gen !== spriteGen) {
              bmp.close()
              return
            }
            if (sprites[i] === src) sprites[i] = bmp
            else bmp.close()
            src.width = 0
            src.height = 0
          },
          () => {},
        )
      }
    }
    const promoteAtlas = (tinted: HTMLCanvasElement | null) => {
      releaseSprite(flakeAtlas)
      flakeAtlas = tinted
      if (!tinted || typeof createImageBitmap !== 'function') return
      const gen = spriteGen
      void createImageBitmap(tinted).then(
        bmp => {
          if (disposed || gen !== spriteGen) {
            bmp.close()
            return
          }
          if (flakeAtlas === tinted) flakeAtlas = bmp
          else bmp.close()
          tinted.width = 0
          tinted.height = 0
        },
        () => {},
      )
    }
    promoteSprites(makeFlakeSprites(dark))
    let atlasRequested = false
    const ensureAtlas = () => {
      if (atlasRequested || !world.snowing) return
      atlasRequested = true
      void loadFlakeAtlasSource().then(src => {
        if (disposed || !src) return
        atlasSource = src
        promoteAtlas(tintFlakeAtlas(src, dark))
        if (reducedMotion && world.snowing) drawFlakes(ctx, world, sprites, flakeAtlas, dark, dpr, 1)
      })
    }
    // One byte per grid tile. The margin around a heap is usually transparent and
    // needs no compositor update unless we already painted snow there.
    let occupied = new Uint8Array(0)
    let drainId = 0
    let drainAt = 0
    let pendingTime = 0
    let nextSettlePaint = 0
    let nextHeapPaint = 0
    let lastAgeMs = Date.now()
    let lastAwakeAt = performance.now()
    let measureQueued = false
    let resizeRaf = 0
    let hadCards = false
    let stale = false
    let toolbarEl: Element | null = null
    let cachedCorner: number | undefined
    let cachedBorderX = 0
    let cachedCornerKey = ''
    let lastFlipMeasureAt = Number.NEGATIVE_INFINITY
    let lastFlipLayerW = 0
    interface FlipEnv {
      anchorLeft: number
      anchorTop: number
      anchorW: number
      pageBottom: number
      toolbarBottom: number
      innerW: number
      innerH: number
      scrollX: number
      scrollY: number
    }
    let pendingFlipEnv: FlipEnv | null = null
    let pendingFlipSnap: FlipSnapshot | null = null
    let prevHeapsW = -1
    let prevHeapsH = -1
    let prevIceLayerW = -1
    let prevIceLayerH = -1
    let prevTrackW = -1
    let prevTrackH = -1
    let prevFrogTransform = ''
    let prevSnowmanTransform = ''
    let relayoutTimer: ReturnType<typeof setTimeout> | undefined
    let fadeTimer: ReturnType<typeof setInterval> | undefined
    let eggHideTimer: ReturnType<typeof setTimeout> | undefined
    let eggFadeTimer: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    let brushHasPrev = false
    let brushPrevX = 0
    let brushPrevY = 0
    let ptrValid = false
    let ptrX = 0
    let ptrY = 0
    let ptrAt = 0
    let swipePending = false
    let swipeX0 = 0
    let swipeY0 = 0
    let swipeAt0 = 0
    let swipeX1 = 0
    let swipeY1 = 0
    let swipeAt1 = 0

    type FrogPhase =
      | 'idle'
      | 'pass'
      | 'turn'
      | 'return'
      | 'turnHome'
      | 'wave'
      // With somebody on the floor (#1414): she stops before him, brings him his hat, takes offence, throws back.
      | 'honk'
      | 'gift'
      | 'given'
      | 'sulk'
      | 'aim'
    const frog = {
      phase: 'idle' as FrogPhase,
      x: { v: 0, vel: 0 } as SpringVar,
      y: { v: 0, vel: 0 } as SpringVar,
      facing: { v: 1, vel: 0 } as SpringVar,
      scale: { v: 1, vel: 0 } as SpringVar,
      scaleTarget: 1,
      homeX: 0,
      layerW: 0,
      layerH: 0,
      passIndex: 0,
      passCount: 2,
      passDir: -1 as -1 | 1,
      lastClearX: 0,
      wheelAngle: 0,
      augerAngle: 0,
      pauseLeft: 0,
      egg: 'none' as ClearEasterEgg,
      eggTime: 0,
      eggPop: { v: 0, vel: 0 } as SpringVar,
      eggTarget: 0,
      eggActive: 'none' as ClearEasterEgg,
      /** 1 while she drives around somebody, in front of him: nearer, so larger. */
      near: { v: 0, vel: 0 } as SpringVar,
      honked: new Set<string>(),
      gift: null as { id: string; x: number } | null,
      /** Hit while at work: she comes back to it later. */
      grudge: false,
      hits: 0,
      throws: 0,
    }
    let yard: SnowYard | null = null
    let cardRects: readonly CardRect[] = []
    let placedKey = ''
    let ballKnocks = 0
    let pokes = 0
    /** Taps on one nose, and when the last of them was. */
    let nose = { id: '', n: 0, at: 0 }
    /** The hand going to and fro over the frog: where it turned about last, which way it goes, how often. */
    const rub = { x: 0, way: 0, n: 0, at: 0 }
    let petted = false
    let awaySince = 0
    const hatTimers = new Set<ReturnType<typeof setTimeout>>()
    const clearOpts = { chutePx: 0, chuteYPx: 0, sprayDir: 1 as -1 | 1, fraction: 1 }
    const icicleStepOpts = { allowSpawns: true }

    const setSvgHidden = (el: SVGGElement | null, hidden: boolean) => {
      if (el) el.style.display = hidden ? 'none' : ''
    }

    /** The frog hops and waves where it stands, then is idle again. */
    const startWave = () => {
      frog.phase = 'wave'
      frog.eggTime = 0
      frog.y.v = 0
      frog.y.vel = -125
      setSvgHidden(armDriveRef.current, true)
      setSvgHidden(armWaveRef.current, false)
      setSvgHidden(sparkleRef.current, false)
      if (frogBtnRef.current) frogBtnRef.current.dataset.egg = 'wave'
    }

    const clearEgg = () => {
      clearTimeout(eggHideTimer)
      clearTimeout(eggFadeTimer)
      eggHideTimer = undefined
      eggFadeTimer = undefined
      frog.eggActive = 'none'
      frog.eggPop.v = 0
      frog.eggPop.vel = 0
      frog.eggTarget = 0
      if (snowmanRef.current) {
        snowmanRef.current.hidden = true
        delete snowmanRef.current.dataset.fading
        snowmanRef.current.style.transform = ''
      }
      if (beanieRef.current) {
        setSvgHidden(beanieRef.current, true)
        delete beanieRef.current.dataset.fading
        beanieRef.current.style.transform = ''
      }
      if (armWaveRef.current) {
        setSvgHidden(armWaveRef.current, true)
        armWaveRef.current.style.transform = ''
      }
      if (sparkleRef.current) {
        setSvgHidden(sparkleRef.current, true)
        sparkleRef.current.style.opacity = ''
      }
      setSvgHidden(armDriveRef.current, false)
      if (frogBtnRef.current) delete frogBtnRef.current.dataset.egg
    }

    const applyFrogTransform = (bobY: number) => {
      const btn = frogBtnRef.current
      if (!btn) return
      const size = frog.scale.v * (1 + 0.12 * frog.near.v)
      const sx = size * frog.facing.v
      const sy = size
      const ty = frog.y.v + bobY
      const nextTransform = `translate3d(${frog.x.v.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`
      if (nextTransform !== prevFrogTransform) {
        prevFrogTransform = nextTransform
        btn.style.transform = nextTransform
      }
      const wheelSpin = frog.phase === 'idle' || frog.phase === 'wave' ? '' : `rotate(${frog.wheelAngle.toFixed(1)}deg)`
      const augerSpin = frog.phase === 'pass' || frog.phase === 'turn' ? `rotate(${frog.augerAngle.toFixed(1)}deg)` : ''
      if (augerRef.current && augerRef.current.style.transform !== augerSpin)
        augerRef.current.style.transform = augerSpin
      if (wheelFrontRef.current && wheelFrontRef.current.style.transform !== wheelSpin)
        wheelFrontRef.current.style.transform = wheelSpin
      if (wheelBackRef.current && wheelBackRef.current.style.transform !== wheelSpin)
        wheelBackRef.current.style.transform = wheelSpin
      if (frog.eggActive === 'snowman' && snowmanRef.current) {
        const sxPos = Math.max(8, frog.homeX - SNOWMAN_W - SNOWMAN_GAP)
        const nextSm = `translate3d(${sxPos.toFixed(2)}px, 0, 0) scale(${frog.eggPop.v.toFixed(4)})`
        if (nextSm !== prevSnowmanTransform) {
          prevSnowmanTransform = nextSm
          snowmanRef.current.style.transform = nextSm
        }
      } else if (frog.eggActive === 'beanie' && beanieRef.current) {
        beanieRef.current.style.transform = `scale(${frog.eggPop.v.toFixed(4)})`
      }
    }

    /** A line over a place on the floor (content px, and how high over it), gone by itself. */
    const say = (key: string, x: number, up: number, vars?: Record<string, number>) => {
      const el = sayRef.current
      const text = tRef.current?.(key, vars)
      if (!el || !text) return
      el.textContent = text
      el.hidden = false
      const half = el.offsetWidth / 2
      const left = Math.max(6, Math.min(frog.layerW - half * 2 - 6, x - half))
      el.style.left = `${left.toFixed(1)}px`
      el.style.bottom = `${Math.round(up + 9)}px`
      el.style.setProperty('--tip', `${Math.max(14, Math.min(half * 2 - 14, x - left)).toFixed(1)}px`)
      // From the start again, also when the last line is not gone yet.
      el.style.animation = 'none'
      void el.offsetWidth
      el.style.animation = ''
    }
    const frogSays = (key: string, vars?: Record<string, number>) => say(key, frog.x.v + FROG_W * 0.64, FROG_H, vars)
    const manSays = (key: string, at: Placed) =>
      say(key, at.x, (at.figure.high + at.man.r[2] * 1.2) * at.figure.scale * (1 - 0.5 * at.man.melt))
    const knock = (id: string) => {
      const el = frogTrackRef.current?.querySelector(`[data-man="${id}"] .snowman-knock`)
      if (!el) return
      el.removeAttribute('data-knock')
      void (el as HTMLElement).offsetWidth
      el.setAttribute('data-knock', '1')
    }
    const setMood = (mood: 'sulk' | 'purr' | null) => {
      if (!frogBtnRef.current) return
      if (mood) frogBtnRef.current.dataset.mood = mood
      else delete frogBtnRef.current.dataset.mood
    }
    /** What nobody announces: the frog keeps it in her log, with the tree's things (viewers/tree/log.ts). */
    const found = (name: string) => changeWinter({ op: 'tree-done', id: `egg-${name}`, won: [] })
    /** The carrot goes a little further than the rest of it. */
    const sneeze = (at: Placed) => {
      nose.n = 0
      const el = frogTrackRef.current?.querySelector<HTMLElement>(`[data-man="${at.man.id}"]`)
      if (el) {
        delete el.dataset.sneeze
        void el.offsetWidth
        el.dataset.sneeze = '1'
      }
      manSays('man.sneeze', at)
      found('nose')
    }
    const pokeMan = (at: Placed, inFace: boolean) => {
      const now = performance.now()
      nose = {
        id: at.man.id,
        n: inFace && nose.id === at.man.id && now - nose.at < 1500 ? nose.n + 1 : Number(inFace),
        at: now,
      }
      if (at.man.melt >= 1) {
        manSays('man.gone', at)
        changeWinter({ op: 'snowman-off', id: at.man.id })
        return
      }
      knock(at.man.id)
      if (nose.n === 3) return sneeze(at)
      if (frogTrackRef.current?.dataset.turned) {
        delete frogTrackRef.current.dataset.turned
        manSays('man.turned', at)
        found('turned')
        return
      }
      const line = 1 + (pokes++ % LINES)
      manSays(at.man.melt > 0.35 ? `man.melt.${line}` : `man.${lookOf(at.man.look).id}.${line}`, at)
    }
    /** One stroke more; a few of them to and fro, and she purrs. */
    const stroke = () => {
      const now = performance.now()
      rub.n = now - rub.at < 1200 ? rub.n + 1 : 1
      rub.at = now
      if (rub.n < 4 || (frog.phase !== 'idle' && frog.phase !== 'sulk')) return
      rub.n = 0
      petted = true
      const cross = frog.phase === 'sulk'
      if (cross) {
        frog.phase = 'idle'
        frog.grudge = false
      }
      setMood('purr')
      clearTimeout(purrTimer)
      purrTimer = setTimeout(() => frog.phase !== 'sulk' && setMood(null), 2600)
      frogSays(cross ? 'frog.forgiven' : 'frog.purr')
      found('pet')
    }
    let purrTimer: ReturnType<typeof setTimeout> | undefined
    /** They stand still while somebody looks. */
    const onAway = () => {
      const track = frogTrackRef.current
      if (document.hidden) awaySince = performance.now()
      else if (track && awaySince && performance.now() - awaySince > AWAY_MS)
        if (track.dataset.turned) delete track.dataset.turned
        else track.dataset.turned = '1'
    }
    if (!reducedMotion) document.addEventListener('visibilitychange', onAway)
    const sulk = () => {
      frog.grudge = false
      frog.phase = 'sulk'
      frog.pauseLeft = 4
      setMood('sulk')
    }

    /** The snowmen where they stand on a page of this width, smaller under a card that hangs low. */
    const placeMen = () => {
      const { layerW, layerH } = frog
      const next = layerW
        ? winterRef.current.snowmen.map(man => {
            const x = Math.max(44, Math.min(Math.max(44, frog.homeX - 34), man.x * layerW))
            const side = man.r[1] + 34
            let room = layerH
            for (const r of cardRects) {
              // A card's place in the layer: on a board that scrolls sideways, as far along as it scrolled.
              const left = r.left - world.cardX
              if (left < x + side && left + r.width > x - side)
                room = Math.min(room, layerH - r.top - (r.height ?? 0) - 6)
            }
            return { man, x, figure: figureOf(man.r, Math.max(0, room)) }
          })
        : []
      yard?.setMen(next)
      const key = JSON.stringify(next)
      if (key === placedKey) return
      placedKey = key
      setPlaced(next)
    }
    placeTriggerRef.current = placeMen

    /** Three on one another: he is a snowman, and one of the board's. */
    const built = (balls: readonly [Ball, Ball, Ball]) => {
      const { x } = balls[0]
      const id = `m${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`
      const standing = winterRef.current.snowmen.filter(s => s.melt < 1).map(s => s.look)
      setHats(all => ({ ...all, [id]: 'wait' }))
      changeWinter({
        op: 'snowman',
        id,
        x: Math.max(0, Math.min(1, x / frog.layerW)),
        r: [kept(balls[0].r), kept(balls[1].r), kept(balls[2].r)],
        look: pickLook(Math.random, standing),
      })
      if (frog.phase === 'idle' && frog.homeX - x < Math.max(440, frog.layerW * 0.45)) {
        clearEgg()
        frog.egg = 'none'
        frog.gift = { id, x: x + balls[0].r }
        frog.phase = 'gift'
        frog.pauseLeft = 1.3
        return
      }
      const timer = setTimeout(() => {
        hatTimers.delete(timer)
        setHats(all => ({ ...all, [id]: 'sky' }))
      }, 2700)
      hatTimers.add(timer)
    }

    /** What the frog's machine takes between two places: the snow, a lone ball and what is left of a melted one. */
    const clearTo = (from: number, to: number, standing: readonly Post[]) => {
      let removed = 0
      for (const [a, b] of openStretches(from, to, standing)) removed += clearFloorRange(world, a, b, clearOpts)
      const lo = Math.min(from, to)
      const hi = Math.max(from, to)
      if (yard?.swallow(lo, hi))
        puffSnow(world, clearOpts.chutePx, clearOpts.chuteYPx, clearOpts.sprayDir * 190, -190, 26)
      for (const man of winterRef.current.snowmen) {
        const x = man.x * frog.layerW
        if (man.melt < 1 || x < lo || x >= hi) continue
        changeWinter({ op: 'snowman-off', id: man.id })
        frogSays('frog.puddle')
      }
      return removed
    }

    /**
     * The tiles that changed: painted by the model, put on the layer. With `most`, at most that many
     * and for no longer than a frame can spare; the rest are drawn in the frames after it.
     */
    const drawHeaps = (most?: number, frameMs = 0, maxBudgetMs = Number.POSITIVE_INFINITY) => {
      if (!world.dirtyLen && !world.wiped) return
      if (world.wiped) {
        heapCtx.clearRect(0, 0, heapCanvas.width, heapCanvas.height)
        sideways.wipe()
        if (occupied.length !== world.tileDirty.length) occupied = new Uint8Array(world.tileDirty.length)
        else occupied.fill(0)
        world.wiped = false
      }
      const until = performance.now() + Math.min(tileBudget(frameMs), maxBudgetMs)
      const bandTopPx = Math.round(bandTop * heapPx)
      drainDirty(
        world,
        t => {
          // The floor's own canvas, while the board scrolls sideways, holds all of the floor, whatever the band.
          if (sideways.owns(t)) {
            paintTile(world, t, tile.data, dark)
            sideways.put(tile, t)
            return
          }
          const y = ((t / world.tilesX) | 0) * TILE * SCALE - bandTopPx
          if (y < 0 || y >= heapCanvas.height) return
          const visible = paintTile(world, t, tile.data, dark)
          if (!visible) {
            if (!occupied[t]) return
            occupied[t] = 0
            heapCtx.clearRect((t % world.tilesX) * TILE * SCALE, y, TILE * SCALE, TILE * SCALE)
            return
          }
          occupied[t] = 1
          heapCtx.putImageData(tile, (t % world.tilesX) * TILE * SCALE, y)
        },
        most,
        most === undefined ? undefined : () => performance.now() >= until,
      )
    }

    /** With no frame loop running, what changed is still drawn a frame's share at a time, not all in one task. */
    const drawSoon = () => {
      if (disposed || engine.running || drainId !== 0) return
      drainId = requestAnimationFrame(now => {
        drainId = 0
        if (disposed || engine.running) return
        drawHeaps(TILES_PER_FRAME, drainAt === 0 ? 0 : now - drainAt)
        drainAt = now
        if (world.dirtyLen > 0 || world.wiped) drawSoon()
        else drainAt = 0
      })
    }

    // Keep overlapping pixels when the window moves. Only the newly exposed strip needs
    // grain rasterization. Ice already has its sprite pictures, ready to stamp in the new window.
    const alignBand = (y: number) => {
      const top = snowBandTop(bandTop, y - origin.y, world.height, bandH, frog.layerH)
      if (top === bandTop) return
      const delta = top - bandTop
      const deltaPx = Math.round(delta * heapPx)
      bandTop = top
      // Along with the board too, while it scrolls sideways (snow-sideways.ts).
      sideways.band(top)
      nextSettlePaint = 0
      if (Math.abs(deltaPx) < heapCanvas.height && !world.wiped) {
        heapCtx.globalCompositeOperation = 'copy'
        heapCtx.drawImage(heapCanvas, 0, -deltaPx)
        heapCtx.globalCompositeOperation = 'source-over'
      } else world.wiped = true
      const size = TILE * CELL
      const bandCssH = heapCanvas.height / heapPx
      const from = delta > 0 && !world.wiped ? top + bandCssH - delta : top
      const to = delta < 0 && !world.wiped ? top - delta : top + bandCssH
      markAllDirty(world, Math.floor(from / size), Math.min(world.tilesY, Math.ceil(to / size)))
      if (iciclesOnRef.current) {
        const deltaIcePx = Math.round(delta * icicleDpr)
        const layer = icicleSprites.layer
        const iceCssH = icicleCanvas.height / Math.max(0.01, icicleDpr)
        if (
          icicleCtx &&
          !layer.stale &&
          layer.dpr === icicleDpr &&
          deltaIcePx !== 0 &&
          Math.abs(deltaIcePx) < icicleCanvas.height &&
          Math.abs(delta * icicleDpr - deltaIcePx) < 0.01
        ) {
          icicleCtx.save()
          icicleCtx.setTransform(1, 0, 0, 1, 0, 0)
          icicleCtx.globalCompositeOperation = 'copy'
          icicleCtx.drawImage(icicleCanvas, 0, -deltaIcePx)
          icicleCtx.restore()
          const stripFrom = delta > 0 ? Math.max(top, top + iceCssH - delta - 2) : top
          const stripTo = delta > 0 ? top + iceCssH : Math.min(top + iceCssH, top - delta + 2)
          scrollStaticIcicles(icicleSprites, stripFrom, stripTo)
        } else {
          forgetStaticIcicles(icicleSprites)
        }
        paintIce(true)
      }
    }
    const onBandScroll = () => {
      if (disposed || engine.running || document.hidden) return
      const before = bandTop
      alignBand(window.scrollY || 0)
      if (bandTop !== before) drawSoon()
    }

    const measure = (settled = false) => {
      measureQueued = false
      if (resizeRaf) {
        cancelAnimationFrame(resizeRaf)
        resizeRaf = 0
      }
      if (disposed) return
      if (document.hidden) {
        stale = true
        return
      }
      stale = false
      const snap =
        pendingFlipSnap && pendingFlipEnv && performance.now() - pendingFlipSnap.time < 50 ? pendingFlipSnap : null
      const env = snap ? pendingFlipEnv : null
      pendingFlipSnap = null
      pendingFlipEnv = null

      // Read phase first: collect all DOM geometry before touching any style or canvas attributes,
      // so reading card rects never forces a synchronous layout flush after our own writes.
      const nextW = env ? env.innerW : window.innerWidth || 0
      const nextH = env ? env.innerH : window.innerHeight || 0
      const deviceDpr = window.devicePixelRatio || 1
      const scrollY = snap ? snap.scrollY : window.scrollY || 0
      const nextDpr = snowScale(deviceDpr, nextW, nextH)
      const target = count(nextW, nextH)
      const placeCache = env ? null : new Map<HTMLElement, { left: number; top: number }>()
      const at = env
        ? { left: env.anchorLeft + env.scrollX, top: env.anchorTop + env.scrollY }
        : placeOf(anchor, placeCache as Map<HTMLElement, { left: number; top: number }>)
      if (!toolbarEl?.isConnected) toolbarEl = document.querySelector('.toolbar')
      const toolbarBottom = env ? env.toolbarBottom : (toolbarEl?.getBoundingClientRect().bottom ?? 0)
      const layerW = env ? Math.round(env.anchorW) : anchor.offsetWidth
      const pageEnd = env
        ? env.pageBottom + env.scrollY
        : placeOf(page, placeCache as Map<HTMLElement, { left: number; top: number }>).top + page.offsetHeight
      const layerH = Math.max(pageEnd, nextH) - at.top

      if (!settled && world.cols !== 0 && Math.min(MAX_COLS, Math.ceil(layerW / CELL)) !== world.cols) {
        // The page is changing width: the heaps step aside and come back where the cards end up.
        if (!heaps.classList.contains('away')) heaps.classList.add('away')
        clearTimeout(relayoutTimer)
        relayoutTimer = setTimeout(() => measure(true), RELAYOUT_MS)
        return
      }

      // On a board that scrolls sideways the cards are taken from its left edge, wherever it scrolled
      // to; a card's place on the screen has that scroll taken off (snow-sideways.ts).
      const boardLeft = boardEl
        ? sideways.fit(
            () =>
              placeOf(boardEl, (placeCache ?? undefined) as Map<HTMLElement, { left: number; top: number }>).left -
              at.left,
          )
        : 0
      const boardScroll = sideways.scrolled()
      const rects: CardRect[] = []
      let frostLead: HTMLElement | undefined
      let frostLeadSnapW = 0
      const iceOn = iciclesOnRef.current
      const nowMs = Date.now()
      lastAgeMs = nowMs
      if (snap) {
        for (let i = 0; i < snap.cards.length; i++) {
          const c = snap.cards[i]
          if (!c) continue
          const el = c.el
          const width = Math.round(c.width)
          const height = Math.round(c.height)
          if (width < 20 || height < 10) continue
          if (!frostLead || (el.dataset.col === 'idle' && frostLead.dataset.col !== 'idle')) {
            frostLead = el
            frostLeadSnapW = width
          }
          const col = (el.dataset.col as CardCol | undefined) ?? 'idle'
          const age = reviewAges ? reviewAges[rects.length % reviewAges.length] : undefined
          const cold = age !== undefined ? nowMs - age * 1000 : coldByKeyRef.current.get(c.id)
          rects.push({
            id: c.id,
            left: c.left + boardScroll - at.left - boardLeft,
            top: c.top - at.top,
            width,
            height,
            col,
            slide: c.slide,
            lift: c.lift,
            cold,
            mark: iceOn ? frostMarks(el, col) : 0,
          })
        }
      } else {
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
          const cardAt = placeOf(el, placeCache as Map<HTMLElement, { left: number; top: number }>)
          const { slide, lift } = flight(el)
          const col = (el.dataset.col as CardCol | undefined) ?? 'idle'
          const age = reviewAges ? reviewAges[rects.length % reviewAges.length] : undefined
          const cold = age !== undefined ? nowMs - age * 1000 : coldByKeyRef.current.get(id)
          rects.push({
            id,
            left: cardAt.left - at.left - boardLeft,
            top: cardAt.top - at.top,
            width,
            height,
            col,
            slide,
            lift,
            cold,
            mark: iceOn ? frostMarks(el, col) : 0,
          })
        }
      }
      const cornerKey = `${document.documentElement.dataset.look ?? ''}:${nextW}`
      if (frostLead && (cachedCorner === undefined || cornerKey !== cachedCornerKey)) {
        cachedCorner = cornerRadius(frostLead)
        cachedBorderX = Math.max(0, frostLead.offsetWidth - frostLead.clientWidth)
        cachedCornerKey = cornerKey
      }
      const frostLeadW = frostLead ? (snap ? Math.max(0, frostLeadSnapW - cachedBorderX) : frostLead.clientWidth) : 0
      const corner = frostLead ? cachedCorner : undefined
      if (snap) {
        lastFlipMeasureAt = performance.now()
        lastFlipLayerW = layerW
      }
      const colsToObserve = layoutResize ? document.querySelectorAll('#board .col') : null

      // Write phase: update canvases, world state, and only changed DOM styles.
      origin.x = at.left
      origin.y = at.top
      world.toolbarBottom = toolbarBottom
      if (reducedMotion && target !== world.maxFlakes) staticFlakesDirty = true
      world.maxFlakes = target
      if (nextDpr !== dpr || nextW !== world.width || nextH !== world.height) {
        staticFlakesDirty = reducedMotion
        dpr = nextDpr
        world.width = nextW
        world.height = nextH
      }

      const sized = resizeGrid(world, layerW, layerH)
      bandH = snowBandHeight(layerW, nextH)
      if (banded !== layerH > bandH) {
        banded = !banded
        if (banded) window.addEventListener('scroll', onBandScroll, { passive: true })
        else window.removeEventListener('scroll', onBandScroll)
      }
      const bandHeapH = Math.round(bandH * heapPx)
      const room = heapCanvas.height - Math.min(world.rows * SCALE, bandHeapH)
      if (
        heapCanvas.width !== world.cols * SCALE ||
        room < 0 ||
        room > SHRINK_AFTER_PX * heapPx ||
        sized === 'reset' ||
        (banded && heapCanvas.height > bandHeapH)
      ) {
        heapCanvas.width = world.cols * SCALE
        heapCanvas.height = Math.min(bandHeapH, Math.ceil((world.rows * SCALE + 16) / 32) * 32)
        heapElement.style.width = `${world.cols * CELL}px`
        heapElement.style.height = `${Math.round(heapCanvas.height / heapPx)}px`
        world.wiped = true
        markAllDirty(world)
      } else if (sized === 'grown') {
        world.wiped = true
        markAllDirty(world)
      }
      if (layerW !== prevHeapsW) {
        prevHeapsW = layerW
        heaps.style.width = `${layerW}px`
      }
      if (layerH !== prevHeapsH) {
        prevHeapsH = layerH
        heaps.style.height = `${layerH}px`
      }
      if (iceOn) {
        const visibleH = Math.min(layerH, bandH)
        const kept =
          icicleCanvas.width !== emptyIce && layerW === iceW && visibleH <= iceH && iceH - visibleH <= SHRINK_AFTER_PX
        const nextIceH = kept ? iceH : Math.min(bandH, visibleH + ICE_SPARE_PX)
        const scale = iceLayerScale(layerW, nextIceH, deviceDpr, lightRef.current)
        if (!kept || scale !== icicleDpr) {
          icicleDpr = scale
          iceW = layerW
          iceH = nextIceH
          icicleCanvas.width = Math.max(1, Math.ceil(iceW * icicleDpr))
          icicleCanvas.height = Math.max(1, Math.ceil(iceH * icicleDpr))
          icicleElement.style.width = `${iceW}px`
          icicleElement.style.height = `${iceH}px`
          clock.rebuilt()
          forgetStaticIcicles(icicleSprites)
          icicles.staticDirty = true
        }
        if (layerW !== prevIceLayerW) {
          prevIceLayerW = layerW
          icicleLayer.style.width = `${layerW}px`
        }
        if (layerH !== prevIceLayerH) {
          prevIceLayerH = layerH
          icicleLayer.style.height = `${layerH}px`
        }
      } else releaseIce()
      if (frogTrackRef.current) {
        if (layerW !== prevTrackW) {
          prevTrackW = layerW
          frogTrackRef.current.style.width = `${layerW}px`
        }
        if (layerH !== prevTrackH) {
          prevTrackH = layerH
          frogTrackRef.current.style.height = `${layerH}px`
        }
      }
      sideways.place(layerW)
      frog.layerW = layerW
      frog.layerH = layerH
      alignBand(scrollY)
      frog.homeX = Math.max(8, layerW - FROG_MARGIN - FROG_W)
      if (frog.phase === 'idle') {
        frog.x.v = frog.homeX
        frog.x.vel = 0
        applyFrogTransform(0)
      } else {
        frog.x.v = Math.min(frog.x.v, Math.max(8, layerW - FROG_W))
        if (frog.eggActive === 'snowman' && snowmanRef.current) {
          const sxPos = Math.max(8, frog.homeX - SNOWMAN_W - SNOWMAN_GAP)
          const nextSm = `translate3d(${sxPos.toFixed(2)}px, 0, 0) scale(${frog.eggPop.v.toFixed(4)})`
          if (nextSm !== prevSnowmanTransform) {
            prevSnowmanTransform = nextSm
            snowmanRef.current.style.transform = nextSm
          }
        }
      }

      if (frostLeadW > 0) frost.fit(frostLeadW)
      else if (!intensityRef.current) frost.fit(Math.min(layerW, 400))
      world.still = reducedMotion || !engine.running
      icicles.still = reducedMotion || !engine.running || lightRef.current
      const seedNow = sized === 'reset' || !hadCards
      const instantRemove = filterChangedRef.current
      filterChangedRef.current = false
      syncCards(world, rects, { seed: seedNow })
      const wasSnowing = world.snowing
      setSnowWeather(world, intensityRef.current > 0, depthRef.current)
      if (!hadCards || reducedMotion || (engine.running && world.snowing)) sizeOverlay(world.snowing)
      ensureAtlas()
      if (!wasSnowing && world.snowing) engine.start()
      nextSettlePaint = 0
      if (sized === 'reset' || world.dirtyLen > TILES_PER_FRAME) clock.rebuilt()
      if (iceOn) {
        syncIcicles(icicles, world, rects, {
          seed: seedNow,
          instantRemove,
          now: nowMs,
          corner,
        })
        if (icicles.staticDirty && icicleCtx && (!engine.running || reducedMotion || lightRef.current || !hadCards)) {
          paintIce()
        }
      }
      if (sideways.floor()) drawHeaps(0)
      if (rects.length) hadCards = true
      cardRects = rects
      let lowest = 0
      for (const r of rects) lowest = Math.max(lowest, r.top + (r.height ?? 0))
      yard?.layout(layerW, world.floor ? world.floor.row * CELL : layerH, lowest)
      placeMen()
      if (staticFlakesDirty) {
        seedStaticSnow(world)
        canvas.hidden = !world.snowing
        if (world.snowing) drawFlakes(ctx, world, sprites, flakeAtlas, dark, dpr, 1)
        staticFlakesDirty = false
      }
      drawSoon()
      if (enabledRef.current) {
        if (heaps.classList.contains('away')) heaps.classList.remove('away')
        if (iceOn) {
          if (icicleLayer.classList.contains('away')) icicleLayer.classList.remove('away')
        } else if (!icicleLayer.classList.contains('away')) {
          icicleLayer.classList.add('away')
        }
      }

      if (layoutResize && colsToObserve) {
        for (let i = 0; i < colsToObserve.length; i++) {
          const col = colsToObserve[i]
          if (!col || watched.has(col)) continue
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
    const scheduleFromResize = () => {
      if (disposed || measureQueued || resizeRaf) return
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0
        if (!disposed) measure()
      })
    }
    measureTriggerRef.current = scheduleMeasure

    const frogMoving = () =>
      frog.phase !== 'idle' ||
      Math.abs(frog.near.v) > 0.002 ||
      frog.y.v !== 0 ||
      Math.abs(frog.scale.v - frog.scaleTarget) > 0.002 ||
      Math.abs(frog.scale.vel) > 0.01 ||
      Math.abs(frog.eggPop.v - frog.eggTarget) > 0.002 ||
      Math.abs(frog.eggPop.vel) > 0.01

    // Dry frost and lying snow need no animation clock. If the snow stops mid-gesture,
    // finish settling the grains, ice and frog before hiding only the viewport overlay.
    const needsFrame = () =>
      world.snowing ||
      frogMoving() ||
      world.sprayCount > 0 ||
      grainsBusy(world) ||
      swipePending ||
      yard?.busy() === true ||
      (iciclesOnRef.current && !lightRef.current && iciclesInFlight(icicles))

    const refreshIdleAge = (nowMs = Date.now()) => {
      if (nowMs - lastAgeMs < 15_000) return
      lastAgeMs = nowMs
      if (!disposed && enabledRef.current && iciclesOnRef.current && icicleCtx && !document.hidden) {
        if (ageIcicles(icicles, world, nowMs)) paintIce()
      }
    }

    const engine = seasonEngine(canvas, {
      snow: true,
      needsFrame,
      reduced: reducedMotion,
      enabled: () => enabledRef.current,
      auto: () => lightByPaceRef.current,
      light: () => lightRef.current,
      frame: tick,
      show: () => {
        if (stale) scheduleMeasure()
        else refreshIdleAge()
      },
      hide: () => {
        pendingTime = 0
        onPointerReset()
        yard?.cancel()
      },
      unlock: () => {
        if (bellsOnRef.current) tinkle.unlock()
      },
    })
    const { clock } = engine
    scrollingNow = () => clock.scrolling

    // With reduced motion there are no frames to roll a ball in: the snowmen stand, the snow lies.
    if (!reducedMotion)
      yard = snowYard({
        world,
        origin,
        balls: () => ballsRef.current,
        strip: () => stripRef.current,
        wake: () => engine.wake(),
        free: target =>
          target instanceof Element &&
          enabledRef.current &&
          document.documentElement.dataset.snowRest === undefined &&
          !target.closest(INTERACTIVE_SEL) &&
          (target.closest('#board, .snow-hand') !== null || target.matches('html, body, .page')),
        whole: built,
        hit(post, _ball, speed) {
          if (speed < 240) return
          if (post.id === 'frog') {
            frog.hits++
            frogSays(`frog.hit.${1 + ((frog.hits - 1) % 3)}`)
            frog.y.vel = -70
            if (frog.phase === 'idle') {
              clearEgg()
              frog.egg = 'none'
              sulk()
            } else frog.grudge = frog.phase !== 'sulk' && frog.phase !== 'aim'
            return
          }
          const at = yard?.men().find(p => p.man.id === post.id)
          if (!at) return
          knock(post.id)
          manSays(`man.hit.${1 + (pokes++ % 2)}`, at)
        },
        ice(x0, y0, x1, y1, dt) {
          if (!enabledRef.current || !iciclesOnRef.current) return 0
          const broken = swipeIcicles(icicles, world, x0, y0, x1, y1, dt)
          ballKnocks += broken
          return broken
        },
        poke: pokeMan,
        apart: at => changeWinter({ op: 'snowman-off', id: at.man.id }),
      })
    yardRef.current = yard

    function tick(now: number, dt: number, awake: boolean, x: number, y: number) {
      const isEnabled = enabledRef.current
      if (awake) lastAwakeAt = now
      const { gap, due, particleDue } = clock

      world.fade = stepFade(world.fade, awake ? 1 : 0, dt, FADE_IN_SEC, isEnabled ? FADE_OUT_SEC : 0.45)

      const frogBusy = frogMoving()
      const playing = yard?.busy() === true

      if (
        (isEnabled && !needsFrame()) ||
        (!awake &&
          world.fade <= 0.001 &&
          !frogBusy &&
          !playing &&
          world.sprayCount === 0 &&
          (!isEnabled || (world.nextLen === 0 && !iciclesInFlight(icicles)) || now - lastAwakeAt > LAND_MS))
      ) {
        world.fade = 0
        clearDynamicIcicles(icicles)
        if (iciclesOnRef.current && icicles.staticDirty && icicleCtx) {
          paintIce()
        }
        sizeOverlay(false)
        // No flakes, no layer over the window for the browser to put together.
        pendingTime = 0
        ptrValid = false
        swipePending = false
        brushHasPrev = false
        // The last frame for now: whatever is still waiting to be drawn is drawn in the frames after it.
        drawSoon()
        if (!isEnabled) setFadingOut(false)
        return false
      }

      if (banded) alignBand(y)
      // While a finger scrolls, the heaps and ice already move with the page. Leave the
      // viewport alone too; do not pay a fresh canvas commit, or catch up missed steps.
      if (awake && clock.scrolling && lightRef.current && !frogBusy && !playing && !world.sprayCount) {
        if (banded) drawHeaps(TILES_PER_FRAME, gap)
        pendingTime = 0
        return true
      }
      if (stale && !clock.scrolling) scheduleMeasure()
      world.still = false
      icicles.still = lightRef.current
      world.viewX = x - origin.x
      world.viewY = y - origin.y
      pendingTime += dt
      // Keep direct gestures responsive between particle paints.
      if (!particleDue && !frogBusy && !playing && !swipePending && !world.sprayCount && !world.wiped) return true
      const elapsed = pendingTime
      pendingTime = 0

      const iciclesActive = isEnabled && iciclesOnRef.current
      let knocked = 0
      if (swipePending) {
        swipePending = false
        if (iciclesActive) {
          const dtSwipe = (swipeAt1 - swipeAt0) / 1000
          knocked = swipeIcicles(
            icicles,
            world,
            swipeX0 + world.viewX + world.cardX,
            swipeY0 + world.viewY,
            swipeX1 + world.viewX + world.cardX,
            swipeY1 + world.viewY,
            dtSwipe,
          )
        }
      }

      if (frogBusy) {
        stepSpringVar(frog.scale, frog.scaleTarget, 1.0, 0.22, dt)
        if (
          (frog.eggActive === 'snowman' || frog.eggActive === 'beanie') &&
          (Math.abs(frog.eggPop.v - frog.eggTarget) > 0.002 || Math.abs(frog.eggPop.vel) > 0.01)
        ) {
          stepSpringVar(frog.eggPop, frog.eggTarget, 0.78, 0.34, dt)
          if (Math.abs(frog.eggPop.v - frog.eggTarget) <= 0.002 && Math.abs(frog.eggPop.vel) <= 0.01) {
            frog.eggPop.v = frog.eggTarget
            frog.eggPop.vel = 0
          }
        }
        let bobY = 0
        let beside = false
        if (frog.phase !== 'wave' && (frog.y.v !== 0 || frog.y.vel !== 0)) {
          stepSpringVar(frog.y, 0, 0.6, 0.26, dt)
          if (Math.abs(frog.y.v) < 0.1 && Math.abs(frog.y.vel) < 2) frog.y.v = frog.y.vel = 0
        }
        if (frog.phase === 'pass') {
          const dir = frog.passDir
          const standing = yard?.standing() ?? []
          // Somebody ahead: she brakes, stops and honks once, then drives around him, never through.
          const nose = dir === -1 ? frog.x.v + 4 : frog.x.v + FROG_W - 4
          let brake = Number.POSITIVE_INFINITY
          for (const post of standing) {
            const gap = (post.x - dir * post.half - nose) * dir
            if (gap < 30 && gap > -FROG_W - post.half * 2) beside = true
            if (gap <= 0 || frog.honked.has(post.id)) continue
            brake = Math.min(brake, gap)
            if (gap > 14) continue
            frog.honked.add(post.id)
            frog.phase = 'honk'
            frog.pauseLeft = 1.15
            frog.x.vel = 0
            frog.y.vel = -90
            frogSays('frog.honk')
          }
          const targetFacing = dir === -1 ? 1 : -1
          stepSpringVar(frog.facing, targetFacing, 0.85, 0.22, dt)
          const endX = dir === -1 ? 8 : frog.homeX
          const remaining = (endX - frog.x.v) * dir
          const baseCruise = Math.max(460, Math.min(1150, frog.layerW / 1.15))
          const passFactor = 0.85 + 0.3 * (frog.passIndex / Math.max(1, frog.passCount - 1))
          const targetSpeed = Math.min(
            remaining < 56
              ? Math.max(110, baseCruise * passFactor * (Math.max(0, remaining) / 56))
              : baseCruise * passFactor * (beside ? 0.55 : 1),
            Math.max(70, brake * 4),
          )
          if (frog.phase === 'pass') {
            frog.x.vel += (dir * targetSpeed - frog.x.vel) * Math.min(1, dt * (brake < 200 ? 22 : 10))
            frog.x.v += frog.x.vel * dt
          }
          const passesLeft = frog.passCount - frog.passIndex
          const fraction = passesLeft <= 1 ? 1 : 1 / passesLeft
          const frontX = dir === -1 ? Math.max(0, frog.x.v + 10) : Math.min(frog.layerW, frog.x.v + FROG_W - 10)
          clearOpts.chutePx = dir === -1 ? frog.x.v + CHUTE_OFFSET_X : frog.x.v + (FROG_W - CHUTE_OFFSET_X)
          clearOpts.chuteYPx = frog.layerH - FROG_H + CHUTE_OFFSET_Y
          clearOpts.sprayDir = dir === -1 ? 1 : -1
          clearOpts.fraction = fraction
          let removed = 0
          if ((frontX - frog.lastClearX) * dir > 0) {
            removed = clearTo(frog.lastClearX, frontX, standing)
            frog.lastClearX = frontX
          }
          frog.wheelAngle -= Math.abs(frog.x.vel) * dt * 8
          frog.augerAngle -= 540 * dt
          if (removed > 0) bobY = Math.sin(world.time * 42) * 0.85
          if (remaining <= 2) {
            const flushTo = dir === -1 ? 0 : frog.layerW
            if ((flushTo - frog.lastClearX) * dir > 0) {
              clearTo(frog.lastClearX, flushTo, standing)
            }
            frog.passIndex++
            if (frog.passIndex < frog.passCount) {
              frog.passDir = dir === -1 ? 1 : -1
              frog.lastClearX = frog.passDir === 1 ? 0 : frog.layerW
              frog.phase = 'turn'
              frog.pauseLeft = 0.12
            } else {
              finishFloorClear(world)
              if (yard) wakeYard(yard.yard)
              if (dir === -1) {
                frog.passDir = 1
                frog.phase = 'turn'
                frog.pauseLeft = 0.1
              } else {
                frog.phase = 'turnHome'
              }
            }
          }
        } else if (frog.phase === 'honk') {
          const before = frog.pauseLeft
          frog.pauseLeft -= dt
          beside = true
          if (before > 0.62 && frog.pauseLeft <= 0.62) frog.y.vel = -80
          if (frog.pauseLeft <= 0) {
            frog.phase = 'pass'
            frogSays('frog.around')
          }
        } else if (frog.phase === 'gift') {
          frog.pauseLeft -= dt
          if (frog.pauseLeft <= 0 && frog.gift) {
            const stop = Math.min(frog.homeX, frog.gift.x + 7)
            stepSpringVar(frog.x, stop, 1.0, 0.5, dt)
            frog.wheelAngle -= Math.abs(frog.x.vel) * dt * 8
            if (Math.abs(frog.x.v - stop) < 1.5 && Math.abs(frog.x.vel) < 16) {
              const { id } = frog.gift
              frog.gift = null
              frog.phase = 'given'
              frog.pauseLeft = 1.5
              frog.y.vel = -150
              setHats(all => ({ ...all, [id]: 'frog' }))
            }
          }
        } else if (frog.phase === 'given') {
          const before = frog.pauseLeft
          frog.pauseLeft -= dt
          if (before > 0.9 && frog.pauseLeft <= 0.9) frogSays('frog.hat')
          if (frog.pauseLeft <= 0) frog.phase = 'return'
        } else if (frog.phase === 'sulk') {
          stepSpringVar(frog.facing, -1, 0.8, 0.28, dt)
          frog.pauseLeft -= dt
          if (frog.pauseLeft <= 0) {
            frog.phase = 'aim'
            frog.pauseLeft = 0.6
            setMood(null)
          }
        } else if (frog.phase === 'aim') {
          stepSpringVar(frog.facing, 1, 0.82, 0.24, dt)
          frog.pauseLeft -= dt
          if (frog.pauseLeft <= 0 && yard) {
            // One back, to where the hand is, or was a moment ago.
            const fresh = now - yard.last.at < 20_000
            const fromX = frog.x.v + 14
            const fromY = frog.layerH - FROG_H - 6
            const tx = fresh ? yard.last.x : Math.max(60, fromX - 340)
            const ty = fresh ? Math.min(yard.last.y, frog.layerH - 40) : fromY - 180
            const time = Math.max(0.5, Math.min(1.05, Math.hypot(tx - fromX, ty - fromY) / 900))
            yard.toss('frog', fromX, fromY, tx, ty, 11, time, GRAVITY)
            frog.throws++
            frogSays('frog.back', { you: frog.hits, frog: frog.throws })
            frog.y.vel = -120
            frog.phase = 'turnHome'
          }
        } else if (frog.phase === 'turn') {
          const endX = frog.passDir === 1 ? 8 : frog.homeX
          const nextFacing = frog.passDir === -1 ? 1 : -1
          stepSpringVar(frog.x, endX, 1.0, 0.22, dt)
          stepSpringVar(frog.facing, nextFacing, 0.82, 0.24, dt)
          frog.augerAngle -= 420 * dt
          frog.pauseLeft -= dt
          if (frog.pauseLeft <= 0 && Math.abs(frog.facing.v - nextFacing) < 0.08) {
            frog.phase = frog.passIndex < frog.passCount ? 'pass' : 'return'
          }
        } else if (frog.phase === 'return') {
          stepSpringVar(frog.x, frog.homeX, 1.0, 0.44, dt)
          stepSpringVar(frog.facing, -1, 0.85, 0.22, dt)
          frog.wheelAngle -= Math.abs(frog.x.vel) * dt * 8
          if (Math.abs(frog.x.v - frog.homeX) < 0.7 && Math.abs(frog.x.vel) < 12) {
            frog.x.v = frog.homeX
            frog.x.vel = 0
            frog.phase = 'turnHome'
          }
        } else if (frog.phase === 'turnHome') {
          stepSpringVar(frog.x, frog.homeX, 1.0, 0.24, dt)
          stepSpringVar(frog.facing, 1, 0.82, 0.24, dt)
          if (
            Math.abs(frog.facing.v - 1) < 0.015 &&
            Math.abs(frog.facing.vel) < 0.05 &&
            Math.abs(frog.x.v - frog.homeX) < 0.7 &&
            Math.abs(frog.x.vel) < 12
          ) {
            frog.x.v = frog.homeX
            frog.x.vel = 0
            frog.facing.v = 1
            frog.facing.vel = 0
            frog.scale.v = frog.scaleTarget
            frog.scale.vel = 0
            if (frog.egg === 'wave') {
              startWave()
            } else if (frog.egg === 'snowman' || frog.egg === 'beanie') {
              frog.eggActive = frog.egg
              frog.eggPop.v = 0
              frog.eggPop.vel = 0
              frog.eggTarget = 1
              if (frog.egg === 'snowman' && snowmanRef.current) {
                snowmanRef.current.hidden = false
                delete snowmanRef.current.dataset.fading
              } else if (frog.egg === 'beanie' && beanieRef.current) {
                setSvgHidden(beanieRef.current, false)
                delete beanieRef.current.dataset.fading
              }
              if (frogBtnRef.current) frogBtnRef.current.dataset.egg = frog.egg
              frog.phase = 'idle'
              if (frogBtnRef.current) delete frogBtnRef.current.dataset.clearing
              const holdMs = frog.egg === 'snowman' ? 12_000 : 20_000
              eggHideTimer = setTimeout(() => {
                if (disposed) return
                if (frog.eggActive === 'snowman' && snowmanRef.current) snowmanRef.current.dataset.fading = '1'
                if (frog.eggActive === 'beanie' && beanieRef.current) beanieRef.current.dataset.fading = '1'
                eggFadeTimer = setTimeout(() => {
                  if (!disposed) clearEgg()
                }, 400)
              }, holdMs)
            } else {
              frog.phase = 'idle'
              if (frogBtnRef.current) delete frogBtnRef.current.dataset.clearing
              if (frog.grudge) sulk()
            }
          }
        } else if (frog.phase === 'wave') {
          frog.eggTime += dt
          stepSpringVar(frog.y, 0, 0.72, 0.34, dt)
          const fadeEnv = Math.max(0, 1 - frog.eggTime / 1.35)
          const waveDeg = Math.sin(frog.eggTime * Math.PI * 5.2) * 18 * fadeEnv
          if (armWaveRef.current) armWaveRef.current.style.transform = `rotate(${waveDeg.toFixed(2)}deg)`
          if (sparkleRef.current) {
            const spOp =
              frog.eggTime < 0.2
                ? frog.eggTime / 0.2
                : frog.eggTime > 0.9
                  ? Math.max(0, (1.35 - frog.eggTime) / 0.45)
                  : 1
            sparkleRef.current.style.opacity = spOp.toFixed(3)
          }
          if (frog.eggTime >= 1.35 && Math.abs(frog.y.v) < 0.4 && Math.abs(frog.y.vel) < 5) {
            frog.y.v = 0
            frog.y.vel = 0
            clearEgg()
            frog.phase = 'idle'
            if (frogBtnRef.current) delete frogBtnRef.current.dataset.clearing
          }
        }
        stepSpringVar(frog.near, beside ? 1 : 0, 1.0, 0.3, dt)
        if (!beside && Math.abs(frog.near.v) < 0.002) frog.near.v = frog.near.vel = 0
        applyFrogTransform(bobY)
      }
      if (yard && playing) {
        yard.setFrog({ id: 'frog', x: frog.x.v + FROG_W / 2, half: 25, high: FROG_H - 6 })
        yard.step(dt)
        knocked += ballKnocks
        ballKnocks = 0
      }

      world.crosswind = windRef.current
      icicleStepOpts.allowSpawns = awake && world.snowing
      icicles.nowMs = Date.now()
      stepSnow(world, elapsed * snowPace(now))
      const shatters = iciclesActive ? stepIcicles(icicles, world, elapsed, icicleStepOpts) : 0
      if ((shatters > 0 || knocked > 0) && bellsOnRef.current) tinkle.play()
      let paintedIce = false
      if (particleDue) {
        if (lightRef.current) refreshIdleAge()
        if (due && iciclesActive && icicles.staticDirty && icicleCtx) {
          paintIce()
          paintedIce = true
        }
        const movingIce = iciclesActive && !icicles.still && iciclesHasDynamic(icicles)
        const needed = world.snowing || movingIce || world.sprayCount > 0
        sizeOverlay(needed)
        if (needed) {
          const masterAlpha = smoothFade(world.fade)
          drawFlakes(ctx, world, sprites, flakeAtlas, dark, dpr, masterAlpha)
          if (movingIce) {
            const icicleAlpha = isEnabled && awake ? 1 : masterAlpha
            const clipped = sideways.clip(ctx)
            drawDynamicIcicles(ctx, icicles, world, icicleSprites, dark, dpr, icicleAlpha, icicleDpr)
            if (clipped) ctx.restore()
          }
        }
      }
      // Preserve urgent tiles on every frame; pace off-band scroll strips, mass shifts, and passive
      // settling, and defer non-urgent heap commits on frames that already repainted static ice.
      if (world.dirtyLen || world.wiped) {
        const urgent = frogBusy || playing || world.sprayCount > 0 || world.riders.length > 0 || world.wiped
        if (urgent) {
          nextSettlePaint = 0
          nextHeapPaint = 0
          drawHeaps(TILES_PER_FRAME, gap)
        } else if (paintedIce) {
          drawHeaps(0, gap)
        } else if (clock.scrolling) {
          const paint = now >= nextHeapPaint
          if (paint) nextHeapPaint = now + 64
          drawHeaps(paint ? 48 : 0, gap, 1.5)
        } else if (world.nextLen <= TILE && world.dirtyLen <= TILES_PER_FRAME / 4) {
          const paint = now >= nextSettlePaint
          if (paint) nextSettlePaint = now + SETTLE_PAINT_MS
          drawHeaps(paint ? TILES_PER_FRAME : 0, gap)
        } else {
          const paint = now >= nextHeapPaint
          if (paint) nextHeapPaint = now + 64
          drawHeaps(paint ? 80 : 0, gap, 2.5)
        }
      }
      return true
    }
    ensureRunningRef.current = () => {
      if (!enabledRef.current && world.fade <= 0.001) setFadingOut(false)
      else engine.start()
    }

    frogActionsRef.current = {
      press(down) {
        // One press is one hand: tapping her in several places is no stroke. And a finger's stroke sends no
        // click, so the one that comes after it is a tap of its own.
        if (down) {
          rub.n = 0
          petted = false
        }
        if (disposed || reducedMotion) return
        frog.scaleTarget = down ? 0.92 : 1
        if (down) {
          engine.wake()
        }
      },
      rub(x, down) {
        if (disposed || !enabledRef.current) return
        if (!down && petted) petted = false
        const by = x - rub.x
        const way = Math.sign(by)
        if (way === rub.way) rub.x = x
        else if (Math.abs(by) > 7) {
          rub.x = x
          rub.way = way
          stroke()
        }
      },
      key(e) {
        if (disposed || !enabledRef.current) return
        const way = { ArrowLeft: -1, ArrowRight: 1 }[e.key]
        if (way && way !== rub.way) {
          rub.way = way
          stroke()
          petted = false
        }
        // The nearest of them is within her reach.
        const near = yard?.men().at(-1)
        if (e.key === 'ArrowUp' && near && !e.repeat) pokeMan(near, true)
        if (way || (e.key === 'ArrowUp' && near)) e.preventDefault()
      },
      click() {
        if (disposed || !enabledRef.current) return
        // That was a hand that had stroked her, and no word to go to work.
        if (petted) {
          petted = false
          return
        }
        if (reducedMotion) {
          if (fadeTimer !== undefined) {
            clearInterval(fadeTimer)
            fadeTimer = undefined
          }
          if (fadeClearFloor(world) > 0) {
            drawHeaps()
            fadeTimer = setInterval(() => {
              const more = stepFloorFade(world)
              drawHeaps()
              if (!more) {
                clearInterval(fadeTimer)
                fadeTimer = undefined
              }
            }, 36)
          }
          return
        }
        if (frog.phase !== 'idle') {
          frog.scale.vel = Math.min(frog.scale.vel, -1.8)
          if (frog.phase === 'sulk') frogSays('frog.sulk')
          return
        }
        clearEgg()
        // A page longer than the grid has no floor (resizeGrid): the frog stays at the page's end,
        // with no drifts to clear, and waves instead (#1220).
        if (world.floor === null) {
          frog.egg = 'none'
          startWave()
          if (frogBtnRef.current) frogBtnRef.current.dataset.clearing = '1'
          engine.wake()
          return
        }
        world.floorClearing = true
        frog.passIndex = 0
        frog.passCount = planClearPasses(floorMaxHeight(world))
        frog.passDir = -1
        frog.lastClearX = frog.layerW
        frog.egg = rollClearEasterEgg()
        // Her own little one needs a free place beside her.
        if (frog.egg === 'snowman' && yard?.standing().some(p => p.x + p.half > frog.homeX - SNOWMAN_W - SNOWMAN_GAP))
          frog.egg = 'wave'
        frog.honked.clear()
        frog.phase = 'pass'
        frog.scaleTarget = 1
        if (frogBtnRef.current) frogBtnRef.current.dataset.clearing = '1'
        engine.wake()
      },
    }

    const onPointerReset = () => {
      ptrValid = false
      swipePending = false
      brushHasPrev = false
    }

    const onIcicleTap = (e: MouseEvent) => {
      if (disposed || !enabledRef.current || !iciclesOnRef.current || reducedMotion) return
      if (e.target instanceof Element && e.target.closest(INTERACTIVE_SEL)) return
      const now = performance.now()
      if (now < clock.restUntil) return
      if (!engine.running && world.snowing) engine.wake()
      icicles.still = lightRef.current
      const cx = e.clientX + (window.scrollX || 0) - origin.x + world.cardX
      const cy = e.clientY + (window.scrollY || 0) - origin.y
      if (tapSnapIcicle(icicles, world, cx, cy)) {
        if (bellsOnRef.current) {
          tinkle.unlock()
          tinkle.play()
        }
        if (icicles.staticDirty && icicleCtx) {
          paintIce()
        }
        engine.wake()
      }
    }

    const onIcicleMove = (e: PointerEvent) => {
      // Light ice is static. In particular, a touch scroll must not wake a dry board.
      if (disposed || !enabledRef.current || !iciclesOnRef.current || reducedMotion || lightRef.current) return
      if (yard?.held) return
      if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return
      const now = performance.now()
      const blocked = e.target instanceof Element && e.target.closest(INTERACTIVE_SEL) !== null
      if (blocked) {
        ptrX = e.clientX
        ptrY = e.clientY
        ptrAt = now
        ptrValid = true
        return
      }
      if (!engine.running && world.snowing) {
        if (now < clock.restUntil) {
          ptrX = e.clientX
          ptrY = e.clientY
          ptrAt = now
          ptrValid = true
          return
        }
        engine.wake()
        if (!engine.running) {
          ptrX = e.clientX
          ptrY = e.clientY
          ptrAt = now
          ptrValid = true
          return
        }
      }
      if (ptrValid && now - ptrAt <= 500) {
        if (!swipePending) {
          swipeX0 = ptrX
          swipeY0 = ptrY
          swipeAt0 = ptrAt
        }
        swipeX1 = e.clientX
        swipeY1 = e.clientY
        swipeAt1 = now
        swipePending = true
        if (!engine.running) engine.wake()
      }
      ptrX = e.clientX
      ptrY = e.clientY
      ptrAt = now
      ptrValid = true
    }

    const onTouchEnd = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        ptrValid = false
        swipePending = false
      }
    }

    // The winter went light or full (a choice in the settings, a phone turned, frames that stayed
    // slow): the ice, the flakes and the canvases follow at the next measure, the snow lies as it lay.
    lightTriggerRef.current = () => {
      const lightNow = lightRef.current
      if (disposed || icicles.plain === lightNow) return
      icicles.plain = lightNow
      if (lightNow) {
        clearDynamicIcicles(icicles)
        // An icicle stuck in a heap melts frame by frame, and still ice gets no frames: it goes now.
        for (const st of icicles.stuck) st.active = false
        icicles.stuckCount = 0
      }
      icicles.staticDirty = true
      scheduleMeasure()
    }

    icicleToggleTriggerRef.current = (on: boolean) => {
      if (disposed) return
      if (!on) {
        ptrValid = false
        swipePending = false
        clearDynamicIcicles(icicles)
        icicleLayer.classList.add('away')
        releaseIce()
      } else {
        icicles.staticDirty = true
        scheduleMeasure()
      }
    }

    /** The mouse through a heap ploughs it: along its whole way since the last event, not only where it is now. */
    const onBrush = (e: PointerEvent) => {
      const prevValid = brushHasPrev
      const prevX = brushPrevX
      const prevY = brushPrevY
      brushPrevX = e.clientX
      brushPrevY = e.clientY
      brushHasPrev = true
      if (e.pointerType !== 'mouse' || !enabledRef.current || reducedMotion || yard?.held) return
      if (!engine.running && (world.snowing || performance.now() < clock.restUntil)) return
      if (!(e.target instanceof Element) || !e.target.closest('#board, .snow-hand')) return
      const dx = prevValid ? e.clientX - prevX : 0
      const dy = prevValid ? e.clientY - prevY : 0
      const steps = Math.max(1, Math.min(8, Math.ceil(Math.hypot(dx, dy) / BRUSH_RADIUS_PX)))
      const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0
      const left = (window.scrollX || 0) - origin.x
      const top = (window.scrollY || 0) - origin.y
      for (let n = 1; n <= steps; n++) {
        const t = n / steps
        const y = e.clientY - dy * (1 - t) + top
        if (brushSnow(world, e.clientX - dx * (1 - t) + left + alongX(world, y), y, BRUSH_RADIUS_PX, dir)) {
          nextSettlePaint = 0
          nextHeapPaint = 0
          if (!engine.running) engine.wake()
        }
      }
    }

    const refreshTheme = () => {
      const nextDark = isDarkTheme()
      if (nextDark === dark) return
      dark = nextDark
      frost.fit()
      spriteGen++
      promoteSprites(makeFlakeSprites(dark))
      if (atlasSource) promoteAtlas(tintFlakeAtlas(atlasSource, dark))
      world.wiped = true
      markAllDirty(world)
      icicles.staticDirty = true
      if (iciclesOnRef.current && icicleCtx) {
        paintIce()
      }
      if (reducedMotion && world.snowing) drawFlakes(ctx, world, sprites, flakeAtlas, dark, dpr, 1)
      drawSoon()
    }

    const unobserveFlip = observeFlip({
      beforeWrite() {
        if (disposed || document.hidden) return
        if (!toolbarEl?.isConnected) toolbarEl = document.querySelector('.toolbar')
        const aRect = anchor.getBoundingClientRect()
        const pRect = page.getBoundingClientRect()
        pendingFlipEnv = {
          anchorLeft: aRect.left,
          anchorTop: aRect.top,
          anchorW: aRect.width,
          pageBottom: pRect.bottom,
          toolbarBottom: toolbarEl?.getBoundingClientRect().bottom ?? 0,
          innerW: window.innerWidth || 0,
          innerH: window.innerHeight || 0,
          scrollX: window.scrollX || 0,
          scrollY: window.scrollY || 0,
        }
      },
      afterWrite(snap) {
        if (!disposed) pendingFlipSnap = snap
      },
    })

    const layoutResize =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(entries => {
            if (pendingFlipSnap || performance.now() - lastFlipMeasureAt < 80) {
              let resized = false
              for (let i = 0; i < entries.length; i++) {
                const e = entries[i]
                if (!e) continue
                if ((e.target === page || e.target === anchor) && Math.abs(e.contentRect.width - lastFlipLayerW) > 1) {
                  resized = true
                  break
                }
              }
              if (!resized) return
            }
            if (clock.scrolling && engine.running) stale = true
            else scheduleFromResize()
          })
        : null
    for (const el of [document.getElementById('board'), page, document.querySelector('.toolbar')]) {
      if (el) layoutResize?.observe(el)
    }

    measure()
    engine.start()

    const observer = new MutationObserver(refreshTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const schemeMql = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
    schemeMql?.addEventListener?.('change', refreshTheme)

    // Only a long board needs a scroll listener while the frame loop is asleep; and a board that
    // scrolls sideways, which takes its heaps along.
    boardEl?.addEventListener('scroll', sideways.along, { passive: true })
    window.addEventListener('resize', scheduleMeasure, { passive: true })
    window.addEventListener('pointermove', onBrush, { passive: true })
    window.addEventListener('pointermove', onIcicleMove, { passive: true })
    window.addEventListener('pointerup', onTouchEnd, { passive: true })
    window.addEventListener('pointercancel', onTouchEnd, { passive: true })
    window.addEventListener('click', onIcicleTap, { passive: true })
    // A canvas that lost its pixels (a phone short of memory) holds nothing of what its layer
    // remembers: all of the ice is drawn again.
    const onIceRestored = () => {
      forgetStaticIcicles(icicleSprites)
      icicles.staticDirty = true
      if (iciclesOnRef.current) paintIce()
    }
    const onHeapRestored = () => {
      world.wiped = true
      markAllDirty(world)
      drawSoon()
    }
    const onFlakesRestored = () => {
      if (reducedMotion && world.snowing) drawFlakes(ctx, world, sprites, flakeAtlas, dark, dpr, 1)
    }
    heapCanvas.addEventListener('contextrestored', onHeapRestored)
    viewport.addEventListener('contextrestored', onFlakesRestored)
    icicleCanvas.addEventListener('contextrestored', onIceRestored)
    window.addEventListener('blur', onPointerReset, { passive: true })
    const onHandGone = () => yard?.cancel()
    window.addEventListener('blur', onHandGone, { passive: true })
    document.addEventListener('pointerleave', onPointerReset, { passive: true })

    return () => {
      disposed = true
      clearTimeout(purrTimer)
      document.removeEventListener('visibilitychange', onAway)
      measureTriggerRef.current = null
      ensureRunningRef.current = null
      icicleToggleTriggerRef.current = null
      lightTriggerRef.current = null
      frogActionsRef.current = NO_FROG
      engine.dispose()
      disposeIcicleSprites(icicleSprites)
      spriteGen++
      for (let i = 0; i < 3; i++) releaseSprite(sprites[i])
      releaseSprite(flakeAtlas)
      flakeAtlas = null
      tinkle.dispose()
      frost.stop()
      if (drainId !== 0) cancelAnimationFrame(drainId)
      if (resizeRaf !== 0) cancelAnimationFrame(resizeRaf)
      clearTimeout(relayoutTimer)
      clearInterval(fadeTimer)
      clearTimeout(eggHideTimer)
      clearTimeout(eggFadeTimer)
      unobserveFlip()
      observer.disconnect()
      schemeMql?.removeEventListener?.('change', refreshTheme)
      layoutResize?.disconnect()
      boardEl?.removeEventListener('scroll', sideways.along)
      window.removeEventListener('resize', scheduleMeasure)
      if (banded) window.removeEventListener('scroll', onBandScroll)
      window.removeEventListener('pointermove', onBrush)
      window.removeEventListener('pointermove', onIcicleMove)
      window.removeEventListener('pointerup', onTouchEnd)
      window.removeEventListener('pointercancel', onTouchEnd)
      window.removeEventListener('click', onIcicleTap)
      heapCanvas.removeEventListener('contextrestored', onHeapRestored)
      viewport.removeEventListener('contextrestored', onFlakesRestored)
      icicleCanvas.removeEventListener('contextrestored', onIceRestored)
      window.removeEventListener('blur', onPointerReset)
      window.removeEventListener('blur', onHandGone)
      yard?.dispose()
      setMood(null)
      yardRef.current = null
      placeTriggerRef.current = null
      for (const timer of hatTimers) clearTimeout(timer)
      document.removeEventListener('pointerleave', onPointerReset)
    }
  }, [mounted, reducedMotion])

  useEffect(() => {
    if (!mounted) return
    icicleToggleTriggerRef.current?.(iciclesEnabled)
  }, [mounted, iciclesEnabled])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the trigger reads the light winter from its ref
  useEffect(() => {
    if (!mounted) return
    lightTriggerRef.current?.()
  }, [mounted, light])

  // Tag remounted/updated cards with their previous column after FLIP reads rects so CSS frost
  // transitions run without forcing synchronous style recalc inside useFlip (#1261).
  // biome-ignore lint/correctness/useExhaustiveDependencies: board items and filters trigger column moves
  useEffect(() => {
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

  // When the board's filter/search changes, cards leaving view drop icicles silently without snapping.
  // biome-ignore lint/correctness/useExhaustiveDependencies: filter/search inputs mark instantRemove for the next measure
  useEffect(() => {
    filterChangedRef.current = true
  }, [ui.filter, ui.sleepers, ui.column, ui.query])

  // The cards again when the board draws anew (a card moved, a filter): once, after the commit.
  // biome-ignore lint/correctness/useExhaustiveDependencies: board layout inputs trigger re-measurement
  useEffect(() => {
    if (!mounted) return
    measureTriggerRef.current?.()
  }, [mounted, data, dropped, ui.filter, ui.sleepers, ui.column, ui.query, intensity, snowDepthCm])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the trigger reads the winter from its ref
  useEffect(() => {
    placeTriggerRef.current?.()
  }, [mounted, winter])

  const behind = useMemo(
    () => (
      <>
        <div ref={stripRef} className="snow-hand" aria-hidden="true" />
        <div aria-hidden="true">
          {placed.map(({ man, x, figure }) => (
            <SnowmanFigure
              key={man.id}
              man={man}
              x={x}
              figure={figure}
              fresh={man.id in hats}
              hat={hats[man.id] ?? 'on'}
              onShown={() => yardRef.current?.settled()}
            />
          ))}
        </div>
      </>
    ),
    [placed, hats],
  )
  const before = useMemo(
    () => (
      <>
        <div ref={ballsRef} className="snow-balls" aria-hidden="true" />
        <div ref={sayRef} className="snow-say" aria-hidden="true" hidden />
      </>
    ),
    [],
  )

  const onFrogDown = useCallback(() => frogActionsRef.current.press(true), [])
  const onFrogUp = useCallback(() => frogActionsRef.current.press(false), [])
  const onFrogClick = useCallback(() => frogActionsRef.current.click(), [])
  const onFrogRub = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => frogActionsRef.current.rub(e.clientX, !!e.buttons),
    [],
  )
  const onFrogKey = useCallback((e: ReactKeyboardEvent<HTMLElement>) => frogActionsRef.current.key(e), [])

  if (!mounted) return null

  return (
    <>
      <div
        ref={anchorRef}
        className="snow-layer"
        style={seasonAnchor}
        data-frost={intensity === 0 ? '1' : undefined}
        aria-hidden="true"
      >
        <div ref={heapsRef} className="snow-heaps away" style={seasonSheet}>
          <canvas ref={heapCanvasRef} />
        </div>
        <canvas ref={floorCanvasRef} className="snow-floor" style={floorSheet} hidden />
        <div ref={iciclesRef} className="snow-icicles away" style={seasonSheet}>
          <canvas ref={icicleCanvasRef} />
        </div>
        <canvas ref={canvasRef} className="snow-canvas" style={seasonViewport} />
      </div>
      {enabled && (
        <SnowFrog
          label={clearLabel}
          stageRef={frogStageRef}
          trackRef={frogTrackRef}
          buttonRef={frogBtnRef}
          augerRef={augerRef}
          wheelFrontRef={wheelFrontRef}
          wheelBackRef={wheelBackRef}
          beanieRef={beanieRef}
          armDriveRef={armDriveRef}
          armWaveRef={armWaveRef}
          sparkleRef={sparkleRef}
          snowmanRef={snowmanRef}
          behind={behind}
          before={before}
          onPointerDown={onFrogDown}
          onPointerUp={onFrogUp}
          onPointerCancel={onFrogUp}
          onPointerMove={onFrogRub}
          onKeyDown={onFrogKey}
          onClick={onFrogClick}
        />
      )}
    </>
  )
}

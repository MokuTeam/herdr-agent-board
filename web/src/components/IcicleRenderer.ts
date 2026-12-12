// Cached offscreen sprites and canvas drawing for winter ice (#1197, #1203), plus optional subtle
// glassy shatter tinkle when Sleigh bells sound is on.
//
// Each star icicle slot keeps one small offscreen sprite, and each card's lip one sprite of about
// the card's width that holds its ledge, teeth and beads, the frost on its sides and the seam to
// the card under it. A sprite is redrawn only when what it shows changes by a step (a pixel of
// length, a 1/LIP_STEPS of level, a chip, a seam's cover, theme or density). Calm attached ice
// stamps onto a page-space layer (which scrolls natively with the cards), and the layer remembers
// what it holds: a pass repaints only the rects of the sprites that changed or moved, never the
// whole page for one icicle (#1206). Dynamic motion draws onto the viewport overlay canvas with
// zero per-frame allocations.

import {
  createClusterLayout,
  FROST_BAND_PX,
  FROST_UP_PX,
  type FrostFringe,
  frostAmount,
  type IcicleWorld,
  LIP_STEPS,
  LIP_TOOTH_MAX_PX,
  layoutClusters,
  lipThickness,
  lipToothLength,
  MARK_BOTTOM_LEFT,
  MARK_BOTTOM_RIGHT,
  MARK_SIDE_LEFT,
  MARK_SIDE_RIGHT,
  MAX_DRIPS,
  MAX_FALLING,
  MAX_FRINGES,
  MAX_ICICLES,
  MAX_SHARDS,
  MAX_SPLASHES,
  MAX_STUCK,
  SEAM_MAX_GAP_PX,
  SEAM_STEPS,
  smoothstep,
} from '../models/icicles.ts'
import type { SnowWorld } from '../models/snow.ts'

const PROFILE_STATIONS = 14
const PAD_X = 6
const PAD_TOP = 5
const PAD_BOTTOM = 4
const LIP_PAD_X = 3
const LIP_SAMPLES = 96
const BUCKETS = 32
const PARTIAL_PROMOTE_BUDGET = 4

// Pre-allocated scratch arrays for sprite silhouette building (never allocated per frame).
const stationY = new Float32Array(PROFILE_STATIONS + 1)
const leftEdge = new Float32Array(PROFILE_STATIONS + 1)
const rightEdge = new Float32Array(PROFILE_STATIONS + 1)
const lipX = new Float32Array(LIP_SAMPLES + 1)
const lipTop = new Float32Array(LIP_SAMPLES + 1)
const lipBottom = new Float32Array(LIP_SAMPLES + 1)
const lipClusters = createClusterLayout()

// Pre-allocated irregular shard polygon templates (normalized unit offsets).
const SHARD_SHAPES: readonly (readonly [number, number][])[] = [
  [
    [-0.4, -1.0],
    [0.5, -0.5],
    [0.2, 1.0],
    [-0.5, 0.3],
  ],
  [
    [0.0, -1.0],
    [0.6, 0.1],
    [-0.1, 1.0],
    [-0.5, -0.2],
  ],
  [
    [-0.5, -0.7],
    [0.4, -0.9],
    [0.5, 0.6],
    [-0.2, 0.9],
  ],
  [
    [-0.3, -1.0],
    [0.5, -0.2],
    [0.1, 0.9],
    [-0.6, 0.1],
  ],
  [
    [0.2, -1.0],
    [0.6, 0.4],
    [-0.3, 1.0],
    [-0.5, -0.4],
  ],
  [
    [-0.6, -0.6],
    [0.3, -0.9],
    [0.6, 0.3],
    [-0.1, 1.0],
  ],
  [
    [0.0, -1.0],
    [0.5, -0.4],
    [0.3, 0.9],
    [-0.4, 0.5],
  ],
  [
    [-0.4, -0.9],
    [0.5, -0.7],
    [0.2, 1.0],
    [-0.5, 0.2],
  ],
]

interface SpriteSlot {
  canvas: HTMLCanvasElement | null
  ctx: CanvasRenderingContext2D | null
  bitmap: ImageBitmap | null
  bitmapVersion: number
  pendingVersion: number
  seenVersion: number
  pxW: number
  pxH: number
  drawWidth: number
  above: number
  toothMax: number
  lipFloor: number
  drape: number
  roomy: boolean
  /** Counts its drawings: what the static layer compares to know its stamp is old. */
  version: number
  drawnLen: number
  drawnWidth: number
  drawnSeed: number
  drawnDark: boolean
  drawnDpr: number
  drawnCracked: boolean
  drawnChipMask: number
  drawnLean: number
  drawnColumn: boolean
  drawnSeam: number
  drawnGap: number
  drawnSeamGap: number
  drawnSeamFrom: number
  drawnSeamTo: number
  drawnFrostH: number
  drawnMark: number
  drawnCorner: number
  cssW: number
  cssH: number
  rootX: number
  rootY: number
}

/** The sprites the static layer may hold: the lips, then the icicles, then the ones stuck in a heap. */
const STATIC_SPRITES = MAX_FRINGES + MAX_ICICLES + MAX_STUCK
/**
 * More rects than this to repaint in one pass, and the whole layer is drawn instead.
 * shortcut: rects that touch are joined into the box around both, which may hold much that did not
 * change; exact regions once a pass over a board of this many cards shows up in a profile.
 */
const MAX_DAMAGE = 24

/** What the static layer holds, so a pass repaints only what changed (drawStaticIcicles). */
interface StaticLayer {
  /** Per sprite: its rect on the layer (px) and the drawing of it stamped there, -1 when it is not on it. */
  x: Float64Array
  y: Float64Array
  w: Float64Array
  h: Float64Array
  version: Int32Array
  /** Its canvas is new, resized or wiped: the next pass draws all of it. */
  stale: boolean
  /**
   * How far (px) a sprite may be from where the layer holds it and stay as it is. 1 in the light
   * winter: a card measured a rounded pixel off (the toolbar folds as the page scrolls) is not worth
   * a canvas drawn into. 0 in the full one.
   */
  slack: number
  dpr: number
  cssW: number
  cssH: number
  /** The rects this pass repaints (x0, y0, x1, y1 each); -1 of them when they were too many. */
  damage: Float64Array
  damages: number
  /** Page-Y strip [stripFrom, stripTo) exposed by a scroll shift (needs repaint without stale full wipe). */
  stripFrom: number
  stripTo: number
}

export interface IcicleSpriteCache {
  slots: SpriteSlot[]
  fringeSprites: SpriteSlot[]
  fallingSprites: SpriteSlot[]
  stuckSprites: SpriteSlot[]
  layer: StaticLayer
  scratch: HTMLCanvasElement | null
  scratchCtx: CanvasRenderingContext2D | null
  gen: number
  promoteBudget: number
}

function makeSlot(): SpriteSlot {
  return {
    canvas: null,
    ctx: null,
    bitmap: null,
    bitmapVersion: -1,
    pendingVersion: -1,
    seenVersion: -1,
    pxW: 0,
    pxH: 0,
    drawWidth: 0,
    above: 0,
    toothMax: 0,
    lipFloor: Number.POSITIVE_INFINITY,
    drape: 0,
    roomy: true,
    version: 0,
    drawnLen: -1,
    drawnWidth: -1,
    drawnSeed: -1,
    drawnDark: false,
    drawnDpr: 0,
    drawnCracked: false,
    drawnChipMask: 0,
    drawnLean: 0,
    drawnColumn: false,
    drawnSeam: -1,
    drawnGap: -1,
    drawnSeamGap: -1,
    drawnSeamFrom: -1,
    drawnSeamTo: -1,
    drawnFrostH: -1,
    drawnMark: -1,
    drawnCorner: -1,
    cssW: 0,
    cssH: 0,
    rootX: 0,
    rootY: 0,
  }
}

export function createIcicleSpriteCache(): IcicleSpriteCache {
  const slots: SpriteSlot[] = []
  for (let i = 0; i < MAX_ICICLES; i++) slots.push(makeSlot())
  const fringeSprites: SpriteSlot[] = []
  for (let i = 0; i < MAX_FRINGES; i++) fringeSprites.push(makeSlot())
  const fallingSprites: SpriteSlot[] = []
  for (let i = 0; i < MAX_FALLING; i++) fallingSprites.push(makeSlot())
  const stuckSprites: SpriteSlot[] = []
  for (let i = 0; i < MAX_STUCK; i++) stuckSprites.push(makeSlot())
  const layer: StaticLayer = {
    x: new Float64Array(STATIC_SPRITES),
    y: new Float64Array(STATIC_SPRITES),
    w: new Float64Array(STATIC_SPRITES),
    h: new Float64Array(STATIC_SPRITES),
    version: new Int32Array(STATIC_SPRITES).fill(-1),
    stale: true,
    slack: 0,
    dpr: 0,
    cssW: 0,
    cssH: 0,
    damage: new Float64Array(MAX_DAMAGE * 4),
    damages: 0,
    stripFrom: 0,
    stripTo: 0,
  }
  return {
    slots,
    fringeSprites,
    fallingSprites,
    stuckSprites,
    layer,
    scratch: null,
    scratchCtx: null,
    gen: 0,
    promoteBudget: 0,
  }
}

/**
 * In browsers (where ImageBitmap exists), cache misses draw straight onto the target context and
 * promoted sprites rasterize via one shared scratch canvas into a per-slot ImageBitmap (never
 * `drawImage(canvas)`). In JSDOM, keep per-slot offscreen canvases for tests.
 */
function bitmapEnabled(): boolean {
  return typeof createImageBitmap === 'function'
}

function promoteSlot(cache: IcicleSpriteCache, slot: SpriteSlot, fr: FrostFringe | null): void {
  if (
    cache.promoteBudget <= 0 ||
    !bitmapEnabled() ||
    slot.pendingVersion === slot.version ||
    typeof document === 'undefined'
  )
    return
  cache.promoteBudget--
  if (!cache.scratch) {
    cache.scratch = document.createElement('canvas')
    cache.scratchCtx = cache.scratch.getContext('2d')
  }
  const canvas = cache.scratch
  const ctx = cache.scratchCtx
  if (!ctx) return
  const wantW = Math.max(1, slot.pxW)
  const wantH = Math.max(1, slot.pxH)
  if (canvas.width < wantW || canvas.height < wantH) {
    canvas.width = Math.max(canvas.width, wantW)
    canvas.height = Math.max(canvas.height, wantH)
  }
  ctx.save()
  ctx.setTransform(slot.drawnDpr, 0, 0, slot.drawnDpr, 0, 0)
  ctx.beginPath()
  ctx.rect(0, 0, slot.cssW, slot.cssH)
  ctx.clip()
  ctx.clearRect(0, 0, slot.cssW, slot.cssH)
  if (fr) paintLip(ctx, slot, fr)
  else paintSprite(ctx, slot)
  ctx.restore()
  slot.pendingVersion = slot.version
  const gen = cache.gen
  const ver = slot.version
  void createImageBitmap(canvas, 0, 0, wantW, wantH).then(
    bmp => {
      if (cache.gen !== gen || slot.version !== ver) {
        bmp.close()
        return
      }
      if (slot.bitmap) slot.bitmap.close()
      slot.bitmap = bmp
      slot.bitmapVersion = ver
    },
    () => {},
  )
}

/** Frees a single offscreen sprite canvas and ImageBitmap so memory drops when an item goes away. */
function releaseSlot(slot: SpriteSlot | undefined): void {
  if (!slot) return
  if (slot.bitmap) {
    slot.bitmap.close()
    slot.bitmap = null
  }
  slot.bitmapVersion = -1
  slot.pendingVersion = -1
  slot.seenVersion = -1
  if (slot.canvas) {
    slot.canvas.width = 0
    slot.canvas.height = 0
    slot.canvas = null
    slot.ctx = null
  }
  slot.pxW = 0
  slot.pxH = 0
  slot.drawnLen = -1
  slot.drawnDpr = 0
}

/** Releases every cached icicle/fringe/falling/stuck offscreen sprite canvas, scratch surface, and layer state. */
export function disposeIcicleSprites(cache: IcicleSpriteCache): void {
  cache.gen++
  for (let i = 0; i < cache.slots.length; i++) releaseSlot(cache.slots[i])
  for (let i = 0; i < cache.fringeSprites.length; i++) releaseSlot(cache.fringeSprites[i])
  for (let i = 0; i < cache.fallingSprites.length; i++) releaseSlot(cache.fallingSprites[i])
  for (let i = 0; i < cache.stuckSprites.length; i++) releaseSlot(cache.stuckSprites[i])
  if (cache.scratch) {
    cache.scratch.width = 0
    cache.scratch.height = 0
    cache.scratch = null
    cache.scratchCtx = null
  }
  cache.layer.version.fill(-1)
  cache.layer.stale = true
  cache.layer.stripFrom = 0
  cache.layer.stripTo = 0
}

/** The static layer's canvas was resized or wiped: its next pass draws everything again. */
export function forgetStaticIcicles(cache: IcicleSpriteCache): void {
  cache.layer.stale = true
  cache.layer.stripFrom = 0
  cache.layer.stripTo = 0
}

/** Marks a newly exposed vertical page strip `[fromY, toY)` after shifting the band canvas on scroll. */
export function scrollStaticIcicles(cache: IcicleSpriteCache, fromY: number, toY: number): void {
  if (toY <= fromY) return
  const layer = cache.layer
  if (layer.stripTo > layer.stripFrom) {
    layer.stripFrom = Math.min(layer.stripFrom, fromY)
    layer.stripTo = Math.max(layer.stripTo, toY)
  } else {
    layer.stripFrom = fromY
    layer.stripTo = toY
  }
}

function hashStep(seed: number, n: number): number {
  let h = (seed ^ Math.imul(n + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000
}

/** A slot's per-slot canvas/ctx (JSDOM fallback when direct draw is off), sized cleanly. */
function prepareSlotCanvas(slot: SpriteSlot): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  if (!slot.canvas) {
    slot.canvas = document.createElement('canvas')
    slot.ctx = slot.canvas.getContext('2d')
  }
  const canvas = slot.canvas
  const ctx = slot.ctx
  if (!ctx) return null
  if (canvas.width !== slot.pxW || canvas.height !== slot.pxH) {
    canvas.width = slot.pxW
    canvas.height = slot.pxH
  }
  ctx.setTransform(slot.drawnDpr, 0, 0, slot.drawnDpr, 0, 0)
  ctx.clearRect(0, 0, slot.cssW, slot.cssH)
  return ctx
}

/**
 * An icicle's silhouette: a slender taper with freeze-ring bulges down to a fine tip, its tip
 * shifted `leanPx` sideways. A column (`column`) narrows to a waist and flares into a rime foot
 * where it meets the card below.
 */
function buildProfile(length: number, drawWidth: number, seed: number, leanPx: number, column: boolean): void {
  const halfBase = drawWidth * 0.5
  const tipShift = (hashStep(seed, 30) - 0.5) * 0.85
  const phase1 = hashStep(seed, 31) * Math.PI * 2
  const phase2 = hashStep(seed, 32) * Math.PI * 2
  const rings = 2.8 + hashStep(seed, 33) * 2.4
  for (let i = 0; i <= PROFILE_STATIONS; i++) {
    const t = i / PROFILE_STATIONS
    stationY[i] = t * length
    const taper = column ? 0.22 + 0.78 * (1 - t) ** 1.6 : (1 - t) ** 1.32
    const ring = 1 + 0.1 * Math.sin(t * Math.PI * 2 * rings + phase1) * (1 - t * 0.45)
    const ripple = 1 + 0.05 * Math.sin(t * Math.PI * 5.6 + phase2) * (1 - t * 0.65)
    const foot = column ? halfBase * 1.05 * smoothstep(0.55, 1, t) ** 1.5 : 0
    const half = !column && i === PROFILE_STATIONS ? 0.35 : Math.max(0.45, halfBase * taper * ring * ripple + foot)
    const bend = column ? leanPx * Math.sin(t * Math.PI) * 0.6 : leanPx * t ** 1.4
    const wobble = (hashStep(seed, 40 + i) - 0.5) * 0.48 * (1 - t * 0.35) + tipShift * t * (column ? 0 : 1) + bend
    leftEdge[i] = wobble - half
    rightEdge[i] = wobble + half
  }
}

function traceProfile(ctx: CanvasRenderingContext2D, rootX: number, rootY: number, drawWidth: number): void {
  const filletR = Math.min(4.6, drawWidth * 0.48 + 1.1)
  ctx.beginPath()
  ctx.moveTo(rootX + (leftEdge[0] as number) - filletR, rootY)
  ctx.quadraticCurveTo(
    rootX + (leftEdge[0] as number) - 0.3,
    rootY,
    rootX + (leftEdge[0] as number),
    rootY + filletR * 0.72,
  )
  for (let i = 1; i <= PROFILE_STATIONS; i++) {
    const px = rootX + (leftEdge[i] as number)
    const py = rootY + (stationY[i] as number)
    const prevX = rootX + (leftEdge[i - 1] as number)
    const prevY = rootY + (stationY[i - 1] as number)
    ctx.quadraticCurveTo(prevX, (prevY + py) * 0.5, px, py)
  }
  const tipX = rootX + ((leftEdge[PROFILE_STATIONS] as number) + (rightEdge[PROFILE_STATIONS] as number)) * 0.5
  const tipY = rootY + (stationY[PROFILE_STATIONS] as number) + 0.7
  ctx.quadraticCurveTo(
    tipX,
    tipY,
    rootX + (rightEdge[PROFILE_STATIONS] as number),
    rootY + (stationY[PROFILE_STATIONS] as number),
  )
  for (let i = PROFILE_STATIONS - 1; i >= 0; i--) {
    const px = rootX + (rightEdge[i] as number)
    const py = rootY + (stationY[i] as number)
    const nextX = rootX + (rightEdge[i + 1] as number)
    const nextY = rootY + (stationY[i + 1] as number)
    ctx.quadraticCurveTo(nextX, (nextY + py) * 0.5, px, py)
  }
  ctx.quadraticCurveTo(rootX + (rightEdge[0] as number) + 0.3, rootY, rootX + (rightEdge[0] as number) + filletR, rootY)
  ctx.closePath()
}

/** The shaded side's colour at alpha `a`, fading out down an icicle `len` px long so its tip stays clear. */
function shadeDown(
  ctx: CanvasRenderingContext2D,
  rx: number,
  ry: number,
  len: number,
  dark: boolean,
  a: number,
): CanvasGradient | string {
  const g = ctx.createLinearGradient?.(rx, ry, rx, ry + len)
  if (!g) return dark ? 'rgba(84, 136, 204, 0.3)' : 'rgba(58, 92, 140, 0.4)'
  const rgb = dark ? '84, 136, 204' : '52, 86, 134'
  g.addColorStop(0, `rgba(${rgb}, ${a})`)
  g.addColorStop(0.72, `rgba(${rgb}, ${a * 0.8})`)
  g.addColorStop(1, `rgba(${rgb}, 0)`)
  return g
}

/** Updates icicle sprite key/metrics without allocating a canvas; returns true if version bumped. */
function syncSpriteSlot(
  slot: SpriteSlot,
  length: number,
  baseWidth: number,
  fullLength: number,
  seed: number,
  dark: boolean,
  dpr: number,
  cracked: boolean,
  lean = 0,
  column = false,
): boolean {
  const roundedLen = length >= 20 ? Math.round(length / 2) * 2 : Math.max(1, Math.round(length))
  const growFrac = Math.min(1, length / Math.max(1, fullLength))
  const drawWidth = baseWidth * (0.45 + 0.55 * growFrac)
  const roundedW = Math.max(3, Math.round(drawWidth * 2))
  const leanPx = Math.round(lean * roundedLen * 2) / 2
  const hasSurface = bitmapEnabled() ? slot.version > 0 && slot.drawnDpr === dpr : slot.canvas !== null
  if (
    hasSurface &&
    slot.drawnLen === roundedLen &&
    slot.drawnWidth === roundedW &&
    slot.drawnSeed === seed &&
    slot.drawnDark === dark &&
    slot.drawnDpr === dpr &&
    slot.drawnCracked === cracked &&
    slot.drawnLean === leanPx &&
    slot.drawnColumn === column
  ) {
    return false
  }
  const footPad = column ? Math.ceil(drawWidth * 0.6) : 0
  const cssW = Math.ceil(drawWidth + Math.abs(leanPx) + PAD_X * 2 + footPad * 2)
  const cssH = Math.ceil(roundedLen + PAD_TOP + PAD_BOTTOM)
  slot.pxW = Math.max(1, Math.ceil(cssW * dpr))
  slot.pxH = Math.max(1, Math.ceil(cssH * dpr))
  slot.cssW = cssW
  slot.cssH = cssH
  slot.drawWidth = drawWidth
  slot.drawnLen = roundedLen
  slot.drawnWidth = roundedW
  slot.drawnSeed = seed
  slot.drawnDark = dark
  slot.drawnDpr = dpr
  slot.drawnCracked = cracked
  slot.drawnLean = leanPx
  slot.drawnColumn = column
  slot.rootX = PAD_X + footPad + drawWidth * 0.5 + Math.max(0, -leanPx)
  slot.rootY = PAD_TOP
  if (slot.bitmap) {
    slot.bitmap.close()
    slot.bitmap = null
  }
  slot.bitmapVersion = -1
  slot.pendingVersion = -1
  slot.version++
  return true
}

function paintSprite(ctx: CanvasRenderingContext2D, slot: SpriteSlot): void {
  const roundedLen = slot.drawnLen
  const drawWidth = slot.drawWidth
  const seed = slot.drawnSeed
  const dark = slot.drawnDark
  const cracked = slot.drawnCracked
  const leanPx = slot.drawnLean
  const column = slot.drawnColumn
  const rx = slot.rootX
  const ry = slot.rootY
  buildProfile(roundedLen, drawWidth, seed, leanPx, column)
  // A stub just starting to grow is a nub of clear ice: its shadow and rim come in as it lengthens.
  const edge = 0.3 + 0.7 * smoothstep(3, 14, roundedLen)

  // Subtle cool drop shadow in light theme so translucent ice separates crisply from bright cards.
  if (!dark) {
    ctx.save()
    ctx.translate(0.6, 0.9)
    traceProfile(ctx, rx, ry, drawWidth)
    ctx.fillStyle = `rgba(48, 82, 134, ${(0.18 * edge).toFixed(3)})`
    ctx.fill()
    ctx.restore()
  }

  // Main translucent body: clear frosted root to glacial blue, the tip clear as glass.
  traceProfile(ctx, rx, ry, drawWidth)
  const bodyGrad = ctx.createLinearGradient?.(rx, ry, rx, ry + roundedLen)
  if (bodyGrad) {
    if (dark) {
      bodyGrad.addColorStop(0, 'rgba(244, 250, 255, 0.86)')
      bodyGrad.addColorStop(0.24, 'rgba(202, 230, 254, 0.76)')
      bodyGrad.addColorStop(0.68, 'rgba(154, 202, 244, 0.64)')
      bodyGrad.addColorStop(0.88, 'rgba(150, 200, 246, 0.42)')
      bodyGrad.addColorStop(1, 'rgba(164, 208, 248, 0.22)')
    } else {
      bodyGrad.addColorStop(0, 'rgba(224, 238, 253, 0.95)')
      bodyGrad.addColorStop(0.3, 'rgba(184, 211, 243, 0.9)')
      bodyGrad.addColorStop(0.7, 'rgba(150, 188, 234, 0.8)')
      bodyGrad.addColorStop(0.88, 'rgba(156, 194, 238, 0.52)')
      bodyGrad.addColorStop(1, 'rgba(170, 204, 242, 0.26)')
    }
    ctx.fillStyle = bodyGrad
  } else {
    ctx.fillStyle = dark ? 'rgba(190, 222, 250, 0.75)' : 'rgba(164, 200, 240, 0.84)'
  }
  ctx.fill()

  // Interior refraction without Bezier clip masks: every stroke and gradient polygon stays strictly
  // inside the silhouette by construction.

  // The shaded side: a soft band inside the right edge, and a darker core line nearer the middle.
  if (roundedLen >= 6) {
    ctx.beginPath()
    for (let i = 0; i <= PROFILE_STATIONS - 1; i++) {
      const l = leftEdge[i] as number
      const sx = rx + l + ((rightEdge[i] as number) - l) * 0.8
      const sy = ry + (stationY[i] as number)
      if (i === 0) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    }
    ctx.strokeStyle = shadeDown(ctx, rx, ry, roundedLen, dark, dark ? 0.26 : 0.3)
    ctx.lineWidth = Math.max(0.8, drawWidth * 0.2)
    ctx.lineCap = 'round'
    ctx.stroke()
    ctx.beginPath()
    for (let i = 1; i <= PROFILE_STATIONS - 1; i++) {
      const l = leftEdge[i] as number
      const sx = rx + l + ((rightEdge[i] as number) - l) * 0.64
      const sy = ry + (stationY[i] as number)
      if (i === 1) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    }
    ctx.strokeStyle = shadeDown(ctx, rx, ry, roundedLen, dark, dark ? 0.42 : 0.56)
    ctx.lineWidth = Math.max(0.55, drawWidth * 0.08)
    ctx.stroke()
  }

  // Frosted meniscus fillet near the root bounded by the profile stations.
  const filletH = Math.min(7, roundedLen * 0.34)
  const filletGrad = ctx.createLinearGradient?.(rx, ry, rx, ry + filletH)
  if (filletGrad) {
    const fEnd = Math.min(
      PROFILE_STATIONS,
      Math.max(2, Math.ceil((filletH / Math.max(1, roundedLen)) * PROFILE_STATIONS)),
    )
    filletGrad.addColorStop(0, dark ? 'rgba(250, 253, 255, 0.8)' : 'rgba(248, 252, 255, 0.88)')
    filletGrad.addColorStop(1, 'rgba(240, 248, 255, 0)')
    ctx.fillStyle = filletGrad
    ctx.beginPath()
    ctx.moveTo(rx + (leftEdge[0] as number), ry)
    for (let i = 1; i <= fEnd; i++) ctx.lineTo(rx + (leftEdge[i] as number), ry + (stationY[i] as number))
    for (let i = fEnd; i >= 0; i--) ctx.lineTo(rx + (rightEdge[i] as number), ry + (stationY[i] as number))
    ctx.closePath()
    ctx.fill()
  }

  // Curved freeze rings and soft ice striations batched into two stroke calls.
  const ringCount = Math.max(2, Math.floor(roundedLen / 9.5))
  ctx.strokeStyle = dark ? 'rgba(236, 248, 255, 0.32)' : 'rgba(255, 255, 255, 0.55)'
  ctx.lineWidth = 0.75
  ctx.beginPath()
  for (let r = 1; r <= ringCount; r++) {
    const t = r / (ringCount + 1)
    const y = ry + t * roundedLen
    const w = drawWidth * 0.4 * (1 - t) ** 1.15
    if (w < 0.8) break
    ctx.moveTo(rx - w, y - 0.6)
    ctx.quadraticCurveTo(rx, y + 1.1, rx + w, y - 0.4)
  }
  ctx.stroke()

  ctx.strokeStyle = dark ? 'rgba(72, 126, 190, 0.24)' : 'rgba(72, 114, 174, 0.22)'
  ctx.lineWidth = 0.65
  ctx.beginPath()
  for (let r = 1; r <= ringCount; r++) {
    const t = r / (ringCount + 1)
    const y = ry + t * roundedLen
    const w = drawWidth * 0.4 * (1 - t) ** 1.15 * 0.85
    if (w < 0.68) break
    ctx.moveTo(rx - w, y + 0.3)
    ctx.quadraticCurveTo(rx, y + 1.8, rx + w, y + 0.4)
  }
  ctx.stroke()

  // Crisp bright specular streak down the left ridge.
  ctx.beginPath()
  for (let i = 0; i <= PROFILE_STATIONS - 1; i++) {
    const t = i / PROFILE_STATIONS
    const lx = rx + (leftEdge[i] as number)
    const rxEdge = rx + (rightEdge[i] as number)
    const sx = lx + (rxEdge - lx) * 0.25
    const sy = ry + (stationY[i] as number)
    if (i === 0) ctx.moveTo(sx, sy + 1.2)
    else ctx.lineTo(sx, sy - t * 0.3)
  }
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 255, 255, 0.96)'
  ctx.lineWidth = Math.max(0.85, drawWidth * 0.13)
  ctx.lineCap = 'round'
  ctx.stroke()

  // Hairline fracture near root during pre-snap shiver.
  if (cracked && roundedLen >= 10) {
    const cy = ry + Math.max(3, roundedLen * 0.14)
    const st = Math.min(PROFILE_STATIONS - 1, Math.max(1, Math.round(0.14 * PROFILE_STATIONS)))
    const span = ((rightEdge[st] as number) - (leftEdge[st] as number)) * 0.42
    ctx.beginPath()
    ctx.moveTo(rx - span, cy - 1)
    ctx.lineTo(rx - span * 0.25, cy + 0.8)
    ctx.lineTo(rx + span * 0.3, cy - 0.6)
    ctx.lineTo(rx + span, cy + 1.1)
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.95)' : 'rgba(34, 66, 118, 0.82)'
    ctx.lineWidth = 1.1
    ctx.stroke()
  }

  // A crystal rim so the silhouette reads on both themes: a cool blue-gray edge in light mode,
  // fading toward the clear tip.
  traceProfile(ctx, rx, ry, drawWidth)
  const rimGrad = ctx.createLinearGradient?.(rx, ry, rx, ry + roundedLen)
  if (rimGrad) {
    const rgb = dark ? '218, 240, 255' : '62, 92, 130'
    const a = (dark ? 0.5 : 0.78) * edge
    rimGrad.addColorStop(0, `rgba(${rgb}, ${a})`)
    rimGrad.addColorStop(0.75, `rgba(${rgb}, ${a * 0.85})`)
    rimGrad.addColorStop(1, `rgba(${rgb}, ${a * 0.35})`)
    ctx.strokeStyle = rimGrad
  } else {
    ctx.strokeStyle = dark ? 'rgba(218, 240, 255, 0.46)' : 'rgba(62, 92, 130, 0.7)'
  }
  ctx.lineWidth = dark ? 0.72 : 0.85
  ctx.stroke()

  // A column's foot: rime grown up from the card below, frosted white where it meets it.
  if (column) {
    const footH = Math.min(12, roundedLen * 0.32)
    const footGrad = ctx.createLinearGradient?.(rx, ry + roundedLen - footH, rx, ry + roundedLen)
    if (footGrad) {
      const fStart = Math.max(0, Math.floor(((roundedLen - footH) / Math.max(1, roundedLen)) * PROFILE_STATIONS))
      footGrad.addColorStop(0, 'rgba(240, 248, 255, 0)')
      footGrad.addColorStop(1, dark ? 'rgba(248, 252, 255, 0.78)' : 'rgba(250, 253, 255, 0.92)')
      ctx.fillStyle = footGrad
      ctx.beginPath()
      ctx.moveTo(rx + (leftEdge[fStart] as number), ry + (stationY[fStart] as number))
      for (let i = fStart + 1; i <= PROFILE_STATIONS; i++)
        ctx.lineTo(rx + (leftEdge[i] as number), ry + (stationY[i] as number))
      for (let i = PROFILE_STATIONS; i >= fStart; i--)
        ctx.lineTo(rx + (rightEdge[i] as number), ry + (stationY[i] as number))
      ctx.closePath()
      ctx.fill()
    }
  }

  // Pinpoint glint near tip.
  if (!column && roundedLen >= 12) {
    const tipSparkY = ry + roundedLen * 0.86
    const tipSparkX =
      rx + ((leftEdge[PROFILE_STATIONS - 1] as number) + (rightEdge[PROFILE_STATIONS - 1] as number)) * 0.25
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.85)' : 'rgba(255, 255, 255, 0.92)'
    ctx.beginPath()
    ctx.arc(tipSparkX, tipSparkY, 0.85, 0, Math.PI * 2)
    ctx.fill()
  }
}

function renderSprite(
  slot: SpriteSlot,
  length: number,
  baseWidth: number,
  fullLength: number,
  seed: number,
  dark: boolean,
  dpr: number,
  cracked: boolean,
  lean = 0,
  column = false,
): SpriteSlot | null {
  if (typeof document === 'undefined') return null
  const changed = syncSpriteSlot(slot, length, baseWidth, fullLength, seed, dark, dpr, cracked, lean, column)
  if (changed && !bitmapEnabled()) {
    const ctx = prepareSlotCanvas(slot)
    if (!ctx) return null
    paintSprite(ctx, slot)
  }
  return slot
}

/** How far the card's bottom contour at `x` (px from its left edge) lies above its bottom edge: 0 but at the rounded corners. */
function cornerLift(x: number, w: number, r: number): number {
  const d = x < r ? r - x : x > w - r ? x - (w - r) : 0
  if (d <= 0) return 0
  return r - Math.sqrt(Math.max(0, r * r - d * d))
}

/** The ledge's sample nearest `lx` (px from the card's left edge). */
function lipSample(lx: number, ox: number): number {
  const x0 = (lipX[0] as number) - ox
  const x1 = (lipX[LIP_SAMPLES] as number) - ox
  return Math.max(0, Math.min(LIP_SAMPLES, Math.round(((lx - x0) / Math.max(1, x1 - x0)) * LIP_SAMPLES)))
}

function chippedAt(mask: number, x: number, w: number): boolean {
  if (mask === 0) return false
  const b = Math.min(BUCKETS - 1, Math.max(0, Math.floor((x / w) * BUCKETS)))
  return ((mask >>> b) & 1) !== 0
}

/**
 * Frost creeping up a long-cold card's sides from its bottom corners: a soft glaze and fern-like
 * crystals inside a FROST_BAND_PX band along each side edge, within the card's padding, kept 3 px
 * off its bottom edge (the checklist line there) and off a device mark in a bottom corner; none on a
 * side with a status line along it. Bounded analytically inside the rounded corner without clip masks.
 */
function drawSideFrost(
  ctx: CanvasRenderingContext2D,
  ox: number,
  ry: number,
  w: number,
  r: number,
  frostH: number,
  _cardH: number,
  frost: number,
  seed: number,
  mark: number,
  dark: boolean,
): void {
  const band = FROST_BAND_PX * (0.6 + 0.4 * frost)
  const arcY = ry - r
  const edgeInset = (py: number): number => {
    if (py <= arcY || r <= 0) return 0
    const dy = Math.min(r, py - arcY)
    return r - Math.sqrt(Math.max(0, r * r - dy * dy))
  }
  for (let side = 0; side < 2; side++) {
    const left = side === 0
    // A status line along this side (a device stripe, a waiting card's accent): no frost over it.
    if ((mark & (left ? MARK_SIDE_LEFT : MARK_SIDE_RIGHT)) !== 0) continue
    const taken = (mark & (left ? MARK_BOTTOM_LEFT : MARK_BOTTOM_RIGHT)) !== 0
    const y0 = ry - (taken ? 16 : 3)
    const y1 = ry - 3 - frostH
    if (y0 - y1 < 3) continue
    const edgeX = left ? ox : ox + w
    const dir = left ? 1 : -1
    const salt = 800 + side * 300
    const clampY = (py: number) => Math.max(y1, Math.min(y0, py))
    const clampX = (px: number, cy: number) => {
      const minIn = edgeInset(cy) + 0.3
      return left
        ? Math.max(edgeX + minIn, Math.min(edgeX + band, px))
        : Math.min(edgeX - minIn, Math.max(edgeX - band, px))
    }

    // A glaze that thins toward the top and away from the edge.
    const glaze = ctx.createLinearGradient?.(edgeX, 0, edgeX + dir * band, 0)
    if (glaze) {
      glaze.addColorStop(0, dark ? 'rgba(226, 242, 255, 0.36)' : 'rgba(150, 188, 234, 0.34)')
      glaze.addColorStop(1, dark ? 'rgba(226, 242, 255, 0)' : 'rgba(150, 188, 234, 0)')
      ctx.fillStyle = glaze
    } else {
      ctx.fillStyle = dark ? 'rgba(226, 242, 255, 0.2)' : 'rgba(150, 188, 234, 0.2)'
    }
    ctx.beginPath()
    ctx.moveTo(edgeX + dir * edgeInset(y0), y0)
    for (let k = 0; k <= 8; k++) {
      const t = k / 8
      const py = y0 - (y0 - y1) * t
      const minIn = edgeInset(py)
      const reach = Math.max(minIn, band * (1 - t ** 1.6) * (0.72 + 0.28 * hashStep(seed, salt + k)))
      ctx.lineTo(edgeX + dir * reach, py)
    }
    ctx.lineTo(edgeX + dir * edgeInset(y1), y1)
    if (y0 > arcY && r > 0) {
      const topArc = Math.max(y1, arcY)
      if (topArc > y1) ctx.lineTo(edgeX, topArc)
      for (let k = 1; k <= 4; k++) {
        const py = topArc + ((y0 - topArc) * k) / 4
        ctx.lineTo(edgeX + dir * edgeInset(py), py)
      }
    }
    ctx.closePath()
    ctx.fill()

    // Fern-like crystals: stems up along the edge with short branches reaching up and in.
    ctx.beginPath()
    const stems = 2 + Math.round(frost * 3)
    for (let s = 0; s < stems; s++) {
      let y = clampY(y0 - hashStep(seed, salt + 40 + s) * 3)
      let x = clampX(edgeX + dir * (0.7 + hashStep(seed, salt + 20 + s) * band * 0.55), y)
      const len = (y0 - y1) * (0.4 + 0.6 * hashStep(seed, salt + 60 + s))
      const steps = Math.max(2, Math.floor(len / 2.8))
      ctx.moveTo(x, y)
      for (let k = 1; k <= steps; k++) {
        const ny = clampY(y - len / steps)
        const nx = clampX(x + dir * (hashStep(seed, salt + 100 + s * 16 + k) - 0.4) * 0.9, ny)
        ctx.lineTo(nx, ny)
        const arm = (1 + 1.7 * hashStep(seed, salt + 200 + s * 16 + k)) * (1 - (k / steps) * 0.55)
        const a1y = clampY(ny - arm * 0.62)
        const a1x = clampX(nx + dir * arm * 0.8, a1y)
        ctx.moveTo(nx, ny)
        ctx.lineTo(a1x, a1y)
        const a2y = clampY(ny - arm * 0.7)
        const a2x = clampX(nx - dir * arm * 0.45, a2y)
        ctx.moveTo(nx, ny)
        ctx.lineTo(a2x, a2y)
        ctx.moveTo(nx, ny)
        x = nx
        y = ny
      }
    }
    ctx.strokeStyle = dark ? 'rgba(236, 247, 255, 0.62)' : 'rgba(86, 130, 192, 0.5)'
    ctx.lineWidth = 0.6
    ctx.lineCap = 'round'
    ctx.stroke()

    // A few glints in the crystals.
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.88)' : 'rgba(255, 255, 255, 0.95)'
    const glints = 2 + Math.round(frost * 4)
    for (let k = 0; k < glints; k++) {
      const gy = clampY(y0 - hashStep(seed, salt + 280 + k) * (y0 - y1))
      const minIn = edgeInset(gy) + 0.5
      const gx = edgeX + dir * Math.max(minIn, hashStep(seed, salt + 260 + k) * band * 0.8)
      ctx.fillRect(gx - 0.45, gy - 0.45, 0.9, 0.9)
    }
  }
}

/** The lip's ledge, one subpath per stretch not chipped off, shifted by `dx`, `dy`. */
function traceLip(ctx: CanvasRenderingContext2D, mask: number, w: number, ox: number, dx: number, dy: number): void {
  let open = -1
  for (let s = 0; s <= LIP_SAMPLES + 1; s++) {
    const live = s <= LIP_SAMPLES && !chippedAt(mask, (lipX[s] as number) - ox, w)
    if (live && open < 0) open = s
    if (!live && open >= 0) {
      const last = s - 1
      ctx.moveTo((lipX[open] as number) + dx, (lipTop[open] as number) + dy)
      for (let k = open + 1; k <= last; k++) ctx.lineTo((lipX[k] as number) + dx, (lipTop[k] as number) + dy)
      for (let k = last; k >= open; k--) {
        const px = (lipX[k] as number) + dx
        const py = (lipBottom[k] as number) + dy
        if (k === last) ctx.lineTo(px, py)
        else {
          const nx = (lipX[k + 1] as number) + dx
          const ny = (lipBottom[k + 1] as number) + dy
          ctx.quadraticCurveTo(nx, ny, (nx + px) * 0.5, (ny + py) * 0.5)
        }
      }
      ctx.closePath()
      open = -1
    }
  }
}

const TEETH_BODY = 0
const TEETH_GLINT = 1
const TEETH_DRIPS = 2

/**
 * The ice under the lip's teeth, shifted by `dx`, `dy`, none past `floor` (the card below): one
 * tapered subpath per tooth (TEETH_BODY), a glint down each (TEETH_GLINT), or a frozen drop at the
 * tip of some of them once the ice is old (TEETH_DRIPS).
 */
function traceTeeth(
  ctx: CanvasRenderingContext2D,
  fr: FrostFringe,
  level: number,
  w: number,
  ox: number,
  toothMax: number,
  dx: number,
  dy: number,
  mode: number,
  floor: number,
): void {
  const seed = fr.seed
  const xStart = (lipX[0] as number) - ox + 1.5
  const span = (lipX[LIP_SAMPLES] as number) - ox - 1.5 - xStart
  if (span < 8) return
  const teeth = Math.max(8, Math.floor(span / 3.6))
  const spacing = span / teeth
  for (let i = 0; i < teeth; i++) {
    const u1 = hashStep(seed, 300 + i)
    const u2 = hashStep(seed, 400 + i)
    const u3 = hashStep(seed, 500 + i)
    const u4 = hashStep(seed, 600 + i)
    const u5 = hashStep(seed, 700 + i)
    if (u3 < 0.16) continue
    const lx = xStart + (i + 0.2 + 0.6 * u4) * spacing
    if (chippedAt(fr.chipMask, lx, w)) continue
    let near = 0
    for (let c = 0; c < lipClusters.count; c++) {
      const d = (lx - (lipClusters.x[c] as number)) / 24
      const e = (lipClusters.weight[c] as number) * Math.exp(-d * d)
      if (e > near) near = e
    }
    // Teeth near a cluster show first and grow longest; the rest stay short and come late.
    const th = 0.08 + 0.55 * u1 * (1 - 0.6 * near)
    if (level <= th) continue
    const grown = smoothstep(th, th + 0.35, level)
    // A day or more on, the teeth between the clusters lengthen too: a curtain.
    const base = 0.32 + 0.3 * smoothstep(0.75, 1, level)
    const s = lipSample(lx, ox)
    const top = lipTop[s] as number
    const y = top + Math.max(0.4, ((lipBottom[s] as number) - top) * 0.75) + dy
    const len = Math.min(toothMax * (base + (1 - base) * near ** 0.7) * (0.45 + 0.55 * u2) * grown, floor + dy - y)
    if (len < 1.2) continue
    const width = Math.min(4.2, 1.4 + len * 0.3 + u5 * 0.8)
    const lean = (u5 - 0.5) * 0.24 * len
    const x = ox + lx + dx
    if (mode === TEETH_DRIPS) {
      if (u5 < 0.62 || level < 0.6 || len < 3 || y + len + 2.4 > floor + dy) continue
      const br = 0.75 + 0.6 * u4
      ctx.moveTo(x + lean + br, y + len + br * 0.55)
      ctx.arc(x + lean, y + len + br * 0.55, br, 0, Math.PI * 2)
    } else if (mode === TEETH_GLINT) {
      ctx.moveTo(x - width * 0.22, y + 0.3)
      ctx.lineTo(x + lean * 0.7 - 0.1, y + len * 0.72)
    } else {
      ctx.moveTo(x - width * 0.5, y)
      ctx.quadraticCurveTo(x - width * 0.2 + lean * 0.4, y + len * 0.55, x + lean, y + len)
      ctx.quadraticCurveTo(x + width * 0.2 + lean * 0.4, y + len * 0.55, x + width * 0.5, y)
      ctx.closePath()
    }
  }
}

/** A seam's bridge from `x0` to `x1`, `top` to `bottom`: its ends rounded with radius `end`. */
function traceBridge(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  top: number,
  bottom: number,
  end: number,
): void {
  const mid = (top + bottom) * 0.5
  ctx.moveTo(x0 + end, top)
  ctx.lineTo(x1 - end, top)
  ctx.quadraticCurveTo(x1, top, x1, mid)
  ctx.quadraticCurveTo(x1, bottom, x1 - end, bottom)
  ctx.lineTo(x0 + end, bottom)
  ctx.quadraticCurveTo(x0, bottom, x0, mid)
  ctx.quadraticCurveTo(x0, top, x0 + end, top)
  ctx.closePath()
}

/**
 * A card's lip sprite: frost on its sides, the seam down to the card under it, the ledge hugging its
 * bottom edge (round its corners as it gets cold) with thick roots where icicles hang, its teeth,
 * and early on the beads of the first rime. Redrawn only when one of these changes by a step.
 */
/** Updates lip sprite key/metrics without allocating a canvas; returns 'empty' | 'hit' | 'dirty'. */
function syncLipSlot(
  slot: SpriteSlot,
  fr: FrostFringe,
  corner: number,
  dark: boolean,
  dpr: number,
  plain: boolean,
): 'empty' | 'hit' | 'dirty' {
  const step = Math.max(0, Math.round(fr.progress * LIP_STEPS))
  if (step === 0) return 'empty'
  const seamStep = fr.seamGap > 0 ? Math.round(fr.seam * SEAM_STEPS) : 0
  const level = step / LIP_STEPS
  const w = Math.max(16, Math.round(fr.width))
  const gap = Math.round(fr.maxToothPx)
  const seamGap = seamStep > 0 ? Math.round(Math.min(SEAM_MAX_GAP_PX, fr.seamGap)) : 0
  // The stretch a seam may cover: within both cards.
  const seamFrom = seamGap > 0 ? Math.round(Math.max(0, fr.seamFrom)) : 0
  const seamTo = seamGap > 0 ? Math.round(Math.min(w, fr.seamTo)) : 0
  // The light winter (world.plain) keeps the lip and leaves the frost off the card's sides.
  const frost = plain ? 0 : frostAmount(level)
  const frostH = frost > 0.01 ? Math.round(Math.min(FROST_UP_PX, fr.cardH * 0.45) * frost) : 0
  const r = Math.max(2, Math.min(corner, w * 0.25))
  const hasSurface = bitmapEnabled() ? slot.version > 0 && slot.drawnDpr === dpr : slot.canvas !== null
  if (
    hasSurface &&
    slot.drawnLen === step &&
    slot.drawnWidth === w &&
    slot.drawnSeed === fr.seed &&
    slot.drawnDark === dark &&
    slot.drawnDpr === dpr &&
    slot.drawnChipMask === fr.chipMask &&
    slot.drawnSeam === seamStep &&
    slot.drawnGap === gap &&
    slot.drawnSeamGap === seamGap &&
    slot.drawnSeamFrom === seamFrom &&
    slot.drawnSeamTo === seamTo &&
    slot.drawnFrostH === frostH &&
    slot.drawnMark === fr.mark &&
    slot.drawnCorner === r
  ) {
    return 'hit'
  }
  const thick = lipThickness(level)
  const toothMax = lipToothLength(level, gap)
  const above = Math.ceil(Math.max(r, frostH + 3)) + 2
  // Thick drapes where the clusters hang (at most the room below in a tight gap), and the teeth under them.
  const drape = (0.9 + 1.5 * smoothstep(0.55, 1, level)) * smoothstep(0.28, 0.6, level)
  const roomy = gap >= LIP_TOOTH_MAX_PX
  const floor = roomy ? Number.POSITIVE_INFINITY : above + gap + 0.5
  const below = Math.ceil(Math.max(thick * (2 + drape) + toothMax, seamGap + 3)) + 3
  const cssW = w + LIP_PAD_X * 2
  const cssH = above + below
  slot.pxW = Math.max(1, Math.ceil(cssW * dpr))
  slot.pxH = Math.max(1, Math.ceil(cssH * dpr))
  slot.cssW = cssW
  slot.cssH = cssH
  slot.drawnLen = step
  slot.drawnWidth = w
  slot.drawnSeed = fr.seed
  slot.drawnDark = dark
  slot.drawnDpr = dpr
  slot.drawnChipMask = fr.chipMask
  slot.drawnSeam = seamStep
  slot.drawnGap = gap
  slot.drawnSeamGap = seamGap
  slot.drawnSeamFrom = seamFrom
  slot.drawnSeamTo = seamTo
  slot.drawnFrostH = frostH
  slot.drawnMark = fr.mark
  slot.drawnCorner = r
  slot.above = above
  slot.toothMax = toothMax
  slot.lipFloor = floor
  slot.drape = drape
  slot.roomy = roomy
  slot.rootX = LIP_PAD_X
  slot.rootY = above
  if (slot.bitmap) {
    slot.bitmap.close()
    slot.bitmap = null
  }
  slot.bitmapVersion = -1
  slot.pendingVersion = -1
  slot.version++
  return 'dirty'
}

function paintLip(ctx: CanvasRenderingContext2D, slot: SpriteSlot, fr: FrostFringe): void {
  const step = slot.drawnLen
  const level = step / LIP_STEPS
  const w = slot.drawnWidth
  const gap = slot.drawnGap
  const seamStep = slot.drawnSeam
  const seamGap = slot.drawnSeamGap
  const seamFrom = slot.drawnSeamFrom
  const seamTo = slot.drawnSeamTo
  const frostH = slot.drawnFrostH
  const dark = slot.drawnDark
  const r = slot.drawnCorner
  const above = slot.above
  const toothMax = slot.toothMax
  const floor = slot.lipFloor
  const drape = slot.drape
  const roomy = slot.roomy
  const thick = lipThickness(level)
  const frost = frostH > 0 ? Math.max(0.02, frostAmount(level)) : 0

  const ox = LIP_PAD_X
  const ry = above
  const seed = fr.seed
  const mask = fr.chipMask
  layoutClusters(seed, w, lipClusters)

  if (frostH > 0) drawSideFrost(ctx, ox, ry, w, r, frostH, fr.cardH, frost, seed, fr.mark, dark)

  // The ledge's contour: along the card's bottom edge and, as it gets cold, up round its corners;
  // a thick drape where icicles hang (their roots merge into it), ragged in between.
  const wrap = smoothstep(0.35, 0.9, level)
  const xStart = r * (0.95 - 0.85 * wrap)
  const xEnd = w - xStart
  const ledgeFloor = roomy ? Number.POSITIVE_INFINITY : ry + Math.max(thick, gap * 0.7)
  const p1 = hashStep(seed, 1) * Math.PI * 2
  const p2 = hashStep(seed, 2) * Math.PI * 2
  for (let s = 0; s <= LIP_SAMPLES; s++) {
    const x = xStart + ((xEnd - xStart) * s) / LIP_SAMPLES
    const top = ry - cornerLift(x, w, r)
    const rag = 0.7 + 0.3 * (0.5 + 0.5 * Math.sin(x * 0.13 + p1)) * (0.65 + 0.35 * Math.sin(x * 0.047 + p2))
    let bump = 0
    for (let c = 0; c < lipClusters.count; c++) {
      const d = (x - (lipClusters.x[c] as number)) / (8 + 10 * (lipClusters.weight[c] as number))
      bump += (lipClusters.weight[c] as number) * Math.exp(-d * d)
    }
    const ends = smoothstep(xStart, xStart + 6, x) * smoothstep(xEnd, xEnd - 6, x)
    lipX[s] = ox + x
    lipTop[s] = top
    lipBottom[s] = Math.min(ledgeFloor, top + thick * rag * (1 + drape * bump) * (0.25 + 0.75 * ends))
  }

  // The seam: one bridge of clear ice across the gap, within both cards and clear of their rounded
  // corners, grown out from one spot as they get colder, fused into the lip above and the rime below.
  const spanLo = seamFrom + r * 0.9
  const spanHi = seamTo - r * 0.9
  if (seamGap > 0 && spanHi - spanLo > 8) {
    const cover = seamStep / SEAM_STEPS
    const c = spanLo + (spanHi - spanLo) * (0.3 + 0.4 * hashStep(seed, 1500))
    const a = ox + spanLo + (c - spanLo) * (1 - cover)
    const b = ox + spanHi - (spanHi - c) * (1 - cover)
    const top = ry - 0.5
    const bottom = ry + seamGap + 0.8
    const h = bottom - top
    const end = Math.min(h * 0.5, 7, (b - a) * 0.5)
    ctx.save()
    if (mask !== 0) {
      ctx.beginPath()
      const bw = w / BUCKETS
      for (let k = 0; k < BUCKETS; k++) {
        if (((mask >>> k) & 1) === 0) ctx.rect(ox + k * bw - 0.02, top - 1, bw + 0.04, h + 4)
      }
      ctx.clip()
    }
    // Clear ice, lit where its face bulges out (a bright band high up), denser toward its foot.
    ctx.beginPath()
    traceBridge(ctx, a, b, top, bottom, end)
    const bridgeGrad = ctx.createLinearGradient?.(0, top, 0, bottom)
    if (bridgeGrad) {
      if (dark) {
        bridgeGrad.addColorStop(0, 'rgba(206, 232, 255, 0.6)')
        bridgeGrad.addColorStop(0.3, 'rgba(242, 249, 255, 0.74)')
        bridgeGrad.addColorStop(0.58, 'rgba(194, 225, 254, 0.52)')
        bridgeGrad.addColorStop(1, 'rgba(162, 206, 248, 0.64)')
      } else {
        bridgeGrad.addColorStop(0, 'rgba(198, 222, 250, 0.84)')
        bridgeGrad.addColorStop(0.3, 'rgba(244, 250, 255, 0.95)')
        bridgeGrad.addColorStop(0.58, 'rgba(194, 219, 248, 0.8)')
        bridgeGrad.addColorStop(1, 'rgba(148, 187, 236, 0.88)')
      }
      ctx.fillStyle = bridgeGrad
    } else {
      ctx.fillStyle = dark ? 'rgba(214, 236, 255, 0.62)' : 'rgba(200, 224, 250, 0.86)'
    }
    ctx.fill()

    ctx.save()
    ctx.clip()
    const p = hashStep(seed, 1510) * Math.PI * 2
    // The card below seen through the ice: its edge, bent into a wave near the foot.
    if (h >= 5) {
      ctx.beginPath()
      for (let x = a; x <= b; x += 3) {
        const y = bottom - 2.4 + Math.sin(x * 0.11 + p) * 0.7
        if (x === a) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.strokeStyle = dark ? 'rgba(126, 176, 236, 0.5)' : 'rgba(64, 98, 146, 0.36)'
      ctx.lineWidth = 0.7
      ctx.stroke()
      // The bulge's specular line.
      ctx.beginPath()
      for (let x = a; x <= b; x += 3) {
        const y = top + h * 0.27 + Math.sin(x * 0.07 + p * 1.7) * 0.45
        if (x === a) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)'
      ctx.lineWidth = 0.8
      ctx.stroke()
    }
    // Refraction streaks slanting through it, and air trapped as it froze.
    ctx.beginPath()
    const streaks = Math.max(1, Math.floor((b - a) / 26))
    for (let k = 0; k < streaks; k++) {
      const sx = a + end + (b - a - end * 2) * ((k + hashStep(seed, 1520 + k)) / streaks)
      const tilt = (hashStep(seed, 1560 + k) - 0.5) * 4
      ctx.moveTo(sx, top + 1.5)
      ctx.lineTo(sx + tilt, bottom - 1.5)
    }
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(255, 255, 255, 0.5)'
    ctx.lineWidth = 1.1
    ctx.stroke()
    ctx.beginPath()
    const bubbles = Math.floor((b - a) / 20)
    for (let k = 0; k < bubbles; k++) {
      const bx = a + end + (b - a - end * 2) * hashStep(seed, 1600 + k)
      const by = top + 2 + (h - 4) * hashStep(seed, 1650 + k)
      const br = 0.4 + 0.45 * hashStep(seed, 1700 + k)
      ctx.moveTo(bx + br, by)
      ctx.arc(bx, by, br, 0, Math.PI * 2)
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)'
    ctx.fill()
    // Meltwater that ran down its face and froze: a tapering trail, a drop where it stopped.
    const drips = Math.floor((b - a) / 44)
    if (drips > 0 && h >= 5) {
      ctx.beginPath()
      for (let k = 0; k < drips; k++) {
        const dx = a + end + (b - a - end * 2) * hashStep(seed, 1900 + k)
        const dl = h * (0.5 + 0.3 * hashStep(seed, 1950 + k))
        ctx.moveTo(dx - 1, top + 0.6)
        ctx.quadraticCurveTo(dx - 0.45, top + dl * 0.7, dx, top + dl)
        ctx.quadraticCurveTo(dx + 0.45, top + dl * 0.7, dx + 1, top + 0.6)
        ctx.closePath()
        const dr = 0.85 + 0.35 * hashStep(seed, 1980 + k)
        ctx.moveTo(dx + dr, top + dl)
        ctx.arc(dx, top + dl, dr, 0, Math.PI * 2)
      }
      ctx.fillStyle = dark ? 'rgba(244, 251, 255, 0.62)' : 'rgba(255, 255, 255, 0.8)'
      ctx.fill()
      if (!dark) {
        ctx.strokeStyle = 'rgba(62, 92, 130, 0.32)'
        ctx.lineWidth = 0.45
        ctx.stroke()
      }
    }
    // Rime grown up from the card below into its foot.
    ctx.beginPath()
    ctx.rect(a, bottom - 1.3, b - a, 1.3)
    const spikes = Math.floor((b - a) / 3)
    for (let k = 0; k < spikes; k++) {
      const sx = a + (k + 0.5) * ((b - a) / spikes)
      const sl = 0.7 + 1.6 * hashStep(seed, 1750 + k)
      ctx.moveTo(sx - 0.7, bottom - 1.2)
      ctx.lineTo(sx, bottom - 1.2 - sl)
      ctx.lineTo(sx + 0.7, bottom - 1.2)
    }
    ctx.fillStyle = dark ? 'rgba(236, 247, 255, 0.82)' : 'rgba(170, 202, 242, 0.95)'
    ctx.fill()
    ctx.restore()

    // Its rounded ends, rimmed like the icicles.
    ctx.beginPath()
    ctx.moveTo(b - end, top + 0.6)
    ctx.quadraticCurveTo(b, top, b, top + h * 0.5)
    ctx.quadraticCurveTo(b, bottom, b - end, bottom - 0.4)
    ctx.moveTo(a + end, top + 0.6)
    ctx.quadraticCurveTo(a, top, a, top + h * 0.5)
    ctx.quadraticCurveTo(a, bottom, a + end, bottom - 0.4)
    ctx.strokeStyle = dark ? 'rgba(226, 243, 255, 0.6)' : 'rgba(62, 92, 130, 0.62)'
    ctx.lineWidth = 0.8
    ctx.stroke()

    // Glints where its face catches the light.
    ctx.beginPath()
    const glints = 1 + Math.floor((b - a) / 140)
    for (let k = 0; k < glints; k++) {
      const gx = a + end + (b - a - end * 2) * hashStep(seed, 1800 + k)
      const gy = top + h * (0.2 + 0.2 * hashStep(seed, 1820 + k))
      const gl = 1.6 + 1.4 * hashStep(seed, 1840 + k)
      ctx.moveTo(gx - gl, gy)
      ctx.lineTo(gx + gl, gy)
      ctx.moveTo(gx, gy - gl * 0.8)
      ctx.lineTo(gx, gy + gl * 0.8)
    }
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)'
    ctx.lineWidth = 0.6
    ctx.stroke()
    ctx.restore()
  }

  // A cool shadow in light theme so the ice separates from bright cards and pages.
  if (!dark) {
    ctx.beginPath()
    traceLip(ctx, mask, w, ox, 0.5, 0.8)
    traceTeeth(ctx, fr, level, w, ox, toothMax, 0.5, 0.8, TEETH_BODY, floor)
    ctx.fillStyle = 'rgba(48, 82, 134, 0.16)'
    ctx.fill()
  }

  // The ledge.
  ctx.beginPath()
  traceLip(ctx, mask, w, ox, 0, 0)
  // Down to the deepest drape, so a lump with nothing hanging from it yet is light ice too.
  const lipGrad = ctx.createLinearGradient?.(0, ry - r, 0, ry + thick * (2 + drape) + 1)
  if (lipGrad) {
    if (dark) {
      lipGrad.addColorStop(0, 'rgba(246, 251, 255, 0.92)')
      lipGrad.addColorStop(0.5, 'rgba(204, 230, 254, 0.8)')
      lipGrad.addColorStop(1, 'rgba(150, 198, 244, 0.68)')
    } else {
      lipGrad.addColorStop(0, 'rgba(238, 246, 255, 0.96)')
      lipGrad.addColorStop(0.5, 'rgba(192, 218, 248, 0.92)')
      lipGrad.addColorStop(1, 'rgba(140, 180, 230, 0.86)')
    }
    ctx.fillStyle = lipGrad
  } else {
    ctx.fillStyle = dark ? 'rgba(206, 232, 254, 0.8)' : 'rgba(180, 210, 244, 0.9)'
  }
  ctx.fill()

  // Its teeth.
  ctx.beginPath()
  traceTeeth(ctx, fr, level, w, ox, toothMax, 0, 0, TEETH_BODY, floor)
  const toothGrad = ctx.createLinearGradient?.(0, ry, 0, ry + thick + toothMax + 1)
  if (toothGrad) {
    if (dark) {
      toothGrad.addColorStop(0, 'rgba(240, 249, 255, 0.84)')
      toothGrad.addColorStop(1, 'rgba(150, 202, 248, 0.52)')
    } else {
      toothGrad.addColorStop(0, 'rgba(226, 239, 255, 0.92)')
      toothGrad.addColorStop(1, 'rgba(132, 174, 228, 0.78)')
    }
    ctx.fillStyle = toothGrad
  } else {
    ctx.fillStyle = dark ? 'rgba(202, 230, 252, 0.7)' : 'rgba(164, 200, 240, 0.8)'
  }
  ctx.fill()
  if (!dark) {
    // A cool edge so the teeth read as glass on a light page too.
    ctx.strokeStyle = 'rgba(62, 92, 130, 0.42)'
    ctx.lineWidth = 0.55
    ctx.stroke()
  }

  // The ledge's rim below, its glassy top edge, and a glint down each tooth.
  ctx.beginPath()
  let open = false
  for (let s = 0; s <= LIP_SAMPLES; s++) {
    const live = !chippedAt(mask, (lipX[s] as number) - ox, w)
    if (!live) {
      open = false
      continue
    }
    if (!open) ctx.moveTo(lipX[s] as number, lipBottom[s] as number)
    else ctx.lineTo(lipX[s] as number, lipBottom[s] as number)
    open = true
  }
  ctx.strokeStyle = dark ? 'rgba(218, 240, 255, 0.5)' : 'rgba(84, 128, 188, 0.55)'
  ctx.lineWidth = 0.7
  ctx.stroke()
  if (thick > 1.4) {
    ctx.beginPath()
    open = false
    for (let s = 0; s <= LIP_SAMPLES; s++) {
      const live = !chippedAt(mask, (lipX[s] as number) - ox, w)
      if (!live) {
        open = false
        continue
      }
      const y = (lipTop[s] as number) + Math.min(0.9, thick * 0.3)
      if (!open) ctx.moveTo(lipX[s] as number, y)
      else ctx.lineTo(lipX[s] as number, y)
      open = true
    }
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.78)' : 'rgba(255, 255, 255, 0.9)'
    ctx.lineWidth = 0.7
    ctx.stroke()
  }
  ctx.beginPath()
  traceTeeth(ctx, fr, level, w, ox, toothMax, 0, 0, TEETH_GLINT, floor)
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.72)' : 'rgba(255, 255, 255, 0.85)'
  ctx.lineWidth = 0.6
  ctx.lineCap = 'round'
  ctx.stroke()
  // Old ice: drops of meltwater frozen at the tips of some teeth.
  if (level >= 0.6) {
    ctx.beginPath()
    traceTeeth(ctx, fr, level, w, ox, toothMax, 0, 0, TEETH_DRIPS, floor)
    ctx.fillStyle = dark ? 'rgba(226, 243, 255, 0.86)' : 'rgba(150, 188, 234, 0.94)'
    ctx.fill()
    if (!dark) {
      ctx.strokeStyle = 'rgba(62, 92, 130, 0.45)'
      ctx.lineWidth = 0.5
      ctx.stroke()
    }
  }

  // The first rime's beads: frozen droplets along the hairline, giving way to teeth.
  const beads = 1 - smoothstep(0.24, 0.46, level)
  if (beads > 0.02) {
    const count = Math.max(3, Math.round(w / 15))
    const grow = 0.6 + 0.4 * smoothstep(0.03, 0.2, level)
    const prevAlpha = ctx.globalAlpha
    ctx.globalAlpha = prevAlpha * beads
    ctx.beginPath()
    for (let i = 0; i < count; i++) {
      const lx = xStart + (xEnd - xStart) * ((i + 0.15 + 0.7 * hashStep(seed, 1100 + i)) / count)
      if (chippedAt(mask, lx, w) || hashStep(seed, 1150 + i) < 0.2) continue
      const br = (0.75 + 0.85 * hashStep(seed, 1200 + i)) * grow
      const by = (lipBottom[lipSample(lx, ox)] as number) + br * 0.7
      ctx.moveTo(ox + lx + br, by)
      ctx.arc(ox + lx, by, br, 0, Math.PI * 2)
    }
    ctx.fillStyle = dark ? 'rgba(224, 242, 255, 0.85)' : 'rgba(146, 186, 234, 0.92)'
    ctx.fill()
    ctx.beginPath()
    for (let i = 0; i < count; i++) {
      const lx = xStart + (xEnd - xStart) * ((i + 0.15 + 0.7 * hashStep(seed, 1100 + i)) / count)
      if (chippedAt(mask, lx, w) || hashStep(seed, 1150 + i) < 0.2) continue
      const br = (0.75 + 0.85 * hashStep(seed, 1200 + i)) * grow
      const by = (lipBottom[lipSample(lx, ox)] as number) + br * 0.7
      ctx.rect(ox + lx - br * 0.45, by - br * 0.5, Math.max(0.5, br * 0.4), Math.max(0.5, br * 0.4))
    }
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)'
    ctx.fill()
    ctx.globalAlpha = prevAlpha
  }
}

function renderLipSprite(
  slot: SpriteSlot,
  fr: FrostFringe,
  corner: number,
  dark: boolean,
  dpr: number,
  plain: boolean,
): SpriteSlot | null {
  if (typeof document === 'undefined') return null
  const state = syncLipSlot(slot, fr, corner, dark, dpr, plain)
  if (state === 'empty') return null
  if (state === 'dirty' && !bitmapEnabled()) {
    const ctx = prepareSlotCanvas(slot)
    if (!ctx) return null
    paintLip(ctx, slot, fr)
  }
  return slot
}

type PromotePolicy = 'never' | 'reuse' | 'always'

/**
 * Draws `slot` using its promoted ImageBitmap (browsers) or per-slot canvas (JSDOM), else draws
 * vectors directly onto `ctx` (never `drawImage(scratch)`) and lazily promotes per `promote` and
 * `cache.promoteBudget`.
 */
function drawSlotImage(
  ctx: CanvasRenderingContext2D,
  cache: IcicleSpriteCache,
  slot: SpriteSlot,
  fr: FrostFringe | null,
  destX: number,
  destY: number,
  promote: PromotePolicy,
): void {
  if (slot.bitmap && slot.bitmapVersion === slot.version) {
    ctx.drawImage(slot.bitmap, destX, destY, slot.cssW, slot.cssH)
    return
  }
  if (!bitmapEnabled()) {
    if (slot.canvas) ctx.drawImage(slot.canvas, destX, destY, slot.cssW, slot.cssH)
    return
  }
  ctx.save()
  ctx.translate(destX, destY)
  if (fr) paintLip(ctx, slot, fr)
  else paintSprite(ctx, slot)
  ctx.restore()
  if (promote === 'always') {
    promoteSlot(cache, slot, fr)
  } else if (promote === 'reuse') {
    if (slot.seenVersion === slot.version) promoteSlot(cache, slot, fr)
    else slot.seenVersion = slot.version
  }
}

function drawSpriteAt(
  ctx: CanvasRenderingContext2D,
  cache: IcicleSpriteCache,
  slot: SpriteSlot | null,
  fr: FrostFringe | null,
  x: number,
  y: number,
  angle: number,
  alpha: number,
  scaleY = 1,
  promote: PromotePolicy = 'always',
): void {
  if (!slot || slot.version <= 0 || alpha <= 0.01) return
  if (!bitmapEnabled() && !slot.canvas) return
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.translate(x, y)
  if (angle !== 0) ctx.rotate(angle)
  if (scaleY !== 1) ctx.scale(1, scaleY)
  drawSlotImage(ctx, cache, slot, fr, -slot.rootX, -slot.rootY, promote)
  ctx.restore()
}

const DAMAGE_MERGE_PAD = 24
const DAMAGE_MERGE_MAX_W = 420
const DAMAGE_MERGE_MAX_H = 220

/** One more rect of the layer to repaint: joined to nearby rects on the same card region, else all when too many. */
function addDamage(layer: StaticLayer, x: number, y: number, w: number, h: number): void {
  if (layer.damages < 0) return
  const d = layer.damage
  // A pixel around it: a sprite at a fraction of a pixel bleeds into the next one.
  const x0 = x - 1
  const y0 = y - 1
  const x1 = x + w + 1
  const y1 = y + h + 1
  for (let i = 0; i < layer.damages; i++) {
    const o = i * 4
    const curX0 = d[o] as number
    const curY0 = d[o + 1] as number
    const curX1 = d[o + 2] as number
    const curY1 = d[o + 3] as number
    if (
      x0 > curX1 + DAMAGE_MERGE_PAD ||
      x1 < curX0 - DAMAGE_MERGE_PAD ||
      y0 > curY1 + DAMAGE_MERGE_PAD ||
      y1 < curY0 - DAMAGE_MERGE_PAD
    )
      continue
    const nextX0 = Math.min(curX0, x0)
    const nextY0 = Math.min(curY0, y0)
    const nextX1 = Math.max(curX1, x1)
    const nextY1 = Math.max(curY1, y1)
    if (nextX1 - nextX0 > DAMAGE_MERGE_MAX_W || nextY1 - nextY0 > DAMAGE_MERGE_MAX_H) continue
    d[o] = nextX0
    d[o + 1] = nextY0
    d[o + 2] = nextX1
    d[o + 3] = nextY1
    return
  }
  if (layer.damages >= MAX_DAMAGE) {
    layer.damages = -1
    return
  }
  const o = layer.damages++ * 4
  d[o] = x0
  d[o + 1] = y0
  d[o + 2] = x1
  d[o + 3] = y1
}

/**
 * Sprite `k` of the layer as this pass wants it: drawing `version` of it at this rect, or off the
 * layer (-1). Where that differs from what the layer holds, the rect it leaves and the one it takes
 * are repainted. `always`: it is drawn another way each pass (a stuck icicle melting).
 */
function stamp(
  layer: StaticLayer,
  k: number,
  version: number,
  x: number,
  y: number,
  w: number,
  h: number,
  always = false,
): void {
  const was = layer.version[k] as number
  if (was < 0 && version < 0) return
  if (
    !always &&
    was === version &&
    Math.abs((layer.x[k] as number) - x) <= layer.slack &&
    Math.abs((layer.y[k] as number) - y) <= layer.slack
  )
    return
  if (was >= 0) addDamage(layer, layer.x[k] as number, layer.y[k] as number, layer.w[k] as number, layer.h[k] as number)
  if (version >= 0) addDamage(layer, x, y, w, h)
  layer.version[k] = version
  layer.x[k] = x
  layer.y[k] = y
  layer.w[k] = w
  layer.h[k] = h
}

/** How far a stuck icicle has melted: its length's share left, and how solid it still is. */
function stuckMelt(st: { age: number; life: number }): { scale: number; alpha: number } {
  const progress = st.age / Math.max(0.1, st.life)
  stuckNow.scale = Math.max(0.1, 1 - progress * 0.75)
  stuckNow.alpha = Math.max(0, 1 - Math.max(0, progress - 0.65) / 0.35)
  return stuckNow
}
const stuckNow = { scale: 1, alpha: 1 }

const visibleSprites = new Int16Array(STATIC_SPRITES)

/** Stamps every sprite the layer holds that reaches into the rect, in the layer's order: lips, icicles, stuck ones. */
function paintStatic(
  ctx: CanvasRenderingContext2D,
  world: IcicleWorld,
  cache: IcicleSpriteCache,
  visibleLen: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  promote: PromotePolicy,
): void {
  const layer = cache.layer
  for (let i = 0; i < visibleLen; i++) {
    const k = visibleSprites[i] as number
    const x = layer.x[k] as number
    const y = layer.y[k] as number
    if (x > x1 || y > y1 || x + (layer.w[k] as number) < x0 || y + (layer.h[k] as number) < y0) continue
    if (k < MAX_FRINGES + MAX_ICICLES) {
      const isFringe = k < MAX_FRINGES
      const slot = isFringe ? cache.fringeSprites[k] : cache.slots[k - MAX_FRINGES]
      const fr = isFringe ? (world.fringes[k] ?? null) : null
      if (slot && slot.version > 0) drawSlotImage(ctx, cache, slot, fr, x, y, promote)
      continue
    }
    const st = world.stuck[k - MAX_FRINGES - MAX_ICICLES]
    const slot = cache.stuckSprites[k - MAX_FRINGES - MAX_ICICLES]
    if (!st?.active || !slot) continue
    const melt = stuckMelt(st)
    drawSpriteAt(
      ctx,
      cache,
      slot,
      null,
      st.x,
      st.y - st.length * 0.72 * melt.scale,
      st.angle,
      melt.alpha,
      melt.scale,
      promote,
    )
  }
}

/**
 * Brings the page-space layer canvas up to the calm, settled ice: star icicles, lips (with their
 * frost and seams) and icicles stuck in a heap. Called when `world.staticDirty` is true or theme or
 * size changes, and repaints only the rects of the sprites that changed, moved, came or went since
 * the last pass: on a phone the layer is as long as the page, and drawing all of it for one icicle
 * that grew a pixel cost the board its frames (#1206). All of it on a canvas that is new, resized or
 * wiped (forgetStaticIcicles), and when more than MAX_DAMAGE places changed at once.
 */
export function drawStaticIcicles(
  ctx: CanvasRenderingContext2D,
  world: IcicleWorld,
  cache: IcicleSpriteCache,
  dark: boolean,
  dpr: number,
  cssW: number,
  cssH: number,
  top = 0,
  scrolling = false,
): void {
  const layer = cache.layer
  const all = layer.stale || layer.dpr !== dpr || layer.cssW !== cssW || layer.cssH !== cssH
  layer.damages = 0
  if (layer.stripTo > layer.stripFrom) {
    addDamage(layer, 0, layer.stripFrom, cssW, layer.stripTo - layer.stripFrom)
    layer.stripFrom = 0
    layer.stripTo = 0
  }
  layer.slack = world.plain && !all ? 1 : 0
  const cullBand = cssH > 0
  const bandMinY = top - 600
  const bandMaxY = top + cssH + 600

  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = world.fringes[i]
    const slot = cache.fringeSprites[i]
    if (!fr?.active) {
      releaseSlot(slot)
      stamp(layer, i, -1, 0, 0, 0, 0)
      continue
    }
    if (fr.isDynamic) {
      stamp(layer, i, -1, 0, 0, 0, 0)
      continue
    }
    if (fr.progress <= 0.5 / LIP_STEPS) {
      releaseSlot(slot)
      stamp(layer, i, -1, 0, 0, 0, 0)
      continue
    }
    if (cullBand && (fr.rootY + fr.maxToothPx + fr.seamGap + 20 < bandMinY || fr.rootY - fr.cardH - 20 > bandMaxY)) {
      releaseSlot(slot)
      stamp(layer, i, -1, 0, 0, 0, 0)
      continue
    }
    const sprite = slot ? renderLipSprite(slot, fr, world.cornerPx, dark, dpr, world.plain) : null
    if (sprite) {
      stamp(layer, i, sprite.version, fr.rootX - sprite.rootX, fr.rootY - sprite.rootY, sprite.cssW, sprite.cssH)
    } else stamp(layer, i, -1, 0, 0, 0, 0)
  }

  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = world.icicles[i]
    const slot = cache.slots[i]
    const k = MAX_FRINGES + i
    if (!ic?.active) {
      releaseSlot(slot)
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    if (ic.isDynamic) {
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    if (ic.length < 1 || !slot) {
      ic.drawnLen = Math.round(ic.length)
      releaseSlot(slot)
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    if (cullBand && (ic.rootY + ic.length + 20 < bandMinY || ic.rootY - 20 > bandMaxY)) {
      releaseSlot(slot)
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    const sprite = renderSprite(
      slot,
      ic.length,
      ic.baseWidth,
      ic.fullLength,
      ic.seed,
      dark,
      dpr,
      false,
      ic.lean,
      ic.column,
    )
    if (sprite) {
      stamp(layer, k, sprite.version, ic.rootX - sprite.rootX, ic.rootY - sprite.rootY, sprite.cssW, sprite.cssH)
    } else stamp(layer, k, -1, 0, 0, 0, 0)
    ic.drawnLen = Math.round(ic.length)
  }

  for (let i = 0; i < MAX_STUCK; i++) {
    const st = world.stuck[i]
    const slot = cache.stuckSprites[i]
    const k = MAX_FRINGES + MAX_ICICLES + i
    if (!st?.active || !slot) {
      releaseSlot(slot)
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    if (cullBand && (st.y + 40 < bandMinY || st.y - st.length - 40 > bandMaxY)) {
      releaseSlot(slot)
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    const sprite = renderSprite(slot, st.length, st.baseWidth, st.length, st.seed, dark, dpr, false)
    if (!sprite) {
      stamp(layer, k, -1, 0, 0, 0, 0)
      continue
    }
    // It melts where it stands, turned and shrinking about its foot: all it can reach is repainted.
    // shortcut: the square around its whole length at any angle, MAX_STUCK of them at most; its
    // turned box if more ever stick at once.
    const reach = Math.hypot(sprite.cssW, sprite.cssH) + 1
    const footY = st.y - st.length * 0.72 * stuckMelt(st).scale
    stamp(layer, k, sprite.version, st.x - reach, footY - reach, reach * 2, reach * 2, true)
  }

  if (!all && layer.damages === 0) {
    layer.stale = false
    layer.dpr = dpr
    layer.cssW = cssW
    layer.cssH = cssH
    world.staticDirty = false
    return
  }

  let visibleLen = 0
  const viewTop = top
  const viewBottom = top + cssH
  for (let k = 0; k < STATIC_SPRITES; k++) {
    if ((layer.version[k] as number) < 0) continue
    if (cullBand) {
      const y = layer.y[k] as number
      if (y > viewBottom || y + (layer.h[k] as number) < viewTop) continue
    }
    visibleSprites[visibleLen++] = k
  }

  const staticPromote: PromotePolicy = world.plain || scrolling ? 'never' : all ? 'always' : 'reuse'
  cache.promoteBudget =
    staticPromote === 'never' ? 0 : staticPromote === 'always' ? Number.POSITIVE_INFINITY : PARTIAL_PROMOTE_BUDGET

  ctx.setTransform(dpr, 0, 0, dpr, 0, -top * dpr)
  if (all || layer.damages < 0) {
    ctx.clearRect(0, top, cssW, cssH)
    paintStatic(ctx, world, cache, visibleLen, 0, top, cssW, top + cssH, staticPromote)
  } else {
    const d = layer.damage
    for (let i = 0; i < layer.damages; i++) {
      const o = i * 4
      // Out to whole canvas pixels, so the clip's edge falls between two of them and blends nothing.
      const x0 = Math.floor((d[o] as number) * dpr) / dpr
      const y0 = Math.floor((d[o + 1] as number) * dpr) / dpr
      const x1 = Math.ceil((d[o + 2] as number) * dpr) / dpr
      const y1 = Math.ceil((d[o + 3] as number) * dpr) / dpr
      if (y1 <= top || y0 >= top + cssH) continue
      ctx.save()
      ctx.beginPath()
      ctx.rect(x0, y0, x1 - x0, y1 - y0)
      ctx.clip()
      ctx.clearRect(x0, y0, x1 - x0, y1 - y0)
      paintStatic(ctx, world, cache, visibleLen, x0, y0, x1, y1, staticPromote)
      ctx.restore()
    }
  }
  layer.stale = false
  layer.dpr = dpr
  layer.cssW = cssW
  layer.cssH = cssH
  world.staticDirty = false
}

/**
 * Draws active motion (riding/swinging/cracking/melting icicles & lips, glints, drips, splashes,
 * falling icicles, and ice shards) onto the viewport overlay canvas.
 */
export function drawDynamicIcicles(
  ctx: CanvasRenderingContext2D,
  world: IcicleWorld,
  snow: SnowWorld,
  cache: IcicleSpriteCache,
  dark: boolean,
  dpr: number,
  masterAlpha: number,
  spriteDpr = dpr,
): void {
  if (masterAlpha <= 0.01) return
  cache.promoteBudget = world.plain ? 0 : PARTIAL_PROMOTE_BUDGET
  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.translate(-snow.viewX, -snow.viewY)

  const viewTop = snow.viewY - 80
  const viewBottom = snow.height > 0 ? snow.viewY + snow.height + 80 : Infinity

  // Dynamic lips (riding with their card or melting away).
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = world.fringes[i]
    const slot = cache.fringeSprites[i]
    if (!fr?.active || !fr.isDynamic || fr.progress <= 0.5 / LIP_STEPS || !slot) continue
    if (fr.drawY + LIP_TOOTH_MAX_PX + SEAM_MAX_GAP_PX < viewTop || fr.drawY - FROST_UP_PX > viewBottom) continue
    const sprite = renderLipSprite(slot, fr, world.cornerPx, dark, spriteDpr, world.plain)
    drawSpriteAt(ctx, cache, sprite, fr, fr.drawX, fr.drawY, 0, masterAlpha, 1, fr.melting ? 'never' : 'reuse')
  }

  // Dynamic attached icicles (riding, swinging, cracking shiver, melting) and sliding glints.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = world.icicles[i]
    const slot = cache.slots[i]
    if (!ic?.active || ic.length < 1 || !slot) continue
    if (ic.drawY + ic.length < viewTop || ic.drawY > viewBottom) continue

    if (ic.isDynamic) {
      let drawX = ic.drawX
      const drawY = ic.drawY
      let angle = ic.swingAngle
      let alpha = masterAlpha
      if (ic.phase === 'cracking') {
        const shiver = Math.sin(snow.time * 105 + ic.slot * 2.1)
        drawX += shiver * 1.15
        angle += shiver * 0.035
      } else if (ic.phase === 'melting') {
        alpha *= Math.max(0, 1 - ic.meltAge / Math.max(0.05, ic.meltDuration))
      }
      const sprite = renderSprite(
        slot,
        ic.length,
        ic.baseWidth,
        ic.fullLength,
        ic.seed,
        dark,
        spriteDpr,
        ic.phase === 'cracking',
        ic.lean,
        ic.column,
      )
      drawSpriteAt(ctx, cache, sprite, null, drawX, drawY, angle, alpha, 1, ic.phase === 'melting' ? 'never' : 'reuse')
    } else if (ic.glintProgress > 0) {
      const gx = ic.rootX - ic.baseWidth * 0.14
      const gy = ic.rootY + ic.glintProgress * ic.length
      const gAlpha = Math.sin(ic.glintProgress * Math.PI) * 0.85 * masterAlpha
      if (gAlpha > 0.02) {
        ctx.save()
        ctx.globalAlpha = gAlpha
        ctx.fillStyle = '#ffffff'
        ctx.translate(gx, gy)
        ctx.beginPath()
        ctx.moveTo(0, -2.8)
        ctx.lineTo(1.6, 0)
        ctx.lineTo(0, 2.8)
        ctx.lineTo(-1.6, 0)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      }
    }
  }

  // Swelling and falling water drops.
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = world.drips[i]
    if (!d?.active) continue
    if (d.y < viewTop || d.y > viewBottom) continue
    ctx.save()
    ctx.globalAlpha = 0.85 * masterAlpha
    ctx.fillStyle = dark ? 'rgba(218, 240, 255, 0.92)' : 'rgba(130, 174, 228, 0.88)'
    ctx.beginPath()
    if (d.phase === 'fall') {
      ctx.ellipse(d.x, d.y, d.radius * 0.72, d.radius * 1.45, 0, 0, Math.PI * 2)
    } else {
      ctx.arc(d.x, d.y, d.radius, 0, Math.PI * 2)
    }
    ctx.fill()
    ctx.restore()
  }

  // Drip splash rings.
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = world.splashes[i]
    if (!sp?.active) continue
    const t = sp.age / Math.max(0.05, sp.life)
    const alpha = (1 - t) * 0.65 * masterAlpha
    if (alpha <= 0.01) continue
    const r = 1.5 + t * 5.5
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = dark ? '#e2f2ff' : '#80b0e6'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(sp.x, sp.y, r, Math.PI, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  // Falling icicles rotating around their center of mass.
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = world.falling[i]
    const slot = cache.fallingSprites[i]
    if (!f?.active || !slot) {
      releaseSlot(slot)
      continue
    }
    const sprite = renderSprite(slot, f.length, f.baseWidth, f.length, f.seed, dark, spriteDpr, false, f.lean)
    if (!sprite || (!bitmapEnabled() && !sprite.canvas)) continue
    ctx.save()
    ctx.globalAlpha = masterAlpha
    ctx.translate(f.cx, f.cy)
    ctx.rotate(f.angle)
    drawSlotImage(ctx, cache, sprite, null, -sprite.rootX, -(sprite.rootY + f.length * 0.5), 'reuse')
    ctx.restore()
  }

  // Shattered ice shards.
  const shardFill = dark ? 'rgba(205, 232, 255, 0.88)' : 'rgba(146, 188, 236, 0.9)'
  const shardEdge = dark ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 255, 255, 0.95)'
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = world.shards[i]
    if (!s?.active) continue
    const rem = s.life - s.age
    const alpha = (rem < 0.4 ? Math.max(0, rem / 0.4) : 1) * masterAlpha
    if (alpha <= 0.01) continue
    const poly = SHARD_SHAPES[s.shapeId % SHARD_SHAPES.length]
    if (!poly) continue
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.translate(s.x, s.y)
    ctx.rotate(s.angle)
    ctx.beginPath()
    for (let v = 0; v < poly.length; v++) {
      const pt = poly[v]
      if (!pt) continue
      const px = pt[0] * s.size
      const py = pt[1] * s.size
      if (v === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
    ctx.fillStyle = shardFill
    ctx.fill()
    ctx.strokeStyle = shardEdge
    ctx.lineWidth = 0.65
    ctx.stroke()
    ctx.restore()
  }

  ctx.restore()
}

// ------------------------------------------------------------------ optional shatter tinkle

const TINKLE_COOLDOWN_MS = 2000
const TINKLE_GAIN = 0.032

export interface IceTinkle {
  unlock(): void
  play(): void
  dispose(): void
}

/**
 * Subtle glassy tinkle on icicle shatter when the Sleigh bells sound switch is on.
 * Throttled to at most once every 2 seconds and only plays after a user gesture resumes AudioContext.
 */
export function createIceTinkle(): IceTinkle {
  let ctx: AudioContext | null = null
  let lastAt = -TINKLE_COOLDOWN_MS

  const audioCtor = (): typeof AudioContext | undefined => {
    if (typeof window === 'undefined') return undefined
    return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  }

  return {
    unlock() {
      const Ctor = audioCtor()
      if (!Ctor) return
      try {
        ctx ??= new Ctor()
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      } catch {}
    },
    play() {
      if (ctx?.state !== 'running') return
      const nowMs = performance.now()
      if (nowMs - lastAt < TINKLE_COOLDOWN_MS) return
      lastAt = nowMs
      try {
        const base = ctx.currentTime
        const master = ctx.createGain()
        master.gain.setValueAtTime(TINKLE_GAIN, base)
        master.connect(ctx.destination)
        const partials = [2640, 3980, 5420, 7180]
        for (let i = 0; i < partials.length; i++) {
          const osc = ctx.createOscillator()
          const g = ctx.createGain()
          const freq = (partials[i] as number) * (0.96 + Math.random() * 0.08)
          const delay = i * 0.014
          const decay = 0.08 + (partials.length - i) * 0.024
          osc.type = 'sine'
          osc.frequency.setValueAtTime(freq, base + delay)
          g.gain.setValueAtTime(0.0001, base + delay)
          g.gain.exponentialRampToValueAtTime(0.45 / (i + 1), base + delay + 0.004)
          g.gain.exponentialRampToValueAtTime(0.0001, base + delay + decay)
          osc.connect(g)
          g.connect(master)
          osc.start(base + delay)
          osc.stop(base + delay + decay + 0.01)
        }
      } catch {}
    },
    dispose() {
      const c = ctx
      ctx = null
      void c?.close().catch(() => {})
    },
  }
}

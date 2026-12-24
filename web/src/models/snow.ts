// The snow's model (#1053, #1058): soft flakes in the air and a falling-sand grid of grains.
//
// Two spaces. Flakes live in viewport pixels and never hear about a scroll. Grains live on a
// grid in board content pixels (one cell is CELL CSS px), so the layer that draws them scrolls
// with the cards on its own; the frame loop only hands over the offset between the two spaces
// (viewX, viewY), for a flake to find what lies under it.
//
// A grain falls while the cell below is free, else slides diagonally (a random side on a tie),
// else rests. Only grains that may still move are visited: one that comes to rest leaves the
// list, and a neighbour that moves away puts it back. A card's top edge is a ledge of solid
// cells; a card that goes elsewhere takes its ledge apart cell by cell and its heap pours down,
// one that is only pushed up or down its column carries its heap along. A ledge's cells are its
// card's own: a heap in flight is held out of the grid, in the ledge's box, with only a picture of
// it on the grid, so cards that pass each other can take nothing from one another. What a card let go falls
// in front of the cards under it and part of it settles on each. A heap grows from the flakes
// that land on it and from fine snow, up to a shape of its own (heapCap), and no further.
//
// The cost is bounded three ways: a cap on the grains (MAX_GRAINS), one tick a frame while many
// are on the move (BUSY_GRAINS), and a share of tiles drawn a frame (TILES_PER_FRAME). No DOM here.

export const SNOW_KEY = 'board.snow'
export const IDLE_TIMEOUT_MS = 3 * 60 * 1000
export const MAX_FLAKES = 72
export const FLAKE_VARIANTS = 7
export const LAND_DEPTH_MIN = 0.35
export const BOTTOM_FADE_PX = 90
export const FADE_IN_SEC = 0.85
export const FADE_OUT_SEC = 0.75
export const MAX_DT = 0.05

/** One grain cell, CSS px. */
export const CELL = 2
/** Drawn pixels along a cell's side: 2 canvas px per 2 CSS px cell. */
export const SCALE = 2
/** Cells along a side of a drawn tile (a power of two): what changed is redrawn tile by tile. */
const TILE_SHIFT = 4
export const TILE = 1 << TILE_SHIFT
export const MAX_COLS = 1536
export const MAX_ROWS = 4096
/** The most cells a grid may have: the layer's canvas is SCALE * SCALE pixels a cell, 64 MB at this many. */
export const MAX_CELLS = 4_000_000
/** Rows kept spare below the page's bottom, so a page that grows a little needs no new grid. */
export const ROW_SLACK = 256
export const MAX_GRAINS = 40_000
export const TICK_HZ = 60
export const MAX_TICKS_PER_STEP = 3
/** With more grains than this on the move a frame takes one tick, not as many as its time allows: slower snow, not slower frames. */
export const BUSY_GRAINS = 3000
/** Tiles a frame draws at most; the rest of what changed is drawn in the frames after it. */
export const TILES_PER_FRAME = 160
/**
 * And the time a frame gives them: TILE_SHARE of the screen's frame, TILE_BUDGET_MS at most. A
 * tile costs a slow computer more, and a frame is 16 ms on a 60 Hz screen and under 3 ms on a
 * 340 Hz one, where 4 ms of tiles in every frame would leave the page nothing (#1065).
 */
export const TILE_BUDGET_MS = 4
export const TILE_SHARE = 0.25

/** The time one frame gives the heaps' tiles, ms. `frameMs`: since the frame before it, 0 when there was none. */
export function tileBudget(frameMs: number): number {
  return frameMs > 0 ? Math.min(TILE_BUDGET_MS, frameMs * TILE_SHARE) : TILE_BUDGET_MS
}
/** A ledge stops short of the card's rounded corners, px. */
export const CARD_EDGE_INSET = 5
export const MIN_LEDGE_COLS = 8
/** Highest heap by state, cells; a low card (one line) keeps LOW_CAP. */
export const HEAP_CAP: Readonly<Record<LedgeCol, number>> = { done: 9, idle: 7, ext: 5, me: 5, work: 5, floor: 7 }
export const LOW_CAP = 3
export const LOW_CARD_PX = 44
/** How full a heap starts when the snow is turned on, by state. */
export const SEED_FILL: Readonly<Record<LedgeCol, number>> = {
  done: 0.95,
  idle: 0.8,
  ext: 0.64,
  me: 0.58,
  work: 0,
  floor: 0.6,
}
/** The share of flakes over a ledge that settle on it, by state. */
export const LAND_ODDS: Readonly<Record<LedgeCol, number>> = {
  done: 0.62,
  idle: 0.45,
  ext: 0.36,
  me: 0.36,
  work: 0.3,
  floor: 1,
}
/** More cards than this changing at once is a new layout, not a card that moved. */
export const MASS_LIMIT = 8
/** Rows over the floor that no card's ledge is put on: the floor's heap, and room to fall on it. */
const FLOOR_CLEAR = HEAP_CAP.floor + 6
/** A card flying to another column lands after about this long (the board's FLIP spring). */
export const ARRIVE_SEC = 0.45
/** The FLIP spring of a card (hooks/useFlip.ts): critically damped, this response. */
export const RIDE_RESPONSE = 0.42
export const BRUSH_RADIUS_PX = 9
/** A falling grain steps aside this often, so a stream fans out a little. */
export const DRIFT = 0.12
/** Peak sideways step odds of a falling grain's coherent sway (#1086). */
const SWAY = 0.66
const SWAY_SIZE = 256
const SWAY_MASK = SWAY_SIZE - 1
const SWAY_A = new Float32Array(SWAY_SIZE)
const SWAY_B = new Float32Array(SWAY_SIZE)
for (let i = 0; i < SWAY_SIZE; i++) {
  const s = Math.sin((i * Math.PI * 2) / SWAY_SIZE)
  SWAY_A[i] = s * SWAY * 0.62
  SWAY_B[i] = s * SWAY * 0.38
}
/** A falling grain takes two cells at once this often. */
export const FAST = 0.5
/** A grain that could slide stays where it is this often: snow holds together. */
export const STICK = 0.22
/** The share of a ledge's cells that go each tick once its card has left. */
export const CRUMBLE_RATE = 0.16
export const SETTLE_TICKS = 8
export const FADE_TICKS = 4
export const WORK_MELT = 0.12
export const OVER_MELT = 0.2
/** Fine snow: grains a column of a ledge in view gets in one settle pass, before the odds of its state. */
export const FINE_SNOW = 0.006
/** Floor drifts grow over time from HEAP_CAP.floor up to FLOOR_CAP_MAX cells (128 CSS px). */
export const FLOOR_CAP_MAX = 64
export const FLOOR_GROW_SEC = 480
export const FLOOR_FINE_SNOW = 0.072
export const FLOOR_DUST_TICKS = 40
/** Minimum clearance between a card's bottom edge and floor snowdrifts below it, cells (12 CSS px). */
export const FLOOR_CARD_GAP = 6
/** Separate grain budget for floor drifts so growing drifts never steal capacity from cards. */
export const FLOOR_EXTRA_GRAINS = 64_000
/** Max snow spray particles thrown from the snowblower chute at once. */
export const SPRAY_CAP = 96
/** The share of a poured heap that falls past each card under it. */
export const PASS = 0.55
/** A heap's shape lower than this many cells is bare card: snow lies in drifts, not in a film. */
const BARE_BELOW = 1.6

export const EMPTY = 0
export const LEDGE = 1
export const GRAIN = 2
const FADE_FIRST = 3
const FADE_LAST = 8
/** A grain let go by a card that left: it falls in front of the cards under it, and only some of it settles on each. */
const DRIFTER = 9
/**
 * A grain of a heap that is in flight with its card: only its picture. The heap itself is in the
 * ledge's box, out of the grid, so nothing that happens to these cells can lose it.
 */
const CARRIED = 10
/** A grain set loose by the pointer brush: it sways smoothly in the air, then settles back into a plain grain (#1086). */
const BRUSHED = 11
const QUEUED = 0x80
const KIND = 0x7f
const GRAIN_Q = GRAIN | QUEUED
const BRUSHED_Q = BRUSHED | QUEUED
const BOX_HEADROOM = 8
const MAX_STACK = 76
const FLOOR_SCAN_MARGIN = MAX_STACK + 4
const FLOOR_ID = '\u0000floor'

export type CardCol = 'work' | 'me' | 'ext' | 'done' | 'idle'
export type LedgeCol = CardCol | 'floor'
export type FlakeLayer = 0 | 1 | 2

/** A card as the layer sees it: board content px, where layout puts it (not where a FLIP draws it). */
export interface CardRect {
  id: string
  left: number
  top: number
  width: number
  height?: number | undefined
  col?: CardCol | undefined
  /** A card still in flight: how far below (lift) and right (slide) of its place it is drawn, px. */
  lift?: number | undefined
  slide?: number | undefined
  /** When it last worked or went to sleep (ms), which its ice grows from (models/icicles.ts); absent when not known. */
  cold?: number | undefined
  /** What its frost keeps off: device marks in its bottom corners, status lines along its sides (icicles.ts MARK_*). */
  mark?: number | undefined
}

export interface Flake {
  x: number
  y: number
  radius: number
  depth: number
  layer: FlakeLayer
  vy: number
  vx: number
  driftAmp: number
  driftFreq: number
  phase: number
  opacity: number
  seed: number
  variant: number
  angle: number
  spin: number
}

/** The solid top edge of a card (or the page's bottom), and the shape its heap may grow to. */
export interface Ledge {
  id: string
  col: LedgeCol
  low: boolean
  x0: number
  x1: number
  /** The grid row of its solid cells, where it is drawn now. */
  row: number
  /** Its top at rest, px. */
  top: number
  cap: Uint8Array
  capMax: number
  salt: number
  /** At rest: its cells (`row`, `x0` to `x1`) are LEDGE in the grid, and they are its own whatever else passes. */
  solid: boolean
  /** In flight with its card: the heap it carries. The grid has only a picture of it, and no cell of the ledge. */
  box: Box | null
  /** The row that picture is drawn at, -1 while there is none. */
  shown: number
  /** Seconds until an arriving card's ledge turns solid. */
  wait: number
  /** A ride in flight: the offset it started from, px, and the time since. */
  rideFrom: number
  rideT: number
}

interface Crumble {
  cells: Int32Array
  left: number
}

export interface SnowWorld {
  width: number
  height: number
  toolbarBottom: number
  time: number
  fade: number
  flakes: Flake[]
  maxFlakes: number
  /** A flake budget of zero still allows fine snow. A dry forecast stops both. */
  snowing: boolean
  crosswind?: number | undefined
  snowDepthCm?: number
  staticSize?: { width: number; height: number } | undefined
  /** Content px = viewport px + view. */
  viewX: number
  viewY: number
  cols: number
  /** Rows in use: the floor is the last of them. */
  rows: number
  capRows: number
  kind: Uint8Array
  shade: Uint8Array
  grains: number
  maxGrains: number
  floorExtra: number
  floorGrains: number
  floorRow: number
  floorTop: number
  floorCeil: Int32Array
  next: Int32Array
  nextLen: number
  spare: Int32Array
  fading: Int32Array
  fadingLen: number
  ledges: Map<string, Ledge>
  floor: Ledge | null
  byRow: Map<number, Ledge[]>
  riders: Ledge[]
  arriving: Ledge[]
  crumbling: Crumble[]
  /** How full each heap was before the grid was laid out anew, for the heaps that replace them. */
  kept: Map<string, number>
  tilesX: number
  tilesY: number
  tileGrains: Uint16Array
  tileDirty: Uint8Array
  dirty: Int32Array
  dirtyLen: number
  /** The grid was emptied: the layer is cleared before the dirty tiles are drawn. */
  wiped: boolean
  /** No motion (reduced motion, or the frame loop is stopped): changes apply at once. */
  still: boolean
  tick: number
  acc: number
  /** How long the floor drift has accumulated since the last clear, seconds. */
  floorAge: number
  floorPeak: number
  floorSaltShift: number
  floorClearing: boolean
  /** Per-column ceiling for floor drifts so tall drifts never cover cards above them. */
  floorLimit: Uint8Array
  /** Pre-allocated pool for snow thrown from the snowblower chute during a clear. */
  sprayCount: number
  sprayX: Float32Array
  sprayY: Float32Array
  sprayVx: Float32Array
  sprayVy: Float32Array
  sprayR: Float32Array
  sprayAge: Float32Array
  sprayLife: Float32Array
}

export interface SnowPauseState {
  enabled: boolean
  hidden: boolean
  idleMs: number
  idleLimitMs?: number | undefined
  reducedMotion: boolean
}

/** True during winter months: December (11), January (0), February (1). */
export function isWinterMonth(date: Date = new Date()): boolean {
  const month = date.getMonth()
  return month === 11 || month === 0 || month === 1
}

/**
 * Default snow state: on in winter months when reduced motion is off, off otherwise.
 * An explicit persisted choice ('1' or '0') always overrides the seasonal default.
 */
export function resolveSnowEnabled(
  raw: string | null,
  opts?: { now?: Date | undefined; reducedMotion?: boolean | undefined },
): boolean {
  if (raw === '1') return true
  if (raw === '0') return false
  return isWinterMonth(opts?.now) && !(opts?.reducedMotion ?? false)
}

/**
 * The screen's frames further apart than SLOW_FRAME_MS on average (22 a second) for SLOW_AFTER
 * of them running: the computer cannot keep the snow falling beside the board (a
 * window drawn without a graphics card, say). The snow then rests where it lies for SLOW_REST_MS.
 */
export const SLOW_FRAME_MS = 45
export const SLOW_AFTER = 90
export const SLOW_REST_MS = 5 * 60_000

export interface SnowPace {
  /** The running average of the gaps between frames, ms. */
  avg: number
  /** How many gaps it has seen since it began anew. */
  n: number
}

/**
 * One more gap between two frames. True when the snow has been too slow for too long; the
 * count then begins anew. A gap of over a second is a tab put aside or a computer asleep, not a
 * frame rate, and one long gap counts as a tenth of a second at most.
 */
export function tooSlow(pace: SnowPace, gapMs: number, frameMs = SLOW_FRAME_MS, after = SLOW_AFTER): boolean {
  if (gapMs > 1000) return false
  const gap = Math.min(gapMs, 100)
  pace.avg = pace.n === 0 ? gap : pace.avg + (gap - pace.avg) * 0.05
  if (++pace.n <= after || pace.avg <= frameMs) return false
  pace.n = 0
  return true
}

/**
 * The light winter (#1206): what a phone and a computer that cannot keep up get instead of the full
 * one. The ice stands as its age says, with no growth to watch, no drips, seams or frost bands
 * (models/icicles.ts `plain`), fewer flakes fall, and the canvases hold fewer pixels. Under
 * SNOW_FULL_KEY '1' asks for the full winter anyway and '0' for the light one anywhere.
 */
export const SNOW_FULL_KEY = 'board.snowFull'
/** A phone: a finger for a pointer and a small screen, whichever way it is held. A tablet lying on its side is no phone. */
export const PHONE_QUERY = '(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-height: 500px)'
/**
 * Frames further apart than LIGHT_FRAME_MS on average (25 a second) for LIGHT_AFTER of them running
 * (three seconds and more, tooSlow): the full winter is too much here, and the light one takes over
 * until the next trial five minutes later. It comes before the rest of SLOW_AFTER,
 * which the light winter may still need.
 */
export const LIGHT_FRAME_MS = 40
export const LIGHT_AFTER = 75
/** The most flakes the light winter keeps in the air. */
export const LIGHT_MAX_FLAKES = 32

/** Whether the winter is the light one: the owner's choice, else on a phone and after frames that stayed slow. */
export function resolveSnowLight(
  raw: string | null,
  opts?: { phone?: boolean | undefined; slow?: boolean | undefined },
): boolean {
  if (raw === '1') return false
  if (raw === '0') return true
  return (opts?.phone ?? false) || (opts?.slow ?? false)
}

/** The most canvas pixels to a CSS pixel: the flakes over the window (full, light), and the light winter's ice. */
export const VIEW_DPR = 2
export const VIEW_LIGHT_DPR = 1
export const ICE_LIGHT_DPR = 1.5
/** The most pixels the ice layer, which is as long as the page, may hold: full and light. */
export const ICE_MAX_PIXELS = 2_200_000
export const ICE_LIGHT_MAX_PIXELS = 1_200_000
/** The scales the ice layer steps down by when it would hold more: in steps, as each one draws every sprite anew. */
const ICE_SCALES: readonly number[] = [1.5, 1.25, 1, 0.75, 0.5, 0.35, 0.25]

/** The scale the flakes' canvas over the window is drawn at on a screen of `deviceDpr`. */
export function viewScale(deviceDpr: number, light: boolean, width = 0, height = 0): number {
  // Soft sprites don't need a 30+ MB swap buffer on a large Retina display. Keep the detail on
  // smaller screens, and bound the whole surface even at very high zoom levels.
  const budget = light ? 1_800_000 : 3_200_000
  return Math.min(
    deviceDpr > 0 ? deviceDpr : 1,
    light ? VIEW_LIGHT_DPR : VIEW_DPR,
    Math.sqrt(budget / Math.max(1, width * height)),
  )
}

/**
 * The scale the ice layer of `layerW` x `layerH` CSS px is drawn at, so that its canvas keeps within
 * its pixels however long the page is. Full: the view's own scale where that fits, else 1 (as before
 * #1206), and on a page too long even for that the first of ICE_SCALES under 1 that fits. Light: at
 * most ICE_LIGHT_DPR, and the first of ICE_SCALES that fits ICE_LIGHT_MAX_PIXELS. Never more than fits.
 */
export function iceLayerScale(layerW: number, layerH: number, deviceDpr: number, light: boolean): number {
  const area = Math.max(1, layerW * layerH)
  const most = light ? ICE_LIGHT_MAX_PIXELS : ICE_MAX_PIXELS
  const top = Math.min(deviceDpr > 0 ? deviceDpr : 1, light ? ICE_LIGHT_DPR : VIEW_DPR)
  if (area * top * top <= most) return top
  for (const scale of ICE_SCALES) {
    if (scale < top && (light || scale <= 1) && area * scale * scale <= most) return scale
  }
  // A page beyond the last step: whatever fits without float-rounding above `most`.
  return Math.floor(Math.sqrt(most / area) * 1e6) / 1e6
}

/** Whether the rAF animation loop should stay active right now. */
export function shouldAnimateSnow(state: SnowPauseState): boolean {
  return state.enabled && !state.hidden && !state.reducedMotion && state.idleMs < (state.idleLimitMs ?? IDLE_TIMEOUT_MS)
}

/** Smoothly advances linear fade progress toward `target` (0..1). */
export function stepFade(
  current: number,
  target: number,
  dt: number,
  fadeInSec: number = FADE_IN_SEC,
  fadeOutSec: number = FADE_OUT_SEC,
): number {
  if (dt <= 0) return current
  if (current < target) return Math.min(target, current + dt / Math.max(0.01, fadeInSec))
  if (current > target) return Math.max(target, current - dt / Math.max(0.01, fadeOutSec))
  return current
}

/** Smoothstep easing for fade-in and fade-out opacity. */
export function smoothFade(t: number): number {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

/** Previous board column when a card transitions into a new column, else undefined. */
export function frostTransitionFrom(prevCol: CardCol | undefined, nextCol: CardCol): CardCol | undefined {
  return prevCol !== undefined && prevCol !== nextCol ? prevCol : undefined
}

// ------------------------------------------------------------------ flakes

/** Area-scaled flake count (~40-70 on desktop screens, capped at MAX_FLAKES). */
export function targetFlakeCount(
  viewportWidth: number,
  viewportHeight: number = 900,
  cap: number = MAX_FLAKES,
): number {
  if (viewportWidth <= 0 || viewportHeight <= 0 || cap <= 0) return 0
  return Math.min(cap, Math.max(16, Math.round((viewportWidth * viewportHeight) / 24_000)))
}

export function spawnFlake(
  width: number,
  height: number,
  opts?: { fromTop?: boolean | undefined; rand?: (() => number) | undefined },
): Flake {
  const rand = opts?.rand ?? Math.random
  const pick = rand()
  let layer: FlakeLayer
  let depth: number
  let radius: number
  let vy: number
  let opacity: number
  let driftAmp: number

  if (pick < 0.42) {
    layer = 0
    depth = 0.15 + rand() * 0.15
    radius = 1.0 + rand() * 0.7
    vy = 11 + rand() * 5
    opacity = 0.22 + rand() * 0.14
    driftAmp = 4 + rand() * 4
  } else if (pick < 0.78) {
    layer = 1
    depth = 0.48 + rand() * 0.2
    radius = 2.0 + rand() * 1.1
    vy = 19 + rand() * 8
    opacity = 0.5 + rand() * 0.18
    driftAmp = 7 + rand() * 6
  } else {
    layer = 2
    depth = 0.8 + rand() * 0.2
    radius = 3.2 + rand() * 1.8
    vy = 28 + rand() * 11
    opacity = 0.74 + rand() * 0.18
    driftAmp = 9 + rand() * 7
  }

  const driftFreq = 0.35 + rand() * 0.5
  const phase = rand() * Math.PI * 2
  const x = rand() * Math.max(1, width)
  const y = opts?.fromTop === false ? rand() * Math.max(1, height) : -radius * 2 - rand() * 24
  const seed = (rand() * 0x100000000) >>> 0
  const variant = mix(seed, 1) % FLAKE_VARIANTS
  const angle = unit(mix(seed, 2)) * Math.PI * 2
  const spinSign = (mix(seed, 3) & 1) === 0 ? 1 : -1
  const spinRate = layer === 2 ? 0.22 + unit(mix(seed, 4)) * 0.42 : 0.28 + unit(mix(seed, 4)) * 0.52
  const spin = layer === 0 ? 0 : spinSign * spinRate
  return { x, y, radius, depth, layer, vy, vx: 0, driftAmp, driftFreq, phase, opacity, seed, variant, angle, spin }
}

/** A flake's opacity: it fades in under the top edge and, unless the floor is in view, out above the bottom. */
export function flakeOpacity(flake: Pick<Flake, 'y' | 'opacity'>, viewportHeight: number, fadeBottom = true): number {
  if (viewportHeight <= 0 || flake.opacity <= 0) return 0
  const topFade = flake.y < 28 ? Math.max(0, flake.y / 28) : 1
  const bottomStart = viewportHeight - BOTTOM_FADE_PX
  const bottomFade =
    fadeBottom && flake.y > bottomStart ? Math.max(0, 1 - (flake.y - bottomStart) / Math.max(1, BOTTOM_FADE_PX)) : 1
  return Math.max(0, Math.min(flake.opacity, flake.opacity * topFade * bottomFade))
}

/** Whether the page's floor is inside the viewport: flakes then land on it and do not fade out above it. */
export function floorInView(w: SnowWorld): boolean {
  return w.floor !== null && w.floor.row * CELL - w.viewY <= w.height
}

// ------------------------------------------------------------------ the world and its grid

export function createSnowWorld(
  width: number,
  height: number,
  opts?: {
    toolbarBottom?: number | undefined
    maxFlakes?: number | undefined
    maxGrains?: number | undefined
    rand?: (() => number) | undefined
    prefill?: boolean | undefined
  },
): SnowWorld {
  const maxFlakes = Math.max(0, Math.min(MAX_FLAKES, opts?.maxFlakes ?? MAX_FLAKES))
  const flakes: Flake[] = []
  if (opts?.prefill !== false && width > 0 && height > 0) {
    const target = targetFlakeCount(width, height, maxFlakes)
    const initial = Math.min(target, Math.round(target * 0.65))
    for (let i = 0; i < initial; i++) flakes.push(spawnFlake(width, height, { fromTop: false, rand: opts?.rand }))
  }
  return {
    width,
    height,
    toolbarBottom: opts?.toolbarBottom ?? 0,
    time: 0,
    fade: 0,
    flakes,
    maxFlakes,
    snowing: true,
    viewX: 0,
    viewY: 0,
    cols: 0,
    rows: 0,
    capRows: 0,
    kind: new Uint8Array(0),
    shade: new Uint8Array(0),
    grains: 0,
    maxGrains: Math.max(0, opts?.maxGrains ?? MAX_GRAINS),
    floorExtra: opts?.maxGrains !== undefined ? 0 : FLOOR_EXTRA_GRAINS,
    floorGrains: 0,
    floorRow: -1,
    floorTop: 0,
    floorCeil: new Int32Array(0),
    next: new Int32Array(1024),
    nextLen: 0,
    spare: new Int32Array(1024),
    fading: new Int32Array(256),
    fadingLen: 0,
    ledges: new Map(),
    floor: null,
    byRow: new Map(),
    riders: [],
    arriving: [],
    crumbling: [],
    kept: new Map(),
    tilesX: 0,
    tilesY: 0,
    tileGrains: new Uint16Array(0),
    tileDirty: new Uint8Array(0),
    dirty: new Int32Array(64),
    dirtyLen: 0,
    wiped: false,
    still: false,
    tick: 0,
    acc: 0,
    floorAge: 0,
    floorPeak: HEAP_CAP.floor,
    floorSaltShift: 0,
    floorClearing: false,
    floorLimit: new Uint8Array(0),
    sprayCount: 0,
    sprayX: new Float32Array(SPRAY_CAP),
    sprayY: new Float32Array(SPRAY_CAP),
    sprayVx: new Float32Array(SPRAY_CAP),
    sprayVy: new Float32Array(SPRAY_CAP),
    sprayR: new Float32Array(SPRAY_CAP),
    sprayAge: new Float32Array(SPRAY_CAP),
    sprayLife: new Float32Array(SPRAY_CAP),
  }
}

/** Keeps the cells of a list that are still on the grid. Returns how many. */
function within(list: Int32Array, n: number, size: number): number {
  let kept = 0
  for (let j = 0; j < n; j++) if ((list[j] as number) < size) list[kept++] = list[j] as number
  return kept
}

const spareRows = (rows: number): number => (Math.ceil(rows / ROW_SLACK) + 1) * ROW_SLACK

function wipe(w: SnowWorld): void {
  w.kind.fill(0)
  w.tileGrains.fill(0)
  w.tileDirty.fill(0)
  w.dirtyLen = 0
  w.grains = 0
  w.floorGrains = 0
  w.floorRow = -1
  w.floorTop = 0
  w.floorCeil.fill(0)
  w.nextLen = 0
  w.fadingLen = 0
  w.ledges.clear()
  w.floor = null
  w.byRow.clear()
  w.riders = []
  w.arriving = []
  w.crumbling = []
  w.sprayCount = 0
  w.floorClearing = false
  w.wiped = true
}

/**
 * Fits the grid to the layer (CSS px). 'reset': another width, so the grid is new and empty (how
 * full each heap was is kept for the next syncCards); 'grown': the same cells in a longer or
 * shorter array, to be drawn again; 'same': at most the floor moved with the page's bottom.
 */
export function resizeGrid(w: SnowWorld, widthPx: number, heightPx: number): 'same' | 'grown' | 'reset' {
  const cols = Math.max(0, Math.min(MAX_COLS, Math.ceil(widthPx / CELL)))
  const asked = Math.max(0, Math.floor(heightPx / CELL))
  // shortcut: a page longer than the grid may be (MAX_ROWS, MAX_CELLS) has snow on its first rows only and no floor; draw the layer in strips if boards get that long
  const most = Math.min(MAX_ROWS, cols > 0 ? Math.floor(MAX_CELLS / cols) - ROW_SLACK : 0)
  const rows = Math.max(0, Math.min(most, asked))
  const floored = asked <= most && rows > 8
  hideRiders(w)
  if (cols !== w.cols) {
    const kept = heapFills(w)
    w.cols = cols
    w.rows = rows
    w.capRows = spareRows(rows)
    w.kind = new Uint8Array(cols * w.capRows)
    w.shade = new Uint8Array(cols * w.capRows)
    w.tilesX = Math.ceil(cols / TILE)
    w.tilesY = Math.ceil(w.capRows / TILE)
    w.tileGrains = new Uint16Array(w.tilesX * w.tilesY)
    w.tileDirty = new Uint8Array(w.tilesX * w.tilesY)
    w.floorLimit = new Uint8Array(cols).fill(FLOOR_CAP_MAX)
    w.floorCeil = new Int32Array(cols)
    wipe(w)
    w.kept = kept
    if (floored && cols > 0) {
      w.floor = makeLedge(FLOOR_ID, 'floor', false, 0, cols, rows - 1, (rows - 1) * CELL)
      updateFloorCap(w)
    }
    return 'reset'
  }
  if (cols === 0) return 'same'
  let result: 'same' | 'grown' = 'same'
  // A page that got shorter: the floor comes up with its heap before the rows under it go.
  if (floored && w.floor?.solid && w.floor.row > rows - 1) {
    w.floor.top = (rows - 1) * CELL
    moveNow(w, w.floor, rows - 1)
  }
  if (rows > w.capRows || spareRows(rows) < w.capRows - 2 * ROW_SLACK) {
    const capRows = spareRows(rows)
    if (w.floor && w.floor.row >= capRows) dropLedge(w, w.floor, true)
    // The cards on the rows that go: each heap is taken off and how full it was is kept, and the
    // next syncCards lays it on its card again, wherever that card is by then.
    let fills: Map<string, number> | undefined
    for (const l of [...w.ledges.values()]) {
      // A heap in flight is in its box: the rows that go take nothing of it.
      if (l.row < capRows || l.box) continue
      if (l.solid) {
        fills ??= heapFills(w)
        w.kept.set(l.id, fills.get(l.id) ?? 0)
        liftBox(w, l)
      }
      w.ledges.delete(l.id)
    }
    w.riders = w.riders.filter(l => w.ledges.has(l.id))
    w.arriving = w.arriving.filter(l => w.ledges.has(l.id))
    const kind = new Uint8Array(cols * capRows)
    const shade = new Uint8Array(cols * capRows)
    const keep = Math.min(kind.length, w.kind.length)
    kind.set(w.kind.subarray(0, keep))
    shade.set(w.shade.subarray(0, keep))
    const tilesY = Math.ceil(capRows / TILE)
    const tileGrains = new Uint16Array(w.tilesX * tilesY)
    w.kind = kind
    w.shade = shade
    w.capRows = capRows
    w.tilesY = tilesY
    w.tileGrains = tileGrains
    w.tileDirty = new Uint8Array(w.tilesX * tilesY)
    w.dirtyLen = 0
    // Nothing on the rows that went is still falling or melting.
    w.nextLen = within(w.next, w.nextLen, kind.length)
    w.fadingLen = within(w.fading, w.fadingLen, kind.length)
    w.grains = 0
    for (let i = 0; i < kind.length; i++) {
      if (((kind[i] as number) & KIND) < GRAIN) continue
      w.grains++
      const y = (i / cols) | 0
      const t = (y >> TILE_SHIFT) * w.tilesX + ((i - y * cols) >> TILE_SHIFT)
      tileGrains[t] = (tileGrains[t] as number) + 1
    }
    recountFloor(w)
    result = 'grown'
  }
  w.rows = rows
  const floor = w.floor
  if (!floored) {
    if (floor) dropLedge(w, floor, true)
    w.floor = null
    delete w.snowDepthCm
  } else if (!floor?.solid) {
    w.floor = makeLedge(FLOOR_ID, 'floor', false, 0, cols, rows - 1, (rows - 1) * CELL)
    updateFloorCap(w)
    stampLedge(w, w.floor)
  } else if (floor.row !== rows - 1) {
    floor.top = (rows - 1) * CELL
    moveNow(w, floor, rows - 1)
  }
  // Cards under the old floor may have ledges below the new one, and the other way round: the next sync sorts them.
  restampAll(w)
  showRiders(w)
  indexLedges(w)
  return result
}

/** How far a cell shows in the drawing (paintTile): along the ledge, above it, below it. */
const REACH_X = 5
const REACH_UP = 2
const REACH_DOWN = 3

function markDirty(w: SnowWorld, x: number, y: number): void {
  markRect(w, x, y, x, y)
}

/** A dirty tile that is drawn in the next frame whatever the frame's share of tiles. */
const URGENT = 2

function markTile(w: SnowWorld, t: number, urgent = false): void {
  if (w.tileDirty[t]) {
    if (urgent) w.tileDirty[t] = URGENT
    return
  }
  w.tileDirty[t] = urgent ? URGENT : 1
  if (w.dirtyLen === w.dirty.length) {
    const more = new Int32Array(w.dirty.length * 2)
    more.set(w.dirty)
    w.dirty = more
  }
  w.dirty[w.dirtyLen++] = t
}

function markRect(w: SnowWorld, x0: number, y0: number, x1: number, y1: number, urgent = false): void {
  const tx0 = Math.max(0, (x0 - REACH_X) >> TILE_SHIFT)
  const tx1 = Math.min(w.tilesX - 1, (x1 + REACH_X) >> TILE_SHIFT)
  const ty0 = Math.max(0, (y0 - REACH_UP) >> TILE_SHIFT)
  const ty1 = Math.min(w.tilesY - 1, (y1 + REACH_DOWN) >> TILE_SHIFT)
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) markTile(w, ty * w.tilesX + tx, urgent)
}

/**
 * Every tile that holds snow or touches one that does (a heap's soft edge and its shadow reach
 * into the next tile): for a layer drawn from nothing.
 */
export function markAllDirty(w: SnowWorld, start = 0, end = w.tilesY): void {
  const { tilesX, tilesY, tileGrains } = w
  for (let ty = Math.max(0, start - 1); ty < Math.min(tilesY, end + 1); ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      if (!tileGrains[ty * tilesX + tx]) continue
      for (let y = Math.max(start, ty - 1); y <= Math.min(end - 1, ty + 1); y++) {
        for (let x = Math.max(0, tx - 1); x <= Math.min(tilesX - 1, tx + 1); x++) markTile(w, y * tilesX + x)
      }
    }
  }
}

/**
 * The tiles that changed since the last call, handed to `paint` one by one: at most `most` of
 * them, the oldest first, and the rest wait for the next call, so one frame never pays for a whole
 * board that changed at once. `spent` says the frame's time for tiles is up (asked after each tile,
 * so one is always drawn): the rest wait then too. The tiles of a heap in flight do not wait: drawn
 * in two frames, the heap would be in two places.
 */
export function drainDirty(
  w: SnowWorld,
  paint: (tile: number) => void,
  most = Number.POSITIVE_INFINITY,
  spent?: () => boolean,
): number {
  const { dirty, tileDirty } = w
  let painted = 0
  let kept = 0
  let room = true
  for (let i = 0; i < w.dirtyLen; i++) {
    const t = dirty[i] as number
    if (room && (painted >= most || (painted > 0 && spent?.()))) room = false
    if (room || tileDirty[t] === URGENT) {
      tileDirty[t] = 0
      paint(t)
      painted++
    } else dirty[kept++] = t
  }
  w.dirtyLen = kept
  return painted
}

function queue(w: SnowWorld, i: number): void {
  const k = w.kind[i]
  if (k !== GRAIN && k !== DRIFTER && k !== BRUSHED) return
  w.kind[i] = k | QUEUED
  if (w.nextLen === w.next.length) {
    const more = new Int32Array(w.next.length * 2)
    more.set(w.next)
    w.next = more
  }
  w.next[w.nextLen++] = i
}

/** The grains that a cell just left free may now move into it: the three above and the two beside. */
function wakeAround(w: SnowWorld, i: number, x: number): void {
  const cols = w.cols
  const up = i - cols
  if (up >= 0) {
    queue(w, up)
    if (x > 0) queue(w, up - 1)
    if (x < cols - 1) queue(w, up + 1)
  }
  if (x > 0) queue(w, i - 1)
  if (x < cols - 1) queue(w, i + 1)
}

function putSnow(w: SnowWorld, i: number, x: number, y: number, shade: number): void {
  w.kind[i] = GRAIN
  w.shade[i] = shade
  w.grains++
  if (y < w.floorRow && y >= w.floorTop && y >= (w.floorCeil[x] as number)) w.floorGrains++
  const t = (y >> TILE_SHIFT) * w.tilesX + (x >> TILE_SHIFT)
  w.tileGrains[t] = (w.tileGrains[t] as number) + 1
}

function takeSnow(w: SnowWorld, i: number, x: number, y: number): void {
  w.kind[i] = EMPTY
  w.grains--
  if (y < w.floorRow && y >= w.floorTop && y >= (w.floorCeil[x] as number)) w.floorGrains--
  const t = (y >> TILE_SHIFT) * w.tilesX + (x >> TILE_SHIFT)
  w.tileGrains[t] = (w.tileGrains[t] as number) - 1
}

/** A grain in a free cell, about to fall. False when the cell is taken or the cap is reached. */
export function placeGrain(w: SnowWorld, x: number, y: number, shade = 128): boolean {
  if (x < 0 || x >= w.cols || y < 0 || y >= w.capRows || w.grains >= w.maxGrains + w.floorExtra) return false
  const i = y * w.cols + x
  if (w.kind[i] !== EMPTY) return false
  putSnow(w, i, x, y, shade)
  queue(w, i)
  markDirty(w, x, y)
  return true
}

export function removeGrain(w: SnowWorld, x: number, y: number): boolean {
  if (x < 0 || x >= w.cols || y < 0 || y >= w.capRows) return false
  const i = y * w.cols + x
  if (((w.kind[i] as number) & KIND) < GRAIN) return false
  takeSnow(w, i, x, y)
  wakeAround(w, i, x)
  markDirty(w, x, y)
  return true
}

/** What a cell holds: EMPTY, LEDGE or GRAIN (a melting grain is still a grain). */
export function cellAt(w: SnowWorld, x: number, y: number): number {
  if (x < 0 || x >= w.cols || y < 0 || y >= w.capRows) return EMPTY
  const k = (w.kind[y * w.cols + x] as number) & KIND
  return k > GRAIN ? GRAIN : k
}

/** How many grains stand on a ledge in column `x`. */
export function heapHeight(w: SnowWorld, ledge: Ledge, x: number): number {
  let h = 0
  let i = (ledge.row - 1) * w.cols + x
  while (i >= 0 && h < MAX_STACK && ((w.kind[i] as number) & KIND) >= GRAIN) {
    h++
    i -= w.cols
  }
  return h
}

/** Grains that may still move, ledges coming apart, grains melting, heaps riding: frames are still needed. */
export function grainsBusy(w: SnowWorld): boolean {
  return w.nextLen > 0 || w.fadingLen > 0 || w.crumbling.length > 0 || w.riders.length > 0 || w.arriving.length > 0
}

function moveGrain(w: SnowWorld, from: number, fx: number, fy: number, to: number, tx: number, ty: number): void {
  w.kind[to] = (w.kind[from] as number) & KIND
  w.shade[to] = w.shade[from] as number
  w.kind[from] = EMPTY
  const fRow = w.floorRow
  if (fRow > 0) {
    const fTop = w.floorTop
    if (fy >= fTop || ty >= fTop) {
      const wasIn = fy < fRow && fy >= fTop && fy >= (w.floorCeil[fx] as number)
      const nowIn = ty < fRow && ty >= fTop && ty >= (w.floorCeil[tx] as number)
      if (wasIn !== nowIn) w.floorGrains += nowIn ? 1 : -1
    }
  }
  if (fx >> TILE_SHIFT !== tx >> TILE_SHIFT || fy >> TILE_SHIFT !== ty >> TILE_SHIFT) {
    const a = (fy >> TILE_SHIFT) * w.tilesX + (fx >> TILE_SHIFT)
    const b = (ty >> TILE_SHIFT) * w.tilesX + (tx >> TILE_SHIFT)
    w.tileGrains[a] = (w.tileGrains[a] as number) - 1
    w.tileGrains[b] = (w.tileGrains[b] as number) + 1
  }
  queue(w, to)
  wakeAround(w, from, fx)
  markDirty(w, fx, fy)
  markDirty(w, tx, ty)
}

function tickGrains(w: SnowWorld, rand: () => number): void {
  const list = w.next
  const n = w.nextLen
  w.next = w.spare
  w.spare = list
  w.nextLen = 0
  const { kind, shade, cols } = w
  const size = kind.length
  const tick = w.tick
  const halfTick = tick >> 1
  const forward = (tick & 1) === 0
  for (let j = 0; j < n; j++) {
    const i = list[forward ? j : n - 1 - j] as number
    const queued = kind[i] as number
    if (queued !== GRAIN_Q && queued !== (DRIFTER | QUEUED) && queued !== BRUSHED_Q) continue
    const k = queued & KIND
    kind[i] = k
    const y = (i / cols) | 0
    const x = i - y * cols
    const below = i + cols
    if (below >= size) {
      // No floor under a page longer than the grid: the grain leaves it.
      takeSnow(w, i, x, y)
      wakeAround(w, i, x)
      markDirty(w, x, y)
      continue
    }
    if (kind[below] === EMPTY) {
      const r = rand()
      let drift = DRIFT
      let side = r < DRIFT / 2 ? -1 : 1
      if (k === BRUSHED) {
        const s = shade[i] as number
        const xq = x >> 2
        const sway =
          (SWAY_A[(((y * (2 + (s >> 6))) >> 1) + xq + halfTick + s * 37) & SWAY_MASK] as number) +
          (SWAY_B[(((y * (5 + ((s >> 4) & 3))) >> 1) - xq - tick + s * 71) & SWAY_MASK] as number)
        drift = sway < 0 ? -sway : sway
        side = sway < 0 ? -1 : 1
      }
      if (r < drift) {
        const sx = x + side
        if (sx >= 0 && sx < cols && kind[below + side] === EMPTY) {
          moveGrain(w, i, x, y, below + side, sx, y + 1)
          continue
        }
      } else if (r > 1 - FAST && below + cols < size && kind[below + cols] === EMPTY) {
        moveGrain(w, i, x, y, below + cols, x, y + 2)
        continue
      }
      moveGrain(w, i, x, y, below, x, y + 1)
      continue
    }
    if (k === DRIFTER) {
      // What it came down on: a ledge, bare or under a heap? Then it falls past, or it settles here for good.
      let on = below
      for (let n = 0; n < MAX_STACK && on < size && ((kind[on] as number) & KIND) >= GRAIN; n++) on += cols
      if (on < size && kind[on] === LEDGE) {
        const under = on + cols
        if (on < (w.rows - 1) * cols && under < size && kind[under] === EMPTY && rand() < PASS) {
          moveGrain(w, i, x, y, under, x, (under / cols) | 0)
          continue
        }
        // From powder in the air to a grain of the heap: it is drawn another way now.
        kind[i] = GRAIN
        markDirty(w, x, y)
      }
    }
    const left = x > 0 && kind[below - 1] === EMPTY && kind[i - 1] === EMPTY
    const right = x < cols - 1 && kind[below + 1] === EMPTY && kind[i + 1] === EMPTY
    if (!left && !right) {
      if (k === BRUSHED) kind[i] = GRAIN
      continue
    }
    const r = rand()
    // Snow holds together over a step of one grain, never over a drop.
    const drop =
      (left && below - 1 + cols < size && kind[below - 1 + cols] === EMPTY) ||
      (right && below + 1 + cols < size && kind[below + 1 + cols] === EMPTY)
    if (!drop && r < STICK) {
      if (k === BRUSHED) kind[i] = GRAIN
      continue
    }
    if (left && (!right || r < STICK + (1 - STICK) / 2)) moveGrain(w, i, x, y, below - 1, x - 1, y + 1)
    else moveGrain(w, i, x, y, below + 1, x + 1, y + 1)
  }
}

function startFade(w: SnowWorld, i: number, x: number, y: number): void {
  const k = (w.kind[i] as number) & KIND
  if (k !== GRAIN && k !== BRUSHED) return
  w.kind[i] = FADE_FIRST
  if (w.fadingLen === w.fading.length) {
    const more = new Int32Array(w.fading.length * 2)
    more.set(w.fading)
    w.fading = more
  }
  w.fading[w.fadingLen++] = i
  markDirty(w, x, y)
}

function advanceFades(w: SnowWorld): void {
  const { kind, cols, fading } = w
  let kept = 0
  for (let j = 0; j < w.fadingLen; j++) {
    const i = fading[j] as number
    const k = kind[i] as number
    if (k < FADE_FIRST || k > FADE_LAST) continue
    const y = (i / cols) | 0
    const x = i - y * cols
    if (k === FADE_LAST) {
      takeSnow(w, i, x, y)
      wakeAround(w, i, x)
    } else {
      kind[i] = k + 1
      fading[kept++] = i
    }
    markDirty(w, x, y)
  }
  w.fadingLen = kept
}

// ------------------------------------------------------------------ ledges

const unit = (h: number): number => h / 0x100000000

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mix(a: number, b: number): number {
  let h = (a ^ Math.imul(b + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  return (h ^ (h >>> 16)) >>> 0
}

function relax(heights: Uint8Array): void {
  // No step higher than one cell between neighbours: a slope a grain can lie on.
  for (let i = 1; i < heights.length; i++) {
    const before = heights[i - 1] as number
    if ((heights[i] as number) > before + 1) heights[i] = before + 1
  }
  for (let i = heights.length - 2; i >= 0; i--) {
    const after = heights[i + 1] as number
    if ((heights[i] as number) > after + 1) heights[i] = after + 1
  }
}

export function floorCapPeak(ageSeconds: number): number {
  if (ageSeconds <= 0) return HEAP_CAP.floor
  const t = Math.min(1, ageSeconds / FLOOR_GROW_SEC)
  const ease = 1 - (1 - t) * (1 - t)
  return Math.round(HEAP_CAP.floor + (FLOOR_CAP_MAX - HEAP_CAP.floor) * ease)
}

function fillFloorCap(cap: Uint8Array, peak: number, salt: number, limit?: Uint8Array): number {
  const width = cap.length
  if (width === 0) return 1
  const p1 = unit(mix(salt, 11)) * Math.PI * 2
  const p2 = unit(mix(salt, 12)) * Math.PI * 2
  const p3 = unit(mix(salt, 13)) * Math.PI * 2
  const w1 = Math.max(0.65, width / 220)
  const w2 = Math.max(1.3, width / 115)
  const w3 = Math.max(2.6, width / 48)
  const hasLimit = limit !== undefined && limit.length === width
  for (let i = 0; i < width; i++) {
    const t = (i + 0.5) / width
    const broad = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * w1 + p1)
    const mid = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * w2 + p2)
    const ripple = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * w3 + p3)
    const wave = 0.18 + 0.82 * (0.58 * broad + 0.3 * mid + 0.12 * ripple) ** 1.35
    let h = Math.max(2, Math.round(peak * wave))
    if (hasLimit && h > (limit[i] as number)) h = limit[i] as number
    cap[i] = h
  }
  relax(cap)
  let capMax = 1
  for (let i = 0; i < width; i++) capMax = Math.max(capMax, cap[i] as number)
  return capMax
}

function updateFloorCap(w: SnowWorld): void {
  if (!w.floor) return
  if (w.floorPeak <= HEAP_CAP.floor && w.floorSaltShift === 0) {
    const base = heapCap(w.floor.x1 - w.floor.x0, 'floor', w.floor.salt, false)
    if (w.floorLimit.length === base.length) {
      for (let i = 0; i < base.length; i++) {
        const lim = w.floorLimit[i] as number
        if ((base[i] as number) > lim) base[i] = lim
      }
      relax(base)
    }
    w.floor.cap.set(base)
    let capMax = 1
    for (let i = 0; i < base.length; i++) capMax = Math.max(capMax, base[i] as number)
    w.floor.capMax = capMax
    return
  }
  w.floor.capMax = fillFloorCap(w.floor.cap, w.floorPeak, mix(w.floor.salt, w.floorSaltShift + 1), w.floorLimit)
}

let limitScratch = new Uint8Array(0)

function updateFloorLimit(w: SnowWorld, rects: readonly CardRect[]): boolean {
  const floor = w.floor
  if (!floor || w.cols === 0) return false
  const cols = w.cols
  if (w.floorLimit.length !== cols) w.floorLimit = new Uint8Array(cols).fill(FLOOR_CAP_MAX)
  if (limitScratch.length < cols) limitScratch = new Uint8Array(cols)
  limitScratch.fill(FLOOR_CAP_MAX, 0, cols)
  const floorRow = floor.row
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]
    if (!r || r.height === undefined || r.height <= 0) continue
    const bottomRow = Math.ceil((r.top + r.height) / CELL)
    const room = Math.max(2, Math.min(FLOOR_CAP_MAX, floorRow - bottomRow - FLOOR_CARD_GAP))
    if (room >= FLOOR_CAP_MAX) continue
    const x0 = Math.max(0, Math.floor(r.left / CELL) - 4)
    const x1 = Math.min(cols, Math.ceil((r.left + r.width) / CELL) + 4)
    for (let x = x0; x < x1; x++) {
      if (room < (limitScratch[x] as number)) limitScratch[x] = room
    }
  }
  const lim = w.floorLimit
  let changed = false
  for (let x = 0; x < cols; x++) {
    const next = limitScratch[x] as number
    if ((lim[x] as number) !== next) {
      lim[x] = next
      changed = true
    }
  }
  return changed
}

/**
 * The shape a card's heap may grow to: one or two low mounds of its own (by the card's id), down
 * to a single cell at each end, so what lands on a full end rolls off the edge.
 */
export function heapCap(width: number, col: LedgeCol, salt: number, low = false): Uint8Array {
  const top = low && col !== 'floor' ? Math.min(LOW_CAP, HEAP_CAP[col]) : HEAP_CAP[col]
  const cap = new Uint8Array(Math.max(0, width))
  const p1 = unit(mix(salt, 1)) * Math.PI * 2
  const p2 = unit(mix(salt, 2)) * Math.PI * 2
  // A mound every 120 cells or so, whatever the width, with a ripple on it.
  const waves = Math.max(0.8, width / 120)
  for (let i = 0; i < width; i++) {
    const t = (i + 0.5) / width
    const mound = 0.5 + 0.5 * Math.sin(t * Math.PI * 2 * waves + p1)
    const ripple = 0.5 + 0.5 * Math.sin(t * Math.PI * 5.4 * waves + p2)
    const wave = 0.18 + 0.82 * (0.72 * mound + 0.28 * ripple) ** 1.25
    const edge = col === 'floor' ? top : Math.min(i + 1, width - i)
    const high = top * wave
    cap[i] = col === 'floor' ? Math.max(2, Math.round(high)) : high < BARE_BELOW ? 0 : Math.min(edge, Math.round(high))
  }
  relax(cap)
  return cap
}

function makeLedge(id: string, col: LedgeCol, low: boolean, x0: number, x1: number, row: number, top: number): Ledge {
  const salt = hashString(id)
  const cap = heapCap(x1 - x0, col, salt, low)
  let capMax = 1
  for (let i = 0; i < cap.length; i++) capMax = Math.max(capMax, cap[i] as number)
  return {
    id,
    col,
    low,
    x0,
    x1,
    row,
    top,
    cap,
    capMax,
    salt,
    solid: false,
    box: null,
    shown: -1,
    wait: 0,
    rideFrom: 0,
    rideT: 0,
  }
}

function stampLedge(w: SnowWorld, l: Ledge): void {
  const base = l.row * w.cols
  for (let x = l.x0; x < l.x1; x++) {
    const i = base + x
    if (((w.kind[i] as number) & KIND) >= GRAIN) takeSnow(w, i, x, l.row)
    w.kind[i] = LEDGE
  }
  l.solid = true
  l.wait = 0
  if (l === w.floor) recountFloor(w)
  else if (w.floorRow > 0 && l.row < w.floorRow && l.row >= w.floorTop) syncFloorCols(w, l.x0, l.x1)
  markRect(w, l.x0, l.row, l.x1, l.row)
}

interface Box {
  height: number
  /** Rows actually holding grains above the ledge, excluding the empty lift margin. */
  depth: number
  kind: Uint8Array
  shade: Uint8Array
}

const boxTop = (l: Ledge): number => Math.max(0, l.row - l.capMax - BOX_HEADROOM)

/**
 * Takes a ledge at rest and the heap that stands on it out of the grid: every column of the ledge,
 * whatever its cell holds by now. What falls past stays where it is.
 */
function liftBox(w: SnowWorld, l: Ledge, urgent = false): Box {
  const { kind, shade, cols } = w
  const top = boxTop(l)
  const width = l.x1 - l.x0
  const height = l.row - top + 1
  const box: Box = { height, depth: 0, kind: new Uint8Array(width * height), shade: new Uint8Array(width * height) }
  if (!l.solid) return box
  for (let x = l.x0; x < l.x1; x++) {
    const base = l.row * cols + x
    // Its own cell. Where another ledge at rest holds the same one, restampAll puts it back.
    if (kind[base] === LEDGE) kind[base] = EMPTY
    let y = l.row - 1
    for (; y >= top; y--) {
      const i = y * cols + x
      if (((kind[i] as number) & KIND) < GRAIN) break
      const b = (y - top) * width + (x - l.x0)
      box.kind[b] = GRAIN
      box.shade[b] = shade[i] as number
      takeSnow(w, i, x, y)
    }
    box.depth = Math.max(box.depth, l.row - y - 1)
    // What stood higher than the box comes down after it.
    if (y >= 0) queue(w, y * cols + x)
  }
  if (l !== w.floor && w.floorRow > 0 && l.row < w.floorRow && l.row >= w.floorTop) syncFloorCols(w, l.x0, l.x1)
  // Empty working cards often move together. No pixels travelled with them (#1072).
  if (box.depth) markRect(w, l.x0, l.row - box.depth, l.x1, l.row, urgent)
  return box
}

/**
 * Puts a lifted heap into the grid over `l.row`, in the cells that are free: nothing that lies
 * there is lost to it. `loose`: the card is gone, the heap is let go as it is.
 */
function placeBox(w: SnowWorld, l: Ledge, box: Box, loose: boolean, urgent = false): void {
  if (!box.depth) return
  const { kind, cols } = w
  const width = l.x1 - l.x0
  const top = l.row - box.height + 1
  // From the bottom up, so each grain knows whether it stands on something.
  for (let by = box.height - 2; by >= box.height - 1 - box.depth; by--) {
    const y = top + by
    if (y < 0 || y >= w.capRows) continue
    for (let x = l.x0; x < l.x1; x++) {
      const b = by * width + (x - l.x0)
      if (box.kind[b] !== GRAIN) continue
      const i = y * cols + x
      if (kind[i] !== EMPTY) continue
      putSnow(w, i, x, y, box.shade[b] as number)
      if (loose) kind[i] = DRIFTER
      if (loose || i + cols >= kind.length || kind[i + cols] === EMPTY) queue(w, i)
    }
  }
  markRect(w, l.x0, Math.max(0, l.row - box.depth), l.x1, l.row, urgent)
}

/** A ledge at rest starts its flight: its heap goes into its box, its cells out of the grid. */
function pickUp(w: SnowWorld, l: Ledge, urgent = false): void {
  if (!l.solid) return
  l.box = liftBox(w, l, urgent)
  l.solid = false
  if (l === w.floor) {
    w.floorRow = -1
    w.floorTop = 0
    w.floorGrains = 0
  }
}

/** The flight is over: the ledge is solid where its card rests, and its heap stands on it again. */
function land(w: SnowWorld, l: Ledge, urgent = false): void {
  const box = l.box
  l.box = null
  l.rideFrom = 0
  l.row = rowOf(w, l.top)
  stampLedge(w, l)
  if (box) placeBox(w, l, box, false, urgent)
}

/** The picture of a heap in flight, at `l.row`: in free cells only, so it hides nothing and breaks nothing. */
function showBox(w: SnowWorld, l: Ledge): void {
  const box = l.box
  if (!box?.depth || l.shown >= 0) return
  const { kind, cols } = w
  const width = l.x1 - l.x0
  const top = l.row - box.height + 1
  for (let by = box.height - 1 - box.depth; by < box.height; by++) {
    const y = top + by
    if (y < 0 || y >= w.capRows) continue
    // The last row is the ledge's: snow lies over the card's edge where a grain stands on it.
    const from: number = by === box.height - 1 ? by - 1 : by
    if (from < 0) continue
    for (let x = l.x0; x < l.x1; x++) {
      const b = from * width + (x - l.x0)
      if (box.kind[b] !== GRAIN) continue
      const i = y * cols + x
      if (kind[i] !== EMPTY) continue
      putSnow(w, i, x, y, box.shade[b] as number)
      kind[i] = CARRIED
    }
  }
  l.shown = l.row
  markRect(w, l.x0, Math.max(0, l.row - box.depth), l.x1, l.row, true)
}

/** Takes the picture of a heap in flight off the grid. A grain that came to rest on it falls on. */
function hideBox(w: SnowWorld, l: Ledge): void {
  const box = l.box
  if (!box || l.shown < 0) return
  const { kind, cols } = w
  const top = l.shown - box.depth
  for (let y = Math.max(0, top); y <= l.shown && y < w.capRows; y++) {
    for (let x = l.x0; x < l.x1; x++) {
      const i = y * cols + x
      if (kind[i] !== CARRIED) continue
      takeSnow(w, i, x, y)
      if (y > 0) queue(w, i - cols)
    }
  }
  markRect(w, l.x0, Math.max(0, top), l.x1, l.shown, true)
  l.shown = -1
}

function hideRiders(w: SnowWorld): void {
  for (const l of w.riders) hideBox(w, l)
}

function showRiders(w: SnowWorld): void {
  for (const l of w.riders) showBox(w, l)
}

/**
 * Every ledge at rest has all of its cells, whatever was lifted, moved or taken apart around it:
 * the cells are the card's, and this is where that is made true again.
 */
function restampAll(w: SnowWorld): void {
  const { kind, cols } = w
  const stamp = (l: Ledge): void => {
    if (!l.solid || l.row < 0 || l.row >= w.capRows) return
    const base = l.row * cols
    let changed = false
    for (let x = l.x0; x < l.x1; x++) {
      const i = base + x
      if (kind[i] === LEDGE) continue
      if (((kind[i] as number) & KIND) >= GRAIN) takeSnow(w, i, x, l.row)
      kind[i] = LEDGE
      changed = true
    }
    if (changed) {
      if (l !== w.floor && w.floorRow > 0 && l.row < w.floorRow && l.row >= w.floorTop) syncFloorCols(w, l.x0, l.x1)
      markRect(w, l.x0, l.row, l.x1, l.row)
    }
  }
  for (const l of w.ledges.values()) stamp(l)
  if (w.floor) stamp(w.floor)
}

/** A ledge at rest moved to another row with its heap, at once. */
function moveNow(w: SnowWorld, l: Ledge, to: number): void {
  const box = liftBox(w, l)
  l.row = to
  stampLedge(w, l)
  placeBox(w, l, box, false)
}

/** A ledge whose card is gone: its heap goes with it at once (`now`), or it comes apart and the heap pours. */
function dropLedge(w: SnowWorld, l: Ledge, now: boolean): void {
  if (l.box) {
    // In flight: what it carries falls from where it is drawn.
    if (!now) placeBox(w, l, l.box, true)
    l.box = null
    return
  }
  if (!l.solid) return
  if (now) {
    liftBox(w, l)
    l.solid = false
    if (l === w.floor) {
      w.floorRow = -1
      w.floorTop = 0
      w.floorGrains = 0
    }
    return
  }
  const cells = new Int32Array(l.x1 - l.x0)
  for (let x = l.x0; x < l.x1; x++) cells[x - l.x0] = l.row * w.cols + x
  w.crumbling.push({ cells, left: cells.length })
  l.solid = false
  if (l === w.floor) {
    w.floorRow = -1
    w.floorTop = 0
    w.floorGrains = 0
  }
}

function crumble(w: SnowWorld, rand: () => number): void {
  const { kind, cols } = w
  let kept = 0
  for (const c of w.crumbling) {
    const take = Math.max(2, Math.ceil(c.left * CRUMBLE_RATE))
    for (let n = 0; n < take && c.left > 0; n++) {
      const j = (rand() * c.left) | 0
      const i = c.cells[j] as number
      c.cells[j] = c.cells[--c.left] as number
      if (kind[i] !== LEDGE) continue
      const y = (i / cols) | 0
      const x = i - y * cols
      // A card that came to rest here since holds this cell now, and what stands on it.
      if (ledgeAt(w, x, y)) continue
      kind[i] = EMPTY
      if (w.floorRow > 0 && y < w.floorRow && y >= w.floorTop) syncFloorCols(w, x, x + 1)
      // What stood on it is let go.
      let stack = 0
      for (let up = i - cols; up >= 0 && stack < MAX_STACK && ((kind[up] as number) & KIND) >= GRAIN; up -= cols) {
        const uk = (kind[up] as number) & KIND
        if (uk === GRAIN || uk === BRUSHED) kind[up] = DRIFTER | ((kind[up] as number) & QUEUED)
        stack++
      }
      wakeAround(w, i, x)
      markRect(w, x, y - stack, x, y)
    }
    if (c.left > 0) w.crumbling[kept++] = c
  }
  w.crumbling.length = kept
}

function indexLedges(w: SnowWorld): void {
  w.byRow.clear()
  const add = (l: Ledge): void => {
    if (!l.solid) return
    const at = w.byRow.get(l.row)
    if (at) at.push(l)
    else w.byRow.set(l.row, [l])
  }
  for (const l of w.ledges.values()) add(l)
  if (w.floor) add(w.floor)
}

function ledgeAt(w: SnowWorld, x: number, row: number): Ledge | undefined {
  const at = w.byRow.get(row)
  if (!at) return undefined
  for (const l of at) if (x >= l.x0 && x < l.x1) return l
  return undefined
}

function capSum(l: Ledge): number {
  let sum = 0
  for (let i = 0; i < l.cap.length; i++) sum += l.cap[i] as number
  return sum
}

/** How full each heap is, 0..1 of what its shape holds. */
export function heapFills(w: SnowWorld): Map<string, number> {
  const fills = new Map<string, number>()
  const measure = (l: Ledge): void => {
    if (l.box) {
      let n = 0
      for (let b = 0; b < l.box.kind.length; b++) if (l.box.kind[b] === GRAIN) n++
      fills.set(l.id, Math.min(1, n / Math.max(1, capSum(l))))
      return
    }
    if (!l.solid) return
    let n = 0
    for (let y = boxTop(l); y < l.row; y++) {
      for (let x = l.x0; x < l.x1; x++) if (((w.kind[y * w.cols + x] as number) & KIND) >= GRAIN) n++
    }
    fills.set(l.id, Math.min(1, n / Math.max(1, capSum(l))))
  }
  for (const l of w.ledges.values()) measure(l)
  if (w.floor) measure(w.floor)
  return fills
}

function fillHeights(l: Ledge, fill: number, heights: Uint8Array, jitter?: Float32Array): Uint8Array {
  const width = l.x1 - l.x0
  if (fill <= 0) {
    heights.fill(0)
    return heights
  }
  for (let i = 0; i < width; i++) {
    const cap = l.cap[i] as number
    // A heap that is not full lies in drifts on its mounds: the dips between them go bare first.
    const drift = Math.max(0, cap - (1 - fill) * l.capMax)
    const j = jitter ? (jitter[i] as number) : 0.8 + 0.4 * unit(mix(l.salt, i + 7))
    const level = (0.6 * drift + 0.4 * cap * fill) * j
    heights[i] = level < BARE_BELOW ? 0 : Math.min(cap, Math.round(level))
  }
  relax(heights)
  return heights
}

/** How high a settled heap of `fill` stands in each column of a ledge: the same for the same card every time. */
function seedShape(l: Ledge, fill: number): Uint8Array {
  return fillHeights(l, fill, new Uint8Array(l.x1 - l.x0))
}

/**
 * The fill whose settled heap holds `share` of what the ledge's shape holds: a seeded heap is
 * lower than its fill says (bare dips, slopes), so a heap laid out anew by its measured share
 * would come back thinner every time.
 */
function fillFor(l: Ledge, share: number): number {
  const want = share * capSum(l)
  if (want < 1) return 0
  const width = l.x1 - l.x0
  const heights = new Uint8Array(width)
  const jitter = new Float32Array(width)
  for (let i = 0; i < width; i++) jitter[i] = 0.8 + 0.4 * unit(mix(l.salt, i + 7))
  const held = (fill: number): number => {
    fillHeights(l, fill, heights, jitter)
    let n = 0
    for (let i = 0; i < width; i++) n += heights[i] as number
    return n
  }
  if (held(1) <= want) return 1
  let lo = 0
  let hi = 1
  for (let step = 0; step < 12; step++) {
    const mid = (lo + hi) / 2
    if (held(mid) < want) lo = mid
    else hi = mid
  }
  return hi
}

/** A settled heap on a ledge, `fill` of its shape. */
function seedLedge(w: SnowWorld, l: Ledge, fill: number): void {
  if (!l.solid || fill <= 0) return
  const width = l.x1 - l.x0
  const heights = seedShape(l, fill)
  for (let i = 0; i < width; i++) {
    const x = l.x0 + i
    for (let h = 0; h < (heights[i] as number); h++) {
      const y = l.row - 1 - h
      if (y < 0 || w.grains >= w.maxGrains + w.floorExtra) break
      const at = y * w.cols + x
      if (w.kind[at] === EMPTY) putSnow(w, at, x, y, mix(l.salt, i * 31 + h) & 255)
    }
  }
  markRect(w, l.x0, Math.max(0, l.row - l.capMax - 1), l.x1, l.row)
}

/** Already fallen snow (#1260). Reconcile only a changed observation, never a layout pass
 * or the same forecast after the user cleared the floor. Keep the card heaps and their edits. */
export function setSnowWeather(w: SnowWorld, snowing: boolean, depthCm?: number): void {
  w.snowing = snowing
  if (!snowing) w.flakes.length = 0
  const floor = w.floor
  if (!floor?.solid || w.floorClearing || depthCm === undefined || depthCm === w.snowDepthCm) return
  w.snowDepthCm = depthCm
  // The first flakes can be falling before the model records any settled depth.
  if (snowing && !depthCm) return
  liftBox(w, floor)
  // Fit a deep snowpack to the existing drift profile and its per-card clearance.
  // At 60 cm and above use the tallest safe shape on the board.
  w.floorAge = FLOOR_GROW_SEC * Math.min(1, depthCm / 60)
  w.floorPeak = floorCapPeak(w.floorAge)
  updateFloorCap(w)
  stampLedge(w, floor)
  if (depthCm > 0) seedLedge(w, floor, 0.94)
}

interface Want {
  id: string
  col: CardCol
  low: boolean
  x0: number
  x1: number
  top: number
  lift: number
  slide: number
}

/**
 * The row of a ledge whose card is drawn at `px`. A card in flight may be drawn below the page's
 * end (it comes from rows that are gone): its heap waits clear of the floor's own.
 */
const rowOf = (w: SnowWorld, px: number): number => Math.max(2, Math.min(w.rows - FLOOR_CLEAR, Math.floor(px / CELL)))

/**
 * The cards as layout has them now. A card in the same column as before keeps its heap, which
 * rides with it (in step with its FLIP when it is in flight); one that changed column, or is
 * gone, lets its heap pour; one that arrives starts bare. `seed`: new cards start with a settled
 * heap (the first sync, and a layout laid out anew). Many cards changing at once is a new layout:
 * the heaps are put where the cards are, as full as they were. So are the heaps of many cards
 * pushed up or down at once (a lane above them grew): they do not ride.
 */
export function syncCards(w: SnowWorld, rects: readonly CardRect[], opts?: { seed?: boolean | undefined }): void {
  if (w.cols === 0 || w.rows < 8) return
  const wanted = new Map<string, Want>()
  for (const r of rects) {
    const x0 = Math.max(0, Math.ceil((r.left + CARD_EDGE_INSET) / CELL))
    const x1 = Math.min(w.cols, Math.floor((r.left + r.width - CARD_EDGE_INSET) / CELL))
    const row = Math.floor(r.top / CELL)
    if (x1 - x0 < MIN_LEDGE_COLS || row < 2 || row > w.rows - 3) continue
    wanted.set(r.id, {
      id: r.id,
      col: r.col ?? 'idle',
      low: r.height !== undefined && r.height < LOW_CARD_PX,
      x0,
      x1,
      top: r.top,
      lift: w.still ? 0 : (r.lift ?? 0),
      slide: w.still ? 0 : (r.slide ?? 0),
    })
  }

  // Many cards in flight at once is a layout that moved, not a card: their heaps are put where
  // the cards land and none rides. A heap in flight is drawn anew every frame, and a frame has
  // no time for a board of them (#1065).
  let flying = 0
  for (const want of wanted.values()) if (Math.abs(want.lift) > 0.75) flying++
  if (flying > MASS_LIMIT) for (const want of wanted.values()) want.lift = 0

  // Heaps in flight are held in their boxes: their pictures come off while the ledges change.
  hideRiders(w)
  const gone: Ledge[] = []
  const stays: { ledge: Ledge; want: Want }[] = []
  let moved = 0
  for (const l of w.ledges.values()) {
    const want = wanted.get(l.id)
    if (want && Math.abs(want.x0 - l.x0) <= 1 && Math.abs(want.x1 - l.x1) <= 1) stays.push({ ledge: l, want })
    else {
      gone.push(l)
      if (want) moved++
    }
  }

  const seedAll = opts?.seed === true || moved > MASS_LIMIT
  if (moved > MASS_LIMIT) {
    // A new layout: nothing pours, the heaps are where the cards are.
    const kept = heapFills(w)
    const floor = w.floor
    wipe(w)
    w.kept = kept
    if (floor) {
      w.floor = makeLedge(FLOOR_ID, 'floor', false, 0, w.cols, w.rows - 1, (w.rows - 1) * CELL)
      updateFloorCap(w)
    }
    stays.length = 0
    gone.length = 0
  }

  const instant = w.still || gone.length > MASS_LIMIT
  for (const l of gone) {
    dropLedge(w, l, instant)
    w.ledges.delete(l.id)
  }

  if (updateFloorLimit(w, rects)) updateFloorCap(w)

  // Every heap that moves is taken up before any is put down, so none lands on another in passing.
  const landing: Ledge[] = []
  for (const { ledge: l, want } of stays) {
    if (want.col !== l.col || want.low !== l.low) {
      l.col = want.col
      l.low = want.low
      l.cap = heapCap(l.x1 - l.x0, l.col, l.salt, l.low)
      l.capMax = Math.max(l.capMax, HEAP_CAP[l.col])
    }
    const lift = Math.abs(want.lift) > 0.75 ? want.lift : 0
    // A pixel from where its heap was put is the same place. Layout hands out whole pixels, and
    // a toolbar folding above the cards moves them by fractions of one, rounded up for one card
    // and down for the next: every frame of the fold would pick half the heaps up (#1065).
    if (l.solid && lift === 0 && Math.abs(want.top - l.top) <= 1) continue
    l.top = want.top
    if (!l.solid && !l.box) {
      // Not landed yet: it lands where its card is now.
      l.row = rowOf(w, want.top)
      continue
    }
    if (l.solid && (lift !== 0 || rowOf(w, want.top) !== l.row)) pickUp(w, l, lift !== 0)
    if (!l.box) continue
    l.rideFrom = lift
    l.rideT = 0
    if (lift === 0) landing.push(l)
    else l.row = rowOf(w, want.top + lift)
  }
  for (const l of landing) land(w, l, false)

  const fresh: Want[] = []
  for (const want of wanted.values()) if (!w.ledges.has(want.id)) fresh.push(want)
  const seeded = seedAll || w.still || fresh.length > MASS_LIMIT
  const made: Ledge[] = []
  for (const want of fresh) {
    const l = makeLedge(want.id, want.col, want.low, want.x0, want.x1, rowOf(w, want.top), want.top)
    w.ledges.set(l.id, l)
    // Its rows went from under it (resizeGrid) and it kept its column: the heap it had comes back with it.
    const was = seeded || Math.abs(want.slide) > 1 ? undefined : w.kept.get(want.id)
    if (was !== undefined) {
      stampLedge(w, l)
      seedLedge(w, l, fillFor(l, was))
      if (Math.abs(want.lift) > 0.75) {
        pickUp(w, l, true)
        l.rideFrom = want.lift
        l.row = rowOf(w, want.top + want.lift)
      }
      continue
    }
    if (!seeded && (Math.abs(want.lift) > 1 || Math.abs(want.slide) > 1)) l.wait = ARRIVE_SEC
    else stampLedge(w, l)
    made.push(l)
  }
  w.riders = [...w.ledges.values()].filter(l => l.box)
  w.arriving = [...w.ledges.values()].filter(l => !l.solid && !l.box)

  if (seeded) {
    if (w.floor && !w.floor.solid) {
      stampLedge(w, w.floor)
      made.push(w.floor)
    }
    if (w.floorExtra > 0) {
      const fg = w.floorGrains
      const cardGrains = Math.max(0, w.grains - fg)
      let cardAsked = 0
      const fills = made.map(l => {
        const was = w.kept.get(l.id)
        const fill =
          was !== undefined ? fillFor(l, was) : Math.min(1, SEED_FILL[l.col] * (0.82 + 0.3 * unit(mix(l.salt, 3))))
        if (l !== w.floor) cardAsked += capSum(l) * fill
        return fill
      })
      const cardRoom = Math.max(0, w.maxGrains * 0.8 - cardGrains)
      const cardScale = cardAsked > cardRoom ? cardRoom / cardAsked : 1
      for (let i = 0; i < made.length; i++) {
        const l = made[i] as Ledge
        const fill = fills[i] as number
        if (l === w.floor) {
          const floorRoom = Math.max(0, w.floorExtra - fg)
          const floorAsked = capSum(l) * fill
          const floorScale = floorAsked > floorRoom ? floorRoom / floorAsked : 1
          seedLedge(w, l, fill * floorScale)
        } else {
          seedLedge(w, l, fill * cardScale)
        }
      }
    } else {
      // Never more than the grains there may be: every heap a little lower instead.
      let asked = 0
      const fills = made.map(l => {
        const was = w.kept.get(l.id)
        const fill =
          was !== undefined ? fillFor(l, was) : Math.min(1, SEED_FILL[l.col] * (0.82 + 0.3 * unit(mix(l.salt, 3))))
        asked += capSum(l) * fill
        return fill
      })
      const room = Math.max(0, w.maxGrains * 0.8 - w.grains)
      const scale = asked > room ? room / asked : 1
      for (let i = 0; i < made.length; i++) seedLedge(w, made[i] as Ledge, (fills[i] as number) * scale)
    }
  }
  w.kept.clear()
  restampAll(w)
  showRiders(w)
  indexLedges(w)
}

const riderDirty = new Uint8Array(64)

function ridersOverlapX(a: Ledge, b: Ledge): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1
}

function stepLedges(w: SnowWorld, dt: number): void {
  if (w.arriving.length) {
    let kept = 0
    for (const l of w.arriving) {
      l.wait -= dt
      if (l.wait > 0) w.arriving[kept++] = l
      else if (w.ledges.get(l.id) === l) stampLedge(w, l)
    }
    if (kept !== w.arriving.length) {
      w.arriving.length = kept
      indexLedges(w)
    }
  }
  if (!w.riders.length) return
  // The card's own spring, critically damped: where it is drawn now, without asking the page.
  const omega = (2 * Math.PI) / RIDE_RESPONSE
  const next: number[] = []
  let changed = false
  let kept = 0
  for (const l of w.riders) {
    if (w.ledges.get(l.id) !== l || !l.box) {
      changed = true
      continue
    }
    l.rideT += dt
    const offset = l.rideFrom * (1 + omega * l.rideT) * Math.exp(-omega * l.rideT)
    // -1: the flight is over, it lands.
    const to = Math.abs(offset) < 0.75 ? -1 : rowOf(w, l.top + offset)
    if (to !== l.row) changed = true
    next[kept] = to
    w.riders[kept++] = l
  }
  w.riders.length = kept
  if (!changed) return
  const n = w.riders.length
  const dirty = n <= riderDirty.length ? riderDirty : new Uint8Array(n)
  dirty.fill(0, 0, n)
  for (let j = 0; j < n; j++) {
    const l = w.riders[j] as Ledge
    if ((next[j] as number) !== l.row) dirty[j] = 1
  }
  // Propagate to any stationary rider whose carried box overlaps a moving or landing rider.
  let expanded = true
  while (expanded) {
    expanded = false
    for (let j = 0; j < n; j++) {
      if (dirty[j]) continue
      const b = w.riders[j] as Ledge
      const bd = b.box?.depth ?? 0
      const bTop = b.row - bd
      const bBot = b.row
      for (let k = 0; k < n; k++) {
        if (!dirty[k]) continue
        const a = w.riders[k] as Ledge
        if (!ridersOverlapX(a, b)) continue
        const ad = a.box?.depth ?? 0
        const oldTop = (a.shown >= 0 ? a.shown : a.row) - ad
        const oldBot = a.shown >= 0 ? a.shown : a.row
        const toA = next[k] as number
        const newBot = toA < 0 ? rowOf(w, a.top) : toA
        const newTop = newBot - ad
        if ((bTop <= oldBot && bBot >= oldTop) || (bTop <= newBot && bBot >= newTop)) {
          dirty[j] = 1
          expanded = true
          break
        }
      }
    }
  }
  // Only hide and repaint riders that moved, landed, or overlap one that did.
  let landed = false
  for (let j = 0; j < n; j++) {
    if (dirty[j]) hideBox(w, w.riders[j] as Ledge)
  }
  kept = 0
  for (let j = 0; j < n; j++) {
    const l = w.riders[j] as Ledge
    const to = next[j] as number
    if (to < 0) {
      land(w, l, true)
      landed = true
    } else {
      l.row = to
      w.riders[kept++] = l
    }
  }
  w.riders.length = kept
  if (landed) restampAll(w)
  showRiders(w)
  if (landed) indexLedges(w)
}

/** Heaps wear down to their shape, a working card's melts away, fine snow settles: a few grains at a time. */
function settle(w: SnowWorld, rand: () => number): void {
  const fg = w.floorExtra > 0 ? w.floorGrains : 0
  const cardDustRoom = w.grains - fg < w.maxGrains * 0.9
  for (const l of w.ledges.values()) {
    if (!l.solid) continue
    settleLedge(w, l, rand, false)
    if (w.snowing && l.col !== 'work' && cardDustRoom) dust(w, l, rand)
  }
  // Near the cap the floor gives way first: its grains are the ones nobody is looking at.
  const floorPressed =
    w.floorExtra > 0
      ? fg > w.floorExtra * 0.9 || w.grains > (w.maxGrains + w.floorExtra) * 0.95
      : w.grains > w.maxGrains * 0.9
  if (w.floor?.solid) {
    settleLedge(w, w.floor, rand, floorPressed)
    if (
      w.snowing &&
      !w.floorClearing &&
      !floorPressed &&
      w.width > 0 &&
      w.height > 0 &&
      w.tick % FLOOR_DUST_TICKS === 0
    ) {
      dustFloor(w, w.floor, rand)
    }
  }
}

function settleLedge(w: SnowWorld, l: Ledge, rand: () => number, pressed: boolean): void {
  const { kind, cols } = w
  const width = l.x1 - l.x0
  const probes = Math.max(1, width >> 4) * (pressed ? 6 : 1)
  for (let p = 0; p < probes; p++) {
    const x = l.x0 + ((rand() * width) | 0)
    let h = 0
    let i = (l.row - 1) * cols + x
    while (i >= 0 && h < MAX_STACK && ((kind[i] as number) & KIND) >= GRAIN) {
      h++
      i -= cols
    }
    if (h === 0) continue
    const limit = l.col === 'work' ? 0 : (l.cap[x - l.x0] as number)
    let odds = 0
    if (l.col === 'floor') {
      // Floor drifts keep piling up while growing; only melt past the full ceiling or under grain pressure.
      if (pressed) odds = 1
      else if (w.floorAge > 0 && w.floorPeak < FLOOR_CAP_MAX) {
        if (h > FLOOR_CAP_MAX) odds = Math.min(1, (h - FLOOR_CAP_MAX) * OVER_MELT)
      } else if (h > limit) {
        odds = Math.min(1, (h - limit) * OVER_MELT)
      }
    } else {
      if (h > limit) odds = l.col === 'work' ? WORK_MELT : Math.min(1, (h - limit) * OVER_MELT)
      else if (pressed) odds = 1
    }
    if (odds > 0 && rand() < odds) startFade(w, i + cols, x, l.row - h)
  }
}

function dustFloor(w: SnowWorld, l: Ledge, rand: () => number): void {
  const { kind, cols } = w
  const width = l.x1 - l.x0
  const due = width * FLOOR_FINE_SNOW
  let count = Math.floor(due)
  if (rand() < due - count) count++
  const capLimit = w.maxGrains + w.floorExtra
  for (let n = 0; n < count; n++) {
    if (w.grains >= capLimit) break
    const x = l.x0 + ((rand() * width) | 0)
    const cap = l.cap[x - l.x0] as number
    const h = heapHeight(w, l, x)
    if (h >= cap || rand() > 0.3 + (0.7 * cap) / l.capMax) continue
    const y = l.row - 1 - h
    if (y < 0) continue
    const i = y * cols + x
    if (kind[i] !== EMPTY) continue
    putSnow(w, i, x, y, (rand() * 256) | 0)
    markDirty(w, x, y)
    if (
      y + 1 < w.capRows &&
      ((x > 0 && kind[i + cols - 1] === EMPTY && kind[i - 1] === EMPTY) ||
        (x < cols - 1 && kind[i + cols + 1] === EMPTY && kind[i + 1] === EMPTY))
    ) {
      queue(w, i)
    }
  }
}

/** One step of the grid alone, at TICK_HZ. */
export function tickGrid(w: SnowWorld, rand: () => number = Math.random): void {
  if (w.cols === 0) return
  w.tick++
  if (w.crumbling.length) crumble(w, rand)
  if (w.nextLen) tickGrains(w, rand)
  if (w.fadingLen && w.tick % FADE_TICKS === 0) advanceFades(w)
  if (w.tick % SETTLE_TICKS === 0) settle(w, rand)
}

/** A flake that came down on a ledge: as many grains as it is big, dropped on what is there. */
function landOn(w: SnowWorld, l: Ledge, x: number, f: Flake, rand: () => number): void {
  const count = Math.max(3, Math.min(14, Math.round(f.radius * f.radius * 0.7)))
  const spread = f.radius / CELL + 1
  for (let n = 0; n < count; n++) {
    const gx = x + (n === 0 ? 0 : Math.round((rand() - 0.5) * 2 * spread))
    if (gx < l.x0 || gx >= l.x1) continue
    const h = heapHeight(w, l, gx)
    const cap = l.cap[gx - l.x0] as number
    // More settles where the heap's shape is high, and a column over its shape takes no more.
    if (cap === 0 || h > cap + 1 || rand() > 0.3 + (0.7 * cap) / l.capMax) continue
    placeGrain(w, gx, l.row - 2 - h - ((rand() * 3) | 0), (rand() * 256) | 0)
  }
}

/**
 * The fine snow between the flakes: too small to draw in the air, it is what a heap grows from.
 * A grain now and then, a little above a heap in view that is still under its shape.
 */
function dust(w: SnowWorld, l: Ledge, rand: () => number): void {
  const y = l.row * CELL - w.viewY
  if (y < w.toolbarBottom || y > w.height) return
  const width = l.x1 - l.x0
  const due = width * FINE_SNOW * LAND_ODDS[l.col]
  let count = Math.floor(due)
  if (rand() < due - count) count++
  for (let n = 0; n < count; n++) {
    const x = l.x0 + ((rand() * width) | 0)
    const cap = l.cap[x - l.x0] as number
    const h = heapHeight(w, l, x)
    if (h >= cap || rand() > 0.3 + (0.7 * cap) / l.capMax) continue
    placeGrain(w, x, l.row - 4 - h - ((rand() * 8) | 0), (rand() * 256) | 0)
  }
}

function stepFlakes(w: SnowWorld, dt: number, rand: () => number): void {
  if (w.width <= 0 || w.height <= 0) return
  const wind = Math.sin(w.time * 0.11) * 5.5 + Math.sin(w.time * 0.043) * 3 + (w.crosswind ?? 0) * 46
  const target = targetFlakeCount(w.width, w.height, w.maxFlakes)
  if (w.flakes.length > w.maxFlakes) w.flakes.length = w.maxFlakes
  let spawns = Math.min(2, Math.max(0, target - w.flakes.length))
  while (spawns-- > 0 && w.flakes.length < w.maxFlakes) {
    w.flakes.push(spawnFlake(w.width, w.height, { fromTop: true, rand }))
  }

  const { kind, cols } = w
  let kept = 0
  for (let n = 0; n < w.flakes.length; n++) {
    const f = w.flakes[n]
    if (!f) continue
    const sway = Math.sin(w.time * f.driftFreq + f.phase) * f.driftAmp
    f.x += (wind * (0.35 + f.depth * 0.65) + sway + f.vx) * dt
    f.y += f.vy * dt
    if (f.layer > 0) f.angle += (f.spin + sway * 0.015) * dt
    if (f.x < -12) f.x = w.width + 12
    else if (f.x > w.width + 12) f.x = -12

    let landed = false
    if (cols > 0 && f.depth >= LAND_DEPTH_MIN && f.y >= w.toolbarBottom && f.y <= w.height) {
      const x = Math.floor((f.x + w.viewX) / CELL)
      let y = Math.floor((f.y + w.viewY) / CELL)
      if (x >= 0 && x < cols && y >= 0) {
        let ledge: Ledge | undefined
        if (w.floor && y >= w.floor.row) ledge = w.floor
        else if (y < w.rows && kind[y * cols + x] !== EMPTY) {
          // Down through the heap to the ledge that carries it; a grain in the air carries nothing.
          for (let s = 0; s <= MAX_STACK && y < w.rows; s++, y++) {
            const k = (kind[y * cols + x] as number) & KIND
            if (k === EMPTY) break
            if (k === LEDGE) {
              ledge = ledgeAt(w, x, y)
              break
            }
          }
        }
        // The same flake always passes or lands on the same ledge: flakes at different depths.
        // And none lands where the heap's shape leaves the card bare.
        if (ledge && ledge.cap[x - ledge.x0] !== 0 && unit(mix(f.seed, ledge.salt)) < LAND_ODDS[ledge.col]) {
          landOn(w, ledge, x, f, rand)
          landed = true
        }
      }
    }

    if (landed || f.y > w.height + 10) {
      if (kept + (w.flakes.length - n - 1) < target)
        w.flakes[kept++] = spawnFlake(w.width, w.height, { fromTop: true, rand })
    } else w.flakes[kept++] = f
  }
  w.flakes.length = kept
}

/** One frame: the flakes by `dt`, the grid by as many of its ticks as fit. */
export function stepSnow(w: SnowWorld, dtSeconds: number, rand: () => number = Math.random): void {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0) return
  w.time += dt
  if (w.sprayCount > 0) stepSpray(w, dt)
  if (w.snowing) stepFlakes(w, dt, rand)
  if (w.cols === 0) return
  if (w.snowing && w.floor?.solid && !w.still && !w.floorClearing) {
    w.floorAge += dt
    const nextPeak = floorCapPeak(w.floorAge)
    if (nextPeak !== w.floorPeak) {
      w.floorPeak = nextPeak
      updateFloorCap(w)
    }
  }
  stepLedges(w, dt)
  w.acc += dt
  const tick = 1 / TICK_HZ
  let ticks = 0
  const most = w.nextLen > BUSY_GRAINS ? 1 : MAX_TICKS_PER_STEP
  while (w.acc >= tick && ticks < most) {
    w.acc -= tick
    tickGrid(w, rand)
    ticks++
  }
  if (w.acc > tick) w.acc = 0
}

/**
 * The pointer through a heap (content px). Moving sideways (`dir` -1 or 1) it ploughs: the grains
 * in its way are heaped up ahead of it, and off the card's edge they fall. With no direction they
 * are pushed aside. What they held up comes down. Returns how many moved.
 */
export function brushSnow(
  w: SnowWorld,
  px: number,
  py: number,
  radiusPx: number = BRUSH_RADIUS_PX,
  dir: -1 | 0 | 1 = 0,
): number {
  const { kind, cols } = w
  if (cols === 0) return 0
  const cx = Math.floor(px / CELL)
  const cy = Math.floor(py / CELL)
  const r = Math.max(1, Math.ceil(radiusPx / CELL))
  if (cx < -r || cx >= cols + r || cy < -r || cy >= w.rows + r) return 0
  let moved = 0
  // From the rim inwards, so a grain pushed out finds the cell beside it already free.
  for (let dx = r; dx >= 0; dx--) {
    for (let side = -1; side <= 1; side += 2) {
      if (dx === 0 && side === 1) continue
      const x = cx + side * dx
      const out = dir !== 0 ? cx + dir * (r + 1) : x + (dx === 0 ? (cy & 1 ? 1 : -1) : side)
      if (x < 0 || x >= cols || out < 0 || out >= cols) continue
      for (let y = Math.max(1, cy - r); y <= Math.min(w.rows - 1, cy + r); y++) {
        if (dx * dx + (y - cy) * (y - cy) > r * r) continue
        const i = y * cols + x
        const k = (kind[i] as number) & KIND
        if (k !== GRAIN && k !== BRUSHED) continue
        // The first free cell there, at its height or above it.
        let to = y
        const top = Math.max(0, y - (dir !== 0 ? MAX_STACK : 1))
        while (to >= top && kind[to * cols + out] !== EMPTY) to--
        if (to < top) {
          kind[i] = BRUSHED | ((kind[i] as number) & QUEUED)
          queue(w, i)
          continue
        }
        kind[i] = BRUSHED
        moveGrain(w, i, x, y, to * cols + out, out, to)
        moved++
      }
    }
  }
  return moved
}

// ------------------------------------------------------------------ the look

interface Palette {
  /** A heap's crest, its inside, and its base on the card's edge: r, g, b each. */
  crest: readonly [number, number, number]
  deep: readonly [number, number, number]
  base: readonly [number, number, number]
  /** A grain on its own, in the air. */
  loose: readonly [number, number, number]
  /** How much a grain's own shade darkens it, per channel: blue the least, so the texture reads cool. */
  grit: readonly [number, number, number]
  shadow: readonly [number, number, number]
  /** The strongest the shadow under a heap gets, and the shade right around its edge, 0..1. */
  shadowAlpha: number
  rimAlpha: number
}

const DARK: Palette = {
  crest: [255, 255, 255],
  deep: [226, 234, 246],
  base: [204, 216, 236],
  loose: [255, 255, 255],
  grit: [0.34, 0.29, 0.15],
  shadow: [0, 0, 0],
  shadowAlpha: 0.42,
  rimAlpha: 0,
}

// White snow on a white card reads by its shade: a cool base, a faint cool shadow under the heap and around its edge, and grains in the air that are not white.
const LIGHT: Palette = {
  crest: [255, 255, 255],
  deep: [238, 244, 252],
  base: [210, 223, 243],
  loose: [176, 197, 230],
  grit: [0.3, 0.24, 0.1],
  shadow: [56, 86, 136],
  shadowAlpha: 0.36,
  rimAlpha: 0.2,
}

/** How far a heap's surface is smoothed along the ledge, cells: steps of one grain become a slope. */
const SMOOTH = 4
const RIM_UP = 3
const BODY_W = TILE + 2 * SMOOTH + 2
const FIELD_W = TILE + 2
const FIELD_H = TILE + RIM_UP + 2
/**
 * A grain in the air is a round mote, not its cell: from 2 * MOTE_MIN canvas px across to
 * 2 * (MOTE_MIN + MOTE_VAR), and up to MOTE_SHIFT px off the middle of its cell, both by its own
 * shade, so it keeps them as it falls. A mote reaches no further than the cells around its own.
 */
const MOTE_MIN = 0.8
const MOTE_VAR = 1
const MOTE_SHIFT = 0.6
/** How much one mote shows at its middle; where they overlap they add up to a cloud of powder. */
const MOTE_ALPHA = 0.74
const body = new Float32Array(BODY_W * FIELD_H)
const air = new Float32Array(BODY_W * FIELD_H)
const airShade = new Uint8Array(BODY_W * FIELD_H)
const heap = new Float32Array(FIELD_W * FIELD_H)
/** The motes in reach of one cell: where each is (canvas px from the cell's corner) and its radius. */
const moteX = new Float32Array(9)
const moteY = new Float32Array(9)
const moteR = new Float32Array(9)

/** How much of its cell a grain fills: no two quite the same, and a melting one shrinks. */
function fills(k: number, shade: number): number {
  const size = 0.84 + 0.16 * ((shade >> 5) / 7)
  return k === GRAIN || k === DRIFTER || k === CARRIED || k === BRUSHED
    ? size
    : (size * (FADE_LAST + 1 - k)) / (FADE_LAST - GRAIN + 1)
}

/** Whether the grain at `i` (at column `x`) has another to its left or right. */
function beside(kind: Uint8Array, cols: number, i: number, x: number): boolean {
  return (
    (x > 0 && ((kind[i - 1] as number) & KIND) >= GRAIN) || (x < cols - 1 && ((kind[i + 1] as number) & KIND) >= GRAIN)
  )
}

/** A field between its cells: a quarter of a cell from `at` towards `side` and `row`. */
function between(field: Float32Array, at: number, side: number, row: number): number {
  return (
    0.5625 * (field[at] as number) +
    0.1875 * ((field[at + side] as number) + (field[at + row] as number)) +
    0.0625 * (field[at + side + row] as number)
  )
}

/**
 * One tile as RGBA (TILE * SCALE pixels a side, straight alpha) into `out`. Returns true when at
 * least one pixel has non-zero alpha, false when the tile is completely transparent. A heap is
 * drawn as a surface, not as cells: the grains that lie in it are smoothed along the ledge and cut
 * where the heap thins out, so a slope is a line and not steps. A grain on its own (falling, or
 * the first on a ledge) is a small round mote, no two the same size, and many of them falling
 * together are a cloud of powder (#1069). No two grains are quite the same white, a heap is
 * brightest at its crest, and it casts a soft shadow on the card under it.
 */
export function paintTile(w: SnowWorld, tile: number, out: Uint8ClampedArray, dark: boolean): boolean {
  const { kind, shade, cols, tilesX, tileGrains } = w
  const rows = w.capRows
  const tx = tile % tilesX
  const ty = (tile / tilesX) | 0
  let near = 0
  const yStart = Math.max(0, ty - 1)
  const yEnd = Math.min(w.tilesY - 1, ty + 1)
  const xStart = Math.max(0, tx - 1)
  const xEnd = Math.min(tilesX - 1, tx + 1)
  for (let y = yStart; y <= yEnd; y++) {
    const rowBase = y * tilesX
    for (let x = xStart; x <= xEnd; x++) near += tileGrains[rowBase + x] as number
  }
  if (near === 0) {
    out.fill(0)
    return false
  }
  const P = dark ? DARK : LIGHT
  const crestR = P.crest[0]
  const crestG = P.crest[1]
  const crestB = P.crest[2]
  const deepR = P.deep[0]
  const deepG = P.deep[1]
  const deepB = P.deep[2]
  const baseR = P.base[0]
  const baseG = P.base[1]
  const baseB = P.base[2]
  const looseR = P.loose[0]
  const looseG = P.loose[1]
  const looseB = P.loose[2]
  const gritR = P.grit[0]
  const gritG = P.grit[1]
  const gritB = P.grit[2]
  const shR = P.shadow[0]
  const shG = P.shadow[1]
  const shB = P.shadow[2]
  const shadowAlpha = P.shadowAlpha
  const rimAlpha = P.rimAlpha
  const x0 = tx * TILE
  const y0 = ty * TILE

  // Which cells are heap (a grain that lies on something, beside another) and which a grain on its own.
  // One bit per source row (FIELD_H = 21). A flurry around a single grain should not
  // make us shade every row in its tile.
  body.fill(0)
  air.fill(0)
  let heapRows = 0
  let airRows = 0
  const bxStart = Math.max(0, SMOOTH + 1 - x0)
  const bxEnd = Math.min(BODY_W, cols + SMOOTH + 1 - x0)
  for (let fy = 0; fy < FIELD_H; fy++) {
    const y = y0 + fy - RIM_UP
    if (y < 0 || y >= rows) continue
    const bodyRow = fy * BODY_W
    const rowOff = y * cols
    for (let bx = bxStart; bx < bxEnd; bx++) {
      const x = x0 + bx - SMOOTH - 1
      const i = rowOff + x
      const raw = kind[i] as number
      if (raw === EMPTY) continue
      let k = raw & KIND
      let from = i
      // A ledge under snow is the heap's base, over the card's edge.
      if (k === LEDGE && y > 0 && ((kind[i - cols] as number) & KIND) >= GRAIN) {
        from = i - cols
        k = (kind[from] as number) & KIND
      }
      if (k < GRAIN) continue
      // In a heap: it lies on the ledge, beside another grain, or on one that does. A grain in a
      // falling thread is on its own, and so is one a card let go.
      const under = from + cols
      const lies = under >= kind.length || kind[under] !== EMPTY
      const settled =
        k === CARRIED ||
        (lies &&
          k !== DRIFTER &&
          (under >= kind.length ||
            kind[under] === LEDGE ||
            beside(kind, cols, from, x) ||
            (((kind[under] as number) & KIND) >= GRAIN && beside(kind, cols, under, x))))
      const o = fills(k, shade[from] as number)
      if (settled) {
        body[bodyRow + bx] = o
        heapRows |= 1 << fy
      } else if (from === i) {
        air[bodyRow + bx] = o
        airShade[bodyRow + bx] = shade[i] as number
        airRows |= 1 << fy
      }
    }
  }
  // A tile beside one with snow often has none in reach of its own: nothing to smooth or shade.
  if (!heapRows && !airRows) {
    out.fill(0)
    return false
  }
  // The heap's cells smoothed along the ledge.
  const norm = (SMOOTH + 1) * (SMOOTH + 1)
  for (let fy = 0; heapRows && fy < FIELD_H; fy++) {
    const fRow = fy * FIELD_W
    if (!(heapRows & (1 << fy))) {
      heap.fill(0, fRow, fRow + FIELD_W)
      continue
    }
    const bRow = fy * BODY_W + SMOOTH
    for (let hx = 0; hx < FIELD_W; hx++) {
      const centre = bRow + hx
      let sum = (SMOOTH + 1) * (body[centre] as number)
      for (let d = 1; d <= SMOOTH; d++) {
        sum += (SMOOTH + 1 - d) * ((body[centre - d] as number) + (body[centre + d] as number))
      }
      heap[fRow + hx] = sum / norm
    }
  }

  const line = TILE * SCALE * 4
  out.fill(0)
  let wrote = false
  for (let cy = 0; cy < TILE; cy++) {
    // A surface samples three rows above and one below; air motes reach their 8 neighbours.
    const anyHeap = (heapRows >> (cy + RIM_UP - 3)) & 31
    const anyAir = (airRows >> (cy + RIM_UP - 1)) & 7
    if (!anyHeap && !anyAir) continue
    const y = y0 + cy
    const yValid = heapRows !== 0 && y < rows
    const rowOff = y * cols
    const fieldRow = (cy + RIM_UP) * FIELD_W
    const bodyCenterRow = (cy + RIM_UP) * BODY_W + SMOOTH + 1
    const outRow = cy * SCALE * line
    for (let cx = 0; cx < TILE; cx++) {
      const x = x0 + cx
      const at = fieldRow + cx + 1
      let any = 0
      if (anyHeap) {
        for (let r = at - 3 * FIELD_W; r <= at + FIELD_W; r += FIELD_W) {
          any += (heap[r - 1] as number) + (heap[r] as number) + (heap[r + 1] as number)
        }
      }
      // The motes that reach this cell: its own and those of the eight cells around it.
      let motes = 0
      if (anyAir) {
        const c = bodyCenterRow + cx
        for (let dy = -1; dy <= 1; dy++) {
          const dRow = c + dy * BODY_W
          for (let dx = -1; dx <= 1; dx++) {
            const m = dRow + dx
            const fill = air[m] as number
            if (fill === 0) continue
            const s = airShade[m] as number
            moteX[motes] = (dx + 0.5) * SCALE + ((s & 7) / 3.5 - 1) * MOTE_SHIFT
            moteY[motes] = (dy + 0.5) * SCALE + (((s >> 3) & 7) / 3.5 - 1) * MOTE_SHIFT
            // A melting grain fills less of its cell: its mote shrinks with it.
            moteR[motes] = (MOTE_MIN + (MOTE_VAR * (s >> 5)) / 7) * Math.min(1, fill / 0.84)
            motes++
          }
        }
      }
      if (any === 0 && motes === 0) continue
      const o = outRow + cx * SCALE * 4
      let grit = 0
      let onEdge = false
      if (yValid && x < cols) {
        const i = rowOff + x
        const k = (kind[i] as number) & KIND
        if (k >= GRAIN) grit = (shade[i] as number) & 31
        else if (k === LEDGE && y > 0) {
          grit = (shade[i - cols] as number) & 31
          onEdge = true
        }
      }
      for (let py = 0; py < SCALE; py++) {
        const row = py === 0 ? -FIELD_W : FIELD_W
        const pyOff = o + py * line
        for (let px = 0; px < SCALE; px++) {
          const side = px === 0 ? -1 : 1
          const p = pyOff + px * 4
          let alone = 0
          if (motes > 0) {
            let clear = 1
            for (let m = 0; m < motes; m++) {
              const mx = px + 0.5 - (moteX[m] as number)
              const my = py + 0.5 - (moteY[m] as number)
              const cover = (moteR[m] as number) + 0.5 - Math.sqrt(mx * mx + my * my)
              if (cover > 0) clear *= 1 - MOTE_ALPHA * Math.min(1, cover)
            }
            alone = Math.min(0.94, 1 - clear)
          }
          if (!heapRows) {
            if (alone > 0) {
              out[p] = looseR
              out[p + 1] = looseG
              out[p + 2] = looseB
              out[p + 3] = alone * 255
              if (out[p + 3]) wrote = true
            }
            continue
          }
          const here = between(heap, at, side, row)
          const up1 = between(heap, at - FIELD_W, side, row)
          const up2 = between(heap, at - 2 * FIELD_W, side, row)
          let inHeap = 0
          if (here >= 0.64) inHeap = 1
          else if (here > 0.36) {
            const t = (here - 0.36) / 0.28
            inHeap = t * t * (3 - 2 * t)
          }
          let alpha = alone
          let r = looseR
          let g = looseG
          let b = looseB
          if (inHeap >= alone) {
            // Deeper under the surface the snow is cooler, and coolest where it meets the card.
            const depth = Math.min(1, 0.6 * up1 + 0.4 * up2)
            const toR = onEdge ? baseR : deepR
            const toG = onEdge ? baseG : deepG
            const toB = onEdge ? baseB : deepB
            alpha = inHeap
            r = crestR + (toR - crestR) * depth - grit * gritR
            g = crestG + (toG - crestG) * depth - grit * gritG
            b = crestB + (toB - crestB) * depth - grit * gritB
          }
          // The heap's shadow: its own shape, a cell lower and softer, and a breath of it right around the edge.
          let cast = 0
          if (alpha < 1) {
            const sv = 0.55 * up1 + 0.25 * here + 0.2 * up2
            let sr = 0
            if (sv >= 0.9) sr = 1
            else if (sv > 0.04) {
              const t = (sv - 0.04) / 0.86
              sr = t * t * (3 - 2 * t)
            }
            let rr = 0
            if (here >= 0.34) rr = 1
            else if (here > 0.03) {
              const t = (here - 0.03) / 0.31
              rr = t * t * (3 - 2 * t)
            }
            cast = Math.max(shadowAlpha * sr, rimAlpha * rr) * (1 - alpha)
          }
          if (cast <= 0) {
            out[p] = r
            out[p + 1] = g
            out[p + 2] = b
            out[p + 3] = alpha * 255
            if (out[p + 3]) wrote = true
            continue
          }
          const both = alpha + cast
          out[p] = (r * alpha + shR * cast) / both
          out[p + 1] = (g * alpha + shG * cast) / both
          out[p + 2] = (b * alpha + shB * cast) / both
          out[p + 3] = both * 255
          if (out[p + 3]) wrote = true
        }
      }
    }
  }
  return wrote
}

// ------------------------------------------------------------------ reduced motion

export function seededRand(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

/**
 * The still picture for reduced motion: a few flakes that stay where they are (the same ones
 * until the window changes size), and a world whose heaps are simply there (syncCards then puts
 * settled heaps on the cards, with nothing pouring or riding).
 */
export function seedStaticSnow(w: SnowWorld, rand?: () => number): void {
  w.still = true
  w.fade = 1
  if (w.width <= 0 || w.height <= 0 || w.maxFlakes <= 0) {
    w.flakes = []
    w.staticSize = undefined
    return
  }
  if (
    rand ||
    w.flakes.length !== Math.min(w.maxFlakes, 32) ||
    w.staticSize?.width !== w.width ||
    w.staticSize?.height !== w.height
  ) {
    const flakeRand = rand ?? seededRand(1053)
    w.flakes = []
    const count = Math.min(w.maxFlakes, 32)
    for (let i = 0; i < count; i++) w.flakes.push(spawnFlake(w.width, w.height, { fromTop: false, rand: flakeRand }))
    w.staticSize = { width: w.width, height: w.height }
  }
}

// ------------------------------------------------------------------ floor clear & chute spray

/** Recomputes per-column floor ceilings and the running floor grain count from the grid. */
function recountFloor(w: SnowWorld): void {
  const floor = w.floor
  if (!floor?.solid || w.cols === 0) {
    w.floorRow = -1
    w.floorTop = 0
    w.floorGrains = 0
    return
  }
  const { kind, cols } = w
  const row = floor.row
  const top = Math.max(0, row - FLOOR_SCAN_MARGIN)
  w.floorRow = row
  w.floorTop = top
  if (w.floorCeil.length < cols) w.floorCeil = new Int32Array(cols)
  if (floor.x0 > 0 || floor.x1 < cols) w.floorCeil.fill(row)
  let count = 0
  for (let x = floor.x0; x < floor.x1; x++) {
    let ceil = top
    for (let y = row - 1; y >= top; y--) {
      const k = (kind[y * cols + x] as number) & KIND
      if (k === LEDGE) {
        ceil = y + 1
        break
      }
      if (k >= GRAIN) count++
    }
    w.floorCeil[x] = ceil
  }
  w.floorGrains = count
}

/** Updates per-column floor ceilings and `floorGrains` after card ledges change in `[x0, x1)`. */
function syncFloorCols(w: SnowWorld, x0: number, x1: number): void {
  const fRow = w.floorRow
  if (fRow < 0) return
  const fTop = w.floorTop
  const { kind, cols, floorCeil } = w
  const start = Math.max(0, x0)
  const end = Math.min(cols, x1)
  for (let x = start; x < end; x++) {
    let newCeil = fTop
    for (let y = fRow - 1; y >= fTop; y--) {
      if (((kind[y * cols + x] as number) & KIND) === LEDGE) {
        newCeil = y + 1
        break
      }
    }
    const oldCeil = floorCeil[x] as number
    if (newCeil === oldCeil) continue
    if (newCeil > oldCeil) {
      for (let y = oldCeil; y < newCeil; y++) {
        if (((kind[y * cols + x] as number) & KIND) >= GRAIN) w.floorGrains--
      }
    } else {
      for (let y = newCeil; y < oldCeil; y++) {
        if (((kind[y * cols + x] as number) & KIND) >= GRAIN) w.floorGrains++
      }
    }
    floorCeil[x] = newCeil
  }
}

/** Grains currently resting on the floor ledge (stopping at any card ledge above). */
export function floorSnowCount(w: SnowWorld): number {
  const floor = w.floor
  if (!floor?.solid) return 0
  const { kind, cols } = w
  let count = 0
  const top = Math.max(0, floor.row - FLOOR_SCAN_MARGIN)
  for (let x = floor.x0; x < floor.x1; x++) {
    for (let y = floor.row - 1; y >= top; y--) {
      const k = (kind[y * cols + x] as number) & KIND
      if (k === LEDGE) break
      if (k >= GRAIN) count++
    }
  }
  return count
}

/** How high the floor's snow stands in column `x`, cells; 0 with no floor. */
export function floorHeight(w: SnowWorld, x: number): number {
  return w.floor?.solid && x >= w.floor.x0 && x < w.floor.x1 ? heapHeight(w, w.floor, x) : 0
}

/** Takes up to `most` grains off the top of the floor's snow in column `x`, each one's shade handed to `take`. */
export function takeFloorTop(w: SnowWorld, x: number, most: number, take: (shade: number) => void): number {
  const height = floorHeight(w, x)
  const count = Math.min(height, most)
  if (count <= 0) return 0
  const top = (w.floor as Ledge).row - height
  for (let y = top; y < top + count; y++) {
    const i = y * w.cols + x
    take(w.shade[i] as number)
    takeSnow(w, i, x, y)
    wakeAround(w, i, x)
  }
  markRect(w, x, top, x, top + count, true)
  return count
}

/**
 * Snow let go in the air around (`px`, `py`), content px: `count` grains in free cells no further than
 * `spread` px, which then fall and lie as any grain does. A snowball that burst (`through`) goes on
 * down past part of the cards under it, as a heap a card let go. Returns how many found a place.
 */
export function scatterGrains(
  w: SnowWorld,
  px: number,
  py: number,
  count: number,
  spread: number,
  through = false,
  rand: () => number = Math.random,
): number {
  let placed = 0
  for (let tries = count * 4; placed < count && tries > 0; tries--) {
    const angle = rand() * Math.PI * 2
    const away = Math.sqrt(rand()) * spread
    const x = Math.floor((px + Math.cos(angle) * away) / CELL)
    const y = Math.floor((py + Math.sin(angle) * away) / CELL)
    if (y >= w.rows - 1 || !placeGrain(w, x, y, (rand() * 256) | 0)) continue
    if (through) w.kind[y * w.cols + x] = DRIFTER | QUEUED
    placed++
  }
  return placed
}

/** A few flying specks at (`px`, `py`), thrown along (`vx`, `vy`) px/s: only a picture, no grain of the grid. */
export function puffSnow(
  w: SnowWorld,
  px: number,
  py: number,
  vx: number,
  vy: number,
  count: number,
  rand: () => number = Math.random,
): void {
  for (let n = 0; n < count && w.sprayCount < SPRAY_CAP; n++) {
    const i = w.sprayCount++
    const angle = rand() * Math.PI * 2
    const speed = 30 + rand() * 130
    w.sprayX[i] = px + (rand() - 0.5) * 6
    w.sprayY[i] = py + (rand() - 0.5) * 6
    w.sprayVx[i] = vx + Math.cos(angle) * speed
    w.sprayVy[i] = vy + Math.sin(angle) * speed - 40
    w.sprayR[i] = 1.2 + rand() * 1.7
    w.sprayAge[i] = 0
    w.sprayLife[i] = 0.3 + rand() * 0.4
  }
}

export type ClearEasterEgg = 'none' | 'snowman' | 'wave' | 'beanie'

export const EASTER_EGG_ODDS: Readonly<Record<Exclude<ClearEasterEgg, 'none'>, number>> = {
  snowman: 0.08,
  wave: 0.07,
  beanie: 0.05,
}

export function rollClearEasterEgg(rand: () => number = Math.random): ClearEasterEgg {
  const r = rand()
  if (r < EASTER_EGG_ODDS.snowman) return 'snowman'
  if (r < EASTER_EGG_ODDS.snowman + EASTER_EGG_ODDS.wave) return 'wave'
  if (r < EASTER_EGG_ODDS.snowman + EASTER_EGG_ODDS.wave + EASTER_EGG_ODDS.beanie) return 'beanie'
  return 'none'
}

/** Tallest drift column currently standing on the floor ledge, in cells. */
export function floorMaxHeight(w: SnowWorld): number {
  const floor = w.floor
  if (!floor?.solid) return 0
  let max = 0
  for (let x = floor.x0; x < floor.x1; x++) {
    const h = heapHeight(w, floor, x)
    if (h > max) max = h
  }
  return max
}

/** Chooses how many clearing passes (2..4) the snowblower makes based on floor drift height. */
export function planClearPasses(maxHeightCells: number): number {
  if (maxHeightCells <= 14) return 2
  if (maxHeightCells <= 34) return 3
  return 4
}

function spawnSpray(w: SnowWorld, x: number, y: number, count: number, rand: () => number, sprayDir: -1 | 1 = 1): void {
  for (let n = 0; n < count && w.sprayCount < SPRAY_CAP; n++) {
    const idx = w.sprayCount++
    w.sprayX[idx] = x + (rand() - 0.5) * 6
    w.sprayY[idx] = y + (rand() - 0.5) * 4
    w.sprayVx[idx] = sprayDir * (60 + rand() * 120)
    w.sprayVy[idx] = -(150 + rand() * 130)
    w.sprayR[idx] = 1.6 + rand() * 2.1
    w.sprayAge[idx] = 0
    w.sprayLife[idx] = 0.42 + rand() * 0.42
  }
}

function stepSpray(w: SnowWorld, dt: number): void {
  const drag = Math.max(0, 1 - 1.1 * dt)
  let i = 0
  while (i < w.sprayCount) {
    const age = (w.sprayAge[i] as number) + dt
    const life = w.sprayLife[i] as number
    if (age >= life) {
      const last = --w.sprayCount
      if (i < last) {
        w.sprayX[i] = w.sprayX[last] as number
        w.sprayY[i] = w.sprayY[last] as number
        w.sprayVx[i] = w.sprayVx[last] as number
        w.sprayVy[i] = w.sprayVy[last] as number
        w.sprayR[i] = w.sprayR[last] as number
        w.sprayAge[i] = w.sprayAge[last] as number
        w.sprayLife[i] = w.sprayLife[last] as number
      }
      continue
    }
    w.sprayAge[i] = age
    const vx = (w.sprayVx[i] as number) * drag
    const vy = (w.sprayVy[i] as number) + 360 * dt
    w.sprayVx[i] = vx
    w.sprayVy[i] = vy
    w.sprayX[i] = (w.sprayX[i] as number) + vx * dt
    w.sprayY[i] = (w.sprayY[i] as number) + vy * dt
    i++
  }
}

/**
 * Clears snow on the floor between `fromPx` and `toPx` (board content px), leaving card ledges
 * untouched. Optionally removes a fractional strip (`fraction` 0..1) from the top of the drift
 * and emits snow particles out of the snowblower chute in `sprayDir`.
 */
export function clearFloorRange(
  w: SnowWorld,
  fromPx: number,
  toPx: number,
  opts?: {
    chutePx?: number | undefined
    chuteYPx?: number | undefined
    sprayDir?: -1 | 1 | undefined
    fraction?: number | undefined
    rand?: (() => number) | undefined
  },
): number {
  const floor = w.floor
  if (!floor?.solid || w.cols === 0) return 0
  const minPx = Math.min(fromPx, toPx)
  const maxPx = Math.max(fromPx, toPx)
  const c0 = Math.max(floor.x0, minPx === maxPx ? Math.floor(minPx / CELL) : Math.ceil(minPx / CELL))
  const c1 = Math.min(floor.x1 - 1, minPx === maxPx ? c0 : Math.ceil(maxPx / CELL) - 1)
  if (c0 > c1) return 0
  const frac = opts?.fraction ?? 1
  if (frac <= 0) return 0
  const { kind, cols } = w
  const top = Math.max(0, floor.row - MAX_STACK - 6)
  let minY = floor.row
  let removed = 0
  if (frac >= 1) {
    for (let x = c0; x <= c1; x++) {
      for (let y = floor.row - 1; y >= top; y--) {
        const i = y * cols + x
        const k = (kind[i] as number) & KIND
        if (k === LEDGE) break
        if (k >= GRAIN) {
          takeSnow(w, i, x, y)
          wakeAround(w, i, x)
          if (y < minY) minY = y
          removed++
        }
      }
    }
  } else {
    for (let x = c0; x <= c1; x++) {
      let colGrains = 0
      let highestY = floor.row
      for (let y = floor.row - 1; y >= top; y--) {
        const i = y * cols + x
        const k = (kind[i] as number) & KIND
        if (k === LEDGE) break
        if (k >= GRAIN) {
          colGrains++
          highestY = y
        }
      }
      if (colGrains === 0) continue
      const take = Math.min(colGrains, Math.max(1, Math.ceil(colGrains * frac)))
      let taken = 0
      for (let y = highestY; y < floor.row && taken < take; y++) {
        const i = y * cols + x
        const k = (kind[i] as number) & KIND
        if (k >= GRAIN) {
          takeSnow(w, i, x, y)
          wakeAround(w, i, x)
          if (y < minY) minY = y
          removed++
          taken++
        }
      }
    }
  }
  if (removed > 0) {
    markRect(w, c0, minY, c1, floor.row, true)
    if (opts?.chutePx !== undefined && opts?.chuteYPx !== undefined) {
      const burst = Math.min(10, Math.max(1, Math.ceil(removed / 5)))
      spawnSpray(w, opts.chutePx, opts.chuteYPx, burst, opts.rand ?? Math.random, opts.sprayDir ?? 1)
    }
  }
  return removed
}

/** Ends an active floor clear pass and resets floor growth so new drifts build from fresh dunes. */
export function finishFloorClear(w: SnowWorld): void {
  w.floorClearing = false
  w.floorAge = 0
  w.floorPeak = HEAP_CAP.floor
  w.floorSaltShift++
  updateFloorCap(w)
}

/**
 * Starts a short fade-out of all floor snow (used for prefers-reduced-motion), without disturbing
 * card snow above. Returns how many grains began fading.
 */
export function fadeClearFloor(w: SnowWorld): number {
  const floor = w.floor
  if (!floor?.solid || w.cols === 0) return 0
  const { kind, cols } = w
  const top = Math.max(0, floor.row - MAX_STACK - 6)
  let started = 0
  for (let x = floor.x0; x < floor.x1; x++) {
    for (let y = floor.row - 1; y >= top; y--) {
      const i = y * cols + x
      const k = (kind[i] as number) & KIND
      if (k === LEDGE) break
      if (k === GRAIN) {
        startFade(w, i, x, y)
        started++
      } else if (k === DRIFTER || k === BRUSHED) {
        kind[i] = GRAIN
        startFade(w, i, x, y)
        started++
      }
    }
  }
  w.floorAge = 0
  w.floorPeak = HEAP_CAP.floor
  w.floorSaltShift++
  updateFloorCap(w)
  return started
}

/** Advances floor clear fades by one step. Returns true while any grains are still fading. */
export function stepFloorFade(w: SnowWorld): boolean {
  if (w.fadingLen === 0) return false
  advanceFades(w)
  return w.fadingLen > 0
}

/** A tall board keeps the grid for the whole page, but only the pixels around the viewport.
 * Small pages and narrow phones scroll as a single picture. The spare space lets a swipe cross
 * several cards before another strip is needed. Heights and offsets are whole heap tiles.
 */
export function snowBandHeight(width: number, viewHeight: number): number {
  // Cap heap raster memory (~1.4M px) while keeping generous scroll margin aligned to whole grid tiles.
  const tileCss = TILE * CELL
  const heapPx = SCALE / CELL
  const budget = Math.min(MAX_ROWS * SCALE, 1_400_000 / Math.max(width * heapPx * heapPx, 1))
  const pad = width < 640 ? 384 : 1024
  return Math.ceil(Math.max(viewHeight + pad, Math.min(viewHeight * 2.2, budget)) / tileCss) * tileCss
}

export function snowBandTop(old: number, viewTop: number, viewH: number, bandH: number, layerH: number): number {
  const tileCss = TILE * CELL
  const last = Math.max(0, Math.ceil((layerH - bandH) / tileCss) * tileCss)
  if (!last) return 0
  if (old <= last && (old === 0 || viewTop >= old + 128) && (old === last || viewTop + viewH <= old + bandH - 128))
    return old
  return Math.max(0, Math.min(last, Math.floor((viewTop - (bandH - viewH) / 2) / tileCss) * tileCss))
}

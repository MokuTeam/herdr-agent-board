// Winter icicles (#1197): star icicles hang under cards with room below (>= 24 px) and grow
// long, drip, crack, snap, fall, and shatter into shards and ice powder; tight gaps get a seeded
// frost fringe of tiny irregular teeth (2 to 7 px) that melt when a card moves or works.
//
// Everything here is pure (no DOM) and all pools are pre-allocated in createIcicleWorld so a
// running frame never allocates. Attached icicles and calm fringes live in board content pixels
// and scroll with the cards on a static layer; only swinging, cracking, melting, falling,
// dripping, and shattering pieces draw into the viewport overlay canvas behind the 30 fps gate.

import {
  CARD_EDGE_INSET,
  type CardCol,
  type CardRect,
  CELL,
  heapHeight,
  MASS_LIMIT,
  placeGrain,
  RIDE_RESPONSE,
  type SnowWorld,
} from './snow.ts'

export const ICICLES_KEY = 'board.icicles'
export const MAX_ICICLES = 48
export const MAX_FRINGES = 48
export const MAX_FALLING = 3
export const MAX_SHARDS = 64
export const MAX_DRIPS = 12
export const MAX_SPLASHES = 16
export const MAX_STUCK = 4
export const FAST_GROWTH_SCALE = 60

export const STAR_MIN_SPACE_PX = 24
export const CARD_FRINGE_ODDS = 0.4
export const FRINGE_MIN_PX = 2
export const FRINGE_MAX_PX = 7

export const MIN_FULL_LEN = 18
export const MAX_FULL_LEN = 56
export const MIN_STAR_WIDTH = 5
export const MAX_STAR_WIDTH = 10
export const BREAK_RATIO_MIN = 0.85
export const BREAK_RATIO_MAX = 1.1
export const LONG_ICICLE_RATIO = 0.4

export const CRACK_SHIVER_SEC = 0.25
export const MELT_SHORT_SEC = 0.6
export const GROWTH_TICK_SEC = 0.5

export const PENDULUM_DAMPING = 0.8
export const PUSH_WOBBLE_DAMPING = 0.45
export const PENDULUM_RESPONSE = 0.35
export const JOLT_SNAP_PX = 140
export const JOLT_VEL_THRESHOLD = 380

export const GRAVITY = 920
export const DRIP_GRAVITY = 680
export const MAX_HANDOFF_SPEED = 320
export const FREE_SPACE_CLEARANCE = 4
export const MAX_DT = 0.05

export const STICK_MIN_LEN = 30
export const STICK_MAX_ANGLE = 0.42
export const STICK_MIN_HEAP_PX = 8
export const STICK_ODDS = 0.15
export const STUCK_LIFE_SEC = 18
export const WORK_MELT_RATE = 5

/** Growth pace by card state: cold cards grow fastest, working cards melt away. */
export const ICICLE_STATE_RATE: Readonly<Record<CardCol, number>> = {
  done: 1,
  idle: 0.95,
  ext: 0.45,
  me: 0.3,
  work: 0,
}

const REGROW_COOLDOWN_SEC = 4
const SHARD_MIN = 8
export const SHARD_MAX = 24
const IMPACT_GRAINS_MIN = 6
const IMPACT_GRAINS_MAX = 18
const VIEW_MARGIN_PX = 40
export const HIT_PAD_PX = 8
export const HIT_MIN_WIDTH_PX = 14
export const MIN_HIT_LEN = 3
export const SWIPE_SNAP_SPEED = 250
export const PUSH_SNAP_ANGLE = 0.44
export const SWIPE_MAX_HANDOFF_SPEED = 460
export const FRINGE_CLICK_RADIUS = 16
const SWIPE_MIN_SPEED = 12
const CHIP_SWIPE_MIN_SPEED = 40
const MIN_SWIPE_DT = 0.004
const MAX_SWIPE_DT = 0.5
const FRINGE_BUCKETS = 32
const BAND_STAR_H = MAX_FULL_LEN * BREAK_RATIO_MAX + HIT_PAD_PX
const BAND_FRINGE_H = FRINGE_MAX_PX + HIT_PAD_PX
const SWIPE_BAND_X_PAD = Math.ceil(MAX_FULL_LEN * 0.65) + HIT_PAD_PX
const FLIP_BREAK_T = 0.025

/** Default icicles state: on unless explicitly disabled ('0'). */
export function resolveIciclesEnabled(raw: string | null): boolean {
  return raw !== '0'
}

/** True when the URL asks for fast icicle growth (?icicles=fast) for review. */
export function isFastIcicles(search: string): boolean {
  if (!search) return false
  return new URLSearchParams(search).get('icicles') === 'fast'
}

// ------------------------------------------------------------------ deterministic seeds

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

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export interface IcicleSpec {
  offsetX: number
  fullLength: number
  baseWidth: number
  breakLength: number
  growRate: number
  seed: number
  seedFill: number
}

/** True on about 40% of cards (deterministic by id) for tight-gap frost fringes. */
export function shouldHaveFringe(cardId: string): boolean {
  return unit(mix(hashString(cardId), 1)) < CARD_FRINGE_ODDS
}

/**
 * Deterministic star icicle layout along the bottom edge of a card with room below:
 * 2 to 4 tapered icicles inside CARD_EDGE_INSET, never at the rounded corners, root width 5 to 10 px.
 */
export function seedSpecsForCard(cardId: string, cardWidth: number, freeSpace?: number): IcicleSpec[] {
  const margin = CARD_EDGE_INSET + 6
  const usable = cardWidth - margin * 2
  if (usable < 28) return []
  const room = freeSpace ?? MAX_FULL_LEN * BREAK_RATIO_MAX
  if (room < STAR_MIN_SPACE_PX) return []

  const salt = hashString(cardId)
  const rawCount = 2 + (mix(salt, 2) % 3)
  const count = Math.min(rawCount, Math.max(2, Math.floor(usable / 18)))
  const band = usable / count
  const specs: IcicleSpec[] = []
  for (let i = 0; i < count; i++) {
    const seed = mix(salt, 10 + i * 17)
    const u0 = unit(mix(seed, 1))
    const u1 = unit(mix(seed, 2))
    const u2 = unit(mix(seed, 3))
    const u3 = unit(mix(seed, 4))
    const u4 = unit(mix(seed, 5))
    const u5 = unit(mix(seed, 6))

    const pad = Math.min(band * 0.2, 6)
    const offsetX = margin + band * i + pad + u0 * Math.max(1, band - pad * 2)
    const rawFull = MIN_FULL_LEN + u1 * (MAX_FULL_LEN - MIN_FULL_LEN)
    const fullLength = Number.isFinite(room) ? Math.min(rawFull, Math.max(MIN_FULL_LEN, room - 2)) : rawFull
    const lenT = (fullLength - MIN_FULL_LEN) / Math.max(1, MAX_FULL_LEN - MIN_FULL_LEN)
    const baseWidth = clamp(MIN_STAR_WIDTH + lenT * 4.2 + (u2 - 0.5) * 1.1, MIN_STAR_WIDTH, MAX_STAR_WIDTH)
    const breakRatio = BREAK_RATIO_MIN + u3 * (BREAK_RATIO_MAX - BREAK_RATIO_MIN)
    const rawBreak = fullLength * breakRatio
    const breakLength = Number.isFinite(room) ? Math.min(Math.max(15, room - 0.5), rawBreak) : rawBreak
    // Full growth takes 10 to 25 minutes (600 to 1500 s) on a cold card (10 to 25 s under ?icicles=fast).
    const growSeconds = 600 + u4 * 900
    const growRate = fullLength / growSeconds
    const seedFill = 0.3 + u5 * 0.5
    specs.push({ offsetX, fullLength, baseWidth, breakLength, growRate, seed, seedFill })
  }
  return specs
}

function initialSeedFill(col: CardCol, spec: IcicleSpec): number {
  if (col === 'done' || col === 'idle') return spec.seedFill
  if (col === 'ext') return 0.2 + unit(mix(spec.seed, 9)) * 0.25
  if (col === 'me') return 0.18 + unit(mix(spec.seed, 9)) * 0.22
  return 0
}

function initialFringeProgress(col: CardCol, seed: number): number {
  if (col === 'done' || col === 'idle') return 0.75 + unit(mix(seed, 19)) * 0.25
  if (col === 'ext' || col === 'me') return 0.45 + unit(mix(seed, 19)) * 0.3
  return 0
}

// ------------------------------------------------------------------ world & pre-allocated pools

export type IciclePhase = 'attached' | 'cracking' | 'melting'
export type SurfaceKind = 'heap' | 'card' | 'floor' | 'viewBottom'

export interface Icicle {
  active: boolean
  slot: number
  id: string
  cardId: string
  col: CardCol
  seed: number
  offsetX: number
  rootX: number
  rootY: number
  drawX: number
  drawY: number
  length: number
  fullLength: number
  baseWidth: number
  breakLength: number
  growRate: number
  phase: IciclePhase
  crackTimer: number
  meltAge: number
  meltDuration: number
  meltStartLen: number
  meltDropsLeft: number
  swingAngle: number
  swingVel: number
  swingSign: number
  dripCooldown: number
  glintCooldown: number
  glintProgress: number
  regrowCooldown: number
  drawnLen: number
  isDynamic: boolean
  pushWobble: boolean
}

export interface FrostFringe {
  active: boolean
  slot: number
  cardId: string
  col: CardCol
  seed: number
  rootX: number
  rootY: number
  drawX: number
  drawY: number
  width: number
  maxToothPx: number
  progress: number
  melting: boolean
  meltAge: number
  meltStart: number
  drawnStep: number
  isDynamic: boolean
  chipMask: number
  regrowCooldown: number
  chipRegrowAcc: number
}

export interface FallingIcicle {
  active: boolean
  seed: number
  cx: number
  cy: number
  vx: number
  vy: number
  angle: number
  angularVel: number
  length: number
  baseWidth: number
  originBottomY: number
  age: number
}

export interface IceShard {
  active: boolean
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  angularVel: number
  size: number
  shapeId: number
  age: number
  life: number
  bouncesLeft: number
  surfaceY: number
}

export interface WaterDrip {
  active: boolean
  icicleSlot: number
  x: number
  y: number
  vy: number
  phase: 'swell' | 'fall'
  age: number
  swellDuration: number
  radius: number
  originBottomY: number
}

export interface DripSplash {
  active: boolean
  x: number
  y: number
  age: number
  life: number
  seed: number
}

export interface StuckIcicle {
  active: boolean
  seed: number
  x: number
  y: number
  angle: number
  length: number
  baseWidth: number
  age: number
  life: number
}

export interface TrackedCard {
  id: string
  col: CardCol
  left: number
  top: number
  width: number
  height: number
  bottom: number
  order: number
  rideFromX: number
  rideFromY: number
  rideT: number
  offsetX: number
  offsetY: number
  velX: number
  velY: number
  accX: number
  accY: number
  riding: boolean
  icicleHead: number
  fringeSlot: number
}

export interface SurfaceHit {
  surfaceY: number
  kind: SurfaceKind
  heapDepthPx: number
}

export interface IcicleWorld {
  icicles: Icicle[]
  fringes: FrostFringe[]
  falling: FallingIcicle[]
  shards: IceShard[]
  drips: WaterDrip[]
  splashes: DripSplash[]
  stuck: StuckIcicle[]
  aliveCount: number
  fringeCount: number
  fallingCount: number
  shardCount: number
  dripCount: number
  splashCount: number
  stuckCount: number
  growthAcc: number
  growthScale: number
  still: boolean
  staticDirty: boolean
  cards: TrackedCard[]
  cardById: Map<string, TrackedCard>
  icicleNext: Int8Array
  surfaceHit: SurfaceHit
}

function makeIcicleSlot(slot: number): Icicle {
  return {
    active: false,
    slot,
    id: '',
    cardId: '',
    col: 'idle',
    seed: 0,
    offsetX: 0,
    rootX: 0,
    rootY: 0,
    drawX: 0,
    drawY: 0,
    length: 0,
    fullLength: MIN_FULL_LEN,
    baseWidth: MIN_STAR_WIDTH,
    breakLength: MIN_FULL_LEN,
    growRate: 0.02,
    phase: 'attached',
    crackTimer: 0,
    meltAge: 0,
    meltDuration: MELT_SHORT_SEC,
    meltStartLen: 0,
    meltDropsLeft: 0,
    swingAngle: 0,
    swingVel: 0,
    swingSign: 1,
    dripCooldown: 25,
    glintCooldown: 20,
    glintProgress: 0,
    regrowCooldown: 0,
    drawnLen: -1,
    isDynamic: false,
    pushWobble: false,
  }
}

function makeFringeSlot(slot: number): FrostFringe {
  return {
    active: false,
    slot,
    cardId: '',
    col: 'idle',
    seed: 0,
    rootX: 0,
    rootY: 0,
    drawX: 0,
    drawY: 0,
    width: 0,
    maxToothPx: 5,
    progress: 0,
    melting: false,
    meltAge: 0,
    meltStart: 0,
    drawnStep: -1,
    isDynamic: false,
    chipMask: 0,
    regrowCooldown: 0,
    chipRegrowAcc: 0,
  }
}

function makeFallingSlot(): FallingIcicle {
  return {
    active: false,
    seed: 0,
    cx: 0,
    cy: 0,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVel: 0,
    length: 0,
    baseWidth: 0,
    originBottomY: 0,
    age: 0,
  }
}

function makeShardSlot(): IceShard {
  return {
    active: false,
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    angle: 0,
    angularVel: 0,
    size: 2,
    shapeId: 0,
    age: 0,
    life: 1,
    bouncesLeft: 1,
    surfaceY: 0,
  }
}

function makeDripSlot(): WaterDrip {
  return {
    active: false,
    icicleSlot: -1,
    x: 0,
    y: 0,
    vy: 0,
    phase: 'swell',
    age: 0,
    swellDuration: 0.45,
    radius: 1.5,
    originBottomY: 0,
  }
}

function makeSplashSlot(): DripSplash {
  return { active: false, x: 0, y: 0, age: 0, life: 0.3, seed: 0 }
}

function makeStuckSlot(): StuckIcicle {
  return { active: false, seed: 0, x: 0, y: 0, angle: 0, length: 0, baseWidth: 0, age: 0, life: STUCK_LIFE_SEC }
}

export function createIcicleWorld(opts?: {
  growthScale?: number | undefined
  still?: boolean | undefined
}): IcicleWorld {
  const icicles: Icicle[] = []
  for (let i = 0; i < MAX_ICICLES; i++) icicles.push(makeIcicleSlot(i))
  const fringes: FrostFringe[] = []
  for (let i = 0; i < MAX_FRINGES; i++) fringes.push(makeFringeSlot(i))
  const falling: FallingIcicle[] = []
  for (let i = 0; i < MAX_FALLING; i++) falling.push(makeFallingSlot())
  const shards: IceShard[] = []
  for (let i = 0; i < MAX_SHARDS; i++) shards.push(makeShardSlot())
  const drips: WaterDrip[] = []
  for (let i = 0; i < MAX_DRIPS; i++) drips.push(makeDripSlot())
  const splashes: DripSplash[] = []
  for (let i = 0; i < MAX_SPLASHES; i++) splashes.push(makeSplashSlot())
  const stuck: StuckIcicle[] = []
  for (let i = 0; i < MAX_STUCK; i++) stuck.push(makeStuckSlot())

  return {
    icicles,
    fringes,
    falling,
    shards,
    drips,
    splashes,
    stuck,
    aliveCount: 0,
    fringeCount: 0,
    fallingCount: 0,
    shardCount: 0,
    dripCount: 0,
    splashCount: 0,
    stuckCount: 0,
    growthAcc: 0,
    growthScale: Math.max(0.1, opts?.growthScale ?? 1),
    still: opts?.still ?? false,
    staticDirty: false,
    cards: [],
    cardById: new Map(),
    icicleNext: new Int8Array(MAX_ICICLES).fill(-1),
    surfaceHit: { surfaceY: Infinity, kind: 'viewBottom', heapDepthPx: 0 },
  }
}

function at<T>(arr: readonly T[], index: number): T | undefined {
  return arr[index]
}

/** Clears all dynamic animations (falling, shards, drips, splashes, swings) while preserving settled icicles. */
export function clearDynamicIcicles(w: IcicleWorld): void {
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = at(w.falling, i)
    if (f) f.active = false
  }
  w.fallingCount = 0
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = at(w.shards, i)
    if (s) s.active = false
  }
  w.shardCount = 0
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = at(w.drips, i)
    if (d) d.active = false
  }
  w.dripCount = 0
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = at(w.splashes, i)
    if (sp) sp.active = false
  }
  w.splashCount = 0
  let dirty = false
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (!ic?.active) continue
    ic.swingAngle = 0
    ic.swingVel = 0
    ic.pushWobble = false
    ic.glintProgress = 0
    ic.drawX = ic.rootX
    ic.drawY = ic.rootY
    if (ic.phase === 'melting') {
      ic.active = false
      w.aliveCount = Math.max(0, w.aliveCount - 1)
      dirty = true
    } else if (ic.phase === 'cracking') {
      ic.phase = 'attached'
      ic.crackTimer = 0
      dirty = true
    }
    if (ic.isDynamic) {
      ic.isDynamic = false
      dirty = true
    }
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (!fr?.active) continue
    fr.drawX = fr.rootX
    fr.drawY = fr.rootY
    if (fr.melting) {
      fr.melting = false
      fr.progress = 0
      fr.chipMask = 0
      fr.regrowCooldown = 0
      fr.chipRegrowAcc = 0
      fr.drawnStep = -1
      dirty = true
    }
    if (fr.isDynamic) {
      fr.isDynamic = false
      dirty = true
    }
  }
  if (dirty) w.staticDirty = true
}

/** Whether any dynamic motion needs to draw into the viewport overlay right now. */
export function iciclesHasDynamic(w: IcicleWorld): boolean {
  if (w.fallingCount > 0 || w.shardCount > 0 || w.dripCount > 0 || w.splashCount > 0) return true
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (ic?.active && (ic.isDynamic || ic.glintProgress > 0)) return true
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (fr?.active && fr.isDynamic) return true
  }
  return false
}

/** Whether any falling icicles, shards, drips, or snapping icicles are still mid-flight. */
export function iciclesInFlight(w: IcicleWorld): boolean {
  if (w.fallingCount > 0 || w.shardCount > 0 || w.dripCount > 0 || w.splashCount > 0) return true
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (ic?.active && (ic.phase !== 'attached' || Math.abs(ic.swingAngle) > 0.008 || Math.abs(ic.swingVel) > 0.05)) {
      return true
    }
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = at(w.fringes, i)
    if (fr?.active && fr.melting) return true
  }
  return false
}

// ------------------------------------------------------------------ surface & free-space lookup

function heapColumnAt(snow: SnowWorld, id: string, xPx: number): number {
  const ledge = snow.ledges.get(id)
  if (!ledge?.solid || snow.cols === 0) return 0
  const gx = clamp(Math.floor(xPx / CELL), ledge.x0, ledge.x1 - 1)
  return heapHeight(snow, ledge, gx) * CELL
}

/**
 * Physical obstacle surface strictly below `rootYPx` at `xPx` (cards/heaps and floor drift).
 * Unlike `surfaceBelow`, this ignores the viewport bottom so cards below the initial scroll fold
 * still grow full icicles cleanly.
 */
function physicalSurfaceBelow(w: IcicleWorld, snow: SnowWorld, xPx: number, rootYPx: number): SurfaceHit {
  const hit = w.surfaceHit
  let bestY = Infinity
  let bestKind: SurfaceKind = 'viewBottom'
  let bestHeap = 0

  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    if (xPx < c.left || xPx > c.left + c.width) continue
    if (c.top < rootYPx - 2) continue
    const cardVisualTop = c.top + c.offsetY
    const hPx = heapColumnAt(snow, c.id, xPx)
    const sy = cardVisualTop - hPx
    if (sy >= rootYPx - 2 && sy < bestY) {
      bestY = sy
      bestKind = hPx >= 2 ? 'heap' : 'card'
      bestHeap = hPx
    }
  }

  if (snow.floor?.solid && snow.cols > 0) {
    const gx = clamp(Math.floor(xPx / CELL), snow.floor.x0, snow.floor.x1 - 1)
    const floorBaseY = snow.floor.row * CELL
    const hPx = heapHeight(snow, snow.floor, gx) * CELL
    const sy = floorBaseY - hPx
    if (sy >= rootYPx - 2 && sy < bestY) {
      bestY = sy
      bestKind = 'floor'
      bestHeap = hPx
    }
  }

  hit.surfaceY = bestY
  hit.kind = bestKind
  hit.heapDepthPx = bestHeap
  return hit
}

/**
 * Finds the nearest impact surface below `startYPx` at horizontal coordinate `xPx`:
 * a card's heap or top edge, the floor drift below, or the bottom of the viewport.
 */
export function surfaceBelow(w: IcicleWorld, snow: SnowWorld, xPx: number, startYPx: number): SurfaceHit {
  const hit = physicalSurfaceBelow(w, snow, xPx, startYPx)
  if (snow.height > 0) {
    const viewBottom = snow.viewY + snow.height
    if (viewBottom >= startYPx - 2 && viewBottom < hit.surfaceY) {
      hit.surfaceY = viewBottom
      hit.kind = 'viewBottom'
      hit.heapDepthPx = 0
    }
  }
  return hit
}

/** Free vertical room below a single horizontal point on a card, ignoring viewport fold. */
function freeSpaceUnder(w: IcicleWorld, snow: SnowWorld, xPx: number, rootYPx: number): number {
  const hit = physicalSurfaceBelow(w, snow, xPx, rootYPx + 1)
  if (!Number.isFinite(hit.surfaceY)) return MAX_FULL_LEN * BREAK_RATIO_MAX
  return Math.max(0, hit.surfaceY - rootYPx - FREE_SPACE_CLEARANCE)
}

/**
 * Physical vertical room under a card across left/center/right probes, used to decide between
 * star icicles (>= 24 px) and tight-gap frost fringe (< 24 px).
 */
function cardFreeRoom(w: IcicleWorld, snow: SnowWorld, card: TrackedCard): number {
  const inset = Math.min(card.width * 0.25, CARD_EDGE_INSET + 12)
  const a = freeSpaceUnder(w, snow, card.left + inset, card.bottom)
  const b = freeSpaceUnder(w, snow, card.left + card.width * 0.5, card.bottom)
  const c = freeSpaceUnder(w, snow, card.left + card.width - inset, card.bottom)
  return Math.min(a, b, c)
}

function rawGapUnder(w: IcicleWorld, snow: SnowWorld, card: TrackedCard): number {
  const hit = physicalSurfaceBelow(w, snow, card.left + card.width * 0.5, card.bottom + 1)
  if (!Number.isFinite(hit.surfaceY)) return FRINGE_MAX_PX + 2
  return Math.max(0, hit.surfaceY - card.bottom)
}

// ------------------------------------------------------------------ shatter & impacts

function scatterImpactGrains(snow: SnowWorld, xPx: number, surfaceY: number, length: number, rand: () => number): void {
  if (snow.cols === 0 || snow.rows === 0) return
  const count = Math.round(
    IMPACT_GRAINS_MIN + clamp(length / MAX_FULL_LEN, 0, 1) * (IMPACT_GRAINS_MAX - IMPACT_GRAINS_MIN),
  )
  const gxCenter = Math.floor(xPx / CELL)
  const gyBase = Math.floor(surfaceY / CELL) - 1
  for (let n = 0; n < count; n++) {
    const gx = gxCenter + Math.round((rand() - 0.5) * 8)
    const gy = gyBase - ((rand() * 3) | 0)
    if (gy < 0) continue
    placeGrain(snow, gx, gy, 180 + ((rand() * 75) | 0))
  }
}

function spawnShards(
  w: IcicleWorld,
  xPx: number,
  surfaceY: number,
  length: number,
  vxBase: number,
  rand: () => number,
): void {
  const want = Math.round(SHARD_MIN + clamp(length / MAX_FULL_LEN, 0, 1) * (SHARD_MAX - SHARD_MIN))
  const room = MAX_SHARDS - w.shardCount
  const count = Math.min(want, room)
  let slot = 0
  for (let n = 0; n < count; n++) {
    while (slot < MAX_SHARDS && w.shards[slot]?.active) slot++
    const s = w.shards[slot]
    if (!s) break
    const spread = (rand() - 0.5) * 2
    s.active = true
    s.x = xPx + spread * 4
    s.y = surfaceY - 2 - rand() * 3
    s.vx = vxBase * 0.25 + spread * (45 + rand() * 115)
    s.vy = -(75 + rand() * 145)
    s.angle = rand() * Math.PI * 2
    s.angularVel = (rand() - 0.5) * 18
    s.size = 1.6 + rand() * 3.1
    s.shapeId = (rand() * 8) | 0
    s.age = 0
    s.life = 0.78 + rand() * 0.42
    s.bouncesLeft = rand() < 0.45 ? 2 : 1
    s.surfaceY = surfaceY
    w.shardCount++
    slot++
  }
}

function spawnStuck(
  w: IcicleWorld,
  xPx: number,
  surfaceY: number,
  angle: number,
  length: number,
  baseWidth: number,
  seed: number,
): boolean {
  if (w.stuckCount >= MAX_STUCK) return false
  for (let i = 0; i < MAX_STUCK; i++) {
    const st = w.stuck[i]
    if (!st || st.active) continue
    st.active = true
    st.seed = seed
    st.x = xPx
    st.y = surfaceY
    st.angle = clamp(angle, -STICK_MAX_ANGLE, STICK_MAX_ANGLE)
    st.length = length
    st.baseWidth = baseWidth
    st.age = 0
    st.life = STUCK_LIFE_SEC
    w.stuckCount++
    w.staticDirty = true
    return true
  }
  return false
}

function shatterAt(
  w: IcicleWorld,
  snow: SnowWorld,
  xPx: number,
  surfaceY: number,
  kind: SurfaceKind,
  heapDepthPx: number,
  length: number,
  baseWidth: number,
  angle: number,
  vx: number,
  seed: number,
  rand: () => number,
): boolean {
  const canStick =
    (kind === 'heap' || kind === 'floor') &&
    length >= STICK_MIN_LEN &&
    Math.abs(angle) <= STICK_MAX_ANGLE &&
    heapDepthPx >= STICK_MIN_HEAP_PX &&
    w.stuckCount < MAX_STUCK &&
    rand() < STICK_ODDS
  if (canStick && spawnStuck(w, xPx, surfaceY, angle, length, baseWidth, seed)) {
    scatterImpactGrains(snow, xPx, surfaceY, length * 0.4, rand)
    return false
  }
  spawnShards(w, xPx, surfaceY, length, vx, rand)
  if (kind !== 'viewBottom') scatterImpactGrains(snow, xPx, surfaceY, length, rand)
  return true
}

function spawnChipShards(
  w: IcicleWorld,
  xPx: number,
  yPx: number,
  countWant: number,
  vxBase: number,
  vyBase: number,
  surfaceY: number,
  rand: () => number,
): void {
  const room = MAX_SHARDS - w.shardCount
  const count = Math.min(countWant, room)
  if (count <= 0) return
  let slot = 0
  for (let n = 0; n < count; n++) {
    while (slot < MAX_SHARDS && w.shards[slot]?.active) slot++
    const s = w.shards[slot]
    if (!s) break
    const spread = (rand() - 0.5) * 2
    s.active = true
    s.x = xPx + spread * 4
    s.y = yPx + (rand() - 0.5) * 4
    s.vx = clamp(vxBase * 0.45, -240, 240) + spread * (45 + rand() * 55)
    s.vy = clamp(vyBase * 0.25, -120, 80) - (35 + rand() * 75)
    s.angle = rand() * Math.PI * 2
    s.angularVel = (rand() - 0.5) * 18
    s.size = 1.2 + rand() * 1.8
    s.shapeId = (rand() * 8) | 0
    s.age = 0
    s.life = 0.55 + rand() * 0.35
    s.bouncesLeft = 1
    s.surfaceY = surfaceY
    w.shardCount++
    slot++
  }
}

function snapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  ic: Icicle,
  vx: number,
  vy: number,
  rand: () => number,
  deactivate = false,
  angularVel?: number,
  maxSpeed = MAX_HANDOFF_SPEED,
  crumbleInPlace = false,
): number {
  const len = ic.length
  const bw = ic.baseWidth
  const seed = ic.seed
  const angle = ic.swingAngle
  const cx = ic.drawX - Math.sin(angle) * (len * 0.5)
  const cy = ic.drawY + Math.cos(angle) * (len * 0.5)
  const rootY = ic.drawY

  if (deactivate) {
    ic.active = false
    ic.isDynamic = false
    ic.pushWobble = false
    w.aliveCount = Math.max(0, w.aliveCount - 1)
  } else {
    ic.length = 2
    ic.phase = 'attached'
    ic.crackTimer = 0
    ic.swingAngle = 0
    ic.swingVel = 0
    ic.pushWobble = false
    ic.glintProgress = 0
    ic.regrowCooldown = REGROW_COOLDOWN_SEC
    ic.drawnLen = -1
    ic.isDynamic = false
  }
  w.staticDirty = true

  // Clear any swelling drop tied to this slot.
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (d?.active && d.icicleSlot === ic.slot && d.phase === 'swell') {
      d.active = false
      w.dripCount = Math.max(0, w.dripCount - 1)
    }
  }

  if (len < 4) return 0

  if (w.fallingCount < MAX_FALLING) {
    for (let i = 0; i < MAX_FALLING; i++) {
      const f = w.falling[i]
      if (!f || f.active) continue
      const u = unit(mix(seed, (len * 100) | 0))
      f.active = true
      f.seed = seed
      f.cx = cx
      f.cy = cy
      f.vx = clamp(vx + (angularVel === undefined ? (u - 0.5) * 18 : 0), -maxSpeed, maxSpeed)
      f.vy = clamp(vy, angularVel === undefined ? -140 : -180, maxSpeed)
      f.angle = angle + (u - 0.5) * 0.14
      f.angularVel = angularVel ?? (u < 0.5 ? -1 : 1) * (1.2 + unit(mix(seed, 7)) * 1.9)
      f.length = len
      f.baseWidth = bw
      f.originBottomY = rootY
      f.age = 0
      w.fallingCount++
      return 0
    }
  }

  // Falling cap is full: crumble in place for pointer knocks, or shatter at the surface below for card moves.
  const hit = surfaceBelow(w, snow, cx, rootY)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : rootY + len
  if (crumbleInPlace) {
    const want = Math.round(SHARD_MIN + clamp(len / MAX_FULL_LEN, 0, 1) * (SHARD_MAX - SHARD_MIN))
    spawnChipShards(w, cx, cy, want, vx, vy, sy, rand)
    return 1
  }
  return shatterAt(w, snow, cx, sy, hit.kind, hit.heapDepthPx, len, bw, angle, vx, seed, rand) ? 1 : 0
}

function spawnDrip(w: IcicleWorld, ic: Icicle, immediateFall = false): void {
  if (w.dripCount >= MAX_DRIPS) return
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (!d || d.active) continue
    const tipX = ic.drawX - Math.sin(ic.swingAngle) * ic.length
    const tipY = ic.drawY + Math.cos(ic.swingAngle) * ic.length
    d.active = true
    d.icicleSlot = ic.slot
    d.x = tipX
    d.y = tipY
    d.vy = immediateFall ? 28 : 0
    d.phase = immediateFall ? 'fall' : 'swell'
    d.age = 0
    d.swellDuration = 0.42
    d.radius = 1.6
    d.originBottomY = ic.drawY
    w.dripCount++
    return
  }
}

function spawnSplash(w: IcicleWorld, x: number, y: number, seed: number): void {
  if (w.splashCount >= MAX_SPLASHES) return
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = w.splashes[i]
    if (!sp || sp.active) continue
    sp.active = true
    sp.x = x
    sp.y = y
    sp.age = 0
    sp.life = 0.28
    sp.seed = seed
    w.splashCount++
    return
  }
}

// ------------------------------------------------------------------ card sync

/**
 * Computes longest increasing subsequence mask over `orders`: cards whose relative top order
 * stayed monotonic in the column were pushed rather than reordered.
 */
function markMonotonic(orders: number[], outInLis: Uint8Array): void {
  const n = orders.length
  outInLis.fill(0, 0, n)
  if (n === 0) return
  if (n === 1) {
    outInLis[0] = 1
    return
  }
  const tails: number[] = []
  const prev = new Int32Array(n).fill(-1)
  for (let i = 0; i < n; i++) {
    const val = orders[i] ?? 0
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const tailIdx = tails[mid] ?? 0
      if ((orders[tailIdx] ?? 0) < val) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1] ?? -1
    tails[lo] = i
  }
  for (let k = tails[tails.length - 1] ?? -1; k >= 0; k = prev[k] ?? -1) outInLis[k] = 1
}

const lisMaskScratch = new Uint8Array(256)

function findReorderedCards(prevCards: Map<string, TrackedCard>, rects: readonly CardRect[]): Set<string> {
  const reordered = new Set<string>()
  const byCol = new Map<CardCol, { id: string; prevOrder: number; nextTop: number }[]>()
  for (const r of rects) {
    const prev = prevCards.get(r.id)
    if (!prev) continue
    const col = r.col ?? 'idle'
    if (col !== prev.col || Math.abs(r.left - prev.left) > 4) continue
    let list = byCol.get(col)
    if (!list) {
      list = []
      byCol.set(col, list)
    }
    list.push({ id: r.id, prevOrder: prev.order, nextTop: r.top })
  }
  for (const list of byCol.values()) {
    if (list.length < 2) continue
    list.sort((a, b) => a.nextTop - b.nextTop)
    const orders = list.map(item => item.prevOrder)
    const mask = list.length <= lisMaskScratch.length ? lisMaskScratch : new Uint8Array(list.length)
    markMonotonic(orders, mask)
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]
      if (entry && !mask[i]) reordered.add(entry.id)
    }
  }
  return reordered
}

/** Velocity of a critically damped FLIP spring starting at `offset` early in its flight. */
function flipVelocity(offset: number): number {
  if (Math.abs(offset) < 0.75) return 0
  const omega = (2 * Math.PI) / RIDE_RESPONSE
  const v = -offset * omega * omega * FLIP_BREAK_T * Math.exp(-omega * FLIP_BREAK_T)
  return clamp(v, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
}

function handoffVelocity(prev: TrackedCard | undefined, lift: number, slide: number): { vx: number; vy: number } {
  const vx =
    Math.abs(slide) > 0.75
      ? flipVelocity(slide)
      : prev?.riding
        ? clamp(prev.velX, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
        : 0
  const vy =
    Math.abs(lift) > 0.75
      ? flipVelocity(lift)
      : prev?.riding
        ? clamp(prev.velY, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
        : 0
  return { vx, vy }
}

function computeRideKinematics(card: TrackedCard): void {
  const omega = (2 * Math.PI) / RIDE_RESPONSE
  const t = card.rideT
  const e = Math.exp(-omega * t)
  const factor = (1 + omega * t) * e
  const velFactor = -(omega * omega) * t * e
  const accFactor = omega * omega * (omega * t - 1) * e
  card.offsetX = card.rideFromX * factor
  card.offsetY = card.rideFromY * factor
  card.velX = card.rideFromX * velFactor
  card.velY = card.rideFromY * velFactor
  card.accX = card.rideFromX * accFactor
  card.accY = card.rideFromY * accFactor
}

function startMelt(ic: Icicle): void {
  ic.phase = 'melting'
  ic.meltAge = 0
  ic.meltDuration = MELT_SHORT_SEC
  ic.meltStartLen = ic.length
  ic.meltDropsLeft = ic.length >= 8 ? 2 : 1
  ic.isDynamic = true
}

function startFringeMelt(fr: FrostFringe): void {
  if (fr.progress <= 0) return
  fr.melting = true
  fr.meltAge = 0
  fr.meltStart = fr.progress
  fr.isDynamic = true
}

function resetDynamicForCard(w: IcicleWorld, cardId: string): void {
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.cardId !== cardId) continue
    const nextDyn = ic.phase !== 'attached'
    if (ic.isDynamic !== nextDyn || ic.swingAngle !== 0 || ic.swingVel !== 0 || ic.glintProgress !== 0) {
      w.staticDirty = true
    }
    ic.swingAngle = 0
    ic.swingVel = 0
    ic.pushWobble = false
    ic.glintProgress = 0
    ic.drawX = ic.rootX
    ic.drawY = ic.rootY
    ic.isDynamic = nextDyn
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active || fr.cardId !== cardId) continue
    if (fr.isDynamic !== fr.melting) w.staticDirty = true
    fr.drawX = fr.rootX
    fr.drawY = fr.rootY
    fr.isDynamic = fr.melting
  }
}

function clearCardStarIcicles(w: IcicleWorld, cardId: string): void {
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.cardId !== cardId) continue
    ic.active = false
    ic.isDynamic = false
    w.aliveCount = Math.max(0, w.aliveCount - 1)
    w.staticDirty = true
  }
}

function clearCardFringe(w: IcicleWorld, cardId: string): void {
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active || fr.cardId !== cardId) continue
    fr.active = false
    fr.isDynamic = false
    w.fringeCount = Math.max(0, w.fringeCount - 1)
    w.staticDirty = true
  }
}

/**
 * Updates tracked cards, star icicles (cards with >= 24 px room below), and tight-gap frost fringes.
 * Detects column changes, reorders, same-column rides/jolts, and shrinking free space.
 */
export function syncIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  rects: readonly CardRect[],
  opts?: { seed?: boolean | undefined; instantRemove?: boolean | undefined; rand?: (() => number) | undefined },
): void {
  const rand = opts?.rand ?? Math.random
  const prevById = w.cardById

  let movedCount = 0
  let flyingCount = 0
  for (const r of rects) {
    const prev = prevById.get(r.id)
    if (prev && Math.abs(r.left - prev.left) > 4) movedCount++
    if (!w.still && Math.abs(r.lift ?? 0) > 0.75) flyingCount++
  }
  const mass = opts?.seed === true || movedCount > MASS_LIMIT || flyingCount > MASS_LIMIT
  const reordered = mass || w.still ? new Set<string>() : findReorderedCards(prevById, rects)

  const colRank = new Map<CardCol, number>()
  const sortedForOrder = [...rects].sort((a, b) => a.top - b.top)
  const orderById = new Map<string, number>()
  for (const r of sortedForOrder) {
    const col = r.col ?? 'idle'
    const n = colRank.get(col) ?? 0
    orderById.set(r.id, n)
    colRank.set(col, n + 1)
  }

  const nextCards: TrackedCard[] = []
  const nextById = new Map<string, TrackedCard>()
  const nextRectById = new Map<string, CardRect>()
  for (const r of rects) {
    if (r.width < 20 || r.height === undefined || r.height < 10) continue
    const col = r.col ?? 'idle'
    const lift = w.still || mass ? 0 : (r.lift ?? 0)
    const slide = w.still || mass ? 0 : (r.slide ?? 0)
    const prev = prevById.get(r.id)
    let rideFromX = 0
    let rideFromY = 0
    let rideT = 0
    let riding = false
    if (!w.still && !mass && (Math.abs(lift) > 0.75 || Math.abs(slide) > 0.75)) {
      rideFromX = slide
      rideFromY = lift
      rideT = 0
      riding = true
    } else if (
      !w.still &&
      !mass &&
      prev &&
      col === prev.col &&
      Math.abs(r.top - prev.top) > 1 &&
      !reordered.has(r.id)
    ) {
      const prevVisualY = prev.top + prev.offsetY
      const dy = prevVisualY - r.top
      if (Math.abs(dy) > 0.75) {
        rideFromY = dy
        rideT = 0
        riding = true
      }
    }
    const card: TrackedCard = {
      id: r.id,
      col,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      bottom: r.top + r.height,
      order: orderById.get(r.id) ?? 0,
      rideFromX,
      rideFromY,
      rideT,
      offsetX: 0,
      offsetY: 0,
      velX: 0,
      velY: 0,
      accX: 0,
      accY: 0,
      riding,
      icicleHead: -1,
      fringeSlot: -1,
    }
    if (riding) computeRideKinematics(card)
    nextCards.push(card)
    nextById.set(card.id, card)
    nextRectById.set(card.id, r)
  }

  w.cards = nextCards
  w.cardById = nextById

  if (mass) {
    for (let i = 0; i < MAX_FALLING; i++) {
      const f = w.falling[i]
      if (f) f.active = false
    }
    w.fallingCount = 0
    for (let i = 0; i < MAX_SHARDS; i++) {
      const s = w.shards[i]
      if (s) s.active = false
    }
    w.shardCount = 0
    for (let i = 0; i < MAX_DRIPS; i++) {
      const d = w.drips[i]
      if (d) d.active = false
    }
    w.dripCount = 0
    for (let i = 0; i < MAX_SPLASHES; i++) {
      const sp = w.splashes[i]
      if (sp) sp.active = false
    }
    w.splashCount = 0
    for (let i = 0; i < MAX_STUCK; i++) {
      const st = w.stuck[i]
      if (st) st.active = false
    }
    w.stuckCount = 0
  }

  // Update existing star icicles.
  const cardHasStars = new Set<string>()
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = nextById.get(ic.cardId)
    if (!card) {
      if (
        !w.still &&
        !mass &&
        !opts?.instantRemove &&
        ic.phase === 'attached' &&
        ic.length > ic.fullLength * LONG_ICICLE_RATIO
      ) {
        snapIcicle(w, snow, ic, 0, 0, rand, true)
      } else {
        ic.active = false
        ic.isDynamic = false
        w.aliveCount = Math.max(0, w.aliveCount - 1)
      }
      w.staticDirty = true
      continue
    }

    cardHasStars.add(card.id)
    const prev = prevById.get(card.id)
    const rect = nextRectById.get(card.id)
    if (!rect) continue
    const newRootX = card.left + ic.offsetX
    const newRootY = card.bottom
    const changedCol = prev !== undefined && (prev.col !== card.col || Math.abs(prev.left - card.left) > 4)
    const wasReordered = reordered.has(card.id)

    ic.col = card.col
    ic.rootX = newRootX
    ic.rootY = newRootY
    ic.drawX = newRootX + card.offsetX
    ic.drawY = newRootY + card.offsetY

    if (mass || w.still) {
      ic.swingAngle = 0
      ic.swingVel = 0
      ic.pushWobble = false
      ic.isDynamic = false
      if (ic.phase !== 'attached') {
        ic.phase = 'attached'
        ic.crackTimer = 0
      }
      if (opts?.seed) {
        const cap = freeSpaceUnder(w, snow, newRootX, newRootY)
        const fill = initialSeedFill(card.col, {
          offsetX: ic.offsetX,
          fullLength: ic.fullLength,
          baseWidth: ic.baseWidth,
          breakLength: ic.breakLength,
          growRate: ic.growRate,
          seed: ic.seed,
          seedFill: ic.length > 0 ? ic.length / ic.fullLength : 0.5,
        })
        ic.length = Math.min(cap, ic.fullLength * fill)
      }
      w.staticDirty = true
      continue
    }

    if ((changedCol || wasReordered) && ic.phase !== 'melting') {
      const { vx, vy } = handoffVelocity(prev, rect.lift ?? 0, rect.slide ?? 0)
      if (ic.length > ic.fullLength * LONG_ICICLE_RATIO) {
        snapIcicle(w, snow, ic, vx, vy, rand, false)
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
      } else if (ic.length > 0.5) {
        startMelt(ic)
      } else {
        ic.length = 0
      }
      w.staticDirty = true
      continue
    }

    if (card.riding && ic.phase === 'attached') {
      const jump = Math.hypot(card.rideFromX, card.rideFromY)
      const prevSpeed = prev?.riding ? Math.hypot(prev.velX, prev.velY) : 0
      if ((jump >= JOLT_SNAP_PX || prevSpeed >= JOLT_VEL_THRESHOLD) && ic.length > ic.fullLength * LONG_ICICLE_RATIO) {
        const { vx, vy } = handoffVelocity(prev, card.rideFromY, card.rideFromX)
        snapIcicle(w, snow, ic, vx, vy, rand, false)
        w.staticDirty = true
        continue
      }
      const kick = clamp((card.rideFromY * 0.035 + card.rideFromX * 0.025) * ic.swingSign, -4.5, 4.5)
      ic.swingVel += kick
      ic.pushWobble = false
      ic.isDynamic = true
      w.staticDirty = true
    } else if (!card.riding) {
      resetDynamicForCard(w, card.id)
    }
  }

  // Update existing tight-gap frost fringes.
  const cardHasFringe = new Set<string>()
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = nextById.get(fr.cardId)
    if (!card) {
      fr.active = false
      fr.isDynamic = false
      w.fringeCount = Math.max(0, w.fringeCount - 1)
      w.staticDirty = true
      continue
    }
    cardHasFringe.add(card.id)
    const prev = prevById.get(card.id)
    const changedCol = prev !== undefined && (prev.col !== card.col || Math.abs(prev.left - card.left) > 4)
    const wasReordered = reordered.has(card.id)
    fr.col = card.col
    fr.rootX = card.left + CARD_EDGE_INSET
    fr.rootY = card.bottom
    fr.width = Math.max(16, card.width - CARD_EDGE_INSET * 2)
    fr.drawX = fr.rootX + card.offsetX
    fr.drawY = fr.rootY + card.offsetY

    if (mass || w.still) {
      fr.melting = false
      fr.isDynamic = false
      if (opts?.seed || mass) {
        fr.chipMask = 0
        fr.regrowCooldown = 0
        fr.chipRegrowAcc = 0
      }
      if (opts?.seed) fr.progress = initialFringeProgress(card.col, fr.seed)
      w.staticDirty = true
      continue
    }

    if ((changedCol || wasReordered) && !fr.melting) {
      startFringeMelt(fr)
      w.staticDirty = true
    } else if (card.riding) {
      fr.isDynamic = true
      w.staticDirty = true
    } else if (!card.riding) {
      resetDynamicForCard(w, card.id)
    }
  }

  // Enforce shrinking free space across attached star icicles BEFORE switching card modes.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.phase !== 'attached' || ic.length <= 0) continue
    const cap = freeSpaceUnder(w, snow, ic.rootX, ic.rootY)
    if (ic.length > cap + 2) {
      if (!w.still && !mass && ic.length >= 8) {
        const hit = physicalSurfaceBelow(w, snow, ic.rootX, ic.rootY + 1)
        const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : ic.rootY + cap
        shatterAt(
          w,
          snow,
          ic.rootX,
          sy,
          hit.kind,
          hit.heapDepthPx,
          ic.length,
          ic.baseWidth,
          ic.swingAngle,
          0,
          ic.seed,
          rand,
        )
        ic.length = Math.min(2, cap)
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
        ic.drawnLen = -1
      } else {
        ic.length = cap
      }
      w.staticDirty = true
    }
  }

  // Match each card's attachment to room below: >= 24 px gets 2..4 star icicles, tight gaps get frost fringe.
  for (const card of nextCards) {
    const room = cardFreeRoom(w, snow, card)
    if (room >= STAR_MIN_SPACE_PX) {
      if (cardHasFringe.has(card.id)) clearCardFringe(w, card.id)
      if (cardHasStars.has(card.id) || w.aliveCount >= MAX_ICICLES) continue
      const specs = seedSpecsForCard(card.id, card.width, room)
      for (let k = 0; k < specs.length && w.aliveCount < MAX_ICICLES; k++) {
        const spec = specs[k]
        if (!spec) continue
        let slot = -1
        for (let i = 0; i < MAX_ICICLES; i++) {
          if (!w.icicles[i]?.active) {
            slot = i
            break
          }
        }
        const ic = slot >= 0 ? w.icicles[slot] : undefined
        if (!ic) break
        const rootX = card.left + spec.offsetX
        const rootY = card.bottom
        const cap = freeSpaceUnder(w, snow, rootX, rootY)
        const fill = opts?.seed || w.still ? initialSeedFill(card.col, spec) : card.col === 'work' ? 0 : 0.08
        const len = Math.min(cap, spec.fullLength * fill)

        ic.active = true
        ic.id = `${card.id}#${k}`
        ic.cardId = card.id
        ic.col = card.col
        ic.seed = spec.seed
        ic.offsetX = spec.offsetX
        ic.rootX = rootX
        ic.rootY = rootY
        ic.drawX = rootX + card.offsetX
        ic.drawY = rootY + card.offsetY
        ic.length = len
        ic.fullLength = spec.fullLength
        ic.baseWidth = spec.baseWidth
        ic.breakLength = spec.breakLength
        ic.growRate = spec.growRate
        ic.phase = 'attached'
        ic.crackTimer = 0
        ic.meltAge = 0
        ic.meltDuration = MELT_SHORT_SEC
        ic.meltStartLen = 0
        ic.meltDropsLeft = 0
        ic.swingAngle = 0
        ic.swingVel = 0
        ic.swingSign = (mix(spec.seed, 99) & 1) === 0 ? 1 : -1
        ic.dripCooldown = 12 + unit(mix(spec.seed, 101)) * 38
        ic.glintCooldown = 10 + unit(mix(spec.seed, 102)) * 30
        ic.glintProgress = 0
        ic.regrowCooldown = 0
        ic.drawnLen = -1
        ic.isDynamic = card.riding
        ic.pushWobble = false
        w.aliveCount++
        w.staticDirty = true
      }
      continue
    }

    // Tight gap (< 24 px): clear any short/broken star icicles and keep/seed a frost fringe on ~40% of cards.
    if (cardHasStars.has(card.id)) {
      let anyFallingOrMelting = false
      for (let i = 0; i < MAX_ICICLES; i++) {
        const ic = w.icicles[i]
        if (ic?.active && ic.cardId === card.id && ic.phase !== 'attached') {
          anyFallingOrMelting = true
          break
        }
      }
      if (!anyFallingOrMelting) clearCardStarIcicles(w, card.id)
    }
    if (cardHasFringe.has(card.id) || !shouldHaveFringe(card.id) || w.fringeCount >= MAX_FRINGES) continue
    const gap = rawGapUnder(w, snow, card)
    const maxToothPx = clamp(Math.floor(gap - 1), FRINGE_MIN_PX, FRINGE_MAX_PX)
    const width = card.width - CARD_EDGE_INSET * 2
    if (width < 20) continue
    let slot = -1
    for (let i = 0; i < MAX_FRINGES; i++) {
      if (!w.fringes[i]?.active) {
        slot = i
        break
      }
    }
    const fr = slot >= 0 ? w.fringes[slot] : undefined
    if (!fr) break
    const seed = mix(hashString(card.id), 77)
    fr.active = true
    fr.cardId = card.id
    fr.col = card.col
    fr.seed = seed
    fr.rootX = card.left + CARD_EDGE_INSET
    fr.rootY = card.bottom
    fr.drawX = fr.rootX + card.offsetX
    fr.drawY = fr.rootY + card.offsetY
    fr.width = width
    fr.maxToothPx = maxToothPx
    fr.progress = opts?.seed || w.still ? initialFringeProgress(card.col, seed) : card.col === 'work' ? 0 : 0.25
    fr.melting = false
    fr.meltAge = 0
    fr.meltStart = 0
    fr.drawnStep = -1
    fr.isDynamic = card.riding
    fr.chipMask = 0
    fr.regrowCooldown = 0
    fr.chipRegrowAcc = 0
    w.fringeCount++
    w.staticDirty = true
  }

  // Rebuild per-card spatial index for zero-allocation pointer hit-testing and swipes.
  w.icicleNext.fill(-1)
  for (let i = MAX_ICICLES - 1; i >= 0; i--) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = nextById.get(ic.cardId)
    if (!card) continue
    w.icicleNext[i] = card.icicleHead
    card.icicleHead = i
  }
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = nextById.get(fr.cardId)
    if (card) card.fringeSlot = i
  }
}

// ------------------------------------------------------------------ simulation step

function stepPendulum(ic: Icicle, accY: number, accX: number, dt: number, damping = PENDULUM_DAMPING): void {
  const omega = (2 * Math.PI) / PENDULUM_RESPONSE
  const k = omega * omega
  const c = 2 * damping * omega
  const drive = (accY * 0.0014 * ic.swingSign + accX * 0.0022) / Math.max(12, ic.length * 0.5)
  for (let left = dt; left > 0; left -= 1 / 240) {
    const h = Math.min(left, 1 / 240)
    const force = -k * ic.swingAngle - c * ic.swingVel + drive
    ic.swingVel += force * h
    ic.swingAngle += ic.swingVel * h
  }
  ic.swingAngle = clamp(ic.swingAngle, -0.65, 0.65)
}

/**
 * Advances star icicles, frost fringes, drips, falling pieces, shards, and stuck icicles by `dtSeconds`.
 * Returns the number of shatters that occurred in this step (used for optional glass tinkle).
 */
export function stepIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  dtSeconds: number,
  opts?: { allowSpawns?: boolean | undefined; rand?: (() => number) | undefined },
): number {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0 || w.still) return 0
  const rand = opts?.rand ?? Math.random
  const allowSpawns = opts?.allowSpawns !== false
  let shatters = 0

  // 1. Advance card FLIP rides cleanly with analytical spring kinematics.
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c?.riding) continue
    c.rideT += dt
    computeRideKinematics(c)
    if (Math.abs(c.offsetX) < 0.35 && Math.abs(c.offsetY) < 0.35 && Math.abs(c.velX) < 4 && Math.abs(c.velY) < 4) {
      c.offsetX = 0
      c.offsetY = 0
      c.velX = 0
      c.velY = 0
      c.accX = 0
      c.accY = 0
      c.riding = false
    }
  }

  // 2. Step attached star icicles (riding, pendulum, cracking, melting, glints).
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = w.cardById.get(ic.cardId)
    const prevDyn = ic.isDynamic
    if (card) {
      ic.drawX = ic.rootX + card.offsetX
      ic.drawY = ic.rootY + card.offsetY
      if (card.riding || Math.abs(ic.swingAngle) > 0.003 || Math.abs(ic.swingVel) > 0.02) {
        const damping = ic.pushWobble && !card.riding ? PUSH_WOBBLE_DAMPING : PENDULUM_DAMPING
        stepPendulum(ic, card.accY, card.accX, dt, damping)
        if (!card.riding && Math.abs(ic.swingAngle) <= 0.003 && Math.abs(ic.swingVel) <= 0.02) {
          ic.swingAngle = 0
          ic.swingVel = 0
          ic.pushWobble = false
        }
      }
    }

    if (ic.glintProgress > 0) {
      ic.glintProgress += dt * 1.45
      if (ic.glintProgress >= 1) ic.glintProgress = 0
    }

    if (ic.phase === 'cracking') {
      ic.crackTimer -= dt
      if (ic.crackTimer <= 0) {
        const vx = card ? card.velX : 0
        const vy = card ? card.velY : 0
        shatters += snapIcicle(w, snow, ic, vx, vy, rand, false)
        continue
      }
    } else if (ic.phase === 'melting') {
      ic.meltAge += dt
      const t = clamp(ic.meltAge / Math.max(0.05, ic.meltDuration), 0, 1)
      if (ic.meltDropsLeft > 0 && t >= (ic.meltDropsLeft === 2 ? 0.25 : 0.65)) {
        ic.meltDropsLeft--
        spawnDrip(w, ic, true)
      }
      ic.length = ic.meltStartLen * (1 - t)
      if (t >= 1) {
        ic.length = 0
        ic.phase = 'attached'
        ic.regrowCooldown = REGROW_COOLDOWN_SEC
        ic.isDynamic = false
        ic.drawnLen = -1
        w.staticDirty = true
        continue
      }
    }

    const nextDyn =
      ic.phase !== 'attached' ||
      (card?.riding ?? false) ||
      Math.abs(ic.swingAngle) > 0.003 ||
      Math.abs(ic.swingVel) > 0.02
    if (nextDyn !== prevDyn) {
      ic.isDynamic = nextDyn
      w.staticDirty = true
    }
  }

  // 2b. Step tight-gap frost fringes (riding and short melts).
  for (let i = 0; i < MAX_FRINGES; i++) {
    const fr = w.fringes[i]
    if (!fr?.active) continue
    const card = w.cardById.get(fr.cardId)
    const prevDyn = fr.isDynamic
    if (card) {
      fr.drawX = fr.rootX + card.offsetX
      fr.drawY = fr.rootY + card.offsetY
    }
    if (fr.melting) {
      fr.meltAge += dt
      const t = clamp(fr.meltAge / MELT_SHORT_SEC, 0, 1)
      fr.progress = fr.meltStart * (1 - t)
      if (t >= 1) {
        fr.progress = 0
        fr.melting = false
        fr.isDynamic = false
        fr.chipMask = 0
        fr.regrowCooldown = 0
        fr.chipRegrowAcc = 0
        fr.drawnStep = -1
        w.staticDirty = true
        continue
      }
    }
    const nextDyn = fr.melting || (card?.riding ?? false)
    if (nextDyn !== prevDyn) {
      fr.isDynamic = nextDyn
      w.staticDirty = true
    }
  }

  // 3. Throttled growth, work melting, shrinking-space check, and rare drips/glints (~2 Hz).
  w.growthAcc += dt
  if (w.growthAcc >= GROWTH_TICK_SEC) {
    const dtGrowth = w.growthAcc
    w.growthAcc = 0
    const viewTop = snow.viewY - VIEW_MARGIN_PX
    const viewBottom = snow.height > 0 ? snow.viewY + snow.height + VIEW_MARGIN_PX : Infinity

    if (w.stuckCount > 0) w.staticDirty = true

    for (let i = 0; i < MAX_ICICLES; i++) {
      const ic = w.icicles[i]
      if (!ic?.active || ic.phase !== 'attached') continue
      if (snow.height > 0 && (ic.rootY + ic.fullLength < viewTop || ic.rootY > viewBottom)) continue

      if (ic.regrowCooldown > 0) {
        ic.regrowCooldown = Math.max(0, ic.regrowCooldown - dtGrowth)
      }

      const cap = freeSpaceUnder(w, snow, ic.rootX, ic.rootY)
      if (ic.length > cap + 2) {
        if (ic.length >= 8) {
          const hit = physicalSurfaceBelow(w, snow, ic.rootX, ic.rootY + 1)
          const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : ic.rootY + cap
          if (
            shatterAt(
              w,
              snow,
              ic.rootX,
              sy,
              hit.kind,
              hit.heapDepthPx,
              ic.length,
              ic.baseWidth,
              ic.swingAngle,
              0,
              ic.seed,
              rand,
            )
          ) {
            shatters++
          }
          ic.length = Math.min(2, cap)
          ic.regrowCooldown = REGROW_COOLDOWN_SEC
          ic.drawnLen = -1
          w.staticDirty = true
        } else {
          ic.length = cap
          if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
        }
        continue
      }

      if (ic.col === 'work') {
        if (ic.length > 0) {
          ic.length = Math.max(0, ic.length - WORK_MELT_RATE * dtGrowth)
          if (allowSpawns && ic.length > 4 && rand() < 0.14) spawnDrip(w, ic, true)
          if (ic.length <= 0.5) ic.length = 0
          if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
        }
        continue
      }

      if (allowSpawns && ic.regrowCooldown <= 0) {
        const rate = ic.growRate * ICICLE_STATE_RATE[ic.col] * w.growthScale
        const maxLen = Math.min(cap, ic.breakLength + 0.5)
        if (rate > 0 && ic.length < maxLen) {
          ic.length = Math.min(maxLen, ic.length + rate * dtGrowth)
          if (Math.round(ic.length) !== ic.drawnLen) w.staticDirty = true
        }
        if (ic.length >= ic.breakLength) {
          ic.phase = 'cracking'
          ic.crackTimer = CRACK_SHIVER_SEC
          ic.isDynamic = true
          w.staticDirty = true
          continue
        }
      }

      if (allowSpawns && ic.length >= 10) {
        const dripScale = Math.min(10, w.growthScale)
        ic.dripCooldown -= dtGrowth * dripScale
        if (ic.dripCooldown <= 0) {
          ic.dripCooldown = 18 + rand() * 37
          spawnDrip(w, ic, false)
        }
        ic.glintCooldown -= dtGrowth
        if (ic.glintCooldown <= 0 && ic.glintProgress === 0) {
          ic.glintCooldown = 18 + rand() * 27
          ic.glintProgress = 0.01
        }
      }
    }

    for (let i = 0; i < MAX_FRINGES; i++) {
      const fr = w.fringes[i]
      if (!fr?.active || fr.melting) continue
      if (snow.height > 0 && (fr.rootY + fr.maxToothPx < viewTop || fr.rootY > viewBottom)) continue
      if (fr.col === 'work') {
        if (fr.progress > 0) {
          fr.progress = Math.max(0, fr.progress - 0.35 * dtGrowth)
          if (fr.progress === 0) {
            fr.chipMask = 0
            fr.regrowCooldown = 0
            fr.chipRegrowAcc = 0
          }
          if (Math.round(fr.progress * 10) !== fr.drawnStep) w.staticDirty = true
        }
      } else {
        if (allowSpawns && fr.chipMask !== 0) {
          if (fr.regrowCooldown > 0) {
            fr.regrowCooldown = Math.max(0, fr.regrowCooldown - dtGrowth)
          } else {
            fr.chipRegrowAcc += dtGrowth * 0.12 * ICICLE_STATE_RATE[fr.col] * w.growthScale
            while (fr.chipRegrowAcc >= 1 && fr.chipMask !== 0) {
              fr.chipMask = (fr.chipMask & (fr.chipMask - 1)) >>> 0
              fr.chipRegrowAcc -= 1
              fr.drawnStep = -1
              w.staticDirty = true
            }
          }
        }
        if (allowSpawns && fr.progress < 1) {
          fr.progress = Math.min(1, fr.progress + 0.008 * ICICLE_STATE_RATE[fr.col] * w.growthScale * dtGrowth)
          if (Math.round(fr.progress * 10) !== fr.drawnStep) w.staticDirty = true
        }
      }
    }
  }

  // 4. Step falling icicles under gravity and check impact.
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = w.falling[i]
    if (!f?.active) continue
    const prevY = f.cy + Math.cos(f.angle) * f.length * 0.5
    f.age += dt
    f.vy += GRAVITY * dt
    f.vx *= Math.max(0, 1 - 0.35 * dt)
    f.cx += f.vx * dt
    f.cy += f.vy * dt
    f.angle += f.angularVel * dt
    const tipY = f.cy + Math.abs(Math.cos(f.angle)) * (f.length * 0.5)
    const hit = surfaceBelow(w, snow, f.cx, Math.min(prevY, f.originBottomY))
    if (tipY >= hit.surfaceY || f.age > 4) {
      const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : tipY
      f.active = false
      w.fallingCount = Math.max(0, w.fallingCount - 1)
      if (shatterAt(w, snow, f.cx, sy, hit.kind, hit.heapDepthPx, f.length, f.baseWidth, f.angle, f.vx, f.seed, rand)) {
        shatters++
      }
    }
  }

  // 5. Step shards (spin, bounce once or twice, fade out within ~1.2 s).
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = w.shards[i]
    if (!s?.active) continue
    s.age += dt
    if (s.age >= s.life) {
      s.active = false
      w.shardCount = Math.max(0, w.shardCount - 1)
      continue
    }
    s.vy += GRAVITY * dt
    s.x += s.vx * dt
    s.y += s.vy * dt
    s.angle += s.angularVel * dt
    if (s.y >= s.surfaceY && s.vy > 0) {
      s.y = s.surfaceY
      if (s.bouncesLeft > 0) {
        s.bouncesLeft--
        s.vy = -s.vy * 0.42
        s.vx *= 0.72
        s.angularVel *= 0.65
      } else {
        s.vy = 0
        s.vx *= 0.85
        s.angularVel = 0
      }
    }
  }

  // 6. Step drips (swell at tip -> fall -> splash on surface below).
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (!d?.active) continue
    d.age += dt
    if (d.phase === 'swell') {
      const ic = d.icicleSlot >= 0 ? w.icicles[d.icicleSlot] : undefined
      if (!ic?.active || ic.length < 4) {
        d.active = false
        w.dripCount = Math.max(0, w.dripCount - 1)
        continue
      }
      d.x = ic.drawX - Math.sin(ic.swingAngle) * ic.length
      d.y = ic.drawY + Math.cos(ic.swingAngle) * ic.length
      const t = clamp(d.age / d.swellDuration, 0, 1)
      d.radius = 0.8 + t * 1.4
      if (t >= 1) {
        d.phase = 'fall'
        d.vy = 18
        d.originBottomY = d.y
      }
    } else {
      d.vy += DRIP_GRAVITY * dt
      d.y += d.vy * dt
      const hit = surfaceBelow(w, snow, d.x, d.originBottomY)
      if (d.y >= hit.surfaceY || d.age > 3) {
        const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : d.y
        d.active = false
        w.dripCount = Math.max(0, w.dripCount - 1)
        spawnSplash(w, d.x, sy, (d.x * 13 + sy * 7) | 0)
      }
    }
  }

  // 7. Step splashes.
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = w.splashes[i]
    if (!sp?.active) continue
    sp.age += dt
    if (sp.age >= sp.life) {
      sp.active = false
      w.splashCount = Math.max(0, w.splashCount - 1)
    }
  }

  // 8. Step rare stuck icicles melting in a heap.
  for (let i = 0; i < MAX_STUCK; i++) {
    const st = w.stuck[i]
    if (!st?.active) continue
    st.age += dt
    if (st.age >= st.life) {
      st.active = false
      w.stuckCount = Math.max(0, w.stuckCount - 1)
      w.staticDirty = true
    }
  }

  return shatters
}

// ------------------------------------------------------------------ pointer hit test & swipe

let clipLo = 0
let clipHi = 1

function clipRange(a: number, b: number, lo: number, hi: number): boolean {
  const d = b - a
  if (Math.abs(d) < 1e-6) {
    if (a < lo || a > hi) return false
    clipLo = 0
    clipHi = 1
    return true
  }
  let t0 = (lo - a) / d
  let t1 = (hi - a) / d
  if (t0 > t1) {
    const tmp = t0
    t0 = t1
    t1 = tmp
  }
  clipLo = t0 > 0 ? t0 : 0
  clipHi = t1 < 1 ? t1 : 1
  return clipLo <= clipHi
}

function pointInAnyCard(w: IcicleWorld, contentX: number, contentY: number): boolean {
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    const left = c.left + c.offsetX
    const top = c.top + c.offsetY
    if (contentX >= left && contentX <= left + c.width && contentY >= top && contentY <= top + c.height) {
      return true
    }
  }
  return false
}

function icicleHitHalfW(ic: Icicle, localY: number): number {
  const t = clamp(localY / Math.max(1, ic.length), 0, 1)
  const growFrac = Math.min(1, ic.length / Math.max(1, ic.fullLength))
  const drawWidth = ic.baseWidth * (0.45 + 0.55 * growFrac)
  return Math.max(HIT_MIN_WIDTH_PX * 0.5, drawWidth * 0.5 * (1 - t) ** 1.32 + HIT_PAD_PX)
}

function chipIcicle(w: IcicleWorld, snow: SnowWorld, ic: Icicle, vx: number, vy: number, rand: () => number): number {
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = w.drips[i]
    if (d?.active && d.icicleSlot === ic.slot && d.phase === 'swell') {
      d.active = false
      w.dripCount = Math.max(0, w.dripCount - 1)
    }
  }
  const hitY = ic.drawY + ic.length * 0.5
  const hit = surfaceBelow(w, snow, ic.drawX, ic.drawY)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : ic.drawY + ic.length + 24
  const count = Math.round(3 + clamp(ic.length / 18, 0, 1) * 4)
  spawnChipShards(w, ic.drawX, hitY, count, vx, vy, sy, rand)
  ic.length = 0
  ic.phase = 'attached'
  ic.crackTimer = 0
  ic.swingAngle = 0
  ic.swingVel = 0
  ic.pushWobble = false
  ic.glintProgress = 0
  ic.regrowCooldown = REGROW_COOLDOWN_SEC
  ic.drawnLen = -1
  ic.isDynamic = false
  w.staticDirty = true
  return 1
}

function chipFringeSpan(
  w: IcicleWorld,
  snow: SnowWorld,
  fr: FrostFringe,
  spanMinX: number,
  spanMaxX: number,
  vx: number,
  vy: number,
  rand: () => number,
): number {
  if (fr.melting || fr.progress <= 0.05 || fr.width <= 0) return 0
  const clampedMin = Math.max(fr.drawX, spanMinX)
  const clampedMax = Math.min(fr.drawX + fr.width, spanMaxX)
  if (clampedMax <= clampedMin) return 0
  const b0 = clamp(Math.floor(((clampedMin - fr.drawX) / fr.width) * FRINGE_BUCKETS), 0, FRINGE_BUCKETS - 1)
  const b1 = clamp(Math.floor(((clampedMax - fr.drawX) / fr.width) * FRINGE_BUCKETS), 0, FRINGE_BUCKETS - 1)
  let mask = 0
  for (let b = b0; b <= b1; b++) mask = (mask | (1 << b)) >>> 0
  const newlyChipped = (mask & ~fr.chipMask) >>> 0
  if (newlyChipped === 0) return 0
  fr.chipMask = (fr.chipMask | newlyChipped) >>> 0
  fr.regrowCooldown = REGROW_COOLDOWN_SEC
  fr.drawnStep = -1
  w.staticDirty = true

  let bits = 0
  let m = newlyChipped
  while (m !== 0) {
    m = (m & (m - 1)) >>> 0
    bits++
  }
  const hitX = (clampedMin + clampedMax) * 0.5
  const hitY = fr.drawY + Math.min(3, fr.maxToothPx * 0.5)
  const hit = surfaceBelow(w, snow, hitX, fr.drawY + 1)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : hitY + 24
  const count = Math.min(8, Math.max(3, Math.ceil(bits * 1.2)))
  spawnChipShards(w, hitX, hitY, count, vx, vy, sy, rand)
  return 1
}

/**
 * Returns the closest visible star icicle hit at `(contentX, contentY)` strictly outside every
 * card rect, or null when reduced motion is active or the point falls inside a card.
 */
export function hitTestIcicle(w: IcicleWorld, contentX: number, contentY: number): Icicle | null {
  if (w.still || pointInAnyCard(w, contentX, contentY)) return null
  let best: Icicle | null = null
  let bestDist = Infinity
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || c.icicleHead < 0) continue
    const cardLeft = c.left + c.offsetX
    const cardBottom = c.bottom + c.offsetY
    if (
      contentY < cardBottom ||
      contentY > cardBottom + BAND_STAR_H ||
      contentX < cardLeft - SWIPE_BAND_X_PAD ||
      contentX > cardLeft + c.width + SWIPE_BAND_X_PAD
    ) {
      continue
    }
    for (let slot = c.icicleHead; slot >= 0; slot = w.icicleNext[slot] ?? -1) {
      const ic = w.icicles[slot]
      if (!ic?.active || (ic.phase !== 'attached' && ic.phase !== 'cracking')) continue
      if (ic.length < MIN_HIT_LEN) continue
      const dx = contentX - ic.drawX
      const dy = contentY - ic.drawY
      const cos = Math.cos(-ic.swingAngle)
      const sin = Math.sin(-ic.swingAngle)
      const lx = dx * cos - dy * sin
      const ly = dx * sin + dy * cos
      if (ly < 0 || ly > ic.length + HIT_PAD_PX) continue
      const dist = Math.abs(lx)
      if (dist <= icicleHitHalfW(ic, ly) && dist < bestDist) {
        best = ic
        bestDist = dist
      }
    }
  }
  return best
}

/**
 * Returns the frost fringe hit at `(contentX, contentY)` outside cards when unchipped teeth exist
 * around the point, or null otherwise.
 */
export function hitTestFringe(w: IcicleWorld, contentX: number, contentY: number): FrostFringe | null {
  if (w.still || pointInAnyCard(w, contentX, contentY)) return null
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || c.fringeSlot < 0) continue
    const fr = w.fringes[c.fringeSlot]
    if (!fr?.active || fr.melting || fr.progress <= 0.05 || fr.width <= 0) continue
    if (contentY <= fr.drawY || contentY > fr.drawY + fr.maxToothPx + HIT_PAD_PX) continue
    if (contentX < fr.drawX - HIT_PAD_PX || contentX > fr.drawX + fr.width + HIT_PAD_PX) continue
    const b0 = clamp(
      Math.floor(((contentX - FRINGE_CLICK_RADIUS - fr.drawX) / fr.width) * FRINGE_BUCKETS),
      0,
      FRINGE_BUCKETS - 1,
    )
    const b1 = clamp(
      Math.floor(((contentX + FRINGE_CLICK_RADIUS - fr.drawX) / fr.width) * FRINGE_BUCKETS),
      0,
      FRINGE_BUCKETS - 1,
    )
    let mask = 0
    for (let b = b0; b <= b1; b++) mask = (mask | (1 << b)) >>> 0
    if ((~fr.chipMask & mask) >>> 0 !== 0) return fr
  }
  return null
}

/** Snaps or chips a star icicle or frost fringe patch at `(contentX, contentY)` if hit outside cards. */
export function tapSnapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  contentX: number,
  contentY: number,
  rand: () => number = Math.random,
): boolean {
  const ic = hitTestIcicle(w, contentX, contentY)
  if (ic) {
    const vx = (contentX - ic.drawX < 0 ? 1 : -1) * (24 + rand() * 24)
    if (ic.length > ic.fullLength * LONG_ICICLE_RATIO) {
      snapIcicle(w, snow, ic, vx, 20, rand, false, undefined, MAX_HANDOFF_SPEED, true)
    } else {
      chipIcicle(w, snow, ic, vx, 10, rand)
    }
    return true
  }
  const fr = hitTestFringe(w, contentX, contentY)
  if (fr) {
    return chipFringeSpan(w, snow, fr, contentX - FRINGE_CLICK_RADIUS, contentX + FRINGE_CLICK_RADIUS, 0, 10, rand) > 0
  }
  return false
}

/**
 * Sweeps a pointer segment `(x0, y0) -> (x1, y1)` over `dtSeconds` in board content space.
 * Fast swipes snap long icicles with the pointer's velocity and spin; slow pushes bend and wobble
 * them on their pendulum spring (or snap past PUSH_SNAP_ANGLE); short icicles and frost fringes chip.
 * Returns the number of icicles/fringe spans broken off (used for rate-limited glass tinkle).
 */
export function swipeIcicles(
  w: IcicleWorld,
  snow: SnowWorld,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  dtSeconds: number,
  rand: () => number = Math.random,
): number {
  if (w.still) return 0
  const dx = x1 - x0
  const dy = y1 - y0
  const dist = Math.hypot(dx, dy)
  if (dist < 0.05) return 0
  const dt = clamp(dtSeconds, MIN_SWIPE_DT, MAX_SWIPE_DT)
  const vx = dx / dt
  const vy = dy / dt
  const speed = dist / dt
  if (speed < SWIPE_MIN_SPEED) return 0
  if (pointInAnyCard(w, x0, y0) && pointInAnyCard(w, x1, y1)) return 0

  const segMinX = x0 < x1 ? x0 : x1
  const segMaxX = x0 > x1 ? x0 : x1
  const segMinY = y0 < y1 ? y0 : y1
  const segMaxY = y0 > y1 ? y0 : y1
  let knocked = 0

  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c || (c.icicleHead < 0 && c.fringeSlot < 0)) continue
    const cardLeft = c.left + c.offsetX
    const cardBottom = c.bottom + c.offsetY
    const bandH = c.icicleHead >= 0 ? BAND_STAR_H : BAND_FRINGE_H
    if (segMaxY < cardBottom || segMinY > cardBottom + bandH) continue
    if (segMaxX < cardLeft - SWIPE_BAND_X_PAD || segMinX > cardLeft + c.width + SWIPE_BAND_X_PAD) continue

    for (let slot = c.icicleHead; slot >= 0; slot = w.icicleNext[slot] ?? -1) {
      const ic = w.icicles[slot]
      if (!ic?.active || (ic.phase !== 'attached' && ic.phase !== 'cracking')) continue
      if (ic.length < MIN_HIT_LEN) continue

      const cos = Math.cos(-ic.swingAngle)
      const sin = Math.sin(-ic.swingAngle)
      const dx0 = x0 - ic.drawX
      const dy0 = y0 - ic.drawY
      const dx1 = x1 - ic.drawX
      const dy1 = y1 - ic.drawY
      const lx0 = dx0 * cos - dy0 * sin
      const ly0 = dx0 * sin + dy0 * cos
      const lx1 = dx1 * cos - dy1 * sin
      const ly1 = dx1 * sin + dy1 * cos

      if (!clipRange(ly0, ly1, 0.5, ic.length + HIT_PAD_PX)) continue
      const sLo = clipLo
      const sHi = clipHi
      const dlx = lx1 - lx0
      const a = lx0 + sLo * dlx
      const b = lx0 + sHi * dlx
      let sHit: number
      if ((a <= 0 && b >= 0) || (a >= 0 && b <= 0)) {
        sHit = Math.abs(dlx) > 1e-6 ? clamp(-lx0 / dlx, sLo, sHi) : sLo
      } else {
        sHit = Math.abs(a) <= Math.abs(b) ? sLo : sHi
      }
      const hitLx = lx0 + sHit * dlx
      const hitLy = ly0 + sHit * (ly1 - ly0)
      if (Math.abs(hitLx) > icicleHitHalfW(ic, hitLy)) continue

      const hx = x0 + sHit * dx
      const hy = y0 + sHit * dy
      if (pointInAnyCard(w, hx, hy)) continue

      if (ic.length <= ic.fullLength * LONG_ICICLE_RATIO) {
        if (speed >= CHIP_SWIPE_MIN_SPEED) knocked += chipIcicle(w, snow, ic, vx, vy, rand)
        continue
      }

      const lever = clamp(hitLy / Math.max(8, ic.length), 0.3, 1)
      if (speed >= SWIPE_SNAP_SPEED) {
        // Canvas +angle swings the tip left (-sin(angle)), so rightward motion (vx > 0) spins negative.
        const spin =
          Math.abs(vx) >= 25
            ? clamp(ic.swingVel * 0.6 - (vx / Math.max(24, ic.length)) * 0.45 * lever, -9, 9)
            : (hitLx <= 0 ? -1 : 1) * clamp((speed / Math.max(24, ic.length)) * 0.25, 1.5, 5)
        snapIcicle(w, snow, ic, vx, vy, rand, false, spin, SWIPE_MAX_HANDOFF_SPEED, true)
        knocked++
        continue
      }

      const slowLever = clamp(hitLy / Math.max(8, ic.length), 0.35, 1)
      const pushDx = Math.abs(dx) >= Math.abs(dy) * 0.25 ? dx : (hitLx <= 0 ? 1 : -1) * dist * 0.6
      const pushSign = pushDx >= 0 ? -1 : 1
      const omega = (2 * Math.PI) / PENDULUM_RESPONSE
      const k = omega * omega
      const speedRatio = clamp(speed / SWIPE_SNAP_SPEED, 0, 1)
      const baseTarget = 0.36 * speedRatio * (0.65 + 0.35 * slowLever)
      const sameDir = ic.swingAngle * pushSign
      // Once bent past 0.28 rad in the push direction, continued pushing overcomes the spring and snaps it.
      const thetaTarget = sameDir > 0.28 ? sameDir + baseTarget * 1.15 : baseTarget
      const effDt = Math.min(dt, 0.06)
      ic.swingVel += pushSign * k * thetaTarget * effDt

      if (
        Math.abs(ic.swingAngle) >= PUSH_SNAP_ANGLE ||
        Math.abs(ic.swingAngle + ic.swingVel * 0.03) >= PUSH_SNAP_ANGLE
      ) {
        const fallbackDir = ic.swingAngle >= 0 ? -1 : 1
        const snapVx = Math.abs(vx) >= 20 ? vx : fallbackDir * 120
        const snapVy = Math.max(vy, 20)
        const spin = clamp(ic.swingVel * 0.75, -7, 7)
        snapIcicle(w, snow, ic, snapVx, snapVy, rand, false, spin, SWIPE_MAX_HANDOFF_SPEED, true)
        knocked++
      } else {
        ic.pushWobble = true
        if (!ic.isDynamic) {
          ic.isDynamic = true
          w.staticDirty = true
        }
      }
    }

    if (c.fringeSlot >= 0 && speed >= CHIP_SWIPE_MIN_SPEED) {
      const fr = w.fringes[c.fringeSlot]
      if (fr?.active && !fr.melting && fr.progress > 0.05) {
        if (clipRange(y0, y1, fr.drawY + 0.5, fr.drawY + fr.maxToothPx + HIT_PAD_PX)) {
          const sLo = clipLo
          const sHi = clipHi
          const ax = x0 + sLo * dx
          const bx = x0 + sHi * dx
          const mx = (ax + bx) * 0.5
          const my = y0 + (sLo + sHi) * 0.5 * dy
          const minX = ax < bx ? ax : bx
          const maxX = ax > bx ? ax : bx
          if (maxX >= fr.drawX - HIT_PAD_PX && minX <= fr.drawX + fr.width + HIT_PAD_PX && !pointInAnyCard(w, mx, my)) {
            knocked += chipFringeSpan(w, snow, fr, minX - 6, maxX + 6, vx, vy, rand)
          }
        }
      }
    }
  }

  return knocked
}

// Winter icicles (#1197): hanging under some cards, growing while still, snapping when too long,
// falling and shattering into shards and ice powder on the heaps or the floor below.
//
// Everything here is pure (no DOM) and all pools are pre-allocated in createIcicleWorld so a
// running frame never allocates. Attached icicles live in board content pixels and scroll with the
// cards on a static layer; only swinging, cracking, melting, falling, dripping, and shattering
// icicles draw into the viewport frame loop.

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
export const MAX_FALLING = 3
export const MAX_SHARDS = 64
export const MAX_DRIPS = 12
export const MAX_SPLASHES = 16
export const MAX_STUCK = 4
export const FAST_GROWTH_SCALE = 60

export const CARD_ICICLE_ODDS = 0.4
export const MIN_FULL_LEN = 18
export const MAX_FULL_LEN = 56
export const BREAK_RATIO_MIN = 0.85
export const BREAK_RATIO_MAX = 1.1
export const LONG_ICICLE_RATIO = 0.4

export const CRACK_SHIVER_SEC = 0.25
export const MELT_SHORT_SEC = 0.6
export const GROWTH_TICK_SEC = 0.5

export const PENDULUM_DAMPING = 0.8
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
const HIT_PAD_PX = 0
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

/**
 * Deterministic icicle layout along the bottom edge of a card: about 40% of cards get 1 to 4
 * icicles inside CARD_EDGE_INSET, never at the rounded corners.
 */
export function seedSpecsForCard(cardId: string, cardWidth: number): IcicleSpec[] {
  const margin = CARD_EDGE_INSET + 6
  const usable = cardWidth - margin * 2
  if (usable < 14) return []
  const salt = hashString(cardId)
  if (unit(mix(salt, 1)) >= CARD_ICICLE_ODDS) return []

  const rawCount = 1 + (mix(salt, 2) % 4)
  const count = Math.min(rawCount, Math.max(1, Math.floor(usable / 14)))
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

    const pad = Math.min(band * 0.2, 5)
    const offsetX = margin + band * i + pad + u0 * Math.max(1, band - pad * 2)
    const fullLength = MIN_FULL_LEN + u1 * (MAX_FULL_LEN - MIN_FULL_LEN)
    const baseWidth = clamp(4.5 + fullLength * 0.145 + (u2 - 0.5) * 1.8, 5.5, 13.5)
    const breakRatio = BREAK_RATIO_MIN + u3 * (BREAK_RATIO_MAX - BREAK_RATIO_MIN)
    const breakLength = fullLength * breakRatio
    // Full growth takes 10 to 25 minutes (600 to 1500 s) on a cold card.
    const growSeconds = 600 + u4 * 900
    const growRate = fullLength / growSeconds
    const seedFill = 0.3 + u5 * 0.5
    specs.push({ offsetX, fullLength, baseWidth, breakLength, growRate, seed, seedFill })
  }
  return specs
}

function initialSeedFill(col: CardCol, spec: IcicleSpec): number {
  if (col === 'done' || col === 'idle') return spec.seedFill
  if (col === 'ext' || col === 'me') return 0.1 + unit(mix(spec.seed, 9)) * 0.15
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
}

export interface SurfaceHit {
  surfaceY: number
  kind: SurfaceKind
  heapDepthPx: number
}

export interface IcicleWorld {
  icicles: Icicle[]
  falling: FallingIcicle[]
  shards: IceShard[]
  drips: WaterDrip[]
  splashes: DripSplash[]
  stuck: StuckIcicle[]
  aliveCount: number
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
    baseWidth: 6,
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
    falling,
    shards,
    drips,
    splashes,
    stuck,
    aliveCount: 0,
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
  if (dirty) w.staticDirty = true
}

/** Whether any dynamic motion needs to draw into the viewport overlay right now. */
export function iciclesHasDynamic(w: IcicleWorld): boolean {
  if (w.fallingCount > 0 || w.shardCount > 0 || w.dripCount > 0 || w.splashCount > 0) return true
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = at(w.icicles, i)
    if (ic?.active && (ic.isDynamic || ic.glintProgress > 0)) return true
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
  return false
}

// ------------------------------------------------------------------ surface lookup

function heapColumnAt(snow: SnowWorld, id: string, xPx: number): number {
  const ledge = snow.ledges.get(id)
  if (!ledge?.solid || snow.cols === 0) return 0
  const gx = clamp(Math.floor(xPx / CELL), ledge.x0, ledge.x1 - 1)
  return heapHeight(snow, ledge, gx) * CELL
}

/**
 * Finds the nearest physical surface below `startYPx` at horizontal coordinate `xPx`:
 * a card's heap or top edge, the floor drift, or the bottom of the viewport.
 */
export function surfaceBelow(w: IcicleWorld, snow: SnowWorld, xPx: number, startYPx: number): SurfaceHit {
  const hit = w.surfaceHit
  let bestY = snow.height > 0 ? snow.viewY + snow.height : Infinity
  let bestKind: SurfaceKind = 'viewBottom'
  let bestHeap = 0

  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    if (xPx < c.left || xPx > c.left + c.width) continue
    if (c.top < startYPx - 2) continue
    const cardVisualTop = c.top + c.offsetY
    const hPx = heapColumnAt(snow, c.id, xPx)
    const sy = cardVisualTop - hPx
    if (sy >= startYPx - 2 && sy < bestY) {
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
    if (sy >= startYPx - 2 && sy < bestY) {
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

function freeSpaceUnder(w: IcicleWorld, snow: SnowWorld, xPx: number, rootYPx: number): number {
  const hit = surfaceBelow(w, snow, xPx, rootYPx + 1)
  if (!Number.isFinite(hit.surfaceY)) return MAX_FULL_LEN * BREAK_RATIO_MAX
  return Math.max(0, hit.surfaceY - rootYPx - FREE_SPACE_CLEARANCE)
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

function snapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  ic: Icicle,
  vx: number,
  vy: number,
  rand: () => number,
  deactivate = false,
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
    w.aliveCount = Math.max(0, w.aliveCount - 1)
  } else {
    ic.length = 2
    ic.phase = 'attached'
    ic.crackTimer = 0
    ic.swingAngle = 0
    ic.swingVel = 0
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
      f.vx = clamp(vx + (u - 0.5) * 18, -MAX_HANDOFF_SPEED, MAX_HANDOFF_SPEED)
      f.vy = Math.max(-140, Math.min(MAX_HANDOFF_SPEED, vy))
      f.angle = angle + (u - 0.5) * 0.14
      f.angularVel = (u < 0.5 ? -1 : 1) * (1.2 + unit(mix(seed, 7)) * 1.9)
      f.length = len
      f.baseWidth = bw
      f.originBottomY = rootY
      f.age = 0
      w.fallingCount++
      return 0
    }
  }

  // Falling cap is full: shatter against the nearest surface below so budgets hold.
  const hit = surfaceBelow(w, snow, cx, rootY)
  const sy = Number.isFinite(hit.surfaceY) ? hit.surfaceY : rootY + len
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
    ic.glintProgress = 0
    ic.drawX = ic.rootX
    ic.drawY = ic.rootY
    ic.isDynamic = nextDyn
  }
}

/**
 * Updates tracked cards and icicles from layout measurements (`rects`).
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

  // Count how many cards moved/fly at once to distinguish layout resets from individual moves.
  let movedCount = 0
  let flyingCount = 0
  for (const r of rects) {
    const prev = prevById.get(r.id)
    if (prev && Math.abs(r.left - prev.left) > 4) movedCount++
    if (!w.still && Math.abs(r.lift ?? 0) > 0.75) flyingCount++
  }
  const mass = opts?.seed === true || movedCount > MASS_LIMIT || flyingCount > MASS_LIMIT
  const reordered = mass || w.still ? new Set<string>() : findReorderedCards(prevById, rects)

  // Assign vertical order index per column so the next sync can spot reorders.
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
      // Card pushed up/down in its column without a CSS transform lift yet: ride from previous visual position.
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
    }
    if (riding) computeRideKinematics(card)
    nextCards.push(card)
    nextById.set(card.id, card)
    nextRectById.set(card.id, r)
  }

  w.cards = nextCards
  w.cardById = nextById

  if (mass) {
    // Layout reset / first seed: reset dynamic animations cleanly and rebuild static icicles.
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

  const cardHasSlots = new Set<string>()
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

    cardHasSlots.add(card.id)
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
      // Gentle ride: kick pendulum swing proportionally to the push.
      const kick = clamp((card.rideFromY * 0.035 + card.rideFromX * 0.025) * ic.swingSign, -4.5, 4.5)
      ic.swingVel += kick
      ic.isDynamic = true
      w.staticDirty = true
    } else if (!card.riding) {
      resetDynamicForCard(w, card.id)
    }
  }

  // Allocate icicle slots for cards that do not yet have any (within MAX_ICICLES).
  for (const card of nextCards) {
    if (cardHasSlots.has(card.id)) continue
    if (w.aliveCount >= MAX_ICICLES) break
    const specs = seedSpecsForCard(card.id, card.width)
    if (specs.length === 0) continue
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
      w.aliveCount++
      w.staticDirty = true
    }
  }

  // Enforce shrinking free space across all attached icicles (e.g. a card moved in underneath).
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.phase !== 'attached' || ic.length <= 0) continue
    const cap = freeSpaceUnder(w, snow, ic.rootX, ic.rootY)
    if (ic.length > cap + 2) {
      if (!w.still && !mass && ic.length >= 8) {
        const hit = surfaceBelow(w, snow, ic.rootX, ic.rootY + 1)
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
}

// ------------------------------------------------------------------ simulation step

function stepPendulum(ic: Icicle, accY: number, accX: number, dt: number): void {
  const omega = (2 * Math.PI) / PENDULUM_RESPONSE
  const k = omega * omega
  const c = 2 * PENDULUM_DAMPING * omega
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
 * Advances icicles, drips, falling pieces, shards, and stuck icicles by `dtSeconds`.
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

  // 2. Step attached dynamic states (riding, pendulum, cracking, melting, glints).
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active) continue
    const card = w.cardById.get(ic.cardId)
    const prevDyn = ic.isDynamic
    if (card) {
      ic.drawX = ic.rootX + card.offsetX
      ic.drawY = ic.rootY + card.offsetY
      if (card.riding || Math.abs(ic.swingAngle) > 0.003 || Math.abs(ic.swingVel) > 0.02) {
        stepPendulum(ic, card.accY, card.accX, dt)
        if (!card.riding && Math.abs(ic.swingAngle) <= 0.003 && Math.abs(ic.swingVel) <= 0.02) {
          ic.swingAngle = 0
          ic.swingVel = 0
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
          const hit = surfaceBelow(w, snow, ic.rootX, ic.rootY + 1)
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

// ------------------------------------------------------------------ pointer hit test

/**
 * Returns the first attached long icicle hit at `(contentX, contentY)` strictly outside every
 * card rect, or null when reduced motion is active or the point falls inside a card.
 */
export function hitTestIcicle(w: IcicleWorld, contentX: number, contentY: number): Icicle | null {
  if (w.still) return null
  for (let i = 0; i < w.cards.length; i++) {
    const c = w.cards[i]
    if (!c) continue
    const left = c.left + c.offsetX
    const top = c.top + c.offsetY
    if (contentX >= left && contentX <= left + c.width && contentY >= top && contentY <= top + c.height) {
      return null
    }
  }
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = w.icicles[i]
    if (!ic?.active || ic.phase !== 'attached') continue
    if (ic.length <= ic.fullLength * LONG_ICICLE_RATIO) continue
    const dx = contentX - ic.drawX
    const dy = contentY - ic.drawY
    const cos = Math.cos(-ic.swingAngle)
    const sin = Math.sin(-ic.swingAngle)
    const lx = dx * cos - dy * sin
    const ly = dx * sin + dy * cos
    if (ly < 1 || ly > ic.length + HIT_PAD_PX) continue
    const t = clamp(ly / Math.max(1, ic.length), 0, 1)
    const halfW = ic.baseWidth * 0.5 * (1 - t) ** 1.15 + HIT_PAD_PX
    if (Math.abs(lx) <= halfW) return ic
  }
  return null
}

/** Snaps a long icicle at `(contentX, contentY)` if hit outside cards. */
export function tapSnapIcicle(
  w: IcicleWorld,
  snow: SnowWorld,
  contentX: number,
  contentY: number,
  rand: () => number = Math.random,
): boolean {
  const ic = hitTestIcicle(w, contentX, contentY)
  if (!ic) return false
  const vx = (contentX - ic.drawX < 0 ? 1 : -1) * (24 + rand() * 24)
  snapIcicle(w, snow, ic, vx, 20, rand, false)
  return true
}

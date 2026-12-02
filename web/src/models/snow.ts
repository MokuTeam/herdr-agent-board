// Pure snowfall model: 3-layer area-scaled flakes, soft wind/drift physics, fade-in/out,
// card-top pile accumulation, shake-off burst on card move, done snow cap with one-time glint,
// edge spilling, bottom fading, and pause/default rules. Zero DOM or browser globals.

export const SNOW_KEY = 'board.snow'
export const MAX_FLAKES = 72
export const MAX_BURST_FLAKES = 48
export const IDLE_TIMEOUT_MS = 3 * 60 * 1000
export const PILE_BINS = 16
export const MAX_PILE_HEIGHT = 4.2
export const DONE_CAP_HEIGHT = 12.0
export const EDGE_SPILL_HEIGHT = 1.8
export const MAX_SLOPE = 0.9
export const CARD_EDGE_INSET = 6
export const LAND_DEPTH_MIN = 0.35
export const BOTTOM_FADE_PX = 90
export const MELT_RATE = 0.008
export const WORK_MELT_RATE = 1.6
export const MOVE_SHAKE_THRESHOLD = 12
export const GLINT_DURATION = 1.0
export const FADE_IN_SEC = 0.85
export const FADE_OUT_SEC = 0.75
export const MAX_DT = 0.05

export type CardCol = 'work' | 'me' | 'ext' | 'done' | 'idle'
export type FlakeLayer = 0 | 1 | 2

export interface CardRect {
  id: string
  left: number
  right: number
  top: number
  width: number
  col?: CardCol | undefined
  moving?: boolean | undefined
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
  spilledFrom?: string | undefined
  ignoreUntilY?: number | undefined
  life?: number | undefined
  maxLife?: number | undefined
}

export interface CardPile {
  id: string
  bins: number[]
  isDoneCap?: boolean | undefined
  glint?: { elapsed: number; duration: number } | undefined
}

export interface DocCardState {
  docLeft: number
  docTop: number
  rect: CardRect
}

export interface SnowWorld {
  width: number
  height: number
  toolbarBottom: number
  time: number
  fade: number
  flakes: Flake[]
  burstFlakes: Flake[]
  piles: Map<string, CardPile>
  rects: CardRect[]
  knownCols: Map<string, CardCol>
  docCoords: Map<string, DocCardState>
  pendingDoneGlint: Set<string>
  staticSize?: { width: number; height: number } | undefined
  maxFlakes: number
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
  return { x, y, radius, depth, layer, vy, vx: 0, driftAmp, driftFreq, phase, opacity }
}

export function createSnowWorld(
  width: number,
  height: number,
  opts?: {
    toolbarBottom?: number | undefined
    maxFlakes?: number | undefined
    rand?: (() => number) | undefined
    prefill?: boolean | undefined
  },
): SnowWorld {
  const maxFlakes = Math.max(0, Math.min(MAX_FLAKES, opts?.maxFlakes ?? MAX_FLAKES))
  const flakes: Flake[] = []
  if (opts?.prefill !== false && width > 0 && height > 0) {
    const target = targetFlakeCount(width, height, maxFlakes)
    const initial = Math.min(target, Math.round(target * 0.65))
    for (let i = 0; i < initial; i++) {
      flakes.push(spawnFlake(width, height, { fromTop: false, rand: opts?.rand }))
    }
  }
  return {
    width,
    height,
    toolbarBottom: opts?.toolbarBottom ?? 0,
    time: 0,
    fade: 0,
    flakes,
    burstFlakes: [],
    piles: new Map(),
    rects: [],
    knownCols: new Map(),
    docCoords: new Map(),
    pendingDoneGlint: new Set(),
    maxFlakes,
  }
}

/** Previous board column when a card transitions into a new column, else undefined. */
export function frostTransitionFrom(prevCol: CardCol | undefined, nextCol: CardCol): CardCol | undefined {
  return prevCol !== undefined && prevCol !== nextCol ? prevCol : undefined
}

/** Builds a full, uneven rounded settled snow mound for a `done` card. */
export function createDoneCap(id: string, withGlint: boolean): CardPile {
  const r = seededRand(hashString(id))
  const p1 = r() * Math.PI * 2
  const p2 = r() * Math.PI * 2
  const bins = new Array<number>(PILE_BINS)
  for (let i = 0; i < PILE_BINS; i++) {
    const t = (i + 0.5) / PILE_BINS
    const env = Math.sin(t * Math.PI) ** 0.5
    const bumps = 1.65 * Math.sin(t * Math.PI * 3 + p1) + 1.05 * Math.sin(t * Math.PI * 5 + p2)
    const raw = env * (DONE_CAP_HEIGHT * 0.84) + bumps * Math.sin(t * Math.PI) ** 0.7
    bins[i] = Math.max(2.4 * env, Math.min(DONE_CAP_HEIGHT, raw))
  }
  return {
    id,
    bins,
    isDoneCap: true,
    ...(withGlint ? { glint: { elapsed: 0, duration: GLINT_DURATION } } : {}),
  }
}

function shakeOffPile(world: SnowWorld, prevRect: CardRect, pile: CardPile, rand: () => number): void {
  if (pile.bins.length === 0) return
  let sum = 0
  let maxH = 0
  for (let i = 0; i < pile.bins.length; i++) {
    const h = pile.bins[i] ?? 0
    sum += h
    if (h > maxH) maxH = h
  }
  if (maxH < 0.35) return
  const avgH = sum / pile.bins.length
  const count = Math.max(6, Math.min(16, Math.round(6 + (avgH / DONE_CAP_HEIGHT) * 14)))
  const span = Math.max(1, prevRect.width - CARD_EDGE_INSET * 2)

  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count
    const binIdx = Math.min(pile.bins.length - 1, Math.floor(t * pile.bins.length))
    const binH = pile.bins[binIdx] ?? 1
    const radius = 1.3 + rand() * 1.5
    const layer: FlakeLayer = radius > 2.2 ? 2 : 1
    world.burstFlakes.push({
      x: prevRect.left + CARD_EDGE_INSET + t * span + (rand() - 0.5) * 8,
      y: prevRect.top - binH * 0.45,
      radius,
      depth: layer === 2 ? 0.85 : 0.55,
      layer,
      vy: 24 + rand() * 38,
      vx: (rand() - 0.5) * 52,
      driftAmp: 3,
      driftFreq: 0.7 + rand() * 0.5,
      phase: rand() * Math.PI * 2,
      opacity: 0.65,
      spilledFrom: prevRect.id,
      ignoreUntilY: prevRect.top + 18,
      life: 0,
      maxLife: 0.85 + rand() * 0.55,
    })
  }
  if (world.burstFlakes.length > MAX_BURST_FLAKES) {
    world.burstFlakes.splice(0, world.burstFlakes.length - MAX_BURST_FLAKES)
  }
}

/**
 * Replaces cached card rects, shakes loose piles when a card moves in document coordinates,
 * seeds settled snow caps for `done` cards (with a one-time glint on entry), and prunes gone cards.
 */
export function syncCardRects(
  world: SnowWorld,
  rects: readonly CardRect[],
  toolbarBottom?: number,
  scroll: { x: number; y: number } = { x: 0, y: 0 },
  opts?: { reducedMotion?: boolean | undefined; rand?: (() => number) | undefined },
): void {
  const rand = opts?.rand ?? Math.random
  world.rects = rects.map(r => ({ ...r }))
  if (toolbarBottom !== undefined) world.toolbarBottom = toolbarBottom
  const alive = new Set<string>()

  for (const rect of rects) {
    alive.add(rect.id)
    const col: CardCol = rect.col ?? 'idle'
    const docLeft = rect.left + scroll.x
    const docTop = rect.top + scroll.y
    const prevDoc = world.docCoords.get(rect.id)
    const prevCol = world.knownCols.get(rect.id)

    const moved =
      prevDoc !== undefined &&
      (Math.abs(docLeft - prevDoc.docLeft) >= MOVE_SHAKE_THRESHOLD ||
        Math.abs(docTop - prevDoc.docTop) >= MOVE_SHAKE_THRESHOLD)

    const enteredDone = prevCol !== undefined && prevCol !== 'done' && col === 'done'
    if (enteredDone && !opts?.reducedMotion) {
      world.pendingDoneGlint.add(rect.id)
    } else if (col !== 'done') {
      world.pendingDoneGlint.delete(rect.id)
    }

    if (moved) {
      const existingPile = world.piles.get(rect.id)
      if (existingPile) {
        if (col === 'done' && existingPile.glint && existingPile.glint.elapsed < 0.35 && !opts?.reducedMotion) {
          world.pendingDoneGlint.add(rect.id)
        }
        shakeOffPile(world, prevDoc.rect, existingPile, rand)
        world.piles.delete(rect.id)
      }
    }

    if (col === 'done') {
      if (!rect.moving) {
        const curPile = world.piles.get(rect.id)
        if (!curPile?.isDoneCap) {
          const withGlint = world.pendingDoneGlint.has(rect.id) && !opts?.reducedMotion
          world.piles.set(rect.id, createDoneCap(rect.id, withGlint))
          world.pendingDoneGlint.delete(rect.id)
        }
      }
    } else if (prevCol === 'done') {
      const existing = world.piles.get(rect.id)
      if (existing) {
        existing.isDoneCap = false
        existing.glint = undefined
      }
    }

    world.docCoords.set(rect.id, { docLeft, docTop, rect: { ...rect } })
    world.knownCols.set(rect.id, col)
  }

  for (const id of world.piles.keys()) {
    if (!alive.has(id)) world.piles.delete(id)
  }
  for (const id of world.docCoords.keys()) {
    if (!alive.has(id)) world.docCoords.delete(id)
  }
  for (const id of world.knownCols.keys()) {
    if (!alive.has(id)) world.knownCols.delete(id)
  }
  for (const id of world.pendingDoneGlint) {
    if (!alive.has(id)) world.pendingDoneGlint.delete(id)
  }
}

/** Relaxes a pile's height profile so drifts stay smooth and spill off card edges when full. */
export function relaxPile(
  bins: number[],
  maxHeight: number = MAX_PILE_HEIGHT,
): { spilledLeft: number; spilledRight: number } {
  const n = bins.length
  if (n === 0) return { spilledLeft: 0, spilledRight: 0 }
  let spilledLeft = 0
  let spilledRight = 0

  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < n; i++) {
      const val = bins[i] ?? 0
      if (val <= maxHeight) continue
      const excess = val - maxHeight
      bins[i] = maxHeight
      if (i === 0) {
        if (n > 1) {
          spilledLeft += excess * 0.5
          bins[1] = (bins[1] ?? 0) + excess * 0.5
        } else {
          spilledLeft += excess
        }
      } else if (i === n - 1) {
        if (n > 1) {
          spilledRight += excess * 0.5
          bins[n - 2] = (bins[n - 2] ?? 0) + excess * 0.5
        } else {
          spilledRight += excess
        }
      } else {
        const left = bins[i - 1] ?? 0
        const right = bins[i + 1] ?? 0
        if (left < right) {
          bins[i - 1] = left + excess * 0.65
          bins[i + 1] = right + excess * 0.35
        } else if (right < left) {
          bins[i + 1] = right + excess * 0.65
          bins[i - 1] = left + excess * 0.35
        } else {
          bins[i - 1] = left + excess * 0.5
          bins[i + 1] = right + excess * 0.5
        }
      }
    }

    for (let i = 0; i < n - 1; i++) {
      const a = bins[i] ?? 0
      const b = bins[i + 1] ?? 0
      const diff = a - b
      if (Math.abs(diff) > MAX_SLOPE) {
        const transfer = 0.35 * (Math.abs(diff) - MAX_SLOPE)
        if (diff > 0) {
          bins[i] = a - transfer
          bins[i + 1] = b + transfer
        } else {
          bins[i] = a + transfer
          bins[i + 1] = b - transfer
        }
      }
    }
  }

  const first = bins[0] ?? 0
  if (first > EDGE_SPILL_HEIGHT) {
    const spill = Math.min(1.1, first - EDGE_SPILL_HEIGHT * 0.75)
    bins[0] = first - spill
    spilledLeft += spill
  }
  const last = bins[n - 1] ?? 0
  if (last > EDGE_SPILL_HEIGHT) {
    const spill = Math.min(1.1, last - EDGE_SPILL_HEIGHT * 0.75)
    bins[n - 1] = last - spill
    spilledRight += spill
  }

  for (let i = 0; i < n; i++) {
    bins[i] = Math.max(0, Math.min(maxHeight, bins[i] ?? 0))
  }

  return { spilledLeft, spilledRight }
}

/** Deposits snow onto a card's pile near `x` using a soft 3-bin kernel, then relaxes slopes. */
export function depositOnCard(
  pile: CardPile,
  rect: CardRect,
  x: number,
  amount: number,
  maxHeight: number = MAX_PILE_HEIGHT,
): { spilledLeft: number; spilledRight: number } {
  const n = pile.bins.length
  if (n === 0 || amount <= 0) return { spilledLeft: 0, spilledRight: 0 }
  const innerLeft = rect.left + CARD_EDGE_INSET
  const innerWidth = Math.max(1, rect.width - CARD_EDGE_INSET * 2)
  const idx = Math.max(0, Math.min(n - 1, Math.floor(((x - innerLeft) / innerWidth) * n)))
  pile.bins[idx] = (pile.bins[idx] ?? 0) + amount
  if (idx > 0) pile.bins[idx - 1] = (pile.bins[idx - 1] ?? 0) + amount * 0.48
  if (idx + 1 < n) pile.bins[idx + 1] = (pile.bins[idx + 1] ?? 0) + amount * 0.48
  return relaxPile(pile.bins, maxHeight)
}

/** Soft fade-in at the top edge and fade-out near the bottom of the viewport. */
export function flakeOpacity(flake: Pick<Flake, 'y' | 'opacity'>, viewportHeight: number): number {
  if (viewportHeight <= 0 || flake.opacity <= 0) return 0
  const topFade = flake.y < 28 ? Math.max(0, flake.y / 28) : 1
  const bottomStart = viewportHeight - BOTTOM_FADE_PX
  const bottomFade = flake.y > bottomStart ? Math.max(0, 1 - (flake.y - bottomStart) / Math.max(1, BOTTOM_FADE_PX)) : 1
  return Math.max(0, Math.min(flake.opacity, flake.opacity * topFade * bottomFade))
}

function binHeightAt(pile: CardPile | undefined, rect: CardRect, x: number): number {
  if (!pile || pile.bins.length === 0) return 0
  const innerLeft = rect.left + CARD_EDGE_INSET
  const innerWidth = Math.max(1, rect.width - CARD_EDGE_INSET * 2)
  const idx = Math.max(0, Math.min(pile.bins.length - 1, Math.floor(((x - innerLeft) / innerWidth) * pile.bins.length)))
  return pile.bins[idx] ?? 0
}

function makeSpillFlake(
  x: number,
  y: number,
  vx: number,
  cardId: string,
  ignoreUntilY: number,
  rand: () => number,
): Flake {
  return {
    x,
    y,
    radius: 1.5 + rand() * 0.9,
    depth: 0.65,
    layer: 1,
    vy: 20 + rand() * 14,
    vx,
    driftAmp: 4,
    driftFreq: 0.7 + rand() * 0.4,
    phase: rand() * Math.PI * 2,
    opacity: 0.56,
    spilledFrom: cardId,
    ignoreUntilY,
  }
}

/** Advances snowflakes, card landings, edge spills, shake-off bursts, glint timers, and melting. */
export function stepSnow(world: SnowWorld, dtSeconds: number, rand: () => number = Math.random): void {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0 || world.width <= 0 || world.height <= 0) return

  world.time += dt
  const wind = Math.sin(world.time * 0.11) * 5.5 + Math.sin(world.time * 0.043) * 3
  const target = targetFlakeCount(world.width, world.height, world.maxFlakes)

  if (world.flakes.length > world.maxFlakes) {
    world.flakes.length = world.maxFlakes
  }

  let spawnsRemaining = Math.min(2, Math.max(0, target - world.flakes.length))
  while (spawnsRemaining > 0 && world.flakes.length < world.maxFlakes) {
    world.flakes.push(spawnFlake(world.width, world.height, { fromTop: true, rand }))
    spawnsRemaining--
  }

  const spilled: Flake[] = []
  const kept: Flake[] = []
  const vxDamp = Math.exp(-2.2 * dt)

  for (let i = 0; i < world.flakes.length; i++) {
    const f = world.flakes[i]
    if (!f) continue

    const prevY = f.y
    f.vx *= vxDamp
    const sway = Math.sin(world.time * f.driftFreq + f.phase) * f.driftAmp
    f.x += (wind * (0.35 + f.depth * 0.65) + sway + f.vx) * dt
    f.y += f.vy * dt

    if (f.x < -12) f.x = world.width + 12
    else if (f.x > world.width + 12) f.x = -12

    if (f.ignoreUntilY !== undefined && f.y > f.ignoreUntilY) {
      f.spilledFrom = undefined
      f.ignoreUntilY = undefined
    }

    let landed = false
    if (f.depth >= LAND_DEPTH_MIN) {
      for (let r = 0; r < world.rects.length; r++) {
        const rect = world.rects[r]
        if (!rect) continue
        const col = rect.col ?? 'idle'
        if (
          col === 'work' ||
          rect.width < CARD_EDGE_INSET * 2 + 8 ||
          rect.top < world.toolbarBottom ||
          rect.top > world.height ||
          f.spilledFrom === rect.id
        ) {
          continue
        }
        if (f.x < rect.left + CARD_EDGE_INSET || f.x > rect.right - CARD_EDGE_INSET) continue

        let pile = world.piles.get(rect.id)
        const existingH = binHeightAt(pile, rect, f.x)
        const surfaceY = rect.top - existingH * 0.72
        if (prevY <= surfaceY + 2 && f.y >= surfaceY) {
          if (pile?.isDoneCap) {
            landed = true
            break
          }
          if (!pile) {
            pile = { id: rect.id, bins: new Array<number>(PILE_BINS).fill(0) }
            world.piles.set(rect.id, pile)
          }
          const deposit = 0.95 + f.radius * 0.3
          const { spilledLeft, spilledRight } = depositOnCard(pile, rect, f.x, deposit)
          if (spilledLeft > 0) {
            spilled.push(
              makeSpillFlake(
                rect.left - 1,
                rect.top - Math.max(0.8, pile.bins[0] ?? 0) * 0.4,
                -(12 + rand() * 12),
                rect.id,
                rect.top + 10,
                rand,
              ),
            )
          }
          if (spilledRight > 0) {
            spilled.push(
              makeSpillFlake(
                rect.right + 1,
                rect.top - Math.max(0.8, pile.bins[pile.bins.length - 1] ?? 0) * 0.4,
                12 + rand() * 12,
                rect.id,
                rect.top + 10,
                rand,
              ),
            )
          }
          landed = true
          break
        }
      }
    }

    if (landed || f.y > world.height + 10) {
      if (kept.length + (world.flakes.length - i - 1) < target) {
        kept.push(spawnFlake(world.width, world.height, { fromTop: true, rand }))
      }
    } else {
      kept.push(f)
    }
  }

  while (spilled.length > 0 && kept.length < world.maxFlakes) {
    const next = spilled.shift()
    if (next) kept.push(next)
  }
  world.flakes = kept

  const burstDrag = Math.exp(-1.8 * dt)
  const keptBurst: Flake[] = []
  for (let i = 0; i < world.burstFlakes.length; i++) {
    const b = world.burstFlakes[i]
    if (!b) continue
    b.vy += 55 * dt
    b.vx *= burstDrag
    b.x += b.vx * dt
    b.y += b.vy * dt
    b.life = (b.life ?? 0) + dt
    if (b.life < (b.maxLife ?? 1) && b.y <= world.height + 10) {
      keptBurst.push(b)
    }
  }
  world.burstFlakes = keptBurst

  const colById = new Map<string, CardCol>()
  for (let i = 0; i < world.rects.length; i++) {
    const r = world.rects[i]
    if (r) colById.set(r.id, r.col ?? 'idle')
  }

  for (const [id, pile] of world.piles) {
    if (pile.glint) {
      pile.glint.elapsed += dt
      if (pile.glint.elapsed >= pile.glint.duration) pile.glint = undefined
    }
    const col = colById.get(id) ?? world.knownCols.get(id) ?? 'idle'
    if (col === 'done' && pile.isDoneCap) continue

    const melt = (col === 'work' ? WORK_MELT_RATE : MELT_RATE) * dt
    let alive = false
    for (let b = 0; b < pile.bins.length; b++) {
      const next = Math.max(0, (pile.bins[b] ?? 0) - melt)
      pile.bins[b] = next
      if (next > 0) alive = true
    }
    if (!alive) world.piles.delete(id)
  }
}

function seededRand(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/**
 * Populates calm static flakes and soft card caps when explicitly enabled under reduced motion.
 * Keeps already-seeded flakes stable across board updates/scrolls so static snow never jumps.
 */
export function seedStaticSnow(world: SnowWorld, rand?: () => number): void {
  world.burstFlakes = []
  world.piles.clear()
  world.fade = 1
  if (world.width <= 0 || world.height <= 0 || world.maxFlakes <= 0) {
    world.flakes = []
    world.staticSize = undefined
    return
  }

  if (
    rand ||
    world.flakes.length === 0 ||
    world.staticSize?.width !== world.width ||
    world.staticSize?.height !== world.height
  ) {
    const flakeRand = rand ?? seededRand(1053)
    world.flakes = []
    const staticCount = Math.min(world.maxFlakes, 32)
    for (let i = 0; i < staticCount; i++) {
      world.flakes.push(spawnFlake(world.width, world.height, { fromTop: false, rand: flakeRand }))
    }
    world.staticSize = { width: world.width, height: world.height }
  }

  for (const rect of world.rects) {
    const col = rect.col ?? 'idle'
    if (
      col === 'work' ||
      rect.width < CARD_EDGE_INSET * 2 + 8 ||
      rect.top < world.toolbarBottom ||
      rect.top > world.height
    ) {
      continue
    }
    if (col === 'done') {
      world.piles.set(rect.id, createDoneCap(rect.id, false))
      continue
    }
    const capRand = rand ?? seededRand(hashString(rect.id))
    const bins = new Array<number>(PILE_BINS)
    for (let i = 0; i < PILE_BINS; i++) {
      const t = i / (PILE_BINS - 1)
      const dome = Math.sin(t * Math.PI)
      bins[i] = 0.8 + dome * (1.4 + capRand() * 0.8)
    }
    relaxPile(bins)
    world.piles.set(rect.id, { id: rect.id, bins })
  }
}

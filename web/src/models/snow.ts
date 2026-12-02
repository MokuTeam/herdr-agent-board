// Pure snowfall model: flake spawning, soft wind/drift physics, card-top pile accumulation,
// edge spilling, bottom fading, and pause/default rules. Zero DOM or browser globals so all
// simulation rules can be unit-tested directly in Bun.

export const SNOW_KEY = 'board.snow'
export const MAX_FLAKES = 120
export const IDLE_TIMEOUT_MS = 3 * 60 * 1000
export const PILE_BINS = 24
export const MAX_PILE_HEIGHT = 11
export const EDGE_SPILL_HEIGHT = 3.5
export const MAX_SLOPE = 1.35
export const CARD_EDGE_INSET = 6
export const LAND_DEPTH_MIN = 0.35
export const BOTTOM_FADE_PX = 90
export const MELT_RATE = 0.045
export const MAX_DT = 0.05

export interface CardRect {
  id: string
  left: number
  right: number
  top: number
  width: number
}

export interface Flake {
  x: number
  y: number
  radius: number
  depth: number
  vy: number
  vx: number
  driftAmp: number
  driftFreq: number
  phase: number
  opacity: number
  spilledFrom?: string | undefined
  ignoreUntilY?: number | undefined
}

export interface CardPile {
  id: string
  bins: number[]
}

export interface SnowWorld {
  width: number
  height: number
  toolbarBottom: number
  time: number
  flakes: Flake[]
  piles: Map<string, CardPile>
  rects: CardRect[]
  maxFlakes: number
}

export interface SnowPauseState {
  enabled: boolean
  hidden: boolean
  idleMs: number
  idleLimitMs?: number | undefined
  reducedMotion: boolean
}

/** True during meteorological/calendar winter months: December (11), January (0), February (1). */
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

/** Viewport-scaled flake target, strictly capped at `cap` (default MAX_FLAKES). */
export function targetFlakeCount(viewportWidth: number, cap: number = MAX_FLAKES): number {
  if (viewportWidth <= 0 || cap <= 0) return 0
  return Math.min(cap, Math.max(24, Math.round(viewportWidth / 16)))
}

export function spawnFlake(
  width: number,
  height: number,
  opts?: { fromTop?: boolean | undefined; rand?: (() => number) | undefined },
): Flake {
  const rand = opts?.rand ?? Math.random
  const depth = rand()
  const radius = 1.1 + depth * 2.7
  const vy = 14 + depth * 36 + rand() * 6
  const driftAmp = 6 + (1 - Math.abs(depth - 0.5)) * 14
  const driftFreq = 0.45 + rand() * 0.75
  const phase = rand() * Math.PI * 2
  const opacity = 0.3 + depth * 0.55
  const x = rand() * Math.max(1, width)
  const y = opts?.fromTop === false ? rand() * Math.max(1, height) : -radius * 2 - rand() * 24
  return { x, y, radius, depth, vy, vx: 0, driftAmp, driftFreq, phase, opacity }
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
    const target = targetFlakeCount(width, maxFlakes)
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
    flakes,
    piles: new Map(),
    rects: [],
    maxFlakes,
  }
}

/** Replaces cached card rects and prunes piles for cards no longer on screen. */
export function syncCardRects(world: SnowWorld, rects: readonly CardRect[], toolbarBottom?: number): void {
  world.rects = rects.map(r => ({ ...r }))
  if (toolbarBottom !== undefined) world.toolbarBottom = toolbarBottom
  const alive = new Set(rects.map(r => r.id))
  for (const id of world.piles.keys()) {
    if (!alive.has(id)) world.piles.delete(id)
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
    const spill = Math.min(1.4, first - EDGE_SPILL_HEIGHT * 0.75)
    bins[0] = first - spill
    spilledLeft += spill
  }
  const last = bins[n - 1] ?? 0
  if (last > EDGE_SPILL_HEIGHT) {
    const spill = Math.min(1.4, last - EDGE_SPILL_HEIGHT * 0.75)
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
    radius: 1.6 + rand() * 1.1,
    depth: 0.65,
    vy: 22 + rand() * 16,
    vx,
    driftAmp: 4,
    driftFreq: 0.8 + rand() * 0.5,
    phase: rand() * Math.PI * 2,
    opacity: 0.72,
    spilledFrom: cardId,
    ignoreUntilY,
  }
}

/** Advances all snowflakes, card landings, edge spills, and gentle pile melting by `dtSeconds`. */
export function stepSnow(world: SnowWorld, dtSeconds: number, rand: () => number = Math.random): void {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0 || world.width <= 0 || world.height <= 0) return

  world.time += dt
  const wind = Math.sin(world.time * 0.14) * 7 + Math.sin(world.time * 0.053) * 4
  const target = targetFlakeCount(world.width, world.maxFlakes)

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
    f.x += (wind * (0.4 + f.depth * 0.6) + sway + f.vx) * dt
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
        if (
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
          if (!pile) {
            pile = { id: rect.id, bins: new Array<number>(PILE_BINS).fill(0) }
            world.piles.set(rect.id, pile)
          }
          const deposit = 0.55 + f.radius * 0.14
          const { spilledLeft, spilledRight } = depositOnCard(pile, rect, f.x, deposit)
          if (spilledLeft > 0) {
            spilled.push(
              makeSpillFlake(
                rect.left - 1,
                rect.top - Math.max(1, pile.bins[0] ?? 0) * 0.4,
                -(14 + rand() * 14),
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
                rect.top - Math.max(1, pile.bins[pile.bins.length - 1] ?? 0) * 0.4,
                14 + rand() * 14,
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

  const melt = MELT_RATE * dt
  for (const [id, pile] of world.piles) {
    let alive = false
    for (let b = 0; b < pile.bins.length; b++) {
      const next = Math.max(0, (pile.bins[b] ?? 0) - melt)
      pile.bins[b] = next
      if (next > 0) alive = true
    }
    if (!alive) world.piles.delete(id)
  }
}

/** Populates calm static flakes and soft card caps when explicitly enabled under reduced motion. */
export function seedStaticSnow(world: SnowWorld, rand: () => number = Math.random): void {
  world.flakes = []
  world.piles.clear()
  if (world.width <= 0 || world.height <= 0 || world.maxFlakes <= 0) return

  const staticCount = Math.min(world.maxFlakes, 40)
  for (let i = 0; i < staticCount; i++) {
    world.flakes.push(spawnFlake(world.width, world.height, { fromTop: false, rand }))
  }

  for (const rect of world.rects) {
    if (rect.width < CARD_EDGE_INSET * 2 + 8 || rect.top < world.toolbarBottom || rect.top > world.height) continue
    const bins = new Array<number>(PILE_BINS)
    for (let i = 0; i < PILE_BINS; i++) {
      const t = i / (PILE_BINS - 1)
      const dome = Math.sin(t * Math.PI)
      bins[i] = 1.2 + dome * (2.1 + rand() * 0.9)
    }
    relaxPile(bins)
    world.piles.set(rect.id, { id: rect.id, bins })
  }
}

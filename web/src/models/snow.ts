// Pure falling-sand snow model: 3-layer airborne flakes that turn into granular snow on impact,
// chunked active-only cellular physics (fall, diagonal slide, angle of repose, edge spill),
// support-loss collapse on card move/resize, working-card melting, floor cap & grain cap,
// pointer brush interaction, ImageData pixel renderer, and pause/reduced-motion rules.
// Zero DOM or browser globals.

export const SNOW_KEY = 'board.snow'
export const CELL_SIZE = 2
export const CHUNK_SIZE = 16
export const CARD_EDGE_INSET = 4
export const MAX_FLAKES = 120
export const MAX_GRAINS = 30_000
export const CARD_MAX_HEAP_CELLS = 5
export const DONE_MAX_HEAP_CELLS = 8
export const FLOOR_MAX_HEAP_CELLS = 8
export const FLOOR_ZONE_ROWS = 20
export const WORK_MELT_HEIGHT_CELLS = 16
export const WORK_MELT_STEP = 52
export const FLOOR_MELT_STEP = 28
export const BRUSH_RADIUS_PX = 12
export const IDLE_TIMEOUT_MS = 3 * 60 * 1000
export const LAND_DEPTH_MIN = 0.35
export const BOTTOM_FADE_PX = 90
export const FADE_IN_SEC = 0.85
export const FADE_OUT_SEC = 0.75
export const MAX_DT = 0.05
export const SUBSTEP_HZ = 120
export const MAX_SUBSTEPS_PER_FRAME = 3

export const SOLID_NONE = 0
export const SOLID_CARD = 1
export const SOLID_WORK = 2
export const SOLID_DONE = 3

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
}

export interface SnowGrid {
  cellSize: number
  cols: number
  rows: number
  chunksX: number
  chunksY: number
  grains: Uint8Array
  shade: Uint8Array
  born: Uint32Array
  solid: Uint8Array
  prevSolid: Uint8Array
  stepTag: Uint8Array
  activeChunks: Uint8Array
  nextActiveChunks: Uint8Array
  renderDirtyChunks: Uint8Array
  renderFullDirty: boolean
  grainCount: number
  activeChunkCount: number
  lastSimulatedCells: number
  stepCount: number
  birthSeq: number
  substepAccum: number
}

export interface SnowWorld {
  width: number
  height: number
  toolbarBottom: number
  time: number
  fade: number
  flakes: Flake[]
  rects: CardRect[]
  grid: SnowGrid
  maxFlakes: number
  maxGrains: number
  scroll: { x: number; y: number }
  hasScroll: boolean
  staticSize?: { width: number; height: number } | undefined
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

/** Previous board column when a card transitions into a new column, else undefined. */
export function frostTransitionFrom(prevCol: CardCol | undefined, nextCol: CardCol): CardCol | undefined {
  return prevCol !== undefined && prevCol !== nextCol ? prevCol : undefined
}

/** Area-scaled flake count (~65-110 on desktop screens, capped at MAX_FLAKES). */
export function targetFlakeCount(
  viewportWidth: number,
  viewportHeight: number = 900,
  cap: number = MAX_FLAKES,
): number {
  if (viewportWidth <= 0 || viewportHeight <= 0 || cap <= 0) return 0
  return Math.min(cap, Math.max(24, Math.round((viewportWidth * viewportHeight) / 12_000)))
}

/** Soft fade-in at the top edge and fade-out near the bottom of the viewport. */
export function flakeOpacity(flake: Pick<Flake, 'y' | 'opacity'>, viewportHeight: number): number {
  if (viewportHeight <= 0 || flake.opacity <= 0) return 0
  const topFade = flake.y < 28 ? Math.max(0, flake.y / 28) : 1
  const bottomStart = viewportHeight - BOTTOM_FADE_PX
  const bottomFade = flake.y > bottomStart ? Math.max(0, 1 - (flake.y - bottomStart) / Math.max(1, BOTTOM_FADE_PX)) : 1
  return Math.max(0, Math.min(flake.opacity, flake.opacity * topFade * bottomFade))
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

  if (pick < 0.34) {
    layer = 0
    depth = 0.15 + rand() * 0.15
    radius = 1.0 + rand() * 0.7
    vy = 12 + rand() * 6
    opacity = 0.22 + rand() * 0.14
    driftAmp = 4 + rand() * 4
  } else if (pick < 0.72) {
    layer = 1
    depth = 0.48 + rand() * 0.2
    radius = 2.0 + rand() * 1.1
    vy = 24 + rand() * 10
    opacity = 0.5 + rand() * 0.18
    driftAmp = 7 + rand() * 6
  } else {
    layer = 2
    depth = 0.8 + rand() * 0.2
    radius = 3.2 + rand() * 1.8
    vy = 34 + rand() * 12
    opacity = 0.74 + rand() * 0.18
    driftAmp = 9 + rand() * 7
  }

  const driftFreq = 0.35 + rand() * 0.5
  const phase = rand() * Math.PI * 2
  const x = rand() * Math.max(1, width)
  const y = opts?.fromTop === false ? rand() * Math.max(1, height) : -radius * 2 - rand() * 24
  return { x, y, radius, depth, layer, vy, vx: 0, driftAmp, driftFreq, phase, opacity }
}

/** Allocates a cellular snow grid covering the viewport at `cellSize` CSS px per cell. */
export function createSnowGrid(width: number, height: number, cellSize: number = CELL_SIZE): SnowGrid {
  const cs = Math.max(1, Math.round(cellSize))
  const cols = width > 0 ? Math.max(1, Math.ceil(width / cs)) : 0
  const rows = height > 0 ? Math.max(1, Math.ceil(height / cs)) : 0
  const total = cols * rows
  const chunksX = cols > 0 ? Math.ceil(cols / CHUNK_SIZE) : 0
  const chunksY = rows > 0 ? Math.ceil(rows / CHUNK_SIZE) : 0
  const totalChunks = chunksX * chunksY

  return {
    cellSize: cs,
    cols,
    rows,
    chunksX,
    chunksY,
    grains: new Uint8Array(total),
    shade: new Uint8Array(total),
    born: new Uint32Array(total),
    solid: new Uint8Array(total),
    prevSolid: new Uint8Array(total),
    stepTag: new Uint8Array(total),
    activeChunks: new Uint8Array(totalChunks),
    nextActiveChunks: new Uint8Array(totalChunks),
    renderDirtyChunks: new Uint8Array(totalChunks),
    renderFullDirty: true,
    grainCount: 0,
    activeChunkCount: 0,
    lastSimulatedCells: 0,
    stepCount: 0,
    birthSeq: 0,
    substepAccum: 0,
  }
}

export function createSnowWorld(
  width: number,
  height: number,
  opts?: {
    toolbarBottom?: number | undefined
    maxFlakes?: number | undefined
    maxGrains?: number | undefined
    cellSize?: number | undefined
    rand?: (() => number) | undefined
    prefill?: boolean | undefined
  },
): SnowWorld {
  const maxFlakes = Math.max(0, Math.min(MAX_FLAKES, opts?.maxFlakes ?? MAX_FLAKES))
  const maxGrains = Math.max(0, opts?.maxGrains ?? MAX_GRAINS)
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
    rects: [],
    grid: createSnowGrid(width, height, opts?.cellSize ?? CELL_SIZE),
    maxFlakes,
    maxGrains,
    scroll: { x: 0, y: 0 },
    hasScroll: false,
  }
}

function markRenderDirty(grid: SnowGrid, x: number, y: number): void {
  if (grid.chunksX === 0 || grid.chunksY === 0) return
  if (x < 0 || x >= grid.cols || y < 0 || y >= grid.rows) return
  const cx = Math.floor(x / CHUNK_SIZE)
  const cy = Math.floor(y / CHUNK_SIZE)
  const cIdx = cy * grid.chunksX + cx
  grid.renderDirtyChunks[cIdx] = 1

  const lx = x - cx * CHUNK_SIZE
  const ly = y - cy * CHUNK_SIZE
  // Shadow extends 2 cells down and 1 cell diagonally down-left/down-right.
  if (ly >= CHUNK_SIZE - 2 && cy + 1 < grid.chunksY) {
    grid.renderDirtyChunks[(cy + 1) * grid.chunksX + cx] = 1
    if (lx === 0 && cx > 0) grid.renderDirtyChunks[(cy + 1) * grid.chunksX + (cx - 1)] = 1
    if (lx === CHUNK_SIZE - 1 && cx + 1 < grid.chunksX) {
      grid.renderDirtyChunks[(cy + 1) * grid.chunksX + (cx + 1)] = 1
    }
  }
  if (lx === 0 && cx > 0) grid.renderDirtyChunks[cy * grid.chunksX + (cx - 1)] = 1
  if (lx === CHUNK_SIZE - 1 && cx + 1 < grid.chunksX) grid.renderDirtyChunks[cy * grid.chunksX + (cx + 1)] = 1
}

function wakeChunk(chunks: Uint8Array, chunksX: number, chunksY: number, cx: number, cy: number): void {
  if (cx < 0 || cx >= chunksX || cy < 0 || cy >= chunksY) return
  chunks[cy * chunksX + cx] = 1
}

function wakeCell(grid: SnowGrid, x: number, y: number, target: Uint8Array = grid.activeChunks): void {
  if (grid.chunksX === 0 || grid.chunksY === 0) return
  if (x < 0 || x >= grid.cols || y < 0 || y >= grid.rows) return
  const cx = Math.floor(x / CHUNK_SIZE)
  const cy = Math.floor(y / CHUNK_SIZE)
  wakeChunk(target, grid.chunksX, grid.chunksY, cx, cy)

  const lx = x - cx * CHUNK_SIZE
  const ly = y - cy * CHUNK_SIZE
  if (lx <= 2) wakeChunk(target, grid.chunksX, grid.chunksY, cx - 1, cy)
  if (lx >= CHUNK_SIZE - 3) wakeChunk(target, grid.chunksX, grid.chunksY, cx + 1, cy)
  if (ly <= 2) wakeChunk(target, grid.chunksX, grid.chunksY, cx, cy - 1)
  if (ly >= CHUNK_SIZE - 3) wakeChunk(target, grid.chunksX, grid.chunksY, cx, cy + 1)
}

function wakeCellBoth(grid: SnowGrid, x: number, y: number): void {
  wakeCell(grid, x, y, grid.activeChunks)
  wakeCell(grid, x, y, grid.nextActiveChunks)
}

function recountActiveChunks(grid: SnowGrid): number {
  let count = 0
  for (let i = 0; i < grid.activeChunks.length; i++) {
    if ((grid.activeChunks[i] ?? 0) !== 0) count++
  }
  grid.activeChunkCount = count
  return count
}

/** Places a single snow grain at grid cell (gx, gy) if empty and non-solid. */
export function placeGrain(
  world: SnowWorld,
  gx: number,
  gy: number,
  opts?: { life?: number | undefined; shade?: number | undefined; rand?: (() => number) | undefined },
): boolean {
  const grid = world.grid
  if (gx < 0 || gx >= grid.cols || gy < 0 || gy >= grid.rows) return false
  const idx = gy * grid.cols + gx
  if ((grid.solid[idx] ?? 0) !== 0 || (grid.grains[idx] ?? 0) !== 0) return false

  const rand = opts?.rand ?? Math.random
  const life = Math.max(1, Math.min(255, Math.round(opts?.life ?? 228 + rand() * 27)))
  const shade = Math.max(0, Math.min(255, Math.round(opts?.shade ?? 128 + (rand() - 0.5) * 160)))

  grid.grains[idx] = life
  grid.shade[idx] = shade
  grid.born[idx] = ++grid.birthSeq
  grid.grainCount++
  wakeCell(grid, gx, gy)
  markRenderDirty(grid, gx, gy)
  recountActiveChunks(grid)
  return true
}

/** Removes a snow grain at grid cell (gx, gy) if present. */
export function removeGrain(world: SnowWorld, gx: number, gy: number): boolean {
  const grid = world.grid
  if (gx < 0 || gx >= grid.cols || gy < 0 || gy >= grid.rows) return false
  const idx = gy * grid.cols + gx
  if ((grid.grains[idx] ?? 0) === 0) return false

  grid.grains[idx] = 0
  grid.shade[idx] = 0
  grid.born[idx] = 0
  grid.grainCount = Math.max(0, grid.grainCount - 1)
  wakeCell(grid, gx, gy)
  if (gy > 0) wakeCell(grid, gx, gy - 1)
  if (gx > 0) wakeCell(grid, gx - 1, gy)
  if (gx + 1 < grid.cols) wakeCell(grid, gx + 1, gy)
  markRenderDirty(grid, gx, gy)
  recountActiveChunks(grid)
  return true
}

function moveGrain(
  grid: SnowGrid,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  tag: number,
  wakeTarget: Uint8Array,
): void {
  const cols = grid.cols
  const fromIdx = fromY * cols + fromX
  const toIdx = toY * cols + toX
  grid.grains[toIdx] = grid.grains[fromIdx] ?? 0
  grid.shade[toIdx] = grid.shade[fromIdx] ?? 0
  grid.born[toIdx] = grid.born[fromIdx] ?? 0
  grid.stepTag[toIdx] = tag

  grid.grains[fromIdx] = 0
  grid.shade[fromIdx] = 0
  grid.born[fromIdx] = 0
  grid.stepTag[fromIdx] = 0

  wakeCell(grid, fromX, fromY, wakeTarget)
  wakeCell(grid, toX, toY, wakeTarget)
  markRenderDirty(grid, fromX, fromY)
  markRenderDirty(grid, toX, toY)
}

function cardSolidType(col: CardCol | undefined): number {
  if (col === 'work') return SOLID_WORK
  if (col === 'done') return SOLID_DONE
  return SOLID_CARD
}

function rectSpan(
  rect: CardRect,
  grid: SnowGrid,
  toolbarBottom: number,
  height: number,
  prevRect?: CardRect,
): { x0: number; x1: number; row: number } | null {
  const microFlip =
    rect.moving &&
    prevRect !== undefined &&
    Math.abs(rect.left - prevRect.left) < 6 &&
    Math.abs(rect.top - prevRect.top) < 6
  if ((rect.moving && !microFlip) || rect.width < CARD_EDGE_INSET * 2 + 4) return null
  if (rect.top < toolbarBottom || rect.top >= height) return null
  const cs = grid.cellSize
  const row = Math.round(rect.top / cs)
  if (row < 0 || row >= grid.rows) return null
  const x0 = Math.max(0, Math.ceil((rect.left + CARD_EDGE_INSET) / cs))
  const x1 = Math.min(grid.cols - 1, Math.floor((rect.right - CARD_EDGE_INSET) / cs))
  if (x1 < x0) return null
  return { x0, x1, row }
}

function displaceGrainAround(grid: SnowGrid, gx: number, gy: number): boolean {
  const idx = gy * grid.cols + gx
  const life = grid.grains[idx] ?? 0
  if (life === 0) return true
  const sh = grid.shade[idx] ?? 128
  const b = grid.born[idx] ?? 0

  const offsets: readonly [number, number][] = [
    [0, -1],
    [-1, -1],
    [1, -1],
    [0, -2],
    [-1, -2],
    [1, -2],
    [0, -3],
    [0, -4],
    [-1, 0],
    [1, 0],
    [0, -5],
    [0, -6],
    [0, -7],
    [0, -8],
  ]

  for (let i = 0; i < offsets.length; i++) {
    const off = offsets[i]
    if (!off) continue
    const nx = gx + off[0]
    const ny = gy + off[1]
    if (nx < 0 || nx >= grid.cols || ny < 0 || ny >= grid.rows) continue
    const nIdx = ny * grid.cols + nx
    if ((grid.solid[nIdx] ?? 0) === 0 && (grid.grains[nIdx] ?? 0) === 0) {
      grid.grains[nIdx] = life
      grid.shade[nIdx] = sh
      grid.born[nIdx] = b
      grid.grains[idx] = 0
      grid.shade[idx] = 0
      grid.born[idx] = 0
      wakeCellBoth(grid, nx, ny)
      markRenderDirty(grid, nx, ny)
      markRenderDirty(grid, gx, gy)
      return true
    }
  }

  grid.grains[idx] = 0
  grid.shade[idx] = 0
  grid.born[idx] = 0
  grid.grainCount = Math.max(0, grid.grainCount - 1)
  markRenderDirty(grid, gx, gy)
  return false
}

function shiftGridByCells(world: SnowWorld, dx: number, dy: number): void {
  const grid = world.grid
  const cols = grid.cols
  const rows = grid.rows
  if (cols === 0 || rows === 0 || (dx === 0 && dy === 0)) return

  const total = cols * rows
  const nextGrains = new Uint8Array(total)
  const nextShade = new Uint8Array(total)
  const nextBorn = new Uint32Array(total)
  const nextSolid = new Uint8Array(total)

  // Keep viewport-bottom floor drift anchored when no card sits near the floor.
  const floorKeepTop = Math.max(0, rows - (FLOOR_MAX_HEAP_CELLS + 2))
  const keepFloorCol = new Uint8Array(cols)
  for (let x = 0; x < cols; x++) {
    let hasSolidNearFloor = false
    const checkStart = Math.max(0, rows - (FLOOR_MAX_HEAP_CELLS + 6))
    for (let y = checkStart; y < rows; y++) {
      if ((grid.solid[y * cols + x] ?? 0) !== 0) {
        hasSolidNearFloor = true
        break
      }
    }
    if (!hasSolidNearFloor) keepFloorCol[x] = 1
  }

  let count = 0
  for (let y = 0; y < rows; y++) {
    const rowOff = y * cols
    for (let x = 0; x < cols; x++) {
      const srcIdx = rowOff + x
      const s = grid.solid[srcIdx] ?? 0
      if (s !== 0) {
        const sx = x + dx
        const sy = y + dy
        if (sx >= 0 && sx < cols && sy >= 0 && sy < rows) {
          nextSolid[sy * cols + sx] = s
        }
      }

      const g = grid.grains[srcIdx] ?? 0
      if (g === 0) continue

      const inAnchoredFloor = y >= floorKeepTop && (keepFloorCol[x] ?? 0) === 1
      const nx = inAnchoredFloor ? x : x + dx
      const ny = inAnchoredFloor ? y : y + dy
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue
      const dstIdx = ny * cols + nx
      if ((nextGrains[dstIdx] ?? 0) !== 0) continue
      nextGrains[dstIdx] = g
      nextShade[dstIdx] = grid.shade[srcIdx] ?? 128
      nextBorn[dstIdx] = grid.born[srcIdx] ?? 0
      count++
    }
  }

  grid.grains = nextGrains
  grid.shade = nextShade
  grid.born = nextBorn
  grid.solid = nextSolid
  grid.stepTag.fill(0)
  grid.grainCount = count
  grid.renderFullDirty = true

  // Wake top/bottom/side boundaries where scrolled grains may now overhang.
  for (let cx = 0; cx < grid.chunksX; cx++) {
    wakeChunk(grid.activeChunks, grid.chunksX, grid.chunksY, cx, 0)
    wakeChunk(grid.activeChunks, grid.chunksX, grid.chunksY, cx, grid.chunksY - 1)
  }
  recountActiveChunks(grid)
}

/** Resizes the simulation grid while preserving overlapping grains and restamping cards. */
export function resizeSnowWorld(world: SnowWorld, width: number, height: number): void {
  const old = world.grid
  world.width = width
  world.height = height
  const next = createSnowGrid(width, height, old.cellSize)
  const copyCols = Math.min(old.cols, next.cols)
  const copyRows = Math.min(old.rows, next.rows)
  let count = 0

  for (let y = 0; y < copyRows; y++) {
    const srcOff = y * old.cols
    const dstOff = y * next.cols
    for (let x = 0; x < copyCols; x++) {
      const g = old.grains[srcOff + x] ?? 0
      if (g === 0) continue
      next.grains[dstOff + x] = g
      next.shade[dstOff + x] = old.shade[srcOff + x] ?? 128
      next.born[dstOff + x] = old.born[srcOff + x] ?? 0
      count++
    }
  }

  next.grainCount = count
  next.birthSeq = old.birthSeq
  next.stepCount = old.stepCount
  next.renderFullDirty = true
  if (next.chunksY > 0 && next.chunksX > 0) {
    for (let cx = 0; cx < next.chunksX; cx++) {
      wakeChunk(next.activeChunks, next.chunksX, next.chunksY, cx, next.chunksY - 1)
      if (old.rows > next.rows && next.chunksY > 1) {
        wakeChunk(next.activeChunks, next.chunksX, next.chunksY, cx, next.chunksY - 2)
      }
    }
  }
  recountActiveChunks(next)
  world.grid = next

  if (world.rects.length > 0) {
    syncCardRects(world, world.rects, world.toolbarBottom, world.scroll)
  }
}

/**
 * Stamps non-moving card top ledges into the terrain grid, rides heaps across pure scrolls,
 * and wakes unsupported grains whenever a card moves, resizes, or disappears.
 */
export function syncCardRects(
  world: SnowWorld,
  rects: readonly CardRect[],
  toolbarBottom?: number,
  scroll: { x: number; y: number } = { x: 0, y: 0 },
  _opts?: { reducedMotion?: boolean | undefined; rand?: (() => number) | undefined },
): void {
  if (toolbarBottom !== undefined) world.toolbarBottom = toolbarBottom
  const grid = world.grid
  const cs = grid.cellSize

  if (world.hasScroll) {
    const dsx = Math.trunc((scroll.x - world.scroll.x) / cs)
    const dsy = Math.trunc((scroll.y - world.scroll.y) / cs)
    if (dsx !== 0 || dsy !== 0) {
      shiftGridByCells(world, -dsx, -dsy)
      world.scroll = { x: world.scroll.x + dsx * cs, y: world.scroll.y + dsy * cs }
    }
  } else {
    world.scroll = { x: scroll.x, y: scroll.y }
    world.hasScroll = true
  }

  const prevRects = world.rects
  world.rects = rects.map(r => ({ ...r }))

  if (grid.cols === 0 || grid.rows === 0) return

  grid.prevSolid.set(grid.solid)
  grid.solid.fill(SOLID_NONE)

  const prevById = new Map<string, CardRect>()
  for (let i = 0; i < prevRects.length; i++) {
    const r = prevRects[i]
    if (r) prevById.set(r.id, r)
  }

  for (let i = 0; i < world.rects.length; i++) {
    const rect = world.rects[i]
    if (!rect) continue
    const span = rectSpan(rect, grid, world.toolbarBottom, world.height, prevById.get(rect.id))
    if (!span) continue
    const sType = cardSolidType(rect.col)
    const rowOff = span.row * grid.cols
    for (let x = span.x0; x <= span.x1; x++) {
      const idx = rowOff + x
      grid.solid[idx] = sType
      if ((grid.grains[idx] ?? 0) !== 0) {
        displaceGrainAround(grid, x, span.row)
      }
      if (sType === SOLID_WORK) {
        wakeCellBoth(grid, x, span.row)
        if (span.row > 0) wakeCellBoth(grid, x, span.row - 1)
      }
    }
  }

  const wakeColumnLoss = (x: number, row: number) => {
    const topY = Math.max(0, row - 24)
    const botY = Math.min(grid.rows - 1, row + 2)
    for (let y = topY; y <= botY; y += CHUNK_SIZE) {
      wakeCellBoth(grid, x, y)
    }
    wakeCellBoth(grid, x, row)
    wakeCellBoth(grid, x, topY)
    if (x > 0) wakeCellBoth(grid, x - 1, row)
    if (x + 1 < grid.cols) wakeCellBoth(grid, x + 1, row)
  }

  // Check previous solid cells that disappeared (moved, narrowed, or removed).
  const checkSpanLoss = (x0: number, x1: number, row: number) => {
    const r0 = Math.max(0, row - 1)
    const r1 = Math.min(grid.rows - 1, row + 1)
    for (let r = r0; r <= r1; r++) {
      const off = r * grid.cols
      for (let x = Math.max(0, x0 - 1); x <= Math.min(grid.cols - 1, x1 + 1); x++) {
        const idx = off + x
        if ((grid.prevSolid[idx] ?? 0) !== SOLID_NONE && (grid.solid[idx] ?? 0) === SOLID_NONE) {
          wakeColumnLoss(x, r)
        }
      }
    }
  }

  for (let i = 0; i < prevRects.length; i++) {
    const r = prevRects[i]
    if (!r) continue
    const span = rectSpan(r, grid, world.toolbarBottom, world.height)
    if (span) checkSpanLoss(span.x0, span.x1, span.row)
  }

  // Also check any cell in prevSolid across the grid if scroll shifted old terrain outside prevRects.
  for (let cy = 0; cy < grid.chunksY; cy++) {
    const y0 = cy * CHUNK_SIZE
    const y1 = Math.min(grid.rows, y0 + CHUNK_SIZE)
    for (let cx = 0; cx < grid.chunksX; cx++) {
      const x0 = cx * CHUNK_SIZE
      const x1 = Math.min(grid.cols, x0 + CHUNK_SIZE)
      let lost = false
      for (let y = y0; y < y1 && !lost; y++) {
        const off = y * grid.cols
        for (let x = x0; x < x1; x++) {
          const idx = off + x
          if ((grid.prevSolid[idx] ?? 0) !== SOLID_NONE && (grid.solid[idx] ?? 0) === SOLID_NONE) {
            wakeColumnLoss(x, y)
            lost = true
            break
          }
        }
      }
    }
  }

  recountActiveChunks(grid)
}

function isCellFree(grid: SnowGrid, x: number, y: number): boolean {
  if (x < 0 || x >= grid.cols || y < 0 || y >= grid.rows) return false
  const idx = y * grid.cols + x
  return (grid.grains[idx] ?? 0) === 0 && (grid.solid[idx] ?? 0) === SOLID_NONE
}

function probeSupport(grid: SnowGrid, x: number, y: number): { support: number; height: number } {
  const maxProbe = DONE_MAX_HEAP_CELLS + 3
  const cols = grid.cols
  const rows = grid.rows
  for (let d = 1; d <= maxProbe; d++) {
    const py = y + d
    if (py >= rows) return { support: SOLID_NONE, height: d }
    const pIdx = py * cols + x
    const s = grid.solid[pIdx] ?? SOLID_NONE
    if (s !== SOLID_NONE) return { support: s, height: d }
    if ((grid.grains[pIdx] ?? 0) === 0) return { support: SOLID_NONE, height: 1 }
  }
  return { support: SOLID_NONE, height: maxProbe }
}

function tryLateralRoll(
  grid: SnowGrid,
  x: number,
  y: number,
  dir: number,
  height: number,
  maxH: number,
  prob: number,
  tag: number,
  rand: () => number,
): boolean {
  const cols = grid.cols
  if (!isCellFree(grid, x + dir, y)) return false
  const x2 = x + dir * 2
  const twoFree = isCellFree(grid, x2, y) && isCellFree(grid, x2, y + 1)
  if (twoFree) {
    if (rand() < prob) {
      moveGrain(grid, x, y, x + dir, y, tag, grid.nextActiveChunks)
      return true
    }
    return false
  }
  if (height > maxH) {
    const x3 = x + dir * 3
    if (
      x2 >= 0 &&
      x2 < cols &&
      isCellFree(grid, x2, y) &&
      isCellFree(grid, x3, y) &&
      isCellFree(grid, x3, y + 1) &&
      rand() < 0.75
    ) {
      moveGrain(grid, x, y, x + dir, y, tag, grid.nextActiveChunks)
      return true
    }
  }
  return false
}

/** Runs one cellular-automaton substep over active chunks only (fall, diagonal slide, angle of repose). */
export function stepGrains(world: SnowWorld, rand: () => number = Math.random): void {
  const grid = world.grid
  const cols = grid.cols
  const rows = grid.rows
  if (cols === 0 || rows === 0) {
    grid.lastSimulatedCells = 0
    grid.activeChunkCount = 0
    return
  }

  grid.stepCount++
  let tag = grid.stepCount % 255
  if (tag === 0) {
    grid.stepTag.fill(0)
    tag = 1
    grid.stepCount = 1
  }

  grid.nextActiveChunks.fill(0)
  const leftToRight = (grid.stepCount & 1) === 0
  let simulatedCells = 0

  for (let cy = grid.chunksY - 1; cy >= 0; cy--) {
    const yStart = Math.min(rows - 1, (cy + 1) * CHUNK_SIZE - 1)
    const yEnd = cy * CHUNK_SIZE

    for (let cxStep = 0; cxStep < grid.chunksX; cxStep++) {
      const cx = leftToRight ? cxStep : grid.chunksX - 1 - cxStep
      const cIdx = cy * grid.chunksX + cx
      if ((grid.activeChunks[cIdx] ?? 0) === 0) continue

      const xStart = cx * CHUNK_SIZE
      const xEnd = Math.min(cols - 1, xStart + CHUNK_SIZE - 1)

      for (let y = yStart; y >= yEnd; y--) {
        if (y >= rows - 1) {
          simulatedCells += xEnd - xStart + 1
          continue
        }
        const rowOff = y * cols
        const belowOff = (y + 1) * cols

        for (let lx = 0; lx <= xEnd - xStart; lx++) {
          const x = leftToRight ? xStart + lx : xEnd - lx
          simulatedCells++
          const idx = rowOff + x
          if ((grid.grains[idx] ?? 0) === 0) continue
          if ((grid.stepTag[idx] ?? 0) === tag) continue

          // 1. Fall straight down with gentle air dispersion so streams break up naturally.
          const downIdx = belowOff + x
          if ((grid.grains[downIdx] ?? 0) === 0 && (grid.solid[downIdx] ?? 0) === SOLID_NONE) {
            const r = rand()
            if (r < 0.14) {
              wakeCell(grid, x, y, grid.nextActiveChunks)
              continue
            }
            if (r < 0.28) {
              const ad = rand() < 0.5 ? -1 : 1
              const ax = x + ad
              if (
                ax >= 0 &&
                ax < cols &&
                (grid.solid[rowOff + ax] ?? 0) === SOLID_NONE &&
                isCellFree(grid, ax, y + 1)
              ) {
                moveGrain(grid, x, y, ax, y + 1, tag, grid.nextActiveChunks)
                continue
              }
            }
            moveGrain(grid, x, y, x, y + 1, tag, grid.nextActiveChunks)
            continue
          }

          // 2. Diagonal slide down-left or down-right (random tie break).
          const d = rand() < 0.5 ? -1 : 1
          const x1 = x + d
          const x2 = x - d
          if (x1 >= 0 && x1 < cols && (grid.solid[rowOff + x1] ?? 0) === SOLID_NONE && isCellFree(grid, x1, y + 1)) {
            moveGrain(grid, x, y, x1, y + 1, tag, grid.nextActiveChunks)
            continue
          }
          if (x2 >= 0 && x2 < cols && (grid.solid[rowOff + x2] ?? 0) === SOLID_NONE && isCellFree(grid, x2, y + 1)) {
            moveGrain(grid, x, y, x2, y + 1, tag, grid.nextActiveChunks)
            continue
          }

          // 3. Angle of repose on surface grains so mounds spread naturally and spill off edges.
          const exposed = y === 0 || (grid.grains[idx - cols] ?? 0) === 0
          if (!exposed) continue

          const { support, height } = probeSupport(grid, x, y)
          if (height < 2) continue

          const maxH =
            support === SOLID_DONE
              ? DONE_MAX_HEAP_CELLS
              : support === SOLID_NONE
                ? FLOOR_MAX_HEAP_CELLS
                : CARD_MAX_HEAP_CELLS
          const prob = height > maxH ? 0.9 : support === SOLID_DONE ? 0.42 : support === SOLID_NONE ? 0.72 : 0.6

          if (tryLateralRoll(grid, x, y, d, height, maxH, prob, tag, rand)) continue
          tryLateralRoll(grid, x, y, -d, height, maxH, prob, tag, rand)
        }
      }
    }
  }

  const swap = grid.activeChunks
  grid.activeChunks = grid.nextActiveChunks
  grid.nextActiveChunks = swap
  grid.lastSimulatedCells = simulatedCells
  recountActiveChunks(grid)
}

function isRestingGrain(grid: SnowGrid, x: number, y: number): boolean {
  const maxProbe = DONE_MAX_HEAP_CELLS + 8
  const cols = grid.cols
  const rows = grid.rows
  for (let d = 1; d <= maxProbe; d++) {
    const py = y + d
    if (py >= rows) return true
    const idx = py * cols + x
    if ((grid.solid[idx] ?? SOLID_NONE) !== SOLID_NONE) return true
    if ((grid.grains[idx] ?? 0) === 0) return false
  }
  return true
}

function depositFlakeCluster(world: SnowWorld, gx: number, gy: number, layer: FlakeLayer, rand: () => number): void {
  const grid = world.grid
  const count = layer === 2 ? 9 + Math.floor(rand() * 5) : 5 + Math.floor(rand() * 4)
  let placed = 0
  const offsetsX = [0, -1, 1, 0, -1, 1, 0, -1, 1, 0, -1, 1, 0]

  for (let i = 0; i < offsetsX.length && placed < count; i++) {
    const ox = offsetsX[i] ?? 0
    const cx = gx + ox
    if (cx < 0 || cx >= grid.cols) continue
    for (let up = 0; up <= 5; up++) {
      const cy = gy - up
      if (cy < 0) break
      const idx = cy * grid.cols + cx
      if ((grid.solid[idx] ?? 0) !== SOLID_NONE) continue
      if ((grid.grains[idx] ?? 0) === 0) {
        if (placeGrain(world, cx, cy, { rand })) placed++
        break
      }
    }
  }
}

function meltWorkingCards(world: SnowWorld): void {
  const grid = world.grid
  const cols = grid.cols
  const rows = grid.rows
  if (cols === 0 || rows === 0) return

  for (let i = 0; i < world.rects.length; i++) {
    const rect = world.rects[i]
    if (!rect) continue
    if (rect.col !== 'work') continue
    const span = rectSpan(rect, grid, world.toolbarBottom, world.height)
    if (!span) continue

    const topRow = Math.max(0, span.row - WORK_MELT_HEIGHT_CELLS)
    let budget = Math.max(12, Math.ceil((span.x1 - span.x0 + 1) * 0.25))

    for (let y = span.row - 1; y >= topRow && budget > 0; y--) {
      const off = y * cols
      for (let x = span.x0; x <= span.x1 && budget > 0; x++) {
        const idx = off + x
        const g = grid.grains[idx] ?? 0
        if (g === 0) continue
        budget--
        const next = g - WORK_MELT_STEP
        if (next <= 0) {
          removeGrain(world, x, y)
        } else {
          grid.grains[idx] = next
          wakeCell(grid, x, y)
          markRenderDirty(grid, x, y)
        }
      }
    }
  }
}

function meltExcessFloor(world: SnowWorld, rand: () => number): void {
  const grid = world.grid
  const cols = grid.cols
  const rows = grid.rows
  if (cols === 0 || rows === 0) return

  const capTop = Math.max(0, rows - FLOOR_MAX_HEAP_CELLS)
  const scanTop = Math.max(0, rows - FLOOR_ZONE_ROWS)

  for (let y = scanTop; y < capTop; y++) {
    const off = y * cols
    for (let x = 0; x < cols; x++) {
      const idx = off + x
      const g = grid.grains[idx] ?? 0
      if (g === 0) continue
      // Only melt settled floor stacks, not grains falling in mid-air above a gap.
      if (y + 1 < rows && (grid.grains[(y + 1) * cols + x] ?? 0) === 0) continue
      const { support } = probeSupport(grid, x, y)
      if (support !== SOLID_NONE) continue
      const next = g - FLOOR_MELT_STEP
      if (next <= 0) {
        removeGrain(world, x, y)
      } else {
        grid.grains[idx] = next
        wakeCell(grid, x, y)
        markRenderDirty(grid, x, y)
      }
    }
  }

  // Gentle ambient floor turnover (a few bottom cells per frame).
  for (let s = 0; s < 3; s++) {
    const rx = Math.floor(rand() * cols)
    const ry = Math.max(0, rows - 1 - Math.floor(rand() * Math.min(FLOOR_MAX_HEAP_CELLS, rows)))
    const idx = ry * cols + rx
    const g = grid.grains[idx] ?? 0
    if (g === 0) continue
    if ((grid.solid[idx] ?? 0) !== SOLID_NONE) continue
    const { support } = probeSupport(grid, rx, ry)
    if (support !== SOLID_NONE) continue
    const next = g - FLOOR_MELT_STEP
    if (next <= 0) removeGrain(world, rx, ry)
    else {
      grid.grains[idx] = next
      markRenderDirty(grid, rx, ry)
    }
  }
}

function enforceGrainCap(world: SnowWorld): void {
  const grid = world.grid
  if (grid.grainCount <= world.maxGrains) return
  const cols = grid.cols
  const rows = grid.rows
  let excess = grid.grainCount - world.maxGrains

  const evictFromCandidates = (entries: { idx: number; born: number }[]) => {
    if (entries.length === 0 || excess <= 0) return
    entries.sort((a, b) => a.born - b.born)
    const n = Math.min(excess, entries.length)
    for (let i = 0; i < n; i++) {
      const item = entries[i]
      if (!item) continue
      const gx = item.idx % cols
      const gy = Math.floor(item.idx / cols)
      if (removeGrain(world, gx, gy)) excess--
    }
  }

  // 1. Oldest floor grains first.
  const floorStart = Math.max(0, rows - FLOOR_ZONE_ROWS)
  const floorEntries: { idx: number; born: number }[] = []
  for (let y = floorStart; y < rows; y++) {
    const off = y * cols
    for (let x = 0; x < cols; x++) {
      const idx = off + x
      if ((grid.grains[idx] ?? 0) === 0) continue
      const { support } = probeSupport(grid, x, y)
      if (support === SOLID_NONE) {
        floorEntries.push({ idx, born: grid.born[idx] ?? 0 })
      }
    }
  }
  evictFromCandidates(floorEntries)
  if (excess <= 0) return

  // 2. Oldest non-done card grains next.
  const nonDoneEntries: { idx: number; born: number }[] = []
  const doneEntries: { idx: number; born: number }[] = []
  for (let y = 0; y < rows; y++) {
    const off = y * cols
    for (let x = 0; x < cols; x++) {
      const idx = off + x
      if ((grid.grains[idx] ?? 0) === 0) continue
      const { support } = probeSupport(grid, x, y)
      const entry = { idx, born: grid.born[idx] ?? 0 }
      if (support === SOLID_DONE) doneEntries.push(entry)
      else nonDoneEntries.push(entry)
    }
  }
  evictFromCandidates(nonDoneEntries)
  if (excess <= 0) return

  // 3. Oldest remaining grains as last resort.
  evictFromCandidates(doneEntries)
}

/** Advances airborne flakes, converts landings to grains, steps active chunks, melts warm cards, and enforces caps. */
export function stepSnow(world: SnowWorld, dtSeconds: number, rand: () => number = Math.random): void {
  const dt = Math.min(Math.max(dtSeconds, 0), MAX_DT)
  if (dt === 0 || world.width <= 0 || world.height <= 0) return

  world.time += dt
  const grid = world.grid
  const cs = grid.cellSize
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

    let landed = false
    if (f.depth >= LAND_DEPTH_MIN && f.y >= world.toolbarBottom && grid.cols > 0 && grid.rows > 0) {
      const gx = Math.floor(f.x / cs)
      if (gx >= 0 && gx < grid.cols) {
        const y0 = Math.max(0, Math.floor(prevY / cs))
        const y1 = Math.min(grid.rows - 1, Math.floor(f.y / cs))
        for (let py = y0; py <= y1; py++) {
          const idx = py * grid.cols + gx
          const s = grid.solid[idx] ?? SOLID_NONE
          const g = grid.grains[idx] ?? 0
          if (s === SOLID_WORK) {
            landed = true
            break
          }
          if (s !== SOLID_NONE || py === grid.rows - 1 || (g > 0 && isRestingGrain(grid, gx, py))) {
            const depositY = s === SOLID_NONE && g === 0 ? py : Math.max(0, py - 1)
            depositFlakeCluster(world, gx, depositY, f.layer, rand)
            landed = true
            break
          }
        }
      }
    }

    if (landed || f.y > world.height + 10) {
      world.flakes[i] = spawnFlake(world.width, world.height, { fromTop: true, rand })
    }
  }

  grid.substepAccum += dt * SUBSTEP_HZ
  const substeps = Math.min(MAX_SUBSTEPS_PER_FRAME, Math.floor(grid.substepAccum))
  grid.substepAccum -= substeps
  for (let s = 0; s < substeps; s++) {
    stepGrains(world, rand)
  }
  if (substeps === 0) {
    grid.lastSimulatedCells = 0
  }

  meltWorkingCards(world)
  meltExcessFloor(world, rand)
  enforceGrainCap(world)
}

/** Pushes nearby grains aside along cursor motion so the pointer brushes gently through heaps. */
export function brushSnow(
  world: SnowWorld,
  x: number,
  y: number,
  vx: number,
  vy: number,
  rand: () => number = Math.random,
): number {
  const speed = Math.hypot(vx, vy)
  if (speed <= 10 || world.grid.cols === 0 || world.grid.rows === 0) return 0

  const grid = world.grid
  const cs = grid.cellSize
  const cx = Math.floor(x / cs)
  const cy = Math.floor(y / cs)
  const r = Math.max(2, Math.round(BRUSH_RADIUS_PX / cs))

  const ux = vx / speed
  const uy = Math.min(vy / speed, -0.25)
  const uLen = Math.hypot(ux, uy) || 1
  const dirX = ux / uLen
  const dirY = uy / uLen

  const tag = (grid.stepCount % 255) + 1
  let moved = 0

  const x0 = Math.max(0, cx - r)
  const x1 = Math.min(grid.cols - 1, cx + r)
  const y0 = Math.max(0, cy - r)
  const y1 = Math.min(grid.rows - 1, cy + r)

  for (let gy = y0; gy <= y1; gy++) {
    for (let gx = x0; gx <= x1; gx++) {
      const dx = gx - cx
      const dy = gy - cy
      if (dx * dx + dy * dy > r * r) continue
      const idx = gy * grid.cols + gx
      if ((grid.grains[idx] ?? 0) === 0) continue

      const pushDist = 2 + Math.floor(rand() * 3)
      const jitterX = Math.round((rand() - 0.5) * 1.4)
      let placed = false
      for (let dist = pushDist; dist >= 1 && !placed; dist--) {
        const tx = Math.round(gx + dirX * dist) + jitterX
        const ty = Math.round(gy + dirY * dist)
        if (isCellFree(grid, tx, ty)) {
          moveGrain(grid, gx, gy, tx, ty, tag, grid.activeChunks)
          moved++
          placed = true
        }
      }
    }
  }

  if (moved > 0) recountActiveChunks(grid)
  return moved
}

/**
 * Renders dirty chunks of the grain grid into a grid-resolution RGBA ImageData buffer (`cols * rows * 4`).
 * Returns true if any pixels changed and `putImageData` should run, false when idle/clean.
 */
export function renderGridToImageData(world: SnowWorld, data: Uint8ClampedArray, dark: boolean): boolean {
  const grid = world.grid
  const cols = grid.cols
  const rows = grid.rows
  if (cols === 0 || rows === 0 || data.length < cols * rows * 4) return false

  let anyDirty = grid.renderFullDirty
  if (!anyDirty) {
    for (let i = 0; i < grid.renderDirtyChunks.length; i++) {
      if ((grid.renderDirtyChunks[i] ?? 0) !== 0) {
        anyDirty = true
        break
      }
    }
  }
  if (!anyDirty) return false

  const grains = grid.grains
  const shadeArr = grid.shade

  const renderChunk = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y < y1; y++) {
      const rowOff = y * cols
      for (let x = x0; x < x1; x++) {
        const idx = rowOff + x
        const p = idx * 4
        const g = grains[idx] ?? 0

        if (g === 0) {
          const gUp1 = y > 0 ? (grains[idx - cols] ?? 0) : 0
          const gUp2 = y > 1 ? (grains[idx - cols * 2] ?? 0) : 0
          const gDiagL = y > 0 && x > 0 ? (grains[idx - cols - 1] ?? 0) : 0
          const gDiagR = y > 0 && x + 1 < cols ? (grains[idx - cols + 1] ?? 0) : 0
          const gDiag = Math.max(gDiagL, gDiagR)

          if (dark) {
            if (gUp1 > 0) {
              data[p] = 0
              data[p + 1] = 0
              data[p + 2] = 0
              data[p + 3] = Math.round(0.28 * gUp1)
            } else {
              data[p] = 0
              data[p + 1] = 0
              data[p + 2] = 0
              data[p + 3] = 0
            }
          } else if (gUp1 > 0) {
            data[p] = 62
            data[p + 1] = 94
            data[p + 2] = 140
            data[p + 3] = Math.round(0.42 * gUp1)
          } else if (gUp2 > 0) {
            data[p] = 78
            data[p + 1] = 110
            data[p + 2] = 154
            data[p + 3] = Math.round(0.2 * gUp2)
          } else if (gDiag > 0) {
            data[p] = 88
            data[p + 1] = 120
            data[p + 2] = 162
            data[p + 3] = Math.round(0.14 * gDiag)
          } else {
            data[p] = 0
            data[p + 1] = 0
            data[p + 2] = 0
            data[p + 3] = 0
          }
          continue
        }

        const lifeNorm = g / 255
        const s = ((shadeArr[idx] ?? 128) - 128) / 128
        const airAbove = y === 0 || (grains[idx - cols] ?? 0) === 0
        const airAbove2 = y <= 1 || (grains[idx - cols * 2] ?? 0) === 0
        const airLeft = x === 0 || (grains[idx - 1] ?? 0) === 0
        const airRight = x === cols - 1 || (grains[idx + 1] ?? 0) === 0
        const isolated = airAbove && (airLeft || airRight)

        if (dark) {
          let rCol: number
          let gCol: number
          let bCol: number
          let baseAlpha: number
          if (airAbove) {
            rCol = 242 + s * 10
            gCol = 247 + s * 7
            bCol = 255
            baseAlpha = isolated ? 0.72 : 0.92 + s * 0.04
          } else if (airAbove2) {
            rCol = 222 + s * 12
            gCol = 232 + s * 10
            bCol = 248 + s * 5
            baseAlpha = 0.88 + s * 0.04
          } else {
            rCol = 198 + s * 14
            gCol = 212 + s * 12
            bCol = 235 + s * 8
            baseAlpha = 0.84 + s * 0.04
          }
          data[p] = Math.max(0, Math.min(255, Math.round(rCol)))
          data[p + 1] = Math.max(0, Math.min(255, Math.round(gCol)))
          data[p + 2] = Math.max(0, Math.min(255, Math.round(bCol)))
          data[p + 3] = Math.max(0, Math.min(255, Math.round(255 * baseAlpha * lifeNorm)))
        } else {
          let rCol: number
          let gCol: number
          let bCol: number
          let baseAlpha: number
          if (airAbove) {
            rCol = 248 + s * 7
            gCol = 251 + s * 4
            bCol = 255
            baseAlpha = isolated ? 0.78 : 0.98
          } else if (airAbove2) {
            rCol = 216 + s * 12
            gCol = 230 + s * 10
            bCol = 248 + s * 6
            baseAlpha = 0.96
          } else {
            rCol = 190 + s * 14
            gCol = 210 + s * 12
            bCol = 236 + s * 8
            baseAlpha = 0.94
          }
          data[p] = Math.max(0, Math.min(255, Math.round(rCol)))
          data[p + 1] = Math.max(0, Math.min(255, Math.round(gCol)))
          data[p + 2] = Math.max(0, Math.min(255, Math.round(bCol)))
          data[p + 3] = Math.max(0, Math.min(255, Math.round(255 * baseAlpha * lifeNorm)))
        }
      }
    }
  }

  if (grid.renderFullDirty) {
    renderChunk(0, 0, cols, rows)
  } else {
    for (let cy = 0; cy < grid.chunksY; cy++) {
      const y0 = cy * CHUNK_SIZE
      const y1 = Math.min(rows, y0 + CHUNK_SIZE)
      for (let cx = 0; cx < grid.chunksX; cx++) {
        const cIdx = cy * grid.chunksX + cx
        if ((grid.renderDirtyChunks[cIdx] ?? 0) === 0) continue
        const x0 = cx * CHUNK_SIZE
        const x1 = Math.min(cols, x0 + CHUNK_SIZE)
        renderChunk(x0, y0, x1, y1)
      }
    }
  }

  grid.renderFullDirty = false
  grid.renderDirtyChunks.fill(0)
  return true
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
 * Populates calm static flakes and deterministic granular card heaps under reduced motion.
 * Keeps already-seeded airborne flakes stable across board updates/scrolls so static snow never jumps.
 */
export function seedStaticSnow(world: SnowWorld, rand?: () => number): void {
  world.fade = 1
  const grid = world.grid
  grid.grains.fill(0)
  grid.shade.fill(0)
  grid.born.fill(0)
  grid.stepTag.fill(0)
  grid.activeChunks.fill(0)
  grid.nextActiveChunks.fill(0)
  grid.grainCount = 0
  grid.activeChunkCount = 0
  grid.renderFullDirty = true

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
    const flakeRand = rand ?? seededRand(1058)
    world.flakes = []
    const staticCount = Math.min(world.maxFlakes, 32)
    for (let i = 0; i < staticCount; i++) {
      world.flakes.push(spawnFlake(world.width, world.height, { fromTop: false, rand: flakeRand }))
    }
    world.staticSize = { width: world.width, height: world.height }
  }

  for (let r = 0; r < world.rects.length; r++) {
    const rect = world.rects[r]
    if (!rect || rect.col === 'work') continue
    const span = rectSpan(rect, grid, world.toolbarBottom, world.height)
    if (!span) continue

    const cardRand = rand ?? seededRand(hashString(rect.id))
    const isDone = rect.col === 'done'
    const peak = isDone ? DONE_MAX_HEAP_CELLS - 1 : 3
    const len = span.x1 - span.x0 + 1

    for (let x = span.x0; x <= span.x1; x++) {
      const t = (x - span.x0 + 0.5) / Math.max(1, len)
      const dome = Math.sin(t * Math.PI)
      const jitter = (cardRand() - 0.5) * 1.1
      const h = Math.max(isDone ? 1 : 0, Math.min(peak, Math.round(dome * peak + jitter)))
      for (let dh = 1; dh <= h; dh++) {
        placeGrain(world, x, span.row - dh, { rand: cardRand })
      }
    }
  }

  const relaxRand = rand ?? seededRand(4242)
  for (let i = 0; i < 18; i++) {
    stepGrains(world, relaxRand)
  }
  grid.activeChunks.fill(0)
  grid.activeChunkCount = 0
  grid.renderFullDirty = true
}

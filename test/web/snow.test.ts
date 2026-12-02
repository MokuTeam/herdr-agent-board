import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BOTTOM_FADE_PX,
  brushSnow,
  CARD_EDGE_INSET,
  CARD_MAX_HEAP_CELLS,
  CELL_SIZE,
  createSnowWorld,
  DONE_MAX_HEAP_CELLS,
  FADE_IN_SEC,
  FADE_OUT_SEC,
  FLOOR_MAX_HEAP_CELLS,
  flakeOpacity,
  frostTransitionFrom,
  IDLE_TIMEOUT_MS,
  isWinterMonth,
  LAND_DEPTH_MIN,
  MAX_DT,
  MAX_FLAKES,
  MAX_GRAINS,
  placeGrain,
  renderGridToImageData,
  resizeSnowWorld,
  resolveSnowEnabled,
  SNOW_KEY,
  seedStaticSnow,
  shouldAnimateSnow,
  smoothFade,
  spawnFlake,
  stepFade,
  stepGrains,
  stepSnow,
  syncCardRects,
  targetFlakeCount,
} from '../../web/src/models/snow.ts'

function seqRand(values: readonly number[]): () => number {
  let i = 0
  return () => values[i++ % values.length] ?? 0.5
}

function lcgRand(seed = 42): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x100000000
  }
}

function countGrainsInRect(
  world: ReturnType<typeof createSnowWorld>,
  x0Px: number,
  x1Px: number,
  y0Px: number,
  y1Px: number,
): number {
  const { grid } = world
  const x0 = Math.max(0, Math.floor(x0Px / grid.cellSize))
  const x1 = Math.min(grid.cols - 1, Math.floor(x1Px / grid.cellSize))
  const y0 = Math.max(0, Math.floor(y0Px / grid.cellSize))
  const y1 = Math.min(grid.rows - 1, Math.floor(y1Px / grid.cellSize))
  let count = 0
  for (let y = y0; y <= y1; y++) {
    const off = y * grid.cols
    for (let x = x0; x <= x1; x++) {
      if ((grid.grains[off + x] ?? 0) > 0) count++
    }
  }
  return count
}

describe('snow defaults, pause rules, and 3-layer flakes (#1053 / #1058)', () => {
  test('isWinterMonth is true for Dec, Jan, Feb and false for Mar..Nov', () => {
    const months = Array.from({ length: 12 }, (_, m) => isWinterMonth(new Date(Date.UTC(2026, m, 15, 12))))
    expect(months).toEqual([true, true, false, false, false, false, false, false, false, false, false, true])
  })

  test('resolveSnowEnabled follows winter default, reduced-motion opt-out, and explicit overrides', () => {
    const jan = new Date(Date.UTC(2026, 0, 10, 12))
    const jul = new Date(Date.UTC(2026, 6, 10, 12))
    expect(SNOW_KEY).toBe('board.snow')
    expect(resolveSnowEnabled(null, { now: jan, reducedMotion: false })).toBe(true)
    expect(resolveSnowEnabled(null, { now: jan, reducedMotion: true })).toBe(false)
    expect(resolveSnowEnabled(null, { now: jul, reducedMotion: false })).toBe(false)
    expect(resolveSnowEnabled('0', { now: jan, reducedMotion: false })).toBe(false)
    expect(resolveSnowEnabled('1', { now: jul, reducedMotion: true })).toBe(true)
  })

  test('shouldAnimateSnow pauses when disabled, hidden, idle, or reduced motion', () => {
    expect(shouldAnimateSnow({ enabled: true, hidden: false, idleMs: 0, reducedMotion: false })).toBe(true)
    expect(shouldAnimateSnow({ enabled: true, hidden: false, idleMs: IDLE_TIMEOUT_MS - 1, reducedMotion: false })).toBe(
      true,
    )
    expect(shouldAnimateSnow({ enabled: false, hidden: false, idleMs: 0, reducedMotion: false })).toBe(false)
    expect(shouldAnimateSnow({ enabled: true, hidden: true, idleMs: 0, reducedMotion: false })).toBe(false)
    expect(shouldAnimateSnow({ enabled: true, hidden: false, idleMs: IDLE_TIMEOUT_MS, reducedMotion: false })).toBe(
      false,
    )
    expect(shouldAnimateSnow({ enabled: true, hidden: false, idleMs: 0, reducedMotion: true })).toBe(false)
  })

  test('stepFade and smoothFade ease in on start and out on pause', () => {
    let f = 0
    f = stepFade(f, 1, FADE_IN_SEC / 2)
    expect(f).toBeCloseTo(0.5, 4)
    expect(smoothFade(f)).toBeCloseTo(0.5, 4)
    f = stepFade(f, 1, FADE_IN_SEC)
    expect(f).toBe(1)
    f = stepFade(f, 0, FADE_OUT_SEC / 2)
    expect(f).toBeCloseTo(0.5, 4)
    f = stepFade(f, 0, FADE_OUT_SEC)
    expect(f).toBe(0)
  })

  test('targetFlakeCount scales by viewport area and obeys caps', () => {
    expect(targetFlakeCount(0, 900)).toBe(0)
    expect(targetFlakeCount(1440, 0)).toBe(0)
    expect(targetFlakeCount(1440, 900, 0)).toBe(0)
    expect(targetFlakeCount(390, 844)).toBe(27)
    expect(targetFlakeCount(1280, 800)).toBe(85)
    expect(targetFlakeCount(1440, 900)).toBe(108)
    expect(targetFlakeCount(3840, 2160)).toBe(MAX_FLAKES)
  })

  test('spawnFlake correlates size, speed, and opacity across 3 depth layers', () => {
    const far = spawnFlake(1440, 900, { rand: seqRand([0.1, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]) })
    const mid = spawnFlake(1440, 900, { rand: seqRand([0.55, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]) })
    const near = spawnFlake(1440, 900, { rand: seqRand([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]) })

    expect([far.layer, mid.layer, near.layer]).toEqual([0, 1, 2])
    expect(far.depth).toBeLessThan(LAND_DEPTH_MIN)
    expect(mid.depth).toBeGreaterThanOrEqual(LAND_DEPTH_MIN)
    expect(near.depth).toBeGreaterThan(mid.depth)
    expect(far.radius).toBeLessThan(mid.radius)
    expect(mid.radius).toBeLessThan(near.radius)
    expect(far.vy).toBeLessThan(mid.vy)
    expect(mid.vy).toBeLessThan(near.vy)
    expect(far.opacity).toBeLessThan(mid.opacity)
    expect(mid.opacity).toBeLessThan(near.opacity)
  })

  test('stepSnow clamps huge dt to MAX_DT and never exceeds maxFlakes', () => {
    const world = createSnowWorld(800, 600, { prefill: false, maxFlakes: 20 })
    world.flakes.push({
      x: 400,
      y: 100,
      radius: 2,
      depth: 0.5,
      layer: 1,
      vy: 40,
      vx: 0,
      driftAmp: 0,
      driftFreq: 1,
      phase: 0,
      opacity: 0.5,
    })
    stepSnow(world, 60, () => 0.5)
    expect(world.flakes[0]?.y).toBeCloseTo(100 + 40 * MAX_DT, 4)

    for (let i = 0; i < 200; i++) {
      stepSnow(world, 0.03, lcgRand(i + 1))
      expect(world.flakes.length).toBeLessThanOrEqual(20)
    }
  })

  test('flakeOpacity fades softly near bottom and reaches zero at viewport bottom', () => {
    const h = 900
    expect(flakeOpacity({ y: 14, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: 400, opacity: 0.8 }, h)).toBeCloseTo(0.8, 4)
    expect(flakeOpacity({ y: h - BOTTOM_FADE_PX / 2, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: h, opacity: 0.8 }, h)).toBe(0)
    expect(flakeOpacity({ y: h + 15, opacity: 0.8 }, h)).toBe(0)
  })
})

describe('granular falling-sand physics (#1058)', () => {
  test('grains fall straight down onto solid card top and floor, while far flakes pass through', () => {
    const workRect = { id: 'c-work', left: 40, right: 200, top: 100, width: 160, col: 'work' as const }
    const extRect = { id: 'c-ext', left: 260, right: 420, top: 100, width: 160, col: 'ext' as const }
    const world = createSnowWorld(500, 300, { prefill: false, toolbarBottom: 40 })
    syncCardRects(world, [workRect, extRect], 40)

    // Grain placed above c-ext falls to solid row - 1 (top=100 -> row=50 -> rests at row=49).
    const gx = Math.floor(340 / CELL_SIZE)
    expect(placeGrain(world, gx, 40)).toBe(true)
    // Air-resistance pause (rand < 0.14) keeps the chunk awake and lands once gravity resumes.
    stepGrains(world, () => 0.05)
    expect(world.grid.activeChunkCount).toBeGreaterThan(0)
    for (let i = 0; i < 15; i++) stepGrains(world, () => 0.5)
    const { grid } = world
    expect(grid.grains[40 * grid.cols + gx]).toBe(0)
    expect(grid.grains[49 * grid.cols + gx]).toBeGreaterThan(0)

    // Grain placed in open space falls to bottom row (rows - 1).
    const openX = Math.floor(230 / CELL_SIZE)
    expect(placeGrain(world, openX, grid.rows - 8)).toBe(true)
    for (let i = 0; i < 15; i++) stepGrains(world, () => 0.5)
    expect(grid.grains[(grid.rows - 1) * grid.cols + openX]).toBeGreaterThan(0)

    // Far flake passes through c-ext; interactive flake deposits grains on c-ext and ignores c-work.
    world.flakes = [
      {
        x: 320,
        y: 99,
        radius: 1.3,
        depth: 0.2,
        layer: 0,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.3,
      },
      {
        x: 120,
        y: 99,
        radius: 2.8,
        depth: 0.85,
        layer: 2,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.7,
      },
    ]
    stepSnow(world, 0.04, () => 0.5)
    expect(countGrainsInRect(world, 40, 200, 60, 100)).toBe(0)

    const beforeExt = countGrainsInRect(world, 260, 420, 60, 100)
    world.flakes = [
      {
        x: 320,
        y: 99,
        radius: 2.8,
        depth: 0.85,
        layer: 2,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.7,
      },
    ]
    stepSnow(world, 0.04, () => 0.5)
    expect(countGrainsInRect(world, 260, 420, 60, 100)).toBeGreaterThan(beforeExt)

    // Airborne flakes pass through unsupported mid-air falling grains rather than creating floating bars.
    const midAirWorld = createSnowWorld(300, 300, { prefill: false, maxFlakes: 0 })
    placeGrain(midAirWorld, 50, 40)
    midAirWorld.flakes = [
      {
        x: 101,
        y: 79,
        radius: 2.8,
        depth: 0.85,
        layer: 2,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.7,
      },
    ]
    stepSnow(midAirWorld, 0.03, () => 0.5)
    expect(midAirWorld.grid.grainCount).toBe(1)
  })

  test('diagonal slide breaks ties left or right via random choice', () => {
    const rect = { id: 'card', left: 40, right: 200, top: 100, width: 160, col: 'ext' as const }
    const makeWorld = () => {
      const w = createSnowWorld(300, 200, { prefill: false })
      syncCardRects(w, [rect], 0)
      return w
    }
    const cx = Math.floor(120 / CELL_SIZE)
    const solidRow = Math.round(100 / CELL_SIZE)

    const leftW = makeWorld()
    placeGrain(leftW, cx, solidRow - 1)
    placeGrain(leftW, cx, solidRow - 2)
    stepGrains(leftW, () => 0.1)
    expect(leftW.grid.grains[(solidRow - 1) * leftW.grid.cols + (cx - 1)]).toBeGreaterThan(0)

    const rightW = makeWorld()
    placeGrain(rightW, cx, solidRow - 1)
    placeGrain(rightW, cx, solidRow - 2)
    stepGrains(rightW, () => 0.9)
    expect(rightW.grid.grains[(solidRow - 1) * rightW.grid.cols + (cx + 1)]).toBeGreaterThan(0)
  })

  test('angle of repose spreads dropped grains into a sloped mound instead of a tower, with higher heaps on done', () => {
    const buildMound = (col: 'ext' | 'done') => {
      const world = createSnowWorld(320, 200, { prefill: false })
      syncCardRects(world, [{ id: 'c', left: 40, right: 260, top: 120, width: 220, col }], 0)
      const cx = Math.floor(150 / CELL_SIZE)
      const solidRow = Math.round(120 / CELL_SIZE)
      const rand = lcgRand(7)
      for (let i = 0; i < 80; i++) {
        placeGrain(world, cx, solidRow - 12, { rand })
        for (let s = 0; s < 6; s++) stepGrains(world, rand)
      }
      for (let s = 0; s < 60; s++) stepGrains(world, rand)

      let minX = world.grid.cols
      let maxX = -1
      let maxH = 0
      for (let x = 0; x < world.grid.cols; x++) {
        let colH = 0
        for (let y = 0; y < solidRow; y++) {
          if ((world.grid.grains[y * world.grid.cols + x] ?? 0) > 0) colH++
        }
        if (colH > 0) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (colH > maxH) maxH = colH
        }
      }
      return { width: maxX - minX + 1, maxH }
    }

    const extMound = buildMound('ext')
    const doneMound = buildMound('done')

    // Sloped mound spreads wider than a 1:1 cone and respects card height limits.
    expect(extMound.maxH).toBeGreaterThanOrEqual(2)
    expect(extMound.maxH).toBeLessThanOrEqual(CARD_MAX_HEAP_CELLS + 1)
    expect(extMound.width).toBeGreaterThan(extMound.maxH * 2.5)
    expect(doneMound.maxH).toBeGreaterThanOrEqual(extMound.maxH)
    expect(doneMound.maxH).toBeLessThanOrEqual(DONE_MAX_HEAP_CELLS + 1)
  })

  test('grains piled near a card edge spill off and land on a card below or the floor', () => {
    const upper = { id: 'upper', left: 60, right: 200, top: 80, width: 140, col: 'ext' as const }
    const lower = { id: 'lower', left: 160, right: 320, top: 160, width: 160, col: 'ext' as const }
    const world = createSnowWorld(400, 260, { prefill: false })
    syncCardRects(world, [upper, lower], 0)

    const rightEdgeX = Math.floor((upper.right - CARD_EDGE_INSET) / CELL_SIZE)
    const upperRow = Math.round(upper.top / CELL_SIZE)
    const rand = lcgRand(19)

    for (let i = 0; i < 45; i++) {
      placeGrain(world, rightEdgeX - 2, upperRow - 8, { rand })
      for (let s = 0; s < 4; s++) stepGrains(world, rand)
    }
    for (let s = 0; s < 120; s++) stepGrains(world, rand)

    // Spilled grains landed on the lower card offset to the right of upper card's edge.
    const onLower = countGrainsInRect(world, upper.right, lower.right, 120, 162)
    expect(onLower).toBeGreaterThan(0)
  })

  test('card move collapses heap downward without vanishing, while pure scroll preserves heap', () => {
    const rect = { id: 'mover', left: 80, right: 240, top: 140, width: 160, col: 'ext' as const }
    const world = createSnowWorld(400, 300, { prefill: false })
    syncCardRects(world, [rect], 0, { x: 0, y: 0 })

    const row = Math.round(rect.top / CELL_SIZE)
    const x0 = Math.floor((rect.left + 20) / CELL_SIZE)
    const x1 = Math.floor((rect.right - 20) / CELL_SIZE)
    for (let x = x0; x <= x1; x++) {
      placeGrain(world, x, row - 1)
      placeGrain(world, x, row - 2)
    }
    const initialCount = world.grid.grainCount
    expect(initialCount).toBeGreaterThan(20)
    for (let i = 0; i < 10; i++) stepGrains(world, () => 0.5)

    // Pure scroll shifts viewport top up by 60px while scroll.y increases by 60px: heap rides intact.
    syncCardRects(world, [{ ...rect, top: 80 }], 0, { x: 0, y: 60 })
    const movedUpRow = Math.round(80 / CELL_SIZE)
    expect(countGrainsInRect(world, 80, 240, 70, 82)).toBe(initialCount)
    expect(world.grid.grainCount).toBe(initialCount)

    // Micro FLIP jitter (< 6px) with moving=true keeps support intact so neighbor moves do not drop stationary cards.
    syncCardRects(world, [{ ...rect, left: rect.left + 0.5, right: rect.right + 0.5, top: 80, moving: true }], 0, {
      x: 0,
      y: 60,
    })
    for (let i = 0; i < 10; i++) stepGrains(world, () => 0.5)
    expect(countGrainsInRect(world, 80, 240, 70, 82)).toBe(initialCount)

    // Real move to the right removes support at left 80..240: grains wake and pour down to the floor.
    syncCardRects(world, [{ ...rect, left: 260, right: 420, top: 80 }], 0, { x: 0, y: 60 })
    expect(world.grid.activeChunkCount).toBeGreaterThan(0)
    expect(countGrainsInRect(world, 80, 240, 0, movedUpRow * CELL_SIZE)).toBe(initialCount)

    const rand = lcgRand(33)
    for (let i = 0; i < 200; i++) stepGrains(world, rand)
    expect(world.grid.grainCount).toBe(initialCount)
    // Grains poured off the old ledge down to the viewport bottom.
    expect(countGrainsInRect(world, 60, 260, 250, 300)).toBe(initialCount)
  })

  test('working cards melt their grains gradually while done cards keep non-melting heaps', () => {
    const extCard = { id: 'c1', left: 40, right: 200, top: 120, width: 160, col: 'ext' as const }
    const doneCard = { id: 'c2', left: 240, right: 400, top: 120, width: 160, col: 'done' as const }
    const world = createSnowWorld(440, 240, { prefill: false, maxFlakes: 0 })
    syncCardRects(world, [extCard, doneCard], 0)

    const row = Math.round(120 / CELL_SIZE)
    for (let x = Math.floor(60 / CELL_SIZE); x <= Math.floor(180 / CELL_SIZE); x++) {
      placeGrain(world, x, row - 1)
      placeGrain(world, x, row - 2)
    }
    for (let x = Math.floor(260 / CELL_SIZE); x <= Math.floor(380 / CELL_SIZE); x++) {
      placeGrain(world, x, row - 1)
      placeGrain(world, x, row - 2)
    }
    const doneStart = countGrainsInRect(world, 240, 400, 90, 122)

    // Move c1 into work: grains shrink/fade a few at a time, then disappear completely.
    syncCardRects(world, [{ ...extCard, col: 'work' }, doneCard], 0)
    stepSnow(world, 0.05, () => 0.5)
    const afterOneStep = countGrainsInRect(world, 40, 200, 90, 122)
    expect(afterOneStep).toBeGreaterThan(0)

    for (let i = 0; i < 60; i++) stepSnow(world, 0.05, () => 0.5)
    expect(countGrainsInRect(world, 40, 200, 90, 122)).toBe(0)
    expect(countGrainsInRect(world, 240, 400, 90, 122)).toBe(doneStart)
  })

  test('floor height cap melts tall drifts and maxGrains evicts oldest floor grains first', () => {
    const world = createSnowWorld(240, 200, { prefill: false, maxFlakes: 0, maxGrains: 60 })
    syncCardRects(world, [{ id: 'd', left: 40, right: 160, top: 60, width: 120, col: 'done' }], 0)

    const cardRow = Math.round(60 / CELL_SIZE)
    // Place 25 newer grains on the done card.
    for (let i = 0; i < 25; i++) {
      placeGrain(world, Math.floor(60 / CELL_SIZE) + i, cardRow - 1)
    }

    // Place 50 older grains on the floor first (or older born than card grains if placed earlier).
    const capWorld = createSnowWorld(240, 200, { prefill: false, maxFlakes: 0, maxGrains: 40 })
    syncCardRects(capWorld, [{ id: 'd', left: 40, right: 160, top: 60, width: 120, col: 'done' }], 0)
    for (let i = 0; i < 30; i++) {
      placeGrain(capWorld, 5 + i, capWorld.grid.rows - 1)
    }
    for (let i = 0; i < 25; i++) {
      placeGrain(capWorld, Math.floor(60 / CELL_SIZE) + i, cardRow - 1)
    }
    expect(capWorld.grid.grainCount).toBe(55)
    stepSnow(capWorld, 0.016, () => 0.5)
    expect(capWorld.grid.grainCount).toBe(40)
    // All 25 done-card grains survive because oldest floor grains were evicted first.
    expect(countGrainsInRect(capWorld, 40, 160, 40, 62)).toBe(25)

    // Tall floor column above FLOOR_MAX_HEAP_CELLS melts down.
    const floorW = createSnowWorld(120, 120, { prefill: false, maxFlakes: 0 })
    const fx = 20
    for (let h = 1; h <= FLOOR_MAX_HEAP_CELLS + 5; h++) {
      placeGrain(floorW, fx, floorW.grid.rows - h)
      placeGrain(floorW, fx + 1, floorW.grid.rows - h)
    }
    for (let i = 0; i < 40; i++) stepSnow(floorW, 0.05, () => 0.5)
    let remainingAboveCap = 0
    for (let y = 0; y < floorW.grid.rows - FLOOR_MAX_HEAP_CELLS; y++) {
      if ((floorW.grid.grains[y * floorW.grid.cols + fx] ?? 0) > 0) remainingAboveCap++
    }
    expect(remainingAboveCap).toBe(0)
  })

  test('settled chunks sleep with zero simulated cells and wake on neighbor change; 30k cap stays fast', () => {
    const world = createSnowWorld(640, 480, { prefill: false, maxFlakes: 0 })
    syncCardRects(world, [{ id: 'c', left: 100, right: 300, top: 200, width: 200, col: 'done' }], 0)
    const row = Math.round(200 / CELL_SIZE)
    for (let x = 60; x < 140; x++) placeGrain(world, x, row - 1)

    const rand = lcgRand(11)
    for (let i = 0; i < 40; i++) stepGrains(world, rand)
    expect(world.grid.activeChunkCount).toBe(0)
    expect(world.grid.lastSimulatedCells).toBe(0)

    // Placing one grain wakes only nearby chunks, not the entire 320x240 grid.
    placeGrain(world, 100, row - 6)
    expect(world.grid.activeChunkCount).toBeGreaterThan(0)
    stepGrains(world, rand)
    expect(world.grid.lastSimulatedCells).toBeLessThan(world.grid.cols * world.grid.rows * 0.1)

    // Performance check at MAX_GRAINS (30,000 settled grains + active falling patch).
    const perfWorld = createSnowWorld(1440, 900, { prefill: false, maxFlakes: 0, maxGrains: MAX_GRAINS })
    let placed = 0
    for (let y = perfWorld.grid.rows - 1; y >= 0 && placed < MAX_GRAINS - 50; y--) {
      for (let x = 0; x < perfWorld.grid.cols && placed < MAX_GRAINS - 50; x++) {
        const idx = y * perfWorld.grid.cols + x
        perfWorld.grid.grains[idx] = 240
        perfWorld.grid.shade[idx] = (x * 17 + y * 31) & 255
        perfWorld.grid.born[idx] = ++perfWorld.grid.birthSeq
        perfWorld.grid.grainCount++
        placed++
      }
    }
    perfWorld.grid.activeChunks.fill(0)
    perfWorld.grid.activeChunkCount = 0
    placeGrain(perfWorld, 360, 20)

    const t0 = performance.now()
    for (let i = 0; i < 10; i++) stepSnow(perfWorld, 0.016, rand)
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(200)
  })

  test('brushSnow displaces settled grains along pointer motion and wakes chunks', () => {
    const world = createSnowWorld(240, 160, { prefill: false, maxFlakes: 0 })
    syncCardRects(world, [{ id: 'c', left: 40, right: 200, top: 100, width: 160, col: 'done' }], 0)
    const row = Math.round(100 / CELL_SIZE)
    for (let x = 35; x <= 65; x++) {
      placeGrain(world, x, row - 1)
      placeGrain(world, x, row - 2)
    }
    for (let i = 0; i < 20; i++) stepGrains(world, () => 0.5)

    const moved = brushSnow(world, 100, (row - 1) * CELL_SIZE, 240, -40, () => 0.5)
    expect(moved).toBeGreaterThan(0)
    expect(world.grid.activeChunkCount).toBeGreaterThan(0)
  })

  test('renderGridToImageData tracks dirty chunks, varies grain brightness, and puts cool shadow strictly below in light theme', () => {
    const world = createSnowWorld(120, 80, { prefill: false, maxFlakes: 0 })
    const buf = new Uint8ClampedArray(world.grid.cols * world.grid.rows * 4)

    placeGrain(world, 20, 15, { life: 255, shade: 20 })
    placeGrain(world, 21, 15, { life: 255, shade: 240 })

    expect(renderGridToImageData(world, buf, false)).toBe(true)
    // Second call with no changes is skipped.
    expect(renderGridToImageData(world, buf, false)).toBe(false)

    const idxA = (15 * world.grid.cols + 20) * 4
    const idxB = (15 * world.grid.cols + 21) * 4
    expect(buf[idxA + 3]).toBeGreaterThan(180)
    expect(buf[idxA]).not.toBe(buf[idxB])

    // Above grain: strictly transparent (no outline). Below grain: cool slate shadow.
    const aboveIdx = (14 * world.grid.cols + 20) * 4
    const belowIdx = (16 * world.grid.cols + 20) * 4
    expect(buf[aboveIdx + 3]).toBe(0)
    expect(buf[belowIdx + 3]).toBeGreaterThan(0)
    expect(buf[belowIdx + 2] ?? 0).toBeGreaterThan(buf[belowIdx] ?? 0)

    // Dark theme renders soft contact shadow below.
    world.grid.renderFullDirty = true
    expect(renderGridToImageData(world, buf, true)).toBe(true)
    expect(buf[belowIdx]).toBe(0)
    expect(buf[belowIdx + 3]).toBeGreaterThan(0)
  })

  test('resizeSnowWorld preserves overlapping grains cleanly', () => {
    const world = createSnowWorld(300, 200, { prefill: false })
    syncCardRects(world, [{ id: 'c', left: 40, right: 200, top: 100, width: 160, col: 'done' }], 0)
    placeGrain(world, 30, 49)
    expect(world.grid.grainCount).toBe(1)

    resizeSnowWorld(world, 400, 260)
    expect(world.grid.cols).toBe(200)
    expect(world.grid.rows).toBe(130)
    expect(world.grid.grainCount).toBe(1)
    expect(world.grid.grains[49 * world.grid.cols + 30]).toBeGreaterThan(0)
  })
})

describe('reduced motion and CSS frost (#1053 / #1058)', () => {
  test('seedStaticSnow leaves work clean, gives done fuller granular heaps, and stays deterministic across updates', () => {
    const world = createSnowWorld(1200, 800, { prefill: false, toolbarBottom: 60 })
    const rects = [
      { id: 'working', left: 50, right: 250, top: 180, width: 200, col: 'work' as const },
      { id: 'waiting', left: 300, right: 500, top: 180, width: 200, col: 'ext' as const },
      { id: 'finished', left: 550, right: 750, top: 180, width: 200, col: 'done' as const },
      { id: 'above', left: 50, right: 250, top: 30, width: 200, col: 'idle' as const },
    ]
    syncCardRects(world, rects, 60, { x: 0, y: 0 }, { reducedMotion: true })
    seedStaticSnow(world)

    expect(world.flakes.length).toBeGreaterThan(0)
    expect(world.flakes.length).toBeLessThanOrEqual(MAX_FLAKES)
    expect(countGrainsInRect(world, 50, 250, 150, 182)).toBe(0)
    expect(countGrainsInRect(world, 50, 250, 0, 35)).toBe(0)
    const waitingCount = countGrainsInRect(world, 300, 500, 150, 182)
    const doneCount = countGrainsInRect(world, 550, 750, 140, 182)
    expect(waitingCount).toBeGreaterThan(10)
    expect(doneCount).toBeGreaterThan(waitingCount)

    const firstFlakes = world.flakes.map(f => ({ x: f.x, y: f.y, radius: f.radius }))
    const firstGrains = new Uint8Array(world.grid.grains)

    syncCardRects(
      world,
      rects.map(r => ({ ...r, top: r.top - 20 })),
      60,
      { x: 0, y: 20 },
      { reducedMotion: true },
    )
    seedStaticSnow(world)
    expect(world.flakes.map(f => ({ x: f.x, y: f.y, radius: f.radius }))).toEqual(firstFlakes)
    expect(world.grid.grains.length).toBe(firstGrains.length)
    expect(world.grid.activeChunkCount).toBe(0)
  })

  test('frostTransitionFrom tracks column changes and clears initial or unchanged states', () => {
    expect(frostTransitionFrom(undefined, 'ext')).toBeUndefined()
    expect(frostTransitionFrom('ext', 'ext')).toBeUndefined()
    expect(frostTransitionFrom('ext', 'work')).toBe('ext')
    expect(frostTransitionFrom('work', 'idle')).toBe('work')
    expect(frostTransitionFrom('me', 'idle')).toBe('me')
  })

  test('snow stylesheet keeps child layout intact (z-index: -1) and animates frost across remounts', () => {
    const css = readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8')
    expect(css).toContain('z-index: -1;')
    expect(css).not.toContain('.card > :not(')
    expect(css).toContain('.snow-from-ext')
    expect(css).toContain('@keyframes snow-melt-ext')
    expect(css).toContain('@keyframes snow-freeze-ext')
  })
})

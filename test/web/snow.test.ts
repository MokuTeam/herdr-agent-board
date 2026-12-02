import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BOTTOM_FADE_PX,
  CARD_EDGE_INSET,
  createSnowWorld,
  DONE_CAP_HEIGHT,
  depositOnCard,
  EDGE_SPILL_HEIGHT,
  FADE_IN_SEC,
  FADE_OUT_SEC,
  flakeOpacity,
  frostTransitionFrom,
  GLINT_DURATION,
  IDLE_TIMEOUT_MS,
  isWinterMonth,
  LAND_DEPTH_MIN,
  MAX_BURST_FLAKES,
  MAX_DT,
  MAX_FLAKES,
  MAX_PILE_HEIGHT,
  MAX_SLOPE,
  MOVE_SHAKE_THRESHOLD,
  PILE_BINS,
  relaxPile,
  resolveSnowEnabled,
  SNOW_KEY,
  seedStaticSnow,
  shouldAnimateSnow,
  smoothFade,
  spawnFlake,
  stepFade,
  stepSnow,
  syncCardRects,
  targetFlakeCount,
} from '../../web/src/models/snow.ts'

function seqRand(values: readonly number[]): () => number {
  let i = 0
  return () => values[i++ % values.length] ?? 0.5
}

describe('snow defaults and pause rules (#1053)', () => {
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
})

describe('area scaling, 3 depth layers, and caps (#1053)', () => {
  test('targetFlakeCount scales by viewport area (40-72 on desktop) and obeys caps', () => {
    expect(targetFlakeCount(0, 900)).toBe(0)
    expect(targetFlakeCount(1440, 0)).toBe(0)
    expect(targetFlakeCount(1440, 900, 0)).toBe(0)
    expect(targetFlakeCount(390, 844)).toBe(16)
    expect(targetFlakeCount(1280, 800)).toBe(43)
    expect(targetFlakeCount(1440, 900)).toBe(54)
    expect(targetFlakeCount(1920, 1080)).toBe(72)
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
    expect(near.radius).toBeGreaterThanOrEqual(3.2)
    expect(near.radius).toBeLessThanOrEqual(5.0)
    expect(far.vy).toBeLessThan(mid.vy)
    expect(mid.vy).toBeLessThan(near.vy)
    expect(far.opacity).toBeLessThan(mid.opacity)
    expect(mid.opacity).toBeLessThan(near.opacity)
  })

  test('stepSnow never exceeds maxFlakes even under heavy spawning and card edge spills', () => {
    const world = createSnowWorld(1600, 900, { maxFlakes: 40, rand: seqRand([0.75, 0.2, 0.6, 0.4, 0.9]) })
    const rect = { id: 'card-a', left: 100, right: 300, top: 250, width: 200, col: 'ext' as const }
    syncCardRects(world, [rect], 60)
    world.piles.set('card-a', { id: 'card-a', bins: new Array<number>(PILE_BINS).fill(EDGE_SPILL_HEIGHT + 2) })

    for (let i = 0; i < 400; i++) {
      stepSnow(world, 0.033, seqRand([0.8, 0.15, 0.5, 0.9, 0.3]))
      expect(world.flakes.length).toBeLessThanOrEqual(40)
    }
  })

  test('stepSnow clamps huge dt to MAX_DT so flakes do not teleport', () => {
    const world = createSnowWorld(800, 600, { prefill: false })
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
  })
})

describe('landing, state rules, shake-off, done cap, and bottom fade (#1053)', () => {
  test('interactive flake lands on non-work card top; far layer and work cards stay clean', () => {
    const workRect = { id: 'c-work', left: 100, right: 300, top: 200, width: 200, col: 'work' as const }
    const extRect = { id: 'c-ext', left: 400, right: 600, top: 200, width: 200, col: 'ext' as const }
    const world = createSnowWorld(800, 600, { prefill: false, toolbarBottom: 80 })
    syncCardRects(world, [workRect, extRect], 80)

    // Working card ignores landing flakes.
    world.flakes = [
      {
        x: 200,
        y: 199,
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
    expect(world.piles.has('c-work')).toBe(false)

    // Far layer flake passes through waiting card.
    world.flakes = [
      {
        x: 500,
        y: 199,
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
    ]
    stepSnow(world, 0.04, () => 0.5)
    expect(world.piles.has('c-ext')).toBe(false)

    // Near flake lands on waiting card.
    world.flakes = [
      {
        x: 500,
        y: 199,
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
    const pile = world.piles.get('c-ext')
    expect(pile).toBeDefined()
    expect(Math.max(...(pile?.bins ?? []))).toBeGreaterThan(0)
  })

  test('moving into work melts existing pile rapidly', () => {
    const rect = { id: 'c1', left: 100, right: 300, top: 200, width: 200, col: 'ext' as const }
    const world = createSnowWorld(800, 600, { prefill: false })
    syncCardRects(world, [rect], 0)
    world.piles.set('c1', { id: 'c1', bins: new Array<number>(PILE_BINS).fill(2.0) })

    syncCardRects(world, [{ ...rect, col: 'work' }], 0)
    for (let i = 0; i < 25; i++) stepSnow(world, 0.05, () => 0.5)
    expect(world.piles.has('c1')).toBe(false)
  })

  test('card movement shakes pile off into falling burstFlakes, while pure scroll keeps pile', () => {
    const rect = { id: 'mover', left: 100, right: 300, top: 220, width: 200, col: 'ext' as const }
    const world = createSnowWorld(800, 600, { prefill: false })
    syncCardRects(world, [rect], 0, { x: 0, y: 0 })
    world.piles.set('mover', { id: 'mover', bins: new Array<number>(PILE_BINS).fill(3.5) })

    // Pure scroll shifts viewport top by -120 while scroll.y increases by +120: no shake-off.
    syncCardRects(world, [{ ...rect, top: 100 }], 0, { x: 0, y: 120 })
    expect(world.piles.has('mover')).toBe(true)
    expect(world.burstFlakes.length).toBe(0)

    // Real move >= MOVE_SHAKE_THRESHOLD shakes pile loose into burstFlakes at previous rect top.
    syncCardRects(
      world,
      [{ ...rect, left: 420, right: 620, top: 100 + MOVE_SHAKE_THRESHOLD + 20 }],
      0,
      { x: 0, y: 120 },
      { rand: () => 0.5 },
    )
    expect(world.piles.has('mover')).toBe(false)
    expect(world.burstFlakes.length).toBeGreaterThanOrEqual(6)
    expect(world.burstFlakes.length).toBeLessThanOrEqual(MAX_BURST_FLAKES)
    expect(world.burstFlakes[0]?.y).toBeLessThan(105)

    // Burst flakes fall and expire cleanly.
    for (let i = 0; i < 40; i++) stepSnow(world, 0.05, () => 0.5)
    expect(world.burstFlakes.length).toBe(0)
  })

  test('done cards get full non-melting snow cap and a one-time glint when entering done', () => {
    const world = createSnowWorld(800, 600, { prefill: false })
    const initialDone = { id: 'd1', left: 500, right: 700, top: 200, width: 200, col: 'done' as const }
    const active = { id: 'a1', left: 100, right: 300, top: 200, width: 200, col: 'work' as const }

    // Initial done card gets settled cap without glint.
    syncCardRects(world, [initialDone, active], 0)
    const d1Pile = world.piles.get('d1')
    expect(d1Pile?.isDoneCap).toBe(true)
    expect(d1Pile?.glint).toBeUndefined()
    const d1Max = Math.max(...(d1Pile?.bins ?? []))
    expect(d1Max).toBeGreaterThanOrEqual(DONE_CAP_HEIGHT * 0.7)
    expect(d1Max).toBeLessThanOrEqual(DONE_CAP_HEIGHT)

    // Done cap does not melt.
    const peakBefore = Math.max(...(d1Pile?.bins ?? []))
    for (let i = 0; i < 20; i++) stepSnow(world, 0.05, () => 0.5)
    expect(Math.max(...(world.piles.get('d1')?.bins ?? []))).toBeCloseTo(peakBefore, 5)

    // Transitioning into done adds cap + one-time ~1s glint (skipped with reducedMotion).
    syncCardRects(world, [initialDone, { ...active, col: 'done' }], 0, { x: 0, y: 0 }, { reducedMotion: false })
    const a1Pile = world.piles.get('a1')
    expect(a1Pile?.isDoneCap).toBe(true)
    expect(a1Pile?.glint?.duration).toBe(GLINT_DURATION)
    for (let i = 0; i < 22; i++) stepSnow(world, 0.05, () => 0.5)
    expect(world.piles.get('a1')?.glint).toBeUndefined()

    // Reduced motion skips glint on entering done.
    const rmCard = { id: 'r1', left: 100, right: 300, top: 320, width: 200, col: 'ext' as const }
    syncCardRects(world, [rmCard], 0, { x: 0, y: 0 }, { reducedMotion: true })
    syncCardRects(world, [{ ...rmCard, col: 'done' }], 0, { x: 0, y: 0 }, { reducedMotion: true })
    expect(world.piles.get('r1')?.isDoneCap).toBe(true)
    expect(world.piles.get('r1')?.glint).toBeUndefined()
  })

  test('depositOnCard caps height at MAX_PILE_HEIGHT, smooths slopes, and spills off edges', () => {
    const rect = { id: 'c2', left: 100, right: 300, top: 200, width: 200, col: 'ext' as const }
    const pile = { id: 'c2', bins: new Array<number>(PILE_BINS).fill(0) }

    for (let i = 0; i < 40; i++) depositOnCard(pile, rect, 200, 0.8)
    expect(Math.max(...pile.bins)).toBeLessThanOrEqual(MAX_PILE_HEIGHT)
    for (let i = 0; i < pile.bins.length - 1; i++) {
      expect(Math.abs((pile.bins[i] ?? 0) - (pile.bins[i + 1] ?? 0))).toBeLessThanOrEqual(MAX_SLOPE + 1.5)
    }

    const edgePile = { id: 'c2', bins: new Array<number>(PILE_BINS).fill(0) }
    let totalSpilledLeft = 0
    for (let i = 0; i < 12; i++) {
      totalSpilledLeft += depositOnCard(edgePile, rect, rect.left + CARD_EDGE_INSET + 1, 1.0).spilledLeft
    }
    expect(totalSpilledLeft).toBeGreaterThan(0)

    const rightBins = new Array<number>(PILE_BINS).fill(0)
    rightBins[PILE_BINS - 2] = EDGE_SPILL_HEIGHT + 1
    rightBins[PILE_BINS - 1] = EDGE_SPILL_HEIGHT + 2
    expect(relaxPile(rightBins).spilledRight).toBeGreaterThan(0)
  })

  test('stepSnow spawns an outward-drifting spill flake when an edge overflows', () => {
    const rect = { id: 'edge-card', left: 100, right: 300, top: 200, width: 200, col: 'ext' as const }
    const world = createSnowWorld(800, 600, { prefill: false, maxFlakes: 40 })
    syncCardRects(world, [rect], 0)
    const bins = new Array<number>(PILE_BINS).fill(0)
    bins[0] = EDGE_SPILL_HEIGHT + 1
    bins[1] = EDGE_SPILL_HEIGHT + 1
    world.piles.set('edge-card', { id: 'edge-card', bins })

    world.flakes = [
      {
        x: rect.left + CARD_EDGE_INSET + 1,
        y: rect.top - 3,
        radius: 3,
        depth: 0.85,
        layer: 2,
        vy: 80,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.7,
      },
    ]
    stepSnow(world, 0.05, () => 0.5)
    const spill = world.flakes.find(f => f.spilledFrom === 'edge-card')
    expect(spill).toBeDefined()
    expect(spill?.x).toBeLessThan(rect.left)
    expect(spill?.vx).toBeLessThan(0)
  })

  test('flakeOpacity fades softly near bottom and reaches zero at viewport bottom', () => {
    const h = 900
    expect(flakeOpacity({ y: 14, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: 400, opacity: 0.8 }, h)).toBeCloseTo(0.8, 4)
    expect(flakeOpacity({ y: h - BOTTOM_FADE_PX / 2, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: h, opacity: 0.8 }, h)).toBe(0)
    expect(flakeOpacity({ y: h + 15, opacity: 0.8 }, h)).toBe(0)
  })

  test('seedStaticSnow leaves work clean, gives done full cap, and caps within limits', () => {
    const world = createSnowWorld(1200, 800, { prefill: false, toolbarBottom: 60 })
    syncCardRects(
      world,
      [
        { id: 'working', left: 50, right: 250, top: 180, width: 200, col: 'work' },
        { id: 'waiting', left: 300, right: 500, top: 180, width: 200, col: 'ext' },
        { id: 'finished', left: 550, right: 750, top: 180, width: 200, col: 'done' },
        { id: 'above', left: 50, right: 250, top: 30, width: 200, col: 'idle' },
      ],
      60,
    )
    seedStaticSnow(world, () => 0.5)
    expect(world.flakes.length).toBeGreaterThan(0)
    expect(world.flakes.length).toBeLessThanOrEqual(MAX_FLAKES)
    expect(world.piles.has('working')).toBe(false)
    expect(world.piles.has('waiting')).toBe(true)
    expect(world.piles.get('finished')?.isDoneCap).toBe(true)
    expect(world.piles.has('above')).toBe(false)
  })

  test('seedStaticSnow preserves identical flake positions and deterministic caps across updates', () => {
    const world = createSnowWorld(1440, 900, { prefill: false, toolbarBottom: 60 })
    const rects = [
      { id: 'c-me', left: 100, right: 350, top: 200, width: 250, col: 'me' as const },
      { id: 'c-ext', left: 400, right: 650, top: 200, width: 250, col: 'ext' as const },
    ]
    syncCardRects(world, rects, 60, { x: 0, y: 0 }, { reducedMotion: true })
    seedStaticSnow(world)
    const firstFlakes = world.flakes.map(f => ({ x: f.x, y: f.y, radius: f.radius }))
    const firstBins = [...(world.piles.get('c-ext')?.bins ?? [])]

    // Repeated sync + seedStaticSnow (board update / scroll) keeps static snow completely stable.
    syncCardRects(
      world,
      rects.map(r => ({ ...r, top: 180 })),
      60,
      { x: 0, y: 20 },
      { reducedMotion: true },
    )
    seedStaticSnow(world)
    expect(world.flakes.map(f => ({ x: f.x, y: f.y, radius: f.radius }))).toEqual(firstFlakes)
    expect(world.piles.get('c-ext')?.bins).toEqual(firstBins)
  })

  test('realistic 3-minute simulation at 250px card width produces real edge spill flakes', () => {
    let lcg = 42
    const prng = () => {
      lcg = (lcg * 1664525 + 1013904223) >>> 0
      return lcg / 0x100000000
    }
    const world = createSnowWorld(1440, 900, { toolbarBottom: 60, rand: prng })
    const cards = Array.from({ length: 5 }, (_, i) => ({
      id: `card-${i}`,
      left: 60 + i * 270,
      right: 60 + i * 270 + 250,
      top: 220,
      width: 250,
      col: 'ext' as const,
    }))
    syncCardRects(world, cards, 60)

    let spillCount = 0
    for (let step = 0; step < 3600; step++) {
      stepSnow(world, 0.05, prng)
      for (const f of world.flakes) {
        if (f.spilledFrom !== undefined) spillCount++
      }
    }
    expect(spillCount).toBeGreaterThan(0)
  })

  test('done cap and glint survive FLIP transitions, two-measure moves, and resizes in done', () => {
    const world = createSnowWorld(1440, 900, { prefill: false })
    const startRect = { id: 'alpha', left: 40, right: 290, top: 180, width: 250, col: 'work' as const }
    syncCardRects(world, [startRect], 60)

    // 1. Entering done while FLIP .moving is active queues glint until the settled measure.
    syncCardRects(world, [{ ...startRect, left: 700, right: 950, col: 'done', moving: true }], 60)
    expect(world.piles.has('alpha')).toBe(false)

    syncCardRects(world, [{ ...startRect, left: 760, right: 1010, col: 'done', moving: false }], 60)
    const settled = world.piles.get('alpha')
    expect(settled?.isDoneCap).toBe(true)
    expect(settled?.glint?.duration).toBe(GLINT_DURATION)
    expect(Math.max(...(settled?.bins ?? []))).toBeGreaterThan(MAX_PILE_HEIGHT * 1.8)

    // Let glint finish, then shift the done card (sibling insert / resize): cap rebuilds without re-glinting.
    for (let i = 0; i < 24; i++) stepSnow(world, 0.05, () => 0.5)
    expect(world.piles.get('alpha')?.glint).toBeUndefined()
    syncCardRects(world, [{ ...startRect, left: 600, right: 850, top: 280, col: 'done', moving: false }], 60)
    const shifted = world.piles.get('alpha')
    expect(shifted?.isDoneCap).toBe(true)
    expect(shifted?.glint).toBeUndefined()
    expect(world.burstFlakes.length).toBeGreaterThanOrEqual(6)

    // 2. Synthetic two-measure move without .moving (col switches first, coordinates move second) also keeps cap + glint.
    const w2 = createSnowWorld(1440, 900, { prefill: false })
    const beta = { id: 'beta', left: 40, right: 290, top: 180, width: 250, col: 'ext' as const }
    syncCardRects(w2, [beta], 60)
    syncCardRects(w2, [{ ...beta, col: 'done' }], 60)
    syncCardRects(w2, [{ ...beta, left: 760, right: 1010, col: 'done' }], 60)
    expect(w2.piles.get('beta')?.isDoneCap).toBe(true)
    expect(w2.piles.get('beta')?.glint?.duration).toBe(GLINT_DURATION)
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

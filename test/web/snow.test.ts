import { describe, expect, test } from 'bun:test'
import {
  BOTTOM_FADE_PX,
  CARD_EDGE_INSET,
  createSnowWorld,
  depositOnCard,
  EDGE_SPILL_HEIGHT,
  flakeOpacity,
  IDLE_TIMEOUT_MS,
  isWinterMonth,
  LAND_DEPTH_MIN,
  MAX_DT,
  MAX_FLAKES,
  MAX_PILE_HEIGHT,
  MAX_SLOPE,
  PILE_BINS,
  relaxPile,
  resolveSnowEnabled,
  SNOW_KEY,
  seedStaticSnow,
  shouldAnimateSnow,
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
})

describe('spawn caps and simulation stability (#1053)', () => {
  test('targetFlakeCount scales with width and strictly obeys MAX_FLAKES', () => {
    expect(targetFlakeCount(0)).toBe(0)
    expect(targetFlakeCount(1440, 0)).toBe(0)
    expect(targetFlakeCount(320)).toBe(24)
    expect(targetFlakeCount(1440)).toBe(90)
    expect(targetFlakeCount(3840)).toBe(MAX_FLAKES)
  })

  test('stepSnow never exceeds maxFlakes even under heavy spawning and card edge spills', () => {
    const world = createSnowWorld(1600, 900, { maxFlakes: 40, rand: seqRand([0.75, 0.2, 0.6, 0.4, 0.9]) })
    const rect = { id: 'card-a', left: 100, right: 300, top: 250, width: 200 }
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
      vy: 40,
      vx: 0,
      driftAmp: 0,
      driftFreq: 1,
      phase: 0,
      opacity: 0.6,
    })
    stepSnow(world, 60, () => 0.5)
    expect(world.flakes[0]?.y).toBeCloseTo(100 + 40 * MAX_DT, 4)
  })
})

describe('landing, piling, edge spill, and bottom fade (#1053)', () => {
  test('interactive flake lands on visible card top inside inset; far parallax flake passes through', () => {
    const rect = { id: 'c1', left: 100, right: 300, top: 200, width: 200 }
    const world = createSnowWorld(800, 600, { prefill: false, toolbarBottom: 80 })
    syncCardRects(world, [rect], 80)

    // Far background flake passes through without depositing.
    world.flakes = [
      {
        x: 200,
        y: 199,
        radius: 1.3,
        depth: LAND_DEPTH_MIN - 0.1,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.35,
      },
    ]
    stepSnow(world, 0.04, () => 0.5)
    expect(world.piles.has('c1')).toBe(false)

    // Foreground flake lands on c1 and builds a pile.
    world.flakes = [
      {
        x: 200,
        y: 199,
        radius: 2.8,
        depth: 0.75,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.75,
      },
    ]
    stepSnow(world, 0.04, () => 0.5)
    const pile = world.piles.get('c1')
    expect(pile).toBeDefined()
    expect(Math.max(...(pile?.bins ?? []))).toBeGreaterThan(0)
  })

  test('cards scrolled above toolbarBottom do not catch snow', () => {
    const aboveToolbar = { id: 'hidden-card', left: 100, right: 300, top: 40, width: 200 }
    const world = createSnowWorld(800, 600, { prefill: false, toolbarBottom: 80 })
    syncCardRects(world, [aboveToolbar], 80)
    world.flakes = [
      {
        x: 200,
        y: 39,
        radius: 2.5,
        depth: 0.7,
        vy: 60,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.7,
      },
    ]
    stepSnow(world, 0.04, () => 0.5)
    expect(world.piles.has('hidden-card')).toBe(false)
  })

  test('depositOnCard caps height at MAX_PILE_HEIGHT, smooths slopes, and spills off edges', () => {
    const rect = { id: 'c2', left: 100, right: 300, top: 200, width: 200 }
    const pile = { id: 'c2', bins: new Array<number>(PILE_BINS).fill(0) }

    for (let i = 0; i < 40; i++) depositOnCard(pile, rect, 200, 1.0)
    expect(Math.max(...pile.bins)).toBeLessThanOrEqual(MAX_PILE_HEIGHT)
    for (let i = 0; i < pile.bins.length - 1; i++) {
      expect(Math.abs((pile.bins[i] ?? 0) - (pile.bins[i + 1] ?? 0))).toBeLessThanOrEqual(MAX_SLOPE + 1.5)
    }

    // Depositing right near the left edge past EDGE_SPILL_HEIGHT spills left.
    const edgePile = { id: 'c2', bins: new Array<number>(PILE_BINS).fill(0) }
    let totalSpilledLeft = 0
    for (let i = 0; i < 12; i++) {
      totalSpilledLeft += depositOnCard(edgePile, rect, rect.left + CARD_EDGE_INSET + 1, 1.2).spilledLeft
    }
    expect(totalSpilledLeft).toBeGreaterThan(0)

    const rightBins = new Array<number>(PILE_BINS).fill(0)
    rightBins[PILE_BINS - 2] = EDGE_SPILL_HEIGHT + 1
    rightBins[PILE_BINS - 1] = EDGE_SPILL_HEIGHT + 2
    expect(relaxPile(rightBins).spilledRight).toBeGreaterThan(0)
  })

  test('stepSnow spawns an outward-drifting spill flake when an edge overflows', () => {
    const rect = { id: 'edge-card', left: 100, right: 300, top: 200, width: 200 }
    const world = createSnowWorld(800, 600, { prefill: false, maxFlakes: 40 })
    syncCardRects(world, [rect], 0)
    const bins = new Array<number>(PILE_BINS).fill(0)
    bins[0] = EDGE_SPILL_HEIGHT + 1
    bins[1] = EDGE_SPILL_HEIGHT + 1
    world.piles.set('edge-card', { id: 'edge-card', bins })

    // Place flake just above the left edge bin so it lands and triggers a left spill.
    world.flakes = [
      {
        x: rect.left + CARD_EDGE_INSET + 1,
        y: rect.top - 3,
        radius: 3,
        depth: 0.8,
        vy: 80,
        vx: 0,
        driftAmp: 0,
        driftFreq: 1,
        phase: 0,
        opacity: 0.8,
      },
    ]
    // Freeze target spawns by matching maxFlakes = 2? No, target for 800px is 50; spill flakes still carry spilledFrom.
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

  test('syncCardRects keeps existing piles for live cards and prunes removed cards', () => {
    const world = createSnowWorld(800, 600, { prefill: false })
    world.piles.set('keep', { id: 'keep', bins: [2, 3, 2] })
    world.piles.set('gone', { id: 'gone', bins: [4, 4, 4] })
    syncCardRects(world, [{ id: 'keep', left: 20, right: 220, top: 180, width: 200 }], 50)
    expect(world.piles.has('keep')).toBe(true)
    expect(world.piles.has('gone')).toBe(false)
    expect(world.toolbarBottom).toBe(50)
  })

  test('seedStaticSnow builds calm flakes and caps within limits', () => {
    const world = createSnowWorld(1200, 800, { prefill: false, toolbarBottom: 60 })
    syncCardRects(
      world,
      [
        { id: 'visible', left: 50, right: 250, top: 180, width: 200 },
        { id: 'above', left: 50, right: 250, top: 30, width: 200 },
      ],
      60,
    )
    seedStaticSnow(world, () => 0.5)
    expect(world.flakes.length).toBeGreaterThan(0)
    expect(world.flakes.length).toBeLessThanOrEqual(MAX_FLAKES)
    expect(world.piles.has('visible')).toBe(true)
    expect(world.piles.has('above')).toBe(false)
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { FROST_KINDS, FROST_SHAPES, frostPictures } from '../../web/src/models/frost.ts'
import {
  FADE_IN_SEC,
  FADE_OUT_SEC,
  IDLE_TIMEOUT_MS,
  LIGHT_AFTER,
  LIGHT_FRAME_MS,
  MAX_DT,
  MAX_FLAKES,
  SLOW_AFTER,
  SLOW_FRAME_MS,
  type SnowPace,
  shouldAnimateSnow,
  smoothFade,
  stepFade,
  targetFlakeCount,
  tooSlow,
  viewScale,
} from '../../web/src/models/season-pace.ts'
import {
  BOTTOM_FADE_PX,
  brushSnow,
  type CardCol,
  type CardRect,
  CELL,
  cellAt,
  clearFloorRange,
  createSnowWorld,
  drainDirty,
  EASTER_EGG_ODDS,
  EMPTY,
  FLAKE_VARIANTS,
  FLOOR_CAP_MAX,
  FLOOR_CARD_GAP,
  FLOOR_EXTRA_GRAINS,
  FLOOR_GROW_SEC,
  type Flake,
  fadeClearFloor,
  finishFloorClear,
  flakeOpacity,
  floorCapPeak,
  floorMaxHeight,
  floorSnowCount,
  frostTransitionFrom,
  GRAIN,
  grainsBusy,
  HEAP_CAP,
  heapCap,
  heapHeight,
  ICE_LIGHT_DPR,
  ICE_LIGHT_MAX_PIXELS,
  ICE_MAX_PIXELS,
  iceLayerScale,
  LAND_DEPTH_MIN,
  LEDGE,
  type Ledge,
  LOW_CAP,
  MASS_LIMIT,
  MAX_CELLS,
  MAX_GRAINS,
  MAX_ROWS,
  markAllDirty,
  paintTile,
  placeGrain,
  planClearPasses,
  ROW_SLACK,
  removeGrain,
  resizeGrid,
  rollClearEasterEgg,
  SCALE,
  type SnowWorld,
  SPRAY_CAP,
  seedStaticSnow,
  setSnowWeather,
  spawnFlake,
  stepFloorFade,
  stepSnow,
  syncCards,
  TILE,
  TILE_BUDGET_MS,
  tickGrid,
  tileBudget,
} from '../../web/src/models/snow.ts'
import {
  isWinterMonth,
  PHONE_QUERY,
  resolveSnowEnabled,
  resolveSnowLight,
  SNOW_KEY,
} from '../../web/src/models/winter-choice.ts'

function seqRand(values: readonly number[]): () => number {
  let i = 0
  return () => values[i++ % values.length] ?? 0.5
}

/** The same numbers every run: what a heap looks like must not depend on the day. */
function lcg(seed = 7): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

/** A grid with no window over it: no flakes and no fine snow, only what the test puts there. */
function grid(widthPx = 600, heightPx = 400, opts?: { maxGrains?: number }): { w: SnowWorld; rand: () => number } {
  const rand = lcg()
  const w = createSnowWorld(0, 0, { rand, prefill: false, ...opts })
  resizeGrid(w, widthPx, heightPx)
  // The first sync lays the floor.
  syncCards(w, [], { seed: true })
  return { w, rand }
}

const card = (id: string, left: number, top: number, col: CardCol = 'done', width = 240, height = 120): CardRect => ({
  id,
  left,
  top,
  width,
  height,
  col,
})

function ledgeOf(w: SnowWorld, id: string): Ledge {
  const l = w.ledges.get(id)
  if (!l) throw new Error(`no ledge ${id}`)
  return l
}

function ticks(w: SnowWorld, rand: () => number, n: number): void {
  for (let i = 0; i < n; i++) tickGrid(w, rand)
}

/** Runs the grid until nothing moves, melts, pours or rides. Returns the ticks it took. */
function rest(w: SnowWorld, rand: () => number, max = 6000): number {
  let n = 0
  while (grainsBusy(w) && n < max) {
    tickGrid(w, rand)
    n++
  }
  return n
}

const heights = (w: SnowWorld, l: Ledge): number[] =>
  Array.from({ length: l.x1 - l.x0 }, (_, i) => heapHeight(w, l, l.x0 + i))

const onLedge = (w: SnowWorld, l: Ledge): number => heights(w, l).reduce((a, b) => a + b, 0)

/** Grains in a rectangle of cells, x1 and y1 not included. */
function snowIn(w: SnowWorld, x0: number, y0: number, x1: number, y1: number): number {
  let n = 0
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (cellAt(w, x, y) === GRAIN) n++
  return n
}

/** Grains at rest with nothing under them, once nothing moves any more: there must be none. */
function hanging(w: SnowWorld, rand: () => number): number {
  // No window over the grid: the snowfall stops, so the grid can come to rest.
  w.flakes.length = 0
  w.height = 0
  w.viewY = -10
  rest(w, rand)
  let n = 0
  for (let y = 0; y < w.rows - 1; y++) {
    for (let x = 0; x < w.cols; x++) if (cellAt(w, x, y) === GRAIN && cellAt(w, x, y + 1) === EMPTY) n++
  }
  return n
}

const mean = (list: number[]): number => list.reduce((a, b) => a + b, 0) / Math.max(1, list.length)

/** The column of a ledge where its heap may stand highest. */
function crest(l: Ledge): number {
  let best = 0
  for (let i = 1; i < l.cap.length; i++) if ((l.cap[i] as number) > (l.cap[best] as number)) best = i
  return l.x0 + best
}

const flake = (f: Partial<Flake>): Flake => ({
  x: 0,
  y: 0,
  radius: 4,
  depth: 0.9,
  layer: 2,
  vy: 30,
  vx: 0,
  driftAmp: 0,
  driftFreq: 1,
  phase: 0,
  opacity: 0.8,
  seed: 1,
  variant: 0,
  angle: 0,
  spin: 0.4,
  ...f,
})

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

  test('tooSlow: 30 drawings a second never trip it, 20 a second do after SLOW_AFTER of them, a tab put aside does not count (#1065)', () => {
    // A steady pace with a stumble now and then is not a slow computer.
    const fine = { avg: 0, n: 0 }
    for (let i = 0; i < 2000; i++) expect(tooSlow(fine, i % 50 === 49 ? 90 : 1000 / 30)).toBe(false)
    expect(fine.avg).toBeLessThan(SLOW_FRAME_MS)
    expect(tooSlow(fine, 900)).toBe(false)

    const slow = { avg: 0, n: 0 }
    let at = 0
    for (let i = 1; i <= SLOW_AFTER * 2 && !at; i++) if (tooSlow(slow, 50)) at = i
    expect(at).toBe(SLOW_AFTER + 1)
    // It begins anew: the next rest is as long in coming.
    expect(slow.n).toBe(0)

    // Minutes between two drawings are a tab put aside or a computer asleep.
    const away = { avg: 0, n: 0 }
    for (let i = 0; i < 600; i++) expect(tooSlow(away, i % 3 === 0 ? 60_000 : 1000 / 30)).toBe(false)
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

describe('flakes: area scaling, 3 depth layers, caps (#1053)', () => {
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

  test('spawnFlake assigns deterministic sprite variants and spin by layer (#1229)', () => {
    const rand = lcg(2026)
    const variants = new Set<number>()
    let sawMid = false
    let sawNear = false
    let sawFar = false
    for (let i = 0; i < 80; i++) {
      const f = spawnFlake(1440, 900, { rand })
      expect(f.variant).toBeGreaterThanOrEqual(0)
      expect(f.variant).toBeLessThan(FLAKE_VARIANTS)
      expect(Number.isInteger(f.variant)).toBe(true)
      expect(f.angle).toBeGreaterThanOrEqual(0)
      expect(f.angle).toBeLessThan(Math.PI * 2)
      variants.add(f.variant)
      if (f.layer === 0) {
        sawFar = true
        expect(f.spin).toBe(0)
      } else {
        if (f.layer === 1) sawMid = true
        else sawNear = true
        expect(Math.abs(f.spin)).toBeGreaterThan(0.2)
      }
    }
    expect(sawFar && sawMid && sawNear).toBe(true)
    expect(variants.size).toBe(FLAKE_VARIANTS)

    // Mid and near flakes rotate steadily in stepSnow while keeping their design; far flakes do not rotate.
    const w = createSnowWorld(1440, 900, { prefill: false, maxFlakes: 3 })
    const farF = flake({ x: 100, y: 100, layer: 0, depth: 0.2, radius: 1.3, spin: 0, angle: 1.0, variant: 2 })
    const midF = flake({ x: 200, y: 100, layer: 1, depth: 0.55, radius: 2.5, spin: 0.5, angle: 1.0, variant: 4 })
    const nearF = flake({ x: 300, y: 100, layer: 2, depth: 0.9, radius: 4.0, spin: -0.4, angle: 1.0, variant: 6 })
    w.flakes.push(farF, midF, nearF)
    for (let i = 0; i < 30; i++) stepSnow(w, 1 / 60, () => 0.5)
    expect(farF.angle).toBe(1.0)
    expect(midF.angle).not.toBe(1.0)
    expect(nearF.angle).not.toBe(1.0)
    expect([farF.variant, midF.variant, nearF.variant]).toEqual([2, 4, 6])
  })

  test('stepSnow clamps huge dt to MAX_DT so flakes do not teleport', () => {
    const world = createSnowWorld(800, 600, { prefill: false, maxFlakes: 1 })
    world.flakes.push(flake({ x: 400, y: 100, depth: 0.5, layer: 1, vy: 40, radius: 2 }))
    stepSnow(world, 60, () => 0.5)
    expect(world.flakes[0]?.y).toBeCloseTo(100 + 40 * MAX_DT, 4)
  })

  test('stepSnow never holds more flakes than maxFlakes', () => {
    const rand = lcg(3)
    const world = createSnowWorld(1440, 900, { rand, maxFlakes: 20 })
    resizeGrid(world, 1440, 900)
    syncCards(world, [card('a', 100, 200), card('b', 400, 300, 'idle')], { seed: true })
    for (let i = 0; i < 1200; i++) {
      stepSnow(world, 1 / 60, rand)
      expect(world.flakes.length).toBeLessThanOrEqual(20)
    }
    expect(world.flakes.length).toBeGreaterThan(10)
  })

  test('flakeOpacity fades softly near bottom and reaches zero at viewport bottom', () => {
    const h = 900
    expect(flakeOpacity({ y: 14, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: 400, opacity: 0.8 }, h)).toBeCloseTo(0.8, 4)
    expect(flakeOpacity({ y: h - BOTTOM_FADE_PX / 2, opacity: 0.8 }, h)).toBeCloseTo(0.4, 4)
    expect(flakeOpacity({ y: h, opacity: 0.8 }, h)).toBe(0)
    expect(flakeOpacity({ y: h + 15, opacity: 0.8 }, h)).toBe(0)
  })

  test('with the floor in view a flake does not fade out above it', () => {
    expect(flakeOpacity({ y: 900 - BOTTOM_FADE_PX / 2, opacity: 0.8 }, 900, false)).toBeCloseTo(0.8, 4)
  })

  test('a near flake lands on a card as grains, a far one falls past it', () => {
    const lands = (depth: number, seed: number): number => {
      const rand = lcg(seed)
      const w = createSnowWorld(600, 400, { rand, prefill: false, maxFlakes: 1 })
      resizeGrid(w, 600, 400)
      syncCards(w, [], { seed: true })
      syncCards(w, [card('a', 100, 200)])
      const l = ledgeOf(w, 'a')
      w.flakes.push(flake({ x: crest(l) * CELL + 1, y: 200 - 6, depth, layer: depth > 0.7 ? 2 : 0, seed }))
      let landed = 0
      for (let i = 0; i < 30 && landed === 0; i++) {
        stepSnow(w, 1 / 60, rand)
        // The flake that landed is gone: another starts above the window.
        if ((w.flakes[0]?.y ?? 0) < 0) landed = 1
      }
      return landed
    }
    let near = 0
    let far = 0
    for (let seed = 1; seed <= 40; seed++) {
      near += lands(0.9, seed)
      far += lands(LAND_DEPTH_MIN - 0.1, seed)
    }
    // A done card takes most of the near flakes and lets the rest pass, as flakes at other depths would.
    expect(near).toBeGreaterThan(14)
    expect(near).toBeLessThan(38)
    expect(far).toBe(0)
  })
})

describe('the grain model: a falling-sand grid (#1058)', () => {
  test('a grain falls until something holds it, then sleeps', () => {
    const { w, rand } = grid()
    syncCards(w, [card('a', 100, 200)])
    const l = ledgeOf(w, 'a')
    const x = crest(l)
    expect(cellAt(w, x, l.row)).toBe(LEDGE)
    expect(onLedge(w, l)).toBe(0)
    expect(placeGrain(w, x, l.row - 40)).toBe(true)
    expect(w.nextLen).toBe(1)
    ticks(w, rand, 4)
    // Still in the air, lower than it started and above the ledge.
    expect(snowIn(w, l.x0, l.row - 39, l.x1, l.row - 1)).toBe(1)
    expect(onLedge(w, l)).toBe(0)
    rest(w, rand)
    expect(onLedge(w, l)).toBe(1)
    expect(w.nextLen).toBe(0)
  })

  test('grains poured in one column slide down the sides into a heap with slopes', () => {
    const { w, rand } = grid(600, 400)
    syncCards(w, [card('a', 60, 200, 'done', 480)])
    const l = ledgeOf(w, 'a')
    const x = (l.x0 + l.x1) >> 1
    let poured = 0
    for (let i = 0; i < 2400 && poured < 260; i++) {
      if (i % 2 === 0 && placeGrain(w, x, l.row - 60)) poured++
      tickGrid(w, rand)
    }
    rest(w, rand)
    const h = heights(w, l)
    const peak = Math.max(...h)
    const wide = h.filter(v => v > 0).length
    // Not a tower and not a film: a heap wider than it is high.
    expect(peak).toBeGreaterThan(5)
    expect(peak).toBeLessThan(40)
    expect(wide).toBeGreaterThan(peak * 1.5)
    // The angle of repose: no step between neighbours is a cliff.
    let cliff = 0
    for (let i = 1; i < h.length; i++) cliff = Math.max(cliff, Math.abs((h[i] as number) - (h[i - 1] as number)))
    expect(cliff).toBeLessThanOrEqual(3)
    // Highest where it was poured, lower towards both sides.
    const mid = x - l.x0
    expect(h[mid] as number).toBeGreaterThanOrEqual(peak - 3)
    expect(h[mid - 30] as number).toBeLessThan(peak)
    expect(h[mid + 30] as number).toBeLessThan(peak)
    // And not the same slope on both sides: grains choose.
    expect(h.slice(0, mid).reverse()).not.toEqual(h.slice(mid + 1, 2 * mid + 1))
  })

  test('a heap at the edge of a card spills over it and falls to what is below', () => {
    const { w, rand } = grid(600, 400)
    syncCards(w, [card('a', 100, 150, 'done', 200)])
    const l = ledgeOf(w, 'a')
    const floor = w.floor
    if (!floor) throw new Error('no floor')
    const beyond = () => snowIn(w, l.x1, l.row - 10, l.x1 + 40, floor.row)
    const before = beyond()
    let inAir = 0
    for (let i = 0; i < 1500; i++) {
      if (i < 600 && i % 3 === 0) placeGrain(w, l.x1 - 3, l.row - 30)
      tickGrid(w, rand)
      // On their way down past the card's side, between its edge and the floor.
      inAir = Math.max(inAir, snowIn(w, l.x1, l.row + 2, l.x1 + 40, floor.row - 12))
    }
    rest(w, rand)
    expect(inAir).toBeGreaterThan(0)
    expect(beyond()).toBeGreaterThan(before + 20)
    // What stayed lies inside the card's edge, lower towards it.
    expect(heapHeight(w, l, l.x1 - 1)).toBeLessThanOrEqual(2)
  })

  test('a card that leaves its column lets its heap go: it pours, part settles on the card below', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 100), card('b', 100, 260)], { seed: true })
    rest(w, rand)
    const a = ledgeOf(w, 'a')
    const b = ledgeOf(w, 'b')
    const floor = w.floor
    if (!floor) throw new Error('no floor')
    const heap = onLedge(w, a)
    const below = onLedge(w, b)
    const ground = snowIn(w, a.x0, floor.row - 24, a.x1, floor.row)
    expect(heap).toBeGreaterThan(200)
    const total = w.grains

    syncCards(w, [card('a', 400, 100), card('b', 100, 260)])
    // The ledge comes apart cell by cell, so the heap pours instead of dropping as a block.
    ticks(w, rand, 2)
    expect(w.crumbling.length).toBe(1)
    expect(snowIn(w, a.x0, a.row - 12, a.x1, a.row)).toBeGreaterThan(heap / 2)
    let falling = 0
    for (let i = 0; i < 40; i++) {
      tickGrid(w, rand)
      falling = Math.max(falling, snowIn(w, a.x0, a.row + 2, a.x1, b.row - 14))
    }
    expect(falling).toBeGreaterThan(heap / 4)
    rest(w, rand)
    // Nothing is left where the card was.
    for (let x = a.x0; x < a.x1; x++) expect(cellAt(w, x, a.row)).toBe(EMPTY)
    expect(snowIn(w, a.x0, a.row - 14, a.x1, a.row + 4)).toBe(0)
    // Part of it lies on the card below, part fell past it to the floor, none was made up.
    expect(onLedge(w, b)).toBeGreaterThan(below + heap / 8)
    expect(snowIn(w, a.x0, floor.row - 24, a.x1, floor.row)).toBeGreaterThan(ground + heap / 8)
    expect(w.grains).toBeLessThanOrEqual(total)
    // The card's new place starts bare.
    expect(onLedge(w, ledgeOf(w, 'a'))).toBe(0)
    expect(ledgeOf(w, 'a').x0).toBe(a.x0 + 150)
  })

  test('a card pushed down in its own column carries its heap along its flight', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 100)], { seed: true })
    rest(w, rand)
    const l = ledgeOf(w, 'a')
    const shape = heights(w, l)
    const total = w.grains
    const row = l.row
    // The page says: its place is 60px lower, and it is drawn 60px above that for now.
    syncCards(w, [{ ...card('a', 100, 160), lift: -60 }])
    expect(l.row).toBe(row)
    expect(w.riders).toEqual([l])
    stepSnow(w, 1 / 60, rand)
    stepSnow(w, 1 / 60, rand)
    stepSnow(w, 1 / 60, rand)
    stepSnow(w, 1 / 60, rand)
    // On its way: neither where it was nor where it will be.
    expect(l.row).toBeGreaterThan(row)
    expect(l.row).toBeLessThan(row + 30)
    expect(heights(w, l)).toEqual(shape)
    for (let i = 0; i < 90; i++) stepSnow(w, 1 / 60, rand)
    expect(l.row).toBe(row + 30)
    expect(w.riders).toEqual([])
    expect(heights(w, l)).toEqual(shape)
    expect(w.grains).toBe(total)
    expect(w.crumbling).toEqual([])
    // Nothing stayed behind.
    expect(snowIn(w, l.x0, row - 14, l.x1, row + 1)).toBe(0)
  })

  test('the heap of a card that starts work melts away, a done card keeps its own', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 100), card('d', 400, 100)], { seed: true })
    rest(w, rand)
    const a = ledgeOf(w, 'a')
    const d = ledgeOf(w, 'd')
    const start = onLedge(w, a)
    const kept = onLedge(w, d)
    expect(start).toBeGreaterThan(200)
    syncCards(w, [card('a', 100, 100, 'work'), card('d', 400, 100)])
    ticks(w, rand, 600)
    const soon = onLedge(w, a)
    // Slowly: ten seconds in, most of it is still there.
    expect(soon).toBeLessThan(start)
    expect(soon).toBeGreaterThan(start / 2)
    ticks(w, rand, 30_000)
    expect(onLedge(w, a)).toBeLessThan(start / 10)
    expect(onLedge(w, d)).toBe(kept)
  })

  test('a card seeded at work is bare, done holds the fullest heap', () => {
    const { w } = grid(1500, 400)
    const cols: CardCol[] = ['work', 'me', 'ext', 'idle', 'done']
    syncCards(
      w,
      cols.map((col, i) => card(col, 20 + i * 290, 150, col, 270)),
      { seed: true },
    )
    const sum = (col: CardCol) => onLedge(w, ledgeOf(w, col))
    expect(sum('work')).toBe(0)
    expect(sum('me')).toBeGreaterThan(0)
    expect(sum('ext')).toBeGreaterThan(0)
    expect(sum('idle')).toBeGreaterThan(Math.max(sum('me'), sum('ext')))
    expect(sum('done')).toBeGreaterThan(sum('idle'))
    // Seeded heaps are at rest: nothing to simulate until something happens.
    expect(w.nextLen).toBe(0)
  })

  test('the grain cap holds: seeding scales down, placing stops, a long snowfall stays under it', () => {
    const w = createSnowWorld(0, 0, { prefill: false, maxGrains: 2500 })
    resizeGrid(w, 1500, 400)
    syncCards(
      w,
      Array.from({ length: 5 }, (_, i) => card(`c${i}`, 20 + i * 290, 150, 'done', 270)),
      { seed: true },
    )
    // Floor and five full heaps would be about twice that: every heap is a little lower instead.
    expect(w.grains).toBeLessThanOrEqual(2500 * 0.8)
    expect(w.grains).toBeGreaterThan(300)
    let placed = 0
    for (let y = 2; y < 12; y++) for (let x = 0; x < w.cols; x++) if (placeGrain(w, x, y)) placed++
    expect(placed).toBeGreaterThan(400)
    expect(w.grains).toBe(2500)
    expect(placeGrain(w, 3, 9)).toBe(false)

    const rand = lcg(11)
    const live = createSnowWorld(900, 500, { rand, maxGrains: 400 })
    resizeGrid(live, 900, 500)
    syncCards(live, [card('a', 40, 120, 'done', 380), card('b', 460, 200, 'idle', 380)], { seed: true })
    let most = 0
    for (let i = 0; i < 60 * 90; i++) {
      stepSnow(live, 1 / 60, rand)
      most = Math.max(most, live.grains)
    }
    expect(most).toBeLessThanOrEqual(400)
    expect(most).toBeGreaterThan(200)
  })

  test('settled snow sleeps: no active grains, no tiles to draw, and a scroll changes neither', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 100), card('b', 400, 180, 'idle')], { seed: true })
    rest(w, rand)
    drainDirty(w, () => {})
    for (let i = 0; i < 200; i++) stepSnow(w, 1 / 60, rand)
    expect(w.nextLen).toBe(0)
    expect(w.dirtyLen).toBe(0)
    // The page scrolled: the grid is in content coordinates and has nothing to do.
    const cells = w.kind.slice()
    w.viewY = 240
    w.viewX = 12
    for (let i = 0; i < 60; i++) stepSnow(w, 1 / 60, rand)
    expect(w.nextLen).toBe(0)
    expect(w.dirtyLen).toBe(0)
    expect(w.kind).toEqual(cells)
    expect(drainDirty(w, () => {})).toBe(0)
  })

  test('a frame draws at most its share of the tiles that changed, the rest wait their turn', () => {
    const { w, rand } = grid(1500, 900)
    syncCards(
      w,
      Array.from({ length: 8 }, (_, i) => card(`c${i}`, 20 + (i % 4) * 300, 100 + ((i / 4) | 0) * 300, 'done', 270)),
      { seed: true },
    )
    rest(w, rand)
    drainDirty(w, () => {})
    markAllDirty(w)
    const all = w.dirtyLen
    expect(all).toBeGreaterThan(40)
    const first: number[] = []
    expect(drainDirty(w, t => first.push(t), 16)).toBe(16)
    expect(w.dirtyLen).toBe(all - 16)
    const later: number[] = []
    expect(drainDirty(w, t => later.push(t))).toBe(all - 16)
    expect(w.dirtyLen).toBe(0)
    expect(new Set([...first, ...later]).size).toBe(all)
    // A tile that changes again while it waits is still drawn once.
    markAllDirty(w)
    markAllDirty(w)
    expect(w.dirtyLen).toBe(all)
  })

  test('tileBudget: a share of the frame, 4 ms on a 60 Hz screen and under a millisecond at 340 Hz (#1065)', () => {
    expect(tileBudget(1000 / 60)).toBe(TILE_BUDGET_MS)
    expect(tileBudget(1000 / 30)).toBe(TILE_BUDGET_MS)
    // No frame before this one to tell by.
    expect(tileBudget(0)).toBe(TILE_BUDGET_MS)
    expect(tileBudget(1000 / 120)).toBeCloseTo(2.08, 2)
    const fast = 1000 / 340
    expect(tileBudget(fast)).toBeLessThan(fast / 2)
    expect(tileBudget(fast)).toBeGreaterThan(0.5)
  })

  test('a frame out of time draws the tile it is on and no more, the rest wait their turn (#1065)', () => {
    const { w, rand } = grid(1500, 900)
    syncCards(
      w,
      Array.from({ length: 8 }, (_, i) => card(`c${i}`, 20 + (i % 4) * 300, 100 + ((i / 4) | 0) * 300, 'done', 270)),
      { seed: true },
    )
    rest(w, rand)
    drainDirty(w, () => {})
    markAllDirty(w)
    const all = w.dirtyLen
    expect(all).toBeGreaterThan(40)
    // Out of time before the first tile: one is drawn all the same, so the layer always gets on.
    expect(
      drainDirty(
        w,
        () => {},
        160,
        () => true,
      ),
    ).toBe(1)
    expect(w.dirtyLen).toBe(all - 1)
    // Out of time after five.
    let n = 0
    expect(
      drainDirty(
        w,
        () => n++,
        160,
        () => n >= 5,
      ),
    ).toBe(5)
    expect(w.dirtyLen).toBe(all - 6)
    // No share at all: nothing is drawn, whatever the clock says.
    expect(
      drainDirty(
        w,
        () => {},
        0,
        () => false,
      ),
    ).toBe(0)
    // With time to spare the share is the limit, as before.
    expect(
      drainDirty(
        w,
        () => {},
        16,
        () => false,
      ),
    ).toBe(16)
    expect(drainDirty(w, () => {})).toBe(all - 22)
    expect(w.dirtyLen).toBe(0)
  })

  test('fine snow builds a heap on a bare card in view, up to its shape and no further', () => {
    const rand = lcg(5)
    const w = createSnowWorld(700, 500, { rand, prefill: false, maxFlakes: 0 })
    resizeGrid(w, 700, 500)
    syncCards(w, [], { seed: true })
    syncCards(w, [card('a', 100, 100), card('w', 400, 100, 'work'), card('far', 100, 100 + 2000)])
    const a = ledgeOf(w, 'a')
    for (let i = 0; i < 60 * 60; i++) stepSnow(w, 1 / 60, rand)
    const minute = onLedge(w, a)
    expect(minute).toBeGreaterThan(40)
    // A working card stays bare.
    expect(onLedge(w, ledgeOf(w, 'w'))).toBeLessThan(6)
    for (let i = 0; i < 60 * 60 * 14; i++) stepSnow(w, 1 / 60, rand)
    const full = onLedge(w, a)
    const shape = Array.from(a.cap).reduce((s, v) => s + v, 0)
    expect(full).toBeGreaterThan(minute * 2)
    expect(full).toBeLessThanOrEqual(shape * 1.1)
    expect(full).toBeGreaterThan(shape * 0.6)
    const h = heights(w, a)
    for (let i = 0; i < h.length; i++) expect(h[i] as number).toBeLessThanOrEqual((a.cap[i] as number) + 2)
  })

  test('the pointer ploughs a heap: snow piles up ahead of it and falls off the edge of the card', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 150)], { seed: true })
    rest(w, rand)
    const l = ledgeOf(w, 'a')
    const floor = w.floor
    if (!floor) throw new Error('no floor')
    const x = crest(l)
    const before = heapHeight(w, l, x)
    const total = w.grains
    expect(before).toBeGreaterThan(3)
    const moved = brushSnow(w, x * CELL, (l.row - 2) * CELL, 9, 1)
    expect(moved).toBeGreaterThan(3)
    // Pushed, not removed: the same grains, ahead of the pointer.
    expect(w.grains).toBe(total)
    expect(heapHeight(w, l, x)).toBeLessThan(before)
    expect(w.nextLen).toBeGreaterThan(0)

    const onCard = onLedge(w, l)
    const side = () => snowIn(w, l.x1, l.row - 30, l.x1 + 40, floor.row)
    const fell = side()
    for (let px = l.x0 * CELL; px <= l.x1 * CELL + 12; px += 3) {
      brushSnow(w, px, (l.row - 2) * CELL, 9, 1)
      tickGrid(w, rand)
    }
    rest(w, rand)
    expect(onLedge(w, l)).toBeLessThan(onCard)
    expect(side()).toBeGreaterThan(fell + 10)
    // A pointer that only passes by, with no heap under it, moves nothing.
    expect(brushSnow(w, 20, 20, 9, 1)).toBe(0)
  })

  test('brushed snow sways sideways as it falls and lands on neighbouring cards, including the next column (#1086)', () => {
    const { w, rand } = grid(700, 600)
    // Seed card `a`, then place bare card `c` directly below it and bare card `b` across a 14 px column gap.
    syncCards(w, [card('a', 20, 120, 'done', 270)], { seed: true })
    syncCards(w, [card('a', 20, 120, 'done', 270), card('c', 20, 260, 'done', 270), card('b', 304, 260, 'done', 270)])
    const a = ledgeOf(w, 'a')
    const b = ledgeOf(w, 'b')
    const c = ledgeOf(w, 'c')
    expect(b.x0 - a.x1).toBeGreaterThanOrEqual(12)

    for (let pass = 0; pass < 3; pass++) {
      for (let px = a.x0 * CELL; px <= a.x1 * CELL + 12; px += 3) {
        brushSnow(w, px, (a.row - 2) * CELL, 9, 1)
        tickGrid(w, rand)
      }
    }
    rest(w, rand)

    expect(onLedge(w, b)).toBeGreaterThanOrEqual(15)
    expect(onLedge(w, c)).toBeGreaterThanOrEqual(7)
    // Brushed grains settle back into plain grains once they come to rest.
    for (let i = 0; i < w.kind.length; i++) expect((w.kind[i] as number) & 0x7f).not.toBe(11)
  })

  test('a seeded brushed stream fans out sideways over many rows instead of falling straight down (#1086)', () => {
    const rand = lcg(13)
    const w = createSnowWorld(0, 0, { rand, prefill: false })
    resizeGrid(w, 700, 420)
    syncCards(w, [], { seed: true })
    const floor = w.floor
    if (!floor) throw new Error('no floor')
    for (let x = floor.x0; x < floor.x1; x++) {
      for (let y = floor.row - 1; y >= Math.max(0, floor.row - 20); y--) removeGrain(w, x, y)
    }
    syncCards(w, [card('a', 60, 80, 'done', 240)], { seed: true })
    const a = ledgeOf(w, 'a')

    for (let pass = 0; pass < 3; pass++) {
      for (let px = a.x0 * CELL; px <= a.x1 * CELL + 14; px += 3) {
        brushSnow(w, px, (a.row - 2) * CELL, 9, 1)
        tickGrid(w, rand)
      }
    }
    rest(w, rand)

    const xs: number[] = []
    for (let x = a.x1 - 40; x < Math.min(w.cols, a.x1 + 60); x++) {
      const h = heapHeight(w, floor, x)
      for (let k = 0; k < h; k++) xs.push(x)
    }
    expect(xs.length).toBeGreaterThan(50)
    const m = mean(xs)
    const sd = Math.sqrt(xs.reduce((acc, x) => acc + (x - m) ** 2, 0) / xs.length)
    const span = Math.max(...xs) - Math.min(...xs)
    expect(sd).toBeGreaterThanOrEqual(6.5)
    expect(span).toBeGreaterThanOrEqual(28)
  })

  test('crumbling ledges keep main drift and stay within the card footprint (#1086)', () => {
    let totalOutside = 0
    let maxOverhang = 0
    for (let seed = 1; seed <= 40; seed++) {
      const rand = lcg(seed)
      const w = createSnowWorld(0, 0, { rand, prefill: false })
      resizeGrid(w, 700, 520)
      syncCards(w, [], { seed: true })
      const floor = w.floor
      if (!floor) throw new Error('no floor')
      for (let x = floor.x0; x < floor.x1; x++) {
        for (let y = floor.row - 1; y >= Math.max(0, floor.row - 20); y--) removeGrain(w, x, y)
      }
      syncCards(w, [card('a', 220, 400, 'done', 240)], { seed: true })
      const { x0, x1 } = ledgeOf(w, 'a')
      syncCards(w, [])
      rest(w, rand)

      for (let x = 0; x < w.cols; x++) {
        const h = heapHeight(w, floor, x)
        if (h === 0 || (x >= x0 && x < x1)) continue
        totalOutside += h
        maxOverhang = Math.max(maxOverhang, x < x0 ? x0 - x : x - x1 + 1)
      }
    }
    expect(totalOutside).toBe(49)
    expect(maxOverhang).toBe(5)
  })

  test('a single non-brushed grain falls with main drift (#1086)', () => {
    let sumAbs = 0
    for (let seed = 1; seed <= 40; seed++) {
      const rand = lcg(seed)
      const w = createSnowWorld(0, 0, { rand, prefill: false })
      resizeGrid(w, 400, 200)
      syncCards(w, [], { seed: true })
      const floor = w.floor
      if (!floor) throw new Error('no floor')
      for (let x = floor.x0; x < floor.x1; x++) {
        for (let y = floor.row - 1; y >= Math.max(0, floor.row - 20); y--) removeGrain(w, x, y)
      }
      const startX = 100
      placeGrain(w, startX, floor.row - 61, (seed * 37) & 255)
      rest(w, rand)
      for (let x = 0; x < w.cols; x++) {
        if (cellAt(w, x, floor.row - 1) === GRAIN) {
          sumAbs += Math.abs(x - startX)
          break
        }
      }
    }
    expect(sumAbs).toBe(60)
  })

  test('repeated dir 0 brushing between ticks does not duplicate queued grains (#1086)', () => {
    const { w, rand } = grid(700, 500)
    syncCards(w, [card('a', 100, 150, 'done', 240)], { seed: true })
    rest(w, rand)
    const x = crest(ledgeOf(w, 'a'))
    const cy = (ledgeOf(w, 'a').row - 2) * CELL
    for (let n = 0; n < 80; n++) brushSnow(w, x * CELL, cy, 9, 0)
    expect(w.nextLen).toBeGreaterThan(0)
    expect(w.nextLen).toBeLessThanOrEqual(120)
    expect(w.next.length).toBe(1024)
  })
})

describe('heaps and the layout (#1058)', () => {
  test('heapCap: done is the highest, the ends taper to the edge, low cards get a thin heap', () => {
    const max = (cap: Uint8Array) => Math.max(...cap)
    const done = heapCap(130, 'done', 1234)
    expect(max(done)).toBeGreaterThanOrEqual(HEAP_CAP.done - 1)
    expect(max(done)).toBeLessThanOrEqual(HEAP_CAP.done)
    expect(max(heapCap(130, 'idle', 1234))).toBeLessThan(max(done))
    expect(max(heapCap(130, 'me', 1234))).toBeLessThan(max(heapCap(130, 'idle', 1234)))
    for (let salt = 1; salt < 40; salt++) {
      const cap = heapCap(130, 'done', salt * 7919)
      for (let i = 0; i < 6; i++) {
        expect(cap[i] as number).toBeLessThanOrEqual(i + 1)
        expect(cap[cap.length - 1 - i] as number).toBeLessThanOrEqual(i + 1)
      }
      // Neighbours never differ by more than a grain: a shape snow can lie in.
      for (let i = 1; i < cap.length; i++)
        expect(Math.abs((cap[i] as number) - (cap[i - 1] as number))).toBeLessThanOrEqual(1)
    }
    expect(max(heapCap(130, 'done', 1234, true))).toBeLessThanOrEqual(LOW_CAP)
    expect(heapCap(130, 'done', 1234)).toEqual(done)
    expect(heapCap(130, 'done', 99)).not.toEqual(done)
    // The floor has no bare stretch.
    expect(Math.min(...heapCap(400, 'floor', 5))).toBeGreaterThanOrEqual(1)
  })

  test('resizeGrid: the same width keeps every grain, another width lays the heaps out anew', () => {
    const { w, rand } = grid(700, 500)
    const cards = [card('a', 100, 100), card('b', 400, 180, 'idle')]
    syncCards(w, cards, { seed: true })
    rest(w, rand)
    const cells = w.kind.slice()
    const heap = onLedge(w, ledgeOf(w, 'a'))
    expect(resizeGrid(w, 700, 500)).toBe('same')
    expect(w.kind).toEqual(cells)
    // The page grew a little: the floor moved, the heaps did not.
    expect(resizeGrid(w, 700, 560)).toBe('same')
    expect(heights(w, ledgeOf(w, 'a')).reduce((s, v) => s + v, 0)).toBe(heap)
    expect(w.floor?.row).toBe(560 / CELL - 1)

    expect(resizeGrid(w, 900, 560)).toBe('reset')
    expect(w.grains).toBe(0)
    expect(w.wiped).toBe(true)
    syncCards(w, [card('a', 130, 100, 'done', 300), card('b', 520, 180, 'idle', 300)], { seed: true })
    // About as full as it was, on a wider card.
    const again = onLedge(w, ledgeOf(w, 'a'))
    expect(again).toBeGreaterThan(heap * 0.7)
    expect(w.nextLen).toBe(0)
  })

  test('the page grows and shrinks: the floor takes its heap along and no grain is left hanging', () => {
    const { w, rand } = grid(800, 500)
    const cards = [card('a', 40, 200)]
    syncCards(w, cards, { seed: true })
    rest(w, rand)
    const all = w.grains
    const floor = (): number => onLedge(w, w.floor as Ledge)
    const onFloor = floor()
    expect(onFloor).toBeGreaterThan(200)
    // A taller window, the old one again, a much longer page, a page cut far shorter than it was.
    for (const height of [900, 500, 2400, 380]) {
      resizeGrid(w, 800, height)
      syncCards(w, cards)
      expect(w.floor?.solid).toBe(true)
      expect(w.floor?.row).toBe(height / CELL - 1)
      expect(floor()).toBe(onFloor)
      expect(w.grains).toBe(all)
      expect(hanging(w, rand)).toBe(0)
      expect(w.grains).toBe(all)
    }
  })

  test('another width and back: the heaps come back as full as they were, not thinner each time', () => {
    const { w, rand } = grid(800, 600)
    const narrow = [card('a', 40, 200), card('b', 420, 200, 'idle')]
    const wide = [card('a', 60, 200, 'done', 330), card('b', 600, 200, 'idle', 330)]
    syncCards(w, narrow, { seed: true })
    rest(w, rand)
    const first = {
      a: onLedge(w, ledgeOf(w, 'a')),
      b: onLedge(w, ledgeOf(w, 'b')),
      floor: onLedge(w, w.floor as Ledge),
    }
    for (let round = 0; round < 4; round++) {
      expect(resizeGrid(w, 1100, 600)).toBe('reset')
      syncCards(w, wide, { seed: true })
      // A wider card holds more, by about as much as it is wider.
      const a = onLedge(w, ledgeOf(w, 'a'))
      expect(a).toBeGreaterThan(first.a * 1.15)
      expect(a).toBeLessThan(first.a * 1.7)
      expect(resizeGrid(w, 800, 600)).toBe('reset')
      syncCards(w, narrow, { seed: true })
      expect(hanging(w, rand)).toBe(0)
    }
    for (const [now, was] of [
      [onLedge(w, ledgeOf(w, 'a')), first.a],
      [onLedge(w, ledgeOf(w, 'b')), first.b],
      [onLedge(w, w.floor as Ledge), first.floor],
    ] as const) {
      expect(now).toBeGreaterThan(was * 0.9)
      expect(now).toBeLessThan(was * 1.1)
    }
  })

  test('a long snowfall: every state keeps to its own heap, done the fullest and work bare', () => {
    const rand = lcg(2)
    const w = createSnowWorld(1440, 900, { rand })
    resizeGrid(w, 1440, 900)
    const states: CardCol[] = ['work', 'me', 'ext', 'done', 'idle']
    // Five cards side by side at the top, all bare to begin with.
    syncCards(
      w,
      states.map((col, i) => card(col, 16 + i * 284, 120, col, 270, 150)),
    )
    const after = (minutes: number): Record<string, { max: number; mean: number }> => {
      while (w.tick < minutes * 60 * 60) stepSnow(w, 1 / 60, rand)
      const out: Record<string, { max: number; mean: number }> = {}
      for (const col of states) {
        const h = heights(w, ledgeOf(w, col))
        out[col] = { max: Math.max(...h), mean: mean(h) }
      }
      return out
    }
    const at10 = after(10)
    const at20 = after(20)
    for (const at of [at10, at20]) {
      expect(at.done?.mean).toBeGreaterThan((at.idle?.mean ?? 0) + 0.5)
      expect(at.idle?.mean).toBeGreaterThan((at.me?.mean ?? 0) + 0.5)
      expect(at.idle?.mean).toBeGreaterThan((at.ext?.mean ?? 0) + 0.5)
      expect(at.work?.mean).toBeLessThan(0.3)
      // No heap outgrows its state: a grain or two above the shape is on its way down or melting.
      for (const col of states) expect(at[col]?.max).toBeLessThanOrEqual(HEAP_CAP[col] + 2)
      expect(at.done?.max).toBeGreaterThanOrEqual(HEAP_CAP.done - 1)
    }
    // Twice the snowfall is not twice the heap.
    for (const col of states) expect(at20[col]?.mean).toBeLessThan((at10[col]?.mean ?? 0) + 0.4)
    expect(w.grains).toBeLessThan(6000)
    expect(hanging(w, rand)).toBe(0)
  })

  test('a scroll with a card at the bottom edge of the window leaves no grain hanging', () => {
    const rand = lcg(3)
    const w = createSnowWorld(1440, 900, { rand })
    resizeGrid(w, 1440, 3000)
    // One row of cards just above the window's bottom edge, one far below it.
    syncCards(
      w,
      Array.from({ length: 10 }, (_, i) => card(`c${i}`, 16 + (i % 5) * 284, i < 5 ? 860 : 1500, 'done', 270, 150)),
      { seed: true },
    )
    const snowfall = (seconds: number): void => {
      for (let i = 0; i < seconds * 60; i++) stepSnow(w, 1 / 60, rand)
    }
    snowfall(5)
    for (const y of [200, 1400, 2100, 0]) {
      w.viewY = y
      snowfall(5)
    }
    expect(w.grains).toBeGreaterThan(3000)
    expect(hanging(w, rand)).toBe(0)
  })

  test('a page cut far shorter: a card from the rows that went keeps its ledge and its heap', () => {
    const ledgeCells = (w: SnowWorld, l: Ledge): number => snowCells(w, l, LEDGE)
    const snowCells = (w: SnowWorld, l: Ledge, what: number): number => {
      let n = 0
      for (let x = l.x0; x < l.x1; x++) if (cellAt(w, x, l.row) === what) n++
      return n
    }
    for (const lift of [0, 2900]) {
      const { w, rand } = grid(1440, 3600)
      syncCards(w, [card('a', 40, 3200, 'done', 300), card('top', 500, 200, 'idle', 300)], { seed: true })
      rest(w, rand)
      const width = ledgeOf(w, 'a').x1 - ledgeOf(w, 'a').x0
      const heap = onLedge(w, ledgeOf(w, 'a'))
      const top = onLedge(w, ledgeOf(w, 'top'))
      const floor = onLedge(w, w.floor as Ledge)
      expect(heap).toBeGreaterThan(300)

      // Most of the page goes (a filter on a long board), the card comes up, in flight or at once.
      expect(resizeGrid(w, 1440, 900)).toBe('grown')
      syncCards(
        w,
        [card('a', 40, 300, 'done', 300), { ...card('top', 500, 200, 'idle', 300) }].map(c =>
          c.id === 'a' ? { ...c, lift } : c,
        ),
      )
      for (let i = 0; i < 120; i++) stepSnow(w, 1 / 60, rand)
      rest(w, rand)
      let a = ledgeOf(w, 'a')
      expect(a.solid).toBe(true)
      expect(a.row).toBe(300 / CELL)
      expect(ledgeCells(w, a)).toBe(width)
      expect(onLedge(w, a)).toBeGreaterThan(heap * 0.9)
      expect(onLedge(w, a)).toBeLessThan(heap * 1.1)
      // The card that stayed on the grid and the floor have every grain they had.
      expect(onLedge(w, ledgeOf(w, 'top'))).toBe(top)
      expect(onLedge(w, w.floor as Ledge)).toBe(floor)
      expect(grainsBusy(w)).toBe(false)
      expect(hanging(w, rand)).toBe(0)
      // It still takes snow.
      const before = onLedge(w, a)
      expect(placeGrain(w, a.x0 + (width >> 1), a.row - 30)).toBe(true)
      rest(w, rand)
      expect(onLedge(w, a)).toBe(before + 1)

      // The page is long again and the card goes back down: the heap goes with it.
      resizeGrid(w, 1440, 3600)
      syncCards(w, [card('a', 40, 3200, 'done', 300), card('top', 500, 200, 'idle', 300)])
      rest(w, rand)
      a = ledgeOf(w, 'a')
      expect(a.row).toBe(3200 / CELL)
      expect(ledgeCells(w, a)).toBe(width)
      expect(onLedge(w, a)).toBe(before + 1)
      expect(hanging(w, rand)).toBe(0)
    }
  })

  test('a card that is gone when its rows are cut leaves nothing behind, and nothing keeps the frames running', () => {
    const { w, rand } = grid(1440, 3600)
    syncCards(w, [card('a', 40, 3200, 'done', 300), card('m', 400, 3100, 'done', 300)], { seed: true })
    rest(w, rand)
    // Its heap starts to melt and grains are in the air over it when the page is cut.
    syncCards(w, [card('a', 40, 3200, 'work', 300), card('m', 400, 3100, 'done', 300)])
    for (let i = 0; i < 40; i++) placeGrain(w, 60 + i, 3200 / CELL - 40)
    ticks(w, rand, 20)
    expect(grainsBusy(w)).toBe(true)
    resizeGrid(w, 1440, 900)
    syncCards(w, [])
    expect(w.ledges.size).toBe(0)
    expect(w.kept.size).toBe(0)
    expect(rest(w, rand)).toBeLessThan(600)
    expect(grainsBusy(w)).toBe(false)
    expect(w.grains).toBe(onLedge(w, w.floor as Ledge))
  })

  describe("a ledge is its card's own", () => {
    /** Cells of a ledge at rest that are not LEDGE in the grid: there must be none. */
    const holes = (w: SnowWorld, l: Ledge): number => {
      let n = 0
      for (let x = l.x0; x < l.x1; x++) if (cellAt(w, x, l.row) !== LEDGE) n++
      return n
    }
    /** A column of cards one under another, in this order: where each one's top is. */
    const stack = (order: string[], height: Record<string, number>): Record<string, number> => {
      const at: Record<string, number> = {}
      let y = 100
      for (const id of order) {
        at[id] = y
        y += (height[id] as number) + 14
      }
      return at
    }
    /** Where a card is drawn now: a FLIP starts from there (the lift is that, less its new place). */
    const drawnAt = (w: SnowWorld, id: string): number => {
      const l = ledgeOf(w, id)
      return l.box ? l.row * CELL : l.top
    }

    test('a re-sort: a card moves up one place past the one above it, and both keep ledge and heap', () => {
      const w = createSnowWorld(0, 0, { prefill: false })
      resizeGrid(w, 1440, 900)
      const h = { k0: 104, k1: 78, k2: 154, k3: 143 }
      const col = (at: Record<string, number>, from?: Record<string, number>): CardRect[] =>
        Object.keys(at).map(id => ({
          ...card(id, 20, at[id] as number, 'done', 270, h[id as keyof typeof h]),
          lift: from ? (from[id] as number) - (at[id] as number) : 0,
        }))
      const a = stack(['k0', 'k1', 'k2', 'k3'], h)
      const b = stack(['k0', 'k2', 'k1', 'k3'], h)
      syncCards(w, col(a), { seed: true })
      const before = Object.keys(a).map(id => onLedge(w, ledgeOf(w, id)))
      syncCards(w, col(b, a))
      for (let i = 0; i < 120 * 60; i++) stepSnow(w, 1 / 120)
      Object.keys(a).forEach((id, n) => {
        const l = ledgeOf(w, id)
        expect(l.solid).toBe(true)
        expect(l.row).toBe(Math.floor((b[id] as number) / CELL))
        expect(holes(w, l)).toBe(0)
        expect(onLedge(w, l)).toBeGreaterThan((before[n] as number) * 0.9)
        expect(onLedge(w, l)).toBeLessThan((before[n] as number) * 1.1)
      })
      expect(grainsBusy(w)).toBe(false)
    })

    test('a new card in the place of one that left: the ledge that comes apart does not take the new one with it', () => {
      const { w, rand } = grid(1440, 900)
      syncCards(w, [card('old', 20, 300, 'done', 270)], { seed: true })
      const heap = onLedge(w, ledgeOf(w, 'old'))
      expect(heap).toBeGreaterThan(200)
      // A takeover or a filter: no flight, the new card is simply there.
      syncCards(w, [card('new', 20, 300, 'done', 270)])
      for (let i = 0; i < 600; i++) stepSnow(w, 1 / 60, rand)
      const l = ledgeOf(w, 'new')
      expect(holes(w, l)).toBe(0)
      // The snow that lay there lies there still, worn down to the new card's own shape.
      expect(onLedge(w, l)).toBeGreaterThan(heap * 0.6)
      expect(w.crumbling).toEqual([])
      // And it holds what falls on it: nothing gets through to the card.
      for (let x = l.x0; x < l.x1; x += 3) placeGrain(w, x, l.row - 40)
      rest(w, rand)
      expect(snowIn(w, l.x0, l.row + 1, l.x1, l.row + 50)).toBe(0)
      expect(onLedge(w, l)).toBeGreaterThan(heap * 0.6)
    })

    test('a card measured again before it lands gets its ledge where it is by then', () => {
      const { w, rand } = grid(1440, 900)
      syncCards(w, [card('a', 20, 500, 'done', 270)], { seed: true })
      // It flies in from another column, and the column is laid out again while it does.
      syncCards(w, [card('a', 20, 500, 'done', 270), { ...card('n', 400, 100, 'idle', 270), slide: -380 }])
      expect(ledgeOf(w, 'n').solid).toBe(false)
      stepSnow(w, 1 / 60, rand)
      syncCards(w, [card('a', 20, 500, 'done', 270), card('n', 400, 400, 'idle', 270)])
      for (let i = 0; i < 600; i++) stepSnow(w, 1 / 60, rand)
      const l = ledgeOf(w, 'n')
      expect(l.solid).toBe(true)
      expect(l.row).toBe(400 / CELL)
      expect(holes(w, l)).toBe(0)
      expect(snowIn(w, 200, 100 / CELL, 340, 100 / CELL + 1)).toBe(0)
      expect(cellAt(w, 210, 100 / CELL)).toBe(EMPTY)
    })

    test('cards jumping places, 400 times over at 30 to 144 frames a second: no ledge is lost, no heap either', () => {
      const pick = lcg(11)
      const states: CardCol[] = ['done', 'idle', 'ext', 'me']
      let lostLedges = 0
      let lostHeaps = 0
      let hung = 0
      for (let trial = 0; trial < 400; trial++) {
        const rand = lcg(trial + 1)
        const w = createSnowWorld(0, 0, { rand, prefill: false })
        resizeGrid(w, 600, 1300)
        const fps = [30, 60, 120, 144][trial % 4] as number
        const n = 3 + ((pick() * 5) | 0)
        const ids = Array.from({ length: n }, (_, i) => `k${i}`)
        const height: Record<string, number> = {}
        const state: Record<string, CardCol> = {}
        for (const id of ids) {
          height[id] = 60 + ((pick() * 110) | 0)
          state[id] = states[(pick() * states.length) | 0] as CardCol
        }
        let order = ids.slice()
        let at = stack(order, height)
        const rects = (lift: (id: string) => number): CardRect[] =>
          order.map(id => ({ ...card(id, 20, at[id] as number, state[id], 270, height[id]), lift: lift(id) }))
        syncCards(
          w,
          rects(() => 0),
          { seed: true },
        )
        const before: Record<string, number> = {}
        for (const id of ids) before[id] = onLedge(w, ledgeOf(w, id))
        // One to three jumps, the later ones while the cards of the one before are still in flight.
        const jumps = 1 + ((pick() * 3) | 0)
        for (let j = 0; j < jumps; j++) {
          const who = order[(pick() * n) | 0] as string
          const to = (pick() * n) | 0
          order = order.filter(id => id !== who)
          order.splice(to, 0, who)
          at = stack(order, height)
          syncCards(
            w,
            rects(id => drawnAt(w, id) - (at[id] as number)),
          )
          const frames = j === jumps - 1 ? fps * 2 : 1 + ((pick() * fps * 0.3) | 0)
          for (let i = 0; i < frames; i++) stepSnow(w, 1 / fps, rand)
        }
        for (const id of ids) {
          const l = ledgeOf(w, id)
          if (!l.solid || l.box || holes(w, l) > 0 || l.row !== Math.floor((at[id] as number) / CELL)) lostLedges++
          const now = onLedge(w, l)
          if (now < (before[id] as number) * 0.85 || now > (before[id] as number) * 1.15 + 2) lostHeaps++
        }
        if (holes(w, w.floor as Ledge) > 0) lostLedges++
        if (w.riders.length || w.arriving.length) hung++
        for (let y = 0; y < w.rows; y++) {
          // No picture of a heap in flight is left on the grid: every cell is snow at rest, ledge or nothing.
          for (let x = 0; x < w.cols; x += 7) if (((w.kind[y * w.cols + x] as number) & 0x7f) === 10) hung++
        }
      }
      expect(lostLedges).toBe(0)
      expect(lostHeaps).toBe(0)
      expect(hung).toBe(0)
    })
  })

  test('a very long page gets a grid no larger than MAX_CELLS allows', () => {
    const w = createSnowWorld(0, 0, { prefill: false })
    resizeGrid(w, 1440, 40_000)
    expect(w.rows).toBeLessThanOrEqual(MAX_ROWS)
    expect(w.kind.length).toBeLessThanOrEqual(MAX_CELLS + w.cols * ROW_SLACK)
    // Its floor is out of reach: no floor heap half way down the page.
    expect(w.floor).toBeNull()
  })

  test('a layout change of many cards at once is a new layout: nothing pours', () => {
    const { w, rand } = grid(1500, 900)
    const at = (dx: number) =>
      Array.from({ length: 12 }, (_, i) =>
        card(`c${i}`, 20 + (i % 4) * 300 + dx, 100 + ((i / 4) | 0) * 200, 'done', 270),
      )
    syncCards(w, at(0), { seed: true })
    rest(w, rand)
    const heap = onLedge(w, ledgeOf(w, 'c5'))
    syncCards(w, at(40))
    expect(w.crumbling).toEqual([])
    expect(w.nextLen).toBe(0)
    const moved = onLedge(w, ledgeOf(w, 'c5'))
    expect(moved).toBeGreaterThan(heap * 0.7)
    expect(moved).toBeLessThan(heap * 1.3)
  })

  test('cards a pixel from where their heaps were put (a toolbar folding above, rounded) keep them: nothing is drawn anew (#1065)', () => {
    const { w, rand } = grid(700, 500)
    // Odd tops: one pixel down is the next row of the grid.
    const at = (dy: number) => [card('a', 100, 101 + dy), card('b', 400, 181 + dy, 'idle')]
    syncCards(w, at(0), { seed: true })
    rest(w, rand)
    drainDirty(w, () => {})
    const cells = w.kind.slice()
    const row = ledgeOf(w, 'a').row
    for (const dy of [1, 0, -1, 1, 0]) {
      syncCards(w, at(dy))
      expect(w.dirtyLen).toBe(0)
      expect(w.riders.length).toBe(0)
    }
    expect(w.kind).toEqual(cells)
    expect(ledgeOf(w, 'a').row).toBe(row)
    // Two pixels are a move: the heap goes with its card.
    syncCards(w, at(2))
    rest(w, rand)
    expect(ledgeOf(w, 'a').row).toBe(row + 1)
    expect(w.dirtyLen).toBeGreaterThan(0)
  })

  test('empty working cards demand no urgent tile paints when their column shifts (#1072)', () => {
    const { w } = grid(1500, 1300)
    const cards = (dy: number) =>
      Array.from({ length: MASS_LIMIT + 2 }, (_, i) =>
        card(`busy-${i}`, 20 + (i % 5) * 290, 160 + Math.floor(i / 5) * 300 + dy, 'work', 270),
      )
    syncCards(w, cards(0), { seed: true })
    drainDirty(w, () => {})
    syncCards(w, cards(100))
    expect(drainDirty(w, () => {}, 0)).toBe(0)
  })

  test('many cards pushed down at once do not ride: their heaps are put where the cards land (#1065)', () => {
    const { w, rand } = grid(1500, 1300)
    const n = MASS_LIMIT + 2
    const cards = (dy: number, lift: number): CardRect[] =>
      Array.from({ length: n }, (_, i) => ({
        ...card(`c${i}`, 20 + (i % 5) * 290, 100 + ((i / 5) | 0) * 300 + dy, 'done', 270),
        lift,
      }))
    syncCards(w, cards(0, 0), { seed: true })
    rest(w, rand)
    const before = Array.from({ length: n }, (_, i) => onLedge(w, ledgeOf(w, `c${i}`)))
    expect(Math.min(...before)).toBeGreaterThan(20)
    // A lane above grew by 60 px: every card is laid out 60 px lower and still drawn where it was.
    syncCards(w, cards(60, -60))
    expect(w.riders.length).toBe(0)
    for (let i = 0; i < n; i++) {
      const l = ledgeOf(w, `c${i}`)
      expect(l.solid).toBe(true)
      expect(l.row).toBe(Math.floor((100 + ((i / 5) | 0) * 300 + 60) / CELL))
      expect(onLedge(w, l)).toBe(before[i] as number)
    }
    // A few cards on their way still carry their heaps.
    const few = cards(60, 0).map((c, i) => (i < 2 ? { ...c, top: c.top + 40, lift: -40 } : c))
    syncCards(w, few)
    expect(w.riders.length).toBe(2)
    for (let i = 0; i < 120; i++) stepSnow(w, 1 / 60, rand)
    expect(w.riders.length).toBe(0)
    expect(onLedge(w, ledgeOf(w, 'c0'))).toBe(before[0] as number)
  })

  test('reduced motion: heaps are simply there, the same every time, and a moved card takes its heap at once', () => {
    const make = () => {
      const w = createSnowWorld(800, 600, { prefill: false })
      seedStaticSnow(w)
      resizeGrid(w, 800, 600)
      syncCards(w, [card('a', 100, 150), card('w', 420, 150, 'work')], { seed: true })
      return w
    }
    const w = make()
    expect(w.still).toBe(true)
    expect(w.flakes.length).toBeGreaterThan(0)
    expect(w.flakes.length).toBeLessThanOrEqual(32)
    const flakes = JSON.stringify(w.flakes)
    seedStaticSnow(w)
    expect(JSON.stringify(w.flakes)).toBe(flakes)
    const a = ledgeOf(w, 'a')
    const heap = onLedge(w, a)
    expect(heap).toBeGreaterThan(200)
    expect(onLedge(w, ledgeOf(w, 'w'))).toBe(0)
    expect(grainsBusy(w)).toBe(false)
    expect(heights(make(), ledgeOf(make(), 'a'))).toEqual(heights(w, a))

    // The card moved to another column and down: no pour, no ride, the heap is where the card is.
    syncCards(w, [{ ...card('a', 420, 300), lift: -150, slide: -320 }, card('w', 100, 150, 'work')])
    expect(grainsBusy(w)).toBe(false)
    expect(snowIn(w, a.x0, a.row - 14, a.x1, a.row)).toBe(0)
    const moved = ledgeOf(w, 'a')
    expect(moved.row).toBe(300 / CELL)
    expect(onLedge(w, moved)).toBeGreaterThan(heap * 0.7)
  })
})

describe('the look: paintTile (#1058)', () => {
  const side = TILE * SCALE
  const pixels = (out: Uint8ClampedArray) =>
    Array.from({ length: side * side }, (_, i) => ({
      r: out[i * 4] as number,
      g: out[i * 4 + 1] as number,
      b: out[i * 4 + 2] as number,
      a: out[i * 4 + 3] as number,
      y: (i / side) | 0,
    }))

  function heapTile(): { w: SnowWorld; tile: number; ledgeY: number } {
    const { w, rand } = grid(700, 500)
    // The ledge on the 7th row of its tile: heap above it and card under it in one tile.
    syncCards(w, [card('a', 100, (TILE * 6 + 7) * CELL)], { seed: true })
    rest(w, rand)
    const l = ledgeOf(w, 'a')
    const x = crest(l)
    return { w, tile: (l.row >> 4) * w.tilesX + (x >> 4), ledgeY: (l.row % TILE) * SCALE }
  }

  test('a heap is opaque white with texture, soft at its edge, in both themes', () => {
    const { w, tile, ledgeY } = heapTile()
    for (const dark of [true, false]) {
      const out = new Uint8ClampedArray(side * side * 4)
      paintTile(w, tile, out, dark)
      const px = pixels(out)
      const body = px.filter(p => p.a === 255 && p.y < ledgeY)
      expect(body.length).toBeGreaterThan(40)
      for (const p of body) {
        expect(p.r).toBeGreaterThan(190)
        expect(p.b).toBeGreaterThanOrEqual(p.r)
      }
      // Texture: not one flat white.
      expect(new Set(body.map(p => `${p.r},${p.g},${p.b}`)).size).toBeGreaterThan(8)
      // A soft edge, not a staircase of full pixels.
      expect(px.filter(p => p.a > 20 && p.a < 235).length).toBeGreaterThan(10)
    }
  })

  test('under a heap lies a soft shadow: dark on the dark theme, faint and cool on the light one', () => {
    const { w, tile, ledgeY } = heapTile()
    const shadow = (dark: boolean) => {
      const out = new Uint8ClampedArray(side * side * 4)
      paintTile(w, tile, out, dark)
      return pixels(out).filter(p => p.y >= ledgeY + SCALE && p.a > 0)
    }
    const dark = shadow(true)
    const light = shadow(false)
    expect(dark.length).toBeGreaterThan(10)
    expect(light.length).toBeGreaterThan(10)
    for (const p of dark) expect(p.r + p.g + p.b).toBeLessThan(160)
    for (const p of light) {
      expect(p.b).toBeGreaterThan(p.r + 20)
      expect(p.a).toBeLessThan(120)
    }
    // It ends a few pixels under the card's edge.
    expect(Math.max(...light.map(p => p.y))).toBeLessThanOrEqual(ledgeY + 4 * SCALE)
  })

  test('the layer drawn tile by tile as things change is the layer drawn from nothing', () => {
    const size = TILE * SCALE * TILE * SCALE * 4
    const out = new Uint8ClampedArray(size)
    const blank = new Uint8ClampedArray(size)
    for (const dark of [true, false]) {
      const { w, rand } = grid(900, 700)
      const drawn = new Map<number, Uint8ClampedArray>()
      const draw = (): void => {
        if (w.wiped) {
          drawn.clear()
          w.wiped = false
        }
        drainDirty(w, t => {
          paintTile(w, t, out, dark)
          drawn.set(t, out.slice())
        })
      }
      /** Tiles on the layer that differ, in what can be seen, from what a paint of every tile gives now. */
      const stale = (): number => {
        let n = 0
        for (let t = 0; t < w.tilesX * w.tilesY; t++) {
          paintTile(w, t, out, dark)
          const have = drawn.get(t) ?? blank
          for (let i = 0; i < size; i += 4) {
            const alpha = out[i + 3] as number
            // A pixel with no alpha has no colour to compare.
            const same =
              have[i + 3] === alpha &&
              (alpha === 0 || (have[i] === out[i] && have[i + 1] === out[i + 1] && have[i + 2] === out[i + 2]))
            if (!same) {
              n++
              break
            }
          }
        }
        return n
      }
      const run = (frames: number): void => {
        for (let i = 0; i < frames; i++) {
          stepSnow(w, 1 / 60, rand)
          draw()
        }
      }
      const a = card('a', 60, 120, 'done', 270)
      const b = card('b', 60, 330, 'idle', 270)
      const c = card('c', 400, 200, 'done', 270)
      syncCards(w, [a, b, c], { seed: true })
      draw()
      expect(stale()).toBe(0)

      // A card leaves its column: its heap pours over the one below and on to the floor.
      syncCards(w, [{ ...a, left: 560 }, b, c])
      run(30)
      expect(stale()).toBe(0)
      run(600)
      expect(w.nextLen).toBe(0)
      expect(stale()).toBe(0)

      // The pointer ploughs a heap off its card, a card starts work and its heap melts.
      const lc = ledgeOf(w, 'c')
      for (let px = 410; px < 700; px += 3) {
        brushSnow(w, px, lc.row * CELL - 4, 9, 1)
        run(1)
      }
      syncCards(w, [{ ...a, left: 560 }, { ...b, col: 'work' }, c])
      run(240)
      expect(stale()).toBe(0)

      // A card is pushed down its column and its heap rides with it.
      syncCards(w, [
        { ...a, left: 560 },
        { ...b, col: 'work' },
        { ...c, top: 320, lift: -120 },
      ])
      run(8)
      expect(stale()).toBe(0)
      run(200)
      expect(stale()).toBe(0)

      // And from nothing (another theme, a new canvas): only the tiles asked for, the same picture.
      drawn.clear()
      markAllDirty(w)
      draw()
      expect(stale()).toBe(0)
    }
  })

  test('a tile with no snow near it is transparent, and a grain in the air is a faint mote', () => {
    const { w } = heapTile()
    const out = new Uint8ClampedArray(side * side * 4).fill(9)
    expect(paintTile(w, 0, out, true)).toBe(false)
    expect(out.every(v => v === 0)).toBe(true)
    expect(placeGrain(w, 8, 8)).toBe(true)
    expect(paintTile(w, 0, out, true)).toBe(true)
    const px = pixels(out).filter(p => p.a > 0)
    expect(px.length).toBeGreaterThan(4)
    expect(Math.max(...px.map(p => p.a))).toBeLessThan(200)
  })

  test('paintTile returns true when a tile contains a heap (#1072)', () => {
    const { w, tile } = heapTile()
    const out = new Uint8ClampedArray(side * side * 4)
    expect(paintTile(w, tile, out, false)).toBe(true)
  })

  test('a grain in the air is a small round mote, bigger or smaller by its shade, not its cell spread into a square (#1069)', () => {
    const mote = (shade: number) => {
      const { w } = heapTile()
      expect(placeGrain(w, 8, 8, shade)).toBe(true)
      const out = new Uint8ClampedArray(side * side * 4)
      paintTile(w, 0, out, true)
      const px = pixels(out)
      const box = { x0: side, x1: -1, y0: side, y1: -1 }
      let top = 0
      px.forEach((p, i) => {
        if (p.a === 0) return
        box.x0 = Math.min(box.x0, i % side)
        box.x1 = Math.max(box.x1, i % side)
        box.y0 = Math.min(box.y0, (i / side) | 0)
        box.y1 = Math.max(box.y1, (i / side) | 0)
        top = Math.max(top, p.a)
      })
      const at = (x: number, y: number) => px[y * side + x]?.a ?? 0
      const corners = Math.max(at(box.x0, box.y0), at(box.x1, box.y0), at(box.x0, box.y1), at(box.x1, box.y1))
      return { across: box.x1 - box.x0 + 1, down: box.y1 - box.y0 + 1, top, corners }
    }
    const small = mote(0)
    const big = mote(255)
    for (const m of [small, mote(128), big]) {
      expect(m.across).toBeLessThanOrEqual(5)
      expect(m.down).toBeLessThanOrEqual(5)
    }
    expect(big.across).toBeGreaterThan(small.across)
    // Round, where it is big enough to tell: next to nothing in the corners of the square around it.
    expect(big.corners).toBeLessThan(big.top / 4)
  })
})

describe('frost by state and the layers (#1053, #1058, #1067)', () => {
  test('frostTransitionFrom tracks column changes and clears initial or unchanged states', () => {
    expect(frostTransitionFrom(undefined, 'ext')).toBeUndefined()
    expect(frostTransitionFrom('ext', 'ext')).toBeUndefined()
    expect(frostTransitionFrom('ext', 'work')).toBe('ext')
    expect(frostTransitionFrom('work', 'idle')).toBe('work')
    expect(frostTransitionFrom('me', 'idle')).toBe('me')
  })

  test('the stylesheet: frost stays behind card content, the heap layer takes no room and no clicks', () => {
    const css = readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8')
    expect(css).toContain('z-index: -1;')
    expect(css).not.toContain('.card > :not(')
    expect(css).toContain('.snow-from-ext')
    expect(css).toContain('@keyframes snow-melt-ext')
    expect(css).toContain('@keyframes snow-freeze-ext')
    const rule = (selector: string): string => {
      const at = css.indexOf(`\n${selector} {`)
      if (at < 0) throw new Error(`no rule ${selector}`)
      return css.slice(at, css.indexOf('}', at))
    }
    // A zero-height anchor at the top of the page: no card moves when snow is switched on.
    expect(rule('.snow-layer')).toContain('height: 0;')
    expect(rule('.snow-layer')).toContain('pointer-events: none;')
    // The heaps are laid out in the page and scroll with it; only the flakes are fixed to the window.
    expect(rule('.snow-heaps')).toContain('position: absolute;')
    expect(rule('.snow-heaps')).toContain('overflow: hidden;')
    expect(rule('.snow-canvas')).toContain('position: fixed;')
    expect(rule('.snow-heaps')).not.toContain('fixed')
    expect(rule(':root[data-snow-rest] .snow-frog-stage')).toContain('visibility: hidden;')
    expect(rule(':root[data-snow-rest] .snow-frog-stage')).toContain('pointer-events: none;')
    expect(rule(':root[data-snow-rest] .snow-frog')).toContain('pointer-events: none;')
  })

  test('the stylesheet: a card pays for no filter, no mask and no picture of its own (#1067)', () => {
    const css = readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    )
    for (const costly of ['mask', 'filter', 'feTurbulence', 'blur']) expect(css).not.toContain(costly)
    // A picture that reaches a card through a variable is painted again each time the card's style
    // is worked out, every frame of a move: SnowCanvas writes the pictures into the rules itself.
    expect(css).not.toContain('url(')
    expect(css).not.toContain('background-image')
    // Each state names its frost once, in the rule that lays its pictures.
    const rule = (kind: string): string => {
      const at = css.indexOf(`--snow-frost: ${kind};`)
      if (at < 0) throw new Error(`no frost rule ${kind}`)
      return css.slice(css.lastIndexOf('}', at), css.indexOf('}', at))
    }
    for (const kind of FROST_KINDS) expect(css.split(`--snow-frost: ${kind};`)).toHaveLength(2)
    // Laid at the size they are drawn for, so a card copies them pixel for pixel.
    const share = (kind: 'idle' | 'idle-compact'): string =>
      `${Math.round((FROST_SHAPES[kind].cornerW / FROST_SHAPES[kind].w) * 1000) / 10}% auto`
    const { me, ext } = FROST_SHAPES
    expect(rule('me')).toContain(`background-size: ${me.cornerW}px ${me.cornerH}px;`)
    expect(rule('ext')).toContain(
      `background-size: auto ${ext.cornerH}px, auto ${ext.cornerH}px, ${ext.cornerW}px auto, ${ext.cornerW}px auto;`,
    )
    expect(rule('ext')).toContain('background-repeat: repeat-x, repeat-x, repeat-y, repeat-y;')
    const idle = FROST_SHAPES.idle
    expect(rule('idle')).toContain(
      `background-size: 100% ${idle.cornerH}px, 100% ${idle.cornerH}px, ${share('idle')}, ${share('idle')};`,
    )
    expect(rule('idle')).toContain('background-repeat: no-repeat, no-repeat, repeat-y, repeat-y;')
    const compact = FROST_SHAPES['idle-compact']
    expect(rule('idle-compact')).toContain(
      `background-size: 100% ${compact.cornerH}px, 100% ${compact.cornerH}px, ${share('idle-compact')}, ${share('idle-compact')};`,
    )
    const selectorRule = (selector: string): string => {
      const at = css.indexOf(`\n${selector} {`)
      if (at < 0) throw new Error(`no selector ${selector}`)
      return css.slice(at, css.indexOf('}', at))
    }
    // Settled work/done cards must neither inherit border-radius nor create a ::before pseudo-element (#1072).
    const beforeBase = selectorRule(':root[data-snow="1"] .card::before')
    expect(beforeBase).not.toContain('border-radius: inherit')
    expect(beforeBase).toContain('border-radius: var(--r-md, var(--radius));')
    expect(beforeBase).not.toContain('content:')
    // The Terminal style's corner is in its own sheet, the only one that reads data-look (look-style.test.ts).
    expect(readFileSync(join(import.meta.dir, '../../web/styles/look-terminal.css'), 'utf8')).toContain(
      '\n:root[data-look="terminal"][data-snow="1"] .card::before { border-radius: var(--radius); }\n',
    )
    for (const kind of ['me', 'ext', 'idle']) expect(rule(kind)).toContain('content: ""')
    // The melt and the freeze still fade the whole frost.
    for (const kind of ['me', 'ext', 'idle']) {
      expect(css).toContain(`@keyframes snow-melt-${kind}`)
      expect(css).toContain(`@keyframes snow-freeze-${kind}`)
    }
  })

  test('frostPictures: four corners for a frost of fans, top, bottom and two sides for a frost of bands (#1067)', () => {
    const size = (kind: (typeof FROST_KINDS)[number], density = 1, cardWidth = 0): string[] =>
      frostPictures(kind, 'light', density, cardWidth).map(p => `${p.width}x${p.height}`)
    // Corners and edge tiles keep their px whatever the card, and have a pixel for each on a denser screen.
    expect(size('me')).toEqual(['46x26', '46x26', '46x26', '46x26'])
    expect(size('me', 1.5, 354)).toEqual(['69x39', '69x39', '69x39', '69x39'])
    expect(size('ext', 1, 354)).toEqual(['320x11', '320x11', '12x128', '12x128'])
    expect(size('ext', 2, 708)).toEqual(['640x22', '640x22', '24x256', '24x256'])
    // The idle frost spans the card: all of its width on top and at the bottom, a share of it at the sides.
    expect(size('idle', 1, 354)).toEqual(['354x24', '354x24', '92x142', '92x142'])
    expect(size('idle', 2, 354)).toEqual(['708x48', '708x48', '184x283', '184x283'])
    expect(size('idle-compact', 1, 354)).toEqual(['354x11', '354x11', '64x142', '64x142'])
    // A card as wide as a narrow window: more frost at its sides, as there was, and no more over its text.
    expect(size('idle', 1, 900)).toEqual(['900x24', '900x24', '234x360', '234x360'])
    expect(size('idle-compact', 1, 900).slice(0, 2)).toEqual(['900x11', '900x11'])
    // No card measured yet: as for one 320 px wide.
    expect(size('idle').slice(0, 2)).toEqual(['320x24', '320x24'])
    // What the stylesheet lays them at.
    expect(FROST_SHAPES.idle.cornerW / FROST_SHAPES.idle.w).toBeCloseTo(0.26, 10)
    expect(FROST_SHAPES['idle-compact'].cornerW / FROST_SHAPES['idle-compact'].w).toBeCloseTo(0.18, 10)
  })

  test('frostPictures: the crystals of the theme, cut by the bands of the state, in a document a browser can read (#1067)', () => {
    const [top, , left] = frostPictures('idle', 'light', 1, 354)
    if (!top || !left) throw new Error('pictures')
    expect(top.svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg" width="354" height="24" viewBox="0 0 320 ')
    expect(top.svg).toContain('feTurbulence')
    expect(top.svg).toContain('#5a88c4')
    expect(top.svg).not.toContain('#e8f2ff')
    expect(frostPictures('idle', 'dark', 1, 354)[0]?.svg).toContain('#e8f2ff')
    // The top holds the band along it and the fans, and leaves the side bands to the side pictures.
    expect(top.svg).toContain('id="ends"')
    expect(top.svg).toContain('id="fan"')
    expect(top.svg).toContain('mask="url(#open)"')
    expect(top.svg).not.toContain('id="sides"')
    expect(left.svg).toContain('id="sides"')
    expect(left.svg).not.toContain('id="ends"')
    expect(left.svg).not.toContain('id="fan"')
    expect(left.svg).not.toContain('url(#open)')
    // The light inside the edge is the idle frost's alone.
    expect(top.svg).toContain('id="glow"')
    expect(left.svg).toContain('id="glow"')
    const [rime] = frostPictures('ext', 'light', 2)
    const [feather] = frostPictures('me', 'dark')
    if (!rime || !feather) throw new Error('pictures')
    expect(rime.svg).not.toContain('id="glow"')
    // A tile that repeats along the card: nothing is cut out of it for the sides.
    expect(rime.svg).not.toContain('url(#open)')
    expect(feather.svg).toContain('id="fan"')
    expect(feather.svg).not.toContain('id="ends"')
    // Every picture is a document that parses, and what it points at is in it.
    for (const kind of FROST_KINDS) {
      for (const theme of ['light', 'dark'] as const) {
        for (const { svg } of frostPictures(kind, theme, 2, 417)) {
          const doc = new JSDOM(svg, { contentType: 'image/svg+xml' }).window.document
          expect(doc.documentElement.localName).toBe('svg')
          const ids = [...doc.querySelectorAll('[id]')].map(el => el.id)
          expect(new Set(ids).size).toBe(ids.length)
          const pointed = [...svg.matchAll(/url\(#([\w-]+)\)/g)].map(m => m[1] ?? '')
          expect(pointed.length).toBeGreaterThan(2)
          for (const id of pointed) expect(ids).toContain(id)
        }
      }
    }
  })
})

describe('floor snowdrifts and snowblower clear (#1088)', () => {
  test('a real snow depth seeds the floor, survives a dry spell and respects clearing (#1260)', () => {
    const w = createSnowWorld(700, 500, { prefill: false })
    resizeGrid(w, 700, 500)
    syncCards(w, [card('a', 35, 120)], { seed: true })
    const before = onLedge(w, ledgeOf(w, 'a'))
    const rand = lcg(42)
    setSnowWeather(w, false, 2)
    const thin = floorSnowCount(w)
    expect(thin).toBeGreaterThan(0)
    setSnowWeather(w, false, 16)
    const deep = floorSnowCount(w)
    expect(deep).toBeGreaterThan(thin)
    expect(onLedge(w, ledgeOf(w, 'a'))).toBe(before)
    for (let i = 0; i < 600; i++) stepSnow(w, 1 / 30, rand)
    expect(w.flakes).toHaveLength(0)
    expect(floorSnowCount(w)).toBe(deep)
    clearFloorRange(w, 0, w.width)
    finishFloorClear(w)
    setSnowWeather(w, false, 16)
    for (let i = 0; i < 600; i++) stepSnow(w, 1 / 30, rand)
    expect(floorSnowCount(w)).toBe(0)
    setSnowWeather(w, true, 16)
    for (let i = 0; i < 180; i++) stepSnow(w, 1 / 30, rand)
    expect(w.flakes.length).toBeGreaterThan(0)
    expect(floorSnowCount(w)).toBeGreaterThan(0)
    const fallen = floorSnowCount(w)
    setSnowWeather(w, false, 16)
    expect(floorSnowCount(w)).toBe(fallen)
    expect(w.flakes).toHaveLength(0)
    setSnowWeather(w, false, 0)
    expect(floorSnowCount(w)).toBe(0)
    setSnowWeather(w, false, 1000)
    expect(floorMaxHeight(w)).toBeLessThanOrEqual(FLOOR_CAP_MAX)
  })

  test('floorCapPeak grows from HEAP_CAP.floor to FLOOR_CAP_MAX over FLOOR_GROW_SEC', () => {
    expect(floorCapPeak(0)).toBe(HEAP_CAP.floor)
    expect(floorCapPeak(-10)).toBe(HEAP_CAP.floor)
    const mid = floorCapPeak(FLOOR_GROW_SEC / 2)
    expect(mid).toBeGreaterThan(HEAP_CAP.floor + 8)
    expect(mid).toBeLessThan(FLOOR_CAP_MAX)
    expect(floorCapPeak(FLOOR_GROW_SEC)).toBe(FLOOR_CAP_MAX)
    expect(floorCapPeak(FLOOR_GROW_SEC * 2)).toBe(FLOOR_CAP_MAX)
  })

  test('floor snow piles up over time into uneven dunes without melting back, while card ledges stay unchanged', () => {
    const rand = lcg(42)
    const w = createSnowWorld(1200, 700, { rand, prefill: true })
    resizeGrid(w, 1200, 700)
    syncCards(w, [card('d', 40, 140, 'done', 270), card('i', 350, 140, 'idle', 270)], { seed: true })
    const floor = w.floor
    if (!floor) throw new Error('no floor')

    const dCapBefore = Array.from(ledgeOf(w, 'd').cap)
    const iCapBefore = Array.from(ledgeOf(w, 'i').cap)
    const startFloor = floorSnowCount(w)

    // Step 1 minute, then 8 minutes at 30 Hz (dt = 1/30)
    for (let i = 0; i < 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    const after1m = floorSnowCount(w)
    expect(after1m).toBeGreaterThan(startFloor * 1.4)
    expect(w.floorPeak).toBeGreaterThan(HEAP_CAP.floor)
    expect(w.fadingLen).toBe(0)

    for (let i = 0; i < 7 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    const after8m = floorSnowCount(w)
    expect(after8m).toBeGreaterThan(after1m * 1.5)
    expect(w.floorPeak).toBe(FLOOR_CAP_MAX)

    // Uneven dunes tens of px high (>= 44 px = 22 cells peak, valleys clearly lower, smooth slopes).
    const h = heights(w, floor)
    const peak = Math.max(...h)
    const valley = Math.min(...h)
    expect(peak * CELL).toBeGreaterThanOrEqual(44)
    expect(valley).toBeLessThanOrEqual(peak * 0.5)
    for (let i = 1; i < floor.cap.length; i++) {
      expect(Math.abs((floor.cap[i] as number) - (floor.cap[i - 1] as number))).toBeLessThanOrEqual(1)
    }

    // Card ledges keep their caps and heights as on main.
    expect(Array.from(ledgeOf(w, 'd').cap)).toEqual(dCapBefore)
    expect(Array.from(ledgeOf(w, 'i').cap)).toEqual(iCapBefore)
    expect(Math.max(...heights(w, ledgeOf(w, 'd')))).toBeLessThanOrEqual(HEAP_CAP.done + 2)
    expect(hanging(w, rand)).toBe(0)
  })

  test('clearFloorRange clears floor drifts, emits bounded chute spray, preserves cards, and paints cleanly', () => {
    const rand = lcg(99)
    const w = createSnowWorld(900, 500, { rand, prefill: false })
    resizeGrid(w, 900, 500)
    syncCards(w, [card('c', 120, 120, 'done', 260)], { seed: true })
    // Grow and fill floor drifts.
    for (let i = 0; i < 6 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    rest(w, rand)
    drainDirty(w, () => {})

    const cBefore = onLedge(w, ledgeOf(w, 'c'))
    const floorBefore = floorSnowCount(w)
    expect(floorBefore).toBeGreaterThan(3000)

    // Sweep across the floor in steps from right to left, emitting spray.
    const size = TILE * SCALE * TILE * SCALE * 4
    const out = new Uint8ClampedArray(size)
    const blank = new Uint8ClampedArray(size)
    const drawn = new Map<number, Uint8ClampedArray>()
    markAllDirty(w)
    drainDirty(w, t => {
      paintTile(w, t, out, true)
      drawn.set(t, out.slice())
    })

    let totalRemoved = 0
    for (let px = 900; px > 0; px -= 24) {
      totalRemoved += clearFloorRange(w, px, px - 24, { chutePx: px - 8, chuteYPx: 460, rand })
      expect(w.sprayCount).toBeLessThanOrEqual(SPRAY_CAP)
      stepSnow(w, 1 / 60, rand)
      drainDirty(w, t => {
        paintTile(w, t, out, true)
        drawn.set(t, out.slice())
      })
    }
    expect(totalRemoved).toBeGreaterThan(floorBefore * 0.9)
    expect(w.sprayCount).toBeGreaterThan(0)
    expect(onLedge(w, ledgeOf(w, 'c'))).toBeGreaterThanOrEqual(cBefore - 5)
    expect(onLedge(w, ledgeOf(w, 'c'))).toBeLessThanOrEqual(cBefore + 5)

    finishFloorClear(w)
    expect(w.floorAge).toBe(0)
    expect(w.floorPeak).toBe(HEAP_CAP.floor)

    // Let spray particles finish their flight and remaining grains settle.
    for (let i = 0; i < 120; i++) {
      stepSnow(w, 1 / 60, rand)
      drainDirty(w, t => {
        paintTile(w, t, out, true)
        drawn.set(t, out.slice())
      })
    }
    expect(w.sprayCount).toBe(0)
    expect(floorSnowCount(w)).toBeLessThan(200)

    // Incremental tile redraw matches painting the whole grid from scratch.
    for (let t = 0; t < w.tilesX * w.tilesY; t++) {
      paintTile(w, t, out, true)
      const have = drawn.get(t) ?? blank
      for (let i = 0; i < size; i += 4) {
        const a = out[i + 3] as number
        expect(have[i + 3]).toBe(a)
        if (a > 0) {
          expect(have[i]).toBe(out[i])
          expect(have[i + 1]).toBe(out[i + 1])
          expect(have[i + 2]).toBe(out[i + 2])
        }
      }
    }
  })

  test('fadeClearFloor fades floor snow for reduced motion without touching card snow', () => {
    const rand = lcg(17)
    const w = createSnowWorld(800, 500, { rand, prefill: false })
    resizeGrid(w, 800, 500)
    syncCards(w, [card('c', 120, 120, 'done', 260)], { seed: true })
    for (let i = 0; i < 4 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    rest(w, rand)

    const cBefore = onLedge(w, ledgeOf(w, 'c'))
    const floorBefore = floorSnowCount(w)
    expect(floorBefore).toBeGreaterThan(1500)

    const started = fadeClearFloor(w)
    expect(started).toBe(floorBefore)
    expect(w.floorAge).toBe(0)
    expect(w.floorPeak).toBe(HEAP_CAP.floor)

    let steps = 0
    while (stepFloorFade(w) && steps < 20) steps++
    expect(steps).toBeGreaterThan(0)
    expect(steps).toBeLessThan(12)
    expect(floorSnowCount(w)).toBe(0)
    expect(onLedge(w, ledgeOf(w, 'c'))).toBe(cBefore)
  })

  test('big boards (121 cards on 1920x1080, 40 cards on 2560x1440): floor grows without melting back and card snow matches main on relayout and resize (#1088)', () => {
    const makeCards = (count: number, boardW: number, dy = 0): CardRect[] => {
      const cols = 5
      const gap = 12
      const gutter = 28
      const colW = Math.floor((boardW - gutter * 2 - gap * (cols - 1)) / cols)
      const states: CardCol[] = ['done', 'idle', 'ext', 'me', 'done']
      return Array.from({ length: count }, (_, i) => {
        const c = i % cols
        const r = Math.floor(i / cols)
        return card(`b${i}`, gutter + c * (colW + gap), 110 + r * 150 + dy, states[c] ?? 'done', colW, 120)
      })
    }

    for (const cfg of [
      { w: 1920, h: 1080, cards: 121, scrollBottom: false },
      { w: 1920, h: 1080, cards: 121, scrollBottom: true },
      { w: 2560, h: 1440, cards: 40, scrollBottom: false },
    ]) {
      const rand = lcg(31)
      const rects = makeCards(cfg.cards, cfg.w)
      const maxCardBottom = Math.max(...rects.map(r => r.top + (r.height ?? 120)))
      const layerH = Math.max(cfg.h, maxCardBottom + 160)
      const world = createSnowWorld(cfg.w, cfg.h, { rand, prefill: true })
      resizeGrid(world, cfg.w, layerH)
      syncCards(world, rects, { seed: true })
      if (cfg.scrollBottom) world.viewY = Math.max(0, layerH - cfg.h)

      let prevFloor = floorSnowCount(world)
      let maxDrop = 0
      for (let m = 0; m < 10; m++) {
        for (let i = 0; i < 60 * 30; i++) stepSnow(world, 1 / 30, rand)
        const nowFloor = floorSnowCount(world)
        if (m < 8) maxDrop = Math.max(maxDrop, prevFloor - nowFloor)
        prevFloor = nowFloor
      }
      // Floor never melts back while growing over the first 8 minutes, and grows tens of px high.
      expect(maxDrop).toBeLessThanOrEqual(5)
      const floor = world.floor
      if (!floor) throw new Error('no floor')
      expect(Math.max(...heights(world, floor)) * CELL).toBeGreaterThanOrEqual(44)

      const totalCardSnow = () => {
        let sum = 0
        for (const l of world.ledges.values()) sum += onLedge(world, l)
        return sum
      }
      const beforeShift = totalCardSnow()
      // Mass relayout (all cards shifted 6 px): cards keep >= 95% of their snow, not scaled down by floor.
      syncCards(world, makeCards(cfg.cards, cfg.w, 6))
      expect(totalCardSnow()).toBeGreaterThanOrEqual(beforeShift * 0.95)

      // Width reset (-400 px, like docking a panel): card snow matches a fresh main-sized board (no floor starvation).
      const narrowW = cfg.w - 400
      const beforeReset = totalCardSnow()
      resizeGrid(world, narrowW, layerH)
      syncCards(world, makeCards(cfg.cards, narrowW, 6))
      const afterReset = totalCardSnow()
      expect(afterReset).toBeGreaterThanOrEqual(beforeReset * 0.55)

      // Compare against a control world whose floor stayed at baseline HEAP_CAP.floor (like main):
      const ref = createSnowWorld(cfg.w, cfg.h, { rand: lcg(31), prefill: true })
      resizeGrid(ref, cfg.w, layerH)
      syncCards(ref, rects, { seed: true })
      resizeGrid(ref, narrowW, layerH)
      syncCards(ref, makeCards(cfg.cards, narrowW, 6))
      let refCards = 0
      for (const l of ref.ledges.values()) refCards += onLedge(ref, l)
      expect(afterReset).toBeGreaterThanOrEqual(refCards * 0.92)
    }
  })

  test('running floorGrains matches floorSnowCount every tick across growth, near-floor card moves, resize, brush, and clear (#1090)', () => {
    const rand = lcg(1090)
    const w = createSnowWorld(1440, 900, { rand, prefill: true })
    const layerH = 1600
    resizeGrid(w, 1440, layerH)

    const makeBoard = (nearFloorCol: CardCol, nearFloorLeft: number, rideLift = 0): CardRect[] => {
      const rects: CardRect[] = []
      const cols = 5
      const colW = 260
      const states: CardCol[] = ['done', 'idle', 'ext', 'me', 'done']
      // Dense board so total grains cross settle()'s floor-recount threshold (> Math.min(MAX_GRAINS, FLOOR_EXTRA_GRAINS) * 0.85 = 34,000).
      for (let i = 0; i < 55; i++) {
        const c = i % cols
        const r = Math.floor(i / cols)
        rects.push(card(`c${i}`, 20 + c * 280, 70 + r * 110, states[c] ?? 'done', colW, 96))
      }
      // Cards near the floor (inside [floorTop, floorRow)) to exercise syncFloorCols on stamp/lift/crumble/restamp.
      rects.push(card('nearA', nearFloorLeft, layerH - 72, nearFloorCol, 220, 50))
      rects.push({ ...card('nearRide', 600, layerH - 80, 'idle', 220, 50), lift: rideLift })
      return rects
    }

    syncCards(w, makeBoard('done', 40), { seed: true })
    expect(w.floorGrains).toBe(floorSnowCount(w))

    const assertEveryTick = (steps: number, dt = 1 / 30) => {
      for (let i = 0; i < steps; i++) {
        stepSnow(w, dt, rand)
        expect(w.floorGrains).toBe(floorSnowCount(w))
      }
    }

    const recountThreshold = Math.min(MAX_GRAINS, FLOOR_EXTRA_GRAINS) * 0.85
    // Grow floor drifts past recountThreshold (34,000 grains); check every tick at start and above threshold.
    for (let i = 0; i < 16_000; i++) {
      stepSnow(w, 1 / 30, rand)
      if (i < 650 || i % 20 === 0 || w.grains > recountThreshold - 200) {
        expect(w.floorGrains).toBe(floorSnowCount(w))
      }
    }
    expect(w.grains).toBeGreaterThan(recountThreshold)
    expect(w.floorGrains).toBeGreaterThan(10_000)

    // Near-floor card leaves its column (crumbles inside floor zone), another arrives, another rides vertically.
    syncCards(w, makeBoard('work', 320, -48))
    expect(w.floorGrains).toBe(floorSnowCount(w))
    assertEveryTick(180, 1 / 60)

    // Brush snow across the floor and near-floor zone.
    const floorY = (w.floor?.row ?? 0) * CELL - 6
    for (let px = 100; px < 900; px += 12) {
      brushSnow(w, px, floorY, 9, 1)
      expect(w.floorGrains).toBe(floorSnowCount(w))
    }
    assertEveryTick(120, 1 / 60)

    // Height changes: small shrink, grow past capRows, shrink back past capRows.
    resizeGrid(w, 1440, layerH - 20)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    resizeGrid(w, 1440, layerH + 1200)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    resizeGrid(w, 1440, layerH)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    assertEveryTick(60, 1 / 60)

    // Multi-pass snowblower clear sweep (fractional + full) + finish + settle.
    for (let px = 0; px < 1440; px += 40) {
      clearFloorRange(w, px, px + 40, { chutePx: px + 12, chuteYPx: layerH - 40, sprayDir: -1, fraction: 0.5, rand })
      expect(w.floorGrains).toBe(floorSnowCount(w))
      stepSnow(w, 1 / 60, rand)
      expect(w.floorGrains).toBe(floorSnowCount(w))
    }
    for (let px = 1440; px > 0; px -= 40) {
      clearFloorRange(w, px, px - 40, { chutePx: px - 12, chuteYPx: layerH - 40, sprayDir: 1, fraction: 1, rand })
      expect(w.floorGrains).toBe(floorSnowCount(w))
      stepSnow(w, 1 / 60, rand)
      expect(w.floorGrains).toBe(floorSnowCount(w))
    }
    finishFloorClear(w)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    assertEveryTick(120, 1 / 60)

    // Reduced-motion fade clear.
    for (let i = 0; i < 600; i++) stepSnow(w, 1 / 30, rand)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    fadeClearFloor(w)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    while (stepFloorFade(w)) expect(w.floorGrains).toBe(floorSnowCount(w))
    expect(w.floorGrains).toBe(0)
    expect(floorSnowCount(w)).toBe(0)

    // Width reset + re-sync.
    resizeGrid(w, 1100, layerH)
    expect(w.floorGrains).toBe(floorSnowCount(w))
    syncCards(w, makeBoard('done', 40).slice(0, 20), { seed: true })
    expect(w.floorGrains).toBe(floorSnowCount(w))

    // Page taller than MAX_CELLS (floor === null).
    resizeGrid(w, 1440, 40_000)
    expect(w.floor).toBeNull()
    expect(w.floorGrains).toBe(0)
    expect(floorSnowCount(w)).toBe(0)
  })
})

describe('multi-pass clear, taller drifts, card clearance, and easter eggs (#1092)', () => {
  test('FLOOR_CAP_MAX is 64 cells (128 px) and unobstructed floor drifts grow to >= 96 px', () => {
    expect(FLOOR_CAP_MAX).toBe(64)
    const rand = lcg(42)
    const w = createSnowWorld(1200, 700, { rand, prefill: true })
    resizeGrid(w, 1200, 700)
    syncCards(w, [card('d', 40, 140, 'done', 270), card('i', 350, 140, 'idle', 270)], { seed: true })
    const floor = w.floor
    if (!floor) throw new Error('no floor')

    for (let i = 0; i < 9 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    const peak = Math.max(...heights(w, floor))
    expect(w.floorPeak).toBe(FLOOR_CAP_MAX)
    expect(peak * CELL).toBeGreaterThanOrEqual(96)
    expect(floorMaxHeight(w)).toBe(peak)
  })

  test('taller floor drifts respect FLOOR_CARD_GAP under low cards while staying tall beside them', () => {
    const rand = lcg(77)
    const w = createSnowWorld(1000, 600, { rand, prefill: true })
    resizeGrid(w, 1000, 600)
    // Card bottom is at y = 530 (70 px above floor at y = 598), leaving ~28 cells after FLOOR_CARD_GAP.
    const lowCard = card('low', 40, 410, 'done', 260, 120)
    syncCards(w, [lowCard], { seed: true })
    const floor = w.floor
    if (!floor) throw new Error('no floor')

    for (let i = 0; i < 9 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    const h = heights(w, floor)
    const cardEndRow = Math.ceil((410 + 120) / CELL)
    const maxAllowed = floor.row - cardEndRow - FLOOR_CARD_GAP
    for (let x = Math.floor(40 / CELL); x < Math.ceil((40 + 260) / CELL); x++) {
      expect(h[x] as number).toBeLessThanOrEqual(maxAllowed)
    }
    const openHeights = h.slice(Math.ceil((40 + 260 + 40) / CELL))
    expect(Math.max(...openHeights) * CELL).toBeGreaterThanOrEqual(96)
    for (let i = 1; i < floor.cap.length; i++) {
      expect(Math.abs((floor.cap[i] as number) - (floor.cap[i - 1] as number))).toBeLessThanOrEqual(1)
    }
  })

  test('planClearPasses chooses 2, 3, or 4 passes by drift depth', () => {
    expect(planClearPasses(0)).toBe(2)
    expect(planClearPasses(14)).toBe(2)
    expect(planClearPasses(15)).toBe(3)
    expect(planClearPasses(34)).toBe(3)
    expect(planClearPasses(35)).toBe(4)
    expect(planClearPasses(64)).toBe(4)
  })

  test('multi-pass fractional clearFloorRange shaves strips without double-shaving, flips sprayDir, and paints cleanly', () => {
    const rand = lcg(123)
    const w = createSnowWorld(800, 500, { rand, prefill: false })
    resizeGrid(w, 800, 500)
    syncCards(w, [card('c', 100, 100, 'done', 240)], { seed: true })
    for (let i = 0; i < 8 * 60 * 30; i++) stepSnow(w, 1 / 30, rand)
    rest(w, rand)
    drainDirty(w, () => {})

    const cBefore = onLedge(w, ledgeOf(w, 'c'))
    const floorBefore = floorSnowCount(w)
    expect(floorBefore).toBeGreaterThan(5000)

    const size = TILE * SCALE * TILE * SCALE * 4
    const out = new Uint8ClampedArray(size)
    const blank = new Uint8ClampedArray(size)
    const drawn = new Map<number, Uint8ClampedArray>()
    markAllDirty(w)
    drainDirty(w, t => {
      paintTile(w, t, out, true)
      drawn.set(t, out.slice())
    })

    // Prevent dustFloor/flakes from adding grains while checking exact fractional removal across 4 passes.
    w.floorClearing = true
    w.flakes.length = 0
    w.maxFlakes = 0

    // Adjacent sub-pixel boundaries on pass 0 must not double-shave a boundary column.
    const countsAfterPass: number[] = []
    const passes = [
      { dir: -1 as const, frac: 1 / 4, sprayDir: 1 as const },
      { dir: 1 as const, frac: 1 / 3, sprayDir: -1 as const },
      { dir: -1 as const, frac: 1 / 2, sprayDir: 1 as const },
      { dir: 1 as const, frac: 1, sprayDir: -1 as const },
    ]
    for (const p of passes) {
      w.sprayCount = 0
      const step = 17
      if (p.dir === -1) {
        let prev = 800
        for (let px = 800 - step; px > 0; px -= step) {
          clearFloorRange(w, prev, px, {
            chutePx: px + 16,
            chuteYPx: 460,
            sprayDir: p.sprayDir,
            fraction: p.frac,
            rand,
          })
          prev = px
        }
        clearFloorRange(w, prev, 0, { chutePx: 16, chuteYPx: 460, sprayDir: p.sprayDir, fraction: p.frac, rand })
      } else {
        let prev = 0
        for (let px = step; px < 800; px += step) {
          clearFloorRange(w, prev, px, {
            chutePx: px - 16,
            chuteYPx: 460,
            sprayDir: p.sprayDir,
            fraction: p.frac,
            rand,
          })
          prev = px
        }
        clearFloorRange(w, prev, 800, { chutePx: 784, chuteYPx: 460, sprayDir: p.sprayDir, fraction: p.frac, rand })
      }
      expect(w.sprayCount).toBeGreaterThan(0)
      for (let i = 0; i < w.sprayCount; i++) {
        if (p.sprayDir === 1) expect(w.sprayVx[i] as number).toBeGreaterThan(0)
        else expect(w.sprayVx[i] as number).toBeLessThan(0)
      }
      stepSnow(w, 1 / 60, rand)
      drainDirty(w, t => {
        paintTile(w, t, out, true)
        drawn.set(t, out.slice())
      })
      countsAfterPass.push(floorSnowCount(w))
    }

    // Passes 1..3 each shave ~25-40% of what remained; pass 4 leaves the floor empty.
    expect(countsAfterPass[0] as number).toBeLessThan(floorBefore * 0.8)
    expect(countsAfterPass[0] as number).toBeGreaterThan(floorBefore * 0.65)
    expect(countsAfterPass[1] as number).toBeLessThan((countsAfterPass[0] as number) * 0.72)
    expect(countsAfterPass[1] as number).toBeGreaterThan((countsAfterPass[0] as number) * 0.52)
    expect(countsAfterPass[2] as number).toBeLessThan((countsAfterPass[1] as number) * 0.56)
    expect(countsAfterPass[3]).toBe(0)

    finishFloorClear(w)
    expect(onLedge(w, ledgeOf(w, 'c'))).toBe(cBefore)

    for (let t = 0; t < w.tilesX * w.tilesY; t++) {
      paintTile(w, t, out, true)
      const have = drawn.get(t) ?? blank
      for (let i = 0; i < size; i += 4) {
        const a = out[i + 3] as number
        expect(have[i + 3]).toBe(a)
        if (a > 0) {
          expect(have[i]).toBe(out[i])
          expect(have[i + 1]).toBe(out[i + 1])
          expect(have[i + 2]).toBe(out[i + 2])
        }
      }
    }
  })

  test('rollClearEasterEgg returns rare eggs matching EASTER_EGG_ODDS', () => {
    expect(EASTER_EGG_ODDS.snowman + EASTER_EGG_ODDS.wave + EASTER_EGG_ODDS.beanie).toBeCloseTo(0.2, 6)
    expect(rollClearEasterEgg(() => 0)).toBe('snowman')
    expect(rollClearEasterEgg(() => EASTER_EGG_ODDS.snowman - 0.001)).toBe('snowman')
    expect(rollClearEasterEgg(() => EASTER_EGG_ODDS.snowman)).toBe('wave')
    expect(rollClearEasterEgg(() => EASTER_EGG_ODDS.snowman + EASTER_EGG_ODDS.wave - 0.001)).toBe('wave')
    expect(rollClearEasterEgg(() => EASTER_EGG_ODDS.snowman + EASTER_EGG_ODDS.wave)).toBe('beanie')
    expect(rollClearEasterEgg(() => 0.1999)).toBe('beanie')
    expect(rollClearEasterEgg(() => 0.2)).toBe('none')
    expect(rollClearEasterEgg(() => 0.99)).toBe('none')
  })
})

describe("the light winter and the canvases' pixels (#1206)", () => {
  test('a phone and frames that stayed slow get the light winter, and the choice in the settings goes over both', () => {
    expect(resolveSnowLight(null)).toBe(false)
    expect(resolveSnowLight(null, { phone: true })).toBe(true)
    expect(resolveSnowLight(null, { slow: true })).toBe(true)
    // '1': the full winter anyway. '0': the light one on any computer.
    expect(resolveSnowLight('1', { phone: true, slow: true })).toBe(false)
    expect(resolveSnowLight('0')).toBe(true)
    expect(resolveSnowLight('0', { phone: false, slow: false })).toBe(true)
    // A phone is a finger and a small screen, held either way: not a narrow window with a mouse, and
    // not a tablet on its side (about 700 px high, where a phone on its side has 430 at most).
    expect(PHONE_QUERY).toBe('(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-height: 500px)')
  })

  test('frames that stay slow bring the light winter before the rest, and 30 a second bring neither', () => {
    const light: SnowPace = { avg: 0, n: 0 }
    const rest: SnowPace = { avg: 0, n: 0 }
    let lightAt = 0
    let restAt = 0
    for (let i = 1; i <= SLOW_AFTER * 2; i++) {
      if (!lightAt && tooSlow(light, 50, LIGHT_FRAME_MS, LIGHT_AFTER)) lightAt = i
      if (!restAt && tooSlow(rest, 50)) restAt = i
    }
    expect(lightAt).toBe(LIGHT_AFTER + 1)
    expect(restAt).toBe(SLOW_AFTER + 1)
    expect(lightAt).toBeLessThan(restAt)

    // 42 ms a frame is too slow for the full winter and not for the light one.
    const between: SnowPace = { avg: 0, n: 0 }
    const kept: SnowPace = { avg: 0, n: 0 }
    let trips = 0
    for (let i = 0; i < 1000; i++) {
      if (tooSlow(between, 42, LIGHT_FRAME_MS, LIGHT_AFTER)) trips++
      expect(tooSlow(kept, 42)).toBe(false)
    }
    expect(trips).toBeGreaterThan(0)

    const fine: SnowPace = { avg: 0, n: 0 }
    for (let i = 0; i < 1000; i++) expect(tooSlow(fine, 1000 / 30, LIGHT_FRAME_MS, LIGHT_AFTER)).toBe(false)
  })

  test('the canvases keep within their pixels: on a phone with a tall board, on a dense screen, on a page of any length', () => {
    // Over the window: the screen's density up to 2, and one canvas pixel to a CSS pixel in the light winter.
    expect(viewScale(1, false)).toBe(1)
    expect(viewScale(3, false)).toBe(2)
    expect(viewScale(3, true)).toBe(1)
    expect(viewScale(0, false)).toBe(1)

    // The phone of the issue: 390 px wide, a board of 32 cards about 4000 px long (capped by band), three pixels to one.
    const phone = iceLayerScale(390, 3994, 3, true)
    expect(phone).toBeLessThanOrEqual(ICE_LIGHT_DPR)
    expect(390 * 3994 * phone * phone).toBeLessThanOrEqual(ICE_LIGHT_MAX_PIXELS)
    expect(iceLayerScale(390, 1280, 3, true)).toBeGreaterThanOrEqual(1)
    // A short page in the light winter is drawn at ICE_LIGHT_DPR, never at the screen's 3.
    expect(iceLayerScale(390, 844, 3, true)).toBe(ICE_LIGHT_DPR)
    expect(iceLayerScale(390, 844, 1, true)).toBe(1)

    // The full winter keeps within ICE_MAX_PIXELS while staying at 1x on desktop boards.
    expect(iceLayerScale(1378, 1587, 1, false)).toBe(1)
    expect(iceLayerScale(1378, 1400, 2, false)).toBe(1)
    expect(iceLayerScale(1378, 1587, 2, false)).toBe(1)
    expect(iceLayerScale(390, 3994, 3, false)).toBe(1)

    // A page too long even for 1 (it had no limit): fewer pixels to a CSS pixel, and still within them.
    for (const light of [false, true]) {
      const most = light ? ICE_LIGHT_MAX_PIXELS : ICE_MAX_PIXELS
      for (const [w, h] of [
        [1400, 12_000],
        [390, 20_000],
        [2560, 9000],
        [3000, 30_000],
      ] as const) {
        for (const dpr of [1, 1.5, 2, 3]) {
          const scale = iceLayerScale(w, h, dpr, light)
          expect(w * h * scale * scale).toBeLessThanOrEqual(most)
          expect(scale).toBeLessThanOrEqual(dpr)
        }
      }
    }
    expect(iceLayerScale(1400, 12_000, 1, false)).toBe(0.35)
  })
})

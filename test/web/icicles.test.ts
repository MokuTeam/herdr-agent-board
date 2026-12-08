import { describe, expect, test } from 'bun:test'
import {
  BREAK_RATIO_MAX,
  BREAK_RATIO_MIN,
  CARD_FRINGE_ODDS,
  CRACK_SHIVER_SEC,
  createIcicleWorld,
  FAST_GROWTH_SCALE,
  FRINGE_CLICK_RADIUS,
  FRINGE_MAX_PX,
  FRINGE_MIN_PX,
  type FrostFringe,
  GROWTH_TICK_SEC,
  HIT_MIN_WIDTH_PX,
  HIT_PAD_PX,
  hitTestFringe,
  hitTestIcicle,
  ICICLES_KEY,
  type Icicle,
  type IcicleWorld,
  isFastIcicles,
  JOLT_SNAP_PX,
  LONG_ICICLE_RATIO,
  MAX_FALLING,
  MAX_FULL_LEN,
  MAX_ICICLES,
  MAX_SHARDS,
  MAX_STAR_WIDTH,
  MELT_SHORT_SEC,
  MIN_FULL_LEN,
  MIN_HIT_LEN,
  MIN_STAR_WIDTH,
  PENDULUM_DAMPING,
  PUSH_SNAP_ANGLE,
  PUSH_WOBBLE_DAMPING,
  resolveIciclesEnabled,
  SHARD_MAX,
  STAR_MIN_SPACE_PX,
  STICK_MIN_LEN,
  SWIPE_MAX_HANDOFF_SPEED,
  SWIPE_SNAP_SPEED,
  seedSpecsForCard,
  shouldHaveFringe,
  stepIcicles,
  surfaceBelow,
  swipeIcicles,
  syncIcicles,
  tapSnapIcicle,
} from '../../web/src/models/icicles.ts'
import {
  CARD_EDGE_INSET,
  type CardCol,
  type CardRect,
  CELL,
  createSnowWorld,
  placeGrain,
  resizeGrid,
  type SnowWorld,
  syncCards,
} from '../../web/src/models/snow.ts'

function lcg(seed = 17): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 0x100000000
  }
}

function makeBoard(width = 1000, height = 800): { snow: SnowWorld; world: IcicleWorld; rand: () => number } {
  const rand = lcg(42)
  const snow = createSnowWorld(width, height, { rand, prefill: false })
  resizeGrid(snow, width, height)
  syncCards(snow, [], { seed: true })
  const world = createIcicleWorld()
  return { snow, world, rand }
}

function card(
  id: string,
  left: number,
  top: number,
  col: CardCol = 'done',
  width = 240,
  height = 100,
  extra?: Partial<CardRect>,
): CardRect {
  return { id, left, top, width, height, col, ...extra }
}

function activeIciclesFor(world: IcicleWorld, cardId: string): Icicle[] {
  return world.icicles.filter(ic => ic.active && ic.cardId === cardId)
}

function activeFringeFor(world: IcicleWorld, cardId: string): FrostFringe | undefined {
  return world.fringes.find(fr => fr.active && fr.cardId === cardId)
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`)
  return value
}

function firstIcicle(world: IcicleWorld, cardId: string): Icicle {
  return must(activeIciclesFor(world, cardId)[0], `icicle for ${cardId}`)
}

function findFringeCardId(): string {
  for (let i = 1; i < 200; i++) {
    const id = `fringe-card-${i}`
    if (shouldHaveFringe(id)) return id
  }
  throw new Error('no fringe card id found')
}

function advance(world: IcicleWorld, snow: SnowWorld, seconds: number, rand: () => number, step = 1 / 60): number {
  let shatters = 0
  const steps = Math.ceil(seconds / step)
  for (let i = 0; i < steps; i++) {
    shatters += stepIcicles(world, snow, Math.min(step, seconds - i * step), { rand })
  }
  return shatters
}

describe('icicles preferences and URL flags (#1197)', () => {
  test('resolveIciclesEnabled defaults to true and respects explicit 0/1', () => {
    expect(ICICLES_KEY).toBe('board.icicles')
    expect(resolveIciclesEnabled(null)).toBe(true)
    expect(resolveIciclesEnabled('1')).toBe(true)
    expect(resolveIciclesEnabled('0')).toBe(false)
  })

  test('isFastIcicles detects ?icicles=fast cleanly', () => {
    expect(isFastIcicles('')).toBe(false)
    expect(isFastIcicles('?foo=1')).toBe(false)
    expect(isFastIcicles('?icicles=slow')).toBe(false)
    expect(isFastIcicles('?icicles=fast')).toBe(true)
    expect(isFastIcicles('?foo=1&icicles=fast&bar=2')).toBe(true)
  })
})

describe('icicles seeding, room-below stars, tight-gap fringes, and growth (#1197)', () => {
  test('every card with >= 24 px room gets 2 to 4 deterministic star icicles of root width 5 to 10 px', () => {
    for (let i = 0; i < 40; i++) {
      const id = `open-card-${i}`
      const a = seedSpecsForCard(id, 240)
      const b = seedSpecsForCard(id, 240)
      expect(a).toEqual(b)
      expect(a.length).toBeGreaterThanOrEqual(2)
      expect(a.length).toBeLessThanOrEqual(4)
      for (const spec of a) {
        expect(spec.offsetX).toBeGreaterThanOrEqual(CARD_EDGE_INSET + 6)
        expect(spec.offsetX).toBeLessThanOrEqual(240 - CARD_EDGE_INSET - 6)
        expect(spec.fullLength).toBeGreaterThanOrEqual(MIN_FULL_LEN)
        expect(spec.fullLength).toBeLessThanOrEqual(MAX_FULL_LEN)
        expect(spec.baseWidth).toBeGreaterThanOrEqual(MIN_STAR_WIDTH)
        expect(spec.baseWidth).toBeLessThanOrEqual(MAX_STAR_WIDTH)
        expect(spec.baseWidth / spec.fullLength).toBeLessThanOrEqual(0.56)
        expect(spec.breakLength).toBeGreaterThanOrEqual(spec.fullLength * BREAK_RATIO_MIN - 0.01)
        expect(spec.breakLength).toBeLessThanOrEqual(spec.fullLength * BREAK_RATIO_MAX + 0.01)
      }
    }
    expect(seedSpecsForCard('tight-card', 240, STAR_MIN_SPACE_PX - 1)).toEqual([])
  })

  test('tight gaps get frost fringes (2 to 7 px) on ~40% of cards, never snap, and melt on move or work', () => {
    let hit = 0
    const total = 300
    for (let i = 0; i < total; i++) {
      if (shouldHaveFringe(`session-${i}`)) hit++
    }
    const ratio = hit / total
    expect(ratio).toBeGreaterThan(CARD_FRINGE_ODDS - 0.1)
    expect(ratio).toBeLessThan(CARD_FRINGE_ODDS + 0.1)

    const { snow, world, rand } = makeBoard()
    const idTop = findFringeCardId()
    const rects = [
      card(idTop, 40, 40, 'done', 240, 100), // bottom = 140
      card('below-tight', 40, 148, 'done', 240, 100), // 8 px gap (< STAR_MIN_SPACE_PX)
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    expect(activeIciclesFor(world, idTop)).toHaveLength(0)
    const fr = must(activeFringeFor(world, idTop), 'tight-gap frost fringe')
    expect(fr.maxToothPx).toBeGreaterThanOrEqual(FRINGE_MIN_PX)
    expect(fr.maxToothPx).toBeLessThanOrEqual(FRINGE_MAX_PX)
    expect(fr.progress).toBeGreaterThan(0.7)

    // Moving to work melts the fringe away cleanly without falling icicles.
    const movedToWork = [card(idTop, 40, 40, 'work', 240, 100), card('below-tight', 40, 148, 'done', 240, 100)]
    syncCards(snow, movedToWork)
    syncIcicles(world, snow, movedToWork, { rand })
    advance(world, snow, 6, rand)
    expect(fr.progress).toBe(0)
    expect(world.fallingCount).toBe(0)

    // Moving column (staying in a tight gap) melts a fringe over ~600 ms.
    fr.progress = 0.9
    const movedCol = [
      card(idTop, 320, 40, 'idle', 240, 100),
      card('below-tight', 40, 148, 'done', 240, 100),
      card('below-tight-2', 320, 148, 'done', 240, 100),
    ]
    syncCards(snow, movedCol)
    syncIcicles(world, snow, movedCol, { rand })
    expect(fr.melting).toBe(true)
    advance(world, snow, MELT_SHORT_SEC + 0.1, rand)
    expect(fr.progress).toBe(0)
    expect(world.fallingCount).toBe(0)
  })

  test('cards below the viewport fold still get full star icicles', () => {
    const { snow, world, rand } = makeBoard(1000, 700)
    resizeGrid(snow, 1000, 1600)
    snow.height = 700
    snow.viewY = 0
    const rects = [card('below-fold-card', 40, 920, 'idle', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const list = activeIciclesFor(world, 'below-fold-card')
    expect(list.length).toBeGreaterThanOrEqual(2)
    expect(list.length).toBeLessThanOrEqual(4)
  })

  test('done and idle cards seed at 30-80% length on initial sync while work cards start at 0', () => {
    const { snow, world, rand } = makeBoard()
    const rects = [
      card('seed-done', 20, 40, 'done'),
      card('seed-idle', 300, 40, 'idle'),
      card('seed-work', 580, 40, 'work'),
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })

    for (const ic of activeIciclesFor(world, 'seed-done')) {
      const ratio = ic.length / ic.fullLength
      expect(ratio).toBeGreaterThanOrEqual(0.29)
      expect(ratio).toBeLessThanOrEqual(0.81)
    }
    for (const ic of activeIciclesFor(world, 'seed-idle')) {
      const ratio = ic.length / ic.fullLength
      expect(ratio).toBeGreaterThanOrEqual(0.29)
      expect(ratio).toBeLessThanOrEqual(0.81)
    }
    for (const ic of activeIciclesFor(world, 'seed-work')) {
      expect(ic.length).toBe(0)
    }
  })

  test('growth rates follow state (done/idle fastest, ext slower, me slowest) and work melts', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'rate-card'

    const measureGrowth = (col: CardCol): number => {
      const w = createIcicleWorld()
      const rects = [card(id, 40, 40, col)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(w, snow, rects, { seed: false, rand })
      const ic = firstIcicle(w, id)
      ic.length = 4
      const before = ic.length
      advance(w, snow, 30, rand)
      return ic.length - before
    }

    const doneGain = measureGrowth('done')
    const idleGain = measureGrowth('idle')
    const extGain = measureGrowth('ext')
    const meGain = measureGrowth('me')
    expect(doneGain).toBeGreaterThan(0.3)
    expect(idleGain).toBeGreaterThan(extGain)
    expect(extGain).toBeGreaterThan(meGain)
    expect(meGain).toBeGreaterThan(0)

    // Work card melts existing icicles away.
    const workRects = [card(id, 40, 40, 'done')]
    syncCards(snow, workRects, { seed: true })
    syncIcicles(world, snow, workRects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 22
    const movedToWork = [card(id, 40, 40, 'work')]
    syncCards(snow, movedToWork)
    syncIcicles(world, snow, movedToWork, { rand })
    ic.phase = 'attached'
    ic.length = 20
    advance(world, snow, 5, rand)
    expect(ic.length).toBe(0)
  })

  test('card with 24+ px room above another card caps icicle length below that obstacle', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'room-capped'
    const gap = 42
    const rects = [
      card(id, 40, 40, 'done', 240, 100), // bottom = 140
      card('below-card', 40, 140 + gap, 'done', 240, 100), // top = 182 (minus ~12 px heap = 170 -> >= 24 px room)
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    expect(ic.length).toBeLessThanOrEqual(gap - 4 + 0.01)
    expect(ic.fullLength).toBeLessThanOrEqual(gap - 2)
  })

  test('an unobstructed icicle past breakLength shivers for ~250 ms, snaps, falls, and shatters', () => {
    const { snow, world, rand } = makeBoard()
    world.growthScale = FAST_GROWTH_SCALE
    const id = 'snap-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = ic.breakLength - 0.5

    advance(world, snow, GROWTH_TICK_SEC + 0.05, rand)
    expect(ic.phase).toBe('cracking')
    expect(world.fallingCount).toBe(0)

    advance(world, snow, CRACK_SHIVER_SEC + 0.05, rand)
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    expect(ic.length).toBeLessThanOrEqual(2)

    const grainsBefore = snow.grains
    const shatters = advance(world, snow, 2.0, rand)
    expect(shatters).toBeGreaterThanOrEqual(1)
    expect(world.fallingCount).toBe(0)
    expect(snow.grains).toBeGreaterThan(grainsBefore)
  })
})

describe('icicles reacting to card moves and impacts (#1197)', () => {
  test('column move snaps long icicles with the card velocity and melts short ones over ~600 ms', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'col-move-card'
    const initial = [card(id, 40, 80, 'done', 240, 100)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })

    const list = activeIciclesFor(world, id)
    const longIc = must(list[0], 'first icicle')
    const shortIc = must(list[1], 'second icicle')
    longIc.length = Math.max(longIc.fullLength * 0.75, 22)
    shortIc.length = Math.min(shortIc.fullLength * 0.25, 6)

    const moved = [card(id, 340, 160, 'ext', 240, 100, { slide: -300, lift: -80 })]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })

    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const falling = must(
      world.falling.find(f => f.active),
      'active falling icicle',
    )
    expect(falling.vx).toBeGreaterThan(200)
    expect(falling.vy).toBeGreaterThan(100)

    expect(shortIc.phase).toBe('melting')
    advance(world, snow, MELT_SHORT_SEC + 0.1, rand)
    expect(shortIc.length).toBe(0)
    expect(shortIc.phase).toBe('attached')
  })

  test('same-column reorder snaps long icicles while gentle push makes them swing without snapping', () => {
    const { snow, world, rand } = makeBoard()
    const initial = [card('reorder-a', 40, 60, 'done', 240, 90), card('reorder-b', 40, 200, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })

    const icA = firstIcicle(world, 'reorder-a')
    const icB = firstIcicle(world, 'reorder-b')
    icA.length = Math.max(icA.fullLength * 0.75, 22)
    icB.length = Math.max(icB.fullLength * 0.75, 22)

    const pushed = [
      card('reorder-a', 40, 90, 'done', 240, 90, { lift: -30 }),
      card('reorder-b', 40, 230, 'done', 240, 90, { lift: -30 }),
    ]
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand })
    expect(world.fallingCount).toBe(0)
    advance(world, snow, 0.1, rand)
    expect(Math.abs(icA.swingAngle) + Math.abs(icA.swingVel)).toBeGreaterThan(0.01)

    const reordered = [
      card('reorder-b', 40, 60, 'done', 240, 90, { lift: 170 }),
      card('reorder-a', 40, 200, 'done', 240, 90, { lift: -110 }),
    ]
    syncCards(snow, reordered)
    syncIcicles(world, snow, reordered, { rand })
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const fell = must(
      world.falling.find(f => f.active),
      'reordered falling icicle',
    )
    expect(fell.vy).toBeLessThan(-100)

    const swingCard = firstIcicle(world, 'reorder-a')
    swingCard.isDynamic = true
    swingCard.swingAngle = 0.08
    world.staticDirty = false
    const settled = [card('reorder-b', 40, 60, 'done', 240, 90), card('reorder-a', 40, 200, 'done', 240, 90)]
    syncCards(snow, settled)
    syncIcicles(world, snow, settled, { rand })
    expect(swingCard.isDynamic).toBe(false)
    expect(world.staticDirty).toBe(true)
  })

  test('a jolt over threshold on a same-column ride snaps long icicles with handoff velocity', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'jolt-card'
    const initial = [card(id, 40, 60, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = Math.max(ic.fullLength * 0.75, 22)

    const jolted = [card(id, 40, 60 + JOLT_SNAP_PX + 20, 'done', 240, 90, { lift: -(JOLT_SNAP_PX + 20) })]
    syncCards(snow, jolted)
    syncIcicles(world, snow, jolted, { rand })
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const fell = must(
      world.falling.find(f => f.active),
      'jolted falling icicle',
    )
    expect(fell.vy).toBeGreaterThan(200)
  })

  test('shrinking free space breaks an icicle against the encroaching card below', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'shrink-card'
    const initial = [card(id, 40, 40, 'done', 240, 100)] // bottom = 140
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 34

    // A card moves in right underneath, shrinking free space to 6 px.
    const squeezed = [card(id, 40, 40, 'done', 240, 100), card('intruder', 40, 150, 'done', 240, 100)]
    syncCards(snow, squeezed)
    syncIcicles(world, snow, squeezed, { rand })
    expect(ic.length).toBeLessThanOrEqual(6)
    expect(world.shardCount).toBeGreaterThanOrEqual(8)
  })

  test('impact shatters on a card heap, on the floor drift, and at the viewport bottom', () => {
    // 1. Card heap impact: place snow grains on catcher, verify surfaceBelow sees 'heap', then shatter.
    {
      const { snow, world } = makeBoard(800, 600)
      const id = 'heap-drop'
      const rects = [card(id, 40, 40, 'done', 240, 80), card('catcher', 40, 260, 'done', 240, 100)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      const catcher = must(snow.ledges.get('catcher'), 'catcher ledge')
      const gx = Math.floor(ic.rootX / CELL)
      for (let dx = -3; dx <= 3; dx++) {
        for (let h = 1; h <= 4; h++) placeGrain(snow, gx + dx, catcher.row - h, 180)
      }
      const hit = surfaceBelow(world, snow, ic.rootX, ic.rootY + 1)
      expect(hit.kind).toBe('heap')
      expect(hit.heapDepthPx).toBeGreaterThanOrEqual(4)

      ic.length = 26
      ic.breakLength = 25
      const grainsBefore = snow.grains
      const shatters = advance(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(world.shardCount).toBeGreaterThanOrEqual(8)
      expect(snow.grains).toBeGreaterThan(grainsBefore)
    }

    // 2. Floor drift impact: grains placed on the floor.
    {
      const { snow, world } = makeBoard(800, 420)
      const id = 'floor-drop'
      const rects = [card(id, 40, 120, 'done', 240, 80)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      expect(surfaceBelow(world, snow, ic.rootX, ic.rootY + 1).kind).toBe('floor')
      ic.length = 26
      ic.breakLength = 25
      const grainsBefore = snow.grains
      const shatters = advance(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(snow.grains).toBeGreaterThan(grainsBefore)
    }

    // 3. Viewport bottom impact (tall page scrolled so floor is off-screen below viewport).
    {
      const { snow, world } = makeBoard(800, 400)
      resizeGrid(snow, 800, 2000)
      snow.height = 400
      snow.viewY = 0
      const id = 'view-drop'
      const rects = [card(id, 40, 120, 'done', 240, 80)]
      syncCards(snow, rects, { seed: true })
      syncIcicles(world, snow, rects, { seed: true, rand: () => 0.6 })
      const ic = firstIcicle(world, id)
      expect(surfaceBelow(world, snow, ic.rootX, ic.rootY + 1).kind).toBe('viewBottom')
      ic.length = 26
      ic.breakLength = 25
      const grainsBefore = snow.grains
      const shatters = advance(world, snow, 2.0, () => 0.6)
      expect(shatters).toBeGreaterThanOrEqual(1)
      expect(snow.grains).toBe(grainsBefore)
      expect(world.shardCount).toBeGreaterThanOrEqual(8)
    }
  })

  test('rare stick-in-heap variant lands upright in a deep heap and melts over time', () => {
    const { snow, world } = makeBoard(800, 600)
    const id = 'stick-card'
    const rects = [card(id, 40, 40, 'done', 240, 80), card('deep-catcher', 40, 260, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand: () => 0.5 })
    const ic = firstIcicle(world, id)
    const gx = Math.floor(ic.rootX / CELL)
    const catcher = must(snow.ledges.get('deep-catcher'), 'deep-catcher ledge')
    for (let dx = -3; dx <= 3; dx++) {
      for (let h = 1; h <= 6; h++) placeGrain(snow, gx + dx, catcher.row - h, 180)
    }
    ic.length = STICK_MIN_LEN + 8
    ic.breakLength = STICK_MIN_LEN + 7
    advance(world, snow, 1.0, () => 0.05)
    const f = world.falling.find(item => item.active)
    if (f) {
      f.angle = 0.05
      f.angularVel = 0
    }
    advance(world, snow, 1.0, () => 0.05)
    expect(world.stuckCount).toBe(1)
    world.staticDirty = false
    advance(world, snow, GROWTH_TICK_SEC + 0.05, () => 0.5)
    expect(world.staticDirty).toBe(true)
    advance(world, snow, 20, () => 0.5)
    expect(world.stuckCount).toBe(0)
  })
})

describe('icicles budgets, reduced motion, fast mode, and hit test (#1197)', () => {
  test('caps stay within 48 alive, 3 falling, and 64 shards under heavy stress', () => {
    const { snow, world, rand } = makeBoard(2400, 1400)
    world.growthScale = FAST_GROWTH_SCALE
    const rects: CardRect[] = []
    for (let i = 0; i < 30; i++) {
      rects.push(card(`stress-${i}`, (i % 6) * 260 + 10, Math.floor(i / 6) * 160 + 20, 'done', 240, 70))
    }
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    expect(world.aliveCount).toBe(MAX_ICICLES)
    expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    const movedIds = new Set<string>()
    for (let i = 0; i < MAX_ICICLES && movedIds.size < 6; i++) {
      const ic = world.icicles[i]
      if (!ic?.active) continue
      ic.length = Math.max(ic.fullLength * 0.85, 24)
      movedIds.add(ic.cardId)
    }
    const moved = rects.map(r =>
      movedIds.has(r.id) ? { ...r, col: 'ext' as CardCol, left: r.left + 260, slide: -260, lift: -40 } : r,
    )
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })
    expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
    expect(world.fallingCount).toBe(MAX_FALLING)
    expect(world.shardCount).toBeGreaterThan(0)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    for (let step = 0; step < 300; step++) {
      stepIcicles(world, snow, 1 / 60, { rand })
      expect(world.aliveCount).toBeLessThanOrEqual(MAX_ICICLES)
      expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
      expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)
    }
    expect(SHARD_MAX).toBeLessThanOrEqual(MAX_SHARDS)
  })

  test('reduced motion: icicles are seeded and static, never grow, fall, or shatter', () => {
    const { snow, world, rand } = makeBoard()
    world.still = true
    world.growthScale = FAST_GROWTH_SCALE
    const id = 'reduced-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    const initialLen = ic.length
    expect(initialLen).toBeGreaterThan(0)

    advance(world, snow, 60, rand)
    expect(ic.length).toBe(initialLen)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + initialLen * 0.5, rand)).toBe(false)

    const moved = [card(id, 300, 120, 'ext', 240, 100)]
    syncCards(snow, moved)
    syncIcicles(world, snow, moved, { rand })
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
  })

  test('24-card board at ?icicles=fast: column-end idle and me cards get stars, and within 60 s an icicle snaps, hits and throws shards', () => {
    // Realistic 24-card sandbox layout (15 idle, 3 me, 6 work).
    const rand = lcg(99)
    const snow = createSnowWorld(1200, 700, { rand, prefill: false })
    resizeGrid(snow, 1200, 800)
    syncCards(snow, [], { seed: true })
    const world = createIcicleWorld({ growthScale: FAST_GROWTH_SCALE })

    const rects: CardRect[] = []
    // 15 idle cards in 3 stacks of 5 (8 px gaps), leaving column-end cards at bottom of each stack.
    for (let i = 0; i < 15; i++) {
      const colIdx = Math.floor(i / 5)
      const rowIdx = i % 5
      rects.push(card(`idle-${i}`, 20 + colIdx * 260, 40 + rowIdx * 108, 'idle', 240, 100))
    }
    // 3 me cards stacked with 8 px gaps, last one has plenty of room below.
    for (let i = 0; i < 3; i++) {
      rects.push(card(`me-${i}`, 800, 40 + i * 108, 'me', 240, 100))
    }
    // 6 work cards in their own column.
    for (let i = 0; i < 6; i++) {
      rects.push(card(`work-${i}`, 1060, 40 + i * 108, 'work', 240, 100))
    }

    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })

    // Every column-end card (idle-4, idle-9, idle-14, me-2) always gets 2..4 star icicles.
    for (const endId of ['idle-4', 'idle-9', 'idle-14', 'me-2']) {
      const stars = activeIciclesFor(world, endId)
      expect(stars.length).toBeGreaterThanOrEqual(2)
      expect(stars.length).toBeLessThanOrEqual(4)
    }
    // Stacked cards with 8 px gaps do not waste star icicle slots.
    expect(activeIciclesFor(world, 'idle-0')).toHaveLength(0)

    // Also verify a card above a mid-page 380 px floor band (e.g. y=240..320 -> room ~52 px) gets stars and shatters onto it.
    const aboveFloor = [card('above-floor', 20, 240, 'idle', 240, 80)]
    const snowAbove = createSnowWorld(1200, 700, { rand, prefill: false })
    resizeGrid(snowAbove, 1200, 380)
    syncCards(snowAbove, aboveFloor, { seed: true })
    const worldAbove = createIcicleWorld({ growthScale: FAST_GROWTH_SCALE })
    syncIcicles(worldAbove, snowAbove, aboveFloor, { seed: true, rand })
    expect(activeIciclesFor(worldAbove, 'above-floor').length).toBeGreaterThanOrEqual(2)
    let aboveShattered = false
    for (let s = 0; s < 55 * 60; s++) {
      if (stepIcicles(worldAbove, snowAbove, 1 / 60, { rand: () => 0.6 }) > 0) {
        aboveShattered = true
        break
      }
    }
    expect(aboveShattered).toBe(true)

    // Step the 24-card board at 60x fast mode for 55 s (with view scrolled down so end cards are in view).
    snow.viewY = 200
    let sawShatter = false
    let sawShards = false
    let sawFallback = false
    const totalSteps = 55 * 60
    for (let s = 0; s < totalSteps; s++) {
      const shatters = stepIcicles(world, snow, 1 / 60, { rand: () => 0.6 })
      if (shatters > 0) sawShatter = true
      if (world.shardCount > 0) sawShards = true
      if (world.fallingCount > 0) sawFallback = true
      if (sawShatter && sawShards) break
    }
    expect(sawFallback).toBe(true)
    expect(sawShatter).toBe(true)
    expect(sawShards).toBe(true)
  })

  test('hit test snaps visible icicles only outside card bounds and ignores tiny stubs or card interiors', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'hit-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)] // y: 40..140
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)

    ic.length = MIN_HIT_LEN - 0.5
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 2)).toBeNull()

    ic.length = Math.max(ic.fullLength * 0.8, 24)
    expect(hitTestIcicle(world, ic.rootX, 100)).toBeNull() // inside card [40..140]
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 10)).toBe(ic)

    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + 10, rand)).toBe(true)
    expect(world.fallingCount).toBe(1)
    expect(ic.length).toBeLessThan(MIN_HIT_LEN)
  })

  test('instantRemove clears hidden cards silently without dropping icicles', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'hidden-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = Math.max(ic.fullLength * 0.85, 24)

    syncCards(snow, [])
    syncIcicles(world, snow, [], { instantRemove: true, rand })
    expect(world.aliveCount).toBe(0)
    expect(world.fallingCount).toBe(0)
  })
})

describe('mouse swipe and click knock-off (#1200)', () => {
  test('fast swipe across three icicles knocks off all three with swipe velocity and inside budgets', () => {
    const { snow, world, rand } = makeBoard(1000, 800)
    const id = 'swipe-three'
    const rects = [card(id, 40, 40, 'done', 260, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })

    const list = activeIciclesFor(world, id)
    expect(list.length).toBeGreaterThanOrEqual(2)
    for (const ic of list) ic.length = Math.max(ic.fullLength * 0.85, 26)
    const count = Math.min(3, list.length)
    // Ensure exactly 3 long icicles on the card for deterministic assertion.
    if (list.length < 3) {
      const id2 = 'swipe-three-b'
      const rects2 = [card(id, 40, 40, 'done', 260, 100), card(id2, 320, 40, 'done', 260, 100)]
      syncCards(snow, rects2, { seed: true })
      syncIcicles(world, snow, rects2, { seed: true, rand })
    }
    const allLong = world.icicles.filter(ic => ic.active).slice(0, 3)
    expect(allLong.length).toBe(3)
    for (const ic of allLong) ic.length = Math.max(ic.fullLength * 0.85, 28)

    const minX = Math.min(...allLong.map(ic => ic.rootX)) - 15
    const maxX = Math.max(...allLong.map(ic => ic.rootX)) + 15
    const sweepY = 140 + 12
    const dx = maxX - minX
    const dt = dx / (SWIPE_SNAP_SPEED + 150) // 400 px/s rightward swipe

    const knocked = swipeIcicles(world, snow, minX, sweepY, maxX, sweepY, dt, rand)
    expect(knocked).toBe(3)
    expect(world.fallingCount).toBe(3)
    expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    for (const f of world.falling) {
      if (!f.active) continue
      expect(f.vx).toBeGreaterThan(200)
      expect(f.vx).toBeLessThanOrEqual(SWIPE_MAX_HANDOFF_SPEED)
      // Rightward swipe tilts tip right, which is negative canvas rotation.
      expect(f.angularVel).toBeLessThan(0)
    }

    // Swiping 5 icicles across two cards stays capped at 3 falling and crumbles extras directly to shards.
    const fiveWorld = createIcicleWorld()
    const fiveSnow = createSnowWorld(1200, 800, { rand, prefill: false })
    resizeGrid(fiveSnow, 1200, 800)
    const twoCards = [card('c1', 40, 40, 'done', 260, 100), card('c2', 320, 40, 'done', 260, 100)]
    syncCards(fiveSnow, twoCards, { seed: true })
    syncIcicles(fiveWorld, fiveSnow, twoCards, { seed: true, rand })
    const five = fiveWorld.icicles.filter(ic => ic.active)
    expect(five.length).toBeGreaterThanOrEqual(4)
    for (const ic of five) ic.length = Math.max(ic.fullLength * 0.85, 28)
    const spanX0 = Math.min(...five.map(ic => ic.rootX)) - 20
    const spanX1 = Math.max(...five.map(ic => ic.rootX)) + 20
    const knockedMany = swipeIcicles(fiveWorld, fiveSnow, spanX0, 152, spanX1, 152, (spanX1 - spanX0) / 420, rand)
    expect(knockedMany).toBe(five.length)
    expect(fiveWorld.fallingCount).toBe(MAX_FALLING)
    expect(fiveWorld.shardCount).toBeGreaterThan(0)
    expect(fiveWorld.shardCount).toBeLessThanOrEqual(MAX_SHARDS)
    expect(count).toBeGreaterThanOrEqual(2)
  })

  test('slow push wobbles an icicle on its spring frame-by-frame; a hard push snaps it', () => {
    const { snow, world, rand } = makeBoard(1000, 800)
    const id = 'push-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const list = activeIciclesFor(world, id)
    const ic = must(list[0], 'push icicle')
    for (const other of list) {
      if (other !== ic) other.active = false
    }

    const runFramePass = (len: number, speed: number, hz: number) => {
      ic.fullLength = Math.max(20, len)
      ic.breakLength = ic.fullLength * 1.1
      ic.length = len
      ic.phase = 'attached'
      ic.swingAngle = 0
      ic.swingVel = 0
      ic.isDynamic = false
      const dt = 1 / hz
      const dx = speed * dt
      const y = ic.rootY + len * 0.6
      let x = ic.rootX - 24
      const endX = ic.rootX + 24
      let knocked = 0
      let maxAngle = 0
      let minAngle = 0
      while (x < endX) {
        const nextX = x + dx
        knocked += swipeIcicles(world, snow, x, y, nextX, y, dt, rand)
        stepIcicles(world, snow, dt, { rand })
        if (ic.swingAngle > maxAngle) maxAngle = ic.swingAngle
        if (ic.swingAngle < minAngle) minAngle = ic.swingAngle
        x = nextX
      }
      return { knocked, peak: Math.max(Math.abs(maxAngle), Math.abs(minAngle)), minAngle }
    }

    // Single pass below 250 px/s wobbles without snapping across 60/120/144 Hz and lengths 10..42 px.
    const peaksAt120: number[] = []
    for (const hz of [60, 120, 144]) {
      for (const speed of [40, 60, 90, 120, 180, 220, 240]) {
        for (const len of [10, 16, 22, 30, 42]) {
          const res = runFramePass(len, speed, hz)
          expect(res.knocked).toBe(0)
          expect(world.fallingCount).toBe(0)
          expect(res.peak).toBeGreaterThan(0.04)
          expect(res.minAngle).toBeLessThan(-0.04)
          if (speed === 120 && len === 22) peaksAt120.push(res.peak)
        }
      }
    }
    expect(Math.max(...peaksAt120) - Math.min(...peaksAt120)).toBeLessThan(0.02)
    expect(PENDULUM_DAMPING).toBe(0.8)
    expect(PUSH_WOBBLE_DAMPING).toBe(0.45)
    expect(ic.pushWobble).toBe(true)

    // Wobble settles cleanly back to rest on the spring.
    advance(world, snow, 1.2, rand)
    expect(Math.abs(ic.swingAngle)).toBeLessThan(0.01)
    expect(ic.isDynamic).toBe(false)

    // Hard slow push fed frame-by-frame (already deflected past 0.28 rad, pushed further at 180 px/s) snaps.
    expect(PUSH_SNAP_ANGLE).toBeGreaterThan(0.32)
    for (const hz of [60, 120]) {
      ic.fullLength = 30
      ic.breakLength = 33
      ic.length = 30
      ic.phase = 'attached'
      ic.swingAngle = -0.32
      ic.swingVel = 0
      ic.isDynamic = true
      const dt = 1 / hz
      const dx = 180 * dt
      const y = ic.rootY + 19.5
      let x = ic.rootX - 2
      let knocked = 0
      const frames = Math.round(0.18 * hz)
      for (let f = 0; f < frames && knocked === 0; f++) {
        knocked += swipeIcicles(world, snow, x, y, x + dx, y, dt, rand)
        stepIcicles(world, snow, dt, { rand })
        x += dx
      }
      expect(knocked).toBe(1)
      expect(world.fallingCount).toBe(1)
      const fell = must(
        world.falling.find(f => f.active),
        'hard-pushed falling icicle',
      )
      expect(fell.vx).toBeGreaterThan(100)
      advance(world, snow, 2.0, rand)
    }

    // Fast swipe (260 px/s) fed frame-by-frame at 60 Hz snaps cleanly.
    const fastRes = runFramePass(30, SWIPE_SNAP_SPEED + 10, 60)
    expect(fastRes.knocked).toBe(1)
    expect(world.fallingCount).toBe(1)
  })

  test('click hit pad (8 px pad, 14 px min width) hits short icicles and ignores snapped 2 px stubs', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'pad-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)

    // Short visible icicle (<= 40% fullLength, >= MIN_HIT_LEN): click near tip with 7 px horizontal offset.
    ic.length = 6
    expect(ic.length).toBeLessThan(ic.fullLength * LONG_ICICLE_RATIO)
    const hitX = ic.rootX + HIT_MIN_WIDTH_PX * 0.5 - 1
    const hitY = ic.rootY + ic.length + HIT_PAD_PX - 2
    expect(hitTestIcicle(world, hitX, hitY)).toBe(ic)

    expect(tapSnapIcicle(world, snow, hitX, hitY, rand)).toBe(true)
    expect(ic.length).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBeGreaterThanOrEqual(3)

    // Freshly snapped 2 px stub is below MIN_HIT_LEN and cannot be clicked again immediately.
    ic.length = 2
    expect(MIN_HIT_LEN).toBeGreaterThan(2)
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 2)).toBeNull()
    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + 2, rand)).toBe(false)

    // After cooldown it regrows past MIN_HIT_LEN.
    advance(world, snow, 15, rand)
    // Growth runs faster under FAST_GROWTH_SCALE; verify regrowCooldown dropped to 0.
    expect(ic.regrowCooldown).toBe(0)
  })

  test('click and swipe on frost fringe chips only touched buckets and regrows later', () => {
    const { snow, world, rand } = makeBoard()
    world.growthScale = FAST_GROWTH_SCALE
    const idTop = findFringeCardId()
    const rects = [
      card(idTop, 40, 40, 'done', 240, 100), // bottom = 140
      card('below-tight', 40, 148, 'done', 240, 100), // 8 px gap
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const fr = must(activeFringeFor(world, idTop), 'fringe')
    expect(fr.chipMask).toBe(0)

    const clickX = fr.rootX + fr.width * 0.25
    const clickY = fr.rootY + 3
    expect(hitTestFringe(world, clickX, clickY)).toBe(fr)
    expect(tapSnapIcicle(world, snow, clickX, clickY, rand)).toBe(true)
    expect(fr.chipMask).not.toBe(0)
    expect(fr.chipMask).not.toBe(0xffffffff)
    expect(world.shardCount).toBeGreaterThanOrEqual(3)
    expect(world.fallingCount).toBe(0)

    // Clicking the exact same already-chipped patch does nothing.
    expect(FRINGE_CLICK_RADIUS).toBeGreaterThan(0)
    expect(tapSnapIcicle(world, snow, clickX, clickY, rand)).toBe(false)

    // Swiping across the right half chips additional buckets.
    const beforeMask = fr.chipMask
    const knocked = swipeIcicles(
      world,
      snow,
      fr.rootX + fr.width * 0.6,
      clickY,
      fr.rootX + fr.width * 0.85,
      clickY,
      0.08,
      rand,
    )
    expect(knocked).toBe(1)
    expect(fr.chipMask).not.toBe(beforeMask)

    // Regrows after cooldown at fast growth pace.
    advance(world, snow, 45, rand)
    expect(fr.chipMask).toBe(0)
  })

  test('click and swipe strictly inside a card rect hit nothing', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'inside-card'
    const rects = [card(id, 40, 40, 'done', 240, 100)] // bottom = 140
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30

    expect(hitTestIcicle(world, ic.rootX, 139)).toBeNull()
    expect(tapSnapIcicle(world, snow, ic.rootX, 139, rand)).toBe(false)
    const knocked = swipeIcicles(world, snow, ic.rootX - 30, 120, ic.rootX + 30, 138, 0.08, rand)
    expect(knocked).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
  })

  test('reduced motion blocks swipes as well as clicks', () => {
    const { snow, world, rand } = makeBoard()
    world.still = true
    const id = 'still-swipe'
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30

    expect(swipeIcicles(world, snow, ic.rootX - 20, ic.rootY + 12, ic.rootX + 20, ic.rootY + 12, 0.05, rand)).toBe(0)
    expect(world.fallingCount).toBe(0)
    expect(world.shardCount).toBe(0)
    expect(ic.swingAngle).toBe(0)
  })

  test('120 px same-column card push keeps #1197 0.8 damping while pointer pushes use 0.45 wobble damping', () => {
    const { snow, world, rand } = makeBoard()
    const id = 'ride-damping-card'
    const initial = [card(id, 40, 60, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = 30
    ic.fullLength = 35
    ic.breakLength = 38

    const pushed = [card(id, 40, 180, 'done', 240, 90, { lift: -120 })]
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand })

    expect(world.fallingCount).toBe(0)
    expect(ic.pushWobble).toBe(false)
    expect(PENDULUM_DAMPING).toBe(0.8)

    let maxPos = 0
    let maxNeg = 0
    for (let f = 0; f < 90; f++) {
      stepIcicles(world, snow, 1 / 60, { rand })
      if (ic.swingAngle > maxPos) maxPos = ic.swingAngle
      if (-ic.swingAngle > maxNeg) maxNeg = -ic.swingAngle
    }
    const primaryPeak = Math.max(maxPos, maxNeg)
    const rebound = Math.min(maxPos, maxNeg)
    expect(primaryPeak).toBeGreaterThan(0.05)
    expect(primaryPeak).toBeLessThan(0.105)
    expect(rebound).toBeLessThan(0.008)
  })
})

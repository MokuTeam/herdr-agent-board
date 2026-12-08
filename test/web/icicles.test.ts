import { describe, expect, test } from 'bun:test'
import {
  BREAK_RATIO_MAX,
  BREAK_RATIO_MIN,
  CARD_ICICLE_ODDS,
  CRACK_SHIVER_SEC,
  createIcicleWorld,
  FAST_GROWTH_SCALE,
  FREE_SPACE_CLEARANCE,
  GROWTH_TICK_SEC,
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
  MELT_SHORT_SEC,
  MIN_FULL_LEN,
  resolveIciclesEnabled,
  SHARD_MAX,
  STICK_MIN_LEN,
  seedSpecsForCard,
  stepIcicles,
  surfaceBelow,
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

function findCardIdsWithIcicles(countNeeded: number, minIcicles = 1, width = 240): string[] {
  const ids: string[] = []
  for (let i = 1; i < 400 && ids.length < countNeeded; i++) {
    const id = `icicle-card-${i}`
    if (seedSpecsForCard(id, width).length >= minIcicles) ids.push(id)
  }
  if (ids.length < countNeeded) throw new Error('not enough seeded card ids found')
  return ids
}

function findCardIdWithIcicles(minCount = 1, width = 240): string {
  return findCardIdsWithIcicles(1, minCount, width)[0] as string
}

function activeIciclesFor(world: IcicleWorld, cardId: string): Icicle[] {
  return world.icicles.filter(ic => ic.active && ic.cardId === cardId)
}

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`)
  return value
}

function firstIcicle(world: IcicleWorld, cardId: string): Icicle {
  return must(activeIciclesFor(world, cardId)[0], `icicle for ${cardId}`)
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

describe('icicles seeding and growth (#1197)', () => {
  test('seeds are deterministic per card id, stay inside CARD_EDGE_INSET, and hit roughly 40% of cards', () => {
    let hit = 0
    const total = 300
    for (let i = 0; i < total; i++) {
      const id = `session-${i}`
      const a = seedSpecsForCard(id, 240)
      const b = seedSpecsForCard(id, 240)
      expect(a).toEqual(b)
      if (a.length > 0) {
        hit++
        expect(a.length).toBeGreaterThanOrEqual(1)
        expect(a.length).toBeLessThanOrEqual(4)
        for (const spec of a) {
          expect(spec.offsetX).toBeGreaterThanOrEqual(CARD_EDGE_INSET + 6)
          expect(spec.offsetX).toBeLessThanOrEqual(240 - CARD_EDGE_INSET - 6)
          expect(spec.fullLength).toBeGreaterThanOrEqual(MIN_FULL_LEN)
          expect(spec.fullLength).toBeLessThanOrEqual(MAX_FULL_LEN)
          expect(spec.breakLength).toBeGreaterThanOrEqual(spec.fullLength * BREAK_RATIO_MIN - 0.01)
          expect(spec.breakLength).toBeLessThanOrEqual(spec.fullLength * BREAK_RATIO_MAX + 0.01)
        }
      }
    }
    const ratio = hit / total
    expect(ratio).toBeGreaterThan(CARD_ICICLE_ODDS - 0.1)
    expect(ratio).toBeLessThan(CARD_ICICLE_ODDS + 0.1)
  })

  test('done and idle cards seed at 30-80% length on initial sync while work cards start at 0', () => {
    const { snow, world, rand } = makeBoard()
    const [idA, idB, idWork] = findCardIdsWithIcicles(3) as [string, string, string]
    const rects = [card(idA, 20, 40, 'done'), card(idB, 300, 40, 'idle'), card(idWork, 580, 40, 'work')]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })

    for (const ic of activeIciclesFor(world, idA)) {
      const ratio = ic.length / ic.fullLength
      expect(ratio).toBeGreaterThanOrEqual(0.29)
      expect(ratio).toBeLessThanOrEqual(0.81)
    }
    for (const ic of activeIciclesFor(world, idB)) {
      const ratio = ic.length / ic.fullLength
      expect(ratio).toBeGreaterThanOrEqual(0.29)
      expect(ratio).toBeLessThanOrEqual(0.81)
    }
    for (const ic of activeIciclesFor(world, idWork)) {
      expect(ic.length).toBe(0)
    }
  })

  test('growth rates follow state (done/idle fastest, ext slower, me slowest) and work melts', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)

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
    // Force an attached icicle to verify ongoing work melting in stepIcicles.
    ic.phase = 'attached'
    ic.length = 20
    advance(world, snow, 5, rand)
    expect(ic.length).toBe(0)
  })

  test('icicle length is capped by free space under the card (tight gap keeps short nubs)', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)
    const gap = 14
    const rects = [
      card(id, 40, 40, 'done', 240, 100), // bottom = 140
      card('below-card', 40, 140 + gap, 'done', 240, 100), // top = 154 -> free space = 10 px
    ]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    const expectedCap = gap - FREE_SPACE_CLEARANCE
    expect(ic.length).toBeLessThanOrEqual(expectedCap + 0.01)

    // Even after long growth in fast mode, it stays capped and never snaps into the card below.
    world.growthScale = FAST_GROWTH_SCALE
    advance(world, snow, 40, rand)
    expect(ic.length).toBeLessThanOrEqual(expectedCap + 0.01)
    expect(ic.phase).toBe('attached')
  })

  test('an unobstructed icicle past breakLength shivers for ~250 ms, snaps, falls, and shatters', () => {
    const { snow, world, rand } = makeBoard()
    world.growthScale = FAST_GROWTH_SCALE
    const id = findCardIdWithIcicles(1)
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = ic.breakLength - 0.5

    // One growth tick (~0.5 s) pushes it past breakLength into cracking shiver.
    advance(world, snow, GROWTH_TICK_SEC + 0.05, rand)
    expect(ic.phase).toBe('cracking')
    expect(world.fallingCount).toBe(0)

    // After CRACK_SHIVER_SEC (~250 ms), it snaps and starts falling.
    advance(world, snow, CRACK_SHIVER_SEC + 0.05, rand)
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    expect(ic.length).toBeLessThanOrEqual(2)

    // Continuing simulation lands it on the floor, producing shards and snow grains.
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
    const id = findCardIdWithIcicles(2)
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
    // Inherits the FLIP spring velocity in (-slide, -lift) direction without test-only overrides.
    expect(falling.vx).toBeGreaterThan(200)
    expect(falling.vy).toBeGreaterThan(100)

    expect(shortIc.phase).toBe('melting')
    advance(world, snow, MELT_SHORT_SEC + 0.1, rand)
    expect(shortIc.length).toBe(0)
    expect(shortIc.phase).toBe('attached')
  })

  test('same-column reorder snaps long icicles while gentle push makes them swing without snapping', () => {
    const { snow, world, rand } = makeBoard()
    const [idA, idB] = findCardIdsWithIcicles(2) as [string, string]
    const initial = [card(idA, 40, 60, 'done', 240, 90), card(idB, 40, 180, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })

    const icA = firstIcicle(world, idA)
    const icB = firstIcicle(world, idB)
    icA.length = Math.max(icA.fullLength * 0.75, 22)
    icB.length = Math.max(icB.fullLength * 0.75, 22)

    // Gentle push down in same column (order preserved): swings like pendulum, no snap.
    const pushed = [
      card(idA, 40, 90, 'done', 240, 90, { lift: -30 }),
      card(idB, 40, 210, 'done', 240, 90, { lift: -30 }),
    ]
    syncCards(snow, pushed)
    syncIcicles(world, snow, pushed, { rand })
    expect(world.fallingCount).toBe(0)
    advance(world, snow, 0.1, rand)
    expect(Math.abs(icA.swingAngle) + Math.abs(icA.swingVel)).toBeGreaterThan(0.01)

    // Reorder: B moves above A in the same column -> B's long icicle snaps with FLIP lift velocity.
    const reordered = [
      card(idB, 40, 60, 'done', 240, 90, { lift: 150 }),
      card(idA, 40, 180, 'done', 240, 90, { lift: -90 }),
    ]
    syncCards(snow, reordered)
    syncIcicles(world, snow, reordered, { rand })
    expect(world.fallingCount).toBeGreaterThanOrEqual(1)
    const fell = must(
      world.falling.find(f => f.active),
      'reordered falling icicle',
    )
    expect(fell.vy).toBeLessThan(-100)

    // Landing on a second sync resets dynamic swing and marks staticDirty.
    const swingCard = firstIcicle(world, idA)
    swingCard.isDynamic = true
    swingCard.swingAngle = 0.08
    world.staticDirty = false
    const settled = [card(idB, 40, 60, 'done', 240, 90), card(idA, 40, 180, 'done', 240, 90)]
    syncCards(snow, settled)
    syncIcicles(world, snow, settled, { rand })
    expect(swingCard.isDynamic).toBe(false)
    expect(world.staticDirty).toBe(true)
  })

  test('a jolt over threshold on a same-column ride snaps long icicles with handoff velocity', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)
    const initial = [card(id, 40, 60, 'done', 240, 90)]
    syncCards(snow, initial, { seed: true })
    syncIcicles(world, snow, initial, { seed: true, rand })
    const ic = firstIcicle(world, id)
    ic.length = Math.max(ic.fullLength * 0.75, 22)

    const jolted = [card(id, 40, 60 + JOLT_SNAP_PX + 20, 'done', 240, 90, { lift: -(JOLT_SNAP_PX + 20) })]
    syncCards(snow, jolted)
    syncIcicles(world, snow, jolted, { rand })
    expect(world.fallingCount).toBe(1)
    const fell = must(
      world.falling.find(f => f.active),
      'jolted falling icicle',
    )
    expect(fell.vy).toBeGreaterThan(200)
  })

  test('shrinking free space breaks an icicle against the encroaching card below', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)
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
      const id = findCardIdWithIcicles(1)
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
      const id = findCardIdWithIcicles(1)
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
      const id = findCardIdWithIcicles(1)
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
      // At viewport bottom (open air), shards burst out without adding sand grains to air.
      expect(snow.grains).toBe(grainsBefore)
      expect(world.shardCount).toBeGreaterThanOrEqual(8)
    }
  })

  test('rare stick-in-heap variant lands upright in a deep heap and melts over time', () => {
    const { snow, world } = makeBoard(800, 600)
    const id = findCardIdWithIcicles(1)
    const rects = [card(id, 40, 40, 'done', 240, 80), card('deep-catcher', 40, 260, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand: () => 0.5 })
    const ic = firstIcicle(world, id)
    // Ensure a deep heap (>= 8 px = 4+ cells) right underneath the icicle.
    const gx = Math.floor(ic.rootX / CELL)
    const catcher = must(snow.ledges.get('deep-catcher'), 'deep-catcher ledge')
    for (let dx = -3; dx <= 3; dx++) {
      for (let h = 1; h <= 6; h++) placeGrain(snow, gx + dx, catcher.row - h, 180)
    }
    ic.length = STICK_MIN_LEN + 8
    ic.breakLength = STICK_MIN_LEN + 7
    // Low roll triggers STICK_ODDS (< 0.15) and zero tilt keeps angle within STICK_MAX_ANGLE.
    advance(world, snow, 1.0, () => 0.05)
    const f = world.falling.find(item => item.active)
    if (f) {
      f.angle = 0.05
      f.angularVel = 0
    }
    advance(world, snow, 1.0, () => 0.05)
    expect(world.stuckCount).toBe(1)
    // Growth ticks mark staticDirty so the stuck icicle redraws as it melts down.
    world.staticDirty = false
    advance(world, snow, GROWTH_TICK_SEC + 0.05, () => 0.5)
    expect(world.staticDirty).toBe(true)
    // Melts away over STUCK_LIFE_SEC.
    advance(world, snow, 20, () => 0.5)
    expect(world.stuckCount).toBe(0)
  })
})

describe('icicles budgets, reduced motion, fast mode, and hit test (#1197)', () => {
  test('caps stay within 48 alive, 3 falling, and 64 shards under heavy stress', () => {
    const { snow, world, rand } = makeBoard(2400, 1400)
    world.growthScale = FAST_GROWTH_SCALE
    const seededIds = findCardIdsWithIcicles(60, 1)
    const rects: CardRect[] = seededIds.map((id, i) =>
      card(id, (i % 6) * 260 + 10, Math.floor(i / 6) * 140 + 20, 'done', 240, 70),
    )
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    expect(world.aliveCount).toBe(MAX_ICICLES)
    expect(world.fallingCount).toBeLessThanOrEqual(MAX_FALLING)
    expect(world.shardCount).toBeLessThanOrEqual(MAX_SHARDS)

    // Move 6 seeded cards (<= MASS_LIMIT) with long icicles to another column so >3 snap simultaneously.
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
    const id = findCardIdWithIcicles(1)
    const rects = [card(id, 40, 40, 'done', 240, 100)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)
    const initialLen = ic.length
    expect(initialLen).toBeGreaterThan(0)

    // Step for 60 s and tap/move card: nothing changes.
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

  test('fast mode (?icicles=fast, 60x) grows from nub to snap to shatter under 60 seconds', () => {
    const { snow, world, rand } = makeBoard(800, 500)
    world.growthScale = FAST_GROWTH_SCALE
    const id = findCardIdWithIcicles(1)
    const rects = [card(id, 40, 40, 'done', 240, 80)]
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: false, rand })
    const ic = firstIcicle(world, id)
    ic.length = 2
    const shatters = advance(world, snow, 55, () => 0.6)
    expect(shatters).toBeGreaterThanOrEqual(1)
  })

  test('hit test snaps long icicles only outside card bounds and ignores short icicles or card interiors', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)
    const rects = [card(id, 40, 40, 'done', 240, 100)] // y: 40..140
    syncCards(snow, rects, { seed: true })
    syncIcicles(world, snow, rects, { seed: true, rand })
    const ic = firstIcicle(world, id)

    // Short icicle (<= 40% of fullLength) does not snap on tap.
    ic.length = ic.fullLength * LONG_ICICLE_RATIO * 0.8
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 4)).toBeNull()

    // Long icicle hits strictly on icicle pixels below card, never inside the card or 2px outside the profile.
    ic.length = Math.max(ic.fullLength * 0.8, 24)
    expect(hitTestIcicle(world, ic.rootX, 100)).toBeNull() // inside card [40..140]
    expect(hitTestIcicle(world, ic.rootX + ic.baseWidth * 0.5 + 2, ic.rootY + 4)).toBeNull()
    expect(hitTestIcicle(world, ic.rootX, ic.rootY + 10)).toBe(ic)

    expect(tapSnapIcicle(world, snow, ic.rootX, ic.rootY + 10, rand)).toBe(true)
    expect(world.fallingCount).toBe(1)
  })

  test('instantRemove clears hidden cards silently without dropping icicles', () => {
    const { snow, world, rand } = makeBoard()
    const id = findCardIdWithIcicles(1)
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

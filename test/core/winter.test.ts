import { describe, expect, test } from 'bun:test'
import {
  applyWinter,
  emptyWinter,
  MAX_SNOWMEN,
  meltPerHour,
  type Winter,
  type WinterOp,
  winterFrom,
  winterOf,
  winterOpOf,
} from '../../src/core/winter.ts'

const HOUR = 3_600_000
const built = (id: string, x = 0.5): WinterOp => ({ op: 'snowman', id, x, r: [30, 22, 15], look: 'a.b' })
const all = (ops: WinterOp[], from: Winter = emptyWinter(), at = 0): Winter =>
  ops.reduce((w, op) => applyWinter(w, op, at), from)

test('January belongs to the winter of the year before, December to its own', () => {
  expect(winterOf(new Date(2026, 11, 24).getTime())).toBe('2026')
  expect(winterOf(new Date(2027, 0, 14).getTime())).toBe('2026')
  expect(winterOf(new Date(2027, 11, 1).getTime())).toBe('2027')
})

describe('ops name what they touch', () => {
  test('two devices that build at the same moment keep both snowmen, in either order', () => {
    const one = all([built('left', 0.2), built('right', 0.8)])
    const two = all([built('right', 0.8), built('left', 0.2)])
    expect(one.snowmen.map(s => s.id).sort()).toEqual(['left', 'right'])
    expect(two.snowmen.map(s => s.id).sort()).toEqual(['left', 'right'])
    expect(one.snowmen.map(s => s.n)).toEqual([1, 2])
  })

  test('an op that came twice, or takes away what is gone, changes nothing', () => {
    const w = all([built('left')])
    expect(applyWinter(w, built('left', 0.9), 5)).toBe(w)
    expect(applyWinter(w, { op: 'snowman-off', id: 'nobody' }, 5)).toBe(w)
    expect(applyWinter(w, { op: 'snowman-off', id: 'left' }, 5)).toEqual({ built: 1, snowmen: [] })
  })

  test('there is room for a few: a puddle makes way before a snowman who stands', () => {
    const full = all(Array.from({ length: MAX_SNOWMEN }, (_, i) => built(`man-${i}`)))
    full.snowmen[2] = { ...(full.snowmen[2] as Winter['snowmen'][number]), melt: 1 }
    const after = applyWinter(full, built('fresh'), 0)
    expect(after.snowmen).toHaveLength(MAX_SNOWMEN)
    expect(after.snowmen.map(s => s.id)).toEqual(['man-0', 'man-1', 'man-3', 'man-4', 'fresh'])
    expect(applyWinter(after, built('later'), 0).snowmen[0]?.id).toBe('man-1')
    expect(after.built).toBe(MAX_SNOWMEN + 1)
  })
})

describe('the thaw', () => {
  /** `hours` of the same weather told every 20 minutes by `devices` devices. */
  function weather(w: Winter, t: number, hours: number, devices = 1): Winter {
    let now = w
    for (let m = 0; m <= hours * 60; m += 20)
      for (let d = 0; d < devices; d++) now = applyWinter(now, { op: 'thaw', t }, m * 60_000 + d * 1000)
    return now
  }
  const melted = (w: Winter): number => w.snowmen[0]?.melt ?? -1

  test('frost keeps him, warmth takes hours, more of them the closer to zero', () => {
    const w = all([built('left')])
    expect(weather(w, -6, 48)).toBe(w)
    expect(melted(weather(w, 1, 4))).toBeGreaterThan(0.3)
    expect(melted(weather(w, 1, 4))).toBeLessThan(0.6)
    expect(melted(weather(w, 8, 1))).toBeLessThan(0.5)
    expect(melted(weather(w, 8, 4))).toBe(1)
    expect(meltPerHour(0)).toBe(0)
  })

  test('three devices that tell the same weather melt him no faster than one', () => {
    const w = all([built('left')])
    expect(melted(weather(w, 4, 3, 3))).toBeCloseTo(melted(weather(w, 4, 3)), 2)
  })

  test('a night nobody looked at counts as an hour at most: the weather in it is not known', () => {
    const w = applyWinter(all([built('left')]), { op: 'thaw', t: 5 }, 0)
    const morning = applyWinter(w, { op: 'thaw', t: 5 }, 14 * HOUR)
    expect(melted(morning)).toBeCloseTo(meltPerHour(5), 5)
  })

  test('the warm spell that took the last one is not charged to one built in the frost days later', () => {
    const gone = weather(all([built('left')]), 8, 4)
    expect(melted(gone)).toBe(1)
    const later = 5 * 24 * HOUR
    for (const t of [-10, 8]) {
      const w = applyWinter(all([built('fresh')], gone, later), { op: 'thaw', t }, later + 500)
      expect(w.snowmen.find(s => s.id === 'fresh')?.melt).toBe(0)
      // From here on he pays like anybody.
      const next = applyWinter(w, { op: 'thaw', t }, later + HOUR / 2)
      expect((next.snowmen.find(s => s.id === 'fresh')?.melt ?? 0) > 0).toBe(t > 0)
    }
  })

  test('one built between two words of the weather melts from when he stood, the older one from the first', () => {
    const w = applyWinter(all([built('left')]), { op: 'thaw', t: 5 }, 0)
    const two = applyWinter(all([built('fresh')], w, HOUR / 2), { op: 'thaw', t: 5 }, HOUR)
    expect(two.snowmen[0]?.melt).toBeCloseTo(meltPerHour(5), 5)
    expect(two.snowmen[1]?.melt).toBeCloseTo(meltPerHour(5) / 2, 5)
  })

  test('with nobody to melt the weather is not kept at all', () => {
    const none = emptyWinter()
    expect(applyWinter(none, { op: 'thaw', t: 9 }, 5)).toBe(none)
  })
})

describe('reading', () => {
  test('what cannot be read is left out and the rest stays', () => {
    const good = { id: 'good', x: 0.4, r: [30, 22, 15], look: 'x', n: 3, at: 5, melt: 0.25 }
    const read = winterFrom({
      built: 'many',
      snowmen: [good, null, 7, { ...good, id: 'no r', r: [1, 2] }, { ...good, id: 'far-off', x: 9 }, { ...good }, 'x'],
      thaw: { at: 'then', t: 4 },
    })
    expect(read).toEqual({ built: 3, snowmen: [good as Winter['snowmen'][number]] })
    for (const broken of [null, 4, 'x', [], { snowmen: 'none' }]) expect(winterFrom(broken)).toEqual(emptyWinter())
  })

  test('a look of a newer version is kept, a missing one reads as none', () => {
    const base = { id: 'good', x: 0.4, r: [30, 22, 15] }
    expect(winterFrom({ snowmen: [{ ...base, look: 'from-2031' }] }).snowmen[0]?.look).toBe('from-2031')
    expect(winterFrom({ snowmen: [base] }).snowmen[0]).toMatchObject({ look: '', n: 1, melt: 0 })
  })

  test('an op out of its bounds is no op', () => {
    expect(winterOpOf(built('left'))).toEqual(built('left'))
    for (const bad of [
      null,
      {},
      { op: 'snowman' },
      { ...built('left'), id: 'a b' },
      { ...built('left'), x: 1.2 },
      { ...built('left'), r: [30, 22] },
      { ...built('left'), r: [900, 22, 15] },
      { ...built('left'), look: '<b>' },
      { op: 'thaw', t: Number.NaN },
      { op: 'melt-all', id: 'left' },
    ])
      expect(winterOpOf(bad)).toBeNull()
  })
})

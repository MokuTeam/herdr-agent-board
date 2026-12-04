import { describe, expect, test } from 'bun:test'
import {
  MAX_WAIT_MS,
  MIN_GAP_MS,
  MIN_WAIT_MS,
  mayRing,
  nearness,
  nextWaitMs,
  pickLevel,
  planJingle,
  renderJingle,
  resolveBellsEnabled,
} from '../../web/src/models/bells.ts'

function seeded(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

describe('sleigh bells model (#1091)', () => {
  test('on in winter, off otherwise, an explicit choice wins', () => {
    expect(resolveBellsEnabled(null, new Date(2026, 11, 30))).toBe(true)
    expect(resolveBellsEnabled(null, new Date(2026, 6, 1))).toBe(false)
    expect(resolveBellsEnabled('0', new Date(2026, 11, 30))).toBe(false)
    expect(resolveBellsEnabled('1', new Date(2026, 6, 1))).toBe(true)
  })

  test('waits stay between the bounds', () => {
    expect(nextWaitMs(0)).toBe(MIN_WAIT_MS)
    expect(nextWaitMs(0.999999)).toBeLessThanOrEqual(MAX_WAIT_MS)
  })

  test('tabs: rings with no earlier ring, after the gap, or with a clock gone back', () => {
    expect(mayRing(null, 1000)).toBe(true)
    expect(mayRing(Number.NaN, 1000)).toBe(true)
    expect(mayRing(1000, 1000 + MIN_GAP_MS - 1)).toBe(false)
    expect(mayRing(1000, 1000 + MIN_GAP_MS)).toBe(true)
    expect(mayRing(5000, 1000)).toBe(true)
  })

  test('levels are faint, a quarter of them a little nearer, none loud', () => {
    expect(pickLevel(0.5, 0)).toBeGreaterThanOrEqual(0.03)
    expect(pickLevel(0.5, 0.999)).toBeLessThan(0.08)
    expect(pickLevel(0.1, 0)).toBeGreaterThan(0.08)
    expect(pickLevel(0.1, 0.999)).toBeLessThanOrEqual(0.14)
  })

  test('a jingle is 8 to 15 seconds of strikes in order, rendered quietly and without clipping', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const j = planJingle(seeded(seed))
      expect(j.strikes.length).toBeGreaterThan(40)
      expect(j.length).toBeGreaterThan(8)
      expect(j.length).toBeLessThan(15.5)
      for (let i = 1; i < j.strikes.length; i++) {
        expect(j.strikes[i]!.at).toBeGreaterThan(j.strikes[i - 1]!.at)
      }
      const out = renderJingle(j, 8000)
      let peak = 0
      for (const v of out) peak = Math.max(peak, Math.abs(v))
      expect(peak).toBeGreaterThan(0.001)
      expect(peak).toBeLessThan(0.2)
    }
  })

  test('the sleigh comes from far, is nearest in the later middle and goes away', () => {
    expect(nearness(0)).toBe(0)
    expect(nearness(1)).toBe(0)
    expect(nearness(0.65)).toBe(1)
    expect(nearness(0.1)).toBeLessThan(0.05)
    const out = renderJingle(planJingle(seeded(3), 0.1, 'trot'), 8000)
    const peakIn = (from: number, to: number) => {
      let p = 0
      for (let i = Math.floor(out.length * from); i < Math.floor(out.length * to); i++)
        p = Math.max(p, Math.abs(out[i] ?? 0))
      return p
    }
    expect(peakIn(0.55, 0.75)).toBeGreaterThan(peakIn(0, 0.15) * 4)
    expect(peakIn(0.55, 0.75)).toBeGreaterThan(peakIn(0.9, 1) * 4)
  })

  test('a nearer jingle is louder than a far one with the same plan', () => {
    const peak = (level: number) => {
      let p = 0
      for (const v of renderJingle(planJingle(seeded(7), level), 22050)) p = Math.max(p, Math.abs(v))
      return p
    }
    expect(peak(0.12)).toBeGreaterThan(peak(0.04) * 2)
  })
})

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
  TUNES,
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

  test('every tune and voice: the notes in order, 9 to 16 seconds, quiet and without clipping', () => {
    for (let tune = 0; tune < TUNES.length; tune++) {
      for (const voice of ['glock', 'musicbox'] as const) {
        const j = planJingle(seeded(tune + 1), 0.1, tune, voice)
        expect(j.notes.length).toBeGreaterThan(8)
        expect(j.strikes.length).toBeGreaterThan(10)
        expect(j.length).toBeGreaterThan(9)
        expect(j.length).toBeLessThan(16.5)
        for (const [i, note] of j.notes.slice(1).entries())
          expect(note.at).toBeGreaterThan(j.notes[i]?.at ?? Number.NaN)
        for (const [i, strike] of j.strikes.slice(1).entries())
          expect(strike.at).toBeGreaterThanOrEqual(j.strikes[i]?.at ?? Number.NaN)
        const out = renderJingle(j, 8000)
        let peak = 0
        for (const v of out) peak = Math.max(peak, Math.abs(v))
        expect(peak).toBeGreaterThan(0.01)
        expect(peak).toBeLessThan(0.3)
      }
    }
  })

  test('Jingle Bells starts with its three E notes, E E E, E E E, E G C D E', () => {
    const j = planJingle(seeded(1), 0.1, 0, 'glock')
    const semis = j.notes.slice(0, 11).map(n => Math.round(12 * Math.log2(n.freq / 523.25)))
    expect(semis).toEqual([4, 4, 4, 4, 4, 4, 4, 7, 0, 2, 4])
  })

  test('the sleigh comes from far, is nearest while the tune plays and goes away', () => {
    const j = planJingle(seeded(3), 0.1, 0, 'glock')
    expect(nearness(0, j)).toBe(0)
    expect(nearness(j.length, j)).toBe(0)
    expect(nearness((j.tuneStart + j.tuneEnd) / 2, j)).toBe(1)
    expect(nearness(0.3, j)).toBeLessThan(0.1)
  })

  test('a nearer jingle is louder than a far one with the same plan', () => {
    const peak = (level: number) => {
      let p = 0
      for (const v of renderJingle(planJingle(seeded(7), level, 0, 'glock'), 8000)) p = Math.max(p, Math.abs(v))
      return p
    }
    expect(peak(0.12)).toBeGreaterThan(peak(0.04) * 2)
  })
})

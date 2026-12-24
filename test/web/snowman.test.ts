// Who a snowman is, how he fits the page and how he melts (#1414).
import { expect, test } from 'bun:test'
import { WINTER_STRINGS } from '../../src/core/i18n/winter-strings.ts'
import { figureOf, kept, LINES, LOOKS, lookOf, pickLook, poseOf, randOf } from '../../web/src/models/snowman.ts'

test('every character has all his lines in both languages, and the tables have the same keys', () => {
  const { en, ru } = WINTER_STRINGS
  expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort())
  for (const look of LOOKS)
    for (let line = 1; line <= LINES; line++)
      for (const table of [en, ru]) expect((table as Record<string, string>)[`man.${look.id}.${line}`]).toBeTruthy()
  // A bubble over the floor: one or two short lines, plain punctuation.
  for (const text of [...Object.values(en), ...Object.values(ru)]) {
    expect(text.length).toBeLessThanOrEqual(80)
    expect(text).not.toMatch(/[\u2013\u2014]/)
  }
})

test('the next one is somebody else while there is somebody else', () => {
  expect(new Set(LOOKS.map(l => l.id)).size).toBe(LOOKS.length)
  const all = LOOKS.map(l => l.id)
  const picked: string[] = []
  for (let i = 0; i < all.length; i++) picked.push(pickLook(() => 0.999, picked))
  expect([...picked].sort()).toEqual([...all].sort())
  expect(all).toContain(pickLook(() => 0.5, all))
  // One from a newer version is drawn plain, not left out.
  expect(lookOf('astronaut')).toBe(LOOKS[0] as (typeof LOOKS)[number])
})

test('he fits under a card that hangs low, and keeps his size where there is room', () => {
  const tall = figureOf([34, 34, 34])
  expect(tall.scale).toBe(1)
  expect(tall.at[0]).toBeLessThan(tall.at[1])
  expect(tall.at[1]).toBeLessThan(tall.at[2])
  const low = figureOf([34, 34, 34], 120)
  expect((low.high + 34) * low.scale).toBeLessThanOrEqual(120)
  expect(figureOf([34, 34, 34], 0).scale).toBe(0.4)
  expect(kept(17.3)).toBe(17.5)
})

test('he looks and leans the same on every device, sinks as he melts and ends as a puddle', () => {
  expect([randOf('abcd')(), randOf('abcd')()]).toEqual([randOf('abcd')(), randOf('abcd')()])
  expect(randOf('abcd')()).not.toBe(randOf('abce')())
  const steps = [0, 0.2, 0.5, 0.8, 0.99].map(m => poseOf('abcd', m))
  expect(steps[0]).toMatchObject({ wide: 1, tall: 1, puddle: 0, gone: false })
  expect(Math.abs(steps[0]?.lean ?? 1)).toBe(0)
  for (let i = 1; i < steps.length; i++) {
    const [a, b] = [steps[i - 1], steps[i]] as [(typeof steps)[number], (typeof steps)[number]]
    expect(b.tall).toBeLessThan(a.tall)
    expect(b.puddle).toBeGreaterThan(a.puddle)
    expect(Math.sign(b.lean)).toBe(Math.sign(steps[4]?.lean ?? 0))
  }
  expect(poseOf('abcd', 1).gone).toBe(true)
})

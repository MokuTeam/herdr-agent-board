// Codex usage between computers (#1710, core/codex-limits.ts): what the master keeps of a node's word,
// and which reading it shows.
import { expect, test } from 'bun:test'
import { type BoardCodexLimit, codexLimitsOf, pickCodexLimits } from '../../src/core/codex-limits.ts'

const NOW = Date.parse('2026-12-28T12:00:00Z')
const MIN = 60_000
const reading = (used: number, age = 0, more: Partial<BoardCodexLimit> = {}): BoardCodexLimit => ({
  profile: 'default',
  observedAt: NOW - age,
  windows: [{ minutes: 10080, usedPercentage: used, resetsAt: NOW + 60 * MIN }],
  stale: false,
  ...more,
})

test("a node's readings pass whole; one gone old on the way is marked", () => {
  const both = [reading(12), reading(40, MIN, { profile: 'dedicated' })]
  expect(codexLimitsOf(JSON.parse(JSON.stringify(both)), NOW)).toEqual(both)
  expect(codexLimitsOf([reading(12, 31 * MIN)], NOW)[0]?.stale).toBe(true)
})

test('what is not a reading is left out, field by field', () => {
  for (const raw of [undefined, null, {}, 'x', [], [null], [reading(12, -5 * MIN)], [{ ...reading(12), profile: 'x' }]])
    expect(codexLimitsOf(raw, NOW)).toEqual([])
  for (const observedAt of [null, '1', 0, Number.NaN, 9e15])
    expect(codexLimitsOf([{ ...reading(12), observedAt }], NOW)).toEqual([])
  for (const windows of [
    null,
    [],
    [null],
    [{ minutes: 60, usedPercentage: 1 }],
    [{ minutes: 300, usedPercentage: 101 }],
  ])
    expect(codexLimitsOf([{ ...reading(12), windows }], NOW)).toEqual([])
  const row = {
    ...reading(12),
    path: '/secret',
    windows: [{ minutes: 300, usedPercentage: 5, resetsAt: 'soon', x: 1 }],
  }
  expect(codexLimitsOf([row, reading(99)], NOW)).toEqual([
    { ...reading(12), windows: [{ minutes: 300, usedPercentage: 5, resetsAt: null }] },
  ])
})

test('the freshest reading of each home, whole; none anywhere gives none', () => {
  const here = reading(80, 10 * MIN)
  const there = reading(12, MIN)
  const dedicated = reading(3, 40 * MIN, { profile: 'dedicated' })
  expect(pickCodexLimits([[here], undefined, [there, dedicated]], NOW)).toEqual([there, { ...dedicated, stale: true }])
  expect(pickCodexLimits([[there], [here]], NOW)).toEqual([there])
  expect(pickCodexLimits([[], undefined], NOW)).toEqual([])
})

test("this computer's own readings alone come out as they went in", () => {
  const own = [reading(12), reading(3, 40 * MIN, { profile: 'dedicated', stale: true })]
  expect(JSON.stringify(pickCodexLimits([own], NOW))).toBe(JSON.stringify(own))
})

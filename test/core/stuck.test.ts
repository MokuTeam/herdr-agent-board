// A session that does not take what is due for it (#1389), on its own: when a stretch is to be said,
// since when and why, what the card shows, and which session on the board the picked one is.
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import {
  alertToOf,
  dayOn,
  pickedOn,
  STUCK_MS,
  sayable,
  sessionRefOf,
  stretchFields,
  stretchOf,
  stuckOn,
  stuckWhy,
  withLimit,
  withoutStretch,
} from '../../src/core/stuck.ts'
import type { Item } from '../../src/core/types.ts'

const entry = (extra: Record<string, unknown> = {}): ScheduleEntry => ({
  id: 'aaaaaa',
  key: 's1',
  text: 'private words',
  next: 1000,
  ...extra,
})
const at = { now: 50_000, step: 15_000, limit: STUCK_MS }

test('a line on what waits ends with how long the board tries, in hours and minutes', () => {
  expect(withLimit('It waits', 240 * 60_000, translator('en'))).toBe(
    'It waits. What is not taken after 4 h is given up',
  )
  expect(withLimit('It failed.', 90 * 60_000, translator('en'))).toBe(
    'It failed. What is not taken after 1 h 30 min is given up',
  )
  expect(withLimit('Ждёт', 45 * 60_000, translator('ru'))).toBe('Ждёт. Что не доставлено за 45 мин, доска снимает')
})

describe('a stretch', () => {
  test('counts the time watched, not the clock, and is to be said past the limit', () => {
    expect(stretchFields(entry(), 'dialog', { ...at, step: 0 })).toEqual({
      stuckSince: 50_000,
      stuckFor: 0,
      stuckWhy: 'dialog',
    })
    const later = entry({ stuckSince: 50_000, stuckFor: STUCK_MS - 15_000, stuckWhy: 'dialog' })
    expect(stretchOf([later], STUCK_MS)).toBeNull()
    const over = entry({ ...later, ...stretchFields(later, 'draft', { ...at, now: 90_000 }) })
    expect(stretchOf([over], STUCK_MS)).toEqual({ since: 50_000, watched: STUCK_MS, why: 'draft', told: [] })
  })

  test('a wake that failed is to be said at once', () => {
    const failed = entry(stretchFields(entry(), 'Could not wake X: no', { ...at, step: 0, atOnce: true }))
    expect(stretchOf([failed], STUCK_MS)).toMatchObject({ since: 50_000, why: 'Could not wake X: no' })
  })

  test('at work, with tasks of its own or asleep on purpose: over', () => {
    for (const why of ['busy', 'tasks', 'asleep']) {
      const e = entry({ stuck: true, stuckSince: 1, stuckFor: STUCK_MS, stuckWhy: 'dialog', stuckTold: ['s2'] })
      const next = { ...e, ...stretchFields(e, why, at) }
      expect(stretchOf([next], STUCK_MS)).toBeNull()
      expect(JSON.parse(JSON.stringify(next))).toEqual(entry())
    }
  })

  test('of many entries: the first since, the last why, and everybody told in any of them', () => {
    const list = [
      entry({ stuckSince: 300, stuckFor: 10, stuckWhy: 'dialog', tried: 5, stuckTold: ['s2'] }),
      entry({ stuckSince: 200, stuckFor: STUCK_MS, stuckWhy: 'draft', tried: 9, stuckTold: ['s2', 's3'] }),
      // Told of the unsent text already (#1327).
      entry({ told: 1, from: { key: 's4', name: 'Fourth' } }),
    ]
    expect(stretchOf(list, STUCK_MS)).toEqual({
      since: 200,
      watched: STUCK_MS,
      why: 'draft',
      told: ['s2', 's3', 's4'],
    })
  })

  test('an entry moved, archived or sent leaves it behind, and nothing else', () => {
    const e = entry({ stuck: true, stuckSince: 1, stuckFor: 2, stuckWhy: 'dialog', stuckTold: [], cron: '0 9 * * *' })
    expect(withoutStretch(e)).toEqual(entry({ cron: '0 9 * * *' }))
  })
})

test('why, in words: the board’s own, a sentence as it is; herdr’s own error is never passed on', () => {
  const en = translator('en')
  expect(stuckWhy('dialog', en)).toBe('A dialog is open in its terminal')
  expect(stuckWhy('Could not wake X: {n} 50%', en)).toBe('Could not wake X: {n} 50%')
  expect(sayable('draft')).toBe('draft')
  expect(stuckWhy(sayable('agent prompt p1 "private words": pipe closed'), en)).not.toContain('private')
  for (const lang of ['en', 'ru'] as const)
    for (const word of ['dialog', 'draft', 'gone', 'wake', 'node', 'other'])
      expect(stuckWhy(word, translator(lang))).not.toContain('sched.')
})

test('the card: only its own entries once said, not those that wait for a device', () => {
  const said = { stuck: true, stuckSince: 700, stuckWhy: 'dialog' }
  expect(stuckOn([entry(said), entry({ ...said, stuckSince: 600 }), entry()], 's1')).toEqual({
    n: 2,
    since: 600,
    why: 'dialog',
  })
  expect(stuckOn([entry({ ...said, key: 's2' }), entry({ ...said, why: 'node-offline' })], 's1')).toBeNull()
  expect(stuckOn([entry({ stuckSince: 700, stuckWhy: 'dialog' })], 's1')).toBeNull()
})

test('the picked session: by its key, by the card that followed it, by a name only one has', () => {
  const items = [
    { key: 's1', name: 'Atlas' },
    { key: 's2', name: 'Ben', chain: [{ session: 's0' }] },
    { key: 's3', name: 'Twin' },
    { key: '@server-1:s4', name: 'Twin' },
  ] as Item[]
  const key = (ref: { key: string; name: string } | undefined) => pickedOn(ref, items)?.key
  expect(key({ key: 's1', name: 'Renamed' })).toBe('s1')
  expect(key({ key: '@server-1:s4', name: 'Twin' })).toBe('@server-1:s4')
  expect(key({ key: 's0', name: 'Renamed' })).toBe('s2')
  expect(key({ key: 'gone', name: 'Atlas' })).toBe('s1')
  expect(key({ key: 'gone', name: 'Twin' })).toBeUndefined()
  expect(key({ key: 'gone', name: 'Nobody' })).toBeUndefined()
  expect(key(undefined)).toBeUndefined()
  for (const bad of [null, 's1', {}, { key: '', name: 'x' }, { key: 's1' }, { key: 1, name: 'x' }])
    expect(sessionRefOf(bad)).toBeNull()
  expect(sessionRefOf({ key: 's1', name: 'Проект 50%', more: 1 })).toEqual({ key: 's1', name: 'Проект 50%' })
})

test('who hears beside the senders: a session, or the day’s (#1447); anything else is nobody', () => {
  expect(alertToOf('day')).toBe('day')
  expect(alertToOf({ key: 's1', name: 'Atlas', more: 1 })).toEqual({ key: 's1', name: 'Atlas' })
  for (const bad of [undefined, null, 'Day', 'today', 1, true, ['day'], {}, { key: 'day' }])
    expect(alertToOf(bad)).toBeNull()
})

test('the day’s session: this computer’s, else an online device’s, never the last one seen on another (#1447)', () => {
  const own = { key: 'a1', day: true as const }
  const away = { key: '@server-1:b2', day: true as const }
  const other = { key: '@server-2:c3', day: true as const }
  const plain = { key: 'd4' }
  const at = (items: { key: string; day?: true; dayAway?: true }[], ...online: string[]) =>
    dayOn(items, d => online.includes(d))?.key
  expect(at([plain, away, own], 'server-1')).toBe('a1')
  expect(at([own])).toBe('a1')
  expect(at([away, plain, other], 'server-2')).toBe('@server-2:c3')
  expect(at([away, other])).toBeUndefined()
  expect(at([plain], 'server-1')).toBeUndefined()
  // One that does not run now (#1498) gives way to one that does.
  expect(at([{ ...own, dayAway: true }, away], 'server-1')).toBe('@server-1:b2')
  expect(at([{ ...own, dayAway: true }])).toBeUndefined()
})

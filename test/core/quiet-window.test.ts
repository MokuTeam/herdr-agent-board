import { expect, test } from 'bun:test'
import {
  inQuietWindow,
  type QuietWindow,
  quietWindowEndAfter,
  quietWindowOf,
  quietWindowView,
} from '../../src/core/quiet-window.ts'

const BERLIN: QuietWindow = { start: '23:00', end: '08:00', timeZone: 'Europe/Berlin' }
const at = (iso: string): number => Date.parse(iso)

test('a window across midnight, in its own time zone (winter and summer time)', () => {
  expect(inQuietWindow(BERLIN, at('2026-01-15T22:30:00Z'))).toBe(true) // 23:30 CET
  expect(inQuietWindow(BERLIN, at('2026-01-15T06:59:00Z'))).toBe(true) // 07:59 CET
  expect(inQuietWindow(BERLIN, at('2026-01-15T07:00:00Z'))).toBe(false) // 08:00 CET: over
  expect(inQuietWindow(BERLIN, at('2026-01-15T21:59:00Z'))).toBe(false) // 22:59 CET
  expect(inQuietWindow(BERLIN, at('2026-07-15T21:00:00Z'))).toBe(true) // 23:00 CEST
  expect(inQuietWindow(BERLIN, at('2026-07-15T20:59:00Z'))).toBe(false) // 22:59 CEST
  expect(inQuietWindow(BERLIN, at('2026-07-15T05:30:00Z'))).toBe(true) // 07:30 CEST
})

test('a window within one day; start equal to end is no window', () => {
  const lunch: QuietWindow = { start: '12:00', end: '13:00', timeZone: 'UTC' }
  expect(inQuietWindow(lunch, at('2026-03-01T12:30:00Z'))).toBe(true)
  expect(inQuietWindow(lunch, at('2026-03-01T13:00:00Z'))).toBe(false)
  expect(inQuietWindow({ ...lunch, end: '12:00' }, at('2026-03-01T12:00:00Z'))).toBe(false)
})

test('config: none, a window, or why it is not one', () => {
  expect(quietWindowOf(undefined)).toBeNull()
  expect(quietWindowOf(false)).toBeNull()
  expect(quietWindowOf(null)).toBeNull()
  expect(quietWindowOf({ start: '23:00', end: '08:00', timeZone: 'Europe/Berlin' })).toEqual({ window: BERLIN })
  expect(quietWindowOf({ start: '23:00', end: '8:00' })).toEqual({ error: 'start and end must be HH:MM (24-hour)' })
  expect(quietWindowOf({ start: '23:00', end: '08:00', timeZone: 'Mars/Olympus' })).toEqual({
    error: 'unknown time zone Mars/Olympus',
  })
  expect(quietWindowOf('23-08')).toEqual({ error: 'not an object' })
  const local = quietWindowOf({ start: '23:00', end: '08:00' })
  expect(local && 'window' in local && local.window.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
})

test('what Settings shows: on with its values, off with 23:00 to 08:00 in this zone, a bad one flagged', () => {
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  expect(quietWindowView(undefined)).toEqual({
    on: false,
    start: '23:00',
    end: '08:00',
    timeZone: here,
    localZone: here,
  })
  expect(quietWindowView(BERLIN)).toEqual({ on: true, ...BERLIN, localZone: here })
  expect(quietWindowView({ start: '22:00', end: '07:00' })).toEqual({
    on: true,
    start: '22:00',
    end: '07:00',
    timeZone: here,
    localZone: here,
  })
  expect(quietWindowView({ ...BERLIN, timeZone: 'Mars/Olympus' })).toEqual({
    on: false,
    start: '23:00',
    end: '08:00',
    timeZone: here,
    localZone: here,
    error: true,
  })
})

test('the first end of the window after an instant, in its own zone and across a change of the clock', () => {
  const endAfter = (w: QuietWindow, s: string) => {
    const end = quietWindowEndAfter(w, at(s))
    return end === null ? null : new Date(end).toISOString()
  }
  expect(endAfter(BERLIN, '2026-01-15T22:30:00Z')).toBe('2026-01-16T07:00:00.000Z')
  expect(endAfter(BERLIN, '2026-01-16T06:59:59Z')).toBe('2026-01-16T07:00:00.000Z')
  expect(endAfter(BERLIN, '2026-01-16T07:00:00Z')).toBe('2026-01-17T07:00:00.000Z')
  // The night the clock goes forward (28 to 29 March 2026).
  expect(endAfter(BERLIN, '2026-03-28T22:30:00Z')).toBe('2026-03-29T06:00:00.000Z')
  expect(endAfter({ ...BERLIN, end: BERLIN.start }, '2026-01-15T22:30:00Z')).toBeNull()
})

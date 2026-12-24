// The start gate's rule (src/core/start-gate.ts, #1207): config.json's `starts`, which tickets still
// count, whether one may begin or why it waits, and the words for that.
import { expect, test } from 'bun:test'
import { LAUNCH_STRINGS } from '../../src/core/i18n/launch-strings.ts'
import {
  liveTickets,
  START_DEFAULTS,
  START_LEASE_MS,
  START_WAIT_MAX_SEC,
  type StartTicket,
  sameWait,
  startRuleOf,
  startTurn,
  turnText,
  waitOf,
  waitWords,
} from '../../src/core/start-gate.ts'

const NOW = Date.parse('2026-12-09T14:03:37Z')
const ticket = (id: string, at: number, o: Partial<StartTicket> = {}): StartTicket => ({
  id,
  kind: 'wake',
  name: id,
  pid: 100,
  at,
  ...o,
})
const room = { atOnce: 2, freeMb: 4000, warnMb: 2048 }

test('starts: the defaults, the bounds, and wrong types', () => {
  expect(START_DEFAULTS).toEqual({ atOnce: 2, waitSec: 40 })
  for (const raw of [undefined, null, false, [], 'x', {}]) expect(startRuleOf(raw)).toEqual(START_DEFAULTS)
  expect(startRuleOf({ atOnce: 0, waitSec: 10 })).toEqual({ atOnce: 0, waitSec: 10 })
  expect(startRuleOf({ atOnce: 50, waitSec: 600 })).toEqual({ atOnce: 50, waitSec: 600 })
  expect(startRuleOf({ atOnce: 51, waitSec: 601 })).toEqual(START_DEFAULTS)
  expect(startRuleOf({ atOnce: -1, waitSec: 9 })).toEqual(START_DEFAULTS)
  expect(startRuleOf({ atOnce: 1.5, waitSec: '60' })).toEqual(START_DEFAULTS)
  expect(startRuleOf({ atOnce: 3 })).toEqual({ atOnce: 3, waitSec: 40 })
})

test('the tickets that count: their process runs, a turn not held past the lease, in the order asked', () => {
  const alive = (pid: number): boolean => pid !== 999
  const list = [
    ticket('c', NOW - 1000),
    ticket('gone', NOW - 5000, { pid: 999 }),
    ticket('held-long', NOW - START_LEASE_MS - 10, { since: NOW - START_LEASE_MS }),
    ticket('held', NOW - 3000, { since: NOW - START_LEASE_MS + 1 }),
    ticket('b', NOW - 1000),
    ticket('a', NOW - 2000),
  ]
  expect(liveTickets(list, NOW, alive).map(t => t.id)).toEqual(['held', 'a', 'b', 'c'])
  // A waiting one counts until no one could still be waiting that long (its pid another's since).
  const longest = START_WAIT_MAX_SEC * 1000 + 60_000
  expect(liveTickets([ticket('old', NOW - longest + 1)], NOW, alive).map(t => t.id)).toEqual(['old'])
  expect(liveTickets([ticket('older', NOW - longest)], NOW, alive)).toEqual([])
})

test('a turn: the slots all taken, memory under the warn level, others ahead, or none of those', () => {
  const me = ticket('me', NOW)
  // Room, no one ahead: it begins.
  expect(startTurn([me], 'me', room)).toBeNull()
  // Two under way, two at most: it waits for a slot; its own running ticket is not counted.
  const two = [ticket('r1', NOW - 9, { since: NOW - 5 }), ticket('r2', NOW - 8, { since: NOW - 4 }), me]
  expect(startTurn(two, 'me', room)).toEqual({ kind: 'starts', running: 2, max: 2 })
  expect(startTurn(two, 'r2', room)).toBeNull()
  // No limit: atOnce 0.
  expect(startTurn(two, 'me', { ...room, atOnce: 0 })).toBeNull()
  // Memory under the guard's warn level: it waits; the guard off (warn null) or memory unknown: it begins.
  expect(startTurn([me], 'me', { ...room, freeMb: 812 })).toEqual({ kind: 'memory', freeMb: 812, needMb: 2048 })
  expect(startTurn([me], 'me', { ...room, freeMb: 2048 })).toBeNull()
  expect(startTurn([me], 'me', { ...room, freeMb: 812, warnMb: null })).toBeNull()
  expect(startTurn([me], 'me', { ...room, freeMb: null })).toBeNull()
  // Slots before memory: the first reason that holds it.
  expect(startTurn(two, 'me', { ...room, freeMb: 812 })).toEqual({ kind: 'starts', running: 2, max: 2 })
  // Two that asked before it still wait: it waits behind them, in order.
  const queue = [ticket('first', NOW - 2), ticket('second', NOW - 1), me]
  expect(startTurn(queue, 'me', room)).toEqual({ kind: 'order', ahead: 2 })
  expect(startTurn(queue, 'second', room)).toEqual({ kind: 'order', ahead: 1 })
  expect(startTurn(queue, 'first', room)).toBeNull()
})

test('one turn per session at a time: its second wake waits for the first, and holds up no one behind it', () => {
  const under = ticket('r1', NOW - 9, { since: NOW - 5, session: 'sid-a' })
  const again = ticket('again', NOW - 4, { session: 'sid-a' })
  const other = ticket('other', NOW - 3, { session: 'sid-b' })
  const plain = ticket('plain', NOW - 2)
  const all = [under, again, other, plain]
  // A slot is free, and with no limit too: it waits all the same.
  expect(startTurn(all, 'again', room)).toEqual({ kind: 'order', ahead: 1 })
  expect(startTurn(all, 'again', { ...room, atOnce: 0 })).toEqual({ kind: 'order', ahead: 1 })
  expect(startTurn(all, 'other', room)).toBeNull()
  // One without a session is nobody's second; it waits behind the one of another session only.
  expect(startTurn(all, 'plain', room)).toEqual({ kind: 'order', ahead: 1 })
  expect(startTurn([ticket('r2', NOW - 9, { since: NOW - 5 }), plain], 'plain', room)).toBeNull()
  // The first ended: its turn.
  expect(startTurn([again, other, plain], 'again', room)).toBeNull()
})

test('why it waits, in a line and in the page’s words in both languages', () => {
  expect(waitWords({ kind: 'memory', freeMb: 812, needMb: 2048 })).toBe(
    'waiting for memory: 812 MB free, the memory guard warns below 2048 MB',
  )
  expect(waitWords({ kind: 'starts', running: 2, max: 2 })).toBe(
    'waiting for a turn: 2 of 2 starts and wakes under way',
  )
  expect(waitWords({ kind: 'order', ahead: 3 })).toBe('waiting for a turn: 3 ahead in the queue')
  for (const lang of ['en', 'ru'] as const) {
    const strings = LAUNCH_STRINGS[lang]
    const t = (key: string, vars: Record<string, string | number> = {}): string => {
      const s = strings[key]
      if (typeof s !== 'string') throw new Error(`${lang}: no ${key}`)
      return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]))
    }
    expect(t('launch.step.queue')).not.toBe('')
    const memory = turnText({ kind: 'memory', freeMb: 812, needMb: 2048 }, t)
    expect(memory).toContain('812')
    expect(memory).toContain('2048')
    expect(turnText({ kind: 'starts', running: 2, max: 3 }, t)).toMatch(/2.*3/)
    expect(turnText({ kind: 'order', ahead: 4 }, t)).toContain('4')
  }
})

test('the same wait: free memory within 100 MB is the same; another kind, figure or level is not', () => {
  const mem = (freeMb: number, needMb = 2048) => ({ kind: 'memory' as const, freeMb, needMb })
  expect(sameWait(mem(812), mem(870))).toBe(true)
  expect(sameWait(mem(812), mem(760))).toBe(true)
  expect(sameWait(mem(812), mem(912))).toBe(false)
  expect(sameWait(mem(812), mem(812, 3072))).toBe(false)
  expect(sameWait({ kind: 'starts', running: 2, max: 2 }, { kind: 'starts', running: 2, max: 2 })).toBe(true)
  expect(sameWait({ kind: 'starts', running: 2, max: 2 }, { kind: 'starts', running: 2, max: 3 })).toBe(false)
  expect(sameWait({ kind: 'order', ahead: 1 }, { kind: 'order', ahead: 2 })).toBe(false)
  expect(sameWait({ kind: 'order', ahead: 1 }, mem(812))).toBe(false)
  expect(sameWait(null, mem(812))).toBe(false)
})

test('a wait read back from a ticket or a device: only the three shapes, with numbers', () => {
  expect(waitOf({ kind: 'memory', freeMb: 812, needMb: 2048, extra: 1 })).toEqual({
    kind: 'memory',
    freeMb: 812,
    needMb: 2048,
  })
  expect(waitOf({ kind: 'starts', running: 2, max: 2 })).toEqual({ kind: 'starts', running: 2, max: 2 })
  expect(waitOf({ kind: 'order', ahead: 3 })).toEqual({ kind: 'order', ahead: 3 })
  for (const bad of [
    null,
    'memory',
    { kind: 'memory', freeMb: '812', needMb: 2048 },
    { kind: 'order' },
    { kind: 'x', ahead: 1 },
  ])
    expect(waitOf(bad)).toBeNull()
})

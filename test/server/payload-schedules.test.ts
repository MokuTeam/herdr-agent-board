// The payload's schedule (#1463): its text is made again only when an entry changed, and what changed
// is in the very next payload.
import { expect, spyOn, test } from 'bun:test'
import { addEntry, addWatch, listEntries, removeEntry, updateEntry } from '../../src/adapters/schedule-store.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { Config } from '../../src/core/types.ts'
import { createBoardState, listText } from '../../src/server/board-state.ts'
import type { Deps } from '../../src/services/deps.ts'
import type { Launches } from '../../src/services/launch/launches.ts'
import type { NodeAggregate } from '../../src/services/nodes/aggregate.ts'
import { scheduleGroups } from '../../web/src/models/schedule.ts'
import { isolatedHome } from '../support/env.ts'

test('a list’s text is what JSON.stringify gives, made again only for a change', () => {
  const text = listText()
  const probe = { cmd: 'false', every: [1, 2] }
  const lists: object[][] = [
    [],
    [{ id: 'a', text: 'ждёт 50% "x"\n', next: 5 }],
    [{ id: 'a', text: 'ждёт 50% "x"\n', next: 6 }],
    [{ id: 'a', text: 'ждёт 50% "y"\n', next: 6 }],
    [{ id: 'a', next: 6, text: 'ждёт 50% "y"\n' }],
    [{ id: 'a', next: 6, text: 'ждёт 50% "y"\n', probe }],
    [{ id: 'a', next: 6, text: 'ждёт 50% "y"\n', probe: { ...probe, cmd: 'true' } }],
    [{ id: 'a', next: 6, why: undefined }],
    [{ id: 'a', next: 6, why: null }],
    [{ id: 'a', next: 6 }, { id: 'b' }],
    [{ id: 'b' }, { id: 'a', next: 6 }],
    [{ id: 'b' }],
    [],
  ]
  for (const list of lists) {
    const wanted = JSON.stringify(list)
    expect(text(list)).toBe(wanted)
    const spy = spyOn(JSON, 'stringify')
    // The same entries in objects of their own, as the store hands them out.
    const again = text(list.map(e => ({ ...e })))
    const made = spy.mock.calls.length
    spy.mockRestore()
    expect([again, made]).toEqual([wanted, 0])
  }
})

/** A board's state over a schedule of its own folder; `more`: its config's features, `nodes`: a master's. */
function boardOver(push: (payload: string) => void, more: Partial<Config> = {}, nodes?: () => NodeAggregate) {
  isolatedHome()
  const cfg = { categories: [], port: 1, ...more } as unknown as Config
  const usage = {
    context: { available: false, observedAt: null, source: null },
    limits: { available: false, observedAt: null, source: '', sessionAccountVerified: false },
  }
  const deps = {
    cfg,
    log: () => {},
    profiles: () => ({ list: [], inherited: null, inheritedDir: '/x' }),
    homes: { forDir: () => ({ localUsage: () => usage }) },
  } as unknown as Deps
  const launches = {
    decorate: <T>(x: T) => x,
    list: () => [],
    shown: () => [],
    observe: () => {},
  } as unknown as Launches
  return createBoardState({ deps, launches, version: () => '1', push, ...(nodes && { nodes }) })
}

test('an entry added, changed or gone is in the next payload, and only then do the live pages get one', () => {
  const pushed: string[] = []
  const state = boardOver(p => pushed.push(p))
  const shown = () => {
    state.publish()
    const got = JSON.parse(state.payload()) as BoardPayload
    return [got.schedules.map(e => [e.text, e.next]), pushed.length]
  }
  expect(shown()).toEqual([[], 1])
  const at = Date.now() + 1e8
  const e = addEntry({ key: 's1', text: 'первое "a"', next: at })
  expect(shown()).toEqual([[['первое "a"', at]], 2])
  expect(shown()).toEqual([[['первое "a"', at]], 2])
  updateEntry(e.id, cur => ({ ...cur, next: at + 1 }))
  expect(shown()).toEqual([[['первое "a"', at + 1]], 3])
  updateEntry(e.id, cur => ({ ...cur, text: 'первое "b"' }))
  expect(shown()).toEqual([[['первое "b"', at + 1]], 4])
  removeEntry(e.id)
  expect(shown()).toEqual([[], 5])
})

/** The schedule panel's groups for the board's next payload: each day's title and what is under it. */
function panel(state: ReturnType<typeof boardOver>, now: number): [day: string, texts: string[]][] {
  state.publish()
  const { schedules } = JSON.parse(state.payload()) as BoardPayload
  return scheduleGroups(schedules, now, translator('en')).map(g => [g.title, g.entries.map(e => e.entry.text)])
}
const NOON = new Date(2026, 10, 25, 12).getTime()
const HOUR = 3_600_000

test("a master's panel has its own and its nodes' entries by time, each day once (#1596)", () => {
  // As services/nodes/aggregate.ts gives them: one node's after the other's.
  const theirs = [
    ['server-1', 'one today', 2],
    ['server-1', 'one tomorrow', 26],
    ['server-2', 'two today', 1],
  ].map(([device, text, hours], i) => ({
    id: `@${device}:a1b2c${i}`,
    key: `@${device}:pane-1`,
    text,
    next: NOON + Number(hours) * HOUR,
    device,
  }))
  const nodes = { part: () => ({ items: [], launches: [], schedules: theirs, devices: [] }), find: () => undefined }
  const state = boardOver(
    () => {},
    {},
    () => nodes as unknown as NodeAggregate,
  )
  addEntry({ key: 's1', text: 'own today', next: NOON + 3 * HOUR })
  addEntry({ key: 's1', text: 'own tomorrow', next: NOON + 25 * HOUR })
  expect(panel(state, NOON)).toEqual([
    ['Today', ['two today', 'one today', 'own today']],
    ['Tomorrow', ['own tomorrow', 'one tomorrow']],
  ])
})

test("a board without nodes: its entries as they were, a watch's next check among them by its time (#1596)", () => {
  const state = boardOver(() => {}, { watches: true } as Partial<Config>)
  for (const [text, hours] of [
    ['tomorrow', 25],
    ['a today', 2],
    ['b today', 2],
  ] as const)
    addEntry({ key: 's1', text, next: NOON + hours * HOUR })
  // Two at one time stay as the store has them.
  const [first, second, last] = listEntries().map(e => e.text)
  expect(panel(state, NOON)).toEqual([
    ['Today', [first, second]],
    ['Tomorrow', [last]],
  ] as [string, string[]][])
  addWatch({
    key: 's1',
    text: 'the build',
    next: NOON + HOUR,
    probe: { cmd: 'false', everyMs: HOUR, timeoutMs: 1000 },
  })
  expect(panel(state, NOON)).toEqual([
    ['Today', ['the build', first, second]],
    ['Tomorrow', [last]],
  ] as [string, string[]][])
})

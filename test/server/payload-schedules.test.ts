// The payload's schedule (#1463): its text is made again only when an entry changed, and what changed
// is in the very next payload.
import { expect, spyOn, test } from 'bun:test'
import { addEntry, removeEntry, updateEntry } from '../../src/adapters/schedule-store.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { Config } from '../../src/core/types.ts'
import { createBoardState, listText } from '../../src/server/board-state.ts'
import type { Deps } from '../../src/services/deps.ts'
import type { Launches } from '../../src/services/launch/launches.ts'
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

test('an entry added, changed or gone is in the next payload, and only then do the live pages get one', () => {
  isolatedHome()
  const cfg = { categories: [], port: 1 } as unknown as Config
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
  const pushed: string[] = []
  const state = createBoardState({ deps, launches, version: () => '1', push: p => pushed.push(p) })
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

// Sub-lanes (#1251): the switch, the "lane/sub" word, what a card gets of a lane's write, and how
// `board list` and `board cats` show them. With the switch off nothing of them shows.
import { beforeEach, describe, expect, test } from 'bun:test'
import { formatListLines, laneList } from '../../src/core/board-list.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { useLanguage } from '../../src/core/lang.ts'
import { laneLabel, SUB_ID, splitLane, subId, subLanePatch, subLanesOn } from '../../src/core/sub-lanes.ts'
import type { Config, Item } from '../../src/core/types.ts'

beforeEach(() => {
  useLanguage('en')
})

describe('the switch and the word', () => {
  test('on with true or an object without on: false; off otherwise', () => {
    for (const on of [true, {}, { on: true }, { colors: 'x' }]) expect(subLanesOn({ subLanes: on })).toBe(true)
    for (const off of [undefined, null, false, 'yes', 1, [], { on: false }])
      expect(subLanesOn({ subLanes: off })).toBe(false)
    expect(subLanesOn(null)).toBe(false)
    expect(subLanesOn(undefined)).toBe(false)
  })

  test('splitLane at the first slash; subId only for a sub-lane id; laneLabel', () => {
    expect(splitLane('acme')).toEqual({ lane: 'acme' })
    expect(splitLane('acme/ui')).toEqual({ lane: 'acme', sub: 'ui' })
    expect(splitLane('acme/')).toEqual({ lane: 'acme' })
    expect(splitLane('acme/ ui ')).toEqual({ lane: 'acme', sub: 'ui' })
    expect(splitLane('a/b/c')).toEqual({ lane: 'a', sub: 'b/c' })
    expect(subId(' UI ')).toBe('ui')
    for (const bad of [undefined, null, 3, '', '-x', 'a b', 'a/b', 'x'.repeat(33)]) expect(subId(bad)).toBeUndefined()
    expect(SUB_ID.test('case-14404')).toBe(true)
    expect(laneLabel('acme', 'ui')).toBe('acme/ui')
    expect(laneLabel('acme')).toBe('acme')
    expect(laneLabel('acme', null)).toBe('acme')
  })

  test("subLanePatch: a named sub-lane; '' clears one only from another lane; undefined (off) nothing", () => {
    expect(subLanePatch('ui', 'acme', null)).toEqual({ subLane: 'ui' })
    expect(subLanePatch('', 'acme', { category: 'beta', subLane: 'x' })).toEqual({ subLane: '' })
    expect(subLanePatch('', 'acme', { category: 'acme', subLane: 'x' })).toEqual({})
    expect(subLanePatch('', 'acme', { category: 'beta' })).toEqual({})
    expect(subLanePatch('', 'acme', null)).toEqual({})
    expect(subLanePatch(undefined, 'acme', { category: 'beta', subLane: 'x' })).toEqual({})
  })
})

describe('board list and board cats', () => {
  const cfg: Config = {
    ...DEFAULT_CONFIG,
    categories: [
      { id: 'acme', title: 'Acme', color: 'blue', paths: [], subLanes: [{ id: 'ui' }, { id: 'api', title: 'API' }] },
      { id: 'other', title: 'Other', color: 'gray', paths: [] },
    ],
  }
  const item = (key: string, fields: Partial<Item> = {}): Item => ({
    key,
    session: null,
    pane: null,
    workspace: null,
    cwd: '',
    status: 'idle',
    name: key,
    autoName: key,
    category: 'acme',
    categorySet: true,
    column: 'idle',
    attention: '',
    ...fields,
  })

  test('a session with a sub-lane prints [lane/sub]; one without prints its lane as before', () => {
    const lines = formatListLines([item('one', { subLane: 'ui' }), item('two')], cfg, { now: 0 })
    expect(lines).toEqual(['one [acme/ui] Idle', 'two [acme] Idle'])
  })

  test("cats lists each lane's sub-lanes only while they are on", () => {
    expect(laneList(cfg, false)).toBe('acme (Acme), other (Other)')
    expect(laneList(cfg, true)).toBe('acme (Acme; acme/ui, acme/api), other (Other)')
  })
})

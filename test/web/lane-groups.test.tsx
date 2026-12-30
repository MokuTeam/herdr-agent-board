import { expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory } from '../../src/core/payload.ts'
import { Lanes } from '../../web/src/components/Lanes.tsx'
import { lanesOf } from '../../web/src/models/board-view.ts'
import { type LanePicks, lanesText, litLanes } from '../../web/src/models/lane-picks.ts'
import { formStart } from '../../web/src/models/launch-form.ts'
import { attentionCount, columnHeads, laneOptions } from '../../web/src/models/toolbar.ts'
import { boardUi, initialUi } from '../../web/src/state/board-ui.ts'
import { board, item, renderInBoard } from './support/board.tsx'
import { findAll, hasClass } from './support/markup.ts'

const lane = (id: string, group?: string): BoardCategory => ({
  id,
  title: id,
  paths: [],
  color: '#123456',
  colorName: 'blue',
  configured: true,
  fallback: false,
  ...(group && { group }),
})
const categories = [lane('fir', 'Forest'), lane('mist'), lane('rose', 'Цветы 100%'), lane('oak', 'Forest')]
const items = categories.map(({ id }) => item({ key: id, category: id, column: id === 'fir' ? 'work' : 'me' }))
const of = (i: (typeof items)[number]) => i.category
const row = (filter: LanePicks, cats = categories) => laneOptions(cats, items, filter, of, translator('en'))
const initial = (stored = 'all') => initialUi((key, fallback) => (key === 'board.filter' ? stored : fallback))
const pick = (group: string) => boardUi(initial(), { type: 'pickGroup', group, categories })
const settle = (stored: string, cats: BoardCategory[]) =>
  boardUi(initial(stored), { type: 'settle', categories: cats, items, now: 1 }).filter

test('a group occupies its first lane’s place, including beside a lane without one', () => {
  expect(row([]).map(o => o.title)).toEqual(['All', 'Forest', 'mist', 'Цветы 100%'])
  expect(
    row(
      [],
      categories.map(c => lane(c.id)),
    ).map(o => o.id),
  ).toEqual(['all', 'fir', 'mist', 'rose', 'oak'])
})

test('one pick drives Next and launch, opens its lanes and leaves the other group’s waiting count visible', () => {
  const ui = pick('Forest')
  expect([...ui.filter]).toEqual(['fir', 'oak'])
  expect(formStart({}, null, { items, filter: ui.filter })).toMatchObject({ category: 'fir', lanes: ['fir', 'oak'] })
  expect(attentionCount(items, ui.filter, of, {})).toBe(1)
  const options = row(ui.filter)
  expect(options.map(o => o.title)).toEqual(['All', 'Forest', 'fir', 'oak', 'mist', 'Цветы 100%'])
  const nodes = renderInBoard(<Lanes options={options} picked={ui.filter} onPick={() => {}} />, board(), 'ru')
  const badges = findAll(nodes, e => hasClass(e, 'lane-wait'))
  expect(badges.map(b => b.attrs.get('title'))).toEqual(['1 ждёт тебя', '1 ждёт тебя', '1 ждёт тебя'])
  const single = boardUi(ui, { type: 'toggleLane', id: 'oak' })
  expect(single.filter).toEqual(['oak'])
  expect(litLanes(single.filter)).toEqual(['oak'])
  expect(row(single.filter).map(o => o.id)).toContain('fir')
  expect(boardUi(ui, { type: 'toggleLane', id: 'all' }).filter).toEqual([])
  expect(lanesText(pick('Цветы 100%').filter)).not.toBe('rose')
})

test('only a named pick follows membership across reloads, edits, moves and removals', () => {
  const text = lanesText(pick('Forest').filter)
  const added = [...categories, lane('pine', 'Forest')]
  expect([...settle(text, added)]).toEqual(['fir', 'oak', 'pine'])
  expect(settle('["fir","oak"]', added)).toEqual(['fir', 'oak'])
  expect(settle('fir', added)).toEqual(['fir'])
  expect([...settle(text, [lane('fir', 'Park'), lane('oak', 'Forest')])]).toEqual(['oak'])
  expect([...settle(text, [lane('fir', 'Forest')])]).toEqual(['fir'])
  for (const cats of [[], [lane('fir')], [lane('fir', 'Pines')]]) {
    const missing = settle(text, cats)
    expect(litLanes(missing)).toEqual(['all'])
    expect(lanesText(missing)).toBe(text)
  }
})

test('a restarting node shows All until the main board sends the picked group again', () => {
  const stored = lanesText(pick('Forest').filter)
  const local = boardUi(initial(stored), { type: 'settle', categories: [lane('mist')], items, now: 1 })
  expect(local.filter).toHaveLength(0)
  expect(litLanes(local.filter)).toEqual(['all'])
  expect(lanesText(local.filter)).toBe(stored)
  const back = { type: 'settle', categories, items, now: 2 } as const
  const restored = boardUi(local, back)
  expect([...restored.filter]).toEqual(['fir', 'oak'])
  expect(litLanes(restored.filter)).toEqual(['group:Forest'])
  for (const id of ['all', 'mist']) {
    const chosen = boardUi(local, { type: 'toggleLane', id })
    expect(lanesText(boardUi(chosen, back).filter)).toBe(id)
  }
})

test('settling the same group in the same order preserves the filter and the entire UI state', () => {
  const ui = pick('Forest')
  const snapshot = { type: 'settle', items, now: 1, categories: structuredClone(categories) } as const
  const same = boardUi(ui, snapshot)
  expect(same.filter).toBe(ui.filter)
  expect(same).toBe(ui)
  const reordered = boardUi(ui, { ...snapshot, categories: [...categories].reverse() })
  expect([...reordered.filter]).toEqual(['oak', 'fir'])
  const absent = boardUi(ui, { ...snapshot, categories: [] })
  expect(boardUi(absent, { ...snapshot, categories: [] })).toBe(absent)
})

test('a stored sub-lane keeps its group open and still filters by sub-lane', () => {
  const cats = [{ ...lane('fir', 'Forest'), subLanes: [{ ...lane('cone'), title: 'Cone' }] }, ...categories.slice(1)]
  const ui = initial('fir/cone')
  expect(laneOptions(cats, items, ui.filter, of, translator('en'), () => '').map(o => o.id)).toEqual([
    'all',
    'group:Forest',
    'fir',
    'fir/cone',
    'oak',
    'mist',
    'group:Цветы 100%',
  ])
  expect(attentionCount(items, ui.filter, of, {}, () => '')).toBe(0)
})

test('the frame stops at the next lane, with separate group and member counts', () => {
  const waiting = [...items, item({ key: 'extra', category: 'fir', column: 'me' })]
  const options = laneOptions(categories, waiting, ['oak'], of, translator('en'))
  const nodes = renderInBoard(<Lanes options={options} picked={['oak']} onPick={() => {}} />, board())
  const frames = findAll(nodes, e => hasClass(e, 'lane-frame'))
  expect(frames).toHaveLength(1)
  const tabs = findAll(frames, e => e.attrs.has('data-id'))
  expect(tabs.map(b => b.attrs.get('data-id'))).toEqual(['group:Forest', 'fir', 'oak'])
  expect(tabs.map(b => b.attrs.get('aria-pressed'))).toEqual(['false', 'false', 'true'])
  expect(findAll(frames, e => hasClass(e, 'lane-wait')).map(b => b.attrs.get('title'))).toEqual([
    '2 need you',
    '1 needs you',
    '1 needs you',
  ])
})

test('pinned categories stay visible across picks and reloads without joining the filter', () => {
  const cats = categories.map(c => ({ ...c, alwaysShow: c.id === 'mist' || c.id === 'rose' }))
  const shown = (filter: LanePicks) =>
    lanesOf({ categories: cats, columns: [] }, items, filter, initial().moves)
      .filter(l => l.shown)
      .map(l => l.id)
  const forest = settle(lanesText(pick('Forest').filter), cats)
  expect(shown(forest)).toEqual(['fir', 'mist', 'rose', 'oak'])
  expect(shown(['fir'])).toEqual(['fir', 'mist', 'rose'])
  expect(shown(['fir', 'oak'])).toEqual(shown([]))
  expect(shown(pick('Цветы 100%').filter)).toEqual(['mist', 'rose'])
  expect(shown(['mist'])).toEqual(['mist'])
  expect(shown([])).toEqual(categories.map(c => c.id))
  expect(lanesText(forest)).toBe('{"group":"Forest"}')
  expect(formStart({}, null, { items, filter: forest })).toMatchObject({ category: 'fir', lanes: ['fir', 'oak'] })
  expect(attentionCount(items, forest, of, {}, undefined, cats)).toBe(3)
  expect(
    columnHeads([{ id: 'me' }], items, ['fir'], of, translator('en'), initial().moves, undefined, cats)[0],
  ).toMatchObject({ n: 2, vacant: false })
  const tabs = row(forest, cats)
  expect(tabs.map(o => o.id)).toEqual(['all', 'mist', 'rose', 'group:Forest', 'fir', 'oak', 'group:Цветы 100%'])
  expect(tabs.find(o => o.id === 'group:Forest')?.waiting).toBe(1)
  expect(row(pick('Цветы 100%').filter, cats).filter(o => o.id === 'rose')).toEqual([
    { id: 'rose', title: 'rose', n: 1, color: '#123456', alwaysShow: true },
  ])
})

test('a picked project frames its parts in either layout, including grouped projects and pins', () => {
  const parts = Array.from({ length: 13 }, (_, i) => lane(`p${i}`))
  const cards = parts.map(s => item({ key: s.id, category: 'fir', subLane: s.id }))
  for (const project of [lane('fir'), lane('fir', 'Forest'), { ...lane('fir', 'Forest'), alwaysShow: true }]) {
    const cats = [{ ...project, subLanes: parts }, lane('oak', 'Forest')]
    const tabs = (picked: string[]) => laneOptions(cats, cards, picked, of, translator('en'), it => it.subLane ?? '')
    expect(tabs([]).some(o => o.memberOf === 'fir')).toBe(false)
    for (const picked of [['fir'], ['fir/p12']]) {
      const options = tabs(picked)
      expect(options.filter(o => o.memberOf === 'fir')).toHaveLength(13)
      for (const twoRows of [true, false]) {
        const nodes = renderInBoard(
          <Lanes options={options} picked={picked} twoRows={twoRows} onPick={() => {}} />,
          board(),
        )
        const frames = findAll(nodes, n => hasClass(n, twoRows ? 'lane-lower' : 'lane-frame'))
        expect(findAll(frames, n => n.attrs.get('data-id')?.startsWith('fir/') === true)).toHaveLength(13)
        expect(findAll(nodes, n => n.attrs.get('data-id') === 'fir')).toHaveLength(1)
      }
    }
  }
})

test('a saved visual choice follows the stable key across a rename and a missing snapshot', () => {
  const named = categories.map(c => (c.group === 'Forest' ? { ...c, parentId: 'parent:1' } : c))
  const picked = boardUi(initial(), { type: 'pickGroup', group: 'Forest', categories: named })
  const text = lanesText(picked.filter)
  expect(JSON.parse(text)).toEqual({ group: 'Forest', parentId: 'parent:1' })
  const gone = settle(text, [])
  expect([...gone]).toEqual([])
  const renamed = named.map(c => (c.group === 'Forest' ? { ...c, group: 'Wood' } : c))
  const restored = settle(lanesText(gone), renamed)
  expect([...restored]).toEqual(['fir', 'oak'])
  expect(restored.group).toBe('Wood')
  expect(row(restored, renamed).map(o => o.id)).toContain('group:Wood')
  expect([...settle(text, categories)]).toEqual(['fir', 'oak'])
})

test('a first rename preserves old named picks, with native sub-lane addresses in the third row', () => {
  const tree = categories.map(c =>
    c.group === 'Forest'
      ? { ...c, group: 'Wood', parentId: 'parent:legacy:Forest', subLanes: [{ ...lane('leaf'), title: 'Leaf' }] }
      : c,
  )
  const restored = settle('{"group":"Forest"}', tree)
  expect([...restored]).toEqual(['fir', 'oak'])
  const options = laneOptions(tree, items, ['fir'], of, translator('en'), () => '')
  expect(options.map(o => o.id)).toContain('fir/leaf')
  expect(options.every(o => o.id.split('/').length <= 2)).toBe(true)
  expect(lanesText(settle('fir/leaf', tree))).toBe('fir/leaf')
})

import { expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory } from '../../src/core/payload.ts'
import { Lanes } from '../../web/src/components/Lanes.tsx'
import { lanesOf } from '../../web/src/models/board-view.ts'
import { itemShown, type LanePicks, lanesText, litLanes } from '../../web/src/models/lane-picks.ts'
import { formStart } from '../../web/src/models/launch-form.ts'
import { attentionCount, columnHeads, laneOptions } from '../../web/src/models/toolbar.ts'
import { boardUi, savedChoices } from '../../web/src/parts/lane-choices.ts'
import { initialUi as plainUi } from '../../web/src/state/board-ui.ts'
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
const initialUi = (read: (key: string, fallback: string) => string) => ({ ...plainUi(read), ...savedChoices(read) })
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

test('a reused parent name selects its current lanes while old picks follow the rename', () => {
  const cats = [
    { ...lane('a', 'Wood'), parentId: 'parent:legacy:Forest' },
    { ...lane('b', 'Forest'), parentId: 'parent:11111111-2222-4333-8444-555555555555' },
  ]
  const sessions = cats.map(({ id }) => item({ key: id, category: id }))
  const click = (group: string) => boardUi(initial(), { type: 'pickGroup', group, categories: cats }).filter
  const check = (pick: LanePicks, title: string, id: string) => {
    for (const filter of [pick, settle(lanesText(pick), cats)]) {
      expect(filter.group).toBe(title)
      expect([...filter]).toEqual([id])
      expect(formStart({}, null, { items: sessions, filter })).toMatchObject({ category: id, lanes: [] })
    }
  }
  check(click('Forest'), 'Forest', 'b')
  check(click('Wood'), 'Wood', 'a')
  check(settle('{"group":"Forest"}', cats), 'Wood', 'a')
})

test('each project restores its own selection including none after switching, reopening and pruning', () => {
  const cats = ['a', 'b'].map(id => ({ ...lane(id, 'Team'), subLanes: [lane('same'), lane('extra')] }))
  let ui = initial()
  const snap = (categories = cats) => {
    ui = boardUi(ui, { type: 'settle', items: [], categories, now: 1, subLanes: true })
  }
  const pick = (id: string) => {
    ui = boardUi(ui, { type: 'toggleLane', id, categories: cats })
  }
  const enter = (id: string) => {
    ui = boardUi(ui, { type: 'pickGroup', group: 'Team', categories: cats })
    pick(id)
  }
  const reload = () => {
    const values: Record<string, string> = {
      'board.filter': lanesText(ui.filter),
      'board.laneChoices': JSON.stringify(ui.laneChoices),
    }
    ui = initialUi((key, fallback) => values[key] ?? fallback)
    snap()
  }
  snap()
  enter('a')
  pick('a/same')
  pick('a/extra')
  enter('b')
  pick('b/same')
  enter('a')
  expect([...ui.filter]).toEqual(['a/same', 'a/extra'])
  reload()
  expect([...ui.filter]).toEqual(['a/same', 'a/extra'])
  enter('b')
  expect([...ui.filter]).toEqual(['b/same'])
  pick('b/same')
  expect(ui.laneChoices.b).toEqual([])
  reload()
  enter('a')
  enter('b')
  expect([...ui.filter]).toEqual(['b'])
  expect(itemShown(ui.filter, 'b', 'same')).toBe(false)
  expect(itemShown(ui.filter, 'b', '')).toBe(true)
  expect(ui.laneChoices.b).toEqual([])
  snap(cats.map(c => ({ ...c, title: 'Renamed', subLanes: [lane('extra')] })))
  enter('a')
  expect([...ui.filter]).toEqual(['a/extra'])
  snap(cats.slice(1))
  expect(ui.laneChoices.a).toBeUndefined()
  snap()
  enter('a')
  expect([...ui.filter]).toEqual(['a'])
})

test('a replacement with the same title does not inherit a saved parent ID', () => {
  const before = [{ ...lane('a', 'Same'), parentId: 'parent:first' }]
  const after = [{ ...lane('b', 'Same'), parentId: 'parent:next' }]
  const selected = boardUi(initial(), { type: 'pickGroup', group: 'Same', categories: before })
  const waiting = settle(lanesText(selected.filter), after)
  expect([...waiting]).toEqual([])
  expect([...settle(lanesText(waiting), before)]).toEqual(['a'])
  expect([...boardUi(selected, { type: 'pickGroup', group: 'Same', categories: after }).filter]).toEqual(['b'])
})

test('returning to a parent restores exactly its two picks and its own empty selection', () => {
  const cats = [
    lane('first', 'Work'),
    lane('second', 'Work'),
    lane('third', 'Work'),
    lane('fourth', 'Work'),
    lane('side', 'Away'),
    lane('extra', 'Away'),
  ].map(c => ({ ...c, parentId: `parent:${c.group}` }))
  let ui = initial()
  const enter = (group: string) => {
    ui = boardUi(ui, { type: 'pickGroup', group, categories: cats })
  }
  const pick = (id: string) => {
    ui = boardUi(ui, { type: 'toggleLane', id, categories: cats })
  }
  const reload = () => {
    const store: Record<string, string> = {
      'board.filter': lanesText(ui.filter),
      'board.parentChoices': JSON.stringify(ui.parentChoices),
    }
    ui = initialUi((key, fallback) => store[key] ?? fallback)
    ui = boardUi(ui, { type: 'settle', categories: cats, items: [], now: 1, subLanes: true })
  }
  enter('Work')
  pick('first')
  pick('second')
  enter('Away')
  pick('side')
  enter('Work')
  expect([...ui.filter]).toEqual(['first', 'second'])
  expect(itemShown(ui.filter, 'third', '')).toBe(false)
  enter('Away')
  expect([...ui.filter]).toEqual(['side'])
  reload()
  enter('Work')
  expect([...ui.filter]).toEqual(['first', 'second'])
  pick('second')
  pick('first')
  expect(itemShown(ui.filter, 'first', '')).toBe(false)
  reload()
  enter('Away')
  enter('Work')
  expect([...ui.filter]).toEqual([])
  expect(itemShown(ui.filter, 'other', '')).toBe(false)
  expect(row(ui.filter, cats).map(o => o.id)).toContain('first')
  pick('third')
  enter('Away')
  enter('Work')
  expect([...ui.filter]).toEqual(['third'])
})

test('legacy manual picks survive a new parent key and rename, without transfer to a namesake or a revoked child', () => {
  const cats = [lane('a', 'One'), lane('b', 'One'), lane('c', 'One'), lane('d', 'Two')]
  let ui = initial('["a","b"]')
  const refresh = (categories: BoardCategory[]) => {
    ui = boardUi(ui, { type: 'settle', categories, subLanes: true, items: [], now: 1 })
  }
  const enter = (group: string, categories: BoardCategory[]) => {
    ui = boardUi(ui, { type: 'pickGroup', group, categories })
  }
  refresh(cats)
  enter('Two', cats)
  const first = cats.map(c => ({ ...c, parentId: `parent:${c.group}` }))
  refresh(first)
  const renamed = [
    ...first.map(c => (c.group === 'One' ? { ...c, group: 'Wood' } : c)),
    { ...lane('e', 'One'), parentId: 'parent:new' },
  ]
  refresh(renamed)
  enter('One', renamed)
  expect([...ui.filter]).toEqual(['e'])
  enter('Wood', renamed)
  expect([...ui.filter]).toEqual(['a', 'b'])
  enter('Two', renamed)
  const revoked = renamed.slice(1)
  refresh(revoked)
  refresh(renamed)
  enter('Wood', renamed)
  expect([...ui.filter]).toEqual(['b'])
})

test('old lane/sub filters seed only missing choices from visible addresses before leaving a parent', () => {
  const cats = [
    { ...lane('a', 'Work'), subLanes: [lane('draft'), lane('ready')] },
    { ...lane('b', 'Work'), subLanes: [lane('draft')] },
    lane('c', 'Away'),
  ]
  const settleNow = (ui: ReturnType<typeof initial>) =>
    boardUi(ui, { type: 'settle', categories: cats, items: [], subLanes: true, now: 1 })
  const stored = (values: Record<string, string>) => initialUi((key, fallback) => values[key] ?? fallback)
  for (const ids of [['a/draft'], ['a/ready', 'a/draft'], ['a/draft', 'b/draft']]) {
    const filter = ids.length === 1 ? (ids[0] ?? '') : JSON.stringify([...ids, 'a/deleted', 'denied/draft'])
    const active = settleNow(initial(filter))
    expect([...active.filter]).toEqual(ids)
    const away = boardUi(active, { type: 'pickGroup', group: 'Away', categories: cats })
    const back = settleNow(
      stored({
        'board.filter': lanesText(away.filter),
        'board.laneChoices': JSON.stringify(away.laneChoices),
        'board.parentChoices': JSON.stringify(away.parentChoices),
      }),
    )
    for (const ui of [away, back]) {
      const returned = boardUi(ui, { type: 'pickGroup', group: 'Work', categories: cats })
      expect([...returned.filter]).toEqual(ids)
      expect(returned.laneChoices.a).not.toContain('deleted')
      expect(returned.laneChoices.denied).toBeUndefined()
      expect(settleNow(returned).laneChoices).toBe(returned.laneChoices)
    }
  }
  for (const saved of [[], ['ready']]) {
    const ui = settleNow(stored({ 'board.filter': 'a/draft', 'board.laneChoices': JSON.stringify({ a: saved }) }))
    expect(ui.laneChoices.a).toEqual(saved)
    const away = boardUi(ui, { type: 'pickGroup', group: 'Away', categories: cats })
    const back = boardUi(away, { type: 'pickGroup', group: 'Work', categories: cats })
    expect([...back.filter]).toEqual(saved.length ? ['a/ready'] : ['a'])
    expect(itemShown(back.filter, 'a', 'draft')).toBe(false)
  }
  const unavailable = settleNow(initial('["denied/draft","a/deleted"]'))
  expect(unavailable.laneChoices).toEqual({})
  expect(unavailable.parentChoices).toEqual({})
})

for (const mixed of [false, true]) {
  test(`ungrouped lane picks show all sub-lanes and pending sessions, mixed=${mixed}`, () => {
    const cats = [
      { ...lane('acme'), subLanes: ['web', 'api', 'ops'].map(id => lane(id)) },
      ...(mixed ? [lane('neighbor', 'Garden')] : []),
    ]
    const waiting = ['web', 'api', 'ops'].map(subLane =>
      item({ key: subLane, category: 'acme', subLane, column: 'me' }),
    )
    const active = (filter: LanePicks) => ({
      picks: [...filter],
      visible: waiting.filter(i => itemShown(filter, i.category, i.subLane ?? '')).map(i => i.key),
      waiting: attentionCount(waiting, filter, of, {}, i => i.subLane ?? '', cats),
    })
    let ui = initial()
    const toggle = (id: string) => {
      ui = boardUi(ui, { type: 'toggleLane', id, categories: cats })
    }
    toggle('acme/web')
    toggle('all')
    toggle('acme')
    const clicked = active(ui.filter)
    toggle('all')
    ui = boardUi(ui, { type: 'filter', id: 'acme', categories: cats })
    const only = active(ui.filter)
    toggle('all')
    toggle('acme/web')
    toggle('acme/web')
    const cleared = active(ui.filter)
    ui = boardUi(ui, { type: 'showLane', id: 'acme' })
    const launched = active(ui.filter)
    const whole = { picks: ['acme'], visible: ['web', 'api', 'ops'], waiting: 3 }
    const all = { ...whole, picks: [] }
    expect({ clicked, only, cleared, launched }).toEqual({ clicked: whole, only: whole, cleared: all, launched: all })
  })
}

test('a lane leaving a group stops using its subset, old ungrouped filters still work', () => {
  const plain = { ...lane('acme'), subLanes: [lane('web'), lane('api')] }
  const grouped = { ...plain, group: 'Garden' }
  let ui = initial('acme/web')
  const refresh = (row: BoardCategory) => {
    ui = boardUi(ui, { type: 'settle', items: [], now: 1, subLanes: true, categories: [row, lane('oak', 'Garden')] })
  }
  refresh(plain)
  expect([...ui.filter]).toEqual(['acme/web'])
  expect(ui.laneChoices).toEqual({})
  refresh(grouped)
  expect(ui.laneChoices.acme).toEqual(['web'])
  refresh(plain)
  expect([...ui.filter]).toEqual(['acme'])
  expect(ui.laneChoices).toEqual({})
  expect(itemShown(ui.filter, 'acme', 'api')).toBe(true)
  refresh(grouped)
  expect(ui.laneChoices).toEqual({})
})

test('Show only, digit and new session expose the whole grouped project after an empty pick', () => {
  const categories = [{ ...lane('acme', 'Garden'), subLanes: [lane('web'), lane('api')] }]
  let ui = initial()
  const toggle = (id: string) => {
    ui = boardUi(ui, { type: 'toggleLane', id, categories })
  }
  toggle('acme/web')
  toggle('acme/web')
  expect(itemShown(ui.filter, 'acme', 'web')).toBe(false)
  for (const type of ['showLane', 'filter'] as const) {
    const opened = boardUi(ui, { type, id: 'acme' })
    const next = boardUi(opened, { type: 'settle', categories, items: [], now: 1, subLanes: true })
    expect(itemShown(next.filter, 'acme', 'web')).toBe(true)
    expect(itemShown(next.filter, 'acme', 'api')).toBe(true)
  }
  toggle('acme/web')
  toggle('all')
  const only = boardUi(ui, { type: 'filter', id: 'acme', categories })
  expect([...only.filter]).toEqual(['acme'])
  expect(itemShown(only.filter, 'acme', 'api')).toBe(true)
})

test('a launch in an unselected band is drawn without adding cards from outside the visible set', () => {
  const categories = [{ ...lane('acme', 'Garden'), subLanes: [lane('web'), lane('ops')] }]
  const visible = [
    item({ key: 'question', category: 'acme', subLane: 'web', column: 'me' }),
    item({ key: 'new', category: 'acme', subLane: 'ops', column: 'work' }),
  ]
  const filtered = boardUi(initial(), { type: 'toggleLane', id: 'acme/web', categories })
  const launched = boardUi(filtered, { type: 'showLane', id: 'acme' })
  const rows = lanesOf(
    {
      categories,
      columns: [{ id: 'me' }, { id: 'work' }],
      subLanes: true,
    },
    visible,
    launched.filter,
    launched.moves,
  )
  expect(rows.flatMap(row => row.items.map(i => i.key))).toEqual(['question', 'new'])
  expect(attentionCount(visible, launched.filter, of, {}, i => i.subLane ?? '', categories)).toBe(1)
})

test('a board without groups can start without reading any remembered subsets', () => {
  const reads: string[] = []
  const ui = plainUi((key, fallback) => {
    reads.push(key)
    return key === 'board.filter' ? 'acme/web' : fallback
  })
  expect(reads).not.toContain('board.laneChoices')
  expect(reads).not.toContain('board.parentChoices')
  const categories = [{ ...lane('acme'), subLanes: [lane('web')] }]
  const snapshot = boardUi(ui, { type: 'settle', categories, items: [], now: 1, subLanes: true })
  expect([...snapshot.filter]).toEqual(['acme/web'])
  expect(snapshot.laneChoices).toBe(ui.laneChoices)
  expect(snapshot.parentChoices).toBe(ui.parentChoices)
})

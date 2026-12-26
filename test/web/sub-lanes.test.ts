// Sub-lanes on the page (#1251), the pure parts: a lane split into bands for itself and its
// sub-lanes (three, with cards in each and in none), their counts and folds, the user's drops with a
// sub-lane, where a drag lands and what lights up, the search by a sub-lane's title, the lanes
// control's picks with "lane/sub", the card's and the lane's menus, Settings' switch, and with the
// switch off everything as it was.
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory, BoardSubLane } from '../../src/core/payload.ts'
import type { ColumnId, Item, LaunchView } from '../../src/core/types.ts'
import { laneContext } from '../../web/src/hooks/useNewSession.ts'
import { type FeatureSetting, settingsMenuFrom } from '../../web/src/hooks/useSettingsMenu.ts'
import {
  drawnItems,
  dropLit,
  dropTarget,
  foldKey,
  lanesOf,
  NO_MOVES,
  settleMoves,
  subOf,
  visibleItems,
  withMove,
  withoutMove,
} from '../../web/src/models/board-view.ts'
import {
  firstPicked,
  itemShown,
  laneShown,
  lanesText,
  parseLanes,
  pickedLanes,
  pickedSubs,
  toggledLane,
  withLane,
} from '../../web/src/models/lane-picks.ts'
import { placeholderOf } from '../../web/src/models/launch.ts'
import { formStart } from '../../web/src/models/launch-form.ts'
import { categoryChoices, laneMenu, type MenuEntry } from '../../web/src/models/menu-model.ts'
import { type SettingsNow, settingPicked, settingsMenu } from '../../web/src/models/settings-menu.ts'
import { loadSubFolds, NO_SUB_FOLDS, SUB_FOLDS_KEY, saveSubFolds, toggledFold } from '../../web/src/models/sub-lanes.ts'
import { attentionCount, columnHeads, laneOptions } from '../../web/src/models/toolbar.ts'
import { item } from './support/board.tsx'

const en = translator('en')
const ru = translator('ru')

const sub = (id: string, title: string, color = '#AF52DE'): BoardSubLane => ({
  id,
  title,
  color,
  colorName: '',
  paths: [],
  configured: true,
})
const lane = (id: string, title: string, fields: Partial<BoardCategory> = {}): BoardCategory => ({
  id,
  title,
  color: '#007AFF',
  colorName: 'blue',
  paths: [],
  configured: true,
  fallback: id === 'other',
  ...fields,
})
const ACME = lane('acme', 'Acme', { subLanes: [sub('web', 'Web'), sub('api', 'API', '#34C759'), sub('ops', 'Ops')] })
const OTHER = lane('other', 'Other')
const COLUMNS = (['work', 'me', 'ext', 'done', 'idle'] as const).map(id => ({ id }))
const ITEMS: Item[] = [
  item({ key: 'own', category: 'acme', column: 'done' }),
  item({ key: 'w1', category: 'acme', subLane: 'web', column: 'done' }),
  item({ key: 'w2', category: 'acme', subLane: 'web', column: 'idle' }),
  item({ key: 'a1', category: 'acme', subLane: 'api', column: 'done' }),
  item({ key: 'o1', category: 'acme', subLane: 'ops', column: 'me', attention: 'ask' }),
  item({ key: 'x', category: 'other', column: 'done' }),
]
const ON = { categories: [ACME, OTHER], columns: COLUMNS, subLanes: true as const }
const keys = (its: readonly Item[]) => its.map(i => i.key)
const groupsOf = (l: ReturnType<typeof lanesOf>[number], col: ColumnId) =>
  [{ id: '', columns: l.columns }, ...(l.subs ?? [])].map(band => [
    band.id,
    keys(band.columns.find(c => c.id === col)?.items ?? []),
  ])

describe('grouping', () => {
  test('a lane with three sub-lanes: each column holds the lane itself first, then each sub-lane in its order', () => {
    const [acme, other] = lanesOf(ON, ITEMS, [], NO_MOVES)
    expect(acme?.subs?.map(({ id, title, color, n }) => ({ id, title, color, n }))).toEqual([
      { id: 'web', title: 'Web', color: '#AF52DE', n: 2 },
      { id: 'api', title: 'API', color: '#34C759', n: 1 },
      { id: 'ops', title: 'Ops', color: '#AF52DE', n: 1 },
    ])
    expect(groupsOf(acme as never, 'done')).toEqual([
      ['', ['own']],
      ['web', ['w1']],
      ['api', ['a1']],
      ['ops', []],
    ])
    expect(groupsOf(acme as never, 'me')).toEqual([
      ['', []],
      ['web', []],
      ['api', []],
      ['ops', ['o1']],
    ])
    // The first row holds the lane's own cards. The lane still counts every band.
    expect(keys(acme?.columns.find(c => c.id === 'done')?.items ?? [])).toEqual(['own'])
    expect(keys(acme?.items ?? [])).toEqual(['own', 'w1', 'w2', 'a1', 'o1'])
    // A lane without sub-lanes keeps its old shape.
    expect(other?.subs).toBeUndefined()
    expect(keys(other?.columns.find(c => c.id === 'done')?.items ?? [])).toEqual(['x'])
  })

  test('a card naming a sub-lane the lane does not list (a drop on one just deleted) sits in the lane itself', () => {
    const moves = withMove(NO_MOVES, 'w1', { cat: null, column: null, sub: 'gone', at: 0 })
    const [acme] = lanesOf(ON, ITEMS, [], moves)
    expect(groupsOf(acme as never, 'done')?.[0]).toEqual(['', ['own', 'w1']])
  })

  test("a launch's card sits in its sub-lane's group from the start; one without a sub-lane, in the lane itself", () => {
    const view = {
      id: 'l1',
      name: 'A',
      cwd: '/w',
      category: 'acme',
      workspace: 'acme',
      workspaceId: null,
      state: 'starting',
      step: 'tab',
      error: '',
      kind: '',
      pane: null,
      key: null,
      startedAt: 1,
    } as unknown as LaunchView
    expect(placeholderOf(view)).not.toHaveProperty('subLane')
    const [acme] = lanesOf(ON, [placeholderOf({ ...view, subLane: 'web' })], [], NO_MOVES)
    expect(acme && groupsOf(acme, 'work')).toEqual([
      ['', []],
      ['web', ['launch:l1']],
      ['api', []],
      ['ops', []],
    ])
  })

  test('off: the payload read as before, sub-lanes and all, with no groups', () => {
    const off = lanesOf({ ...ON, subLanes: undefined }, ITEMS, [], NO_MOVES)
    const plain = lanesOf(
      { categories: [lane('acme', 'Acme'), OTHER], columns: COLUMNS },
      ITEMS.map(({ subLane: _, ...it }) => it),
      [],
      NO_MOVES,
    )
    expect(
      JSON.stringify(
        off.map(l => ({
          ...l,
          items: keys(l.items),
          columns: l.columns.map(c => [c.id, keys(c.items)]),
        })),
      ),
    ).toBe(
      JSON.stringify(
        plain.map(l => ({
          ...l,
          items: keys(l.items),
          columns: l.columns.map(c => [c.id, keys(c.items)]),
        })),
      ),
    )
  })

  test('folded: a sub-lane draws none of its cards, its count stays', () => {
    const [acme] = lanesOf(ON, ITEMS, [], NO_MOVES)
    if (!acme) throw new Error('no lane')
    expect(keys(drawnItems(acme, new Set([foldKey('acme', 'web')])))).toEqual(['own', 'a1', 'o1'])
    expect(keys(drawnItems(acme, NO_SUB_FOLDS)).sort()).toEqual(['a1', 'o1', 'own', 'w1', 'w2'])
    expect(acme.subs?.[0]?.n).toBe(2)
  })

  test('collapsed Idle counts pending moves in their new bands and leaves the selection drawn', () => {
    const moves = withMove(NO_MOVES, 'w1', { cat: null, column: 'idle', sub: 'api', at: 0 })
    const view = { idleCollapsed: true, query: ' ', open: 'w2', column: null }
    const [acme] = lanesOf(ON, ITEMS, [], moves, view)
    if (!acme) throw new Error('no lane')
    expect(acme.subs?.map(s => s.columns.find(c => c.id === 'idle')?.hidden)).toEqual([0, 1, 0])
    expect(keys(drawnItems(acme, new Set(['acme/web'])))).toEqual(['own', 'w2', 'a1', 'o1'])
    const [plain] = lanesOf({ ...ON, subLanes: undefined }, ITEMS, [], moves, view)
    const idle = plain?.columns.find(c => c.id === 'idle')
    expect(keys(idle?.items ?? [])).toEqual(['w2'])
    expect(idle?.hidden).toBe(1)
  })

  test('Terminal showing only Idle reveals idle cards even in folded bands', () => {
    const [lane] = lanesOf(
      ON,
      ITEMS.filter(it => it.column === 'idle'),
      [],
      NO_MOVES,
      {
        idleCollapsed: true,
        query: '',
        open: null,
        column: 'idle',
      },
    )
    if (!lane) throw new Error('no lane')
    expect(keys(drawnItems(lane, new Set(['acme/web'])))).toEqual(['w2'])
  })

  test('folds kept in this browser: read back, toggled, anything else read as none', () => {
    const kept = new Map<string, string>()
    const store = { read: (k: string) => kept.get(k) ?? null, set: (k: string, v: string) => void kept.set(k, v) }
    expect(loadSubFolds(store)).toBe(NO_SUB_FOLDS)
    saveSubFolds(toggledFold(NO_SUB_FOLDS, 'acme/web'), store)
    expect(kept.get(SUB_FOLDS_KEY)).toBe('["acme/web"]')
    expect([...loadSubFolds(store)]).toEqual(['acme/web'])
    expect([...toggledFold(loadSubFolds(store), 'acme/web')]).toEqual([])
    kept.set(SUB_FOLDS_KEY, '{nope')
    expect(loadSubFolds(store).size).toBe(0)
  })

  test('the search finds a card by its sub-lane title, only while sub-lanes give one', () => {
    const options = { query: 'api', sleepers: true, categories: [ACME, OTHER], categoryOf: (it: Item) => it.category }
    expect(keys(visibleItems(ITEMS, { ...options, subOf: it => it.subLane ?? '' }))).toEqual(['a1'])
    expect(keys(visibleItems(ITEMS, options))).toEqual([])
  })
})

describe('drops with a sub-lane', () => {
  test('pending: on screen at once, back on a refusal, let go once the server shows it', () => {
    const a = ITEMS[0] as Item
    let moves = withMove(NO_MOVES, 'own', { cat: null, column: null, sub: 'web', at: 0 })
    expect(subOf(moves, a)).toBe('web')
    expect(subOf(NO_MOVES, a)).toBe('')
    expect(withoutMove(moves, 'own')).toEqual(NO_MOVES)
    expect(settleMoves(moves, [a], 1)).toBe(moves)
    expect(settleMoves(moves, [{ ...a, subLane: 'web' }], 1).sub.size).toBe(0)
    // To the lane itself: '' settles once the card has none.
    moves = withMove(NO_MOVES, 'w1', { cat: null, column: null, sub: '', at: 0 })
    expect(subOf(moves, ITEMS[1] as Item)).toBe('')
    const { subLane: _, ...plain } = ITEMS[1] as Item
    expect(settleMoves(moves, [plain], 1).sub.size).toBe(0)
    // A move without one is as before.
    expect(withMove(NO_MOVES, 'own', { cat: null, column: null, at: 0 })).toBe(NO_MOVES)
  })

  test('where a drag lands: the group under the pointer, the lane itself outside its groups', () => {
    const [own, w1, , , , x] = ITEMS as [Item, Item, Item, Item, Item, Item]
    expect(dropTarget(own, NO_MOVES, { lane: 'acme', column: 'done', sub: 'web' })).toEqual({
      cat: null,
      column: null,
      sub: 'web',
    })
    expect(dropTarget(w1, NO_MOVES, { lane: 'acme', column: 'idle', sub: '' })).toEqual({
      cat: null,
      column: 'idle',
      sub: '',
    })
    expect(dropTarget(w1, NO_MOVES, { lane: 'acme', column: 'done', sub: 'web' })).toBeNull()
    expect(dropTarget(w1, NO_MOVES, { lane: 'acme', column: 'work', sub: 'api' })).toEqual({
      cat: null,
      column: null,
      sub: 'api',
    })
    expect(dropTarget(x, NO_MOVES, { lane: 'acme', column: 'done', sub: 'api' })).toEqual({
      cat: 'acme',
      column: null,
      sub: 'api',
    })
    // Into another lane's own part, or a lane without sub-lanes: no sub-lane named, as before.
    expect(dropTarget(x, NO_MOVES, { lane: 'acme', column: 'done', sub: '' })).toEqual({ cat: 'acme', column: null })
    expect(dropTarget(w1, NO_MOVES, { lane: 'other', column: 'idle' })).toEqual({ cat: 'other', column: 'idle' })
  })

  test('what lights up: the group in the column it goes to, else the sub-lane in each column, else as before', () => {
    expect(dropLit({ cat: null, column: 'idle', sub: 'web' }, { lane: 'acme', column: 'idle', sub: 'web' })).toEqual({
      lane: 'acme',
      column: 'idle',
      group: { col: 'idle', sub: 'web' },
    })
    expect(dropLit({ cat: null, column: null, sub: 'api' }, { lane: 'acme', column: 'work', sub: 'api' })).toEqual({
      lane: 'acme',
      column: null,
      group: { col: null, sub: 'api' },
    })
    expect(dropLit({ cat: null, column: null, sub: '' }, { lane: 'acme', column: 'done', sub: '' })).toEqual({
      lane: 'acme',
      column: null,
    })
    expect(dropLit({ cat: 'other', column: null }, { lane: 'other', column: 'done' })).toEqual({
      lane: 'other',
      column: null,
    })
  })
})

describe('the lanes control', () => {
  test('a pick of "lane/sub" shows the lane with only those sub-lanes; the lane picked whole shows all', () => {
    expect(laneShown(['acme/web'], 'acme')).toBe(true)
    expect(laneShown(['acme/web'], 'other')).toBe(false)
    expect(pickedSubs(['acme/web', 'acme/api'], 'acme')).toEqual(['web', 'api'])
    expect(pickedSubs(['acme', 'acme/web'], 'acme')).toBeNull()
    expect(itemShown(['acme/web'], 'acme', 'web')).toBe(true)
    expect(itemShown(['acme/web'], 'acme', '')).toBe(false)
    expect(itemShown(['acme'], 'acme', 'api')).toBe(true)
    // Off (null): a sub-lane picked shows its lane whole.
    expect(itemShown(['acme/web'], 'acme', null)).toBe(true)
    const [acme, other] = lanesOf(ON, ITEMS, ['acme/web'], NO_MOVES)
    expect(keys(acme?.items ?? [])).toEqual(['w1', 'w2'])
    expect([acme?.shown, other?.shown]).toEqual([true, false])
    expect(keys(lanesOf(ON, ITEMS, ['acme'], NO_MOVES)[0]?.items ?? [])).toHaveLength(5)
    // Off: the lane whole.
    expect(keys(lanesOf({ ...ON, subLanes: undefined }, ITEMS, ['acme/web'], NO_MOVES)[0]?.items ?? [])).toHaveLength(5)
  })

  test('a pick of a sub-lane the lane no longer has shows the lane whole; beside one it has, only that one', () => {
    const [acme] = lanesOf(ON, ITEMS, ['acme/gone'], NO_MOVES)
    expect(acme?.shown).toBe(true)
    expect(keys(acme?.items ?? [])).toHaveLength(5)
    expect(keys(lanesOf(ON, ITEMS, ['acme/gone', 'acme/web'], NO_MOVES)[0]?.items ?? [])).toEqual(['w1', 'w2'])
  })

  test('New session: the lanes picked are lanes, a sub-lane as its lane, each once', () => {
    expect(pickedLanes(['acme/web', 'acme/api', 'other'])).toEqual(['acme', 'other'])
    const start = (filter: string[]) => formStart({}, null, { items: [], filter })
    expect(start(['acme/web', 'other']).lanes).toEqual(['acme', 'other'])
    expect(start(['acme/web', 'other']).category).toBe('acme')
    // Two sub-lanes of one lane: one lane, nothing to say.
    expect(start(['acme/web', 'acme/api']).lanes).toEqual([])
    expect(start(['acme', 'other']).lanes).toEqual(['acme', 'other'])
  })

  test('picking: a lane whole or by sub-lanes, never both; old stored values read as before', () => {
    expect(toggledLane(['acme'], 'acme/web')).toEqual(['acme/web'])
    expect(toggledLane(['acme/web', 'other'], 'acme')).toEqual(['other', 'acme'])
    expect(toggledLane(['acme/web'], 'acme/api')).toEqual(['acme/web', 'acme/api'])
    expect(toggledLane(['acme/web'], 'acme/web')).toEqual([])
    expect(withLane(['acme/web', 'other'], 'acme')).toEqual(['other', 'acme'])
    expect(withLane(['acme'], 'acme')).toEqual(['acme'])
    expect(firstPicked(['acme/web'])).toBe('acme')
    expect(laneContext(['acme/web'])).toEqual({ category: 'acme' })
    expect(laneContext(['acme'])).toEqual({ category: 'acme' })
    expect(parseLanes(lanesText(['acme/web']))).toEqual(['acme/web'])
    expect(parseLanes(lanesText(['acme/web', 'other']))).toEqual(['acme/web', 'other'])
    expect(parseLanes('all')).toEqual([])
    expect(parseLanes('acme')).toEqual(['acme'])
    expect(parseLanes('["acme","other"]')).toEqual(['acme', 'other'])
  })

  test('its options: each sub-lane with cards on show (or picked) right after its lane, only while on', () => {
    const categoryOf = (it: Item) => it.category
    const subLane = (it: Item) => it.subLane ?? ''
    const on = laneOptions([ACME, OTHER], ITEMS, ['acme/x'], categoryOf, en, subLane)
    expect(on.map(o => [o.id, o.n, o.sub ?? false])).toEqual([
      ['all', 6, false],
      ['acme', 5, false],
      ['acme/web', 2, true],
      ['acme/api', 1, true],
      ['acme/ops', 1, true],
      ['other', 1, false],
    ])
    const off = laneOptions([ACME, OTHER], ITEMS, [], categoryOf, en)
    expect(off.map(o => o.id)).toEqual(['all', 'acme', 'other'])
    expect(off.every(o => !('sub' in o))).toBe(true)
    const picked = laneOptions([ACME, OTHER], [ITEMS[5] as Item], ['acme/ops'], categoryOf, en, subLane)
    expect(picked.map(o => o.id)).toEqual(['all', 'acme', 'acme/ops', 'other'])
  })

  test('counts by the sub-lanes picked while on; their lane whole while off', () => {
    const categoryOf = (it: Item) => it.category
    const subLane = (it: Item) => it.subLane ?? ''
    expect(attentionCount(ITEMS, ['acme/web'], categoryOf, {}, subLane)).toBe(0)
    expect(attentionCount(ITEMS, ['acme/ops'], categoryOf, {}, subLane)).toBe(1)
    expect(attentionCount(ITEMS, ['acme/web'], categoryOf, {})).toBe(1)
    const heads = columnHeads(COLUMNS, ITEMS, ['acme/web'], categoryOf, en, NO_MOVES, subLane)
    expect(heads.map(h => [h.id, h.n])).toEqual([
      ['work', 0],
      ['me', 0],
      ['ext', 0],
      ['done', 1],
      ['idle', 1],
    ])
  })
})

describe('menus', () => {
  const ids = (items: readonly MenuEntry[]) =>
    items.map(i =>
      'separator' in i && i.separator ? '---' : `${'id' in i ? i.id : ''}${'checked' in i && i.checked ? ' ✓' : ''}`,
    )

  test("the card's lanes: its sub-lanes under each lane, the one it is in checked", () => {
    const categories = [ACME, OTHER]
    expect(ids(categoryChoices({ categories, category: 'acme', subLane: 'api' }))).toEqual([
      'cat:acme',
      'cat:acme/web',
      'cat:acme/api ✓',
      'cat:acme/ops',
      'cat:other',
    ])
    expect(ids(categoryChoices({ categories, category: 'acme', subLane: '' }))[0]).toBe('cat:acme ✓')
    const subItem = categoryChoices({ categories, category: 'acme' })[1]
    expect(subItem).toEqual({ id: 'cat:acme/web', label: 'Web', checked: false, dot: '#AF52DE' })
    // Off: the payload has no sub-lanes, and the choices are as before.
    const plain = [lane('acme', 'Acme'), OTHER]
    expect(categoryChoices({ categories: plain, category: 'acme', subLane: '' })).toEqual(
      categoryChoices({ categories: plain, category: 'acme' }),
    )
    expect(categoryChoices({ categories: plain, category: 'acme' })).toEqual([
      { id: 'cat:acme', label: 'Acme', checked: true, swatch: '#007AFF' },
      { id: 'cat:other', label: 'Other', checked: false, swatch: '#007AFF' },
    ])
  })

  test("the lane's menu offers Sub-lanes… while on, for a lane in the settings", () => {
    const ctx = { t: en, canMutate: true, canEdit: true, filter: [] }
    const menuIds = (c: Parameters<typeof laneMenu>[1], cat = ACME) =>
      laneMenu(cat, c).flatMap(i => ('id' in i ? [i.id] : []))
    expect(menuIds({ ...ctx, subLanes: true })).toContain('subLanes')
    expect(menuIds(ctx)).not.toContain('subLanes')
    expect(menuIds({ ...ctx, subLanes: true }, { ...OTHER, configured: false })).not.toContain('subLanes')
    const item = laneMenu(ACME, { ...ctx, subLanes: true }).find(i => 'id' in i && i.id === 'subLanes')
    expect(item && 'label' in item && item.label).toBe('Sub-lanes…')
    const gray = laneMenu(ACME, { ...ctx, canEdit: false, subLanes: true }).find(i => 'id' in i && i.id === 'subLanes')
    expect(gray && 'disabled' in gray && gray.disabled).toBe(true)
  })
})

describe("Settings' switch", () => {
  const now: SettingsNow = {
    t: en,
    theme: 'auto',
    languages: { en: 'English' },
    canEdit: true,
    dock: 'right',
    sleepers: false,
    profiles: false,
  }
  type Sub = { id: string; label: string; note?: string; submenu: MenuEntry[] }
  const entry = (items: readonly MenuEntry[], id: string) =>
    items.find(i => 'id' in i && i.id === id) as unknown as Sub | undefined
  const lines = (s: Sub | undefined) =>
    (s?.submenu ?? []).map(i => ('separator' in i ? '---' : `${i.id}${i.checked ? ' ✓' : ''}`))

  test('Sub-lanes after the away journal, Off or On as the payload says; none given: no item', () => {
    const items = settingsMenu({ ...now, watches: false, decisions: false, journal: false, subLanes: false })
    const order = items.flatMap(i => ('id' in i ? [i.id] : []))
    expect(order.indexOf('subLanes')).toBe(order.indexOf('journal') + 1)
    expect(lines(entry(items, 'subLanes'))).toEqual(['subLanes:off ✓', 'subLanes:on'])
    expect(entry(items, 'subLanes')?.label).toBe('Sub-lanes')
    expect(lines(entry(settingsMenu({ ...now, subLanes: true }), 'subLanes'))).toEqual([
      'subLanes:off',
      'subLanes:on ✓',
    ])
    expect(entry(settingsMenu(now), 'subLanes')).toBeUndefined()
    expect(entry(settingsMenu({ ...now, t: ru, subLanes: false }), 'subLanes')?.label).toBe('Поддорожки')
    expect(settingPicked('subLanes:on')).toEqual({ kind: 'feature', feature: 'subLanes', value: true })
  })

  test('a pick out of the gear asks for the switch', () => {
    const features: FeatureSetting[] = []
    let picked: (id: string) => void = () => {}
    const open = settingsMenuFrom({
      menu: {
        open(_items, opts) {
          picked = id => opts.onPick?.(id, { id, label: id })
        },
      },
      t: () => en,
      canEdit: () => true,
      languages: () => ({ en: 'English' }),
      dock: () => 'right',
      sleepers: () => false,
      root: () => ({ dataset: {} }),
      coarse: () => false,
      setTheme() {},
      chooseLanguage() {},
      placePanels() {},
      resetPanelSize() {},
      toggleSleepers() {},
      profiles: () => false,
      openProfiles() {},
      fold: () => null,
      chooseFold() {},
      subLanes: () => false,
      chooseFeature: body => void features.push(body),
    })
    open({ getBoundingClientRect: () => ({ right: 0, bottom: 0 }) } as HTMLElement, false)
    picked('subLanes:on')
    picked('subLanes:off')
    expect(features).toEqual([{ subLanes: true }, { subLanes: false }])
  })

  test('every new string: English and Russian, no long dashes', () => {
    const keys = [
      'set.subLanes',
      'set.subLanes.note',
      'sub.fold',
      'sub.unfold',
      'sub.search',
      'sub.onlyIdle',
      'sub.open',
      'menu.subLanes',
      'sub.list',
      'sub.add',
      'sub.addLabel',
      'sub.delete',
      'sub.confirmN',
      'sub.deleted',
      'sub.keep',
    ]
    for (const t of [en, ru])
      for (const key of keys) {
        expect(t(key, { n: 2, title: 'x' })).not.toBe(key)
        expect(t(key, { n: 2, title: 'x' })).not.toMatch(/[\u2013\u2014]/)
      }
    expect(ru('sub.confirmN', { n: 5 })).toBe('Удалить? 5 сессий вернутся в дорожку')
  })
})

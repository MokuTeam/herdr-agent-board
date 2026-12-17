// Sub-lanes on the board (#1251), drawn and acted on: a lane with three sub-lanes, cards in each and
// in none, drawn as the lane's own cards then one band per sub-lane (a small head with
// its count, the empty ones kept for a drag), one folded in this browser; a card moved between them
// by a drag, by its menu and by the sheet's pill, and what each sends; the lane's menu opening its
// sub-lanes in the panel. With the switch off, the same board draws and sends as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory, BoardPayload, BoardSubLane } from '../../src/core/payload.ts'
import type { Item } from '../../src/core/types.ts'
import { Board } from '../../web/src/components/Board.tsx'
import { CategoriesPanel } from '../../web/src/components/categories/CategoriesPanel.tsx'
import { placeAt } from '../../web/src/hooks/useCardDrag.ts'
import { type ActionDeps, boardActions, sheetPickMenuFrom } from '../../web/src/hooks/useContextMenus.ts'
import { type SessionActions, useSessionActions } from '../../web/src/hooks/useSessionActions.ts'
import { type BoardMenuDeps, menuFor } from '../../web/src/models/board-menus.ts'
import type { MenuEntry } from '../../web/src/models/menu-model.ts'
import { SUB_FOLDS_KEY } from '../../web/src/models/sub-lanes.ts'
import type { BoardAction } from '../../web/src/state/board-ui.ts'
import { PanelProvider } from '../../web/src/state/PanelProvider.tsx'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { FakeWorld } from './support/fake-dom.ts'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'
import { canonical, type Element, find, findAll, hasClass, type Node, parseHtml } from './support/markup.ts'
import { asDom } from './support/react-commit.ts'

afterEach(restoreFetch)

const en = translator('en')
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
const ITEMS: Item[] = [
  item({ key: 'own', category: 'acme', column: 'done' }),
  item({ key: 'w1', category: 'acme', subLane: 'web', column: 'done' }),
  item({ key: 'w2', category: 'acme', subLane: 'web', column: 'idle' }),
  item({ key: 'a1', category: 'acme', subLane: 'api', column: 'done' }),
  item({ key: 'o1', category: 'acme', subLane: 'ops', column: 'me' }),
  item({ key: 'x', category: 'other', column: 'done' }),
]
/** The board while sub-lanes are on, as the server sends it. */
const ON = payload({ subLanes: true, categories: [ACME, OTHER], items: ITEMS })
/** Off, as the server sends it: no sub-lanes anywhere. */
const PLAIN = payload({ categories: [lane('acme', 'Acme'), OTHER], items: ITEMS.map(({ subLane: _, ...it }) => it) })

const els = (el: Element) => el.children.filter((c): c is Element => c.kind === 'element')
const textOf = (n: Node): string => (n.kind === 'text' ? n.text : n.children.map(textOf).join(''))
const laneOf = (nodes: Node[], id: string) =>
  find(nodes, el => el.tag === 'section' && hasClass(el, 'lane') && el.attrs.get('data-cat') === id)
const colOf = (laneEl: Element, col: string) =>
  find([laneEl], el => hasClass(el, 'col') && el.attrs.get('data-col') === col)
const cardsOf = (el: Element) => findAll([el], e => e.tag === 'article').map(e => e.attrs.get('data-key'))
const bandOf = (lane: Element, id: string) => find([lane], el => el.attrs.get('data-sub') === id)
const drawn = (data: BoardPayload) => renderInBoard(<Board />, board({ data }))

describe('drawn', () => {
  test('one grid per band, one total across columns and empty cells kept for drops', () => {
    const acme = laneOf(drawn(ON), 'acme')
    expect(acme.attrs.get('data-subs')).toBe('')
    expect(textOf(find([acme], el => hasClass(el, 'lane-count')))).toBe('5')
    expect(cardsOf(colOf(acme, 'done'))).toEqual(['own'])
    expect(findAll([acme], el => hasClass(el, 'sub-head')).map(textOf)).toEqual(['Web2', 'API1', 'Ops1'])
    expect(
      findAll([acme], el => hasClass(el, 'lane-grid')).map(grid =>
        els(grid).map(cell => [cell.attrs.get('data-col'), cardsOf(cell)]),
      ),
    ).toEqual([
      [
        ['work', []],
        ['me', []],
        ['ext', []],
        ['done', ['own']],
        ['idle', []],
      ],
      [
        ['work', []],
        ['me', []],
        ['ext', []],
        ['done', ['w1']],
        ['idle', ['w2']],
      ],
      [
        ['work', []],
        ['me', []],
        ['ext', []],
        ['done', ['a1']],
        ['idle', []],
      ],
      [
        ['work', []],
        ['me', ['o1']],
        ['ext', []],
        ['done', []],
        ['idle', []],
      ],
    ])
    const api = bandOf(acme, 'api')
    expect(api.attrs.get('style')).toBe('--sub:#34C759')
    expect(find([api], el => hasClass(el, 'sub-head')).attrs.get('title')).toBe('Fold API')
  })

  test('an empty own row and an empty sub-lane keep all five drop targets for a drag', () => {
    const acme = laneOf(drawn({ ...ON, items: ITEMS.filter(it => it.key !== 'own' && it.key !== 'o1') }), 'acme')
    const own = find([acme], el => hasClass(el, 'lane-grid'))
    const ops = bandOf(acme, 'ops')
    for (const row of [own, ops]) {
      expect(hasClass(row, 'sub-empty')).toBe(true)
      expect(findAll([row], el => hasClass(el, 'col'))).toHaveLength(5)
      expect(cardsOf(row)).toEqual([])
    }
    expect(hasClass(bandOf(acme, 'web'), 'sub-empty')).toBe(false)
  })

  test('a sub-lane folded in this browser: no cards in any column, its counts and head kept', () => {
    const g = globalThis as Record<string, unknown>
    const before = Object.getOwnPropertyDescriptor(g, 'localStorage')
    const kept = new Map([[SUB_FOLDS_KEY, '["acme/web"]']])
    Object.defineProperty(g, 'localStorage', {
      value: { getItem: (k: string) => kept.get(k) ?? null, setItem() {}, removeItem() {} },
      configurable: true,
      writable: true,
    })
    try {
      const acme = laneOf(drawn(ON), 'acme')
      const web = bandOf(acme, 'web')
      expect(els(web)).toHaveLength(1)
      const head = find([web], el => hasClass(el, 'sub-head'))
      expect(head.attrs.get('title')).toBe('Unfold Web')
      expect(head.attrs.get('aria-expanded')).toBe('false')
      expect(textOf(head)).toBe('Web2')
      expect(cardsOf(acme)).toEqual(['own', 'a1', 'o1'])
      // Off, a fold kept from before folds nothing.
      expect(findAll([laneOf(drawn(PLAIN), 'acme')], el => el.tag === 'article')).toHaveLength(5)
    } finally {
      if (before) Object.defineProperty(g, 'localStorage', before)
      else delete g.localStorage
    }
  })

  test('off: the board draws as before, whatever sub-lanes the payload names', () => {
    const offWithSubs = payload({ categories: [ACME, OTHER], items: ITEMS })
    expect(canonical(drawn(offWithSubs))).toBe(canonical(drawn(PLAIN)))
    expect(canonical(drawn(offWithSubs))).not.toContain('sub-')
    expect(canonical(drawn(offWithSubs))).toContain('idle-toggle')
    // On, a lane without sub-lanes still has just its own grid.
    const other = laneOf(drawn(ON), 'other')
    expect(findAll([other], el => hasClass(el, 'lane-grid'))).toHaveLength(1)
    expect(cardsOf(colOf(other, 'done'))).toEqual(['x'])
  })
})

describe('the categories panel', () => {
  const panel = (data: BoardPayload) =>
    renderInBoard(
      <PanelProvider viewport={() => ({ w: 1440, h: 900 })}>
        <CategoriesPanel open={false} focus={null} onClose={() => {}} onOpen={() => {}} />
      </PanelProvider>,
      board({ data }),
    )
  const rowOf = (nodes: Node[], id: string) =>
    find(nodes, el => hasClass(el, 'cat-row') && el.attrs.get('data-id') === id)

  test('on: under each lane its sub-lanes with their counts, and the field that adds one; off, the rows as before', () => {
    const acme = rowOf(panel(ON), 'acme')
    const subs = findAll([acme], el => hasClass(el, 'sub-row'))
    expect(subs.map(el => el.attrs.get('data-sub'))).toEqual(['web', 'api', 'ops'])
    expect(subs.map(el => textOf(find([el], e => hasClass(e, 'sub-n'))))).toEqual([
      '2 sessions',
      '1 session',
      '1 session',
    ])
    expect(findAll([acme], el => hasClass(el, 'sub-add'))).toHaveLength(1)
    // A lane with none yet: only the field, where its first one is made.
    const other = rowOf(panel(ON), 'other')
    expect(findAll([other], el => hasClass(el, 'sub-row'))).toEqual([])
    expect(findAll([other], el => hasClass(el, 'sub-add'))).toHaveLength(1)
    const offWithSubs = payload({ categories: [ACME, OTHER], items: ITEMS })
    expect(canonical(panel(offWithSubs))).toBe(canonical(panel(PLAIN)))
    expect(canonical(panel(PLAIN))).not.toContain('sub-')
  })
})

/** The board's session actions on `data`, what they dispatch kept. */
function actionsOn(data: BoardPayload) {
  const dispatched: BoardAction[] = []
  const got: { actions?: SessionActions } = {}
  function Grab() {
    got.actions = useSessionActions()
    return null
  }
  renderInBoard(<Grab />, board({ data, dispatch: a => void dispatched.push(a) }))
  if (!got.actions) throw new Error('no actions')
  return { actions: got.actions, dispatched }
}
const withoutAt = (actions: BoardAction[]) => actions.map(a => ({ ...a, at: 0 }))

describe('moving', () => {
  test('on: a card goes to a sub-lane, back to the lane itself, to another lane, into a sub-lane of another', async () => {
    const { actions, dispatched } = actionsOn(ON)
    const calls = answers()
    await actions.moveCard('own', { cat: null, column: null, sub: 'web' })
    await actions.moveCard('w1', { cat: null, column: null, sub: '' })
    await actions.moveCard('w1', { cat: 'other', column: null })
    await actions.moveCard('x', { cat: 'acme', column: null, sub: 'api' })
    await actions.moveCard('w2', { cat: null, column: 'done', sub: 'api' })
    await actions.moveCard('w1', { cat: null, column: 'idle' })
    expect(sent(calls)).toEqual([
      ['/api/session/own/card', 'POST', '1', { category: 'acme', subLane: 'web' }],
      ['/api/session/w1/card', 'POST', '1', { category: 'acme', subLane: '' }],
      ['/api/session/w1/card', 'POST', '1', { category: 'other', subLane: '' }],
      ['/api/session/x/card', 'POST', '1', { category: 'acme', subLane: 'api' }],
      ['/api/session/w2/card', 'POST', '1', { category: 'acme', subLane: 'api', column: 'done' }],
      ['/api/session/w1/card', 'POST', '1', { column: 'idle' }],
    ])
    expect(withoutAt(dispatched).slice(0, 2)).toEqual([
      { type: 'move', key: 'own', cat: null, column: null, sub: 'web', at: 0 },
      { type: 'move', key: 'w1', cat: null, column: null, sub: '', at: 0 },
    ])
    expect(withoutAt(dispatched).at(-1)).toEqual({ type: 'move', key: 'w1', cat: null, column: 'idle', at: 0 })
  })

  test('on: refused, the card goes back and says why', async () => {
    const { actions, dispatched } = actionsOn(ON)
    answers([409, { ok: false, error: 'no such sub-lane' }])
    await actions.moveCard('own', { cat: null, column: null, sub: 'gone' })
    expect(dispatched.map(a => a.type)).toEqual(['move', 'unmove'])
  })

  test("off: today's request bodies, and a sub-lane named is no move", async () => {
    const { actions, dispatched } = actionsOn(PLAIN)
    const calls = answers()
    await actions.moveCard('own', { cat: null, column: null, sub: 'web' })
    await actions.moveCard('w1', { cat: 'other', column: null })
    await actions.moveCard('w1', { cat: null, column: 'idle' })
    expect(sent(calls)).toEqual([
      ['/api/session/w1/card', 'POST', '1', { category: 'other' }],
      ['/api/session/w1/card', 'POST', '1', { column: 'idle' }],
    ])
    expect(withoutAt(dispatched)).toEqual([
      { type: 'move', key: 'w1', cat: 'other', column: null, at: 0 },
      { type: 'move', key: 'w1', cat: null, column: 'idle', at: 0 },
    ])
  })

  test('a drag: the group under the pointer, the lane itself outside its groups; a lane without sub-lanes as before', () => {
    const w = new FakeWorld({ viewport: { w: 800, h: 600 } })
    w.install()
    try {
      const html =
        '<section class="lane" data-cat="acme" data-subs=""><div class="lane-grid"><div class="col" data-col="done" id="col">' +
        '<article class="card" data-key="own" id="own"></article>' +
        '</div></div><div class="sub-group" data-sub="web" id="group"><button class="sub-head" id="head">Web</button>' +
        '<div class="lane-grid"><div class="col" data-col="done"><article class="card" data-key="w1" id="w1"></article></div>' +
        '<div class="col" data-col="idle" id="cell"></div></div></div></section>' +
        '<section class="lane" data-cat="other"><div class="lane-grid"><div class="col" data-col="idle" id="plain"></div></div></section>'
      for (const node of parseHtml(html)) if (node.kind === 'element') w.mount(node)
      const at = (id: string) => {
        const el = w.document.getElementById(id)
        if (!el) throw new Error(`no #${id}`)
        return placeAt(asDom(el))
      }
      expect(at('w1')).toEqual({ lane: 'acme', column: 'done', sub: 'web' })
      expect(at('cell')).toEqual({ lane: 'acme', column: 'idle', sub: 'web' })
      for (const id of ['head', 'group']) expect(at(id)).toEqual({ lane: 'acme', column: null, sub: 'web' })
      for (const id of ['own', 'col']) expect(at(id)).toEqual({ lane: 'acme', column: 'done', sub: '' })
      expect(at('plain')).toEqual({ lane: 'other', column: 'idle' })
      expect(placeAt(null)).toEqual({ lane: null, column: null })
    } finally {
      w.uninstall()
    }
  })

  test("the menus' move hands the sub-lane on; without one, as before", async () => {
    const moved: unknown[] = []
    const act = boardActions({
      ...({} as ActionDeps),
      t: () => en,
      canEdit: () => true,
      canMutate: () => true,
      actions: { ...({} as SessionActions), moveCard: async (key, to) => void moved.push([key, to]) },
    })
    act.move('w1', { cat: 'acme', sub: 'api' })
    act.move('w1', { cat: 'other' })
    act.move('w1', { column: 'done' })
    expect(moved).toEqual([
      ['w1', { cat: 'acme', column: null, sub: 'api' }],
      ['w1', { cat: 'other', column: null }],
      ['w1', { cat: null, column: 'done' }],
    ])
  })
})

describe('menus', () => {
  const ids = (items: readonly MenuEntry[] | undefined): string[] =>
    (items ?? []).flatMap(i =>
      'separator' in i && i.separator
        ? []
        : [`${i.id}${i.checked ? ' ✓' : ''}`, ...ids('submenu' in i ? (i.submenu ?? undefined) : undefined)],
    )

  function world(html: string) {
    const w = new FakeWorld({ viewport: { w: 800, h: 600 } })
    w.install()
    for (const node of parseHtml(html)) if (node.kind === 'element') w.mount(node)
    return w
  }
  function deps(on: boolean, calls: unknown[]): BoardMenuDeps {
    return {
      t: () => en,
      canMutate: () => true,
      canEdit: () => true,
      item: key => ITEMS.find(i => i.key === key),
      column: it => it.column,
      category: it => it.category,
      ...(on && { subLane: (it: Item) => it.subLane ?? '' }),
      state: () => ({
        open: null,
        filter: [],
        sleepers: false,
        data: on ? { categories: [ACME, OTHER], subLanes: true } : { categories: [lane('acme', 'Acme'), OTHER] },
      }),
      tidyCount: () => 0,
      do: {
        ...({} as BoardMenuDeps['do']),
        move: (key, to) => void calls.push(['move', key, to]),
        cats: (...args: unknown[]) => void calls.push(['cats', ...args]),
      },
    }
  }

  test("a card's lanes: its sub-lanes under its lane, its own checked; a pick moves it there", () => {
    const w = world('<article class="card" data-key="w2" tabindex="0" id="card"><span class="name">w2</span></article>')
    try {
      const calls: unknown[] = []
      const menu = menuFor(w.document.getElementById('card'), { x: 0, y: 0 }, deps(true, calls))
      expect(ids(menu?.items).filter(id => id.startsWith('cat:'))).toEqual([
        'cat:acme',
        'cat:acme/web ✓',
        'cat:acme/api',
        'cat:acme/ops',
        'cat:other',
      ])
      menu?.pick('cat:acme/api')
      menu?.pick('cat:acme')
      menu?.pick('cat:other')
      expect(calls).toEqual([
        ['move', 'w2', { cat: 'acme', sub: 'api' }],
        ['move', 'w2', { cat: 'acme' }],
        ['move', 'w2', { cat: 'other' }],
      ])
      // Off: the lanes alone, as before.
      const off = menuFor(w.document.getElementById('card'), { x: 0, y: 0 }, deps(false, calls))
      expect(ids(off?.items).filter(id => id.startsWith('cat:'))).toEqual(['cat:acme ✓', 'cat:other'])
    } finally {
      w.uninstall()
    }
  })

  test("the lane's menu, from its head or a sub-lane's: Sub-lanes… opens the panel at them, only while on", () => {
    const w = world(
      '<section class="lane" data-cat="acme"><div class="lane-bar"><header class="lane-head" id="head">Acme</header></div>' +
        '<div class="sub-group" data-sub="web"><button class="sub-head" id="sub">Web</button></div></section>',
    )
    try {
      const calls: unknown[] = []
      for (const id of ['head', 'sub']) {
        const menu = menuFor(w.document.getElementById(id), { x: 0, y: 0 }, deps(true, calls))
        expect(ids(menu?.items)).toContain('subLanes')
        menu?.pick('subLanes')
      }
      expect(calls).toEqual([
        ['cats', 'acme', 'subs'],
        ['cats', 'acme', 'subs'],
      ])
      expect(ids(menuFor(w.document.getElementById('head'), { x: 0, y: 0 }, deps(false, calls))?.items)).not.toContain(
        'subLanes',
      )
    } finally {
      w.uninstall()
    }
  })

  test("the sheet's lane pill: the sub-lanes too, a pick moves the card into one", () => {
    const opened: { items: readonly MenuEntry[]; onPick?: (id: string) => void }[] = []
    const moves: unknown[] = []
    const w2 = ITEMS[2] as Item
    const pick = sheetPickMenuFrom({
      menu: {
        open: (items, options) => opened.push({ items, onPick: id => options.onPick?.(id, { id, label: id }) }),
        isOpen: () => false,
      },
      t: () => en,
      card: () => ({
        key: 'w2',
        item: w2,
        column: 'idle',
        category: 'acme',
        subLane: 'web',
        categories: [ACME, OTHER],
      }),
      move: (key, to) => moves.push([key, to]),
      coarse: () => false,
    })
    pick('category', { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } as unknown as HTMLElement, false)
    expect(ids(opened[0]?.items)).toEqual(['cat:acme', 'cat:acme/web ✓', 'cat:acme/api', 'cat:acme/ops', 'cat:other'])
    opened[0]?.onPick?.('cat:acme/ops')
    opened[0]?.onPick?.('cat:other')
    expect(moves).toEqual([
      ['w2', { cat: 'acme', column: null, sub: 'ops' }],
      ['w2', { cat: 'other', column: null }],
    ])
  })
})

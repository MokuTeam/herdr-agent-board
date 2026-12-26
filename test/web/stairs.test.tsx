// The staircase (web/src/models/stairs.ts, hooks/useStairs.ts, styles/stairs.css): a board too
// narrow to give each column with cards a card's readable width beside the empty ones' heads lays
// its cards out in one list, lane by lane, each a card's width, its left edge at its column's step,
// the steps small and in the columns' order, a card's dot its column's colour as its head's dot is;
// Idle on the last step, its cards ending at the board's right edge, or, on a board with no room for
// all the steps, past that edge, where the board scrolls sideways, its scrollbar at the window's
// bottom and the lane titles staying at the left; the heads a legend in one row, Idle's at its right end.
// When it applies, by the board's own width; the sizes; where each column's cards start; their
// order; the stylesheet and its gate; dragging a card in it; the keys. A board with room, a phone
// and a narrow window's stacked column are as they were.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GridLane } from '../../src/core/grid-nav.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { ColumnId, Item } from '../../src/core/types.ts'
import { Board } from '../../web/src/components/Board.tsx'
import { ColumnsHead } from '../../web/src/components/ColumnsHead.tsx'
import { Lane } from '../../web/src/components/Lane.tsx'
import { dropPlaceAt, scrollSideways } from '../../web/src/hooks/useCardDrag.ts'
import { documentStairs, roomNow, type StairsPage, stairs } from '../../web/src/hooks/useStairs.ts'
import { dropTarget, lanesOf, NO_MOVES } from '../../web/src/models/board-view.ts'
import {
  type BoardRoom,
  boardStep,
  nearestHead,
  STAIRS,
  sidewaysStep,
  stairsLayout,
  stairsPlace,
  stairsWanted,
} from '../../web/src/models/stairs.ts'
import { COLUMN_COLORS, type ColumnHead } from '../../web/src/models/toolbar.ts'
import type { BoardUi } from '../../web/src/state/board-ui.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { CATEGORIES } from './support/board-scene.tsx'
import { box, type FakeElement, FakeWorld, type RectBox } from './support/fake-dom.ts'
import { findAll, type Node } from './support/markup.ts'

const WEB = join(import.meta.dir, '..', '..', 'web')
const read = (sheet: string) => readFileSync(join(WEB, 'styles', sheet), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const css = read('stairs.css')
const GATE = ':root[data-stairs]'
/** With Idle past the board's right edge. */
const ASIDE = ':root[data-stairs="aside"]'
const CONTAINER = '@container page (min-width: 961px)'
const COLUMNS = Object.keys(COLUMN_COLORS) as ColumnId[]

/** Every style rule of a sheet: its selectors, its declarations and the group rules it sits in. */
function rulesIn(text: string): { selectors: string[]; decls: Record<string, string>; at: string[] }[] {
  const out: { selectors: string[]; decls: Record<string, string>; at: string[] }[] = []
  const walk = (from: number, to: number, at: string[]) => {
    let i = from
    while (i < to) {
      const open = text.indexOf('{', i)
      if (open < 0 || open >= to) return
      const prelude = text.slice(i, open).trim()
      let depth = 0
      let close = open
      for (; close < to; close++) {
        if (text[close] === '{') depth++
        else if (text[close] === '}' && --depth === 0) break
      }
      if (prelude.startsWith('@')) walk(open + 1, close, [...at, prelude.replace(/\s+/g, ' ')])
      else {
        const decls: Record<string, string> = {}
        for (const d of text.slice(open + 1, close).split(';')) {
          const colon = d.indexOf(':')
          if (colon > 0) decls[d.slice(0, colon).trim()] = d.slice(colon + 1).trim()
        }
        out.push({ selectors: prelude.split(',').map(s => s.trim().replace(/\s+/g, ' ')), decls, at })
      }
      i = close + 1
    }
  }
  walk(0, text.length, [])
  return out
}

const rules = rulesIn(css)
/** The declarations of the rules for `selector` in the staircase's sheet, merged. */
const of = (selector: string): Record<string, string> =>
  Object.assign({}, ...rules.filter(r => r.selectors.includes(selector)).map(r => r.decls))

/** A simple selector's specificity, as [ids, classes and attributes and pseudo-classes, types]. */
function specificity(of: string): [number, number, number] {
  // :not() and :is() count as what they hold.
  const selector = of.replace(/:(not|is)\(/g, '(')
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) ?? []).length
  const types = selector.replace(/\[[^\]]+\]|::?[\w-]+|[#.][\w-]+/g, ' ').match(/\b[a-z]+\b/g)?.length ?? 0
  return [ids, classes, types]
}
const outranks = (a: string, b: string) => {
  const [x, y] = [specificity(a), specificity(b)]
  return x[0] !== y[0] ? x[0] > y[0] : x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2]
}

/** app.css's own: an empty column's width (its head's) and the gap between columns. */
const app = read('app.css')
const SIZES = {
  colMin: Number.parseFloat(/--col-min:\s*([\d.]+)px/.exec(app)?.[1] ?? 'NaN'),
  gap: Number.parseFloat(/--gap:\s*([\d.]+)px/.exec(app)?.[1] ?? 'NaN'),
}
const GUTTER = 28
/** The heads with the first `full` columns holding cards. */
const heads = (full: number) => COLUMNS.map((id, i) => ({ id, vacant: i >= full }))
/** A window `w` wide, the board `board` wide in it (a panel docked at a side takes the rest). */
const at = (w: number, boardWidth = w): BoardRoom => ({
  page: w,
  room: boardWidth - 2 * GUTTER,
  ...SIZES,
  gutter: GUTTER,
  bar: 0,
})
/** Beside a side panel of its default 560px: the board makes it room (a wide window) or keeps clear of it all the same (styles/beside.css). */
const beside = (w: number) => at(w, w - 560)

describe('when the board is a staircase: by its own width', () => {
  test('app.css’s sizes, and the least width of a column with cards is beside.css’s --col-card', () => {
    expect(SIZES).toEqual({ colMin: 136, gap: 12 })
    const card = /--col-card:\s*([\d.]+)px/.exec(read('beside.css'))?.[1]
    // So beside a panel, wherever the columns stay, their tracks fit (no sideways scrolling).
    expect(Number(card)).toBe(STAIRS.column)
    expect(STAIRS.column).toBe(210)
  })

  test('an iPad in landscape with the panel docked at a side: a staircase, however few columns have cards', () => {
    for (const w of [1133, 1180, 1194, 1366])
      for (let full = 1; full <= 5; full++)
        expect([w, full, stairsWanted(heads(full), beside(w))]).toEqual([w, full, true])
    // The owner's: a board about 590 wide.
    expect(stairsWanted(heads(1), at(1180, 590))).toBe(true)
  })

  test('the same iPad with the panel closed keeps its columns, all five with cards too', () => {
    for (let full = 1; full <= 5; full++) expect(stairsWanted(heads(full), at(1180))).toBe(false)
  })

  test('a desktop window with room keeps its columns, beside a panel too', () => {
    for (let full = 1; full <= 5; full++) {
      expect(stairsWanted(heads(full), at(1440))).toBe(false)
      expect(stairsWanted(heads(full), at(1920))).toBe(false)
      // 1920 wide, the board makes the panel room: 1360 left.
      expect(stairsWanted(heads(full), beside(1920))).toBe(false)
    }
  })

  test('the switch point: every column with cards at 210px, every empty one at its head’s, and the gaps', () => {
    // Three with cards, two empty: 3 × 210 + 2 × 136 + 4 × 12 = 950.
    const need = 3 * 210 + 2 * 136 + 4 * 12
    const r = (room: number): BoardRoom => ({ page: 1200, room, ...SIZES, gutter: GUTTER, bar: 0 })
    expect(stairsWanted(heads(3), r(need - 1))).toBe(true)
    expect(stairsWanted(heads(3), r(need))).toBe(false)
    // A laptop 1440 wide with the panel over the board (880 left): one column with cards fits, two do not.
    expect(stairsWanted(heads(1), beside(1440))).toBe(false)
    expect(stairsWanted(heads(2), beside(1440))).toBe(true)
    // A window 1000 wide with no panel (944 for the columns): two with cards fit, three do not.
    expect(stairsWanted(heads(2), at(1000))).toBe(false)
    expect(stairsWanted(heads(3), at(1000))).toBe(true)
  })

  test('never on a phone or where the page stacks its columns, never with no card on show', () => {
    for (let full = 1; full <= 5; full++) {
      expect(stairsWanted(heads(full), at(390))).toBe(false)
      expect(stairsWanted(heads(full), at(760))).toBe(false)
      expect(stairsWanted(heads(full), at(820))).toBe(false)
      expect(stairsWanted(heads(full), at(900, 328))).toBe(false)
      expect(stairsWanted(heads(full), at(960))).toBe(false)
    }
    expect(stairsWanted(heads(5), at(961))).toBe(true)
    expect(stairsWanted(heads(0), beside(1180))).toBe(false)
    // app.css stacks the columns up to 960px; the staircase's sheet starts above it.
    expect(app).toContain(`@container page (max-width: ${STAIRS.stacked}px)`)
    expect(css).toContain(`@container page (min-width: ${STAIRS.stacked + 1}px)`)
  })
})

/** The owner's iPad in landscape, the panel docked at a side: the board 590 wide. */
const OWNER = { room: 590 - 2 * GUTTER, gutter: GUTTER }
/** The same with the panel made wider: no room for all five steps. */
const TIGHT = { room: 540 - 2 * GUTTER, gutter: GUTTER }
/** What five columns need: the least card, and the least step for each but the first. */
const ALL = STAIRS.card.min + 4 * STAIRS.indent

describe('the sizes: wide cards, small steps in the columns’ order, Idle’s the last', () => {
  test('a tall window (a board 1066 for its cards): five steps, Idle’s cards ending at the board’s edge', () => {
    const l = stairsLayout(COLUMNS, { room: 1066, gutter: 20 })
    expect(l).toEqual({ card: 420, steps: { work: 0, me: 161.5, ext: 323, done: 484.5, idle: 646 }, aside: false })
    expect((l.steps.idle ?? 0) + l.card).toBe(1066)
  })

  test('on the owner’s iPad beside the panel: five steps 52 apart', () => {
    const l = stairsLayout(COLUMNS, OWNER)
    expect(l).toEqual({ card: 326, steps: { work: 0, me: 52, ext: 104, done: 156, idle: 208 }, aside: false })
    expect((l.steps.idle ?? 0) + l.card).toBe(OWNER.room)
  })

  test('Idle goes past the edge with less than the least card and its four steps: 528 fits, 527 does not', () => {
    expect(ALL).toBe(528)
    expect(stairsLayout(COLUMNS, { room: 528, gutter: GUTTER })).toEqual({
      card: 320,
      steps: { work: 0, me: 52, ext: 104, done: 156, idle: 208 },
      aside: false,
    })
    // The four others share it: the cards wider again, Done's ending at the edge, Idle's past it.
    const l = stairsLayout(COLUMNS, { room: 527, gutter: GUTTER })
    expect(l).toEqual({
      card: 371,
      steps: { work: 0, me: 52, ext: 104, done: 156, idle: 527 + GUTTER },
      aside: true,
    })
    expect((l.steps.done ?? 0) + l.card).toBe(527)
    // Fewer columns need less.
    expect(stairsLayout(COLUMNS.slice(1), { room: 476, gutter: GUTTER }).aside).toBe(false)
    expect(stairsLayout(COLUMNS.slice(1), { room: 475, gutter: GUTTER }).aside).toBe(true)
  })

  test('with room for all: a card 320 to 420 wide, even steps, nothing past the board’s edge by any fraction', () => {
    for (let room = ALL; room <= 1100; room += 0.37) {
      const l = stairsLayout(COLUMNS, { room, gutter: GUTTER })
      expect(l.aside).toBe(false)
      expect(l.card).toBeGreaterThanOrEqual(STAIRS.card.min)
      expect(l.card).toBeLessThanOrEqual(STAIRS.card.max)
      const five = COLUMNS.map(id => l.steps[id] ?? Number.NaN)
      expect(five[0]).toBe(0)
      for (let i = 1; i < 5; i++)
        expect((five[i] ?? 0) - (five[i - 1] ?? 0)).toBeGreaterThanOrEqual(STAIRS.indent - 0.011)
      const end = (five[4] ?? 0) + l.card
      expect(end).toBeLessThanOrEqual(room + 1e-6)
      expect(end).toBeGreaterThan(room - 0.03)
    }
  })

  test('with less: the four columns fill what the board shows, Idle out of sight', () => {
    for (let room = 300; room < ALL; room += 7) {
      const l = stairsLayout(COLUMNS, { room, gutter: GUTTER })
      const s = l.steps
      expect(l.aside).toBe(true)
      expect(l.card).toBeGreaterThanOrEqual(STAIRS.card.min)
      expect(l.card).toBeLessThanOrEqual(STAIRS.card.max)
      const four = [s.work, s.me, s.ext, s.done].map(v => v ?? Number.NaN)
      expect(four).toEqual([0, 52, 104, 156])
      const last = (s.done ?? 0) + l.card
      if (l.card > STAIRS.card.min) expect(last).toBeLessThanOrEqual(room + 0.01)
      expect(s.idle ?? 0).toBeGreaterThanOrEqual(room + GUTTER - 0.01)
      expect(s.idle ?? 0).toBeGreaterThanOrEqual(last + GUTTER - 0.01)
    }
  })

  test('Idle folded to its counts takes no step: the four fill the board, past its edge only where they do not fit', () => {
    expect(stairsLayout(COLUMNS, { room: 1066, gutter: 20 }, 0, true)).toEqual({
      card: 420,
      steps: { work: 0, me: 215.33, ext: 430.66, done: 646 },
      aside: false,
      counts: 'idle',
    })
    const owner = stairsLayout(COLUMNS, OWNER, 0, true)
    expect(owner).toEqual({ card: 378, steps: { work: 0, me: 52, ext: 104, done: 156 }, aside: false, counts: 'idle' })
    expect((owner.steps.done ?? 0) + owner.card).toBe(OWNER.room)
    // Where Idle unfolded would go past the edge, folded the four fit: nothing scrolls sideways.
    expect(stairsLayout(COLUMNS, { room: 527, gutter: GUTTER }).aside).toBe(true)
    expect(stairsLayout(COLUMNS, { room: 527, gutter: GUTTER }, 0, true)).toEqual({
      card: 371,
      steps: { work: 0, me: 52, ext: 104, done: 156 },
      aside: false,
      counts: 'idle',
    })
    expect(stairsLayout(COLUMNS, { room: 476, gutter: GUTTER }, 0, true).aside).toBe(false)
    // Less than the four's least: they go past the edge, and Idle has no step there either.
    expect(stairsLayout(COLUMNS, { room: 475, gutter: GUTTER }, 0, true)).toEqual({
      card: 320,
      steps: { work: 0, me: 52, ext: 104, done: 156 },
      aside: true,
      counts: 'idle',
    })
    // No Idle among the columns: nothing folded.
    expect(stairsLayout(COLUMNS.slice(0, 4), OWNER, 0, true)).toEqual(stairsLayout(COLUMNS.slice(0, 4), OWNER))
  })

  test('a wider board: the card at its widest, the steps wider; a narrower one: the card at its least', () => {
    const wide = stairsLayout(COLUMNS, { room: 905, gutter: GUTTER })
    expect(wide.card).toBe(420)
    expect(wide.steps.me).toBeCloseTo((905 - 420) / 4, 1)
    expect(stairsLayout(COLUMNS, { room: 420, gutter: GUTTER })).toEqual({
      card: 320,
      steps: { work: 0, me: 52, ext: 104, done: 156, idle: 320 + 156 + GUTTER },
      aside: true,
    })
  })
})

describe('turning it on and off', () => {
  /** A page recording what is written. */
  function fakePage() {
    const log: unknown[] = []
    const page: StairsPage = {
      turn: on => void log.push(['turn', on]),
      sizes: layout => void log.push(['sizes', layout]),
    }
    return { log, page }
  }

  test('a board with room: nothing written', () => {
    const p = fakePage()
    const s = stairs(p.page)
    s.fit(heads(5))
    s.room(at(1440))
    s.fit(heads(3))
    s.room(beside(1920))
    expect(p.log).toEqual([])
  })

  test('too narrow: on, then the sizes for the board’s width', () => {
    const p = fakePage()
    const s = stairs(p.page)
    s.fit(heads(2))
    s.room(at(1180, 590))
    expect(p.log).toEqual([
      ['turn', true],
      ['sizes', stairsLayout(COLUMNS, OWNER)],
    ])
    // Drawn again, nothing moved: nothing written.
    s.fit(heads(2))
    s.fit(heads(3))
    expect(p.log).toHaveLength(2)
  })

  test('the sizes follow the board’s width', () => {
    const p = fakePage()
    const s = stairs(p.page)
    s.fit(heads(2))
    s.room(at(1180, 590))
    s.room(at(1180, 620))
    expect(p.log.at(-1)).toEqual(['sizes', stairsLayout(COLUMNS, { room: 620 - 56, gutter: GUTTER })])
  })

  test('Idle past the edge and back where the page’s scrollbar comes and goes with it: it does not flicker', () => {
    const p = fakePage()
    const s = stairs(p.page)
    const room = (px: number, bar = 0) => s.room({ ...at(1180), room: px, bar })
    const shown = () => (p.log.at(-1) as [string, { aside: boolean }])[1].aside
    s.fit(heads(5))
    room(530)
    expect(shown()).toBe(false)
    // The page is taller than the window: its scrollbar takes 10px of the board, and Idle goes.
    room(520, 10)
    expect(shown()).toBe(true)
    // With wider cards the page fits, and the scrollbar's room is the board's again: Idle stays away.
    room(530)
    expect(shown()).toBe(true)
    room(537)
    expect(shown()).toBe(true)
    // It comes back once there is room for it with the scrollbar.
    room(538)
    expect(shown()).toBe(false)
    room(530)
    expect(shown()).toBe(false)
  })

  test('where a scrollbar takes no room (an iPad), Idle is back at the width it left at', () => {
    const p = fakePage()
    const s = stairs(p.page)
    s.fit(heads(5))
    for (const [px, aside] of [
      [528, false],
      [527, true],
      [528, false],
    ] as const) {
      s.room({ ...at(1180), room: px })
      expect((p.log.at(-1) as [string, { aside: boolean }])[1].aside).toBe(aside)
    }
  })

  test('Idle folded to its counts and unfolded again: the sizes for each', () => {
    const p = fakePage()
    const s = stairs(p.page)
    // Folded, Idle is as narrow as an empty column (Toolbar.tsx): vacant.
    s.fit(heads(4), true)
    s.room(at(1180, 590))
    expect(p.log).toEqual([
      ['turn', true],
      ['sizes', stairsLayout(COLUMNS, OWNER, 0, true)],
    ])
    s.fit(heads(5))
    expect(p.log.at(-1)).toEqual(['sizes', stairsLayout(COLUMNS, OWNER)])
  })

  test('off again when the panel closes, the columns empty, or the board goes', () => {
    for (const away of [
      (s: ReturnType<typeof stairs>) => s.room(at(1180)),
      (s: ReturnType<typeof stairs>) => s.fit(heads(0)),
      (s: ReturnType<typeof stairs>) => s.room(null),
    ]) {
      const p = fakePage()
      const s = stairs(p.page)
      s.fit(heads(4))
      s.room(beside(1180))
      away(s)
      expect(p.log.at(-1)).toEqual(['turn', false])
    }
  })
})

/** A world with the page's column heads (as ColumnsHead draws them) and the board (as Board draws it). */
const ITEMS: Item[] = [
  item({ key: 'a1', category: 'proj', column: 'work', status: 'working' }),
  item({ key: 'a2', category: 'proj', column: 'me' }),
  item({ key: 'a3', category: 'proj', column: 'me' }),
  item({ key: 'a4', category: 'proj', column: 'done' }),
  item({ key: 'b1', category: 'other', column: 'work', status: 'working' }),
  item({ key: 'b2', category: 'other', column: 'ext' }),
  item({ key: 'b3', category: 'other', column: 'idle' }),
]
const HEADS: ColumnHead[] = COLUMNS.map(id => ({ id, title: id, color: COLUMN_COLORS[id], n: 1, vacant: false }))
/** Steps in the window, for the drop place's own rules. */
const HEAD_LEFT: Record<string, number> = { work: 28, me: 128, ext: 232, done: 366, idle: 453 }
/** The owner's iPad: the board 590 wide at the window's left, its heads' row at its gutter. */
let boardWidth = 590
const HEADS_ROW = box(GUTTER, 90, 590 - 2 * GUTTER, 44)

let world: FakeWorld
const html = () => world.document.documentElement
/** <html>'s inline style, as the page's code writes it. */
const htmlStyle = () => html().style as unknown as CSSStyleDeclaration
function mountPage(data: BoardPayload = payload({ items: ITEMS, categories: CATEGORIES }), ui: Partial<BoardUi> = {}) {
  const context = board({ data, ui })
  const idle = { collapsed: ui.idleCollapsed === true, onToggle: () => {} }
  for (const nodes of [
    renderInBoard(<ColumnsHead heads={HEADS} {...idle} />, context),
    renderInBoard(<Board />, context),
  ])
    for (const node of nodes) if (node.kind === 'element') world.mount(node)
}
const el = (selector: string): FakeElement => {
  const found = html().querySelector(selector)
  if (!found) throw new Error(`no ${selector}`)
  return found
}
/** A card of the page, as an element the drag's code takes. */
const card = (key: string) => el(`.card[data-key="${key}"]`) as unknown as Element
const under = (selector: string) => el(selector) as unknown as Element

beforeEach(() => {
  boardWidth = 590
  world = new FakeWorld({
    viewport: { w: 1180, h: 820 },
    rects: (e: FakeElement): RectBox | null => {
      const col = e.getAttribute('data-col')
      if (e.getAttribute('class')?.split(' ').includes('col-head') && col) return box(HEAD_LEFT[col] ?? 0, 96, 90, 20)
      if (e.getAttribute('id') === 'board') return box(0, 0, boardWidth, 2000)
      if (e.getAttribute('id') === 'columns-head') return HEADS_ROW
      return null
    },
  })
  world.install()
})
afterEach(async () => {
  try {
    await world.settle()
  } finally {
    world.uninstall()
  }
})

describe('where each column’s cards start, and what ties them to their head', () => {
  test('the sizes written on <html> and taken away', () => {
    htmlStyle().setProperty('--cols', 'kept')
    const page = documentStairs()
    page.turn(true)
    page.sizes(stairsLayout(COLUMNS, OWNER))
    expect(html().getAttribute('data-stairs')).toBe('')
    const written = (name: string) => htmlStyle().getPropertyValue(name)
    expect(written('--stair-card')).toBe('326px')
    expect(COLUMNS.map(id => written(`--stair-${id}`))).toEqual(['0px', '52px', '104px', '156px', '208px'])
    // No room for all the steps: the attribute says Idle is out of sight, and takes it back.
    page.sizes(stairsLayout(COLUMNS, TIGHT))
    expect(html().getAttribute('data-stairs')).toBe('aside')
    expect(written('--stair-idle')).toBe('512px')
    page.sizes(stairsLayout(COLUMNS, OWNER))
    expect(html().getAttribute('data-stairs')).toBe('')
    // Idle folded to its counts: no step, at the right end (stairs.css: its margin, auto).
    page.sizes(stairsLayout(COLUMNS, OWNER, 0, true))
    expect(COLUMNS.map(id => written(`--stair-${id}`))).toEqual(['0px', '52px', '104px', '156px', 'auto'])
    page.sizes(stairsLayout(COLUMNS, OWNER))
    expect(written('--stair-idle')).toBe('208px')
    page.turn(false)
    expect(html().hasAttribute('data-stairs')).toBe(false)
    for (const name of ['--stair-card', ...COLUMNS.map(id => `--stair-${id}`)]) expect(written(name)).toBe('')
    expect(written('--cols')).toBe('kept')
  })

  test('each column’s cards a card’s width at its step', () => {
    // The least card until the sizes are written; then the card's width as written.
    expect(of(GATE)['--stair-card']).toBe(`${STAIRS.card.min}px`)
    expect(of(`${GATE} .lane-grid > .col`)).toEqual({ width: 'var(--stair-card)', 'max-width': 'none' })
    for (const id of COLUMNS)
      expect(of(`${GATE} .lane-grid > [data-col="${id}"]`)['margin-left']).toBe(`var(--stair-${id}, 0px)`)
  })

  test('a card’s dot is its column’s colour, as its head’s dot is, in the Classic and the Terminal style', () => {
    mountPage()
    const dotOf = (selector: string) => el(`${selector} .dot`).getAttribute('style')
    for (const id of COLUMNS) {
      const key = ITEMS.find(i => i.column === id)?.key
      expect(dotOf(`#columns-head [data-col="${id}"]`)).toBe(`--c:${COLUMN_COLORS[id]}`)
      expect(dotOf(`.card[data-key="${key}"]`)).toBe(`--c:${COLUMN_COLORS[id]}`)
    }
    // The Terminal style hides a head's dot: the staircase shows it, in the column's colour as the
    // card's dot (a glyph in var(--c)); the heads' words are in the same colours.
    const terminal = read('look-terminal.css')
    expect(terminal).toContain(':root[data-look="terminal"] .col-head .dot { display: none; }')
    // Idle's dot is in its fold's button (ColumnsHead.tsx IdleToggle): any dot of a head.
    const headDot = `${GATE} .columns-head > .col-head .dot`
    expect(of(headDot).display).toBe('block')
    expect(outranks(headDot, ':root[data-look="terminal"] .col-head .dot')).toBe(true)
    expect(terminal).toMatch(/\.card-top > \.dot \{[^}]*color: var\(--c, var\(--gray\)\);/)
    for (const [col, head, card] of [
      ['work', '--green', '--green'],
      ['me', '--orange', '--orange'],
      ['ext', '--purple', '--purple'],
      ['done', '--accent', '--blue'],
      ['idle', '--label-2', '--gray'],
    ] as const) {
      expect(terminal).toContain(`:root[data-look="terminal"] [data-col="${col}"] { --hc: var(${head}); }`)
      expect(COLUMN_COLORS[col]).toBe(`var(${card})`)
    }
    // The Terminal style's own: Done's blue is its accent, Idle's gray its second label colour.
    expect(terminal).toContain('--blue: var(--t-accent);')
    expect(terminal).toContain('--accent: var(--t-accent);')
    expect(terminal).toContain('--gray: var(--t-dim);')
    expect(terminal).toContain('--label-2: var(--t-dim);')
    // Idle's dot, a ring as its cards' are.
    expect(app).toContain('.dot.idle { background: none; box-shadow: inset 0 0 0 1.5px var(--gray); }')
    expect(of(`${GATE} .columns-head > [data-col="idle"] .dot`)).toEqual({
      background: 'none',
      'box-shadow': 'inset 0 0 0 1.5px var(--c, var(--gray))',
    })
  })

  test('the board’s width as the page lays it out: the page’s, and the board’s less its gutters', () => {
    world.uninstall()
    world = new FakeWorld({
      viewport: { w: 1180, h: 820 },
      rects: e => (e.getAttribute('id') === 'board' ? box(0, 0, 620, 900) : box(0, 0, 1180, 900)),
      computed: () =>
        ({
          paddingLeft: '28px',
          paddingRight: '28px',
          getPropertyValue: (name: string) => ({ '--col-min': '136px', '--gap': '12px' })[name] ?? '',
        }) as unknown as Record<string, string>,
    })
    world.install()
    const [page] = renderInBoard(
      <div className="page">
        <main className="board" id="board" />
      </div>,
      board(),
    )
    if (page?.kind === 'element') world.mount(page)
    expect(roomNow()).toEqual({ page: 1180, room: 620 - 56, colMin: 136, gap: 12, gutter: 28, bar: 0 })
  })
})

describe('the cards’ order: lane by lane, by column, then each column’s own', () => {
  test('one list from top to bottom, as the lane draws its columns and cards', () => {
    const items = [
      item({ key: 'i1', category: 'proj', column: 'idle' }),
      item({ key: 'd1', category: 'proj', column: 'done' }),
      item({ key: 'm1', category: 'proj', column: 'me' }),
      item({ key: 'd2', category: 'proj', column: 'done' }),
      item({ key: 'w1', category: 'proj', column: 'work' }),
      item({ key: 'm2', category: 'proj', column: 'me' }),
    ]
    const [lane] = lanesOf({ categories: CATEGORIES, columns: COLUMNS.map(id => ({ id })) }, items, [], NO_MOVES)
    if (!lane) throw new Error('no lane')
    const nodes: Node[] = renderInBoard(
      <Lane
        lane={lane}
        idle={{ collapsed: false, onToggle: () => {} }}
        lit={null}
        canMutate
        onNewSession={() => {}}
        renderCard={it => <div className="card" data-key={it.key} key={it.key} />}
      />,
      board(),
    )
    const keys = findAll(nodes, e => e.attrs.get('class') === 'card').map(e => e.attrs.get('data-key'))
    expect(keys).toEqual(['w1', 'm1', 'm2', 'd1', 'd2', 'i1'])
  })

  test('the sheet keeps that order: a column, its cards in the column, nothing reordered', () => {
    expect(of(`${GATE} .lane-grid`)).toEqual({
      display: 'flex',
      'flex-direction': 'column',
      gap: 'var(--stair-gap, 8px)',
    })
    for (const r of rules.filter(r => r.selectors.some(sel => /\.(lane|col|board|card)\b/.test(sel))))
      expect(Object.keys(r.decls).filter(d => /^(order|grid-row|grid-area|flex-flow)$/.test(d))).toEqual([])
    expect(css).not.toContain('-reverse')
    // An empty column takes no row; while a card is dragged, the one it would land in opens there.
    expect(of(`${GATE} .lane-grid > .col:not(.has-cards)`).display).toBe('none')
    expect(of(`${GATE} body.dragging .lane-grid > .col.drop`).display).toBe('flex')
    expect(outranks(`${GATE} body.dragging .lane-grid > .col.drop`, `${GATE} .lane-grid > .col:not(.has-cards)`)).toBe(
      true,
    )
    // The cards stand 8px apart in a column, the Terminal style's 10px: the list keeps that.
    expect(app).toMatch(/\.col \{ display: flex; flex-direction: column; gap: 8px;/)
    const terminal = read('look-terminal.css')
    expect(terminal).toContain(':root[data-look="terminal"] .col { gap: 10px; }')
    expect(terminal).toContain(':root[data-look="terminal"] { --stair-bar: var(--stair-card); --stair-gap: 10px; }')
  })
})

describe('the stylesheet', () => {
  test('every rule under :root[data-stairs], all but the card’s width and the page’s height where the page lays out columns', () => {
    expect(rules.length).toBeGreaterThan(15)
    for (const r of rules)
      for (const s of r.selectors) expect([s, s.startsWith(GATE) || s.startsWith(ASIDE)]).toEqual([s, true])
    // The page is the container: no rule in its own container's query reaches it.
    for (const r of rules)
      if (!r.selectors.includes(GATE) && !r.selectors.includes(`${ASIDE} .page`))
        expect([r.selectors[0], r.at[0]]).toEqual([r.selectors[0], CONTAINER])
    // Nothing for a phone or a narrow window's stacked column.
    expect(css).not.toContain('760px')
    expect(css).not.toMatch(/\(max-width/)
  })

  test('linked after the board’s sheets, before beside.css and the Terminal style', () => {
    const linked = [...readFileSync(join(WEB, 'index.html'), 'utf8').matchAll(/href="styles\/([\w-]+\.css)"/g)].map(
      m => m[1],
    )
    const i = linked.indexOf('stairs.css')
    for (const before of ['app.css', 'launch.css', 'cards.css', 'card-wrap.css', 'favorites.css', 'desktop.css'])
      expect(i).toBeGreaterThan(linked.indexOf(before))
    expect(i).toBe(linked.indexOf('beside.css') - 1)
  })

  test('the heads: a legend in one row, the four in their order, a longer name giving way first', () => {
    const row = `${GATE} .toolbar .columns-head`
    expect(of(row)).toEqual({ display: 'flex', overflow: 'hidden' })
    // app.css makes the row a grid, beside.css sets its columns beside a side panel: this outranks both.
    expect(outranks(row, '.columns-head')).toBe(true)
    expect(read('beside.css')).toContain(':root[data-panel-side] .columns-head { grid-template-columns:')
    expect(outranks(row, ':root[data-panel-side] .columns-head')).toBe(true)
    expect(of(`${GATE} .columns-head > .col-head`)).toEqual({ flex: '0 1 auto' })
    // A name gives way (cut short); its dot and count never do (app.css).
    expect(app).toContain('.col-head { display: flex; align-items: center; gap: 7px; min-width: 0;')
    expect(app).toContain(
      '.col-head .t { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }',
    )
    expect(app).toContain('.col-head .n { flex: none;')
    expect(app).toMatch(/\.dot \{ position: relative; flex: none;/)
  })

  test('Idle’s head at the row’s right end, with a › while Idle is out of sight, placed by the row: never past its clipped edge', () => {
    // bf18743 put it at Idle's step, past the row, by its margin and made it sticky at the right: a
    // sticky box keeps its margin box inside its containing block, so with the margin taking all the
    // room to its left it could not move back in, and the row's overflow clipped it away.
    const idle = of(`${GATE} .columns-head > [data-col="idle"]`)
    expect(idle).toEqual({ flex: 'none', 'margin-left': 'auto' })
    expect(of(`${ASIDE} .columns-head > [data-col="idle"]::after`).content).toBe('"›" / ""')
    expect(of(`${GATE} .columns-head > [data-col="idle"]::after`)).toEqual({})
    const headRules = rules.filter(r => r.selectors.some(sel => sel.includes('.columns-head')))
    expect(headRules.length).toBeGreaterThan(4)
    for (const r of headRules) {
      expect(Object.values(r.decls).filter(v => v.includes('--stair-'))).toEqual([])
      expect([r.decls.position, r.decls['grid-row'], r.decls['grid-column']]).toEqual([undefined, undefined, undefined])
    }
    expect(STAIRS.aside).toBe('idle')
  })

  test('the lanes as wide as the widest one’s steps; with Idle on screen the board does not scroll sideways', () => {
    expect(of(`${GATE} .board`)).toEqual({
      display: 'grid',
      'grid-template-columns': 'minmax(max-content, 1fr)',
      'align-content': 'start',
    })
    const fits = `${GATE}:not([data-stairs="aside"]) .board`
    expect(of(fits)).toEqual({ 'overflow-x': 'visible' })
    // Beside a docked panel beside.css lets the board scroll, and is linked after: this outranks it.
    expect(read('beside.css')).toContain(':root[data-panel-side] .board { overflow-x: auto;')
    expect(outranks(fits, ':root[data-panel-side] .board')).toBe(true)
  })

  test('with Idle out of sight it scrolls sideways, its scrollbar at the window’s bottom, over a panel docked there', () => {
    expect(of(`${ASIDE} .page`)).toEqual({ display: 'flex', 'flex-direction': 'column', 'min-height': '100dvh' })
    expect(of(`${ASIDE} .board`)).toEqual({
      flex: '1 0 auto',
      'margin-bottom': 'var(--room-bottom, 0px)',
      'padding-bottom':
        'max(28px, calc(140px - var(--room-bottom, 0px)), calc(var(--tree-room, 0px) - var(--room-bottom, 0px)))',
      'overflow-x': 'auto',
      'overscroll-behavior-x': 'contain',
    })
    // The room under the last card is as it was: the board's own and the panel's are app.css's one.
    expect(app).toContain('max(140px, calc(var(--room-bottom, 0px) + 28px), var(--tree-room, 0px))')
    // A finger on a card scrolls it sideways too.
    const touch = rules.find(r => r.selectors.includes(`${ASIDE} .card`))
    expect(touch?.at).toEqual([CONTAINER, '@media (pointer: coarse)'])
    expect(touch?.decls).toEqual({ 'touch-action': 'pan-x pan-y' })
  })

  test('Idle folded to its counts: its column at the right end by its step, auto, its count there too', () => {
    expect(of(`${GATE} .lane-grid > [data-col="idle"]`)['margin-left']).toBe('var(--stair-idle, 0px)')
    expect(of(`${GATE} .lane-grid > [data-col="idle"] > .idle-count`)).toEqual({ 'align-self': 'flex-end' })
    // categories.css puts the count at the column's left.
    expect(read('categories.css')).toContain('.idle-count { align-self: flex-start;')
    expect(outranks(`${GATE} .lane-grid > [data-col="idle"] > .idle-count`, '.idle-count')).toBe(true)
  })

  test('sub-lanes: a lane’s own grid drawn only while it has cards or a card is dragged, in steps; a band’s head at the left', () => {
    const cats = read('categories.css')
    expect(cats).toContain('.lane-grid.sub-empty { display: none; }')
    expect(cats).toContain('body.dragging .lane-grid.sub-empty { display: grid; }')
    expect(of(`${GATE} .lane-grid.sub-empty`)).toEqual({ display: 'none' })
    expect(outranks(`${GATE} .lane-grid.sub-empty`, `${GATE} .lane-grid`)).toBe(true)
    const dragging = `${GATE} body.dragging .lane-grid.sub-empty`
    expect(of(dragging)).toEqual({ display: 'flex' })
    expect(outranks(dragging, 'body.dragging .lane-grid.sub-empty')).toBe(true)
    expect(of(`${GATE} .sub-group > .sub-head`)).toEqual({
      position: 'sticky',
      left: 'var(--gutter)',
      'align-self': 'flex-start',
      'max-width': 'var(--stair-card)',
    })
  })

  test('the lane titles stay at the left as it scrolls, in the Terminal style too', () => {
    const bar = `${GATE} .lane > .lane-bar`
    expect(of(bar)).toEqual({ position: 'sticky', left: 'var(--gutter)', width: 'var(--stair-bar, max-content)' })
    // The Terminal style (linked after) sets the bar's position: this outranks it.
    const terminal = read('look-terminal.css')
    expect(terminal).toContain(':root[data-look="terminal"] .lane-bar { position: relative;')
    expect(outranks(bar, ':root[data-look="terminal"] .lane-bar')).toBe(true)
    // Its bar, a rule to the + at the end, a card's width; the Classic one as wide as what it holds.
    expect(terminal).toContain('--stair-bar: var(--stair-card);')
    expect(css).not.toContain('data-look')
  })
})

describe('dragging a card in the staircase', () => {
  const H = COLUMNS.map(id => ({ id, left: HEAD_LEFT[id] ?? 0 }))
  const a2 = item({ key: 'a2', category: 'proj', column: 'me' })

  test('the column is the step nearest the card’s left edge; of two as near, the left one', () => {
    expect(nearestHead(H, 128)).toBe('me')
    expect(nearestHead(H, 179)).toBe('me')
    expect(nearestHead(H, 181)).toBe('ext')
    expect(nearestHead(H, 180)).toBe('me')
    expect(nearestHead(H, -50)).toBe('work')
    expect(nearestHead(H, 900)).toBe('idle')
    expect(nearestHead([], 100)).toBe(null)
  })

  test('picked up, it stays in its column until moved toward another step; the lane is the one under the pointer', () => {
    const over = (fields: Partial<Parameters<typeof stairsPlace>[0]>) =>
      dropTarget(
        a2,
        NO_MOVES,
        stairsPlace({ lane: 'proj', inCards: true, head: null, own: 'proj', left: 128, heads: H, ...fields }),
      )
    // Where it was: nothing changes.
    expect(over({})).toBe(null)
    expect(over({ left: 150 })).toBe(null)
    // Toward Done's step, and past the last one.
    expect(over({ left: 350 })).toEqual({ cat: null, column: 'done' })
    expect(over({ left: 700 })).toEqual({ cat: null, column: 'idle' })
    // Another lane, at its own step: that lane only; at another's: both.
    expect(over({ lane: 'other' })).toEqual({ cat: 'other', column: null })
    expect(over({ lane: 'other', left: 236 })).toEqual({ cat: 'other', column: 'ext' })
    // "Working" takes no cards: the lane only.
    expect(over({ left: 20 })).toBe(null)
    expect(over({ lane: 'other', left: 20 })).toEqual({ cat: 'other', column: null })
    // Over a lane's title: the lane alone, wherever the card is.
    expect(over({ lane: 'other', inCards: false, left: 366 })).toEqual({ cat: 'other', column: null })
    // Over a column's head at the top: that column, in its own lane.
    expect(over({ lane: null, inCards: false, head: 'ext' })).toEqual({ cat: null, column: 'ext' })
    // Off the lanes: nothing.
    expect(over({ lane: null, inCards: false })).toBe(null)
    // Idle folded to its counts has no step: over its counts, Idle; elsewhere the steps there are.
    const four = H.filter(h => h.id !== 'idle')
    expect(over({ heads: four, left: 700 })).toEqual({ cat: null, column: 'done' })
    expect(over({ heads: four, left: 700, over: 'idle' })).toEqual({ cat: null, column: 'idle' })
    expect(over({ heads: four, lane: 'other', inCards: false, over: 'idle' })).toEqual({ cat: 'other', column: null })
  })

  test('in a lane with sub-lanes, the group under the pointer as in the columns; over a head, the card’s own', () => {
    const place = (fields: Partial<Parameters<typeof stairsPlace>[0]>) =>
      stairsPlace({ lane: 'acme', inCards: true, head: null, own: 'acme', left: 128, heads: H, ...fields })
    expect(place({ sub: 'web' })).toEqual({ lane: 'acme', column: 'me', sub: 'web' })
    expect(place({ sub: '' })).toEqual({ lane: 'acme', column: 'me', sub: '' })
    expect(place({ sub: 'web', inCards: false })).toEqual({ lane: 'acme', column: null, sub: 'web' })
    expect(place({ head: 'done', sub: 'web' })).toEqual({ lane: 'acme', column: 'done' })
    expect(place({})).toEqual({ lane: 'acme', column: 'me' })
    const w1 = item({ key: 'w1', category: 'acme', subLane: 'web', column: 'me' })
    expect(dropTarget(w1, NO_MOVES, place({ sub: 'api' }))).toEqual({ cat: null, column: null, sub: 'api' })
    expect(dropTarget(w1, NO_MOVES, place({ sub: 'web', left: 350 }))).toEqual({ cat: null, column: 'done' })
  })

  test('in the page: the staircase by the steps in sight, the columns as before', () => {
    mountPage()
    const grabbed = card('a2')
    // Columns: the lane and column under the pointer, whatever the card's left edge.
    expect(dropPlaceAt(card('b2'), grabbed, 128)).toEqual({ lane: 'other', column: 'ext' })
    expect(dropPlaceAt(card('a4'), grabbed, 30)).toEqual({ lane: 'proj', column: 'done' })
    expect(dropPlaceAt(under('[data-cat="other"] .lane-head'), grabbed, 366)).toEqual({ lane: 'other', column: null })
    expect(dropPlaceAt(under('#columns-head [data-col="idle"]'), grabbed, 128)).toEqual({ lane: null, column: null })
    // The staircase on the owner's iPad: steps at the gutter (28) and 52 apart, Idle's the last of them.
    documentStairs().sizes(stairsLayout(COLUMNS, OWNER))
    expect(dropPlaceAt(card('b1'), grabbed, 28 + 104)).toEqual({ lane: 'other', column: 'ext' })
    expect(dropPlaceAt(card('a4'), grabbed, 28 + 170)).toEqual({ lane: 'proj', column: 'done' })
    expect(dropPlaceAt(card('a4'), grabbed, 28 + 200)).toEqual({ lane: 'proj', column: 'idle' })
    expect(dropPlaceAt(card('b3'), grabbed, 450)).toEqual({ lane: 'other', column: 'idle' })
    expect(dropPlaceAt(under('#columns-head [data-col="idle"] .t'), grabbed, 128)).toEqual({
      lane: 'proj',
      column: 'idle',
    })
    // With no room for all of them (the panel wider, the board 540): Idle's starts at the board's edge.
    boardWidth = 540
    documentStairs().sizes(stairsLayout(COLUMNS, TIGHT))
    expect(dropPlaceAt(card('b1'), grabbed, 28 + 104)).toEqual({ lane: 'other', column: 'ext' })
    expect(dropPlaceAt(card('b2'), grabbed, 28 + 60)).toEqual({ lane: 'other', column: 'me' })
    expect(dropPlaceAt(card('a4'), grabbed, 28 + 170)).toEqual({ lane: 'proj', column: 'done' })
    // Idle is out of sight: a card pushed far right goes to Done, never where it cannot be seen.
    expect(dropPlaceAt(card('a4'), grabbed, 450)).toEqual({ lane: 'proj', column: 'done' })
    expect(dropPlaceAt(under('[data-cat="other"] .lane-head'), grabbed, 366)).toEqual({ lane: 'other', column: null })
    // Over Idle's head, at the right end of the heads: Idle, in the card's own lane.
    expect(dropPlaceAt(under('#columns-head [data-col="idle"] .t'), grabbed, 128)).toEqual({
      lane: 'proj',
      column: 'idle',
    })
    expect(dropPlaceAt(null, grabbed, 128)).toEqual({ lane: null, column: null })
    // The board scrolled to Idle (the heads stay, a legend): Idle's step in sight takes the card.
    Object.defineProperty(el('#board'), 'scrollLeft', { value: 400, configurable: true })
    expect(dropPlaceAt(card('b3'), grabbed, 28 + 512 - 400)).toEqual({ lane: 'other', column: 'idle' })
    expect(dropPlaceAt(card('b3'), grabbed, 28 + 156 - 400)).toEqual({ lane: 'other', column: 'done' })
  })

  test('in the page with Idle folded to its counts: Idle over its counts or its head, never by a step', () => {
    mountPage(payload({ items: ITEMS, categories: CATEGORIES }), { idleCollapsed: true })
    const grabbed = card('a2')
    // Folded: b3 is not drawn, its lane's Idle shows its count.
    expect(html().querySelector('.card[data-key="b3"]')).toBe(null)
    documentStairs().sizes(stairsLayout(COLUMNS, OWNER, 0, true))
    expect(dropPlaceAt(under('[data-cat="other"] .idle-count'), grabbed, 128)).toEqual({
      lane: 'other',
      column: 'idle',
    })
    expect(dropPlaceAt(card('a4'), grabbed, 28 + 300)).toEqual({ lane: 'proj', column: 'done' })
    expect(dropPlaceAt(card('b2'), grabbed, 28 + 52)).toEqual({ lane: 'other', column: 'me' })
    expect(dropPlaceAt(under('#columns-head [data-col="idle"] .t'), grabbed, 128)).toEqual({
      lane: 'proj',
      column: 'idle',
    })
  })

  test('in the page with sub-lanes: the group under the pointer, the lane itself outside them', () => {
    const sub = (id: string, title: string) => ({
      id,
      title,
      color: '#AF52DE',
      colorName: '',
      paths: [],
      configured: true,
    })
    const categories = CATEGORIES.map(c =>
      c.id === 'proj' ? { ...c, subLanes: [sub('web', 'Web'), sub('api', 'API')] } : c,
    )
    const items = [...ITEMS, item({ key: 'w1', category: 'proj', subLane: 'web', column: 'done' })]
    mountPage(payload({ subLanes: true, categories, items }))
    const grabbed = card('a2')
    documentStairs().sizes(stairsLayout(COLUMNS, OWNER))
    expect(dropPlaceAt(card('w1'), grabbed, 28 + 104)).toEqual({ lane: 'proj', column: 'ext', sub: 'web' })
    expect(dropPlaceAt(card('a4'), grabbed, 28 + 156)).toEqual({ lane: 'proj', column: 'done', sub: '' })
    expect(dropPlaceAt(under('[data-sub="web"] .sub-head'), grabbed, 28)).toEqual({
      lane: 'proj',
      column: null,
      sub: 'web',
    })
    // A lane with none: as before.
    expect(dropPlaceAt(card('b2'), grabbed, 28 + 104)).toEqual({ lane: 'other', column: 'ext' })
  })

  test('near the board’s left or right edge it scrolls the board sideways, 14px a move, while it can go', () => {
    const b = { left: 0, right: 620 }
    expect(sidewaysStep(600, b, { at: 0, max: 300 })).toBe(14)
    expect(sidewaysStep(900, b, { at: 0, max: 300 })).toBe(14) // over the panel beside it
    expect(sidewaysStep(600, b, { at: 300, max: 300 })).toBe(0)
    expect(sidewaysStep(300, b, { at: 100, max: 300 })).toBe(0)
    expect(sidewaysStep(20, b, { at: 100, max: 300 })).toBe(-14)
    expect(sidewaysStep(20, b, { at: 0, max: 300 })).toBe(0)
    expect(sidewaysStep(600, b, { at: 0, max: 0 })).toBe(0)
  })

  test('in the page: only a board that scrolls sideways, the staircase or beside a side panel', () => {
    mountPage()
    const boardEl = el('#board')
    let scrolled = 0
    Object.defineProperties(boardEl, {
      scrollWidth: { value: 1000 },
      clientWidth: { value: 590 },
      scrollLeft: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = v
        },
      },
    })
    // A board with room: as before, never.
    scrollSideways(580)
    expect(scrolled).toBe(0)
    // Toward Idle, past the right edge.
    html().setAttribute('data-stairs', '')
    scrollSideways(580)
    scrollSideways(580)
    expect(scrolled).toBe(28)
    scrollSideways(300)
    expect(scrolled).toBe(28)
    html().removeAttribute('data-stairs')
    html().setAttribute('data-panel-side', 'right')
    scrollSideways(5)
    expect(scrolled).toBe(14)
  })
})

describe('the keys in the staircase (the Terminal style’s)', () => {
  // Project: a1 working; a2, a3 waiting on me; a4 done. Other: b1 working; b2 waiting on others.
  const grid: GridLane[] = [
    { cols: [[{ key: 'a1' }], [{ key: 'a2' }, { key: 'a3' }], [], [{ key: 'a4' }], []] },
    { cols: [[{ key: 'b1' }], [], [{ key: 'b2' }], [], []] },
  ]

  test('up and down go to the card above and below, as the list shows them', () => {
    expect(boardStep(grid, 'a1', 'down', 'stairs')).toBe('a2')
    expect(boardStep(grid, 'a3', 'down', 'stairs')).toBe('a4')
    expect(boardStep(grid, 'a4', 'down', 'stairs')).toBe('b1')
    expect(boardStep(grid, 'b1', 'up', 'stairs')).toBe('a4')
    // The columns as before: down from Working goes to the next lane's.
    expect(boardStep(grid, 'a1', 'down', 'columns')).toBe('b1')
    expect(boardStep(grid, 'a3', 'down', 'columns')).toBe('b1')
  })

  test('left and right go to the lane’s next column with cards that way, as in the columns', () => {
    expect(boardStep(grid, 'a2', 'right', 'stairs')).toBe('a4')
    expect(boardStep(grid, 'a4', 'left', 'stairs')).toBe('a2')
    expect(boardStep(grid, 'b1', 'right', 'stairs')).toBe('b2')
    expect(boardStep(grid, 'b2', 'right', 'stairs')).toBe(null)
    for (const [from, dir] of [
      ['a2', 'right'],
      ['a4', 'left'],
      ['b1', 'right'],
    ] as const)
      expect(boardStep(grid, from, dir, 'stairs')).toBe(boardStep(grid, from, dir, 'columns'))
  })

  test('a stacked board is a list, the ends and no card yet as before', () => {
    expect(boardStep(grid, 'a1', 'right', 'stacked')).toBe('a2')
    expect(boardStep(grid, 'a4', 'down', 'stacked')).toBe('b1')
    for (const layout of ['columns', 'stacked', 'stairs'] as const) {
      expect(boardStep(grid, 'a3', 'home', layout)).toBe('a1')
      expect(boardStep(grid, 'a3', 'last', layout)).toBe('b2')
      expect(boardStep(grid, null, 'down', layout)).toBe('a1')
      expect(boardStep(grid, 'gone', 'last', layout)).toBe('b2')
    }
  })
})

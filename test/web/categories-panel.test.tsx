// The categories panel against the old page's (at the parity baseline): #cats-sheet as web/app.js's
// own categories code draws and runs it in a fake DOM (support/old-categories.ts) and what
// <CategoriesPanel> and its rows render for the same board — at rest, with the swatches open,
// delete asking, a swatch picked and the "new category" form being filled in. What the old handlers
// send is held against the rules the React rows send by (models/categories.ts). Then the reorder:
// the old drag on the old rows and the React engine (hooks/useRowReorder.ts) on the rows React
// renders, frame by frame. Then a lane's usual profile, which the old page never had: its field
// with two profiles shown, what a pick sends, and none of it with one shown. Last, a lane's
// "+ folder", which is the new-session window's folder field now (the old page had a bare field):
// left out of the parity above, it runs on the React row alone against the window's fake server.
import { afterEach, describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardCategory, BoardProfile, Swatch } from '../../src/core/payload.ts'
import { launchApi } from '../../web/src/api/launch.ts'
import { CategoriesPanel } from '../../web/src/components/categories/CategoriesPanel.tsx'
import { CategoryDraftView } from '../../web/src/components/categories/CategoryDraft.tsx'
import { CategoryRow, CategoryRowView, type RowHandlers } from '../../web/src/components/categories/CategoryRow.tsx'
import { laneFolder } from '../../web/src/components/categories/lane-folder.ts'
import { folderAtRest, NO_NOTE } from '../../web/src/components/launch/folder-field.ts'
import { rowReorder } from '../../web/src/hooks/useRowReorder.ts'
import { NO_EDITS, withEdit, withEdits } from '../../web/src/models/board-edits.ts'
import { NO_MOVES, withMove } from '../../web/src/models/board-view.ts'
import {
  confirmText,
  draftCategory,
  draftColor,
  type FolderSources,
  paletteAfter,
  profileChoices,
  renamed,
  usualOptions,
  withoutPath,
  withPath,
} from '../../web/src/models/categories.ts'
import { PanelProvider } from '../../web/src/state/PanelProvider.tsx'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { box, type FakeElement, FakeWorld } from './support/fake-dom.ts'
import { FakeServer } from './support/launch-sides.tsx'
import {
  addButtonTypes,
  byClass,
  byId,
  canonical,
  type Element,
  find,
  findAll,
  hasClass,
  type Node,
} from './support/markup.ts'
import { OldCategories } from './support/old-categories.ts'
import { asDom, clone, commit, first } from './support/react-commit.ts'
import { type Host, hostElements, listenLikeReact } from './support/react-events.ts'

const SWATCHES: Swatch[] = [
  { name: 'blue', hex: '#007AFF' },
  { name: 'green', hex: '#34C759' },
  { name: 'orange', hex: '#FF9500' },
  { name: 'gray', hex: '#8E8E93' },
]
const cat = (fields: Partial<BoardCategory> & Pick<BoardCategory, 'id'>): BoardCategory => ({
  title: fields.id,
  color: '#007AFF',
  colorName: 'blue',
  paths: [],
  configured: true,
  fallback: false,
  ...fields,
})
const CATEGORIES: BoardCategory[] = [
  cat({ id: 'proj', title: 'Project <Acme> & "co"', paths: ['C:\\work\\acme', '/home/me/acme', '\\\\srv\\share'] }),
  // Named by its hex in the settings: its swatch is pressed all the same.
  cat({ id: 'ops', title: 'Ops', color: '#34C759', colorName: '#34c759' }),
  cat({ id: 'agent-made', title: 'agent-made', color: '#8E8E93', colorName: 'gray', configured: false }),
  cat({ id: 'other', title: 'Other', color: '#8E8E93', colorName: 'gray', fallback: true }),
]
const ITEMS = [
  item({ key: 'a', category: 'proj' }),
  item({ key: 'b', category: 'proj' }),
  item({ key: 'c', category: 'agent-made' }),
  item({ key: 'd', category: 'other' }),
  item({ key: 'e', category: 'other' }),
]
const VP = { w: 1600, h: 1000 }

interface Scene {
  lang?: string
  categories?: BoardCategory[]
  moved?: [string, string][]
  canEdit?: boolean
  /** The board's Claude profiles; none, as before profiles, unless given. */
  profiles?: BoardProfile[]
  /** Team's revision: present while Team is on. */
  teamRev?: number
  /** A node's page: its main board. */
  nodeMaster?: { name: string }
}

const dataOf = (scene: Scene) =>
  payload({
    lang: scene.lang === 'ru' ? 'ru' : 'en',
    items: ITEMS,
    categories: scene.categories ?? CATEGORIES,
    swatches: SWATCHES,
    ...(scene.profiles ? { profiles: scene.profiles } : {}),
    ...(scene.teamRev !== undefined ? { teamRev: scene.teamRev } : {}),
    ...(scene.nodeMaster ? { nodeMaster: scene.nodeMaster as never } : {}),
  })

const opened: OldCategories[] = []
function oldSide(scene: Scene): OldCategories {
  const side = new OldCategories({
    lang: scene.lang ?? 'en',
    data: dataOf(scene),
    moved: new Map(scene.moved ?? []),
    canEdit: scene.canEdit ?? true,
  })
  opened.push(side)
  side.draw()
  return side
}
afterEach(async () => {
  for (const side of opened.splice(0)) await side.dispose()
})

/** What comes under the panel's head: the list, the form, the footer. */
function reactBody(scene: Scene): Node[] {
  const moves = (scene.moved ?? []).reduce(
    (all, [key, c]) => withMove(all, key, { cat: c, column: null, at: 0 }),
    NO_MOVES,
  )
  const nodes = renderInBoard(
    <PanelProvider viewport={() => VP}>
      <CategoriesPanel open={false} focus={null} onClose={() => {}} onOpen={() => {}} />
    </PanelProvider>,
    board({ data: dataOf(scene), connected: scene.canEdit ?? true, ui: { moves } }),
    scene.lang ?? 'en',
  )
  const inner = byClass([byId(nodes, 'cats-sheet')], 'sheet-inner')
  return inner.children.filter(n => !(n.kind === 'element' && n.tag === 'header'))
}

const rowOf = (nodes: Node[], id: string): Element =>
  find(nodes, el => hasClass(el, 'cat-row') && el.attrs.get('data-id') === id)

/**
 * The lanes without their "+ folder", on both sides: the old page's bare field (`.path-add`), and
 * the React row's group and the new-session window's folder field with its note and its columns, which the
 * old page never had (its tests, at the end, run the React row alone).
 */
function withoutFolderField(nodes: Node[]): Node[] {
  const field = (n: Node) =>
    n.kind === 'element' &&
    ['cat-group', 'cat-always', 'path-add', 'cat-folder', 'field-note', 'folder-cols'].some(c => hasClass(n, c))
  return nodes
    .filter(n => !field(n))
    .map(n => (n.kind === 'element' ? { ...n, children: withoutFolderField(n.children) } : n))
}

/** A row of the old page's, its "+ folder" left out. */
const oldRow = (old: OldCategories, id: string): Node[] => withoutFolderField([rowOf(old.body(), id)])

/** A React row drawn for a state, as its markup, its "+ folder" left out. */
function reactRow(props: Partial<Parameters<typeof CategoryRowView>[0]> & { category: BoardCategory }): Node[] {
  const c = props.category
  const nodes = renderInBoard(
    <CategoryRowView
      count={0}
      swatches={SWATCHES}
      disabled={false}
      paletteOpen={false}
      lane={c.color}
      title={c.title}
      folder={folderAtRest(`cat-${c.id}`)}
      note={NO_NOTE}
      asking={null}
      profiles={null}
      {...props}
    />,
    board(),
  )
  return withoutFolderField(nodes)
}

const proj = CATEGORIES[0] as BoardCategory

// The settings in each disclosure retain their old fields; the summary and toolbar are new.
function settings(nodes: Node[]) {
  return canonical(withoutFolderField(findAll(nodes, n => hasClass(n, 'cat-row'))))
}

describe('project settings parity', () => {
  test('every kind of lane: folders, colors by name or hex, made by an agent, the fallback; counts with a card moved', () => {
    const scene: Scene = { moved: [['b', 'ops']] }
    expect(settings(reactBody(scene))).toBe(settings(oldSide(scene).body()))
  })

  test('in Russian', () => {
    const scene: Scene = { lang: 'ru' }
    expect(settings(reactBody(scene))).toBe(settings(oldSide(scene).body()))
  })

  test('without the board its buttons and fields do nothing', () => {
    const scene: Scene = { canEdit: false }
    expect(settings(reactBody(scene))).toBe(settings(oldSide(scene).body()))
  })

  test('no lanes yet', () => {
    const scene: Scene = { categories: [] }
    expect(settings(reactBody(scene))).toBe(settings(oldSide(scene).body()))
  })
})

describe('a row’s states, by the old page’s own clicks', () => {
  test('the swatches open; another lane’s color closes them; an agent’s lane opens none', async () => {
    const old = oldSide({})
    const clicks = ['proj', 'ops', 'ops', 'proj', 'agent-made', 'other', 'other', 'proj']
    let open: string | null = null
    for (const id of clicks) {
      await old.world.fire(old.el(`.cat-row[data-id="${id}"] .swatch`), 'click')
      open = paletteAfter(open, CATEGORIES.find(c => c.id === id) as BoardCategory)
      const shown = old.list.querySelectorAll('.palette').filter(p => !p.hidden)
      expect(shown.map(p => p.parentElement?.dataset.id ?? '')).toEqual(open ? [open] : [])
    }
    expect(canonical(oldRow(old, 'proj'))).toBe(canonical(reactRow({ category: proj, count: 2, paletteOpen: true })))
  })

  test('a swatch picked: the row takes its color at once, the swatches close, the lane is recolored', async () => {
    const old = oldSide({})
    await old.world.fire(old.el('.cat-row[data-id="proj"] .swatch'), 'click')
    await old.world.fire(old.el('.cat-row[data-id="proj"] .sw[data-color="orange"]'), 'click')
    expect(old.posts).toEqual([{ op: 'update', id: 'proj', color: 'orange' }])
    expect(canonical(oldRow(old, 'proj'))).toBe(canonical(reactRow({ category: proj, count: 2, lane: '#FF9500' })))
  })

  test('delete asks first, saying how many sessions then go by folder; the second click deletes', async () => {
    const old = oldSide({})
    await old.world.fire(old.el('.cat-row[data-id="proj"] .cat-del'), 'click')
    const asking = confirmText(2, translator('en'))
    expect(canonical(oldRow(old, 'proj'))).toBe(canonical(reactRow({ category: proj, count: 2, asking })))
    await old.world.fire(old.el('.cat-row[data-id="proj"] .cat-del'), 'click')
    expect(old.posts).toEqual([{ op: 'delete', id: 'proj' }])
    expect(old.toasts).toEqual([['Category “Project <Acme> & "co"” deleted', false]])
    // Not confirmed in four seconds: it asks no more.
    await old.world.fire(old.el('.cat-row[data-id="ops"] .cat-del'), 'click')
    await old.world.tick(4000)
    expect(canonical(oldRow(old, 'ops'))).toBe(
      canonical(reactRow({ category: CATEGORIES[1] as BoardCategory, count: 0 })),
    )
  })

  test('folders: one added as typed (Windows or POSIX), one removed by its ×', async () => {
    const old = oldSide({})
    const field = old.el('.cat-row[data-id="proj"] .path-add')
    for (const typed of ['  D:\\clients\\new ', '~/src/x/', '   ']) {
      field.value = typed
      await old.world.fire(field, 'keydown', { key: 'Enter' })
    }
    await old.world.fire(old.el('.cat-row[data-id="proj"] [data-path="/home/me/acme"]'), 'click')
    expect(old.posts).toEqual([
      { op: 'update', id: 'proj', paths: withPath(proj, '  D:\\clients\\new ') },
      { op: 'update', id: 'proj', paths: withPath(proj, '~/src/x/') },
      { op: 'update', id: 'proj', paths: withoutPath(proj, '/home/me/acme') },
    ])
    expect(withPath(proj, '   ')).toBe(null)
  })

  test('a title left: saved when new; an agent’s lane is added to the settings under its title', async () => {
    const old = oldSide({})
    const title = old.el('.cat-row[data-id="ops"] .cat-title')
    for (const typed of ['  Operations ', 'Ops', '']) {
      title.value = typed
      await old.world.fire(title, 'focusout')
    }
    await old.world.fire(old.el('.cat-row[data-id="agent-made"] .cat-add'), 'click')
    const ops = CATEGORIES[1] as BoardCategory
    expect(old.posts).toEqual([
      { op: 'update', id: 'ops', title: renamed(ops, '  Operations ') },
      { op: 'create', id: 'agent-made', title: 'agent-made' },
    ])
    expect([renamed(ops, 'Ops'), renamed(ops, '')]).toEqual([null, null])
  })

  test('the "new category" form: its color, the id following the title, Create', async () => {
    const old = oldSide({})
    await old.world.fire(old.el('#cat-new'), 'click')
    const titleField = old.el('#cat-draft .draft-title')
    // The title takes the focus once the form is in.
    await old.world.tick(30)
    expect(old.world.document.activeElement).toBe(titleField)
    titleField.value = 'Новый клиент'
    await old.world.fire(titleField, 'input')
    const color = draftColor(CATEGORIES, SWATCHES)
    const draft = renderInBoard(
      <div id="cat-draft">
        <CategoryDraftView color={color} title="Новый клиент" id="novyy-klient" disabled={false} />
      </div>,
      board(),
    )
    const oldBody = old.body()
    expect(canonical([byId(oldBody, 'cat-draft')])).toBe(canonical(draft))
    expect(byId(oldBody, 'cat-new').attrs.has('hidden')).toBe(true)
    await old.world.fire(titleField, 'keydown', { key: 'Enter' })
    expect(old.posts).toEqual([{ op: 'create', ...draftCategory('Новый клиент', 'novyy-klient'), color: color.name }])
    expect(old.toasts).toEqual([['Category “Новый клиент” created', false]])
    await old.world.tick(300)
    expect(old.opened).toEqual(['novyy-klient'])
  })

  test('an id typed by hand stays; Escape drops the form', async () => {
    const old = oldSide({})
    await old.world.fire(old.el('#cat-new'), 'click')
    const id = old.el('#cat-draft .draft-id')
    id.value = 'mine'
    await old.world.fire(id, 'input')
    const titleField = old.el('#cat-draft .draft-title')
    titleField.value = 'Acme Corp!'
    await old.world.fire(titleField, 'input')
    expect(id.value).toBe('mine')
    const pressed = await old.world.fire(titleField, 'keydown', { key: 'Escape' })
    expect(pressed.stopped).toBe(true)
    expect(old.aside.querySelector('#cat-draft .cat-row')).toBe(null)
  })
})

// ---------------------------------------------------------------- reorder

/** Rows 56 px high, 8 px apart, from 100 px down, where their place in the list and their transform put them. */
function rowRect(el: FakeElement): ReturnType<typeof box> | null {
  if (!el.classList.contains('cat-row')) return null
  const parent = el.parentElement
  const i = parent ? parent.children.indexOf(el) : 0
  const ty = /translateY\(([-\d.e]+)px\)/.exec(String(el.style.transform ?? ''))
  return box(20, 100 + i * 64 + (ty ? Number(ty[1]) : 0), 400, 56)
}

interface Gesture {
  /** The row picked up by its handle, then where the pointer goes, frame by frame. */
  row: string
  ys: number[]
  /** Frames after the release. */
  after?: number
}

/** What a viewer could tell apart at one moment: the rows (order, lift, offsets), the capture, what was sent. */
function shot(world: FakeWorld, list: FakeElement, posts: unknown[], order: string[]): string {
  const rows = list.children.map(r => {
    const lifted = r.classList.contains('lifted') ? ' lifted' : ''
    return `${r.dataset.id}${lifted} ${String(r.style.transform ?? '') || '-'}`
  })
  const captures = [...world.captures].map(([id, el]) => `${id}:${el.className}`).join(',')
  return [...rows, `captures ${captures}`, `posts ${JSON.stringify(posts)}`, `lanes ${order.join(',')}`].join('\n')
}

async function drag(world: FakeWorld, list: FakeElement, g: Gesture, snap: () => string): Promise<string[]> {
  const shots: string[] = []
  const handle = list.querySelector(`.cat-row[data-id="${g.row}"] .handle`)
  if (!handle) throw new Error('no handle')
  const [first = 0, ...rest] = g.ys
  await world.pointer('pointerdown', handle, { clientY: first, pointerId: 7 })
  shots.push(snap())
  for (const y of rest) {
    await world.tick()
    await world.pointer('pointermove', handle, { clientY: y, pointerId: 7 })
    shots.push(snap())
  }
  await world.tick()
  await world.pointer('pointerup', handle, { clientY: rest.at(-1) ?? first, pointerId: 7 })
  shots.push(snap())
  for (let i = 0; i < (g.after ?? 60); i++) {
    await world.tick()
    shots.push(snap())
  }
  return shots
}

async function oldDrag(...gestures: Gesture[]): Promise<string[]> {
  const old = new OldCategories({ data: dataOf({}) }, { rects: rowRect })
  try {
    old.draw()
    const snap = () =>
      shot(
        old.world,
        old.list,
        old.posts,
        old.state.data.categories.map(c => c.id),
      )
    const shots: string[] = []
    for (const g of gestures) shots.push(...(await drag(old.world, old.list, g, snap)))
    return shots
  } finally {
    await old.dispose()
  }
}

async function newDrag(...gestures: Gesture[]): Promise<string[]> {
  const world = new FakeWorld({ viewport: { w: 1200, h: 800 }, rects: rowRect })
  world.install()
  try {
    const body = reactBody({})
    const listNode = find(body, el => el.attrs.get('id') === 'cats-list')
    // Exercise the original single-list engine (also used for devices) with its flat row fixture.
    listNode.children = findAll(body, n => hasClass(n, 'cat-row'))
    addButtonTypes([listNode])
    const list = world.mount(listNode)
    // The world is installed: its HTMLElement is the fake one.
    if (!(list instanceof HTMLElement)) throw new Error('the world is not installed')
    const data = dataOf({})
    let edits = NO_EDITS
    const posts: unknown[] = []
    const order = () => withEdits(data, edits).categories.map(c => c.id)
    const engine = rowReorder(list, '.handle', () => ({
      onLift() {},
      // As CategoriesPanel's onDrop, then React drawing the rows in the new order (keyed: it moves them).
      onDrop(rows, from, to) {
        if (to !== from) {
          const ids = rows.map(r => r.dataset.id ?? '')
          edits = withEdit(edits, { type: 'order', ids })
          posts.push({ op: 'order', ids })
          for (const id of order()) {
            const row = list.children.find(r => r.dataset.id === id)
            if (row) list.append(row)
          }
        }
        queueMicrotask(() => engine.flip())
      },
    }))
    try {
      const shots: string[] = []
      for (const g of gestures) shots.push(...(await drag(world, list, g, () => shot(world, list, posts, order()))))
      return shots
    } finally {
      engine.detach()
    }
  } finally {
    try {
      await world.settle()
    } finally {
      world.uninstall()
    }
  }
}

describe('reorder: the row follows the pointer 1:1, the others make room, all settle from where they are', () => {
  const rows = ['proj', 'ops', 'agent-made', 'other']
  const centerOf = (i: number) => 100 + i * 64 + 28

  test('down two places, slowly', async () => {
    const g: Gesture = {
      row: 'proj',
      ys: [centerOf(0), centerOf(0) + 20, centerOf(0) + 70, centerOf(0) + 110, centerOf(0) + 140],
    }
    const before = await oldDrag(g)
    const after = await newDrag(g)
    expect(after).toEqual(before)
    expect(before.at(-1)?.split('\n').slice(0, rows.length)).toEqual(['ops -', 'agent-made -', 'proj -', 'other -'])
    expect(before.at(-1)).toContain('"op":"order","ids":["ops","agent-made","proj","other"]')
  })

  test('up past the top, flicked: soft past the end, landing with the pointer’s speed', async () => {
    const g: Gesture = {
      row: 'other',
      ys: [centerOf(3), centerOf(3) - 90, centerOf(3) - 200, centerOf(3) - 260, centerOf(3) - 320],
    }
    const before = await oldDrag(g)
    expect(await newDrag(g)).toEqual(before)
    expect(before.at(-1)).toContain('lanes other,proj,ops,agent-made')
  })

  test('back where it was: nothing sent, it springs back into its place', async () => {
    const g: Gesture = { row: 'ops', ys: [centerOf(1), centerOf(1) + 25, centerOf(1) + 10, centerOf(1) - 5] }
    const before = await oldDrag(g)
    expect(await newDrag(g)).toEqual(before)
    expect(before.at(-1)).toContain('posts []')
  })

  test('another drag while the rows still settle takes them from where they are', async () => {
    const one: Gesture = { row: 'proj', ys: [centerOf(0), centerOf(0) + 80], after: 3 }
    const two: Gesture = { row: 'other', ys: [centerOf(3), centerOf(3) - 60, centerOf(3) - 140] }
    const before = await oldDrag(one, two)
    expect(await newDrag(one, two)).toEqual(before)
    expect(before.at(-1)).toContain('lanes ops,other,proj,agent-made')
  })
})

// ---------------------------------------------------------------- a lane's usual profile

const profile = (id: string, title: string, hidden = false): BoardProfile => ({
  id,
  title,
  color: '#5856D6',
  colorName: 'indigo',
  dir: id === 'default' ? 'C:\\Users\\me\\.claude' : `C:\\Users\\me\\.claude-${id}`,
  hidden,
  inherited: id === 'default',
  exists: true,
  hooks: hidden ? null : true,
  sessions: 0,
  limits: null,
})
/** Private and Work shown, Gamedev hidden. */
const PROFILES = [profile('default', 'Private'), profile('work', 'Work'), profile('gamedev', 'Gamedev', true)]
/** Project's usual profile is Work. */
const projAtWork: BoardCategory = { ...proj, profile: 'work' }
const USUAL = CATEGORIES.map(c => (c.id === 'proj' ? projAtWork : c))

const textOf = (n: Node): string => (n.kind === 'text' ? n.text : n.children.map(textOf).join(''))
const elementsIn = (el: Element): Element[] => el.children.filter((c): c is Element => c.kind === 'element')

/** A row's usual profile as drawn: its label, its options (value, text), the one selected, whether it is off; null without one. */
function usualOf(nodes: Node[], id: string) {
  const [field, ...more] = findAll([rowOf(nodes, id)], el => hasClass(el, 'cat-profile'))
  if (!field) return null
  expect(more).toEqual([])
  const [label, select, ...rest] = elementsIn(field)
  if (!label || !select) throw new Error('a label and a select')
  expect([field.tag, label.tag, select.tag, rest.length]).toEqual(['label', 'span', 'select', 0])
  const options = elementsIn(select)
  return {
    label: textOf(label),
    options: options.map(o => [o.attrs.get('value'), textOf(o)]),
    selected: options.filter(o => o.attrs.has('selected')).map(o => o.attrs.get('value')),
    disabled: select.attrs.has('disabled'),
  }
}

/**
 * A <CategoryRow> live in a fake DOM with React's handlers on it (support/react-events.ts): the
 * markup React draws, and the props of its host elements from the same tree, its hooks run in a
 * probe inside the page's providers. What its edits send is kept.
 */
function liveRow(category: BoardCategory, profiles: { id: string; title: string }[] | null) {
  const posts: Record<string, unknown>[] = []
  const row = (
    <CategoryRow
      category={category}
      count={0}
      swatches={SWATCHES}
      disabled={false}
      paletteOpen={false}
      profiles={profiles}
      folders={{ sessions: [], recent: [] }}
      onSwatch={() => {}}
      onPicked={() => {}}
      edit={async body => {
        posts.push(body)
        return true
      }}
    />
  )
  const context = board()
  let hosts: Host[] = []
  // hostElements calls each component of the tree; in a render, the row's hooks are the probe's.
  function Probe() {
    hosts = hostElements(row)
    return null
  }
  renderInBoard(<Probe />, context)
  const world = new FakeWorld({ viewport: VP })
  const el = world.mount(first(renderInBoard(row, context)))
  listenLikeReact(
    world.wrap(world.body),
    () => el,
    () => hosts,
  )
  const select = el.querySelector('.cat-profile select')
  if (!select) throw new Error('no usual profile')
  return { world, select, posts, el }
}

test('The pin checkbox saves either choice and is only offered for main board categories', async () => {
  for (const alwaysShow of [true, false]) {
    const { world, el, posts } = liveRow({ ...proj, alwaysShow }, profileChoices(PROFILES))
    const box = el.querySelector('.cat-always input')
    if (!box) throw new Error('missing pin checkbox')
    expect(el.querySelector('.cat-always')?.textContent).toContain('Pin: in view with any group')
    expect(box.checked).toBe(alwaysShow)
    box.checked = !alwaysShow
    await world.fire(box, 'click')
    expect(posts).toEqual([{ op: 'update', id: proj.id, alwaysShow: !alwaysShow }])
  }
  const rows = reactBody({
    categories: [proj, cat({ id: 'moss', nodeOnly: true }), cat({ id: 'pine', configured: false })],
    canEdit: false,
  })
  const controls = findAll(rows, el => hasClass(el, 'cat-always'))
  expect(controls).toHaveLength(1)
  expect(find(controls, el => el.tag === 'input').attrs.has('disabled')).toBe(true)
})

test('a configured lane saves and clears its group on blur', async () => {
  const { world, el, posts } = liveRow(proj, profileChoices(PROFILES))
  const input = el.querySelector('.cat-group input')
  if (!input) throw new Error('no group field')
  input.value = '  Garden  '
  await world.fire(input, 'focusout')
  expect(posts).toEqual([{ op: 'move', id: proj.id, group: 'Garden', before: null }])
  const saved = liveRow({ ...proj, group: 'Garden' }, profileChoices(PROFILES))
  const field = saved.el.querySelector('.cat-group input')
  if (!field) throw new Error('no group field')
  expect(field.value).toBe('Garden')
  field.value = ''
  await saved.world.fire(field, 'focusout')
  expect(saved.posts).toEqual([{ op: 'move', id: proj.id, group: '', before: null }])
})

describe('a lane’s usual profile', () => {
  test('two shown profiles: a configured lane offers its usual profile; a pick saves it', async () => {
    expect(profileChoices(PROFILES)).toEqual([
      { id: 'default', title: 'Private' },
      { id: 'work', title: 'Work' },
    ])
    const nodes = reactBody({ categories: USUAL, profiles: PROFILES })
    const options = [
      ['', 'None'],
      ['default', 'Private'],
      ['work', 'Work'],
    ]
    expect(usualOf(nodes, 'proj')).toEqual({ label: 'Usual profile', options, selected: ['work'], disabled: false })
    // None given: None; the fallback lane has one too.
    for (const id of ['ops', 'other'])
      expect(usualOf(nodes, id)).toEqual({ label: 'Usual profile', options, selected: [''], disabled: false })
    // A line of its own, under the line of the lane's folders and what opens under it.
    expect(elementsIn(rowOf(nodes, 'proj')).map(el => el.attrs.get('class'))).toEqual([
      'cat-main',
      'cat-sub',
      'field-note',
      'folder-cols',
      'cat-group',
      'cat-always',
      'cat-profile',
      'palette',
    ])
    // Without the board it does nothing.
    expect(usualOf(reactBody({ categories: USUAL, profiles: PROFILES, canEdit: false }), 'proj')?.disabled).toBe(true)
    // In Russian.
    expect(usualOf(reactBody({ lang: 'ru', categories: USUAL, profiles: PROFILES }), 'proj')).toEqual({
      label: 'Обычный профиль',
      options: [
        ['', 'Нет'],
        ['default', 'Private'],
        ['work', 'Work'],
      ],
      selected: ['work'],
      disabled: false,
    })

    // A pick goes to the settings as the lane's usual profile.
    const none = liveRow(proj, profileChoices(PROFILES))
    expect(none.select.value).toBe('')
    none.select.value = 'work'
    await none.world.fire(none.select, 'change')
    expect(none.posts).toEqual([{ op: 'update', id: 'proj', profile: 'work' }])
    // None takes it away.
    const work = liveRow(projAtWork, profileChoices(PROFILES))
    expect(work.select.value).toBe('work')
    work.select.value = ''
    await work.world.fire(work.select, 'change')
    expect(work.posts).toEqual([{ op: 'update', id: 'proj', profile: '' }])
  })

  test('a usual profile hidden since, or no longer listed, shows as itself: its id, off, never None', async () => {
    const options = [
      ['', 'None'],
      ['default', 'Private'],
      ['work', 'Work'],
    ]
    for (const { usual, stays } of [
      { usual: 'gamedev', stays: 'hidden' },
      { usual: 'gone', stays: 'not listed' },
    ]) {
      const categories = CATEGORIES.map(c => (c.id === 'proj' ? { ...proj, profile: usual } : c))
      const nodes = reactBody({ categories, profiles: PROFILES })
      expect([stays, usualOf(nodes, 'proj')]).toEqual([
        stays,
        { label: 'Usual profile', options: [...options, [usual, usual]], selected: [usual], disabled: false },
      ])
      const off = findAll([rowOf(nodes, 'proj')], el => el.tag === 'option' && el.attrs.has('disabled'))
      expect(off.map(o => o.attrs.get('value'))).toEqual([usual])
      // The other lanes offer only the shown ones.
      expect(usualOf(nodes, 'ops')?.options).toEqual(options)
    }
    expect(usualOptions(profileChoices(PROFILES) ?? [], 'gamedev')).toEqual([
      { id: 'default', title: 'Private', off: false },
      { id: 'work', title: 'Work', off: false },
      { id: 'gamedev', title: 'gamedev', off: true },
    ])
    expect(usualOptions(profileChoices(PROFILES) ?? [], 'work').map(o => o.off)).toEqual([false, false])
    expect(usualOptions(profileChoices(PROFILES) ?? [], undefined).length).toBe(2)
    // None clears it.
    const row = liveRow({ ...proj, profile: 'gamedev' }, profileChoices(PROFILES))
    expect(row.select.value).toBe('gamedev')
    row.select.value = ''
    await row.world.fire(row.select, 'change')
    expect(row.posts).toEqual([{ op: 'update', id: 'proj', profile: '' }])
  })

  test('the everyday-word box: only while Team is on, never on personal or other (#1676)', () => {
    const categories = [
      cat({ id: 'video', title: 'Video', plainWords: ['video'] }),
      cat({ id: 'personal', title: 'Personal' }),
      cat({ id: 'other', title: 'Other', fallback: true }),
    ]
    const boxes = (nodes: Node[]) => findAll(nodes, el => hasClass(el, 'cat-plain'))
    expect(boxes(reactBody({ categories }))).toEqual([])
    const on = reactBody({ categories, teamRev: 1 })
    expect(boxes(on)).toHaveLength(1)
    expect(boxes([rowOf(on, 'video')])).toHaveLength(1)
    // A node's page: the same box for the main board's lanes, none for a lane only the node has.
    const node = reactBody({
      categories: [...categories, cat({ id: 'mine', title: 'Mine', nodeOnly: true })],
      teamRev: 1,
      nodeMaster: { name: 'main-board' },
    })
    expect(boxes(node)).toHaveLength(1)
    expect(boxes([rowOf(node, 'video')])).toHaveLength(1)
    // A word marked from a draft (the id, a former title) is seen beside the title's box, on either page.
    const words = [cat({ id: 'globex', title: 'Video', plainWords: ['globex'] })]
    for (const more of [{}, { nodeMaster: { name: 'main-board' } }])
      expect(boxes(reactBody({ categories: words, teamRev: 1, ...more }))).toHaveLength(2)
  })

  test('an agent’s lane has no usual profile; one shown profile: no field at all', () => {
    expect(usualOf(reactBody({ categories: USUAL, profiles: PROFILES }), 'agent-made')).toBeNull()
    // One shown (the others hidden), one only, none listed or a board before profiles: the panel is phase 1's.
    const phase1 = reactBody({ categories: USUAL })
    expect(findAll(phase1, el => hasClass(el, 'cat-profile'))).toEqual([])
    const oneShown = [profile('default', 'Private'), profile('work', 'Work', true), profile('gamedev', 'Gamedev', true)]
    for (const profiles of [oneShown, [profile('default', 'Private')], [profile('work', 'Work')], []]) {
      expect(profileChoices(profiles)).toBeNull()
      expect(canonical(reactBody({ categories: USUAL, profiles }))).toBe(canonical(phase1))
    }
    expect(profileChoices(undefined)).toBeNull()
  })
})

// ---------------------------------------------------------------- a lane's "+ folder"

/** What the field offers from: the board's sessions, in the lanes they show in, and recent ones. */
const FOLDERS: FolderSources = {
  sessions: [
    { cwd: 'C:\\Work\\acme', category: 'acme', activity: 50 },
    { cwd: '/srv/web', category: 'web', activity: 60 },
    { cwd: 'C:\\Work\\acme-web', category: 'acme', activity: 40 },
  ],
  recent: ['C:\\Work\\beta', 'D:\\data'],
}
/** A lane with a folder of the fake machine's (support/launch-sides.tsx). */
const ACME = cat({ id: 'acme', title: 'Acme', paths: ['C:\\Work\\acme'] })

/** The row's parts that do nothing here. */
const NO_ROW: Omit<RowHandlers, 'folder'> = {
  pick() {},
  removePath() {},
  add() {},
  remove() {},
  titleFocus() {},
  titleChange() {},
  titleKey() {},
  titleBlur() {},
  profile() {},
  alwaysShow() {},
  async group() {
    return true
  },
  plainName() {},
}

/**
 * A lane's row live in a fake DOM against the new-session window's fake server
 * (support/launch-sides.tsx): its folder field (categories/lane-folder.ts) on the row
 * <CategoryRowView> draws, drawn again after every event and frame the way React would
 * (support/react-commit.ts), its handlers React's own (support/react-events.ts). What its edits
 * send is kept; `shown()` is what a viewer could tell apart of the field.
 */
function laneSide(category: BoardCategory = ACME) {
  const world = new FakeWorld({ viewport: VP })
  world.install()
  const savedFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  const server = new FakeServer([])
  Object.defineProperty(globalThis, 'fetch', { value: server.fetch, configurable: true, writable: true })
  const t = translator('en')
  const posts: Record<string, unknown>[] = []
  let drawn: { el: FakeElement; markup: Element; hosts: Host[] } | null = null
  const lane = laneFolder({
    t: () => t,
    dirs: launchApi.dirs,
    category: () => category,
    folders: () => FOLDERS,
    edit: async body => {
      posts.push(body)
      return true
    },
    find: selector => {
      const el = drawn?.el.querySelector(selector)
      return el ? asDom(el) : null
    },
  })
  const context = board()
  const draw = () => {
    const node = (
      <CategoryRowView
        category={category}
        count={0}
        swatches={SWATCHES}
        disabled={false}
        paletteOpen={false}
        lane={category.color}
        title={category.title}
        folder={lane.folder.view.get()}
        note={lane.view.get().note}
        asking={null}
        profiles={null}
        on={{ ...NO_ROW, folder: lane }}
      />
    )
    let hosts: Host[] = []
    function Probe() {
      hosts = hostElements(node)
      return null
    }
    renderInBoard(<Probe />, context)
    const next = first(renderInBoard(node, context))
    if (!drawn) drawn = { el: world.mount(clone(next)), markup: next, hosts }
    else {
      commit(world, drawn.el.node, drawn.markup, next)
      drawn = { el: drawn.el, markup: next, hosts }
    }
    lane.afterDraw()
  }
  const stores = () => [lane.view.get(), lane.folder.view.get()]
  world.afterFlush = () => {
    for (let i = 0; i < 6; i++) {
      const before = stores()
      draw()
      if (stores().every((s, j) => s === before[j])) return
    }
  }
  draw()
  const stopReact = listenLikeReact(
    world.wrap(world.body),
    () => drawn?.el ?? null,
    () => drawn?.hosts ?? [],
  )
  const el = (selector: string): FakeElement => {
    const found = drawn?.el.querySelector(selector)
    if (!found) throw new Error(`no ${selector}`)
    return found
  }
  const field = () => el('input[name="cwd"]')
  /** Lets the server's answers and their follow-ups come in (no time passes). */
  const idle = async () => {
    for (let i = 0; i < 6; i++) await world.flush()
  }
  return {
    world,
    posts,
    async focus() {
      field().focus()
      await world.fire(field(), 'focusin')
      await idle()
    },
    async type(text: string) {
      field().value = text
      await world.fire(field(), 'input')
      await idle()
    },
    /** A key on what has the focus; the event, to see whether it went on to the panel. */
    async key(key: string) {
      const target = world.document.activeElement
      if (!target) throw new Error('nothing has the focus')
      const event = await world.fire(target, 'keydown', { key })
      await idle()
      return event
    },
    async click(selector: string, type = 'click') {
      await world.fire(el(selector), type)
      await idle()
    },
    shown() {
      const pop = el('.folder-pop')
      const note = el('.field-note')
      const cols = el('.folder-cols')
      const active = world.document.activeElement
      return {
        text: field().value,
        mark: el('.folder-state').getAttribute('data-state'),
        list: pop.hidden
          ? null
          : pop.querySelectorAll('.pop-item').map(x => {
              const lit = x.className.split(' ').includes('active') ? '> ' : ''
              return `${lit}${x.querySelector('.pop-name')?.textContent} (${x.querySelector('.pop-detail')?.textContent})`
            }),
        note: note.hidden ? null : `${note.className.includes('error') ? 'error: ' : ''}${note.textContent}`,
        columns: cols.hidden ? null : cols.querySelectorAll('.col-list').map(c => c.getAttribute('aria-label')),
        focus: active === field() ? 'field' : (active?.getAttribute('data-path') ?? active?.node.tag ?? 'none'),
      }
    },
    async dispose() {
      try {
        await world.settle()
      } finally {
        stopReact()
        world.uninstall()
        if (savedFetch) Object.defineProperty(globalThis, 'fetch', savedFetch)
        else Reflect.deleteProperty(globalThis, 'fetch')
      }
    },
  }
}

/** A test on a lane's live row, disposed of after. */
const onLane = (run: (side: ReturnType<typeof laneSide>) => Promise<void>) => async () => {
  const side = laneSide()
  try {
    await run(side)
  } finally {
    await side.dispose()
  }
}

describe('a lane’s "+ folder": the new-session window’s folder field', () => {
  test('in the line of the lane’s folders: the path, its mark and Browse, the list under it; its note and the columns under the line', () => {
    const row = rowOf(reactBody({}), 'proj')
    expect(canonical([byClass([row], 'cat-folder')])).toBe(
      [
        '<div class="cat-folder">',
        '  <div class="folder-field">',
        '    <input aria-autocomplete="list" aria-controls="cat-proj-pop" aria-expanded="false" aria-label="Add a folder" class="path-add" name="cwd" placeholder="+ folder, Enter" role="combobox" spellcheck="false" value="">',
        '    <span aria-hidden="true" class="folder-state"></span>',
        '    <button aria-expanded="false" class="folder-browse" type="button">Browse</button>',
        '  </div>',
        '  <div class="folder-pop" hidden="" id="cat-proj-pop" role="listbox"></div>',
        '</div>',
      ].join('\n'),
    )
    expect(elementsIn(row).map(el => el.attrs.get('class'))).toEqual([
      'cat-main',
      'cat-sub',
      'field-note',
      'folder-cols',
      'cat-group',
      'cat-always',
      'palette',
    ])
    expect(canonical(elementsIn(row).slice(2, 4))).toBe(
      ['<p class="field-note" data-for="cwd" hidden=""></p>', '<div class="folder-cols" hidden=""></div>'].join('\n'),
    )
    // Without the board it does nothing; an agent's lane has none.
    const off = rowOf(reactBody({ canEdit: false }), 'proj')
    expect(findAll([off], el => el.attrs.has('disabled')).map(el => el.attrs.get('class'))).toContain('path-add')
    expect(findAll([off], el => hasClass(el, 'folder-browse'))[0]?.attrs.has('disabled')).toBe(true)
    expect(findAll([rowOf(reactBody({}), 'agent-made')], el => el.attrs.get('name') === 'cwd')).toEqual([])
  })

  test(
    'focused empty: the folders of the lane’s sessions first, then recent ones; none the lane has',
    onLane(async side => {
      await side.focus()
      expect(side.shown().list).toEqual([
        'acme-web (session on the board)',
        'beta (recent session)',
        'data (recent session)',
        'web (session on the board)',
      ])
      expect(side.posts).toEqual([])
    }),
  )

  test(
    'typing: the folders that match, under the field; the arrows and Tab complete',
    onLane(async side => {
      await side.focus()
      await side.type('C:\\Work\\ac')
      expect(side.shown()).toMatchObject({
        text: 'C:\\Work\\ac',
        mark: 'wait',
        list: ['acme (C:\\Work\\acme)', 'acme-web (C:\\Work\\acme-web)'],
      })
      await side.key('ArrowDown')
      await side.key('ArrowDown')
      expect(side.shown().list).toEqual(['acme (C:\\Work\\acme)', '> acme-web (C:\\Work\\acme-web)'])
      await side.key('Tab')
      // A folder name completed goes on with its separator: its own folders come next (none here).
      expect(side.shown()).toMatchObject({ text: 'C:\\Work\\acme-web\\', list: null, focus: 'field' })
      // One folder matches: Tab takes it.
      await side.type('C:\\Work\\be')
      await side.key('Tab')
      expect(side.shown()).toMatchObject({ text: 'C:\\Work\\beta\\', focus: 'field' })
      await side.world.tick(200)
      expect(side.shown().mark).toBe('ok')
      expect(side.posts).toEqual([])
    }),
  )

  test(
    'Enter on a folder that is not there, or on a file, adds nothing; the note says so',
    onLane(async side => {
      await side.focus()
      await side.type('C:\\Work\\nope')
      await side.key('Enter')
      expect(side.shown()).toEqual({
        text: 'C:\\Work\\nope',
        mark: 'bad',
        list: null,
        note: 'error: No such folder: C:\\Work\\nope',
        columns: null,
        focus: 'field',
      })
      await side.type('C:\\Work\\notes.txt')
      await side.world.tick(200)
      await side.key('Enter')
      expect(side.shown()).toMatchObject({ mark: 'bad', note: 'error: A file, not a folder: C:\\Work\\notes.txt' })
      expect(side.posts).toEqual([])
    }),
  )

  test(
    'Enter on a folder that is there adds it, as the server says it, and the field is empty for the next one; one the lane has is not added again',
    onLane(async side => {
      await side.focus()
      // Enter before the check: it checks first.
      await side.type('d:\\DATA')
      await side.key('Enter')
      expect(side.posts).toEqual([{ op: 'update', id: 'acme', paths: ['C:\\Work\\acme', 'D:\\data'] }])
      expect(side.shown()).toEqual({ text: '', mark: '', list: null, note: null, columns: null, focus: 'field' })
      // Checked already, home's folder by ~.
      await side.type('~\\notes')
      await side.world.tick(200)
      expect(side.shown().mark).toBe('ok')
      await side.key('Enter')
      expect(side.posts.at(-1)).toEqual({ op: 'update', id: 'acme', paths: ['C:\\Work\\acme', 'C:\\Users\\me\\notes'] })
      // The lane's own folder, as typed another way.
      await side.type('c:/work/ACME/')
      await side.key('Enter')
      expect(side.posts.length).toBe(2)
      expect(side.shown()).toMatchObject({ text: '', note: null })
    }),
  )

  test(
    'Browse: the same columns; a folder chosen there (a double click, Enter) is added, the columns close',
    onLane(async side => {
      await side.click('.folder-browse')
      expect(side.shown().columns).toEqual(['This computer'])
      await side.click('.col-row[data-path="C:\\\\"]')
      await side.click('.col-row[data-path="C:\\\\Work"]')
      expect(side.shown()).toMatchObject({ text: 'C:\\Work', columns: ['This computer', 'C:\\', 'C:\\Work'] })
      await side.click('.col-row[data-path="C:\\\\Work\\\\beta"]')
      await side.click('.col-row[data-path="C:\\\\Work\\\\beta"]', 'dblclick')
      expect(side.posts).toEqual([{ op: 'update', id: 'acme', paths: ['C:\\Work\\acme', 'C:\\Work\\beta'] }])
      expect(side.shown()).toMatchObject({ text: '', mark: '', columns: null, focus: 'field' })
      // By keys: Enter on the row lit.
      await side.click('.folder-browse')
      await side.click('.col-row[data-path="D:\\\\"]')
      await side.click('.col-row[data-path="D:\\\\data"]')
      expect(side.shown().focus).toBe('D:\\data')
      await side.key('Enter')
      expect(side.posts.at(-1)).toEqual({ op: 'update', id: 'acme', paths: ['C:\\Work\\acme', 'D:\\data'] })
      expect(side.shown()).toMatchObject({ text: '', columns: null, focus: 'field' })
    }),
  )

  test(
    'Escape: the list first, then the columns, then the field empties and is left; never the panel’s',
    onLane(async side => {
      await side.focus()
      await side.type('C:\\Work\\ac')
      expect((await side.key('Escape')).stopped).toBe(true)
      expect(side.shown()).toMatchObject({ text: 'C:\\Work\\ac', list: null, focus: 'field' })
      await side.click('.folder-browse')
      await side.click('.col-row[data-path="C:\\\\"]')
      expect((await side.key('Escape')).stopped).toBe(true)
      expect(side.shown()).toMatchObject({ text: 'C:\\', columns: null, focus: 'field' })
      expect((await side.key('Escape')).stopped).toBe(true)
      expect(side.shown()).toEqual({ text: '', mark: '', list: null, note: null, columns: null, focus: 'body' })
      expect(side.posts).toEqual([])
    }),
  )
})

test('compact projects start closed, with optional groups and the ungrouped rows last', () => {
  const plain = reactBody({})
  expect(findAll(plain, n => hasClass(n, 'cat-section-title'))).toHaveLength(0)
  expect(findAll(plain, n => hasClass(n, 'cat-summary')).map(n => n.attrs.get('aria-expanded'))).toEqual([
    'false',
    'false',
    'false',
    'false',
  ])
  const grouped = reactBody({
    categories: [...CATEGORIES, cat({ id: 'ivy', group: 'Garden' }), cat({ id: 'rose', group: 'Garden' })],
  })
  expect(findAll(grouped, n => hasClass(n, 'cat-section')).map(n => n.attrs.get('data-group'))).toEqual(['Garden', ''])
  expect(findAll(grouped, n => hasClass(n, 'cat-project')).map(n => n.attrs.get('data-id'))).toEqual([
    'ivy',
    'rose',
    'proj',
    'ops',
    'agent-made',
    'other',
  ])
})

test('project and part labels can use spare space beside and below the recipients (#1724)', async () => {
  const css = await Bun.file(new URL('../../web/styles/categories.css', import.meta.url)).text()
  // jsdom does not lay out grid tracks. Check the shared rules, including the backup's occupied cell.
  expect(css).toMatch(/\.cat-line \{[^}]*grid-template-columns:[^;]*max-content/)
  expect(css).toMatch(/\.cat-identity:has\(\+ \.cat-roles > :only-child\) \.cat-address \{[^}]*grid-column-end: 4/)
  expect(css).toMatch(/\.cat-roles:has\(> :nth-child\(2\)\) \{[^}]*grid-row: 1 \/ 3/)
  const narrow = css.slice(css.lastIndexOf('@container'))
  expect(narrow).toMatch(/\.cat-identity \.cat-address \{[^}]*max-width: none/)
  expect(narrow).toMatch(/\.cat-identity \.cat-summary \{[^}]*min-width: auto/)
})

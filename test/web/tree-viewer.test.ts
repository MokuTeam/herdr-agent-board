// What is played in the window of the New Year tree (#1415, viewers/tree.ts), on a page without
// pictures and without motion: hanging, taking off, the box, and each task to its end.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { applyTree, emptyTree, type Tree, type TreeOp } from '../../src/core/winter-tree.ts'
import { bodyOf } from '../../web/src/components/tree-paint.ts'
import { RIDDLES } from '../../web/src/models/riddles.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import {
  PARCELS,
  parcelId,
  QUESTS,
  RIDDLE_TOYS,
  riddleId,
  STAR_TOYS,
  TOYS,
  tasksOpen,
} from '../../web/src/models/tree.ts'
import { GROWS, lowestOf, placeOf } from '../../web/src/models/tree-size.ts'
import { type Ground, growth, type Pose } from '../../web/src/viewers/tree/grow.ts'
import { type PageHost, say } from '../../web/src/viewers/tree/host.ts'
import { parcelDate } from '../../web/src/viewers/tree/parcels.ts'
import { mount, type TreeView } from '../../web/src/viewers/tree.ts'

const dom = new JSDOM('<!doctype html><body><div id="room"></div></body>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const win = dom.window
const NAMES = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'KeyboardEvent',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()

let tree: Tree
let ops: TreeOp[]
let view: TreeView | undefined
let head: { title: string; back: () => void } | null
let listeners: Set<() => void>
let shone: string[]
let closed: number
let letter = ''
/** What the board answers when it is asked again. */
let refresh = () => {}

beforeAll(() => {
  for (const name of NAMES) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: Reflect.get(win, name) })
  }
  // The tree in it is drawn by the browser; here only what is around it is asked for.
  win.HTMLCanvasElement.prototype.getContext = () => null
  setSystemTime(new Date(2026, 11, 20, 12))
})
afterEach(() => {
  view?.destroy()
  view = undefined
})
afterAll(() => {
  setSystemTime()
  for (const [name, was] of saved)
    if (was) Object.defineProperty(globalThis, name, was)
    else Reflect.deleteProperty(globalThis, name)
  win.close()
})

const t = say('en')
const room = () => win.document.getElementById('room') as HTMLElement
const all = (selector: string) => [...room().querySelectorAll<HTMLElement>(selector)]
const one = (selector: string): HTMLElement => {
  const el = all(selector)[0]
  if (!el) throw new Error(`No ${selector} in ${room().textContent}`)
  return el
}
const later = (ms = 20) => new Promise(r => setTimeout(r, ms))
/** The real clock, whatever a test makes of the page's own. */
const clock = performance.now.bind(performance)
async function until(what: () => unknown, ms = 4000): Promise<void> {
  for (const end = clock() + ms; !what(); await later(10))
    if (clock() > end) throw new Error(`Waited in vain: ${room().textContent}`)
}
const press = (key: string, over: KeyboardEventInit = {}) =>
  view?.key(new win.KeyboardEvent('keydown', { key, ...over }) as unknown as KeyboardEvent)

function change(op: TreeOp): void {
  const next = applyTree(tree, op, Date.now())
  if (next === tree) return
  ops.push(op)
  tree = next
  for (const told of [...listeners]) told()
}

async function open(from: Partial<Tree> = {}, over: Partial<PageHost> = {}): Promise<void> {
  tree = { ...emptyTree(), ...from }
  ops = []
  head = null
  listeners = new Set()
  shone = []
  closed = 0
  room().replaceChildren()
  win.document.head.replaceChildren()
  view = mount(room(), {
    lang: 'en',
    picture: async () => win.document.createElement('img') as unknown as HTMLImageElement,
    asset: name => `/${name}`,
    tree: () => tree,
    change,
    watch(told) {
      listeners.add(told)
      return () => void listeners.delete(told)
    },
    frog: () => null,
    task: now => {
      head = now
    },
    still: () => true,
    weather: () => null,
    shine: at => void shone.push(at),
    letter: () => letter,
    refresh: () => refresh(),
    close: () => void closed++,
    ...over,
  })
  // Its style sheet has come.
  win.document.head.querySelector('link')?.dispatchEvent(new win.Event('load'))
  await later()
}

const won = (...ids: string[]) => ids.map(id => ({ id, by: 'merge', at: 1 }))
const task = (title: string) => {
  const row = all('.tree-task').find(r => r.querySelector('b')?.textContent === title)
  if (!row) throw new Error(`No task ${title}`)
  return row
}

/** The pauses at a twentieth, for a task that is all pauses. */
async function hurried(run: () => Promise<void>): Promise<void> {
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((fn: () => void, ms = 0) => real(fn, ms / 20)) as typeof setTimeout
  try {
    await run()
  } finally {
    globalThis.setTimeout = real
  }
}

const DEC = new Date(2026, 11, 20, 12)

test('opened: an empty box, the quests of the day, a riddle and the star, and it is noted that somebody looked', async () => {
  await open()
  expect(all('.tree-item')).toEqual([])
  expect(all('.tree-task b').map(b => b.textContent)).toEqual([
    ...QUESTS.filter(q => q.day <= 6).map(q => t(`tree.quest.${q.id}`)),
    t('tree.riddle', { n: 1 }),
    t('tree.star'),
  ])
  expect(ops).toEqual([{ op: 'tree-seen', n: tasksOpen(DEC.getTime()).length }])
})

test('a click in the box hangs it on a branch, Take off puts it back, and another device sees both', async () => {
  await open({ won: won('duck') })
  one('.tree-item').click()
  await until(() => tree.hung.length)
  expect(tree.hung).toMatchObject([{ id: 'duck', from: 'desktop' }])
  expect(all('.tree-item')).toEqual([])
  const toy = one('.tree-toy')
  expect(toy.getAttribute('aria-label')).toContain(t('tree.toy.duck'))
  toy.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))
  await until(() => !tree.hung.length)
  await until(() => all('.tree-item').length)
  expect(all('.tree-toy')).toEqual([])
  // Hung on the phone meanwhile: it moves here as well.
  change({ op: 'tree-hang', id: 'duck', x: 0.4, y: 0.4, from: 'phone' })
  await until(() => all('.tree-toy').length)
  expect(all('.tree-item')).toEqual([])
})

test('the arrows move what hangs along the branches, never off the tree', async () => {
  await open({ won: won('duck'), hung: [{ id: 'duck', x: 0.5, y: 0.5, at: 1, from: 'desktop' }] })
  const toy = one('.tree-toy')
  for (let i = 0; i < 80; i++) toy.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  const [at] = tree.hung
  expect(at?.x).toBeGreaterThan(0.6)
  expect(at?.x).toBeLessThan(0.98)
  expect(at?.at).toBe(1)
})

test('the one that refuses the first time stays in the box; hammered on, it still hangs in the end, for good', () =>
  hurried(async () => {
    await open({ won: won('limit') })
    const clock = Date.now()
    const hang = (ms: number) => {
      setSystemTime(clock + ms)
      all('.tree-item')[0]?.click()
      return tree.hung.length
    }
    expect(hang(0)).toBe(0)
    expect(room().textContent).toContain(t('tree.toy.limit.refused', { s: 3 }))
    for (let ms = 100; ms < 2000; ms += 100) expect(hang(ms)).toBe(0)
    expect(all('.tree-item')).toHaveLength(1)
    expect(hang(12_300)).toBe(1)
    // Taken off, it does not start over.
    change({ op: 'tree-off', id: 'limit' })
    await until(() => all('.tree-item').length)
    expect(hang(12_400)).toBe(1)
    setSystemTime(new Date(2026, 11, 20, 12))
  }))

test('a riddle: wrong three times brings a hint and four to pick from, right brings the decoration', async () => {
  await open()
  task(t('tree.riddle', { n: 1 })).click()
  expect(head?.title).toBe(t('tree.riddle', { n: 1 }))
  const answer = (text: string) => {
    const input = one('input') as HTMLInputElement
    input.value = text
    one('form').dispatchEvent(new win.Event('submit', { cancelable: true }))
  }
  answer('')
  answer('')
  for (const wrong of ['first', 'second']) answer(wrong)
  expect(all('.tree-picks button')).toEqual([])
  answer('third')
  const toy = RIDDLES[0]?.toy ?? ''
  expect(room().textContent).toContain(t(`tree.r.${toy}.hint`))
  expect(all('.tree-picks button')).toHaveLength(4)
  const right = all('.tree-picks button').find(b => b.textContent === t(`tree.r.${toy}.pick`))
  right?.click()
  expect(tree.won).toMatchObject([{ id: toy, by: riddleId(toy) }])
  // The next one is a click away, or back to the tree, where it waits.
  expect(room().textContent).toContain(t('tree.next'))
  head?.back()
  expect(head).toBeNull()
  expect(all('.tree-item')).toHaveLength(1)
  expect(all('.tree-task b').map(b => b.textContent)).toContain(t('tree.riddle', { n: 2 }))
})

test('the first look says what there is to do, what it is for, and that more comes', async () => {
  await open()
  expect(one('.tree-side').textContent).toContain(t('tree.box.empty'))
  expect(all('.tree-task').length).toBeGreaterThan(3)
  // Right under the heading: on a phone the end of the list is out of view.
  expect(one('.tree-backlog h4').nextElementSibling?.firstElementChild?.textContent).toBe(t('tree.more'))
  view?.destroy()
  // Switched on in November there is nothing new for weeks, and on 14 January there is no more to come.
  for (const day of [new Date(2026, 10, 20), new Date(2027, 0, 14)]) {
    setSystemTime(day)
    await open()
    expect(all('.tree-later')).toEqual([])
    view?.destroy()
  }
  setSystemTime(new Date(2026, 11, 20, 12))
})

test('all of today answered: it says when the next one comes, and after the last day nothing is promised', async () => {
  const done = RIDDLE_TOYS.map(toy => ({ id: riddleId(toy), at: 1 }))
  await open({ done: done.slice(0, 6) })
  expect(one('.tree-later').textContent).toBe(t('tree.tomorrow'))
  view?.destroy()
  setSystemTime(new Date(2027, 0, 14))
  const parcels = Array.from({ length: PARCELS }, (_, n) => ({ id: parcelId(n), at: 1 }))
  const all_ = [...done, ...QUESTS.map(q => ({ id: q.id, at: 1 }))]
  // A tree finished with the version before has the suitcase to go on with, and its star.
  await open({ done: all_, star: 1 })
  expect(all('.tree-later')).toEqual([])
  expect(one('.tree-task').textContent).toContain(t('tree.case'))
  view?.destroy()
  await open({ done: [...all_, ...parcels], star: 1 })
  expect(one('.tree-later').textContent).toBe(t('tree.all'))
  // Played again it gives nothing twice.
  setSystemTime(new Date(2026, 11, 20, 12))
})

test.each(['1', '2', '3'])('permissions: with nothing but %s for an answer she gets there too', answer =>
  hurried(async () => {
    await open()
    task(t('tree.quest.permits')).click()
    const asked: string[] = []
    let answered: Element | undefined
    for (let i = 0; i < 60; i++) {
      await until(() => {
        const [now] = all('.tree-end, .climb-talk form, .climb-dialog')
        return now && now !== answered
      })
      if (all('.tree-end').length) break
      const [form] = all('.climb-talk form')
      if (form) {
        form.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }))
        await until(() => !form.isConnected)
        continue
      }
      ;[answered] = all('.climb-dialog')
      asked.push(one('.climb-dialog code').textContent ?? '')
      expect(press(answer)).toBe(true)
      // The dialog is drawn once more with the choice marked.
      ;[answered] = all('.climb-dialog')
    }
    expect(tree.won.map(w => w.id)).toEqual(['carrot', 'context'])
    // Everything is asked about, whatever was said about not asking.
    for (const step of ['rung1', 'rung2', 'cd', 'rung3', 'branch', 'big', 'reread', 'carrot', 'down'])
      expect(asked).toContain(t(`tree.p.tool.${step}`))
    // And whoever did not just say yes in the end, whether that was meant.
    expect(asked.includes(t('tree.p.tool.sure'))).toBe(answer !== '1')
    expect(one('.tree-end').textContent).toContain(t('tree.p.end', { n: asked.length }))
  }),
)

test('Shift+Tab goes through the modes, and none of them stops the questions', async () => {
  await open()
  task(t('tree.quest.permits')).click()
  for (const mode of [1, 2, 3, 0]) {
    expect(press('Tab', { shiftKey: true })).toBe(true)
    expect(one('.climb-mode').textContent).toContain(t(`tree.p.mode.${mode}`))
    expect(all('.climb-dialog')).toHaveLength(1)
  }
  // Tab alone stays the browser's.
  expect(press('Tab')).toBe(false)
})

const marked = () => all('.climb-option').findIndex(o => o.dataset.at === '1')
const focused = () => win.document.activeElement as HTMLElement
/** What the browser makes of Enter: the button in focus is pressed, unless somebody took the key. */
const enter = () => {
  expect(press('Enter')).toBe(false)
  focused().click()
}

test('permissions by keyboard: Enter takes the one in focus, and the window keeps its own buttons', async () => {
  await open()
  task(t('tree.quest.permits')).click()
  expect([focused().textContent, marked()]).toEqual([one('.climb-option').textContent, 0])
  // As Tab does it.
  all('.climb-option')[1]?.focus()
  expect(marked()).toBe(1)
  expect(all('.climb-option').map(o => o.textContent?.replace(/[^❯]/g, ''))).toEqual(['', '❯', ''])
  expect(press('ArrowDown')).toBe(true)
  expect([marked(), focused() === all('.climb-option')[2]]).toEqual([2, true])
  expect(press('ArrowDown')).toBe(true)
  expect(press('ArrowUp')).toBe(true)
  expect(marked()).toBe(2)
  all('.climb-option')[1]?.focus()
  enter()
  await until(() => one('.climb-log').textContent?.includes(t('tree.p.rung1.after2')))

  // On a button of the window's own nothing is taken, and the next question does not take the focus.
  const back = win.document.body.appendChild(win.document.createElement('button'))
  try {
    back.focus()
    await until(() => all('.climb-option').length)
    expect(focused()).toBe(back)
    expect([press('Enter'), press('Tab', { shiftKey: true })]).toEqual([false, false])
    expect(one('.climb-mode').textContent).toContain(t('tree.p.mode.0'))
    expect(all('.climb-option')).toHaveLength(3)
  } finally {
    back.remove()
  }
})

test('permissions: drawn again while she waits, the focus stays where it was', () =>
  hurried(async () => {
    await open()
    task(t('tree.quest.permits')).click()
    one('.climb-mode').focus()
    await until(() => all('.climb-waited').length)
    expect(focused()).toBe(one('.climb-mode'))
    expect(marked()).toBe(0)
  }))

test('permissions: Esc says no once, twice in a row it leaves', async () => {
  await open()
  task(t('tree.quest.permits')).click()
  expect(press('Escape')).toBe(true)
  await until(() => all('.climb-talk form').length)
  // Something else in between, and it is a no again: she is asked to go on as she was.
  press('x')
  expect(press('Escape')).toBe(true)
  await until(() => all('.climb-dialog .climb-option').length)
  expect(head).not.toBeNull()
  expect(press('Escape')).toBe(true)
  expect([head, all('.climb-dialog').length, tree.won]).toEqual([null, 0, []])
})

test('thinking: any move breaks it off, twenty quiet seconds are the prize', async () => {
  await open()
  const clock = performance.now.bind(performance)
  let ahead = 0
  performance.now = () => clock() + ahead
  try {
    task(t('tree.quest.thinking')).click()
    one('.tree-think button').click()
    await later(1500)
    ahead = 9000
    win.dispatchEvent(new win.Event('wheel'))
    expect(room().textContent).toContain(t('tree.t.stop', { s: 9 }))
    expect(tree.won).toEqual([])
    await until(() => !(one('.tree-think button') as HTMLButtonElement).disabled)
    one('.tree-think button').click()
    await later(1500)
    ahead += 20_001
    await until(() => all('.tree-end').length)
    expect(tree.won).toMatchObject([{ id: 'away', by: 'thinking' }])
  } finally {
    performance.now = clock
  }
}, 15_000)

test('Esc leaves a task for the tree and gives the tree the next one', async () => {
  await open()
  task(t('tree.quest.merge')).click()
  expect(all('.tree-bulb').length).toBeGreaterThan(5)
  expect(press('Escape')).toBe(true)
  expect([head, all('.tree-bulb').length, tree.won]).toEqual([null, 0, []])
  expect(press('Escape')).toBe(false)
})

/** The lamps halved until one is left; what the garland then says. */
async function halve(): Promise<void> {
  let [lo, hi] = [-1, 15]
  while (hi - lo > 1) {
    const lamp = Math.floor((lo + hi) / 2)
    all('.tree-lamp')[lamp]?.click()
    await until(() => all('.tree-lamp')[lamp]?.dataset.is)
    if (all('.tree-lamp')[lamp]?.dataset.is === 'good') lo = lamp
    else hi = lamp
  }
}

test('bisect: out of checks there is an honest word and a new garland, halving finds the lamp', async () => {
  await open()
  task(t('tree.quest.bisect')).click()
  const random = Math.random
  Math.random = () => 0.2
  try {
    one('.tree-lamps')
    // Another round with a known dead lamp, the fourth.
    head?.back()
    task(t('tree.quest.bisect')).click()
    for (const lamp of [14, 13, 12, 11]) {
      all('.tree-lamp')[lamp]?.click()
      await until(() => all('.tree-lamp')[lamp]?.dataset.is === 'bad')
    }
    await until(() => all('.tree-out').length)
    expect(one('.tree-out').textContent).toContain(t('tree.b.out', { n: 12 }))
    expect(tree.won).toEqual([])
    one('.tree-out button').click()
  } finally {
    Math.random = random
  }
  expect(all('.tree-lamp').filter(l => l.dataset.is === 'bad')).toHaveLength(1)
  await halve()
  await until(() => all('.tree-end').length)
  expect(tree.won).toMatchObject([{ id: 'bulb', by: 'bisect' }])
})

test('commit history: put in order with the arrows, and Tab does not go through it in the right order', async () => {
  await open()
  task(t('tree.quest.history')).click()
  const lines = t('tree.h.story.1').split('|')
  const text = (el: Element) => el.querySelector('code')?.textContent ?? ''
  expect(all('.tree-commit').map(text)).not.toEqual(lines)
  const at = (el: HTMLElement) => Number(el.style.getPropertyValue('--at'))
  one('.tree-check button').click()
  expect(one('.tree-check').textContent).toContain(t('tree.h.right', { n: 0, all: 8 }))
  for (const [i, line] of lines.entries()) {
    const el = all('.tree-commit').find(c => text(c) === line) as HTMLElement
    for (let n = 0; n < 8 && at(el) > i; n++)
      el.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect([line, at(el)]).toEqual([line, i])
  }
  await until(() => all('.tree-end').length)
  expect(one('.tree-end').textContent).toContain(t('tree.h.story.1.end'))
  expect(tree.won).toMatchObject([{ id: 'final', by: 'history' }])
})

test('the hunt: three hits, and it is a feature', () =>
  hurried(async () => {
    setSystemTime(new Date(2026, 11, 24, 12))
    await open()
    task(t('tree.quest.hunt')).click()
    // This page has no sizes: the bug and every snowball are at one point.
    for (let hit = 1; hit <= 3; hit++) {
      await until(() => one('.hunt-bug small').textContent === t(`tree.u.tag.${hit - 1}`) && !one('.hunt-bug').hidden)
      one('.tree-hunt').dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, clientX: 0, clientY: 0 }))
      await until(() => one('.tree-hunt .tree-say').textContent === t(`tree.u.hit.${hit}`))
    }
    expect(one('.hunt-bug').classList.contains('hat')).toBe(true)
    await until(() => all('.tree-end').length)
    expect(tree.won).toMatchObject([{ id: 'feature', by: 'hunt' }])
    setSystemTime(DEC)
  }))

const READY = {
  done: [{ id: 'merge', at: 1 }],
  hung: ['semicolon', ...Object.keys(TOYS).filter(id => id !== 'semicolon')]
    .slice(0, STAR_TOYS)
    .map((id, i) => ({ id, x: 0.5, y: 0.2 + i * 0.05, at: i + 1, from: 'desktop' as const })),
}

test('the star: closed it says what it waits for, open it stops at 99% until a hand takes it up', () =>
  hurried(async () => {
    await open()
    one('.tree-star-row').click()
    await until(() => all('.tree-say').some(b => b.textContent))
    expect(one('.tree-say').textContent).toBe(t('tree.star.wait', { need: STAR_TOYS, n: 0 }))
    expect(all('.tree-deploy')).toEqual([])
    view?.destroy()

    await open(READY)
    // Before all the rest of the backlog.
    expect(all('.tree-task')[0]).toBe(one('.tree-star-row.open'))
    one('.tree-star-row').click()
    await until(() => all('.tree-star.waits').length)
    expect(one('.tree-deploy b').textContent).toMatch(/^99/)
    await later(300)
    expect(one('.tree-deploy b').textContent).toMatch(/^99/)
    expect(ops.map(o => o.op)).not.toContain('tree-star')
    // Enter on it is the way without a pointer.
    one('.tree-star').click()
    expect(tree.star).toBeGreaterThan(0)
    // The lights go out in here and on the floor, then everything comes on, and the bells hear of it once.
    await until(() => one('.tree-view').classList.contains('star-lit'))
    await until(() => shone.includes('lit'))
    expect(shone).toEqual(['dark', 'lit'])
    await until(() => one('.tree-words').textContent)
    expect(one('.tree-star-row').dataset.done).toBe('1')
    // Once more: the lights, without the bells and without another star.
    one('.tree-star-row').click()
    await until(() => shone.length === 3)
    await later(200)
    expect(shone).toEqual(['dark', 'lit', 'dark'])
    expect(ops.filter(o => o.op === 'tree-star')).toHaveLength(1)
  }))

test('another device put the star up first: it is up here too, and the deploy is over', () =>
  hurried(async () => {
    await open(READY)
    one('.tree-star-row').click()
    await until(() => all('.tree-deploy').length)
    change({ op: 'tree-star' })
    expect(all('.tree-deploy')).toEqual([])
    expect([one('.tree-star').hidden, one('.tree-view').classList.contains('star-lit')]).toEqual([false, true])
  }))

test('past its time it asks what becomes of it: it may stay, with something for the stubborn, or go', () =>
  hurried(async () => {
    const duck = { won: won('duck'), hung: [{ id: 'duck', x: 0.5, y: 0.5, at: 1, from: 'desktop' as const }] }
    await open(duck)
    expect(all('.tree-fate')).toEqual([])
    view?.destroy()
    setSystemTime(new Date(2027, 0, 20, 12))
    await open(duck)
    const [stay] = all('.tree-fate button')
    stay?.click()
    expect(tree).toMatchObject({ later: 'stay', won: [{ id: 'duck' }, { id: 'cactus', by: 'stay' }] })
    expect([all('.tree-fate'), closed]).toEqual([[], 0])
    view?.destroy()
    await open(duck)
    all('.tree-fate button')[1]?.click()
    expect(tree).toMatchObject({ later: 'away', hung: [{ id: 'duck' }] })
    await until(() => closed)
    setSystemTime(DEC)
  }))

// ---------------------------------------------------------------- the second helping (#1495)

const XMAS = new Date(2026, 11, 24, 12)
const type = (word: string) => {
  for (const key of word) press(key)
}
const hangs = (id: string, x = 0.5, y = 0.5) => ({ id, x, y, at: 1, from: 'desktop' as const })
const eggs = () => tree.done.filter(d => d.id.startsWith('egg-')).map(d => d.id)

test('the suitcase: a parcel is unwrapped with the keys alone, gives what was in it once, and stays to be read', async () => {
  setSystemTime(XMAS)
  await open()
  task(t('tree.case')).click()
  expect(head?.title).toBe(t('tree.case'))
  expect(all('.case-parcel')).toHaveLength(3)
  all('.case-parcel')[0]?.click()
  expect(one('.parcel-feel').textContent).toBe(t('tree.day.8.feel'))
  const tear = one('.parcel-foot button')
  // The twine first, then the paper; with two pieces left the rest comes off by itself.
  for (let i = 0; i < 7; i++) {
    expect(tree.won).toEqual([])
    tear.click()
  }
  tear.click()
  expect(tree.won).toMatchObject([{ id: 'mandarin', by: 'day-8' }])
  expect(one('.tree-parcel').textContent).toContain(t('tree.day.8.head'))
  // Esc goes back to the suitcase, not out of it; what is open is pinned to the lid.
  expect(press('Escape')).toBe(true)
  expect([all('.case-parcel').length, all('.case-pinned').length]).toEqual([2, 1])
  all('.case-pinned')[0]?.click()
  expect(all('.rag, .twine')).toEqual([])
  expect(one('.tree-parcel').textContent).toContain(t('tree.day.8.head'))
  expect(ops.filter(op => op.op === 'tree-done')).toHaveLength(1)
  press('Escape')
  expect(press('Escape')).toBe(true)
  expect(head).toBeNull()
  setSystemTime(DEC)
})

test('a hand: the paper holds while the twine is on, a short pull lets it back, a long one tears it off', async () => {
  setSystemTime(XMAS)
  await open()
  task(t('tree.case')).click()
  all('.case-parcel')[1]?.click()
  win.HTMLElement.prototype.setPointerCapture = () => {}
  const hand = (el: Element, name: string, x: number) =>
    el.dispatchEvent(
      Object.assign(new win.MouseEvent(name, { clientX: x, clientY: 0, bubbles: true }), { pointerId: 1 }),
    )
  const pull = (el: HTMLElement, x: number) => {
    hand(el, 'pointerdown', 0)
    for (let i = 1; i <= 4; i++) hand(el, 'pointermove', (x * i) / 4)
    hand(el, 'pointerup', x)
  }
  const [rag] = all('.rag')
  const twine = one('.twine')
  if (!rag) throw new Error('No paper')
  pull(rag, 200)
  expect(rag.classList.contains('off')).toBe(false)
  pull(twine, 30)
  expect(twine.classList.contains('off')).toBe(false)
  pull(twine, 120)
  expect(twine.classList.contains('off')).toBe(true)
  // Without motion it goes where it was let go of, and does not fall.
  expect(twine.classList.contains('fades')).toBe(true)
  const there = twine.style.transform
  await later(80)
  expect(twine.style.transform).toBe(there)
  for (const el of all('.rag')) if (!el.classList.contains('off')) pull(el, 90)
  expect(all('.rag').filter(el => !el.classList.contains('fades'))).toEqual([])
  expect(tree.won).toMatchObject([{ id: 'cat', by: 'day-9' }])
  setSystemTime(DEC)
})

test('a postcard hangs nowhere, and is kept in the suitcase', async () => {
  setSystemTime(new Date(2026, 11, 31, 12))
  await open()
  task(t('tree.case')).click()
  all('.case-parcel')[5]?.click()
  for (let i = 0; i < 8; i++) all('.parcel-foot button')[0]?.click()
  expect([tree.won, tree.done.map(d => d.id)]).toEqual([[], ['day-13']])
  expect(one('.post-text').textContent).toContain(t('tree.post.by'))
  expect(one('.tree-parcel').textContent).toContain(t('tree.post.kept'))
  setSystemTime(DEC)
})

test('the new decorations do their thing by Enter, and tell of their neighbours', async () => {
  await open({
    won: won('mandarin', 'candy', 'receipt', 'duck'),
    hung: [
      hangs('mandarin', 0.3, 0.6),
      hangs('candy', 0.5, 0.6),
      hangs('receipt', 0.7, 0.8),
      hangs('duck', 0.55, 0.62),
    ],
  })
  const poke = (id: string) => {
    one(`.tree-toy[data-toy="${id}"]`).click()
    return one('.tree-story').textContent ?? ''
  }
  for (const n of [1, 2, 3, 4]) expect(poke('mandarin')).toContain(t(`tree.toy.mandarin.at.${n}`))
  expect(poke('mandarin')).toContain(t('tree.toy.mandarin.at.5'))
  expect(eggs()).toEqual(['egg-mandarin'])
  expect(poke('candy')).toContain(t('tree.toy.candy.empty'))
  expect(poke('candy')).toContain(t('tree.toy.candy.who', { who: t('tree.toy.duck') }))
  // The bill: four hang, and nobody's hours are on it.
  poke('receipt')
  const bill = one('.toy-receipt').textContent ?? ''
  expect(bill).toContain(t('tree.toy.receipt.toys', { n: 4 }).split('|')[0] ?? '?')
  expect(bill).toContain(t('tree.toy.receipt.hours').split('|')[1] ?? '?')
})

test('called three times it is lit, and the frog has it in her log, once; without a garland it stays dark', async () => {
  const lit = { won: won('semicolon', 'both'), done: [{ id: 'merge', at: 1 }], hung: [hangs('semicolon')] }
  await open(lit)
  all('.tree-frog')[0]?.click()
  expect(one('.tree-say').textContent).toBe(t('tree.log.none'))
  for (const said of ['tree.shout.deaf.1', 'tree.shout.deaf.2', 'tree.shout.lit']) {
    type('light')
    expect(one('.tree-say').textContent).toBe(t(said))
  }
  for (let i = 0; i < 3; i++) type('light')
  expect(eggs()).toEqual(['egg-lights'])
  // What a newer version found is there too, and nothing says what is missing.
  change({ op: 'tree-done', id: 'egg-from-2031', won: [] })
  all('.tree-frog')[0]?.click()
  expect(head?.title).toBe(t('tree.log'))
  expect(all('.tree-log-book li p').map(p => p.textContent)).toEqual([t('tree.log.lights'), t('tree.log.other')])
  view?.destroy()
  await open()
  for (let i = 0; i < 3; i++) type('light')
  expect([one('.tree-say').textContent, eggs()]).toEqual([t('tree.shout.dark'), []])
})

test('a decoration of a newer version stays where it hangs, and hanging another one does not touch it', async () => {
  await open({ won: won('duck'), hung: [hangs('train-from-2031', 0.4, 0.4)] })
  one('.tree-item').click()
  await until(() => tree.hung.length === 2)
  expect(tree.hung[0]).toEqual(hangs('train-from-2031', 0.4, 0.4))
  expect(ops.map(op => op.op)).toEqual(['tree-seen', 'tree-hang'])
})

const JAN = new Date(2027, 0, 14, 12)

test('a snowflake is cut, unfolded and hung, three of them; the fourth asks before it takes a place', async () => {
  setSystemTime(JAN)
  await open()
  const cutOne = async () => {
    task(t('tree.quest.flake')).click()
    const [snip, undo, unfold] = all('.flake-foot button') as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement]
    expect([undo.disabled, unfold.disabled]).toEqual([true, true])
    for (let i = 0; i < 4; i++) snip.click()
    undo.click()
    unfold.click()
    await until(() => all('.tree-end').length)
  }
  for (const n of [1, 2, 3]) {
    await cutOne()
    expect(one('.tree-end .tree-sprite').classList.contains('drawn')).toBe(true)
    expect([tree.made.length, tree.won.length]).toEqual([n, n])
    head?.back()
  }
  expect(tree.made.map(m => m.id)).toEqual(tree.won.map(w => w.id))
  const kept = structuredClone(tree.made)
  await cutOne()
  expect(tree.made).toEqual(kept)
  one('.flake-swap button').click()
  expect(tree.made).toHaveLength(3)
  expect(tree.made.filter((m, i) => m.how !== kept[i]?.how)).toHaveLength(1)
  head?.back()
  expect(all('.tree-item .tree-sprite.drawn')).toHaveLength(3)
  setSystemTime(DEC)
})

test('cut on two devices at once: the board gave this one another name, and both are in the box as they were cut', async () => {
  setSystemTime(JAN)
  await open()
  task(t('tree.quest.flake')).click()
  const [snip, , unfold] = all('.flake-foot button')
  snip?.click()
  unfold?.click()
  await until(() => all('.tree-end').length)
  expect(ops.find(op => op.op === 'tree-made')).toMatchObject({ id: 'flake', over: '' })
  head?.back()
  const mine = one('.tree-item[data-toy="flake"]')
  // The board's answer: another one hangs under that name.
  const [{ how = '' } = {}] = tree.made
  const at = Date.now()
  tree = {
    ...tree,
    made: [
      { id: 'flake', how: 'theirs', at },
      { id: 'flake-2', how, at },
    ],
  }
  for (const told of [...listeners]) told()
  expect(tree.won.map(w => w.id)).toEqual(['flake', 'flake-2'])
  expect(all('.tree-item .drawn')).toHaveLength(2)
  // Theirs has a picture of its own, not the one of mine.
  expect(one('.tree-item[data-toy="flake"]')).not.toBe(mine)
  setSystemTime(DEC)
})

test('one cut meanwhile on another device takes its thread: it is asked for again as the paper is folded', async () => {
  setSystemTime(JAN)
  await open()
  refresh = () => {
    refresh = () => {}
    change({ op: 'tree-made', id: 'flake', how: 'theirs' })
    change({ op: 'tree-done', id: 'flake', won: ['flake'] })
  }
  task(t('tree.quest.flake')).click()
  const [snip, , unfold] = all('.flake-foot button')
  snip?.click()
  unfold?.click()
  await until(() => all('.tree-end').length)
  expect(tree.made.map(m => m.id)).toEqual(['flake', 'flake-2'])
  expect(tree.made[0]?.how).toBe('theirs')
  setSystemTime(DEC)
})

test('the fridge by Enter alone, taken out again and moved with the arrows; or some of it goes out in the cold', () =>
  hurried(async () => {
    setSystemTime(JAN)
    await open()
    task(t('tree.quest.fridge')).click()
    const dish = (id: string) => {
      const el = all('.fridge-dish').find(d => d.getAttribute('aria-label') === t(`tree.k.${id}`))
      if (!el) throw new Error(`No ${id}`)
      return (key: string) => el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true }))
    }
    const said = () => one('.fridge-foot .tree-reply').textContent
    dish('pot')('Enter')
    dish('pot')('ArrowRight')
    dish('pot')('ArrowUp')
    expect(said()).toBe(t('tree.k.no'))
    dish('pot')('Enter')
    for (const id of ['pot', 'cake', 'herring', 'cheese', 'bottle', 'pickles', 'salad']) dish(id)('Enter')
    expect(all('.fridge-dish.in')).toHaveLength(7)
    dish('jelly')('Enter')
    await until(() => all('.tree-end').length)
    expect(tree.won).toMatchObject([{ id: 'mustard', by: 'fridge' }])
    expect(one('.tree-end').textContent).toContain(t('tree.k.after'))

    // Once more, the other way: no room, no room, and there is a balcony.
    one('.tree-end button').click()
    dish('pot')('Enter')
    for (let i = 0; i < 6; i++) dish('pot')('ArrowUp')
    one('.fridge-foot button').click()
    await until(() => all('.tree-end').length)
    expect(one('.tree-end').textContent).toContain(t('tree.k.after.balcony'))
    expect(tree.won).toHaveLength(1)
    setSystemTime(DEC)
  }))

test('the hill: into the stream first, then a heap is raised with the arrows and she gets her tea', () =>
  hurried(async () => {
    setSystemTime(JAN)
    await open()
    task(t('tree.quest.hill')).click()
    const go = one('.hill-foot button')
    go.click()
    expect(one('.hill-foot .tree-reply').textContent).toBe(t('tree.h.stream'))
    const heap = all('.hill-grip')[3]
    const was = Number(heap?.getAttribute('aria-valuenow'))
    for (let i = 0; i < 6; i++) heap?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    expect(Number(heap?.getAttribute('aria-valuenow'))).toBe(was + 12)
    go.click()
    await until(() => all('.tree-end').length)
    expect(one('.tree-end').textContent).toContain(t('tree.h.won', { n: 2 }))
    expect(tree.won).toMatchObject([{ id: 'sledge', by: 'hill' }])
    setSystemTime(DEC)
  }))

test('the key: not there before its day; wound up it plays without a sound of the machine too, and is found', async () => {
  // A clock of its own: a turn takes seconds.
  const [now, frame] = [performance.now, globalThis.requestAnimationFrame]
  let clock = 1000
  try {
    await open({ hung: ['duck', 'cat', 'bulb', 'candy', 'carrot'].map((id, i) => hangs(id, 0.3 + i * 0.1, 0.5)) })
    expect(one('.tree-key').hidden).toBe(true)
    view?.destroy()
    setSystemTime(JAN)
    performance.now = () => clock
    globalThis.requestAnimationFrame = (fn: (at: number) => void) =>
      setTimeout(() => {
        clock += 90
        fn(clock)
      }, 0) as unknown as number
    await open({ hung: ['duck', 'cat', 'bulb', 'candy', 'carrot'].map((id, i) => hangs(id, 0.3 + i * 0.1, 0.5)) })
    expect([one('.tree-key').hidden, one('.tree-tune').hidden]).toEqual([false, true])
    one('.tree-key').click()
    expect(one('.tree-view').classList.contains('plays')).toBe(true)
    const real = now.bind(performance)
    for (const end = real() + 4000; one('.tree-view').classList.contains('plays') && real() < end; ) await later(5)
    expect(one('.tree-say').textContent).toBe(t('tree.c.first'))
    expect(tree.done.map(d => d.id)).toEqual(['chime', 'egg-chime'])
    expect(one('.tree-tune').hidden).toBe(false)
    // A task over the tree and it is quiet at once.
    task(t('tree.quest.chime')).click()
    expect(one('.tree-view').classList.contains('plays')).toBe(true)
    task(t('tree.quest.hill')).click()
    expect(one('.tree-view').classList.contains('plays')).toBe(false)
  } finally {
    performance.now = now
    globalThis.requestAnimationFrame = frame
    setSystemTime(DEC)
  }
})

test('the tune ends with the tab out of view and does not go on by itself; what it took of the machine is given back', async () => {
  const [now, frame, link] = [performance.now, globalThis.requestAnimationFrame, win.HTMLAnchorElement.prototype.click]
  const [create, revoke] = [URL.createObjectURL, URL.revokeObjectURL]
  const node = () => ({
    gain: { value: 0 },
    delayTime: { value: 0 },
    buffer: null,
    connect: (to: unknown) => to,
    start: () => void started++,
  })
  let [clock, started, running] = [1000, 0, 0]
  class Sound {
    state = 'running'
    currentTime = 0
    createGain = node
    createDelay = node
    createDynamicsCompressor = node
    createBufferSource = node
    createBuffer = () => ({ copyToChannel() {} })
    resume = async () => {}
    constructor() {
      running++
    }
    async close() {
      running--
    }
  }
  const hide = (hidden: boolean) => {
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
    win.document.dispatchEvent(new win.Event('visibilitychange'))
  }
  // By the real clock: the one of the page runs ahead here.
  const real = now.bind(performance)
  const comes = async (what: () => unknown) => {
    for (const end = real() + 4000; !what(); await later(5)) if (real() > end) throw new Error('Waited in vain')
  }
  const plays = () => one('.tree-view').classList.contains('plays')
  try {
    setSystemTime(JAN)
    performance.now = () => clock
    globalThis.requestAnimationFrame = (fn: (at: number) => void) =>
      setTimeout(() => {
        clock += 90
        fn(clock)
      }, 0) as unknown as number
    Object.defineProperty(globalThis, 'AudioContext', { configurable: true, value: Sound })
    await open({ hung: ['duck', 'cat', 'bulb', 'candy', 'carrot'].map((id, i) => hangs(id, 0.3 + i * 0.1, 0.5)) })
    one('.tree-key').click()
    await comes(() => started > 6)
    expect([plays(), running]).toEqual([true, 1])
    hide(true)
    expect([plays(), running]).toEqual([false, 0])
    // Back an hour later: not a note without a new press.
    clock += 3_600_000
    hide(false)
    const heard = started
    await later(120)
    expect([plays(), running, started]).toEqual([false, 0, heard])
    // Heard to its end it lets go of the machine too, and the file it saved is not kept in memory.
    const kept = new Set<string>()
    URL.createObjectURL = () => {
      kept.add('tune')
      return 'blob:tune'
    }
    URL.revokeObjectURL = () => void kept.delete('tune')
    win.HTMLAnchorElement.prototype.click = () => {}
    await hurried(async () => {
      one('.tree-key').click()
      await comes(() => !plays())
      expect(running).toBe(1)
      await comes(() => running === 0)
      one('.tree-tune').click()
      await comes(() => kept.size)
      view?.destroy()
      view = undefined
      await comes(() => !kept.size)
    })
  } finally {
    performance.now = now
    globalThis.requestAnimationFrame = frame
    win.HTMLAnchorElement.prototype.click = link
    ;[URL.createObjectURL, URL.revokeObjectURL] = [create, revoke]
    Reflect.deleteProperty(globalThis, 'AudioContext')
    Reflect.deleteProperty(win.document, 'hidden')
    setSystemTime(DEC)
  }
})

test('the last three parcels: a wire, somebody who stays, and a letter that is there again in December', async () => {
  setSystemTime(JAN)
  await open()
  const unwrap = (n: number) => {
    task(t('tree.case')).click()
    all('.case-parcel')
      .find(p => p.title === parcelDate(n, 'en'))
      ?.click()
    for (let i = 0; i < 8; i++) one('.parcel-foot button').click()
  }
  unwrap(21)
  expect(one('.post.wire').textContent).toContain(t('tree.post.6').split('\n')[1] ?? '?')
  head?.back()
  head?.back()
  expect(all('.tree-cousin')).toEqual([])
  unwrap(22)
  head?.back()
  head?.back()
  one('.tree-cousin').click()
  expect(one('.tree-say').textContent).toBe(t('tree.cousin.1'))
  unwrap(23)
  const sheet = () => one('.letter textarea') as unknown as HTMLTextAreaElement
  sheet().value = 'The lights are in the blue box'
  sheet().dispatchEvent(new win.Event('input'))
  // Called away: what was written is still there.
  press('Escape')
  all('.case-pinned').at(-1)?.click()
  expect(sheet().value).toBe('The lights are in the blue box')
  one('.letter button').click()
  expect(tree.made).toMatchObject([{ id: 'letter', how: 'The lights are in the blue box' }])
  // Written anew it goes over what was read here, not over what another device sealed meanwhile.
  one('.letter button').click()
  expect(sheet().value).toBe('The lights are in the blue box')
  tree = { ...tree, made: [{ id: 'letter', how: 'Buy new lights', at: 1 }] }
  sheet().value = 'The lights are gone'
  one('.letter button').click()
  expect(tree.made.map(m => m.how)).toEqual(['Buy new lights', 'The lights are gone'])
  expect(one('.letter-envelope').textContent).toContain(t('tree.letter.sealed'))
  view?.destroy()

  // Next winter: it is read once, and stays to be read.
  setSystemTime(new Date(2027, 11, 16, 12))
  letter = 'The lights are in the blue box'
  await open()
  task(t('tree.mail')).click()
  expect(one('.letter-open').textContent).toBe(letter)
  expect(tree.done.map(d => d.id)).toEqual(['mail'])
  letter = ''
  setSystemTime(DEC)
})

test('the decorations of the holidays do their thing by Enter, and find each other', async () => {
  setSystemTime(JAN)
  const ids = ['mitten', 'mitten-2', 'nutcracker', 'walnut', 'radio', 'astronaut', 'icicle', 'hedgehog', 'button']
  await open({ won: won(...ids, 'mustard', 'sledge'), hung: ids.map((id, i) => hangs(id, 0.2 + (i % 5) * 0.12, 0.6)) })
  for (const id of ids) {
    const el = one(`.tree-toy[data-toy="${id}"]`)
    el.click()
    expect([id, (one('.tree-story').textContent ?? '').length > t(`tree.toy.${id}`).length + 5]).toEqual([id, true])
  }
  expect(eggs().sort()).toEqual(['egg-contact', 'egg-mittens', 'egg-nut'])
  setSystemTime(DEC)
})

const FULL_TREE = Object.keys(TOYS).slice(0, 21)
const crowd = FULL_TREE.map((id, i) => ({
  id,
  x: 0.4 + (i % 3) * 0.1,
  y: 0.2 + i * 0.03,
  at: i + 1,
  from: 'desktop' as const,
}))

test('opened with a full tree it has grown: marked once, told once, and everything hangs where it hung (#1634)', async () => {
  await open({ hung: crowd, seen: 99 })
  await until(() => tree.done.length)
  // Both rings, in their order: each is a line in the frog's log.
  expect(ops).toEqual(['grown-1', 'grown-2'].map(id => ({ op: 'tree-done', id, won: [] })))
  await until(() => one('.tree-say').textContent)
  expect(one('.tree-say').textContent).toBe(t('tree.grow.done', { next: 26 }))
  expect(tree.hung).toEqual(crowd)
  // Down on the new branches, by the arrows: the board keeps a place there as it keeps any other.
  const toy = all('.tree-toy').at(-1)
  for (let i = 0; i < 40; i++) toy?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  const low = tree.hung.find(h => h.id === FULL_TREE.at(-1))
  expect(low && low.y > 0.82 && low.y < 1).toBe(true)
  // Taken off, it does not shrink; opened again there is nothing to tell.
  for (const id of FULL_TREE.slice(0, 15)) change({ op: 'tree-off', id })
  const left = { ...tree }
  view?.destroy()
  await open(left)
  await later(1200)
  expect(ops).toEqual([])
  expect(one('.tree-say').textContent).not.toBe(t('tree.grow.done', { next: 26 }))
})

test('behind another tab it does not grow: it waits to be looked at (#1634)', async () => {
  const hide = (hidden: boolean) => {
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
    win.document.dispatchEvent(new win.Event('visibilitychange'))
  }
  try {
    hide(true)
    await open({ hung: crowd, seen: 99 })
    await later(1200)
    expect(ops).toEqual([])
    hide(false)
    await until(() => tree.done.length)
    expect(tree.done.map(d => d.id)).toEqual(['grown-1', 'grown-2'])
  } finally {
    Reflect.deleteProperty(win.document, 'hidden')
  }
})

const image = () => win.document.createElement('img') as unknown as HTMLImageElement

test('without the picture of the branches it is a whole tree still, and does not grow until that comes (#1634)', async () => {
  let missing = true
  const picture = async (name: string) => {
    if (missing && name.startsWith('tree-rings')) throw new Error(name)
    return image()
  }
  for (const small of [false, true]) expect((await bodyOf(picture, 2, 0, small)).rings).toBeNull()
  await open({ won: won('duck'), hung: crowd, seen: 99 }, { picture })
  await later(1200)
  expect(ops).toEqual([])
  expect(one('.tree-say').textContent).not.toBe(t('tree.grow.done', { next: 26 }))
  // The next change asks for it again.
  missing = false
  change({ op: 'tree-off', id: FULL_TREE.at(-1) ?? '' })
  await until(() => tree.done.length)
  expect(tree.done.map(d => d.id)).toEqual(['grown-1', 'grown-2'])
})

/**
 * The window with its motion on, on a stage of 600 by 700 px. A frame comes when `play` is told to let so
 * many ms go by, and the pauses are short.
 */
async function moving(from: Partial<Tree>, run: (play: (ms: number) => void) => Promise<void>): Promise<void> {
  const [now, ask, cancel] = [performance.now, globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame]
  const waiting = new Map<number, FrameRequestCallback>()
  let [at, last] = [clock(), 0]
  const sides = { clientWidth: 600, clientHeight: 700 }
  try {
    for (const [side, px] of Object.entries(sides))
      Object.defineProperty(win.HTMLElement.prototype, side, { configurable: true, get: () => px })
    win.HTMLElement.prototype.setPointerCapture = () => {}
    performance.now = () => at
    globalThis.requestAnimationFrame = fn => {
      waiting.set(++last, fn)
      return last
    }
    globalThis.cancelAnimationFrame = id => void waiting.delete(id)
    await hurried(async () => {
      await open(from, { still: () => false })
      await until(() => one('.tree-view').classList.contains('grows'))
      await run(ms => {
        for (const end = at + ms; at < end; ) {
          at += 25
          const now = [...waiting.values()]
          waiting.clear()
          for (const frame of now) frame(at)
        }
      })
    })
  } finally {
    view?.destroy()
    view = undefined
    stopAllSprings()
    performance.now = now
    globalThis.requestAnimationFrame = ask
    globalThis.cancelAnimationFrame = cancel
    for (const side of Object.keys(sides)) Reflect.deleteProperty(win.HTMLElement.prototype, side)
  }
}
/** None of them bends a branch, so where one hangs tells where the tree is. */
const light = FULL_TREE.filter(id => !TOYS[id]?.heavy)
/** Far from each other, on the first tree. */
const few = (n: number) =>
  light
    .slice(0, n)
    .map((id, i) => ({ id, x: 0.35 + (i % 4) * 0.1, y: 0.4 + i * 0.025, at: i + 1, from: 'desktop' as const }))

test('while it grows one can hang things on a branch that is out already (#1634)', () =>
  moving({ won: won('mandarin'), hung: few(GROWS[0]), seen: 99 }, async play => {
    const el = (id: string) => one(`.tree-toy[data-toy="${id}"]`)
    const at = (id: string) => {
      const [, x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el(id).style.transform) ?? []
      return { x: Number(x), y: Number(y) }
    }
    const [a, b] = few(2)
    if (!a || !b) throw new Error('Nothing hangs there')
    /** Where a place of the tree is on the stage at this moment, by two that hang there. */
    const spot = (x: number, y: number) => {
      const [p, q] = [at(a.id), at(b.id)]
      return { x: p.x + ((x - a.x) * (q.x - p.x)) / (b.x - a.x), y: p.y + ((y - a.y) * (q.y - p.y)) / (b.y - a.y) }
    }
    const hand = (on: Element, name: string, { x, y }: { x: number; y: number }) =>
      on.dispatchEvent(
        Object.assign(new win.MouseEvent(name, { clientX: x, clientY: y, bubbles: true }), { pointerId: 1 }),
      )
    const drag = (on: Element, from: { x: number; y: number }, to: { x: number; y: number }) => {
      hand(on, 'pointerdown', from)
      hand(on, 'pointermove', { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 })
      hand(on, 'pointermove', to)
      hand(on, 'pointerup', to)
    }
    const y = lowestOf(1) - 0.02
    const id = light[5] ?? ''
    const hangs = (id: string) => tree.hung.filter(h => h.id === id).map(placeOf)[0]?.y ?? 0
    play(3000)
    expect(one('.tree-view').classList.contains('grows')).toBe(true)
    ops = []
    drag(el(id), at(id), spot(0.45, y))
    drag(one('.tree-item'), { x: 590, y: 10 }, spot(0.6, y))
    expect(ops.map(op => op.op)).toEqual(['tree-hang', 'tree-hang'])
    for (const toy of [id, 'mandarin']) expect(hangs(toy)).toBeCloseTo(y, 1)
    play(9000)
    expect(tree.done.map(d => d.id)).toEqual(['grown-1'])
    expect(tree.hung).toHaveLength(GROWS[0] + 1)
    for (const toy of [id, 'mandarin']) expect(hangs(toy)).toBeCloseTo(y, 1)
  }))

test('hung while it grows, the sixteenth makes it grow once more (#1634)', () =>
  moving({ won: won('mandarin'), hung: few(GROWS[1] - 1), seen: 99 }, async play => {
    const grows = () => one('.tree-view').classList.contains('grows')
    play(3000)
    one('.tree-item').click()
    expect(tree.hung).toHaveLength(GROWS[1])
    play(9000)
    expect([grows(), tree.done.map(d => d.id)]).toEqual([false, ['grown-1']])
    // Not "next time at sixteen" with sixteen on it.
    expect(one('.tree-say').textContent).not.toBe(t('tree.grow.done', { next: GROWS[1] }))
    await until(grows)
    play(12_000)
    expect([grows(), tree.done.map(d => d.id)]).toEqual([false, ['grown-1', 'grown-2']])
    expect(one('.tree-say').textContent).toBe(t('tree.grow.done', { next: GROWS[2] }))
  }))

test('the eighth decoration makes it grow, and three of them do not (#1634)', async () => {
  await open({ won: won('duck'), hung: crowd.filter(h => h.id !== 'duck').slice(0, 7), seen: 99 })
  await later(1200)
  expect(ops).toEqual([])
  one('.tree-item').click()
  await until(() => tree.done.length)
  expect(tree.done).toMatchObject([{ id: 'grown-1' }])
})

test('the show of it: all is open and in sight at the end, it is marked before that, and can be cut short (#1634)', () => {
  const real = globalThis.requestAnimationFrame
  let next: FrameRequestCallback | undefined
  globalThis.requestAnimationFrame = run => {
    next = run
    return 1
  }
  try {
    const poses: Pose[] = []
    const heard: string[] = []
    const scene = win.document.createElement('div')
    const view_ = win.document.createElement('div')
    const ground: Ground = {
      scene,
      view: view_,
      frog: win.document.createElement('div'),
      place: () => ({ left: 0, top: 0, w: 70, h: 100, foot: 100, size: 0 }),
      fits: size => 100 / (1 + size / 5),
      pose: now => void poses.push(now),
      grown: size => void heard.push(`grown ${size}`),
      light: () => {},
      stir: () => {},
      say: what => void heard.push(what),
      seen: size => void heard.push(`seen ${size}`),
    }
    const run = (ms: number) => {
      for (const end = now + ms; now < end && next; now += 50) {
        const frame = next
        next = undefined
        frame(now)
      }
    }
    let now = performance.now()
    const rise = growth(ground)
    rise.start(0, 2)
    run(3000)
    expect(heard).toEqual(['hear'])
    // Behind another tab for an hour: it goes on from where it was.
    now += 3_600_000
    run(1000)
    expect([rise.busy(), heard]).toEqual([true, ['hear', 'out', 'seen 2']])
    run(20_000)
    expect([rise.busy(), heard.slice(3)]).toEqual([false, ['done', 'grown 2']])
    const last = poses.at(-1)
    if (!last) throw new Error('Nothing was drawn')
    expect(last.size).toBeCloseTo(2, 1)
    expect(last.high).toBeCloseTo(ground.fits(2), 1)
    expect([last.open(1, 0), last.open(2, 8), last.unrolled(6)].every(v => Math.abs(v - 1) < 0.01)).toBe(true)
    // Never a jump: from one frame to the next it moves by a little.
    for (const [i, pose] of poses.entries())
      if (i) expect(Math.abs(pose.size - (poses[i - 1]?.size ?? 9))).toBeLessThan(0.25)
    // A task is opened over it.
    heard.length = 0
    now = performance.now()
    rise.start(2, 3)
    run(500)
    rise.finish()
    expect([rise.busy(), heard, scene.children.length, view_.className]).toEqual([false, ['hear', 'grown 3'], 0, ''])
  } finally {
    globalThis.requestAnimationFrame = real
  }
})

test('what goes on moving by itself stands still with reduced motion', async () => {
  const css = await Bun.file(new URL('../../web/styles/tree.css', import.meta.url)).text()
  const still = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{\n([\s\S]*?)\n\}/g)]
    .map(m => m[1])
    .join('\n')
  const moving = [...css.matchAll(/^([^@\n{]+) \{[^\n]*animation: [^;]*(?:infinite|linear \d)/gm)].map(m => m[1] ?? '')
  expect(moving.length).toBeGreaterThan(5)
  expect(moving.filter(selector => !still.includes(selector.trim()))).toEqual([])
})

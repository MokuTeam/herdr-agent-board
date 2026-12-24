// What is played in the window of the New Year tree (#1415, viewers/tree.ts), on a page without
// pictures and without motion: hanging, taking off, the box, and each task to its end.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { applyTree, emptyTree, type Tree, type TreeOp } from '../../src/core/winter-tree.ts'
import { RIDDLES } from '../../web/src/models/riddles.ts'
import { QUESTS, RIDDLE_TOYS, riddleId, STAR_TOYS, TOYS, tasksOpen } from '../../web/src/models/tree.ts'
import { say } from '../../web/src/viewers/tree/host.ts'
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
async function until(what: () => unknown, ms = 4000): Promise<void> {
  for (const end = performance.now() + ms; !what(); await later(10))
    if (performance.now() > end) throw new Error(`Waited in vain: ${room().textContent}`)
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

async function open(from: Partial<Tree> = {}): Promise<void> {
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
    shine: at => void shone.push(at),
    close: () => void closed++,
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
  // Switched on in November there is nothing new for weeks, and in January there is no more to come.
  for (const day of [new Date(2026, 10, 20), new Date(2027, 0, 5)]) {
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
  setSystemTime(new Date(2027, 0, 5))
  await open({ done: [...done, ...QUESTS.map(q => ({ id: q.id, at: 1 }))], star: 1 })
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

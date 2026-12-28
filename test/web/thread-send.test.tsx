// A message to a thread (#1680): in the feed at once with where it stands, kept until the thread
// shows it (the window closed too), repeated under one number, and said of the agent only what is known.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode } from 'react'
import type { Lang } from '../../src/core/types.ts'
import type { ThreadEntryView, ThreadView } from '../../src/core/work-threads.ts'
import type { board as Board } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let ThreadPane: typeof import('../../web/src/components/threads/ThreadPane.tsx').ThreadPane
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let ThreadsContext: typeof import('../../web/src/hooks/useThreads.tsx').ThreadsContext
let forgetOutbox: typeof import('../../web/src/hooks/useThreadOutbox.ts').forgetOutbox
let board: typeof Board

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'localStorage',
  'location',
  'devicePixelRatio',
  'ResizeObserver',
  'requestAnimationFrame',
  'cancelAnimationFrame',
]
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.matchMedia = matchMedia
  win.ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  win.requestAnimationFrame = () => 1
  win.cancelAnimationFrame = () => {}
  for (const k of [...DOM_GLOBALS, 'matchMedia', 'IS_REACT_ACT_ENVIRONMENT'])
    saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of [...DOM_GLOBALS, 'matchMedia'])
    Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  g.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createRoot } = await import('react-dom/client'))
  ;({ ThreadPane } = await import('../../web/src/components/threads/ThreadPane.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ ThreadsContext } = await import('../../web/src/hooks/useThreads.tsx'))
  ;({ forgetOutbox } = await import('../../web/src/hooks/useThreadOutbox.ts'))
  ;({ board } = await import('./support/board.tsx'))
})

afterEach(() => {
  dom.window.localStorage.clear()
  forgetOutbox()
  globalThis.fetch = realFetch
})

afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

const q = (sel: string) => dom.window.document.querySelector(sel) as HTMLElement | null
const all = (sel: string) => [...dom.window.document.querySelectorAll(sel)] as HTMLElement[]
const tick = () => new Promise(r => setTimeout(r, 15))

const VIEW: ThreadView = {
  head: {
    id: 't1',
    key: 'atlas-1',
    lane: 'atlas',
    title: 'Map the price columns',
    summary: '',
    status: 'doing',
    waitingOn: '',
    proposed: null,
    assignee: null,
    parent: null,
    scope: 'local',
    createdBy: { kind: 'owner' },
    createdAt: 0,
    updatedAt: 0,
    doneAt: null,
    rev: 1,
    parentKey: null,
    children: { done: 0, all: 0 },
  },
  children: [],
  entries: [],
  earlier: 0,
  ask: null,
}

const entry = (id: string, fields: Partial<ThreadEntryView> = {}): ThreadEntryView => ({
  id,
  thread: 't1',
  n: 1,
  seq: 5,
  at: 1,
  author: { kind: 'owner' },
  type: 'note',
  text: 'check row 3',
  ...fields,
})

interface Post {
  body: Record<string, unknown>
  idem: string
  answer(status: number, reply: unknown): Promise<void>
  lose(): Promise<void>
}

/** The board's answers held until the test gives them; `reads`: what a read of the thread gets. */
function server(reads: ThreadEntryView[] = [], net: { away?: boolean; held?: (() => void)[] } = {}): Post[] {
  const posts: Post[] = []
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') {
      const read = () =>
        net.away ? Response.json({ ok: false }, { status: 503 }) : Response.json({ ...VIEW, entries: reads })
      const held = net.held
      return held ? new Promise<Response>(done => held.push(() => done(read()))) : Promise.resolve(read())
    }
    return new Promise<Response>((resolve, reject) => {
      posts.push({
        body: JSON.parse(String(init.body)),
        idem: String((init.headers as Record<string, string>)['idempotency-key']),
        answer: (status, reply) =>
          act(async () => {
            resolve(Response.json(reply, { status }))
            await tick()
          }),
        lose: () =>
          act(async () => {
            reject(new TypeError('Failed to fetch'))
            await tick()
          }),
      })
    })
  }) as typeof fetch
  return posts
}

async function render(view: ThreadView = VIEW, lang: Lang = 'en') {
  const container = q('#root') as HTMLElement
  container.innerHTML = ''
  const root = createRoot(container)
  const draw = (v: ThreadView): ReactNode => (
    <I18nProvider lang={lang}>
      <BoardContext.Provider value={board()}>
        <ThreadsContext.Provider value={null}>
          <ThreadPane view={v} onOpen={() => {}} onBack={() => {}} />
        </ThreadsContext.Provider>
      </BoardContext.Provider>
    </I18nProvider>
  )
  await act(async () => root.render(draw(view)))
  return {
    update: (v: ThreadView) => act(async () => root.render(draw(v))),
    close: () => act(async () => root.unmount()),
  }
}

async function type(text: string) {
  const box = q('.wt-foot textarea') as HTMLTextAreaElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(box, text)
    box.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}
const click = (sel: string) =>
  act(async () => {
    q(sel)?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    await tick()
  })
const send = async (text: string) => {
  await type(text)
  await click('.wt-foot button[data-send]')
}
const states = () => all('[data-send-state]').map(e => e.dataset.sendState)

test('it is in the feed at once and the box is free; a second press sends nothing more', async () => {
  const posts = server()
  const ui = await render()
  await send('check row 3')
  await click('.wt-foot button[data-send]')
  expect((q('.wt-foot textarea') as HTMLTextAreaElement).value).toBe('')
  expect(states()).toEqual(['sending'])
  expect(q('.wt-scroll')?.textContent).toContain('check row 3')
  expect(q('.wt-scroll')?.textContent).toContain('Sending…')
  expect(posts).toHaveLength(1)
  await ui.close()
})

test('a refusal says why, keeps the text over a closed window, and Retry carries the same number', async () => {
  const posts = server()
  let ui = await render()
  await send('check row 3')
  await posts[0]?.answer(400, { ok: false, error: 'the thread is closed to writes' })
  expect(states()).toEqual(['failed'])
  expect(q('.wt-scroll')?.textContent).toContain('Not sent: the thread is closed to writes')
  await ui.close()
  forgetOutbox()
  ui = await render()
  expect(states()).toEqual(['failed'])
  await click('[data-retry]')
  expect(posts[1]?.body.requestId).toBe(posts[0]?.body.requestId)
  // A refusal the relay remembered is not asked for again under its key.
  expect(posts[1]?.idem).not.toBe(posts[0]?.idem)
  await ui.close()
})

test('no answer: it is checked by the number before anything is offered', async () => {
  const net = { held: [] as (() => void)[] }
  const reads: ThreadEntryView[] = []
  const posts = server(reads, net)
  const ui = await render()
  await send('check row 3')
  await posts[0]?.lose()
  expect(states()).toEqual(['checking'])
  expect(q('.wt-scroll')?.textContent).toContain('Checking whether it was written')
  expect(all('[data-retry], [data-edit]')).toHaveLength(0)
  // It was written: sent, and nothing to repeat.
  reads.push(entry(String(posts[0]?.body.requestId), { delivery: 'delivered' }))
  await act(async () => {
    net.held[0]?.()
    await tick()
  })
  expect(states()).toEqual(['sent'])
  await ui.update({ ...VIEW, entries: reads })
  expect(all('.team-msg')).toHaveLength(1)
  expect(q('[data-agent]')?.textContent).toBe('Delivered to the agent')
  expect(posts).toHaveLength(1)
  await ui.close()
})

test('no answer and surely not written: "Not sent", with Retry under the same number and Edit', async () => {
  const posts = server()
  const ui = await render()
  await send('check row 3')
  await posts[0]?.lose()
  expect(states()).toEqual(['failed'])
  expect(q('[data-send-state]')?.textContent).toContain('Not sent')
  expect(all('[data-edit]')).toHaveLength(1)
  await click('[data-retry]')
  expect(posts[1]?.body.requestId).toBe(posts[0]?.body.requestId)
  expect(posts[1]?.idem).toBe(posts[0]?.idem)
  await ui.close()
})

test('no answer and the master away: unknown, Retry under the same number, no Edit', async () => {
  const net = { away: true }
  const posts = server([], net)
  const ui = await render()
  await send('check row 3')
  await posts[0]?.answer(502, { ok: false, error: 'master-relay-unknown' })
  expect(states()).toEqual(['unknown'])
  expect(q('[data-send-state]')?.textContent).toContain('Unknown')
  expect(all('[data-edit]')).toHaveLength(0)
  await click('[data-retry]')
  expect(posts[1]?.body.requestId).toBe(posts[0]?.body.requestId)
  expect(posts[1]?.idem).toBe(posts[0]?.idem)
  await ui.close()
})

test('a board before the request number: what it wrote is found by its words, and is not sent again', async () => {
  const reads: ThreadEntryView[] = []
  const net = { away: true }
  const posts = server(reads, net)
  const ui = await render()
  await send('check row 3')
  await posts[0]?.lose()
  reads.push(entry('its-own-id'))
  net.away = false
  await click('[data-retry]')
  expect(posts).toHaveLength(1)
  expect(all('[data-retry]')).toHaveLength(0)
  await ui.close()
})

test('the same words twice, the first one lost: the second entry is not taken for it, over a reload too (#1682)', async () => {
  const net = { away: true }
  const reads: ThreadEntryView[] = []
  const posts = server(reads, net)
  let ui = await render()
  await send('yes')
  await posts[0]?.lose()
  await send('yes')
  const second = String(posts[1]?.body.requestId)
  await posts[1]?.answer(200, { ok: true, entry: { id: second } })
  reads.push(entry(second, { text: 'yes' }))
  await ui.update({ ...VIEW, entries: reads })
  expect(states()).toEqual(['sent', 'unknown'])
  await ui.close()
  forgetOutbox()
  net.away = false
  ui = await render({ ...VIEW, entries: reads })
  await act(tick)
  expect(states()).toEqual(['failed'])
  await ui.close()
})

test('closing the window while it is being sent keeps it, and the next page asks about it', async () => {
  server()
  let ui = await render()
  await send('check row 3')
  await ui.close()
  forgetOutbox()
  ui = await render()
  await act(tick)
  expect(states()).toEqual(['failed'])
  expect(q('.wt-scroll')?.textContent).toContain('check row 3')
  await click('[data-edit]')
  expect((q('.wt-foot textarea') as HTMLTextAreaElement).value).toBe('check row 3')
  expect(states()).toEqual([])
  await ui.close()
})

test('the agent: queued is not delivered, an older board says unknown, Russian words', async () => {
  const posts = server()
  const ui = await render(VIEW, 'ru')
  await send('первое')
  await posts[0]?.answer(200, { ok: true, wake: 'queued', entry: { id: 'a' } })
  await ui.update({ ...VIEW, entries: [entry('a', { text: 'первое', delivery: 'waiting' })] })
  expect(q('[data-send-state="sent"]')?.textContent).toBe('ОтправленоАгенту ещё не доставлено')
  await send('второе')
  await posts[1]?.answer(200, { ok: true, entry: { id: 'b' } })
  await ui.update({ ...VIEW, entries: [entry('b', { text: 'второе' })] })
  expect(q('[data-send-state="sent"]')?.textContent).toBe('ОтправленоДоставлено ли агенту, неизвестно')
  await ui.close()
})

test('voice typing is in the thread box where this page can', async () => {
  const marker = dom.window.document.createElement('meta')
  marker.name = 'board-local-dictation'
  dom.window.document.head.append(marker)
  const before = Object.getOwnPropertyDescriptor(g, 'AudioContext')
  Object.defineProperty(g, 'AudioContext', { value: class {}, configurable: true })
  Object.defineProperty(dom.window.navigator, 'mediaDevices', { value: { getUserMedia() {} }, configurable: true })
  globalThis.fetch = (async () => Response.json({ token: 'x' })) as unknown as typeof fetch
  const ui = await render()
  await act(tick)
  expect(q('.wt-foot .dictation-mic')).toBeTruthy()
  await ui.close()
  marker.remove()
  Reflect.deleteProperty(dom.window.navigator, 'mediaDevices')
  if (before) Object.defineProperty(g, 'AudioContext', before)
  else Reflect.deleteProperty(g, 'AudioContext')
})

test('an answer goes as one, is not sent twice, and says it did not reach the session', async () => {
  const asked: ThreadView = {
    ...VIEW,
    head: { ...VIEW.head, status: 'owner' },
    entries: [entry('q', { type: 'ask', text: 'Which list wins?', author: { kind: 'session', key: 's', name: 'm' } })],
    ask: 'q',
  }
  const posts = server()
  const ui = await render(asked)
  await send('the new one')
  expect(posts[0]?.body).toMatchObject({ op: 'answer', text: 'the new one' })
  // The question is answered: what is written meanwhile is a note.
  await send('and a note')
  expect(posts[1]?.body.op).toBe('post')
  await posts[0]?.answer(200, { ok: true, told: false, why: 'asleep', entry: { id: 'a' } })
  await ui.update({ ...VIEW, entries: [entry('a', { type: 'answer', text: 'the new one' })] })
  expect(q('[data-agent="failed"]')?.textContent).toBe('Not delivered to the agent')
  await ui.close()
})

for (const [lookup, key] of [
  ['12345678', 'atlas-1'],
  ['ATLAS-1', 'atlas-1'],
  ['atlas-1', 'atlas-1@peer'],
] as const) {
  test(`the panel opened by ${lookup} posts plain text to ${key}`, async () => {
    const { PanelProvider } = await import('../../web/src/state/PanelProvider.tsx')
    const { ThreadsPanel } = await import('../../web/src/components/threads/ThreadsPanel.tsx')
    const { MenuEngine } = await import('../../web/src/components/menu/menu-engine.ts')
    const reads: string[] = []
    const posts: { url: string; text: string }[] = []
    const view = { ...VIEW, head: { ...VIEW.head, id: '12345678-1111-4000-8000-000000000001', key } }
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url, text: JSON.parse(String(init.body)).text })
      else reads.push(url)
      return Response.json(view)
    }) as typeof fetch
    const root = createRoot(q('#root') as HTMLElement)
    const threads = {
      rows: [],
      known: new Set<string>(),
      rev: 1,
      open() {},
      asked: { key: lookup, n: 1 },
      shown: true,
      setShown() {},
    }
    try {
      await act(async () =>
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={board()}>
              <ThreadsContext.Provider value={threads}>
                <PanelProvider>
                  <ThreadsPanel open onClose={() => {}} menu={new MenuEngine()} />
                </PanelProvider>
              </ThreadsContext.Provider>
            </BoardContext.Provider>
          </I18nProvider>,
        ),
      )
      expect(reads[0]).toBe(`/api/threads/${lookup}?full=1`)
      await type('plain')
      expect(q('.wt-foot .dictation-mic')).toBeNull()
      expect((q('.wt-foot button[data-send]') as HTMLButtonElement).disabled).toBe(false)
      if (lookup === 'ATLAS-1') {
        await act(async () => {
          q('.wt-foot textarea')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        })
      } else await click('.wt-foot button[data-send]')
      expect(posts).toEqual([{ url: `/api/threads/${encodeURIComponent(key)}`, text: 'plain' }])
    } finally {
      await act(async () => root.unmount())
    }
  })
}

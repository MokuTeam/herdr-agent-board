// Scrolling up in the sheet's conversation reads older pages (web/src/hooks/useThreadHistory.ts) on
// a real DOM (jsdom) with a layout of its own: every part of the thread 40 px high in a box of 400.
// The pages come from a transcript as the board reads it. What the reader looks at stays where it
// is, one page is asked for at a time and only near what is not read, a page that did not come
// waits for Retry, and nothing of one session gets into another's.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { act, useLayoutEffect, useRef, useState } from 'react'
import type { Root } from 'react-dom/client'
import { readSessionThread } from '../../src/adapters/claude-home.ts'
import { readOlderTurns } from '../../src/adapters/older-turns.ts'
import type { SessionDetail } from '../../web/src/api/client.ts'
import type { DetailSnapshot } from '../../web/src/hooks/useSessionDetail.ts'
import { rounds } from '../support/long-transcript.ts'
import { jsonl, type Line, said, user } from '../support/queue-fixtures.ts'

let createRoot: typeof import('react-dom/client').createRoot
let useThreadHistory: typeof import('../../web/src/hooks/useThreadHistory.ts').useThreadHistory
let Thread: typeof import('../../web/src/components/sheet/Thread.tsx').Thread
let ConversationScroll: typeof import('../../web/src/models/conversation-scroll.ts').ConversationScroll
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider

const PART = 40
const BOX = 400

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'localStorage'] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch
const dir = mkdtempSync(join(tmpdir(), 'board-back-'))

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of [...DOM_GLOBALS, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  g.IS_REACT_ACT_ENVIRONMENT = true
  // The layout: the box is at 0, the parts follow one another in it.
  const proto = dom.window.Element.prototype
  const parts = (box: Element) => [...(box.querySelector('.thread')?.children ?? [])]
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return this.id === 'box' ? BOX : 0
    },
  })
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return this.id === 'box' ? Math.max(BOX, parts(this).length * PART) : 0
    },
  })
  let top = 0
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return this.id === 'box' ? top : 0
    },
    set(this: Element, to: number) {
      if (this.id === 'box') top = Math.min(Math.max(0, to), this.scrollHeight - BOX)
    },
  })
  proto.getBoundingClientRect = function (this: Element) {
    const box = this.closest('#box')
    const i = box ? parts(box).indexOf(this) : -1
    const y = i < 0 ? 0 : i * PART - (box?.scrollTop ?? 0)
    const height = i < 0 ? BOX : PART
    return { top: y, bottom: y + height, left: 0, right: 0, width: 0, height, x: 0, y, toJSON: () => ({}) }
  }
  ;({ createRoot } = await import('react-dom/client'))
  ;({ useThreadHistory } = await import('../../web/src/hooks/useThreadHistory.ts'))
  ;({ Thread } = await import('../../web/src/components/sheet/Thread.tsx'))
  ;({ ConversationScroll } = await import('../../web/src/models/conversation-scroll.ts'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
})

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  globalThis.fetch = realFetch
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else delete g[k]
  }
})

let files = 0
/** A session `key` and its transcript. */
function session(key: string, lines: readonly Line[]) {
  const path = join(dir, `s${++files}.jsonl`)
  writeFileSync(path, jsonl([...lines]))
  return {
    key,
    path,
    add: (more: readonly Line[]) => appendFileSync(path, jsonl([...more])),
    detail: (): DetailSnapshot => ({
      key,
      status: 'ready',
      error: '',
      at: 1,
      data: { item: { key }, ...readSessionThread(path, 60, {}, { places: true }) } as unknown as SessionDetail,
    }),
  }
}
type Session = ReturnType<typeof session>

/** The board's answers to older pages, each let go by the test; `asked`: the queries so far. */
function pages(...sessions: Session[]) {
  const asked: { key: string; before: number; signal: AbortSignal | null | undefined }[] = []
  const held: (() => void)[] = []
  let mode: 'now' | 'hold' | 'fail' = 'now'
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://localhost/')
    const key = decodeURIComponent(url.pathname.split('/').at(-1) ?? '')
    const before = Number(url.searchParams.get('before'))
    asked.push({ key, before, signal: init?.signal })
    if (mode === 'fail') return Response.json({ error: 'node-offline' }, { status: 503 })
    const path = sessions.find(s => s.key === key)?.path ?? ''
    const body = await readOlderTurns(path, before)
    if (mode === 'hold') await new Promise<void>(go => held.push(go))
    return Response.json(body)
  }) as typeof fetch
  return {
    asked,
    mode: (m: typeof mode) => {
      mode = m
    },
    async letGo() {
      for (const go of held.splice(0)) go()
      await settle()
    },
  }
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 12; i++) await new Promise(r => setTimeout(r, 4))
  })

/** The conversation as the sheet has it: the detail's hook, its box, its scroll. */
async function sheet(first: Session) {
  let show: (to: { detail: DetailSnapshot; opened: number }) => void = () => {}
  let shown = { detail: first.detail(), opened: 1 }
  function Probe() {
    const [now, setNow] = useState(shown)
    show = setNow
    const body = useRef<HTMLDivElement>(null)
    const [scroll] = useState(() => new ConversationScroll())
    const back = useThreadHistory(now.detail, { open: now.detail.key, opened: now.opened }, body, scroll)
    // biome-ignore lint/correctness/useExhaustiveDependencies: an opening is when to go to the foot
    useLayoutEffect(() => scroll.opened(), [scroll, now.opened])
    useLayoutEffect(() => scroll.rendered(body.current, [now.detail, back.thread]))
    return (
      <div
        id="box"
        ref={body}
        onScroll={() => {
          if (!body.current) return
          scroll.scrolled(body.current)
          back.scrolled(body.current)
        }}
      >
        <div className="thread">
          <Thread
            conversation={back.thread?.turns ?? now.detail.data?.conversation ?? []}
            placeOf={back.thread?.placeOf}
            older={{ ...back.older, onRetry: back.retry }}
            item={{ key: now.detail.key ?? '', column: 'work' }}
          />
        </div>
      </div>
    )
  }
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () =>
    root?.render(
      <I18nProvider lang="en">
        <Probe />
      </I18nProvider>,
    ),
  )
  await settle()
  const box = () => document.getElementById('box') as HTMLElement
  const scrolled = async () => {
    await act(async () => box().dispatchEvent(new dom.window.Event('scroll', { bubbles: true })))
    await settle()
  }
  // The browser says the box scrolled, as it opened at the foot.
  await scrolled()
  return {
    box,
    text: () => box().textContent ?? '',
    parts: () => box().querySelectorAll('.thread > *').length,
    gaps: () => [...box().querySelectorAll<HTMLElement>('[data-older]')],
    /** The first part in sight, and where it is. */
    sight: () => {
      const el = [...box().querySelectorAll('.thread > *')].find(e => e.getBoundingClientRect().bottom > 0)
      return { text: el?.textContent, y: el?.getBoundingClientRect().top }
    },
    async scrollTo(top: number) {
      box().scrollTop = top
      await scrolled()
    },
    async refresh(s: Session) {
      shown = { ...shown, detail: s.detail() }
      await act(async () => show(shown))
      await settle()
    },
    async open(s: Session) {
      shown = { detail: s.detail(), opened: shown.opened + 1 }
      await act(async () => show(shown))
      await settle()
      await scrolled()
    },
  }
}

test('opened, it is at the foot and asks for nothing; near the top one page comes in above, and what is read stays put', async () => {
  const s = session('s1', rounds(0, 60))
  const board = pages(s)
  const at = await sheet(s)
  expect(at.box().scrollTop).toBe(at.box().scrollHeight - BOX)
  expect(board.asked).toEqual([])
  const opened = at.parts()

  // Up, still far from the top: nothing is asked. The parts of 60 turns are about two screens here.
  await at.scrollTo(at.box().scrollTop - 10)
  await at.scrollTo(BOX + 5 * PART)
  expect(board.asked).toEqual([])

  board.mode('hold')
  await at.scrollTo(BOX / 2)
  expect(board.asked).toHaveLength(1)
  expect(at.text()).toContain('Loading earlier messages…')
  // More scrolling while it is on its way asks for no more.
  await at.scrollTo(BOX / 2 - 30)
  expect(board.asked).toHaveLength(1)
  const before = at.sight()
  await board.letGo()
  expect(at.parts()).toBeGreaterThan(opened)
  expect(at.sight()).toEqual(before)
  expect(at.text()).not.toContain('Loading earlier messages…')
  expect(board.asked).toHaveLength(1)
})

test('to the start: page after page, then no line above and no more requests', async () => {
  const s = session('s1', rounds(0, 25))
  const board = pages(s)
  const at = await sheet(s)
  for (let n = 0; at.gaps().length; n++) {
    if (n > 30) throw new Error('no start')
    await at.scrollTo(Math.max(0, at.box().scrollTop - 300))
  }
  const count = board.asked.length
  expect(count).toBeGreaterThan(0)
  expect(new Set(board.asked.map(a => a.before)).size).toBe(count)
  await at.scrollTo(0)
  await at.scrollTo(30)
  await at.scrollTo(0)
  expect(board.asked).toHaveLength(count)
  expect(at.sight().text).toContain('Prompt 0: what about part 0?')
  // Every prompt once.
  expect([...(at.text().match(/Prompt \d+:/g) ?? [])]).toEqual(Array.from({ length: 25 }, (_, n) => `Prompt ${n}:`))
})

test('the session goes on while the reader is up: what they read stays, a fold they opened stays open, no page is asked again', async () => {
  const s = session('s1', rounds(0, 60))
  const board = pages(s)
  const at = await sheet(s)
  await at.scrollTo(BOX / 2)
  expect(board.asked).toHaveLength(1)
  const fold = at.box().querySelector('details.tools') as HTMLDetailsElement
  fold.open = true
  const words = fold.textContent
  const before = at.sight()
  for (let n = 60; n < 66; n++) {
    s.add(rounds(n, n + 1))
    await at.refresh(s)
    expect(at.sight()).toEqual(before)
  }
  expect(fold.isConnected).toBe(true)
  expect(fold.open).toBe(true)
  expect(fold.textContent).toBe(words)
  expect(board.asked).toHaveLength(1)
  expect(at.text()).toContain('Part 65 is done')
  const prompts = at.text().match(/Prompt \d+:/g) ?? []
  expect(new Set(prompts).size).toBe(prompts.length)
})

test('at the foot new messages are followed, with older pages read too', async () => {
  const s = session('s1', rounds(0, 60))
  pages(s)
  const at = await sheet(s)
  await at.scrollTo(BOX / 2)
  await at.scrollTo(at.box().scrollHeight)
  s.add(rounds(60, 61))
  await at.refresh(s)
  expect(at.box().scrollTop).toBe(at.box().scrollHeight - BOX)
  expect(at.text()).toContain('Part 60 is done')
})

test('a page that did not come says so and waits: Retry reads it', async () => {
  const s = session('s1', rounds(0, 60))
  const board = pages(s)
  const at = await sheet(s)
  board.mode('fail')
  await at.scrollTo(BOX / 2)
  expect(at.text()).toContain('Earlier messages did not load')
  const sight = at.sight()
  await at.scrollTo(BOX / 2 - 40)
  await at.scrollTo(0)
  expect(board.asked).toHaveLength(1)
  // The session going on does not ask for it either.
  s.add(rounds(60, 61))
  await at.refresh(s)
  expect(board.asked).toHaveLength(1)
  expect(sight.text).toBeDefined()
  board.mode('now')
  const parts = at.parts()
  const retry = at.box().querySelector('[data-older] button') as HTMLButtonElement
  await act(async () => retry.click())
  await settle()
  expect(board.asked).toHaveLength(2)
  expect(at.parts()).toBeGreaterThan(parts)
  expect(at.text()).not.toContain('Earlier messages did not load')
})

test('another session, or the same one opened again, starts over; a page still on its way for the first goes nowhere', async () => {
  const one = session('s1', rounds(0, 60))
  const two = session('s2', [...rounds(200, 260)])
  const board = pages(one, two)
  const at = await sheet(one)
  await at.scrollTo(BOX / 2)
  const grown = at.parts()
  board.mode('hold')
  await at.scrollTo(0)
  expect(board.asked).toHaveLength(2)
  await at.open(two)
  expect(board.asked[1]?.signal?.aborted).toBe(true)
  expect(at.box().scrollTop).toBe(at.box().scrollHeight - BOX)
  const own = at.text()
  await board.letGo()
  expect(at.text()).toBe(own)
  expect(own).not.toContain('part 4?')
  // Not waiting for the one dropped: this session's pages are asked for.
  board.mode('now')
  await at.scrollTo(BOX / 2)
  expect(board.asked.at(-1)?.key).toBe('s2')
  // Back, and opened again: the detail's window alone.
  await at.open(one)
  expect(at.parts()).toBeLessThan(grown)
  await at.scrollTo(BOX / 2)
  expect(at.parts()).toBe(grown)
  await at.open(one)
  expect(at.parts()).toBeLessThan(grown)
})

test('a conversation shorter than its box reads back by itself until there is something to scroll', async () => {
  // The window is one run of calls, one line here.
  const calls = rounds(1, 2, { calls: 80 })
  const s = session('s1', [...rounds(2, 30), ...calls.slice(0, 120)])
  const board = pages(s)
  const at = await sheet(s)
  expect(board.asked.length).toBeGreaterThan(0)
  expect(at.parts() * PART).toBeGreaterThan(BOX)
  const count = board.asked.length
  await at.refresh(s)
  expect(board.asked).toHaveLength(count)
})

test('the page slept while the session went on: what was read stays, and the gap closes as the reader comes down to it', async () => {
  const s = session('s1', rounds(0, 60))
  const board = pages(s)
  const at = await sheet(s)
  await at.scrollTo(BOX / 2)
  const before = at.sight()
  s.add(rounds(60, 90))
  await at.refresh(s)
  // Two gaps now: the start, and between what was read and the new window; neither is near.
  expect(at.gaps()).toHaveLength(2)
  expect(at.sight()).toEqual(before)
  expect(board.asked).toHaveLength(1)
  const missing = () => at.text().includes('Prompt 70:')
  expect(missing()).toBe(false)
  for (let n = 0; at.gaps().length > 1; n++) {
    if (n > 60) throw new Error('the gap stays')
    const gap = at.gaps()[1]?.getBoundingClientRect().top ?? 0
    await at.scrollTo(at.box().scrollTop + Math.min(300, Math.max(0, gap - 100)))
  }
  expect(missing()).toBe(true)
  const prompts = [...(at.text().match(/Prompt \d+:/g) ?? [])].map(p => Number(/\d+/.exec(p)?.[0]))
  const first = prompts[0] ?? 0
  expect(prompts).toEqual(Array.from({ length: 90 - first }, (_, i) => first + i))
})

test('a detail that does not say where its turns are (an older board, another agent) is the conversation it was, with no line and no request', async () => {
  const s = session('s1', [user(0, 'hi'), ...rounds(1, 40), said(9000, 'bye')])
  const board = pages(s)
  const plain = {
    ...s,
    detail: () => {
      const d = s.detail()
      const { history: _h, ...data } = d.data as SessionDetail
      return { ...d, data } as DetailSnapshot
    },
  }
  const at = await sheet(plain)
  await at.scrollTo(0)
  expect(at.gaps()).toEqual([])
  expect(board.asked).toEqual([])
  expect(at.text()).toContain('bye')
})

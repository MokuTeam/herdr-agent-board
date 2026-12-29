// Replies, reactions and emoji in a session's sheet on a real DOM (jsdom), with the page's own hooks:
// ↩ and 🙂 on a message, the strip over the box, what the page posts for them, the quote drawn in place
// of the raw lines and where it leads; a phone's page and a session of another device without them.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { MessageReaction } from '../../src/core/message-reactions.ts'
import type { ConversationTurn } from '../../src/core/transcript.ts'
import type { Item } from '../../src/core/types.ts'
import type { SessionDetail } from '../../web/src/api/client.ts'
import type { board as Board, item as ItemOf, payload as Payload } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let SheetView: typeof import('../../web/src/components/sheet/Sheet.tsx').SheetView
let useComposer: typeof import('../../web/src/hooks/useComposer.ts').useComposer
let useMessageReactions: typeof import('../../web/src/hooks/useMessageReactions.ts').useMessageReactions
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let DESK = ''
let board: typeof Board
let item: typeof ItemOf
let payload: typeof Payload

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'location',
  'localStorage',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'matchMedia',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch
let desk = true

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  win.matchMedia = (query: string) => ({
    matches: desk && query === DESK,
    addEventListener() {},
    removeEventListener() {},
  })
  dom.window.Element.prototype.animate = (() => ({})) as never
  for (const k of [...DOM_GLOBALS, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  g.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createRoot } = await import('react-dom/client'))
  ;({ SheetView } = await import('../../web/src/components/sheet/Sheet.tsx'))
  ;({ useComposer } = await import('../../web/src/hooks/useComposer.ts'))
  ;({ useMessageReactions } = await import('../../web/src/hooks/useMessageReactions.ts'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ DESK_PAGE_QUERY: DESK } = await import('../../web/src/models/thread-quote.ts'))
  ;({ board, item, payload } = await import('./support/board.tsx'))
})

beforeEach(() => {
  desk = true
  dom.window.localStorage.clear()
})
let unmount = async () => {}
afterEach(async () => {
  await unmount()
  globalThis.fetch = realFetch
})
afterAll(async () => {
  await new Promise(done => setTimeout(done, 25))
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

const at = new Date(2026, 11, 29, 19, 5).getTime()
const REPLY = '> Replying to your message of Dec 29, 19:05: “**Done**, 3 files”'
const TALK: ConversationTurn[] = [
  { role: 'user', text: 'Build it', at: at - 60_000 },
  { role: 'assistant', text: '**Done**, 3 files', at },
]

const q = (sel: string) => dom.window.document.querySelector(sel) as HTMLElement | null
const all = (sel: string) => [...dom.window.document.querySelectorAll(sel)] as HTMLElement[]
const button = (label: string, within = 'body') =>
  all(`${within} button`).find(b => b.getAttribute('aria-label') === label)
const box = () => q('#message') as HTMLTextAreaElement
const settle = () => act(async () => void (await new Promise(r => setTimeout(r, 15))))

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy()
  await act(async () => {
    el?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await new Promise(r => setTimeout(r, 15))
  })
}
async function key(el: Element | null, k: string) {
  await act(async () => {
    el?.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
    await new Promise(r => setTimeout(r, 15))
  })
}
async function type(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(box(), value)
    box().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

/** The sheet of session `a` with this conversation; what the page posts, and what it said in toasts. */
async function sheet(
  conversation: ConversationTurn[] = TALK,
  { more = {}, reactions = [] as MessageReaction[], detail = {} as Partial<SessionDetail> } = {},
) {
  const it: Item = item({ key: 'a', session: 'sa', name: 'Alpha', column: 'idle', status: 'idle', ...more })
  const posts: { path: string; body: Record<string, unknown> }[] = []
  const toasts: string[] = []
  let kept = reactions
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input)
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (init?.method === 'POST') posts.push({ path, body })
    if (path.endsWith('/react')) {
      const { turn, emoji, remove } = body
      kept = remove ? kept.filter(r => r.emoji !== emoji) : [...kept, { id: `r-${emoji}`, ...turn, emoji, set: 1 }]
      return Response.json({ ok: true, reactions: kept })
    }
    return Response.json({ ok: true })
  }) as typeof fetch
  const data = payload({ items: [it] })
  const value = board({ data, ui: { open: 'a' }, toast: text => void toasts.push(text) })
  const snapshot = {
    key: 'a',
    status: 'ready' as const,
    error: '',
    at: Date.now() - 60_000,
    data: { item: it, conversation, queued: [], screen: '', dialog: null, checkout: false, reactions, ...detail },
  }
  const reload = () => {}
  function Page() {
    const own = useMessageReactions('a', snapshot)
    const composer = useComposer(reload, snapshot, own.list)
    return <SheetView open="a" item={it} detail={snapshot} composer={composer} reactions={own} />
  }
  const root = createRoot(q('#root') as HTMLElement)
  unmount = () => act(async () => root.unmount())
  await act(async () =>
    root.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={value}>
          <Page />
        </BoardContext.Provider>
      </I18nProvider>,
    ),
  )
  await settle()
  return { posts, toasts }
}

test('↩: the strip over the box, cancelled or sent before the words, drawn as a quote at the foot', async () => {
  const p = await sheet()
  expect(all('.msg .msg-acts')).toHaveLength(2)
  await click(button('Reply', '.msg.assistant'))
  expect(q('.reply-strip')?.textContent).toBe('Session Dec 29, 19:05Done, 3 files')
  expect(dom.window.document.activeElement).toBe(box())
  await click(button('Do not reply to it'))
  expect(q('.reply-strip')).toBeNull()

  await click(button('Reply', '.msg.assistant'))
  await type('looks good')
  await key(box(), 'Enter')
  expect(p.posts).toHaveLength(1)
  expect(p.posts[0]).toMatchObject({
    path: '/api/session/a/message',
    body: { text: `${REPLY}\n\nlooks good`, session: 'sa' },
  })
  expect(q('.reply-strip')).toBeNull()
  const own = q('.msg.waiting')
  expect(own?.querySelector('.msg-quote .quote-text')?.textContent).toBe('Done, 3 files')
  expect(own?.querySelector('.md')?.textContent?.trim()).toBe('looks good')
})

test('🙂: the picker puts a reaction on the message, nothing is sent; the next message tells of it', async () => {
  const p = await sheet()
  await click(button('React', '.msg.assistant'))
  expect(q('.emoji-pop .team-emoji-search')).toBe(dom.window.document.activeElement as HTMLElement)
  // Escape closes the picker alone and gives the focus back; the board's keys do not see it.
  let seen = 0
  const heard = () => void seen++
  dom.window.addEventListener('keydown', heard)
  await key(q('.emoji-pop input'), 'Escape')
  dom.window.removeEventListener('keydown', heard)
  expect([seen, q('.emoji-pop')]).toEqual([0, null])
  expect(dom.window.document.activeElement).toBe(button('React', '.msg.assistant') as HTMLElement)

  await click(button('React', '.msg.assistant'))
  await click(button('👍', '.emoji-pop'))
  expect(q('.emoji-pop')).toBeNull()
  expect(p.posts).toEqual([
    {
      path: '/api/session/a/react',
      body: { session: 'sa', turn: { role: 'assistant', at, text: '**Done**, 3 files' }, emoji: '👍' },
    },
  ])
  expect(q('.msg.assistant .msg-reaction.untold')?.textContent).toBe('👍')
  expect(q('.msg.user .msg-reaction')).toBeNull()

  await type('go on')
  await key(box(), 'Enter')
  expect(p.posts.at(-1)?.body).toMatchObject({
    text: '> My reaction 👍 to your message of Dec 29, 19:05: “**Done**, 3 files”\n\ngo on',
    reactions: ['r-👍'],
  })
  expect(q('.msg.waiting .msg-quote.reacted .quote-emoji')?.textContent).toBe('👍')

  await click(q('.msg.assistant .msg-reaction'))
  expect(p.posts.at(-1)?.body).toMatchObject({ emoji: '👍', remove: true })
  expect(q('.msg.assistant .msg-reaction')).toBeNull()
})

test('the quote in the thread leads to its message; one that is not loaded says so', async () => {
  const words = (text: string) => ({ role: 'user' as const, text, at: at + 60_000 })
  const p = await sheet([...TALK, words(`${REPLY}\nyes`)])
  const bubbles = all('.msg.user')
  expect(bubbles[1]?.textContent).toStartWith('Session Dec 29, 19:05Done, 3 files')
  expect(bubbles[1]?.querySelector('.md')?.textContent?.trim()).toBe('yes')
  const scrolled: unknown[] = []
  const body = q('.sheet-body') as HTMLElement
  body.scrollTo = ((to: unknown) => void scrolled.push(to)) as never
  await click(q('button.msg-quote'))
  expect(scrolled).toHaveLength(1)
  expect(q('.msg.assistant')?.classList.contains('quoted')).toBe(true)
  await unmount()

  const far = await sheet([words(`${REPLY}\nyes`)])
  await click(q('button.msg-quote'))
  expect(far.toasts).toEqual(['That message is not loaded: scroll the conversation up to it'])
  expect(p.toasts).toEqual([])
})

test('the emoji button puts one where the cursor is, or over what is selected; the draft stays', async () => {
  await sheet()
  await type('hello world')
  box().setSelectionRange(5, 5)
  await click(button('Emoji'))
  await click(button('🎉', '.emoji-pop'))
  expect(box().value).toBe('hello🎉 world')
  expect([box().selectionStart, dom.window.document.activeElement]).toEqual([7, box()])
  box().setSelectionRange(0, 7)
  await click(button('Emoji'))
  await click(button('❤️', '.emoji-pop'))
  expect(box().value).toBe('❤️ world')
  expect(JSON.parse(dom.window.localStorage.getItem('board.draft.sa') ?? '{}').text).toBe('❤️ world')
})

test('a phone’s page has none of the buttons, only what a message says before its words, drawn', async () => {
  desk = false
  const told: MessageReaction = { id: 'x', role: 'assistant', at, text: '**Done**, 3 files', emoji: '👍', set: 1 }
  await sheet([...TALK, { role: 'user', text: `${REPLY}\nyes`, at: at + 1 }], { reactions: [told] })
  expect(all('.msg-acts, .msg-reactions, #compose-emoji')).toEqual([])
  expect(q('.msg-quote .quote-text')?.textContent).toBe('Done, 3 files')
})

test('a session of another device: a reply, no reactions', async () => {
  await sheet(TALK, { more: { key: 'a', device: 'n1' } as Partial<Item> })
  expect(button('Reply', '.msg.assistant')).toBeTruthy()
  expect(button('React')).toBeUndefined()
})

test('a thread without a quote is drawn as before', async () => {
  await sheet([{ role: 'user', text: '> my own quote\nwords', at }])
  expect(q('.msg.user')?.hasAttribute('data-at')).toBe(false)
  expect(q('.msg.user blockquote')).toBeTruthy()
})

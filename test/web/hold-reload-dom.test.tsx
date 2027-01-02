// The page's own reload for a new version of the board (#451, api/useBoard.ts with models/unsent.ts)
// on a real DOM (jsdom): with nothing unsent it comes at once; over files, a message not sent, a
// draft only the page has, a recording or a field typed into it waits, says so in one line, goes on
// with the new board, and comes by itself once that is sent or removed.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { STRINGS } from '../../src/core/i18n/strings.ts'
import type { ComposerControls } from '../../web/src/hooks/useComposer.ts'
import type { Questions } from '../../web/src/hooks/useQuestions.ts'
import type { ThreadFiles } from '../../web/src/hooks/useThreadFiles.ts'
import type { AgentsView, TeamView, ThreadView } from '../../web/src/models/team.ts'
import type { Board } from '../../web/src/state/BoardProvider.tsx'
import { item, payload } from './support/board.tsx'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const doc = dom.window.document
const g = globalThis as Record<string, unknown>
const NAMES = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MutationObserver',
  'getComputedStyle',
  'localStorage',
  'location',
  'addEventListener',
  'removeEventListener',
  'dispatchEvent',
  'EventSource',
  'ResizeObserver',
  'devicePixelRatio',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'fetch',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realCreateObjectURL = URL.createObjectURL
const realRevokeObjectURL = URL.revokeObjectURL

class FakeStream {
  static last: FakeStream | undefined
  static CLOSED = 2
  onopen: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  readyState = 1
  constructor() {
    FakeStream.last = this
  }
  addEventListener(): void {}
  close(): void {}
}

/** The version the board runs, its sessions, whether it takes a message, and how often the page reloaded. */
let version = 'a'
let items = [item({ key: 's1' })]
let takes = true
let reloads = 0

/** The team: one member, and the channels as the board lists them. */
const ME = 'M'.repeat(43)
const ANA = 'A'.repeat(43)
const VIEW: TeamView = {
  state: 'online',
  me: { peer: ME, fingerprint: 'aaaa', name: 'Me' },
  hub: 'wss://hub.example.com',
  roster: [{ peer: ANA, name: 'Ana', online: true, lastSeen: null, fingerprint: '1111', pin: 'trusted', drafts: 0 }],
}
const AGENTS: AgentsView = { off: false, listener: null, peers: {}, paused: {}, lanes: [] }
const channel = (id: string, more: Partial<ThreadView> = {}): ThreadView => ({
  key: `team/${id}`,
  scope: 'team',
  id,
  title: id,
  link: null,
  handler: null,
  muted: false,
  by: ANA,
  createdAt: 1,
  lastAt: 1,
  peerName: null,
  members: [ANA, ME],
  ...more,
})
let channels: ThreadView[] = []
let teamRev = 1
const TEAM: Record<string, () => unknown> = {
  '/api/team': () => VIEW,
  '/api/team/threads': () => ({ threads: channels }),
  '/api/team/agents': () => AGENTS,
  '/api/team/welcome': () => ({ pending: [] }),
}

let createRoot: typeof import('react-dom/client').createRoot
let mods: {
  I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
  BoardProvider: typeof import('../../web/src/state/BoardProvider.tsx').BoardProvider
  useBoardContext: typeof import('../../web/src/state/BoardProvider.tsx').useBoardContext
  useComposer: typeof import('../../web/src/hooks/useComposer.ts').useComposer
  useThreadFiles: typeof import('../../web/src/hooks/useThreadFiles.ts').useThreadFiles
  useQuestions: typeof import('../../web/src/hooks/useQuestions.ts').useQuestions
  useThreadDrafts: typeof import('../../web/src/components/team/TeamPanel.tsx').useThreadDrafts
  TeamPanel: typeof import('../../web/src/components/team/TeamPanel.tsx').TeamPanel
  PanelProvider: typeof import('../../web/src/state/PanelProvider.tsx').PanelProvider
  SheetCard: typeof import('../../web/src/components/sheet/SheetCard.tsx').SheetCard
  Dictation: typeof import('../../web/src/components/sheet/Dictation.tsx').Dictation
  UpdateWaits: () => ReactNode
}

beforeAll(async () => {
  for (const k of NAMES) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  const set = (name: string, value: unknown) =>
    Object.defineProperty(g, name, { value, configurable: true, writable: true })
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of NAMES.slice(0, 10)) set(k, win[k])
  set('location', { hostname: 'localhost', search: '', hash: '', pathname: '/', reload: () => reloads++ })
  const w = dom.window as unknown as EventTarget
  for (const k of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) set(k, w[k].bind(w))
  set('EventSource', FakeStream)
  // What a panel looks at to come in.
  set(
    'ResizeObserver',
    class {
      observe(): void {}
      disconnect(): void {}
    },
  )
  set('devicePixelRatio', 1)
  set('requestAnimationFrame', (run: (at: number) => void) => setTimeout(() => run(performance.now()), 0))
  set('cancelAnimationFrame', clearTimeout)
  set('IS_REACT_ACT_ENVIRONMENT', true)
  set('fetch', async (url: string) => {
    if (url === '/api/board') return Response.json(boardNow())
    if (Object.hasOwn(TEAM, url)) return Response.json(TEAM[url]?.())
    if (url.endsWith('/leave')) {
      channels = channels.filter(c => !url.includes(c.key))
      return Response.json({ ok: true })
    }
    const one = channels.find(c => url === `/api/team/threads/${c.key}`)
    if (one) return Response.json({ thread: one, lines: [] })
    if (url.endsWith('/card')) return Response.json({ ok: true })
    if (url.includes('upload')) return Response.json({ ok: true, path: '/uploads/2026-12-24/plan.pdf' })
    if (url.endsWith('/message'))
      return Response.json(takes ? { ok: true } : { error: 'no' }, { status: takes ? 200 : 500 })
    return new Promise<Response>(() => {})
  })
  URL.createObjectURL = () => 'blob:mock'
  URL.revokeObjectURL = () => {}
  ;({ createRoot } = await import('react-dom/client'))
  mods = {
    ...(await import('../../web/src/i18n/I18nProvider.tsx')),
    ...(await import('../../web/src/state/BoardProvider.tsx')),
    ...(await import('../../web/src/state/PanelProvider.tsx')),
    ...(await import('../../web/src/hooks/useComposer.ts')),
    ...(await import('../../web/src/hooks/useQuestions.ts')),
    ...(await import('../../web/src/hooks/useThreadFiles.ts')),
    ...(await import('../../web/src/components/team/TeamPanel.tsx')),
    ...(await import('../../web/src/components/sheet/Dictation.tsx')),
    ...(await import('../../web/src/components/sheet/SheetCard.tsx')),
    ...(await import('../../web/src/components/UpdateWaits.tsx')),
  }
})

afterAll(() => {
  URL.createObjectURL = realCreateObjectURL
  URL.revokeObjectURL = realRevokeObjectURL
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else delete g[k]
  }
})

const boardNow = () => payload({ version, items, teamRev })
const pause = (ms: number) => act(async () => void (await new Promise(r => setTimeout(r, ms))))
const line = () => doc.getElementById('update-waits')
const plan = () => new File(['plan'], 'plan.pdf', { type: 'application/pdf' })

let root: Root
let page: {
  board: Board
  composer: ComposerControls
  files: ThreadFiles
  drafts: ReturnType<typeof mods.useThreadDrafts>
  questions: Questions
}

function Page({ children }: { children?: ReactNode }) {
  page = {
    board: mods.useBoardContext(),
    composer: mods.useComposer(() => {}),
    files: mods.useThreadFiles(),
    drafts: mods.useThreadDrafts(),
    questions: mods.useQuestions(),
  }
  return (
    <>
      <mods.UpdateWaits />
      {children}
    </>
  )
}
const draw = (children?: ReactNode) =>
  act(async () =>
    root.render(
      <mods.I18nProvider lang="en">
        <mods.BoardProvider>
          <Page>{children}</Page>
        </mods.BoardProvider>
      </mods.I18nProvider>,
    ),
  )
/** The board's stream brings its board. */
const comes = () =>
  act(async () => FakeStream.last?.onmessage?.(new MessageEvent('message', { data: JSON.stringify(boardNow()) })))
/** The board comes back with another version, as after an update. */
const update = () => {
  version = 'b'
  return comes()
}
/** The page still stands, says why, and has the new board. */
const waits = () => {
  expect([reloads, page.board.data?.version, page.board.connected]).toEqual([0, 'b', true])
  expect(line()?.querySelectorAll('button')).toHaveLength(1)
}
/** Typed into a field React draws: it sees a value set past its own setter. */
const type = (field: Element | null, value: string) =>
  act(async () => {
    const kind = field?.tagName === 'INPUT' ? dom.window.HTMLInputElement : dom.window.HTMLTextAreaElement
    Object.getOwnPropertyDescriptor(kind.prototype, 'value')?.set?.call(field, value)
    field?.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
const press = (field: Element | null, key: string) =>
  act(async () => void field?.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true })))
const click = (selector: string) => act(async () => doc.querySelector<HTMLElement>(selector)?.click())
const goes = async () => {
  for (let n = 0; n < 40 && !reloads; n++) await pause(50)
  expect(reloads).toBe(1)
}

beforeEach(async () => {
  version = 'a'
  items = [item({ key: 's1' })]
  channels = []
  takes = true
  reloads = 0
  localStorage.clear()
  root = createRoot(doc.getElementById('root') as HTMLElement)
  await draw()
  await comes()
  await act(async () => page.board.dispatch({ type: 'open', key: 's1' }))
  expect([page.board.data?.version, page.board.connected]).toEqual(['a', true])
})
afterEach(async () => {
  await act(async () => root.unmount())
})

test('nothing unsent: the page reloads at once, a half written message is kept without it', async () => {
  await act(async () => page.composer.input('half a message'))
  await update()
  expect(reloads).toBe(1)
  expect(line()).toBeNull()
  expect(JSON.stringify({ ...localStorage })).toContain('half a message')
})

test('a file in a chat holds the page until it is removed', async () => {
  await act(async () => page.composer.addFiles([plan()]))
  await update()
  waits()
  await pause(1200)
  waits()
  await act(async () => page.composer.removeFile(page.composer.attachments[0]?.id ?? 0))
  await goes()
})

test('a message that failed holds the page with its file, and one that went lets it go', async () => {
  takes = false
  await act(async () => page.composer.addFiles([plan()]))
  await pause(20)
  await act(async () => page.composer.send())
  await pause(20)
  const failed = page.composer.outbox.waiting('s1')[0]
  expect([failed?.state, page.composer.attachments]).toEqual(['failed', []])
  // The chat of another session on show, or none: it is still there.
  await act(async () => page.board.dispatch({ type: 'open', key: null }))
  await update()
  waits()
  await act(async () => page.board.dispatch({ type: 'open', key: 's1' }))
  takes = true
  await act(async () => page.composer.outbox.retry(failed?.id ?? ''))
  await goes()
})

test('a message that failed in a session that left the board holds the page only for its file', async () => {
  takes = false
  await act(async () => page.composer.input('only words'))
  await act(async () => page.composer.send())
  await pause(20)
  expect(page.composer.outbox.waiting('s1')[0]?.state).toBe('failed')
  await update()
  waits()
  items = []
  await comes()
  await goes()
  // Its text is still stored, as before the send.
  expect(JSON.stringify({ ...localStorage })).toContain('only words')
})

test('the file of a message that failed still holds the page once its session left the board', async () => {
  takes = false
  await act(async () => page.composer.addFiles([plan()]))
  await pause(20)
  await act(async () => page.composer.send())
  await pause(20)
  items = []
  await update()
  await pause(1200)
  waits()
})

test('an own answer holds the page while its session waits for it, also with another one on show', async () => {
  const question = { question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }
  const asking = item({
    key: 's1',
    status: 'blocked',
    tool: { id: 'toolu_1', name: 'AskUserQuestion', pending: true, questions: [question] },
  } as Parameters<typeof item>[0])
  items = [asking, item({ key: 's2' })]
  await comes()
  await act(async () => void page.questions.mount(asking, null))
  await act(async () => page.questions.desk.type(0, 'neither, and here is why'))
  await act(async () => page.board.dispatch({ type: 'open', key: 's2' }))
  await act(async () => void page.questions.mount(item({ key: 's2' }), null))
  await update()
  waits()
  await act(async () => page.board.dispatch({ type: 'open', key: null }))
  await pause(1200)
  waits()
  // Answered in the terminal: nothing waits for it any more.
  items = [item({ key: 's1' }), item({ key: 's2' })]
  await comes()
  await goes()
})

test("a card's line holds the page until it is saved or put back", async () => {
  const card = (doing: string) => draw(<mods.SheetCard item={item({ key: 's1', doing })} open disabled={false} />)
  const field = () => doc.getElementById('doing')
  await card('old words')
  await type(field(), 'new words')
  await update()
  waits()
  await press(field(), 'Escape')
  await goes()

  await type(field(), 'new words')
  await press(field(), 'Enter')
  // Saved: the board's next look has it, and the field stays on show with it.
  await card('new words')
  await comes()
  expect(reloads).toBe(2)
})

test('a limit the card words its own way is saved too', async () => {
  const it = item({ key: 's1', agent: 'claude', compact: { own: '300k' } } as Parameters<typeof item>[0])
  await draw(<mods.SheetCard item={it} open disabled={false} />)
  const field = () => doc.getElementById('compactAt')
  await type(field(), '300000')
  await update()
  waits()
  await press(field(), 'Enter')
  await goes()
})

test('a file or a text in a Team thread holds the page, also of a thread not on show', async () => {
  await act(async () => page.files.add('team/plans', [plan()]))
  await act(async () => page.drafts.setText('team/other', 'half a thought'))
  await update()
  waits()
  await act(async () => page.files.clear('team/plans'))
  await pause(1200)
  waits()
  await act(async () => page.drafts.clear('team/other'))
  await goes()
})

test('what was written for a channel goes with it, left or archived', async () => {
  const panel = (key: string) =>
    draw(
      <mods.PanelProvider viewport={() => ({ w: 1280, h: 900 })}>
        <mods.TeamPanel open onClose={() => {}} focus={key} />
      </mods.PanelProvider>,
    )
  const box = () => doc.querySelector('.team-thread textarea')
  channels = [channel('plans'), channel('talk')]
  await panel('team/plans')
  await pause(20)
  await type(box(), 'half a thought')
  await update()
  waits()
  await click('[data-channel-leave]')
  await click('[data-channel-confirm-go]')
  await goes()

  await panel('team/talk')
  await pause(20)
  await type(box(), 'another one')
  await comes()
  await pause(1200)
  expect(reloads).toBe(1)
  // Its creator deleted it: read only here from now on.
  channels = [channel('talk', { archived: { at: 2, by: ANA } })]
  teamRev++
  await comes()
  for (let n = 0; n < 40 && reloads < 2; n++) await pause(50)
  expect(reloads).toBe(2)
})

test('a recording holds the page until it is over', async () => {
  const cancel = { current: null as (() => void) | null }
  await draw(
    <mods.Dictation
      live={{ start() {}, update() {}, clear() {} }}
      cancelRef={cancel}
      discardDraft={null}
      onCancel={() => {}}
    />,
  )
  await act(async () => (doc.querySelector('.dictation-mic') as HTMLElement).click())
  await update()
  waits()
  await act(async () => cancel.current?.())
  await goes()
})

test('a field typed into holds the page while it is on show; a search and what is kept do not', async () => {
  const typeIn = (id: string, value: string) => type(doc.getElementById(id), value)
  const fields = (closed: boolean) => (
    <>
      <input id="find" type="search" />
      <textarea id="message" />
      <textarea id="keys" data-own-keys="" />
      <div hidden={closed}>
        <textarea id="brief" />
      </div>
    </>
  )
  await draw(fields(false))
  await typeIn('brief', 'what the new session should do')
  await update()
  waits()
  // Its window closed: the owner is done with it.
  await draw(fields(true))
  await goes()

  await draw(fields(false))
  await typeIn('brief', '')
  for (const id of ['find', 'message', 'keys']) await typeIn(id, 'x')
  await update()
  expect(reloads).toBe(2)
})

test('a part of the page that is gone with the update: the note says what a reload would lose', async () => {
  const { sayMissing } = await import('../../web/src/parts.ts')
  const { translator } = await import('../../src/core/i18n/translator.ts')
  const notes: string[] = []
  const say = () => sayMissing('updated', translator('en'), text => void notes.push(text))
  say()
  await act(async () => page.files.add('team/plans', [plan()]))
  say()
  expect(notes).toEqual([STRINGS.en['error.partUpdated'], STRINGS.en['error.partUpdatedUnsent']] as string[])
})

test('Reload now does not wait', async () => {
  await act(async () => page.files.add('team/plans', [plan()]))
  await update()
  waits()
  await act(async () => line()?.querySelector('button')?.click())
  expect(reloads).toBe(1)
})

// #1790 Exercise both link handlers with the board reducer and the same mounted composer throughout.
for (const via of ['click', 'hashchange']) {
  for (const draft of ['', 'unsent in A']) {
    test(`#1790 ${via} A → B → A with ${draft || 'empty input'}`, async () => {
      const { useReveal } = await import('../../web/src/hooks/useReveal.ts')
      const { useThreadLinks } = await import('../../web/src/hooks/useThreadLinks.ts')
      const { ThreadsContext } = await import('../../web/src/hooks/useThreads.tsx')
      function Links() {
        useThreadLinks()
        useReveal()
        return (
          <a id="session-link" href="#session=s2">
            B
          </a>
        )
      }
      const threads = {
        rows: [],
        known: new Set<string>(),
        rev: 1,
        open() {},
        asked: null,
        shown: false,
        setShown() {},
      }
      const original = g.location
      const history = Object.getOwnPropertyDescriptor(g, 'history')
      const css = Object.getOwnPropertyDescriptor(g, 'CSS')
      try {
        g.location = dom.window.location
        g.history = dom.window.history
        g.CSS = { escape: (s: string) => s }
        items = [
          item({ key: 's1' }),
          item({ key: 's2' }),
          item({ key: 'pane-1' }),
          item({ key: '@away:s2', device: 'away', session: 's2' }),
        ]
        await comes()
        await draw(
          <ThreadsContext.Provider value={threads}>
            <Links />
          </ThreadsContext.Provider>,
        )
        if (draft) await act(async () => page.composer.input(draft))
        const follow = (hash: string) =>
          act(async () => {
            if (via === 'click') {
              const a = doc.querySelector<HTMLAnchorElement>('#session-link')
              if (!a) throw new Error('missing anchor')
              a.href = hash
              a.click()
            } else {
              dom.window.history.replaceState(null, '', hash)
              dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'))
            }
          })
        const chat = () => [page.board.ui.open, page.composer.text]
        expect(chat()).toEqual(['s1', draft])
        await follow('#session=s2')
        expect(chat()).toEqual(['s2', ''])
        await act(async () => page.composer.input('only B'))
        await follow('#session=s1')
        expect(chat()).toEqual(['s1', draft])
        for (const hash of ['#session=missing', '#session=pane-1&pin=expired', '#session=%40away%3As2']) {
          await follow(hash)
          expect(chat()).toEqual(['s1', draft])
        }
        await follow('#session=s2')
        expect(chat()).toEqual(['s2', 'only B'])
      } finally {
        dom.window.history.replaceState(null, '', '/')
        g.location = original
        for (const [key, descriptor] of [
          ['history', history],
          ['CSS', css],
        ] as const) {
          if (descriptor) Object.defineProperty(g, key, descriptor)
          else delete g[key]
        }
      }
    })
  }
}

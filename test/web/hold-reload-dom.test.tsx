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
import type { ThreadFiles } from '../../web/src/hooks/useThreadFiles.ts'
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

/** The version the board runs, what it answers to a message, and how often the page reloaded. */
let version = 'a'
let takes = true
let reloads = 0

let createRoot: typeof import('react-dom/client').createRoot
let mods: {
  I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
  BoardProvider: typeof import('../../web/src/state/BoardProvider.tsx').BoardProvider
  useBoardContext: typeof import('../../web/src/state/BoardProvider.tsx').useBoardContext
  useComposer: typeof import('../../web/src/hooks/useComposer.ts').useComposer
  useThreadFiles: typeof import('../../web/src/hooks/useThreadFiles.ts').useThreadFiles
  useThreadDrafts: typeof import('../../web/src/components/team/TeamPanel.tsx').useThreadDrafts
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
  set('IS_REACT_ACT_ENVIRONMENT', true)
  set('fetch', async (url: string) => {
    if (url === '/api/board') return Response.json(boardNow())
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
    ...(await import('../../web/src/hooks/useComposer.ts')),
    ...(await import('../../web/src/hooks/useThreadFiles.ts')),
    ...(await import('../../web/src/components/team/TeamPanel.tsx')),
    ...(await import('../../web/src/components/sheet/Dictation.tsx')),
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

const boardNow = () => payload({ version, items: [item({ key: 's1' })] })
const pause = (ms: number) => act(async () => void (await new Promise(r => setTimeout(r, ms))))
const line = () => doc.getElementById('update-waits')
const plan = () => new File(['plan'], 'plan.pdf', { type: 'application/pdf' })

let root: Root
let page: {
  board: Board
  composer: ComposerControls
  files: ThreadFiles
  drafts: ReturnType<typeof mods.useThreadDrafts>
}

function Page({ children }: { children?: ReactNode }) {
  page = {
    board: mods.useBoardContext(),
    composer: mods.useComposer(() => {}),
    files: mods.useThreadFiles(),
    drafts: mods.useThreadDrafts(),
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
const goes = async () => {
  for (let n = 0; n < 40 && !reloads; n++) await pause(50)
  expect(reloads).toBe(1)
}

beforeEach(async () => {
  version = 'a'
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
  const type = (id: string, value: string) =>
    act(async () => {
      const field = doc.getElementById(id) as HTMLInputElement
      field.value = value
      field.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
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
  await type('brief', 'what the new session should do')
  await update()
  waits()
  // Its window closed: the owner is done with it.
  await draw(fields(true))
  await goes()

  await draw(fields(false))
  await type('brief', '')
  for (const id of ['find', 'message', 'keys']) await type(id, 'x')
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
  await act(async () => line()?.querySelector('button')?.click())
  expect(reloads).toBe(1)
})

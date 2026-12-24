// The archive of every machine on the page (#1576): the panel names each row's machine and those whose
// archive it is without, this computer's sessions show before the others answer, a node's page keeps
// its own while its master is away, and a board without nodes asks and draws as before.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ArchiveList, PublicArchiveRecord } from '../../src/core/archive.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardDevice, BoardPayload } from '../../src/core/payload.ts'
import type { Archive } from '../../web/src/hooks/useArchive.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { board, payload } from './support/board.tsx'

const now = Date.now()
const HOUR = 3_600_000
const record = (key: string, fields: Partial<PublicArchiveRecord> = {}): PublicArchiveRecord => ({
  key,
  session: key,
  name: `Session ${key}`,
  autoName: '',
  category: 'other',
  cwd: '/work/atlas',
  workspace: '',
  workspaceId: 'w1',
  pane: 'w1:p1',
  tab: 'w1:t1',
  note: '',
  title: `Session ${key}`,
  sleeping: false,
  activity: now - HOUR,
  archivedAt: now - HOUR,
  by: 'user',
  state: 'archived',
  closeAt: now - HOUR,
  held: 0,
  returning: false,
  ...fields,
})
const device = (id: string, title: string): BoardDevice => ({
  id,
  title,
  kind: id === 'local' ? null : 'ssh',
  link: id === 'local' ? null : { state: 'online', since: now - HOUR, heardAt: now },
  status: null,
  sameCommit: null,
  payloadAt: now,
  paused: false,
  drain: false,
  maxSessions: null,
  minFreeMemMb: null,
  maxLoad: null,
})
const DEVICES = [device('local', 'laptop'), device('server-1', 'Big box'), device('server-2', 'server-2')]
const FAR = record('@server-1:b', { device: 'server-1', archivedAt: now - 1000 })

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const FROM_WINDOW = [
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
  'matchMedia',
] as const
const OWN = {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (at: number) => void) => setTimeout(() => f(performance.now()), 16),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  devicePixelRatio: 1,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
}
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch
let createRoot: typeof import('react-dom/client').createRoot
let useArchive: typeof import('../../web/src/hooks/useArchive.ts').useArchive
let ArchivePanel: typeof import('../../web/src/components/archive/ArchivePanel.tsx').ArchivePanel
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let PanelProvider: typeof import('../../web/src/state/PanelProvider.tsx').PanelProvider

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  win.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
  const values = { ...Object.fromEntries(FROM_WINDOW.map(k => [k, win[k]])), ...OWN }
  for (const [k, value] of Object.entries(values)) {
    saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    Object.defineProperty(g, k, { configurable: true, writable: true, value })
  }
  ;({ createRoot } = await import('react-dom/client'))
  ;({ useArchive } = await import('../../web/src/hooks/useArchive.ts'))
  ;({ ArchivePanel } = await import('../../web/src/components/archive/ArchivePanel.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ PanelProvider } = await import('../../web/src/state/PanelProvider.tsx'))
})
let root: Root | null = null
afterEach(() => {
  act(() => root?.unmount())
  root = null
  globalThis.fetch = realFetch
  // The springs' loop is shared with the files after this one (#1176).
  stopAllSprings()
})
afterAll(() => {
  for (const [k, was] of saved) {
    if (was) Object.defineProperty(g, k, was)
    else delete g[k]
  }
})

type Reply = { status?: number; body: unknown }
/** GET /api/archive answered by `own` for this computer's part and by `all` for every machine's. */
function serve(own: Partial<ArchiveList>, all: Reply | Promise<Reply>): string[] {
  const asked: string[] = []
  const fake = async (url: string | URL | Request) => {
    asked.push(String(url))
    const { status = 200, body } = String(url).endsWith('?local=1') ? { body: own } : await all
    return Response.json(body, { status })
  }
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect })
  return asked
}

/** The panel opened over the page's own archive (hooks/useArchive.ts). */
async function open(data: BoardPayload, lang = 'en'): Promise<HTMLElement> {
  const at = document.getElementById('root') as HTMLElement
  let archive: Archive | null = null
  function Page() {
    archive = useArchive()
    return <ArchivePanel archive={archive} />
  }
  root = createRoot(at)
  await act(async () =>
    root?.render(
      <I18nProvider lang={lang}>
        <BoardContext.Provider value={board({ data })}>
          <PanelProvider viewport={() => ({ w: 1600, h: 1000 })}>
            <Page />
          </PanelProvider>
        </BoardContext.Provider>
      </I18nProvider>,
    ),
  )
  await act(async () => archive?.openPanel())
  await settle()
  return at
}
const settle = () => act(async () => void (await Bun.sleep(20)))
/** Each row: its name and its machine. */
const rows = (at: HTMLElement) =>
  [...at.querySelectorAll('.arch-row')].map(r => [
    r.querySelector('.arch-name')?.textContent,
    r.querySelector('.device-title')?.textContent ?? null,
  ])
const said = (at: HTMLElement) => [...at.querySelectorAll('.archive-body [role="status"]')].map(p => p.textContent)

describe('the archive of every machine (#1576)', () => {
  test('a row names its machine; this computer’s sessions show before the others answer', async () => {
    const all = Promise.withResolvers<Reply>()
    const own = { records: [record('a')], undoMs: 8000 }
    const asked = serve(own, all.promise)
    const at = await open(payload({ devices: DEVICES }))
    expect(rows(at)).toEqual([['Session a', 'laptop']])
    expect(said(at)).toEqual([])

    all.resolve({ body: { ...own, records: [FAR, record('a')], missing: [{ device: 'server-2' }] } })
    await settle()
    expect(rows(at)).toEqual([
      ['Session @server-1:b', 'Big box'],
      ['Session a', 'laptop'],
    ])
    expect(said(at)).toEqual(['Not shown: the archive on server-2 (no answer)'])
    expect(asked.slice(0, 2)).toEqual(['/api/archive?local=1', '/api/archive'])
  })

  test('machines that are too old are said apart, by their titles, in Russian too', async () => {
    const missing = [{ device: 'server-1', old: true }, { device: 'server-2' }]
    serve({ records: [], undoMs: 8000 }, { body: { records: [], undoMs: 8000, missing } })
    const at = await open(payload({ devices: DEVICES, lang: 'ru' }), 'ru')
    expect(said(at)).toEqual([
      'Не показан архив с server-2 (нет ответа)',
      'Не показан архив с Big box (доска там старой версии)',
    ])
    // Empty here, and it says whose archive is not in it.
    expect(at.querySelector('.arch-empty')?.textContent).toContain(translator('ru')('archive.empty'))
  })

  test('a node’s page while its master is away keeps its own sessions and names the others', async () => {
    const own = { records: [record('a')], undoMs: 8000 }
    serve(own, { status: 503, body: { ok: false, error: 'node-master-offline' } })
    const nodeMaster = { nodeId: 'server-2', name: 'Head', url: null, online: false }
    let at = await open(payload({ nodeMaster }))
    expect(rows(at)).toEqual([['Session a', null]])
    expect(said(at)).toEqual(['Not shown: the archive on Head (no answer)'])
    act(() => root?.unmount())

    // With the machines known, each by its title; a master of the version before does not take the path.
    serve(own, { status: 404, body: { ok: false, error: 'master-relay-path' } })
    at = await open(payload({ nodeMaster, devices: DEVICES }))
    expect(said(at)).toEqual(['Not shown: the archive on Big box, server-2 (the board there is too old)'])
  })

  test('a board without nodes asks as before, and names no machine', async () => {
    const asked = serve({}, { body: { records: [record('a')], undoMs: 8000 } })
    const at = await open(payload())
    expect([...new Set(asked)]).toEqual(['/api/archive'])
    expect(rows(at)).toEqual([['Session a', null]])
    expect(said(at)).toEqual([])
  })
})

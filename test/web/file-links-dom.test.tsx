// Document-level http(s) link interception in useFileLinks (#1246): any web link (including
// calendar JoinButton with stopPropagation, PlainWebLinks, excluding Team pictures) goes through
// POST /api/open-url on left or middle click, while board-handled links stay in-page and refused
// /api/open-url responses preserve the new-tab and 409 toast fallbacks.
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import type { CalEvent } from '../../src/core/calendar.ts'
import type { board as Board } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let useFileLinks: typeof import('../../web/src/hooks/useFileLinks.ts').useFileLinks
let Agenda: typeof import('../../web/src/components/calendar/CalendarViews.tsx').Agenda
let EventCard: typeof import('../../web/src/components/calendar/CalendarViews.tsx').EventCard
let plainWebLinks: typeof import('../../web/src/components/PlainWebLinks.tsx').plainWebLinks
let TeamFile: typeof import('../../web/src/components/team/TeamFile.tsx').TeamFile
let stopAllSprings: typeof import('../../web/src/models/spring.ts').stopAllSprings
let board: typeof Board

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const g = globalThis as Record<string, unknown>
const win = dom.window as unknown as Record<string, unknown>
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'HTMLElement',
  'HTMLInputElement',
  'Element',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'PointerEvent',
  'getComputedStyle',
  'innerWidth',
  'innerHeight',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch
const realWinOpen = dom.window.open

beforeAll(async () => {
  for (const k of DOM_GLOBALS) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  Object.defineProperty(g, 'PointerEvent', { value: win.MouseEvent, configurable: true, writable: true })
  Object.defineProperty(g, 'innerWidth', { value: 1200, configurable: true, writable: true })
  Object.defineProperty(g, 'innerHeight', { value: 800, configurable: true, writable: true })
  Object.defineProperty(g, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })
  Object.defineProperty(g, 'getComputedStyle', {
    value: dom.window.getComputedStyle.bind(dom.window),
    configurable: true,
    writable: true,
  })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  ;({ createRoot } = await import('react-dom/client'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ useFileLinks } = await import('../../web/src/hooks/useFileLinks.ts'))
  ;({ Agenda, EventCard } = await import('../../web/src/components/calendar/CalendarViews.tsx'))
  ;({ plainWebLinks } = await import('../../web/src/components/PlainWebLinks.tsx'))
  ;({ TeamFile } = await import('../../web/src/components/team/TeamFile.tsx'))
  ;({ stopAllSprings } = await import('../../web/src/models/spring.ts'))
  ;({ board } = await import('./support/board.tsx'))
})

let root: Root | null = null

afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  dom.window.document.documentElement.removeAttribute('data-remote')
  dom.window.open = realWinOpen
  globalThis.fetch = realFetch
})

afterAll(() => {
  stopAllSprings()
  globalThis.fetch = realFetch
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

const flush = () => new Promise(r => setTimeout(r, 15))
const NOW = Date.parse('2026-11-04T14:30:00Z')
const ZOOM = 'https://us02web.zoom.us/j/123456789?pwd=abc%20def&uname=Alice,Bob'

async function mountLinks(
  children: ReactNode,
  opts: {
    boardOverrides?: Parameters<typeof board>[0]
    look?: (target: { path: string; line: number | null; key?: string }, el: HTMLElement) => void
  } = {},
) {
  function Harness() {
    useFileLinks(opts.look ?? (() => {}))
    return <>{children}</>
  }
  const host = dom.window.document.getElementById('root') as HTMLElement
  if (!root) root = createRoot(host)
  await act(async () => {
    root?.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board(opts.boardOverrides)}>
          <Harness />
        </BoardContext.Provider>
      </I18nProvider>,
    )
    await flush()
  })
  return host
}

test('calendar JoinButton (no ext class, stopPropagation) and description links open via /api/open-url on left and middle click', async () => {
  const openCalls: string[] = []
  const picked: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/open-url') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { url?: string }
      if (body.url) openCalls.push(body.url)
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  }) as typeof fetch

  const event: CalEvent = {
    source: 'work',
    id: 'ev-1',
    title: 'Weekly Sync',
    start: '2026-11-04T15:00:00Z',
    end: '2026-11-04T16:00:00Z',
    allDay: false,
    status: 'confirmed',
    join: ZOOM,
    description: 'Notes at https://example.com/a,b?x=1&y=2',
    link: 'https://calendar.example.com/event/1',
  }
  const marks = { color: () => '#336699', label: () => 'Work' }
  const anchor = dom.window.document.createElement('button')

  const host = await mountLinks(
    <>
      <Agenda
        days={['2026-11-04']}
        events={[event]}
        marks={marks}
        now={NOW}
        lang="en"
        onPick={e => picked.push(e.id)}
      />
      <EventCard e={event} from={anchor} marks={marks} now={NOW} lang="en" sourceLine="Google" onClose={() => {}} />
    </>,
  )

  const join = host.querySelector('.cal-join') as HTMLAnchorElement
  expect(join.classList.contains('ext')).toBe(false)

  const leftClick = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
  await act(async () => {
    join.dispatchEvent(leftClick)
    await flush()
  })
  expect(leftClick.defaultPrevented).toBe(true)
  expect(openCalls).toEqual([ZOOM])
  expect(picked).toEqual([])

  const middleJoin = new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
  await act(async () => {
    join.dispatchEvent(middleJoin)
    await flush()
  })
  expect(middleJoin.defaultPrevented).toBe(true)
  expect(openCalls).toEqual([ZOOM, ZOOM])

  const descLink = host.querySelector('.cal-desc-link') as HTMLAnchorElement
  const middleDesc = new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
  await act(async () => {
    descLink.dispatchEvent(middleDesc)
    await flush()
  })
  expect(middleDesc.defaultPrevented).toBe(true)
  expect(openCalls).toEqual([ZOOM, ZOOM, 'https://example.com/a,b?x=1&y=2'])

  const rightClick = new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 })
  await act(async () => {
    descLink.dispatchEvent(rightClick)
    await flush()
  })
  expect(rightClick.defaultPrevented).toBe(false)
  expect(openCalls.length).toBe(3)
})

test('plain links, PlainWebLinks, Reminder-style onClick side effects route via /api/open-url while desktop Team pictures stay in the board', async () => {
  const openCalls: string[] = []
  const reminderSideEffects: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/open-url') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { url?: string }
      if (body.url) openCalls.push(body.url)
      return Response.json({ ok: true })
    }
    return Response.json({ ok: true })
  }) as typeof fetch

  const host = await mountLinks(
    <>
      <p>{plainWebLinks('Join https://example.com/ask?x=1&y=2')}</p>
      <a
        className="cal-rem-join"
        href={ZOOM}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => reminderSideEffects.push('joined')}
      >
        Join
      </a>
      <a className="plain-link" href="https://example.com/plain">
        Plain
      </a>
      <TeamFile file={{ name: 'shot.png', size: 128, state: 'ready', url: '/uploads/2026-12-11/shot.png' }} />
    </>,
  )

  for (const selector of ['.ask-link', '.cal-rem-join', '.plain-link', '.team-file a[target="_blank"]']) {
    const a = host.querySelector(selector) as HTMLAnchorElement
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    await act(async () => {
      a.dispatchEvent(ev)
      await flush()
    })
    expect(ev.defaultPrevented).toBe(true)
  }

  expect(reminderSideEffects).toEqual(['joined'])
  expect(openCalls).toEqual(['https://example.com/ask?x=1&y=2', ZOOM, 'https://example.com/plain'])
  const { pictureLook } = await import('../../web/src/state/picture-look.ts')
  expect(pictureLook.get()?.picture.name).toBe('shot.png')
  pictureLook.set(null)
})

test('board-handled links stay untouched: chips, fs-inline, downloads, in-page anchors, board deep links, mailto, and remote TeamFile', async () => {
  const openCalls: string[] = []
  const lookCalls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === '/api/open-url') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { url?: string }
      if (body.url) openCalls.push(body.url)
    }
    return Response.json({ ok: true })
  }) as typeof fetch

  const host = await mountLinks(
    <>
      <a className="fs-chip" data-fs="file" data-abs="/work/a.ts" href="/work/a.ts">
        a.ts
      </a>
      <a
        className="fs-inline"
        data-path="/work/thumb.png"
        href="/uploads/2026-12-11/thumb.png"
        target="_blank"
        rel="noopener"
      >
        thumb
      </a>
      <a className="ql-download" href="/api/fs/download?path=%2Fwork%2Fa.ts" download>
        dl
      </a>
      <a className="wt-keylink" href="#thread=agent-board-251">
        agent-board-251
      </a>
      <a className="doc-anchor" href="#section-1">
        sec
      </a>
      <a className="deep-thread" href="http://localhost/#thread=agent-board-251">
        thread
      </a>
      <a className="deep-session" href="http://localhost/#session=pane-1">
        session
      </a>
      <a className="mail-link" href="mailto:alice@example.com">
        mail
      </a>
      <TeamFile file={{ name: 'shot.png', size: 128, state: 'ready', url: '/uploads/2026-12-11/shot.png' }} />
    </>,
    { look: target => lookCalls.push(target.path) },
  )

  const chip = host.querySelector('[data-fs="file"]') as HTMLAnchorElement
  await act(async () => {
    chip.dispatchEvent(new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    chip.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush()
  })
  expect(lookCalls).toEqual(['/work/a.ts'])

  for (const selector of [
    '.fs-inline',
    '.ql-download',
    '.wt-keylink',
    '.doc-anchor',
    '.deep-thread',
    '.deep-session',
    '.mail-link',
  ]) {
    const a = host.querySelector(selector) as HTMLAnchorElement
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
    await act(async () => {
      a.dispatchEvent(ev)
      await flush()
    })
    expect(ev.defaultPrevented).toBe(false)
  }

  dom.window.document.documentElement.setAttribute('data-remote', '')
  const remoteImgLink = host.querySelector('.team-file a[target="_blank"]') as HTMLAnchorElement
  const remoteEv = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
  await act(async () => {
    remoteImgLink.dispatchEvent(remoteEv)
    await flush()
  })
  expect(remoteEv.defaultPrevented).toBe(true)
  const { pictureLook } = await import('../../web/src/state/picture-look.ts')
  expect(pictureLook.get()?.picture.name).toBe('shot.png')
  pictureLook.set(null)
  expect(openCalls).toEqual([])
})

test('refused /api/open-url preserves new-tab fallback on 403, toast on 409, and read-only toast when canEdit is false', async () => {
  const openedWindows: [string, string | undefined, string | undefined][] = []
  const toasts: [string, boolean | undefined][] = []
  let status = 403
  let reply: Record<string, unknown> = { error: 'desktop' }
  let openUrlCalls = 0

  dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
    openedWindows.push([String(url ?? ''), target, features])
    return null
  }) as typeof dom.window.open

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === '/api/open-url') {
      openUrlCalls++
      return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } })
    }
    return Response.json({ ok: true })
  }) as typeof fetch

  const host = await mountLinks(
    <a className="cal-join" href="https://example.com/call">
      Join
    </a>,
    { boardOverrides: { canEdit: true, toast: (msg, err) => toasts.push([msg, err]) } },
  )

  const link = host.querySelector('.cal-join') as HTMLAnchorElement
  await act(async () => {
    link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush()
  })
  expect(openedWindows).toEqual([['https://example.com/call', '_blank', 'noopener']])
  expect(toasts).toEqual([])

  status = 409
  reply = { error: 'stale' }
  openedWindows.length = 0
  await act(async () => {
    link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush()
  })
  expect(openedWindows).toEqual([])
  expect(toasts).toEqual([['stale', true]])

  openUrlCalls = 0
  toasts.length = 0
  await mountLinks(
    <a className="cal-join" href="https://example.com/call">
      Join
    </a>,
    { boardOverrides: { canEdit: false, toast: (msg, err) => toasts.push([msg, err]) } },
  )
  const roLink = host.querySelector('.cal-join') as HTMLAnchorElement
  await act(async () => {
    roLink.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    await flush()
  })
  expect(openUrlCalls).toBe(0)
  expect(openedWindows).toEqual([])
  expect(toasts).toEqual([['No fresh data from herdr: sending and going to sessions wait until it is back', true]])
})

test('concurrent attachment actions share one request, and the next action checks access again', async () => {
  const { resolveThreadAttachment } = await import('../../web/src/api/files.ts')
  const { translator } = await import('../../src/core/i18n/translator.ts')
  const host = await mountLinks(
    <button type="button" data-thread-file="thread-id" data-attachment="file-id">
      file
    </button>,
  )
  const chip = host.querySelector('button') as HTMLElement
  const response = Promise.withResolvers<Response>()
  const requests: string[] = []
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(`${init?.method} ${String(input)}`)
    return response.promise
  }) as typeof fetch
  const errors: string[] = []
  const resolve = () => resolveThreadAttachment(chip, translator('en'), message => errors.push(message))
  const first = resolve()
  const second = resolve()
  const route = 'POST /api/threads/thread-id/files/file-id'
  expect(requests).toEqual([route])
  response.resolve(Response.json({ path: '/fixture/after.png' }))
  expect(await Promise.all([first, second])).toEqual(['/fixture/after.png', '/fixture/after.png'])
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(`${init?.method} ${String(input)}`)
    return Response.json({ error: 'refused' }, { status: 403 })
  }) as typeof fetch
  expect(await resolve()).toBeNull()
  expect(requests).toEqual([route, route])
  expect(errors).toEqual(['refused'])
})

test('thread pictures snapshot the displayed entries in order, excluding documents and other panes', async () => {
  const calls: unknown[] = []
  globalThis.fetch = (async () => Response.json({ path: '/fixture/file' })) as unknown as typeof fetch
  const chip = (name: string) => (
    <button type="button" data-fs="file" data-thread-file="demo" data-attachment={name} data-file-name={name}>
      {name}
    </button>
  )
  const host = await mountLinks(
    <>
      <div className="wt-scroll">
        <div className="wt-files">
          {chip('one.PNG')}
          {chip('notes.txt')}
          {chip('two.jpg')}
        </div>
        <div className="wt-files">{chip('three.webp')}</div>
      </div>
      <div className="wt-scroll">
        <div className="wt-files">{chip('solo.png')}</div>
      </div>
    </>,
    { look: target => calls.push(target) },
  )
  const buttons = host.querySelectorAll('button')
  for (const i of [2, 1, 4]) {
    buttons[i]?.click()
    await flush()
  }
  buttons[0]?.remove()
  expect(calls[0]).toMatchObject({
    gallery: { index: 1, items: [{ label: 'one.PNG' }, { label: 'two.jpg' }, { label: 'three.webp' }] },
  })
  expect(calls.slice(1)).toEqual([
    { path: '/fixture/file', line: null },
    { path: '/fixture/file', line: null },
  ])
})

test('three Markdown upload headings in one reply open at Б in both the session and thread', async () => {
  const { MessageText } = await import('../../web/src/components/sheet/MessageText.tsx')
  const base = 'http://localhost/uploads/2026-12-29/'
  const urls = ['01-first.png', '02-second.PNG?key=%40mac%3As', '03-third.webp'].map(name => base + name)
  const text = [
    `### [А — Общий вид](${urls[0]})`,
    'Первый абзац.',
    '',
    `### [Б — Две детали](${urls[1]})`,
    'Второй абзац.',
    '',
    `### [В — Вид сверху](${urls[2]})`,
    'Третий абзац.',
    `[Unsafe](${base}sub%2Fother.png) [SVG](${base}drawing.svg) [Broken](${base}bad%ff.jpg)`,
    '[Private](http://localhost/api/threads/private/files/other.png)',
    '',
    `[Site](https://example.com/uploads/2026-12-29/other.png) [File](${base}notes.pdf)`,
  ].join('\n')
  const calls: unknown[] = []
  const opened: string[] = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    opened.push(JSON.parse(String(init?.body)).url)
    return Response.json({ ok: true })
  }) as typeof fetch
  const host = await mountLinks(
    <>
      <div className="msg assistant">
        <MessageText text={text} />
      </div>
      <div className="wt-scroll">
        <div className="team-msg">
          <MessageText text={text} />
        </div>
        <div className="team-msg">
          <MessageText text={`[Other](${base}other.png)`} />
        </div>
      </div>
    </>,
    { look: target => calls.push(target) },
  )
  for (const scope of ['.msg', '.wt-scroll']) {
    const middle = host.querySelectorAll<HTMLAnchorElement>(`${scope} h5 a`)[1]
    if (!middle) throw new Error('no middle heading')
    middle.click()
    const items = urls.map(uploadUrl => ({ uploadUrl, path: '' }))
    expect(calls.pop()).toMatchObject({ path: '', gallery: { index: 1, origin: 1, items } })
    expect(opened).toEqual([])
    middle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true }))
    middle.dispatchEvent(new dom.window.MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
    const site = host.querySelector<HTMLAnchorElement>(`${scope} a[href^="https://example.com"]`)
    site?.click()
    await flush()
    expect(opened.splice(0)).toEqual([middle.href, middle.href, 'https://example.com/uploads/2026-12-29/other.png'])
    expect(calls).toEqual([])
  }
})

test('upload gallery uses the author node only for unqualified pictures in this message', async () => {
  const { MessageText } = await import('../../web/src/components/sheet/MessageText.tsx')
  const url = 'http://localhost/uploads/2026-12-30/a.webp'
  const calls: unknown[] = []
  const host = await mountLinks(
    <div className="msg assistant" data-upload-key="@desk:pane-42">
      <MessageText text={`[A](${url}) [B](${url}?key=%40other%3As)`} />
    </div>,
    { look: target => calls.push(target) },
  )
  host.querySelector<HTMLAnchorElement>('a.ext')?.click()
  expect(calls[0]).toMatchObject({
    gallery: { items: [{ uploadUrl: `${url}?key=%40desk%3Apane-42` }, { uploadUrl: `${url}?key=%40other%3As` }] },
  })
})

test('a forwarded upload requires a local miss and the exact accessible thread link and author', async () => {
  const url = 'http://localhost/uploads/2026-12-30/shot.png'
  let resolveUpload: (() => Promise<string>) | undefined
  const host = await mountLinks(
    <div className="msg assistant" data-upload-hints={JSON.stringify([[url, 'demo-1#3']])}>
      <div className="md">
        <a className="ext" href={url}>
          Shot
        </a>
      </div>
    </div>,
    {
      look: target => {
        resolveUpload = (target as unknown as { gallery: { items: { resolveUpload: () => Promise<string> }[] } })
          .gallery.items[0]?.resolveUpload
      },
    },
  )
  host.querySelector<HTMLAnchorElement>('a.ext')?.click()
  if (!resolveUpload) throw new Error('missing resolver')
  for (const [status, threadStatus, link, n, key, expected] of [
    [404, 200, url, 3, '@desk:pane-42', true],
    [403, 200, url, 3, '@desk:pane-42', false],
    [200, 200, url, 3, '@desk:pane-42', false],
    [404, 403, url, 3, '@desk:pane-42', false],
    [404, 200, `${url}2`, 3, '@desk:pane-42', false],
    [404, 200, url, 4, '@desk:pane-42', false],
    [404, 200, url, 3, 'local', false],
  ] as const) {
    const requests: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input))
      if (String(input) === url) return new Response(null, { status })
      return Response.json(
        { entries: [{ n, author: { kind: 'session', key }, links: [{ url: link }] }] },
        { status: threadStatus },
      )
    }) as typeof fetch
    expect(await resolveUpload()).toBe(expected ? `${url}?key=%40desk%3Apane-42` : url)
    expect(requests).toEqual(status === 404 ? [url, '/api/threads/demo-1?full=1'] : [url])
  }
})

test('one thumbnail per distinct upload in a reply, with or without repeated image markup', async () => {
  const { MessageText } = await import('../../web/src/components/sheet/MessageText.tsx')
  const urls = ['a', 'b', 'c'].map(key => `http://localhost/uploads/2026-12-29/same.png?key=@${key}:1`)
  const calls: unknown[] = []
  for (const repeat of [true, false]) {
    const text = urls
      .map((url, i) => `### [Title ${i}](${url})${repeat ? `\n\n![Detail ${i}](${url})` : ''}`)
      .join('\n\n')
    const host = await mountLinks(
      <div className="msg assistant">
        <MessageText text={text} />
      </div>,
      { look: target => calls.push(target) },
    )
    const thumbnails = host.querySelectorAll<HTMLImageElement>('.md a img')
    expect(thumbnails.length).toBe(3)
    if (repeat) expect(thumbnails[1]?.alt).toBe('Detail 1')
    expect(host.querySelectorAll('.md a').length).toBe(3)
    expect(host.textContent).not.toContain('!')
    expect(host.textContent).toContain('Title 1')
    thumbnails[1]?.click()
    expect(calls.pop()).toMatchObject({ gallery: { index: 1, items: urls.map(uploadUrl => ({ uploadUrl })) } })
  }
})

test('a lazy thumbnail retries on the verified author only after a local 404, never on permission denial', async () => {
  const { MessageText } = await import('../../web/src/components/sheet/MessageText.tsx')
  const urls = ['missing', 'denied'].map(name => `http://localhost/uploads/2026-12-30/${name}.webp`)
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url === urls[0]) return new Response(null, { status: 404 })
    if (url === urls[1]) return new Response(null, { status: 403 })
    return Response.json({
      entries: [{ n: 3, author: { kind: 'session', key: '@desk:pane-42' }, links: urls.map(url => ({ url })) }],
    })
  }) as typeof fetch
  const host = await mountLinks(
    <div className="msg assistant" data-upload-hints={JSON.stringify(urls.map(url => [url, 'demo-1#3']))}>
      <MessageText text={urls.map((url, i) => `${i + 1}. [Image ${i}](${url})`).join('\n')} />
    </div>,
    { look: () => {} },
  )
  const images = host.querySelectorAll<HTMLImageElement>('.md img')
  expect(images.length).toBe(2)
  for (const img of images) img.dispatchEvent(new dom.window.Event('error'))
  await flush()
  expect(images[0]?.src).toBe(`${urls[0]}?key=%40desk%3Apane-42`)
  expect(images[1]?.hidden).toBe(true)
  expect(calls.filter(url => url.includes('/api/threads/'))).toEqual(['/api/threads/demo-1?full=1'])
})

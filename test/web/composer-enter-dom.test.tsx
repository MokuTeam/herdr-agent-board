// Phone vs desktop Enter behavior in every message composer (#977) on a real DOM (jsdom):
// - On a coarse-pointer touch device, Enter inserts a new line (never sends, never calls
//   preventDefault) in card chat, thread replies, and Team; the Send button sends multi-line text.
// - On desktop, Enter sends and Shift+Enter inserts a new line.
// - IME composition (isComposing or legacy keyCode 229) never sends on any device.
// - Team mention list and reason-line rules stay intact on both phone and desktop.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode, useRef, useState } from 'react'
import type { Item } from '../../src/core/types.ts'
import type { ThreadView } from '../../src/core/work-threads.ts'
import type { ComposerControls } from '../../web/src/hooks/useComposer.ts'
import type { MentionPerson } from '../../web/src/models/team.ts'
import type { board as Board } from './support/board.tsx'

let createRoot: typeof import('react-dom/client').createRoot
let Composer: typeof import('../../web/src/components/sheet/Composer.tsx').Composer
let TeamComposer: typeof import('../../web/src/components/team/TeamComposer.tsx').TeamComposer
let ThreadPane: typeof import('../../web/src/components/threads/ThreadPane.tsx').ThreadPane
let I18nProvider: typeof import('../../web/src/i18n/I18nProvider.tsx').I18nProvider
let BoardContext: typeof import('../../web/src/state/BoardProvider.tsx').BoardContext
let ThreadsContext: typeof import('../../web/src/hooks/useThreads.tsx').ThreadsContext
let sheet: typeof import('../../web/src/models/sheet.ts')
let translator: typeof import('../../src/core/i18n/translator.ts').translator
let NO_OUTBOX: typeof import('../../web/src/hooks/useComposer.ts').NO_OUTBOX
let board: typeof Board
let COARSE_POINTER_QUERY = ''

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
  'matchMedia',
] as const
const saved = new Map<string, PropertyDescriptor | undefined>()
const realFetch = globalThis.fetch

function setPointer(coarse: boolean) {
  const matchMedia = (query: string) =>
    ({
      matches: query === COARSE_POINTER_QUERY ? coarse : false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
    }) as unknown as MediaQueryList
  ;(dom.window as unknown as { matchMedia: typeof matchMedia }).matchMedia = matchMedia
  Object.defineProperty(g, 'matchMedia', { value: matchMedia, configurable: true, writable: true })
}

beforeAll(async () => {
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of [...DOM_GLOBALS, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  for (const k of DOM_GLOBALS) {
    if (k === 'matchMedia') continue
    Object.defineProperty(g, k, { value: win[k], configurable: true, writable: true })
  }
  g.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createRoot } = await import('react-dom/client'))
  ;({ Composer } = await import('../../web/src/components/sheet/Composer.tsx'))
  ;({ TeamComposer } = await import('../../web/src/components/team/TeamComposer.tsx'))
  ;({ ThreadPane } = await import('../../web/src/components/threads/ThreadPane.tsx'))
  ;({ I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx'))
  ;({ BoardContext } = await import('../../web/src/state/BoardProvider.tsx'))
  ;({ ThreadsContext } = await import('../../web/src/hooks/useThreads.tsx'))
  sheet = await import('../../web/src/models/sheet.ts')
  ;({ translator } = await import('../../src/core/i18n/translator.ts'))
  ;({ NO_OUTBOX } = await import('../../web/src/hooks/useComposer.ts'))
  ;({ board } = await import('./support/board.tsx'))
  ;({ COARSE_POINTER_QUERY } = await import('../../web/src/models/composer.ts'))
  setPointer(false)
})

afterAll(() => {
  globalThis.fetch = realFetch
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else Reflect.deleteProperty(g, k)
  }
  dom.window.close()
})

const q = (sel: string) => dom.window.document.querySelector(sel) as HTMLElement | null

async function typeInto(el: HTMLTextAreaElement | null, value: string) {
  expect(el).toBeTruthy()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(el, value)
    el?.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

async function pressKey(
  el: Element | null,
  opts: { key?: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
): Promise<boolean> {
  expect(el).toBeTruthy()
  let prevented = false
  await act(async () => {
    const ev = new dom.window.KeyboardEvent('keydown', {
      key: opts.key ?? 'Enter',
      shiftKey: opts.shiftKey ?? false,
      isComposing: opts.isComposing ?? false,
      keyCode: opts.keyCode ?? 0,
      bubbles: true,
      cancelable: true,
    })
    el?.dispatchEvent(ev)
    prevented = ev.defaultPrevented
    await new Promise(r => setTimeout(r, 15))
  })
  return prevented
}

async function click(el: Element | null) {
  expect(el).toBeTruthy()
  await act(async () => {
    el?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await new Promise(r => setTimeout(r, 15))
  })
}

async function renderDom(node: ReactNode) {
  const container = dom.window.document.getElementById('root') as HTMLElement
  container.innerHTML = ''
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <I18nProvider lang="en">
        <BoardContext.Provider value={board()}>
          <ThreadsContext.Provider value={null}>{node}</ThreadsContext.Provider>
        </BoardContext.Provider>
      </I18nProvider>,
    )
  })
  return () => act(async () => root.unmount())
}

const SESSION_KEY = '07624983-b6d4-410f-9664-28b0bc29b099'
const IDLE_ITEM = {
  key: SESSION_KEY,
  session: SESSION_KEY,
  name: 'Acme',
  agent: 'claude',
  pane: 'w1:p2',
  status: 'idle',
  column: 'idle',
  sleeping: false,
} as Item

function CardChatHarness({ sent, withFile = false }: { sent: string[]; withFile?: boolean }) {
  const [text, setText] = useState(withFile ? 'Keep this draft' : '')
  const [hasFile, setHasFile] = useState(withFile)
  const messageRef = useRef<HTMLTextAreaElement>(null)
  const composer: ComposerControls = {
    text,
    attachments: hasFile
      ? [{ id: 1, name: 'notes.txt', size: 12, image: false, url: '', status: 'done', path: 'notes.txt' }]
      : [],
    sending: false,
    messageRef,
    input: setText,
    send: () => {
      if (!text.trim()) return
      sent.push(text)
      setText('')
    },
    discard: () => {
      setText('')
      setHasFile(false)
    },
    addFiles() {},
    removeFile() {},
    outbox: NO_OUTBOX,
  }
  const t = translator('en')
  return (
    <Composer
      composer={composer}
      item={IDLE_ITEM}
      availability={sheet.sheetAvailability({ canMutate: true, canEdit: true, missing: false, turn: false }, t)}
      buttons={sheet.NO_HEAD_BUTTONS}
      changesHidden
      present
      canMutate
    />
  )
}

function TeamHarness({
  sent,
  mentions,
  initial = '',
}: {
  sent: string[]
  mentions?: readonly MentionPerson[]
  initial?: string
}) {
  const [text, setText] = useState(initial)
  return (
    <TeamComposer
      value={text}
      placeholder="Write to team"
      disabled={false}
      canSend={text.trim().length > 0}
      onChange={setText}
      onSend={() => {
        if (!text.trim()) return
        sent.push(text)
        setText('')
      }}
      {...(mentions && { mentions })}
    />
  )
}

const THREAD_VIEW: ThreadView = {
  head: {
    id: 't1',
    key: 'agent-board-1',
    lane: 'agent-board',
    title: 'Thread title',
    summary: '',
    status: 'doing',
    waitingOn: '',
    proposed: null,
    assignee: null,
    parent: null,
    scope: 'local',
    createdBy: { kind: 'owner' },
    createdAt: Date.parse('2026-11-28T10:00:00Z'),
    updatedAt: Date.parse('2026-11-28T10:00:00Z'),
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

const MENTIONS: MentionPerson[] = [
  { peer: 'A'.repeat(43), name: 'Anna Lee', word: 'AnnaLee', agents: [{ code: 'helper', about: 'Helper' }] },
  { peer: 'C'.repeat(43), name: 'Cleo', word: 'Cleo', agents: [], none: 'lane' },
]

test('dictation cancel replaces draft discard and keeps the selected text and file (#1274)', async () => {
  const marker = dom.window.document.createElement('meta')
  marker.name = 'board-local-dictation'
  dom.window.document.head.append(marker)
  const globals = ['location', 'AudioContext', 'requestAnimationFrame', 'cancelAnimationFrame', 'fetch'] as const
  const previous = globals.map(key => Object.getOwnPropertyDescriptor(g, key))
  let releasePermission: (stream: MediaStream) => void = () => {}
  const permission = new Promise<MediaStream>(resolve => {
    releasePermission = resolve
  })
  const media = { getUserMedia: () => permission }
  class Audio {
    async resume() {}
    async close() {}
    createMediaStreamSource() {
      return { connect() {} }
    }
    createAnalyser() {
      return { getFloatTimeDomainData() {} }
    }
    createScriptProcessor() {
      return { connect() {}, disconnect() {} }
    }
  }
  Object.defineProperty(dom.window.navigator, 'mediaDevices', { configurable: true, value: media })
  let probes = 0
  let nextProbe: 'allow' | 'delay' | 'deny' = 'allow'
  let delayed: ((r: Response) => void) | undefined
  const fixtures = [
    dom.window.location,
    Audio,
    () => 1,
    () => {},
    async (url: string, init?: RequestInit) => {
      if (url !== '/api/local-dictation' || init?.method === 'POST') return Response.json({})
      probes++
      if (nextProbe === 'delay')
        return new Promise<Response>(resolve => {
          delayed = resolve
        })
      if (nextProbe === 'deny') return new Response(null, { status: 403 })
      return Response.json({ token: `server-${probes}` })
    },
  ]
  globals.forEach((key, index) => {
    Object.defineProperty(g, key, {
      configurable: true,
      writable: true,
      value: fixtures[index],
    })
  })
  const sent: string[] = []
  const unmount = await renderDom(<CardChatHarness sent={sent} withFile />)
  try {
    const box = dom.window.document.querySelector<HTMLTextAreaElement>('#message')
    if (!box) throw new Error('Missing composer textarea')
    expect(q('#draft-cancel')?.hidden).toBe(false)
    await act(async () => {
      box.focus()
      box.setSelectionRange(5, 9)
    })
    await click(q('.dictation-mic'))
    expect(q('[data-state="permission"]')).toBeTruthy()
    expect(q('#draft-cancel')).toBeNull()
    await click(q('button[aria-label="Cancel dictation"]'))
    const track = Object.assign(new EventTarget(), { stop: () => {} })
    const stream = { getTracks: () => [track] } as unknown as MediaStream
    const stopped = { count: 0 }
    track.stop = () => {
      stopped.count++
    }
    await act(async () => releasePermission(stream))
    expect(stopped.count).toBe(1)
    await click(q('.dictation-mic'))
    expect(q('[data-state="recording"]')).toBeTruthy()
    expect(q('#draft-cancel')).toBeNull()
    await click(q('button[aria-label="Cancel dictation"]'))
    expect(stopped.count).toBe(2)
    // A restart changes the local capability. Each click must ask the current process (#1300).
    expect(probes).toBe(3)
    nextProbe = 'delay'
    await click(q('.dictation-mic'))
    expect(q('[data-state="permission"]')).toBeTruthy()
    await click(q('button[aria-label="Cancel dictation"]'))
    await act(async () => delayed?.(Response.json({ token: 'late' })))
    nextProbe = 'deny'
    expect(q('[data-state="idle"]')).toBeTruthy()
    await click(q('.dictation-mic'))
    expect(q('[data-state="engine"]')).toBeTruthy()
    expect(stopped.count).toBe(2)
    expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(['Keep this draft', 5, 9])
    expect(q('.attachments')?.textContent).toContain('notes.txt')
    await click(q('#draft-cancel'))
    expect(box.value).toBe('')
    expect(q('.attachments')?.textContent).not.toContain('notes.txt')
    expect(sent).toEqual([])
  } finally {
    await unmount()
    Reflect.deleteProperty(dom.window.navigator, 'mediaDevices')
    globals.forEach((key, index) => {
      const desc = previous[index]
      if (desc) Object.defineProperty(g, key, desc)
      else Reflect.deleteProperty(g, key)
    })
    marker.remove()
  }
})

describe('card chat composer Enter behavior (#977)', () => {
  test('coarse-pointer touch device: Enter inserts a newline and sends nothing; Send button sends multi-line text', async () => {
    setPointer(true)
    const sent: string[] = []
    const unmount = await renderDom(<CardChatHarness sent={sent} />)
    try {
      const box = q('#message') as HTMLTextAreaElement | null
      expect(box?.getAttribute('enterkeyhint')).toBe('enter')
      await typeInto(box, 'line one')
      expect(await pressKey(box)).toBe(false)
      expect(sent).toEqual([])
      await typeInto(box, 'line one\nline two')
      await click(q('#composer .send'))
      expect(sent).toEqual(['line one\nline two'])
    } finally {
      await unmount()
    }
  })

  test('desktop fine pointer: Enter sends; Shift+Enter and IME composition do not', async () => {
    setPointer(false)
    const sent: string[] = []
    const unmount = await renderDom(<CardChatHarness sent={sent} />)
    try {
      const box = q('#message') as HTMLTextAreaElement | null
      expect(box?.hasAttribute('enterkeyhint')).toBe(false)
      await typeInto(box, 'hello')
      expect(await pressKey(box, { shiftKey: true })).toBe(false)
      expect(await pressKey(box, { isComposing: true })).toBe(false)
      expect(await pressKey(box, { keyCode: 229 })).toBe(false)
      expect(sent).toEqual([])
      expect(await pressKey(box)).toBe(true)
      expect(sent).toEqual(['hello'])
    } finally {
      await unmount()
    }
  })
})

describe('thread reply composer Enter behavior (#977)', () => {
  test('coarse-pointer touch device: Enter inserts a newline and posts nothing; Send button posts multi-line text', async () => {
    setPointer(true)
    const posts: { url: string; body: unknown }[] = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url: String(url), body: JSON.parse(String(init.body ?? '{}')) })
      return Response.json({ ok: true })
    }) as typeof fetch

    const unmount = await renderDom(<ThreadPane view={THREAD_VIEW} onOpen={() => {}} onBack={() => {}} />)
    try {
      const box = q('.wt-foot textarea') as HTMLTextAreaElement | null
      expect(box?.getAttribute('enterkeyhint')).toBe('enter')
      await typeInto(box, 'first line')
      expect(await pressKey(box)).toBe(false)
      expect(posts).toEqual([])
      await typeInto(box, 'first line\nsecond line')
      await click(q('.wt-foot button[data-send]'))
      expect(posts).toEqual([
        {
          url: '/api/threads/agent-board-1',
          body: { op: 'post', requestId: expect.any(String), text: 'first line\nsecond line', files: [] },
        },
      ])
    } finally {
      globalThis.fetch = realFetch
      await unmount()
    }
  })

  test('desktop fine pointer: Enter posts; Shift+Enter and IME composition do not', async () => {
    setPointer(false)
    const posts: { url: string; body: unknown }[] = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push({ url: String(url), body: JSON.parse(String(init.body ?? '{}')) })
      return Response.json({ ok: true })
    }) as typeof fetch

    const unmount = await renderDom(<ThreadPane view={THREAD_VIEW} onOpen={() => {}} onBack={() => {}} />)
    try {
      const box = q('.wt-foot textarea') as HTMLTextAreaElement | null
      expect(box?.hasAttribute('enterkeyhint')).toBe(false)
      await typeInto(box, 'note')
      expect(await pressKey(box, { shiftKey: true })).toBe(false)
      expect(await pressKey(box, { isComposing: true })).toBe(false)
      expect(await pressKey(box, { keyCode: 229 })).toBe(false)
      expect(posts).toEqual([])
      expect(await pressKey(box)).toBe(true)
      expect(posts).toEqual([
        {
          url: '/api/threads/agent-board-1',
          body: { op: 'post', requestId: expect.any(String), text: 'note', files: [] },
        },
      ])
    } finally {
      globalThis.fetch = realFetch
      await unmount()
    }
  })
})

describe('Team composer Enter behavior and mention rules (#977)', () => {
  test('coarse-pointer touch device: plain Enter does not send; Send button sends; mention list and reason lines unchanged', async () => {
    setPointer(true)
    const sent: string[] = []
    const unmount = await renderDom(<TeamHarness sent={sent} mentions={MENTIONS} />)
    try {
      const box = q('.team-compose textarea') as HTMLTextAreaElement | null
      expect(box?.getAttribute('enterkeyhint')).toBe('enter')
      await typeInto(box, 'hi team')
      expect(await pressKey(box)).toBe(false)
      expect(sent).toEqual([])
      await typeInto(box, 'hi team\nline two')
      await click(q('.team-compose button[data-send]'))
      expect(sent).toEqual(['hi team\nline two'])

      // Mention list still accepts Enter to pick @AnnaLee.
      await typeInto(box, 'hi @')
      expect(q('[data-mentions="people"]')).toBeTruthy()
      expect(await pressKey(box)).toBe(true)
      expect(box?.value).toBe('hi @AnnaLee.')
      expect(sent).toEqual(['hi team\nline two'])

      // Reason line still blocks Enter without sending.
      await typeInto(box, '@Cleo.')
      expect(q('[data-none="lane"]')).toBeTruthy()
      expect(await pressKey(box)).toBe(true)
      expect(sent).toEqual(['hi team\nline two'])
    } finally {
      await unmount()
    }
  })

  test('desktop fine pointer: Enter sends; Shift+Enter and IME composition do not; mention list and reason lines unchanged', async () => {
    setPointer(false)
    const sent: string[] = []
    const unmount = await renderDom(<TeamHarness sent={sent} mentions={MENTIONS} />)
    try {
      const box = q('.team-compose textarea') as HTMLTextAreaElement | null
      expect(box?.hasAttribute('enterkeyhint')).toBe(false)
      await typeInto(box, 'desktop hi')
      expect(await pressKey(box, { shiftKey: true })).toBe(false)
      expect(await pressKey(box, { isComposing: true })).toBe(false)
      expect(await pressKey(box, { keyCode: 229 })).toBe(false)
      expect(sent).toEqual([])
      expect(await pressKey(box)).toBe(true)
      expect(sent).toEqual(['desktop hi'])

      await typeInto(box, '@')
      expect(await pressKey(box)).toBe(true)
      expect(box?.value).toBe('@AnnaLee.')

      await typeInto(box, '@Cleo.')
      expect(await pressKey(box)).toBe(true)
      expect(sent).toEqual(['desktop hi'])
    } finally {
      await unmount()
    }
  })
})

test('only a clean primary press and release on the chat background dismisses it (#883)', async () => {
  const { ChatBackground } = await import('../../web/src/components/panel/ChatBackground.tsx')
  let closes = 0
  const unmount = await renderDom(<ChatBackground close={() => closes++} />)
  const bg = q('.card-window-scrim')
  if (!bg) throw new Error('Missing chat background')
  const doc = dom.window.document
  let hit: Element = bg
  const original = Object.getOwnPropertyDescriptor(doc, 'elementFromPoint')
  Object.defineProperty(doc, 'elementFromPoint', { configurable: true, value: () => hit })
  const fire = (type: string, clientX = 0, pointerId = 1) =>
    bg.dispatchEvent(
      new dom.window.PointerEvent(type, { bubbles: true, isPrimary: true, pointerId, clientX, detail: 1 }),
    )
  const release = () => {
    fire('pointerup')
    fire('click')
  }
  try {
    release()
    for (const event of ['pointercancel', 'pointerout', 'wheel', 'dragenter', 'drop']) {
      fire('pointerdown')
      fire(event)
      release()
    }
    fire('pointerdown')
    fire('pointermove', 20)
    release()
    fire('pointerdown')
    fire('pointerup', 0, 2)
    fire('click')
    fire('pointerdown')
    hit = doc.body
    release()
    hit = bg
    for (const name of ['menu', 'ql', 'layout-menu', 'fork-pop']) {
      const layer = doc.createElement('div')
      layer.className = name
      bg.after(layer)
      fire('pointerdown')
      layer.remove()
      release()
    }
    expect(closes).toBe(0)
    fire('pointerdown')
    fire('pointerup')
    expect(closes).toBe(0)
    fire('click')
    fire('click')
    expect(closes).toBe(1)
  } finally {
    if (original) Object.defineProperty(doc, 'elementFromPoint', original)
    else Reflect.deleteProperty(doc, 'elementFromPoint')
    await unmount()
  }
})

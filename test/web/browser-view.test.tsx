// Tests for the live browser viewer models, engine, modal DOM, card menu, and CSS media rules (#1185).
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { act, createRef, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { BrowserStreamEvent, BrowserTab } from '../../src/core/browser-view.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { browserRoute } from '../../src/server/routes/browser.ts'
import { createBrowserView } from '../../src/services/browser-view.ts'
import {
  type BrowserApi,
  type BrowserInputRequest,
  type BrowserInputResult,
  type BrowserStreamHandlers,
  type BrowserTabsResult,
  browserApi,
} from '../../web/src/api/browser.ts'
import { isSessionDetail } from '../../web/src/api/client.ts'
import { BrowserLog } from '../../web/src/components/browser/BrowserLog.tsx'
import { BrowserViewWindow } from '../../web/src/components/browser/BrowserView.tsx'
import { type BrowserViewEngine, type BrowserViewRefs, browserViewEngine } from '../../web/src/hooks/useBrowserView.ts'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import {
  browserButton,
  browserControlStatus,
  eventModifiers,
  mouseButtonName,
  pointerToViewport,
  scaleFrameToViewport,
  tabLabel,
} from '../../web/src/models/browser.ts'
import { cardMenu } from '../../web/src/models/menu-model.ts'
import { modalFocusManager } from '../../web/src/models/modal-focus.ts'
import { detailStamp } from '../../web/src/models/sheet.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { useStore } from '../../web/src/state/store.ts'
import { fakeMokutabBridge } from '../support/fake-mokutab-bridge.ts'
import { board, item } from './support/board.tsx'
import { canonical } from './support/markup.ts'
import { drawSheet } from './support/sheet-scene.tsx'

const t = translator('en')

function makeTab(fields: Partial<BrowserTab> = {}): BrowserTab {
  return {
    pane: 'w1:p1',
    session: 's1',
    mcp_session_started: '2026-12-07T17:00:00.000Z',
    profile: 'work',
    tab_id: 11,
    window_id: 1,
    url: 'https://example.com/login',
    title: 'Login',
    kind: 'lease',
    since: '2026-12-07T17:01:00.000Z',
    holder: { kind: 'agent', since: '2026-12-07T17:01:00.000Z' },
    ...fields,
  }
}

describe('browser viewer models', () => {
  test('browserButton visibility, active state, and plural hint', () => {
    expect(browserButton(item({ key: 's1' }), { browserView: true }, t).show).toBe(false)
    expect(
      browserButton(item({ key: 's1', browser: { count: 1, holder: 'agent' } }), { browserView: false }, t).show,
    ).toBe(false)

    const one = browserButton(item({ key: 's1', browser: { count: 1, holder: 'agent' } }), { browserView: true }, t)
    expect(one).toEqual({
      show: true,
      active: false,
      count: 1,
      label: t('browser.open'),
      title: t('browser.hint'),
    })

    const multi = browserButton(item({ key: 's1', browser: { count: 2, holder: 'agent' } }), { browserView: true }, t)
    expect(multi.show).toBe(true)
    expect(multi.title).toBe(t('browser.hintTabs', { n: 2 }))

    const held = browserButton(item({ key: 's1', browser: { count: 1, holder: 'person' } }), { browserView: true }, t)
    expect(held.show).toBe(true)
    expect(held.active).toBe(true)
    expect(held.title).toBe(t('browser.hintHeld'))
  })

  test('scaleFrameToViewport fits aspect ratio cleanly', () => {
    expect(scaleFrameToViewport(1280, 800, 640, 400)).toEqual({ width: 640, height: 400, scale: 0.5 })
    expect(scaleFrameToViewport(1280, 800, 1000, 400)).toEqual({ width: 640, height: 400, scale: 0.5 })
    expect(scaleFrameToViewport(0, 800, 640, 400)).toEqual({ width: 0, height: 0, scale: 1 })
  })

  test('pointerToViewport maps canvas rect to integer viewport coordinates', () => {
    const rect = { left: 100, top: 50, width: 640, height: 400 }
    expect(pointerToViewport(100, 50, rect, 1280, 800)).toEqual({ x: 0, y: 0 })
    expect(pointerToViewport(740, 450, rect, 1280, 800)).toEqual({ x: 1279, y: 799 })
    expect(pointerToViewport(420, 250, rect, 1280, 800)).toEqual({ x: 640, y: 400 })
    expect(pointerToViewport(99, 250, rect, 1280, 800)).toBeNull()
    expect(pointerToViewport(420, 451, rect, 1280, 800)).toBeNull()
    expect(pointerToViewport(420, 250, { left: 0, top: 0, width: 0, height: 400 }, 1280, 800)).toBeNull()
    expect(pointerToViewport(420, 250, rect, 1280, 800, { pageScale: 2, offsetTop: 100 })).toEqual({ x: 320, y: 150 })
    expect(pointerToViewport(50, 10, rect, 1280, 800, { clamp: true })).toEqual({ x: 0, y: 0 })
    expect(pointerToViewport(800, 600, rect, 1280, 800, { clamp: true })).toEqual({ x: 1279, y: 799 })
  })

  test('eventModifiers, mouseButtonName, tabLabel, and browserControlStatus', () => {
    expect(eventModifiers({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: true })).toBe(1 | 2 | 8)
    expect(mouseButtonName(0)).toBe('left')
    expect(mouseButtonName(1)).toBe('middle')
    expect(mouseButtonName(2)).toBe('right')
    expect(mouseButtonName(3)).toBeNull()

    const tab = makeTab({ profile: 'work', title: 'Login', url: 'https://example.com' })
    expect(tabLabel(tab, false)).toBe('Login')
    expect(tabLabel(tab, true)).toBe('work: Login')
    expect(tabLabel({ profile: 'work', title: '  ', url: 'https://example.com' }, false)).toBe('https://example.com')

    expect(browserControlStatus('agent', 'live', '', {}, t)).toMatchObject({
      badge: t('browser.agentHasInput'),
      badgeHeld: false,
      foot: t('browser.viewing'),
      overlay: '',
    })
    expect(browserControlStatus('person', 'live', '', {}, t)).toMatchObject({
      badge: t('browser.youHaveInput'),
      badgeHeld: true,
      foot: t('browser.holding'),
    })
    expect(browserControlStatus('agent', 'error', 'boom', {}, t)).toMatchObject({
      overlay: 'boom',
      canRetry: true,
    })
  })

  test('cardMenu includes browser item only when session has browser tabs', () => {
    const baseCtx = { t, canMutate: true, canEdit: true, column: 'idle', category: 'other', browserView: true }
    const without = cardMenu({ status: 'idle', session: 's1', pane: 'p1', cwd: '/w' }, baseCtx)
    expect(without.some(e => !e.separator && e.id === 'browser')).toBe(false)

    const withTab = cardMenu(
      { status: 'idle', session: 's1', pane: 'p1', cwd: '/w', browser: { count: 1, holder: 'agent' } },
      baseCtx,
    )
    expect(withTab.some(e => !e.separator && e.id === 'browser')).toBe(true)

    const turnedOff = cardMenu(
      { status: 'idle', session: 's1', pane: 'p1', cwd: '/w', browser: { count: 1, holder: 'agent' } },
      { ...baseCtx, browserView: false },
    )
    expect(turnedOff.some(e => !e.separator && e.id === 'browser')).toBe(false)
  })
})

describe('browserViewEngine + BrowserViewWindow', () => {
  let dom: JSDOM
  const saved: Record<string, unknown> = {}
  const GLOBALS = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLCanvasElement',
    'HTMLTextAreaElement',
    'Element',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'WheelEvent',
    'ClipboardEvent',
    'CompositionEvent',
    'InputEvent',
    'addEventListener',
    'removeEventListener',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'matchMedia',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const

  beforeAll(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1/' })
    for (const k of GLOBALS) saved[k] = (globalThis as Record<string, unknown>)[k]
    const w = dom.window as unknown as Record<string, unknown>
    for (const k of GLOBALS) {
      if (k in w) (globalThis as Record<string, unknown>)[k] = w[k]
    }
    ;(globalThis as Record<string, unknown>).addEventListener = dom.window.addEventListener.bind(dom.window)
    ;(globalThis as Record<string, unknown>).removeEventListener = dom.window.removeEventListener.bind(dom.window)
    ;(globalThis as Record<string, unknown>).matchMedia = () => ({ matches: false })
    ;(globalThis as Record<string, unknown>).requestAnimationFrame = () => 0
    ;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}
    ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterAll(() => {
    stopAllSprings()
    for (const k of GLOBALS) {
      if (saved[k] === undefined) delete (globalThis as Record<string, unknown>)[k]
      else (globalThis as Record<string, unknown>)[k] = saved[k]
    }
    dom.window.close()
  })

  afterEach(() => {
    stopAllSprings()
    dom.window.document.body.innerHTML = ''
  })

  function fakeRig(
    tabs: BrowserTab[],
    opts: {
      canMutate?: boolean
      nextInputReply?: BrowserInputResult
      hiddenReleaseMs?: number
      onSend?: (key: string, body: BrowserInputRequest) => Promise<BrowserInputResult> | undefined
    } = {},
  ) {
    const tabTokens: string[] = []
    const streams: {
      params: { profile: string; tab_id: number }
      token: string
      h: BrowserStreamHandlers
      closed: boolean
    }[] = []
    const inputs: { key: string; body: BrowserInputRequest; order?: string; keepalive?: boolean }[] = []
    const toasts: { text: string; error?: boolean }[] = []
    const framesDrawn: { width: number; height: number; dataUrl: string }[] = []
    let currentReply: BrowserInputResult | undefined = opts.nextInputReply

    const api: BrowserApi = {
      async fetchTabs(_key, token): Promise<BrowserTabsResult> {
        tabTokens.push(token)
        return { ok: true, status: 200, tabs, supported: true }
      },
      openStream(_key, params, token, h) {
        const rec = { params, token, h, closed: false }
        streams.push(rec)
        queueMicrotask(() => {
          if (!rec.closed) h.onOpen()
        })
        return {
          close() {
            rec.closed = true
          },
        }
      },
      async sendInput(key, body, sendOpts) {
        inputs.push({
          key,
          body,
          ...(sendOpts?.order && { order: sendOpts.order }),
          ...(sendOpts?.keepalive && { keepalive: true }),
        })
        if (opts.onSend) {
          const custom = opts.onSend(key, body)
          if (custom) return custom
        }
        if (currentReply) {
          const r = currentReply
          currentReply = undefined
          return r
        }
        if (body.type === 'take') return { ok: true, status: 200, holder: 'person' }
        if (body.type === 'release') return { ok: true, status: 200, holder: 'agent' }
        return { ok: true, status: 200 }
      },
    }

    const refs: BrowserViewRefs = {
      layer: createRef(),
      win: createRef(),
      scrim: createRef(),
      stage: createRef(),
      canvas: createRef(),
      input: createRef(),
    }

    const sessionItem = item({
      key: 's1',
      name: 'Auth Flow',
      browser: { count: tabs.length, holder: 'agent' },
    })

    const focusFn = modalFocusManager(dom.window.document as unknown as Parameters<typeof modalFocusManager>[0])
    let scope: ReturnType<typeof focusFn> | null = null

    const engine = browserViewEngine({
      refs,
      focus: () => {
        if (!scope && refs.layer.current && refs.win.current) {
          scope = focusFn(
            refs.layer.current as unknown as Parameters<typeof focusFn>[0],
            refs.win.current as unknown as Parameters<typeof focusFn>[1],
          )
        }
        return scope ?? { open() {}, close() {}, isTop: () => false }
      },
      api,
      t: () => t,
      toast: (text, error) => toasts.push(error === undefined ? { text } : { text, error }),
      canMutate: () => opts.canMutate ?? true,
      item: k => (k === 's1' ? sessionItem : undefined),
      token: () => 'fs-tok-secret',
      coarse: () => false,
      browserViewOn: () => true,
      renderFrame: (_canvas, dataUrl, fitW, fitH) => {
        framesDrawn.push({ width: fitW, height: fitH, dataUrl })
      },
      ...(opts.hiddenReleaseMs !== undefined && { hiddenReleaseMs: opts.hiddenReleaseMs }),
    })

    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const root: Root = createRoot(host)

    function Harness({ eng }: { eng: BrowserViewEngine }) {
      const view = useStore(eng.view)
      useEffect(() => eng.mount(), [eng])
      return <BrowserViewWindow engine={eng} view={view} />
    }

    const render = async () => {
      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={board()}>
              <Harness eng={engine} />
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
    }

    const emit = async (ev: BrowserStreamEvent, streamIdx = streams.length - 1) => {
      await act(async () => {
        streams[streamIdx]?.h.onEvent(ev)
      })
    }

    const dispose = async () => {
      await act(async () => {
        engine.stop()
        root.unmount()
      })
      host.remove()
    }

    return {
      engine,
      tabTokens,
      streams,
      inputs,
      toasts,
      framesDrawn,
      setNextReply(r: BrowserInputResult | undefined) {
        currentReply = r
      },
      render,
      emit,
      dispose,
    }
  }

  test('streams frames & meta, ignores input until Take over, captures mouse/wheel/keys/text, releases on Hand back and close', async () => {
    const rig = fakeRig([makeTab({ tab_id: 11, title: 'SSO Login', url: 'https://sso.example/' })])
    await rig.render()

    try {
      await act(async () => {
        rig.engine.open('s1')
        await new Promise(r => setTimeout(r, 10))
      })

      expect(rig.tabTokens).toEqual(['fs-tok-secret'])
      expect(rig.streams.length).toBe(1)
      expect(rig.streams[0]?.token).toBe('fs-tok-secret')
      expect(rig.streams[0]?.params).toMatchObject({ profile: 'work', tab_id: 11 })

      // Single tab hides the multi-tab picker.
      expect(dom.window.document.querySelector('.bv-tabs')).toBeNull()

      await rig.emit({ type: 'frame', data: 'abc', width: 1280, height: 800, device_scale: 1, ts: 1 })
      expect(rig.framesDrawn.length).toBe(1)

      await rig.emit({ type: 'meta', url: 'https://sso.example/2fa', title: '2FA Step' })
      expect(dom.window.document.querySelector('.bv-foot-url')?.textContent).toBe('https://sso.example/2fa')

      const canvas = rig.engine.refs.canvas.current as HTMLCanvasElement
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} }) as DOMRect

      // Input MUST be ignored while agent holds input; contextmenu is left to the browser.
      const unheldMenu = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 320, clientY: 200, button: 0 })
        rig.engine.onWheel({ clientX: 320, clientY: 200, deltaX: 0, deltaY: 120 })
        canvas.dispatchEvent(unheldMenu)
      })
      expect(unheldMenu.defaultPrevented).toBe(false)
      expect(rig.inputs).toEqual([])

      // Click Take over -> unmistakable "You have input" badge and held stage.
      const takeBtn = dom.window.document.querySelector<HTMLButtonElement>('.bv-take')
      expect(takeBtn).not.toBeNull()
      await act(async () => {
        takeBtn?.click()
        await new Promise(r => setTimeout(r, 5))
      })

      expect(rig.inputs.map(i => i.body.type)).toEqual(['take'])
      expect(dom.window.document.querySelector('.bv-badge')?.textContent).toContain('You have input')
      expect(dom.window.document.querySelector('.bv-layer')?.getAttribute('data-held')).toBe('true')
      expect(dom.window.document.querySelector('.bv-release')).not.toBeNull()

      // Now mouse, wheel, special key, typed input, and paste all forward.
      const inputEl = rig.engine.refs.input.current as HTMLTextAreaElement
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 320, clientY: 200, button: 0, shiftKey: true })
        rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 0, shiftKey: true })
        rig.engine.onWheel({ clientX: 320, clientY: 200, deltaX: 0, deltaY: 120 })
        inputEl.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }))
        inputEl.dispatchEvent(new dom.window.KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }))
        inputEl.dispatchEvent(new dom.window.InputEvent('input', { data: '7', bubbles: true }))
        const dt = { getData: (mime: string) => (mime === 'text/plain' ? '482910' : '') }
        const pasteEv = Object.assign(new dom.window.Event('paste', { bubbles: true, cancelable: true }), {
          clipboardData: dt,
        })
        inputEl.dispatchEvent(pasteEv)
        await new Promise(r => setTimeout(r, 15))
      })

      expect(rig.inputs.map(i => i.body.type)).toEqual([
        'take',
        'mouse',
        'mouse',
        'wheel',
        'key',
        'key',
        'text',
        'text',
      ])
      expect(rig.inputs[1]?.body).toMatchObject({ type: 'mouse', event: 'down', x: 640, y: 400, modifiers: 8 })
      expect(rig.inputs[4]?.body).toMatchObject({ type: 'key', event: 'down', key: 'Enter', code: 'Enter', text: '\r' })
      expect(rig.inputs[5]?.body).toMatchObject({ type: 'key', event: 'up', key: 'Enter', code: 'Enter' })
      expect(rig.inputs[5]?.body).not.toHaveProperty('text')
      expect(rig.inputs[6]?.body).toEqual({ session: 's1', profile: 'work', tab_id: 11, type: 'text', text: '7' })
      expect(rig.inputs[7]?.body).toEqual({ session: 's1', profile: 'work', tab_id: 11, type: 'text', text: '482910' })
      expect(rig.inputs.slice(0, 8).map(i => Number(i.order?.split(':')[1]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8])

      // Paste shortcuts & AltGr must NOT preventDefault so the browser fires paste/input;
      // other Ctrl shortcuts (e.g. Ctrl+A) and canvas contextmenu ARE intercepted while held.
      const beforeShortcutCount = rig.inputs.length
      const passThroughEvents = [
        new dom.window.KeyboardEvent('keydown', {
          key: 'v',
          code: 'KeyV',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
        new dom.window.KeyboardEvent('keydown', {
          key: 'v',
          code: 'KeyV',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
        new dom.window.KeyboardEvent('keydown', {
          key: 'V',
          code: 'KeyV',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
        new dom.window.KeyboardEvent('keydown', {
          key: 'Insert',
          code: 'Insert',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
        Object.assign(
          new dom.window.KeyboardEvent('keydown', { key: '@', code: 'KeyQ', bubbles: true, cancelable: true }),
          { getModifierState: (mod: string) => mod === 'AltGraph' },
        ),
        new dom.window.KeyboardEvent('keydown', {
          key: '@',
          code: 'Digit2',
          ctrlKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ]
      const ctrlA = new dom.window.KeyboardEvent('keydown', {
        key: 'a',
        code: 'KeyA',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      const heldMenu = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      await act(async () => {
        for (const ev of passThroughEvents) inputEl.dispatchEvent(ev)
        inputEl.dispatchEvent(ctrlA)
        canvas.dispatchEvent(heldMenu)
        await new Promise(r => setTimeout(r, 10))
      })
      for (const ev of passThroughEvents) expect(ev.defaultPrevented).toBe(false)
      expect(ctrlA.defaultPrevented).toBe(true)
      expect(heldMenu.defaultPrevented).toBe(true)
      expect(rig.inputs.slice(beforeShortcutCount).map(i => i.body)).toEqual([
        {
          session: 's1',
          profile: 'work',
          tab_id: 11,
          type: 'key',
          event: 'down',
          key: 'a',
          code: 'KeyA',
          key_code: 0,
          modifiers: 2,
        },
      ])

      // Ctrl+] hands back control.
      await act(async () => {
        inputEl.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: ']', code: 'BracketRight', ctrlKey: true, bubbles: true }),
        )
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.inputs.at(-1)?.body.type).toBe('release')
      expect(dom.window.document.querySelector('.bv-layer')?.getAttribute('data-held')).toBe('false')

      // Pointer events are ignored again once handed back.
      const countBefore = rig.inputs.length
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 100, clientY: 100, button: 0 })
      })
      expect(rig.inputs.length).toBe(countBefore)

      // Take over again then close viewer: closing releases the tab and closes stream.
      await act(async () => {
        await rig.engine.takeOver()
        rig.engine.close()
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.inputs.map(i => i.body.type).slice(-2)).toEqual(['take', 'release'])
      expect(rig.streams[0]?.closed).toBe(true)
    } finally {
      await rig.dispose()
    }
  })

  test('multi-tab picker switches tabs cleanly and held_by_other_viewer toasts without claiming control', async () => {
    const rig = fakeRig([
      makeTab({ profile: 'work', tab_id: 11, title: 'Tab One' }),
      makeTab({ profile: 'personal', tab_id: 22, title: 'Tab Two' }),
    ])
    await rig.render()

    try {
      await act(async () => {
        rig.engine.open('s1')
        await new Promise(r => setTimeout(r, 10))
      })

      await rig.emit({ type: 'frame', data: 'x', width: 1000, height: 700, device_scale: 1, ts: 1 })

      const select = dom.window.document.querySelector<HTMLSelectElement>('.bv-tabs')
      expect(select).not.toBeNull()
      expect(select?.options.length).toBe(2)
      expect(select?.options[0]?.textContent).toBe('work: Tab One')
      expect(select?.options[1]?.textContent).toBe('personal: Tab Two')

      // Conflicting take over leaves holder as agent and notifies the user.
      rig.setNextReply({ ok: false, status: 409, code: 'held_by_other_viewer', error: 'held by other viewer' })
      await act(async () => {
        await rig.engine.takeOver()
      })
      expect(rig.engine.view.get().holder).toBe('agent')
      expect(rig.toasts.at(-1)?.error).toBe(true)

      // Take over cleanly on Tab One, then switch to Tab Two: must release Tab One and open stream on Tab Two.
      await act(async () => {
        await rig.engine.takeOver()
      })
      expect(rig.engine.view.get().holder).toBe('person')

      await act(async () => {
        rig.engine.selectTab('personal', 22)
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.inputs.at(-1)?.body).toEqual({ session: 's1', profile: 'work', tab_id: 11, type: 'release' })
      expect(rig.streams.length).toBe(2)
      expect(rig.streams[0]?.closed).toBe(true)
      expect(rig.streams[1]?.params).toMatchObject({ profile: 'personal', tab_id: 22 })
    } finally {
      await rig.dispose()
    }
  })

  test('browser.css honours reduced motion, reduced transparency, and increased contrast', () => {
    const css = readFileSync(join(import.meta.dir, '..', '..', 'web', 'styles', 'browser.css'), 'utf8')
    expect(css).toContain('prefers-reduced-motion: reduce')
    expect(css).toContain('prefers-reduced-transparency: reduce')
    expect(css).toContain('prefers-contrast: more')
  })

  test('real browserApi wires /tabs?t=, x-browser-order, orderClient reset after refusal, and profile_gone', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [makeTab()] })
    const recorded: unknown[] = []
    const orders: string[] = []
    const cfg = { browserView: { url: bridge.url, dataDir: bridge.dataDir } }
    const cardItem = {
      key: 's1',
      session: 's1',
      pane: 'w1:p1',
      workspace: null,
      cwd: '/tmp',
      status: 'idle' as const,
      name: 's1',
      autoName: 's1',
      category: 'other',
      categorySet: true,
      column: 'idle' as const,
      attention: '' as const,
      sleeping: false,
    }
    const service = createBrowserView({
      cfg: cfg as never,
      items: () => [cardItem],
      viewers: () => 1,
      onChange: () => {},
      pollMs: 50,
      recordCard: (_key, entry) => recorded.push(entry),
    })
    service.syncPolling()

    const route = browserRoute({
      cfg: cfg as never,
      browserView: service,
      find: key => (key === 's1' ? cardItem : undefined),
    })

    const origFetch = globalThis.fetch
    let token = 'ok-token'
    const sseAborts: AbortController[] = []

    const handleRoute = async (urlStr: string, init?: RequestInit) => {
      const url = new URL(urlStr, 'http://127.0.0.1')
      const hdrs = new Headers(init?.headers)
      const order = hdrs.get('x-browser-order')
      if (order) orders.push(order)
      const req = new Request(url, init)
      const res = await route.handle(req, {
        url,
        rawPath: url.pathname,
        refuse: (kind: string) => {
          if (kind === 'fs-token' && url.searchParams.get('t') !== 'ok-token') {
            return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
          }
          if (kind === 'board-header' && hdrs.get('x-board') !== '1') {
            return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })
          }
          return null
        },
        rawBody: async () => (init?.body ? JSON.parse(String(init.body)) : {}),
        peer: () => '127.0.0.1',
      } as never)
      return res ?? new Response('not found', { status: 404 })
    }

    const origEventSource = globalThis.EventSource
    const openEs: { onmessage?: (e: { data: string }) => void }[] = []
    let streamReady = false

    class FakeEventSource {
      onopen?: () => void
      onmessage?: (e: { data: string }) => void
      onerror?: () => void
      private ac = new AbortController()
      constructor(url: string) {
        openEs.push(this)
        sseAborts.push(this.ac)
        void handleRoute(url, { method: 'GET', signal: this.ac.signal }).then(async res => {
          if (!res.ok || !res.body) {
            this.onerror?.()
            return
          }
          this.onopen?.()
          const reader = res.body.getReader()
          const dec = new TextDecoder()
          let buf = ''
          try {
            while (!this.ac.signal.aborted) {
              const { value, done } = await reader.read()
              if (done) break
              buf += dec.decode(value, { stream: true })
              const frames = buf.split('\n\n')
              buf = frames.pop() ?? ''
              for (const frame of frames) {
                const data = frame
                  .split('\n')
                  .filter(line => line.startsWith('data: '))
                  .map(line => line.slice(6))
                  .join('\n')
                if (data) {
                  if (data.includes('"type":"meta"')) streamReady = true
                  this.onmessage?.({ data })
                }
              }
            }
          } catch {}
        })
      }
      close() {
        this.ac.abort()
      }
    }

    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (urlStr.startsWith('/api/browser/') || urlStr.startsWith('http://127.0.0.1/api/browser/')) {
        return handleRoute(urlStr, init)
      }
      return origFetch(input, init)
    }) as typeof fetch

    try {
      const realApi = browserApi(() => t)
      expect((await realApi.fetchTabs('s1', 'wrong')).ok).toBe(false)
      const tabsRes = await realApi.fetchTabs('s1', token)
      expect(tabsRes.ok).toBe(true)
      if (tabsRes.ok) expect(tabsRes.tabs).toHaveLength(1)

      const boardCard = item({
        key: 's1',
        name: 'Auth Flow',
        browser: { count: 1, holder: 'agent' },
      })
      const engine = browserViewEngine({
        refs: {
          layer: createRef(),
          win: createRef(),
          scrim: createRef(),
          stage: createRef(),
          canvas: createRef(),
          input: createRef(),
        },
        focus: () => ({ open() {}, close() {}, isTop: () => false }),
        api: realApi,
        t: () => t,
        toast: () => {},
        canMutate: () => true,
        item: key => (key === 's1' ? boardCard : undefined),
        token: () => token,
        coarse: () => false,
        browserViewOn: () => true,
        renderFrame: () => {},
      })

      bridge.setHeldByOtherViewer('work', 11, true)
      engine.open('s1')
      for (let i = 0; i < 60 && !streamReady; i++) await Bun.sleep(10)
      expect(streamReady).toBe(true)

      // First takeOver fails (held_by_other_viewer), poisoning the first orderClient on the server.
      await engine.takeOver()
      expect(engine.view.get().holder).toBe('agent')

      // Releasing the conflict and retrying takeOver must reset orderClient so the retry succeeds.
      bridge.setHeldByOtherViewer('work', 11, false)
      await engine.takeOver()
      expect(engine.view.get().holder).toBe('person')
      expect(orders).toHaveLength(2)
      const [c1, s1] = orders[0]?.split(':') ?? []
      const [c2, s2] = orders[1]?.split(':') ?? []
      expect(s1).toBe('1')
      expect(s2).toBe('1')
      expect(c2).not.toBe(c1)
      expect(recorded).toContainEqual(expect.objectContaining({ op: 'take', profile: 'work', tabId: 11, by: 'owner' }))

      // profile_gone stops the stream cleanly and switches to closed.
      openEs.at(-1)?.onmessage?.({
        data: JSON.stringify({ type: 'error', code: 'profile_gone', message: 'Profile disappeared' }),
      })
      expect(engine.view.get().connState).toBe('closed')
      expect(engine.view.get().error).toBe('Profile disappeared')
      engine.stop()

      // Spaces in profile name encode as %20 in openStream query URLs.
      const capturedUrls: string[] = []
      const OrigEs = globalThis.EventSource
      globalThis.EventSource = class {
        close() {}
        constructor(u: string) {
          capturedUrls.push(u)
        }
      } as unknown as typeof EventSource
      try {
        const handle = realApi.openStream('s1', { profile: 'Profile 1', tab_id: 22 }, 'tok', {
          onOpen() {},
          onEvent() {},
          onEnd() {},
        })
        handle.close()
      } finally {
        globalThis.EventSource = OrigEs
      }
      expect(capturedUrls[0]).toBe('/api/browser/s1/stream?profile=Profile%201&tab_id=22&t=tok')

      token = ''
    } finally {
      for (const ac of sseAborts) ac.abort()
      globalThis.EventSource = origEventSource
      globalThis.fetch = origFetch
      service.stopAll()
      await bridge.close()
    }
  }, 15_000)

  test('a view that did not get to the other computer says why (#1605)', async () => {
    const origFetch = globalThis.fetch
    const api = browserApi(() => t)
    const answers = (status: number, body: object): void => {
      globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch
    }
    try {
      for (const [status, body, words] of [
        [404, { error: 'master-relay-path' }, 'The shared board is too old to do this'],
        [503, { error: 'node-master-offline' }, 'shared board'],
        [503, { error: 'node-offline', device: 'server-2' }, 'server-2 is not reachable'],
      ] as const) {
        answers(status, body)
        const tabs = await api.fetchTabs('@server-2:s1', 'tok')
        expect(tabs).toMatchObject({ ok: false, status, far: true, error: expect.stringContaining(words) })
        const sent = await api.sendInput('@server-2:s1', { session: 's1', profile: 'work', tab_id: 1, type: 'take' })
        expect(sent).toMatchObject({ ok: false, status, error: expect.stringContaining(words) })
      }
      // The shared board had it too late: nothing was done, as when the computer of the tab says so.
      answers(504, { error: 'master-relay-timeout' })
      expect((await api.fetchTabs('@server-2:s1', 'tok')).error).toContain('No answer in time')
      const move = { session: 's1', profile: 'work', tab_id: 1, type: 'text', text: 'x' } as const
      const late = { ok: false, code: 'late', error: t('term.err.held') }
      expect(await api.sendInput('@server-2:s1', move)).toEqual({ ...late, status: 504 })
      answers(409, late)
      expect(await api.sendInput('@server-2:s1', move)).toEqual({ ...late, status: 409 })
      // What came of this one nobody knows.
      answers(504, { error: 'master-relay-unknown' })
      expect((await api.sendInput('@server-2:s1', move)).code).toBeUndefined()
      // The board's own words stay as they came, a session that is gone too.
      answers(404, { error: 'The session is no longer on the board' })
      expect(await api.fetchTabs('s1', 'tok')).toEqual({
        ok: false,
        status: 404,
        tabs: [],
        supported: false,
        error: 'The session is no longer on the board',
      })
      answers(409, { ok: false, code: 'not_held', error: 'Take over control before sending input' })
      expect(await api.sendInput('s1', { session: 's1', profile: 'work', tab_id: 1, type: 'text', text: 'x' })).toEqual(
        { ok: false, status: 409, code: 'not_held', error: 'Take over control before sending input' },
      )
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test('BrowserLog renders newest-first entries in sheet, and detailStamp tracks holder', async () => {
    const baseItem = item({ key: 's1', name: 'One' })
    const noBrowser = detailStamp(baseItem)
    expect(detailStamp({ ...baseItem, browser: { count: 1, holder: 'agent' } })).not.toBe(noBrowser)
    expect(detailStamp({ ...baseItem, browser: { count: 1, holder: 'person' } })).not.toBe(
      detailStamp({ ...baseItem, browser: { count: 1, holder: 'agent' } }),
    )

    expect(
      isSessionDetail({
        item: baseItem,
        conversation: [],
        queued: [],
        screen: '',
        dialog: null,
        checkout: false,
        browserLog: [{ op: 'take', profile: 'Profile 1', tabId: 11, at: 1_000_000, by: 'owner' }],
      }),
    ).toBe(true)
    expect(
      isSessionDetail({
        item: baseItem,
        conversation: [],
        queued: [],
        screen: '',
        dialog: null,
        checkout: false,
        browserLog: [{ op: 'bogus', profile: 'work', tabId: 11, at: 1, by: 'owner' }],
      }),
    ).toBe(false)

    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const root: Root = createRoot(host as unknown as Element)
    const ctx = board({ now: 1_005_000 })

    try {
      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={ctx}>
              <BrowserLog entries={[]} />
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
      expect(host.innerHTML).toBe('')

      await act(async () => {
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={ctx}>
              <BrowserLog
                entries={[
                  { op: 'take', profile: 'Profile 1', tabId: 11, at: 1_000_000, by: 'owner' },
                  { op: 'release', profile: 'Profile 1', tabId: 11, at: 1_004_000, by: 'owner', reason: 'close' },
                ]}
              />
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
      const summary = host.querySelector('.browser-log summary')
      expect(summary?.textContent).toContain('Browser control 2')
      const rows = [...host.querySelectorAll('.browser-log-row')]
      expect(rows).toHaveLength(2)
      expect(rows[0]?.textContent).toContain('Handed back (closed)')
      expect(rows[0]?.textContent).toContain('Profile 1 · tab 11')
      expect(rows[1]?.textContent).toContain('Took over')
    } finally {
      await act(async () => {
        root.unmount()
      })
    }
  })

  test('SheetView renders BrowserLog only when detail.data.browserLog has entries', () => {
    const empty = drawSheet({
      items: [item({ key: 's1', name: 'One' })],
      open: 's1',
      detail: {
        key: 's1',
        status: 'ready',
        error: '',
        at: 1_005_000,
        data: {
          item: item({ key: 's1', name: 'One' }),
          conversation: [],
          queued: [],
          screen: '',
          dialog: null,
          checkout: false,
        },
      },
    })
    expect(canonical(empty.reactBody)).not.toContain('browser-log')

    const withLog = drawSheet({
      items: [item({ key: 's1', name: 'One' })],
      open: 's1',
      detail: {
        key: 's1',
        status: 'ready',
        error: '',
        at: 1_005_000,
        data: {
          item: item({ key: 's1', name: 'One' }),
          conversation: [],
          queued: [],
          screen: '',
          dialog: null,
          checkout: false,
          browserLog: [
            { op: 'take', profile: 'Profile 1', tabId: 11, at: 1_000_000, by: 'owner' },
            { op: 'release', profile: 'Profile 1', tabId: 11, at: 1_004_000, by: 'owner', reason: 'close' },
          ],
        },
      },
    })
    const html = canonical(withLog.reactBody)
    expect(html).toContain('class="browser-log"')
    expect(html).toContain('Browser control')
    expect(html).toContain('Handed back (closed)')
    expect(html).toContain('Took over')
  })

  test('engine A-D: never seeds person holder from /tabs, resets on 409 or drop, unclamped/cancel button release, handBack fallback, click count', async () => {
    const rig = fakeRig([makeTab({ tab_id: 11, holder: { kind: 'person', since: '2026-12-07T17:01:00.000Z' } })])
    await rig.render()

    try {
      await act(async () => {
        rig.engine.open('s1')
        await new Promise(r => setTimeout(r, 15))
      })
      // A1: /tabs holder "person" must NOT seed person holder locally.
      expect(rig.engine.view.get().holder).toBe('agent')

      await rig.emit({ type: 'frame', data: 'f1', width: 1280, height: 800, device_scale: 1, ts: 1 })
      const canvas = rig.engine.refs.canvas.current as HTMLCanvasElement
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} }) as DOMRect

      await act(async () => {
        await rig.engine.takeOver()
      })
      expect(rig.engine.view.get().holder).toBe('person')

      // A2: plain not_held 409 resets stale holder to agent WITHOUT closing the stream.
      rig.setNextReply({ ok: false, status: 409, code: 'not_held', error: 'Take over control before sending input' })
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 100, clientY: 100, button: 0 })
        await new Promise(r => setTimeout(r, 15))
      })
      expect(rig.engine.view.get().holder).toBe('agent')
      expect(rig.toasts.at(-1)?.error).toBe(true)
      expect(rig.streams).toHaveLength(1)
      expect(rig.streams[0]?.closed).toBe(false)

      // A2b: other 409 (e.g. stale data / out-of-order / changed session) resets holder AND reconnects stream so server releases.
      await act(async () => {
        await rig.engine.takeOver()
      })
      rig.setNextReply({ ok: false, status: 409, error: 'Browser input arrived out of order' })
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 100, clientY: 100, button: 0 })
        await new Promise(r => setTimeout(r, 15))
      })
      expect(rig.engine.view.get().holder).toBe('agent')
      expect(rig.streams).toHaveLength(2)
      expect(rig.streams[0]?.closed).toBe(true)

      // A3: SSE auto-reconnect drop resets holder back to agent.
      await act(async () => {
        await rig.engine.takeOver()
      })
      expect(rig.engine.view.get().holder).toBe('person')
      await act(async () => {
        rig.streams[1]?.h.onDrop?.()
      })
      expect(rig.engine.view.get().holder).toBe('agent')

      // B & D: setPointerCapture, self-counted double-click when detail=0, up outside canvas, and pointercancel.
      await act(async () => {
        await rig.engine.takeOver()
      })
      const captured: number[] = []
      const released: number[] = []
      const target = {
        setPointerCapture(id: number) {
          captured.push(id)
        },
        releasePointerCapture(id: number) {
          released.push(id)
        },
      }
      const startInputs = rig.inputs.length
      await act(async () => {
        rig.engine.onPointerDown({
          clientX: 320,
          clientY: 200,
          button: 0,
          detail: 0,
          pointerId: 7,
          currentTarget: target,
        })
        rig.engine.onPointerUp({
          clientX: -40,
          clientY: -20,
          button: 0,
          detail: 0,
          pointerId: 7,
          currentTarget: target,
        })
        rig.engine.onPointerDown({
          clientX: 321,
          clientY: 201,
          button: 0,
          detail: 0,
          pointerId: 8,
          currentTarget: target,
        })
        rig.engine.onPointerCancel({ pointerId: 8 })
        await new Promise(r => setTimeout(r, 15))
      })
      expect(captured).toEqual([7, 8])
      expect(released).toEqual([7])
      const mouseBodies = rig.inputs.slice(startInputs).map(i => i.body)
      expect(mouseBodies[0]).toMatchObject({ type: 'mouse', event: 'down', click_count: 1 })
      expect(mouseBodies[1]).toMatchObject({ type: 'mouse', event: 'up', x: 0, y: 0, click_count: 1 })
      expect(mouseBodies[2]).toMatchObject({ type: 'mouse', event: 'down', click_count: 2 })
      expect(mouseBodies[3]).toMatchObject({ type: 'mouse', event: 'up', click_count: 2 })

      // B: button held on Hand back flushes button-up before release.
      await act(async () => {
        rig.engine.onPointerDown({ clientX: 200, clientY: 150, button: 2, pointerId: 9 })
        await rig.engine.handBack()
        await new Promise(r => setTimeout(r, 15))
      })
      expect(rig.inputs.slice(-2).map(i => i.body)).toMatchObject([
        { type: 'mouse', event: 'up', button: 'right' },
        { type: 'release' },
      ])
      expect(rig.engine.view.get().holder).toBe('agent')

      // C: refused release during handBack resets holder, drops old stream, and reconnects.
      await act(async () => {
        await rig.engine.takeOver()
      })
      rig.setNextReply({ ok: false, status: 409, error: 'stale data' })
      await act(async () => {
        await rig.engine.handBack()
        await new Promise(r => setTimeout(r, 15))
      })
      expect(rig.engine.view.get().holder).toBe('agent')
      expect(rig.streams.length).toBe(3)
      expect(rig.streams[1]?.closed).toBe(true)
    } finally {
      await rig.dispose()
    }
  })

  test('engine E-H: steady frames skip snapshot, side redraws, clearRect on tab switch, visibility releases keepalive, move/wheel coalesce', async () => {
    let releaseSlowMove!: (r: BrowserInputResult) => void
    let holdFirstMove = true
    const rig = fakeRig([makeTab({ tab_id: 11, title: 'Tab 1' }), makeTab({ tab_id: 22, title: 'Tab 2' })], {
      hiddenReleaseMs: 40,
      onSend(_key, body) {
        if (body.type === 'mouse' && body.event === 'move' && holdFirstMove) {
          holdFirstMove = false
          return new Promise<BrowserInputResult>(resolve => {
            releaseSlowMove = resolve
          })
        }
        return undefined
      },
    })
    await rig.render()

    try {
      await act(async () => {
        rig.engine.open('s1')
        await new Promise(r => setTimeout(r, 15))
      })

      const canvas = rig.engine.refs.canvas.current as HTMLCanvasElement
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} }) as DOMRect
      let clearCalls = 0
      canvas.getContext = (() => ({
        clearRect() {
          clearCalls++
        },
      })) as unknown as HTMLCanvasElement['getContext']

      await rig.emit({
        type: 'frame',
        data: 'frame1',
        width: 1280,
        height: 800,
        device_scale: 1,
        page_scale_factor: 2,
        offset_top: 100,
        ts: 1,
      })

      // Minor: steady-state frame emits NO extra view snapshot.
      let snapshots = 0
      const unsub = rig.engine.view.subscribe(() => {
        snapshots++
      })
      await rig.emit({
        type: 'frame',
        data: 'frame2',
        width: 1280,
        height: 800,
        device_scale: 1,
        page_scale_factor: 2,
        offset_top: 100,
        ts: 2,
      })
      expect(snapshots).toBe(0)
      unsub()

      // E: setSide redraws retained frame without needing a new bridge frame.
      const beforeSide = rig.framesDrawn.length
      await act(async () => {
        rig.engine.setSide(true)
      })
      expect(rig.framesDrawn.length).toBe(beforeSide + 1)

      // F: hidden page pauses drawing while keeping hold during grace period, cancels timer on return,
      // and releases with keepalive only after staying hidden past the grace timeout.
      await act(async () => {
        await rig.engine.takeOver()
      })
      expect(rig.engine.view.get().holder).toBe('person')

      const origDesc = Object.getOwnPropertyDescriptor(dom.window.document, 'visibilityState')
      Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      const releaseCountBeforeHide = rig.inputs.filter(i => i.body.type === 'release').length
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
        await new Promise(r => setTimeout(r, 15))
      })
      expect(rig.engine.view.get().holder).toBe('person')
      expect(rig.inputs.filter(i => i.body.type === 'release').length).toBe(releaseCountBeforeHide)
      const hiddenDrawn = rig.framesDrawn.length
      await rig.emit({
        type: 'frame',
        data: 'frame3',
        width: 1280,
        height: 800,
        device_scale: 1,
        page_scale_factor: 2,
        offset_top: 100,
        ts: 3,
      })
      expect(rig.framesDrawn.length).toBe(hiddenDrawn)

      // Returning before the grace timeout redraws frame3 and keeps holder as person.
      if (origDesc) Object.defineProperty(dom.window.document, 'visibilityState', origDesc)
      else delete (dom.window.document as { visibilityState?: unknown }).visibilityState
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
        await new Promise(r => setTimeout(r, 55))
      })
      expect(rig.engine.view.get().holder).toBe('person')
      expect(rig.framesDrawn.length).toBe(hiddenDrawn + 1)
      expect(rig.framesDrawn.at(-1)?.dataUrl).toContain('frame3')

      // Staying hidden longer than hiddenReleaseMs (40ms) releases with keepalive=true.
      Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
        await new Promise(r => setTimeout(r, 65))
      })
      expect(rig.engine.view.get().holder).toBe('agent')
      expect(rig.inputs.at(-1)?.body.type).toBe('release')
      expect(rig.inputs.at(-1)?.keepalive).toBe(true)

      if (origDesc) Object.defineProperty(dom.window.document, 'visibilityState', origDesc)
      else delete (dom.window.document as { visibilityState?: unknown }).visibilityState
      await act(async () => {
        dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
      })

      // G & Minor: move coalescing + wheel deltaMode normalization + y pageScale/offsetTop mapping.
      await act(async () => {
        await rig.engine.takeOver()
      })
      const moveStart = rig.inputs.length
      await act(async () => {
        rig.engine.onPointerMove({ clientX: 100, clientY: 100 })
        rig.engine.onPointerMove({ clientX: 200, clientY: 150 })
        rig.engine.onPointerMove({ clientX: 320, clientY: 250 })
        rig.engine.onWheel({ clientX: 320, clientY: 250, deltaX: 0, deltaY: 1, deltaMode: 1 })
        rig.engine.onWheel({ clientX: 320, clientY: 250, deltaX: 1, deltaY: 2, deltaMode: 1 })
        rig.engine.onWheel({ clientX: 320, clientY: 250, deltaX: 2, deltaY: 3, deltaMode: 1 })
        await new Promise(r => setTimeout(r, 10))
      })
      // First move is held in flight; 2nd+3rd moves collapse to latest; 2nd+3rd wheels merge into one.
      releaseSlowMove({ ok: true, status: 200 })
      await act(async () => {
        await new Promise(r => setTimeout(r, 20))
      })
      const coalesced = rig.inputs.slice(moveStart).map(i => i.body)
      const moves = coalesced.filter(b => b.type === 'mouse')
      const wheels = coalesced.filter(b => b.type === 'wheel')
      expect(moves).toHaveLength(2)
      expect(moves[0]).toMatchObject({ x: 100, y: 50 })
      expect(moves[1]).toMatchObject({ x: 320, y: 200 })
      expect(wheels).toHaveLength(2)
      expect(wheels[0]).toMatchObject({ x: 320, y: 200, delta_x: 0, delta_y: 40 })
      expect(wheels[1]).toMatchObject({ x: 320, y: 200, delta_x: 120, delta_y: 200 })

      // E: selectTab clears previous tab bitmap from canvas.
      const prevClears = clearCalls
      await act(async () => {
        rig.engine.selectTab('work', 22)
      })
      expect(clearCalls).toBeGreaterThan(prevClears)
    } finally {
      await rig.dispose()
    }
  })

  /** A viewer open on the first tab, holding it, whose next mouse-up (or what `slow` names) is answered only by `answerUp`. */
  async function heldRig(tabs: BrowserTab[], hiddenReleaseMs?: number) {
    let answer: (r: BrowserInputResult) => void = () => {}
    let held: [type: string, event: string] | null = null
    const rig = fakeRig(tabs, {
      ...(hiddenReleaseMs !== undefined && { hiddenReleaseMs }),
      onSend(_key, body) {
        if (!held || !('event' in body) || body.type !== held[0] || body.event !== held[1]) return undefined
        return new Promise<BrowserInputResult>(resolve => {
          answer = resolve
        })
      },
    })
    await rig.render()
    await act(async () => {
      rig.engine.open('s1')
      await new Promise(r => setTimeout(r, 15))
    })
    const canvas = rig.engine.refs.canvas.current as HTMLCanvasElement
    canvas.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON() {} }) as DOMRect
    await rig.emit({ type: 'frame', data: 'frame1', width: 1280, height: 800, device_scale: 1, ts: 1 })
    return {
      ...rig,
      /** Takes over and keeps these mouse buttons down. */
      async holdButtons(...buttons: number[]) {
        await act(async () => {
          await rig.engine.takeOver()
          for (const button of buttons) {
            rig.engine.onPointerDown({ clientX: 320, clientY: 200, button, pointerId: button + 1 })
          }
          await new Promise(r => setTimeout(r, 10))
        })
        held = ['mouse', 'up']
      },
      /** No answer to this input from now on; `fast`: all are answered again. */
      slow(type: 'mouse' | 'key', event: 'down' | 'up' | 'move') {
        held = [type, event]
      },
      fast() {
        held = null
      },
      async answerUp(r: BrowserInputResult = { ok: true, status: 200 }) {
        held = null
        await act(async () => {
          answer(r)
          await new Promise(done => setTimeout(done, 10))
        })
      },
    }
  }

  test('pagehide with buttons down sends the mouse-ups and the release at once, in order (#1193)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11 })])
    try {
      await rig.holdButtons(0, 2)
      const before = rig.inputs.length
      // No answer comes before the page is gone, so nothing may wait for one.
      dom.window.dispatchEvent(new dom.window.Event('pagehide'))
      const sent = rig.inputs.slice(before)
      expect(sent.map(i => [i.body.type, i.keepalive])).toEqual([
        ['mouse', true],
        ['mouse', true],
        ['release', true],
      ])
      const [client] = (sent[0]?.order ?? '').split(':')
      expect(client).toBeTruthy()
      expect(sent.map(i => i.order)).toEqual([`${client}:1`, `${client}:2`, `${client}:3`])
      // An order of its own: the numbers of the input before it may still have a gap.
      expect(rig.inputs.slice(0, before).some(i => i.order?.startsWith(`${client}:`))).toBe(false)
    } finally {
      await rig.dispose()
    }
  })

  const LEAVE: [string, (rig: Awaited<ReturnType<typeof heldRig>>) => void][] = [
    ['close', rig => rig.engine.close()],
    ['another tab', rig => rig.engine.selectTab('work', 22)],
    ['pagehide', () => void dom.window.dispatchEvent(new dom.window.Event('pagehide'))],
  ]
  const told = (i: { body: BrowserInputRequest }) => {
    const b = i.body
    if (b.type === 'mouse') return `${b.button} ${b.event} ${b.x},${b.y}`
    return b.type === 'key' ? `${b.key} ${b.event}` : b.type
  }
  const pause = () => act(async () => void (await new Promise(r => setTimeout(r, 10))))

  test('a mouse-up that waits behind a slow answer is not lost with the queue (#1193)', async () => {
    for (const [how, leave] of LEAVE) {
      const rig = await heldRig([makeTab({ tab_id: 11 }), makeTab({ tab_id: 22 })])
      try {
        await rig.holdButtons()
        const before = rig.inputs.length
        rig.slow('mouse', 'down')
        rig.engine.onPointerDown({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
        await pause()
        // Let go somewhere else: that is where the button goes up, not where it went down.
        rig.engine.onPointerUp({ clientX: 100, clientY: 50, button: 0, pointerId: 1 })
        await pause()
        expect([how, rig.inputs.slice(before).map(told)]).toEqual([how, ['left down 640,400']])
        await act(async () => leave(rig))
        await pause()
        expect([how, rig.inputs.slice(before).map(told)]).toEqual([
          how,
          ['left down 640,400', 'left up 200,100', 'release'],
        ])
      } finally {
        await rig.dispose()
      }
    }
  })

  test('a mouse-up that was answered is not sent again, one that was not is (#1193)', async () => {
    for (const [how, leave] of LEAVE) {
      const rig = await heldRig([makeTab({ tab_id: 11 }), makeTab({ tab_id: 22 })])
      try {
        await rig.holdButtons(0, 2)
        rig.slow('mouse', 'move')
        rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
        await pause()
        rig.slow('mouse', 'up')
        rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 2, pointerId: 3 })
        await pause()
        const before = rig.inputs.length
        rig.fast()
        await act(async () => leave(rig))
        await pause()
        expect([how, rig.inputs.slice(before).map(told)]).toEqual([how, ['right up 640,400', 'release']])
      } finally {
        await rig.dispose()
      }
    }
  })

  test('a key that is down on the tab goes up once before the release (#1193)', async () => {
    const key = (type: string, code: string, ctrlKey = false) =>
      dom.window.document.activeElement?.dispatchEvent(
        new dom.window.KeyboardEvent(type, { key: code, code, ctrlKey, bubbles: true, cancelable: true }),
      )
    for (const [how, leave] of LEAVE) {
      const rig = await heldRig([makeTab({ tab_id: 11 }), makeTab({ tab_id: 22 })])
      const sent = async () => {
        const before = rig.inputs.length
        await act(async () => leave(rig))
        await pause()
        return [how, rig.inputs.slice(before).map(told)]
      }
      try {
        await rig.holdButtons()
        rig.engine.refs.input.current?.focus()
        // One let go and answered, one still held, one let go behind a slow answer, one the server never heard of.
        key('keydown', 'Tab')
        key('keyup', 'Tab')
        key('keydown', 'Home')
        key('keydown', 'End')
        await pause()
        rig.slow('mouse', 'move')
        rig.engine.onPointerMove({ clientX: 10, clientY: 10 })
        key('keyup', 'End')
        key('keydown', 'Enter')
        key('keyup', 'Enter')
        await pause()
        expect(await sent()).toEqual([how, ['Home up', 'End up', 'release']])
      } finally {
        await rig.dispose()
      }

      const out = await heldRig([makeTab({ tab_id: 11 }), makeTab({ tab_id: 22 })])
      try {
        await out.holdButtons()
        out.engine.refs.input.current?.focus()
        key('keydown', 'Enter')
        await pause()
        out.slow('key', 'up')
        key('keyup', 'Enter')
        await pause()
        // It went out, only its answer did not come: a second one could submit a form twice.
        const before = out.inputs.length
        await act(async () => leave(out))
        await pause()
        expect([how, out.inputs.slice(before).map(told)]).toEqual([how, ['release']])
      } finally {
        await out.dispose()
      }
    }
  })

  test('Hand back lifts the keys too, and leaving before it is answered loses no mouse-up (#1193)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11 })])
    try {
      await rig.holdButtons(0)
      rig.engine.refs.input.current?.focus()
      const before = rig.inputs.length
      const press = (key: string, code: string) =>
        rig.engine.refs.input.current?.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key, code, ctrlKey: true, bubbles: true, cancelable: true }),
        )
      rig.fast()
      press('Control', 'ControlLeft')
      await pause()
      rig.slow('mouse', 'up')
      press(']', 'BracketRight')
      await pause()
      expect(rig.inputs.slice(before).map(told)).toEqual(['Control down', 'left up 640,400'])
      rig.fast()
      await act(async () => rig.engine.close())
      await pause()
      expect(rig.inputs.slice(before + 2).map(told)).toEqual(['left up 640,400', 'Control up', 'release'])
    } finally {
      await rig.dispose()
    }
  })

  const LATE: BrowserInputResult = { ok: false, status: 409, code: 'late', error: t('term.err.held') }
  type HeldRig = Awaited<ReturnType<typeof heldRig>>
  const press = (rig: HeldRig, type: 'keydown' | 'keyup', key: string, init: KeyboardEventInit = {}) =>
    rig.engine.refs.input.current?.dispatchEvent(
      new dom.window.KeyboardEvent(type, { key, code: key, bubbles: true, cancelable: true, ...init }),
    )
  const stillHeld = (rig: HeldRig, toasts = 1) => {
    expect([rig.engine.view.get().holder, rig.streams.map(s => s.closed)]).toEqual(['person', [false]])
    expect(rig.toasts).toEqual(Array(toasts).fill({ text: t('term.err.held'), error: true }))
  }

  test('a move that comes too late (#1605): what is down on the tab goes up, what waited is dropped, the tab stays held', async () => {
    // Let go while the link stood still, or held on all the while.
    for (const letGo of [true, false]) {
      const rig = await heldRig([makeTab({ tab_id: 11 })])
      try {
        await rig.holdButtons(0)
        press(rig, 'keydown', 'ShiftLeft', { altKey: true })
        await pause()
        rig.slow('mouse', 'move')
        rig.engine.onPointerMove({ clientX: 10, clientY: 10 })
        await pause()
        const before = rig.inputs.length
        const sent = () => rig.inputs.slice(before).map(told)
        const letGoNow = () => {
          rig.engine.onPointerUp({ clientX: 100, clientY: 50, button: 0, pointerId: 1 })
          press(rig, 'keyup', 'ShiftLeft')
        }
        if (letGo) letGoNow()
        // On a picture that stood still: a click, a key with its text, a turn of the wheel, a move.
        rig.engine.onPointerDown({ clientX: 50, clientY: 50, button: 2, pointerId: 3 })
        rig.engine.onPointerUp({ clientX: 50, clientY: 50, button: 2, pointerId: 3 })
        press(rig, 'keydown', 'Enter')
        press(rig, 'keyup', 'Enter')
        rig.engine.onWheel({ clientX: 50, clientY: 50, deltaX: 0, deltaY: 1 })
        rig.engine.onPointerMove({ clientX: 60, clientY: 60 })
        await pause()
        expect(sent()).toEqual([])
        await rig.answerUp(LATE)
        const ups = letGo ? ['left up 200,100', 'ShiftLeft up'] : ['left up 640,400', 'ShiftLeft up']
        expect([letGo, sent()]).toEqual([letGo, ups])
        stillHeld(rig)

        // Held on: neither its repeats nor the letting go after that say anything to the tab.
        if (!letGo) {
          press(rig, 'keydown', 'ShiftLeft', { altKey: true, repeat: true })
          letGoNow()
          await pause()
          expect(sent()).toEqual(ups)
        }

        // The link is well again: the next click is one, and Hand back has nothing more to lift.
        rig.engine.onPointerDown({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
        rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
        await pause()
        await act(async () => rig.engine.handBack())
        expect(sent()).toEqual([...ups, 'left down 640,400', 'left up 640,400', 'release'])
        expect(rig.toasts).toHaveLength(1)
      } finally {
        await rig.dispose()
      }
    }
  })

  test('a button or a key whose own down came too late is not let go: it never was down there (#1605)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11 })])
    try {
      await rig.holdButtons()
      const before = rig.inputs.length
      const sent = () => rig.inputs.slice(before).map(told)
      rig.slow('mouse', 'down')
      rig.engine.onPointerDown({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
      await pause()
      rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
      await rig.answerUp(LATE)
      rig.slow('key', 'down')
      press(rig, 'keydown', 'Enter')
      await pause()
      await rig.answerUp(LATE)
      press(rig, 'keyup', 'Enter')
      await pause()
      expect(sent()).toEqual(['left down 640,400', 'Enter down'])
      // Told once, not for each.
      stillHeld(rig)

      // One that is down already and only repeats is.
      press(rig, 'keydown', 'Home')
      await pause()
      rig.slow('key', 'down')
      press(rig, 'keydown', 'Home', { repeat: true })
      await pause()
      await rig.answerUp({ ...LATE, status: 504 })
      expect(sent().slice(2)).toEqual(['Home down', 'Home down', 'Home up'])
      stillHeld(rig, 2)
      await act(async () => rig.engine.close())
      await pause()
      expect(sent().slice(5)).toEqual(['release'])
    } finally {
      await rig.dispose()
    }
  })

  test('a key-up or a mouse-up that was refused goes again before the tab is given back (#1605)', async () => {
    const LET_GO: [string, (rig: HeldRig) => unknown][] = [
      ['hand back', rig => rig.engine.handBack()],
      ['close', rig => rig.engine.close()],
    ]
    for (const [how, leave] of LET_GO) {
      const rig = await heldRig([makeTab({ tab_id: 11 })])
      try {
        await rig.holdButtons(0)
        press(rig, 'keydown', 'Home')
        await pause()
        rig.slow('key', 'up')
        press(rig, 'keyup', 'Home')
        await pause()
        await rig.answerUp({ ok: false, status: 503 })
        rig.slow('mouse', 'up')
        rig.engine.onPointerUp({ clientX: 320, clientY: 200, button: 0, pointerId: 1 })
        await pause()
        await rig.answerUp({ ok: false, status: 503 })
        const before = rig.inputs.length
        await act(async () => void (await leave(rig)))
        await pause()
        expect([how, rig.inputs.slice(before).map(told)]).toEqual([how, ['left up 640,400', 'Home up', 'release']])
      } finally {
        await rig.dispose()
      }
    }
  })

  test('close keeps the stream until the mouse-up and the release are answered (#1193)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11 })])
    try {
      await rig.holdButtons(0)
      const before = rig.inputs.length
      await act(async () => {
        rig.engine.close()
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.engine.isOpen()).toBe(false)
      expect(rig.inputs.slice(before).map(i => i.body.type)).toEqual(['mouse'])
      expect(rig.streams[0]?.closed).toBe(false)

      await rig.answerUp()
      expect(rig.inputs.slice(before).map(i => i.body.type)).toEqual(['mouse', 'release'])
      expect(rig.streams[0]?.closed).toBe(true)
    } finally {
      await rig.dispose()
    }
  })

  test('another tab opens at once while the old stream waits for its release, unheard (#1193)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11, title: 'One' }), makeTab({ tab_id: 22, title: 'Two' })])
    try {
      await rig.holdButtons(0)
      await act(async () => {
        rig.engine.selectTab('work', 22)
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.streams.map(s => [s.params.tab_id, s.closed])).toEqual([
        [11, false],
        [22, false],
      ])

      // What the old stream still says is not about the tab on screen.
      const drawn = rig.framesDrawn.length
      await rig.emit({ type: 'frame', data: 'old', width: 1280, height: 800, device_scale: 1, ts: 2 }, 0)
      await rig.emit({ type: 'control', holder: 'person' }, 0)
      expect(rig.framesDrawn.length).toBe(drawn)
      expect(rig.engine.view.get().holder).toBe('agent')

      // Back to the first tab before the answer: its old stream closes first, or the server would give it the input.
      await act(async () => {
        rig.engine.selectTab('work', 11)
        await new Promise(r => setTimeout(r, 10))
      })
      expect(rig.streams.map(s => [s.params.tab_id, s.closed])).toEqual([
        [11, true],
        [22, true],
        [11, false],
      ])
      await rig.answerUp()
      expect(rig.streams[2]?.closed).toBe(false)
    } finally {
      await rig.dispose()
    }
  })

  test('a hold that arrives while the page is hidden is released after the same wait (#1193)', async () => {
    const rig = await heldRig([makeTab({ tab_id: 11 })], 40)
    const doc = dom.window.document
    const origDesc = Object.getOwnPropertyDescriptor(doc, 'visibilityState')
    const releases = () => rig.inputs.filter(i => i.body.type === 'release').length
    try {
      Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'hidden' })
      doc.dispatchEvent(new dom.window.Event('visibilitychange'))

      // From the answer to a take, and from the stream.
      for (const [n, hold] of [
        () => rig.engine.takeOver(),
        () => rig.emit({ type: 'control', holder: 'person' }),
      ].entries()) {
        await act(async () => {
          await hold()
        })
        expect(rig.engine.view.get().holder).toBe('person')
        expect(releases()).toBe(n)
        await act(async () => {
          await new Promise(r => setTimeout(r, 65))
        })
        expect(rig.engine.view.get().holder).toBe('agent')
        expect(releases()).toBe(n + 1)
        expect(rig.inputs.at(-1)).toMatchObject({ body: { type: 'release' }, keepalive: true })
      }
    } finally {
      if (origDesc) Object.defineProperty(doc, 'visibilityState', origDesc)
      else delete (doc as { visibilityState?: unknown }).visibilityState
      await rig.dispose()
    }
  })
})

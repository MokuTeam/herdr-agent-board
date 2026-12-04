// Phone-width layout and card window regression tests (#971): prevents MokuPilot and narrow
// toolbar overflow on 390x844 screens, expands the touch grip target, and keeps #sheet as a
// full-width mobile sheet with an accessible chat composer while leaving desktop and tablet intact.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { act, createRef } from 'react'
import { StatusControl } from '../../web/src/components/StatusControl.tsx'
import { PHONE_QUERY } from '../../web/src/models/panel-motion.ts'
import { stopAllSprings } from '../../web/src/models/spring.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { box } from './support/fake-dom.ts'
import { findAll, hasClass } from './support/markup.ts'
import { newSide } from './support/panel-sides.tsx'

const ROOT = join(import.meta.dir, '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8').replace(/\r\n/g, '\n')
const plain = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')

function blockAfter(css: string, needle: string): string {
  const src = plain(css)
  const at = src.indexOf(needle)
  if (at < 0) return ''
  const open = src.indexOf('{', at)
  if (open < 0) return ''
  let depth = 1
  let i = open + 1
  for (; i < src.length && depth > 0; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') depth--
  }
  return src.slice(open + 1, i - 1)
}

function decls(css: string, selector: string): Record<string, string> | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(plain(css))
  if (!match) return null
  const out: Record<string, string> = {}
  for (const part of (match[1] ?? '').split(';')) {
    const colon = part.indexOf(':')
    if (colon > 0) out[part.slice(0, colon).trim()] = part.slice(colon + 1).trim()
  }
  return out
}

/** Installs a jsdom window for React client-side hooks (`useMediaQuery`), then restores prior globals. */
async function withDom(
  phone: boolean,
  saved: Record<string, string>,
  run: (dom: JSDOM) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1/' })
  const win = dom.window as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(saved)) dom.window.localStorage.setItem(k, v)
  win.matchMedia = (query: string) => ({
    matches: query === PHONE_QUERY ? phone : false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false
    },
  })
  win.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  win.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0)
  win.cancelAnimationFrame = (id: number) => clearTimeout(id)
  win.devicePixelRatio = phone ? 3 : 1
  win.getSelection = () => null

  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'Element',
    'Node',
    'localStorage',
    'matchMedia',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'devicePixelRatio',
    'getSelection',
    'addEventListener',
    'removeEventListener',
    'getComputedStyle',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const
  const g = globalThis as Record<string, unknown>
  const prev = new Map<string, PropertyDescriptor | undefined>()
  for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(g, k))
  try {
    for (const k of keys) {
      if (k === 'IS_REACT_ACT_ENVIRONMENT') continue
      Object.defineProperty(g, k, { configurable: true, writable: true, value: win[k] })
    }
    g.IS_REACT_ACT_ENVIRONMENT = true
    await run(dom)
  } finally {
    stopAllSprings()
    for (const [k, d] of prev) {
      if (d) Object.defineProperty(g, k, d)
      else Reflect.deleteProperty(g, k)
    }
    dom.window.close()
  }
}

describe('phone card window layout and toolbar containment (#971)', () => {
  test('phone toolbar styles prevent horizontal overflow and expand the touch swipe grip', () => {
    const toolbarCss = read('web/styles/toolbar.css')
    const phoneCss = read('web/styles/sheet-phone.css')

    const c780 = blockAfter(toolbarCss, '@container (max-width: 780px)')
    expect(decls(c780, '.toolbar .mokupilot-tb-btn')).toMatchObject({ width: '30px', padding: '0' })
    expect(decls(c780, '.toolbar .mokupilot-tb-btn > span:not(.mokupilot-tb-dot)')).toMatchObject({
      display: 'none',
    })

    const c560 = blockAfter(toolbarCss, '@container (max-width: 560px)')
    expect(decls(c560, '.toolbar .status-usage-empty')).toMatchObject({ display: 'none' })

    const m760 = blockAfter(toolbarCss, '@media (max-width: 760px)')
    expect(decls(m760, ':root,\n  .toolbar')).toMatchObject({ '--gutter': '12px' })
    expect(decls(m760, '.page')).toMatchObject({ 'overflow-x': 'clip' })
    expect(decls(m760, '.tb-top')).toMatchObject({ height: '48px', 'overflow-x': 'clip' })
    expect(decls(m760, '.toolbar #next-attention:disabled')).toMatchObject({ width: '32px', padding: '0' })
    expect(decls(m760, '.toolbar #next-attention:disabled > span')).toMatchObject({ display: 'none' })

    const phoneSheet = blockAfter(phoneCss, '@media (max-width: 760px)')
    expect(decls(phoneSheet, '.sheet')).toMatchObject({
      top: '8px',
      right: '8px',
      bottom: '8px',
      width: 'min(560px, calc(100vw - 16px))',
    })
    expect(decls(phoneSheet, '.sheet-grip::before')).toMatchObject({
      content: '""',
      position: 'absolute',
    })
  })

  test('StatusControl marks only the unknown usage placeholder with status-usage-empty', () => {
    const unknown = renderInBoard(<StatusControl anchor={createRef<HTMLButtonElement>()} />, board(), 'ru')
    const unknownSpan = findAll(unknown, el => hasClass(el, 'status-usage'))
    expect(unknownSpan).toHaveLength(1)
    expect(hasClass(unknownSpan[0] as (typeof unknownSpan)[number], 'status-usage-empty')).toBe(true)

    const withUsage = renderInBoard(
      <StatusControl anchor={createRef<HTMLButtonElement>()} />,
      board({
        data: payload({
          limits: {
            observedAt: Date.now(),
            stale: false,
            source: 'statusline',
            windows: [{ minutes: 300, usedPercentage: 42, resetsAt: null, expired: false }],
          },
        }),
      }),
      'ru',
    )
    const usageSpan = findAll(withUsage, el => hasClass(el, 'status-usage'))
    expect(usageSpan).toHaveLength(1)
    expect(hasClass(usageSpan[0] as (typeof usageSpan)[number], 'status-usage-empty')).toBe(false)
  })

  test('at 390x844 #sheet opens as mobile, keeps zero board margins, and closes by button or swipe', async () => {
    const side = await newSide({
      viewport: { w: 390, h: 844 },
      ids: ['sheet'],
      saved: JSON.stringify({ v: 1, dock: 'left', side: 560, bottom: null, float: null }),
      rects: el => {
        const cls = el.node.attrs.get('class') ?? ''
        if (cls.split(' ').includes('sheet')) return box(8, 8, 374, 828)
        return null
      },
    })
    try {
      side.world.phone.matches = true
      await side.world.fire(side.world.phone, 'change')
      await side.open('sheet')
      await side.world.settle()
      const aside = side.aside('sheet')
      expect(aside.getAttribute('data-dock')).toBe('mobile')
      expect(side.panel('sheet').mode).toBe('mobile')
      expect(side.shared.room.left.target).toBe(0)
      expect(side.shared.room.right.target).toBe(0)
      expect(side.shared.over.left.target).toBe(0)
      expect(aside.style.width).toBe('')

      // Close via close button.
      await side.close('sheet')
      await side.world.settle()
      expect(side.panel('sheet').isOpen).toBe(false)
      expect(side.closes).toEqual(['sheet'])

      // Reopen and swipe right on the touch grip to dismiss.
      await side.open('sheet')
      await side.world.settle()
      const grip = aside.querySelector('.sheet-grip')
      if (!grip) throw new Error('missing .sheet-grip')
      await side.world.pointer('pointerdown', grip, { clientX: 10, clientY: 420, pointerType: 'touch' })
      for (const x of [70, 140, 220, 300]) {
        await side.world.tick(16)
        await side.world.pointer('pointermove', grip, { clientX: x, clientY: 420, pointerType: 'touch' })
      }
      await side.world.tick(16)
      await side.world.pointer('pointerup', grip, { clientX: 300, clientY: 420, pointerType: 'touch' })
      await side.world.settle()
      expect(side.panel('sheet').isOpen).toBe(false)
      expect(side.closes).toEqual(['sheet', 'sheet'])
    } finally {
      await side.world.settle()
      side.dispose()
    }
  })

  test('at 390x844 Sheet renders as mobile panel with reachable composer even when modal is saved', async () => {
    const sample = item({ key: 's1', name: 'Phone Check', column: 'work' })
    const saved = { 'board.cardWindow.session': 'modal', 'board.panel': '{"v":1,"dock":"left"}' }

    await withDom(true, saved, async dom => {
      const { createRoot } = await import('react-dom/client')
      const { Sheet } = await import('../../web/src/components/sheet/Sheet.tsx')
      const { I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx')
      const { BoardContext } = await import('../../web/src/state/BoardProvider.tsx')
      const { PanelProvider } = await import('../../web/src/state/PanelProvider.tsx')

      const origFetch = globalThis.fetch
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: false, error: 'offline' }), { status: 503 })) as unknown as typeof fetch
      const rootEl = dom.window.document.getElementById('root') as HTMLElement
      const root = createRoot(rootEl)
      try {
        await act(async () => {
          root.render(
            <I18nProvider lang="ru">
              <BoardContext.Provider value={board({ data: payload({ items: [sample] }), ui: { open: 's1' } })}>
                <PanelProvider viewport={() => ({ w: 390, h: 844 })}>
                  <Sheet />
                </PanelProvider>
              </BoardContext.Provider>
            </I18nProvider>,
          )
        })
        const sheet = dom.window.document.getElementById('sheet')
        const message = dom.window.document.getElementById('message') as HTMLTextAreaElement | null
        const composer = dom.window.document.getElementById('composer')
        const closeBtn = dom.window.document.getElementById('sheet-close')
        expect(sheet?.getAttribute('data-dock')).toBe('mobile')
        expect(sheet?.classList.contains('open')).toBe(true)
        expect(closeBtn).not.toBeNull()
        expect(composer).not.toBeNull()
        expect(message).not.toBeNull()
        expect(message?.disabled).toBe(false)
      } finally {
        await act(async () => root.unmount())
        globalThis.fetch = origFetch
      }
    })

    // Desktop and tablet widths preserve saved modal preference.
    for (const vp of [
      { w: 820, h: 1180 },
      { w: 1024, h: 768 },
      { w: 1280, h: 800 },
    ]) {
      await withDom(false, saved, async dom => {
        const { createRoot } = await import('react-dom/client')
        const { Sheet } = await import('../../web/src/components/sheet/Sheet.tsx')
        const { I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx')
        const { BoardContext } = await import('../../web/src/state/BoardProvider.tsx')
        const { PanelProvider } = await import('../../web/src/state/PanelProvider.tsx')

        const origFetch = globalThis.fetch
        globalThis.fetch = (async () =>
          new Response(JSON.stringify({ ok: false, error: 'offline' }), { status: 503 })) as unknown as typeof fetch
        const rootEl = dom.window.document.getElementById('root') as HTMLElement
        const root = createRoot(rootEl)
        try {
          await act(async () => {
            root.render(
              <I18nProvider lang="en">
                <BoardContext.Provider value={board({ data: payload({ items: [sample] }), ui: { open: 's1' } })}>
                  <PanelProvider viewport={() => vp}>
                    <Sheet />
                  </PanelProvider>
                </BoardContext.Provider>
              </I18nProvider>,
            )
          })
          expect(dom.window.document.getElementById('sheet')?.getAttribute('data-dock')).toBe('modal')
        } finally {
          await act(async () => root.unmount())
          globalThis.fetch = origFetch
        }
      })
    }
  })
})

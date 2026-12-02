// The snow layers and the page (#1058): the heaps are laid out in the page and scroll with it, so a
// scroll must cost the snow nothing: no measure, no frame asked for, no listener at all.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { SNOW_KEY } from '../../web/src/models/snow.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { board } from './support/board.tsx'

describe('SnowCanvas and scrolling (#1058)', () => {
  const dom = new JSDOM(
    `<!doctype html><html><body><div class="page"><div id="snow"></div><div class="toolbar"></div>
      <div id="board"><div class="col">
        <div class="card" data-key="a" data-col="done"></div>
        <div class="card" data-key="b" data-col="idle"></div>
      </div></div></div></body></html>`,
    { url: 'http://localhost/', pretendToBeVisual: true },
  )
  const win = dom.window
  const g = globalThis as Record<string, unknown>
  const KEYS = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLCanvasElement',
    'Element',
    'Node',
    'Event',
    'MutationObserver',
    'localStorage',
    'getComputedStyle',
  ] as const
  const OWN = [
    'devicePixelRatio',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'addEventListener',
    'removeEventListener',
    'matchMedia',
    'innerWidth',
    'innerHeight',
    'scrollX',
    'scrollY',
  ] as const
  const saved = new Map<string, PropertyDescriptor | undefined>()
  const counts = { rect: 0, offset: 0, frames: 0, scrollListeners: 0 }
  const restore: (() => void)[] = []

  beforeAll(() => {
    const w = win as unknown as Record<string, unknown>
    for (const k of [...KEYS, ...OWN, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    for (const k of KEYS) Object.defineProperty(g, k, { value: w[k], configurable: true, writable: true })
    g.IS_REACT_ACT_ENVIRONMENT = true
    const own = (k: string, value: unknown) =>
      Object.defineProperty(g, k, { value, configurable: true, writable: true })
    own('devicePixelRatio', 1)
    own('innerWidth', 1000)
    own('innerHeight', 700)
    own('scrollX', 0)
    own('scrollY', 0)
    own(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
    own('requestAnimationFrame', () => {
      counts.frames++
      return counts.frames
    })
    own('cancelAnimationFrame', () => {})
    own('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    // A listener on the page's scroll goes on the window or the document (React keeps its own on its root).
    for (const target of [win, win.document] as { addEventListener: typeof win.addEventListener }[]) {
      const add = target.addEventListener
      target.addEventListener = function (this: unknown, type: string, ...rest: unknown[]) {
        if (type === 'scroll') counts.scrollListeners++
        return (add as (...a: unknown[]) => void).call(this, type, ...rest)
      } as typeof win.addEventListener
      restore.push(() => {
        target.addEventListener = add
      })
    }
    own('addEventListener', win.addEventListener.bind(win))
    own('removeEventListener', win.removeEventListener.bind(win))

    // jsdom lays nothing out: the page and its two cards get a place, and every read of it is counted.
    const place = (el: Element): { left: number; top: number; width: number; height: number } => {
      if (el.classList.contains('card')) {
        return { left: 40, top: el.getAttribute('data-key') === 'a' ? 120 : 300, width: 260, height: 140 }
      }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 }
      return { left: 0, top: 0, width: 1000, height: 900 }
    }
    const proto = win.HTMLElement.prototype
    const rect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      counts.rect++
      const p = place(this)
      return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
    }
    restore.push(() => {
      win.Element.prototype.getBoundingClientRect = rect
    })
    for (const [name, read] of [
      ['offsetLeft', (el: Element) => place(el).left],
      ['offsetTop', (el: Element) => place(el).top],
      ['offsetWidth', (el: Element) => place(el).width],
      ['offsetHeight', (el: Element) => place(el).height],
    ] as const) {
      const was = Object.getOwnPropertyDescriptor(proto, name)
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: Element) {
          counts.offset++
          return read(this)
        },
      })
      restore.push(() => {
        if (was) Object.defineProperty(proto, name, was)
      })
    }
    Object.defineProperty(proto, 'offsetParent', { configurable: true, get: () => null })
    restore.push(() => {
      delete (proto as unknown as Record<string, unknown>).offsetParent
    })

    // A canvas that takes every call and draws nothing.
    const ctx: unknown = new Proxy(
      {},
      {
        get: (_t, key) => {
          if (key === 'createImageData') {
            return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
          }
          if (key === 'createRadialGradient') return () => ({ addColorStop() {} })
          return () => {}
        },
        set: () => true,
      },
    )
    const getContext = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = (() => ctx) as typeof getContext
    restore.push(() => {
      win.HTMLCanvasElement.prototype.getContext = getContext
    })
  })

  afterAll(() => {
    for (const undo of restore.reverse()) undo()
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(g, k, d)
      else delete g[k]
    }
  })

  async function mount(): Promise<{ settle: () => Promise<void>; unmount: () => Promise<void> }> {
    win.localStorage.setItem(SNOW_KEY, '1')
    const { createRoot } = await import('react-dom/client')
    const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
    const host = win.document.getElementById('snow')
    if (!host) throw new Error('no host')
    const root = createRoot(host)
    const settle = async () => {
      await act(async () => {
        await Promise.resolve()
        await new Promise(r => setTimeout(r, 5))
      })
    }
    await act(async () => {
      root.render(
        <BoardContext.Provider value={board()}>
          <SnowCanvas />
        </BoardContext.Provider>,
      )
    })
    await settle()
    return {
      settle,
      unmount: async () => {
        await act(async () => {
          root.unmount()
        })
      },
    }
  }

  test('scrolling the window, the page or the board triggers no measure and asks for no frame', async () => {
    const { settle, unmount } = await mount()
    try {
      // It did measure the cards once, and it is running.
      expect(counts.rect + counts.offset).toBeGreaterThan(0)
      expect(counts.frames).toBeGreaterThan(0)
      // No listener on the page's scroll.
      expect(counts.scrollListeners).toBe(0)

      const before = { ...counts }
      const boardEl = win.document.getElementById('board')
      const page = win.document.querySelector('.page')
      for (let i = 1; i <= 12; i++) {
        g.scrollY = i * 90
        win.dispatchEvent(new win.Event('scroll'))
        win.document.dispatchEvent(new win.Event('scroll', { bubbles: true }))
        boardEl?.dispatchEvent(new win.Event('scroll', { bubbles: true }))
        page?.dispatchEvent(new win.Event('scroll', { bubbles: true }))
      }
      await settle()
      expect(counts).toEqual(before)

      // The counters do see a measure when there is one: a resize is a layout change.
      win.dispatchEvent(new win.Event('resize'))
      await settle()
      expect(counts.rect + counts.offset).toBeGreaterThan(before.rect + before.offset)
    } finally {
      g.scrollY = 0
      await unmount()
    }
  })

  test('the heaps are a layer of the page, only the flakes are a canvas over the window', async () => {
    const { unmount } = await mount()
    try {
      const layer = win.document.querySelector('.snow-layer')
      expect(layer?.getAttribute('aria-hidden')).toBe('true')
      expect(layer?.querySelector('.snow-heaps > canvas')).not.toBeNull()
      expect(layer?.querySelector(':scope > canvas.snow-canvas')).not.toBeNull()
      expect(win.document.documentElement.getAttribute('data-snow')).not.toBeNull()
    } finally {
      await unmount()
    }
  })
})

// The snow layers and the page (#1058): the heaps are laid out in the page and scroll with it, so a
// normal scroll never measures or asks for a frame. A tall board moves its pixel buffers in strips.
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { act, useRef } from 'react'
import { applyWinter, type Snowman, type Winter, type WinterOp } from '../../src/core/winter.ts'
import { coldLevel, icicleLength, seedSpecsForCard } from '../../web/src/models/icicles.ts'
import { IDLE_TIMEOUT_MS, LIGHT_AFTER, SLOW_AFTER } from '../../web/src/models/season-pace.ts'
import { defaults, SEASONS_KEY } from '../../web/src/models/seasons.ts'
import { FLAKE_VARIANTS } from '../../web/src/models/snow.ts'
import { figureOf } from '../../web/src/models/snowman.ts'
import { ICICLES_KEY, SNOW_FULL_KEY, SNOW_KEY } from '../../web/src/models/winter-choice.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { resetWinter } from '../../web/src/state/winter.ts'
import { board, item, payload } from './support/board.tsx'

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
  // The frames asked for and not yet run, the tiles put on the heap layer, and what a test moves.
  const pending = new Map<number, FrameRequestCallback>()
  const seen = { puts: 0, paints: 0 }
  const page = { height: 900, width: 1000, fold: 0, shift: 0, reducedMotion: false, phone: false }
  let clock = performance.now()

  /** Runs the frames asked for, `n` times over, `stepMs` apart. */
  async function frames(n: number, stepMs = 1000 / 60): Promise<void> {
    await act(async () => {
      for (let i = 0; i < n; i++) {
        clock += stepMs
        const run = [...pending.values()]
        pending.clear()
        for (const frame of run) frame(clock)
      }
    })
  }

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
    own('requestAnimationFrame', (frame: FrameRequestCallback) => {
      counts.frames++
      pending.set(counts.frames, frame)
      return counts.frames
    })
    own('cancelAnimationFrame', (id: number) => {
      pending.delete(id)
    })
    const matchMedia = (query: string) => ({
      matches:
        (page.reducedMotion && query.includes('reduced-motion')) || (page.phone && query.includes('pointer: coarse')),
      addEventListener() {},
      removeEventListener() {},
    })
    own('matchMedia', matchMedia)
    // The component asks the window for it, and jsdom has none.
    w.matchMedia = matchMedia
    restore.push(() => {
      delete w.matchMedia
    })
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
    // The toolbar folds by `page.fold` px, and all under it moves up by as much, as in the page;
    // `page.shift` moves the cards alone.
    const place = (el: Element): { left: number; top: number; width: number; height: number } => {
      if (el.classList.contains('card')) {
        const top = (el.getAttribute('data-key') === 'a' ? 120 : 300) - page.fold + page.shift
        return { left: 40, top, width: 260, height: 140 }
      }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: page.width, height: 48 - page.fold }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48 - page.fold, width: page.width, height: 0 }
      return { left: 0, top: 0, width: page.width, height: page.height - page.fold }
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
      ['clientWidth', (el: Element) => place(el).width],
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
          if (key === 'putImageData') {
            return () => {
              seen.puts++
            }
          }
          return () => {}
        },
        set: () => true,
      },
    )
    const getContext = win.HTMLCanvasElement.prototype.getContext
    const overlay = new Proxy(ctx as object, {
      get(target, key) {
        if (key === 'clearRect')
          return () => {
            seen.paints++
          }
        return Reflect.get(target, key)
      },
    })
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type === 'webgl') return { getExtension: () => null, getParameter: () => 'Apple GPU' }
      return this.classList.contains('snow-canvas') ? overlay : ctx
    } as unknown as typeof getContext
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

  async function mount(initial = 1, snowDepthCm?: number) {
    clock = performance.now()
    win.localStorage.setItem(SNOW_KEY, '1')
    pending.clear()
    counts.scrollListeners = 0
    seen.puts = 0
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
    const render = async (intensity: number) => {
      await act(async () => {
        root.render(
          <BoardContext.Provider value={board()}>
            <SnowCanvas intensity={intensity} snowDepthCm={snowDepthCm} />
          </BoardContext.Provider>,
        )
      })
      await settle()
    }
    await render(initial)
    return {
      settle,
      render,
      unmount: async () => {
        await act(async () => {
          root.unmount()
        })
      },
    }
  }

  /** The board's side of the winter (#1414): one state, and what was asked of it. */
  function winterBoard(snowmen: Snowman[] = []) {
    const was = g.fetch
    const kept = { winter: { built: snowmen.length, snowmen } as Winter, ops: [] as WinterOp[] }
    g.fetch = async (_path: string, init?: RequestInit) => {
      if (init?.body) {
        const op = JSON.parse(String(init.body)) as WinterOp
        kept.ops.push(op)
        kept.winter = applyWinter(kept.winter, op, Date.now())
      }
      return Response.json({ ok: true, winter: kept.winter })
    }
    resetWinter()
    return Object.assign(kept, {
      done() {
        g.fetch = was
        resetWinter()
      },
    })
  }

  /** A pointer event as the page gets it, and whether anything took it for its own. */
  function point(type: string, target: Element, x: number, y: number, more: Record<string, unknown> = {}): boolean {
    const e = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })
    for (const [k, v] of Object.entries({ pointerId: 1, pointerType: 'mouse', isPrimary: true, ...more }))
      Object.defineProperty(e, k, { value: v })
    target.dispatchEvent(e)
    return e.defaultPrevented
  }

  const FLOOR = 898
  const ballsNow = () => win.document.querySelectorAll('.snow-balls .snow-ball').length
  /** Presses and pulls sideways along the floor until some snow is under the press; where, or null. */
  function pull(target: Element, more: Record<string, unknown> = {}): number | null {
    for (let x = 60; x < 860; x += 24) {
      point('pointerdown', target, x, FLOOR - 4, more)
      for (const dx of [6, 12, 24, 40]) point('pointermove', target, x + dx, FLOOR - 4, more)
      if (ballsNow()) return x
      point('pointerup', target, x + 40, FLOOR - 4, more)
    }
    return null
  }

  test('a ball is rolled only from the free floor: cards, buttons, other keys and the page keep every press (#1414)', async () => {
    const kept = winterBoard()
    const { unmount } = await mount(0)
    const boardEl = win.document.getElementById('board') as HTMLElement
    const card = win.document.querySelector('.card') as HTMLElement
    const frog = win.document.querySelector('.snow-frog') as HTMLElement
    const clicks: string[] = []
    const onClick = (e: Event) => clicks.push((e.target as Element).id || (e.target as Element).className)
    win.document.addEventListener('click', onClick)
    try {
      await frames(5)
      // Over the same snow, on something that is somebody else's, or not a plain press. A mouse over
      // the floor ploughs it as ever: it settles between them, and the last pull shows it is all there.
      for (const [target, more] of [
        [card, {}],
        [frog, {}],
        [boardEl, { button: 2 }],
        [boardEl, { ctrlKey: true }],
        [boardEl, { isPrimary: false }],
        // A finger scrolls the board: the ground itself never answers it.
        [boardEl, { pointerType: 'touch' }],
      ] as const) {
        expect(pull(target, more)).toBeNull()
        await frames(240)
      }
      // A click on the snow stays a click, and text is selected as before.
      for (let x = 60; x < 860; x += 24) {
        expect(point('pointerdown', boardEl, x, FLOOR - 4)).toBe(false)
        point('pointerup', boardEl, x + 1, FLOOR - 4)
      }
      expect(ballsNow()).toBe(0)
      expect(point('selectstart', boardEl, 0, 0)).toBe(false)
      point('click', boardEl, 100, FLOOR - 4)
      expect(clicks).toEqual(['board'])
      await frames(240)

      // The free floor gives a ball, and while it is in the hand no text is selected under it.
      const x = pull(boardEl)
      expect(x).not.toBeNull()
      await frames(4)
      expect(ballsNow()).toBe(1)
      expect(point('selectstart', boardEl, 0, 0)).toBe(true)
      point('pointerup', boardEl, (x ?? 0) + 40, FLOOR - 4)
      // What the browser makes of the drag is no click on the board; the next one is.
      point('click', boardEl, 140, FLOOR - 4)
      expect(clicks).toEqual(['board'])
      expect(point('selectstart', boardEl, 0, 0)).toBe(false)
      point('click', card, 60, 200)
      expect(clicks).toEqual(['board', 'card'])
      expect(kept.ops).toEqual([])
    } finally {
      win.document.removeEventListener('click', onClick)
      await unmount()
      kept.done()
    }
  })

  test('a finger rolls sideways from the strip over the free floor and scrolls up and down from it (#1414)', async () => {
    const kept = winterBoard()
    const { unmount } = await mount(0)
    try {
      await frames(5)
      const strip = win.document.querySelector('.snow-hand') as HTMLElement
      const css = readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8')
      expect(css).toMatch(/\.snow-hand \{ pointer-events: auto; touch-action: pan-y pinch-zoom;/)
      // Not over a card: the last one ends at 440.
      expect(Number.parseInt(strip.style.height, 10)).toBeGreaterThan(0)
      expect(Number.parseInt(strip.style.height, 10)).toBeLessThanOrEqual(96)
      const touch = { pointerType: 'touch' }
      for (const hand of [touch, { pointerType: 'pen' }])
        for (let x = 60; x < 860; x += 24) {
          point('pointerdown', strip, x, FLOOR - 4, hand)
          for (const dy of [6, 14, 30, 60]) point('pointermove', strip, x + 3, FLOOR - 4 - dy, hand)
          expect(point('touchmove', strip, x, FLOOR - 64)).toBe(false)
          point('pointercancel', strip, x + 3, FLOOR - 64, hand)
        }
      expect(ballsNow()).toBe(0)
      expect(pull(strip, touch)).not.toBeNull()
      // Now the swipe is the hand's.
      expect(point('touchmove', strip, 0, 0)).toBe(true)
    } finally {
      await unmount()
      kept.done()
    }
  })

  test('a snowman the board keeps stands there and asks for no frame; a ball that came to rest asks for none either (#1414)', async () => {
    const man: Snowman = { id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'senior', n: 1, at: 1, melt: 0 }
    const kept = winterBoard([man])
    const { settle, unmount } = await mount(0)
    try {
      await settle()
      await frames(400)
      const el = win.document.querySelector<HTMLElement>('.snowman')
      expect(el?.dataset.man).toBe('man-one')
      expect(el?.dataset.look).toBe('senior')
      expect(el?.closest('[aria-hidden="true"]')).not.toBeNull()
      expect(el?.dataset.fresh).toBeUndefined()
      expect(pending.size).toBe(0)
      const paints = seen.paints
      const puts = seen.puts
      await frames(120)
      expect([pending.size, seen.paints, seen.puts]).toEqual([0, paints, puts])

      const boardEl = win.document.getElementById('board') as HTMLElement
      const x = pull(boardEl) ?? 0
      expect(pending.size).toBe(1)
      await frames(3)
      point('pointerup', boardEl, x + 40, FLOOR - 4)
      await frames(900)
      expect(ballsNow()).toBe(1)
      expect(pending.size).toBe(0)

      // Somebody took him down on another device: he is gone here once the page is looked at again.
      kept.winter = { built: 1, snowmen: [] }
      const realNow = performance.now.bind(performance)
      performance.now = () => realNow() + 11_000
      try {
        win.dispatchEvent(new win.Event('focus'))
        await settle()
      } finally {
        performance.now = realNow
      }
      expect(win.document.querySelectorAll('.snowman').length).toBe(0)
    } finally {
      await unmount()
      kept.done()
    }
  })

  const eggs = (kept: { ops: WinterOp[] }) => kept.ops.flatMap(op => (op.op === 'tree-done' ? [op.id] : []))
  const keyOn = (el: Element, key: string) =>
    act(async () => void el.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))

  test('the frog is stroked to and fro, by hand or with the arrows; a hand passing by is no stroke, and she is not sent to work (#1495)', async () => {
    const kept = winterBoard()
    const { settle, unmount } = await mount(0)
    try {
      await frames(400)
      const frog = win.document.querySelector('.snow-frog') as HTMLElement
      const over = (xs: number[], buttons = 0) =>
        act(async () => {
          for (const x of xs) point('pointermove', frog, x, FLOOR, { buttons })
        })
      await over([900, 910, 920, 930, 940, 950])
      await over([948, 951, 949, 950])
      expect(eggs(kept)).toEqual([])
      await over([930, 910, 930, 950, 930, 910, 930, 950], 1)
      await settle()
      expect([eggs(kept), frog.dataset.mood]).toEqual([['egg-pet'], 'purr'])
      // A mouse's stroke ends as a click, and that is part of it.
      await act(async () => void point('click', frog, 950, FLOOR))
      expect(frog.dataset.clearing).toBeUndefined()
      // A finger's ends without one, and the first tap after it is a tap.
      const press = (type: string, x: number) =>
        act(
          async () => void point(type, frog, x, FLOOR, { pointerType: 'touch', buttons: type === 'pointerup' ? 0 : 1 }),
        )
      await frames(400)
      await press('pointerdown', 950)
      for (const x of [930, 910, 930, 950, 930, 910, 930, 950]) await press('pointermove', x)
      await press('pointerup', 950)
      await frames(400)
      expect(pending.size).toBe(0)
      await press('pointerdown', 950)
      await press('pointerup', 950)
      await act(async () => void point('click', frog, 950, FLOOR))
      expect(frog.dataset.clearing).toBe('1')
      await frames(400)
      kept.ops.length = 0
      resetWinter()
      kept.winter = { built: 0, snowmen: [] }
      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'ArrowLeft']) await keyOn(frog, key)
      await settle()
      expect(eggs(kept)).toEqual(['egg-pet'])
    } finally {
      await unmount()
      kept.done()
    }
  })

  test('a snowman sneezes at the third press on his nose, and stands the other way after a while alone (#1495)', async () => {
    const man: Snowman = { id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'senior', n: 1, at: 1, melt: 0 }
    const kept = winterBoard([man])
    const { settle, unmount } = await mount(0)
    const realNow = performance.now.bind(performance)
    let hidden = false
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
    const away = async (ms: number) => {
      hidden = true
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      const from = performance.now()
      performance.now = () => Math.max(realNow(), from + ms)
      hidden = false
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      performance.now = realNow
      await settle()
    }
    try {
      await settle()
      await frames(400)
      const frog = win.document.querySelector('.snow-frog') as HTMLElement
      const track = win.document.querySelector('.snow-frog-track') as HTMLElement
      const el = win.document.querySelector('.snowman') as HTMLElement
      await keyOn(frog, 'ArrowUp')
      await keyOn(frog, 'ArrowUp')
      expect([eggs(kept), el.dataset.sneeze]).toEqual([[], undefined])
      await keyOn(frog, 'ArrowUp')
      expect([eggs(kept), el.dataset.sneeze]).toEqual([['egg-nose'], '1'])
      // A glance at another tab is no while.
      await away(3000)
      expect(track.dataset.turned).toBeUndefined()
      await away(25_000)
      expect([track.dataset.turned, eggs(kept)]).toEqual(['1', ['egg-nose']])
      await keyOn(frog, 'ArrowUp')
      expect([track.dataset.turned, eggs(kept)]).toEqual([undefined, ['egg-nose', 'egg-turned']])
      await frames(400)
      expect(pending.size).toBe(0)
      expect(kept.winter.snowmen).toEqual([man])
    } finally {
      performance.now = realNow
      Reflect.deleteProperty(win.document, 'hidden')
      await unmount()
      kept.done()
    }
  })

  test('a snowman the board keeps stands there when the snow comes late to the page, and after it was off and on (#1460)', async () => {
    const { createRoot } = await import('react-dom/client')
    const { SeasonLayer } = await import('../../web/src/components/SeasonLayer.tsx')
    const { I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx')
    const { winterPart } = await import('../../web/src/parts.ts')
    const { SeasonProvider } = await import('../../web/src/state/SeasonProvider.tsx')
    const { setSnowEnabled } = await import('../../web/src/state/snow.ts')
    const scene = await import('../../web/src/parts/winter.ts')
    const was = winterPart.module.get()
    winterPart.module.set(null)
    const load = spyOn(winterPart, 'load').mockImplementation(async () => null)
    const kept = winterBoard([{ id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'senior', n: 1, at: 1, melt: 0 }])
    win.localStorage.setItem(SEASONS_KEY, JSON.stringify({ ...defaults, choice: 'winter' }))
    win.localStorage.setItem(SNOW_KEY, '1')
    clock = performance.now()
    pending.clear()
    const root = createRoot(win.document.getElementById('snow') as HTMLElement)
    const settle = (ms = 5) => act(async () => new Promise<void>(r => setTimeout(r, ms)))
    const men = () =>
      Array.from(win.document.querySelectorAll<HTMLElement>('.snowman'), el => [el.dataset.man, el.dataset.fresh])
    try {
      await act(async () =>
        root.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={board()}>
              <SeasonProvider>
                <SeasonLayer />
              </SeasonProvider>
            </BoardContext.Provider>
          </I18nProvider>,
        ),
      )
      // The cards come in first.
      await settle(600)
      expect([load.mock.calls.length, men()]).toEqual([1, []])
      await act(async () => winterPart.module.set(scene))
      await settle()
      await frames(60)
      expect(men()).toEqual([['man-one', undefined]])
      await act(async () => setSnowEnabled(false))
      await frames(120)
      await settle()
      expect(men()).toEqual([])
      await act(async () => setSnowEnabled(true))
      await settle()
      expect(men()).toEqual([['man-one', undefined]])
      expect(kept.ops).toEqual([])
    } finally {
      await act(async () => root.unmount())
      load.mockRestore()
      winterPart.module.set(was)
      win.localStorage.removeItem(SEASONS_KEY)
      win.localStorage.setItem(SNOW_KEY, '1')
      kept.done()
    }
  })

  const HOLD = 260
  test('a finger that rests on the snow takes it; a second finger beside it zooms (#1414)', async () => {
    const kept = winterBoard()
    const { unmount } = await mount(0)
    const touch = { pointerType: 'touch' }
    const wait = () => new Promise(r => setTimeout(r, HOLD))
    try {
      await frames(5)
      const strip = win.document.querySelector('.snow-hand') as HTMLElement
      for (let x = 60; x < 860 && !ballsNow(); x += 24) {
        point('pointerdown', strip, x, FLOOR - 4, touch)
        point('pointerdown', strip, x + 80, FLOOR - 4, { ...touch, pointerId: 2, isPrimary: false })
        await wait()
        expect(ballsNow()).toBe(0)
        expect(point('touchmove', strip, x, FLOOR - 4)).toBe(false)
        point('pointerup', strip, x, FLOOR - 4, touch)
        // The same place, one finger alone.
        point('pointerdown', strip, x, FLOOR - 4, touch)
        await wait()
        if (!ballsNow()) point('pointerup', strip, x, FLOOR - 4, touch)
      }
      expect(ballsNow()).toBe(1)
      expect(point('touchmove', strip, 0, 0)).toBe(true)
    } finally {
      await unmount()
      kept.done()
    }
  }, 30_000)

  test("a snowman's head comes off sideways, or after a short hold, and never to a swipe that scrolls (#1414)", async () => {
    const man: Snowman = { id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'senior', n: 1, at: 1, melt: 0 }
    const head = FLOOR - figureOf(man.r).at[2]
    const kept = winterBoard()
    const wait = () => new Promise(r => setTimeout(r, HOLD))
    const touch = { pointerType: 'touch' }
    /** One gesture on his head, on a page of its own; whether he was taken apart. */
    const pullHead = async (gesture: (strip: Element, boardEl: Element) => Promise<void> | void) => {
      kept.winter = { built: 1, snowmen: [man] }
      kept.ops.length = 0
      resetWinter()
      const { settle, unmount } = await mount(0)
      try {
        await settle()
        await frames(5)
        expect(win.document.querySelectorAll('.snowman').length).toBe(1)
        const strip = win.document.querySelector('.snow-hand') as HTMLElement
        await act(async () => gesture(strip, win.document.getElementById('board') as HTMLElement))
        await settle()
        const apart = kept.ops.length > 0
        expect(kept.ops).toEqual(apart ? [{ op: 'snowman-off', id: 'man-one' }] : [])
        expect(ballsNow()).toBe(apart ? 3 : 0)
        return apart
      } finally {
        await unmount()
      }
    }
    try {
      for (const hand of [touch, { pointerType: 'pen' }]) {
        const up = await pullHead(strip => {
          point('pointerdown', strip, 500, head, hand)
          for (const dy of [6, 16, 40]) point('pointermove', strip, 503, head - dy, hand)
          expect(point('touchmove', strip, 503, head - 40)).toBe(false)
          point('pointercancel', strip, 503, head - 40, hand)
        })
        expect(up).toBe(false)
        const sideways = await pullHead(strip => {
          point('pointerdown', strip, 500, head, hand)
          for (const dx of [6, 16, 40]) point('pointermove', strip, 500 + dx, head - 3, hand)
          expect(point('touchmove', strip, 540, head)).toBe(true)
        })
        expect(sideways).toBe(true)
      }
      const held = await pullHead(async strip => {
        point('pointerdown', strip, 500, head, touch)
        await wait()
        expect(point('touchmove', strip, 500, head)).toBe(true)
        point('pointermove', strip, 500, head - 20, touch)
      })
      expect(held).toBe(true)
      const twoFingers = await pullHead(async strip => {
        point('pointerdown', strip, 500, head, touch)
        point('pointerdown', strip, 600, head, { ...touch, pointerId: 2, isPrimary: false })
        await wait()
        expect(point('touchmove', strip, 500, head)).toBe(false)
        point('pointermove', strip, 460, head, touch)
      })
      expect(twoFingers).toBe(false)
      const mouse = await pullHead((_strip, boardEl) => {
        point('pointerdown', boardEl, 500, head)
        point('pointermove', boardEl, 502, head - 20)
      })
      expect(mouse).toBe(true)
    } finally {
      kept.done()
    }
  }, 30_000)

  test('with reduced motion the snowmen stand and nothing can be rolled (#1414)', async () => {
    page.reducedMotion = true
    const kept = winterBoard([{ id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'duck', n: 1, at: 1, melt: 0 }])
    const { settle, unmount } = await mount()
    try {
      await settle()
      await frames(60)
      expect(win.document.querySelectorAll('.snowman').length).toBe(1)
      expect(pull(win.document.getElementById('board') as HTMLElement)).toBeNull()
      expect(pending.size).toBe(0)
    } finally {
      page.reducedMotion = false
      await unmount()
      kept.done()
    }
  })

  test('a column shift reads all card destinations before writing the transforms the snow follows (#1072)', async () => {
    const { useFlip } = await import('../../web/src/hooks/useFlip.ts')
    const { flight } = await import('../../web/src/components/SnowCanvas.tsx')
    const { stopAllSprings } = await import('../../web/src/models/spring.ts')
    const { createRoot } = await import('react-dom/client')
    const host = win.document.createElement('div')
    win.document.body.append(host)
    const root = createRoot(host)
    function Column({ shift }: { shift: number }) {
      const column = useRef<HTMLDivElement>(null)
      const keys = ['a', 'b', 'c']
      useFlip(column, keys)
      return (
        <div ref={column}>
          {keys.map((key, i) => (
            <div key={key} className="card" data-key={key} data-top={100 * i + shift} />
          ))}
        </div>
      )
    }
    try {
      await act(async () => root.render(<Column shift={0} />))
      const cards = [...host.querySelectorAll<HTMLElement>('.card')]
      const reads: number[] = []
      for (const card of cards) {
        Object.defineProperty(card, 'offsetParent', { get: () => host })
        card.getBoundingClientRect = () => {
          reads.push(cards.filter(c => c.classList.contains('moving')).length)
          return new win.DOMRect(0, Number(card.dataset.top), 220, 90)
        }
      }
      await act(async () => root.render(<Column shift={50} />))
      expect(cards.map(c => flight(c).lift)).toEqual([-50, -50, -50])
      expect(reads).toEqual([0, 0, 0, 0, 0, 0])
    } finally {
      stopAllSprings()
      await act(async () => root.unmount())
      host.remove()
    }
  })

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

  test('a board that scrolls sideways takes its heaps and ice along, with no measure and nothing drawn anew', async () => {
    const boardEl = win.document.getElementById('board')
    if (!boardEl) throw new Error('no board')
    const at = { x: 0 }
    Object.defineProperties(boardEl, {
      scrollWidth: { value: 1360, configurable: true },
      scrollLeft: { get: () => at.x, configurable: true },
    })
    win.document.documentElement.setAttribute('data-stairs', 'aside')
    page.reducedMotion = true
    const { settle, unmount } = await mount()
    const moved = (layer: string) =>
      win.document.querySelector<HTMLElement>(`.${layer} > canvas`)?.style.getPropertyValue('transform')
    try {
      await frames(60)
      expect([moved('snow-heaps'), moved('snow-icicles')]).toEqual(['', ''])
      // The floor's drift on a canvas of its own, which stays where it is.
      const floor = win.document.querySelector<HTMLCanvasElement>('.snow-floor')
      expect(floor?.hidden).toBe(false)
      const before = { ...counts }
      const drawn = seen.puts
      for (at.x of [40, 200, 360]) boardEl.dispatchEvent(new win.Event('scroll'))
      await settle()
      await frames(10)
      expect([moved('snow-heaps'), moved('snow-icicles')]).toEqual(['translateX(-360px)', 'translateX(-360px)'])
      expect(floor?.style.getPropertyValue('transform')).toBe('')
      expect({ ...counts, frames: 0 }).toEqual({ ...before, frames: 0 })
      expect(seen.puts).toBe(drawn)
    } finally {
      page.reducedMotion = false
      win.document.documentElement.removeAttribute('data-stairs')
      const own = boardEl as unknown as Record<string, unknown>
      delete own.scrollWidth
      delete own.scrollLeft
      await unmount()
    }
  })

  test('the toolbar folds on a scroll: the layer lies under it and moves with the cards, so no heap is drawn anew (#1065)', async () => {
    // Reduced motion: no snow falls, so the only tiles drawn are those a measure changed.
    page.reducedMotion = true
    const { settle, unmount } = await mount()
    try {
      await frames(60)
      expect(seen.puts).toBeGreaterThan(0)
      expect(pending.size).toBe(0)
      const drawn = seen.puts
      for (const fold of [9, 18, 27, 36, 0]) {
        page.fold = fold
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        await frames(10)
      }
      expect(seen.puts).toBe(drawn)
      // The counter does see a heap that moves: a card 40 px lower takes its heap along.
      page.shift = 40
      win.dispatchEvent(new win.Event('resize'))
      await settle()
      await frames(10)
      expect(seen.puts).toBeGreaterThan(drawn)
    } finally {
      page.fold = 0
      page.shift = 0
      page.reducedMotion = false
      await unmount()
    }
  })

  test('a board that changed all over is drawn a share a frame, not in one task (#1065)', async () => {
    page.reducedMotion = true
    const { unmount } = await mount()
    try {
      // The first measure asked for a frame and drew nothing itself.
      expect(seen.puts).toBe(0)
      expect(pending.size).toBe(1)
      await frames(60)
      expect(seen.puts).toBeGreaterThan(0)
      expect(pending.size).toBe(0)
    } finally {
      page.reducedMotion = false
      await unmount()
    }
  })

  test('a frame gives the tiles a share of its own time: 4 ms at 60 Hz, under a millisecond of a 340 Hz frame (#1065)', async () => {
    const realNow = performance.now
    // Each tile drawn costs half a millisecond of this clock.
    performance.now = () => 1000 + seen.puts * 0.5
    const perFrame = async (stepMs: number): Promise<number[]> => {
      page.reducedMotion = true
      const { unmount } = await mount()
      const drawn: number[] = []
      try {
        for (let i = 0; i < 400 && pending.size > 0; i++) {
          const before = seen.puts
          await frames(1, stepMs)
          drawn.push(seen.puts - before)
        }
      } finally {
        page.reducedMotion = false
        await unmount()
      }
      return drawn
    }
    try {
      // The first frame has none before it to tell its length by; the last draws what is left.
      const sixty = (await perFrame(1000 / 60)).slice(1, -1)
      expect(sixty.length).toBeGreaterThan(2)
      expect(Math.min(...sixty)).toBeGreaterThanOrEqual(8)
      const fast = (await perFrame(1000 / 340)).slice(1, -1)
      expect(fast.length).toBeGreaterThan(sixty.length)
      // Two tiles are a millisecond of a 2.9 ms frame.
      expect(Math.max(...fast)).toBeLessThanOrEqual(2)
    } finally {
      performance.now = realNow
    }
  })

  test('startup, a return from another tab and a touch scroll cannot make a laptop light (#1215, #1216)', async () => {
    const { unmount } = await mount()
    const root = win.document.documentElement
    try {
      await frames(175, 50)
      expect(root.hasAttribute('data-snow-light')).toBe(false)
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      await frames(175, 50)
      expect(root.hasAttribute('data-snow-light')).toBe(false)
      await frames(130)
      for (let i = 1; i <= 120; i++) {
        Object.assign(win, { scrollY: i * 2 })
        await frames(1, 50)
      }
      expect(root.hasAttribute('data-snow-light')).toBe(false)
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
      await frames(100, 50)
      expect(root.dataset.snowLight).toBe('1')
      expect(win.localStorage.getItem(SNOW_FULL_KEY)).toBeNull()
      // A tab put aside for five minutes retries on its next active frame.
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      await frames(1, 300_001)
      expect(root.hasAttribute('data-snow-light')).toBe(false)
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
    } finally {
      Object.assign(win, { scrollY: 0 })
      await unmount()
    }
  })

  test('a computer too slow for the snow: it rests, heaps and frost with it, and the canvas over the window is put away (#1065)', async () => {
    const { unmount } = await mount()
    const root = win.document.documentElement
    try {
      const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
      // Twelve seconds at 60 frames a second: the snow is drawn in every second one and keeps up.
      await frames(720)
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
      expect(flakes?.hidden).toBe(false)
      expect(pending.size).toBe(1)
      // 20 frames a second: first the light winter, which may be all this computer needs (#1206)...
      await frames(LIGHT_AFTER, 50)
      expect(root.getAttribute('data-snow-light')).toBe('1')
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
      expect(flakes?.hidden).toBe(false)
      // ...and with its frames still as slow, the rest.
      await frames(SLOW_AFTER + 1, 50)
      expect(root.getAttribute('data-snow-rest')).toBe('1')
      // The flakes fade out, what is in the air lands, the last tiles are drawn, and no frame is asked for.
      await frames(400, 50)
      expect(flakes?.hidden).toBe(true)
      expect(pending.size).toBe(0)
      // Somebody at the board does not wake it before its rest is over.
      win.dispatchEvent(new win.Event('pointerdown'))
      expect(pending.size).toBe(0)
      expect(root.getAttribute('data-snow-rest')).toBe('1')
    } finally {
      await unmount()
    }
    expect(root.hasAttribute('data-snow-rest')).toBe(false)
  })

  test('a tab left while the snow goes to its rest: back in it, no old picture lies over the page (#1636)', async () => {
    win.localStorage.setItem(SNOW_FULL_KEY, '1')
    const realNow = performance.now.bind(performance)
    const tab = (hidden: boolean) => {
      Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
      win.document.dispatchEvent(new win.Event('visibilitychange'))
    }
    try {
      const { unmount } = await mount()
      try {
        const root = win.document.documentElement
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        // Awake, the snow is there again as soon as the tab is.
        tab(true)
        expect(flakes?.hidden).toBe(true)
        tab(false)
        expect(flakes?.hidden).toBe(false)
        await frames(720)
        // Up to the first frame of the rest: the flakes are still fading out.
        for (let i = 0; i < SLOW_AFTER && !root.dataset.snowRest; i++) await frames(1, 50)
        expect(root.dataset.snowRest).toBe('1')
        expect(flakes?.hidden).toBe(false)
        tab(true)
        tab(false)
        win.dispatchEvent(new win.Event('pointermove'))
        expect(pending.size).toBe(0)
        expect(flakes?.hidden).toBe(true)
        // The rest over, the snow is back.
        performance.now = () => realNow() + 600_000
        win.dispatchEvent(new win.Event('pointermove'))
        expect(flakes?.hidden).toBe(false)
        expect(pending.size).toBe(1)
      } finally {
        performance.now = realNow
        await unmount()
      }
      // With reduced motion the flakes stand still and nothing would draw or show them again.
      page.reducedMotion = true
      const still = await mount()
      try {
        await frames(5)
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        expect(flakes?.hidden).toBe(false)
        tab(true)
        tab(false)
        expect(flakes?.hidden).toBe(false)
      } finally {
        page.reducedMotion = false
        await still.unmount()
      }
    } finally {
      Reflect.deleteProperty(win.document, 'hidden')
      win.localStorage.removeItem(SNOW_FULL_KEY)
    }
  })

  test('the full winter chosen in the settings: slow frames bring the rest and never the light winter (#1206)', async () => {
    win.localStorage.setItem(SNOW_FULL_KEY, '1')
    const root = win.document.documentElement
    try {
      const { unmount } = await mount()
      try {
        await frames(720)
        await frames(SLOW_AFTER, 50)
        expect(root.hasAttribute('data-snow-light')).toBe(false)
        expect(root.getAttribute('data-snow-rest')).toBe('1')
      } finally {
        await unmount()
      }
    } finally {
      win.localStorage.removeItem(SNOW_FULL_KEY)
    }
  })

  test('dry frost keeps the same heaps, sleeps until an interaction and restarts when snow returns (#1260)', async () => {
    const { render, unmount } = await mount(0, 16)
    try {
      await frames(90)
      const heaps = win.document.querySelector('.snow-heaps canvas')
      const overlay = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
      expect(win.document.documentElement.dataset.snow).toBe('1')
      expect(heaps).not.toBeNull()
      const layer = win.document.querySelector<HTMLElement>('.snow-layer')
      expect(layer?.dataset.frost).toBe('1')
      expect(seen.puts).toBeGreaterThan(0)
      expect(overlay?.hidden).toBe(true)
      expect([overlay?.width, overlay?.height]).toEqual([1, 1])
      expect(pending.size).toBe(0)
      const painted = seen.paints
      for (const e of ['wheel', 'keydown', 'focus', 'touchmove']) win.dispatchEvent(new win.Event(e))
      await frames(60)
      expect(seen.paints).toBe(painted)
      expect(pending.size).toBe(0)
      await render(0.8)
      await frames(30)
      expect(layer?.dataset.frost).toBeUndefined()
      expect(overlay?.hidden).toBe(false)
      expect(overlay?.width).toBeGreaterThan(1)
      expect(seen.paints).toBeGreaterThan(painted)
      await render(0)
      await frames(240)
      expect(win.document.querySelector('.snow-heaps canvas')).toBe(heaps)
      expect(pending.size).toBe(0)
      expect(overlay?.hidden).toBe(true)
      expect([overlay?.width, overlay?.height]).toEqual([1, 1])
      // No new snowfall is needed to send out the snowblower.
      const button = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      button?.click()
      await frames(6)
      expect(button?.dataset.clearing).toBe('1')
      await frames(2500, 1000 / 30)
      expect(button?.dataset.clearing).toBeUndefined()
      expect(pending.size).toBe(0)
      expect(overlay?.hidden).toBe(true)
      expect([overlay?.width, overlay?.height]).toEqual([1, 1])
    } finally {
      await unmount()
    }
  })

  test('the mouse over a dry winter brings back no picture the layer over the window held before (#1636)', async () => {
    // As Chromium does it with a desynchronized canvas: a new size alone changes nothing on the screen,
    // the last picture stays until something is drawn on a canvas that has pixels.
    const proto = win.HTMLCanvasElement.prototype
    const get = proto.getContext
    let onScreen = [0, 0]
    proto.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      const ctx = Reflect.apply(get, this, args)
      if (!this.classList.contains('snow-canvas')) return ctx
      return new Proxy(ctx as object, {
        get: (target, key) => {
          if (key === 'clearRect' && this.width && this.height) onScreen = [this.width, this.height]
          return Reflect.get(target, key)
        },
      })
    } as typeof get
    try {
      const { render, unmount } = await mount(1, 16)
      try {
        await frames(30)
        expect(onScreen[0]).toBeGreaterThan(1)
        await render(0)
        await frames(240)
        const overlay = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        expect(overlay?.hidden).toBe(true)
        const boardEl = win.document.getElementById('board') as HTMLElement
        for (const x of [600, 620]) point('pointermove', boardEl, x, 500)
        expect(overlay?.hidden).toBe(false)
        expect(onScreen).toEqual([1, 1])
      } finally {
        await unmount()
      }
    } finally {
      proto.getContext = get
    }
  })

  test('touch scrolling a dry winter leaves the animation asleep, including with reduced motion (#1260, #1262)', async () => {
    for (const reduced of [false, true]) {
      page.phone = true
      page.reducedMotion = reduced
      const { render, unmount } = await mount(0, 16)
      try {
        await frames(90)
        const before = counts.frames
        const overlay = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        if (!overlay) throw new Error('missing winter overlay')
        const mutations = new win.MutationObserver(() => {})
        mutations.observe(overlay, { attributes: true })
        for (let y = 240; y > 120; y -= 10) {
          const event = new win.MouseEvent('pointermove', { clientX: 20, clientY: y })
          Object.defineProperty(event, 'pointerType', { value: 'touch' })
          win.dispatchEvent(event)
          win.dispatchEvent(new win.Event('touchmove'))
        }
        const changed = mutations.takeRecords()
        mutations.disconnect()
        expect(changed.length).toBe(0)
        expect(counts.frames).toBe(before)
        expect(overlay.width).toBe(1)
        await render(1)
        await frames(20)
        expect(overlay.width).toBeGreaterThan(1)
        const painted = seen.paints
        await render(0)
        await frames(600)
        expect(overlay.width).toBe(1)
        // Only the one that takes the last picture off the screen (#1636).
        expect(seen.paints).toBe(painted + 1)
        expect(pending.size).toBe(0)
      } finally {
        await unmount()
        page.reducedMotion = false
        page.phone = false
      }
    }
  })

  test('winter takes no layout space or taps even when the phone did not load snow.css (#1262)', async () => {
    // This document deliberately has no stylesheet. A page-sized canvas in normal flow would
    // push the board down and make each ResizeObserver measurement taller than the previous one.
    const { unmount } = await mount()
    try {
      for (const selector of ['.snow-layer', '.snow-frog-stage']) {
        const el = win.document.querySelector<HTMLElement>(selector)
        expect(el?.style.height).toBe('0px')
        expect(el?.style.pointerEvents).toBe('none')
      }
      for (const selector of ['.snow-heaps', '.snow-icicles', '.snow-frog-track']) {
        const el = win.document.querySelector<HTMLElement>(selector)
        expect(el?.style.position).toBe('absolute')
        expect(el?.style.overflow).toBe('hidden')
      }
      expect(win.document.querySelector<HTMLElement>('.snow-canvas')?.style.position).toBe('fixed')
    } finally {
      await unmount()
    }
  })

  test('the layer over the window is shown as wide as it is drawn, the scroll bar with it (#1636)', async () => {
    // 100% of a fixed layer ends at the scroll bar, window.innerWidth and 100vw do not.
    const { unmount } = await mount()
    try {
      const overlay = win.document.querySelector<HTMLCanvasElement>('.snow-canvas')
      expect(overlay?.width).toBe(win.innerWidth)
      expect(overlay?.style.width).toBe('100vw')
    } finally {
      await unmount()
    }
  })

  test('touch screens keep transparent snow layers in the page compositor even in full winter (#1262)', async () => {
    const proto = win.HTMLCanvasElement.prototype
    const get = proto.getContext
    const contexts: CanvasRenderingContext2DSettings[] = []
    proto.getContext = function (this: HTMLCanvasElement, name: string, opts?: CanvasRenderingContext2DSettings) {
      if (this.closest('.snow-layer')) contexts.push(opts ?? {})
      return Reflect.apply(get, this, [name, opts])
    } as typeof get
    page.phone = true
    win.localStorage.setItem(SNOW_FULL_KEY, '1')
    try {
      const { unmount } = await mount()
      try {
        expect(contexts.length).toBe(3)
        for (const opts of contexts) {
          expect(opts.desynchronized).not.toBe(true)
          expect(opts.alpha).not.toBe(false)
        }
      } finally {
        await unmount()
      }
    } finally {
      proto.getContext = get
      page.phone = false
      win.localStorage.removeItem(SNOW_FULL_KEY)
    }
  })

  test('touch winter reuses its three surfaces and retires the last frame when the weather clears (#1262)', async () => {
    const proto = win.HTMLCanvasElement.prototype
    const surfaces = new Map<HTMLCanvasElement, HTMLCanvasElement>()
    const transfer = Object.getOwnPropertyDescriptor(proto, 'transferControlToOffscreen')
    const drawing = Object.getOwnPropertyDescriptor(win, 'OffscreenCanvasRenderingContext2D')
    Object.defineProperty(win, 'OffscreenCanvasRenderingContext2D', { configurable: true, value: class {} })
    Object.defineProperty(proto, 'transferControlToOffscreen', {
      configurable: true,
      value(this: HTMLCanvasElement) {
        expect(surfaces.has(this)).toBe(false)
        const surface = win.document.createElement('canvas')
        surface.className = this.className
        surfaces.set(this, surface)
        return surface
      },
    })
    page.phone = true
    try {
      const { setIciclesEnabled } = await import('../../web/src/state/snow.ts')
      const { unmount, render, settle } = await mount(0, 16)
      try {
        await frames(80)
        expect(surfaces.size).toBe(3)
        expect(seen.puts).toBeGreaterThan(0)
        for (const cls of ['.snow-heaps', '.snow-icicles']) {
          const el = win.document.querySelector<HTMLCanvasElement>(`${cls} canvas`)
          if (!el) throw new Error(cls)
          expect(el.style.width).toBe('1000px')
          expect(el.width).toBe(300) // No direct resize of the placeholder after transfer.
          expect(surfaces.get(el)?.width).toBe(1000)
        }
        const sky = win.document.querySelector<HTMLCanvasElement>('.snow-canvas')
        const ice = win.document.querySelector<HTMLCanvasElement>('.snow-icicles canvas')
        if (!sky || !ice) throw new Error('missing winter canvases')
        const overlay = surfaces.get(sky)
        expect([overlay?.width, overlay?.height]).toEqual([1, 1])
        await render(1)
        await frames(10)
        expect(overlay?.width).toBeGreaterThan(1)
        expect(sky.hidden).toBe(false)
        await render(0)
        await frames(600)
        expect(surfaces.size).toBe(3)
        expect(sky.hidden).toBe(true)
        expect([overlay?.width, overlay?.height]).toEqual([1, 1])
        await act(async () => setIciclesEnabled(false))
        await settle()
        expect([surfaces.get(ice)?.width, surfaces.get(ice)?.height]).toEqual([1, 1])
        await act(async () => setIciclesEnabled(true))
        await settle()
        expect(surfaces.get(ice)?.width).toBe(1000)
      } finally {
        await unmount()
        win.localStorage.removeItem(ICICLES_KEY)
      }
      page.phone = false
      const desktop = await mount()
      await desktop.unmount()
      expect(surfaces.size).toBe(3)
    } finally {
      page.phone = false
      if (transfer) Object.defineProperty(proto, 'transferControlToOffscreen', transfer)
      else Reflect.deleteProperty(proto, 'transferControlToOffscreen')
      if (drawing) Object.defineProperty(win, 'OffscreenCanvasRenderingContext2D', drawing)
      else Reflect.deleteProperty(win, 'OffscreenCanvasRenderingContext2D')
    }
  })

  test('a phone gets the light winter with fewer canvas pixels, and the settings bring the full one back (#1206)', async () => {
    const screen = win as unknown as { devicePixelRatio: number }
    const root = win.document.documentElement
    page.phone = true
    screen.devicePixelRatio = 3
    try {
      const { settle, unmount } = await mount()
      try {
        const { setSnowFull } = await import('../../web/src/state/snow.ts')
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        const ice = win.document.querySelector<HTMLCanvasElement>('.snow-icicles > canvas')
        expect(root.getAttribute('data-snow-light')).toBe('1')
        // Over the window one canvas pixel to a CSS pixel, whatever the screen has; ice fits ICE_LIGHT_MAX_PIXELS.
        const view = [win.innerWidth, win.innerHeight]
        expect([flakes?.width, flakes?.height]).toEqual(view)
        expect(ice?.width).toBe(1000)
        expect((ice?.width ?? 0) * (ice?.height ?? 0)).toBeLessThanOrEqual(1_200_000)

        // The full winter asked for in the settings comes at once, at the screen's density (2 at most).
        await act(async () => {
          setSnowFull(true)
        })
        await settle()
        expect(win.localStorage.getItem(SNOW_FULL_KEY)).toBe('1')
        expect(root.hasAttribute('data-snow-light')).toBe(false)
        expect([flakes?.width, flakes?.height]).toEqual(view.map(px => px * 2))
        expect(ice?.width).toBe(1000)

        // And the light one asked for is the light one on any computer.
        page.phone = false
        await act(async () => {
          setSnowFull(false)
        })
        await settle()
        expect(root.getAttribute('data-snow-light')).toBe('1')
        expect([flakes?.width, flakes?.height]).toEqual(view)
      } finally {
        await unmount()
      }
      expect(root.hasAttribute('data-snow-light')).toBe(false)
    } finally {
      page.phone = false
      screen.devicePixelRatio = 1
      win.localStorage.removeItem(SNOW_FULL_KEY)
    }
  })

  test('reduced motion keeps the same static flake picture across board measurements', async () => {
    page.reducedMotion = true
    const { settle, unmount } = await mount()
    const height = win.innerHeight
    try {
      await frames(50)
      const before = seen.paints
      page.shift = 42
      win.dispatchEvent(new win.Event('resize'))
      await settle()
      expect(seen.paints).toBe(before)
      Object.assign(win, { innerHeight: height + 100 })
      win.dispatchEvent(new win.Event('resize'))
      await settle()
      expect(seen.paints).toBe(before + 1)
    } finally {
      Object.assign(win, { innerHeight: height })
      page.shift = 0
      page.reducedMotion = false
      await unmount()
    }
  })

  test('a light touch scroll commits no new flake frames, then resumes smoothly (#1215)', async () => {
    page.phone = true
    const { unmount } = await mount()
    try {
      await frames(60)
      seen.paints = 0
      const reads = counts.rect + counts.offset
      for (let i = 1; i <= 60; i++) {
        Object.assign(win, { scrollY: i * 2 })
        await frames(1)
      }
      expect(seen.paints).toBe(0)
      expect(counts.rect + counts.offset).toBe(reads)
      await frames(66)
      expect(seen.paints).toBeGreaterThanOrEqual(29)
      expect(seen.paints).toBeLessThanOrEqual(31)
    } finally {
      await unmount()
      Object.assign(win, { scrollY: 0 })
      page.phone = false
    }
  })

  test('one card moving between columns can shorten and lengthen the board without rebuilding either layer', async () => {
    const { settle, unmount } = await mount()
    try {
      const ice = win.document.querySelector<HTMLCanvasElement>('.snow-icicles canvas')
      const heap = win.document.querySelector<HTMLCanvasElement>('.snow-heaps canvas')
      if (!ice || !heap) throw new Error('Expected both layers')
      const initial = [ice.height, heap.height]
      for (const h of [760, 900, 790, 900]) {
        page.height = h
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        expect([ice.height, heap.height]).toEqual(initial)
        expect(heap.parentElement?.style.height).toBe(`${Math.max(h, win.innerHeight) - 48}px`)
      }
    } finally {
      page.height = 900
      await unmount()
    }
  })

  test('a tall board keeps bounded, aligned heaps and ice and can jump to the floor without re-reading layout (#1068)', async () => {
    page.height = 8000
    const { unmount } = await mount()
    try {
      await frames(60)
      const heap = win.document.querySelector<HTMLCanvasElement>('.snow-heaps canvas')
      const ice = win.document.querySelector<HTMLCanvasElement>('.snow-icicles canvas')
      if (!heap || !ice) throw new Error('Expected both layers')
      expect(heap.height).toBeLessThan(page.height / 2)
      expect(ice.height).toBeLessThan(page.height / 2)
      const size = [heap.width, heap.height, ice.width, ice.height]
      const reads = counts.offset + counts.rect
      for (const y of [1100, 2600, 7000, page.height - win.innerHeight, 5420, 0]) {
        Object.assign(win, { scrollY: y })
        await frames(2)
        const top = Number.parseInt(heap.style.transform.slice('translateY('.length) || '0', 10) + 48
        expect(ice.style.transform).toBe(heap.style.transform)
        expect(top).toBeLessThanOrEqual(Math.max(48, y))
        expect(top + heap.height).toBeGreaterThanOrEqual(y + win.innerHeight)
        expect([heap.width, heap.height, ice.width, ice.height]).toEqual(size)
      }
      expect(counts.rect + counts.offset).toBe(reads)
    } finally {
      await unmount()
      page.height = 900
      Object.assign(win, { scrollY: 0 })
    }
  })

  test('a 40 Hz screen keeps its snow: its frames say the computer keeps up, though the drawings are 50 ms apart (#1065)', async () => {
    const { unmount } = await mount()
    try {
      await frames(400, 25)
      expect(win.document.documentElement.hasAttribute('data-snow-rest')).toBe(false)
      expect(pending.size).toBe(1)
    } finally {
      await unmount()
    }
  })

  test('the heaps are a layer of the page, only the flakes are a canvas over the window', async () => {
    const { unmount } = await mount()
    try {
      const layer = win.document.querySelector('.snow-layer')
      expect(layer?.getAttribute('aria-hidden')).toBe('true')
      expect(layer?.querySelector('.snow-heaps > canvas')).not.toBeNull()
      expect(layer?.querySelector('.snow-icicles > canvas')).not.toBeNull()
      expect(layer?.querySelector(':scope > canvas.snow-canvas')).not.toBeNull()
      expect(win.document.documentElement.getAttribute('data-snow')).not.toBeNull()
    } finally {
      await unmount()
    }
  })

  /**
   * The page with the snow's own stylesheet in it, and a browser that draws: an Image that loads
   * what it is given (or fails to), a canvas that becomes a blob, addresses that are made and let go.
   */
  function frostPage(opts: { stylesheet?: boolean; draws?: boolean; held?: boolean } = {}) {
    const style = win.document.createElement('style')
    if (opts.stylesheet !== false) {
      style.textContent = readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8')
    }
    win.document.head.append(style)
    const asked: string[] = []
    const made: string[] = []
    const gone: string[] = []
    // Pictures that wait for the test to let them load.
    const waiting: (() => void)[] = []
    let held = opts.held === true
    const image = Object.getOwnPropertyDescriptor(g, 'Image')
    const { createObjectURL, revokeObjectURL } = URL
    const toBlob = win.HTMLCanvasElement.prototype.toBlob
    g.Image = class {
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      set src(url: string) {
        asked.push(decodeURIComponent(url.slice(url.indexOf(',') + 1)))
        const load = () => (opts.draws === false ? this.onerror?.() : this.onload?.())
        if (held) waiting.push(load)
        else queueMicrotask(load)
      }
    }
    // A picture's address ends in the pixels of the canvas it was drawn on.
    const pixels = new WeakMap<Blob, string>()
    win.HTMLCanvasElement.prototype.toBlob = function (this: HTMLCanvasElement, done: (blob: Blob | null) => void) {
      const blob = new Blob(['frost'])
      pixels.set(blob, `${this.width}x${this.height}`)
      done(blob)
    }
    URL.createObjectURL = (blob: Blob) => {
      made.push(`blob:frost-${made.length + 1}-${pixels.get(blob)}`)
      return made[made.length - 1] ?? ''
    }
    URL.revokeObjectURL = (url: string) => {
      gone.push(url)
    }
    return {
      asked,
      made,
      gone,
      /** Lets the pictures that wait load, and those after them. */
      release() {
        held = false
        for (const load of waiting.splice(0)) load()
      },
      /** The pictures each state's rule holds now. */
      rules(): Record<string, string[]> {
        const held: Record<string, string[]> = {}
        for (const rule of Array.from(style.sheet?.cssRules ?? [])) {
          const decl = (rule as CSSStyleRule).style
          const kind = decl?.getPropertyValue('--snow-frost').trim()
          if (kind)
            held[kind] = [...decl.getPropertyValue('background-image').matchAll(/url\("([^"]+)"\)/g)].map(
              m => m[1] ?? '',
            )
        }
        return held
      },
      /** The pixels of the pictures asked for, in the order they were. */
      sizes: (from = 0): string[] =>
        asked.slice(from).map(
          svg =>
            svg
              .match(/^<svg[^>]* width="(\d+)" height="(\d+)"/)
              ?.slice(1)
              .join('x') ?? '',
        ),
      undo() {
        style.remove()
        if (image) Object.defineProperty(g, 'Image', image)
        else delete g.Image
        URL.createObjectURL = createObjectURL
        URL.revokeObjectURL = revokeObjectURL
        win.HTMLCanvasElement.prototype.toBlob = toBlob
      },
    }
  }

  const wait = (ms: number): Promise<void> =>
    act(async () => {
      await new Promise(r => setTimeout(r, ms))
    })

  test("each state's frost is drawn into pictures, as many pixels wide as a card, and written into its rule (#1067)", async () => {
    const frost = frostPage()
    try {
      const { settle, unmount } = await mount()
      try {
        await settle()
        const rules = frost.rules()
        expect(Object.keys(rules)).toEqual(['me', 'ext', 'idle', 'idle-compact'])
        // Four pictures a state, each its own, in the order the stylesheet lays them.
        expect(Object.values(rules).flat()).toEqual(frost.made)
        expect(frost.made).toHaveLength(16)
        // The corners and the edge tiles keep their px; the idle frost spans the 260 px of a card here.
        const sizes = frost.sizes()
        expect(sizes.slice(0, 4)).toEqual(['46x26', '46x26', '46x26', '46x26'])
        expect(sizes.slice(4, 8)).toEqual(['320x11', '320x11', '12x128', '12x128'])
        expect(sizes.slice(8, 12)).toEqual(['260x24', '260x24', '68x104', '68x104'])
        expect(sizes.slice(12, 14)).toEqual(['260x11', '260x11'])
        // The crystals of the light theme.
        expect(frost.asked.every(svg => svg.includes('feTurbulence') && svg.includes('#5a88c4'))).toBe(true)
        expect(frost.gone).toEqual([])
      } finally {
        await unmount()
      }
      // Snow off: the rules are as the stylesheet has them, and every picture is let go.
      expect(Object.values(frost.rules()).flat()).toEqual([])
      expect(frost.gone.toSorted()).toEqual(frost.made.toSorted())
    } finally {
      frost.undo()
    }
  })

  test('a denser screen, then the other theme: the pictures are drawn anew once the page holds still, and the old ones let go (#1067)', async () => {
    const frost = frostPage()
    // The component asks the window how dense the screen is.
    const screen = win as unknown as { devicePixelRatio: number }
    try {
      const { settle, unmount } = await mount()
      try {
        await settle()
        const first = [...frost.made]
        expect(first).toHaveLength(16)
        screen.devicePixelRatio = 2
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        // Not at once: a window being dragged would have them drawn at every width on its way.
        expect(frost.made).toHaveLength(16)
        await wait(230)
        expect(frost.made).toHaveLength(32)
        const dense = frost.sizes(16)
        expect(dense.slice(0, 4)).toEqual(['92x52', '92x52', '92x52', '92x52'])
        expect(dense.slice(4, 6)).toEqual(['640x22', '640x22'])
        // The card is 520 pixels wide now.
        expect(dense.slice(8, 10)).toEqual(['520x48', '520x48'])
        expect(Object.values(frost.rules()).flat()).toEqual(frost.made.slice(16))
        expect(frost.gone.toSorted()).toEqual(first.toSorted())

        // The other theme does not wait: a card would wear the wrong one's crystals meanwhile.
        win.document.documentElement.dataset.theme = 'dark'
        await settle()
        expect(frost.made).toHaveLength(48)
        expect(frost.asked.slice(32).every(svg => svg.includes('#e8f2ff') && !svg.includes('#5a88c4'))).toBe(true)
        expect(frost.sizes(32)).toEqual(dense)
        expect(Object.values(frost.rules()).flat()).toEqual(frost.made.slice(32))
      } finally {
        screen.devicePixelRatio = 1
        delete win.document.documentElement.dataset.theme
        await unmount()
      }
      expect(frost.gone.toSorted()).toEqual(frost.made.toSorted())
    } finally {
      frost.undo()
    }
  })

  test('pictures half drawn when the snow is put away are let go, and no rule gets them (#1067)', async () => {
    const frost = frostPage({ held: true })
    try {
      const { settle, unmount } = await mount()
      await settle()
      // The first picture is asked for and has not loaded.
      expect(frost.asked).toHaveLength(1)
      await unmount()
      frost.release()
      await settle()
      expect(frost.made.length).toBeGreaterThan(0)
      expect(frost.gone.toSorted()).toEqual(frost.made.toSorted())
      expect(Object.values(frost.rules()).flat()).toEqual([])
      // It stopped at the state it was drawing.
      expect(frost.asked).toHaveLength(4)
    } finally {
      frost.undo()
    }
  })

  test('a width that moves on while the pictures are drawn: only the last ones reach the rules (#1067)', async () => {
    const frost = frostPage({ held: true })
    const screen = win as unknown as { devicePixelRatio: number }
    try {
      const { settle, unmount } = await mount()
      try {
        await settle()
        expect(frost.asked).toHaveLength(1)
        // Drawn once already, so the next ones wait for the page to hold still; the first never load in time.
        screen.devicePixelRatio = 2
        win.dispatchEvent(new win.Event('resize'))
        await wait(230)
        frost.release()
        await wait(30)
        const held = Object.values(frost.rules()).flat()
        expect(held).toHaveLength(16)
        // What the rules hold is the denser screen's: the first state's corners have four pixels a px.
        expect(held.slice(0, 4).map(url => url.split('-').pop())).toEqual(['92x52', '92x52', '92x52', '92x52'])
        expect(held.slice(8, 10).map(url => url.split('-').pop())).toEqual(['520x48', '520x48'])
        // The state the first run was at when it was overtaken is let go, and nothing else of it was drawn.
        const overtaken = frost.made.filter(url => !held.includes(url))
        expect(overtaken.map(url => url.split('-').pop())).toEqual(['46x26', '46x26', '46x26', '46x26'])
        expect(frost.gone.toSorted()).toEqual(overtaken.toSorted())
      } finally {
        screen.devicePixelRatio = 1
        await unmount()
      }
      expect(frost.gone.toSorted()).toEqual(frost.made.toSorted())
    } finally {
      frost.undo()
    }
  })

  test('a browser that cannot draw the pictures, a page without the stylesheet: the cards stay as written and nothing is left behind (#1067)', async () => {
    const blind = frostPage({ draws: false })
    try {
      const { settle, unmount } = await mount()
      try {
        await settle()
        // It tried each state once, and gave each up at its first picture.
        expect(blind.asked).toHaveLength(4)
        expect(blind.made).toEqual([])
        expect(Object.values(blind.rules()).flat()).toEqual([])
        expect(win.document.querySelector('.snow-layer')).not.toBeNull()
      } finally {
        await unmount()
      }
    } finally {
      blind.undo()
    }
    const bare = frostPage({ stylesheet: false })
    try {
      const { settle, unmount } = await mount()
      try {
        await settle()
        win.dispatchEvent(new win.Event('resize'))
        await wait(230)
        expect(bare.asked).toEqual([])
        expect(bare.made).toEqual([])
      } finally {
        await unmount()
      }
    } finally {
      bare.undo()
    }
  })

  test('the frog-on-snowblower button mounts only with snow on, sits outside aria-hidden, and drives to clear on click (#1088)', async () => {
    const { setSnowEnabled } = await import('../../web/src/state/snow.ts')
    const { settle, unmount } = await mount()
    try {
      const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      expect(btn).not.toBeNull()
      expect(btn?.getAttribute('aria-label')).toBeTruthy()
      expect(btn?.closest('[aria-hidden="true"]')).toBeNull()
      expect(btn?.querySelector('svg')).not.toBeNull()
      expect(counts.scrollListeners).toBe(0)

      await frames(30)
      const homeTransform = btn?.style.transform ?? ''
      expect(homeTransform).toContain('translate3d(')
      const putsBefore = seen.puts

      await act(async () => {
        btn?.click()
      })
      expect(btn?.dataset.clearing).toBe('1')

      // Advance ~40 frames (midpoint of drive), check movement & tile redraws, then finish return.
      await frames(40)
      expect(btn?.style.transform).not.toBe(homeTransform)
      expect(seen.puts).toBeGreaterThan(putsBefore)

      await frames(260)
      expect(btn?.dataset.clearing).toBeUndefined()
      expect(btn?.style.transform).toContain(homeTransform.split(' ')[0] ?? '')

      // Turning snow off removes the frog button immediately.
      await act(async () => {
        setSnowEnabled(false)
      })
      await settle()
      expect(win.document.querySelector('button.snow-frog')).toBeNull()
    } finally {
      win.localStorage.setItem(SNOW_KEY, '1')
      await unmount()
    }
  })

  test('the frog stays at the end of a long board when the panel folds or opens, in both themes and on a phone (#1220)', async () => {
    const html = win.document.documentElement
    const theme = html.getAttribute('data-theme')
    /** The board laid out `w` px wide and `h` px long, measured as after a fold: a width change settles first. */
    const lay = async (w: number, h: number, settle: () => Promise<void>) => {
      page.width = w
      page.height = h
      win.dispatchEvent(new win.Event('resize'))
      await settle()
      await act(async () => {
        await new Promise(r => setTimeout(r, 200))
      })
      await settle()
    }
    const frogAt = () => {
      const btn = win.document.querySelector<HTMLElement>('button.snow-frog')
      return Number(/translate3d\((-?[\d.]+)px/.exec(btn?.style.transform ?? '')?.[1] ?? Number.NaN)
    }
    try {
      for (const look of ['dark', 'light']) {
        html.setAttribute('data-theme', look)
        page.width = 1290
        page.height = 7000
        const { settle, unmount } = await mount()
        try {
          const stage = win.document.querySelector<HTMLElement>('.snow-frog-stage')
          const track = win.document.querySelector<HTMLElement>('.snow-frog-track')
          // The panel open: the board beside it, 7000 px long.
          await lay(1290, 7000, settle)
          expect(stage?.hidden).toBe(false)
          const open = frogAt()
          // The panel folded on a 2400 px window: the board widens past what the grid may cover
          // (MAX_CELLS), the frog keeps to its right end at the page's end all the same.
          await lay(2340, 7000, settle)
          expect(stage?.hidden).toBe(false)
          expect(track?.style.width).toBe('2340px')
          expect(track?.style.height).toBe(`${7000 - 48}px`)
          const home = frogAt()
          expect(home - open).toBe(2340 - 1290)
          // No drifts to clear there: a click makes it wave where it stands, and it is idle again.
          const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
          await act(async () => {
            btn?.click()
          })
          expect(btn?.dataset.egg).toBe('wave')
          expect(btn?.dataset.clearing).toBe('1')
          await frames(30)
          expect(frogAt()).toBe(home)
          await frames(120)
          expect(btn?.dataset.clearing).toBeUndefined()
          expect(btn?.dataset.egg).toBeUndefined()
          expect(frogAt()).toBe(home)
          // And opened again.
          await lay(1290, 7000, settle)
          expect(stage?.hidden).toBe(false)
          expect(frogAt()).toBe(open)
          // A phone: one column, 20000 px long.
          await lay(390, 20_000, settle)
          expect(stage?.hidden).toBe(false)
          expect(track?.style.height).toBe(`${20_000 - 48}px`)
        } finally {
          await unmount()
        }
      }
    } finally {
      page.width = 1000
      page.height = 900
      if (theme === null) html.removeAttribute('data-theme')
      else html.setAttribute('data-theme', theme)
    }
  })

  test('clearing drives multiple passes back and forth, ignores extra clicks, and never triggers easter eggs while idle (#1092)', async () => {
    const realRand = Math.random
    // Force 'none' easter egg so timing is exact and verify idle never shows any egg.
    Math.random = () => 0.95
    const { unmount } = await mount()
    try {
      const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      const snowman = win.document.querySelector<HTMLElement>('.snow-frog-snowman')
      const beanie = win.document.querySelector<SVGGElement>('.snow-frog-beanie')
      const armWave = win.document.querySelector<SVGGElement>('.snow-frog-arm-wave')
      expect(btn).not.toBeNull()
      expect(snowman?.hidden).toBe(true)
      expect(beanie?.style.display).toBe('none')
      expect(armWave?.style.display).toBe('none')

      await frames(30)
      expect(btn?.dataset.egg).toBeUndefined()

      await act(async () => {
        btn?.click()
      })
      expect(btn?.dataset.clearing).toBe('1')

      // Sample scaleX sign across the multi-pass drive: Pass 1 faces left (+), Pass 2 turns & faces right (-).
      let sawLeftPass = false
      let sawRightPass = false
      let clickedMidClear = false
      for (let step = 0; step < 30; step++) {
        await frames(10)
        const m = btn?.style.transform.match(/scale\(([-\d.]+),\s*([-\d.]+)\)/)
        if (m) {
          const sx = Number(m[1])
          if (sx > 0.7) sawLeftPass = true
          if (sx < -0.7) {
            sawRightPass = true
            if (!clickedMidClear) {
              clickedMidClear = true
              await act(async () => {
                btn?.click()
              })
              expect(btn?.dataset.clearing).toBe('1')
            }
          }
        }
        if (btn?.dataset.clearing === undefined) break
      }

      expect(sawLeftPass).toBe(true)
      expect(sawRightPass).toBe(true)
      expect(btn?.dataset.clearing).toBeUndefined()
      expect(btn?.dataset.egg).toBeUndefined()
    } finally {
      Math.random = realRand
      await unmount()
    }
  })

  test('easter eggs (snowman, wave, beanie) appear only after a clear with reduced motion off (#1092)', async () => {
    const realRand = Math.random
    try {
      for (const [roll, expectedEgg] of [
        [0.01, 'snowman'],
        [0.1, 'wave'],
        [0.17, 'beanie'],
      ] as const) {
        Math.random = () => roll
        const { unmount } = await mount()
        try {
          const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
          await frames(10)
          await act(async () => {
            btn?.click()
          })
          // Run until clear finishes (for 'wave', capture dataset.egg mid-wave too).
          let sawEgg = false
          for (let i = 0; i < 45; i++) {
            await frames(10)
            if (btn?.dataset.egg === expectedEgg) {
              sawEgg = true
              if (expectedEgg === 'snowman') {
                expect(win.document.querySelector<HTMLElement>('.snow-frog-snowman')?.hidden).toBe(false)
              } else if (expectedEgg === 'beanie') {
                expect(win.document.querySelector<SVGGElement>('.snow-frog-beanie')?.style.display).toBe('')
              } else if (expectedEgg === 'wave') {
                expect(win.document.querySelector<SVGGElement>('.snow-frog-arm-wave')?.style.display).toBe('')
              }
            }
            if (btn?.dataset.clearing === undefined && expectedEgg !== 'wave') break
          }
          expect(sawEgg).toBe(true)
          if (expectedEgg === 'wave') {
            expect(btn?.dataset.clearing).toBeUndefined()
            expect(btn?.dataset.egg).toBeUndefined()
          }
        } finally {
          await unmount()
        }
      }

      // Reduced motion never triggers moving/pop easter eggs even with a low random roll.
      page.reducedMotion = true
      Math.random = () => 0.01
      const { unmount } = await mount()
      try {
        await frames(10)
        const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
        await act(async () => {
          btn?.click()
        })
        await wait(320)
        expect(btn?.dataset.egg).toBeUndefined()
        expect(win.document.querySelector<HTMLElement>('.snow-frog-snowman')?.hidden).toBe(true)
        expect(win.document.querySelector<SVGGElement>('.snow-frog-beanie')?.style.display).toBe('none')
        expect(win.document.querySelector<SVGGElement>('.snow-frog-arm-wave')?.style.display).toBe('none')
      } finally {
        page.reducedMotion = false
        await unmount()
      }
    } finally {
      Math.random = realRand
    }
  })

  test('under prefers-reduced-motion, clicking the frog fades out floor snow without driving (#1088)', async () => {
    page.reducedMotion = true
    const { settle, unmount } = await mount()
    try {
      await frames(60)
      const btn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      expect(btn).not.toBeNull()
      const homeTransform = btn?.style.transform ?? ''
      const putsBefore = seen.puts

      await act(async () => {
        btn?.click()
      })
      expect(btn?.dataset.clearing).toBeUndefined()
      expect(btn?.style.transform).toBe(homeTransform)

      // Fade timer steps through ~250ms; drain any queued rAFs.
      await wait(320)
      await frames(10)
      expect(seen.puts).toBeGreaterThan(putsBefore)
      expect(btn?.style.transform).toBe(homeTransform)
      await settle()
    } finally {
      page.reducedMotion = false
      await unmount()
    }
  })

  test('the frog button label localizes via I18nProvider and falls back cleanly outside it (#1088)', async () => {
    win.localStorage.setItem(SNOW_KEY, '1')
    const { createRoot } = await import('react-dom/client')
    const { I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx')
    const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
    const host = win.document.getElementById('snow')
    if (!host) throw new Error('no host')
    const rootRu = createRoot(host)
    try {
      await act(async () => {
        rootRu.render(
          <I18nProvider lang="ru">
            <BoardContext.Provider value={board()}>
              <SnowCanvas />
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      const btnRu = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      expect(btnRu?.getAttribute('aria-label')).toBe('Убрать снег внизу')
      expect(btnRu?.getAttribute('title')).toBe('Убрать снег внизу')
    } finally {
      await act(async () => {
        rootRu.unmount()
      })
    }

    const rootEn = createRoot(host)
    try {
      await act(async () => {
        rootEn.render(
          <I18nProvider lang="en">
            <BoardContext.Provider value={board()}>
              <SnowCanvas />
            </BoardContext.Provider>
          </I18nProvider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      const btnEn = win.document.querySelector<HTMLButtonElement>('button.snow-frog')
      expect(btnEn?.getAttribute('aria-label')).toBe('Clear floor snow')
    } finally {
      await act(async () => {
        rootEn.unmount()
      })
    }
  })
})

describe('snow cost optimizations (#1072)', () => {
  test('flight reads inline translate3d transforms without calling getComputedStyle and falls back otherwise', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div class="card"></div></body></html>', {
      url: 'http://localhost/',
    })
    const card = dom.window.document.querySelector<HTMLElement>('.card')
    if (!card) throw new Error('missing card')

    const g = globalThis as Record<string, unknown>
    const prevComputed = Object.getOwnPropertyDescriptor(g, 'getComputedStyle')
    const prevMatrix = Object.getOwnPropertyDescriptor(g, 'DOMMatrixReadOnly')
    let computedCalls = 0
    Object.defineProperty(g, 'getComputedStyle', {
      configurable: true,
      writable: true,
      value: (el: HTMLElement) => {
        computedCalls++
        return { transform: el.dataset.computedTransform ?? 'none' }
      },
    })
    Object.defineProperty(g, 'DOMMatrixReadOnly', {
      configurable: true,
      writable: true,
      value: class {
        m41 = 0
        m42 = 0
        constructor(value: string) {
          const m = value.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([-\d.]+),\s*([-\d.]+)\)/)
          if (m) {
            this.m41 = Number(m[1])
            this.m42 = Number(m[2])
          }
        }
      },
    })

    try {
      const { flight } = await import('../../web/src/components/SnowCanvas.tsx')

      // Not moving: returns zero without calling getComputedStyle.
      card.style.transform = 'translate3d(40px, -20px, 0px)'
      expect(flight(card)).toEqual({ slide: 0, lift: 0 })
      expect(computedCalls).toBe(0)

      // Inline translate3d while moving: hits fast path with zero getComputedStyle calls.
      card.classList.add('moving')
      expect(flight(card)).toEqual({ slide: 40, lift: -20 })
      expect(computedCalls).toBe(0)

      card.style.transform = 'translate3d(-12.5px, 3e1px, 0px)'
      expect(flight(card)).toEqual({ slide: -12.5, lift: 30 })
      expect(computedCalls).toBe(0)

      // Non-translate3d transform falls back to getComputedStyle + DOMMatrixReadOnly.
      card.style.transform = 'scale(1.02)'
      card.dataset.computedTransform = 'matrix(1, 0, 0, 1, 18, -9)'
      expect(flight(card)).toEqual({ slide: 18, lift: -9 })
      expect(computedCalls).toBe(1)

      card.style.transform = ''
      card.dataset.computedTransform = 'none'
      expect(flight(card)).toEqual({ slide: 0, lift: 0 })
      expect(computedCalls).toBe(2)
    } finally {
      if (prevComputed) Object.defineProperty(g, 'getComputedStyle', prevComputed)
      else delete g.getComputedStyle
      if (prevMatrix) Object.defineProperty(g, 'DOMMatrixReadOnly', prevMatrix)
      else delete g.DOMMatrixReadOnly
    }
  })
})

describe('winter icicles layer, toggle, hit-testing, and localization (#1197)', () => {
  test('icicles layer is pointer-events none, card clicks still fire, clicking an icicle pixel snaps it, and the software paint cap holds', async () => {
    // Pick a card id whose ice (the card asleep six hours, #1203) hangs an icicle of 30+ px at width 260.
    const coldSince = Date.now() - 6 * 3_600_000
    const level = coldLevel('done', coldSince, Date.now())
    let seededId = ''
    for (let i = 1; i < 400; i++) {
      const id = `click-icicle-${i}`
      if (seedSpecsForCard(id, 260).some(spec => icicleLength(spec, level) >= 30)) {
        seededId = id
        break
      }
    }
    expect(seededId).not.toBe('')
    const first = seedSpecsForCard(seededId, 260).find(spec => icicleLength(spec, level) >= 30)
    if (!first) throw new Error('expected a long seeded icicle spec')

    const dom = new JSDOM(
      `<!doctype html><html><body><div class="page"><div id="snow"></div><div class="toolbar"></div>
        <div id="board"><div class="col">
          <div class="card" data-key="${seededId}" data-col="done"></div>
        </div></div></div></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    )
    const win = dom.window
    const g = globalThis as Record<string, unknown>
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const KEYS = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'HTMLCanvasElement',
      'Element',
      'Node',
      'Event',
      'MouseEvent',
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
    for (const k of [...KEYS, ...OWN, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    const w = win as unknown as Record<string, unknown>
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
    const pending = new Map<number, FrameRequestCallback>()
    let frameId = 0
    own('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.set(++frameId, cb)
      return frameId
    })
    own('cancelAnimationFrame', (id: number) => pending.delete(id))
    const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    own('matchMedia', matchMedia)
    w.matchMedia = matchMedia
    own('addEventListener', win.addEventListener.bind(win))
    own('removeEventListener', win.removeEventListener.bind(win))

    let cardTop = 80
    let pageH = 700
    const place = (el: Element) => {
      if (el.classList.contains('card')) return { left: 40, top: cardTop, width: 260, height: 100 }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48, width: 1000, height: 0 }
      return { left: 0, top: 0, width: 1000, height: pageH }
    }
    const proto = win.HTMLElement.prototype
    const origRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const p = place(this)
      return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
    }
    const origProps = new Map<string, PropertyDescriptor | undefined>()
    for (const [name, read] of [
      ['offsetLeft', (el: Element) => place(el).left],
      ['offsetTop', (el: Element) => place(el).top],
      ['offsetWidth', (el: Element) => place(el).width],
      ['clientWidth', (el: Element) => place(el).width],
      ['offsetHeight', (el: Element) => place(el).height],
      ['offsetParent', () => null],
    ] as const) {
      origProps.set(name, Object.getOwnPropertyDescriptor(proto, name))
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: Element) {
          return read(this)
        },
      })
    }

    let overlayDraws = 0
    let overlayRotates = 0
    let staticSprites = 0
    // What was cleared on the ice layer's canvas: all of it at once is the whole layer drawn anew.
    const iceClears: number[][] = []
    const makeCtx = (canvasEl: HTMLCanvasElement) =>
      new Proxy(
        {},
        {
          get: (_t, key) => {
            if (key === 'createImageData')
              return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
            if (key === 'createRadialGradient' || key === 'createLinearGradient') return () => ({ addColorStop() {} })
            if (key === 'clearRect')
              return (...rect: number[]) => {
                if (canvasEl.classList.contains('snow-canvas')) overlayDraws++
                if (canvasEl.parentElement?.classList.contains('snow-icicles')) iceClears.push(rect)
              }
            if (key === 'rotate')
              return () => {
                if (canvasEl.classList.contains('snow-canvas')) overlayRotates++
              }
            if (key === 'drawImage')
              return () => {
                if (canvasEl.parentElement?.classList.contains('snow-icicles')) staticSprites++
              }
            return () => {}
          },
          set: () => true,
        },
      )
    const origGetCtx = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      if (type === 'webgl') return null
      return makeCtx(this)
    } as unknown as typeof origGetCtx

    try {
      win.localStorage.setItem(SNOW_KEY, '1')
      win.localStorage.setItem(ICICLES_KEY, '1')
      const { createRoot } = await import('react-dom/client')
      const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
      const { setIciclesEnabled } = await import('../../web/src/state/snow.ts')
      const host = win.document.getElementById('snow')
      if (!host) throw new Error('missing #snow host')
      const root = createRoot(host)
      await act(async () => {
        root.render(
          <BoardContext.Provider
            value={board({
              data: payload({ items: [item({ key: seededId, column: 'done', status: 'done', activity: coldSince })] }),
            })}
          >
            <SnowCanvas />
          </BoardContext.Provider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })

      const iciclesLayer = win.document.querySelector<HTMLElement>('.snow-icicles')
      const icicleCanvas = iciclesLayer?.querySelector<HTMLCanvasElement>('canvas')
      expect(iciclesLayer).not.toBeNull()
      expect(iciclesLayer?.classList.contains('away')).toBe(false)
      expect(staticSprites).toBeGreaterThan(0)
      expect(readFileSync(join(import.meta.dir, '../../web/styles/snow.css'), 'utf8')).toContain(
        '.snow-icicles { position: absolute; top: 0; left: 0; overflow: hidden; contain: strict; pointer-events: none;',
      )

      let clock = performance.now()
      const stepFrames = async (count: number, stepMs = 1000 / 60) => {
        await act(async () => {
          for (let i = 0; i < count; i++) {
            clock += stepMs
            const run = [...pending.values()]
            pending.clear()
            for (const cb of run) cb(clock)
          }
        })
      }

      // 1. Card click fires normally and produces zero falling-icicle rotations.
      const cardEl = win.document.querySelector<HTMLElement>('.card')
      if (!cardEl) throw new Error('missing .card')
      let cardClicks = 0
      cardEl.addEventListener('click', () => {
        cardClicks++
      })
      cardEl.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: 80, clientY: 120 }))
      expect(cardClicks).toBe(1)
      await stepFrames(10)
      expect(overlayRotates).toBe(0)

      // 2. Clicking empty space away from the icicle does not snap anything.
      win.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: 12, clientY: 220 }))
      await stepFrames(10)
      expect(overlayRotates).toBe(0)

      // 3. Clicking directly on the seeded long icicle pixel below the card snaps it (falling rotates on overlay).
      // With no WebGL, dynamic motion commits at most 30 frames per second plus a boundary frame.
      const clickX = 40 + first.offsetX
      const clickY = 180 + Math.max(6, icicleLength(first, level) * 0.5)
      const drawsBefore = overlayDraws
      win.dispatchEvent(new win.MouseEvent('click', { bubbles: true, clientX: clickX, clientY: clickY }))
      await stepFrames(60, 1000 / 60)
      expect(overlayRotates).toBeGreaterThan(0)
      expect(overlayDraws - drawsBefore).toBeLessThanOrEqual(31)

      // 4. When the loop rests (tooSlow -> data-snow-rest), a card push via resize still draws static icicles
      // instead of hiding them into dynamic mode with no running frame.
      // Slow frames bring the light winter first (#1206), and the rest when they stay slow.
      await stepFrames(620, 1000 / 60)
      await stepFrames(LIGHT_AFTER + SLOW_AFTER + 1, 50)
      expect(win.document.documentElement.getAttribute('data-snow-rest')).toBe('1')
      await stepFrames(400, 50)
      expect(pending.size).toBe(0)
      const staticBeforeRestMove = staticSprites
      cardTop = 110
      win.dispatchEvent(new win.Event('resize'))
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      expect(staticSprites).toBeGreaterThan(staticBeforeRestMove)

      // 5. Turning icicles off hides the icicles layer and drops its canvas bitmap.
      await act(async () => {
        setIciclesEnabled(false)
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      expect(iciclesLayer?.classList.contains('away')).toBe(true)
      expect(icicleCanvas?.width).toBe(0)

      const settled = async () => {
        await act(async () => {
          await new Promise(r => setTimeout(r, 5))
        })
      }
      const allOfIt = () => iceClears.some(([x, y, w = 0, h = 0]) => x === 0 && y === 0 && w >= 1000 && h >= 600)

      // 6. Turned on again, with the page as it was: the new bitmap gets all of the ice (#1206).
      iceClears.length = 0
      let stampedBefore = staticSprites
      await act(async () => {
        setIciclesEnabled(true)
      })
      await settled()
      expect(icicleCanvas?.width).toBe(1000)
      expect(allOfIt()).toBe(true)
      expect(staticSprites).toBeGreaterThan(stampedBefore)

      // 7. A page a pixel longer keeps its ice canvas, and nothing is drawn on it; one much longer
      // gets a canvas of its length, and all of the ice again.
      pageH = 900
      win.dispatchEvent(new win.Event('resize'))
      await settled()
      const iceHeight = icicleCanvas?.height ?? 0
      // The layer under the toolbar, and what the canvas has to spare.
      expect(iceHeight).toBe(900 - 48 + 64)
      iceClears.length = 0
      stampedBefore = staticSprites
      pageH += 1
      win.dispatchEvent(new win.Event('resize'))
      await settled()
      expect(icicleCanvas?.height).toBe(iceHeight)
      expect(iceClears).toEqual([])
      expect(staticSprites).toBe(stampedBefore)
      pageH += 200
      win.dispatchEvent(new win.Event('resize'))
      await settled()
      expect(icicleCanvas?.height).toBe(iceHeight + 201)
      expect(allOfIt()).toBe(true)
      expect(staticSprites).toBeGreaterThan(stampedBefore)

      // 8. A canvas that lost its pixels and has its context back is drawn all over.
      iceClears.length = 0
      stampedBefore = staticSprites
      await act(async () => {
        icicleCanvas?.dispatchEvent(new win.Event('contextrestored'))
      })
      expect(allOfIt()).toBe(true)
      expect(staticSprites).toBeGreaterThan(stampedBefore)

      await act(async () => {
        root.unmount()
      })
    } finally {
      win.HTMLCanvasElement.prototype.getContext = origGetCtx
      win.Element.prototype.getBoundingClientRect = origRect
      for (const [name, desc] of origProps) {
        if (desc) Object.defineProperty(proto, name, desc)
      }
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  })

  test('en and ru translations provide set.icicles and set.icicles.note', async () => {
    const { DESIGN_STRINGS } = await import('../../src/core/i18n/design-strings.ts')
    expect(DESIGN_STRINGS.en['set.icicles']).toBe('Icicles')
    expect(DESIGN_STRINGS.en['set.icicles.note']).toBeTruthy()
    expect(DESIGN_STRINGS.ru['set.icicles']).toBe('Сосульки')
    expect(DESIGN_STRINGS.ru['set.icicles.note']).toBeTruthy()
  })
})

describe('winter icicles mouse knock-off, wake, and passive guards (#1200)', () => {
  test('swipe knocks off icicles once per frame, ignores cards/controls, wakes from idle, and respects reduced motion', async () => {
    // Three long icicles (24+ px, the card asleep six hours) at least 50 px apart, so one sweep never takes the next.
    const coldSince = Date.now() - 6 * 3_600_000
    const level = coldLevel('done', coldSince, Date.now())
    const spread = (id: string) => {
      const picked: ReturnType<typeof seedSpecsForCard> = []
      const long = seedSpecsForCard(id, 260)
        .filter(spec => icicleLength(spec, level) >= 24)
        .sort((a, b) => a.offsetX - b.offsetX)
      for (const spec of long) {
        const last = picked[picked.length - 1]
        if (!last || spec.offsetX - last.offsetX >= 50) picked.push(spec)
      }
      return picked
    }
    let seededId = ''
    for (let i = 1; i < 2000; i++) {
      const id = `swipe-icicle-${i}`
      if (spread(id).length >= 3) {
        seededId = id
        break
      }
    }
    expect(seededId).not.toBe('')
    const [specA, specB, specC] = spread(seededId)
    if (!specA || !specB || !specC) throw new Error('expected three seeded icicle specs')

    const runScenario = async (reduced: boolean) => {
      const dom = new JSDOM(
        `<!doctype html><html><body><div class="page"><div id="snow"></div>
          <div class="toolbar"><button id="btn">Btn</button><a id="lnk" href="#x">Link</a><input id="inp" /></div>
          <div id="board"><div class="col">
            <div class="card" data-key="${seededId}" data-col="done"></div>
          </div></div></div></body></html>`,
        { url: 'http://localhost/', pretendToBeVisual: true },
      )
      const win = dom.window
      const g = globalThis as Record<string, unknown>
      const saved = new Map<string, PropertyDescriptor | undefined>()
      const KEYS = [
        'window',
        'document',
        'navigator',
        'HTMLElement',
        'HTMLCanvasElement',
        'Element',
        'Node',
        'Event',
        'MouseEvent',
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
      for (const k of [...KEYS, ...OWN, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
      const w = win as unknown as Record<string, unknown>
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
      const pending = new Map<number, FrameRequestCallback>()
      let frameId = 0
      own('requestAnimationFrame', (cb: FrameRequestCallback) => {
        pending.set(++frameId, cb)
        return frameId
      })
      own('cancelAnimationFrame', (id: number) => pending.delete(id))
      const matchMedia = (q: string) => ({
        matches: reduced && q.includes('reduced-motion'),
        addEventListener() {},
        removeEventListener() {},
      })
      own('matchMedia', matchMedia)
      w.matchMedia = matchMedia

      const listenerOpts: { type: string; passive: boolean | undefined }[] = []
      let scrollListeners = 0
      const origWinAdd = win.addEventListener.bind(win)
      win.addEventListener = function (
        this: unknown,
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) {
        if (type === 'scroll') scrollListeners++
        const passive = typeof options === 'object' ? options?.passive : undefined
        if (type === 'pointermove' || type === 'pointerup' || type === 'pointercancel' || type === 'click') {
          listenerOpts.push({ type, passive })
        }
        return origWinAdd(type, listener, options)
      } as typeof win.addEventListener
      own('addEventListener', win.addEventListener.bind(win))
      own('removeEventListener', win.removeEventListener.bind(win))

      const place = (el: Element) => {
        if (el.classList.contains('card')) return { left: 40, top: 80, width: 260, height: 100 }
        if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 }
        if (el.classList.contains('snow-layer')) return { left: 0, top: 48, width: 1000, height: 0 }
        return { left: 0, top: 0, width: 1000, height: 700 }
      }
      const proto = win.HTMLElement.prototype
      const origRect = win.Element.prototype.getBoundingClientRect
      win.Element.prototype.getBoundingClientRect = function (this: Element) {
        const p = place(this)
        return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
      }
      const origProps = new Map<string, PropertyDescriptor | undefined>()
      for (const [name, read] of [
        ['offsetLeft', (el: Element) => place(el).left],
        ['offsetTop', (el: Element) => place(el).top],
        ['offsetWidth', (el: Element) => place(el).width],
        ['clientWidth', (el: Element) => place(el).width],
        ['offsetHeight', (el: Element) => place(el).height],
        ['offsetParent', () => null],
      ] as const) {
        origProps.set(name, Object.getOwnPropertyDescriptor(proto, name))
        Object.defineProperty(proto, name, {
          configurable: true,
          get(this: Element) {
            return read(this)
          },
        })
      }

      let overlayDraws = 0
      let overlayRotates = 0
      let staticDraws = 0
      const makeCtx = (canvasEl: HTMLCanvasElement) =>
        new Proxy(
          {},
          {
            get: (_t, key) => {
              if (key === 'createImageData')
                return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
              if (key === 'createRadialGradient' || key === 'createLinearGradient') return () => ({ addColorStop() {} })
              if (key === 'clearRect')
                return () => {
                  if (canvasEl.classList.contains('snow-canvas')) overlayDraws++
                  else if (canvasEl.parentElement?.classList.contains('snow-icicles')) staticDraws++
                }
              if (key === 'rotate')
                return () => {
                  if (canvasEl.classList.contains('snow-canvas')) overlayRotates++
                }
              return () => {}
            },
            set: () => true,
          },
        )
      const origGetCtx = win.HTMLCanvasElement.prototype.getContext
      win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
        if (type === 'webgl') return null
        return makeCtx(this)
      } as unknown as typeof origGetCtx

      let clock = 10_000
      const realPerfNow = performance.now
      performance.now = () => clock

      const emitPointerMove = (target: EventTarget, clientX: number, clientY: number, pointerType = 'mouse') => {
        const ev = new win.MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX, clientY })
        ;(ev as unknown as { pointerType: string }).pointerType = pointerType
        target.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
      }
      const emitPointerUp = (target: EventTarget, pointerType = 'touch') => {
        const ev = new win.MouseEvent('pointerup', { bubbles: true, cancelable: true })
        ;(ev as unknown as { pointerType: string }).pointerType = pointerType
        target.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
      }
      const emitClick = (target: EventTarget, clientX: number, clientY: number) => {
        const ev = new win.MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY })
        target.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
      }
      const stepFrames = async (count: number, stepMs = 1000 / 60) => {
        await act(async () => {
          for (let i = 0; i < count; i++) {
            clock += stepMs
            const run = [...pending.values()]
            pending.clear()
            for (const cb of run) cb(clock)
          }
        })
      }

      try {
        win.localStorage.setItem(SNOW_KEY, '1')
        win.localStorage.setItem(ICICLES_KEY, '1')
        const { createRoot } = await import('react-dom/client')
        const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
        const host = win.document.getElementById('snow')
        if (!host) throw new Error('missing #snow host')
        const root = createRoot(host)
        await act(async () => {
          root.render(
            <BoardContext.Provider
              value={board({
                data: payload({
                  items: [item({ key: seededId, column: 'done', status: 'done', activity: coldSince })],
                }),
              })}
            >
              <SnowCanvas />
            </BoardContext.Provider>,
          )
        })
        await act(async () => {
          await new Promise(r => setTimeout(r, 5))
        })

        const cardEl = win.document.querySelector<HTMLElement>('.card')
        const btnEl = win.document.getElementById('btn')
        const lnkEl = win.document.getElementById('lnk')
        const inpEl = win.document.getElementById('inp')
        if (!cardEl || !btnEl || !lnkEl || !inpEl) throw new Error('missing interactive elements')

        if (reduced) {
          await stepFrames(60)
          expect(pending.size).toBe(0)
          const icX = 40 + specA.offsetX
          const icY = 180 + 10
          emitClick(win, icX, icY)
          emitPointerMove(win, icX - 25, icY)
          clock += 30
          emitPointerMove(win, icX + 25, icY)
          expect(pending.size).toBe(0)
          expect(overlayRotates).toBe(0)
          await act(async () => {
            root.unmount()
          })
          return
        }

        // All click and pointermove listeners are passive; zero scroll listeners.
        expect(scrollListeners).toBe(0)
        expect(listenerOpts.length).toBeGreaterThan(0)
        expect(listenerOpts.every(l => l.passive === true)).toBe(true)

        // Interactive elements (.card, button, a, input) block icicle hits even if positioned near icicles.
        const icAX = 40 + specA.offsetX
        const icAY = 180 + 10
        for (const el of [cardEl, btnEl, lnkEl, inpEl]) {
          emitClick(el, icAX, icAY)
          emitPointerMove(el, icAX - 20, icAY)
          clock += 20
          emitPointerMove(el, icAX + 20, icAY)
        }
        await stepFrames(10)
        expect(overlayRotates).toBe(0)

        // Two touch pointermove events separated by pointerup (< 500 ms) must not form a phantom swipe.
        clock += 600
        const rotatesBeforeTouch = overlayRotates
        emitPointerMove(win, icAX - 30, icAY, 'touch')
        emitPointerUp(win, 'touch')
        clock += 40
        emitPointerMove(win, icAX + 30, icAY, 'touch')
        await stepFrames(10)
        expect(overlayRotates).toBe(rotatesBeforeTouch)

        // Multiple pointermove events in a single frame defer the swipe check to tick (0 static redraws mid-move).
        clock += 600
        const staticBeforeMove = staticDraws
        emitPointerMove(win, icAX - 24, icAY)
        clock += 25
        emitPointerMove(win, icAX + 24, icAY)
        clock += 25
        emitPointerMove(win, icAX + 40, icAY)
        expect(staticDraws).toBe(staticBeforeMove)

        const drawsBefore = overlayDraws
        await stepFrames(60, 1000 / 60)
        expect(staticDraws).toBeGreaterThan(staticBeforeMove)
        expect(overlayRotates).toBeGreaterThan(0)
        expect(overlayDraws - drawsBefore).toBeLessThanOrEqual(31)

        // Advance past IDLE_TIMEOUT_MS so the loop rests naturally (not data-snow-rest), then wake by click.
        clock += IDLE_TIMEOUT_MS + 1000
        for (let i = 0; i < 120 && pending.size > 0; i++) await stepFrames(1, 50)
        expect(pending.size).toBe(0)
        expect(win.document.documentElement.hasAttribute('data-snow-rest')).toBe(false)

        const icBX = 40 + specB.offsetX
        const icBY = 180 + 10
        const rotatesBeforeWakeClick = overlayRotates
        emitClick(win, icBX, icBY)
        expect(pending.size).toBeGreaterThan(0)
        await stepFrames(30, 1000 / 60)
        expect(overlayRotates).toBeGreaterThan(rotatesBeforeWakeClick)

        // Sleep again and wake by swipe (first move wakes, second move records swipe, tick knocks off).
        clock += IDLE_TIMEOUT_MS + 1000
        for (let i = 0; i < 120 && pending.size > 0; i++) await stepFrames(1, 50)
        expect(pending.size).toBe(0)

        const rotatesBeforeWakeSwipe = overlayRotates
        const icCX = 40 + specC.offsetX
        emitPointerMove(win, icCX - 30, icAY)
        expect(pending.size).toBeGreaterThan(0)
        clock += 25
        emitPointerMove(win, icCX + 30, icAY)
        await stepFrames(20, 1000 / 60)
        expect(overlayRotates).toBeGreaterThan(rotatesBeforeWakeSwipe)

        await act(async () => {
          root.unmount()
        })
      } finally {
        performance.now = realPerfNow
        win.HTMLCanvasElement.prototype.getContext = origGetCtx
        win.Element.prototype.getBoundingClientRect = origRect
        for (const [name, desc] of origProps) {
          if (desc) Object.defineProperty(proto, name, desc)
        }
        for (const [k, d] of saved) {
          if (d) Object.defineProperty(g, k, d)
          else delete g[k]
        }
      }
    }

    await runScenario(false)
    await runScenario(true)
  })
})

describe("winter ice from the cards' idle time (#1203)", () => {
  /** Mounts SnowCanvas over one done card (`activity`: its item's) and counts the ice stamped on the icicle layer. */
  /** The icicle sprites a card last active at `activity` draws, and the frames the layer asked for. */
  async function iceDrawn(
    activity: number,
    url = 'http://localhost/',
    reduced = false,
  ): Promise<{ sprites: number; frames: number }> {
    const dom = new JSDOM(
      `<!doctype html><html><body><div class="page"><div id="snow"></div><div class="toolbar"></div>
        <div id="board"><div class="col">
          <div class="card" data-key="aged-card" data-col="done"></div>
        </div></div></div></body></html>`,
      { url, pretendToBeVisual: true },
    )
    const win = dom.window
    const g = globalThis as Record<string, unknown>
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const KEYS = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Event']
    const MORE = ['MouseEvent', 'MutationObserver', 'localStorage', 'getComputedStyle']
    const OWN = ['devicePixelRatio', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia']
    const AND = ['addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'scrollX', 'scrollY']
    for (const k of [...KEYS, ...MORE, ...OWN, ...AND, 'IS_REACT_ACT_ENVIRONMENT'])
      saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    const w = win as unknown as Record<string, unknown>
    for (const k of [...KEYS, ...MORE]) Object.defineProperty(g, k, { value: w[k], configurable: true, writable: true })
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
    let frames = 0
    own('requestAnimationFrame', () => {
      frames++
      return 0
    })
    own('cancelAnimationFrame', () => {})
    const matchMedia = () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} })
    own('matchMedia', matchMedia)
    w.matchMedia = matchMedia
    own('addEventListener', win.addEventListener.bind(win))
    own('removeEventListener', win.removeEventListener.bind(win))
    const place = (el: Element) => {
      if (el.classList.contains('card')) return { left: 40, top: 80, width: 260, height: 100 }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48, width: 1000, height: 0 }
      return { left: 0, top: 0, width: 1000, height: 700 }
    }
    const proto = win.HTMLElement.prototype
    const origRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const p = place(this)
      return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
    }
    const origProps = new Map<string, PropertyDescriptor | undefined>()
    for (const [name, read] of [
      ['offsetLeft', (el: Element) => place(el).left],
      ['offsetTop', (el: Element) => place(el).top],
      ['offsetWidth', (el: Element) => place(el).width],
      ['clientWidth', (el: Element) => place(el).width],
      ['offsetHeight', (el: Element) => place(el).height],
      ['offsetParent', () => null],
    ] as const) {
      origProps.set(name, Object.getOwnPropertyDescriptor(proto, name))
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: Element) {
          return read(this)
        },
      })
    }
    let stamped = 0
    const origGetCtx = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
      return new Proxy(
        {},
        {
          get: (_t, key) => {
            if (key === 'createImageData')
              return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
            if (key === 'createRadialGradient' || key === 'createLinearGradient') return () => ({ addColorStop() {} })
            if (key === 'drawImage')
              return () => {
                if (this.parentElement?.classList.contains('snow-icicles')) stamped++
              }
            return () => {}
          },
          set: () => true,
        },
      )
    } as unknown as typeof origGetCtx
    try {
      win.localStorage.setItem(SNOW_KEY, '1')
      win.localStorage.setItem(ICICLES_KEY, '1')
      const { createRoot } = await import('react-dom/client')
      const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
      const host = win.document.getElementById('snow')
      if (!host) throw new Error('missing #snow host')
      const root = createRoot(host)
      await act(async () => {
        const items = [item({ key: 'aged-card', column: 'done', status: 'done', activity })]
        root.render(
          <BoardContext.Provider value={board({ data: payload({ items }) })}>
            <SnowCanvas />
          </BoardContext.Provider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      await act(async () => {
        root.unmount()
      })
      return { sprites: stamped, frames }
    } finally {
      win.HTMLCanvasElement.prototype.getContext = origGetCtx
      win.Element.prototype.getBoundingClientRect = origRect
      for (const [name, desc] of origProps) {
        if (desc) Object.defineProperty(proto, name, desc)
      }
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  }

  test("a card's last activity sets its ice, and ?icicles=age shows the ice of the ages it names", async () => {
    // Just gone idle: no ice yet. Asleep three days: a lip and icicles.
    expect((await iceDrawn(Date.now())).sprites).toBe(0)
    expect((await iceDrawn(Date.now() - 3 * 86_400_000)).sprites).toBeGreaterThan(0)
    // The review flag dresses the same fresh card as three days cold.
    expect((await iceDrawn(Date.now(), 'http://localhost/?icicles=age:3d')).sprites).toBeGreaterThan(0)
  })

  test('with reduced motion the ice of a long-asleep card is simply there, and no frame loop starts for it', async () => {
    const moving = await iceDrawn(Date.now() - 3 * 86_400_000)
    const reduced = await iceDrawn(Date.now() - 3 * 86_400_000, 'http://localhost/', true)
    expect(reduced.sprites).toBeGreaterThan(0)
    expect(reduced.sprites).toBe(moving.sprites)
    // Only the paint of what changed asks for a frame: the loop that moves the ice does not start.
    expect(reduced.frames).toBeLessThan(moving.frames)
  })
})

describe('snowflake sprite atlas (#1229)', () => {
  test('shipped atlas web/snowflakes.png meets size, dimension, and decoded memory budgets', async () => {
    const { FLAKE_CELL_HI, FLAKE_CELL_LO } = await import('../../web/src/components/SnowCanvas.tsx')
    const atlasPath = join(import.meta.dir, '../../web/snowflakes.png')
    const stat = statSync(atlasPath)
    expect(stat.size).toBeGreaterThan(0)
    expect(stat.size).toBeLessThanOrEqual(24 * 1024)

    const buf = readFileSync(atlasPath)
    expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    expect(width).toBe(FLAKE_VARIANTS * FLAKE_CELL_HI)
    expect(height).toBe(FLAKE_CELL_HI + FLAKE_CELL_LO)
    const decodedTwoCopies = width * height * 4 * 2
    expect(decodedTwoCopies).toBeLessThanOrEqual(256 * 1024)
  })

  test('dots draw until atlas loads, then mid/near draw from one-time tinted atlas with spin and theme switch', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><div class="page"><div id="snow"></div><div class="toolbar"></div>
        <div id="board"><div class="col">
          <div class="card" data-key="a" data-col="done"></div>
        </div></div></div></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    )
    const win = dom.window
    const g = globalThis as Record<string, unknown>
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const KEYS = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Event']
    const MORE = ['MutationObserver', 'localStorage', 'getComputedStyle']
    const OWN = ['devicePixelRatio', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia']
    const AND = ['addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'scrollX', 'scrollY']
    for (const k of [...KEYS, ...MORE, ...OWN, ...AND, 'IS_REACT_ACT_ENVIRONMENT'])
      saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    const w = win as unknown as Record<string, unknown>
    for (const k of [...KEYS, ...MORE]) Object.defineProperty(g, k, { value: w[k], configurable: true, writable: true })
    g.IS_REACT_ACT_ENVIRONMENT = true
    const own = (k: string, value: unknown) =>
      Object.defineProperty(g, k, { value, configurable: true, writable: true })
    own('devicePixelRatio', 2)
    own('innerWidth', 1200)
    own('innerHeight', 800)
    own('scrollX', 0)
    own('scrollY', 0)
    own(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )

    let nextId = 1
    const pending = new Map<number, FrameRequestCallback>()
    own('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextId++
      pending.set(id, cb)
      return id
    })
    own('cancelAnimationFrame', (id: number) => {
      pending.delete(id)
    })
    let reduced = false
    const matchMedia = (q: string) => ({
      matches: reduced && q.includes('reduced-motion'),
      addEventListener() {},
      removeEventListener() {},
    })
    own('matchMedia', matchMedia)
    w.matchMedia = matchMedia
    own('addEventListener', win.addEventListener.bind(win))
    own('removeEventListener', win.removeEventListener.bind(win))

    const place = (el: Element) => {
      if (el.classList.contains('card')) return { left: 40, top: 80, width: 260, height: 100 }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1200, height: 48 }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48, width: 1200, height: 0 }
      return { left: 0, top: 0, width: 1200, height: 800 }
    }
    const proto = win.HTMLElement.prototype
    const origRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const p = place(this)
      return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
    }
    const origProps = new Map<string, PropertyDescriptor | undefined>()
    for (const [name, read] of [
      ['offsetLeft', (el: Element) => place(el).left],
      ['offsetTop', (el: Element) => place(el).top],
      ['offsetWidth', (el: Element) => place(el).width],
      ['clientWidth', (el: Element) => place(el).width],
      ['offsetHeight', (el: Element) => place(el).height],
      ['offsetParent', () => null],
    ] as const) {
      origProps.set(name, Object.getOwnPropertyDescriptor(proto, name))
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: Element) {
          return read(this)
        },
      })
    }

    let createdCanvases = 0
    const tintFillStyles: string[] = []
    let overlayDotDraws = 0
    let overlayAtlasDraws = 0
    let overlayRotates = 0
    const overlayTransforms: number[][] = []
    const origGetCtx = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
      const isOverlay = this.classList.contains('snow-canvas')
      return new Proxy(
        { _fill: '' },
        {
          set: (t, key, val) => {
            if (key === 'fillStyle' && typeof val === 'string') {
              t._fill = val
              if (!isOverlay) tintFillStyles.push(val)
            }
            return true
          },
          get: (_t, key) => {
            if (key === 'createImageData')
              return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
            if (key === 'createRadialGradient' || key === 'createLinearGradient') return () => ({ addColorStop() {} })
            if (key === 'rotate')
              return () => {
                if (isOverlay) overlayRotates++
              }
            if (key === 'setTransform')
              return (...args: number[]) => {
                if (isOverlay && args.length >= 6) overlayTransforms.push(args)
              }
            if (key === 'drawImage')
              return (...args: unknown[]) => {
                if (!isOverlay) return
                if (args.length === 5) overlayDotDraws++
                else if (args.length === 9) overlayAtlasDraws++
              }
            return () => {}
          },
        },
      )
    } as unknown as typeof origGetCtx

    const origCreateElement = win.document.createElement.bind(win.document)
    const pendingImages: Array<{
      src: string
      width: number
      height: number
      naturalWidth: number
      naturalHeight: number
      onload: (() => void) | null
      decode: () => Promise<void>
    }> = []
    win.document.createElement = ((tag: string, opts?: ElementCreationOptions) => {
      if (tag === 'canvas') createdCanvases++
      if (tag === 'img') {
        const fakeImg = {
          src: '',
          decoding: '',
          complete: false,
          width: 280,
          height: 60,
          naturalWidth: 280,
          naturalHeight: 60,
          onload: null as (() => void) | null,
          onerror: null as (() => void) | null,
          decode: () => Promise.resolve(),
        }
        pendingImages.push(fakeImg)
        return fakeImg as unknown as HTMLElement
      }
      return origCreateElement(tag, opts)
    }) as typeof win.document.createElement

    const { SnowCanvas, resetFlakeAtlasCache, tintFlakeAtlas } = await import('../../web/src/components/SnowCanvas.tsx')
    resetFlakeAtlasCache()

    try {
      // Direct check of one-time tinting in dark and light themes.
      const fakeSrc = { width: 280, height: 60 } as unknown as HTMLImageElement
      tintFillStyles.length = 0
      const darkAtlas = tintFlakeAtlas(fakeSrc, true)
      const lightAtlas = tintFlakeAtlas(fakeSrc, false)
      expect([darkAtlas?.width, darkAtlas?.height]).toEqual([280, 60])
      expect([lightAtlas?.width, lightAtlas?.height]).toEqual([280, 60])
      expect(tintFillStyles).toContain('#7fa5d6')

      win.localStorage.setItem(SNOW_KEY, '1')
      win.localStorage.setItem(ICICLES_KEY, '0')
      win.document.documentElement.dataset.theme = 'light'
      const { createRoot } = await import('react-dom/client')
      const host = win.document.getElementById('snow')
      if (!host) throw new Error('missing #snow host')
      const root = createRoot(host)

      await act(async () => {
        root.render(
          <BoardContext.Provider value={board()}>
            <SnowCanvas />
          </BoardContext.Provider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })

      let clock = performance.now()
      const stepFrames = async (count: number, stepMs = 1000 / 60) => {
        await act(async () => {
          for (let i = 0; i < count; i++) {
            clock += stepMs
            const run = [...pending.values()]
            pending.clear()
            for (const cb of run) cb(clock)
          }
        })
      }

      // 1. Before the atlas image loads, flakes fall back to dots (5-arg drawImage).
      expect(pendingImages.length).toBe(1)
      expect(pendingImages[0]?.src).toBe('snowflakes.png')
      await stepFrames(12)
      expect(overlayDotDraws).toBeGreaterThan(0)
      expect(overlayAtlasDraws).toBe(0)

      // 2. Resolve the atlas image: tints once for light theme, then mid/near draw via 9-arg drawImage.
      const canvasesBeforeLoad = createdCanvases
      tintFillStyles.length = 0
      await act(async () => {
        pendingImages[0]?.onload?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(createdCanvases - canvasesBeforeLoad).toBe(2) // out + temporary mask
      expect(tintFillStyles).toContain('#7fa5d6')

      overlayDotDraws = 0
      overlayAtlasDraws = 0
      overlayTransforms.length = 0
      const canvasesBeforeDraw = createdCanvases
      await stepFrames(120)
      expect(overlayAtlasDraws).toBeGreaterThan(0)
      // Far flakes still draw as dots.
      expect(overlayDotDraws).toBeGreaterThan(0)
      // Rotated via setTransform, never ctx.rotate (which icicle tests monitor).
      expect(overlayRotates).toBe(0)
      expect(overlayTransforms.some(t => Math.abs(t[1] ?? 0) > 0.001)).toBe(true)
      // Zero per-frame canvas allocations or tinting.
      expect(createdCanvases).toBe(canvasesBeforeDraw)

      // 3. Switching theme re-tints once using the cached atlas source (no new img load).
      const canvasesBeforeTheme = createdCanvases
      await act(async () => {
        win.document.documentElement.dataset.theme = 'dark'
        await new Promise(r => setTimeout(r, 5))
      })
      expect(pendingImages.length).toBe(1)
      expect(createdCanvases - canvasesBeforeTheme).toBe(4) // 3 layer dot sprites + 1 dark atlas

      await act(async () => {
        root.unmount()
      })

      // 4. Reduced motion: redraws once when the atlas finishes loading without starting rAF.
      resetFlakeAtlasCache()
      pendingImages.length = 0
      pending.clear()
      reduced = true
      overlayAtlasDraws = 0
      const host2 = win.document.getElementById('snow')
      if (!host2) throw new Error('missing #snow host')
      const root2 = createRoot(host2)
      await act(async () => {
        root2.render(
          <BoardContext.Provider value={board()}>
            <SnowCanvas />
          </BoardContext.Provider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 5))
      })
      const framesBeforeLoad = pending.size
      await act(async () => {
        pendingImages[0]?.onload?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(overlayAtlasDraws).toBeGreaterThan(0)
      expect(pending.size).toBe(framesBeforeLoad)
      await act(async () => {
        root2.unmount()
      })
    } finally {
      resetFlakeAtlasCache()
      delete win.document.documentElement.dataset.theme
      win.document.createElement = origCreateElement
      win.HTMLCanvasElement.prototype.getContext = origGetCtx
      win.Element.prototype.getBoundingClientRect = origRect
      for (const [name, desc] of origProps) {
        if (desc) Object.defineProperty(proto, name, desc)
      }
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  })
})

describe('idle board timers and visibility aging (#1261)', () => {
  test('idle board leaves 0 active rAFs and 0 intervals, and visibility show ages icicles after 15 s', async () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><div class="page"><div id="snow"></div><div class="toolbar"></div>
        <div id="board"><div class="col">
          <div class="card" data-key="idle-aged" data-col="done"></div>
        </div></div></div></body></html>`,
      { url: 'http://localhost/', pretendToBeVisual: true },
    )
    const win = dom.window
    const g = globalThis as Record<string, unknown>
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const KEYS = ['window', 'document', 'navigator', 'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Event']
    const MORE = ['MutationObserver', 'localStorage', 'getComputedStyle']
    const OWN = ['devicePixelRatio', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia']
    const AND = ['addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight', 'scrollX', 'scrollY']
    for (const k of [...KEYS, ...MORE, ...OWN, ...AND, 'IS_REACT_ACT_ENVIRONMENT'])
      saved.set(k, Object.getOwnPropertyDescriptor(g, k))
    const w = win as unknown as Record<string, unknown>
    for (const k of [...KEYS, ...MORE]) Object.defineProperty(g, k, { value: w[k], configurable: true, writable: true })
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

    let frameId = 0
    const pending = new Map<number, FrameRequestCallback>()
    own('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.set(++frameId, cb)
      return frameId
    })
    own('cancelAnimationFrame', (id: number) => {
      pending.delete(id)
    })
    const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
    own('matchMedia', matchMedia)
    w.matchMedia = matchMedia
    own('addEventListener', win.addEventListener.bind(win))
    own('removeEventListener', win.removeEventListener.bind(win))

    const realSetInterval = globalThis.setInterval
    const realClearInterval = globalThis.clearInterval
    const activeIntervals = new Set<unknown>()
    globalThis.setInterval = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      const id = realSetInterval(fn, ms, ...(args as []))
      activeIntervals.add(id)
      return id
    }) as typeof setInterval
    globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
      activeIntervals.delete(id)
      return realClearInterval(id)
    }) as typeof clearInterval

    const place = (el: Element) => {
      if (el.classList.contains('card')) return { left: 40, top: 80, width: 260, height: 100 }
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48, width: 1000, height: 0 }
      return { left: 0, top: 0, width: 1000, height: 700 }
    }
    const proto = win.HTMLElement.prototype
    const origRect = win.Element.prototype.getBoundingClientRect
    win.Element.prototype.getBoundingClientRect = function (this: Element) {
      const p = place(this)
      return { ...p, x: p.left, y: p.top, right: p.left + p.width, bottom: p.top + p.height, toJSON() {} } as DOMRect
    }
    const origProps = new Map<string, PropertyDescriptor | undefined>()
    for (const [name, read] of [
      ['offsetLeft', (el: Element) => place(el).left],
      ['offsetTop', (el: Element) => place(el).top],
      ['offsetWidth', (el: Element) => place(el).width],
      ['clientWidth', (el: Element) => place(el).width],
      ['offsetHeight', (el: Element) => place(el).height],
      ['offsetParent', () => null],
    ] as const) {
      origProps.set(name, Object.getOwnPropertyDescriptor(proto, name))
      Object.defineProperty(proto, name, {
        configurable: true,
        get(this: Element) {
          return read(this)
        },
      })
    }

    let staticDraws = 0
    const origGetCtx = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
      return new Proxy(
        {},
        {
          get: (_t, key) => {
            if (key === 'createImageData')
              return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
            if (key === 'createRadialGradient' || key === 'createLinearGradient') return () => ({ addColorStop() {} })
            if (key === 'clearRect')
              return () => {
                if (this.parentElement?.classList.contains('snow-icicles')) staticDraws++
              }
            return () => {}
          },
          set: () => true,
        },
      )
    } as unknown as typeof origGetCtx

    let clock = 10_000
    let wallNow = Date.now()
    const realPerfNow = performance.now
    const realDateNow = Date.now
    performance.now = () => clock
    Date.now = () => wallNow

    const stepFrames = async (count: number, stepMs = 50) => {
      await act(async () => {
        for (let i = 0; i < count; i++) {
          clock += stepMs
          const run = [...pending.values()]
          pending.clear()
          for (const cb of run) cb(clock)
        }
      })
    }

    try {
      win.localStorage.setItem(SNOW_KEY, '1')
      win.localStorage.setItem(ICICLES_KEY, '1')
      const { createRoot } = await import('react-dom/client')
      const { SnowCanvas } = await import('../../web/src/components/SnowCanvas.tsx')
      const host = win.document.getElementById('snow')
      if (!host) throw new Error('missing #snow host')
      const root = createRoot(host)
      // Start slightly warm/young so advancing wall clock by 20s produces visible growth on show().
      const coldStart = wallNow - 20 * 60_000
      await act(async () => {
        root.render(
          <BoardContext.Provider
            value={board({
              data: payload({
                items: [item({ key: 'idle-aged', column: 'done', status: 'done', activity: coldStart })],
              }),
            })}
          >
            <SnowCanvas />
          </BoardContext.Provider>,
        )
      })
      await act(async () => {
        await new Promise(r => setTimeout(r, 15))
      })

      // Idle past IDLE_TIMEOUT_MS and let fade-out finish cleanly.
      clock += IDLE_TIMEOUT_MS + 1000
      for (let i = 0; i < 120 && pending.size > 0; i++) await stepFrames(1, 50)
      expect(pending.size).toBe(0)
      expect(activeIntervals.size).toBe(0)

      // Tab hides, 3 days pass, tab shows again: refreshIdleAge ages icicles without any interval timer.
      let hidden = true
      Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      wallNow += 3 * 86_400_000
      const drawsBeforeShow = staticDraws
      hidden = false
      win.document.dispatchEvent(new win.Event('visibilitychange'))
      expect(staticDraws).toBeGreaterThan(drawsBeforeShow)

      await act(async () => {
        root.unmount()
      })
    } finally {
      globalThis.setInterval = realSetInterval
      globalThis.clearInterval = realClearInterval
      performance.now = realPerfNow
      Date.now = realDateNow
      win.HTMLCanvasElement.prototype.getContext = origGetCtx
      win.Element.prototype.getBoundingClientRect = origRect
      for (const [name, desc] of origProps) {
        if (desc) Object.defineProperty(proto, name, desc)
      }
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(g, k, d)
        else delete g[k]
      }
    }
  })
})

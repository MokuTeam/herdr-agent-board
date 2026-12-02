// The snow layers and the page (#1058): the heaps are laid out in the page and scroll with it, so a
// scroll must cost the snow nothing: no measure, no frame asked for, no listener at all.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { SLOW_AFTER, SNOW_KEY } from '../../web/src/models/snow.ts'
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
  // The frames asked for and not yet run, the tiles put on the heap layer, and what a test moves.
  const pending = new Map<number, FrameRequestCallback>()
  const seen = { puts: 0, gapPuts: 0 }
  const putsByCanvas = new WeakMap<HTMLCanvasElement, number>()
  const page = { fold: 0, shift: 0, height: 900, reducedMotion: false }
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
      matches: page.reducedMotion && query.includes('reduced-motion'),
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
      if (el.classList.contains('toolbar')) return { left: 0, top: 0, width: 1000, height: 48 - page.fold }
      if (el.classList.contains('snow-layer')) return { left: 0, top: 48 - page.fold, width: 1000, height: 0 }
      return { left: 0, top: 0, width: 1000, height: page.height - page.fold }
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

    const ctxByCanvas = new WeakMap<HTMLCanvasElement, unknown>()
    const getContext = win.HTMLCanvasElement.prototype.getContext
    win.HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement) {
      let c = ctxByCanvas.get(this)
      if (!c) {
        c = new Proxy(
          {},
          {
            get: (_t, key) => {
              if (key === 'createImageData') {
                return (wd: number, ht: number) => ({ width: wd, height: ht, data: new Uint8ClampedArray(wd * ht * 4) })
              }
              if (key === 'createRadialGradient') return () => ({ addColorStop() {} })
              if (key === 'putImageData') {
                return (_data: unknown, _dx: number, dy: number) => {
                  seen.puts++
                  if (dy === 128 || dy === 160) seen.gapPuts++
                  putsByCanvas.set(this, (putsByCanvas.get(this) ?? 0) + 1)
                }
              }
              return () => {}
            },
            set: () => true,
          },
        )
        ctxByCanvas.set(this, c)
      }
      return c
    } as typeof getContext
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
    pending.clear()
    seen.puts = 0
    seen.gapPuts = 0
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

  test('a computer too slow for the snow: it rests, heaps and frost with it, and the canvas over the window is put away (#1065)', async () => {
    const { unmount } = await mount()
    const root = win.document.documentElement
    try {
      const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
      // Four seconds at 60 frames a second: the snow is drawn in every second one and keeps up.
      await frames(240)
      expect(root.hasAttribute('data-snow-rest')).toBe(false)
      expect(flakes?.hidden).toBe(false)
      expect(pending.size).toBe(1)
      // 20 frames a second.
      await frames(SLOW_AFTER, 50)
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

  test('flakes canvas keeps capped screen DPR on dense screens alongside frost pictures (#1068)', async () => {
    const frost = frostPage()
    const screen = win as unknown as { devicePixelRatio: number }
    screen.devicePixelRatio = 2
    try {
      const { settle, unmount } = await mount()
      let flakes: HTMLCanvasElement | null = null
      try {
        await settle()
        flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        expect(flakes?.width).toBe(2048)
        expect(flakes?.height).toBe(1536)
        const sizes = frost.sizes()
        expect(sizes.slice(0, 4)).toEqual(['92x52', '92x52', '92x52', '92x52'])
        expect(sizes.slice(8, 10)).toEqual(['520x48', '520x48'])

        screen.devicePixelRatio = 3
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        expect(flakes?.width).toBe(2048)
        expect(flakes?.height).toBe(1536)
      } finally {
        await unmount()
      }
      expect(flakes?.width).toBe(0)
      expect(flakes?.height).toBe(0)
      expect(flakes?.hidden).toBe(true)
    } finally {
      screen.devicePixelRatio = 1
      frost.undo()
    }
  })

  test('heaps use padded horizontal strip canvases sized to active rows and keep empty strips unallocated (#1068)', async () => {
    page.height = 4000
    page.shift = 1040
    try {
      const { unmount } = await mount()
      try {
        await frames(10)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        // 4000 - 48 = 3952 px -> 4 horizontal strips of 1280 px with 20 px clipped overlap pads
        expect(strips.length).toBe(4)
        expect(strips.map(s => s.style.top)).toEqual(['0px', '1260px', '2540px', '3820px'])
        expect(strips[0]?.style.clipPath).toBe('inset(0px 0px 20px 0px)')
        expect(strips[1]?.style.clipPath).toBe('inset(20px 0px 20px 0px)')
        // Strip 0 holds card 'a', strip 1 holds shifted card 'b' (and mirrors the 1280 px seam), strip 3 holds the floor; strip 2 stays 0x0.
        expect(strips[0]?.width).toBe(1000)
        expect(strips[0]?.height).toBe(1300)
        expect(strips[0]?.hidden).toBe(false)
        expect(strips[1]?.width).toBe(1000)
        expect(strips[1]?.height).toBe(1320)
        expect(strips[1]?.hidden).toBe(false)
        expect(strips[2]?.width).toBe(0)
        expect(strips[2]?.height).toBe(0)
        expect(strips[2]?.hidden).toBe(true)
        expect(strips[3]?.width).toBe(1000)
        expect(strips[3]?.height).toBe(1320)
        expect(strips[3]?.hidden).toBe(false)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      page.shift = 0
    }
  })

  test('resting on a slow computer hides flakes, measures changes during rest, and wakes without handler paint (#1068)', async () => {
    const realNow = performance.now
    const savedClock = clock
    clock += 10_000
    performance.now = () => clock
    page.height = 3000
    try {
      const { settle, unmount } = await mount()
      const root = win.document.documentElement
      try {
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        await frames(40)
        expect(flakes?.width).toBe(1024)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(strips.length).toBe(3)
        expect(strips[0]?.width).toBe(1000)
        expect(strips[2]?.width).toBe(1000)

        await frames(SLOW_AFTER, 50)
        expect(root.getAttribute('data-snow-rest')).toBe('1')
        for (let i = 0; i < 400 && pending.size > 0; i++) await frames(1, 50)
        expect(flakes?.width).toBe(1024)
        expect(flakes?.height).toBe(768)
        expect(flakes?.hidden).toBe(true)
        // Strips stay allocated across rest so board changes draw out of sight before wake.
        expect(strips[0]?.width).toBe(1000)
        expect(strips[0]?.hidden).toBe(false)
        expect(strips[2]?.width).toBe(1000)
        expect(strips[2]?.hidden).toBe(false)

        // Move cards while resting: measure + drawSoon paint the updated strips before wake.
        const putsBeforeChange = seen.puts
        page.shift = 120
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        await frames(30)
        expect(seen.puts).toBeGreaterThan(putsBeforeChange)

        // Advance past SLOW_REST_MS (5 min) and wake on user input.
        clock += 6 * 60_000
        const putsBeforeWake = seen.puts
        win.dispatchEvent(new win.Event('pointerdown'))
        expect(root.hasAttribute('data-snow-rest')).toBe(false)
        expect(seen.puts).toBe(putsBeforeWake)
        expect(flakes?.hidden).toBe(false)
        await frames(10)
        expect(flakes?.hidden).toBe(false)
        expect(strips[0]?.width).toBe(1000)
        expect(strips[2]?.width).toBe(1000)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      page.shift = 0
      clock = savedClock
      performance.now = realNow
    }
  })

  test('hiding the tab releases flakes while keeping strips instant without scroll listeners (#1068)', async () => {
    let hidden = false
    const desc = Object.getOwnPropertyDescriptor(win.document, 'hidden')
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
    page.height = 3000
    try {
      const listenersBefore = counts.scrollListeners
      const { unmount } = await mount()
      try {
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        await frames(40)
        expect(flakes?.width).toBe(1024)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(strips[0]?.width).toBe(1000)
        expect(strips[2]?.width).toBe(1000)

        hidden = true
        win.document.dispatchEvent(new win.Event('visibilitychange'))
        expect(flakes?.width).toBe(0)
        expect(flakes?.height).toBe(0)
        expect(flakes?.hidden).toBe(true)
        expect(strips[0]?.width).toBe(1000)
        expect(strips[0]?.hidden).toBe(false)
        expect(strips[2]?.width).toBe(1000)
        expect(strips[2]?.hidden).toBe(false)
        expect(pending.size).toBe(0)

        hidden = false
        const putsBefore = seen.puts
        win.document.dispatchEvent(new win.Event('visibilitychange'))
        expect(seen.puts).toBe(putsBefore)
        expect(counts.scrollListeners).toBe(listenersBefore)
        expect(strips[0]?.width).toBe(1000)
        expect(strips[2]?.width).toBe(1000)
        await frames(40)
        expect(flakes?.width).toBe(1024)
        expect(flakes?.height).toBe(768)
        expect(flakes?.hidden).toBe(false)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      if (desc) Object.defineProperty(win.document, 'hidden', desc)
      else delete (win.document as unknown as Record<string, unknown>).hidden
    }
  })

  test('hiding the tab right after rest wake before the first frame does not strand data-snow-rest (#1068)', async () => {
    const realNow = performance.now
    const savedClock = clock
    clock += 10_000
    performance.now = () => clock
    let hidden = false
    const desc = Object.getOwnPropertyDescriptor(win.document, 'hidden')
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden })
    try {
      const { unmount } = await mount()
      const root = win.document.documentElement
      try {
        const flakes = win.document.querySelector<HTMLCanvasElement>('canvas.snow-canvas')
        await frames(10)
        await frames(SLOW_AFTER, 50)
        for (let i = 0; i < 400 && pending.size > 0; i++) await frames(1, 50)
        expect(root.getAttribute('data-snow-rest')).toBe('1')

        // Wake via pointerdown, then hide the tab before any animation frame runs, then return.
        clock += 6 * 60_000
        win.dispatchEvent(new win.Event('pointerdown'))
        hidden = true
        win.document.dispatchEvent(new win.Event('visibilitychange'))
        hidden = false
        win.document.dispatchEvent(new win.Event('visibilitychange'))
        await frames(5)

        expect(root.hasAttribute('data-snow-rest')).toBe(false)
        expect(win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')[0]?.hidden).toBe(false)
        expect(flakes?.hidden).toBe(false)
      } finally {
        await unmount()
      }
    } finally {
      clock = savedClock
      performance.now = realNow
      if (desc) Object.defineProperty(win.document, 'hidden', desc)
      else delete (win.document as unknown as Record<string, unknown>).hidden
    }
  })

  test('page height changes keep existing bottom strip allocated and do not repaint earlier strips (#1068)', async () => {
    page.height = 2600
    page.reducedMotion = true
    try {
      const { settle, unmount } = await mount()
      try {
        await frames(60)
        const stripsBefore = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(stripsBefore).toHaveLength(2)
        expect(stripsBefore[1]?.width).toBe(1000)
        expect(stripsBefore[1]?.hidden).toBe(false)
        const topStrip = stripsBefore[0]
        if (!topStrip) throw new Error('missing top strip')
        const topPutsBefore = putsByCanvas.get(topStrip) ?? 0
        expect(topPutsBefore).toBeGreaterThan(0)

        // First grow across the 2560 px strip boundary (+70 px), then within strip 2 (+70 px, +70 px).
        page.height = 2670
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        // Before any frame runs, the existing bottom strip must stay allocated (no blank blink).
        expect(stripsBefore[1]?.width).toBe(1000)
        expect(stripsBefore[1]?.height).toBe(1320)
        expect(stripsBefore[1]?.hidden).toBe(false)
        await frames(60)
        const strips3 = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(strips3.length).toBe(3)
        expect(strips3[2]?.width).toBe(1000)
        expect(strips3[2]?.hidden).toBe(false)

        for (const nextH of [2740, 2810]) {
          page.height = nextH
          win.dispatchEvent(new win.Event('resize'))
          await settle()
          expect(strips3[2]?.width).toBe(1000)
          expect(strips3[2]?.height).toBe(1320)
          expect(strips3[2]?.hidden).toBe(false)
          await frames(60)
        }
        // Earlier strips on the page received zero extra putImageData calls.
        expect(putsByCanvas.get(topStrip) ?? 0).toBe(topPutsBefore)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      page.reducedMotion = false
    }
  })

  test('cards removed while resting settle immediately without pouring (#1068)', async () => {
    const realNow = performance.now
    const savedClock = clock
    clock += 10_000
    performance.now = () => clock
    const cardA = win.document.querySelector<HTMLElement>('.card[data-key="a"]')
    const col = cardA?.parentElement
    const nextSibling = cardA?.nextSibling ?? null
    try {
      const { settle, unmount } = await mount()
      try {
        await frames(10)
        await frames(SLOW_AFTER, 50)
        for (let i = 0; i < 400 && pending.size > 0; i++) await frames(1, 50)
        expect(win.document.documentElement.getAttribute('data-snow-rest')).toBe('1')

        // Remove card 'a' while resting: with no loop running (rafId === 0), measure runs with world.still = true.
        const gapPutsBeforeRemove = seen.gapPuts
        cardA?.remove()
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        await frames(25)

        clock += 6 * 60_000
        win.dispatchEvent(new win.Event('pointerdown'))
        await settle()
        const cardB = win.document.querySelector<HTMLElement>('.card[data-key="b"]')
        expect(cardB).not.toBeNull()
        await frames(25)
        expect(seen.gapPuts - gapPutsBeforeRemove).toBeLessThanOrEqual(4)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(strips[0]?.hidden).toBe(false)
      } finally {
        await unmount()
      }
    } finally {
      clock = savedClock
      performance.now = realNow
      if (cardA && col && !cardA.isConnected) col.insertBefore(cardA, nextSibling)
    }
  })

  test('page shrink and growth across capacity steps keep floor and queued card heaps drawn (#1068)', async () => {
    page.height = 4000
    page.reducedMotion = true
    try {
      const { settle, unmount } = await mount()
      try {
        await frames(80)
        const stripsTall = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(stripsTall.length).toBe(4)

        // Shrink across a capacity step (4000 -> 1600 px): floor moves to ~1552 px (strip 1) and must be drawn.
        page.height = 1600
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        const stripsShort = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(stripsShort.length).toBe(2)
        const strip1 = stripsShort[1]
        if (!strip1) throw new Error('missing strip 1 after shrink')
        const putsBeforeShrinkDrain = putsByCanvas.get(strip1) ?? 0
        await frames(60)
        expect(strip1.width).toBe(1000)
        expect(strip1.hidden).toBe(false)
        expect(putsByCanvas.get(strip1) ?? 0).toBeGreaterThan(putsBeforeShrinkDrain)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      page.reducedMotion = false
    }

    // Grow across a capacity step (900 -> 4000 px) before the first drain: card heaps queued at 900 must still paint.
    page.height = 900
    page.reducedMotion = true
    try {
      const { settle, unmount } = await mount()
      try {
        page.height = 4000
        win.dispatchEvent(new win.Event('resize'))
        await settle()
        await frames(80)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        const strip0 = strips[0]
        if (!strip0) throw new Error('missing strip 0 after growth')
        expect(strip0.width).toBe(1000)
        expect(strip0.hidden).toBe(false)
        expect(putsByCanvas.get(strip0) ?? 0).toBeGreaterThan(0)
      } finally {
        await unmount()
      }
    } finally {
      page.height = 900
      page.reducedMotion = false
    }
  })

  test('offscreen strips hide via opacity after warm-up without scroll listeners or repaint (#1068)', async () => {
    const realNow = performance.now
    const savedClock = clock
    clock += 10_000
    performance.now = () => clock
    const prevIO = Object.getOwnPropertyDescriptor(g, 'IntersectionObserver')
    type IOCb = (entries: { target: Element; isIntersecting: boolean }[]) => void
    const ioState: { cb?: IOCb } = {}
    const observed = new Set<Element>()
    Object.defineProperty(g, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: class {
        constructor(cb: IOCb) {
          ioState.cb = cb
        }
        observe(el: Element) {
          observed.add(el)
        }
        unobserve(el: Element) {
          observed.delete(el)
        }
        disconnect() {
          observed.clear()
        }
      },
    })
    page.height = 4000
    try {
      const listenersBefore = counts.scrollListeners
      const { settle, unmount } = await mount()
      try {
        await settle()
        await frames(20, 40)
        const strips = [...win.document.querySelectorAll<HTMLCanvasElement>('.snow-heaps > canvas')]
        expect(strips.length).toBe(4)
        const firstStrip = strips[0]
        const lastStrip = strips[3]
        if (!firstStrip || !lastStrip) throw new Error('missing expected strips')
        expect(counts.scrollListeners).toBe(listenersBefore)
        expect(firstStrip.style.opacity).toBe('')
        expect(lastStrip.style.opacity).toBe('0')
        expect(lastStrip.width).toBe(1000)

        const putsBefore = seen.puts
        g.scrollY = 3400
        ioState.cb?.([
          { target: firstStrip, isIntersecting: false },
          { target: lastStrip, isIntersecting: true },
        ])
        expect(firstStrip.style.opacity).toBe('0')
        expect(lastStrip.style.opacity).toBe('')
        expect(seen.puts).toBe(putsBefore)
        expect(counts.scrollListeners).toBe(listenersBefore)
      } finally {
        await unmount()
      }
    } finally {
      g.scrollY = 0
      page.height = 900
      clock = savedClock
      performance.now = realNow
      if (prevIO) Object.defineProperty(g, 'IntersectionObserver', prevIO)
      else delete g.IntersectionObserver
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

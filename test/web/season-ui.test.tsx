// The viewer decides what leaves the browser. One subscription for each city and country, even
// when the viewer, Team, a board card and Calendar all show the same place.
import { afterAll, afterEach, beforeAll, expect, setSystemTime, spyOn, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act, type ReactNode, StrictMode } from 'react'
import type { Root } from 'react-dom/client'
import { WEATHER_MS } from '../../src/core/seasons.ts'
import { Agenda, MonthGrid, TimeGrid } from '../../web/src/components/calendar/CalendarViews.tsx'
import { besideApp } from '../../web/src/components/files/viewers.ts'
import { CardConditions, LocalConditions, PeerConditions } from '../../web/src/components/LocalConditions.tsx'
import { SeasonLayer } from '../../web/src/components/SeasonLayer.tsx'
import { SkyCanvas } from '../../web/src/components/SkyCanvas.tsx'
import { SKY_HEIGHT } from '../../web/src/components/SkyPainter.ts'
import { seasonTier } from '../../web/src/components/season-tier.ts'
import { SeasonSettings } from '../../web/src/components/settings/SeasonSettings.tsx'
import { TeamPlaceEditor } from '../../web/src/components/team/TeamPlaceEditor.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { IDLE_TIMEOUT_MS } from '../../web/src/models/season-pace.ts'
import { defaults, SEASONS_KEY, seasonSettings } from '../../web/src/models/seasons.ts'
import { PHONE_QUERY } from '../../web/src/models/winter-choice.ts'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { changeSeasons, SeasonProvider } from '../../web/src/state/SeasonProvider.tsx'
import { setSnowFull, slowFrames } from '../../web/src/state/snow.ts'
import { changeWinter, resetWinter } from '../../web/src/state/winter.ts'
import { board, item, payload } from './support/board.tsx'
import { answers, restoreFetch, sent } from './support/fetch-answers.ts'
import { scenesHere } from './support/parts.ts'

const dom = new JSDOM('<!doctype html><body></body>', {
  url: 'http://localhost/',
  pretendToBeVisual: true,
})
const win = dom.window
const rootEl = win.document.body.appendChild(win.document.createElement('div'))
const saved = new Map<string, PropertyDescriptor | undefined>()
const now = Date.parse('2026-01-01T19:00Z')
const place = { label: 'Berlin', country: 'DE', zone: 'Europe/Berlin', point: { lat: 52.52, lon: 13.41 } }
const peer = { peer: 'member-1', name: 'Alex', place, cards: ['pane-42'] }
const weather = { sky: 'rain', temperature: 4, intensity: 0.23, day: false }
const holidays = [
  { date: '2026-01-01', name: 'Neujahr' },
  { date: '2026-01-03', name: 'Example day' },
]
let root: Root | undefined

beforeAll(async () => {
  await scenesHere()
  for (const key of [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Event',
    'MutationObserver',
    'localStorage',
    'getComputedStyle',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'IS_REACT_ACT_ENVIRONMENT' ? true : Reflect.get(win, key),
    })
  }
  setSystemTime(now)
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  slowFrames.set(false)
  restoreFetch()
  win.localStorage.clear()
  Reflect.deleteProperty(win.navigator, 'geolocation')
  Reflect.deleteProperty(win.document, 'hidden')
})
afterAll(() => {
  setSystemTime()
  for (const [key, was] of saved)
    if (was) Object.defineProperty(globalThis, key, was)
    else Reflect.deleteProperty(globalThis, key)
  win.close()
})

async function show(content: ReactNode, team = true, calendar = false, strict = false) {
  const { createRoot } = await import('react-dom/client')
  root ??= createRoot(rootEl)
  const data = payload({
    items: [item({ key: 'pane-42', name: 'Agent 100% · отчёт' })],
    ...(team && { teamRev: 1 }),
    ...(calendar && { calendar: { rev: 'r', busy: false, failing: 0, next: null } }),
  })
  await act(async () => {
    const page = (
      <I18nProvider lang="en">
        <BoardContext.Provider value={board({ data, now })}>
          <SeasonProvider>{content}</SeasonProvider>
        </BoardContext.Provider>
      </I18nProvider>
    )
    root?.render(strict ? <StrictMode>{page}</StrictMode> : page)
  })
}

function button(label: string) {
  const found = Array.from(rootEl.querySelectorAll('button')).find(
    b => b.getAttribute('aria-label') === label || b.textContent === label,
  )
  if (!found) throw new Error(`Missing button ${label}`)
  return found
}
async function click(label: string) {
  await act(async () => button(label).click())
}
const prefs = () => seasonSettings(win.localStorage.getItem(SEASONS_KEY), win.localStorage.getItem('board.snow'))
const savedPrefs = (value: object) => win.localStorage.setItem(SEASONS_KEY, JSON.stringify({ ...defaults, ...value }))

test('weather previews share one clock, sleep, survive refresh and respect motion and quality (#1320)', async () => {
  const calls = answers()
  const canvases = new Set<HTMLCanvasElement>()
  const sprites = new Set<HTMLCanvasElement>()
  const banks: ImageData[] = []
  const moons: ImageData[] = []
  let stars = 0
  let next: FrameRequestCallback | undefined
  let reduced = false
  let phone = false
  let contexts = 0
  let paints = 0
  let rainPaints = 0
  let skyPaints = 0
  let skyImages = 0
  let firstBankX = 0
  let firstBankWidth = 0
  let bankBottom = 0
  let strokes = 0
  class Path {
    moveTo() {}
    lineTo() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
    closePath() {}
    ellipse() {}
  }
  const gradient = () => ({ addColorStop() {} })
  class Context extends Path {
    constructor(
      readonly sky: boolean,
      readonly rain: boolean,
    ) {
      super()
    }
    clearRect() {
      paints++
      if (this.rain) rainPaints++
      if (this.sky) {
        skyPaints++
        skyImages = 0
      }
    }
    drawImage(image: HTMLCanvasElement, x: number, y: number, width = image.width, height = image.height) {
      if (!this.sky) return
      sprites.add(image)
      skyImages++
      if (!banks.length || image.width <= 192) return
      expect(Number.isInteger(x)).toBe(true)
      bankBottom = Math.max(bankBottom, y + height)
      if (skyImages === 2) {
        firstBankX = x
        firstBankWidth = width
      }
    }
    stroke() {
      strokes++
    }
    createImageData(width: number, height: number) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) }
    }
    putImageData(image: ImageData) {
      if (image.width === image.height) moons.push(image)
      else banks.push(image)
    }
    createLinearGradient = gradient
    createRadialGradient = gradient
    save() {}
    restore() {}
    translate() {}
    rotate() {}
    scale() {}
    setTransform() {}
    fillRect() {
      if (this.sky) stars++
    }
    arc() {}
    fill() {}
    beginPath() {}
  }
  const proto = win.HTMLCanvasElement.prototype
  const get = proto.getContext
  proto.getContext = function (this: HTMLCanvasElement, type: string) {
    // Desktop GPU with no WAAPI in jsdom exercises the single-canvas fallback.
    if (type === 'webgl') return { getExtension: () => null, getParameter: () => 'ANGLE NVIDIA' }
    canvases.add(this)
    contexts++
    return new Context(!!this.dataset.season, this.classList.contains('snow-canvas'))
  } as unknown as typeof get
  const globals = {
    Path2D: Path,
    requestAnimationFrame(frame: FrameRequestCallback) {
      if (next) throw new Error('Second weather clock')
      next = frame
      return 1
    },
    cancelAnimationFrame() {
      next = undefined
    },
  }
  const before = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: query === PHONE_QUERY ? phone : reduced && query.includes('reduced-motion'),
    }),
  })
  let clock = performance.now()
  const frames = (n: number, hz = 60) => {
    for (let i = 0; i < n; i++) {
      clock += 1000 / hz
      const run = next
      next = undefined
      run?.(clock)
    }
  }
  try {
    for (const kind of ['rain', 'day', 'night', 'partly', 'overcast', 'fog', 'wind', 'storm']) {
      dom.reconfigure({ url: `http://localhost/?weather=${kind}` })
      phone = reduced = false
      canvases.clear()
      banks.length = 0
      moons.length = 0
      firstBankWidth = bankBottom = 0
      paints = skyPaints = rainPaints = strokes = 0
      await show(<SeasonLayer key={kind} />)
      const canvas = rootEl.querySelector('canvas')
      if (!canvas) throw new Error(kind)
      clock = performance.now()
      frames(120)
      expect(paints).toBeGreaterThan(0)
      const full = skyImages
      const count = canvases.size
      const bytes = [...canvases].reduce((sum, c) => sum + c.width * c.height * 4, 0)
      // Only the two depths bake pixels, once each across all 120 frames.
      const cloudy = ['partly', 'overcast', 'storm', 'fog'].includes(kind)
      expect(banks.length).toBe(cloudy ? 2 : 0)
      expect(moons.length).toBe(kind === 'night' ? 1 : 0)
      if (cloudy) {
        expect(canvas.style.maskImage).toBe('')
        expect(bankBottom).toBeGreaterThan(0)
        expect(bankBottom).toBeLessThanOrEqual(SKY_HEIGHT)
        // The two distant banks overlap even after allowing for their tapered ends.
        if (kind === 'overcast') expect(firstBankWidth).toBeGreaterThan(win.innerWidth * 0.7)
      }
      if (kind !== 'rain') {
        expect(canvas.dataset.season).toBe(kind)
        expect(canvas.style.zIndex).toBe('-1')
        if (kind === 'wind') expect(skyPaints).toBe(60)
        else if (kind === 'day' || kind === 'night' || kind === 'partly') {
          expect(skyPaints).toBeGreaterThanOrEqual(12)
          expect(skyPaints).toBeLessThanOrEqual(19)
        } else {
          expect(skyPaints).toBeGreaterThanOrEqual(4)
          expect(skyPaints).toBeLessThanOrEqual(6)
        }
        expect(canvas.height).toBeLessThan(win.innerHeight)
        if (kind !== 'storm') expect(bytes).toBeLessThan(win.innerHeight * win.innerWidth * 4)
      }
      if (kind === 'storm' || kind === 'rain') {
        expect(strokes).toBeGreaterThan(0)
        // Without worker support the page still draws every desktop frame.
        expect(rainPaints).toBe(120)
        frames(120, 120)
        expect(rainPaints).toBe(240)
        const rain = rootEl.querySelector<HTMLCanvasElement>('.snow-layer[data-season=spring] canvas')
        expect(rain?.width).toBe(win.innerWidth)
        expect(rain?.height).toBe(win.innerHeight)
      }
      if (process.env.BOARD_WEATHER_COST) {
        const samples = []
        for (let i = 0; i < 7; i++) {
          const start = performance.now()
          frames(180)
          samples.push((performance.now() - start) / 180)
        }
        console.info(kind, 'ms per display tick', samples.sort((a, b) => a - b)[3], 'RGBA bytes', bytes)
      }
      expect(canvases.size).toBe(count)
      clock += IDLE_TIMEOUT_MS
      frames(60)
      expect(next).toBeUndefined()
      expect(canvas.width).toBe(0)
      win.dispatchEvent(new win.Event('pointerdown'))
      expect(next).toBeDefined()
      await show(null)
      expect(next).toBeUndefined()
      phone = true
      if (kind === 'rain' || kind === 'storm') {
        rainPaints = 0
        await show(<SeasonLayer />)
        clock = performance.now()
        frames(120)
        expect(rainPaints).toBe(60)
        expect(rootEl.querySelector<HTMLCanvasElement>('.snow-canvas')?.width).toBe(win.innerWidth)
        await show(null)
        if (kind === 'rain') continue
      }
      if (kind === 'overcast') {
        skyPaints = 0
        await show(<SeasonLayer />)
        clock = performance.now()
        frames(120)
        expect(skyPaints).toBeGreaterThan(0)
        expect(skyPaints).toBeLessThanOrEqual(9)
        expect(skyImages).toBeLessThan(full)
        await show(null)
      }
      reduced = true
      paints = strokes = 0
      banks.length = 0
      win.document.documentElement.dataset.theme = 'dark'
      await show(<SeasonLayer />)
      expect(rootEl.querySelector('canvas')?.dataset.season).toBe(kind)
      expect(paints).toBe(1)
      expect(banks.length).toBe(cloudy ? 2 : 0)
      for (const { width, height, data } of banks) {
        // A lit crest above a shaded belly, with transparent margins for wrapping.
        const red = (row: number) => data[(Math.floor(row * height) * width + width / 2) * 4] ?? 0
        expect(red(0.32)).toBeGreaterThan(red(0.65))
        for (let x = 0; x < width; x++) {
          expect(data[x * 4 + 3]).toBe(0)
          expect(data[((height - 1) * width + x) * 4 + 3]).toBe(0)
        }
        for (let y = 0; y < height; y++) {
          expect(data[y * width * 4 + 3]).toBe(0)
          expect(data[(y + 1) * width * 4 - 1]).toBe(0)
        }
      }
      expect(strokes > 0).toBe(kind === 'storm')
      expect(next).toBeUndefined()
      if (kind === 'fog') {
        await act(async () => setSnowFull(true))
        expect(paints).toBe(2)
        expect(next).toBeUndefined()
        await act(async () => setSnowFull(null))
      }
      await show(null)
      delete win.document.documentElement.dataset.theme
    }
    // Sample the cached disc on a still night. The preview never writes settings.
    const night = async (date: string) => {
      dom.reconfigure({ url: `http://localhost/?weather=night&moon=${date}` })
      stars = moons.length = 0
      await show(<SeasonLayer key={date} />)
      expect(stars).toBeGreaterThan(0)
      expect(win.localStorage.getItem(SEASONS_KEY)).toBeNull()
    }
    const channel = (x: number, y: number, component: number) => {
      const image = moons.at(-1)
      if (!image) throw new Error('Missing Moon')
      const r = image.width / 2
      return image.data[((r + y) * image.width + r + x) * 4 + component] ?? 0
    }
    const alpha = (x: number, y = 0) => channel(x, y, 3)
    await night('2026-12-09T00:52Z')
    expect(moons).toHaveLength(0)
    expect(skyImages).toBe(1) // Air only, no halo.
    await night('2026-12-11T18:00Z')
    expect(alpha(0)).toBeGreaterThan(0)
    expect(alpha(0)).toBeLessThan(6)
    expect(alpha(35)).toBeGreaterThan(200)
    await night('2026-12-18T18:30Z')
    expect(alpha(-15)).toBe(0)
    expect(alpha(-10)).toBeGreaterThan(200)
    expect(alpha(-10, 32)).toBeLessThan(50)
    await night('2026-12-24T01:28Z')
    expect(alpha(-24)).toBe(255)
    expect(alpha(24)).toBe(255)
    // Pewter in light mode, with a darker rim and a soft, low-contrast surface.
    expect(channel(0, 0, 2) - channel(0, 0, 0)).toBeLessThan(25)
    expect(channel(0, 0, 0)).toBeGreaterThan(channel(35, 0, 0))
    for (let x = -24; x < 24; x++) expect(Math.abs(channel(x, -10, 0) - channel(x + 1, -10, 0))).toBeLessThan(6)
    await night('2026-12-17T05:42Z')
    expect(alpha(-10)).toBe(0)
    expect(alpha(10)).toBe(255)
    expect(alpha(-2)).toBeGreaterThan(0)
    expect(alpha(-1)).toBeLessThan(alpha(0))
    expect(alpha(1)).toBeLessThan(255)
    await act(async () => changeSeasons({ home: { ...place, point: { lat: -34, lon: 18 } } }))
    expect(moons).toHaveLength(2)
    expect(alpha(-10)).toBe(255)
    expect(alpha(10)).toBe(0)
    await act(async () => changeSeasons({ home: { ...place, point: { lat: -35, lon: 18 } } }))
    expect(moons).toHaveLength(2)
    await show(null)
    win.localStorage.removeItem(SEASONS_KEY)

    // A Retina display keeps its own small canvas even when the sky is downsampled.
    const clear = { ...weather, sky: 'clear' } as const
    const dpr = win.devicePixelRatio
    const width = win.innerWidth
    const overlayDisc = () => rootEl.querySelector<HTMLCanvasElement>('[data-sky] > div canvas:last-of-type')
    reduced = phone = false
    moons.length = 0
    try {
      Reflect.set(win, 'devicePixelRatio', 2)
      await show(<SkyCanvas scene="night" weather={clear} moon={50} />)
      clock = performance.now()
      frames(20)
      const disc = overlayDisc()
      expect(disc?.style.width).toBe('40px')
      expect(disc?.width).toBe(80)
      Reflect.set(win, 'innerWidth', 1000)
      win.dispatchEvent(new win.Event('resize'))
      expect(overlayDisc()).toBe(disc) // Still there before the next paint.
      frames(20)
      expect(disc?.style.left).toBe('800px')
      Reflect.set(win, 'devicePixelRatio', 3)
      win.dispatchEvent(new win.Event('resize'))
      frames(20)
      expect(disc?.width).toBe(0)
      expect(overlayDisc()?.width).toBe(120)
      Reflect.set(win, 'devicePixelRatio', 1)
      frames(20) // No resize event when switching displays.
      expect(overlayDisc()).toBeNull()
      expect(skyImages).toBe(3)
      expect(moons).toHaveLength(2)
    } finally {
      await show(null)
      Reflect.set(win, 'devicePixelRatio', dpr)
      Reflect.set(win, 'innerWidth', width)
    }

    // On the GPU the outgoing Moon owns a running transform animation.
    const animated = new Set<Element>()
    const elements = win.HTMLElement.prototype
    Object.assign(elements, {
      animate(this: Element) {
        animated.add(this)
      },
      getAnimations(this: Element) {
        return animated.has(this) ? [{ cancel: () => animated.delete(this) }] : []
      },
    })
    try {
      expect(seasonTier().software).toBe(false)
      await show(<SkyCanvas scene="night" weather={clear} moon={50} />)
      clock = performance.now()
      frames(20)
      const disc = overlayDisc()
      if (!disc) throw new Error('Missing GPU Moon')
      expect(disc.style.width).toBe('40px')
      expect(animated.has(disc)).toBe(true)
      await show(<SkyCanvas scene="night" weather={clear} moon={0} />)
      expect(animated.has(disc)).toBe(false)
      expect(disc.width).toBe(0)
      expect(disc.height).toBe(0)
      frames(20)
      expect(overlayDisc()).toBeNull()
      expect(rootEl.querySelector('[data-sky] span')).not.toBeNull()
    } finally {
      await show(null)
      Reflect.deleteProperty(elements, 'animate')
      Reflect.deleteProperty(elements, 'getAnimations')
    }

    // A phase change under broken cloud leaves both cloud sprites in place.
    reduced = true
    const partly = { ...weather, sky: 'partly' } as const
    moons.length = banks.length = 0
    await show(<SkyCanvas scene="partly" weather={partly} moon={50} />)
    await show(<SkyCanvas scene="partly" weather={partly} moon={51} />)
    expect(moons).toHaveLength(2)
    expect(banks).toHaveLength(2)
    await show(null)

    // The worker keeps painting after the fade. A stationary page needs only the idle timer.
    dom.reconfigure({ url: 'http://localhost/?weather=rain' })
    reduced = phone = false
    const messages: unknown[] = []
    const workers: RainWorker[] = []
    const transfers: HTMLCanvasElement[] = []
    let refuseTransfer = false
    class RainWorker {
      onerror: (() => void) | null = null
      terminated = false
      constructor(readonly url: string) {
        workers.push(this)
      }
      postMessage(data: unknown) {
        messages.push(data)
      }
      terminate() {
        this.terminated = true
      }
    }
    const timers = spyOn(win, 'setTimeout')
    Object.assign(win, { Worker: RainWorker, OffscreenCanvasRenderingContext2D: Context })
    Object.assign(proto, {
      transferControlToOffscreen(this: HTMLCanvasElement) {
        const reused = transfers.includes(this)
        transfers.push(this)
        if (refuseTransfer || reused) throw new Error('Canvas cannot be transferred')
        return {}
      },
    })
    try {
      await show(<SeasonLayer />, true, false, true)
      clock = performance.now()
      frames(120)
      expect(workers).toHaveLength(1)
      expect(workers[0]?.url).toBe(besideApp('rain-worker.js'))
      expect(transfers).toHaveLength(1)
      expect(transfers[0] ?? null).toBe(rootEl.querySelector<HTMLCanvasElement>('.snow-canvas'))
      expect(messages[1]).toMatchObject({ scale: 1, width: win.innerWidth, intensity: 0.72 })
      expect(messages.at(-1)).toMatchObject({ alpha: 1 })
      expect(next).toBeUndefined()
      win.dispatchEvent(new win.Event('scroll'))
      expect(next).toBeDefined()
      frames(2)
      expect(next).toBeUndefined()
      const idle = timers.mock.calls.findLast(([, delay]) => delay && delay > IDLE_TIMEOUT_MS - 1000)?.[0]
      if (typeof idle !== 'function') throw new Error('Missing rain idle timer')
      clock += IDLE_TIMEOUT_MS
      idle()
      frames(60)
      expect(messages.at(-1)).toBeNull()
      expect(next).toBeUndefined()
      clock = performance.now()
      win.dispatchEvent(new win.Event('pointerdown'))
      frames(60)
      expect(messages.at(-1)).toMatchObject({ alpha: 1 })
      await show(null)
      expect(workers[0]?.terminated).toBe(true)
      for (const failure of ['onerror', 'transfer']) {
        refuseTransfer = failure === 'transfer'
        await show(<SeasonLayer />)
        const worker = workers.at(-1)
        if (failure === 'onerror') await act(async () => worker?.onerror?.())
        expect(worker?.terminated).toBe(true)
        const fresh = rootEl.querySelector('.snow-canvas')
        expect(fresh).not.toBeNull()
        expect(fresh).not.toBe(transfers.at(-1))
        rainPaints = 0
        clock = performance.now()
        frames(60)
        expect(rainPaints).toBe(60)
        await show(null)
      }
      refuseTransfer = false
      const tier = seasonTier()
      // jsdom has no Web Animations API. Software layers have no animations to cancel.
      Object.assign(proto, { getAnimations: () => [] })
      tier.software = true
      try {
        for (const kind of ['rain', 'storm']) {
          dom.reconfigure({ url: `http://localhost/?weather=${kind}` })
          messages.length = rainPaints = 0
          await show(<SeasonLayer />)
          clock = performance.now()
          frames(120)
          expect(transfers.at(-1) ?? null).toBe(rootEl.querySelector<HTMLCanvasElement>('.snow-canvas'))
          expect(messages[1]).toMatchObject({ software: true, scale: 1 })
          expect(rainPaints).toBe(0)
          expect(!!next).toBe(kind === 'storm')
          await show(null)
        }
        dom.reconfigure({ url: 'http://localhost/?weather=wind' })
        await show(<SeasonLayer />)
        clock = performance.now()
        frames(60)
        expect(rootEl.querySelectorAll('[data-sky="wind"] canvas')).toHaveLength(1)
        expect(skyImages).toBe(6)
        await show(null)

        dom.reconfigure({ url: 'http://localhost/?weather=rain' })
        refuseTransfer = true
        rainPaints = 0
        await show(<SeasonLayer />)
        clock = performance.now()
        frames(60)
        expect(rainPaints).toBe(60)
        expect(rootEl.querySelector<HTMLCanvasElement>('.snow-canvas')?.width).toBe(win.innerWidth)
        await show(null)
      } finally {
        Reflect.deleteProperty(proto, 'getAnimations')
        tier.software = false
        dom.reconfigure({ url: 'http://localhost/?weather=rain' })
      }
    } finally {
      timers.mockRestore()
      Reflect.deleteProperty(win, 'Worker')
      Reflect.deleteProperty(win, 'OffscreenCanvasRenderingContext2D')
      Reflect.deleteProperty(proto, 'transferControlToOffscreen')
    }
    savedPrefs({ choice: 'off' })
    await show(<SeasonLayer />)
    expect(rootEl.querySelector('canvas')).toBeNull()
    expect(calls).toHaveLength(0)
    await show(null)
    dom.reconfigure({ url: 'http://localhost/' })
    reduced = phone = false
    for (const sky of ['overcast', 'storm']) {
      await act(async () => root?.unmount())
      root = undefined
      setSystemTime(now)
      savedPrefs({ home: place, weather: true })
      const report = { ...weather, sky, wind: { speed: 14, from: 270 } }
      const changed = { ...report, wind: { speed: 30, from: 90 } }
      const requests = answers([200, { weather: report }], [200, { weather: changed }])
      await show(<SeasonLayer />)
      clock = performance.now()
      sprites.clear()
      frames(420)
      const mounted = contexts
      const ordinary = sprites.size
      const beforeTurn = firstBankX
      setSystemTime(now + WEATHER_MS + 60_000)
      await act(async () => {
        win.document.dispatchEvent(new win.Event('visibilitychange'))
      })
      expect(requests).toHaveLength(2)
      // Wind reverses in place. The first flash still starts eight seconds after mount.
      skyPaints = 0
      frames(120)
      expect(contexts).toBe(mounted)
      expect(firstBankX).toBeLessThan(beforeTurn)
      expect(firstBankX).toBeGreaterThan(beforeTurn - 6)
      if (sky === 'storm') expect(skyPaints).toBeGreaterThan(14)
      else expect(skyPaints).toBeLessThanOrEqual(11)
      expect(sprites.size).toBe(ordinary + (sky === 'storm' ? 1 : 0))
      frames(120)
      sprites.clear()
      skyPaints = 0
      frames(60)
      expect(skyPaints).toBeLessThanOrEqual(6)
      expect(sprites.size).toBe(ordinary)
      await show(null)
    }
  } finally {
    setSystemTime(now)
    await show(null)
    dom.reconfigure({ url: 'http://localhost/' })
    delete win.document.documentElement.dataset.theme
    Reflect.deleteProperty(win, 'matchMedia')
    proto.getContext = get
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
async function pick(selector: string, value: string) {
  const field = rootEl.querySelector<HTMLSelectElement>(selector)
  if (!field) throw new Error(selector)
  await act(async () => {
    field.value = value
    field.dispatchEvent(new win.Event('change', { bubbles: true }))
  })
}
async function expand() {
  const details = rootEl.querySelector('details')
  if (!details) throw new Error('Missing location picker')
  await act(async () => {
    details.open = true
    details.dispatchEvent(new win.Event('toggle'))
  })
}

test('the old snow-off browser can turn winter back on. Weather, holidays and animations are independent and slow mode is explained only when automatic', async () => {
  const calls = answers()
  win.localStorage.setItem('board.snow', '0')
  await show(<SeasonSettings />)
  expect(prefs().choice).toBe('off')
  await pick('select[aria-label="Seasonal effects"]', 'winter')
  expect(button('Snow').getAttribute('aria-checked')).toBe('true')
  await act(async () => {
    slowFrames.set(true)
  })
  expect(rootEl.textContent).toContain('Light winter:')
  await click('Full winter effects')
  expect(rootEl.textContent).not.toContain('Light winter:')
  await click('Full winter effects')
  expect(rootEl.textContent).not.toContain('Light winter:')
  await click('Public holidays')
  await click('Live weather')
  await pick('select[aria-label="Seasonal effects"]', 'off')
  expect(prefs()).toMatchObject({ choice: 'off', weather: true, holidays: true })
  await click('Live weather')
  expect(prefs()).toMatchObject({ choice: 'off', weather: false, holidays: true })
  expect(calls).toHaveLength(0)
})

test('restore automatic quality after overriding it without resetting the season or switching off ice', async () => {
  win.localStorage.setItem('board.snow', '1')
  win.localStorage.setItem('board.snowFull', '0')
  await show(<SeasonSettings />)
  expect(button('Full winter effects').getAttribute('aria-checked')).toBe('false')
  await click('Use automatic quality')
  expect(button('Full winter effects').getAttribute('aria-checked')).toBe('true')
  expect(rootEl.textContent).not.toContain('Use automatic quality')
  expect(win.localStorage.getItem('board.snowFull')).toBeNull()
  expect(win.localStorage.getItem('board.snow')).toBe('1')
  expect(button('Icicles').getAttribute('aria-checked')).toBe('true')
})

test('no location prompt until an explicit request. Keep only a rounded fix. Removing the place stops lookups', async () => {
  let prompts = 0
  Object.defineProperty(win.navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition(done: (position: object) => void) {
        prompts++
        done({ coords: { latitude: 52.52057, longitude: 13.40736 } })
      },
    },
  })
  const calls = answers([200, { weather }])
  await show(<SeasonSettings />)
  await expand()
  expect(prompts).toBe(0)
  await click('Use my location')
  expect(prompts).toBe(1)
  expect(prefs().home?.point).toEqual(place.point)
  expect(calls).toHaveLength(0)
  await click('Live weather')
  expect(sent(calls)).toEqual([['/api/seasons', 'POST', '1', { op: 'weather', point: place.point }]])
  await click('Remove location')
  expect(prefs().home).toBeNull()
  expect(calls[0]?.init?.signal?.aborted).toBe(true)
})

test('a dry forecast reports snow on the ground without saying it is snowing (#1260)', async () => {
  savedPrefs({ choice: 'auto', home: place, weather: true })
  answers([200, { weather: { sky: 'clear', intensity: 0, day: true, temperature: -16.4, snowDepthCm: 16 } }])
  await show(
    <>
      <SeasonSettings />
      <LocalConditions />
    </>,
  )
  expect(rootEl.textContent).toContain('16 cm')
  expect(rootEl.querySelector('.season-weather')?.getAttribute('title')).toContain('16 cm')
  expect(rootEl.querySelector('.season-weather')?.textContent).toContain('-16°C')
})

test('a snowman melts only while the page shows the winter he stands in (#1414)', async () => {
  const thaws = (calls: ReturnType<typeof answers>) =>
    sent(calls).flatMap(([url, , , body]) => (url === '/api/winter' && body?.op === 'thaw' ? [body.t] : []))
  for (const [sky, choice, told] of [
    ['snow', 'auto', [2]],
    ['rain', 'auto', []],
    ['snow', 'off', []],
  ] as const) {
    resetWinter()
    savedPrefs({ choice, home: place, weather: true })
    // The board is away for the winter, so he stays on this page; the forecast comes.
    const calls = answers([503, {}], [200, { weather: { ...weather, sky, temperature: 2 } }], [503, {}], [503, {}])
    changeWinter({ op: 'snowman', id: 'man-one', x: 0.5, r: [26, 20, 15], look: 'senior' })
    await show(<SeasonLayer />)
    await act(async () => {
      await new Promise(r => setTimeout(r, 5))
    })
    expect(thaws(calls)).toEqual([...told])
    await act(async () => root?.unmount())
    root = undefined
  }
  resetWinter()
})

test('a zone alone needs no provider and a card must be linked explicitly. Team hidden means no card, no peer traffic', async () => {
  const calls = answers()
  const content = (
    <>
      <TeamPlaceEditor peer={peer.peer} name={peer.name} />
      <PeerConditions peer={peer.peer} />
      <CardConditions cardKey="pane-42" />
    </>
  )
  await show(content)
  await expand()
  expect(rootEl.textContent).not.toContain('Use my location')
  await pick('.season-fields label select', 'Europe/Berlin')
  expect(rootEl.querySelector('.season-clock')?.textContent).toContain('20:00 · Evening')
  expect(rootEl.querySelector('.card-meter')).toBeNull()
  await pick('.season-fields label:last-of-type select', 'pane-42')
  expect(rootEl.querySelector('.card-meter')?.textContent).toContain('Alex')
  expect(prefs().people[0]?.cards).toEqual(['pane-42'])
  await click('Remove from Agent 100% · отчёт')
  expect(rootEl.querySelector('.card-meter')).toBeNull()
  await show(<CardConditions cardKey="pane-42" />, false)
  await act(async () => changeSeasons({ people: [peer], weather: true, holidays: true }))
  expect(rootEl.textContent).toBe('')
  expect(calls).toHaveLength(0)
})

test('Team, Calendar and cards use one lookup per place. Mark an eventless day in the agenda and in both grids', async () => {
  const calls = answers([200, { weather }], [200, { holidays }])
  savedPrefs({ home: place, people: [peer], weather: true, holidays: true })
  const props = {
    days: ['2026-01-01', '2026-01-02', '2026-01-03'],
    events: [],
    marks: { label: () => '', color: () => '' },
    lang: 'en',
    now,
    onPick: () => {},
    onDay: () => {},
  }
  await show(
    <>
      <LocalConditions />
      <PeerConditions peer={peer.peer} />
      <CardConditions cardKey="pane-42" />
      <Agenda {...props} />
      <MonthGrid {...props} month="2026-01-01" weekStart={1} />
      <TimeGrid {...props} />
    </>,
  )
  expect(sent(calls)).toEqual([
    ['/api/seasons', 'POST', '1', { op: 'weather', point: place.point }],
    ['/api/seasons', 'POST', '1', { op: 'holidays', country: 'DE', year: 2026 }],
  ])
  expect(rootEl.querySelector('.season-here')?.textContent).toContain('Happy New Year!')
  expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(3)
  expect(rootEl.querySelector('.card-meter')?.textContent).toContain('Day off · Neujahr')
  expect(rootEl.querySelector('.cal-agenda')?.textContent).toContain('Alex · Example day')
  expect(rootEl.querySelectorAll('.cal-month-dn .cal-holiday')).toHaveLength(2)
  expect(rootEl.querySelectorAll('.cal-day-head .cal-holiday')).toHaveLength(2)
  await act(async () => changeSeasons({ holidays: false }))
  expect(rootEl.querySelector('.cal-holiday')).toBeNull()
  expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(3)
})

test('a slow teammate forecast never blocks home weather. Disconnect cancels work and stale responses stay gone', async () => {
  let reply: ((res: Response) => void) | undefined
  let signal: AbortSignal | null | undefined
  const delayed = new Promise<Response>(r => {
    reply = r
  })
  const fake = async (_url: string | URL | Request, init?: RequestInit) => {
    if (JSON.parse(String(init?.body)).point.lat === 14) {
      signal = init?.signal
      return delayed
    }
    return Response.json({ weather })
  }
  const spy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(fake, { preconnect: fetch.preconnect }))
  try {
    savedPrefs({ home: place, weather: true, people: [{ ...peer, place: { ...place, point: { lat: 14, lon: 20 } } }] })
    await show(
      <>
        <LocalConditions />
        <PeerConditions peer={peer.peer} />
      </>,
    )
    expect(rootEl.querySelector('.season-here')?.textContent).toContain('4°C')
    expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(1)
    await act(async () => {
      win.dispatchEvent(new win.Event('offline'))
    })
    expect(signal?.aborted).toBe(true)
    await act(async () => {
      reply?.(Response.json({ weather }))
    })
    expect(rootEl.querySelectorAll('.season-weather')).toHaveLength(0)
  } finally {
    spy.mockRestore()
  }
})

test('hidden pages wait. A failed forecast gives a visible fallback and reconnection loads fresh data', async () => {
  Object.defineProperty(win.document, 'hidden', { configurable: true, value: true })
  const calls = answers(new Error('offline'), [200, { weather }])
  savedPrefs({ home: place, weather: true })
  await show(
    <>
      <SeasonSettings />
      <LocalConditions />
    </>,
  )
  expect(calls).toHaveLength(0)
  await act(async () => {
    Reflect.deleteProperty(win.document, 'hidden')
    win.document.dispatchEvent(new win.Event('visibilitychange'))
  })
  expect(rootEl.textContent).toContain('Weather unavailable')
  expect(rootEl.querySelector('.season-here')).toBeNull()
  await act(async () => {
    win.dispatchEvent(new win.Event('online'))
  })
  expect(rootEl.querySelector('.season-here')?.textContent).toContain('4°C')
  expect(calls).toHaveLength(2)
})

test('the optional time zone picker reads only the saved extra zones on demand. City search waits for submit', async () => {
  const calls = answers(
    [200, { zones: [{ zone: 'Asia/Tokyo', label: 'Tokyo office' }, { zone: 'Invalid', label: 'bad' }, null] }],
    [200, { cities: [place] }],
  )
  await show(<SeasonSettings />, false, true)
  expect(calls.length).toBe(0)
  await expand()
  expect(calls.map(c => c.url)).toEqual(['/api/calendar?zones=only'])
  expect(rootEl.querySelector('optgroup')?.textContent).toBe('Tokyo office · Asia/Tokyo')
  const field = rootEl.querySelector<HTMLInputElement>('input[type=search]')
  if (!field) throw new Error('Missing search')
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(field, 'Berlin')
    field.dispatchEvent(new win.Event('input', { bubbles: true }))
  })
  expect(calls.length).toBe(1)
  await click('Search')
  expect(sent(calls).at(-1)).toEqual(['/api/seasons', 'POST', '1', { op: 'cities', query: 'Berlin', lang: 'en' }])
  await click('Berlin')
  expect(prefs().home).toEqual(place)
  expect(calls.length).toBe(2)
})

// The bells component (#1091): silent until a gesture unlocks audio, one jingle at a time across tabs,
// nothing in a hidden tab, nothing with the switch off, and no error where the browser has no audio.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { BELLS_KEY, BELLS_LAST_KEY, MAX_WAIT_MS } from '../../web/src/models/bells.ts'

describe('SleighBells (#1091)', () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  const win = dom.window as unknown as Record<string, unknown> & Window
  const g = globalThis as Record<string, unknown>
  const KEYS = ['window', 'document', 'localStorage', 'Event', 'StorageEvent'] as const
  const saved = new Map<string, unknown>()
  const timers: { fn: () => void; ms: number; id: number }[] = []
  /** The bells' own timers: a wait of minutes (React's scheduler sets short ones). */
  const bellTimers = () => timers.filter(t => t.ms >= 60_000)
  let nextId = 1
  const started: number[] = []
  let gesture = true
  let visible = true
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout

  class FakeCtx {
    state: AudioContextState = 'suspended'
    sampleRate = 22050
    destination = {}
    resume() {
      if (gesture) this.state = 'running'
      return Promise.resolve()
    }
    close() {
      return Promise.resolve()
    }
    createBuffer(_c: number, n: number) {
      return { length: n, copyToChannel() {} }
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start: () => started.push(1) }
    }
  }

  beforeAll(() => {
    for (const k of KEYS) saved.set(k, g[k])
    g.IS_REACT_ACT_ENVIRONMENT = true
    g.window = win
    g.document = dom.window.document
    g.localStorage = dom.window.localStorage
    g.Event = dom.window.Event
    g.StorageEvent = dom.window.StorageEvent
    Object.defineProperty(dom.window.document, 'visibilityState', { get: () => (visible ? 'visible' : 'hidden') })
    g.setTimeout = ((fn: () => void, ms: number) => {
      const id = nextId++
      timers.push({ fn, ms, id })
      return id
    }) as unknown as typeof setTimeout
    g.clearTimeout = ((id: number) => {
      const i = timers.findIndex(t => t.id === id)
      if (i >= 0) timers.splice(i, 1)
    }) as unknown as typeof clearTimeout
  })
  afterAll(() => {
    g.setTimeout = realSet
    g.clearTimeout = realClear
    for (const k of KEYS) g[k] = saved.get(k)
  })

  async function mount(): Promise<() => Promise<void>> {
    const { createRoot } = await import('react-dom/client')
    const { SleighBells } = await import('../../web/src/components/SleighBells.tsx')
    const host = dom.window.document.createElement('div')
    dom.window.document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => root.render(<SleighBells />))
    return async () => {
      await act(async () => root.unmount())
      host.remove()
    }
  }
  const touch = () => act(async () => void win.dispatchEvent(new dom.window.Event('pointerup')))
  const fire = () =>
    act(async () => {
      const t = bellTimers()[0]
      if (t) timers.splice(timers.indexOf(t), 1)
      t?.fn()
      await Promise.resolve()
    })

  test('silent until a gesture unlocks audio, then one jingle; a second tab within the gap, a hidden tab and a suspended context stay quiet', async () => {
    win.AudioContext = FakeCtx
    dom.window.localStorage.setItem(BELLS_KEY, '1')
    dom.window.localStorage.removeItem(BELLS_LAST_KEY)
    const unmount = await mount()
    expect(bellTimers().length).toBe(1)
    expect(bellTimers()[0]?.ms).toBeLessThanOrEqual(MAX_WAIT_MS)
    await fire() // nobody touched the page: no context, no sound, no key
    expect(started.length).toBe(0)
    expect(dom.window.localStorage.getItem(BELLS_LAST_KEY)).toBeNull()
    gesture = false
    await touch() // Esc or a scroll: the browser keeps it suspended
    await fire()
    expect(started.length).toBe(0)
    gesture = true
    await touch()
    await fire()
    expect(started.length).toBe(1)
    expect(dom.window.localStorage.getItem(BELLS_LAST_KEY)).not.toBeNull()
    await fire() // another tab (or this one) rang a moment ago
    expect(started.length).toBe(1)
    dom.window.localStorage.removeItem(BELLS_LAST_KEY)
    visible = false
    await fire()
    expect(started.length).toBe(1)
    visible = true
    await unmount()
    expect(bellTimers().length).toBe(0)
  })

  test('for an occasion they ring at once, only when they are on, may sound, and somebody looks (#1415)', async () => {
    const { ringBells } = await import('../../web/src/components/SleighBells.tsx')
    started.length = 0
    win.AudioContext = FakeCtx
    dom.window.localStorage.setItem(BELLS_KEY, '0')
    let unmount = await mount()
    await touch()
    ringBells()
    expect(started.length).toBe(0)
    await unmount()
    dom.window.localStorage.setItem(BELLS_KEY, '1')
    unmount = await mount()
    ringBells() // no gesture yet
    expect(started.length).toBe(0)
    await touch()
    visible = false
    ringBells()
    expect(started.length).toBe(0)
    visible = true
    ringBells()
    expect(started.length).toBe(1)
    await unmount()
    ringBells()
    expect(started.length).toBe(1)
  })

  test('switch off: no timers at all; no AudioContext: no error', async () => {
    started.length = 0
    dom.window.localStorage.setItem(BELLS_KEY, '0')
    let unmount = await mount()
    await touch()
    expect(bellTimers().length).toBe(0)
    await unmount()
    dom.window.localStorage.setItem(BELLS_KEY, '1')
    win.AudioContext = undefined
    unmount = await mount()
    await touch()
    expect(bellTimers().length).toBe(0)
    await unmount()
    expect(started.length).toBe(0)
  })
})

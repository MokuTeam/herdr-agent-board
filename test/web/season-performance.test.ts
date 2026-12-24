import { expect, test } from 'bun:test'
import { skyPainter } from '../../web/src/components/SkyPainter.ts'
import { seasonEngine } from '../../web/src/components/season-engine.ts'
import { seasonHud } from '../../web/src/components/season-hud.ts'
import { particleScale, softwareRenderer } from '../../web/src/components/season-tier.ts'
import { SeasonClock } from '../../web/src/models/season-clock.ts'
import { PHONE_QUERY } from '../../web/src/models/winter-choice.ts'

test('full GPU particles follow the display, light and software bound viewport commits (#1331)', () => {
  for (const hz of [60, 120, 144]) {
    for (const [software, light, rate] of [
      [false, false, hz],
      [false, true, 30],
      [true, false, 20],
      [true, true, 20],
    ] as const) {
      const clock = new SeasonClock(software)
      let paints = 0
      for (let i = 0; i < hz; i++) {
        clock.frame(100 + (i * 1000) / hz, 0, 0, light, true)
        if (clock.particleDue) paints++
      }
      expect(paints).toBe(rate)
    }
  }
})

test('full GPU snow at 120 Hz respects phone, touch, moving cards and dragging (#1331)', () => {
  let next: FrameRequestCallback | undefined
  let media = ''
  let drag = false
  const moving: object[] = []
  const events = { addEventListener() {}, removeEventListener() {} }
  const globals = {
    window: { ...events, matchMedia: (query: string) => ({ matches: query === media }) },
    document: {
      ...events,
      documentElement: { dataset: {} },
      body: { classList: { contains: (name: string) => drag && name === 'dragging' } },
      getElementsByClassName: (name: string) => (name === 'card moving' ? moving : []),
      createElement: () => ({ getContext: () => ({ getExtension: () => null, getParameter: () => 'Apple GPU' }) }),
    },
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      next = fn
      return 1
    },
    cancelAnimationFrame: () => {
      next = undefined
    },
  }
  const old = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  try {
    const rates: number[] = []
    for (media of [PHONE_QUERY, '(any-pointer: coarse)', '']) {
      let paints = 0
      const engine = seasonEngine({} as HTMLCanvasElement, {
        snow: true,
        reduced: false,
        enabled: () => true,
        auto: () => false,
        light: () => false,
        frame() {
          if (engine.clock.particleDue) paints++
          return true
        },
      })
      engine.start()
      // A fresh test process starts its clock near 0, where no page draws its first frame.
      const start = performance.now() + 1000
      let i = 0
      const second = () => {
        paints = 0
        for (let j = 0; j < 120; j++) next?.(start + (i++ * 1000) / 120)
        rates.push(paints)
      }
      second()
      if (!media) {
        moving.push({})
        second()
        moving.pop()
        drag = true
        second()
        drag = false
        second()
      }
      engine.dispose()
    }
    expect(rates).toEqual([30, 30, 120, 30, 30, 120])
  } finally {
    for (const [key, descriptor] of old)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
  }
})

test('renderer names distinguish software from likely hardware (#1331)', () => {
  for (const name of [
    'no WebGL',
    'ANGLE (Google, Vulkan SwiftShader Device)',
    'Mesa llvmpipe',
    'SOFTWARE',
    'Microsoft Basic Render Driver',
    'softpipe',
  ])
    expect(softwareRenderer(name)).toBe(true)
  for (const name of ['ANGLE (Intel UHD Graphics)', 'Apple GPU', 'AMD Radeon', 'NVIDIA RTX'])
    expect(softwareRenderer(name)).toBe(false)
})

test('sky bakes once on GPU and software copies only when a depth moves a backing pixel (#1331)', () => {
  for (const gpu of [false, true])
    for (const scale of [1, 0.5]) {
      const sky = skyPainter('overcast', true)
      let paints = 0
      let previous = ''
      for (let i = 0; i < 60; i++) {
        const time = i / 30
        sky.advance(time, { speed: 60, from: 270 })
        const positions = [2.5, 6].map(speed => Math.round(time * speed * scale)).join(',')
        const due = sky.needsPaint(time, scale, gpu, i === 0)
        expect(due).toBe(gpu ? i === 0 : positions !== previous)
        if (due) paints++
        previous = positions
      }
      expect(paints).toBe(gpu ? 1 : scale === 1 ? 17 : 9)
      expect(sky.needsPaint(2, scale, gpu, true)).toBe(true)
    }
})

test('ambient GPU layers schedule transform and opacity only, including wind and clear skies (#1331)', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const animations: Keyframe[][] = []
  const gradient = () => ({ addColorStop() {} })
  const ctx = new Proxy(
    {
      createLinearGradient: gradient,
      createRadialGradient: gradient,
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
    },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
  ) as unknown as CanvasRenderingContext2D
  const host = { append() {} } as unknown as HTMLElement
  const createElement = () => ({
    style: {},
    getContext: () => ctx,
    animate: (frames: Keyframe[]) => animations.push(frames),
  })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
  try {
    for (const kind of ['day', 'night', 'partly', 'overcast', 'wind', 'storm', 'fog'] as const) {
      const sky = skyPainter(kind, kind !== 'night')
      animations.length = 0
      let paints = 0
      for (let i = 0; i < 600; i++) {
        const time = i / 60
        sky.advance(time, undefined)
        if (sky.needsPaint(time, 1, true, i === 0)) {
          sky.paint(ctx, 1280, time, false, false, undefined, host)
          paints++
        }
        sky.updateFlash(time, 1280, false)
      }
      expect(paints).toBe(1)
      expect(animations.length).toBeGreaterThan(0)
      for (const frames of animations)
        for (const frame of frames)
          for (const key of Object.keys(frame)) expect(['transform', 'opacity']).toContain(key)
      sky.dispose()
    }
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

test('HUD off requires neither a document listener nor a frame (#1331)', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: { search: '?weather=snow&glass=0' } },
  })
  try {
    expect(seasonHud()).toBeUndefined()
  } finally {
    if (old) Object.defineProperty(globalThis, 'window', old)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

test('HUD samples visible intervals, reuses the null-context decision and cleans up (#1331)', () => {
  let next: FrameRequestCallback | undefined
  let probes = 0,
    listeners = 0
  const classes = new Set<string>()
  const panel = { style: {}, textContent: '', remove() {} }
  const globals = {
    window: { location: { search: '?perf=1' }, devicePixelRatio: 2 },
    document: {
      documentElement: {
        classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
      },
      createElement: (tag: string) =>
        tag === 'pre'
          ? panel
          : {
              getContext() {
                probes++
                return null
              },
            },
      body: { append() {} },
      querySelectorAll: () => [{ width: 800, height: 450 }],
      addEventListener() {
        listeners++
      },
      removeEventListener() {
        listeners--
      },
    },
    requestAnimationFrame: (fn: FrameRequestCallback) => {
      next = fn
      return 1
    },
    cancelAnimationFrame: () => {
      next = undefined
    },
  }
  const old = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, globals)
  try {
    globals.window.location.search = '?glass=0'
    expect(seasonHud()).toBeUndefined()
    expect(classes.size).toBe(0)
    globals.window.location.search = '?perf=1'
    const cleanup = seasonHud()
    expect(classes.size).toBe(0)
    for (let i = 0; i <= 500; i++) next?.(20 * i)
    expect(panel.textContent).toContain('Software · no WebGL')
    expect(panel.textContent).toContain('50.0 fps · p50/p95/max 20.0/20.0/20.0 ms')
    expect(panel.textContent).toContain('0 >25 ms in 10.0 s')
    expect(panel.textContent).toContain('DPR 2 · 800×450')
    expect(particleScale(2, false, 1000, 600)).toBe(0.75)
    expect(particleScale(2, false, 3840, 2160) ** 2 * 3840 * 2160).toBeCloseTo(900000)
    expect(probes).toBe(1)
    expect(panel.textContent).toContain('glass on')
    cleanup?.()
    globals.window.location.search = '?perf=1&glass=0'
    const stop = seasonHud()
    expect(classes.has('perf-no-glass')).toBe(true)
    next?.(100)
    next?.(1100)
    expect(panel.textContent).toContain('glass off')
    stop?.()
    expect(classes.size).toBe(0)
    expect(next).toBeUndefined()
    expect(listeners).toBe(0)
  } finally {
    for (const [key, descriptor] of old)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
  }
})

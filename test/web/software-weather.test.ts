import { expect, test } from 'bun:test'
import { skyPainter, windStrip } from '../../web/src/components/SkyPainter.ts'
import { particleScale } from '../../web/src/components/season-tier.ts'
import { SeasonClock } from '../../web/src/models/season-clock.ts'

for (const light of [false, true]) {
  test(`snow viewport paints and backing pixels in one second, light=${light} (#1331)`, () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'document')
    try {
      for (const software of [true, false]) {
        const gl = { getExtension: () => null, getParameter: () => 'Apple GPU' }
        const createElement = () => ({ getContext: () => (software ? null : gl) })
        Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
        const scale = particleScale(1, light, 1684, 770)
        const area = Math.floor(1684 * scale) * Math.floor(770 * scale)
        const clock = new SeasonClock(software, undefined, 'snow')
        let paints = 0
        for (let i = 0; i < 60; i++) {
          clock.frame(1000 + (i * 1000) / 60, 0, 0, light, false)
          if (clock.particleDue) paints++
        }
        const rate = software ? (light ? 12 : 15) : light ? 30 : 60
        expect(paints).toBe(rate)
        expect(area * paints).toBe((software ? 1263 * 577 : 1684 * 770) * rate)
      }
    } finally {
      if (old) Object.defineProperty(globalThis, 'document', old)
      else Reflect.deleteProperty(globalThis, 'document')
    }
  })

  test(`wind paints and CSS area in seven seconds, light=${light} (#1331)`, () => {
    const clock = new SeasonClock(true, undefined, 'wind')
    const sky = skyPainter('wind', true)
    const { scale, height, reach } = windStrip({ speed: 42, from: 255 }, light, 1684)
    const ticks: number[] = []
    for (let i = 0; i < 420; i++) {
      clock.frame(1000 + (i * 1000) / 60, 0, 0, light, false)
      sky.advance(i / 60, { speed: 42, from: 255 })
      if (clock.skyDue('wind') && sky.needsPaint(i / 60, scale, false, !ticks.length, true, reach)) ticks.push(i)
    }
    const frames = light ? 7 : 6
    expect(ticks.every((tick, i) => tick === i * frames)).toBe(true)
    expect(1684 * height * ticks.length).toBe(1684 * 320 * (light ? 60 : 70))
    expect(Math.floor(1684 * scale) * Math.floor(height * scale)).toBe(light ? 572 * 108 : 707 * 134)
    expect(windStrip(undefined, light, 1684).height).toBe(light ? 128 : 196)
  })
}

test('storm flash never forces a cloud repaint or competes with rain at 60 Hz (#1331)', () => {
  const sky = skyPainter('storm', true)
  const clock = new SeasonClock(true)
  let paints = 0
  for (let i = 0; i < 720; i++) {
    clock.frame(1000 + (i * 1000) / 60, 0, 0, false, false)
    sky.advance(i / 60, { speed: 18, from: 255 })
    if (clock.skyDue('storm') && sky.needsPaint(i / 60, 1, false, !paints, true)) {
      expect(clock.particleDue).toBe(false)
      paints++
    }
  }
  expect(paints * 1684 * 320).toBe(31 * 1684 * 320)
})

test('software phones keep their particle and sky cadence (#1331)', () => {
  const clock = new SeasonClock(true, undefined, 'wind', () => true)
  let particles = 0
  let wind = 0
  for (let i = 0; i < 60; i++) {
    clock.frame(1000 + (i * 1000) / 60, 0, 0, true, false)
    if (clock.particleDue) particles++
    if (clock.skyDue('wind')) wind++
  }
  expect([particles, wind]).toEqual([20, 30])
})

test('software lightning reuses one small glow through rise, peak and fade (#1331)', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const gradient = () => ({ addColorStop() {} })
  const ctx = new Proxy(
    {
      createLinearGradient: gradient,
      createRadialGradient: gradient,
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
  ) as unknown as CanvasRenderingContext2D
  const children: HTMLCanvasElement[] = []
  const overlay = {
    append(image: HTMLCanvasElement) {
      Object.assign(image, { parentElement: overlay })
      children.push(image)
    },
  } as unknown as HTMLElement
  const createElement = () => ({ style: {}, getContext: () => ctx })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
  try {
    const sky = skyPainter('storm', true)
    for (const time of [0, 8.2, 8.42, 11]) {
      sky.paint(ctx, 1684, time, false, false, undefined, undefined, 1, overlay)
      expect(children).toHaveLength(1)
      const glow = children[0]?.style
      expect(glow?.width).toBe('520px')
      expect(glow?.height).toBe('214px')
      if (time === 8.42) expect(Number(glow?.opacity)).toBeCloseTo(0.76)
      if (time === 11) expect(glow?.opacity).toBe('0')
    }
    sky.dispose()
  } finally {
    if (old) Object.defineProperty(globalThis, 'document', old)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

test('wind waits for a backing pixel on software and only bakes once on GPU (#1331)', () => {
  const wind = { speed: 15, from: 0 }
  for (const light of [true, false]) {
    const { scale, reach } = windStrip(wind, light, 1684)
    for (const gpu of [false, true]) {
      const sky = skyPainter('wind', true)
      let paints = 0
      for (let i = 0; i < 60; i++) {
        sky.advance(i / 60, wind)
        if (sky.needsPaint(i / 60, gpu ? 1 : scale, gpu, !i, !gpu, reach)) paints++
      }
      expect(paints).toBe(gpu ? 1 : light ? 4 : 5)
    }
  }
})

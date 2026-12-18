import { expect, test } from 'bun:test'
import { skyPainter, windStrip } from '../../web/src/components/SkyPainter.ts'
import { particleScale, snowCount } from '../../web/src/components/season-tier.ts'
import { SeasonClock } from '../../web/src/models/season-clock.ts'

for (const light of [false, true]) {
  test(`snow viewport paints and backing pixels in one second, light=${light} (#1331)`, () => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'document')
    try {
      for (const software of [true, false]) {
        const gl = { getExtension: () => null, getParameter: () => 'Apple GPU' }
        const createElement = () => ({ getContext: () => (software ? null : gl) })
        Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
        const scale = particleScale(1, light, 1684, 770, software)
        expect(snowCount(1684, 770, light, 0.72, software)).toBe(light ? (software ? 12 : 23) : 39)
        expect(snowCount(1684, 770, light, 0.72, false)).toBe(light ? 23 : 39)
        expect(particleScale(1, light, 1684, 770)).toBe(software ? 0.75 : 1)
        const area = Math.floor(1684 * scale) * Math.floor(770 * scale)
        const clock = new SeasonClock(software, undefined, 'snow')
        let paints = 0
        for (let i = 0; i < 60; i++) {
          clock.frame(1000 + (i * 1000) / 60, 0, 0, light, false)
          if (clock.particleDue) paints++
        }
        const rate = software || light ? 30 : 60
        expect(paints).toBe(rate)
        expect(area * paints).toBe(1684 * 770 * rate)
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

test('storm keeps 30 Hz flash ticks and its cloud paint budget at 60 Hz (#1331)', () => {
  const sky = skyPainter('storm', true)
  const clock = new SeasonClock(true)
  let paints = 0
  let flashes = 0
  for (let i = 0; i < 720; i++) {
    clock.frame(1000 + (i * 1000) / 60, 0, 0, false, false)
    if (clock.due) flashes++
    sky.advance(i / 60, { speed: 18, from: 255 })
    if (clock.skyDue('storm') && sky.needsPaint(i / 60, 1, false, !paints, true)) {
      expect(clock.particleDue).toBe(false)
      paints++
    }
  }
  expect(flashes).toBe(360)
  expect(paints * 1684 * 320).toBe(31 * 1684 * 320)
})

test('software phones keep their particle and sky cadence (#1331)', () => {
  const clock = new SeasonClock(true, undefined, 'wind', () => true)
  const snow = new SeasonClock(true, undefined, 'snow', () => true)
  let particles = 0
  let wind = 0
  for (let i = 0; i < 60; i++) {
    clock.frame(1000 + (i * 1000) / 60, 0, 0, true, false)
    snow.frame(1000 + (i * 1000) / 60, 0, 0, true, false)
    if (snow.particleDue) particles++
    if (clock.skyDue('wind')) wind++
  }
  expect([particles, wind]).toEqual([20, 30])
})

test('software wind paints air and currents on one visible canvas (#1331)', () => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const draws: number[][] = []
  const gradient = () => ({ addColorStop() {} })
  const sprite = new Proxy(
    { createLinearGradient: gradient, createRadialGradient: gradient },
    { get: (target, key) => Reflect.get(target, key) ?? (() => {}) },
  )
  const ctx = Object.create(sprite) as CanvasRenderingContext2D
  ctx.drawImage = (image: CanvasImageSource) => {
    const { width, height } = image as HTMLCanvasElement
    draws.push([width, height])
  }
  const children: HTMLCanvasElement[] = []
  const overlay = { append: (image: HTMLCanvasElement) => children.push(image) } as unknown as HTMLElement
  const createElement = () => ({ style: {}, getContext: () => sprite })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
  try {
    const sky = skyPainter('wind', true)
    const wind = { speed: 42, from: 255 }
    for (const light of [false, true]) {
      draws.length = 0
      sky.paint(ctx, 1684, 1, false, light, wind, undefined, windStrip(wind, light, 1684).scale, overlay)
      expect(children).toHaveLength(0)
      expect(draws[0]).toEqual([8, 160])
      expect(draws.slice(1)).toHaveLength(light ? 2 : 5)

      const band = windStrip(undefined, light, 1684)
      draws.length = 0
      sky.paint(ctx, 1684, 2, false, light, undefined, undefined, band.scale, overlay, band.top)
      expect(children).toHaveLength(0)
      expect(draws.slice(0, 2)).toEqual([
        [8, 160],
        [8, 160],
      ])
      expect(draws.slice(2)).toHaveLength(light ? 2 : 5)
    }
    sky.dispose()
  } finally {
    if (old) Object.defineProperty(globalThis, 'document', old)
    else Reflect.deleteProperty(globalThis, 'document')
  }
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

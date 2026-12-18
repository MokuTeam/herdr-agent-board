import { expect, spyOn, test } from 'bun:test'
import { receiveRain } from '../../web/src/components/rain-worker.ts'
import { particleCount, SeasonParticles } from '../../web/src/models/season-particles.ts'

test('rain worker follows layout, weather and view changes on one clock and releases the surface on hide', () => {
  const step = spyOn(SeasonParticles.prototype, 'step')
  const edges = spyOn(SeasonParticles.prototype, 'setEdges')
  let next: FrameRequestCallback | undefined
  const animation = {
    requestAnimationFrame(callback: FrameRequestCallback) {
      if (next) throw new Error('Second rain clock')
      next = callback
      return 1
    },
    cancelAnimationFrame() {
      next = undefined
    },
  }
  const before = Object.keys(animation).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.assign(globalThis, animation)
  const canvas = { width: 0, height: 0, getContext: (): unknown => ctx }
  const strokes: number[] = []
  const slopes: number[] = []
  let paints = 0
  let startX = 0
  const ctx = {
    canvas,
    strokeStyle: '',
    globalAlpha: 1,
    setTransform() {},
    clearRect() {
      paints++
      strokes.length = slopes.length = 0
    },
    beginPath() {},
    moveTo(x: number) {
      startX = x
    },
    lineTo(x: number) {
      slopes.push(x - startX)
    },
    stroke() {
      strokes.push(this.globalAlpha)
    },
  }
  const draw = (now: number) => {
    const callback = next
    if (!callback) throw new Error('Missing rain frame')
    next = undefined
    callback(now)
  }
  const layout = {
    width: 800,
    height: 500,
    floor: 1200,
    scale: 1.5,
    software: false,
    light: false,
    intensity: 1,
    wind: 0.6,
    edges: [{ x: 10, right: 180, y: 950 }],
  }
  const view = { x: 12, y: 40, dark: false, alpha: 0.5 }
  try {
    receiveRain({ canvas: canvas as unknown as OffscreenCanvas })
    receiveRain(layout)
    expect(edges).toHaveBeenCalledWith(layout.edges)
    expect(next).toBeUndefined()
    receiveRain(view)
    draw(100)
    expect([canvas.width, canvas.height]).toEqual([1200, 750])
    expect(step.mock.calls.at(-1)).toEqual([1 / 60, 12, 40, 1200])
    expect(ctx.strokeStyle).toBe('#3272af')
    expect(strokes).toEqual([0.11, 0.235])
    expect(slopes).toHaveLength(particleCount('spring', 800, 500, false, 1))
    expect(slopes.every(dx => dx < 0)).toBe(true)

    receiveRain({ ...layout, width: 600, light: true, intensity: 0.4, wind: -0.5 })
    receiveRain({ x: 0, y: 150, dark: true, alpha: 1 })
    draw(116)
    expect(canvas.width).toBe(900)
    expect(step.mock.calls.at(-1)).toEqual([0.016, 0, 150, 1200])
    expect(ctx.strokeStyle).toBe('#a1daff')
    expect(strokes).toEqual([0.22, 0.47])
    expect(slopes).toHaveLength(particleCount('spring', 600, 500, true, 0.4))
    expect(slopes.every(dx => dx > 0)).toBe(true)

    const beforeLight = step.mock.calls.length
    for (let i = 1; i <= 120; i++) draw(116 + (i * 1000) / 120)
    expect(step.mock.calls.length - beforeLight).toBe(30)

    receiveRain(null)
    expect(next).toBeUndefined()
    expect([canvas.width, canvas.height]).toEqual([1, 1])
    receiveRain(view)
    draw(5000)
    expect(step.mock.calls.at(-1)).toEqual([1 / 60, 12, 40, 1200])
    expect(canvas.width).toBe(900)

    for (const [software, light, rate] of [
      [true, false, 20],
      [true, true, 20],
      [false, false, 120],
      [false, true, 30],
    ] as const) {
      receiveRain(null)
      receiveRain({ ...layout, width: 1684, height: 770, scale: software ? 0.75 : 1, software, light })
      receiveRain(view)
      paints = 0
      for (let i = 0; i < 120; i++) draw(6000 + (i * 1000) / 120)
      expect(paints).toBe(rate)
      expect([canvas.width, canvas.height]).toEqual(software ? [1263, 577] : [1684, 770])
    }
    receiveRain(null)
  } finally {
    step.mockRestore()
    edges.mockRestore()
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

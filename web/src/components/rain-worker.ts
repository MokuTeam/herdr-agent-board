// The page owns visibility, fade, wind and layout. Between changes the drops follow
// the display here, even while the page is busy measuring or updating cards.
import { SeasonClock } from '../models/season-clock.ts'
import { type Edge, SeasonParticles } from '../models/season-particles.ts'
import { MAX_DT } from '../models/snow.ts'
import { seasonPainter } from './SeasonPainter.ts'

export interface RainView {
  x: number
  y: number
  dark: boolean
  alpha: number
}

export interface RainLayout {
  width: number
  height: number
  floor: number
  scale: number
  software: boolean
  light: boolean
  intensity: number
  wind: number | undefined
  edges: Edge[]
}

export type RainMessage = { canvas: OffscreenCanvas } | RainLayout | RainView | null

const rain = new SeasonParticles('spring')
const paint = seasonPainter('spring')
let ctx: OffscreenCanvasRenderingContext2D
let layout: RainLayout
let view: RainView
let clock: SeasonClock
let last = 0
let frame = 0

function draw(now: number) {
  if (layout.light || layout.software) {
    clock.frame(now, 0, 0, layout.light, false)
    if (!clock.particleDue) {
      frame = requestAnimationFrame(draw)
      return
    }
  }
  const { x, y, alpha, dark } = view
  const { width, height, floor, scale } = layout
  const w = Math.max(1, Math.floor(width * scale))
  const h = Math.max(1, Math.floor(height * scale))
  const canvas = ctx.canvas
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w
    canvas.height = h
  }
  rain.step(last ? Math.min((now - last) / 1000, MAX_DT) : 1 / 60, x, y, floor)
  last = now
  paint(ctx, rain, scale, alpha, dark, x, y)
  frame = requestAnimationFrame(draw)
}

export function receiveRain(data: RainMessage) {
  if (!data) {
    cancelAnimationFrame(frame)
    frame = last = 0
    clock?.resume()
    ctx.canvas.width = ctx.canvas.height = 1
  } else if ('canvas' in data) {
    const ink = data.canvas.getContext('2d')
    if (!ink) throw new Error('No worker canvas')
    ctx = ink
  } else if ('edges' in data) {
    if (layout?.software !== data.software) clock = new SeasonClock(data.software)
    else if (layout.light !== data.light) clock.resume()
    layout = data
    rain.setEdges(data.edges)
    rain.resize(data.width, data.height, data.light, data.intensity)
    rain.crosswind = data.wind
  } else {
    view = data
    if (!frame) frame = requestAnimationFrame(draw)
  }
}

if ('WorkerGlobalScope' in globalThis) self.onmessage = ({ data }: MessageEvent<RainMessage>) => receiveRain(data)

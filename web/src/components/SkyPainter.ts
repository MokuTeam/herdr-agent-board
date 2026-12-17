// Weather lives in a shallow strip behind the cards. Storms reuse the rain canvas instead.
// Bake all gradients, cloud edges and fine lines once, then move the pictures at different depths.
import type { Weather } from '../../../src/core/seasons.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'

export const SKY_HEIGHT = 320
const FIRST_LIGHTNING = 8
const RISE = 0.42
export const LIGHTNING_PEAK = FIRST_LIGHTNING + RISE
const tau = 2 * Math.PI
type Ink = CanvasRenderingContext2D

function sprite(w: number, h: number, draw: (ctx: Ink) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (ctx) draw(ctx)
  return canvas
}

function haze(ctx: Ink, x: number, y: number, w: number, h: number, color: string, alpha: number) {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(w, h)
  const tint = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  tint.addColorStop(0, color)
  tint.addColorStop(0.52, color + '80')
  tint.addColorStop(1, color + '00')
  ctx.globalAlpha = alpha
  ctx.fillStyle = tint
  ctx.fillRect(-1, -1, 2, 2)
  ctx.restore()
}

// Cool cores with light spilling over the upper right edges. Flatten the same banks into
// long veils near the ground in fog. The footprint fades all the way out on both sides.
function bank(dark: boolean, storm: boolean) {
  return sprite(384, 128, ctx => {
    const shade = storm ? (dark ? '#6877ad' : '#3f507d') : dark ? '#6987b0' : '#7791ad'
    const light = storm ? '#b5c5ed' : dark ? '#c8dff8' : '#fffefa'
    haze(ctx, 183, 80, 182, 46, shade, 0.55)
    for (const [x, y, w, h] of [
      [83, 78, 70, 28],
      [136, 66, 51, 36],
      [184, 59, 65, 53],
      [222, 52, 33, 33],
      [259, 70, 54, 41],
      [301, 79, 60, 25],
    ] as const) {
      haze(ctx, x + 5, y - 3, w, h, light, 0.88)
      haze(ctx, x - 4, y + 6, w, h * 0.94, shade, 0.8)
      // Break up the sunlit rim with smaller overlapping folds, then shade their undersides.
      for (let i = 0; i < 9; i++) {
        const angle = 3.6 + i * 0.32
        const r = (0.32 + 0.13 * Math.sin(x + i * 4)) * h
        const cx = x + w * 0.66 * Math.cos(angle)
        const cy = y + h * 0.61 * Math.sin(angle)
        haze(ctx, cx, cy, r, r, light, 0.82)
        haze(ctx, cx - r * 0.26, cy + r * 0.52, r, r, shade, 0.68)
      }
    }
    haze(ctx, 215, 83, 147, 32, shade, 0.76)
    haze(ctx, 145, 95, 135, 14, light, 0.48)
    haze(ctx, 281, 89, 98, 11, light, 0.42)
  })
}

function luminary(night: boolean, dark: boolean) {
  return sprite(192, 192, ctx => {
    ctx.translate(96, 96)
    const light = night ? (dark ? '#e1efff' : '#6879ac') : dark ? '#ffda91' : '#ffae48'
    haze(ctx, 0, 0, 94, 94, light, 0.24)
    haze(ctx, 0, 0, 48, 48, light, 0.5)
    const disc = ctx.createLinearGradient(-14, -19, 10, 23)
    disc.addColorStop(0, night ? (dark ? '#ffffff' : '#879cdc') : '#fffef3')
    disc.addColorStop(1, light)
    ctx.fillStyle = disc
    ctx.beginPath()
    if (night) {
      // The inner arc meets the rim at the tips, leaving the halo untouched.
      ctx.arc(0, 0, 21, 0.58, 4.3)
      ctx.bezierCurveTo(-15, 2, 4, 17, 21 * Math.cos(0.58), 21 * Math.sin(0.58))
    } else ctx.arc(0, 0, 21, 0, tau)
    ctx.fill()
  })
}

function current(dark: boolean) {
  return sprite(480, 84, ctx => {
    const tint = ctx.createLinearGradient(0, 0, 480, 0)
    const color = dark ? '#bdebf4' : '#427f99'
    tint.addColorStop(0, color + '00')
    tint.addColorStop(0.68, color)
    tint.addColorStop(1, color + '00')
    ctx.fillStyle = tint
    haze(ctx, 322, 36, 152, 26, color, 0.17)
    for (const dy of [0, 9, 24]) {
      ctx.beginPath()
      ctx.moveTo(0, 18 + dy)
      ctx.bezierCurveTo(180, 90 - dy, 284, -24 + dy, 480, 34 + dy)
      ctx.bezierCurveTo(284, -20 + dy, 180, 91 - dy, 0, 18 + dy)
      ctx.fill()
    }
  })
}

function pictures(scene: SkyScene, dark: boolean, night: boolean) {
  const storm = scene === 'storm'
  const clear = scene === 'day' || scene === 'night' || scene === 'partly'
  const air = sprite(8, 160, ctx => {
    const tint = ctx.createLinearGradient(0, 0, 0, 160)
    const color = storm ? '#5669a1' : night ? '#536cc1' : clear ? '#68baf6' : '#83a4bc'
    tint.addColorStop(0, color)
    tint.addColorStop(0.48, color + '90')
    tint.addColorStop(1, color + '00')
    ctx.fillStyle = tint
    ctx.fillRect(0, 0, 8, 160)
  })
  const cloud = scene === 'partly' || scene === 'overcast' || storm || scene === 'fog' ? bank(dark, storm) : null
  const glow =
    clear || storm
      ? sprite(192, 128, ctx => {
          const color = storm ? '#dddfff' : night ? '#96bfff' : '#ffcb75'
          haze(ctx, 96, 64, 96, 64, color, 0.75)
          if (storm) {
            haze(ctx, 96, 65, 48, 27, '#ffffff', 1)
            haze(ctx, 85, 76, 52, 8, '#b8c5ff', 0.66)
          }
        })
      : null
  const sun = clear ? luminary(night, dark) : null
  const stream = scene === 'wind' ? current(dark) : null
  return { air, cloud, glow, sun, stream }
}

export function skyPainter(scene: SkyScene, wind: Weather['wind'], day: boolean) {
  const night = !day
  const storm = scene === 'storm'
  const fog = scene === 'fog'
  const drift = crosswind(wind) ?? 0.25
  const bearing = ((wind?.from ?? 270) * Math.PI) / 180 + Math.PI / 2
  const strength = Math.min(1, (wind?.speed ?? 32) / 60)
  let assets: ReturnType<typeof pictures> | undefined
  let theme: boolean | undefined
  function dispose() {
    if (assets) for (const image of Object.values(assets)) if (image) image.width = image.height = 0
    assets = undefined
  }

  function paint(ctx: Ink, width: number, time: number, alpha: number, dark: boolean, light: boolean) {
    if (!assets || theme !== dark) {
      dispose()
      theme = dark
      assets = pictures(scene, dark, night)
    }
    const { air, cloud, glow, sun, stream } = assets
    ctx.save()
    ctx.globalAlpha = alpha * (storm ? 0.08 : night ? 0.24 : 0.21)
    if (fog) {
      ctx.translate(0, SKY_HEIGHT)
      ctx.scale(1, -1)
    }
    ctx.drawImage(air, 0, 0, width, SKY_HEIGHT)
    if (sun && glow) {
      const x = width * 0.82
      const y = 138 + 3 * Math.sin(time * 0.08)
      ctx.globalAlpha = alpha * (0.32 + 0.04 * Math.sin(time * 0.21))
      ctx.drawImage(glow, x - 276, y - 125, 552, 250)
      ctx.globalAlpha = alpha * (dark ? 0.58 : 0.72)
      ctx.drawImage(sun, x - 64, y - 64, 128, 128)
      if (night) {
        // Fixed pinpoints, a few brighter pairs. Only their light changes.
        ctx.fillStyle = dark ? '#f5faff' : '#445d9e'
        const count = Math.min(light ? 12 : 38, Math.ceil(width / 34))
        for (let i = 0; i < count; i++) {
          const size = i % 5 === 0 ? 1.8 : 1.1
          ctx.globalAlpha = alpha * (0.36 + 0.14 * Math.sin(i * 3.7 + time * (0.32 + (i % 3) * 0.1)))
          ctx.fillRect(Math.round(((i * 0.618 + 0.1) % 1) * width), 86 + ((i * 71) % 139), size, size)
        }
      }
    }
    if (cloud) {
      const partial = scene === 'partly'
      const span = Math.max(420, Math.min(840, width * 0.61))
      const count = partial ? 2 : light ? 3 : 5
      for (let i = 0; i < count; i++) {
        const near = i % 2 === 1
        const w = span * (partial ? 0.68 : fog ? 1.6 : near ? 1.06 : 0.8)
        const h = fog ? (near ? 42 : 106) : near ? 198 : 148
        const speed = drift * (near ? 24 : 11) * (fog ? 0.48 : 1)
        const offset = (partial ? 0.22 + i * 0.49 : (i * 0.6 + 0.1) % 1) * width
        const loop = width + w
        const x = ((((offset + w / 2 + time * speed) % loop) + loop) % loop) - w
        const y = (fog ? 40 + i * 31 : 140 + ((i * 47) % 63)) - h / 2 + 5 * Math.sin(time * 0.13 + i)
        ctx.globalAlpha = alpha * (storm ? 0.085 : near ? 0.32 : 0.21)
        ctx.drawImage(cloud, x, y, w, h)
      }
    }
    if (storm && glow) {
      // Distant sheet lightning, one soft rise and a long tail, confined to one cloud bank.
      const cycle = (time + 31 - FIRST_LIGHTNING) / 31
      const age = (cycle % 1) * 31
      if (age < 2.4) {
        const x = width * (0.51 + 0.29 * Math.cos(Math.floor(cycle) * 2.4))
        const size = Math.min(520, width * 0.68)
        const pulse = Math.min(age / RISE, (2.4 - age) / (2.4 - RISE))
        ctx.globalAlpha = alpha * 0.13 * Math.sin((Math.PI / 2) * pulse) ** 2
        ctx.drawImage(glow, x - size / 2, 48, size, 172)
      }
    }
    if (stream) {
      ctx.translate(width / 2, 188)
      ctx.rotate(bearing)
      const reach = Math.min(560, width * 0.55, 96 / Math.max(0.01, Math.abs(Math.sin(bearing))))
      for (let i = 0; i < (light ? 2 : 3); i++) {
        const phase = (0.44 + i * 0.36 + (time * (0.55 + strength)) / (13 + i * 3)) % 1
        const w = Math.min(480, reach * 1.6) * (1 - 0.12 * i)
        ctx.globalAlpha = alpha * (0.32 + 0.3 * strength) * Math.sin(phase * Math.PI) ** 2
        ctx.drawImage(stream, (phase * 2 - 1) * reach - w / 2, i * 27 - 54, w, 64)
      }
    }
    ctx.restore()
  }
  return { paint, dispose }
}

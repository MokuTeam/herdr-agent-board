// Weather lives in a shallow strip behind the cards. Only the falling rain crosses them.
// Bake all gradients, cloud edges and fine lines once, then move the pictures at different depths.
import type { Weather } from '../../../src/core/seasons.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'

export const SKY_HEIGHT = 320
const FIRST_LIGHTNING = 8
const PERIOD = 31
const DURATION = 2.4
const RISE = 0.42
export const LIGHTNING_PEAK = FIRST_LIGHTNING + RISE
export function flashAge(time: number) {
  const age = (time + PERIOD - FIRST_LIGHTNING) % PERIOD
  return age < DURATION ? age : null
}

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
  tint.addColorStop(0.27, `${color}de`)
  tint.addColorStop(0.55, `${color}79`)
  tint.addColorStop(0.8, `${color}1c`)
  tint.addColorStop(1, `${color}00`)
  ctx.globalAlpha = alpha
  ctx.fillStyle = tint
  ctx.fillRect(-1, -1, 2, 2)
  ctx.restore()
}

// Broad overlapping lobes, lit from above and a little to the right. Shade the whole
// underside together so the light continues across the bank.
function bank(dark: boolean, storm: boolean) {
  return sprite(384, 128, ctx => {
    const shade = storm ? (dark ? '#526494' : '#647ca8') : dark ? '#54739d' : '#b0c9df'
    const light = storm ? (dark ? '#acbde2' : '#ebf1ff') : dark ? '#d5eaff' : '#fffffe'
    haze(ctx, 186, 78, 185, 48, shade, 0.52)
    for (const [x, y, w, h] of [
      [80, 75, 74, 30],
      [138, 64, 57, 39],
      [191, 55, 74, 52],
      [244, 62, 54, 39],
      [301, 76, 77, 29],
    ] as const) {
      haze(ctx, x, y, w, h, light, 1)
      haze(ctx, x + w * 0.26, y - h * 0.34, w * 0.72, h * 0.63, light, 0.82)
      haze(ctx, x - 9, y + h * 0.38, w * 0.94, h * 0.76, shade, dark ? 0.72 : 0.32)
    }
    haze(ctx, 194, 85, 172, 36, shade, storm ? 0.84 : 0.6)
    haze(ctx, 254, 79, 103, 27, light, 0.34)
  })
}

function luminary(night: boolean, dark: boolean) {
  return sprite(192, 192, ctx => {
    ctx.translate(96, 96)
    const light = night ? (dark ? '#e1efff' : '#405a87') : dark ? '#ffda91' : '#ffc776'
    if (!night || dark) haze(ctx, 0, 0, 94, 94, light, 0.22)
    if (!night) haze(ctx, 0, 0, 57, 57, light, 0.5)
    const disc = ctx.createLinearGradient(-14, -19, 10, 23)
    disc.addColorStop(0, night ? (dark ? '#ffffff' : '#658bc0') : '#fffef3')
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
  return sprite(768, 72, ctx => {
    const tint = ctx.createLinearGradient(0, 0, 768, 0)
    const color = dark ? '#c9f3ff' : '#377da1'
    tint.addColorStop(0, `${color}00`)
    tint.addColorStop(0.68, color)
    tint.addColorStop(1, `${color}00`)
    ctx.fillStyle = tint
    haze(ctx, 508, 31, 244, 28, color, 0.18)
    ctx.beginPath()
    ctx.moveTo(0, 29)
    ctx.bezierCurveTo(296, 118, 431, -48, 768, 54)
    ctx.bezierCurveTo(431, -45, 296, 119, 0, 29)
    ctx.fill()
  })
}

function pictures(scene: SkyScene, dark: boolean, night: boolean) {
  const storm = scene === 'storm'
  const clear = scene === 'day' || scene === 'night' || scene === 'partly'
  const fog = scene === 'fog'
  const air = sprite(fog ? 256 : 8, 160, ctx => {
    const tint = ctx.createLinearGradient(0, 0, 0, 160)
    const color = storm ? '#5669a1' : night ? '#516ba8' : clear ? '#68baf6' : '#79a7c7'
    tint.addColorStop(0, color)
    tint.addColorStop(0.42, `${color}a4`)
    tint.addColorStop(0.69, `${color}42`)
    tint.addColorStop(0.88, `${color}0c`)
    tint.addColorStop(1, `${color}00`)
    ctx.fillStyle = tint
    ctx.fillRect(0, 0, fog ? 256 : 8, 160)
    if (fog) {
      const edge = dark ? '#d4e5f4' : '#99afbe'
      haze(ctx, 0, 22, 107, 136, edge, 0.52)
      haze(ctx, 256, 8, 126, 128, edge, 0.48)
    }
  })
  const cloud = scene === 'partly' || scene === 'overcast' || storm ? bank(dark, storm) : null
  const mist = fog ? sprite(256, 64, ctx => haze(ctx, 128, 32, 128, 32, '#f4fbff', 1)) : null
  const glow =
    clear || storm
      ? sprite(192, 128, ctx => {
          const color = storm ? '#c2d6ff' : night ? (dark ? '#96bfff' : '#ffffff') : '#ffcb75'
          haze(ctx, 96, 64, 96, 64, color, 0.75)
          if (storm) {
            haze(ctx, 96, 65, 48, 27, '#ffffff', 1)
            haze(ctx, 76, 70, 46, 14, '#f1f3ff', 0.76)
          }
        })
      : null
  const sun = clear ? luminary(night, dark) : null
  const stream = scene === 'wind' ? current(dark) : null
  return { air, cloud, mist, glow, sun, stream }
}

export function skyPainter(scene: SkyScene, day: boolean) {
  const night = !day
  const storm = scene === 'storm'
  const fog = scene === 'fog'
  let lastTime = 0
  let drift = 0
  let travel = 0
  let assets: ReturnType<typeof pictures> | undefined
  let theme: boolean | undefined
  function dispose() {
    if (assets) for (const image of Object.values(assets)) if (image) image.width = image.height = 0
    assets = undefined
  }

  function paint(
    ctx: Ink,
    width: number,
    time: number,
    alpha: number,
    dark: boolean,
    light: boolean,
    wind: Weather['wind'],
  ) {
    if (!assets || theme !== dark) {
      dispose()
      theme = dark
      assets = pictures(scene, dark, night)
    }
    const { air, cloud, mist, glow, sun, stream } = assets
    // Apply the new wind only to the distance since the last paint, preserving each bank's position.
    const dt = time - lastTime
    lastTime = time
    if (cloud || mist) drift += dt * (crosswind(wind) ?? 0.25)
    ctx.save()
    ctx.globalAlpha = alpha * (storm ? 0.46 : dark ? 0.2 : cloud ? 0.39 : 0.24)
    if (fog) {
      ctx.translate(0, SKY_HEIGHT)
      ctx.scale(1, -1)
    }
    ctx.drawImage(air, 0, 0, width, SKY_HEIGHT)
    if (mist) {
      // The ground is at y=0 after the reflection above. Each veil spans both edges.
      for (let i = 0; i < (light ? 2 : 3); i++) {
        const phase = i * 2.4 + drift * (0.13 + i * 0.05)
        const x = width * (0.5 + 0.44 * Math.sin(phase))
        const h = 156 - i * 21
        ctx.globalAlpha = alpha * (dark ? 0.075 : 0.45)
        ctx.drawImage(mist, x - width, 16 + i * 55 - h / 2 + 7 * Math.cos(phase), width * 2, h)
      }
    }
    if (sun && glow) {
      const x = width * 0.82
      const y = 138 + 3 * Math.sin(time * 0.08)
      ctx.globalAlpha = alpha * (0.32 + 0.04 * Math.sin(time * 0.21))
      ctx.drawImage(glow, x - 310, y - 151, 620, 302)
      ctx.globalAlpha = alpha * (night ? 0.86 : dark ? 0.54 : 0.68)
      ctx.drawImage(sun, x - 64, y - 64, 128, 128)
      if (night) {
        // Fixed pinpoints, a few brighter pairs. Only their light changes.
        ctx.fillStyle = dark ? '#f5faff' : '#445d9e'
        const count = Math.min(light ? 12 : 38, Math.ceil(width / 34))
        for (let i = 0; i < count; i++) {
          const size = i % 5 === 0 ? 2 : 1
          ctx.globalAlpha = alpha * (0.48 + 0.14 * Math.sin(i * 3.7 + time * (0.22 + (i % 3) * 0.07)))
          const y = 116 + ((i * i * 31 + i * 19 + 5) % 113)
          ctx.fillRect(Math.round(((i * 0.618 + 0.1) % 1) * width), y, size, size)
        }
      }
    }
    if (cloud) {
      const partial = scene === 'partly'
      const span = Math.max(420, Math.min(840, width * 0.61))
      const count = partial ? 2 : light ? 3 : 4
      for (let i = 0; i < count; i++) {
        const near = i % 2 === 1
        const w = span * (partial ? 0.68 : near ? 1.06 : 0.8)
        const h = near ? 198 : 148
        const shift = drift * (near ? 10 : 4)
        const offset = (partial ? 0.22 + i * 0.49 : (i * 0.63 + 0.15) % 1) * width
        const loop = width + w
        const x = ((((offset + w / 2 + shift) % loop) + loop) % loop) - w
        const y = 140 + ((i * 47) % 63) - h / 2 + 4 * Math.sin(time * 0.09 + i)
        ctx.globalAlpha = alpha * (dark ? (near ? 0.25 : 0.15) : near ? 0.74 : 0.52)
        ctx.drawImage(cloud, x, y, w, h)
      }
    }
    if (storm && glow) {
      // Distant sheet lightning, one soft rise and a long tail, confined to one cloud bank.
      const age = flashAge(time)
      if (age !== null) {
        const cycle = Math.floor((time - FIRST_LIGHTNING) / PERIOD)
        const x = width * (0.52 + 0.28 * Math.sin(cycle * 2.4))
        const size = Math.min(520, width * 0.62)
        const pulse = Math.min(age / RISE, (DURATION - age) / (DURATION - RISE))
        ctx.globalAlpha = alpha * (dark ? 0.34 : 0.76) * Math.sin((Math.PI / 2) * pulse) ** 2
        ctx.drawImage(glow, x - size / 2, 70, size, 214)
      }
    }
    if (stream) {
      const bearing = ((wind?.from ?? 270) * Math.PI) / 180 + Math.PI / 2
      const strength = Math.min(1, (wind?.speed ?? 32) / 60)
      travel += dt * (0.45 + strength)
      ctx.translate(width / 2, 182)
      ctx.rotate(bearing)
      const reach = Math.min(720, width * 0.6, 116 / Math.max(0.01, Math.abs(Math.sin(bearing))))
      for (let i = 0; i < (light ? 3 : 5); i++) {
        const phase = (0.37 + i * 0.41 + travel / (17 + i * 2)) % 1
        const w = Math.min(1040, reach * 2.1) * (1 - 0.065 * i)
        ctx.globalAlpha = alpha * (0.14 + 0.14 * strength) * Math.sin(phase * Math.PI) ** 2
        ctx.drawImage(stream, (phase * 2 - 1) * reach - w / 2, i * 30 - 85, w, 48 + i * 4)
      }
    }
    ctx.restore()
  }
  return { paint, dispose }
}

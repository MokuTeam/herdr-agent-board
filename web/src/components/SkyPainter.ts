// Weather lives in a shallow strip behind the cards. Only the falling rain crosses them.
// Bake all gradients, cloud edges and fine lines once, then move the pictures at different depths.
import type { Weather } from '../../../src/core/seasons.ts'
import { seededRand, smoothFade } from '../models/season-pace.ts'
import { crosswind, type SkyScene } from '../models/seasons.ts'
import { layer, loop, wave } from './sky-layers.ts'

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

function sprite(w: number, h: number, draw?: (ctx: Ink) => void) {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  if (draw) {
    const ctx = canvas.getContext('2d')
    if (ctx) draw(ctx)
  }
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

// Each bank is a few overlapping rolls, shaded from the upper right. Warp their
// outlines together so that the little curls follow the shape of the whole cloud.
function bank(dark: boolean, storm: boolean, far: boolean) {
  return sprite(192, 64, ctx => {
    const image = ctx.createImageData(192, 64)
    const shade: [number, number, number] = storm
      ? dark
        ? [30, 42, 87]
        : [112, 134, 172]
      : dark
        ? [47, 74, 117]
        : [166, 192, 219]
    const light: [number, number, number] = storm
      ? dark
        ? [185, 204, 248]
        : [236, 243, 255]
      : dark
        ? [215, 237, 255]
        : [255, 254, 250]
    const rolls: [x: number, y: number, radiusX: number, radiusY: number][] = far
      ? [
          [70, 74, 60, 23],
          [144, 65, 64, 39],
          [236, 56, 61, 48],
          [297, 66, 39, 31],
          [195, 78, 58, 40],
        ]
      : [
          [224, 67, 63, 41],
          [164, 56, 50, 49],
          [119, 62, 35, 36],
          [78, 74, 46, 23],
          [266, 74, 33, 33],
          [191, 77, 45, 42],
        ]
    rolls.push([313, 81, 53, 18], [135, 79, 54, 24])
    const { sin, cos } = Math
    // Sample the 384 x 128 profile at half resolution. Interpolation softens the rims.
    for (let y = 0; y < 128; y += 2) {
      for (let x = 0; x < 384; x += 2) {
        const u = x + 2.8 * sin(y * 0.17 + x * 0.09) + 1.2 * cos(x * 0.31 - y * 0.26)
        const v = y + 3 * sin(u * 0.16 + y * 0.05) + 1.4 * cos(u * 0.34 + y * 0.2) + 0.7 * sin(u * 0.73 - y * 0.24)
        let density = 0
        let sun = 0
        for (const [cx, cy, w, h] of rolls) {
          const dx = (u - cx) / w
          const dy = (v - cy) / h
          // Each roll dissolves along its own underside, more slowly than at the crest.
          const inside = 1 - dx * dx - dy * dy
          if (inside <= 0) continue
          const cover = smoothFade(inside * (1.9 - Math.max(0, dy)))
          const brightness = smoothFade(0.35 - dy * 0.92 + dx * 0.33)
          // Blend the light in proportion to this roll's share of the visible cloud.
          density += cover * (1 - density)
          sun += ((brightness - sun) * cover) / density
        }
        const i = (192 * (y / 2) + x / 2) * 4
        image.data[i] = shade[0] + (light[0] - shade[0]) * sun
        image.data[i + 1] = shade[1] + (light[1] - shade[1]) * sun
        image.data[i + 2] = shade[2] + (light[2] - shade[2]) * sun
        image.data[i + 3] = 255 * density
      }
    }
    ctx.putImageData(image, 0, 0)
  })
}

function sunlight(dark: boolean) {
  return sprite(192, 192, ctx => {
    ctx.translate(96, 96)
    const light = dark ? '#ffda91' : '#ffc776'
    haze(ctx, 0, 0, 94, 94, light, 0.22)
    haze(ctx, 0, 0, 57, 57, light, 0.5)
    const disc = ctx.createLinearGradient(-14, -19, 10, 23)
    disc.addColorStop(0, '#fffef3')
    disc.addColorStop(1, light)
    ctx.fillStyle = disc
    ctx.beginPath()
    ctx.arc(0, 0, 21, 0, tau)
    ctx.fill()
  })
}

const MOON_SIZE = 40

function moonlight(percent: number, dark: boolean, size: number) {
  if (!percent) return null
  return sprite(size, size, ctx => {
    const fraction = Math.abs(percent) / 100
    const side = Math.sign(percent)
    const radius = 19
    const scale = size / MOON_SIZE
    const image = ctx.createImageData(size, size)
    const earthshine = 0.016 * smoothFade(1 - 2 * fraction)
    // Soft overlapping basins, in CSS pixels from the centre. Vary their depths
    // once per sea so the surface stays smooth and fixed as the shadow moves.
    const rand = seededRand(1346)
    const seas = (
      [
        [-6, -8, 7, 6], // Imbrium
        [5, -8, 4.5, 4.5], // Serenitatis
        [9, -2, 5, 4], // Tranquillitatis
        [13, 3, 3.5, 4], // Fecunditatis
        [-5, 7, 5, 4.5], // Nubium
        [-13, -1, 5, 8], // Procellarum
      ] as const
    ).map(([cx, cy, w, h]) => ({ cx, cy, w, h, depth: 0.75 + 0.25 * rand() }))
    for (let row = 0; row < size; row++) {
      const y = (row + 0.5 - size / 2) / scale
      if (Math.abs(y) >= radius) continue
      const limb = Math.sqrt(radius * radius - y * y)
      // Each chord has the same lit fraction. Narrow the feather at the tips.
      const terminator = (1 - 2 * fraction) * limb
      const feather = Math.min(2, 4 * limb * Math.min(fraction, 1 - fraction))
      for (let col = 0; col < size; col++) {
        const x = (col + 0.5 - size / 2) / scale
        const distance = Math.hypot(x, y)
        const cover = smoothFade(0.5 + (radius - distance) * scale)
        if (!cover) continue
        const lit = feather ? smoothFade(0.5 + (side * x - terminator) / feather) : 1
        let sea = 0
        for (const { cx, cy, w, h, depth } of seas) {
          const d = ((x - cx) / w) ** 2 + ((y - cy) / h) ** 2
          sea += (1 - sea) * depth * smoothFade(1 - d / 1.6)
        }
        const shade = 49 * (distance / radius) ** 4 + (dark ? 26 : 15) * sea + 18 * (1 - lit)
        const i = (row * size + col) * 4
        image.data[i] = (dark ? 250 : 173) - shade
        image.data[i + 1] = (dark ? 252 : 181) - 0.94 * shade
        image.data[i + 2] = (dark ? 255 : 191) - 0.82 * shade
        image.data[i + 3] = 255 * cover * (earthshine + (1 - earthshine) * lit)
      }
    }
    ctx.putImageData(image, 0, 0)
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

function pictures(scene: SkyScene, dark: boolean, night: boolean, moon: number, moonSize: number) {
  const storm = scene === 'storm'
  const clear = scene === 'day' || scene === 'night' || scene === 'partly'
  const fog = scene === 'fog'
  const air = sprite(8, 160, ctx => {
    const tint = ctx.createLinearGradient(0, 0, 0, 160)
    const color = storm ? '#5669a1' : night ? '#516ba8' : clear ? '#68baf6' : '#79a7c7'
    tint.addColorStop(0, color)
    tint.addColorStop(0.42, `${color}a4`)
    tint.addColorStop(0.69, `${color}42`)
    tint.addColorStop(0.88, `${color}0c`)
    tint.addColorStop(1, `${color}00`)
    ctx.fillStyle = tint
    ctx.fillRect(0, 0, 8, 160)
  })
  const cloudy = scene === 'partly' || scene === 'overcast' || storm || fog
  const cloud = cloudy ? bank(dark, storm, false) : null
  const distant = cloudy ? bank(dark, storm, true) : null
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
  const disc = clear ? (night ? moonlight(moon, dark, moonSize) : sunlight(dark)) : null
  const stream = scene === 'wind' ? current(dark) : null
  return { air, cloud, distant, glow, disc, stream }
}

function windReach(width: number, wind: Weather['wind']) {
  const bearing = ((wind?.from ?? 270) * Math.PI) / 180 + Math.PI / 2
  return Math.min(720, width * 0.6, 116 / Math.max(0.01, Math.abs(Math.sin(bearing))))
}

// Horizontal currents occupy rows 182 + (30*i - 85) through that row + 48 + 4*i.
// Leave a margin for rounding. A rotated current can sweep the whole strip.
export function windStrip(wind: Weather['wind'], light: boolean, width: number) {
  const horizontal = (wind?.from ?? 270) % 180 === 90
  return {
    reach: windReach(width, wind),
    top: horizontal ? 92 : 0,
    height: horizontal ? (light ? 128 : 196) : SKY_HEIGHT,
    scale: light ? 0.34 : 0.42,
  }
}

export function skyPainter(scene: SkyScene, day: boolean, initialMoon = 0) {
  const night = !day
  const stars = night && (scene === 'night' || scene === 'partly')
  const storm = scene === 'storm'
  const fog = scene === 'fog'
  let lastTime = 0
  let drift = 0
  let travel = 0
  let assets: ReturnType<typeof pictures> | undefined
  let theme: boolean | undefined
  let moon = 0
  let moonSize = 0
  let glowStrength = 1
  function setMoon(percent: number) {
    if (!stars) return
    const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
    const size = Math.ceil(MOON_SIZE * Math.max(2, Math.min(4, dpr)))
    if (moon === percent && moonSize === size) return
    moon = percent
    moonSize = size
    glowStrength = Math.sqrt(Math.abs(moon) / 100)
    if (assets && theme !== undefined) {
      const old = assets.disc
      if (old) {
        for (const animation of old.getAnimations?.() ?? []) animation.cancel()
        if (old.parentElement) old.remove()
        old.width = old.height = 0
      }
      assets.disc = moonlight(moon, theme, moonSize)
    }
  }
  setMoon(initialMoon)

  const baked = new Map<number, HTMLCanvasElement>()
  let lastWidth = 0
  let lastBearing = NaN
  let flash: HTMLCanvasElement | undefined
  let lastFlash = -1
  function dispose() {
    baked.clear()
    flash = undefined
    if (stars && assets?.disc?.parentElement) assets.disc.remove()
    if (assets) for (const image of Object.values(assets)) if (image) image.width = image.height = 0
    assets = undefined
  }

  let far = NaN,
    nearShift = NaN,
    lastPulse = -1
  let lastTravel = NaN
  let flashed = false
  function needsPaint(time: number, scale: number, gpu: boolean, dirty: boolean, separate = false, reach = 0) {
    if (gpu) return dirty
    if (scene === 'wind') {
      // The fastest current crosses twice the reach in 17 travel units.
      const pixel = Math.round((travel * 2 * reach * scale) / 17)
      if (separate && !dirty && pixel === lastTravel) return false
      lastTravel = pixel
      return true
    }
    const nextFar = Math.round(drift * 2.5 * scale)
    const nextNear = Math.round(drift * 6 * scale)
    const flash = storm && !separate && flashAge(time) !== null
    // A six-Hz sample changes the disc by at most 0.04 CSS pixels.
    const clear = scene === 'night' || scene === 'day'
    const pulse = clear || scene === 'partly' ? Math.floor(time * 6) : 0
    const moved = !clear && (far !== nextFar || nearShift !== nextNear)
    const due = dirty || flash || flashed || pulse !== lastPulse || moved
    far = nextFar
    nearShift = nextNear
    flashed = flash
    lastPulse = pulse
    return due
  }

  function advance(time: number, wind: Weather['wind']) {
    const dt = time - lastTime
    lastTime = time
    drift += dt * (crosswind(wind) ?? 0.25)
    travel += dt * (0.45 + Math.min(1, (wind?.speed ?? 32) / 60))
  }

  function lightning(time: number, width: number, dark: boolean) {
    const age = flashAge(time)
    if (age === null) return
    const cycle = Math.floor((time - FIRST_LIGHTNING) / PERIOD)
    const x = width * (0.52 + 0.28 * Math.sin(cycle * 2.4))
    const size = Math.min(520, width * 0.62)
    const pulse = Math.min(age / RISE, (DURATION - age) / (DURATION - RISE))
    return { left: x - size / 2, size, opacity: (dark ? 0.34 : 0.76) * Math.sin((Math.PI / 2) * pulse) ** 2 }
  }

  function updateFlash(time: number, width: number, dark: boolean) {
    if (!flash) return
    const light = lightning(time, width, dark)
    if (light && lastFlash !== light.left) {
      lastFlash = light.left
      flash.style.transform = `translateX(${light.left}px)`
    }
    if (light || flash.style.opacity !== '0') flash.style.opacity = String(light?.opacity ?? 0)
  }

  function paint(
    ctx: Ink,
    width: number,
    time: number,
    dark: boolean,
    light: boolean,
    wind: Weather['wind'],
    host?: HTMLElement,
    scale = 1,
    overlay?: HTMLElement,
    topOffset = 0,
  ) {
    if (!assets || theme !== dark) {
      dispose()
      theme = dark
      assets = pictures(scene, dark, night, moon, moonSize)
    }
    const { air, cloud, distant, glow, disc, stream } = assets
    const resized = width !== lastWidth
    if (resized) baked.clear()
    lastWidth = width
    ctx.save()
    ctx.globalAlpha = storm ? 0.36 : dark ? 0.2 : cloud ? 0.39 : 0.24
    if (fog) {
      ctx.save()
      ctx.translate(0, SKY_HEIGHT)
      ctx.scale(1, -1)
    }
    if (topOffset) {
      // Fade to transparent at both edges of the cropped horizontal strip.
      const middle = windStrip(wind, light, width).height / 2
      ctx.save()
      ctx.translate(0, middle)
      ctx.drawImage(air, 0, 0, width, middle)
      ctx.scale(1, -1)
      ctx.drawImage(air, 0, 0, width, middle)
      ctx.restore()
    } else ctx.drawImage(air, 0, 0, width, SKY_HEIGHT)
    if (fog) ctx.restore()
    if (disc && glow) {
      const x = width * 0.82
      const y = 138 + 3 * Math.sin(time * 0.08)
      const size = night ? MOON_SIZE : 128
      const discAlpha = night ? 0.86 : dark ? 0.54 : 0.68
      if (host) {
        layer(host, glow, x - 310, 138 - 151, 620, 302, 0.32 * glowStrength)
        layer(host, disc, x - size / 2, 138 - size / 2, size, size, discAlpha)
        for (const image of [glow, disc]) wave(image, time, 0.08, 0, v => ({ transform: `translateY(${3 * v}px)` }))
        wave(glow, time, 0.21, 0, v => ({ opacity: (0.32 + 0.04 * v) * glowStrength }))
      } else {
        ctx.globalAlpha = (0.32 + 0.04 * Math.sin(time * 0.21)) * glowStrength
        ctx.drawImage(glow, x - 310, y - 151, 620, 302)
        if (night && overlay) {
          // Keep the tiny disc at device resolution even on a downsampled sky.
          if (disc.parentElement !== overlay) {
            layer(overlay, disc, x - size / 2, 138 - size / 2, size, size, discAlpha)
            if (cloud) disc.style.zIndex = '-2'
          } else if (resized) disc.style.left = `${x - size / 2}px`
          disc.style.transform = `translateY(${y - 138}px)`
        } else {
          if (night && disc.parentElement) disc.remove()
          ctx.globalAlpha = discAlpha
          ctx.drawImage(disc, x - size / 2, y - size / 2, size, size)
        }
      }
    }
    if (stars) {
      // Fixed pinpoints, a few brighter pairs. Only their light changes.
      ctx.fillStyle = dark ? '#f5faff' : '#445d9e'
      const count = Math.min(light ? 12 : 38, Math.ceil(width / 34))
      for (let i = 0; i < count; i++) {
        const size = i % 5 === 0 ? 2 : 1
        ctx.globalAlpha = 0.48 + 0.14 * Math.sin(i * 3.7 + time * (0.22 + (i % 3) * 0.07))
        const y = 116 + ((i * i * 31 + i * 19 + 5) % 113)
        const left = Math.round(((i * 0.618 + 0.1) % 1) * width)
        if (host) {
          const star = document.createElement('span')
          star.style.cssText = `position:absolute;left:${left}px;top:${y}px;width:${size}px;height:${size}px;background:${ctx.fillStyle}`
          host.append(star)
          wave(star, time, 0.22 + (i % 3) * 0.07, i * 3.7, v => ({ opacity: 0.48 + 0.14 * v }))
        } else ctx.fillRect(left, y, size, size)
      }
    }
    if (cloud && distant && width > 0) {
      const partial = scene === 'partly'
      const overcast = scene === 'overcast'
      const count = partial ? 2 : light ? 3 : 4
      let strip: HTMLCanvasElement | undefined
      const span = Math.max(340, Math.min(960, width * (partial ? 0.38 : fog ? 0.74 : 0.56)))
      for (let i = 0; i < count; i++) {
        const near = i >= count / 2
        // Overlap the two halves of the high layer even as the lower clouds drift past.
        const w = overcast ? Math.max(340, width * (near ? 0.66 : 0.8)) : span * (i % 2 ? 0.88 : 1)
        const h = (fog ? 108 : partial ? 150 : storm ? 167 : 142) * (near ? 1 : 0.78)
        const offset = partial ? (near ? 0.28 : 0.72) : (near ? 0.26 : 0.53) + (i % 2) * 0.47
        const shift = host ? drift * (near ? 6 : 2.5) : Number.isNaN(far) ? 0 : (near ? nearShift : far) / scale
        // Wrap each depth independently, including the part still crossing the edge.
        const x = ((((offset * width + shift) % width) + width) % width) - w / 2
        const top = (fog ? (near ? 200 : 177) : near ? 144 : 120) + (i % 2) * 12
        const y = Math.min(top, SKY_HEIGHT - h)
        ctx.globalAlpha = (dark ? (near ? 0.23 : 0.12) : near ? 0.74 : 0.53) * (fog ? 0.62 : 1)
        const image = near ? cloud : distant
        if (host) {
          // A double strip wraps seamlessly in either direction, including a wind reversal.
          const top = fog ? 170 : 114
          const height = SKY_HEIGHT - top
          if (!strip || i === Math.ceil(count / 2)) {
            strip = sprite(Math.round(2 * width * scale), Math.round(height * scale))
            layer(host, strip, 0, top, 2 * width, height, 1)
            const speed = (crosswind(wind) ?? 0.25) * (near ? 6 : 2.5)
            if (Math.abs(speed) > 0.00001)
              loop(
                strip,
                speed > 0
                  ? [{ transform: 'translateX(-50%)' }, { transform: 'translateX(0)' }]
                  : [{ transform: 'translateX(0)' }, { transform: 'translateX(-50%)' }],
                width / Math.abs(speed),
                0,
              )
          }
          const ink = strip.getContext('2d')
          if (ink) {
            ink.setTransform(strip.width / (2 * width), 0, 0, strip.height / height, 0, 0)
            ink.globalAlpha = ctx.globalAlpha
            for (let j = -1; j <= 2; j++) ink.drawImage(image, x + j * width, y - top, w, h)
          }
        } else {
          let bitmap = baked.get(i)
          const bw = Math.round(w * scale),
            bh = Math.round(h * scale)
          if (!bitmap || bitmap.width !== bw || bitmap.height !== bh) {
            bitmap = sprite(bw, bh, c => c.drawImage(image, 0, 0, bw, bh))
            baked.set(i, bitmap)
          }
          const left = Math.round(x * scale),
            row = Math.round(y * scale),
            period = Math.round(width * scale)
          ctx.setTransform(1, 0, 0, 1, 0, 0)
          ctx.drawImage(bitmap, left, row)
          if (left + bw > period) ctx.drawImage(bitmap, left - period, row)
          if (left < 0) ctx.drawImage(bitmap, left + period, row)
          ctx.setTransform(scale, 0, 0, scale, 0, 0)
        }
      }
    }
    if (storm && glow) {
      // Distant sheet lightning, one soft rise and a long tail, confined to one cloud bank.
      const light = lightning(time, width, dark)
      const target = host ?? overlay
      if (target && glow.parentElement === target) {
        updateFlash(time, width, dark)
      } else if (target) {
        flash = layer(target, glow, 0, 70, Math.min(520, width * 0.62), 214, 0)
        flash.style.transform = ''
        lastFlash = -1
        updateFlash(time, width, dark)
      } else if (light) {
        ctx.globalAlpha = light.opacity
        ctx.drawImage(glow, light.left, 70, light.size, 214)
      }
    }
    if (stream) {
      const bearing = ((wind?.from ?? 270) * Math.PI) / 180 + Math.PI / 2
      const strength = Math.min(1, (wind?.speed ?? 32) / 60)

      if (lastBearing !== bearing) baked.clear()
      lastBearing = bearing
      const cos = Math.cos(bearing),
        sin = Math.sin(bearing)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      const reach = windReach(width, wind)
      const currents = light ? (overlay ? 2 : 3) : 5
      for (let i = 0; i < currents; i++) {
        const phase = (0.37 + i * 0.41 + travel / (17 + i * 2)) % 1
        const w = Math.min(1040, reach * 2.1) * (1 - 0.065 * i)
        ctx.globalAlpha = (0.14 + 0.14 * strength) * Math.sin(phase * Math.PI) ** 2
        const h = 48 + i * 4
        const row = i * 30 - 85
        const dx = (phase * 2 - 1) * reach
        if (host) {
          const image = sprite(Math.round(w), h, c => c.drawImage(stream, 0, 0, w, h))
          layer(host, image, width / 2, 182, w, h, 0)
          image.style.transformOrigin = '0 0'
          const frames = Array.from({ length: 33 }, (_, j) => ({
            transform: `rotate(${bearing}rad) translate(${(j / 16 - 1) * reach - w / 2}px,${row}px)`,
            opacity: (0.14 + 0.14 * strength) * Math.sin((j * Math.PI) / 32) ** 2,
          }))
          loop(image, frames, (17 + i * 2) / (0.45 + strength), phase)
        } else {
          // Rotate once, then copy the tight bounding box at whole backing pixels.
          let image = baked.get(i)
          const bw = Math.ceil((Math.abs(w * cos) + Math.abs(h * sin)) * scale)
          const bh = Math.ceil((Math.abs(w * sin) + Math.abs(h * cos)) * scale)
          if (!image || image.width !== bw || image.height !== bh) {
            image = sprite(bw, bh, c => {
              c.translate(bw / 2, bh / 2)
              c.rotate(bearing)
              c.scale(scale, scale)
              c.drawImage(stream, -w / 2, -h / 2, w, h)
            })
            baked.set(i, image)
          }
          const x = width / 2 + dx * cos - (row + h / 2) * sin
          const y = 182 + dx * sin + (row + h / 2) * cos
          ctx.drawImage(image, Math.round(x * scale - bw / 2), Math.round((y - topOffset) * scale - bh / 2))
        }
      }
    }
    ctx.restore()
  }
  return { paint, dispose, advance, updateFlash, needsPaint, setMoon }
}

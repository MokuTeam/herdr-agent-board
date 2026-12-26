// The small pictures are built once, including the glow and veins. No filter, gradient, path
// construction or DOM element per falling leaf or firefly on the animation path.
import type { SeasonParticles, Sky } from '../models/season-particles.ts'
import type { WinterContext } from './season-engine.ts'

const TAU = 2 * Math.PI
const palette = ['#e89331', '#c44b36', '#efbe4b', '#d86c2a', '#c99749', '#b35c37']
const outlines = [
  'M0 -20 L4 -11 L8 -14 L7 -4 L15 -9 L14 -3 L20 -3 L11 6 L13 10 L2 10 L0 13 L-2 10 L-13 10 L-11 6 L-20 -3 L-14 -3 L-15 -9 L-7 -4 L-8 -14 L-4 -11 Z',
  'M0 -21 C16 -11 16 7 0 15 C-14 9 -16 -10 0 -21Z',
  'M0 -21 Q7 -19 5 -12 Q14 -16 9 -6 Q18 -11 13 -1 Q9 4 12 5 Q17 12 0 15 Q-13 14 -12 7 Q-6 4 -12 0 Q-17 -10 -8 -6 Q-12 -15 -4 -12 Q-6 -20 0 -21Z',
]

const POOL_TOP_PAD = 8
const POOL_STRIP_H = 16
const LEAF_PAD_X = 24
const LEAF_BASE_Y = 38
const LEAF_STRIP_H = 56

type PainterSprite = HTMLCanvasElement | ImageBitmap

function releasePainterSprite(s: PainterSprite | OffscreenCanvas | null | undefined): void {
  if (!s) return
  if (typeof ImageBitmap !== 'undefined' && s instanceof ImageBitmap) {
    s.close()
    return
  }
  if ('getContext' in s) {
    s.width = 0
    s.height = 0
  }
}

function sprite(i: number, leaf: boolean, lightDot = false) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 48
  const ctx = canvas.getContext('2d')
  if (!ctx) return canvas
  ctx.translate(24, 24)
  if (leaf) {
    const shape = new Path2D(outlines[i % 3])
    const tint = ctx.createLinearGradient(-12, -15, 14, 10)
    tint.addColorStop(0, '#ffda73')
    tint.addColorStop(0.44, palette[i] ?? '#da913e')
    tint.addColorStop(1, '#953e25')
    ctx.fillStyle = tint
    ctx.fill(shape)
    ctx.strokeStyle = 'rgba(102,52,21,.65)'
    ctx.lineWidth = 1.4
    ctx.stroke(shape)
    ctx.beginPath()
    ctx.moveTo(0, -16)
    ctx.quadraticCurveTo(-2, 14, 2, 21)
    for (let y = -6; y < 11; y += 6) {
      ctx.moveTo(-1, y)
      ctx.lineTo(-8, y - 5)
      ctx.moveTo(0, y)
      ctx.lineTo(8, y - 6)
    }
    ctx.stroke()
    ctx.fillStyle = 'rgba(255,237,161,.22)'
    ctx.clip(shape)
    ctx.fillRect(-22, -22, 21, 42)
  } else {
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 24)
    glow.addColorStop(0, '#fffee1')
    glow.addColorStop(0.085, '#ffef83')
    glow.addColorStop(0.18, i ? '#ffc23896' : '#bbf56a99')
    glow.addColorStop(0.48, i ? '#ffa32c38' : '#abeb522b')
    glow.addColorStop(1, '#d8eb5600')
    ctx.fillStyle = glow
    ctx.fillRect(-24, -24, 48, 48)
    if (lightDot) {
      // Pre-bake the light-theme center core (radius matches draw size * 0.045 on a 48 px sprite).
      ctx.fillStyle = '#a76c00'
      ctx.beginPath()
      ctx.arc(0, 0, 48 * 0.045, 0, TAU)
      ctx.fill()
    }
  }
  return canvas
}

// Shallow pools at the foot of the page, drawn at their final width once per resize.
function pools(width: number) {
  const water = new Path2D()
  const shine = new Path2D()
  for (let x = 42; x < width; x += 124) {
    const r = 34 + 16 * Math.sin(x * 0.25)
    const y = 1.2 * Math.cos(x * 0.33)
    water.moveTo(x - r, y)
    water.bezierCurveTo(x - r * 0.8, y - 5, x - r * 0.2, y - 1, x, y - 3)
    water.bezierCurveTo(x + r * 0.3, y - 6, x + r * 1.1, y - 2, x + r, y + 1)
    water.bezierCurveTo(x + r * 0.9, y + 4, x - r * 0.9, y + 5, x - r, y)
    water.closePath()
    water.moveTo(x + r + 15, y)
    water.ellipse(x + r + 10, y, 5, 1.4, 0, 0, TAU)
    shine.moveTo(x - r * 0.66, y + 0.4)
    shine.quadraticCurveTo(x - r * 0.4, y + 2, x - r * 0.14, y + 1.3)
    shine.moveTo(x + r * 0.3, y - 1.6)
    shine.lineTo(x + r * 0.56, y - 1.6)
  }
  return { width, water, shine }
}

export interface SeasonPaintFn {
  (
    ctx: WinterContext,
    world: SeasonParticles,
    dpr: number,
    alpha: number,
    dark: boolean,
    viewX: number,
    viewY: number,
  ): void
  dispose(): void
}

export function seasonPainter(sky: Sky): SeasonPaintFn {
  let disposed = false
  let puddles: ReturnType<typeof pools> | undefined
  let poolCanvas: HTMLCanvasElement | OffscreenCanvas | null = null
  let poolW = -1
  let poolDark: boolean | null = null
  let poolDpr = -1
  let leafCanvas: HTMLCanvasElement | null = null
  let leafFloorW = -1
  let leafDpr = -1
  let leafCount = -1
  let leafBitmapGen = 0
  let leafCacheGen = -1

  const leaves: PainterSprite[] = sky === 'autumn' ? palette.map((_, i) => sprite(i, true)) : []
  const lights: PainterSprite[] =
    sky === 'summer'
      ? [sprite(0, false, false), sprite(1, false, false), sprite(0, false, true), sprite(1, false, true)]
      : []

  const promoteList = (list: PainterSprite[], bumpLeaf: boolean) => {
    if (typeof createImageBitmap !== 'function') return
    for (let i = 0; i < list.length; i++) {
      const src = list[i]
      if (!src || !(src instanceof HTMLCanvasElement)) continue
      void createImageBitmap(src).then(
        bmp => {
          if (disposed || list[i] !== src) {
            bmp.close()
            return
          }
          list[i] = bmp
          src.width = 0
          src.height = 0
          if (bumpLeaf) leafBitmapGen++
        },
        () => {},
      )
    }
  }
  promoteList(leaves, true)
  promoteList(lights, false)

  const paint = (
    ctx: WinterContext,
    world: SeasonParticles,
    dpr: number,
    alpha: number,
    dark: boolean,
    viewX: number,
    viewY: number,
  ) => {
    const { width, height, time, floorY } = world
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    if (sky === 'spring') {
      // Two batches of streaks. Near drops leave thin rings on card tops and in the puddles.
      ctx.lineCap = 'round'
      ctx.strokeStyle = dark ? '#a1daff' : '#3272af'
      const slope = world.rainSlope
      for (let layer = 0; layer < 2; layer++) {
        const near = layer === 1
        ctx.globalAlpha = alpha * (near ? 0.47 : 0.22)
        ctx.lineWidth = near ? 1.22 : 0.86
        ctx.beginPath()
        for (const p of world.particles) {
          if (p.depth > 0.52 !== near) continue
          const len = p.speed * 0.027
          ctx.moveTo(p.x, p.y)
          ctx.lineTo(p.x + len * slope, p.y - len)
        }
        ctx.stroke()
      }
      if (floorY <= height + 12 && width > 0) {
        if (poolW !== width || poolDark !== dark || poolDpr !== dpr) {
          if (puddles?.width !== width) puddles = pools(width)
          if (!poolCanvas)
            poolCanvas = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas')
          poolCanvas.width = Math.max(1, Math.ceil(width * dpr))
          poolCanvas.height = Math.max(1, Math.ceil(POOL_STRIP_H * dpr))
          const pctx = poolCanvas.getContext('2d')
          if (pctx) {
            pctx.setTransform(dpr, 0, 0, dpr, 0, POOL_TOP_PAD * dpr)
            pctx.clearRect(0, -POOL_TOP_PAD, width, POOL_STRIP_H)
            pctx.fillStyle = dark ? '#7ebcf5' : '#4287c3'
            pctx.globalAlpha = 0.26
            pctx.fill(puddles.water)
            pctx.strokeStyle = dark ? '#a1daff' : '#3272af'
            pctx.globalAlpha = 0.63
            pctx.lineWidth = 1
            pctx.stroke(puddles.shine)
            poolW = width
            poolDark = dark
            poolDpr = dpr
          }
        }
        if (poolCanvas && poolW === width) {
          ctx.globalAlpha = alpha
          ctx.drawImage(poolCanvas, 0, floorY - 5 - POOL_TOP_PAD, width, POOL_STRIP_H)
        } else if (puddles) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, (floorY - 5) * dpr)
          ctx.fillStyle = dark ? '#7ebcf5' : '#4287c3'
          ctx.globalAlpha = alpha * 0.26
          ctx.fill(puddles.water)
          ctx.globalAlpha = alpha * 0.63
          ctx.lineWidth = 1
          ctx.stroke(puddles.shine)
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        }
      }
      ctx.lineWidth = 1.2
      for (const s of world.splashes) {
        if (s.age >= 1) continue
        const x = s.x - viewX,
          y = s.y - viewY,
          r = 1 + s.age * s.size
        ctx.globalAlpha = alpha * 0.8 * (1 - s.age)
        ctx.beginPath()
        ctx.ellipse(x, y, r, 0.7 + r * 0.16, 0, 0, TAU)
        if (s.age < 0.52) {
          const h = Math.sin(s.age * 6) * 4
          ctx.moveTo(x - r, y - h)
          ctx.lineTo(x - r - 1, y - h - 1)
          ctx.moveTo(x + r, y - h)
          ctx.lineTo(x + r + 1, y - h - 1)
        }
        ctx.stroke()
      }
    } else if (sky === 'summer') {
      const base = dark ? 0 : 2
      for (const p of world.particles) {
        const light = lights[base + (p.variant % 2)]
        if (!light) continue
        const size = 20 + 24 * p.depth
        const pulse = 0.5 + 0.5 * Math.sin(p.phase + time * (1.25 + p.depth))
        ctx.globalAlpha = alpha * (0.25 + 0.73 * pulse)
        ctx.drawImage(light, p.x - size / 2, p.y - size / 2, size, size)
      }
    } else {
      for (const p of world.particles) {
        const leaf = leaves[p.variant]
        if (!leaf) continue
        const t = time * (0.8 + p.depth * 0.6) + p.phase
        const a = Math.sin(t * 1.52) * 1.06 + t * 0.32
        const c = Math.cos(a) * dpr,
          s = Math.sin(a) * dpr
        const size = 11 + p.depth * 15,
          roll = 0.27 + 0.73 * Math.abs(Math.cos(t * 1.15))
        ctx.globalAlpha = alpha * (0.46 + 0.49 * p.depth)
        ctx.setTransform(c * roll, s * roll, -s, c, p.x * dpr, p.y * dpr)
        ctx.drawImage(leaf, -size * 0.5, -size * 0.5, size, size)
      }
      if (floorY < height + 140 && world.leaves.length > 0) {
        if (!world.clearing && world.floorWidth > 0) {
          const stripW = world.floorWidth + LEAF_PAD_X * 2
          if (
            leafCount !== world.leaves.length ||
            leafFloorW !== world.floorWidth ||
            leafDpr !== dpr ||
            leafCacheGen !== leafBitmapGen
          ) {
            if (!leafCanvas) leafCanvas = document.createElement('canvas')
            leafCanvas.width = Math.max(1, Math.ceil(stripW * dpr))
            leafCanvas.height = Math.max(1, Math.ceil(LEAF_STRIP_H * dpr))
            const lctx = leafCanvas.getContext('2d')
            if (lctx) {
              lctx.setTransform(dpr, 0, 0, dpr, 0, 0)
              lctx.clearRect(0, 0, stripW, LEAF_STRIP_H)
              for (const l of world.leaves) {
                const leaf = leaves[l.variant]
                if (!leaf) continue
                const c = Math.cos(l.angle) * dpr,
                  s = Math.sin(l.angle) * dpr
                const x = LEAF_PAD_X + l.x * world.floorWidth
                const y = LEAF_BASE_Y - l.lift
                lctx.setTransform(c, s, -s, c, dpr * x, dpr * y)
                lctx.drawImage(leaf, -l.size * 0.5, -l.size * 0.5, l.size, l.size)
              }
              leafCount = world.leaves.length
              leafFloorW = world.floorWidth
              leafDpr = dpr
              leafCacheGen = leafBitmapGen
            }
          }
          if (leafCanvas && leafCount === world.leaves.length) {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
            ctx.globalAlpha = alpha
            ctx.drawImage(leafCanvas, world.floorLeft - LEAF_PAD_X, floorY - LEAF_BASE_Y, stripW, LEAF_STRIP_H)
          }
        } else {
          leafCount = -1
          for (const l of world.leaves) {
            const leaf = leaves[l.variant]
            if (!leaf) continue
            const fly = Math.max(0, l.flight)
            const a = l.angle + fly * 11
            const c = Math.cos(a) * dpr,
              s = Math.sin(a) * dpr
            const x = world.floorLeft + l.x * world.floorWidth - fly * (110 + l.size * 5)
            const y = floorY - l.lift - fly * (350 + l.size * 6) + fly * fly * 700
            ctx.globalAlpha = alpha * (1 - fly / 0.68)
            ctx.setTransform(c, s, -s, c, dpr * x, dpr * y)
            ctx.drawImage(leaf, -l.size * 0.5, -l.size * 0.5, l.size, l.size)
          }
        }
      } else if (world.leaves.length === 0 && leafCanvas) {
        leafCanvas.width = 0
        leafCanvas.height = 0
        leafCount = -1
      }
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = 1
  }

  paint.dispose = () => {
    disposed = true
    for (const s of leaves) releasePainterSprite(s)
    leaves.length = 0
    for (const s of lights) releasePainterSprite(s)
    lights.length = 0
    releasePainterSprite(poolCanvas)
    poolCanvas = null
    releasePainterSprite(leafCanvas)
    leafCanvas = null
  }

  return paint
}

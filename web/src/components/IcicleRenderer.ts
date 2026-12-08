// Cached offscreen sprites and canvas drawing for winter icicles (#1197), plus optional subtle
// glassy shatter tinkle when Sleigh bells sound is on.
//
// Each icicle slot keeps one small offscreen sprite redrawn only when its rounded length changes by
// at least a pixel or when theme/density/crack state changes. Calm attached icicles stamp onto a
// page-space layer (which scrolls with the cards natively); dynamic motion (swings, shivers,
// melts, glints, drips, falling icicles, and shards) draws onto the viewport overlay canvas with
// zero per-frame object allocations.

import {
  type IcicleWorld,
  MAX_DRIPS,
  MAX_FALLING,
  MAX_ICICLES,
  MAX_SHARDS,
  MAX_SPLASHES,
  MAX_STUCK,
} from '../models/icicles.ts'
import type { SnowWorld } from '../models/snow.ts'

const PROFILE_STATIONS = 12
const PAD_X = 6
const PAD_TOP = 5
const PAD_BOTTOM = 4

// Pre-allocated scratch arrays for sprite silhouette building (never allocated per frame).
const stationY = new Float32Array(PROFILE_STATIONS + 1)
const leftEdge = new Float32Array(PROFILE_STATIONS + 1)
const rightEdge = new Float32Array(PROFILE_STATIONS + 1)

// Pre-allocated irregular shard polygon templates (normalized unit offsets).
const SHARD_SHAPES: readonly (readonly [number, number][])[] = [
  [
    [-0.4, -1.0],
    [0.5, -0.5],
    [0.2, 1.0],
    [-0.5, 0.3],
  ],
  [
    [0.0, -1.0],
    [0.6, 0.1],
    [-0.1, 1.0],
    [-0.5, -0.2],
  ],
  [
    [-0.5, -0.7],
    [0.4, -0.9],
    [0.5, 0.6],
    [-0.2, 0.9],
  ],
  [
    [-0.3, -1.0],
    [0.5, -0.2],
    [0.1, 0.9],
    [-0.6, 0.1],
  ],
  [
    [0.2, -1.0],
    [0.6, 0.4],
    [-0.3, 1.0],
    [-0.5, -0.4],
  ],
  [
    [-0.6, -0.6],
    [0.3, -0.9],
    [0.6, 0.3],
    [-0.1, 1.0],
  ],
  [
    [0.0, -1.0],
    [0.5, -0.4],
    [0.3, 0.9],
    [-0.4, 0.5],
  ],
  [
    [-0.4, -0.9],
    [0.5, -0.7],
    [0.2, 1.0],
    [-0.5, 0.2],
  ],
]

interface SpriteSlot {
  canvas: HTMLCanvasElement | null
  ctx: CanvasRenderingContext2D | null
  drawnLen: number
  drawnSeed: number
  drawnDark: boolean
  drawnDpr: number
  drawnCracked: boolean
  cssW: number
  cssH: number
  rootX: number
  rootY: number
}

export interface IcicleSpriteCache {
  slots: SpriteSlot[]
  fallingSprites: SpriteSlot[]
  stuckSprites: SpriteSlot[]
}

function makeSlot(): SpriteSlot {
  return {
    canvas: null,
    ctx: null,
    drawnLen: -1,
    drawnSeed: -1,
    drawnDark: false,
    drawnDpr: 0,
    drawnCracked: false,
    cssW: 0,
    cssH: 0,
    rootX: 0,
    rootY: 0,
  }
}

export function createIcicleSpriteCache(): IcicleSpriteCache {
  const slots: SpriteSlot[] = []
  for (let i = 0; i < MAX_ICICLES; i++) slots.push(makeSlot())
  const fallingSprites: SpriteSlot[] = []
  for (let i = 0; i < MAX_FALLING; i++) fallingSprites.push(makeSlot())
  const stuckSprites: SpriteSlot[] = []
  for (let i = 0; i < MAX_STUCK; i++) stuckSprites.push(makeSlot())
  return { slots, fallingSprites, stuckSprites }
}

function hashStep(seed: number, n: number): number {
  let h = (seed ^ Math.imul(n + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000
}

function buildProfile(length: number, baseWidth: number, seed: number): void {
  const halfBase = baseWidth * 0.5
  const tipShift = (hashStep(seed, 30) - 0.5) * 0.9
  const phase1 = hashStep(seed, 31) * Math.PI * 2
  const phase2 = hashStep(seed, 32) * Math.PI * 2
  const rings = 2.2 + hashStep(seed, 33) * 2.4
  for (let i = 0; i <= PROFILE_STATIONS; i++) {
    const t = i / PROFILE_STATIONS
    stationY[i] = t * length
    const taper = (1 - t) ** 1.18
    const ring = 1 + 0.11 * Math.sin(t * Math.PI * 2 * rings + phase1) * (1 - t * 0.4)
    const ripple = 1 + 0.06 * Math.sin(t * Math.PI * 5.2 + phase2) * (1 - t * 0.6)
    const half = i === PROFILE_STATIONS ? 0.45 : Math.max(0.55, halfBase * taper * ring * ripple)
    const wobble = (hashStep(seed, 40 + i) - 0.5) * 0.55 * (1 - t * 0.35) + tipShift * t
    leftEdge[i] = wobble - half
    rightEdge[i] = wobble + half
  }
}

function traceProfile(ctx: CanvasRenderingContext2D, rootX: number, rootY: number, baseWidth: number): void {
  const filletR = Math.min(4.2, baseWidth * 0.45)
  ctx.beginPath()
  ctx.moveTo(rootX + (leftEdge[0] as number) - filletR, rootY)
  ctx.quadraticCurveTo(rootX + (leftEdge[0] as number), rootY, rootX + (leftEdge[0] as number), rootY + filletR * 0.75)
  for (let i = 1; i <= PROFILE_STATIONS; i++) {
    const px = rootX + (leftEdge[i] as number)
    const py = rootY + (stationY[i] as number)
    const prevX = rootX + (leftEdge[i - 1] as number)
    const prevY = rootY + (stationY[i - 1] as number)
    ctx.quadraticCurveTo(prevX, (prevY + py) * 0.5, px, py)
  }
  const tipX = rootX + ((leftEdge[PROFILE_STATIONS] as number) + (rightEdge[PROFILE_STATIONS] as number)) * 0.5
  const tipY = rootY + (stationY[PROFILE_STATIONS] as number) + 0.6
  ctx.quadraticCurveTo(
    tipX,
    tipY,
    rootX + (rightEdge[PROFILE_STATIONS] as number),
    rootY + (stationY[PROFILE_STATIONS] as number),
  )
  for (let i = PROFILE_STATIONS - 1; i >= 0; i--) {
    const px = rootX + (rightEdge[i] as number)
    const py = rootY + (stationY[i] as number)
    const nextX = rootX + (rightEdge[i + 1] as number)
    const nextY = rootY + (stationY[i + 1] as number)
    ctx.quadraticCurveTo(nextX, (nextY + py) * 0.5, px, py)
  }
  ctx.quadraticCurveTo(rootX + (rightEdge[0] as number), rootY, rootX + (rightEdge[0] as number) + filletR, rootY)
  ctx.closePath()
}

function renderSprite(
  slot: SpriteSlot,
  length: number,
  baseWidth: number,
  seed: number,
  dark: boolean,
  dpr: number,
  cracked: boolean,
): SpriteSlot | null {
  const roundedLen = Math.max(1, Math.round(length))
  if (
    slot.canvas &&
    slot.drawnLen === roundedLen &&
    slot.drawnSeed === seed &&
    slot.drawnDark === dark &&
    slot.drawnDpr === dpr &&
    slot.drawnCracked === cracked
  ) {
    return slot
  }
  if (typeof document === 'undefined') return null

  const cssW = Math.ceil(baseWidth + PAD_X * 2)
  const cssH = Math.ceil(roundedLen + PAD_TOP + PAD_BOTTOM)
  const pxW = Math.max(1, Math.ceil(cssW * dpr))
  const pxH = Math.max(1, Math.ceil(cssH * dpr))

  if (!slot.canvas) {
    slot.canvas = document.createElement('canvas')
    slot.ctx = slot.canvas.getContext('2d')
  }
  const canvas = slot.canvas
  const ctx = slot.ctx
  if (!ctx) return null
  if (canvas.width !== pxW || canvas.height !== pxH) {
    canvas.width = pxW
    canvas.height = pxH
  }

  slot.drawnLen = roundedLen
  slot.drawnSeed = seed
  slot.drawnDark = dark
  slot.drawnDpr = dpr
  slot.drawnCracked = cracked
  slot.cssW = cssW
  slot.cssH = cssH
  slot.rootX = cssW * 0.5
  slot.rootY = PAD_TOP

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  const rx = slot.rootX
  const ry = slot.rootY
  buildProfile(roundedLen, baseWidth, seed)

  // Subtle drop shadow in light theme so pale translucent ice separates crisply from bright backgrounds.
  if (!dark) {
    ctx.save()
    ctx.translate(0.7, 1.0)
    traceProfile(ctx, rx, ry, baseWidth)
    ctx.fillStyle = 'rgba(54, 88, 138, 0.2)'
    ctx.fill()
    ctx.restore()
  }

  // Main translucent body: clear frosted top to pale ice blue toward the tip.
  traceProfile(ctx, rx, ry, baseWidth)
  const bodyGrad = ctx.createLinearGradient?.(rx, ry, rx, ry + roundedLen)
  if (bodyGrad) {
    if (dark) {
      bodyGrad.addColorStop(0, 'rgba(240, 248, 255, 0.88)')
      bodyGrad.addColorStop(0.28, 'rgba(202, 228, 252, 0.78)')
      bodyGrad.addColorStop(0.72, 'rgba(156, 200, 242, 0.68)')
      bodyGrad.addColorStop(1, 'rgba(130, 184, 238, 0.52)')
    } else {
      bodyGrad.addColorStop(0, 'rgba(226, 238, 254, 0.94)')
      bodyGrad.addColorStop(0.3, 'rgba(182, 208, 242, 0.88)')
      bodyGrad.addColorStop(0.74, 'rgba(144, 180, 228, 0.84)')
      bodyGrad.addColorStop(1, 'rgba(116, 158, 214, 0.76)')
    }
    ctx.fillStyle = bodyGrad
  } else {
    ctx.fillStyle = dark ? 'rgba(190, 222, 250, 0.75)' : 'rgba(158, 192, 236, 0.86)'
  }
  ctx.fill()

  // Clipped interior shading: darker refractive core, frosted root meniscus, and faint freeze rings.
  ctx.save()
  traceProfile(ctx, rx, ry, baseWidth)
  ctx.clip()

  const coreGrad = ctx.createLinearGradient?.(rx - baseWidth * 0.35, ry, rx + baseWidth * 0.45, ry)
  if (coreGrad) {
    if (dark) {
      coreGrad.addColorStop(0, 'rgba(255, 255, 255, 0.14)')
      coreGrad.addColorStop(0.55, 'rgba(92, 146, 208, 0.36)')
      coreGrad.addColorStop(1, 'rgba(42, 86, 146, 0.24)')
    } else {
      coreGrad.addColorStop(0, 'rgba(255, 255, 255, 0.2)')
      coreGrad.addColorStop(0.55, 'rgba(72, 118, 182, 0.44)')
      coreGrad.addColorStop(1, 'rgba(46, 84, 144, 0.3)')
    }
    ctx.fillStyle = coreGrad
    ctx.fillRect(rx - baseWidth, ry, baseWidth * 2, roundedLen + 2)
  }

  // Frosted fillet near root where ice meets the card edge.
  const filletH = Math.min(6.5, roundedLen * 0.35)
  const filletGrad = ctx.createLinearGradient?.(rx, ry, rx, ry + filletH)
  if (filletGrad) {
    filletGrad.addColorStop(0, dark ? 'rgba(248, 252, 255, 0.78)' : 'rgba(246, 250, 255, 0.86)')
    filletGrad.addColorStop(1, 'rgba(240, 248, 255, 0)')
    ctx.fillStyle = filletGrad
    ctx.fillRect(rx - baseWidth, ry, baseWidth * 2, filletH)
  }

  // Faint curved freeze striations along the shaft.
  ctx.strokeStyle = dark ? 'rgba(235, 247, 255, 0.26)' : 'rgba(255, 255, 255, 0.42)'
  ctx.lineWidth = 0.75
  const ringCount = Math.max(2, Math.floor(roundedLen / 11))
  for (let r = 1; r <= ringCount; r++) {
    const t = r / (ringCount + 1)
    const y = ry + t * roundedLen
    const w = baseWidth * 0.48 * (1 - t) ** 1.05
    if (w < 1) break
    ctx.beginPath()
    ctx.moveTo(rx - w, y - 0.6)
    ctx.quadraticCurveTo(rx, y + 1.1, rx + w, y - 0.4)
    ctx.stroke()
  }

  // Bright specular streak down the left ridge.
  ctx.beginPath()
  for (let i = 0; i <= PROFILE_STATIONS; i++) {
    const t = i / PROFILE_STATIONS
    const lx = rx + (leftEdge[i] as number)
    const rxEdge = rx + (rightEdge[i] as number)
    const sx = lx + (rxEdge - lx) * 0.24
    const sy = ry + (stationY[i] as number)
    if (i === 0) ctx.moveTo(sx, sy + 1)
    else ctx.lineTo(sx, sy - t * 0.4)
  }
  ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.88)' : 'rgba(255, 255, 255, 0.94)'
  ctx.lineWidth = Math.max(0.9, baseWidth * 0.14)
  ctx.lineCap = 'round'
  ctx.stroke()

  // Crisp hairline fracture near root during pre-snap shiver.
  if (cracked && roundedLen >= 10) {
    const cy = ry + Math.max(3, roundedLen * 0.14)
    ctx.beginPath()
    ctx.moveTo(rx - baseWidth * 0.48, cy - 1)
    ctx.lineTo(rx - baseWidth * 0.12, cy + 0.8)
    ctx.lineTo(rx + baseWidth * 0.15, cy - 0.6)
    ctx.lineTo(rx + baseWidth * 0.48, cy + 1.1)
    ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.95)' : 'rgba(34, 66, 118, 0.78)'
    ctx.lineWidth = 1.1
    ctx.stroke()
  }

  ctx.restore()

  // Subtle rim edge so silhouette remains crisp on both light and dark cards.
  traceProfile(ctx, rx, ry, baseWidth)
  ctx.strokeStyle = dark ? 'rgba(218, 238, 255, 0.42)' : 'rgba(84, 126, 184, 0.56)'
  ctx.lineWidth = 0.75
  ctx.stroke()

  // Pinpoint glint near tip.
  if (roundedLen >= 12) {
    const tipSparkY = ry + roundedLen * 0.86
    const tipSparkX =
      rx + ((leftEdge[PROFILE_STATIONS - 1] as number) + (rightEdge[PROFILE_STATIONS - 1] as number)) * 0.25
    ctx.fillStyle = dark ? 'rgba(255, 255, 255, 0.82)' : 'rgba(255, 255, 255, 0.9)'
    ctx.beginPath()
    ctx.arc(tipSparkX, tipSparkY, 0.85, 0, Math.PI * 2)
    ctx.fill()
  }

  return slot
}

function drawSpriteAt(
  ctx: CanvasRenderingContext2D,
  slot: SpriteSlot | null,
  x: number,
  y: number,
  angle: number,
  alpha: number,
  scaleY = 1,
): void {
  if (!slot?.canvas || alpha <= 0.01) return
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.translate(x, y)
  if (angle !== 0) ctx.rotate(angle)
  if (scaleY !== 1) ctx.scale(1, scaleY)
  ctx.drawImage(slot.canvas, -slot.rootX, -slot.rootY, slot.cssW, slot.cssH)
  ctx.restore()
}

/**
 * Draws calm, settled icicles (and stuck heap icicles) onto the page-space layer canvas.
 * Only called when `world.staticDirty` is true or theme/size changes.
 */
export function drawStaticIcicles(
  ctx: CanvasRenderingContext2D,
  world: IcicleWorld,
  cache: IcicleSpriteCache,
  dark: boolean,
  dpr: number,
  cssW: number,
  cssH: number,
): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = world.icicles[i]
    const slot = cache.slots[i]
    if (!ic?.active || ic.isDynamic || ic.length < 1 || !slot) {
      if (ic?.active && !ic.isDynamic) ic.drawnLen = Math.round(ic.length)
      continue
    }
    const sprite = renderSprite(slot, ic.length, ic.baseWidth, ic.seed, dark, dpr, false)
    drawSpriteAt(ctx, sprite, ic.rootX, ic.rootY, 0, 1)
    ic.drawnLen = Math.round(ic.length)
  }

  for (let i = 0; i < MAX_STUCK; i++) {
    const st = world.stuck[i]
    const slot = cache.stuckSprites[i]
    if (!st?.active || !slot) continue
    const progress = st.age / Math.max(0.1, st.life)
    const meltScale = Math.max(0.1, 1 - progress * 0.75)
    const alpha = Math.max(0, 1 - Math.max(0, progress - 0.65) / 0.35)
    const sprite = renderSprite(slot, st.length, st.baseWidth, st.seed, dark, dpr, false)
    drawSpriteAt(ctx, sprite, st.x, st.y - st.length * 0.72 * meltScale, st.angle, alpha, meltScale)
  }

  world.staticDirty = false
}

/**
 * Draws active motion (riding/swinging/cracking/melting icicles, glints, drips, splashes,
 * falling icicles, and ice shards) onto the viewport overlay canvas.
 */
export function drawDynamicIcicles(
  ctx: CanvasRenderingContext2D,
  world: IcicleWorld,
  snow: SnowWorld,
  cache: IcicleSpriteCache,
  dark: boolean,
  dpr: number,
  masterAlpha: number,
): void {
  if (masterAlpha <= 0.01) return
  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.translate(-snow.viewX, -snow.viewY)

  const viewTop = snow.viewY - 80
  const viewBottom = snow.height > 0 ? snow.viewY + snow.height + 80 : Infinity

  // Dynamic attached icicles (riding, swinging, cracking shiver, melting) and sliding glints.
  for (let i = 0; i < MAX_ICICLES; i++) {
    const ic = world.icicles[i]
    const slot = cache.slots[i]
    if (!ic?.active || ic.length < 1 || !slot) continue
    if (ic.drawY + ic.length < viewTop || ic.drawY > viewBottom) continue

    if (ic.isDynamic) {
      let drawX = ic.drawX
      const drawY = ic.drawY
      let angle = ic.swingAngle
      let alpha = masterAlpha
      if (ic.phase === 'cracking') {
        const shiver = Math.sin(snow.time * 105 + ic.slot * 2.1)
        drawX += shiver * 1.15
        angle += shiver * 0.035
      } else if (ic.phase === 'melting') {
        alpha *= Math.max(0, 1 - ic.meltAge / Math.max(0.05, ic.meltDuration))
      }
      const sprite = renderSprite(slot, ic.length, ic.baseWidth, ic.seed, dark, dpr, ic.phase === 'cracking')
      drawSpriteAt(ctx, sprite, drawX, drawY, angle, alpha)
    } else if (ic.glintProgress > 0) {
      const gx = ic.rootX - ic.baseWidth * 0.14
      const gy = ic.rootY + ic.glintProgress * ic.length
      const gAlpha = Math.sin(ic.glintProgress * Math.PI) * 0.85 * masterAlpha
      if (gAlpha > 0.02) {
        ctx.save()
        ctx.globalAlpha = gAlpha
        ctx.fillStyle = '#ffffff'
        ctx.translate(gx, gy)
        ctx.beginPath()
        ctx.moveTo(0, -2.8)
        ctx.lineTo(1.6, 0)
        ctx.lineTo(0, 2.8)
        ctx.lineTo(-1.6, 0)
        ctx.closePath()
        ctx.fill()
        ctx.restore()
      }
    }
  }

  // Swelling and falling water drops.
  for (let i = 0; i < MAX_DRIPS; i++) {
    const d = world.drips[i]
    if (!d?.active) continue
    if (d.y < viewTop || d.y > viewBottom) continue
    ctx.save()
    ctx.globalAlpha = 0.85 * masterAlpha
    ctx.fillStyle = dark ? 'rgba(218, 240, 255, 0.92)' : 'rgba(130, 174, 228, 0.88)'
    ctx.beginPath()
    if (d.phase === 'fall') {
      ctx.ellipse(d.x, d.y, d.radius * 0.72, d.radius * 1.45, 0, 0, Math.PI * 2)
    } else {
      ctx.arc(d.x, d.y, d.radius, 0, Math.PI * 2)
    }
    ctx.fill()
    ctx.restore()
  }

  // Drip splash rings.
  for (let i = 0; i < MAX_SPLASHES; i++) {
    const sp = world.splashes[i]
    if (!sp?.active) continue
    const t = sp.age / Math.max(0.05, sp.life)
    const alpha = (1 - t) * 0.65 * masterAlpha
    if (alpha <= 0.01) continue
    const r = 1.5 + t * 5.5
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.strokeStyle = dark ? '#e2f2ff' : '#80b0e6'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(sp.x, sp.y, r, Math.PI, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  // Falling icicles rotating around their center of mass.
  for (let i = 0; i < MAX_FALLING; i++) {
    const f = world.falling[i]
    const slot = cache.fallingSprites[i]
    if (!f?.active || !slot) continue
    const sprite = renderSprite(slot, f.length, f.baseWidth, f.seed, dark, dpr, false)
    if (!sprite?.canvas) continue
    ctx.save()
    ctx.globalAlpha = masterAlpha
    ctx.translate(f.cx, f.cy)
    ctx.rotate(f.angle)
    ctx.drawImage(sprite.canvas, -sprite.rootX, -(sprite.rootY + f.length * 0.5), sprite.cssW, sprite.cssH)
    ctx.restore()
  }

  // Shattered ice shards.
  const shardFill = dark ? 'rgba(205, 232, 255, 0.88)' : 'rgba(146, 188, 236, 0.9)'
  const shardEdge = dark ? 'rgba(255, 255, 255, 0.92)' : 'rgba(255, 255, 255, 0.95)'
  for (let i = 0; i < MAX_SHARDS; i++) {
    const s = world.shards[i]
    if (!s?.active) continue
    const rem = s.life - s.age
    const alpha = (rem < 0.4 ? Math.max(0, rem / 0.4) : 1) * masterAlpha
    if (alpha <= 0.01) continue
    const poly = SHARD_SHAPES[s.shapeId % SHARD_SHAPES.length]
    if (!poly) continue
    ctx.save()
    ctx.globalAlpha = alpha
    ctx.translate(s.x, s.y)
    ctx.rotate(s.angle)
    ctx.beginPath()
    for (let v = 0; v < poly.length; v++) {
      const pt = poly[v]
      if (!pt) continue
      const px = pt[0] * s.size
      const py = pt[1] * s.size
      if (v === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.closePath()
    ctx.fillStyle = shardFill
    ctx.fill()
    ctx.strokeStyle = shardEdge
    ctx.lineWidth = 0.65
    ctx.stroke()
    ctx.restore()
  }

  ctx.restore()
}

// ------------------------------------------------------------------ optional shatter tinkle

const TINKLE_COOLDOWN_MS = 2000
const TINKLE_GAIN = 0.032

export interface IceTinkle {
  unlock(): void
  play(): void
  dispose(): void
}

/**
 * Subtle glassy tinkle on icicle shatter when the Sleigh bells sound switch is on.
 * Throttled to at most once every 2 seconds and only plays after a user gesture resumes AudioContext.
 */
export function createIceTinkle(): IceTinkle {
  let ctx: AudioContext | null = null
  let lastAt = -TINKLE_COOLDOWN_MS

  const audioCtor = (): typeof AudioContext | undefined => {
    if (typeof window === 'undefined') return undefined
    return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  }

  return {
    unlock() {
      const Ctor = audioCtor()
      if (!Ctor) return
      try {
        ctx ??= new Ctor()
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      } catch {}
    },
    play() {
      if (ctx?.state !== 'running') return
      const nowMs = performance.now()
      if (nowMs - lastAt < TINKLE_COOLDOWN_MS) return
      lastAt = nowMs
      try {
        const base = ctx.currentTime
        const master = ctx.createGain()
        master.gain.setValueAtTime(TINKLE_GAIN, base)
        master.connect(ctx.destination)
        const partials = [2640, 3980, 5420, 7180]
        for (let i = 0; i < partials.length; i++) {
          const osc = ctx.createOscillator()
          const g = ctx.createGain()
          const freq = (partials[i] as number) * (0.96 + Math.random() * 0.08)
          const delay = i * 0.014
          const decay = 0.08 + (partials.length - i) * 0.024
          osc.type = 'sine'
          osc.frequency.setValueAtTime(freq, base + delay)
          g.gain.setValueAtTime(0.0001, base + delay)
          g.gain.exponentialRampToValueAtTime(0.45 / (i + 1), base + delay + 0.004)
          g.gain.exponentialRampToValueAtTime(0.0001, base + delay + decay)
          osc.connect(g)
          g.connect(master)
          osc.start(base + delay)
          osc.stop(base + delay + decay + 0.01)
        }
      } catch {}
    },
    dispose() {
      const c = ctx
      ctx = null
      void c?.close().catch(() => {})
    },
  }
}

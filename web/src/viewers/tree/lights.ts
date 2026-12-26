// The garland's drawing (#1415): its wires with the bulbs, and the light of each bulb. The big tree
// draws it at the bent places of the branches, the picture of the tree (shot.ts) where it hangs.
import { BULB_COLORS, type Bulb, CELLS, garland, SHEET } from '../../models/tree.ts'
import { LARGEST } from '../../models/tree-size.ts'

/** Where a point of the tree's picture is on the canvas. */
export type SpotOf = (x: number, y: number) => { x: number; y: number }

/** The garland at each size of the tree. */
const garlands = Array.from({ length: LARGEST + 1 }, (_, size) => garland(size))
export const garlandAt = (size: number) => garlands[size] ?? garland(size)
const bulbSize = (high: number) => high * 0.034

export function paintGarland(
  ctx: CanvasRenderingContext2D,
  spot: SpotOf,
  high: number,
  sheet: HTMLImageElement | null,
  size: number,
  /** How much of a swag is there already, from its left end on: 1, all of it. */
  unrolled: (swag: number) => number = () => 1,
): void {
  const { wires, bulbs } = garlandAt(size)
  ctx.lineWidth = Math.max(1, high * 0.0032)
  ctx.strokeStyle = 'rgba(10, 34, 24, 0.75)'
  ctx.lineCap = 'round'
  for (const [n, wire] of wires.entries()) {
    ctx.beginPath()
    for (const p of wire.slice(0, Math.ceil(wire.length * unrolled(n)))) {
      const { x, y } = spot(p.x, p.y)
      ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  if (!sheet) return
  const tall = bulbSize(high)
  const { cell, cols } = SHEET
  const [sx, sy] = [(CELLS.bulb % cols) * cell, Math.floor(CELLS.bulb / cols) * cell]
  for (const [i, b] of bulbs.entries()) {
    const [from, to] = [wires[b.swag]?.[0], wires[b.swag]?.at(-1)]
    if (from && to && b.x - from.x > (to.x - from.x) * unrolled(b.swag)) continue
    const { x, y } = spot(b.x, b.y)
    ctx.save()
    ctx.translate(x, y - tall * 0.08)
    ctx.rotate(Math.sin(i * 2.4) * 0.22)
    ctx.drawImage(sheet, sx, sy, cell, cell, -tall / 2, 0, tall, tall)
    ctx.restore()
  }
}

/** The light of the bulbs of one layer; `power`: how bright each one is, 0 to 1 and a little over. */
export function paintGlow(
  ctx: CanvasRenderingContext2D,
  layer: number,
  spot: SpotOf,
  high: number,
  size: number,
  power: (b: Bulb) => number = () => 1,
): void {
  const color = BULB_COLORS[layer] ?? BULB_COLORS[0]
  const tall = bulbSize(high)
  for (const b of garlandAt(size).bulbs) {
    const bright = b.layer === layer ? power(b) : 0
    if (bright <= 0.01) continue
    const at = spot(b.x, b.y)
    const y = at.y + tall * 0.52
    const reach = tall * 2.1 * Math.max(1, bright)
    ctx.globalAlpha = Math.min(1, bright)
    const halo = ctx.createRadialGradient(at.x, y, 0, at.x, y, reach)
    halo.addColorStop(0, `${color}f0`)
    halo.addColorStop(0.18, `${color}c0`)
    halo.addColorStop(0.42, `${color}48`)
    halo.addColorStop(1, `${color}00`)
    ctx.fillStyle = halo
    ctx.fillRect(at.x - reach, y - reach, reach * 2, reach * 2)
    const core = ctx.createRadialGradient(at.x, y, 0, at.x, y, tall * 0.34)
    core.addColorStop(0, 'rgba(255, 255, 255, 0.95)')
    core.addColorStop(1, 'rgba(255, 255, 255, 0)')
    ctx.fillStyle = core
    ctx.fillRect(at.x - tall, y - tall, tall * 2, tall * 2)
  }
  ctx.globalAlpha = 1
}

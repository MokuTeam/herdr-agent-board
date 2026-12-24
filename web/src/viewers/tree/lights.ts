// The garland's drawing (#1415): its wires with the bulbs, and the light of each bulb. The big tree
// draws it at the bent places of the branches, the picture of the tree (shot.ts) where it hangs.
import { BULB_COLORS, type Bulb, CELLS, garland, SHEET } from '../../models/tree.ts'

/** Where a point of the tree's picture is on the canvas. */
export type SpotOf = (x: number, y: number) => { x: number; y: number }

const { wires, bulbs } = garland()
const bulbSize = (high: number) => high * 0.034

export function paintGarland(
  ctx: CanvasRenderingContext2D,
  spot: SpotOf,
  high: number,
  sheet: HTMLImageElement | null,
) {
  ctx.lineWidth = Math.max(1, high * 0.0032)
  ctx.strokeStyle = 'rgba(10, 34, 24, 0.75)'
  ctx.lineCap = 'round'
  for (const wire of wires) {
    ctx.beginPath()
    for (const p of wire) {
      const { x, y } = spot(p.x, p.y)
      ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  if (!sheet) return
  const size = bulbSize(high)
  const { cell, cols } = SHEET
  const [sx, sy] = [(CELLS.bulb % cols) * cell, Math.floor(CELLS.bulb / cols) * cell]
  for (const [i, b] of bulbs.entries()) {
    const { x, y } = spot(b.x, b.y)
    ctx.save()
    ctx.translate(x, y - size * 0.08)
    ctx.rotate(Math.sin(i * 2.4) * 0.22)
    ctx.drawImage(sheet, sx, sy, cell, cell, -size / 2, 0, size, size)
    ctx.restore()
  }
}

/** The light of the bulbs of one layer; `power`: how bright each one is, 0 to 1 and a little over. */
export function paintGlow(
  ctx: CanvasRenderingContext2D,
  layer: number,
  spot: SpotOf,
  high: number,
  power: (b: Bulb) => number = () => 1,
): void {
  const color = BULB_COLORS[layer] ?? BULB_COLORS[0]
  const size = bulbSize(high)
  for (const b of bulbs) {
    const bright = b.layer === layer ? power(b) : 0
    if (bright <= 0.01) continue
    const at = spot(b.x, b.y)
    const y = at.y + size * 0.52
    const reach = size * 2.1 * Math.max(1, bright)
    ctx.globalAlpha = Math.min(1, bright)
    const halo = ctx.createRadialGradient(at.x, y, 0, at.x, y, reach)
    halo.addColorStop(0, `${color}f0`)
    halo.addColorStop(0.18, `${color}c0`)
    halo.addColorStop(0.42, `${color}48`)
    halo.addColorStop(1, `${color}00`)
    ctx.fillStyle = halo
    ctx.fillRect(at.x - reach, y - reach, reach * 2, reach * 2)
    const core = ctx.createRadialGradient(at.x, y, 0, at.x, y, size * 0.34)
    core.addColorStop(0, 'rgba(255, 255, 255, 0.95)')
    core.addColorStop(1, 'rgba(255, 255, 255, 0)')
    ctx.fillStyle = core
    ctx.fillRect(at.x - size, y - size, size * 2, size * 2)
  }
  ctx.globalAlpha = 1
}

// A paper snowflake as a picture (#1495, models/flake.ts): one fold of it, all of it, and as it hangs.
import { type Cut, FOLDS, flakeFrom, HALF } from '../models/flake.ts'

/** Points to a pixel: a fold is painted on its own and turned after that. */
const FINE = 2

/** One fold on a sheet of its own, its point in the middle of the lower edge: a cut goes through all that is there. */
function sheet(cuts: readonly Cut[], r: number, paper: string): HTMLCanvasElement {
  const el = document.createElement('canvas')
  const half = Math.tan(HALF) * r
  el.width = (Math.ceil(half) + 2) * 2 * FINE
  el.height = (Math.ceil(r) + 2) * FINE
  const ctx = el.getContext('2d')
  if (!ctx) return el
  ctx.scale(FINE, FINE)
  ctx.translate(Math.ceil(half) + 2, Math.ceil(r) + 1)
  ctx.beginPath()
  ctx.moveTo(0, 0.4)
  // A hair wider than it is, or the folds are gaps.
  ctx.lineTo(-half - 0.4, -r)
  ctx.lineTo(half + 0.4, -r)
  ctx.closePath()
  ctx.fillStyle = paper
  ctx.fill()
  ctx.globalCompositeOperation = 'destination-out'
  for (const cut of cuts) {
    ctx.beginPath()
    for (const [x, y] of cut) ctx.lineTo(((x - 50) / 99) * r, (-y / 99) * r)
    // The scissors do not leave a hair at the edge.
    ctx.lineWidth = 1.2
    ctx.closePath()
    ctx.fill()
    ctx.stroke()
  }
  return el
}

const lay = (ctx: CanvasRenderingContext2D, el: HTMLCanvasElement, r: number) =>
  ctx.drawImage(el, -el.width / FINE / 2, -(Math.ceil(r) + 1), el.width / FINE, el.height / FINE)

/** One fold of it, its point at 0, 0 and its outer edge up; `r` px from one to the other. */
export const paintWedge = (ctx: CanvasRenderingContext2D, cuts: readonly Cut[], r: number, paper: string): void =>
  lay(ctx, sheet(cuts, r, paper), r)

/** All of it around 0, 0, or as far as it is unfolded (0 to 1). */
export function paintFlake(ctx: CanvasRenderingContext2D, cuts: readonly Cut[], r: number, open = 1): void {
  const sides = [sheet(cuts, r, '#f4f9ff'), sheet(cuts, r, '#dbe8f8')] as const
  for (let i = FOLDS - 1; i >= 0; i--) {
    ctx.save()
    ctx.rotate(((i * Math.PI * 2) / FOLDS) * open)
    // Folded to and fro: every other one is the other side of the paper.
    if (i % 2) ctx.scale(-1, 1)
    lay(ctx, sides[i % 2 ? 1 : 0], r)
    ctx.restore()
  }
}

/** As it hangs, on a square canvas of its own: the thread, and the flake under it. */
export function flakePicture(how: string | undefined, size: number): HTMLCanvasElement {
  const el = document.createElement('canvas')
  el.width = el.height = size
  const ctx = el.getContext('2d')
  if (!ctx) return el
  ctx.translate(size / 2, size * 0.56)
  paintFlake(ctx, flakeFrom(how), size * 0.43)
  ctx.globalCompositeOperation = 'destination-over'
  ctx.strokeStyle = '#c9d6ea'
  ctx.lineWidth = Math.max(1, size * 0.012)
  ctx.beginPath()
  ctx.moveTo(0, -size * 0.56)
  ctx.lineTo(0, -size * 0.36)
  ctx.stroke()
  return el
}

// The tree as a picture (#1415): its body with what hangs on it, at any size. The small tree on the
// floor is this and nothing more.
import type { HungToy, Tree } from '../../../src/core/winter-tree.ts'
import { CELLS, contextOf, SHEET, TOYS } from '../models/tree.ts'
import { placeOf, STAR_OVER, starOf, TREE_ASPECT } from '../models/tree-size.ts'
import { besideApp } from './files/viewers.ts'
import { flakePicture } from './flake-paint.ts'
import { greenOf, type Parts, paintStand, paintTip, takeApart } from './tree-body.ts'

/**
 * A picture the board serves beside app.js. Nobody keeps it: unpacked it is megabytes, needed for the
 * moment of painting, and the browser has the file for the next time.
 */
export const picture = (name: string): Promise<HTMLImageElement> =>
  new Promise((done, failed) => {
    const el = new Image()
    el.onload = () => done(el)
    el.onerror = () => failed(new Error(name))
    el.src = besideApp(name)
  })

/** What hangs on the tree, as pictures: the first sheet, and the second where it is asked for. */
export interface Sheets {
  toys: HTMLImageElement
  more: HTMLImageElement | null
}

/** The sheets for what hangs there. The second one missing leaves out only what is in it. */
export async function sheets(
  get: (name: string) => Promise<HTMLImageElement>,
  hung: readonly Pick<HungToy, 'id'>[],
  size: '' | '-small' = '',
): Promise<Sheets> {
  const more = hung.some(h => TOYS[h.id]?.more) ? get(`tree-more${size}.webp`).catch(() => null) : null
  const [toys, second] = await Promise.all([get(`tree-toys${size}.webp`), more])
  return { toys, more: second }
}

/**
 * The body's pictures taken apart, as dry as it is; its rings are asked for only by a tree that has any.
 * Their picture missing, it is drawn without it (tree-body.ts).
 */
export async function bodyOf(
  get: (name: string) => Promise<HTMLImageElement>,
  size: number,
  dry = 0,
  small = false,
): Promise<Parts> {
  const [whole, rings] = await Promise.all([
    get(small ? 'tree-small.webp' : 'tree-big.webp'),
    size ? get(small ? 'tree-rings-small.webp' : 'tree-rings.webp').catch(() => null) : null,
  ])
  return takeApart(whole, rings, size, dry)
}

/** On the small tree things hang larger than life, or they would be specks. */
const LARGER = 1.45

/**
 * The tree with what hangs on it. The picture of the first tree, `high` px high, begins at the canvas's own
 * zero; what has grown is around and under it, and the star over it (frameOf in models/tree-size.ts).
 */
export function paintTree(
  ctx: CanvasRenderingContext2D,
  parts: Parts,
  { toys, more }: Sheets,
  { hung, star, made }: Pick<Tree, 'hung' | 'star' | 'made'>,
  size: number,
  high: number,
  { larger = LARGER, garland }: { larger?: number; garland?: () => void } = {},
): void {
  const wide = high * TREE_ASPECT
  ctx.imageSmoothingQuality = 'high'
  paintStand(ctx, parts, size, high)
  const green = greenOf(parts, size)
  ctx.drawImage(green.picture, green.x * wide, green.y * high, green.w * wide, green.h * high)
  garland?.()
  const context = contextOf(hung).size
  for (const { id, x, y } of hung.map(h => ({ id: h.id, ...placeOf(h) })).sort((a, b) => a.y - b.y)) {
    const toy = TOYS[id]
    if (!toy || (toy.more && !more)) continue
    const tall = toy.size * high * larger * (id === 'context' ? context : 1)
    ctx.save()
    ctx.translate(x * wide, (y + (toy.heavy ?? 0)) * high)
    ctx.rotate(((toy.rest ?? 0) * Math.PI) / 180)
    if (toy.drawn) {
      const how = made.find(m => m.id === id)?.how
      ctx.drawImage(flakePicture(how, Math.ceil(tall)), -toy.hook * tall, 0, tall, tall)
    } else picked(toy.cell, -toy.hook * tall, 0, tall, toy.more && more)
    ctx.restore()
  }
  if (star) {
    const tall = starOf(size) * high
    picked(CELLS.star, (wide - tall) / 2, -tall * (1 - STAR_OVER), tall)
    paintTip(ctx, parts.crown, size, high)
  }

  // A sheet comes in two sizes: as it is, and small for the floor.
  function picked(n: number, x: number, y: number, tall: number, sheet?: HTMLImageElement | null): void {
    const from = sheet || toys
    const cell = from.width / SHEET.cols
    ctx.drawImage(from, (n % SHEET.cols) * cell, Math.floor(n / SHEET.cols) * cell, cell, cell, x, y, tall, tall)
  }
}

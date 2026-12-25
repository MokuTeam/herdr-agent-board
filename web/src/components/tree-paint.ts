// The tree as a picture (#1415): its body with what hangs on it, at any size. The small tree on the
// floor is this and nothing more.
import type { HungToy, Tree } from '../../../src/core/winter-tree.ts'
import { CELLS, contextOf, SHEET, STAR, TOYS } from '../models/tree.ts'
import { besideApp } from './files/viewers.ts'
import { flakePicture } from './flake-paint.ts'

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

/** The needles go brown, the light and the shade in them stay; only over what is drawn there already. */
export function dryOver(
  ctx: CanvasRenderingContext2D,
  body: CanvasImageSource,
  width: number,
  height: number,
  dry: number,
): void {
  ctx.save()
  ctx.globalCompositeOperation = 'color'
  ctx.fillStyle = `rgba(176, 122, 58, ${0.82 * dry})`
  ctx.fillRect(0, 0, width, height)
  ctx.globalCompositeOperation = 'destination-in'
  ctx.drawImage(body, 0, 0, width, height)
  ctx.restore()
}

/** On the small tree things hang larger than life, or they would be specks. */
const LARGER = 1.45

/** The tree with what hangs on it, `height` high from the canvas's own zero down; its star stands over that. */
export function paintTree(
  ctx: CanvasRenderingContext2D,
  body: CanvasImageSource,
  { toys, more }: Sheets,
  { hung, star, made }: Pick<Tree, 'hung' | 'star' | 'made'>,
  width: number,
  height: number,
  { larger = LARGER, dry = 0, garland }: { larger?: number; dry?: number; garland?: () => void } = {},
): void {
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(body, 0, 0, width, height)
  if (dry) dryOver(ctx, body, width, height, dry)
  garland?.()
  const context = contextOf(hung).size
  for (const { id, x, y } of [...hung].sort((a, b) => a.y - b.y)) {
    const toy = TOYS[id]
    if (!toy || (toy.more && !more)) continue
    const size = toy.size * height * larger * (id === 'context' ? context : 1)
    ctx.save()
    ctx.translate(x * width, (y + (toy.heavy ?? 0)) * height)
    ctx.rotate(((toy.rest ?? 0) * Math.PI) / 180)
    if (toy.drawn) {
      const how = made.find(m => m.id === id)?.how
      ctx.drawImage(flakePicture(how, Math.ceil(size)), -toy.hook * size, 0, size, size)
    } else picked(toy.cell, -toy.hook * size, 0, size, toy.more && more)
    ctx.restore()
  }
  if (star)
    picked(CELLS.star, (width - STAR.size * height) / 2, -STAR.size * height * (1 - STAR.over), STAR.size * height)

  // A sheet comes in two sizes: as it is, and small for the floor.
  function picked(n: number, x: number, y: number, size: number, sheet?: HTMLImageElement | null): void {
    const from = sheet || toys
    const cell = from.width / SHEET.cols
    ctx.drawImage(from, (n % SHEET.cols) * cell, Math.floor(n / SHEET.cols) * cell, cell, cell, x, y, size, size)
  }
}

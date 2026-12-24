// The tree as a picture (#1415): its body with what hangs on it, at any size. The small tree on the
// floor is this and nothing more.
import type { HungToy } from '../../../src/core/winter-tree.ts'
import { contextOf, SHEET, TOYS } from '../models/tree.ts'
import { besideApp } from './files/viewers.ts'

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

/** On the small tree things hang larger than life, or they would be specks. */
const LARGER = 1.45

export function paintTree(
  ctx: CanvasRenderingContext2D,
  body: CanvasImageSource,
  toys: HTMLImageElement,
  hung: readonly HungToy[],
  width: number,
  height: number,
): void {
  ctx.clearRect(0, 0, width, height)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(body, 0, 0, width, height)
  const context = contextOf(hung).size
  // The sheet comes in two sizes: tree-toys.webp, and tree-toys-small.webp for the floor.
  const cell = toys.width / SHEET.cols
  for (const { id, x, y } of [...hung].sort((a, b) => a.y - b.y)) {
    const toy = TOYS[id]
    if (!toy) continue
    const size = toy.size * height * LARGER * (id === 'context' ? context : 1)
    const col = toy.cell % SHEET.cols
    const row = Math.floor(toy.cell / SHEET.cols)
    ctx.save()
    ctx.translate(x * width, (y + (toy.heavy ?? 0)) * height)
    ctx.rotate(((toy.rest ?? 0) * Math.PI) / 180)
    ctx.drawImage(toys, col * cell, row * cell, cell, cell, -toy.hook * size, 0, size, size)
    ctx.restore()
  }
}

// The small New Year tree's picture (#1415): a script of its own beside app.js (server/viewers.ts), asked
// for where a tree stands (components/TreeCorner.tsx). Painting it takes the table of everything that may
// hang on it, which is nothing for a page without one (#1495).
import type { Tree } from '../../../src/core/winter-tree.ts'
import { bodyOf, paintTree, picture, sheets } from '../components/tree-paint.ts'
import { BULB_COLORS, garland } from '../models/tree.ts'
import { frameOf, heightOf, TREE_ASPECT } from '../models/tree-size.ts'

/** The layers of its lights, for CSS to fade: in each every third bulb, as a soft spot of its color. */
function lightsOf(size: number): string[] {
  const { x, w } = frameOf(size)
  const { bulbs } = garland(size)
  return BULB_COLORS.map((color, layer) =>
    bulbs
      .filter(b => b.layer === layer)
      .map(b => {
        const [left, top] = [(x + b.x * TREE_ASPECT) / w, b.y / heightOf(size)]
        return `radial-gradient(circle at ${(left * 100).toFixed(1)}% ${(top * 100).toFixed(1)}%, #fff 0 0.8px, ${color} 1.5px, ${color}66 2.6px, transparent 6px)`
      })
      .join(', '),
  )
}

/** Paints it over the whole of `el` and says where its lights are; null when `gone` says that nobody wants it any more. */
export async function paint(
  el: HTMLCanvasElement,
  tree: Tree,
  size: number,
  dry: number,
  gone: () => boolean,
): Promise<string[] | null> {
  const [body, toys] = await Promise.all([bodyOf(picture, size, dry, true), sheets(picture, tree.hung, '-small')])
  const ctx = el.getContext('2d')
  if (gone() || !ctx) return null
  // Its canvas goes over the top of the button by the room of the star.
  const frame = frameOf(size)
  el.height = Math.round(el.offsetHeight * Math.min(2, window.devicePixelRatio || 1))
  const high = el.height / frame.h
  el.width = Math.round(frame.w * high)
  ctx.translate(frame.x * high, frame.y * high)
  paintTree(ctx, body, toys, tree, size, high)
  return lightsOf(size)
}

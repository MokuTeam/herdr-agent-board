// The small New Year tree's picture (#1415): a script of its own beside app.js (server/viewers.ts), asked
// for where a tree stands (components/TreeCorner.tsx). Painting it takes the table of everything that may
// hang on it, which is nothing for a page without one (#1495).
import type { Tree } from '../../../src/core/winter-tree.ts'
import { paintTree, picture, sheets } from '../components/tree-paint.ts'
import { STAR_ROOM, TREE_ASPECT } from '../models/tree.ts'

/** Paints it over the whole of `el`; false when `gone` says meanwhile that it is no longer wanted. */
export async function paint(el: HTMLCanvasElement, tree: Tree, dry: number, gone: () => boolean): Promise<boolean> {
  const [body, toys] = await Promise.all([picture('tree-small.webp'), sheets(picture, tree.hung, '-small')])
  const ctx = el.getContext('2d')
  if (gone() || !ctx) return false
  const scale = Math.min(2, window.devicePixelRatio || 1)
  // Its canvas goes over the top of the button by the room of the star.
  el.height = Math.round(el.offsetHeight * scale)
  const height = Math.round(el.height / (1 + STAR_ROOM))
  el.width = Math.round(height * TREE_ASPECT)
  ctx.translate(0, el.height - height)
  paintTree(ctx, body, toys, tree, el.width, height, { dry })
  return true
}

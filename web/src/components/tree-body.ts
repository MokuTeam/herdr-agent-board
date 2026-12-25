// The body of the tree at any size (#1634): its picture is taken apart into the branches and what they
// stand on, and between the two go the rings that have grown.
import {
  halfOf,
  heightOf,
  LARGEST,
  lowestOf,
  ringBox,
  STAR_OVER,
  starOf,
  stoutOf,
  TREE_ASPECT,
} from '../models/tree-size.ts'

type Picture = HTMLImageElement | HTMLCanvasElement

export interface Parts {
  /** The first tree without its trunk, in the frame of the whole picture. */
  crown: HTMLCanvasElement
  /** The trunk with its stand: the lower part of that frame. */
  stand: HTMLCanvasElement
  /** The rings, one under the other; null while none is wanted, or without their picture. */
  rings: Picture | null
}

/** The stand's own picture is the whole one's from here down, a share of its height. */
const STAND_FROM = 0.72
/** Above this there is no wood in it, and a strip with nothing but bark. */
const WOOD_FROM = 0.79
const BARK = { from: 0.852, tall: 0.016 } as const

export function canvasOf(width: number, height: number): HTMLCanvasElement {
  const el = document.createElement('canvas')
  el.width = Math.max(1, Math.round(width))
  el.height = Math.max(1, Math.round(height))
  return el
}

/** The needles go brown, the light and the shade in them stay. */
export function dried(from: Picture, dry: number): HTMLCanvasElement {
  const el = canvasOf(from.width, from.height)
  const ctx = el.getContext('2d')
  if (!ctx) return el
  ctx.drawImage(from, 0, 0)
  if (!dry) return el
  ctx.globalCompositeOperation = 'color'
  ctx.fillStyle = `rgba(176, 122, 58, ${0.82 * dry})`
  ctx.fillRect(0, 0, el.width, el.height)
  ctx.globalCompositeOperation = 'destination-in'
  ctx.drawImage(from, 0, 0)
  ctx.globalCompositeOperation = 'source-over'
  return el
}

/** Wood is redder than it is green, and no needle is. */
export function takeApart(whole: Picture, rings: Picture | null, size: number, dry = 0): Parts {
  const crown = dried(whole, 0)
  const from = Math.floor(whole.height * STAND_FROM)
  const stand = canvasOf(whole.width, whole.height - from)
  const [a, b] = [crown.getContext('2d', { willReadFrequently: true }), stand.getContext('2d')]
  if (a && b) {
    const wooden = Math.floor(whole.height * WOOD_FROM)
    const needles = a.getImageData(0, wooden, stand.width, whole.height - wooden)
    const wood = b.createImageData(needles.width, needles.height)
    for (let i = 0; i < needles.data.length; i += 4) {
      const [red = 0, green = 0, blue = 0, alpha = 0] = needles.data.subarray(i, i + 4)
      if (red <= green) continue
      wood.data.set([red, green, blue, alpha], i)
      needles.data[i + 3] = 0
    }
    a.putImageData(needles, 0, wooden)
    b.putImageData(wood, 0, wooden - from)
    if (size) {
      // It goes on up into the branches: the bark under them drawn out, in their shade.
      const [top, tall] = [Math.round(whole.height * BARK.from) - from, Math.round(whole.height * BARK.tall)]
      const trunk = canvasOf(stand.width, top + tall)
      const ctx = trunk.getContext('2d')
      ctx?.drawImage(stand, 0, top, stand.width, tall, 0, 0, trunk.width, trunk.height)
      if (ctx) {
        ctx.globalCompositeOperation = 'source-atop'
        ctx.fillStyle = 'rgba(38, 16, 10, 0.55)'
        ctx.fillRect(0, 0, trunk.width, trunk.height)
      }
      b.globalCompositeOperation = 'destination-over'
      b.drawImage(trunk, 0, 0)
    }
  }
  return dry
    ? { crown: dried(crown, dry), stand: dried(stand, dry), rings: rings && dried(rings, dry) }
    : { crown, stand, rings }
}

/** Ring `n` of a first tree `high` px high whose picture begins at 0, 0. */
export function paintRing(ctx: CanvasRenderingContext2D, { rings, crown }: Parts, n: number, high: number): void {
  const { x, y, w, h } = ringBox(n)
  const to = [x * high, y * high, w * high, h * high] as const
  if (rings) {
    const cell = rings.height / LARGEST
    ctx.drawImage(rings, 0, (n - 1) * cell, rings.width, cell, ...to)
    return
  }
  // Without their picture: the lowest branches of the first tree once more, wider.
  const first = ringBox(0)
  ctx.drawImage(crown, 0, first.y * crown.height, crown.width, first.h * crown.height, ...to)
}

/** `size` may be on its way from one to the next. */
export function paintStand(ctx: CanvasRenderingContext2D, { stand }: Parts, size: number, high: number): void {
  const w = TREE_ASPECT * high * stoutOf(size)
  const h = (1 - STAND_FROM) * high * stoutOf(size)
  ctx.drawImage(stand, (TREE_ASPECT * high - w) / 2, heightOf(size) * high - h, w, h)
}

/**
 * `over`, with the shade it throws on the branches that are there already and on nothing else. `deep` is how
 * far the shade reaches, px of the canvas; `strong`, 0 to 1, how much of it there is.
 */
export function paintOver(ctx: CanvasRenderingContext2D, over: HTMLCanvasElement, deep: number, strong = 1): void {
  if (strong > 0.01) {
    ctx.save()
    ctx.globalCompositeOperation = 'source-atop'
    ctx.shadowColor = `rgba(4, 30, 28, ${(0.62 * strong).toFixed(3)})`
    ctx.shadowBlur = deep
    ctx.shadowOffsetY = deep * 0.55
    ctx.drawImage(over, 0, 0)
    ctx.restore()
  }
  ctx.drawImage(over, 0, 0)
}
/** How far the shade of the branches reaches, a share of the first tree's height. */
export const SHADE = 0.024

/** All that is green, as one picture, and its frame in shares of the first tree's picture. */
export interface Green {
  picture: HTMLCanvasElement
  x: number
  y: number
  w: number
  h: number
}
export function greenOf(parts: Parts, size: number): Green {
  const { crown } = parts
  if (!size) return { picture: crown, x: 0, y: 0, w: 1, h: 1 }
  const frame = { x: 0.5 - halfOf(size), y: 0, w: 2 * halfOf(size), h: lowestOf(size) + 0.12 }
  // The small picture is a little narrower than the tree it is of.
  const wide = TREE_ASPECT * crown.height
  const picture = canvasOf(frame.w * wide, frame.h * crown.height)
  const layer = canvasOf(picture.width, picture.height)
  const [ctx, one] = [picture.getContext('2d'), layer.getContext('2d')]
  if (ctx && one) {
    one.imageSmoothingQuality = 'high'
    one.translate(-frame.x * wide, 0)
    // From the lowest ring up, each in the shade of the one above.
    for (let n = size; n >= 0; n--) {
      one.clearRect(frame.x * wide, 0, layer.width, layer.height)
      if (n) paintRing(one, parts, n, crown.height)
      else one.drawImage(crown, 0, 0, wide, crown.height)
      paintOver(ctx, layer, SHADE * crown.height, n < size ? 1 : 0)
    }
  }
  return { picture, ...frame }
}

/** The needles in front of the star's foot: how far to the side and how far up from it, shares of the star. */
const NEEDLES = [
  [-0.14, 0.0],
  [-0.115, 0.07],
  [-0.085, 0.01],
  [-0.06, 0.1],
  [-0.03, 0.02],
  [-0.005, 0.075],
  [0.025, 0.01],
  [0.055, 0.11],
  [0.08, 0.015],
  [0.11, 0.075],
  [0.14, 0.0],
] as const

/** The star is pushed onto the tip: a few needles of it stand before the foot. Over a star that is painted there. */
export function paintTip(ctx: CanvasRenderingContext2D, crown: CanvasImageSource, size: number, high: number): void {
  const star = starOf(size) * high
  const [x, y] = [(TREE_ASPECT * high) / 2, star * STAR_OVER]
  ctx.save()
  ctx.beginPath()
  ctx.moveTo(x - star * 0.14, y + star * 0.1)
  for (const [dx, up] of NEEDLES) ctx.lineTo(x + dx * star, y - up * star)
  ctx.lineTo(x + star * 0.14, y + star * 0.1)
  ctx.clip()
  ctx.drawImage(crown, 0, 0, TREE_ASPECT * high, high)
  ctx.restore()
}

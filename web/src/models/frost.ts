// The frost under the cards (#1053, #1067): crystals of fractal noise, kept to the corners and
// edges of a card by its state, so the middle stays clean under the text.
//
// A filter and four to eight masks on every card were most of what the browser painted and
// rastered when cards moved or scrolled into view. So the frost of a state is drawn once, as a few
// small pictures with the fade already in them (frostPictures, turned into bitmaps by
// components/SnowCanvas.tsx), and a card of any height lays them along its edges as plain
// backgrounds (styles/snow.css): drawing its frost is copying pixels, one for one. That is why the
// pictures are drawn for the screen's density, and those that span the card for its width: a
// picture stretched or shrunk loses the crispness of its crystals.

/** Which frost: the three states that have one, and the one-line sleeping card. */
export type FrostKind = 'me' | 'ext' | 'idle' | 'idle-compact'
export type FrostTheme = 'light' | 'dark'

export const FROST_KINDS: readonly FrostKind[] = ['me', 'ext', 'idle', 'idle-compact']

/** Where a fade stands, and how much frost is left there (1 is all of it). */
type Stop = readonly [at: number, frost: number]

export interface FrostShape {
  /** A card whose crystals are as large as they are drawn, in px: the pictures are cut from it. */
  w: number
  h: number
  /** Its corner: how far in from a side, and from the top or the bottom. */
  cornerW: number
  cornerH: number
  /** A band along each side: px in from the edge. */
  sides?: readonly Stop[]
  /** A band along the top and the bottom. */
  ends?: readonly Stop[]
  /** A fan in each corner, as wide and as high as the corner: the share of the way out. */
  fan?: readonly Stop[]
  /** A faint light just inside the edge. */
  glow?: boolean
  /**
   * The frost is stretched over the card's width, crystals and all: `w`, `cornerW` and `sides`
   * are those of a card 320 px wide and take the same share of any other. What runs down the card
   * (`cornerH`, `ends`, the light) keeps its px, so a wide card is not frozen to its middle.
   * Without it nothing is stretched, and all four pictures repeat along their edge.
   */
  wide?: boolean
}

/**
 * The frost of each state. The idle ones were given in shares of the card: 26% of its width and
 * 34% of its height for the corner of an idle card, a quarter of the way in for its bands. The
 * shares of the width are kept; those of the height are the px they came to on a card of the
 * usual height, about 70 px (30 for the one-line card).
 */
export const FROST_SHAPES: Record<FrostKind, FrostShape> = {
  // Needs the user: feathers tucked into the corners.
  me: {
    w: 92,
    h: 52,
    cornerW: 46,
    cornerH: 26,
    fan: [
      [0, 1],
      [0.45, 0.45],
      [1, 0],
    ],
  },
  // Waiting on someone else: light rime along the edges.
  ext: {
    w: 320,
    h: 150,
    cornerW: 12,
    cornerH: 11,
    sides: [
      [0, 1],
      [5, 0.42],
      [12, 0],
    ],
    ends: [
      [0, 1],
      [4, 0.42],
      [11, 0],
    ],
  },
  // Idle: crystals at the edges and corners, gone a quarter of the way in.
  idle: {
    w: 320,
    h: 176,
    cornerW: 83.2,
    cornerH: 24,
    sides: [
      [0, 1],
      [32, 0.45],
      [80, 0],
    ],
    ends: [
      [0, 1],
      [7.2, 0.45],
      [18, 0],
    ],
    fan: [
      [0, 1],
      [0.46, 0.52],
      [1, 0],
    ],
    glow: true,
    wide: true,
  },
  // A one-line sleeping card: thinner, so its text stays sharp.
  'idle-compact': {
    w: 320,
    h: 150,
    cornerW: 57.6,
    cornerH: 11,
    sides: [
      [0, 1],
      [22.4, 0.42],
      [57.6, 0],
    ],
    ends: [
      [0, 1],
      [2.5, 0.4],
      [6.8, 0],
    ],
    fan: [
      [0, 1],
      [0.46, 0.46],
      [1, 0],
    ],
    glow: true,
    wide: true,
  },
}

/** A picture of a state's frost: where it is cut from the shape's card. */
interface Piece {
  x: number
  y: number
  w: number
  h: number
  /** The left and right pieces repeat down a card and hold the side bands; the others hold the rest. */
  side: boolean
}

/**
 * The pictures of a shape, in the order the stylesheet lays them. A shape with bands has four:
 * top and bottom, then left and right, which a card repeats down its sides. A shape with fans
 * only has its four corners: top left, top right, bottom left, bottom right.
 */
function pieces({ w, h, cornerW, cornerH, sides, ends }: FrostShape): Piece[] {
  if (!sides && !ends) {
    return [
      { x: 0, y: 0, w: cornerW, h: cornerH, side: false },
      { x: w - cornerW, y: 0, w: cornerW, h: cornerH, side: false },
      { x: 0, y: h - cornerH, w: cornerW, h: cornerH, side: false },
      { x: w - cornerW, y: h - cornerH, w: cornerW, h: cornerH, side: false },
    ]
  }
  return [
    { x: 0, y: 0, w, h: cornerH, side: false },
    { x: 0, y: h - cornerH, w, h: cornerH, side: false },
    { x: 0, y: cornerH, w: cornerW, h: h - 2 * cornerH, side: true },
    { x: w - cornerW, y: cornerH, w: cornerW, h: h - 2 * cornerH, side: true },
  ]
}

/**
 * A state's shape as it is drawn for a card `cardWidth` px wide, and how much of the drawing a px
 * of that card is. A frost stretched over the card is drawn as for 320 px and laid out wider or
 * narrower, so what must keep its px on the card is that much smaller or larger in the drawing.
 */
function fitted(kind: FrostKind, cardWidth: number): { shape: FrostShape; unit: number } {
  const shape = FROST_SHAPES[kind]
  if (!shape.wide || !(cardWidth > 0)) return { shape, unit: 1 }
  const unit = shape.w / cardWidth
  const cornerH = shape.cornerH * unit
  return {
    unit,
    shape: {
      ...shape,
      cornerH,
      h: shape.h - 2 * shape.cornerH + 2 * cornerH,
      ...(shape.ends ? { ends: shape.ends.map(([at, frost]) => [at * unit, frost] as const) } : {}),
    },
  }
}

interface Crystals {
  frequency: number
  octaves: number
  seed: number
  /** The noise becomes crystals where it is dense enough: its alpha times slope, plus intercept. */
  slope: number
  intercept: number
  color: string
  opacity: number
}

/** Two layers a theme, the coarse crystals under the fine ones, and the light inside the edge. */
const THEMES: Record<FrostTheme, { crystals: readonly Crystals[]; glow: string; glowOpacity: number }> = {
  light: {
    crystals: [
      { frequency: 0.14, octaves: 4, seed: 11, slope: 2.4, intercept: -0.92, color: '#5a88c4', opacity: 0.44 },
      { frequency: 0.34, octaves: 3, seed: 3, slope: 2.5, intercept: -1.02, color: '#4f7eb8', opacity: 0.36 },
    ],
    glow: '#a4c8f0',
    glowOpacity: 0.16,
  },
  dark: {
    crystals: [
      { frequency: 0.14, octaves: 4, seed: 11, slope: 2.6, intercept: -0.98, color: '#e8f2ff', opacity: 0.18 },
      { frequency: 0.34, octaves: 3, seed: 3, slope: 2.7, intercept: -1.08, color: '#ffffff', opacity: 0.16 },
    ],
    glow: '#d2e8ff',
    glowOpacity: 0.055,
  },
}

/** The light inside the edge: what a shadow blurred over 10 px leaves at each px in from it. */
const GLOW: readonly Stop[] = [
  [0, 0.5],
  [2.5, 0.31],
  [5, 0.16],
  [7.5, 0.067],
  [10, 0.023],
  [15, 0],
]

const num = (n: number): string => String(Math.round(n * 1000) / 1000)

function gradient(id: string, fade: readonly Stop[], color: string, across: boolean, strength = 1): string {
  const reach = fade[fade.length - 1]?.[0] ?? 1
  const stops = fade
    .map(([at, a]) => `<stop offset="${num(at / reach)}" stop-color="${color}" stop-opacity="${num(a * strength)}"/>`)
    .join('')
  const to = across ? 'x2="1" y2="0"' : 'x2="0" y2="1"'
  return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" ${to}>${stops}</linearGradient>`
}

/** A band on two opposite edges of the card: a unit square with the fade in it, put in its place twice. */
function bands(fill: string, fade: readonly Stop[], w: number, h: number, across: boolean): string {
  const reach = num(fade[fade.length - 1]?.[0] ?? 1)
  const band = `<rect width="1" height="1" fill="url(#${fill})"`
  return across
    ? `${band} transform="scale(${reach} ${num(h)})"/>${band} transform="translate(${w} 0) scale(-${reach} ${num(h)})"/>`
    : `${band} transform="scale(${w} ${reach})"/>${band} transform="translate(0 ${num(h)}) scale(${w} -${reach})"/>`
}

export interface FrostPicture {
  /** Its pixels. */
  width: number
  height: number
  /** An SVG document that draws it. */
  svg: string
}

/**
 * One picture of a shape's frost: the crystals of the theme, cut by the shape's bands and fans.
 * Where two of those meet, the frost of both stays, as much as two layers of it would leave. The
 * side bands are in the left and right pictures only. Where the top and the bottom span the card,
 * they leave out what the sides already hold, so a corner is no denser than it was; where they
 * repeat along it, the two lie over each other in the corner, a few px that the card's rounding
 * mostly cuts.
 */
function picture(shape: FrostShape, theme: FrostTheme, piece: Piece, scale: number, unit: number): FrostPicture {
  const { w, h, cornerW, cornerH, sides, ends, fan, glow, wide } = shape
  const look = THEMES[theme]
  const width = Math.max(1, Math.round(piece.w * scale))
  const height = Math.max(1, Math.round(piece.h * scale))
  const box = `x="${num(piece.x)}" y="${num(piece.y)}" width="${num(piece.w)}" height="${num(piece.h)}"`
  const defs: string[] = []
  const keep: string[] = []
  let open = ''
  let light = ''
  if (piece.side) {
    if (sides) {
      defs.push(gradient('sides', sides, '#fff', true))
      keep.push(bands('sides', sides, w, h, true))
    }
  } else {
    if (ends) {
      defs.push(gradient('ends', ends, '#fff', false))
      keep.push(bands('ends', ends, w, h, false))
    }
    if (fan) {
      const stops = fan.map(([at, a]) => `<stop offset="${at}" stop-color="#fff" stop-opacity="${a}"/>`).join('')
      defs.push(`<radialGradient id="fan" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="1">${stops}</radialGradient>`)
      for (const at of [`0 0`, `${w} 0`, `0 ${num(h)}`, `${w} ${num(h)}`]) {
        keep.push(`<circle r="1" fill="url(#fan)" transform="translate(${at}) scale(${cornerW} ${num(cornerH)})"/>`)
      }
    }
    if (sides && wide) {
      defs.push(gradient('notSides', sides, '#000', true))
      open = `<mask id="open" maskUnits="userSpaceOnUse" ${box}><rect ${box} fill="#fff"/>${bands('notSides', sides, w, h, true)}</mask>`
    }
  }
  if (glow) {
    const fade = GLOW.map(([at, a]) => [at * unit, a] as const)
    defs.push(gradient('glow', fade, look.glow, piece.side, look.glowOpacity))
    light = bands('glow', fade, w, h, piece.side)
  }
  const layers = look.crystals.map((c, i) => {
    defs.push(
      `<filter id="crystals${i}" x="0" y="0" width="100%" height="100%">` +
        `<feTurbulence type="fractalNoise" baseFrequency="${c.frequency}" numOctaves="${c.octaves}" seed="${c.seed}" result="n"/>` +
        `<feComponentTransfer in="n" result="c"><feFuncA type="linear" slope="${c.slope}" intercept="${c.intercept}"/></feComponentTransfer>` +
        `<feFlood flood-color="${c.color}" flood-opacity="${c.opacity}" result="col"/>` +
        '<feComposite in="col" in2="c" operator="in"/></filter>',
    )
    return `<rect ${box} filter="url(#crystals${i})"/>`
  })
  defs.push(`<mask id="keep" maskUnits="userSpaceOnUse" ${box}>${keep.join('')}</mask>`, open)
  const frost = `<g mask="url(#keep)">${layers.join('')}</g>`
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${num(piece.x)} ${num(piece.y)} ${num(piece.w)} ${num(piece.h)}" preserveAspectRatio="none">` +
    `<defs>${defs.join('')}</defs>${open ? `<g mask="url(#open)">${frost}</g>` : frost}${light}</svg>`
  return { width, height, svg }
}

/**
 * The pictures of a state's frost, in the order the stylesheet lays them (see `pieces`), drawn for
 * a screen of this density and, where the frost is stretched over the card, a card this many px
 * wide: each has the pixels the card gives it.
 */
export function frostPictures(kind: FrostKind, theme: FrostTheme, density = 1, cardWidth = 0): FrostPicture[] {
  const { shape, unit } = fitted(kind, cardWidth)
  return pieces(shape).map(piece => picture(shape, theme, piece, density / unit, unit))
}

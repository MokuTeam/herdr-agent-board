// An image's width and height, read from its own header (#1120): agy's budget counts an image by
// its pixels (core/session-log-agy.ts agyImageCost). PNG and JPEG, the two formats seen in Claude
// Code's logs. Pure: the bytes come from the caller.

export interface ImageSize {
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const IHDR = [0x49, 0x48, 0x44, 0x52]

const has = (b: Uint8Array, at: number, bytes: readonly number[]): boolean => bytes.every((x, k) => b[at + k] === x)
const u16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0)
const u32 = (b: Uint8Array, at: number): number => u16(b, at) * 0x10000 + u16(b, at + 2)
/**
 * The most a side may be: a JPEG's own most. A PNG may claim up to 2^32 - 1, which no image of a
 * conversation has; such a header is taken for one that cannot be read.
 */
const MAX_SIDE = 65_535

const sized = (width: number, height: number): ImageSize | null =>
  width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE ? { width, height } : null

/** A JPEG frame header's marker: SOF0 to SOF15, but DHT (C4), JPG (C8) and DAC (CC), which share the range. */
const isFrame = (m: number): boolean => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc

/**
 * The size in an image's header: a PNG's IHDR, the chunk its signature is followed by, or a JPEG's
 * frame header, found by walking the segments before it (APP, DQT, DHT and the like). Null for
 * another format, a header cut short, or one that names no size or a side over 65,535.
 */
export function imageSize(b: Uint8Array): ImageSize | null {
  if (has(b, 0, PNG_SIGNATURE)) return b.length >= 24 && has(b, 12, IHDR) ? sized(u32(b, 16), u32(b, 20)) : null
  if (!has(b, 0, [0xff, 0xd8])) return null
  let i = 2
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) return null
    const m = b[i + 1] ?? 0
    // A fill byte, or a marker that has no segment (TEM, RST0 to RST7, SOI).
    if (m === 0xff) i += 1
    else if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) i += 2
    // The end of the image or its scan data, with no frame header before it.
    else if (m === 0xd9 || m === 0xda) return null
    // FF, the marker, the segment's length (2), the sample precision (1), the height (2), the width (2).
    else if (isFrame(m)) return i + 9 <= b.length ? sized(u16(b, i + 7), u16(b, i + 5)) : null
    else i += 2 + u16(b, i + 2)
  }
  return null
}

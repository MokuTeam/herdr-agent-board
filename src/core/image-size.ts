// An image's width and height, read from its own header (#1120): agy's budget counts an image by
// its pixels (core/session-log-agy.ts agyImageCost). PNG, JPEG, GIF and WebP, the four formats
// Claude Code's logs can hold (IMAGE_TYPES in core/session-log-claude.ts); agy 1.5.25 counts each of
// them by the size its header names. Pure: the bytes come from the caller.

export interface ImageSize {
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const IHDR = [0x49, 0x48, 0x44, 0x52]
/** "GIF8", how "GIF87a" and "GIF89a" start. */
const GIF = [0x47, 0x49, 0x46, 0x38]
/** "RIFF", a length, "WEBP". */
const RIFF = [0x52, 0x49, 0x46, 0x46]
const WEBP = [0x57, 0x45, 0x42, 0x50]
/** The first chunk of a WebP: "VP8 " (lossy), "VP8L" (lossless) or "VP8X" (extended: alpha, animation, metadata). */
const VP8 = [0x56, 0x50, 0x38, 0x20]
const VP8L = [0x56, 0x50, 0x38, 0x4c]
const VP8X = [0x56, 0x50, 0x38, 0x58]
/** A VP8 key frame's start code, after its 3-byte frame tag. */
const VP8_START = [0x9d, 0x01, 0x2a]

const has = (b: Uint8Array, at: number, bytes: readonly number[]): boolean => bytes.every((x, k) => b[at + k] === x)
const u16 = (b: Uint8Array, at: number): number => ((b[at] ?? 0) << 8) | (b[at + 1] ?? 0)
const u32 = (b: Uint8Array, at: number): number => u16(b, at) * 0x10000 + u16(b, at + 2)
/** Little endian, as GIF and WebP write their numbers. */
const le16 = (b: Uint8Array, at: number): number => (b[at] ?? 0) | ((b[at + 1] ?? 0) << 8)
const le24 = (b: Uint8Array, at: number): number => le16(b, at) + (b[at + 2] ?? 0) * 0x10000
const le32 = (b: Uint8Array, at: number): number => le16(b, at) + le16(b, at + 2) * 0x10000
/**
 * The most a side may be: a JPEG's and a GIF's own most. A PNG may claim up to 2^32 - 1 and a
 * WebP's extended header up to 2^24, which no image of a conversation has; such a header is taken
 * for one that cannot be read.
 */
const MAX_SIDE = 65_535

const sized = (width: number, height: number): ImageSize | null =>
  width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE ? { width, height } : null

/** A JPEG frame header's marker: SOF0 to SOF15, but DHT (C4), JPG (C8) and DAC (CC), which share the range. */
const isFrame = (m: number): boolean => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc

/**
 * The size in an image's header: a PNG's IHDR, the chunk its signature is followed by; a JPEG's
 * frame header, found by walking the segments before it (APP, DQT, DHT and the like); a GIF's
 * logical screen, which an animated one's frames are drawn on; a WebP's first chunk: a lossy key
 * frame's header, a lossless image's header, or an extended file's canvas, which an animated one's
 * frames are drawn on. Null for another format, a header cut short, or one that names no size or a
 * side over 65,535.
 */
export function imageSize(b: Uint8Array): ImageSize | null {
  if (has(b, 0, PNG_SIGNATURE)) return b.length >= 24 && has(b, 12, IHDR) ? sized(u32(b, 16), u32(b, 20)) : null
  if (has(b, 0, GIF) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61)
    return b.length >= 10 ? sized(le16(b, 6), le16(b, 8)) : null
  if (has(b, 0, RIFF) && has(b, 8, WEBP)) return webpSize(b)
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

/** The type of an image whose header imageSize reads, by its first bytes; null for anything else. */
export function imageMime(b: Uint8Array): string | null {
  if (!imageSize(b)) return null
  return b[0] === PNG_SIGNATURE[0]
    ? 'image/png'
    : b[0] === GIF[0]
      ? 'image/gif'
      : b[0] === RIFF[0]
        ? 'image/webp'
        : 'image/jpeg'
}

/**
 * A WebP's size from its first chunk, whose data starts at 20. "VP8 ": a key frame's tag (3 bytes, its
 * lowest bit 0), the start code, then the width and the height in 14 bits each (the 2 above them
 * scale it). "VP8L": the signature 0x2F, then the width and the height less one in 14 bits each, an
 * alpha bit and a version of 0. "VP8X": a byte of flags and 3 reserved, then the canvas's width and
 * height less one in 24 bits each.
 */
function webpSize(b: Uint8Array): ImageSize | null {
  if (has(b, 12, VP8))
    return b.length >= 30 && ((b[20] ?? 1) & 1) === 0 && has(b, 23, VP8_START)
      ? sized(le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff)
      : null
  if (has(b, 12, VP8L)) {
    if (b.length < 25 || b[20] !== 0x2f) return null
    const bits = le32(b, 21)
    return bits >>> 29 === 0 ? sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1) : null
  }
  if (has(b, 12, VP8X)) return b.length >= 30 ? sized(le24(b, 24) + 1, le24(b, 27) + 1) : null
  return null
}

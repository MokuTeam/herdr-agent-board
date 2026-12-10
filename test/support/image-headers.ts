// Hand-made image files, just long enough for their header (core/image-size.ts): a PNG's signature
// and IHDR, a JPEG's segments up to its frame header and its end, a GIF's header and logical screen,
// a WebP's RIFF header and its first chunk. No picture data.

/** A PNG of `width` x `height`: its signature, then the IHDR chunk with its CRC left at zero. */
export function pngHeader(width: number, height: number): Uint8Array {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const v = new DataView(b.buffer)
  v.setUint32(16, width)
  v.setUint32(20, height)
  b.set([8, 6, 0, 0, 0], 24)
  return b
}

/** An APP0 (JFIF) segment, as a baseline JPEG starts. */
export const APP0 = [0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]
/** An APP1 (Exif) segment with no entries, as a camera's or a phone's JPEG starts. */
export const APP1 = [0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0]
/** A quantization table (DQT) of 64 ones. */
export const DQT = [0xff, 0xdb, 0, 67, 0, ...new Array(64).fill(1)]

/**
 * A JPEG of `width` x `height`: the segments `before` its frame header, the frame header (SOF0
 * for baseline, SOF2 for progressive), then the end of the image.
 */
export function jpegHeader(width: number, height: number, frame = 0xc0, before: number[][] = [APP0, DQT]): Uint8Array {
  const sof = [0xff, frame, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3]
  const components = [1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  return Uint8Array.from([0xff, 0xd8, ...before.flat(), ...sof, ...components, 0xff, 0xd9])
}

/**
 * A GIF of `width` x `height`: its header ("GIF89a", or "GIF87a" with `version` '87a'), the logical
 * screen (no colour table), then each frame's image descriptor of its own size and the trailer.
 */
export function gifHeader(width: number, height: number, frames: [number, number][] = [], version = '89a'): Uint8Array {
  const le = (n: number) => [n & 255, (n >> 8) & 255]
  const descriptors = frames.flatMap(([w, h]) => [0x2c, 0, 0, 0, 0, ...le(w), ...le(h), 0, 2, 2, 0x4c, 0x01, 0])
  return Uint8Array.from([...ascii(`GIF${version}`), ...le(width), ...le(height), 0, 0, 0, ...descriptors, 0x3b])
}

const ascii = (s: string): number[] => [...new TextEncoder().encode(s)]
const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24]

/** A RIFF chunk: its four characters, its length and its data. */
const chunkOf = (fourcc: string, data: number[]): number[] => [...ascii(fourcc), ...le32(data.length), ...data]

/** A WebP: "RIFF", the length of what follows, "WEBP", then its first chunk `fourcc` with `data`, then `rest`. */
function webp(fourcc: string, data: number[], rest: number[] = []): Uint8Array {
  const chunks = [...chunkOf(fourcc, data), ...rest]
  return Uint8Array.from([...ascii('RIFF'), ...le32(4 + chunks.length), ...ascii('WEBP'), ...chunks])
}

/**
 * A lossy WebP ("VP8 ") of `width` x `height`: a key frame's tag, the start code, the width and the
 * height in 14 bits each with `scale` in the 2 bits above them, and a few bytes of frame.
 */
export function webpLossy(width: number, height: number, scale = 0): Uint8Array {
  const side = (n: number) => [n & 255, ((n >> 8) & 0x3f) | (scale << 6)]
  return webp('VP8 ', [0x90, 0x2a, 0x00, 0x9d, 0x01, 0x2a, ...side(width), ...side(height), 0, 0, 0, 0])
}

/** A lossless WebP ("VP8L") of `width` x `height`: the signature 0x2F, the sides less one in 14 bits each, the alpha bit, version 0. */
export function webpLossless(width: number, height: number, alpha = false): Uint8Array {
  const bits = ((width - 1) | ((height - 1) << 14) | (alpha ? 1 << 28 : 0)) >>> 0
  return webp('VP8L', [0x2f, ...le32(bits), 0, 0, 0])
}

/** WebP's VP8X flags: alpha and animation. */
export const VP8X_ALPHA = 0x10
export const VP8X_ANIMATION = 0x02

/**
 * An extended WebP ("VP8X") whose canvas is `width` x `height`: a byte of flags, 3 reserved, then the
 * sides less one in 24 bits each; with `frames`, an ANIM chunk and an ANMF chunk of each frame's size
 * (its place, its sides less one, its duration and flags, and no picture data).
 */
export function webpExtended(
  width: number,
  height: number,
  flags = VP8X_ALPHA,
  frames: [number, number][] = [],
): Uint8Array {
  const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255]
  const anim = frames.length ? chunkOf('ANIM', [0, 0, 0, 0, 0, 0]) : []
  const anmf = frames.flatMap(([w, h]) =>
    chunkOf('ANMF', [0, 0, 0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1), 100, 0, 0, 0]),
  )
  return webp('VP8X', [flags, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)], [...anim, ...anmf])
}

/** A BMP of `width` x `height`, its file header and the start of its info header: a format core/image-size.ts does not read. */
export function bmpHeader(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    ...ascii('BM'),
    ...le32(54),
    0,
    0,
    0,
    0,
    ...le32(54),
    ...le32(40),
    ...le32(width),
    ...le32(height),
  ])
}

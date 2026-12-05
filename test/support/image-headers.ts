// Hand-made image files, just long enough for their header (core/image-size.ts): a PNG's signature
// and IHDR, a JPEG's segments up to its frame header and its end. No picture data.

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

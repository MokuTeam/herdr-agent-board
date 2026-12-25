// An image's size from its own header (#1120, core/image-size.ts): a PNG's IHDR, a JPEG's frame
// header after the segments before it, a GIF's logical screen, a WebP's first chunk, null for
// anything else. Every file here is hand-made.
import { describe, expect, test } from 'bun:test'
import { imageMime, imageSize } from '../../src/core/image-size.ts'
import {
  APP0,
  APP1,
  bmpHeader,
  DQT,
  gifHeader,
  jpegHeader,
  pngHeader,
  VP8X_ALPHA,
  VP8X_ANIMATION,
  webpExtended,
  webpLossless,
  webpLossy,
} from '../support/image-headers.ts'

/** The frames of an animated 2000 x 1000 image, the first smaller than the canvas they are drawn on. */
const FRAMES: [number, number][] = [
  [300, 200],
  [2000, 1000],
]

test('the type of an image by its own bytes; none for another format or a header that does not read (#1475)', () => {
  expect(
    [pngHeader(2, 2), jpegHeader(2, 2), gifHeader(2, 2), webpLossy(2, 2), webpLossless(2, 2)].map(b => imageMime(b)),
  ).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/webp'])
  const text = new TextEncoder().encode('ssh-ed25519 AAAA')
  for (const b of [bmpHeader(2, 2), pngHeader(2, 2).subarray(0, 20), text, new Uint8Array()])
    expect(imageMime(b)).toBeNull()
})

describe('the size in an image header', () => {
  test("a PNG's IHDR", () => {
    expect(imageSize(pngHeader(1920, 1080))).toEqual({ width: 1920, height: 1080 })
    expect(imageSize(pngHeader(1, 65_535))).toEqual({ width: 1, height: 65_535 })
  })

  test('a side over 65,535 reads as no size: a PNG may claim up to 2^32 - 1', () => {
    expect(imageSize(pngHeader(65_536, 1))).toBeNull()
    expect(imageSize(pngHeader(1, 70_000))).toBeNull()
    expect(imageSize(pngHeader(2 ** 32 - 1, 2 ** 32 - 1))).toBeNull()
  })

  test("a JPEG's frame header, baseline and progressive, after an APP segment and the tables", () => {
    expect(imageSize(jpegHeader(2000, 1000))).toEqual({ width: 2000, height: 1000 })
    expect(imageSize(jpegHeader(640, 480, 0xc2, [APP1, APP0, DQT]))).toEqual({ width: 640, height: 480 })
    // Fill bytes before a marker are passed over.
    expect(imageSize(jpegHeader(300, 200, 0xc0, [[0xff, 0xff], APP0]))).toEqual({ width: 300, height: 200 })
    // A huffman table (C4) sits in the frame headers' range and is not one.
    const dht = [0xff, 0xc4, 0, 3, 0]
    expect(imageSize(jpegHeader(50, 40, 0xc2, [APP0, dht]))).toEqual({ width: 50, height: 40 })
  })

  test('a file cut short, another format, or a header that names no size: none', () => {
    const png = pngHeader(800, 600)
    expect(imageSize(png.subarray(0, 23))).toBeNull()
    expect(imageSize(png.subarray(0, 8))).toBeNull()
    const jpeg = jpegHeader(800, 600)
    const frameAt = 2 + APP0.length + DQT.length
    expect(imageSize(jpeg.subarray(0, frameAt + 8))).toBeNull()
    expect(imageSize(jpeg.subarray(0, frameAt + 9))).toEqual({ width: 800, height: 600 })
    expect(imageSize(jpeg.subarray(0, 10))).toBeNull()
    // Scan data before any frame header, a zero height, a BMP, nothing.
    expect(imageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]))).toBeNull()
    expect(imageSize(jpegHeader(800, 0))).toBeNull()
    expect(imageSize(bmpHeader(800, 600))).toBeNull()
    expect(imageSize(new Uint8Array())).toBeNull()
  })

  test("a GIF's logical screen, 89a and 87a; an animated one's screen, not its frames", () => {
    expect(imageSize(gifHeader(800, 600))).toEqual({ width: 800, height: 600 })
    expect(imageSize(gifHeader(1, 65_535, [], '87a'))).toEqual({ width: 1, height: 65_535 })
    expect(imageSize(gifHeader(2000, 1000, FRAMES))).toEqual({ width: 2000, height: 1000 })
  })

  test("a WebP's first chunk: lossy, lossless, extended with alpha, animated on its canvas", () => {
    expect(imageSize(webpLossy(2000, 1000))).toEqual({ width: 2000, height: 1000 })
    // The 2 bits above each side scale it; they are not part of the side.
    expect(imageSize(webpLossy(16_383, 300, 3))).toEqual({ width: 16_383, height: 300 })
    expect(imageSize(webpLossless(2000, 2000))).toEqual({ width: 2000, height: 2000 })
    expect(imageSize(webpLossless(16_384, 1, true))).toEqual({ width: 16_384, height: 1 })
    expect(imageSize(webpExtended(300, 200))).toEqual({ width: 300, height: 200 })
    expect(imageSize(webpExtended(2000, 1000, VP8X_ALPHA | VP8X_ANIMATION, FRAMES))).toEqual({
      width: 2000,
      height: 1000,
    })
    expect(imageSize(webpExtended(1, 65_535))).toEqual({ width: 1, height: 65_535 })
  })

  test('a GIF or a WebP cut short, broken, or naming no size or a side over 65,535: none', () => {
    const gif = gifHeader(800, 600)
    expect(imageSize(gif.subarray(0, 9))).toBeNull()
    expect(imageSize(gif.subarray(0, 10))).toEqual({ width: 800, height: 600 })
    expect(imageSize(gifHeader(0, 600))).toBeNull()
    expect(imageSize(gifHeader(800, 600, [], '88a'))).toBeNull()
    // Each WebP read up to the last byte of its height, and one byte short of it.
    for (const [webp, end] of [
      [webpLossy(800, 600), 30],
      [webpLossless(800, 600), 25],
      [webpExtended(800, 600), 30],
    ] as const) {
      expect(imageSize(webp.subarray(0, end))).toEqual({ width: 800, height: 600 })
      expect(imageSize(webp.subarray(0, end - 1))).toBeNull()
      expect(imageSize(webp.subarray(0, 16))).toBeNull()
    }
    // A lossy frame that is not a key frame, or has no start code; a zero side.
    const inter = webpLossy(800, 600)
    inter[20] = (inter[20] ?? 0) | 1
    const noStart = webpLossy(800, 600)
    noStart[23] = 0
    expect([inter, noStart, webpLossy(0, 600), webpLossy(800, 0)].map(imageSize)).toEqual([null, null, null, null])
    // A lossless header of another signature or version.
    const signature = webpLossless(800, 600)
    signature[20] = 0x2e
    const version = webpLossless(800, 600)
    version[24] = (version[24] ?? 0) | 0x20
    const version7 = webpLossless(800, 600)
    version7[24] = (version7[24] ?? 0) | 0xe0
    expect([signature, version, version7].map(imageSize)).toEqual([null, null, null])
    // A canvas past 65,535 a side, which an extended header may claim up to 2^24.
    expect(imageSize(webpExtended(65_536, 1))).toBeNull()
    expect(imageSize(webpExtended(2 ** 24, 2 ** 24))).toBeNull()
    // A RIFF file that is no WebP, and a WebP whose first chunk names no size.
    const wave = webpLossy(800, 600)
    wave.set(new TextEncoder().encode('WAVE'), 8)
    const alph = webpLossy(800, 600)
    alph.set(new TextEncoder().encode('ALPH'), 12)
    expect([wave, alph].map(imageSize)).toEqual([null, null])
  })
})

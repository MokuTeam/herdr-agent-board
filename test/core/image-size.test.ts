// An image's size from its own header (#1120, core/image-size.ts): a PNG's IHDR, a JPEG's frame
// header after the segments before it, null for anything else. Every file here is hand-made.
import { describe, expect, test } from 'bun:test'
import { imageSize } from '../../src/core/image-size.ts'
import { APP0, APP1, DQT, jpegHeader, pngHeader } from '../support/image-headers.ts'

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
    // Scan data before any frame header, a zero height, a GIF, nothing.
    expect(imageSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xd9]))).toBeNull()
    expect(imageSize(jpegHeader(800, 0))).toBeNull()
    expect(imageSize(new TextEncoder().encode('GIF89a\x20\x03\x58\x02'))).toBeNull()
    expect(imageSize(new Uint8Array())).toBeNull()
  })
})

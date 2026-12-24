// The images an agy conversation keeps in files, read for a move (#1475, adapters/agy-images.ts): only a
// plain image file inside agy's own brain folder, whatever path a step names. Every file here is made
// in a temp folder, no real conversation or image is read.

import { describe, expect, onTestFinished, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AGY_IMAGE_LIMITS, agyImageReader } from '../../src/adapters/agy-images.ts'
import { bmpHeader, gifHeader, jpegHeader, pngHeader, webpLossy } from '../support/image-headers.ts'

const CONV = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const OTHER = '4c3b2a19-0000-4000-8000-0000000000aa'
const PNG = pngHeader(640, 480)

/** A temp agy home, and what puts a file under it and gives its path. */
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'agy images 50% '))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'agy')
  mkdirSync(join(root, 'brain', CONV), { recursive: true })
  const put = (rel: string, bytes: Uint8Array | string): string => {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
    return path
  }
  return { dir, root, put }
}
const at = (uri: string, size: number | null = null) => ({ uri, name: 'x', size })

describe('an image agy keeps in a file', () => {
  test('is read by its path or its file URL, from any conversation of agy; its type is what its bytes say', () => {
    const { root, put } = home()
    const read = agyImageReader(root)
    const own = put(`brain/${CONV}/.tempmediaStorage/media_1.png`, PNG)
    expect(read(at(own, PNG.length))).toEqual({ mime: 'image/png', bytes: PNG })
    // A helper's and a fork's images are in the folder of the conversation they came from.
    const jpeg = jpegHeader(2000, 1000)
    const url = pathToFileURL(put(`brain/${OTHER}/Схема 50% #1.png`, jpeg)).href
    expect(url).toContain('%20')
    expect(read(at(url))).toEqual({ mime: 'image/jpeg', bytes: jpeg })
    for (const [bytes, mime] of [
      [gifHeader(10, 10), 'image/gif'],
      [webpLossy(10, 10), 'image/webp'],
    ] as const)
      expect(read(at(put(`brain/${CONV}/any`, bytes)))).toEqual({ mime, bytes })
  })

  test('the agy home reached through a symlink is the same home', () => {
    const { dir, root, put } = home()
    const file = put(`brain/${CONV}/a.png`, PNG)
    const link = join(dir, 'linked')
    symlinkSync(root, link, 'junction')
    const through = join(link, relative(root, file))
    expect(agyImageReader(link)(at(through))).toEqual({ mime: 'image/png', bytes: PNG })
  })

  test('gone, of another size than the step says, or no image', () => {
    const { root, put } = home()
    const read = agyImageReader(root)
    const file = put(`brain/${CONV}/a.png`, PNG)
    expect(read(at(join(root, 'brain', CONV, 'none.png')))).toBe('gone')
    expect(read(at(join(root, 'brain', OTHER, 'none', 'a.png')))).toBe('gone')
    expect(read(at(join(file, 'a.png')))).toBe('gone')
    expect(read(at(file, PNG.length + 1))).toBe('size')
    expect(read(at(file, 0))).toBe('size')
    for (const bytes of ['token = abc', '', bmpHeader(10, 10), PNG.subarray(0, 20)])
      expect(read(at(put(`brain/${CONV}/b.png`, bytes)))).toBe('notImage')
  })

  test('over the limit for one, and over what is left for all together; one that did not count leaves the rest', () => {
    const { root, put } = home()
    const large = put(`brain/${CONV}/large.png`, PNG)
    truncateSync(large, AGY_IMAGE_LIMITS.one + 1)
    expect(agyImageReader(root)(at(large))).toBe('large')
    truncateSync(large, AGY_IMAGE_LIMITS.one)
    expect(agyImageReader(root)(at(large))).toMatchObject({ mime: 'image/png' })

    const file = put(`brain/${CONV}/a.png`, PNG)
    const text = put(`brain/${CONV}/a.txt`, 'x'.repeat(PNG.length))
    const read = agyImageReader(root, { one: 1000, all: PNG.length * 2 })
    expect([file, text, file, file].map(f => read(at(f)))).toEqual([
      { mime: 'image/png', bytes: PNG },
      'notImage',
      { mime: 'image/png', bytes: PNG },
      'total',
    ])
  })
})

describe("a path a stored conversation names is data: nothing but a plain file in agy's brain folder is opened", () => {
  test("an image elsewhere, by any spelling: the user's, agy's own beside brain, a folder that only starts like it", () => {
    const { dir, root, put } = home()
    const read = agyImageReader(root)
    writeFileSync(join(dir, 'photo.png'), PNG)
    const beside = put('brain-2/a.png', PNG)
    for (const uri of [
      join(dir, 'photo.png'),
      pathToFileURL(join(dir, 'photo.png')).href,
      put('a.png', PNG),
      beside,
      `${root}/brain/${CONV}/../../../photo.png`,
      `${pathToFileURL(root).href}/brain/${CONV}/%2e%2e/%2e%2e/%2e%2e/photo.png`,
      `brain/${CONV}/a.png`,
      join(root, 'brain'),
      // Another computer's file: on Windows opening one would sign in there.
      'file://server/share/a.png',
      '\\\\server\\share\\a.png',
      '//server/share/a.png',
      'https://example.com/a.png',
      'data:image/png;base64,AAAA',
      'file:///%zz',
      `${root}/brain/../\0`,
    ])
      expect(read(at(uri)), uri).toBe('place')
  })

  test('a symlink in the brain folder, of a file or of a folder: not followed out', () => {
    const { dir, root } = home()
    const read = agyImageReader(root)
    mkdirSync(join(dir, 'private'))
    writeFileSync(join(dir, 'private', 'photo.png'), PNG)
    symlinkSync(join(dir, 'private'), join(root, 'brain', CONV, 'folder'), 'junction')
    expect(read(at(join(root, 'brain', CONV, 'folder', 'photo.png')))).toBe('place')
    if (process.platform === 'win32') return // a link to a file takes rights there
    symlinkSync(join(dir, 'private', 'photo.png'), join(root, 'brain', CONV, 'a.png'))
    expect(read(at(join(root, 'brain', CONV, 'a.png')))).toBe('place')
  })

  test('a folder, a FIFO and a path no file can have: refused, never waited on', () => {
    const { root } = home()
    const read = agyImageReader(root)
    expect(read(at(join(root, 'brain', CONV)))).toBe('place')
    expect(read(at(`${join(root, 'brain', CONV, 'a')}\0.png`))).toBe('unread')
    if (process.platform === 'win32') return
    const fifo = join(root, 'brain', CONV, 'pipe.png')
    expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
    expect(read(at(fifo))).toBe('place')
  })
})

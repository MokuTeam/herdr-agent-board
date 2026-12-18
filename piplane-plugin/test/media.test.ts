import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiskMediaStore, detectMedia, mediaKindForName } from '../src/media.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop() as string
    await rm(d, { recursive: true, force: true })
  }
})

const GIF_BYTES = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
])

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
])

const MP4_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00])
const OGG_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x00, 0x00])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])

describe('media detection and bounded disk cache', () => {
  test('detectMedia classifies supported images, GIFs, video and audio and rejects others or mismatched magic bytes', () => {
    expect(detectMedia('wave.gif', GIF_BYTES)).toEqual({ kind: 'image', mimeType: 'image/gif' })
    expect(detectMedia('shot.png', PNG_BYTES)).toEqual({ kind: 'image', mimeType: 'image/png' })
    expect(detectMedia('clip.mp4', MP4_BYTES)).toEqual({ kind: 'video', mimeType: 'video/mp4' })
    expect(detectMedia('voice.ogg', OGG_BYTES)).toEqual({ kind: 'audio', mimeType: 'audio/ogg' })
    expect(detectMedia('doc.pdf', PDF_BYTES)).toBeNull()
    expect(detectMedia('archive.zip', ZIP_BYTES)).toBeNull()
    // Disguised bytes must not be served as image/gif.
    expect(detectMedia('fake.gif', ZIP_BYTES)).toBeNull()
    expect(detectMedia('fake.png', PDF_BYTES)).toBeNull()

    expect(mediaKindForName('hello.gif')).toEqual({ kind: 'image', mimeType: 'image/gif' })
    expect(mediaKindForName('report.pdf', 'application/pdf')).toBeNull()
  })

  test('createDiskMediaStore caches content-addressed media, rejects traversal ids, and evicts oldest files over budget', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mb-media-'))
    dirs.push(dir)
    let t = 1000
    const store = createDiskMediaStore(dir, { maxBytes: 80, maxFiles: 2, now: () => ++t })

    const one = await store.put(GIF_BYTES, 'one.gif')
    expect(one).not.toBeNull()
    const got1 = await store.get(one?.id as string)
    expect(got1?.mimeType).toBe('image/gif')
    expect(new Uint8Array(await readFile(got1?.path as string))).toEqual(GIF_BYTES)

    // Path traversal or unknown ids are rejected.
    expect(await store.get('../state.json')).toBeUndefined()
    expect(await store.get('missing-id')).toBeUndefined()

    // Non-media files are not cached.
    expect(await store.put(PDF_BYTES, 'spec.pdf')).toBeNull()

    // Putting a second and third distinct file exceeds maxFiles/maxBytes and evicts the oldest.
    const two = await store.put(PNG_BYTES, 'two.png')
    expect(two).not.toBeNull()
    const png2 = new Uint8Array([...PNG_BYTES, 0x01, 0x02, 0x03, 0x04, 0x05])
    // Drop an orphan file too to verify cleanup removes untracked files.
    await writeFile(join(dir, 'orphan-file'), 'junk')
    const three = await store.put(png2, 'three.png')
    expect(three).not.toBeNull()

    expect(await store.get(one?.id as string)).toBeUndefined()
    expect(await store.get(three?.id as string)).toBeDefined()
    const entries = await readdir(dir)
    expect(entries).not.toContain('orphan-file')
    expect(entries).not.toContain(one?.id as string)

    // Index persists across a fresh store instance.
    const reopened = createDiskMediaStore(dir, { maxBytes: 80, maxFiles: 2 })
    const got3 = await reopened.get(three?.id as string)
    expect(got3?.mimeType).toBe('image/png')
    expect(new Uint8Array(await readFile(got3?.path as string))).toEqual(png2)
  })
})

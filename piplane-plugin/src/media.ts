// Bounded local media cache and media-type classifier for MokuBoard Team chat rows.
// Stores validated displayable media (images, GIFs, video, audio allowed by piplane's
// PLUGIN_MEDIA_TYPES) under <dataDir>/media/<sha256> and evicts the oldest entries once the
// configured byte or file count cap is exceeded.

import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { sha256 } from '../../src/core/team-file.ts'

export type MediaKind = 'image' | 'video' | 'audio'

export interface MediaInfo {
  kind: MediaKind
  mimeType: string
}

export interface StoredMedia extends MediaInfo {
  id: string
}

export interface MediaStore {
  put(bytes: Uint8Array, name: string): Promise<StoredMedia | null>
  get(id: string): Promise<{ path: string; mimeType: string } | undefined>
}

export const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024
export const DEFAULT_MAX_CACHE_BYTES = 200 * 1024 * 1024
export const DEFAULT_MAX_CACHE_FILES = 500

const MEDIA_ID = /^[A-Za-z0-9_-]{1,128}$/

/** Exact subset of piplane's PLUGIN_MEDIA_TYPES that MokuBoard renders inline in PanelChat. */
const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
])

const EXT_INFO: Record<string, MediaInfo> = {
  '.jpg': { kind: 'image', mimeType: 'image/jpeg' },
  '.jpeg': { kind: 'image', mimeType: 'image/jpeg' },
  '.png': { kind: 'image', mimeType: 'image/png' },
  '.webp': { kind: 'image', mimeType: 'image/webp' },
  '.gif': { kind: 'image', mimeType: 'image/gif' },
  '.mp4': { kind: 'video', mimeType: 'video/mp4' },
  '.webm': { kind: 'video', mimeType: 'video/webm' },
  '.ogg': { kind: 'audio', mimeType: 'audio/ogg' },
  '.mp3': { kind: 'audio', mimeType: 'audio/mpeg' },
  '.m4a': { kind: 'audio', mimeType: 'audio/mp4' },
}

const MIME_TO_KIND: Record<string, MediaKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
  'image/gif': 'image',
  'video/mp4': 'video',
  'video/webm': 'video',
  'audio/ogg': 'audio',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
}

const ascii = (bytes: Uint8Array, start: number, len: number): string =>
  Buffer.from(bytes.subarray(start, start + len)).toString('ascii')

const startsWith = (bytes: Uint8Array, sig: readonly number[]): boolean =>
  bytes.length >= sig.length && sig.every((v, i) => bytes[i] === v)

function magicMatches(mimeType: string, bytes: Uint8Array): boolean {
  switch (mimeType) {
    case 'image/png':
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'image/jpeg':
      return startsWith(bytes, [0xff, 0xd8, 0xff])
    case 'image/gif':
      return bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')
    case 'image/webp':
      return bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP'
    case 'video/mp4':
    case 'audio/mp4':
      return bytes.length >= 8 && ascii(bytes, 4, 4) === 'ftyp'
    case 'video/webm':
      return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])
    case 'audio/ogg':
      return bytes.length >= 4 && ascii(bytes, 0, 4) === 'OggS'
    case 'audio/mpeg':
      return (
        (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') ||
        (bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
      )
    default:
      return false
  }
}

/**
 * Classifies an incoming file by filename/declared MIME before downloading its bytes, so the chat
 * can show a pending media slot and skip downloading non-renderable files.
 */
export function mediaKindForName(name: string, declaredType?: string): MediaInfo | null {
  const byExt = EXT_INFO[extname(name).toLowerCase()]
  if (byExt) return byExt
  const mime = declaredType?.toLowerCase().trim()
  if (mime && ALLOWED_MIME.has(mime)) {
    const kind = MIME_TO_KIND[mime]
    if (kind) return { kind, mimeType: mime }
  }
  return null
}

/**
 * Validates that `bytes` match an inline-renderable piplane media type by both extension and magic
 * bytes. Returns null for documents, archives, text, or mismatched bytes (so they keep text fallback).
 */
export function detectMedia(name: string, bytes: Uint8Array): MediaInfo | null {
  if (!bytes.length || bytes.length > MAX_MEDIA_FILE_BYTES) return null
  const info = EXT_INFO[extname(name).toLowerCase()]
  if (!info || !magicMatches(info.mimeType, bytes)) return null
  return info
}

interface CacheIndex {
  v: 1
  items: Record<string, { mimeType: string; size: number; at: number }>
}

export interface MediaStoreOptions {
  maxBytes?: number
  maxFiles?: number
  now?: () => number
}

/** Disk-backed, content-addressed, bounded media cache inside the plugin's data folder. */
export function createDiskMediaStore(dir: string, options: MediaStoreOptions = {}): MediaStore {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_CACHE_FILES
  const now = options.now ?? Date.now
  const indexFile = join(dir, 'index.json')
  let loaded: CacheIndex | null = null
  let queue: Promise<void> = Promise.resolve()

  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const res = queue.catch(() => {}).then(fn)
    queue = res.then(
      () => {},
      () => {},
    )
    return res
  }

  async function loadIndex(): Promise<CacheIndex> {
    if (loaded) return loaded
    try {
      const parsed = JSON.parse(await readFile(indexFile, 'utf8')) as Partial<CacheIndex>
      if (parsed && parsed.v === 1 && parsed.items && typeof parsed.items === 'object') {
        loaded = { v: 1, items: { ...parsed.items } }
        return loaded
      }
    } catch {}
    loaded = { v: 1, items: {} }
    return loaded
  }

  async function saveIndex(index: CacheIndex): Promise<void> {
    await mkdir(dir, { recursive: true })
    const tmp = `${indexFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(index), { mode: 0o600 })
    await rename(tmp, indexFile)
  }

  async function prune(index: CacheIndex, keepId?: string): Promise<void> {
    const entries = Object.entries(index.items).sort((a, b) => a[1].at - b[1].at)
    let total = entries.reduce((sum, [, item]) => sum + item.size, 0)
    let count = entries.length
    for (const [id, item] of entries) {
      if (total <= maxBytes && count <= maxFiles) break
      if (id === keepId) continue
      delete index.items[id]
      total -= item.size
      count--
      await unlink(join(dir, id)).catch(() => {})
    }
    // Also remove any orphaned files left in dir that are not tracked by the index.
    const files = await readdir(dir).catch(() => [] as string[])
    for (const f of files) {
      if (f === 'index.json' || f.endsWith('.tmp') || index.items[f]) continue
      await unlink(join(dir, f)).catch(() => {})
    }
  }

  return {
    async put(bytes, name) {
      const info = detectMedia(name, bytes)
      if (!info) return null
      const id = await sha256(bytes)
      if (!MEDIA_ID.test(id)) return null
      return run(async () => {
        const index = await loadIndex()
        await mkdir(dir, { recursive: true })
        const filePath = join(dir, id)
        const exists = await stat(filePath)
          .then(s => s.isFile())
          .catch(() => false)
        if (!exists) {
          const tmp = `${filePath}.${process.pid}.tmp`
          await writeFile(tmp, bytes, { mode: 0o600 })
          await rename(tmp, filePath)
        }
        index.items[id] = { mimeType: info.mimeType, size: bytes.length, at: now() }
        await prune(index, id)
        await saveIndex(index)
        return { id, ...info }
      })
    },

    async get(id) {
      if (!MEDIA_ID.test(id)) return undefined
      return run(async () => {
        const index = await loadIndex()
        const entry = index.items[id]
        if (!entry || !ALLOWED_MIME.has(entry.mimeType)) return undefined
        const filePath = join(dir, id)
        const ok = await stat(filePath)
          .then(s => s.isFile())
          .catch(() => false)
        if (!ok) {
          delete index.items[id]
          await saveIndex(index).catch(() => {})
          return undefined
        }
        return { path: filePath, mimeType: entry.mimeType }
      })
    },
  }
}

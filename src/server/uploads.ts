// Files and screenshots sent to sessions from the board; the message carries their paths. They
// live in uploads/<day>/ and go after keepUploadsDays.
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { incomingFile, launchFolder, readAttachment } from '../adapters/incoming.ts'
import { stateDir, uploadsDir } from '../adapters/paths.ts'
import { t } from '../core/lang.ts'
import { readTar } from '../core/tar.ts'
import type { Item } from '../core/types.ts'
import { MAX_UPLOAD, safeName, UPLOAD_FILE_PATH } from '../core/upload-name.ts'
import { json, type Route } from './http.ts'
import { doorMaster } from './node-listener.ts'

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

export { MAX_UPLOAD, safeName }

export type UploadResult =
  | { ok: true; path: string; name: string; size: number; url: string; paths?: string[] }
  | { ok: false; error: string; status?: number }

const SHA256_RE = /^[0-9a-f]{64}$/
const cachedFileName = (sha256: string, name: string): string => `${sha256.slice(0, 32)}-${safeName(name).slice(-60)}`
const uploadHit = (path: string, day: string, name: string, size: number): UploadResult => ({
  ok: true,
  path,
  name,
  size,
  url: `/uploads/${day}/${encodeURIComponent(name)}`,
})

function findCachedUpload(file: string, today: string): UploadResult | null {
  try {
    for (const day of readdirSync(uploadsDir())
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort()
      .reverse()) {
      const p = join(uploadsDir(), day, file)
      try {
        const st = statSync(p)
        if (!st.isFile()) continue
        if (day === today) return uploadHit(p, today, file, st.size)
        const todayDir = join(uploadsDir(), today)
        const todayPath = join(todayDir, file)
        mkdirSync(todayDir, { recursive: true })
        copyFileSync(p, todayPath)
        return uploadHit(todayPath, today, file, st.size)
      } catch {}
    }
  } catch {}
  return null
}

function writeSafe(dir: string, file: string, bytes: Uint8Array, day: string): UploadResult {
  const path = join(dir, file)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, bytes)
    return uploadHit(path, day, file, bytes.length)
  } catch (err) {
    try {
      unlinkSync(path)
    } catch {}
    return { ok: false, error: err instanceof Error ? err.message : String(err), status: 500 }
  }
}

/** Stores `bytes` under today's uploads folder (or unpacks a tar archive / deduplicates by sha256). */
export function storeUploadBytes(
  bytes: Uint8Array,
  name: string,
  o: { unique?: boolean; unpack?: boolean; sha256?: string } = {},
): UploadResult {
  if (bytes.length > MAX_UPLOAD) return { ok: false, error: t('err.upload.big', { mb: MAX_UPLOAD >> 20 }), status: 413 }
  const now = new Date()
  const day = now.toISOString().slice(0, 10)
  const stamp = now.toTimeString().slice(0, 8).replace(/:/g, '')
  const dir = join(uploadsDir(), day)
  if (o.unpack) {
    const parsed = readTar(bytes)
    if ('error' in parsed) return { ok: false, error: parsed.error, status: 400 }
    if (process.platform === 'win32' && parsed.entries.some(e => /[<>:"|?*]/.test(e.path)))
      return { ok: false, error: 'archive path contains characters not allowed on Windows', status: 400 }
    const slot = join(dir, `${stamp}-${randomUUID().slice(0, 8)}`)
    try {
      mkdirSync(slot, { recursive: true })
      for (const e of parsed.entries) {
        const target = join(slot, ...e.path.split('/'))
        if (e.kind === 'folder') mkdirSync(target, { recursive: true })
        else {
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, e.data, { mode: e.mode })
        }
      }
      const paths = [...new Set(parsed.entries.map(e => e.path.split('/')[0]).filter((s): s is string => !!s))].map(n =>
        join(slot, n),
      )
      return { ok: true, path: slot, paths, name: safeName(name), size: bytes.length, url: '' }
    } catch (err) {
      rmSync(slot, { recursive: true, force: true })
      return { ok: false, error: err instanceof Error ? err.message : String(err), status: 500 }
    }
  }
  if (o.sha256) {
    if (!SHA256_RE.test(o.sha256)) return { ok: false, error: 'invalid sha256', status: 400 }
    if (createHash('sha256').update(bytes).digest('hex') !== o.sha256)
      return { ok: false, error: 'sha256 mismatch', status: 400 }
    const file = cachedFileName(o.sha256, name)
    return findCachedUpload(file, day) ?? writeSafe(dir, file, bytes, day)
  }
  let file = o.unique ? safeName(`${stamp}-${randomUUID()}-${safeName(name).slice(-70)}`) : `${stamp}-${safeName(name)}`
  if (!o.unique && existsSync(join(dir, file))) file = `${stamp}-${randomUUID().slice(0, 8)}-${safeName(name)}`
  return writeSafe(dir, file, bytes, day)
}

/** Day folders of uploads older than `days` go; the sessions have read them by then. */
export function pruneUploads(days: number): void {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
  let dirs: string[] = []
  try {
    dirs = readdirSync(uploadsDir())
  } catch {
    return
  }
  for (const d of dirs)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) rmSync(join(uploadsDir(), d), { recursive: true, force: true })
}

/** Stores the request's body as `<time>-<safe name>` under today's folder; over 30 MB is refused. */
export async function receiveUpload(
  req: Request,
  name: string,
  unique = false,
  opts: { unpack?: boolean; sha256?: string } = {},
): Promise<UploadResult> {
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (req.body)
      for await (const chunk of req.body) {
        size += chunk.byteLength
        if (size > MAX_UPLOAD) return { ok: false, error: t('err.upload.big', { mb: MAX_UPLOAD >> 20 }), status: 413 }
        chunks.push(chunk)
      }
  } catch {
    return { ok: false, error: t('err.upload.broken'), status: 400 }
  }
  return storeUploadBytes(Buffer.concat(chunks), name, { unique, ...opts })
}

export function uploadRoutes(find?: (session: string) => Item | undefined): Route[] {
  return [
    {
      method: 'POST',
      path: '/api/upload',
      guard: ['board-header'],
      async handle(req) {
        // A thread read on a node. Only its authenticated master can select a session,
        // and only by id. The node determines the folder, never the other computer.
        const session = req.headers.get('x-incoming-session')
        if (session !== null && !doorMaster(req)) return json(403, { ok: false, error: 'not available' })
        const unpackRaw = req.headers.get('x-unpack')
        if (unpackRaw !== null && unpackRaw !== 'tar') return json(400, { ok: false, error: 'unsupported unpack' })
        const unpack = unpackRaw === 'tar'
        const sha256 = req.headers.get('x-sha256') ?? undefined
        if (unpack && sha256) return json(400, { ok: false, error: 'bad upload headers' })
        const r = await receiveUpload(req, decodeURIComponent(req.headers.get('x-filename') ?? 'file'), false, {
          ...(unpack && { unpack: true }),
          ...(sha256 && { sha256 }),
        })
        if (r.ok && session !== null) {
          try {
            const item = find?.(session)
            if (!item?.closed || !sha256 || item.session !== session) throw new Error()
            const bytes = readAttachment(r.path, stateDir())
            if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error()
            const path = incomingFile(await launchFolder(item), r.name, bytes, sha256)
            return json(200, { ok: true, incoming: true, path })
          } catch {
            return json(400, { ok: false, error: t('msg.err.copy') })
          }
        }
        if (r.ok) return json(200, r)
        const { status = 413, ...body } = r
        return json(status, body)
      },
    },
    {
      method: 'GET',
      path: UPLOAD_FILE_PATH,
      async handle(_req, { params: [day = '', name = ''] }) {
        // Raster images show inline; anything else only downloads, so no uploaded page can run here.
        if (safeName(name) !== name) return json(404, { error: 'not found' })
        return uploadResponse(join(uploadsDir(), day, name), name)
      },
    },
  ]
}

export async function uploadResponse(path: string, name: string): Promise<Response> {
  const body = await readFile(path).catch(() => null)
  if (!body) return json(404, { error: 'not found' })
  const type = IMAGE_TYPES[extname(name).toLowerCase()]
  return new Response(body, {
    headers: {
      'content-type': type ?? 'application/octet-stream',
      'content-disposition': type ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'content-security-policy': "default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=86400',
    },
  })
}

import { createHash } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { type FileHandle, lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { safeName } from '../core/upload-name.ts'
import { FILE_MAX_BYTES, type ThreadFile } from '../core/work-threads.ts'

/** Older entries lack an ID. Use an opaque, deterministic identifier without rewriting the feed. */
export function attachmentId(entry: string, file: ThreadFile): string {
  return file.id ?? createHash('sha256').update(entry).update('\0').update(file.ref).digest('hex')
}

export async function openThreadFile(state: string, thread: string, entry: string, file: ThreadFile) {
  const [folder, owner, leaf, ...extra] = file.ref.split('/')
  if (
    folder !== 'thread-files' ||
    owner !== thread ||
    !leaf?.startsWith(`${entry.slice(0, 8)}-`) ||
    /[\\:]|[. ]$/.test(leaf) ||
    leaf.includes('\0') ||
    extra.length ||
    !validSize(file.size)
  )
    return null

  const path = join(await realpath(state), folder, owner, leaf)
  const before = await lstat(path)
  if (!before.isFile() || (await realpath(path)) !== path) return null
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const handle = await open(path, flags)
  try {
    const stat = await handle.stat()
    if (
      stat.isFile() &&
      stat.size === file.size &&
      stat.ino === before.ino &&
      stat.dev === before.dev &&
      (await realpath(path)) === path
    )
      return { handle, path, size: stat.size, name: safeName(file.name) }
    await handle.close()
    return null
  } catch (error) {
    await handle.close()
    throw error
  }
}

function validSize(size: number): boolean {
  return Number.isSafeInteger(size) && size >= 0 && size <= FILE_MAX_BYTES
}

export function threadFileResponse(file: { handle: FileHandle; size: number; name: string }): Response {
  const { handle, size, name } = file
  const body = size ? Readable.toWeb(handle.createReadStream({ end: size - 1 })) : new Uint8Array()
  if (!size) void handle.close()
  return new Response(body as BodyInit, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; size=${size}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

/** A unique private copy in today's Board uploads, covered by the existing uploads retention. */
export async function cacheThreadFile(state: string, response: Response, signal: AbortSignal): Promise<string> {
  let dir: string | undefined
  try {
    const disposition = response.headers.get('content-disposition')
    const match = /^attachment; size=(\d+); filename\*=UTF-8''([^;]+)$/.exec(disposition ?? '')
    const size = Number(match?.[1])
    if (!match || !validSize(size) || !response.body) throw new Error('invalid attachment')
    const name = safeName(decodeURIComponent(match[2] ?? ''))
    const day = join(await realpath(state), 'uploads', new Date().toISOString().slice(0, 10))
    await mkdir(day, { recursive: true, mode: 0o700 })
    if ((await realpath(day)) !== day) throw new Error('invalid cache folder')
    dir = await mkdtemp(join(day, '.thread-preview-'))
    const path = join(dir, `attachment-${name}`)
    let received = 0
    await pipeline(
      response.body,
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length
          if (received > size) callback(new Error('attachment too large'))
          else callback(null, chunk)
        },
      }),
      createWriteStream(path, { mode: 0o600, flags: 'wx' }),
      { signal },
    )
    if (received !== size) throw new Error('incomplete attachment')
    return path
  } catch (error) {
    await response.body?.cancel().catch(() => {})
    if (dir) await rm(dir, { recursive: true, force: true })
    throw error
  }
}

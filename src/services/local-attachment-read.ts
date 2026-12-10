import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { stateDir } from '../adapters/paths.ts'
import { entryById, getThread } from '../adapters/work-thread-store.ts'
import type { LocalAttachmentScope } from '../core/owner-services.ts'
import { FILE_MAX_BYTES } from '../core/work-threads.ts'
import { isMp3 } from './team-attachment-read.ts'
import { withThreadsDb } from './work-threads.ts'

// The existing 5 MiB local attachment cap is stricter than the Team cap.
// 188 KiB plus base64 and the JSON envelope fits under OUT_MAX.
const CHUNK_BYTES = 188 * 1024

export function localAttachment(scope: LocalAttachmentScope) {
  return withThreadsDb(false, db => {
    if (!db) return null
    const thread = getThread(db, scope.thread)
    if (thread?.scope !== 'local') return null
    const entry = entryById(db, scope.entry)
    if (entry?.thread !== scope.thread || entry.author.kind === 'peer' || entry.out) return null
    const file = entry.files?.find(f => f?.id === scope.attachment)
    return file ? { file, title: thread.title } : null
  })
}

export async function readLocalAttachment(scope: LocalAttachmentScope, offset: number) {
  try {
    const found = localAttachment(scope)
    if (!found) return 'not found'
    const { file } = found
    if (
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      file.size > FILE_MAX_BYTES ||
      typeof file.plaintextSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(file.plaintextSha256) ||
      typeof file.ref !== 'string'
    )
      return 'attachment unavailable'
    if (offset > file.size) return 'invalid offset'
    const name = basename(file.ref)
    if (
      !name ||
      name === '.' ||
      !name.startsWith(`${scope.entry.slice(0, 8)}-`) ||
      name.includes('\\') ||
      file.ref !== `thread-files/${scope.thread}/${name}`
    )
      return 'attachment unavailable'
    const root = await realpath(stateDir())
    const dir = join(root, 'thread-files', scope.thread)
    const path = join(dir, name)
    const before = await lstat(path)
    if (!before.isFile() || (await realpath(path)) !== path) return 'attachment unavailable'
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const handle = await open(path, flags)
    try {
      const info = await handle.stat()
      if (
        !info.isFile() ||
        info.size !== file.size ||
        info.ino !== before.ino ||
        info.dev !== before.dev ||
        (await realpath(path)) !== path
      )
        return 'attachment unavailable'
      // shortcut: rehash the bounded copy each time so every fragment has fresh integrity verification.
      const bytes = Buffer.alloc(file.size + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length !== file.size) return 'attachment unavailable'
      const plaintext = bytes.subarray(0, length)
      const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', plaintext)).toString('hex')
      if (sha256 !== file.plaintextSha256 || !isMp3(plaintext)) return 'attachment unavailable'
      return {
        size: length,
        sha256,
        mime: 'audio/mpeg',
        offset,
        bytes_b64: plaintext.subarray(offset, offset + CHUNK_BYTES).toString('base64'),
      }
    } finally {
      await handle.close()
    }
  } catch {
    return 'attachment unavailable'
  }
}

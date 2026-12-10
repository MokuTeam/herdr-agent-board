import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { uploadsCheck } from '../adapters/own-files.ts'
import type { TeamService } from './team-hub.ts'

const MAX_BYTES = 10 * 1024 * 1024
// Base64 plus the JSON fields leaves more than 5 KiB below the 256 KiB MCP child-output budget.
const CHUNK_BYTES = 188 * 1024

export interface TeamAttachmentRequest {
  thread: string
  line: string
  attachment: string
  offset: number
}

export function isMp3(bytes: Buffer): boolean {
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true
  if (bytes.length < 4) return false
  const first = bytes.readUInt8(0)
  const second = bytes.readUInt8(1)
  const third = bytes.readUInt8(2)
  // Sync, a defined MPEG version, Layer III, and defined bitrate and sample rate indexes.
  return (
    first === 0xff &&
    (second & 0xe0) === 0xe0 &&
    (second & 0x18) !== 0x08 &&
    (second & 0x06) === 0x02 &&
    (third & 0xf0) !== 0xf0 &&
    (third & 0x0c) !== 0x0c
  )
}

export async function readTeamAttachment(
  team: Pick<TeamService, 'incomingAttachment'>,
  request: TeamAttachmentRequest,
  log: (message: string) => void,
) {
  const { thread, line, attachment, offset } = request
  // Team has at most one attachment per message. Its public reference is that message's exact id.
  if (attachment !== line) return 'not found'
  const file = team.incomingAttachment(thread, line)
  if (!file) return 'not found'
  if (file.state === 'failed' && file.why === 'hash') return 'hash'
  if (file.state !== 'ready' || !file.path) return 'not found'
  if (!file.plaintextSha256) return 'verified digest unavailable'
  if (typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0) return 'hash'
  if (file.size > MAX_BYTES) return 'file too large'

  const logFailure = (err: unknown): void => {
    const code = (err as { code?: unknown } | null)?.code
    // Raw system messages can include the file path. Log only the reason code or error class.
    const reason =
      typeof code === 'string' && /^[A-Z][A-Z_0-9]{1,39}$/.test(code)
        ? code
        : err instanceof RangeError
          ? 'range or allocation error'
          : 'unexpected error'
    log(`team: attachment read failed (${reason})`)
  }
  try {
    const inUploads = uploadsCheck(process.platform, logFailure)
    if (!inUploads(file.path) || (await lstat(file.path)).isSymbolicLink()) return 'not found'
    const path = await realpath(file.path)
    if (!inUploads(path)) return 'not found'
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const handle = await open(path, flags)
    try {
      const info = await handle.stat()
      if (!info.isFile() || (await realpath(file.path)) !== path) return 'not found'
      if (info.size !== file.size) return 'hash'
      // shortcut: rehash the bounded upload on each read to detect changes; revisit if sustained
      // attachment traffic makes the additional reads a bottleneck.
      const bytes = Buffer.alloc(file.size + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length !== file.size) return 'hash'
      const plaintext = bytes.subarray(0, length)
      const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', plaintext)).toString('hex')
      if (sha256 !== file.plaintextSha256) return 'hash'
      if (!isMp3(plaintext)) return 'unsupported type'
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
  } catch (err) {
    logFailure(err)
    return 'not found'
  }
}

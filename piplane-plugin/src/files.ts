// Safe local file reading and secret/type checks for the mokuboard agent tool.
// Every path is resolved with realpath, confined to the calling session's cwd, checked against
// private directories and filenames (even when cwd is the home directory), scanned for secrets
// when text, and restricted to common media and PDF formats when binary.

import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, sep } from 'node:path'
import { fileScanText, secretHit } from '../../src/core/team-agents.ts'
import type { OutFile } from './team.ts'

/** Largest file the tool reads; the hub's own limit (25 MB by default) still applies. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024

/** Top-level folders under the user's home directory that agents may never send from. */
const PRIVATE_HOME_TOP = new Set([
  '.pi',
  '.pi-fleet',
  '.piplane',
  '.codex',
  '.gemini',
  '.ssh',
  '.aws',
  '.gnupg',
  '.config',
  '.docker',
  '.kube',
  'library',
  '.password-store',
])

const PRIVATE_NAME =
  /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|auth\.json|credentials.*|secrets.*|id_[a-z0-9._-]+|.*\.(?:pem|key|p12|pfx|kdbx)|.*\.keychain.*)$/i

const EXTRA_SECRETS: [string, RegExp][] = [
  ['a JWT token', /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}\b/],
  ['an OAuth bearer token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i],
  ['an OAuth token', /\b(?:refresh|access)_token\b\s*["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}/i],
  ['an OAuth access token', /\bya29\.[A-Za-z0-9._-]{20,}/],
  ['an OAuth refresh token', /\b(?:1\/\/|rt_)[A-Za-z0-9._-]{20,}/],
]

/** Secret check combining the board's secretHit with OAuth bearer/refresh tokens and JWTs. */
export function extendedSecretHit(text: string): string | null {
  const base = secretHit(text)
  if (base) return base
  for (const [what, re] of EXTRA_SECRETS) if (re.test(text)) return what
  return null
}

function isInside(target: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : root + sep
  return target === root || target.startsWith(prefix)
}

function isPrivateHomePath(real: string, realHome: string): boolean {
  if (!isInside(real, realHome) || real === realHome) return false
  const rel = real.slice(realHome.length).replace(/^[/\\]+/, '')
  const parts = rel.split(/[/\\]/)
  const top = (parts[0] ?? '').toLowerCase()
  if (PRIVATE_HOME_TOP.has(top) || top.startsWith('.claude')) return true
  const norm = rel.toLowerCase().replace(/\\/g, '/')
  if (norm === '.local/share/keyrings' || norm.startsWith('.local/share/keyrings/')) return true
  return false
}

const ascii = (bytes: Uint8Array, start: number, len: number): string =>
  Buffer.from(bytes.subarray(start, start + len)).toString('ascii')

const startsWith = (bytes: Uint8Array, sig: readonly number[]): boolean =>
  bytes.length >= sig.length && sig.every((v, i) => bytes[i] === v)

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])
const MOV_ATOMS = new Set(['ftyp', 'moov', 'wide', 'mdat', 'free'])

/** Whether a binary file matches one of the allowed media or PDF formats by extension and magic bytes. */
export function isAllowedBinary(name: string, bytes: Uint8Array): boolean {
  const ext = extname(name).toLowerCase()
  switch (ext) {
    case '.png':
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case '.jpg':
    case '.jpeg':
      return startsWith(bytes, [0xff, 0xd8, 0xff])
    case '.gif':
      return bytes.length >= 6 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')
    case '.webp':
      return bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP'
    case '.heic':
      return bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp' && HEIC_BRANDS.has(ascii(bytes, 8, 4))
    case '.pdf':
      return bytes.length >= 5 && ascii(bytes, 0, 5) === '%PDF-'
    case '.mp3':
      return (
        (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') ||
        (bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
      )
    case '.wav':
      return bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE'
    case '.m4a':
    case '.mp4':
      return bytes.length >= 8 && ascii(bytes, 4, 4) === 'ftyp'
    case '.mov':
      return bytes.length >= 8 && MOV_ATOMS.has(ascii(bytes, 4, 4))
    case '.ogg':
      return bytes.length >= 4 && ascii(bytes, 0, 4) === 'OggS'
    case '.webm':
      return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])
    default:
      return false
  }
}

export interface ReadSendableOptions {
  /** Override home directory (for tests). Defaults to os.homedir(). */
  home?: string
}

/**
 * Validates and reads a local file an agent wants to send.
 * Returns an OutFile on success, or a short refusal reason string on failure.
 */
export async function readSendable(
  path: string,
  cwd: string | undefined,
  options?: ReadSendableOptions,
): Promise<OutFile | string> {
  if (!cwd || !isAbsolute(cwd)) return 'cannot send files: session working directory is unknown'
  if (!isAbsolute(path)) return `${path}: give an absolute path`

  let realCwd: string
  try {
    realCwd = await realpath(cwd)
  } catch {
    return 'cannot send files: session working directory does not exist'
  }

  let real: string
  try {
    real = await realpath(path)
  } catch {
    return `${path}: no such file`
  }

  const rawHome = options?.home ?? homedir()
  const realHome = await realpath(rawHome).catch(() => rawHome)

  // Private paths and names are always refused, even inside cwd (including when cwd is home).
  if (isPrivateHomePath(real, realHome) || PRIVATE_NAME.test(basename(real)) || PRIVATE_NAME.test(basename(path))) {
    return `${path}: refused as a private or credential file`
  }

  if (!isInside(real, realCwd)) {
    return `${path}: outside the session working directory`
  }

  const st = await stat(real)
  if (!st.isFile()) return `${path}: not a regular file`
  if (st.size === 0) return `${path}: the file is empty`
  if (st.size > MAX_FILE_BYTES) return `${path}: larger than ${MAX_FILE_BYTES / 1048576} MB`

  const bytes = new Uint8Array(await readFile(real))
  const text = fileScanText(bytes)
  if (text !== null) {
    const hit = extendedSecretHit(text)
    if (hit) return `${path}: refused because it looks like it carries ${hit}`
  } else if (!isAllowedBinary(basename(real), bytes)) {
    return `${path}: binary file type is not allowed (only common media and PDF documents may be sent)`
  }

  return { name: basename(real), bytes }
}

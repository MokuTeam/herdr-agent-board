// The name a file is kept under in the board's uploads (server/uploads.ts) and a received team
// file (#371, services/team-files.ts): letters, digits, dot and dash, so it is safe on disk and in
// a URL on every platform.

export const TEAM_FILE_PATH = /^\/api\/team\/files\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/

// Only exact thread UUIDs and opaque attachment IDs travel over the relay.
export const THREAD_FILE_PATH = /^\/api\/threads\/([a-f0-9-]{36})\/files\/([a-f0-9-]{36}|[a-f0-9]{64})$/

/** A file of the uploads folder as the page shows it. */
export const UPLOAD_FILE_PATH = /^\/uploads\/(\d{4}-\d{2}-\d{2})\/([^/]+)$/

export const MAX_UPLOAD = 30 << 20

/** A file name that is safe on disk and in a URL: letters, digits, dot and dash. */
export function safeName(name: unknown): string {
  const clean = (
    String(name ?? '')
      .split(/[\\/]/)
      .pop() ?? ''
  )
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}.-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/-+\./g, '.')
    .replace(/^[-.]+|-+$/g, '')
    .slice(-120)
  return clean || 'file'
}

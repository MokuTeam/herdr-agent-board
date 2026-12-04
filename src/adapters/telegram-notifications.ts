import { Database } from 'bun:sqlite'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './paths.ts'

const folder = () => join(stateDir(), 'telegram-notifications')
export const telegramSecretDir = () => join(folder(), 'secret')
export const ensureTelegramSecretDir = (): void => {
  mkdirSync(telegramSecretDir(), { recursive: true, mode: 0o700 })
}

export function telegramToken(profile: string): string | null {
  try {
    const path = join(telegramSecretDir(), `${profile}.json`)
    const before = lstatSync(path)
    if (!before.isFile()) return null
    const fd = openSync(
      path,
      constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK),
    )
    try {
      const file = fstatSync(fd)
      if (
        !file.isFile() ||
        file.ino !== before.ino ||
        file.dev !== before.dev ||
        (process.platform !== 'win32' && (file.mode & 0o077) !== 0)
      )
        return null
      const bytes = Buffer.alloc(4097)
      const length = readSync(fd, bytes, 0, bytes.length, 0)
      if (length !== file.size || length >= bytes.length) return null
      const token: unknown = JSON.parse(bytes.toString('utf8', 0, length))?.token
      return typeof token === 'string' && /^\d{5,16}:[A-Za-z0-9_-]{20,100}$/.test(token) ? token : null
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/** No message text, destination address or credential goes into the ledger. */
export function withTelegramLedger<T>(run: (db: Database) => T): T {
  mkdirSync(folder(), { recursive: true, mode: 0o700 })
  const db = new Database(join(folder(), 'delivery.sqlite'), { create: true, strict: true })
  try {
    db.exec(`PRAGMA busy_timeout = 1000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS delivery (
        occurrence TEXT PRIMARY KEY,
        destination TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('unknown', 'sent')),
        receipt TEXT
      );`)
    return run(db)
  } finally {
    db.close()
  }
}

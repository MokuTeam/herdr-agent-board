// What a closed profile (#1642) sees instead of others' names: a code per session, and the one-time
// addresses its replies go by. The code is computed, not kept: an HMAC of the session's key with a
// secret of this board, so one session always has one code, no table maps them back and a lost
// secret only changes the codes. Neither file is handed to a session.
import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'

const secretFile = () => join(stateDir(), 'closed-secret')
const repliesFile = () => join(stateDir(), 'closed-replies.json')

function secret(): string {
  try {
    const kept = readFileSync(secretFile(), 'utf8').trim()
    if (kept) return kept
  } catch {}
  mkdirSync(stateDir(), { recursive: true })
  try {
    writeFileSync(secretFile(), randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch {}
  return readFileSync(secretFile(), 'utf8').trim()
}

/** A session's code, as S-7k2fq: a label to tell two apart, which nothing can be opened or sent by. */
export function codeOf(key: string): string {
  const n = createHmac('sha256', secret()).update(key).digest().readUInt32BE(0)
  return `S-${(n % 36 ** 5).toString(36).padStart(5, '0')}`
}

/** An address a reply can go to once: `from` answers `to`. */
interface Reply {
  from: string
  to: string
  at: number
}
type Replies = Record<string, Reply>

const REPLY = /^reply-[0-9a-f]{16}$/
/** The most addresses kept; the oldest unused go first. */
const KEPT = 500

const isReplies = (v: unknown): v is Replies => isRecord(v)

export const isReply = (word: string): boolean => REPLY.test(word)

export function newReply(from: string, to: string): string {
  const token = `reply-${randomBytes(8).toString('hex')}`
  mkdirSync(stateDir(), { recursive: true })
  updateJson(
    repliesFile(),
    seen => {
      const rows = Object.entries({ ...seen, [token]: { from, to, at: Date.now() } })
      return Object.fromEntries(rows.sort((a, b) => b[1].at - a[1].at).slice(0, KEPT))
    },
    isReplies,
  )
  return token
}

/** Who `token` answers to, when it is `from`'s and not used yet; it is used up by this. */
export function takeReply(token: string, from: string): string | null {
  if (!REPLY.test(token)) return null
  let to: string | null = null
  updateJson(
    repliesFile(),
    seen => {
      const hit = seen && Object.hasOwn(seen, token) ? seen[token] : undefined
      if (!seen || hit?.from !== from) return undefined
      to = hit.to
      const { [token]: _, ...rest } = seen
      return rest
    },
    isReplies,
  )
  return to
}

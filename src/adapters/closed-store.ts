// What a closed profile (#1642) sees instead of others' names: a code per session, and the one-time
// addresses its replies go by. The code is computed, not kept: an HMAC of the session's key with a
// secret of this board, so one session always has one code, no table maps them back and a lost
// secret only changes the codes. Neither file is handed to a session.
import { createHmac, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isRecord, readJson, updateJson } from './json-store.ts'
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
  /** A send is going by it now. */
  taken?: number
}
type Replies = Record<string, Reply>

const REPLY = /^reply-[0-9a-f]{16}$/
/** A send that has said nothing for this long is gone, and its address free again. */
const TAKEN_MS = 120_000
/** The most addresses kept; the oldest unused go first. */
const KEPT = 500

const isReplies = (v: unknown): v is Replies => isRecord(v)

export const isReply = (word: string): boolean => REPLY.test(word)

export function newReply(from: string, to: string): string {
  const token = `reply-${randomBytes(8).toString('hex')}`
  mkdirSync(stateDir(), { recursive: true })
  let kept = token
  updateJson(
    repliesFile(),
    seen => {
      // The same pair keeps its unused address: a line listed or delivered again mints no other.
      const old = Object.entries(seen ?? {}).find(([, r]) => r.from === from && r.to === to)
      if (old) kept = old[0]
      const rows = Object.entries({ ...seen, [kept]: { ...seen?.[kept], from, to, at: Date.now() } })
      return Object.fromEntries(rows.sort((a, b) => b[1].at - a[1].at).slice(0, KEPT))
    },
    isReplies,
    { mode: 0o600 },
  )
  return kept
}

/** Who `token` answers to, when it is `from`'s and not used yet. */
export function peekReply(token: string, from: string): string | null {
  if (!REPLY.test(token)) return null
  const seen = readJson(repliesFile(), isReplies)
  const hit = seen && Object.hasOwn(seen, token) ? seen[token] : undefined
  return hit?.from === from ? hit.to : null
}

/** Takes `token` for one send, under the file's lock; false while another send has it. */
export function claimReply(token: string): boolean {
  let claimed = false
  updateJson(
    repliesFile(),
    seen => {
      const hit = seen && Object.hasOwn(seen, token) ? seen[token] : undefined
      if (!seen || !hit || (hit.taken && Date.now() - hit.taken < TAKEN_MS)) return undefined
      claimed = true
      return { ...seen, [token]: { ...hit, taken: Date.now() } }
    },
    isReplies,
    { mode: 0o600 },
  )
  return claimed
}

/** The send did not go: `token` is there to try again. */
export function releaseReply(token: string): void {
  updateJson(
    repliesFile(),
    seen => {
      const hit = seen && Object.hasOwn(seen, token) ? seen[token] : undefined
      if (!seen || !hit) return undefined
      const { taken: _, ...free } = hit
      return { ...seen, [token]: free }
    },
    isReplies,
    { mode: 0o600 },
  )
}

/** `token` is used up: only once what it sent was taken. */
export function spendReply(token: string): void {
  updateJson(
    repliesFile(),
    seen => {
      if (!seen || !Object.hasOwn(seen, token)) return undefined
      const { [token]: _, ...rest } = seen
      return rest
    },
    isReplies,
    { mode: 0o600 },
  )
}

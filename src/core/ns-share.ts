// NetSuite session sharing between boards (#1343): the messages `ns.*` as a strict reader reads
// them, and the states of a grant, a lease and an offer as pure transitions. No I/O, no clock, no
// values of cookies: the state holds ids, counts and times only (a lease never holds a `fp`; that
// one lives in the store and in the signed `take_ok`). The messages' place in a Team envelope is
// PR 2's; the state on disk and the replay rule over it are PR 3's.
//
// Two sides. A (the owner) keeps a grant, and a lease once a take was issued. B (the taker) keeps
// an offer for a grant it was sent.

import { isNsFp, nsAccount, nsUser } from './ns-sessions.ts'
import { isHash, isMessageId, isPeerId } from './team.ts'

// ---- Constants (design 2.1, 2.3, 5.1)

/** A grant lives 12 h unless A says otherwise, at most 24 h. */
export const NS_GRANT_DEFAULT_S = 12 * 3600
export const NS_GRANT_MAX_S = 24 * 3600
/** One take is one shift: at most 10 h, not extended. */
export const NS_LEASE_MAX_S = 10 * 3600
/** A take's envelope and blob live this long. */
export const NS_TAKE_LIFE_S = 120
/** At most so many takes per recipient per hour, and per grant. */
export const NS_TAKES_PER_HOUR = 5
export const NS_TAKES_PER_GRANT = 20

/** The lease length for a take: the grant's rest, 10 h and the session's rest, whole seconds, never negative. */
export function nsLeaseSeconds(grantLeftS: number, sessionLeftS: number): number {
  const s = Math.min(grantLeftS, NS_LEASE_MAX_S, sessionLeftS)
  return Number.isFinite(s) ? Math.max(0, Math.floor(s)) : 0
}

// ---- Messages (6.3)

export const NS_TAKE_NO_CODES = [
  'revoked',
  'expired',
  'none',
  'dying',
  'leased',
  'held',
  'locked',
  'untrusted',
  'policy',
  'rate',
] as const
export type NsTakeNoCode = (typeof NS_TAKE_NO_CODES)[number]

/** Why a return was sent. */
export const NS_RETURN_REASONS = ['not_imported', 'returned', 'expired', 'revoked', 'dead_at_recipient'] as const
export type NsReturnReason = (typeof NS_RETURN_REASONS)[number]

/** What B says of the cookies it wrote: `not_written` is about one `take_id`, the rest about the profile (2.5). */
export const NS_ERASED = ['yes', 'no', 'unknown', 'not_written'] as const
export type NsErased = (typeof NS_ERASED)[number]

/** A grant id and a take id: the same shape MokuTab keeps (8 to 64 of `A-Za-z0-9_-`). */
const ID = /^[A-Za-z0-9_-]{8,64}$/
/** A reason word of a revoke or a dead message. */
const WORD = /^[a-z][a-z_]{0,31}$/
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
/** An id also is no name an object answers to (`__proto__`, `constructor`, `toString`): ids are keys later. */
export const isNsId = (v: unknown): v is string => typeof v === 'string' && ID.test(v) && !(v in Object.prototype)

export interface NsGrantMsg {
  t: 'grant'
  grant_id: string
  account: string
  user: string
  ttl_s: number
  mode: 'shared_account'
}
export interface NsTakeMsg {
  t: 'take'
  grant_id: string
  take_id: string
  nonce: string
}
export interface NsTakeOkMsg {
  t: 'take_ok'
  grant_id: string
  take_id: string
  gen: number
  fp: string
  lease_s: number
  hash: string
  blob: string
}
export interface NsTakeNoMsg {
  t: 'take_no'
  grant_id: string
  take_id: string
  code: NsTakeNoCode
}
export interface NsRevokeMsg {
  t: 'revoke'
  grant_id: string
  reason: string
  /** Both or neither: with a take, B erases what it holds; without one there was none. */
  take_id?: string
  gen?: number
}
export interface NsReturnMsg {
  t: 'return'
  grant_id: string
  take_id: string
  gen: number
  reason: NsReturnReason
  erased: NsErased
  /** With `erased: 'yes'` only: every take id of the lease that reached an import on B's side. */
  take_ids?: string[]
}
export interface NsDeadMsg {
  t: 'dead'
  grant_id: string
  take_id: string
  gen: number
  reason: string
}
export type NsMsg = NsGrantMsg | NsTakeMsg | NsTakeOkMsg | NsTakeNoMsg | NsRevokeMsg | NsReturnMsg | NsDeadMsg

/** The most take ids a return lists: a lease has at most a take per attempt, 20 per grant. */
const MAX_TAKE_IDS = NS_TAKES_PER_GRANT

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => list.some(x => x === v)
const keysOf = (v: Record<string, unknown>, ...allowed: string[]): boolean =>
  Object.keys(v).every(k => allowed.includes(k))
/** The account and the user as the store keys them: a message that says them another way is refused, not mended. */
const canonAccount = (v: unknown): v is string => typeof v === 'string' && nsAccount(v) === v
const canonUser = (v: unknown): v is string => typeof v === 'string' && nsUser(v) === v

/**
 * A message of `ns` as it is: its known fields, each of its shape, and nothing else. An unknown key,
 * a missing one, a wrong type or a value out of range is null; nothing is mended, because the
 * signature covers the text as sent. `v` is the body as parsed.
 */
export function readNs(v: unknown): NsMsg | null {
  if (!isRecord(v) || !isNsId(v.grant_id)) return null
  const grant_id = v.grant_id
  switch (v.t) {
    case 'grant':
      if (!keysOf(v, 't', 'grant_id', 'account', 'user', 'ttl_s', 'mode')) return null
      return canonAccount(v.account) &&
        canonUser(v.user) &&
        isInt(v.ttl_s, 60, NS_GRANT_MAX_S) &&
        v.mode === 'shared_account'
        ? { t: 'grant', grant_id, account: v.account, user: v.user, ttl_s: v.ttl_s, mode: 'shared_account' }
        : null
    case 'take':
      if (!keysOf(v, 't', 'grant_id', 'take_id', 'nonce')) return null
      return isNsId(v.take_id) && typeof v.nonce === 'string' && NONCE.test(v.nonce)
        ? { t: 'take', grant_id, take_id: v.take_id, nonce: v.nonce }
        : null
    case 'take_ok':
      if (!keysOf(v, 't', 'grant_id', 'take_id', 'gen', 'fp', 'lease_s', 'hash', 'blob')) return null
      return isNsId(v.take_id) &&
        isInt(v.gen, 1, Number.MAX_SAFE_INTEGER) &&
        isNsFp(v.fp) &&
        isInt(v.lease_s, 1, NS_LEASE_MAX_S) &&
        isHash(v.hash) &&
        isMessageId(v.blob)
        ? {
            t: 'take_ok',
            grant_id,
            take_id: v.take_id,
            gen: v.gen,
            fp: v.fp,
            lease_s: v.lease_s,
            hash: v.hash,
            blob: v.blob,
          }
        : null
    case 'take_no':
      if (!keysOf(v, 't', 'grant_id', 'take_id', 'code')) return null
      return isNsId(v.take_id) && oneOf(NS_TAKE_NO_CODES, v.code)
        ? { t: 'take_no', grant_id, take_id: v.take_id, code: v.code }
        : null
    case 'revoke': {
      if (!keysOf(v, 't', 'grant_id', 'reason', 'take_id', 'gen')) return null
      if (typeof v.reason !== 'string' || !WORD.test(v.reason)) return null
      const has = Object.hasOwn(v, 'take_id')
      if (has !== Object.hasOwn(v, 'gen')) return null
      if (!has) return { t: 'revoke', grant_id, reason: v.reason }
      return isNsId(v.take_id) && isInt(v.gen, 1, Number.MAX_SAFE_INTEGER)
        ? { t: 'revoke', grant_id, reason: v.reason, take_id: v.take_id, gen: v.gen }
        : null
    }
    case 'return': {
      if (!keysOf(v, 't', 'grant_id', 'take_id', 'gen', 'reason', 'erased', 'take_ids')) return null
      if (!isNsId(v.take_id) || !isInt(v.gen, 1, Number.MAX_SAFE_INTEGER)) return null
      if (!oneOf(NS_RETURN_REASONS, v.reason) || !oneOf(NS_ERASED, v.erased)) return null
      const base = {
        t: 'return' as const,
        grant_id,
        take_id: v.take_id,
        gen: v.gen,
        reason: v.reason,
        erased: v.erased,
      }
      // The list goes with `yes` and with nothing else: it is what `yes` closes.
      if (v.erased !== 'yes') return Object.hasOwn(v, 'take_ids') ? null : base
      const ids = v.take_ids
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_TAKE_IDS || !ids.every(isNsId)) return null
      if (new Set(ids).size !== ids.length || !ids.includes(v.take_id)) return null
      return { ...base, take_ids: [...ids] }
    }
    case 'dead':
      if (!keysOf(v, 't', 'grant_id', 'take_id', 'gen', 'reason')) return null
      return isNsId(v.take_id) &&
        isInt(v.gen, 1, Number.MAX_SAFE_INTEGER) &&
        typeof v.reason === 'string' &&
        WORD.test(v.reason)
        ? { t: 'dead', grant_id, take_id: v.take_id, gen: v.gen, reason: v.reason }
        : null
    default:
      return null
  }
}

/** A message of a peer id's shape is for the envelope's checks; here only for the recipients of a grant. */
export const isNsPeers = (v: unknown, max = 50): v is string[] =>
  Array.isArray(v) && v.length >= 1 && v.length <= max && v.every(isPeerId) && new Set(v).size === v.length

// ---- A's side: a grant and a lease (2.3, 2.6, 2.7, 5.1, 5.2)

export type NsGrantStatus = 'open' | 'revoked' | 'expired'

export interface NsGrant {
  id: string
  account: string
  user: string
  /** The trusted peers the grant went to, fixed at Grant: one added later is not in it. */
  recipients: string[]
  /** A's clock, ms. */
  expiresAt: number
  status: NsGrantStatus
}

/** A whole number from 1 to `max`: NaN and Infinity would make a grant or a lease with no end. */
const whole = (n: number, max: number): boolean => Number.isInteger(n) && n >= 1 && n <= max

export function nsNewGrant(
  id: string,
  account: string,
  user: string,
  recipients: string[],
  now: number,
  ttlS: number,
): NsGrant {
  if (!whole(ttlS, NS_GRANT_MAX_S) || !Number.isFinite(now)) throw new RangeError('ns: a grant of no such length')
  return { id, account, user, recipients: [...recipients], expiresAt: now + ttlS * 1000, status: 'open' }
}

/** A grant as it stands at `now`: past its end it is `expired`; `revoked` stays what it is. */
export const nsGrantAt = (g: NsGrant, now: number): NsGrantStatus =>
  g.status === 'open' && now >= g.expiresAt ? 'expired' : g.status

/** Closes the grant at once and locally; new takes are refused whatever the hub or B does. */
export const nsRevokeGrant = (g: NsGrant): NsGrant => (g.status === 'open' ? { ...g, status: 'revoked' } : g)

export type NsEndWhy = 'revoked' | 'expired' | 'returned' | 'dead' | 'key_changed'

/** A lease: one account+user lent to one peer. Ids and numbers, no values and no `fp`. */
export interface NsLease {
  grantId: string
  account: string
  user: string
  holder: string
  /** The `gen` of the take in force. */
  gen: number
  /** The take id in force. */
  current: string
  /** Every take id a `take_ok` was sent for in this lease, in order. */
  issued: string[]
  /** Those closed: by `erased: yes` (listed), or by `not_written` (own id). */
  closed: string[]
  startedAt: number
  /** A's clock, ms; set by the first take and not moved by a retake. */
  endsAt: number
  ended: { at: number; why: NsEndWhy } | null
  /** 'Revoke and sign out': requested, then confirmed only by the bridge's check of the old copy (2.6). */
  exit: 'none' | 'requested' | 'confirmed'
}

/** Take ids still open: issued and not closed. */
export const nsOpenTakes = (l: NsLease): string[] => l.issued.filter(t => !l.closed.includes(t))

/** Nothing of this lease can still be in a profile as far as A knows: all closed, or the sign-out confirmed. */
export const nsReleased = (l: NsLease): boolean => l.exit === 'confirmed' || nsOpenTakes(l).length === 0

/** The hold of 5.2, whatever its origin: the lease is over and not released. */
export const nsHeld = (l: NsLease): boolean => l.ended !== null && !nsReleased(l)

/** Whether the term is up on A's clock while no end was recorded yet: A records it (`nsEndLease`) before it answers. */
export const nsOverdue = (l: NsLease, now: number): boolean => l.ended === null && now >= l.endsAt

export type NsTakeRefusal = NsTakeNoCode | 'replay'

export type NsTakeCheck = { ok: true; retake: boolean } | { ok: false; code: NsTakeRefusal }

/**
 * Whether A may start a take now, from the state alone (2.3 step 3, 5.1). What the store, the policy
 * and MokuTab say is the caller's. A refusal named `replay` is no answer to send: the take id was
 * used, the message is dropped and logged. It knows only the ids of this lease: remembering every id
 * used under the grant until the grant's end plus 12 h (6.3) is the caller's (the store's `usedTakes`).
 * - grant not open: `revoked` or `expired`, for everyone, the same B included;
 * - not a recipient: `untrusted`;
 * - a take id used in this lease: `replay`;
 * - a live lease of another peer: `leased`; of the same peer under the same grant: the new take replaces the old (`retake`);
 * - a lease that is over and not released, whoever asks, the same B too: `held`.
 * A lease whose term ran out but was not ended yet counts as held: `nsEndLease` first.
 */
export function nsCheckTake(
  grant: NsGrant,
  lease: NsLease | null,
  from: string,
  takeId: string,
  now: number,
): NsTakeCheck {
  const status = nsGrantAt(grant, now)
  if (status !== 'open') return { ok: false, code: status }
  if (!grant.recipients.includes(from)) return { ok: false, code: 'untrusted' }
  if (lease?.issued.includes(takeId)) return { ok: false, code: 'replay' }
  if (!lease) return { ok: true, retake: false }
  if (lease.ended === null && now < lease.endsAt) {
    // A retake is of the same lease only: the same peer under another grant, account or user is not.
    const same = lease.grantId === grant.id && lease.account === grant.account && lease.user === grant.user
    if (lease.holder !== from || !same) return { ok: false, code: 'leased' }
    // A sign-out asked or confirmed is about what was lent then: a new copy would slip past it.
    return lease.exit === 'none' ? { ok: true, retake: true } : { ok: false, code: 'held' }
  }
  return nsReleased(lease) && lease.ended !== null ? { ok: true, retake: false } : { ok: false, code: 'held' }
}

/**
 * A's record that it issued a take (written before `take_ok` goes out, 6.3). A first take starts the
 * lease; a retake by the same peer adds its id and takes over `current` and `gen`, and the end does
 * not move. Anything else is a caller's mistake and throws.
 */
export function nsIssue(
  grant: NsGrant,
  lease: NsLease | null,
  from: string,
  takeId: string,
  gen: number,
  leaseS: number,
  now: number,
): NsLease {
  const check = nsCheckTake(grant, lease, from, takeId, now)
  if (!check.ok) throw new Error(`ns: cannot issue a take: ${check.code}`)
  if (!whole(leaseS, NS_LEASE_MAX_S) || !whole(gen, Number.MAX_SAFE_INTEGER) || !Number.isFinite(now))
    throw new RangeError('ns: a take of no such length or generation')
  if (lease && check.retake) return { ...lease, gen, current: takeId, issued: [...lease.issued, takeId] }
  const endsAt = Math.min(now + leaseS * 1000, grant.expiresAt)
  return {
    grantId: grant.id,
    account: grant.account,
    user: grant.user,
    holder: from,
    gen,
    current: takeId,
    issued: [takeId],
    closed: [],
    startedAt: now,
    endsAt,
    ended: null,
    exit: 'none',
  }
}

/** The lease is over for `why`; the first end stays. The hold follows from what is still open. */
export const nsEndLease = (l: NsLease, why: NsEndWhy, now: number): NsLease =>
  l.ended ? l : { ...l, ended: { at: now, why } }

export type NsReturnResult =
  | { ok: true; lease: NsLease }
  | { ok: false; why: 'sender' | 'grant' | 'gen' | 'stale' | 'unknown_take' | 'list' }

/**
 * A `return` from B (2.5, 6.3). It acts only if it comes from the holder of this grant's lease and names
 * a take id and a `gen` of this lease; otherwise it is dropped (the caller logs it).
 * - `not_written` closes its own take id, any issued one: it is B's word on that id, and a replaced id
 *   that never reached B's profile could be closed in no other way;
 * - `no` and `unknown` are about the take in force: the id of a replaced take is `stale`;
 * - `yes` closes the take ids it lists, and each must be an issued one (`unknown_take` otherwise).
 *   A take id issued and not listed stays open, so the hold stays;
 * - `no` and `unknown` close nothing; the lease is over, the hold stays.
 * - a `yes` for an earlier take closes what it lists; the take in force stays open, and the lease
 *   goes on, unless it is closed already.
 * Every answer but `not_written` over a live lease ends it as returned; `not_written` ends it only
 * when it closes the last open take.
 */
export function nsApplyReturn(l: NsLease, from: string, msg: NsReturnMsg, now: number): NsReturnResult {
  if (from !== l.holder) return { ok: false, why: 'sender' }
  if (msg.grant_id !== l.grantId) return { ok: false, why: 'grant' }
  if (!l.issued.includes(msg.take_id)) return { ok: false, why: 'unknown_take' }
  if (msg.erased === 'not_written') {
    const closed = l.closed.includes(msg.take_id) ? l.closed : [...l.closed, msg.take_id]
    const next = { ...l, closed }
    // Nothing left open: the lease is over, or the account would stay lent to nobody.
    return { ok: true, lease: nsOpenTakes(next).length ? next : nsEndLease(next, 'returned', now) }
  }
  // A retake that never reached B leaves B with the take before it: its `yes` counts, with the `gen`
  // B was given then. That one may be higher than the retake's: the store's count starts again with A.
  // A `yes` for an earlier take removed what was in the profile then: it closes what it lists. While
  // the take in force is open the lease goes on, until B says of that one too, in either order.
  const earlier = msg.take_id !== l.current
  if (earlier && msg.erased !== 'yes') return { ok: false, why: 'stale' }
  if (!earlier && msg.gen !== l.gen) return { ok: false, why: 'gen' }
  if (msg.erased !== 'yes') return { ok: true, lease: nsEndLease(l, returnEnd(msg.reason), now) }
  const listed = msg.take_ids ?? []
  if (!listed.every(t => l.issued.includes(t))) return { ok: false, why: 'unknown_take' }
  if (listed.length === 0) return { ok: false, why: 'list' }
  const closed = [...new Set([...l.closed, ...listed])]
  const next = { ...l, closed }
  const open = earlier && !closed.includes(l.current)
  return { ok: true, lease: open ? next : nsEndLease(next, returnEnd(msg.reason), now) }
}

const returnEnd = (r: NsReturnReason): NsEndWhy =>
  r === 'revoked' ? 'revoked' : r === 'expired' ? 'expired' : r === 'dead_at_recipient' ? 'dead' : 'returned'

/** A asked its bridge to sign out; until the bridge answers the lease stays as it is. */
export const nsRequestExit = (l: NsLease): NsLease => (l.exit === 'none' ? { ...l, exit: 'requested' } : l)

/**
 * The bridge's answer to the sign-out. Only a confirmed sign-out for the `gen` that went to B releases
 * the hold; a failed, unknown or other-`gen` answer changes nothing (2.6). That a confirmation means
 * anything depends on live check 7.1 n 1; if it fails, the caller never reports `confirmed`.
 */
export function nsExitResult(l: NsLease, result: 'confirmed' | 'failed' | 'unknown', gen: number): NsLease {
  if (l.exit !== 'requested') return l
  return result === 'confirmed' && gen === l.gen ? { ...l, exit: 'confirmed' } : l
}

/** A's `dead` message to B: for the take in force, from the lease's owner side; it does not release anything (2.7). */
export const nsDeadMsg = (l: NsLease, reason: string): NsDeadMsg => ({
  t: 'dead',
  grant_id: l.grantId,
  take_id: l.current,
  gen: l.gen,
  reason,
})

// ---- B's side: an offer (2.2, 2.3 steps 7, 2.6)

export interface NsOffer {
  grantId: string
  /** The peer that sent the grant: the only one whose messages for it count. */
  from: string
  account: string
  user: string
  /** B's clock, ms: from the receipt, as the length was told. */
  expiresAt: number
  status: 'open' | 'closed'
  /** The take id B is waiting a `take_ok` for. */
  awaiting: string | null
  /** B's clock when that wait began; it lasts `NS_TAKE_LIFE_S`. */
  awaitingSince?: number
}

export const nsNewOffer = (grant: NsGrantMsg, from: string, now: number): NsOffer => ({
  grantId: grant.grant_id,
  from,
  account: grant.account,
  user: grant.user,
  expiresAt: now + grant.ttl_s * 1000,
  status: 'open',
  awaiting: null,
})

/** B starts a take: one at a time, a new id for each attempt; the offer must be open and not past its end. */
export function nsStartTake(o: NsOffer, takeId: string, now: number): NsOffer | null {
  if (o.status !== 'open' || now >= o.expiresAt || (o.awaiting !== null && !nsWaitOver(o, now))) return null
  return { ...o, awaiting: takeId, awaitingSince: now }
}

/** Whether the wait for a `take_ok` ran past a take's life. */
export const nsWaitOver = (o: NsOffer, now: number): boolean => now - (o.awaitingSince ?? 0) >= NS_TAKE_LIFE_S * 1000

/** The wait for `takeId` is over: the `take_ok` was taken, or none came in time. */
export const nsDoneWait = (o: NsOffer, takeId: string): NsOffer =>
  o.awaiting === takeId ? { ...o, awaiting: null } : o

/** B takes a `take_ok` only from the grant's sender, for the take id it awaits, not one a revoke named. */
export function nsAcceptTakeOk(o: NsOffer, from: string, msg: NsTakeOkMsg, now: number): boolean {
  return (
    !nsWaitOver(o, now) &&
    o.status === 'open' &&
    from === o.from &&
    msg.grant_id === o.grantId &&
    o.awaiting === msg.take_id
  )
}

/** A `take_no` ends the wait for its take id and nothing else. */
export const nsTakeNo = (o: NsOffer, from: string, msg: NsTakeNoMsg): NsOffer =>
  from === o.from && msg.grant_id === o.grantId && o.awaiting === msg.take_id ? { ...o, awaiting: null } : o

/**
 * A revoke (2.6): from the grant's sender, it closes the offer and the wait for a `take_ok`, so a
 * `take_ok` that comes after it, which the hub may deliver late, is not taken. What B holds of an
 * earlier take is for the caller: it erases and answers with a return.
 */
export function nsApplyRevoke(o: NsOffer, from: string, msg: NsRevokeMsg): NsOffer {
  if (from !== o.from || msg.grant_id !== o.grantId) return o
  return { ...o, status: 'closed', awaiting: null }
}

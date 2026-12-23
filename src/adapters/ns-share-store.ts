// The state of NetSuite session sharing on disk (#1343, design 5 and 6.3): `ns-share.json` in the
// state folder, 0600. Grants, leases and offers: ids, counts and times, never a value or a `fp`. It
// is read, changed and written under one lock, and written before anything is sent, so a crash
// between the two loses an attempt and never opens a replay. A file that is there and does not read
// is an error, not an empty state: an empty state would free an account that a hold keeps.
import { existsSync, mkdirSync } from 'node:fs'
import {
  NS_TAKES_PER_GRANT,
  NS_TAKES_PER_HOUR,
  type NsEndWhy,
  type NsGrant,
  type NsLease,
  type NsOffer,
  type NsReturnMsg,
  type NsTakeNoCode,
  type NsTakeRefusal,
  nsApplyReturn,
  nsCheckTake,
  nsEndLease,
  nsExitResult,
  nsHeld,
  nsIssue,
  nsOpenTakes,
  nsReleased,
  nsRequestExit,
  nsRevokeGrant,
} from '../core/ns-share.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { appendNsTransfers, type NsParty, type NsTransfer, readNsTransfers } from './ns-transfers.ts'
import { nsShareFile, stateDir } from './paths.ts'

/** A grant, and every take id seen under it: a replay is refused after the lease it was for is gone. */
/** `boxes`: each recipient's box key as it was at Grant (2.3 step 3, 4.3). */
export type NsGrantRecord = NsGrant & { usedTakes: string[]; boxes?: Record<string, string> }

export interface NsState {
  v: 1
  grants: Record<string, NsGrantRecord>
  /** One lease per account and user, whatever grant it came from: `account\0user`. */
  leases: Record<string, NsLease>
  offers: Record<string, NsOffer>
  /** B's: what it borrowed and may still hold in a profile, by account and user. */
  borrows: Record<string, NsBorrow>
  /** B's returns, by take id, said again when A is back: ids and words, never a value. */
  returns?: Record<string, { to: string; msg: NsReturnMsg; at: number }>
}

/** B's note of one borrowed session: ids, the profile and times, never a value. */
export interface NsBorrow {
  grantId: string
  /** A, the peer the returns go to. */
  from: string
  account: string
  user: string
  gen: number
  /** Every take id of this lease, the current one last. */
  takeIds: string[]
  /** Only takes bound to this profile. Old versions could mix two profiles in one borrow. */
  profileTakeIds?: string[]
  /** The `gen` each of them came with. */
  gens?: Record<string, number>
  /** The takes whose session was not given to MokuTab yet: after a restart they never will be. */
  waiting?: string[]
  /** Why it is being erased, kept until it is shown gone: a restart asks MokuTab again. */
  erase?: NsReturnMsg['reason']
  machine: string
  profile: string
  /** B's clock: the end of the lease as told. */
  endsAt: number
  /** Set when B said it is gone (`yes`, or nothing was written): the publish ban holds 15 min more. */
  clearedAt: number | null
}

/** Grants, offers and released leases are forgotten this long after their end. */
export const NS_KEEP_MS = 12 * 3_600_000
/**
 * B's returns stay longer: A holds the account until it hears one, has no way to say it did, and may be
 * away for days. shortcut: an A away longer than this stays held; an acknowledgement would end that.
 */
export const NS_RETURN_KEEP_MS = 30 * 24 * 3_600_000

export class NsStateError extends Error {
  constructor() {
    super('ns-share.json is there and does not read: nothing is shared until it is mended or moved aside')
  }
}

const leaseKey = (account: string, user: string): string => `${account}\0${user}`

const entries = (v: unknown, ok: (e: Record<string, unknown>) => boolean): boolean =>
  isRecord(v) && Object.values(v).every(e => isRecord(e) && ok(e))
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string')

/** The shape a state must have to be trusted; one entry out of shape and the whole file is refused. */
function isState(v: unknown): v is NsState {
  return (
    isRecord(v) &&
    v.v === 1 &&
    entries(
      v.grants,
      g =>
        typeof g.id === 'string' &&
        typeof g.expiresAt === 'number' &&
        isStrings(g.recipients) &&
        isStrings(g.usedTakes),
    ) &&
    entries(
      v.leases,
      l =>
        typeof l.grantId === 'string' &&
        typeof l.holder === 'string' &&
        typeof l.endsAt === 'number' &&
        isStrings(l.issued) &&
        isStrings(l.closed),
    ) &&
    entries(
      v.offers,
      o => typeof o.grantId === 'string' && typeof o.expiresAt === 'number' && typeof o.status === 'string',
    ) &&
    (v.borrows === undefined ||
      entries(
        v.borrows,
        b =>
          typeof b.grantId === 'string' &&
          typeof b.account === 'string' &&
          isStrings(b.takeIds) &&
          (b.profileTakeIds === undefined || isStrings(b.profileTakeIds)),
      ))
  )
}

const empty = (): NsState => ({ v: 1, grants: {}, leases: {}, offers: {}, borrows: {} })
const own = <T>(r: Record<string, T>, k: string): T | null => (Object.hasOwn(r, k) ? (r[k] as T) : null)

/** A state written before B's side has no borrows. */
const withBorrows = (s: NsState): NsState => ({ ...s, borrows: s.borrows ?? {} })

/** The state as it is, empty while there is no file. Throws NsStateError for one that does not read. */
export function readNsState(): NsState {
  const s = readJson(nsShareFile(), isState)
  if (s) return withBorrows(s)
  if (existsSync(nsShareFile())) throw new NsStateError()
  return empty()
}

/** Reads, changes and saves the state under its lock; what `change` returns beside the state comes back. */
function change<T>(fn: (s: NsState) => { state?: NsState; out: T }): T {
  mkdirSync(stateDir(), { recursive: true })
  let out: T | undefined
  updateJson<NsState>(
    nsShareFile(),
    cur => {
      if (!cur && existsSync(nsShareFile())) throw new NsStateError()
      const r = fn(cur ? withBorrows(cur) : empty())
      out = r.out
      return r.state
    },
    isState,
    { mode: 0o600 },
  )
  return out as T
}

export interface NsWho {
  giver: NsParty
  taker?: NsParty
}

const line = (
  event: NsTransfer['event'],
  at: number,
  who: NsWho,
  about: { grant_id: string; account: string; user: string },
  more: Partial<NsTransfer> = {},
): NsTransfer => ({
  at,
  event,
  grant_id: about.grant_id,
  giver: who.giver,
  ...(who.taker && { taker: who.taker }),
  account: about.account,
  user: about.user,
  ...more,
})

const about = (l: NsLease) => ({ grant_id: l.grantId, account: l.account, user: l.user })

/** `held` or `released` when a change turned a lease into one of them. */
function holdLines(before: NsLease, after: NsLease, at: number, who: NsWho): NsTransfer[] {
  if (!nsHeld(before) && nsHeld(after)) return [line('held', at, who, about(after), { take_id: after.current })]
  if (nsHeld(before) && !nsHeld(after)) return [line('released', at, who, about(after), { take_id: after.current })]
  return []
}

export function nsSaveGrant(grant: NsGrant, who: NsWho, at: number): void {
  change(s => {
    if (own(s.grants, grant.id)) throw new Error('ns: a grant with this id is there already')
    appendNsTransfers([
      line(
        'grant',
        at,
        who,
        { grant_id: grant.id, account: grant.account, user: grant.user },
        { end: grant.expiresAt },
      ),
    ])
    return { state: { ...s, grants: { ...s.grants, [grant.id]: { ...grant, usedTakes: [] } } }, out: undefined }
  })
}

/** `s` with `takeId` remembered under its grant. */
const used = (s: NsState, g: NsGrantRecord, takeId: string): NsState => ({
  ...s,
  grants: { ...s.grants, [g.id]: { ...g, usedTakes: [...g.usedTakes, takeId] } },
})

/** Takes issued per recipient in the last hour, and per grant in all (2.3, #29). */
export function nsRateLimited(grantId: string, from: string, now: number): boolean {
  const takes = readNsTransfers().filter(l => l.event === 'take_ok')
  const hour = takes.filter(l => l.taker?.peer === from && l.at > now - 3_600_000).length
  return hour >= NS_TAKES_PER_HOUR || takes.filter(l => l.grant_id === grantId).length >= NS_TAKES_PER_GRANT
}

export type NsIssued = { ok: true; lease: NsLease } | { ok: false; code: NsTakeRefusal | 'none' }

/**
 * The check of a take and A's record of it in one step under the lock, so of two takes at once only
 * one is issued. The journal line and the state are on disk when it returns `ok`, and only then may
 * `take_ok` go out. A refusal writes a `take_no` line, except a replay, which is no answer.
 */
export function nsIssueTake(
  grantId: string,
  from: string,
  takeId: string,
  gen: number,
  leaseS: number,
  who: NsWho,
  now: number,
): NsIssued {
  return change<NsIssued>(s => {
    const g = own(s.grants, grantId)
    if (!g) return { out: { ok: false, code: 'none' } }
    const key = leaseKey(g.account, g.user)
    const lease = own(s.leases, key)
    const check = g.usedTakes.includes(takeId)
      ? ({ ok: false, code: 'replay' } as const)
      : nsCheckTake(g, lease, from, takeId, now)
    const subject = { grant_id: g.id, account: g.account, user: g.user }
    // A refused id is used up too: the same envelope delivered again, when the reason is gone, issues
    // no lease that nobody waits for.
    const refused = (code: NsTakeNoCode) => {
      appendNsTransfers([line('take_no', now, who, subject, { take_id: takeId, code })])
      return { state: used(s, g, takeId), out: { ok: false as const, code } }
    }
    if (!check.ok) return check.code === 'replay' ? { out: { ok: false, code: check.code } } : refused(check.code)
    // Counted here, under the lock: takes sent at once do not all pass.
    if (nsRateLimited(grantId, from, now)) return refused('rate')
    const next = nsIssue(g, lease, from, takeId, gen, leaseS, now)
    appendNsTransfers([
      line('take_ok', now, who, subject, {
        take_id: takeId,
        lease_s: Math.round((next.endsAt - now) / 1000),
        start: next.startedAt,
        end: next.endsAt,
      }),
    ])
    return {
      state: {
        ...s,
        grants: { ...s.grants, [g.id]: { ...g, usedTakes: [...g.usedTakes, takeId] } },
        leases: { ...s.leases, [key]: next },
      },
      out: { ok: true, lease: next },
    }
  })
}

/** A `return` from B, on the lease it is for; a dropped one changes nothing and says why. */
export function nsReturnIn(from: string, msg: NsReturnMsg, who: NsWho, now: number): { ok: boolean; why?: string } {
  return change<{ ok: boolean; why?: string }>(s => {
    const found = Object.entries(s.leases).find(([, l]) => l.grantId === msg.grant_id && l.issued.includes(msg.take_id))
    if (!found) return { out: { ok: false, why: 'unknown_take' } }
    const [key, lease] = found
    const r = nsApplyReturn(lease, from, msg, now)
    if (!r.ok) return { out: { ok: false, why: r.why } }
    // Said again (B repeats until it is pruned): nothing changes, and it is not written down again.
    if (JSON.stringify(r.lease) === JSON.stringify(lease)) return { out: { ok: true } }
    appendNsTransfers([
      line('return', now, who, about(lease), { take_id: msg.take_id, erased: msg.erased, reason: msg.reason }),
      ...holdLines(lease, r.lease, now, who),
    ])
    return { state: { ...s, leases: { ...s.leases, [key]: r.lease } }, out: { ok: true } }
  })
}

/**
 * Revokes a grant: no new take from it, and its live lease, if any, ends with a hold. Works with the
 * hub down and B away. Returns the lease the revoke ended or found held, for the message to B.
 */
export function nsRevokeIn(grantId: string, who: NsWho, now: number): NsLease | null {
  return change<NsLease | null>(s => {
    const g = own(s.grants, grantId)
    if (!g || g.status === 'revoked') return { out: null }
    const key = leaseKey(g.account, g.user)
    const lease = own(s.leases, key)
    const mine = lease && lease.grantId === grantId ? lease : null
    const ended = mine ? nsEndLease(mine, 'revoked', now) : null
    appendNsTransfers([
      line('revoke', now, who, { grant_id: g.id, account: g.account, user: g.user }),
      ...(mine && ended ? holdLines(mine, ended, now, who) : []),
    ])
    const revoked = { ...nsRevokeGrant(g), usedTakes: g.usedTakes }
    return {
      state: {
        ...s,
        grants: { ...s.grants, [g.id]: revoked },
        leases: ended ? { ...s.leases, [key]: ended } : s.leases,
      },
      out: ended,
    }
  })
}

/** Records the leases whose term ran out as ended and held; returns them, for the messages to B. */
export function nsExpireLeases(who: (l: NsLease) => NsWho, now: number): NsLease[] {
  return change<NsLease[]>(s => {
    const out: NsLease[] = []
    const leases = { ...s.leases }
    const lines: NsTransfer[] = []
    for (const [key, l] of Object.entries(s.leases)) {
      if (l.ended || now < l.endsAt) continue
      const ended = nsEndLease(l, 'expired', now)
      leases[key] = ended
      out.push(ended)
      lines.push(...holdLines(l, ended, now, who(l)))
    }
    if (!out.length) return { out }
    appendNsTransfers(lines)
    return { state: { ...s, leases }, out }
  })
}

/** 'Revoke and sign out': asked, and later what the bridge found (2.6). */
export function nsRequestExitIn(account: string, user: string): void {
  change(s => {
    const key = leaseKey(account, user)
    const l = own(s.leases, key)
    return l
      ? { state: { ...s, leases: { ...s.leases, [key]: nsRequestExit(l) } }, out: undefined }
      : { out: undefined }
  })
}

export function nsExitResultIn(
  account: string,
  user: string,
  result: 'confirmed' | 'failed' | 'unknown',
  gen: number,
  who: NsWho,
  now: number,
): void {
  change(s => {
    const key = leaseKey(account, user)
    const l = own(s.leases, key)
    if (!l) return { out: undefined }
    const next = nsExitResult(l, result, gen)
    if (next === l) return { out: undefined }
    appendNsTransfers(holdLines(l, next, now, who))
    return { state: { ...s, leases: { ...s.leases, [key]: next } }, out: undefined }
  })
}

/** B's offer for a grant, kept and changed by `fn` (null from `fn` leaves it). */
export function nsChangeOffer(grantId: string, fn: (o: NsOffer | null) => NsOffer | null): NsOffer | null {
  return change<NsOffer | null>(s => {
    const cur = own(s.offers, grantId)
    const next = fn(cur)
    return next && next !== cur
      ? { state: { ...s, offers: { ...s.offers, [grantId]: next } }, out: next }
      : { out: cur }
  })
}

/**
 * Forgets what is over: a grant and an offer 12 h after their end, a released lease 12 h after its
 * term. A lease that is not released is never forgotten, nor is its grant: that is the hold.
 */
export function nsPrune(now: number): void {
  change(s => {
    const leases = Object.fromEntries(
      Object.entries(s.leases).filter(([, l]) => !(l.ended && nsReleased(l) && now >= l.endsAt + NS_KEEP_MS)),
    )
    const holding = new Set(
      Object.values(leases)
        .filter(l => nsOpenTakes(l).length > 0)
        .map(l => l.grantId),
    )
    const grants = Object.fromEntries(
      Object.entries(s.grants).filter(([id, g]) => holding.has(id) || now < g.expiresAt + NS_KEEP_MS),
    )
    const offers = Object.fromEntries(Object.entries(s.offers).filter(([, o]) => now < o.expiresAt + NS_KEEP_MS))
    // A borrow not cleared is kept: B may still hold the session in a profile.
    const borrows = Object.fromEntries(
      Object.entries(s.borrows).filter(([, b]) => b.clearedAt === null || now < b.clearedAt + NS_KEEP_MS),
    )
    const returns = Object.fromEntries(
      Object.entries(s.returns ?? {}).filter(([, r]) => now < r.at + NS_RETURN_KEEP_MS),
    )
    const same =
      Object.keys(leases).length === Object.keys(s.leases).length &&
      Object.keys(grants).length === Object.keys(s.grants).length &&
      Object.keys(offers).length === Object.keys(s.offers).length &&
      Object.keys(borrows).length === Object.keys(s.borrows).length &&
      Object.keys(returns).length === Object.keys(s.returns ?? {}).length
    return same
      ? { out: undefined }
      : { state: { ...s, leases, grants, offers, borrows, ...(s.returns && { returns }) }, out: undefined }
  })
}

/** A take_no that never reached the check under the lock: its line in the journal, and the id used up. */
export function nsLogRefusal(grantId: string, takeId: string, code: string, who: NsWho, now: number): void {
  change(s => {
    const g = own(s.grants, grantId)
    if (!g) return { out: undefined }
    appendNsTransfers([
      line('take_no', now, who, { grant_id: g.id, account: g.account, user: g.user }, { take_id: takeId, code }),
    ])
    return g.usedTakes.includes(takeId) ? { out: undefined } : { state: used(s, g, takeId), out: undefined }
  })
}

/**
 * A take A recorded and then did not send (the blob did not go up, the grant was revoked meanwhile):
 * A knows nothing of it reached B, so it closes that id itself. With nothing left open the lease ends
 * as returned and is free.
 */
export function nsVoidTake(account: string, user: string, takeId: string, who: NsWho, now: number): void {
  change(s => {
    const key = leaseKey(account, user)
    const l = own(s.leases, key)
    if (!l?.issued.includes(takeId)) return { out: undefined }
    const closed = l.closed.includes(takeId) ? l.closed : [...l.closed, takeId]
    let next: NsLease = { ...l, closed }
    if (nsReleased(next)) next = nsEndLease(next, 'returned', now)
    appendNsTransfers([
      line('return', now, who, about(l), { take_id: takeId, erased: 'not_written', reason: 'not_sent' }),
    ])
    return { state: { ...s, leases: { ...s.leases, [key]: next } }, out: undefined }
  })
}

/** Ends a lease for `why` (the session died, or changed); the hold stays. The ended lease, or null. */
export function nsEndLeaseIn(account: string, user: string, why: NsEndWhy, who: NsWho, now: number): NsLease | null {
  return change<NsLease | null>(s => {
    const key = leaseKey(account, user)
    const l = own(s.leases, key)
    if (!l || l.ended) return { out: null }
    const ended = nsEndLease(l, why, now)
    appendNsTransfers([
      line(why === 'dead' ? 'dead' : 'revoke', now, who, about(l), { take_id: l.current }),
      ...holdLines(l, ended, now, who),
    ])
    return { state: { ...s, leases: { ...s.leases, [key]: ended } }, out: ended }
  })
}

/** The publish ban outlasts the clearing by this (4.4). */
export const NS_BORROW_BAN_MS = 15 * 60_000

/** B's borrow of (account, user), or null. */
export const nsBorrowOf = (s: NsState, account: string, user: string): NsBorrow | null =>
  own(s.borrows, leaseKey(account, user))

/** Records a take B accepted, before anything of it can reach a profile: the ban starts here. */
export function nsSaveBorrow(b: Omit<NsBorrow, 'takeIds' | 'clearedAt'>, takeId: string): void {
  change(s => {
    const key = leaseKey(b.account, b.user)
    const cur = own(s.borrows, key)
    const before = cur && cur.grantId === b.grantId && cur.clearedAt === null ? cur.takeIds : []
    const gens = { ...(before.length ? cur?.gens : undefined), [takeId]: b.gen }
    const waiting = [...(before.length ? (cur?.waiting ?? []) : []), takeId]
    const takeIds = [...before.filter(t => t !== takeId), takeId]
    const same = cur && cur.machine === b.machine && cur.profile === b.profile
    const known = same ? cur.profileTakeIds : undefined
    const profileTakeIds = takeIds.filter(t => t === takeId || known?.includes(t))
    const next: NsBorrow = { ...b, takeIds, profileTakeIds, gens, waiting, clearedAt: null }
    return { state: { ...s, borrows: { ...s.borrows, [key]: next } }, out: undefined }
  })
}

/**
 * A take that never reached the profile leaves the borrow, and the take before it is the one in
 * force again; with no other, the borrow is cleared.
 */
export function nsDropBorrowTake(account: string, user: string, takeId: string, now: number): void {
  change(s => {
    const key = leaseKey(account, user)
    const b = own(s.borrows, key)
    if (!b || b.clearedAt !== null || !b.takeIds.includes(takeId)) return { out: undefined }
    const takeIds = b.takeIds.filter(t => t !== takeId)
    const last = takeIds.at(-1)
    // In a pre-upgrade borrow only the last take is known to belong to the stored
    // profile. Dropping it must never move that assumption back to an older take.
    const profileTakeIds = (b.profileTakeIds ?? b.takeIds.slice(-1)).filter(t => t !== takeId)
    const next: NsBorrow = last
      ? { ...b, takeIds, profileTakeIds, gen: b.gens?.[last] ?? b.gen }
      : { ...b, clearedAt: now }
    return { state: { ...s, borrows: { ...s.borrows, [key]: next } }, out: undefined }
  })
}

/** The borrow is to be erased for `reason`: written before MokuTab is asked. The first reason stays. */
export function nsWantErase(account: string, user: string, reason: NsReturnMsg['reason']): void {
  change(s => {
    const key = leaseKey(account, user)
    const b = own(s.borrows, key)
    if (!b || b.clearedAt !== null || b.erase) return { out: undefined }
    return { state: { ...s, borrows: { ...s.borrows, [key]: { ...b, erase: reason } } }, out: undefined }
  })
}

/** The session of a take goes to MokuTab now: written first, so that a restart does not call it unwritten. */
export function nsGivenTake(account: string, user: string, takeId: string): void {
  change(s => {
    const key = leaseKey(account, user)
    const b = own(s.borrows, key)
    if (!b?.waiting?.includes(takeId)) return { out: undefined }
    const next = { ...b, waiting: b.waiting.filter(t => t !== takeId) }
    return { state: { ...s, borrows: { ...s.borrows, [key]: next } }, out: undefined }
  })
}

/** B's word that the session is gone from its profile (`yes`) or never got there: the ban ends 15 min later. */
export function nsClearBorrow(account: string, user: string, now: number): void {
  change(s => {
    const key = leaseKey(account, user)
    const b = own(s.borrows, key)
    if (!b || b.clearedAt !== null) return { out: undefined }
    return { state: { ...s, borrows: { ...s.borrows, [key]: { ...b, clearedAt: now } } }, out: undefined }
  })
}

/**
 * Whether B's own store must not take a publish of (account, user): it is borrowed and not yet shown
 * gone, or within 15 minutes of that. A new JSESSIONID does not lift it (4.4). A state that does not
 * read bans every publish: the board cannot tell what it borrowed.
 */
export function nsBorrowBans(account: string, user: string | null, now: number): boolean {
  let borrows: NsBorrow[]
  try {
    const s = readNsState()
    // A publish that names no user may be the borrowed one: any borrow of the account bans it.
    borrows = user
      ? [nsBorrowOf(s, account, user)].filter(b => b !== null)
      : Object.values(s.borrows).filter(b => b.account === account)
  } catch {
    return true
  }
  return borrows.some(b => b.clearedAt === null || now < b.clearedAt + NS_BORROW_BAN_MS)
}

/** Records a return B sends, so that a restart does not lose it while A is away. */
export function nsSaveReturn(to: string, msg: NsReturnMsg, at: number): void {
  change(s => ({
    state: { ...s, returns: { ...s.returns, [msg.take_id]: { to, msg, at } } },
    out: undefined,
  }))
}

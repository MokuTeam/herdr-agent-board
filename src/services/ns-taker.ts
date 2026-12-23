// B's side of NetSuite session sharing (#1343, design 2.2 to 2.8 and 6.2): the offers, a take, the
// session held sealed for two minutes, MokuTab's one-time key and the person's confirmation, the
// entry given once, erase and return, and what the hub being away does. The hub and the bridge are
// reached through `deps`. The passkey on Take and Confirm is the route's (PR 8).

import {
  type NsBorrow,
  nsBorrowOf,
  nsChangeOffer,
  nsClearBorrow,
  nsDropBorrowTake,
  nsGivenTake,
  nsSaveBorrow,
  nsSaveReturn,
  nsWantErase,
  readNsState,
} from '../adapters/ns-share-store.ts'
import { appendNsTransfers, type NsTransfer } from '../adapters/ns-transfers.ts'
import { type NsCipher, nsCode, nsPubOf, nsSealEntry } from '../core/ns-entry.ts'
import { NS_TTL_S, type NsBlobAbout, openNsBlob } from '../core/ns-seal.ts'
import { type NsWhere, nsAccount, nsUser } from '../core/ns-sessions.ts'
import {
  type NsErased,
  type NsMsg,
  type NsReturnMsg,
  type NsReturnReason,
  type NsRevokeMsg,
  type NsTakeOkMsg,
  nsAcceptTakeOk,
  nsApplyRevoke,
  nsDoneWait,
  nsNewOffer,
  nsStartTake,
  nsTakeNo,
} from '../core/ns-share.ts'
import { b64u } from '../core/team.ts'
import type { BoxKeyPair } from '../core/team-box.ts'
import type { NsJobs } from './ns-jobs.ts'
import type { NsPeer } from './ns-owner.ts'

/** What a take that reaches no import waits, in all (2.3 step 9). */
export const NS_HOLD_MS = 120_000
/** How long after an erase that did not show the session gone it is asked again. */
export const NS_ERASE_AGAIN_MS = 5 * 60_000
/** Refusals of a key or an entry that close a take (4.5). */
export const NS_KEY_ERRORS = 5
/** A MokuTab must say it can do both, else the profile is too old for a take (6.4). */
const NEEDED = ['erase', 'import']

export interface NsTakerDeps {
  jobs: NsJobs
  me(): { peer: string; name: string; box: BoxKeyPair } | null
  peers(): NsPeer[]
  send(to: NsPeer, msg: NsMsg, ttlS: number): Promise<boolean>
  getBlob(id: string, hash: string): Promise<Uint8Array | null>
  /** What the profile's MokuTab last said it can do, and only if it polled lately. */
  capsOf(where: NsWhere): readonly string[]
  now(): number
  randomId(): string
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  log(line: string): void
}

interface Held {
  takeId: string
  grantId: string
  from: string
  where: NsWhere
  /** Sealed still: the values are read out only to seal them to the popup's key. */
  blob?: Uint8Array | undefined
  hash?: string
  about?: NsBlobAbout
  pub?: Uint8Array<ArrayBuffer>
  confirmed: boolean
  given: boolean
  errors: number
  timer: unknown
  /** When the hold above ends, on this clock: said to MokuTab, whose popup code must not outlive it. */
  until: number
}

export type NsTakeStart =
  | { ok: true; take_id: string }
  | { ok: false; why: 'offer' | 'profile' | 'offline' | 'busy' | 'borrowed' }
export type NsKeyResult = 'ok' | 'key_invalid'
export type NsEntryResult = { ok: true; cipher: NsCipher; gen: number } | { ok: false; code: 'key_invalid' | 'none' }
export interface NsPending {
  take_id: string
  grant_id: string
  account: string
  user: string
  ready: boolean
  expires_in_ms: number
}

export function createNsTaker(d: NsTakerDeps) {
  /** Takes under way, in memory only: a restart loses them, and then B answers `unknown` (2.8). */
  const held = new Map<string, Held>()

  const peerOf = (id: string): NsPeer | null => d.peers().find(p => p.peer === id) ?? null

  const journal = (event: NsTransfer['event'], grantId: string, from: string, more: Partial<NsTransfer> = {}): void => {
    const o = readNsState().offers[grantId]
    const me = d.me()
    appendNsTransfers([
      {
        at: d.now(),
        event,
        grant_id: grantId,
        giver: { peer: from, name: peerOf(from)?.name ?? from.slice(0, 8) },
        taker: { peer: me?.peer ?? '', name: me?.name ?? '' },
        account: o?.account ?? '',
        user: o?.user ?? '',
        ...more,
      },
    ])
  }

  async function sendReturn(to: string, msg: NsReturnMsg): Promise<void> {
    const before = readNsState().returns?.[msg.take_id]?.msg
    nsSaveReturn(to, msg, d.now())
    // MokuTab repeats until it is answered: what says nothing new is not written down again.
    if (before?.erased !== msg.erased || before.reason !== msg.reason)
      journal('return', msg.grant_id, to, { take_id: msg.take_id, erased: msg.erased, reason: msg.reason })
    const peer = peerOf(to)
    if (peer) await d.send(peer, msg, NS_TTL_S.return)
  }

  const drop = (h: Held): void => {
    d.clearTimeout(h.timer)
    held.delete(h.takeId)
    const o = readNsState().offers[h.grantId]
    if (o?.awaiting === h.takeId) nsChangeOffer(h.grantId, c => (c ? { ...c, awaiting: null } : null))
  }

  /** A take that ends before an import: nothing is in the profile for this id, or nothing is known. */
  async function giveUp(
    h: Held,
    erased: NsErased,
    reason: NsReturnReason = 'not_imported',
    knownGen?: number,
  ): Promise<void> {
    drop(h)
    const o = readNsState().offers[h.grantId]
    if (!o) return
    // Without a `take_ok` there is no gen; A does not look at it for `not_written`, its own id only.
    const gen = h.about?.gen ?? knownGen ?? 1
    // The ban lifts only when no earlier take of this borrow may still be in the profile.
    if (erased === 'not_written') nsDropBorrowTake(o.account, o.user, h.takeId, d.now())
    await sendReturn(h.from, { t: 'return', grant_id: h.grantId, take_id: h.takeId, gen, reason, erased })
  }

  /**
   * Whether this account+user is still borrowed under another grant or in another profile: one borrow
   * is kept, not two, and an erase would be asked of the last profile only.
   */
  function heldElsewhere(account: string, user: string, grantId: string, where: NsWhere): boolean {
    const b = nsBorrowOf(readNsState(), account, user)
    if (!b || b.clearedAt !== null) return false
    return !!b.erase || b.grantId !== grantId || b.machine !== where.machine || b.profile !== where.profile
  }

  async function take(grantId: string, where: NsWhere): Promise<NsTakeStart> {
    const o = readNsState().offers[grantId]
    if (!o) return { ok: false, why: 'offer' }
    const to = peerOf(o.from)
    if (!to || !d.me()) return { ok: false, why: 'offline' }
    if (heldElsewhere(o.account, o.user, grantId, where)) return { ok: false, why: 'borrowed' }
    if (!NEEDED.every(c => d.capsOf(where).includes(c))) return { ok: false, why: 'profile' }
    const takeId = d.randomId()
    const started = nsStartTake(o, takeId, d.now())
    if (!started) return { ok: false, why: o.awaiting ? 'busy' : 'offer' }
    nsChangeOffer(grantId, () => started)
    const h: Held = {
      takeId,
      grantId,
      from: o.from,
      where,
      confirmed: false,
      given: false,
      errors: 0,
      timer: undefined,
      until: d.now() + NS_HOLD_MS,
    }
    h.timer = d.setTimeout(() => void giveUp(h, h.given ? 'unknown' : 'not_written'), NS_HOLD_MS)
    held.set(takeId, h)
    const nonce = d.randomId().padEnd(16, '0').slice(0, 64)
    if (!(await d.send(to, { t: 'take', grant_id: grantId, take_id: takeId, nonce }, NS_TTL_S.take))) {
      drop(h)
      return { ok: false, why: 'offline' }
    }
    return { ok: true, take_id: takeId }
  }

  /** The `take_ok`: only for the awaited id, from the grant's sender; the blob's hash, key, and words checked. */
  const borrowed = (takeId: string): boolean =>
    Object.values(readNsState().borrows).some(b => b.takeIds.includes(takeId))

  /** A take of A's that B holds nothing of: said, so that A does not wait for it until the term. */
  async function neverHad(from: string, grantId: string, takeId: string, gen: number): Promise<void> {
    const msg = { grant_id: grantId, take_id: takeId, gen, reason: 'not_imported', erased: 'not_written' } as const
    await sendReturn(from, { t: 'return', ...msg })
  }

  async function takeOk(from: string, msg: NsTakeOkMsg): Promise<void> {
    const o = readNsState().offers[msg.grant_id]
    const h = held.get(msg.take_id)
    const me = d.me()
    if (!o || !h || !me || !nsAcceptTakeOk(o, from, msg, d.now())) {
      d.log('ns: dropped a take_ok that was not awaited')
      // Late, after its take was given up: nothing of it is here.
      if (o && o.from === from && !h && !borrowed(msg.take_id)) await neverHad(from, msg.grant_id, msg.take_id, msg.gen)
      return
    }
    const about: NsBlobAbout = {
      from,
      grant_id: msg.grant_id,
      take_id: msg.take_id,
      account: o.account,
      user: o.user,
      fp: msg.fp,
      gen: msg.gen,
      lease_s: msg.lease_s,
    }
    h.about = about
    const blob = await d.getBlob(msg.blob, msg.hash)
    if (!held.has(h.takeId)) return
    const plain = blob && (await openPlain(blob, msg.hash, about))
    if (!plain || !held.has(h.takeId)) return void (await giveUp(h, 'not_written'))
    // Another offer of the same session may have got there first.
    if (heldElsewhere(o.account, o.user, msg.grant_id, h.where)) return void (await giveUp(h, 'not_written'))
    h.blob = blob as Uint8Array
    h.hash = msg.hash
    nsSaveBorrow(
      {
        grantId: msg.grant_id,
        from,
        account: o.account,
        user: o.user,
        gen: msg.gen,
        machine: h.where.machine,
        profile: h.where.profile,
        endsAt: d.now() + msg.lease_s * 1000,
      },
      msg.take_id,
    )
    nsChangeOffer(msg.grant_id, c => (c ? { ...c, awaiting: null } : null))
  }

  /**
   * The plain session of a blob, or null. The hash before anything is decrypted; then what is inside
   * must say the grant's account and user and the take_ok's fp, gen and length. The store's account
   * and user are compared as the store keys them.
   */
  async function openPlain(blob: Uint8Array, hash: string, about: NsBlobAbout): Promise<Uint8Array | null> {
    const me = d.me()
    if (!me) return null
    const opened = await openNsBlob(blob, hash, { peer: me.peer, box: me.box }, about)
    if (!opened.ok) return null
    try {
      const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(opened.plain)) as Record<string, unknown>
      return nsAccount(v.account) === about.account &&
        nsUser(v.user) === about.user &&
        v.fp === about.fp &&
        v.gen === about.gen &&
        v.lease_s === about.lease_s &&
        Array.isArray(v.cookies) &&
        v.cookies.length > 0
        ? opened.plain
        : null
    } catch {
      return null
    }
  }

  const bad = async (h: Held): Promise<'key_invalid'> => {
    h.errors += 1
    if (h.errors >= NS_KEY_ERRORS) await giveUp(h, 'not_written')
    return 'key_invalid'
  }

  /** The popup's one-time key. The first is kept; another for the same take closes it (6.2). */
  async function postKey(where: NsWhere, takeId: string, pub: unknown): Promise<NsKeyResult> {
    const h = held.get(takeId)
    if (!h || h.where.machine !== where.machine || h.where.profile !== where.profile) return 'key_invalid'
    const key = nsPubOf(pub)
    if (!key) return bad(h)
    if (h.pub) {
      if (h.pub.every((x, i) => x === key[i])) return 'ok'
      await giveUp(h, h.given ? 'unknown' : 'not_written')
      return 'key_invalid'
    }
    h.pub = key
    return 'ok'
  }

  /** What the page shows for a take: the code of the key it was given. */
  async function code(takeId: string): Promise<string | null> {
    const h = held.get(takeId)
    return h?.pub ? nsCode(takeId, h.pub) : null
  }

  /** The person compared the codes and passed the passkey; only then is the take ready for MokuTab. */
  function confirm(takeId: string, pub: string): boolean {
    const h = held.get(takeId)
    // `pub` is the key whose code the person was shown: a key that came after it confirms nothing.
    if (!h?.pub || !h.blob || h.given || b64u(h.pub) !== pub) return false
    h.confirmed = true
    return true
  }

  function pending(where: NsWhere): NsPending[] {
    const s = readNsState()
    return [...held.values()]
      .filter(h => h.where.machine === where.machine && h.where.profile === where.profile)
      .flatMap(h => {
        const o = s.offers[h.grantId]
        return o
          ? [
              {
                take_id: h.takeId,
                grant_id: h.grantId,
                account: o.account,
                user: o.user,
                ready: !!h.blob && h.confirmed,
                expires_in_ms: Math.max(0, h.until - d.now()),
              },
            ]
          : []
      })
  }

  /** The takes under way, for the page: `pub` is what the page computes the code from. */
  function takes(): {
    take_id: string
    account: string
    user: string
    machine: string
    profile: string
    confirmed: boolean
    pub?: string
  }[] {
    const s = readNsState()
    return [...held.values()].flatMap(h => {
      const o = s.offers[h.grantId]
      if (!o || h.given) return []
      const { machine, profile } = h.where
      const pub = h.pub && h.blob ? b64u(h.pub) : undefined
      return [
        {
          take_id: h.takeId,
          account: o.account,
          user: o.user,
          machine,
          profile,
          confirmed: h.confirmed,
          ...(pub && { pub }),
        },
      ]
    })
  }

  /** The session, once, sealed to the popup's key: only for a confirmed take of this profile. */
  async function entry(where: NsWhere, takeId: string): Promise<NsEntryResult> {
    const h = held.get(takeId)
    if (!h || h.where.machine !== where.machine || h.where.profile !== where.profile) return { ok: false, code: 'none' }
    if (!h.blob || !h.pub || !h.about || !h.hash || !h.confirmed || h.given) return { ok: false, code: await bad(h) }
    // Marked before the first await: two calls at once get one answer.
    h.given = true
    const plain = await openPlain(h.blob, h.hash, h.about)
    if (!plain) {
      await giveUp(h, 'not_written')
      return { ok: false, code: 'none' }
    }
    const cipher = await nsSealEntry(takeId, h.pub, plain)
    // Ended while it was sealed (the two minutes, another key, a report): it is not given, so that
    // what was said of it, or what a later tick says (`not_written`), stays true.
    if (held.get(takeId) !== h) return { ok: false, code: 'none' }
    const gen = h.about.gen
    const o = readNsState().offers[h.grantId]
    if (o) nsGivenTake(o.account, o.user, takeId)
    // Given: the two minutes are over for it. What MokuTab does with it comes as a return.
    h.blob = undefined
    drop(h)
    return { ok: true, cipher, gen }
  }

  /** The `gen` B was given with a take, for a report that carries none. */
  function genOf(grantId: string, takeId: string): number | null {
    const b = Object.values(readNsState().borrows).find(x => x.grantId === grantId && x.takeIds.includes(takeId))
    return b ? (b.gens?.[takeId] ?? b.gen) : null
  }

  /**
   * The takes of a borrow that a `yes` did not name: the borrow stays for them, so the `yes` is not
   * answered as done, and MokuTab keeps its marker and says it again with them. A take still waiting
   * is not one: it is ended here, `not_written`.
   */
  function openTakes(grantId: string, listed: readonly unknown[]): string[] {
    return openBorrows(grantId).flatMap(b =>
      b.takeIds.filter(t => !listed.includes(t) && !waitingOf(grantId).some(h => h.takeId === t)),
    )
  }

  /** What MokuTab says after an import was refused or a lease ended on its side (2.5). */
  async function returned(msg: Omit<NsReturnMsg, 't'>): Promise<boolean> {
    // By the borrow itself: its offer may be gone while B still holds the session. A `yes` removed
    // every cookie, so it is for the borrow any listed id belongs to: the one id it names may be a
    // retake dropped since (`not_written`), or carry the `gen` of another.
    const listed = msg.erased === 'yes' ? (msg.take_ids ?? []) : []
    let b = Object.values(readNsState().borrows).find(
      x => x.grantId === msg.grant_id && (x.takeIds.includes(msg.take_id) || listed.some(t => x.takeIds.includes(t))),
    )
    if (!b) return false
    if (msg.erased !== 'yes' && msg.gen !== b.gen && msg.gen !== b.gens?.[msg.take_id]) return false
    await dropWaiting(b, msg.take_id)
    await dropLost(b)
    b = nsBorrowOf(readNsState(), b.account, b.user) ?? b
    const h = held.get(msg.take_id)
    if (h) drop(h)
    // A `yes` removed every cookie of the account's host in the profile; `not_written` only its own id.
    const all = msg.erased === 'yes' && b.takeIds.every(t => msg.take_ids?.includes(t))
    if (all) nsClearBorrow(b.account, b.user, d.now())
    else if (msg.erased === 'not_written') nsDropBorrowTake(b.account, b.user, msg.take_id, d.now())
    // A refuses a list naming a take it did not issue under this lease, and MokuTab's marker may still
    // hold the id of an earlier one (its return's answer was lost): only this borrow's ids go.
    const ours = msg.take_ids?.filter(t => b.takeIds.includes(t))
    // A takes a return for the take in force: a list that covers the borrow is said for its last one,
    // whichever MokuTab named; a `yes` that does not, for the last one it lists, with B's own `gen`.
    const ids = b.takeIds
    const last = (all ? ids.at(-1) : (listed.findLast(t => ids.includes(t)) ?? msg.take_id)) as string
    const named = msg.erased === 'yes' ? { take_id: last, gen: b.gens?.[last] ?? b.gen } : {}
    await sendReturn(b.from, { t: 'return', ...msg, ...named, ...(ours && { take_ids: ours }) })
    return true
  }

  /** The takes of the grant under way, those whose `take_ok` has not come among them. */
  const waitingOf = (grantId: string, keep?: string): Held[] =>
    [...held.values()].filter(x => x.takeId !== keep && !x.given && x.grantId === grantId)

  /** A take not yet given never reaches the profile once the borrow is being ended: said first. */
  async function dropWaiting(b: NsBorrow, keep?: string): Promise<void> {
    for (const h of waitingOf(b.grantId, keep)) await giveUp(h, 'not_written')
  }

  /** Waiting on disk and not held in memory: a restart came between `take_ok` and the entry. */
  async function dropLost(b: NsBorrow): Promise<void> {
    for (const takeId of b.waiting ?? []) {
      if (held.has(takeId) || !nsBorrowOf(readNsState(), b.account, b.user)?.takeIds.includes(takeId)) continue
      nsDropBorrowTake(b.account, b.user, takeId, d.now())
      await neverHad(b.from, b.grantId, takeId, b.gens?.[takeId] ?? b.gen)
    }
  }

  /**
   * When each borrow was last asked to be erased; Infinity while the job waits for its answer. By
   * grant and profile too: a job a closed Chrome never takes does not stop a later borrow's.
   */
  const asked = new Map<string, number>()
  const askedKey = (b: NsBorrow): string => [b.account, b.user, b.grantId, b.machine, b.profile].join('\0')

  /** Asks MokuTab to erase what a borrow put in its profile, and reports what it found. One job at a time. */
  async function erase(b: NsBorrow, reason: NsReturnReason): Promise<void> {
    // On disk first: a Return pressed with Chrome closed is still asked after a restart.
    nsWantErase(b.account, b.user, reason)
    const key = askedKey(b)
    if (asked.get(key) === Number.POSITIVE_INFINITY) return
    asked.set(key, Number.POSITIVE_INFINITY)
    // Awaited only when there is something to say: the erase job goes out at once otherwise.
    if (waitingOf(b.grantId).length) await dropWaiting(b)
    const r = await d.jobs.erase({ machine: b.machine, profile: b.profile }, b.account, b.grantId)
    if (!r) return
    asked.set(key, d.now())
    const now = nsBorrowOf(readNsState(), b.account, b.user)
    // An answer of an earlier borrow says nothing of the one there is now.
    if (!now || now.clearedAt !== null || askedKey(now) !== key) return
    // A restart after entry but before the marker leaves no id at the bridge. Its answer
    // covers only takes already given to the profile when this job was issued.
    if (r.erased === 'not_written') {
      const scoped = b.profileTakeIds ?? b.takeIds.slice(-1)
      for (const id of b.takeIds) {
        if (!scoped.includes(id) || b.waiting?.includes(id) || !now.takeIds.includes(id)) continue
        await returned({
          grant_id: b.grantId,
          take_id: id,
          gen: b.gens?.[id] ?? b.gen,
          reason,
          erased: 'not_written',
        })
      }
      return
    }
    // With `yes`, the take in force is the last MokuTab knows of; its list must hold the one named.
    const takeId = r.takeIds.findLast(t => now.takeIds.includes(t)) ?? (now.takeIds.at(-1) as string)
    const msg = { grant_id: b.grantId, take_id: takeId, gen: now.gens?.[takeId] ?? now.gen, reason }
    await returned({ ...msg, erased: r.erased, ...(r.erased === 'yes' && { take_ids: r.takeIds }) })
  }

  const openBorrows = (grantId: string): NsBorrow[] =>
    Object.values(readNsState().borrows).filter(b => b.grantId === grantId && b.clearedAt === null)

  /** A grant, a take's answer, a revoke or a dead session from A. */
  async function onMessage(from: string, msg: NsMsg): Promise<void> {
    if (msg.t === 'grant') {
      nsChangeOffer(msg.grant_id, cur => {
        // A grant closed here stays closed: an old envelope does not bring it back (2.2).
        if (cur)
          return cur.from === from && cur.status === 'open' ? { ...cur, expiresAt: d.now() + msg.ttl_s * 1000 } : cur
        return nsNewOffer(msg, from, d.now())
      })
      return
    }
    if (msg.t === 'take_ok') return takeOk(from, msg)
    if (msg.t === 'take_no') {
      nsChangeOffer(msg.grant_id, o => (o ? nsTakeNo(o, from, msg) : null))
      const h = held.get(msg.take_id)
      if (h && h.from === from) drop(h)
      journal('take_no', msg.grant_id, from, { take_id: msg.take_id, code: msg.code })
      return
    }
    if (msg.t === 'revoke') return revoked(from, msg)
    if (msg.t === 'dead') {
      const o = readNsState().offers[msg.grant_id]
      if (!o || o.from !== from) return
      for (const b of openBorrows(msg.grant_id)) if (b.takeIds.includes(msg.take_id)) void erase(b, 'dead_at_recipient')
    }
  }

  async function revoked(from: string, msg: NsRevokeMsg): Promise<void> {
    const o = readNsState().offers[msg.grant_id]
    if (!o || o.from !== from) return
    nsChangeOffer(msg.grant_id, c => (c ? nsApplyRevoke(c, from, msg) : null))
    const waiting = [...held.values()].filter(x => x.grantId === msg.grant_id && !x.given)
    for (const h of waiting) await giveUp(h, 'not_written', 'revoked', msg.gen)
    // The take A names, which B neither holds nor waits for: its `take_ok` was lost.
    const named = msg.take_id
    if (named && msg.gen !== undefined && !waiting.some(h => h.takeId === named) && !borrowed(named))
      await neverHad(from, msg.grant_id, named, msg.gen)
    // A says a revoke again until it is answered for: written down when it closes the offer.
    if (o.status === 'open') journal('revoke', msg.grant_id, from, { reason: msg.reason })
    const reason: NsReturnReason = msg.reason === 'expired' ? 'expired' : 'revoked'
    for (const b of openBorrows(msg.grant_id)) void erase(b, reason)
  }

  /** The person's Return button (2.5). */
  function giveBack(grantId: string): boolean {
    const open = openBorrows(grantId)
    for (const b of open) void erase(b, 'returned')
    return open.length > 0
  }

  /**
   * The clock: what a restart left unsaid is said, and what ran out, was revoked or was asked to be
   * erased and is not shown gone is erased, again after a while if the answer was not `yes` (a revoke
   * may find an import still under way).
   */
  function tick(): void {
    const s = readNsState()
    // A take asked for and not held: a restart came before its `take_ok`, which will not be taken.
    for (const o of Object.values(s.offers)) {
      const takeId = o.awaiting
      if (!takeId || held.has(takeId) || borrowed(takeId)) continue
      nsChangeOffer(o.grantId, c => (c ? nsDoneWait(c, takeId) : null))
      void neverHad(o.from, o.grantId, takeId, 1)
    }
    for (const b of Object.values(s.borrows)) {
      if (b.clearedAt !== null) continue
      void dropLost(b)
      if (nsBorrowOf(readNsState(), b.account, b.user)?.clearedAt !== null) continue
      const over = d.now() >= b.endsAt
      const closed = s.offers[b.grantId]?.status === 'closed'
      const why = b.erase ?? (over ? 'expired' : closed ? 'revoked' : null)
      if (why && d.now() - (asked.get(askedKey(b)) ?? 0) >= NS_ERASE_AGAIN_MS) void erase(b, why)
    }
  }

  /** A is back: what it may not have heard is said again (2.8). */
  async function peerOnline(id: string): Promise<void> {
    const to = peerOf(id)
    if (!to) return
    // A does not acknowledge a return: each is said again until it is pruned; A drops what it knows.
    for (const r of Object.values(readNsState().returns ?? {}))
      if (r.to === id) await d.send(to, r.msg, NS_TTL_S.return)
  }

  return {
    openTakes,
    genOf,
    take,
    takes,
    onMessage,
    postKey,
    code,
    confirm,
    pending,
    entry,
    returned,
    giveBack,
    tick,
    peerOnline,
  }
}

export type NsTaker = ReturnType<typeof createNsTaker>

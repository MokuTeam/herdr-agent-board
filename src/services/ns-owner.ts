// A's side of NetSuite session sharing (#1343, design 2.0 to 2.9 and 5): a grant of a shared account
// to trusted peers, the checks of a take, the session sent sealed, revoke and sign-out, and what
// happens when the term runs out or the session dies. The hub and the bridge are reached through
// `deps`, so it is tested without either. The passkey on a grant is the route's (PR 8).
import { type NsShareSettings, nsShareAllowed, readNsShareSettings } from '../adapters/ns-share-settings.ts'
import {
  type NsGrantRecord,
  type NsWho,
  nsEndLeaseIn,
  nsExitResultIn,
  nsExpireLeases,
  nsIssueTake,
  nsLogRefusal,
  nsPrune,
  nsRateLimited,
  nsRequestExitIn,
  nsReturnIn,
  nsRevokeIn,
  nsSaveGrant,
  nsVoidTake,
  readNsState,
} from '../adapters/ns-share-store.ts'
import { trimNsTransfers } from '../adapters/ns-transfers.ts'
import type { NsBlobAbout } from '../core/ns-seal.ts'
import { NS_TTL_S, sealNsBlob } from '../core/ns-seal.ts'
import { type NsStore, nsAccount, nsUser } from '../core/ns-sessions.ts'
import {
  NS_GRANT_DEFAULT_S,
  NS_GRANT_MAX_S,
  type NsLease,
  type NsMsg,
  type NsTakeMsg,
  type NsTakeNoCode,
  nsCheckTake,
  nsDeadMsg,
  nsGrantAt,
  nsLeaseSeconds,
  nsNewGrant,
  nsReleased,
} from '../core/ns-share.ts'
import type { NsJobs } from './ns-jobs.ts'

export interface NsPeer {
  peer: string
  name: string
  /** The peer's box key as pinned and trusted. */
  box: string
}

export interface NsOwnerDeps {
  store: NsStore
  jobs: NsJobs
  /** This board's peer id and name. */
  me(): { peer: string; name: string } | null
  /** The peers a grant can go to: trusted, box usable, saying `ns`. A key that changed is not among them. */
  peers(): NsPeer[]
  /** Sends a sealed `ns` message; false when it could not go. */
  send(to: NsPeer, msg: NsMsg, ttlS: number): Promise<boolean>
  /** Puts a sealed blob on the hub for one peer; its id, or null. */
  putBlob(to: NsPeer, blob: Uint8Array, hash: string, ttlS: number): Promise<string | null>
  settings?: () => NsShareSettings | null
  /** Whether sharing takes new takes now; off, what is lent still ends as usual. */
  open?: () => boolean
  now(): number
  randomId(): string
  log(line: string): void
}

export type NsGrantAsk = { account: string; user: string; recipients: string[]; ttlS?: number }
export type NsGrantResult =
  | { ok: true; grant_id: string; sent: string[] }
  | { ok: false; why: 'account' | 'policy' | 'recipients' | 'ttl' | 'offline' }

export function createNsOwner(d: NsOwnerDeps) {
  const settings = d.settings ?? readNsShareSettings
  /** The `fp` of each take in force, for the sign-out: in memory only, never on disk (2.9). */
  const fps = new Map<string, string>()

  const peerOf = (id: string): NsPeer | null => d.peers().find(p => p.peer === id) ?? null
  const nameOf = (id: string): string => peerOf(id)?.name ?? id.slice(0, 8)
  const who = (taker?: string): NsWho => {
    const me = d.me()
    return {
      giver: { peer: me?.peer ?? '', name: me?.name ?? '' },
      ...(taker && { taker: { peer: taker, name: nameOf(taker) } }),
    }
  }

  async function grant(ask: NsGrantAsk): Promise<NsGrantResult> {
    const account = nsAccount(ask.account)
    const user = nsUser(ask.user)
    if (!account || !user) return { ok: false, why: 'account' }
    if (!nsShareAllowed(settings(), account, user)) return { ok: false, why: 'policy' }
    const ttlS = ask.ttlS ?? NS_GRANT_DEFAULT_S
    if (!Number.isInteger(ttlS) || ttlS < 60 || ttlS > NS_GRANT_MAX_S) return { ok: false, why: 'ttl' }
    const to = [...new Set(ask.recipients)].map(peerOf)
    if (!to.length || to.some(p => !p)) return { ok: false, why: 'recipients' }
    if (!d.me()) return { ok: false, why: 'offline' }
    const peers = to as NsPeer[]
    const id = d.randomId()
    const g = nsNewGrant(
      id,
      account,
      user,
      peers.map(p => p.peer),
      d.now(),
      ttlS,
    )
    const kept = { ...g, boxes: Object.fromEntries(peers.map(p => [p.peer, p.box])) }
    nsSaveGrant(kept, who(), d.now())
    const sent: string[] = []
    for (const p of peers) if (await sendGrant(kept, p)) sent.push(p.peer)
    return { ok: true, grant_id: id, sent }
  }

  /** Whether a peer still has the key the grant was made for: after a new Trust it takes a new grant. */
  const sameBox = (g: { boxes?: Record<string, string> }, p: NsPeer): boolean => g.boxes?.[p.peer] === p.box

  /** The grant message of a grant still open, with the rest of its life (2.1: the envelope lives 1 h). */
  async function sendGrant(g: Omit<NsGrantRecord, 'usedTakes'>, to: NsPeer): Promise<boolean> {
    const left = Math.floor((g.expiresAt - d.now()) / 1000)
    if ((d.open && !d.open()) || left < 60 || nsGrantAt(g, d.now()) !== 'open' || !sameBox(g, to)) return false
    return d.send(
      to,
      { t: 'grant', grant_id: g.id, account: g.account, user: g.user, ttl_s: left, mode: 'shared_account' },
      NS_TTL_S.grant,
    )
  }

  /** A peer came online: its open grants and the revokes it has not answered go again. */
  async function peerOnline(id: string): Promise<void> {
    const to = peerOf(id)
    if (!to) return
    const s = readNsState()
    for (const g of Object.values(s.grants)) if (g.recipients.includes(id)) await sendGrant(g, to)
    for (const l of Object.values(s.leases)) {
      if (l.holder !== id || !l.ended || nsReleased(l)) continue
      // A revoke closes B's offer, so it goes only for a grant that is over. A dead session is said as
      // that; a term that ran out or a return B makes by itself (2.7).
      if (grantOver(l.grantId)) await sendRevoke(l.grantId, to, l, l.ended.why)
      else if (l.ended.why === 'dead') await d.send(to, nsDeadMsg(l, 'session_ended'), NS_TTL_S.dead)
    }
  }

  const grantOver = (grantId: string): boolean => {
    const g = readNsState().grants[grantId]
    return !g || nsGrantAt(g, d.now()) !== 'open'
  }

  const sendRevoke = (grantId: string, to: NsPeer, lease: NsLease | null, reason: string): Promise<boolean> =>
    d.send(
      to,
      { t: 'revoke', grant_id: grantId, reason, ...(lease && { take_id: lease.current, gen: lease.gen }) },
      NS_TTL_S.revoke,
    )

  const refuse = async (to: NsPeer, take: NsTakeMsg, code: NsTakeNoCode, logged = false): Promise<void> => {
    if (!logged) nsLogRefusal(take.grant_id, take.take_id, code, who(to.peer), d.now())
    await d.send(to, { t: 'take_no', grant_id: take.grant_id, take_id: take.take_id, code }, NS_TTL_S.take_no)
  }

  async function take(from: string, msg: NsTakeMsg): Promise<void> {
    const to = peerOf(from)
    // A peer that is not trusted any more gets no answer: there is no box to seal it to.
    if (!to) return
    const state = readNsState()
    const g = Object.hasOwn(state.grants, msg.grant_id) ? state.grants[msg.grant_id] : null
    if (!g) return void (await refuse(to, msg, 'none', true))
    const lease = Object.values(state.leases).find(l => l.account === g.account && l.user === g.user) ?? null
    const early = g.usedTakes.includes(msg.take_id)
      ? ({ ok: false, code: 'replay' } as const)
      : nsCheckTake(g, lease, from, msg.take_id, d.now())
    if (!early.ok) {
      if (early.code !== 'replay') await refuse(to, msg, early.code)
      return
    }
    if (d.open && !d.open()) return refuse(to, msg, 'policy')
    if (!sameBox(g, to)) return refuse(to, msg, 'untrusted')
    if (!nsShareAllowed(settings(), g.account, g.user)) return refuse(to, msg, 'policy')
    // Looked at again under the lock, where the take is issued.
    if (nsRateLimited(g.id, from, d.now())) return refuse(to, msg, 'rate')

    // The entry of exactly this user: the store's "only one alive" fallback is never used here.
    const meta = d.store.list(g.account).find(m => m.user === g.user)
    if (!meta || meta.state === 'dead') return refuse(to, msg, 'none')
    if (meta.state === 'dying') return refuse(to, msg, 'dying')
    if (meta.lock) return refuse(to, msg, 'locked')
    const first = d.store.take(g.account, g.user)
    if (!first.ok || first.user !== g.user) return refuse(to, msg, 'none')

    // The session alive in A's Chrome is this user's, and it is the one the store holds.
    const alive = await d.jobs.whoami(meta.last_where, g.account)
    if (!alive || alive.user !== g.user || alive.fp !== first.fp) return refuse(to, msg, 'none')

    const taken = d.store.take(g.account, g.user)
    if (!taken.ok || taken.generation !== first.generation || taken.fp !== first.fp) return refuse(to, msg, 'none')
    const leftS = Math.floor((g.expiresAt - d.now()) / 1000)
    const sessionLeft = Math.floor((meta.abs_expiry - d.now()) / 1000)
    // A retake ends when the first take does: B is told what is left of that, not a new term.
    const kept = early.retake && lease ? Math.floor((lease.endsAt - d.now()) / 1000) : Number.POSITIVE_INFINITY
    const leaseS = Math.min(nsLeaseSeconds(leftS, sessionLeft), kept)
    if (leaseS < 60) return refuse(to, msg, 'expired')

    const parties = who(from)
    const issued = nsIssueTake(g.id, from, msg.take_id, taken.generation, leaseS, parties, d.now())
    if (!issued.ok)
      return void (
        issued.code !== 'replay' && (await refuse(to, msg, issued.code === 'none' ? 'none' : issued.code, true))
      )

    const about: NsBlobAbout = {
      from: parties.giver.peer,
      grant_id: g.id,
      take_id: msg.take_id,
      account: g.account,
      user: g.user,
      fp: taken.fp,
      gen: taken.generation,
      lease_s: leaseS,
    }
    const plain = new TextEncoder().encode(
      JSON.stringify({
        account: g.account,
        user: g.user,
        cookies: taken.cookies,
        fp: taken.fp,
        gen: taken.generation,
        lease_s: leaseS,
      }),
    )
    const sealed = await sealNsBlob(plain, { peer: to.peer, box: to.box }, about)
    const blob = await d.putBlob(to, sealed.blob, sealed.hash, NS_TTL_S.take_ok)
    const dropped = () => nsVoidTake(g.account, g.user, msg.take_id, parties, d.now())
    // A revoke may have come while the blob went up: then nothing is said.
    const now = readNsState().grants[g.id]
    if (!blob || !now || nsGrantAt(now, d.now()) !== 'open') {
      dropped()
      return refuse(to, msg, blob ? 'revoked' : 'none')
    }
    fps.set(msg.take_id, taken.fp)
    const sent = await d.send(
      to,
      {
        t: 'take_ok',
        grant_id: g.id,
        take_id: msg.take_id,
        gen: taken.generation,
        fp: taken.fp,
        lease_s: leaseS,
        hash: sealed.hash,
        blob,
      },
      NS_TTL_S.take_ok,
    )
    if (!sent) dropped()
  }

  /** A message from a peer; only what A's side acts on. */
  async function onMessage(from: string, msg: NsMsg): Promise<void> {
    if (msg.t === 'take') return take(from, msg)
    if (msg.t === 'return') {
      const r = nsReturnIn(from, msg, who(from), d.now())
      if (!r.ok) d.log(`ns: dropped a return (${r.why})`)
    }
  }

  /** Revoke: the grant closes here at once; every recipient hears it, the holder with the take to erase (2.6). */
  async function revoke(grantId: string): Promise<boolean> {
    const g = readNsState().grants[grantId]
    if (!g) return false
    // Pressed again, on a grant already revoked: the holder is still named the take to erase.
    const lease =
      nsRevokeIn(grantId, who(), d.now()) ??
      Object.values(readNsState().leases).find(l => l.grantId === grantId && !nsReleased(l)) ??
      null
    for (const id of g.recipients) {
      const to = peerOf(id)
      if (!to) continue
      await sendRevoke(grantId, to, lease && lease.holder === id ? lease : null, 'revoked')
    }
    return true
  }

  /**
   * 'revoked' for a revoke that could sign nothing out, so the person is told; false for no such grant.
   *
   * 'Revoke and sign out': the revoke, then A's MokuTab signs out and shows the old copy refused. The
   * hold goes only on a confirmed answer for the same `gen`; with no `fp` kept (a restart) or another
   * session, it stays. Whether that confirmation proves B's copy dead is live check 7.1 n 1.
   */
  async function revokeAndSignOut(grantId: string): Promise<'signout' | 'revoked' | false> {
    if (!(await revoke(grantId))) return false
    const g = readNsState().grants[grantId] as NsGrantRecord
    const lease = Object.values(readNsState().leases).find(l => l.grantId === grantId)
    if (!lease || nsReleased(lease)) return 'signout'
    const meta = d.store.list(g.account).find(m => m.user === g.user)
    const fp = fps.get(lease.current)
    if (!meta || !fp || meta.generation !== lease.gen || meta.fp !== fp) return 'revoked'
    nsRequestExitIn(g.account, g.user)
    void d.jobs.logout(meta.last_where, { account: g.account, user: g.user, fp, gen: lease.gen }).then(r => {
      nsExitResultIn(g.account, g.user, r.logout, lease.gen, who(lease.holder), d.now())
    })
    return 'signout'
  }

  /** The clock and the store: terms that ran out, sessions that died or changed, what is over. */
  async function tick(): Promise<void> {
    const now = d.now()
    for (const l of nsExpireLeases(x => who(x.holder), now)) {
      const to = peerOf(l.holder)
      // A lease that ran out under a grant still open ends by itself on B (2.7).
      if (to && grantOver(l.grantId)) await sendRevoke(l.grantId, to, l, 'expired')
    }
    for (const l of Object.values(readNsState().leases)) {
      if (l.ended) continue
      const meta = d.store.list(l.account).find(m => m.user === l.user)
      // Only what the store says now: a board restart empties it, and that is no death (2.8).
      // The store counts `gen` from 1 again after a restart: compared only for a take sent since then.
      const changed = fps.has(l.current) && meta?.generation !== l.gen
      if (!meta || (meta.state !== 'dead' && !changed)) continue
      const ended = nsEndLeaseIn(l.account, l.user, 'dead', who(l.holder), now)
      const to = peerOf(l.holder)
      if (ended && to)
        await d.send(to, nsDeadMsg(ended, meta.state === 'dead' ? 'session_ended' : 'session_changed'), NS_TTL_S.dead)
    }
    nsPrune(now)
    trimNsTransfers(now)
  }

  return { grant, onMessage, peerOnline, revoke, revokeAndSignOut, tick }
}

export type NsOwner = ReturnType<typeof createNsOwner>

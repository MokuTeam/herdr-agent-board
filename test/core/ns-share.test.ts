// NetSuite session sharing (#1343, PR 1): the messages as a strict reader reads them, and the
// grant, the lease and the offer as pure transitions. Cases of design 7.3 that need no store, no
// disk and no hub are here; the rest follow in the PRs that add those.
import { describe, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  isNsPeers,
  NS_GRANT_MAX_S,
  NS_LEASE_MAX_S,
  type NsGrant,
  type NsLease,
  type NsReturnMsg,
  nsAcceptTakeOk,
  nsApplyReturn,
  nsApplyRevoke,
  nsCheckTake,
  nsDoneWait,
  nsEndLease,
  nsExitResult,
  nsGrantAt,
  nsHeld,
  nsIssue,
  nsLeaseSeconds,
  nsNewGrant,
  nsNewOffer,
  nsOpenTakes,
  nsOverdue,
  nsReleased,
  nsRequestExit,
  nsRevokeGrant,
  nsStartTake,
  nsTakeNo,
  readNs,
} from '../../src/core/ns-share.ts'

const G = 'grant-0001'
const T1 = 'take-00001'
const T2 = 'take-00002'
const T3 = 'take-00003'
const B = 'B'.repeat(43)
const C = 'C'.repeat(43)
const D = 'D'.repeat(43)
const HASH = Buffer.alloc(32, 7).toString('base64url')
const BLOB = '0b6c3a52-7c2a-4d0e-8f4e-3b0c9a1d2e44'
const NOW = 1_000_000
const H = 3_600_000

const ok = (o: unknown) => assert.notEqual(readNs(o), null, JSON.stringify(o))
const no = (o: unknown) => assert.equal(readNs(o), null, JSON.stringify(o))

describe('readNs: the messages, strict', () => {
  const grant = { t: 'grant', grant_id: G, account: '1234567_SB1', user: 'a@b.co', ttl_s: 3600, mode: 'shared_account' }
  const take = { t: 'take', grant_id: G, take_id: T1, nonce: 'n'.repeat(22) }
  const takeOk = {
    t: 'take_ok',
    grant_id: G,
    take_id: T1,
    gen: 3,
    fp: 'abcdef01',
    lease_s: 600,
    hash: HASH,
    blob: BLOB,
  }

  test('each message reads back as it is; an unknown key, a missing one or a wrong type is null', () => {
    const all = [grant, take, takeOk, { t: 'take_no', grant_id: G, take_id: T1, code: 'held' }]
    for (const m of all) {
      assert.deepEqual(readNs(m), m)
      no({ ...m, extra: 1 })
      for (const k of Object.keys(m)) {
        const { [k]: _gone, ...rest } = m as Record<string, unknown>
        no(rest)
      }
    }
    for (const bad of [
      null,
      1,
      'x',
      [],
      {},
      { t: 'beat', grant_id: G },
      { ...take, grant_id: 'short' },
      { ...take, t: undefined },
    ])
      no(bad)
  })

  test('grant: account and user only as the store keys them; length 60 s to 24 h; shared_account only', () => {
    no({ ...grant, account: '1234567_sb1' })
    no({ ...grant, account: ' 1234567' })
    no({ ...grant, user: 'A@B.co' })
    no({ ...grant, user: '' })
    no({ ...grant, ttl_s: 59 })
    no({ ...grant, ttl_s: NS_GRANT_MAX_S + 1 })
    no({ ...grant, ttl_s: 1.5 })
    no({ ...grant, mode: 'personal' })
    ok({ ...grant, ttl_s: NS_GRANT_MAX_S })
    // Names that mean something to an object are no ids and no keys.
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      no({ ...grant, grant_id: id })
      no({ ...take, take_id: id })
    }
    no(
      JSON.parse(
        '{"t":"take","grant_id":"grant-0001","take_id":"take-00001","nonce":"nnnnnnnnnnnnnnnn","__proto__":1}',
      ),
    )
  })

  test('take_ok: fp, hash and blob of their shapes; lease_s 1 to 10 h; gen a positive whole number', () => {
    no({ ...takeOk, fp: 'ABCDEF01' })
    no({ ...takeOk, fp: 'abc' })
    no({ ...takeOk, hash: 'short' })
    no({ ...takeOk, blob: 'not-a-uuid' })
    no({ ...takeOk, lease_s: 0 })
    no({ ...takeOk, lease_s: NS_LEASE_MAX_S + 1 })
    no({ ...takeOk, gen: 0 })
    no({ ...takeOk, gen: 1.5 })
    ok({ ...takeOk, lease_s: NS_LEASE_MAX_S })
  })

  test('take_no: only the codes of the design', () => {
    for (const code of [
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
    ])
      ok({ t: 'take_no', grant_id: G, take_id: T1, code })
    no({ t: 'take_no', grant_id: G, take_id: T1, code: 'because' })
  })

  test('revoke: take_id and gen both or neither', () => {
    ok({ t: 'revoke', grant_id: G, reason: 'revoked' })
    ok({ t: 'revoke', grant_id: G, reason: 'revoked', take_id: T1, gen: 2 })
    no({ t: 'revoke', grant_id: G, reason: 'revoked', take_id: T1 })
    no({ t: 'revoke', grant_id: G, reason: 'revoked', gen: 2 })
    no({ t: 'revoke', grant_id: G, reason: 'Revoked now!' })
  })

  test('return: the list goes with yes and with nothing else, holds the take id, has no repeats', () => {
    const ret = { t: 'return', grant_id: G, take_id: T2, gen: 2, reason: 'returned', erased: 'yes', take_ids: [T1, T2] }
    ok(ret)
    no({ ...ret, take_ids: undefined })
    no({ ...ret, take_ids: [] })
    no({ ...ret, take_ids: [T1] })
    no({ ...ret, take_ids: [T2, T2] })
    no({ ...ret, take_ids: [T2, 'x'] })
    no({ ...ret, erased: 'maybe' })
    no({ ...ret, reason: 'bored' })
    for (const erased of ['no', 'unknown', 'not_written']) {
      const { take_ids: _t, ...bare } = ret
      ok({ ...bare, erased })
      no({ ...bare, erased, take_ids: [T2] })
    }
  })

  test('dead', () => {
    ok({ t: 'dead', grant_id: G, take_id: T1, gen: 1, reason: 'session_ended' })
    no({ t: 'dead', grant_id: G, take_id: T1, reason: 'session_ended' })
  })

  test('isNsPeers: peer ids, no repeats, at least one', () => {
    assert.equal(isNsPeers([B, C]), true)
    assert.equal(isNsPeers([]), false)
    assert.equal(isNsPeers([B, B]), false)
    assert.equal(isNsPeers(['x']), false)
  })
})

describe('lease length', () => {
  test('the least of the grant, 10 h and the session; whole seconds, never below 0', () => {
    assert.equal(nsLeaseSeconds(24 * 3600, 12 * 3600), NS_LEASE_MAX_S)
    assert.equal(nsLeaseSeconds(100.9, 5000), 100)
    assert.equal(nsLeaseSeconds(5000, 70), 70)
    assert.equal(nsLeaseSeconds(-5, 70), 0)
    assert.equal(nsLeaseSeconds(Number.NaN, 70), 0)
  })
})

const grant = (recipients = [B, C, D]): NsGrant => nsNewGrant(G, '1234567', 'a@b.co', recipients, NOW, 12 * 3600)
const lease = (g = grant(), from = B, take = T1, gen = 1, leaseS = 10 * 3600, now = NOW): NsLease =>
  nsIssue(g, null, from, take, gen, leaseS, now)
const ret = (over: Partial<NsReturnMsg> & { erased: NsReturnMsg['erased'] }): NsReturnMsg => {
  const m = { t: 'return', grant_id: G, take_id: T1, gen: 1, reason: 'returned', ...over } as NsReturnMsg
  if (m.erased !== 'yes') delete m.take_ids
  return m
}

describe('a grant', () => {
  test("open until its end on A's clock, then expired; revoked stays revoked; recipients are copied", () => {
    const rs = [B]
    const g = nsNewGrant(G, '1', 'a@b.co', rs, NOW, 60)
    rs.push(C)
    assert.deepEqual(g.recipients, [B])
    assert.equal(nsGrantAt(g, NOW + 59_999), 'open')
    assert.equal(nsGrantAt(g, NOW + 60_000), 'expired')
    const r = nsRevokeGrant(g)
    assert.equal(nsGrantAt(r, NOW), 'revoked')
    assert.equal(nsGrantAt(r, NOW + 10 * H), 'revoked')
  })
})

describe("a take on A's side (2.3 step 3, 5.1)", () => {
  test("a recipient takes a free account; a peer that is not one gets untrusted; the grant's state wins", () => {
    const g = grant([B])
    assert.deepEqual(nsCheckTake(g, null, B, T1, NOW), { ok: true, retake: false })
    assert.deepEqual(nsCheckTake(g, null, C, T1, NOW), { ok: false, code: 'untrusted' })
    assert.deepEqual(nsCheckTake(nsRevokeGrant(g), null, B, T1, NOW), { ok: false, code: 'revoked' })
    assert.deepEqual(nsCheckTake(g, null, B, T1, NOW + 13 * H), { ok: false, code: 'expired' })
  })

  test('three recipients, two press Take: one lease, the second gets leased', () => {
    const g = grant()
    const l = lease(g, B)
    assert.deepEqual(nsCheckTake(g, l, C, T2, NOW + 1), { ok: false, code: 'leased' })
    assert.deepEqual(nsCheckTake(g, l, D, T3, NOW + 1), { ok: false, code: 'leased' })
  })

  test('a retake by the same peer inside the lease: new id and gen, the end does not move, the old id stays listed', () => {
    const g = grant()
    const l = lease(g, B, T1, 1)
    const again = nsIssue(g, l, B, T2, 2, 10 * 3600, NOW + H)
    assert.equal(again.endsAt, l.endsAt)
    assert.equal(again.current, T2)
    assert.equal(again.gen, 2)
    assert.deepEqual(again.issued, [T1, T2])
    assert.deepEqual(nsOpenTakes(again), [T1, T2])
  })

  test('a take id used in this lease is a replay, not an answer', () => {
    const g = grant()
    const l = lease(g, B, T1)
    assert.deepEqual(nsCheckTake(g, l, B, T1, NOW + 5), { ok: false, code: 'replay' })
    assert.deepEqual(nsCheckTake(g, l, C, T1, NOW + 5), { ok: false, code: 'replay' })
  })

  test('the lease is as long as asked, never past the grant', () => {
    const g = nsNewGrant(G, '1', 'a@b.co', [B], NOW, 600)
    assert.equal(nsIssue(g, null, B, T1, 1, 36000, NOW).endsAt, NOW + 600_000)
  })

  test('issuing what the check refuses is a mistake of the caller', () => {
    const g = grant([B])
    assert.throws(() => nsIssue(g, null, C, T1, 1, 60, NOW), /untrusted/)
  })

  test('the term runs out: held at once, for the same peer too, until a yes closes it', () => {
    const g = grant()
    const l = lease(g, B)
    const late = NOW + 11 * H
    assert.equal(nsOverdue(l, late), true)
    assert.deepEqual(nsCheckTake(g, l, B, T2, late), { ok: false, code: 'held' })
    assert.deepEqual(nsCheckTake(g, l, C, T2, late), { ok: false, code: 'held' })
    const ended = nsEndLease(l, 'expired', late)
    assert.equal(nsHeld(ended), true)
    assert.deepEqual(nsCheckTake(g, ended, B, T2, late), { ok: false, code: 'held' })
    const yes = nsApplyReturn(ended, B, ret({ erased: 'yes', reason: 'expired', take_ids: [T1] }), late + 1)
    assert.ok(yes.ok)
    assert.equal(nsHeld(yes.lease), false)
    assert.deepEqual(nsCheckTake(g, yes.lease, C, T2, late + 2), { ok: true, retake: false })
    assert.deepEqual(nsCheckTake(g, yes.lease, B, T2, late + 2), { ok: true, retake: false })
  })

  test('returned without yes: held for others and for the same peer until yes', () => {
    const g = grant()
    for (const erased of ['no', 'unknown'] as const) {
      const r = nsApplyReturn(lease(g), B, ret({ erased }), NOW + H)
      assert.ok(r.ok)
      assert.equal(nsHeld(r.lease), true)
      assert.deepEqual(nsCheckTake(g, r.lease, B, T2, NOW + H), { ok: false, code: 'held' })
      assert.deepEqual(nsCheckTake(g, r.lease, C, T2, NOW + H), { ok: false, code: 'held' })
    }
  })

  test('a revoked grant holds the lease too, and even the same peer is refused with revoked', () => {
    const g = grant()
    const l = nsEndLease(lease(g), 'revoked', NOW + H)
    assert.equal(nsHeld(l), true)
    assert.deepEqual(nsCheckTake(nsRevokeGrant(g), l, B, T2, NOW + H), { ok: false, code: 'revoked' })
  })
})

describe("a return on A's side (2.5, 5.2, 6.3)", () => {
  const g = grant()
  const twoTakes = () => nsIssue(g, lease(g, B, T1, 1), B, T2, 2, 600, NOW + 1)

  test('yes with every issued id closes them all and frees the account', () => {
    const l = twoTakes()
    const r = nsApplyReturn(l, B, ret({ take_id: T2, gen: 2, erased: 'yes', take_ids: [T1, T2] }), NOW + 5)
    assert.ok(r.ok)
    assert.equal(nsReleased(r.lease), true)
    assert.equal(nsHeld(r.lease), false)
  })

  test('yes whose list lacks an issued id: the hold stays', () => {
    const r = nsApplyReturn(twoTakes(), B, ret({ take_id: T2, gen: 2, erased: 'yes', take_ids: [T2] }), NOW + 5)
    assert.ok(r.ok)
    assert.deepEqual(nsOpenTakes(r.lease), [T1])
    assert.equal(nsHeld(r.lease), true)
  })

  test('yes that lists an id A never issued is dropped', () => {
    const r = nsApplyReturn(twoTakes(), B, ret({ take_id: T2, gen: 2, erased: 'yes', take_ids: [T1, T2, T3] }), NOW + 5)
    assert.deepEqual(r, { ok: false, why: 'unknown_take' })
  })

  test('not_written for the new id after an earlier import leaves the hold', () => {
    const r = nsApplyReturn(
      twoTakes(),
      B,
      ret({ take_id: T2, gen: 2, erased: 'not_written', reason: 'not_imported' }),
      NOW + 5,
    )
    assert.ok(r.ok)
    assert.deepEqual(nsOpenTakes(r.lease), [T1])
    // The lease is not ended by it, the earlier import may be at work.
    assert.equal(r.lease.ended, null)
    assert.equal(nsReleased(r.lease), false)
  })

  test('not_written for a replaced id closes that id only (a retake after an attempt that never reached B)', () => {
    const r = nsApplyReturn(
      twoTakes(),
      B,
      ret({ take_id: T1, gen: 1, erased: 'not_written', reason: 'not_imported' }),
      NOW + 5,
    )
    assert.ok(r.ok)
    assert.deepEqual(nsOpenTakes(r.lease), [T2])
  })

  test('another answer about a replaced take id is stale; a wrong gen is dropped', () => {
    const l = twoTakes()
    assert.deepEqual(nsApplyReturn(l, B, ret({ take_id: T1, gen: 1, erased: 'no' }), NOW + 5), {
      ok: false,
      why: 'stale',
    })
    assert.deepEqual(nsApplyReturn(l, B, ret({ take_id: T2, gen: 1, erased: 'no' }), NOW + 5), {
      ok: false,
      why: 'gen',
    })
  })

  test('from anyone but the holder, for another grant, or for an id never issued: dropped', () => {
    const l = lease(g)
    assert.deepEqual(nsApplyReturn(l, C, ret({ erased: 'no' }), NOW), { ok: false, why: 'sender' })
    assert.deepEqual(nsApplyReturn(l, B, { ...ret({ erased: 'no' }), grant_id: 'grant-0002' }, NOW), {
      ok: false,
      why: 'grant',
    })
    assert.deepEqual(nsApplyReturn(l, B, ret({ take_id: T3, erased: 'no' }), NOW), { ok: false, why: 'unknown_take' })
  })

  test('a return does not move the first end', () => {
    const l = nsEndLease(lease(g), 'revoked', NOW + 5)
    const r = nsApplyReturn(l, B, ret({ erased: 'no', reason: 'returned' }), NOW + 9)
    assert.ok(r.ok)
    assert.deepEqual(r.lease.ended, { at: NOW + 5, why: 'revoked' })
  })
})

describe('sign out and revoke (2.6)', () => {
  const g = grant()
  const held = () => nsEndLease(lease(g, B, T1, 4), 'revoked', NOW + 1)

  test('only a confirmed sign-out for the gen that went to B releases the hold', () => {
    const asked = nsRequestExit(held())
    assert.equal(asked.exit, 'requested')
    for (const r of ['failed', 'unknown'] as const) assert.equal(nsHeld(nsExitResult(asked, r, 4)), true)
    // A signed in again: another gen, so the answer is for another session.
    assert.equal(nsHeld(nsExitResult(asked, 'confirmed', 5)), true)
    // Nothing asked, nothing confirmed.
    assert.equal(nsHeld(nsExitResult(held(), 'confirmed', 4)), true)
    const done = nsExitResult(asked, 'confirmed', 4)
    assert.equal(done.exit, 'confirmed')
    assert.equal(nsHeld(done), false)
  })
})

describe("an offer on B's side (2.2, 2.6)", () => {
  const msg = {
    t: 'grant',
    grant_id: G,
    account: '1234567',
    user: 'a@b.co',
    ttl_s: 3600,
    mode: 'shared_account',
  } as const
  const takeOk = {
    t: 'take_ok',
    grant_id: G,
    take_id: T1,
    gen: 1,
    fp: 'abcdef01',
    lease_s: 600,
    hash: HASH,
    blob: BLOB,
  } as const
  const A = 'A'.repeat(43)

  test('one take at a time, not past the end; a take_ok only from A, for the awaited id', () => {
    const o = nsNewOffer(msg, A, NOW)
    assert.equal(nsStartTake(o, T1, NOW + 3_600_000), null)
    const w = nsStartTake(o, T1, NOW + 1)
    assert.ok(w)
    assert.equal(nsStartTake(w, T2, NOW + 2), null)
    assert.equal(nsAcceptTakeOk(w, A, takeOk, NOW), true)
    assert.equal(nsAcceptTakeOk(w, B, takeOk, NOW), false)
    assert.equal(nsAcceptTakeOk(w, A, { ...takeOk, take_id: T2 }, NOW), false)
    assert.equal(nsAcceptTakeOk(w, A, { ...takeOk, grant_id: 'grant-0002' }, NOW), false)
    assert.equal(nsAcceptTakeOk(o, A, takeOk, NOW), false)
  })

  test('a take_no frees the wait for its id only, from A only', () => {
    const w = nsStartTake(nsNewOffer(msg, A, NOW), T1, NOW + 1)
    assert.ok(w)
    const no = { t: 'take_no', grant_id: G, take_id: T1, code: 'leased' } as const
    assert.equal(nsTakeNo(w, B, no).awaiting, T1)
    assert.equal(nsTakeNo(w, A, { ...no, take_id: T2 }).awaiting, T1)
    assert.equal(nsTakeNo(w, A, no).awaiting, null)
  })

  test('a revoke that overtakes the take_ok: the late take_ok is not taken', () => {
    const w = nsStartTake(nsNewOffer(msg, A, NOW), T1, NOW + 1)
    assert.ok(w)
    const r = nsApplyRevoke(w, A, { t: 'revoke', grant_id: G, reason: 'revoked' })
    assert.equal(r.status, 'closed')
    assert.equal(nsAcceptTakeOk(r, A, takeOk, NOW), false)
    assert.equal(nsStartTake(r, T2, NOW + 2), null)
  })

  test('a revoke from another peer or for another grant changes nothing', () => {
    const o = nsNewOffer(msg, A, NOW)
    assert.deepEqual(nsApplyRevoke(o, B, { t: 'revoke', grant_id: G, reason: 'revoked' }), o)
    assert.deepEqual(nsApplyRevoke(o, A, { t: 'revoke', grant_id: 'grant-0002', reason: 'revoked' }), o)
  })
})

describe('review of #1377', () => {
  test('a live lease is retaken only under its own grant, account and user', () => {
    const l = lease()
    for (const g of [
      nsNewGrant('grant-0002', '1234567', 'a@b.co', [B], NOW, 3600),
      nsNewGrant(G, '7654321', 'a@b.co', [B], NOW, 3600),
      nsNewGrant(G, '1234567', 'x@y.co', [B], NOW, 3600),
    ])
      assert.deepEqual(nsCheckTake(g, l, B, T2, NOW), { ok: false, code: 'leased' })
  })
})

describe('returns after not_written (review of #1377)', () => {
  test('the take before a retake that never arrived is returned with yes and released', () => {
    const g = grant()
    const two = nsIssue(g, lease(g), B, T2, 2, 3600, NOW)
    const a = nsApplyReturn(two, B, ret({ take_id: T2, gen: 2, erased: 'not_written' }), NOW)
    assert.ok(a.ok)
    const b = nsApplyReturn(a.lease, B, ret({ take_ids: [T1], gen: 1, erased: 'yes' }), NOW)
    assert.ok(b.ok)
    assert.equal(nsReleased(b.lease), true)
  })
  test('a restart of A counts gen from 1 again: the take before still counts with its higher gen', () => {
    const g = grant()
    const two = nsIssue(g, lease(g, B, T1, 7), B, T2, 1, 3600, NOW)
    const a = nsApplyReturn(two, B, ret({ take_id: T2, gen: 1, erased: 'not_written' }), NOW)
    assert.ok(a.ok)
    const b = nsApplyReturn(a.lease, B, ret({ take_ids: [T1], gen: 7, erased: 'yes' }), NOW)
    assert.ok(b.ok)
    assert.equal(nsReleased(b.lease), true)
  })
  // A return pressed while a retake is on its way: the yes for the take before may come first.
  test('an earlier yes listing the current take also ends the lease', () => {
    const g = grant()
    const two = nsIssue(g, lease(g), B, T2, 2, 3600, NOW)
    const result = nsApplyReturn(two, B, ret({ take_id: T1, take_ids: [T1, T2], erased: 'yes' }), NOW)
    assert.ok(result.ok)
    assert.notEqual(result.lease.ended, null)
    assert.equal(nsReleased(result.lease), true)
  })
  test('a yes for the earlier take while the retake is open closes it, and not_written then frees', () => {
    const g = grant()
    const two = nsIssue(g, lease(g), B, T2, 2, 3600, NOW)
    const a = nsApplyReturn(two, B, ret({ take_ids: [T1], erased: 'yes' }), NOW)
    assert.ok(a.ok)
    assert.deepEqual(nsOpenTakes(a.lease), [T2])
    assert.equal(a.lease.ended, null)
    const b = nsApplyReturn(a.lease, B, ret({ take_id: T2, gen: 2, erased: 'not_written' }), NOW)
    assert.ok(b.ok)
    assert.equal(nsReleased(b.lease), true)
  })
  test('not_written on the only take ends the lease and frees the account', () => {
    const g = grant()
    const r = nsApplyReturn(lease(g), B, ret({ erased: 'not_written' }), NOW)
    assert.ok(r.ok)
    assert.notEqual(r.lease.ended, null)
    assert.deepEqual(nsCheckTake(g, r.lease, C, T2, NOW), { ok: true, retake: false })
  })
})

describe('a sign-out and a retake (review of #1377)', () => {
  test('no retake of a lease whose sign-out was asked or confirmed', () => {
    const g = grant()
    const asked = nsRequestExit(lease(g))
    for (const l of [asked, nsExitResult(asked, 'confirmed', 1)])
      assert.deepEqual(nsCheckTake(g, l, B, T2, NOW), { ok: false, code: 'held' })
  })
})

describe('the wait for a take_ok (review of #1377)', () => {
  const offer = () =>
    nsNewOffer({ t: 'grant', grant_id: G, account: '1', user: 'a@b.co', ttl_s: 3600, mode: 'shared_account' }, B, NOW)
  test('over after 120 s: a new take may start and the late take_ok is not taken', () => {
    const o = nsStartTake(offer(), T1, NOW)
    assert.ok(o)
    assert.equal(nsStartTake(o, T2, NOW + 119_999), null)
    assert.equal(nsStartTake(o, T2, NOW + 120_000)?.awaiting, T2)
    const msg = { t: 'take_ok', grant_id: G, take_id: T1 } as never
    assert.equal(nsAcceptTakeOk(o, B, msg, NOW + 1), true)
    assert.equal(nsAcceptTakeOk(o, B, msg, NOW + 120_000), false)
  })
  test('closed once taken', () => {
    const o = nsStartTake(offer(), T1, NOW)
    assert.ok(o)
    assert.equal(nsDoneWait(o, T2).awaiting, T1)
    assert.equal(nsDoneWait(o, T1).awaiting, null)
  })
})

describe('numbers (review of #1377)', () => {
  test('a grant is at most 24 h, a lease at most 10 h, and neither is NaN', () => {
    for (const s of [Number.NaN, Number.POSITIVE_INFINITY, 0, 24 * 3600 + 1])
      assert.throws(() => nsNewGrant(G, '1', 'a@b.co', [B], NOW, s), RangeError)
    for (const s of [Number.NaN, 0, 10 * 3600 + 1]) assert.throws(() => lease(grant(), B, T1, 1, s), RangeError)
    assert.throws(() => lease(grant(), B, T1, Number.NaN), RangeError)
  })
})

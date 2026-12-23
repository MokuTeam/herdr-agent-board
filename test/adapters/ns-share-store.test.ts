// NetSuite session sharing on disk (#1343, PR 3): the state survives a restart and refuses replays,
// a state that does not read frees nothing, and neither the state nor the journal of transfers
// ever holds a value, a fp or anything but the listed fields.
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import {
  NsStateError,
  nsChangeOffer,
  nsExitResultIn,
  nsExpireLeases,
  nsIssueTake,
  nsPrune,
  nsRequestExitIn,
  nsReturnIn,
  nsRevokeIn,
  nsSaveGrant,
  nsVoidTake,
  readNsState,
} from '../../src/adapters/ns-share-store.ts'
import {
  appendNsTransfers,
  type NsTransfer,
  readNsTransfers,
  trimNsTransfers,
} from '../../src/adapters/ns-transfers.ts'
import { nsShareFile, nsTransfersFile } from '../../src/adapters/paths.ts'
import { type NsReturnMsg, nsNewGrant, nsNewOffer, nsReleased } from '../../src/core/ns-share.ts'
import { isolatedHome } from '../support/env.ts'

const B = 'B'.repeat(43)
const C = 'C'.repeat(43)
const who = { giver: { peer: 'A'.repeat(43), name: 'anna' }, taker: { peer: B, name: 'ben' } }
const NOW = 1_800_000_000_000
const H = 3_600_000
const G = 'grant-0001'
const save = (recipients = [B, C]) =>
  nsSaveGrant(nsNewGrant(G, '7777777', 'canary@zebra.example', recipients, NOW, 12 * 3600), who, NOW)
const events = () => readNsTransfers().map(l => l.event)
const yes = (over: Partial<NsReturnMsg> = {}): NsReturnMsg => ({
  t: 'return',
  grant_id: G,
  take_id: 'take-00001',
  gen: 1,
  reason: 'returned',
  erased: 'yes',
  take_ids: ['take-00001'],
  ...over,
})

beforeEach(() => void isolatedHome())

describe('the state on disk', () => {
  test('nothing is there before something is written; the file is 0600', () => {
    expect(readNsState()).toEqual({ v: 1, grants: {}, leases: {}, offers: {}, borrows: {} })
    save()
    expect(statSync(nsShareFile()).mode & 0o777).toBe(0o600)
  })

  test('a take is on disk when it is answered, and a replay of it is refused after a restart', () => {
    save()
    const first = nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW + 1)
    expect(first.ok).toBe(true)
    expect(readFileSync(nsShareFile(), 'utf8')).toContain('take-00001')
    // Another process, the same answer: the state is read again each time.
    expect(nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW + 2)).toEqual({ ok: false, code: 'replay' })
    expect(nsIssueTake(G, C, 'take-00002', 1, 600, who, NOW + 3)).toEqual({ ok: false, code: 'leased' })
    expect(events()).toEqual(['grant', 'take_ok', 'take_no'])
    expect(readNsTransfers().at(-1)?.code).toBe('leased')
  })

  test('a take id stays refused after the lease it was for was replaced', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    expect(nsReturnIn(B, yes(), who, NOW + 1)).toEqual({ ok: true })
    expect(nsIssueTake(G, C, 'take-00002', 1, 600, who, NOW + 2).ok).toBe(true)
    expect(nsReturnIn(C, yes({ take_id: 'take-00002', take_ids: ['take-00002'] }), who, NOW + 3)).toEqual({ ok: true })
    expect(nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW + 4)).toEqual({ ok: false, code: 'replay' })
  })

  test('an unknown grant gets none', () => {
    expect(nsIssueTake('grant-9999', B, 'take-00001', 1, 600, who, NOW)).toEqual({ ok: false, code: 'none' })
  })

  test('a file that does not read is an error, never an empty state, and is not written over', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    for (const bad of ['', '{', '{"v":1}', '{"v":1,"grants":{},"leases":{"x":{}},"offers":{}}']) {
      writeFileSync(nsShareFile(), bad)
      expect(() => readNsState()).toThrow(NsStateError)
      expect(() => nsIssueTake(G, C, 'take-00002', 1, 600, who, NOW)).toThrow(NsStateError)
      expect(() => nsSaveGrant(nsNewGrant('grant-0002', '1', 'a@b.co', [B], NOW, 60), who, NOW)).toThrow(NsStateError)
      expect(readFileSync(nsShareFile(), 'utf8')).toBe(bad)
    }
  })

  test('a return that is dropped changes nothing', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    const before = readFileSync(nsShareFile(), 'utf8')
    expect(nsReturnIn(C, yes(), who, NOW)).toEqual({ ok: false, why: 'sender' })
    expect(nsReturnIn(B, yes({ take_id: 'take-00009' }), who, NOW)).toEqual({ ok: false, why: 'unknown_take' })
    expect(readFileSync(nsShareFile(), 'utf8')).toBe(before)
  })

  test('revoke: held, journalled; a confirmed sign-out releases it', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 4, 600, who, NOW)
    expect(nsRevokeIn(G, who, NOW + 1)?.ended?.why).toBe('revoked')
    expect(nsRevokeIn(G, who, NOW + 2)).toBeNull()
    expect(nsIssueTake(G, B, 'take-00002', 4, 600, who, NOW + 3)).toEqual({ ok: false, code: 'revoked' })
    nsRequestExitIn('7777777', 'canary@zebra.example')
    nsExitResultIn('7777777', 'canary@zebra.example', 'confirmed', 5, who, NOW + 4)
    expect(events()).not.toContain('released')
    nsExitResultIn('7777777', 'canary@zebra.example', 'confirmed', 4, who, NOW + 5)
    expect(events()).toEqual(['grant', 'take_ok', 'revoke', 'held', 'take_no', 'released'])
  })

  test('the term runs out: recorded once, held, then a yes releases', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    expect(nsExpireLeases(() => who, NOW + 1)).toEqual([])
    expect(nsExpireLeases(() => who, NOW + 700_000).map(l => l.ended?.why)).toEqual(['expired'])
    expect(nsExpireLeases(() => who, NOW + 800_000)).toEqual([])
    nsReturnIn(B, yes({ reason: 'expired' }), who, NOW + 900_000)
    expect(events()).toEqual(['grant', 'take_ok', 'held', 'return', 'released'])
  })

  test('pruning forgets what is over, and never a hold', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    nsRevokeIn(G, who, NOW + 1)
    nsPrune(NOW + 100 * 24 * H)
    expect(Object.keys(readNsState().leases)).toHaveLength(1)
    expect(Object.keys(readNsState().grants)).toEqual([G])
    nsReturnIn(B, yes({ reason: 'revoked' }), who, NOW + 2)
    nsPrune(NOW + 11 * H)
    expect(Object.keys(readNsState().leases)).toHaveLength(1)
    nsPrune(NOW + 100 * 24 * H)
    expect(readNsState()).toEqual({ v: 1, grants: {}, leases: {}, offers: {}, borrows: {} })
  })

  test('an offer is kept, changed and pruned', () => {
    const msg = { t: 'grant', grant_id: G, account: '1', user: 'a@b.co', ttl_s: 60, mode: 'shared_account' } as const
    expect(nsChangeOffer(G, () => null)).toBeNull()
    nsChangeOffer(G, () => nsNewOffer(msg, B, NOW))
    expect(nsChangeOffer(G, o => (o ? { ...o, awaiting: 'take-00001' } : null))?.awaiting).toBe('take-00001')
    expect(readNsState().offers[G]?.awaiting).toBe('take-00001')
    nsPrune(NOW + 24 * H)
    expect(readNsState().offers).toEqual({})
  })
})

describe('the journal of transfers', () => {
  const entry = (at: number): NsTransfer => ({
    at,
    event: 'grant',
    grant_id: G,
    giver: who.giver,
    account: '1',
    user: 'a@b.co',
  })

  test('only the listed fields are written, whatever the caller holds', () => {
    const extra = {
      ...entry(NOW),
      fp: 'abcdef01',
      cookies: [{ value: 'zebra-marker-7731' }],
      jsessionid: 'zebra-marker-7731',
      blob: 'zebra-marker-7731',
      key: 'zebra-marker-7731',
      code_shown: 'zebra-marker-7731',
      giver: { ...who.giver, token: 'zebra-marker-7731' },
    } as NsTransfer
    appendNsTransfers([extra])
    const text = readFileSync(nsTransfersFile(), 'utf8')
    expect(text).not.toContain('zebra-marker')
    expect(text).not.toContain('abcdef01')
    expect(statSync(nsTransfersFile()).mode & 0o777).toBe(0o600)
  })

  test('a full path leaves no value or fp in the state or the journal', () => {
    save()
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    nsReturnIn(B, yes(), who, NOW + 1)
    const all = readFileSync(nsShareFile(), 'utf8') + readFileSync(nsTransfersFile(), 'utf8')
    for (const k of ['"fp"', 'cookies', 'JSESSIONID', '"blob"', '"value"']) expect(all).not.toContain(k)
  })

  test('trim drops lines older than 90 days, keeps the rest and what does not read', () => {
    appendNsTransfers([entry(NOW - 91 * 24 * H), entry(NOW - 89 * 24 * H), entry(NOW)])
    writeFileSync(nsTransfersFile(), `${readFileSync(nsTransfersFile(), 'utf8')}{cut\n`)
    expect(trimNsTransfers(NOW)).toBe(1)
    expect(readNsTransfers().map(l => l.at)).toEqual([NOW - 89 * 24 * H, NOW])
    expect(readFileSync(nsTransfersFile(), 'utf8')).toContain('{cut')
    expect(trimNsTransfers(NOW)).toBe(0)
  })

  test('nothing to write writes nothing', () => {
    appendNsTransfers([])
    expect(readNsTransfers()).toEqual([])
    expect(() => statSync(nsTransfersFile())).toThrow()
  })
})

describe('a retake that was not sent (review of #1380)', () => {
  test('the holder returns the take before it with yes, and the account is free', () => {
    const now = 1_800_000_000_000
    const who = { giver: { peer: 'A'.repeat(43), name: 'anna' }, taker: { peer: B, name: 'ben' } }
    nsSaveGrant(nsNewGrant(G, '1234567', 'a@b.co', [B], now, 3600), who, now)
    expect(nsIssueTake(G, B, 'take-00001', 1, 600, who, now).ok).toBe(true)
    expect(nsIssueTake(G, B, 'take-00002', 2, 600, who, now).ok).toBe(true)
    nsVoidTake('1234567', 'a@b.co', 'take-00002', who, now)
    const back = { t: 'return', grant_id: G, take_id: 'take-00001', gen: 1, reason: 'returned', erased: 'yes' } as const
    expect(nsReturnIn(B, { ...back, take_ids: ['take-00001'] }, who, now)).toEqual({ ok: true })
    expect(Object.values(readNsState().leases).map(l => nsReleased(l))).toEqual([true])
  })
})

describe('review of the stack', () => {
  const limit = (n: number) => {
    nsSaveGrant(nsNewGrant(G, '1234567', 'a@b.co', [B], NOW, 3600), who, NOW)
    for (let i = 0; i < n; i++) nsIssueTake(G, B, `take-9000${i}`, 1, 600, who, NOW + i)
  }

  test('the take limit is held under the lock, and a refused id stays used', () => {
    limit(5)
    expect(nsIssueTake(G, B, 'take-90009', 1, 600, who, NOW + 9)).toEqual({ ok: false, code: 'rate' })
    // An hour later the limit is over, and the refused id is still no take.
    expect(nsIssueTake(G, B, 'take-90009', 1, 600, who, NOW + 3_700_000).ok).toBe(false)
    expect(readNsState().grants[G]?.usedTakes).toContain('take-90009')
  })

  test('a return said again is written to the journal once', () => {
    limit(0)
    nsIssueTake(G, B, 'take-00001', 1, 600, who, NOW)
    nsReturnIn(B, yes(), who, NOW + 1)
    nsReturnIn(B, yes(), who, NOW + 2)
    expect(readNsTransfers().filter(l => l.event === 'return')).toHaveLength(1)
  })
})

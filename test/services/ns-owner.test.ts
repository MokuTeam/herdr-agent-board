// A's side of NetSuite session sharing (#1343, PR 5): a grant, the checks of a take, what is sent
// and what never is, revoke, sign-out, expiry and a dead session. The hub and the bridge are fakes;
// the store, the state on disk and the crypto are the real ones.
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { readNsShareSettings, writeNsShareSettings } from '../../src/adapters/ns-share-settings.ts'
import { readNsState } from '../../src/adapters/ns-share-store.ts'
import { readNsTransfers } from '../../src/adapters/ns-transfers.ts'
import { nsShareFile, nsShareSettingsFile, nsTransfersFile } from '../../src/adapters/paths.ts'
import { openNsBlob } from '../../src/core/ns-seal.ts'
import { createNsStore, type NsStore, nsFingerprint, nsPublishOf } from '../../src/core/ns-sessions.ts'
import type { NsMsg, NsTakeOkMsg } from '../../src/core/ns-share.ts'
import { type BoxKeyPair, generateBoxKey } from '../../src/core/team-box.ts'
import { createNsJobs, type NsJobs } from '../../src/services/ns-jobs.ts'
import { createNsOwner, type NsOwner, type NsOwnerDeps, type NsPeer } from '../../src/services/ns-owner.ts'
import { isolatedHome } from '../support/env.ts'

const ACCT = '1234567_SB1'
const USER = 'agent@example.com'
const JSID = 'zebra-jsessionid-7731'
const A = 'A'.repeat(43)
const B = 'B'.repeat(43)
const C = 'C'.repeat(43)
const LAPTOP = { machine: 'laptop', profile: 'work' }
const START = 1_800_000_000_000

let now: number
let timers: Array<{ at: number; fn: () => void; done?: boolean }>
let store: NsStore
let jobs: NsJobs
let owner: NsOwner
let deps: NsOwnerDeps
let sent: Array<{ to: string; msg: NsMsg }>
let blobs: Array<{ blob: Uint8Array; hash: string }>
let boxes: Record<string, BoxKeyPair>
let peers: NsPeer[]
let putFails: boolean
let ids: number
let onPut: (() => void) | undefined
/** How the fake bridge answers each job; undefined: it does not. */
let answer: ((job: { type: string; account: string }) => Record<string, unknown> | undefined) | undefined

const publish = (value = JSID, user = USER) =>
  store.publish(
    nsPublishOf({
      account: ACCT,
      user,
      host: '1234567-sb1.app.netsuite.com',
      fp: nsFingerprint(value),
      cookies: [{ name: 'JSESSIONID', value, domain: '1234567-sb1.app.netsuite.com', path: '/' }],
      origin: LAPTOP,
      login_at: now,
      seen_at: now,
    }),
  )
const advance = (ms: number) => {
  now += ms
  for (const t of timers) {
    if (t.done || t.at > now) continue
    t.done = true
    t.fn()
  }
}
/** Runs a take, the fake bridge answering jobs while it waits. */
async function take(from: string, takeId: string, grantId = 'grant-0001'): Promise<void> {
  const p = owner.onMessage(from, { t: 'take', grant_id: grantId, take_id: takeId, nonce: 'n'.repeat(22) })
  for (let i = 0; i < 5; i++) await Promise.resolve()
  for (const job of jobs.pending(LAPTOP, ['whoami'])) {
    const body = answer?.(job)
    if (body) jobs.result(LAPTOP, { id: job.id, type: job.type, ...body })
    else advance(11_000)
  }
  await p
}
const last = <T extends NsMsg['t']>(t: T) =>
  sent.filter(s => s.msg.t === t).at(-1)?.msg as Extract<NsMsg, { t: T }> | undefined
const codes = () => sent.filter(s => s.msg.t === 'take_no').map(s => (s.msg as { code: string }).code)
const good = () => ({ account: ACCT, user: USER, fp: nsFingerprint(JSID) })
const share = () =>
  writeNsShareSettings({ v: 1, deny_accounts: [], shared_accounts: [{ account: ACCT, user: USER }], personal: false })
const grantIt = (recipients = [B, C], ttlS?: number) =>
  owner.grant({ account: ACCT, user: USER, recipients, ...(ttlS && { ttlS }) })

beforeEach(async () => {
  isolatedHome()
  now = START
  timers = []
  sent = []
  blobs = []
  putFails = false
  onPut = undefined
  ids = 0
  answer = () => good()
  boxes = { [B]: await generateBoxKey(), [C]: await generateBoxKey() }
  peers = [
    { peer: B, name: 'ben', box: boxes[B]?.pub as string },
    { peer: C, name: 'cleo', box: boxes[C]?.pub as string },
  ]
  store = createNsStore({ now: () => now })
  jobs = createNsJobs({
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn }
      timers.push(t)
      return t
    },
    clearTimeout: h => {
      ;(h as { done?: boolean }).done = true
    },
    randomId: () => `job-${++ids}-xxxxxxxx`,
  })
  deps = {
    store,
    jobs,
    me: () => ({ peer: A, name: 'anna' }),
    peers: () => peers,
    send: async (to, msg) => {
      sent.push({ to: to.peer, msg })
      return true
    },
    putBlob: async (_to, blob, hash) => {
      onPut?.()
      if (putFails) return null
      blobs.push({ blob, hash })
      return '0b6c3a52-7c2a-4d0e-8f4e-3b0c9a1d2e44'
    },
    now: () => now,
    randomId: () => 'grant-0001',
    log: () => {},
  }
  owner = createNsOwner(deps)
  publish()
})

describe('grant', () => {
  test('nothing is shared by default, a denied account never, a shared one to trusted peers only', async () => {
    expect(await grantIt()).toEqual({ ok: false, why: 'policy' })
    writeNsShareSettings({
      v: 1,
      deny_accounts: [ACCT],
      shared_accounts: [{ account: ACCT, user: USER }],
      personal: false,
    })
    expect(await grantIt()).toEqual({ ok: false, why: 'policy' })
    share()
    expect(await grantIt([B, 'D'.repeat(43)])).toEqual({ ok: false, why: 'recipients' })
    expect(await grantIt([])).toEqual({ ok: false, why: 'recipients' })
    expect(await grantIt([B], 90_000)).toEqual({ ok: false, why: 'ttl' })
    expect(await grantIt()).toEqual({ ok: true, grant_id: 'grant-0001', sent: [B, C] })
    expect(sent.map(s => s.msg.t)).toEqual(['grant', 'grant'])
    expect(last('grant')).toMatchObject({ account: ACCT, user: USER, ttl_s: 43200, mode: 'shared_account' })
  })

  test('settings that do not read share nothing', async () => {
    share()
    expect(readNsShareSettings()?.shared_accounts).toHaveLength(1)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(nsShareSettingsFile(), '{')
    expect(readNsShareSettings()).toBeNull()
    expect(await grantIt()).toEqual({ ok: false, why: 'policy' })
  })
})

describe('take', () => {
  beforeEach(async () => {
    share()
    await grantIt()
    sent.length = 0
  })

  test('the session goes sealed to the taker, bound to take_ok, and nowhere in clear', async () => {
    await take(B, 'take-00001')
    const ok = last('take_ok') as NsTakeOkMsg
    expect(ok).toMatchObject({ take_id: 'take-00001', gen: 1, fp: nsFingerprint(JSID), lease_s: 36_000 })
    const about = {
      from: A,
      grant_id: 'grant-0001',
      take_id: 'take-00001',
      account: ACCT,
      user: USER,
      fp: ok.fp,
      gen: 1,
      lease_s: 36_000,
    }
    const opened = await openNsBlob(
      blobs[0]?.blob as Uint8Array,
      ok.hash,
      { peer: B, box: boxes[B] as BoxKeyPair },
      about,
    )
    expect(opened.ok).toBe(true)
    const plain = JSON.parse(new TextDecoder().decode((opened as { plain: Uint8Array }).plain))
    expect(plain).toMatchObject({ account: ACCT, user: USER, gen: 1, cookies: [{ name: 'JSESSIONID', value: JSID }] })
    const everywhere =
      JSON.stringify(sent) + readFileSync(nsShareFile(), 'utf8') + readFileSync(nsTransfersFile(), 'utf8')
    expect(everywhere).not.toContain('zebra-jsessionid')
    expect(Buffer.from(blobs[0]?.blob as Uint8Array).includes('zebra')).toBe(false)
  })

  test('the live session must be this user and this fp; no answer, an error or no user is none', async () => {
    const bad: Array<() => Record<string, unknown> | undefined> = [
      () => ({ ...good(), user: 'other@example.com' }),
      () => ({ ...good(), fp: '00000000' }),
      () => ({ account: ACCT, fp: good().fp }),
      () => ({ ...good(), error: 'no_session' }),
      () => undefined,
    ]
    let n = 0
    for (const b of bad) {
      answer = b
      await take(B, `take-bad-000${++n}`)
    }
    expect(codes()).toEqual(['none', 'none', 'none', 'none', 'none'])
    expect(last('take_ok')).toBeUndefined()
    expect(readNsState().leases).toEqual({})
  })

  test('a stored entry without a user, or of another one, is none; a lock is locked', async () => {
    store.forget(ACCT, USER)
    await take(B, 'take-00001')
    publish(JSID, 'other@example.com')
    await take(B, 'take-00002')
    store.forget(ACCT, 'other@example.com')
    publish()
    store.lock(ACCT, USER, { machine: 'm', profile: 'p', run_id: 'r' }, 60)
    await take(B, 'take-00003')
    expect(codes()).toEqual(['none', 'none', 'locked'])
  })

  test('two take at once: one take_ok, the other leased, one lease', async () => {
    const first = take(B, 'take-00001')
    const second = take(C, 'take-00002')
    await Promise.all([first, second])
    expect(sent.filter(s => s.msg.t === 'take_ok')).toHaveLength(1)
    expect(codes()).toEqual(['leased'])
    expect(Object.keys(readNsState().leases)).toHaveLength(1)
  })

  test('a peer not in the grant is untrusted; an unknown grant is none; a replay gets no answer', async () => {
    peers.push({ peer: 'D'.repeat(43), name: 'dan', box: boxes[B]?.pub as string })
    await take('D'.repeat(43), 'take-00001')
    await take(B, 'take-00002', 'grant-9999')
    expect(codes()).toEqual(['untrusted', 'none'])
    await take(B, 'take-00003')
    const n = sent.length
    await take(B, 'take-00003')
    expect(sent).toHaveLength(n)
  })

  test('an account taken out of the shared ones: policy', async () => {
    writeNsShareSettings({ v: 1, deny_accounts: [], shared_accounts: [], personal: false })
    await take(B, 'take-00001')
    expect(codes()).toEqual(['policy'])
  })

  test('five takes an hour for one peer, and the sixth is rate', async () => {
    for (let i = 1; i <= 6; i++) await take(B, `take-0000${i}`)
    expect(codes()).toEqual(['rate'])
    expect(sent.filter(s => s.msg.t === 'take_ok')).toHaveLength(5)
    advance(3_600_001)
    publish()
    await take(B, 'take-00007')
    expect(sent.filter(s => s.msg.t === 'take_ok')).toHaveLength(6)
  })

  test('a blob that does not go up leaves the account free', async () => {
    putFails = true
    await take(B, 'take-00001')
    expect(codes()).toEqual(['none'])
    putFails = false
    await take(C, 'take-00002')
    expect(last('take_ok')?.take_id).toBe('take-00002')
  })

  test('a revoke while the blob goes up: no take_ok, revoked', async () => {
    onPut = () => void owner.revoke('grant-0001')
    await take(B, 'take-00001')
    expect(last('take_ok')).toBeUndefined()
    expect(codes()).toEqual(['revoked'])
  })
})

describe('revoke, expiry, death and sign-out', () => {
  beforeEach(async () => {
    share()
    await grantIt()
    await take(B, 'take-00001')
    sent.length = 0
  })

  test('every recipient hears the revoke, the holder with the take to erase; the account is held', async () => {
    await owner.revoke('grant-0001')
    expect(sent.map(s => [s.to, (s.msg as { take_id?: string }).take_id ?? null])).toEqual([
      [B, 'take-00001'],
      [C, null],
    ])
    sent.length = 0
    await take(B, 'take-00002')
    expect(codes()).toEqual(['revoked'])
    sent.length = 0
    await owner.peerOnline(B)
    expect(sent.map(s => s.msg.t)).toEqual(['revoke'])
  })

  test('revoke pressed again: the holder is still named the take to erase', async () => {
    await owner.revoke('grant-0001')
    sent.length = 0
    await owner.revoke('grant-0001')
    expect(sent.find(s => s.to === B)?.msg).toMatchObject({ t: 'revoke', take_id: 'take-00001', gen: 1 })
  })

  test('the term runs out: the holder is told, and the next is held until a yes', async () => {
    advance(36_000_000 + 1)
    publish()
    await owner.tick()
    // The grant is still open: B erases by its own clock, and a revoke would close its offer.
    expect(sent).toEqual([])
    await owner.peerOnline(B)
    expect(sent.map(s => s.msg.t)).toEqual(['grant'])
    await take(C, 'take-00002')
    expect(codes()).toEqual(['held'])
    await owner.onMessage(B, {
      t: 'return',
      grant_id: 'grant-0001',
      take_id: 'take-00001',
      gen: 1,
      reason: 'expired',
      erased: 'yes',
      take_ids: ['take-00001'],
    })
    // The old session is idle by now: it is dying, and A signs in again.
    sent.length = 0
    await take(C, 'take-00003')
    expect(codes()).toEqual(['dying'])
    publish('zebra-jsessionid-8888')
    answer = () => ({ ...good(), fp: nsFingerprint('zebra-jsessionid-8888') })
    await take(C, 'take-00004')
    expect(last('take_ok')?.take_id).toBe('take-00004')
  })

  test('a new session at A or a dead one sends ns.dead and holds', async () => {
    publish('zebra-jsessionid-9999')
    await owner.tick()
    expect(last('dead')).toMatchObject({ take_id: 'take-00001', gen: 1, reason: 'session_changed' })
    expect(readNsTransfers().map(l => l.event)).toContain('held')
    await owner.tick()
    expect(sent.filter(s => s.msg.t === 'dead')).toHaveLength(1)
  })

  test('a board whose store is empty does not call the sessions dead', async () => {
    store.clear()
    await owner.tick()
    expect(sent).toEqual([])
  })

  test('sign out: the job carries the fp and gen that went, only confirmed releases', async () => {
    await owner.revokeAndSignOut('grant-0001')
    const [job] = jobs.pending(LAPTOP, ['logout-confirm'])
    expect(job).toMatchObject({ type: 'logout', account: ACCT, user: USER, fp: nsFingerprint(JSID), gen: 1 })
    expect(jobs.pending(LAPTOP, ['whoami'])).toEqual([])
    jobs.result(LAPTOP, { id: (job as { id: string }).id, type: 'logout', logout: 'unknown' })
    await Promise.resolve()
    expect(readNsTransfers().map(l => l.event)).not.toContain('released')
    await owner.revokeAndSignOut('grant-0001')
    const again = jobs.pending(LAPTOP, ['logout-confirm'])[0] as { id: string }
    jobs.result(LAPTOP, { id: again.id, type: 'logout', logout: 'confirmed' })
    await Promise.resolve()
    await Promise.resolve()
    expect(readNsTransfers().map(l => l.event)).toContain('released')
  })
})

describe('review of #1380', () => {
  beforeEach(async () => {
    share()
    await grantIt()
    await take(B, 'take-00001')
    sent.length = 0
  })

  test('a grant that ran out under a lease: the holder hears a revoke', async () => {
    now += 13 * 3_600_000
    await owner.tick()
    expect(sent.map(s => s.msg.t)).toContain('revoke')
  })

  test('a dead session is said again as dead, not as a revoke', async () => {
    store.dead(ACCT, nsFingerprint(JSID), 'logout')
    await owner.tick()
    sent.length = 0
    await owner.peerOnline(B)
    expect(sent.map(s => s.msg.t)).toEqual(['grant', 'dead'])
  })
})

describe('a new key after Grant (review of #1380)', () => {
  test('the grant holds the box it was made for: another one takes nothing and hears no grant', async () => {
    share()
    await grantIt()
    sent.length = 0
    peers = [{ peer: B, name: 'ben', box: (await generateBoxKey()).pub }]
    await take(B, 'take-00001')
    expect(codes()).toEqual(['untrusted'])
    sent.length = 0
    await owner.peerOnline(B)
    expect(sent).toEqual([])
  })
})

describe('review of the stack', () => {
  const lent = async () => {
    share()
    publish()
    await grantIt([B])
    await take(B, 'take-00001')
  }

  test('a retake is told what is left of the first take, not a new term', async () => {
    share()
    publish()
    await grantIt([B], 12 * 3600)
    await take(B, 'take-00001')
    for (let h = 0; h < 5; h++) {
      advance(3_600_000)
      store.touch(ACCT, nsFingerprint(JSID), LAPTOP)
    }
    publish()
    await take(B, 'take-00002')
    expect(codes()).toEqual([])
    expect(last('take_ok')?.lease_s).toBe(5 * 3600)
  })

  test('a sign-out that cannot sign out says so', async () => {
    await lent()
    owner = createNsOwner({ ...deps, jobs })
    expect(await owner.revokeAndSignOut('grant-0001')).toBe('revoked')
  })

  test('a board that restarted does not take its own count from 1 for a new session', async () => {
    share()
    publish('first')
    publish()
    await grantIt([B])
    await take(B, 'take-00001')
    store = createNsStore({ now: () => now })
    publish()
    owner = createNsOwner({ ...deps, store, jobs })
    sent.length = 0
    await owner.tick()
    expect(sent.filter(s => s.msg.t === 'dead')).toEqual([])
  })

  test('a refused take id is no take when it comes again', async () => {
    share()
    await grantIt([B])
    writeNsShareSettings({ v: 1, deny_accounts: [ACCT], shared_accounts: [], personal: false })
    await take(B, 'take-00001')
    expect(codes()).toEqual(['policy'])
    share()
    await take(B, 'take-00001')
    expect(last('take_ok')).toBeUndefined()
  })

  test('with sharing off no new take is issued', async () => {
    share()
    await grantIt([B])
    owner = createNsOwner({ ...deps, open: () => false })
    sent.length = 0
    await owner.peerOnline(B)
    expect(sent).toEqual([])
    await take(B, 'take-00001')
    expect(codes()).toEqual(['policy'])
  })
})

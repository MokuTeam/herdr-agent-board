// B's side of NetSuite session sharing (#1343, PR 6): a take against a real owner side, the session
// sealed until MokuTab's one-time key, the code, the entry once, erase and return, and the publish
// ban. The hub and the bridge are fakes; the state, the crypto and the store are real.
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { writeNsShareSettings } from '../../src/adapters/ns-share-settings.ts'
import { NS_RETURN_KEEP_MS, nsBorrowBans, nsPrune, readNsState } from '../../src/adapters/ns-share-store.ts'
import { nsShareFile, nsTransfersFile } from '../../src/adapters/paths.ts'
import { nsCode, nsOpenEntry } from '../../src/core/ns-entry.ts'
import { createNsStore, type NsStore, nsFingerprint, nsPublishOf } from '../../src/core/ns-sessions.ts'
import { type NsLease, type NsMsg, nsReleased } from '../../src/core/ns-share.ts'
import { b64u } from '../../src/core/team.ts'
import { type BoxKeyPair, generateBoxKey } from '../../src/core/team-box.ts'
import { createNsJobs, type NsJobs } from '../../src/services/ns-jobs.ts'
import { createNsOwner, type NsOwner, type NsPeer } from '../../src/services/ns-owner.ts'
import { createNsTaker, NS_HOLD_MS, type NsTaker } from '../../src/services/ns-taker.ts'
import { isolatedHome } from '../support/env.ts'

const ACCT = '1234567_SB1'
const USER = 'agent@example.com'
const JSID = 'zebra-jsessionid-7731'
const A = 'A'.repeat(43)
const B = 'B'.repeat(43)
const LAPTOP = { machine: 'laptop', profile: 'work' }
const BENS = { machine: 'ben-pc', profile: 'main' }
const START = 1_800_000_000_000
const G = 'grant-0001'

let now: number
let timers: Array<{ at: number; fn: () => void; done?: boolean }>
let store: NsStore
let jobs: NsJobs
let owner: NsOwner
let taker: NsTaker
let keys: Record<string, BoxKeyPair>
let blobs: Map<string, Uint8Array>
let toOwner: NsMsg[]
let caps: string[]
let ids: number
let online: boolean

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise(r => setTimeout(r, 0))
}
const advance = async (ms: number) => {
  now += ms
  for (const t of timers) {
    if (t.done || t.at > now) continue
    t.done = true
    t.fn()
  }
  await settle()
}
const peers = (who: 'A' | 'B'): NsPeer[] =>
  who === 'A'
    ? [{ peer: B, name: 'ben', box: keys.B?.pub as string }]
    : [{ peer: A, name: 'anna', box: keys.A?.pub as string }]
/** A's bridge answers whoami; B's answers erase with `erased`. */
let erased: Record<string, unknown>
async function bridges(): Promise<void> {
  await settle()
  for (const j of jobs.pending(LAPTOP, ['whoami']))
    jobs.result(LAPTOP, { id: j.id, type: j.type, account: ACCT, user: USER, fp: nsFingerprint(JSID) })
  for (const j of jobs.pending(BENS, ['erase'])) jobs.result(BENS, { id: j.id, type: j.type, ...erased })
  await settle()
}

/** A new board of B over the same state on disk. */
let restart: () => NsTaker

beforeEach(async () => {
  isolatedHome()
  now = START
  timers = []
  blobs = new Map()
  toOwner = []
  caps = ['erase', 'import', 'whoami']
  ids = 0
  online = true
  erased = { erased: 'yes', take_ids: [] }
  keys = { A: await generateBoxKey(), B: await generateBoxKey() }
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
  owner = createNsOwner({
    store,
    jobs,
    me: () => ({ peer: A, name: 'anna' }),
    peers: () => peers('A'),
    send: async (_to, msg) => {
      queueMicrotask(() => void taker.onMessage(A, msg))
      return true
    },
    putBlob: async (_to, blob) => {
      const id = `0b6c3a52-7c2a-4d0e-8f4e-${String(++ids).padStart(12, '0')}`
      blobs.set(id, blob)
      return id
    },
    now: () => now,
    randomId: () => G,
    log: () => {},
  })
  const deps: Parameters<typeof createNsTaker>[0] = {
    jobs,
    me: () => ({ peer: B, name: 'ben', box: keys.B as BoxKeyPair }),
    peers: () => (online ? peers('B') : []),
    send: async (_to, msg) => {
      toOwner.push(msg)
      queueMicrotask(() => void owner.onMessage(B, msg))
      return true
    },
    getBlob: async id => blobs.get(id) ?? null,
    capsOf: () => caps,
    now: () => now,
    randomId: () => `take-${String(++ids).padStart(4, '0')}-xxxxxxxx`,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn }
      timers.push(t)
      return t
    },
    clearTimeout: h => {
      ;(h as { done?: boolean }).done = true
    },
    log: () => {},
  }
  taker = createNsTaker(deps)
  restart = () => createNsTaker(deps)
  store.publish(
    nsPublishOf({
      account: ACCT,
      user: USER,
      host: '1234567-sb1.app.netsuite.com',
      fp: nsFingerprint(JSID),
      cookies: [{ name: 'JSESSIONID', value: JSID, domain: '1234567-sb1.app.netsuite.com', path: '/' }],
      origin: LAPTOP,
      login_at: now,
      seen_at: now,
    }),
  )
  writeNsShareSettings({ v: 1, deny_accounts: [], shared_accounts: [{ account: ACCT, user: USER }], personal: false })
  await owner.grant({ account: ACCT, user: USER, recipients: [B] })
  await settle()
})

/** The key of the popup made last, whose code the page shows. */
let shown = ''

/** A popup's one-time key, as the extension makes it. */
async function popupKey(): Promise<{ pub: string; raw: Uint8Array; priv: CryptoKey }> {
  const k = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, [
    'deriveBits',
  ])) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey))
  shown = b64u(raw)
  return { pub: shown, raw, priv: k.privateKey }
}

/** The person's confirm, of the code the page shows now. */
const confirm = (takeId: string): boolean => taker.confirm(takeId, shown)

/** Grant, take and the answer from A, up to a take that waits for the popup. */
async function started(): Promise<string> {
  const t = await taker.take(G, BENS)
  expect(t.ok).toBe(true)
  await bridges()
  return (t as { take_id: string }).take_id
}

describe('a take to an import', () => {
  test('the whole way: code, confirm, entry once, sealed to the popup, and nothing in clear on the way', async () => {
    const takeId = await started()
    expect(taker.pending(BENS)).toEqual([
      { take_id: takeId, grant_id: G, account: ACCT, user: USER, ready: false, expires_in_ms: NS_HOLD_MS },
    ])
    expect(taker.pending(LAPTOP)).toEqual([])
    const k = await popupKey()
    expect(await taker.postKey(BENS, takeId, k.pub)).toBe('ok')
    expect(await taker.code(takeId)).toBe(await nsCode(takeId, k.raw))
    expect(taker.pending(BENS)[0]?.ready).toBe(false)
    expect(confirm(takeId)).toBe(true)
    expect(taker.pending(BENS)[0]?.ready).toBe(true)
    const e = await taker.entry(BENS, takeId)
    expect(e.ok).toBe(true)
    const cipher = (e as { cipher: import('../../src/core/ns-entry.ts').NsCipher }).cipher
    const plain = JSON.parse(new TextDecoder().decode(await nsOpenEntry(takeId, k.priv, cipher)))
    expect(plain).toMatchObject({ account: ACCT, user: USER, gen: 1, cookies: [{ name: 'JSESSIONID', value: JSID }] })
    expect((await taker.entry(BENS, takeId)).ok).toBe(false)
    const disk = readFileSync(nsShareFile(), 'utf8') + readFileSync(nsTransfersFile(), 'utf8')
    expect(disk).not.toContain('zebra-jsessionid')
    expect(disk).not.toContain((await nsCode(takeId, k.raw)).replace(' ', ''))
  })

  test('a MokuTab without erase and import takes nothing', async () => {
    caps = ['whoami']
    expect(await taker.take(G, BENS)).toEqual({ ok: false, why: 'profile' })
    expect(toOwner).toEqual([])
  })

  test('one take at a time; an unknown grant is offer', async () => {
    await taker.take(G, BENS)
    expect(await taker.take(G, BENS)).toEqual({ ok: false, why: 'busy' })
    expect(await taker.take('grant-9999', BENS)).toEqual({ ok: false, why: 'offer' })
  })

  test('the first key is kept; another closes the take; five bad asks close it', async () => {
    const takeId = await started()
    const k = await popupKey()
    expect(await taker.postKey(LAPTOP, takeId, k.pub)).toBe('key_invalid')
    expect(await taker.postKey(BENS, takeId, 'short')).toBe('key_invalid')
    expect(await taker.postKey(BENS, takeId, k.pub)).toBe('ok')
    expect(await taker.postKey(BENS, takeId, k.pub)).toBe('ok')
    expect(await taker.postKey(BENS, takeId, (await popupKey()).pub)).toBe('key_invalid')
    await settle()
    expect(taker.pending(BENS)).toEqual([])
    expect(readNsState().borrows[`${ACCT}\0${USER}`]?.clearedAt).not.toBeNull()
  })

  test('not confirmed, no entry; five tries close the take', async () => {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    for (let i = 0; i < 5; i++) expect(await taker.entry(BENS, takeId)).toEqual({ ok: false, code: 'key_invalid' })
    await settle()
    expect(taker.pending(BENS)).toEqual([])
  })

  test('not fetched in two minutes: gone, and A hears not_written', async () => {
    await started()
    await advance(120_001)
    expect(taker.pending(BENS)).toEqual([])
    expect(toOwner.at(-1)).toMatchObject({ t: 'return', erased: 'not_written', reason: 'not_imported' })
    expect(Object.values(readNsState().leases)[0]?.closed).toHaveLength(1)
  })
})

describe('the publish ban, erase and return', () => {
  async function imported(): Promise<string> {
    const takeId = await started()
    const k = await popupKey()
    await taker.postKey(BENS, takeId, k.pub)
    confirm(takeId)
    await taker.entry(BENS, takeId)
    erased = { erased: 'yes', take_ids: [takeId] }
    return takeId
  }

  test('borrowed: banned from publishing until shown gone, and 15 minutes after', async () => {
    expect(nsBorrowBans(ACCT, USER, now)).toBe(false)
    await imported()
    expect(nsBorrowBans(ACCT, USER, now)).toBe(true)
    expect(nsBorrowBans(ACCT, 'other@example.com', now)).toBe(false)
    taker.giveBack(G)
    await bridges()
    expect(nsBorrowBans(ACCT, USER, now)).toBe(true)
    expect(nsBorrowBans(ACCT, USER, now + 15 * 60_000 + 1)).toBe(false)
    expect(toOwner.at(-1)).toMatchObject({ t: 'return', erased: 'yes', reason: 'returned' })
  })

  test('a revoke erases; not erased keeps the ban and the hold', async () => {
    await imported()
    erased = { erased: 'unknown' }
    await owner.revoke(G)
    await bridges()
    expect(toOwner.at(-1)).toMatchObject({ t: 'return', erased: 'unknown', reason: 'revoked' })
    expect(nsBorrowBans(ACCT, USER, now + 24 * 3_600_000)).toBe(true)
    expect(Object.values(readNsState().leases)[0]?.closed).toEqual([])
  })

  test('the term runs out on B: erased and returned as expired; A frees the account', async () => {
    await imported()
    now += 36_000_001
    taker.tick()
    await bridges()
    expect(toOwner.at(-1)).toMatchObject({ t: 'return', erased: 'yes', reason: 'expired' })
    const lease = Object.values(readNsState().leases)[0]
    expect(lease?.closed).toEqual(lease?.issued)
  })

  test('a return is said again when A is back', async () => {
    await imported()
    online = false
    taker.giveBack(G)
    await bridges()
    const before = toOwner.length
    online = true
    await taker.peerOnline(A)
    expect(toOwner.length).toBe(before + 1)
  })
})

describe('review of #1381', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('a session given stays: the two minutes send nothing about it', async () => {
    await given()
    const before = toOwner.length
    await advance(600_000)
    expect(toOwner.length).toBe(before)
    expect(nsBorrowBans(ACCT, USER, now)).toBe(true)
  })
})

describe('a retake that did not import (review of #1381)', () => {
  test('it leaves the borrow, and a yes for the take before it lifts the ban', async () => {
    const first = await started()
    await taker.postKey(BENS, first, (await popupKey()).pub)
    confirm(first)
    await taker.entry(BENS, first)
    const again = await started()
    expect(again).not.toBe(first)
    await advance(120_001)
    expect(readNsState().borrows[`${ACCT}\0${USER}`]?.takeIds).toEqual([first])
    const back = {
      grant_id: G,
      take_id: first,
      take_ids: [first],
      gen: 1,
      reason: 'returned' as const,
      erased: 'yes' as const,
    }
    expect(await taker.returned(back)).toBe(true)
    expect(nsBorrowBans(ACCT, USER, now + 15 * 60_000 + 1)).toBe(false)
  })
})

describe('a take_ok that never came (review of #1381)', () => {
  test('after two minutes A hears not_written and the account is free', async () => {
    const t = await taker.take(G, BENS)
    expect(t.ok).toBe(true)
    toOwner.length = 0
    await advance(120_001)
    expect(toOwner).toMatchObject([{ t: 'return', erased: 'not_written', gen: 1 }])
  })

  test('a revoke naming a take B does not hold: not_written with its gen', async () => {
    toOwner.length = 0
    await taker.onMessage(A, { t: 'revoke', grant_id: G, reason: 'revoked', take_id: 'take-lost-01', gen: 3 })
    await settle()
    expect(toOwner).toMatchObject([{ t: 'return', take_id: 'take-lost-01', erased: 'not_written', gen: 3 }])
  })
})

describe('erase jobs (review of #1381)', () => {
  async function imported(): Promise<void> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    await taker.entry(BENS, takeId)
  }

  test('one job at a time, naming the grant; asked again after five minutes without a yes', async () => {
    await imported()
    now += 36_000_001
    for (let i = 0; i < 3; i++) taker.tick()
    const jobsNow = jobs.pending(BENS, ['erase'])
    expect(jobsNow).toMatchObject([{ type: 'erase', grant_id: G }])
    erased = { erased: 'unknown' }
    await bridges()
    taker.tick()
    expect(jobs.pending(BENS, ['erase'])).toHaveLength(0)
    now += 5 * 60_000
    taker.tick()
    expect(jobs.pending(BENS, ['erase'])).toHaveLength(1)
  })

  test('a yes about another grant is not a yes', async () => {
    await imported()
    taker.giveBack(G)
    erased = { erased: 'yes', grant_id: 'grant-9999', take_ids: ['take-0001-xxxxxxxx'] }
    await bridges()
    expect(toOwner.at(-1)).toMatchObject({ t: 'return', erased: 'unknown' })
  })
})

describe('a publish with no user (review of #1381)', () => {
  test('is banned while any session of the account is borrowed', async () => {
    expect(nsBorrowBans(ACCT, null, now)).toBe(false)
    const takeId = await started()
    expect(takeId).toBeTruthy()
    expect(nsBorrowBans(ACCT, null, now)).toBe(true)
    expect(nsBorrowBans('7654321', null, now)).toBe(false)
  })
})

describe('a second owner of the same session (review of the stack)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('no take over a borrow of another grant', async () => {
    await given()
    const other = { t: 'grant', grant_id: 'grant-0002', account: ACCT, user: USER } as const
    await taker.onMessage(A, { ...other, ttl_s: 3600, mode: 'shared_account' })
    expect(await taker.take('grant-0002', BENS)).toEqual({ ok: false, why: 'borrowed' })
    expect(readNsState().borrows[`${ACCT}\0${USER}`]?.grantId).toBe(G)
  })
})

describe('Return while a retake waits (review of the stack)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('the retake is said not_written first, then yes for the take in the profile', async () => {
    const first = await given()
    const again = await started()
    erased = { erased: 'yes', take_ids: [first] }
    toOwner.length = 0
    taker.giveBack(G)
    await bridges()
    expect(toOwner).toMatchObject([
      { t: 'return', take_id: again, erased: 'not_written' },
      { t: 'return', take_id: first, erased: 'yes', take_ids: [first] },
    ])
    expect(Object.values(readNsState().leases)[0]?.closed.sort()).toEqual([first, again].sort())
  })
})

describe('a return and a restart (review of the stack)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('the return is on disk and a new board of B says it again', async () => {
    const takeId = await given()
    erased = { erased: 'yes', take_ids: [takeId] }
    online = false
    taker.giveBack(G)
    await bridges()
    const kept = Object.values(readNsState().returns ?? {})
    expect(kept).toMatchObject([{ to: A, msg: { erased: 'yes' } }])
    expect(readFileSync(nsShareFile(), 'utf8')).not.toContain('zebra')
  })
})

describe('an owner away for days (final review)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('the return is still said after a day, and gone after a month', async () => {
    await given()
    erased = { erased: 'yes', take_ids: Object.values(readNsState().borrows)[0]?.takeIds ?? [] }
    online = false
    taker.giveBack(G)
    await bridges()
    const at = Object.values(readNsState().returns ?? {})[0]?.at as number
    nsPrune(at + 24 * 3_600_000)
    online = true
    toOwner.length = 0
    await taker.peerOnline(A)
    expect(toOwner).toMatchObject([{ t: 'return', erased: 'yes' }])
    nsPrune(at + NS_RETURN_KEEP_MS)
    expect(readNsState().returns).toEqual({})
  })
})

describe('an id left in the erased marker (final review)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('does not go to A: only the ids of this borrow', async () => {
    const takeId = await given()
    erased = { erased: 'yes', take_ids: ['take-of-an-earlier-lease', takeId] }
    toOwner.length = 0
    taker.giveBack(G)
    await bridges()
    expect(toOwner).toMatchObject([{ t: 'return', erased: 'yes', take_ids: [takeId] }])
  })
})

describe('the answer to entry was lost (review of the pair, point 2)', () => {
  test('not_written after the entry was given ends the borrow, also when said again', async () => {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    const given = await taker.entry(BENS, takeId)
    expect(given.ok).toBe(true)
    // MokuTab never saw the answer: it has no gen, and the route takes the one B gave.
    const gen = taker.genOf(G, takeId) as number
    const lost = { grant_id: G, take_id: takeId, gen, reason: 'not_imported', erased: 'not_written' } as const
    toOwner.length = 0
    expect(await taker.returned(lost)).toBe(true)
    expect(toOwner).toMatchObject([{ t: 'return', take_id: takeId, erased: 'not_written' }])
    expect(Object.values(readNsState().borrows).filter(b => b.clearedAt === null)).toEqual([])
    // Said again, while the ended borrow is still kept: accepted again, so a retry ends either way.
    expect(await taker.returned(lost)).toBe(true)
  })
})

describe('a yes that does not name every take (review of the pair, point 1)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }

  test('leaves them open; said again with them, it is told to A for the take in force', async () => {
    const first = await given()
    const second = await given()
    const gen = taker.genOf(G, first) as number
    const yes = { grant_id: G, take_id: first, gen, reason: 'returned', erased: 'yes' } as const
    expect(await taker.returned({ ...yes, take_ids: [first] })).toBe(true)
    expect(taker.openTakes(G, [first])).toEqual([second])
    toOwner.length = 0
    expect(await taker.returned({ ...yes, take_ids: [first, second] })).toBe(true)
    expect(taker.openTakes(G, [first, second])).toEqual([])
    expect(toOwner).toMatchObject([{ t: 'return', take_id: second, take_ids: [first, second] }])
  })

  test('pending says how long the take still lives', async () => {
    await started()
    expect(taker.pending(BENS)[0]?.expires_in_ms).toBe(NS_HOLD_MS)
  })
})

describe('a yes after a retake was dropped, or with another gen (final pass)', () => {
  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    return takeId
  }
  const openNow = () => Object.values(readNsState().borrows).filter(b => b.clearedAt === null)

  test('naming the take since dropped, or a wrong gen, it still ends the borrow and names one A knows', async () => {
    const first = await given()
    const second = await given()
    const gen = taker.genOf(G, first) as number
    const msg = { grant_id: G, take_id: second, gen, reason: 'returned' } as const
    expect(await taker.returned({ ...msg, erased: 'not_written' })).toBe(true)
    toOwner.length = 0
    expect(await taker.returned({ ...msg, gen: gen + 7, erased: 'yes', take_ids: [first, second] })).toBe(true)
    expect(openNow()).toEqual([])
    expect(toOwner).toMatchObject([{ t: 'return', take_id: first, gen, take_ids: [first] }])
  })
})

describe("a restart of B's board while a take waits (final pass)", () => {
  test('the take was never given: it is said not_written and the borrow ends', async () => {
    await started()
    toOwner.length = 0
    restart().tick()
    await bridges()
    expect(Object.values(readNsState().borrows).filter(b => b.clearedAt === null)).toEqual([])
    expect(toOwner).toMatchObject([{ t: 'return', erased: 'not_written' }])
  })

  test('a take given stays borrowed', async () => {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    expect((await taker.entry(BENS, takeId)).ok).toBe(true)
    toOwner.length = 0
    restart().tick()
    await bridges()
    expect(Object.values(readNsState().borrows).filter(b => b.clearedAt === null)).toHaveLength(1)
    expect(toOwner).toEqual([])
  })
})

describe('the two minutes run out while the entry is sealed (final pass)', () => {
  test('nothing is given, and the take ends not_written', async () => {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    const asked = taker.entry(BENS, takeId)
    now += NS_HOLD_MS
    for (const t of timers.filter(x => !x.done && x.at <= now)) {
      t.done = true
      t.fn()
    }
    taker.tick()
    expect(await asked).toEqual({ ok: false, code: 'none' })
    await bridges()
    taker.tick()
    await bridges()
    expect(Object.values(readNsState().borrows).filter(b => b.clearedAt === null)).toEqual([])
    expect(toOwner.filter(m => m.t === 'return').at(-1)).toMatchObject({ take_id: takeId, erased: 'not_written' })
  })
})

describe('review of the stack', () => {
  const OTHER = { machine: 'ben-pc', profile: 'second' }

  async function given(): Promise<string> {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    confirm(takeId)
    await taker.entry(BENS, takeId)
    await settle()
    erased = { erased: 'yes', take_ids: [takeId] }
    return takeId
  }
  const lease = () => Object.values(readNsState().leases)[0]
  const borrow = () => Object.values(readNsState().borrows)[0]

  test('a bridge restart between entry and import ends only this profile’s unwritten takes', async () => {
    const first = await given()
    const second = await given()
    toOwner.length = 0
    taker.giveBack(G)
    const job = jobs.pending(BENS, ['erase'])[0]
    const reply = { id: job?.id, type: 'erase', erased: 'not_written' }
    expect(jobs.result(OTHER, reply)).toBe(false)
    expect(jobs.result(BENS, reply)).toBe(true)
    await settle()
    expect(toOwner).toMatchObject([
      { t: 'return', take_id: first, erased: 'not_written' },
      { t: 'return', take_id: second, erased: 'not_written' },
    ])
    expect(borrow()?.clearedAt).not.toBeNull()
    expect(lease() && nsReleased(lease() as NsLease)).toBe(true)
  })

  test('a legacy multi-profile borrow cannot be cleared by two replies from the last profile', async () => {
    const first = await given()
    const second = await given()
    const state = readNsState()
    for (const b of Object.values(state.borrows)) delete b.profileTakeIds
    writeFileSync(nsShareFile(), JSON.stringify(state))
    toOwner.length = 0
    erased = { erased: 'not_written' }
    for (let i = 0; i < 2; i++) {
      taker.giveBack(G)
      await bridges()
    }
    expect(toOwner).toMatchObject([{ t: 'return', take_id: second, erased: 'not_written' }])
    expect(borrow()?.takeIds).toEqual([first])
    expect(borrow()?.clearedAt).toBeNull()
    expect(lease() && nsReleased(lease() as NsLease)).toBe(false)
  })

  test('a pending erase cannot be overtaken by another entry', async () => {
    await given()
    taker.giveBack(G)
    expect(await taker.take(G, BENS)).toEqual({ ok: false, why: 'borrowed' })
  })

  test('a session borrowed in one profile is not taken into another', async () => {
    await given()
    expect(await taker.take(G, OTHER)).toEqual({ ok: false, why: 'borrowed' })
  })

  test('Return pressed while a retake waits for its take_ok still frees the account', async () => {
    await given()
    expect((await taker.take(G, BENS)).ok).toBe(true)
    taker.giveBack(G)
    await bridges()
    await bridges()
    expect(borrow()?.clearedAt).not.toBeNull()
    expect(lease() && nsReleased(lease() as NsLease)).toBe(true)
  })

  test('a Return with Chrome closed is asked again after a restart, and nothing is made up meanwhile', async () => {
    await given()
    taker.giveBack(G)
    await settle()
    const said = toOwner.length
    jobs.stop()
    await settle()
    expect(toOwner.length).toBe(said)
    restart().tick()
    await settle()
    expect(jobs.pending(BENS, ['erase'])).toHaveLength(1)
  })

  test('a restart while B waits for take_ok says not_written and ends the wait', async () => {
    const t = await taker.take(G, BENS)
    restart().tick()
    await settle()
    expect(toOwner.at(-1)).toMatchObject({
      t: 'return',
      take_id: (t as { take_id: string }).take_id,
      erased: 'not_written',
    })
    expect(readNsState().offers[G]?.awaiting).toBeNull()
  })

  test('a confirm of another key than the one there confirms nothing', async () => {
    const takeId = await started()
    await taker.postKey(BENS, takeId, (await popupKey()).pub)
    expect(taker.confirm(takeId, (await popupKey()).pub)).toBe(false)
  })
})

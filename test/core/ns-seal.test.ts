// The sealing of NetSuite session sharing (#1343, PR 2): what a hub relays of a `ns` message is
// sealed to the taker's box, and the blob with the session is bound to everything `take_ok` says.
import { describe, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  NS_TTL_S,
  type NsBlobAbout,
  type NsMe,
  openNsBlob,
  openNsMsg,
  sealNsBlob,
  sealNsMsg,
} from '../../src/core/ns-seal.ts'
import type { NsGrantMsg } from '../../src/core/ns-share.ts'
import { b64u, checkMessage, readNsSealed, unb64u } from '../../src/core/team.ts'
import { generateBoxKey } from '../../src/core/team-box.ts'

const A = 'A'.repeat(43)
const B = 'B'.repeat(43)
const C = 'C'.repeat(43)
const me = async (peer: string): Promise<NsMe> => ({ peer, box: await generateBoxKey() })
const to = (m: NsMe) => ({ peer: m.peer, box: m.box.pub })
const grant: NsGrantMsg = {
  t: 'grant',
  grant_id: 'grant-zebra-0001',
  account: '7777777',
  user: 'canary@zebra.example',
  ttl_s: 3600,
  mode: 'shared_account',
}
const flip = (s: string): string => {
  const b = unb64u(s) as Uint8Array
  b[b.length - 1] = (b[b.length - 1] as number) ^ 1
  return b64u(b)
}

describe('a sealed message', () => {
  test('opens for the board it was sealed for, from the board that sealed it, and reads back whole', async () => {
    const b = await me(B)
    const sealed = await sealNsMsg(grant, A, to(b))
    assert.deepEqual(readNsSealed(sealed), sealed)
    assert.deepEqual(await openNsMsg(sealed, A, b), grant)
    const said = JSON.stringify(sealed)
    for (const marker of ['grant-zebra', '7777777', 'canary', 'zebra.example'])
      assert.equal(said.includes(marker), false)
  })

  test('not for another box, another sender or changed bytes', async () => {
    const b = await me(B)
    const sealed = await sealNsMsg(grant, A, to(b))
    assert.equal(await openNsMsg(sealed, A, await me(B)), null)
    assert.equal(await openNsMsg(sealed, C, b), null)
    assert.equal(await openNsMsg({ ...sealed, data: flip(sealed.data) }, A, b), null)
    assert.equal(await openNsMsg({ ...sealed, key: flip(sealed.key) }, A, b), null)
  })

  test('what opens must still be a message of ns', async () => {
    const b = await me(B)
    const sealed = await sealNsMsg({ ...grant, ttl_s: 5 } as NsGrantMsg, A, to(b))
    assert.equal(await openNsMsg(sealed, A, b), null)
  })

  test('body.ns: exactly three fields of their lengths', async () => {
    const sealed = await sealNsMsg(grant, A, to(await me(B)))
    for (const bad of [
      { ...sealed, extra: 1 },
      { eph: sealed.eph, key: sealed.key },
      { ...sealed, eph: 'x' },
      { ...sealed, key: sealed.eph },
      { ...sealed, data: 'x'.repeat(8193) },
      { ...sealed, data: '!!' },
      null,
      [],
    ])
      assert.equal(readNsSealed(bad), null, JSON.stringify(bad)?.slice(0, 60))
  })

  test('a board takes body.ns only alone', async () => {
    const sealed = await sealNsMsg(grant, A, to(await me(B)))
    const msg = (body: Record<string, unknown>) =>
      JSON.stringify({
        v: 1,
        id: '0b6c3a52-7c2a-4d0e-8f4e-3b0c9a1d2e44',
        from: A,
        to: B,
        kind: 'question',
        reply_to: null,
        ts: '2026-01-01T00:00:00.000Z',
        ttl_s: 120,
        body,
      })
    const good = checkMessage(msg({ text: 'ns', ns: sealed }), A)
    assert.ok(good.ok)
    assert.deepEqual(good.msg.body, { text: 'ns', ns: sealed })
    for (const extra of [{ via: 'agent' }, { thread: { id: 'general' } }, { at: 'abc' }])
      assert.equal(checkMessage(msg({ text: 'ns', ns: sealed, ...extra }), A).ok, false, JSON.stringify(extra))
    assert.equal(checkMessage(msg({ text: 'ns', ns: { ...sealed, x: 1 } }), A).ok, false)
  })

  test('each kind has a short life', () => {
    for (const t of ['take', 'take_ok', 'take_no'] as const) assert.equal(NS_TTL_S[t], 120)
    for (const t of ['grant', 'revoke', 'return', 'dead'] as const) assert.equal(NS_TTL_S[t], 3600)
  })
})

describe('the blob with the session', () => {
  const about: NsBlobAbout = {
    from: A,
    grant_id: 'grant-zebra-0001',
    take_id: 'take-zebra-0001',
    account: '7777777',
    user: 'canary@zebra.example',
    fp: 'abcdef01',
    gen: 2,
    lease_s: 600,
  }
  const plain = new TextEncoder().encode('{"cookies":[{"value":"zebra-marker-7731"}]}')

  test('opens with the signed hash and the same words; its bytes say nothing', async () => {
    const b = await me(B)
    const { blob, hash } = await sealNsBlob(plain, to(b), about)
    const opened = await openNsBlob(blob, hash, b, about)
    assert.deepEqual(opened, { ok: true, plain })
    assert.equal(Buffer.from(blob).includes('zebra'), false)
  })

  test('the hash first: a blob another sealed for B, or a changed one, is refused as hash', async () => {
    const b = await me(B)
    const real = await sealNsBlob(plain, to(b), about)
    const forged = await sealNsBlob(new TextEncoder().encode('{"cookies":[]}'), to(b), about)
    assert.deepEqual(await openNsBlob(forged.blob, real.hash, b, about), { ok: false, why: 'hash' })
    const changed = real.blob.slice()
    changed[changed.length - 1] = (changed.at(-1) as number) ^ 1
    assert.deepEqual(await openNsBlob(changed, real.hash, b, about), { ok: false, why: 'hash' })
    assert.deepEqual(await openNsBlob(real.blob, 'short', b, about), { ok: false, why: 'hash' })
  })

  test('every word it is bound to: change one and it does not open', async () => {
    const b = await me(B)
    const { blob, hash } = await sealNsBlob(plain, to(b), about)
    const changes: Partial<NsBlobAbout>[] = [
      { from: C },
      { grant_id: 'grant-zebra-0002' },
      { take_id: 'take-zebra-0002' },
      { account: '7777778' },
      { user: 'other@zebra.example' },
      { fp: 'abcdef02' },
      { gen: 3 },
      { lease_s: 601 },
    ]
    for (const c of changes)
      assert.deepEqual(
        await openNsBlob(blob, hash, b, { ...about, ...c }),
        { ok: false, why: 'key' },
        JSON.stringify(c),
      )
    assert.deepEqual(await openNsBlob(blob, hash, await me(B), about), { ok: false, why: 'key' })
    const tiny = new Uint8Array(10)
    const tinyHash = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', tiny)))
    assert.deepEqual(await openNsBlob(tiny, tinyHash, b, about), { ok: false, why: 'key' })
  })
})

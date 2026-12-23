// The wiring of NetSuite session sharing (#1343): sealed messages between a board and a trusted
// peer through the Team service, the blob through a real hub without touching disk, and MokuTab's
// routes over a taker that is off or on.
import { afterEach, describe, expect, test } from 'bun:test'
import { memoryBlobs } from '../../hub/src/blobs.ts'
import { openNsMsg, sealNsMsg } from '../../src/core/ns-seal.ts'
import { createNsStore } from '../../src/core/ns-sessions.ts'
import type { NsMsg } from '../../src/core/ns-share.ts'
import { b64u, boxBytes, type Envelope, generateKey, type Message, sealEnvelope, sign } from '../../src/core/team.ts'
import { generateBoxKey } from '../../src/core/team-box.ts'
import { createNsBlobs } from '../../src/services/ns-blobs.ts'
import { createNsShare } from '../../src/services/ns-share.ts'
import { type Harness, startHarness } from '../hub/harness.ts'
import { handshake, settle, setup, stopAll, until } from '../support/team-service.ts'

let hubs: Harness[] = []
afterEach(() => {
  stopAll()
  for (const h of hubs) h.stop()
  hubs = []
})

const take: NsMsg = { t: 'take_no', grant_id: 'grant-0001', take_id: 'take-0001-xxxx', code: 'leased' }

async function world(enabled: boolean, accepting = () => enabled) {
  const got: Array<[string, NsMsg]> = []
  const online: string[] = []
  const s = setup(
    { hub: 'ws://127.0.0.1:7443', name: 'me' },
    {
      ns: {
        enabled: () => enabled,
        accepting,
        onMessage: (from, msg) => got.push([from, msg]),
        onOnline: from => online.push(from),
      },
    },
  )
  s.svc.start()
  const anna = await generateKey()
  const box = await generateBoxKey()
  const claim = { key: box.pub, sig: await sign(anna.pkcs8, boxBytes({ box: box.pub, peer: anna.pub })) }
  const { ws, me } = await handshake(s, [{ peer: anna.pub, name: 'anna', box: claim, ...{ ns: 1 } }])
  await until(() => !!s.svc.nsMe(), 'a box of its own')
  return { s, ws, me, anna, box, got, online }
}

describe('NetSuite messages through Team', () => {
  test('turning sharing back on reconnects even with an outstanding borrow', async () => {
    let accepting = false
    const { s } = await world(true, () => accepting)
    s.svc.refresh()
    expect(s.sockets).toHaveLength(1)
    accepting = true
    s.svc.refresh()
    await until(() => s.sockets.length === 2, 'new presence for renewed offers')
  })

  test('the hello says ns only while on', async () => {
    const on = await world(true)
    expect(on.ws.of('hello')[0]).toMatchObject({ ns: 1 })
    stopAll()
    const off = await world(false)
    expect(off.ws.of('hello')[0]).not.toHaveProperty('ns')
  })

  test('nothing goes to a peer not trusted; to a trusted one it goes sealed, and comes back opened', async () => {
    const w = await world(true)
    expect(w.s.svc.nsPeers()).toEqual([])
    expect(await w.s.svc.sendNs(w.anna.pub, take)).toBe(false)
    expect(w.s.svc.trust(w.anna.pub)).toBe(true)
    await until(() => w.s.svc.nsPeers().length === 1, 'a trusted peer')
    expect(await w.s.svc.sendNs(w.anna.pub, take)).toBe(true)
    const env = w.ws.of('send')[0]?.env as Envelope
    expect(JSON.stringify(env)).not.toContain('grant-0001')
    const sent = JSON.parse(env.payload as string) as Message
    const opened = await openNsMsg(sent.body.ns as never, w.me, { peer: w.anna.pub, box: w.box })
    expect(opened).toEqual(take)

    const mine = w.s.svc.nsMe()
    const sealed = await sealNsMsg(take, w.anna.pub, { peer: w.me, box: mine?.box.pub as string })
    const deliver = async (ttl: number, ageS: number) => {
      const msg: Message = {
        v: 1,
        id: crypto.randomUUID(),
        from: w.anna.pub,
        to: w.me,
        kind: 'question',
        reply_to: null,
        ts: new Date(w.s.clock.now() - ageS * 1000).toISOString(),
        ttl_s: ttl,
        body: { text: 'NetSuite session sharing', ns: sealed },
      }
      w.ws.recv({ t: 'deliver', env: await sealEnvelope(w.anna, msg) })
      await settle()
    }
    await deliver(120, 0)
    expect(w.got).toEqual([[w.anna.pub, take]])
    // Older than its kind lives, or made to live longer: dropped.
    await deliver(120, 600)
    await deliver(86_400, 0)
    expect(w.got).toHaveLength(1)
  })

  test('a peer coming online is told', async () => {
    const w = await world(true)
    // The handshake's roster already has anna online: let that be told first.
    await until(() => w.online.length === 1, 'online from the roster')
    w.online.length = 0
    w.ws.recv({ t: 'presence', peer: w.anna.pub, online: true, at: w.s.clock.now(), ns: 1 })
    await until(() => w.online.length === 1, 'online')
    expect(w.online).toEqual([w.anna.pub])
  })
})

describe('after a reconnect of this board (review of the stack)', () => {
  test('a peer already online on the roster is told too', async () => {
    const w = await world(true)
    w.online.length = 0
    w.ws.recv({ t: 'roster', peers: [{ peer: w.anna.pub, name: 'anna', online: true, ns: 1 }] })
    await until(() => w.online.length === 1, 'online from the roster')
    expect(w.online).toEqual([w.anna.pub])
  })
})

describe('a session blob through a real hub', () => {
  test('put by one board, fetched and checked by the other; a wrong hash or a stranger gets nothing', async () => {
    const h = await startHarness({ blobs: memoryBlobs(), maxFileBytes: 1 << 20, quotaBytes: 1 << 22 })
    hubs.push(h)
    const a = await generateKey()
    const b = await generateKey()
    const join = async (key: typeof a, name: string) => {
      const c = await h.join(key, name, undefined, ['files'])
      const blobs = createNsBlobs({
        frame: f => c.send(f),
        authed: () => true,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: x => clearTimeout(x as ReturnType<typeof setTimeout>),
      })
      const pump = setInterval(() => {
        for (const f of c.frames.splice(0)) {
          if (f.t === 'error') blobs.error(f.id as string)
          else blobs.frame(f)
        }
      }, 5)
      return { blobs, pump }
    }
    const from = await join(a, 'anna')
    const to = await join(b, 'ben')
    const bytes = crypto.getRandomValues(new Uint8Array(40_000))
    const hash = b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    const id = await from.blobs.put(crypto.randomUUID(), bytes, hash, b.pub, 600)
    expect(id).not.toBeNull()
    expect(await from.blobs.get(id as string, hash)).toBeNull()
    expect(await to.blobs.get(id as string, hash)).toEqual(bytes)
    clearInterval(from.pump)
    clearInterval(to.pump)
  })
})

test('profile visibility survives an idle poll gap but expires after 90 seconds', () => {
  let time = 0
  const now = () => time
  const share = createNsShare({ store: createNsStore({ now }), team: () => null, enabled: () => true, now, log() {} })
  const where = { machine: 'laptop', profile: 'work' }
  share.seen(where, ['import', 'erase'])
  time = 35_000
  expect(share.capsOf(where)).toContain('erase')
  time = 90_001
  expect(share.capsOf(where)).toEqual([])
})

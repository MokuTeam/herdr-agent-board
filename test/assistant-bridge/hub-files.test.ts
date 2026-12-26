// Files through the bridge (#389), end to end: the real hub with its blob store in this process, a
// board that seals and opens files as Team does (#371), and a fake NanoClaw module on the socket.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFileBox, KEEP_MS, readHanded } from '../../assistant-bridge/src/attachments.ts'
import { type Bridge, createBridge } from '../../assistant-bridge/src/bridge.ts'
import { type BridgeConfig, parseConfig } from '../../assistant-bridge/src/config.ts'
import type { WsLike } from '../../assistant-bridge/src/hub-link.ts'
import { openStore, type Store } from '../../assistant-bridge/src/store.ts'
import { memoryBlobs } from '../../hub/src/blobs.ts'
import {
  BLOB_CHUNK,
  type BoxClaim,
  b64u,
  boxBytes,
  type FileRef,
  type KeyPair,
  type Message,
  sign,
  unb64u,
  verifyBox,
} from '../../src/core/team.ts'
import { type BoxKeyPair, generateBoxKey, unwrapSecret, wrapSecret } from '../../src/core/team-box.ts'
import { fileContext, openFile, sealFile, sha256 } from '../../src/core/team-file.ts'
import { type Client, fakeClock, type Harness, keys, msgOf, question, startHarness } from '../hub/harness.ts'
import { FakeModule, INBOX_ID, TRAVEL_ID, until } from './harness.ts'

const CAPS = ['threads', 'channels', 'replies', 'reactions', 'files']
const TOPIC = 'aaaaaaaa-1111-4111-8111-111111111111'
const MB = 1024 * 1024

async function boxOf(k: KeyPair): Promise<{ box: BoxKeyPair; claim: BoxClaim }> {
  const box = await generateBoxKey()
  return { box, claim: { key: box.pub, sig: await sign(k.pkcs8, boxBytes({ box: box.pub, peer: k.pub })) } }
}

interface World {
  h: Harness
  anna: Client
  annaKey: KeyPair
  annaBox: BoxKeyPair
  bridgeKey: KeyPair
  bridgeBox: BoxKeyPair
  cfg: BridgeConfig
  bridge: Bridge
  store: Store
  clock: ReturnType<typeof fakeClock>
  mod: FakeModule
  /** The module's features, as the bridge's welcome named them. */
  features: string[]
  /** The state folder's files/, and a folder of the module's own to hand files from. */
  dir: string
  own: string
  /** What the bridge sent the hub, by frame type. */
  sent: string[]
}
let world: World | null = null
afterEach(async () => {
  if (!world) return
  world.mod.close()
  await world.bridge.stop()
  world.store.close()
  world.h.stop()
  for (const d of [world.dir, world.own]) rmSync(d, { recursive: true, force: true })
  world = null
})

interface Opts {
  cfg?: Record<string, unknown>
  /** The board's caps; without 'files' it has no box key either. */
  caps?: string[]
  /** What the board's box claim is, when not its own valid one. */
  claim?: BoxClaim | null
  /** The hub's file limit. */
  max?: number
  /** What one peer's files may take on the hub. */
  quota?: number
  /** A bridge started without its box key, as before this change. */
  noBox?: boolean
  /** A hub that shows this claim as the board's, whatever the board said. */
  forged?: BoxClaim
}

/** The bridge's socket to the hub: what it sends is noted, and a forging hub's claim is put in. */
function hubSocket(w: Pick<World, 'annaKey' | 'sent'>, forged?: BoxClaim): (url: string) => WsLike {
  return url => {
    const ws = new WebSocket(url)
    const heard = (text: string): string => {
      if (!forged) return text
      const f = JSON.parse(text)
      for (const p of [f, ...(f.peers ?? [])]) if (p.peer === w.annaKey.pub) p.box = forged
      return JSON.stringify(f)
    }
    const link: WsLike = {
      send: text => {
        w.sent.push(JSON.parse(text).t)
        ws.send(text)
      },
      close: (code, reason) => ws.close(code, reason),
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
    }
    ws.onopen = () => link.onopen?.({})
    ws.onmessage = e => link.onmessage?.({ data: heard(String(e.data)) })
    ws.onclose = e => link.onclose?.(e)
    ws.onerror = e => link.onerror?.(e)
    return link
  }
}
function bridgeOf(
  w: Pick<World, 'cfg' | 'store' | 'bridgeKey' | 'bridgeBox' | 'clock' | 'dir' | 'annaKey' | 'sent'>,
  o: Pick<Opts, 'noBox' | 'forged'> = {},
): Bridge {
  return createBridge({
    socket: hubSocket(w, o.forged),
    cfg: w.cfg,
    store: w.store,
    key: w.bridgeKey,
    clock: w.clock,
    log: () => {},
    onStatus: () => {},
    ...(!o.noBox && { box: w.bridgeBox, files: w.dir }),
  })
}

async function setup(o: Opts = {}): Promise<World> {
  const h = await startHarness({
    blobs: memoryBlobs(),
    maxFileBytes: o.max ?? 4 * MB,
    ...(o.quota && { quotaBytes: o.quota }),
  })
  const [annaKey, bridgeKey] = (await keys(2)) as [KeyPair, KeyPair]
  const { box: annaBox, claim } = await boxOf(annaKey)
  const shown = o.claim === undefined ? claim : o.claim
  const anna = await h.join(annaKey, 'anna', undefined, o.caps ?? CAPS, shown ? { box: shown } : {})
  const first = await h.join(bridgeKey, 'anna-assistant')
  first.close()
  await h.offline(bridgeKey.pub)
  const socket = join(tmpdir(), `ab-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`)
  const parsed = parseConfig(
    {
      hub: h.url,
      name: 'anna-assistant',
      socket,
      allow: [{ name: 'anna', role: 'owner' }],
      inbox: { topic: 'hub' },
      publish: [{ alias: 'travel', at: 'host:travel', about: 'trips' }],
      wake: { gapSec: 0 },
      ...o.cfg,
    },
    tmpdir(),
  )
  if (!parsed.ok) throw new Error(parsed.errors.join('; '))
  const base = {
    cfg: parsed.cfg,
    store: openStore(':memory:'),
    clock: fakeClock(Date.parse('2026-11-12T10:00:00Z')),
    bridgeKey,
    bridgeBox: await generateBoxKey(),
    annaKey,
    sent: [],
    dir: mkdtempSync(join(tmpdir(), 'ab-files-')),
    own: mkdtempSync(join(tmpdir(), 'ab-own-')),
  }
  const bridge = bridgeOf(base, o)
  const mod = await start(bridge, base.store, socket)
  world = { h, anna, annaBox, ...base, bridge, ...mod }
  return world
}
async function start(bridge: Bridge, store: Store, socket: string): Promise<{ mod: FakeModule; features: string[] }> {
  await bridge.start()
  await until(() => bridge.status().link === 'online' && store.pins().length > 0)
  const mod = new FakeModule(socket)
  return { mod, features: (await mod.hello()).features ?? [] }
}

// ---- the board's side

let n = 0
const newId = () => `00000000-0000-4000-9000-${String(++n).padStart(12, '0')}`
const blobId = () => `00000000-0000-4000-a000-${String(++n).padStart(12, '0')}`

/** Seals a file for the bridge as Team does; `to` is the box key it is wrapped for. */
async function sealFor(w: World, name: string, bytes: Uint8Array, to = w.bridgeBox.pub) {
  const blob = blobId()
  const sealed = await sealFile(bytes, { name, type: 'application/pdf', size: bytes.length }, blob)
  const wrapped = await wrapSecret(sealed.secret, [{ peer: w.bridgeKey.pub, box: to }], fileContext(blob))
  const ref: FileRef = {
    blob,
    size: sealed.blob.length,
    hash: sealed.hash,
    eph: wrapped.eph,
    key: wrapped.keys[w.bridgeKey.pub] as string,
    meta: sealed.meta,
  }
  return { ref, bytes: sealed.blob }
}
async function upload(c: Client, id: string, bytes: Uint8Array, to: string[], ttl = 86_400): Promise<void> {
  c.send({ t: 'blob_open', id, size: bytes.length, hash: await sha256(bytes), to, ttl_s: ttl })
  let have = (await c.take('blob_have')).have
  while (have < bytes.length) {
    c.send({ t: 'blob_put', id, at: have, data: b64u(bytes.subarray(have, have + BLOB_CHUNK)) })
    if (have + BLOB_CHUNK >= bytes.length) break
    have = (await c.take('blob_have')).have
  }
  await c.take('blob_ready')
}
async function download(c: Client, id: string, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size)
  let have = 0
  while (have < size) {
    c.send({ t: 'blob_get', id, at: have })
    for (let i = 0; i < 8 && have < size; i++) {
      const d = unb64u((await c.take('blob_data')).data) as Uint8Array
      out.set(d, have)
      have += d.length
    }
  }
  return out
}
async function say(w: World, text: string, body: Partial<Message['body']> = {}): Promise<string> {
  const id = newId()
  w.anna.send({ t: 'send', env: await question(w.annaKey, w.bridgeKey.pub, text, { id, body: { text, ...body } }) })
  return id
}
/** The board's next message from the bridge, directories left out. */
async function posted(c: Client): Promise<Message> {
  for (;;) {
    const m = msgOf((await c.take('deliver')).env)
    if (!m.body.agents) return m
  }
}
const posts = (c: Client): Message[] =>
  c.frames.flatMap(f => (f.t === 'deliver' ? [msgOf(f.env)] : [])).filter(m => !m.body.agents)

/** Fetches and opens a file the bridge sent, with the board's own key. */
async function opens(w: World, ref: FileRef) {
  const secret = await unwrapSecret(ref.key, ref.eph, { peer: w.annaKey.pub, box: w.annaBox }, fileContext(ref.blob))
  if (!secret) throw new Error("the file key is not wrapped for the board's box key")
  return openFile(ref, await download(w.anna, ref.blob, ref.size), secret)
}

/** A file of the module's own, handed over the way hub_send hands one. */
function own(w: World, name: string, bytes: Uint8Array | string): { path: string; name: string } {
  const path = join(w.own, `f${++n}`)
  writeFileSync(path, bytes)
  return { path, name }
}
const bytesOf = (size: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 8)) & 255)

describe('a file from the board', () => {
  test('is opened, saved, and shown as a line under its message, which waits for it', async () => {
    const w = await setup()
    // What a board needs to send one: the capability, and the key to seal it for. (The harness
    // joined with the bridge's key once before the bridge did, so its last presence counts.)
    const shown = () => {
      const f = w.anna.frames.findLast(f => f.t === 'presence' && f.peer === w.bridgeKey.pub && f.online)
      return f?.t === 'presence' ? f : undefined
    }
    await until(() => shown()?.caps?.includes('files') === true)
    expect(shown()?.box?.key).toBe(w.bridgeBox.pub)
    expect(await verifyBox(w.bridgeKey.pub, shown()?.box)).toBe(true)
    expect(w.features).toContain('files')
    const pdf = bytesOf(182_044)
    const { ref, bytes } = await sealFor(w, 'quote.pdf', pdf)
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    await say(w, 'here is the quote', { file: ref })
    const d = await w.mod.take('deliver')
    expect(d.trigger).toBe(1)
    const at = d.files?.[0]
    expect(at?.name).toBe('quote.pdf')
    expect(d.text).toContain('here is the quote')
    expect(d.text).toContain(`[file: "quote.pdf", 182,044 bytes, saved at ${at?.path}]`)
    expect(new Uint8Array(readFileSync(at?.path as string))).toEqual(pdf)
    if (process.platform !== 'win32') expect(statSync(at?.path as string).mode & 0o777).toBe(0o600)
  })

  test('its topic is announced and placed at once, and the file goes where the topic is', async () => {
    const w = await setup()
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    await say(w, 'see this', { thread: { id: TOPIC, title: '[travel] Hotel' }, file: ref })
    expect((await w.mod.take('notice')).text).toContain('Hotel')
    const withFile = await w.mod.take('deliver')
    expect(withFile.at).toBe(`host:${TRAVEL_ID}`)
    expect(withFile.text).toContain('[file: "quote.pdf", 500 bytes, saved at ')
  })

  test('one that waits unread is in what hub_inbox hands over', async () => {
    const w = await setup({ cfg: { wake: { gapSec: 0, maxPerHour: 1 } } })
    await say(w, 'first')
    await w.mod.take('deliver')
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    const id = await say(w, 'and the file', { file: ref })
    await until(() => w.store.message(id)?.state === 'batched')
    const r = await w.mod.call(`host:${INBOX_ID}`, 'inbox', {})
    expect(r.files).toEqual([{ path: w.store.message(id)?.file?.path as string, name: 'quote.pdf' }])
    expect(r.text).toContain(`saved at ${r.files?.[0]?.path}`)
  })

  test('one that does not open is a message all the same, and says so', async () => {
    const w = await setup()
    const other = await generateBoxKey()
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500), other.pub)
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    await say(w, 'for another key', { file: ref })
    const d = await w.mod.take('deliver')
    expect(d.text).toContain('for another key')
    expect(d.text).toContain('not received:')
    expect(d.files).toBeUndefined()
    expect(readdirSync(join(w.dir, 'in'))).toEqual([])
  })

  test('bytes that are not the ones its message names are never saved', async () => {
    const w = await setup()
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500))
    const bad = bytes.slice()
    bad[40] = (bad[40] as number) ^ 1
    await upload(w.anna, ref.blob, bad, [w.bridgeKey.pub])
    await say(w, 'damaged', { file: ref })
    const d = await w.mod.take('deliver')
    expect(d.text).toContain('not received:')
    expect(readdirSync(join(w.dir, 'in'))).toEqual([])
  })

  test('one the hub no longer has is not waited for', async () => {
    const w = await setup()
    w.mod.close()
    await w.bridge.stop()
    await w.h.offline(w.bridgeKey.pub)
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub], 60)
    await say(w, 'gone already', { file: ref })
    await w.anna.take('state')
    w.h.clock.tick(120_000)
    w.bridge = bridgeOf(w)
    Object.assign(w, await start(w.bridge, w.store, w.cfg.socket))
    const d = await w.mod.take('deliver')
    expect(d.text).toContain('gone already')
    expect(d.text).toContain('[file: "quote.pdf", 500 bytes, not received:')
  })

  test('a name cannot leave the folder it is saved in', async () => {
    const w = await setup()
    const { ref, bytes } = await sealFor(w, '..\u2215..\u2215x.sh', bytesOf(10))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    await say(w, 'odd name', { file: ref })
    const d = await w.mod.take('deliver')
    const saved = readdirSync(join(w.dir, 'in'))
    expect(saved).toHaveLength(1)
    expect(d.files?.[0]?.path).toBe(join(w.dir, 'in', saved[0] as string))
    expect(d.files?.[0]?.name).toMatch(/^[^/\\\u2215]+$/)
  })

  test('a bridge stopped halfway fetches the file again when it is back', async () => {
    const w = await setup()
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(900_000))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    const id = await say(w, 'a big one', { file: ref })
    await until(() => w.store.message(id)?.state === 'fetching')
    w.mod.close()
    await w.bridge.stop()
    await w.h.offline(w.bridgeKey.pub)
    // Stopped before it was told, or it proves nothing.
    expect(w.store.message(id)?.state).toBe('fetching')
    w.bridge = bridgeOf(w)
    Object.assign(w, await start(w.bridge, w.store, w.cfg.socket))
    const d = await w.mod.take('deliver')
    expect(d.text).toContain('a big one')
    expect(readFileSync(d.files?.[0]?.path as string).length).toBe(900_000)
  })

  test('a bridge without a file key still takes the message', async () => {
    const w = await setup({ noBox: true })
    expect(w.features).not.toContain('files')
    const { ref, bytes } = await sealFor(w, 'quote.pdf', bytesOf(500))
    await upload(w.anna, ref.blob, bytes, [w.bridgeKey.pub])
    await say(w, 'the words count', { file: ref })
    const d = await w.mod.take('deliver')
    expect(d.text).toContain('the words count')
    expect(d.text).toContain('not received:')
  })
})

describe('a file to the board', () => {
  test('is uploaded sealed, before its message, and opens with the key of the board only', async () => {
    const w = await setup()
    const pdf = bytesOf(700_000)
    const r = await w.mod.call(`host:${INBOX_ID}`, 'send', {
      to: 'anna',
      text: 'the offer',
      file: own(w, 'offer.pdf', pdf),
    })
    expect(r).toMatchObject({ ok: true })
    const m = await posted(w.anna)
    const ref = m.body.file as FileRef
    expect(m.body.text).toBe('the offer')
    expect(JSON.stringify(m)).not.toContain('offer.pdf')
    const opened = await opens(w, ref)
    expect(opened).toMatchObject({ ok: true, meta: { name: 'offer.pdf', size: pdf.length } })
    expect(opened.ok && opened.bytes).toEqual(pdf)
    // Once, and after the last piece: the hub refuses a message that names a file it does not hold.
    const order = w.sent.filter(t => t === 'send' || t === 'blob_put')
    const puts = Math.ceil(ref.size / BLOB_CHUNK)
    expect(order.slice(order.indexOf('blob_put'))).toEqual([...Array(puts).fill('blob_put'), 'send'])
    expect(order.filter(t => t === 'send')).toHaveLength(2) // the directory, and this
    expect(readdirSync(join(w.dir, 'up'))).toEqual([])
  })

  const refused: [string, Opts, (w: World) => { path: string; name: string }, string][] = [
    ['larger than the hub takes', { max: MB }, w => own(w, 'big.bin', bytesOf(MB + 1)), 'larger than 1 MB'],
    ['that only its seal makes too large', { max: MB }, w => own(w, 'big.bin', bytesOf(MB)), 'larger than 1 MB'],
    ['to a board that takes none', { caps: ['threads'] }, w => own(w, 'a.txt', 'hi'), "anna's board takes no files"],
    ['to a board with no file key', { claim: null }, w => own(w, 'a.txt', 'hi'), 'has not published a file key'],
    ['with a secret in it', {}, w => own(w, 'env.txt', `key=AKIA${'ABCDEFGHIJKLMNOP'}\n`), 'looks like it carries'],
    ['that is empty', {}, w => own(w, 'a.txt', ''), 'the file is empty'],
    ['that is not there', {}, w => ({ path: join(w.own, 'none'), name: 'a.txt' }), 'could not be read'],
  ]
  for (const [what, opts, file, why] of refused)
    test(`one ${what} is refused, and nothing is sent`, async () => {
      const w = await setup(opts)
      const r = await w.mod.call(`host:${INBOX_ID}`, 'send', { to: 'anna', text: 'look', file: file(w) })
      expect(r.ok).toBe(false)
      expect(r.text).toContain(why)
      await w.mod.none('result')
      expect(posts(w.anna)).toEqual([])
    })

  test('a file key the hub made up is not used', async () => {
    const [stranger] = (await keys(1)) as [KeyPair]
    const w = await setup({ forged: (await boxOf(stranger)).claim })
    const r = await w.mod.call(`host:${INBOX_ID}`, 'send', { to: 'anna', text: 'look', file: own(w, 'a.txt', 'hi') })
    expect(r).toMatchObject({ ok: false, text: expect.stringContaining('has not published a file key') })
    expect(posts(w.anna)).toEqual([])
  })

  test('no file goes to a changed key until the owner trusts it, and the owner is told once', async () => {
    const w = await setup()
    await until(() => w.store.box(w.annaKey.pub) !== undefined && w.store.box(w.annaKey.pub) !== null)
    const next = await boxOf(w.annaKey)
    w.anna.close()
    await w.h.offline(w.annaKey.pub)
    w.anna = await w.h.login(w.annaKey, CAPS, { box: next.claim })
    const told = await w.mod.take('notice')
    expect(told.text).toContain("the file key of anna's board changed")
    const send = () => w.mod.call(`host:${INBOX_ID}`, 'send', { to: 'anna', text: 'look', file: own(w, 'a.txt', 'hi') })
    expect((await send()).text).toContain('assistant-bridge trust anna')
    expect(await w.mod.none('notice')).toEqual([])
    // What `assistant-bridge trust anna` does.
    w.store.unbox(w.annaKey.pub)
    w.annaBox = next.box
    expect(await send()).toMatchObject({ ok: true })
    const ref = (await posted(w.anna)).body.file as FileRef
    expect(await opens(w, ref)).toMatchObject({ ok: true })
  })

  test('an upload the hub refuses wakes the topic that sent it, and its message never goes', async () => {
    const w = await setup({ quota: 2 * MB })
    // Anything over the quota: the hub says so only when the upload opens.
    const r = await w.mod.call(`host:${INBOX_ID}`, 'send', {
      to: 'anna',
      text: 'look',
      file: own(w, 'b.bin', bytesOf(3 * MB)),
    })
    expect(r).toMatchObject({ ok: true })
    const d = await w.mod.take('deliver')
    expect(d.trigger).toBe(1)
    expect(d.text).toContain('your message to anna with the file "b.bin" did not go:')
    expect(posts(w.anna)).toEqual([])
    expect(readdirSync(join(w.dir, 'up'))).toEqual([])
  })

  test('an upload cut by a restart goes on, and the message follows it', async () => {
    const w = await setup()
    const pdf = bytesOf(3 * MB)
    const r = await w.mod.call(`host:${INBOX_ID}`, 'send', {
      to: 'anna',
      text: 'the offer',
      file: own(w, 'offer.pdf', pdf),
    })
    expect(r).toMatchObject({ ok: true })
    w.mod.close()
    await w.bridge.stop()
    await w.h.offline(w.bridgeKey.pub)
    // Stopped before it was done, or it proves nothing.
    expect(w.store.uploads()).toHaveLength(1)
    w.bridge = bridgeOf(w)
    Object.assign(w, await start(w.bridge, w.store, w.cfg.socket))
    const opened = await opens(w, (await posted(w.anna)).body.file as FileRef)
    expect(opened.ok && opened.bytes.length).toBe(pdf.length)
    expect(w.store.uploads()).toEqual([])
  })
})

describe('the files on disk', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('a link is not followed, and a folder is not a file', () => {
    dir = mkdtempSync(join(tmpdir(), 'ab-disk-'))
    writeFileSync(join(dir, 'real'), 'x')
    expect(readHanded(join(dir, 'real'), 10)).toMatchObject({ bytes: new Uint8Array([120]) })
    expect(readHanded(dir, 10)).toHaveProperty('why')
    if (process.platform === 'win32') return
    symlinkSync(join(dir, 'real'), join(dir, 'link'))
    expect(readHanded(join(dir, 'link'), 10)).toEqual({ why: 'the file could not be read' })
  })

  test('received ones go after a week, sealed ones once nothing waits for them', () => {
    dir = mkdtempSync(join(tmpdir(), 'ab-disk-'))
    const box = createFileBox(dir)
    const now = Date.now()
    const got = box.save('m1', 'a.txt', new Uint8Array([1])) as { path: string }
    const [kept, left] = [box.putUp('b1', new Uint8Array([1])), box.putUp('b2', new Uint8Array([1]))]
    box.sweep(now, new Set([kept]))
    expect([got.path, kept, left].map(existsSync)).toEqual([true, true, true])
    const old = (now - KEEP_MS - 60_000) / 1000
    for (const p of [got.path, kept, left]) utimesSync(p, old, old)
    box.sweep(now, new Set([kept]))
    expect([got.path, kept, left].map(existsSync)).toEqual([false, true, false])
  })
})

// Self-signed TLS certificate and SHA-256 pinning (adapters/door-cert.ts) and DeviceStore's
// pinned certificate storage (adapters/node-store.ts).
import { describe, expect, test } from 'bun:test'
import { createHash, createSign, generateKeyPairSync, type KeyObject, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, connect as netConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  certFingerprint,
  createPinnedFetch,
  doorCertPath,
  doorKeyPath,
  ensureDoorCert,
  generateDoorCert,
  isCertError,
  isValidCertPem,
  pinnedTls,
  readDoorCert,
} from '../../src/adapters/door-cert.ts'
import { createDeviceStore } from '../../src/adapters/node-store.ts'

describe('door certificate generation and storage', () => {
  test('generateDoorCert produces a valid ECDSA X.509 v3 cert with loopback SANs and fingerprint', () => {
    const pair = generateDoorCert('mac-1')
    expect(isValidCertPem(pair.cert)).toBe(true)
    expect(pair.key).toContain('-----BEGIN PRIVATE KEY-----')
    expect(pair.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(certFingerprint(pair.cert)).toBe(pair.fingerprint)

    const x509 = new X509Certificate(pair.cert)
    expect(x509.subject).toContain('CN=agent-board-node:mac-1')
    expect(x509.ca).toBe(false)
    expect(x509.subjectAltName).toContain('DNS:localhost')
    expect(x509.subjectAltName).toContain('IP Address:127.0.0.1')
    expect(x509.subjectAltName).toContain('IP Address:0:0:0:0:0:0:0:1')
    expect(createHash('sha256').update(x509.raw).digest('hex')).toBe(pair.fingerprint)
  })

  test('ensureDoorCert persists 0600 files once, recovers from key-only state, and refuses cert-only or mismatched state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-door-cert-'))
    try {
      expect(readDoorCert(dir)).toBeNull()
      const first = ensureDoorCert('node-a', dir)
      expect(existsSync(doorCertPath(dir))).toBe(true)
      expect(existsSync(doorKeyPath(dir))).toBe(true)
      if (process.platform !== 'win32') {
        expect(statSync(doorCertPath(dir)).mode & 0o777).toBe(0o600)
        expect(statSync(doorKeyPath(dir)).mode & 0o777).toBe(0o600)
      }
      const second = ensureDoorCert('node-a', dir)
      expect(second).toEqual(first)

      // Crash after writing door-key.pem before door-cert.pem: treated as absent and regenerated cleanly
      rmSync(doorCertPath(dir))
      expect(readDoorCert(dir)).toBeNull()
      const regenerated = ensureDoorCert('node-a', dir)
      expect(isValidCertPem(regenerated.cert)).toBe(true)
      expect(regenerated.fingerprint).not.toBe(first.fingerprint)
      expect(readDoorCert(dir)).toEqual(regenerated)

      // Cert-only state (missing key) throws instead of silently rotating a pinned cert
      rmSync(doorKeyPath(dir))
      expect(() => readDoorCert(dir)).toThrow('incomplete')
      expect(() => ensureDoorCert('node-a', dir)).toThrow('incomplete')

      // Mismatched key/cert throws
      const other = generateDoorCert('node-b')
      writeFileSync(doorKeyPath(dir), other.key)
      expect(() => readDoorCert(dir)).toThrow('does not match')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('pinnedTls and isCertError', () => {
  test('pinnedTls accepts matching cert over HTTPS and SSE, refuses other cert, and distinguishes non-cert errors', async () => {
    const a = generateDoorCert('node-a')
    const b = generateDoorCert('node-b')
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/events') {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'))
                c.close()
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        }
        return new Response(req.headers.get('host') ?? 'ok')
      },
    })
    const plainSrv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('plain') })
    const resetSrv = createServer(s => s.destroy())
    await new Promise<void>(r => resetSrv.listen(0, '127.0.0.1', r))
    const resetPort = (resetSrv.address() as { port: number }).port

    try {
      // Matching pinned cert works for request and SSE stream, even with a custom Host header
      const res = await fetch(`https://127.0.0.1:${srv.port}/hello`, {
        headers: { host: '127.0.0.1:12430' },
        tls: pinnedTls(a.cert),
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('127.0.0.1:12430')

      const sse = await fetch(`https://127.0.0.1:${srv.port}/events`, { tls: pinnedTls(a.cert) })
      expect(sse.status).toBe(200)
      expect(await sse.text()).toBe('data: {"ok":true}\n\n')

      // Different pinned cert fails and isCertError() classifies it as a cert error
      let mismatchErr: unknown
      try {
        await fetch(`https://127.0.0.1:${srv.port}/hello`, { tls: pinnedTls(b.cert) })
      } catch (err) {
        mismatchErr = err
      }
      expect(mismatchErr).toBeDefined()
      expect(isCertError(mismatchErr)).toBe(true)

      // Plain HTTP to TLS door fails
      await expect(fetch(`http://127.0.0.1:${srv.port}/hello`)).rejects.toThrow()

      // HTTPS to plain HTTP server is a protocol error, NOT a cert mismatch
      let plainErr: unknown
      try {
        await fetch(`https://127.0.0.1:${plainSrv.port}/`, { tls: pinnedTls(a.cert) })
      } catch (err) {
        plainErr = err
      }
      expect(plainErr).toBeDefined()
      expect(isCertError(plainErr)).toBe(false)

      // Immediate TCP reset (e.g. ssh -L while remote socket is not listening yet) is NOT a cert mismatch
      let resetErr: unknown
      try {
        await fetch(`https://127.0.0.1:${resetPort}/`, { tls: pinnedTls(a.cert) })
      } catch (err) {
        resetErr = err
      }
      expect(resetErr).toBeDefined()
      expect(isCertError(resetErr)).toBe(false)
    } finally {
      srv.stop(true)
      plainSrv.stop(true)
      resetSrv.close()
    }
  })

  test('isCertError matches message-only pinning failures and ignores unrelated errors', () => {
    expect(isCertError(new Error('door certificate does not match the pinned certificate'))).toBe(true)
    expect(isCertError(new Error('door certificate missing raw DER bytes'))).toBe(true)
    expect(isCertError(new Error('socket hang up'))).toBe(false)
  })
})

function buildTestCert(opts: {
  cn: string
  issuerCn?: string
  issuerKey?: KeyObject
  ca?: boolean
  expired?: boolean
  sanIps?: number[][]
  sanDns?: string[]
}): { cert: string; key: string; privateKey: KeyObject } {
  const derLen = (n: number): Buffer => {
    if (n < 0x80) return Buffer.from([n])
    const bytes: number[] = []
    for (let v = n; v > 0; v >>>= 8) bytes.unshift(v & 0xff)
    return Buffer.from([0x80 | bytes.length, ...bytes])
  }
  const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
    const body = Buffer.concat(parts)
    return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
  }
  const seq = (...parts: Buffer[]): Buffer => tlv(0x30, ...parts)
  const set = (...parts: Buffer[]): Buffer => tlv(0x31, ...parts)
  const derInt = (b: Buffer): Buffer => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    let s = b.subarray(i)
    if ((s[0] ?? 0) & 0x80) s = Buffer.concat([Buffer.from([0]), s])
    return tlv(0x02, s)
  }
  const oid = (nums: number[]): Buffer => {
    const out = [(nums[0] ?? 0) * 40 + (nums[1] ?? 0)]
    for (const n of nums.slice(2)) {
      const tmp = [n & 0x7f]
      for (let v = n >>> 7; v > 0; v >>>= 7) tmp.unshift((v & 0x7f) | 0x80)
      out.push(...tmp)
    }
    return tlv(0x06, Buffer.from(out))
  }
  const derTime = (d: Date): Buffer => {
    const iso = d.toISOString().replace(/[-:T]|\.\d+/g, '')
    return d.getUTCFullYear() < 2050
      ? tlv(0x17, Buffer.from(iso.slice(2), 'ascii'))
      : tlv(0x18, Buffer.from(iso, 'ascii'))
  }
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const sigAlg = seq(oid([1, 2, 840, 10045, 4, 3, 2]))
  const subject = seq(set(seq(oid([2, 5, 4, 3]), tlv(0x0c, Buffer.from(opts.cn, 'utf8')))))
  const issuer = opts.issuerCn
    ? seq(set(seq(oid([2, 5, 4, 3]), tlv(0x0c, Buffer.from(opts.issuerCn, 'utf8')))))
    : subject
  const now = Date.now()
  const notBefore = new Date(opts.expired ? now - 7200_000 : now - 3600_000)
  const notAfter = new Date(opts.expired ? now - 3600_000 : now + 365 * 86_400_000)
  const serial = randomBytes(16)
  serial[0] = (serial[0] ?? 1) & 0x7f || 1
  const bcVal = opts.ca ? seq(tlv(0x01, Buffer.from([0xff]))) : seq()
  const bc = seq(oid([2, 5, 29, 19]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, bcVal))
  const sanParts: Buffer[] = []
  for (const d of opts.sanDns ?? []) sanParts.push(tlv(0x82, Buffer.from(d, 'ascii')))
  for (const ip of opts.sanIps ?? []) sanParts.push(tlv(0x87, Buffer.from(ip)))
  const exts = [bc]
  if (sanParts.length) exts.push(seq(oid([2, 5, 29, 17]), tlv(0x04, seq(...sanParts))))
  const tbs = seq(
    tlv(0xa0, derInt(Buffer.from([2]))),
    derInt(serial),
    sigAlg,
    issuer,
    seq(derTime(notBefore), derTime(notAfter)),
    subject,
    spki,
    tlv(0xa3, seq(...exts)),
  )
  const sig = createSign('SHA256')
    .update(tbs)
    .sign(opts.issuerKey ?? privateKey)
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.from([0]), sig))
  const b64 = der.toString('base64')
  const cert = `-----BEGIN CERTIFICATE-----\n${(b64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----\n`
  return { cert, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, privateKey }
}

describe('createPinnedFetch keep-alive and strict pinning', () => {
  test('reuses a single TLS connection across requests and alongside an open SSE stream', async () => {
    const a = generateDoorCert('node-a')
    let sseController: ReadableStreamDefaultController<Uint8Array> | null = null
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/events') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseController = c
                c.enqueue(new TextEncoder().encode('data: {"n":1}\n\n'))
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        }
        const body = req.method === 'POST' ? await req.text() : ''
        return Response.json({ host: req.headers.get('host'), body })
      },
    })

    let tcpConns = 0
    const srvPort = srv.port ?? 0
    const proxy = createServer(sock => {
      tcpConns += 1
      const upstream = netConnect(srvPort, '127.0.0.1')
      sock.pipe(upstream)
      upstream.pipe(sock)
      sock.on('error', () => upstream.destroy())
      upstream.on('error', () => sock.destroy())
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    const pPort = (proxy.address() as { port: number }).port

    const baseTls = pinnedTls(a.cert)
    let identityChecks = 0
    const client = createPinnedFetch({
      ...baseTls,
      checkServerIdentity(host, cert) {
        identityChecks += 1
        return baseTls.checkServerIdentity?.(host, cert)
      },
    })

    try {
      // 6 sequential GET + POST requests reuse 1 TCP/TLS connection and check identity once
      for (let i = 0; i < 6; i++) {
        const res = await client.fetch(`https://127.0.0.1:${pPort}/echo`, {
          method: i % 2 === 0 ? 'GET' : 'POST',
          headers: { host: '127.0.0.1:12430', 'content-type': 'application/json' },
          ...(i % 2 === 1 ? { body: JSON.stringify({ seq: i }) } : {}),
        })
        expect(res.status).toBe(200)
        const data = (await res.json()) as { host: string; body: string }
        expect(data.host).toBe('127.0.0.1:12430')
      }
      expect(tcpConns).toBe(1)
      expect(identityChecks).toBe(1)

      // Open an SSE stream on the idle socket (still 1 conn), then send 5 POSTs on a 2nd pooled socket
      const sseAc = new AbortController()
      const sseRes = await client.fetch(`https://127.0.0.1:${pPort}/events`, { signal: sseAc.signal })
      const reader = sseRes.body?.getReader()
      expect(reader).toBeDefined()
      const first = await reader?.read()
      expect(new TextDecoder().decode(first?.value)).toContain('"n":1')

      for (let i = 0; i < 5; i++) {
        const res = await client.fetch(`https://127.0.0.1:${pPort}/input`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: i }),
        })
        expect(res.status).toBe(200)
        await res.text()
      }
      expect(tcpConns).toBe(2)
      expect(identityChecks).toBe(2)

      // Live push chunk still arrives on the open SSE stream
      ;(sseController as ReadableStreamDefaultController<Uint8Array> | null)?.enqueue(
        new TextEncoder().encode('data: {"n":2}\n\n'),
      )
      const second = await reader?.read()
      expect(new TextDecoder().decode(second?.value)).toContain('"n":2')

      // Closing the SSE stream frees the socket or keeps the POST socket pooled for 3 more POSTs
      sseAc.abort()
      await reader?.read().catch(() => {})
      for (let i = 0; i < 3; i++) {
        const res = await client.fetch(`https://127.0.0.1:${pPort}/input`, {
          method: 'POST',
          body: 'x',
        })
        expect(res.status).toBe(200)
        await res.text()
      }
      expect(tcpConns).toBe(2)
    } finally {
      client.close()
      proxy.close()
      srv.stop(true)
    }
  })

  test('enforces strict pinning: refuses other self-signed, child-signed, wrong-SAN, expired, and swapped certs', async () => {
    const a = generateDoorCert('node-a')
    const b = generateDoorCert('node-b')

    // 1. Different self-signed cert
    const srvA = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      fetch: () => new Response('ok'),
    })
    const cWrong = createPinnedFetch(b.cert)
    let errWrong: unknown
    try {
      await cWrong.fetch(`https://127.0.0.1:${srvA.port}/`)
    } catch (err) {
      errWrong = err
    }
    expect(errWrong).toBeDefined()
    expect(isCertError(errWrong)).toBe(true)
    cWrong.close()
    srvA.stop(true)

    // 2. Child cert signed by pinned CA:FALSE cert's private key (ca-only accepts this, strict pin must refuse)
    const parent = buildTestCert({
      cn: 'agent-board-node:p',
      ca: false,
      sanIps: [[127, 0, 0, 1]],
      sanDns: ['localhost'],
    })
    const child = buildTestCert({
      cn: 'agent-board-node:child',
      issuerCn: 'agent-board-node:p',
      issuerKey: parent.privateKey,
      ca: false,
      sanIps: [[127, 0, 0, 1]],
      sanDns: ['localhost'],
    })
    const srvChild = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: child.cert, key: child.key },
      fetch: () => new Response('ok'),
    })
    const cChild = createPinnedFetch(parent.cert)
    let errChild: unknown
    try {
      await cChild.fetch(`https://127.0.0.1:${srvChild.port}/`)
    } catch (err) {
      errChild = err
    }
    expect(errChild).toBeDefined()
    expect(isCertError(errChild)).toBe(true)
    cChild.close()
    srvChild.stop(true)

    // 3. Cert with another SAN (evil.example only), both pinned to a door cert and pinned to itself
    const wrongSan = buildTestCert({ cn: 'evil', sanDns: ['evil.example'] })
    const srvWrongSan = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: wrongSan.cert, key: wrongSan.key },
      fetch: () => new Response('ok'),
    })
    const cWrongSanSelf = createPinnedFetch(wrongSan.cert)
    let errSanSelf: unknown
    try {
      await cWrongSanSelf.fetch(`https://127.0.0.1:${srvWrongSan.port}/`)
    } catch (err) {
      errSanSelf = err
    }
    expect(errSanSelf).toBeDefined()
    expect(isCertError(errSanSelf)).toBe(true)
    cWrongSanSelf.close()

    const cWrongSanOther = createPinnedFetch(a.cert)
    let errSanOther: unknown
    try {
      await cWrongSanOther.fetch(`https://127.0.0.1:${srvWrongSan.port}/`)
    } catch (err) {
      errSanOther = err
    }
    expect(errSanOther).toBeDefined()
    expect(isCertError(errSanOther)).toBe(true)
    cWrongSanOther.close()
    srvWrongSan.stop(true)

    // 4. Expired cert (even when pinned to itself)
    const expired = buildTestCert({ cn: 'exp', expired: true, sanIps: [[127, 0, 0, 1]], sanDns: ['localhost'] })
    const srvExp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: expired.cert, key: expired.key },
      fetch: () => new Response('ok'),
    })
    const cExp = createPinnedFetch(expired.cert)
    let errExp: unknown
    try {
      await cExp.fetch(`https://127.0.0.1:${srvExp.port}/`)
    } catch (err) {
      errExp = err
    }
    expect(errExp).toBeDefined()
    expect(isCertError(errExp)).toBe(true)
    cExp.close()
    srvExp.stop(true)

    // 5. Swapped cert on the same port after an initial keep-alive request
    const srvSwapA = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      fetch: () => new Response('a'),
    })
    const srvSwapB = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: b.cert, key: b.key },
      fetch: () => new Response('b'),
    })
    let upstreamPort = srvSwapA.port ?? 0
    const activeSockets = new Set<Socket>()
    const swapProxy = createServer(sock => {
      activeSockets.add(sock)
      const upstream = netConnect(upstreamPort, '127.0.0.1')
      activeSockets.add(upstream)
      sock.pipe(upstream)
      upstream.pipe(sock)
      sock.on('close', () => {
        activeSockets.delete(sock)
        upstream.destroy()
      })
      upstream.on('close', () => {
        activeSockets.delete(upstream)
        sock.destroy()
      })
      sock.on('error', () => upstream.destroy())
      upstream.on('error', () => sock.destroy())
    })
    await new Promise<void>(r => swapProxy.listen(0, '127.0.0.1', r))
    const swPort = (swapProxy.address() as { port: number }).port
    const cSwap = createPinnedFetch(a.cert)
    try {
      const okRes = await cSwap.fetch(`https://127.0.0.1:${swPort}/`)
      expect(okRes.status).toBe(200)
      await okRes.text()

      upstreamPort = srvSwapB.port ?? 0
      for (const s of activeSockets) s.destroy()
      await Bun.sleep(20)

      let errSwap: unknown
      try {
        await cSwap.fetch(`https://127.0.0.1:${swPort}/`)
      } catch (err) {
        errSwap = err
      }
      expect(errSwap).toBeDefined()
      expect(isCertError(errSwap)).toBe(true)
    } finally {
      cSwap.close()
      swapProxy.close()
      srvSwapA.stop(true)
      srvSwapB.stop(true)
    }

    // 6. Non-cert errors (plain HTTP, TCP reset, AbortSignal.timeout) are NOT classified as cert errors
    const plainSrv = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('plain') })
    const resetSrv = createServer(s => s.destroy())
    await new Promise<void>(r => resetSrv.listen(0, '127.0.0.1', r))
    const resetPort = (resetSrv.address() as { port: number }).port
    const slowSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      async fetch() {
        await Bun.sleep(500)
        return new Response('slow')
      },
    })
    const cNonCert = createPinnedFetch(a.cert)
    try {
      let errPlain: unknown
      try {
        await cNonCert.fetch(`https://127.0.0.1:${plainSrv.port}/`)
      } catch (err) {
        errPlain = err
      }
      expect(errPlain).toBeDefined()
      expect(isCertError(errPlain)).toBe(false)

      let errReset: unknown
      try {
        await cNonCert.fetch(`https://127.0.0.1:${resetPort}/`)
      } catch (err) {
        errReset = err
      }
      expect(errReset).toBeDefined()
      expect(isCertError(errReset)).toBe(false)

      let errTimeout: unknown
      try {
        await cNonCert.fetch(`https://127.0.0.1:${slowSrv.port}/`, { signal: AbortSignal.timeout(40) })
      } catch (err) {
        errTimeout = err
      }
      expect(errTimeout).toBeDefined()
      expect(isCertError(errTimeout)).toBe(false)
    } finally {
      cNonCert.close()
      plainSrv.stop(true)
      resetSrv.close()
      slowSrv.stop(true)
    }

    // 7. Non-loopback IP (127.0.0.2) with valid door cert (SAN 127.0.0.1) works for tailnet/LAN direct links,
    // while a wrong-SAN cert pinned to itself on 127.0.0.2 is refused.
    const srvTail = Bun.serve({
      hostname: '127.0.0.2',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      fetch: () => new Response('ok'),
    })
    const srvTailWrongSan = Bun.serve({
      hostname: '127.0.0.2',
      port: 0,
      tls: { cert: wrongSan.cert, key: wrongSan.key },
      fetch: () => new Response('ok'),
    })
    const cTail = createPinnedFetch(a.cert)
    const cTailWrong = createPinnedFetch(wrongSan.cert)
    try {
      const res = await cTail.fetch(`https://127.0.0.2:${srvTail.port}/`)
      expect(res.status).toBe(200)
      await res.text()

      let errTailSan: unknown
      try {
        await cTailWrong.fetch(`https://127.0.0.2:${srvTailWrongSan.port}/`)
      } catch (err) {
        errTailSan = err
      }
      expect(errTailSan).toBeDefined()
      expect(isCertError(errTailSan)).toBe(true)
    } finally {
      cTail.close()
      cTailWrong.close()
      srvTail.stop(true)
      srvTailWrongSan.stop(true)
    }
  })

  test('streams ReadableStream request bodies chunk by chunk over reused keep-alive connection', async () => {
    const a = generateDoorCert('node-stream')
    /** Called at the first chunk of a body the server reads. */
    let begun = () => {}
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      tls: { cert: a.cert, key: a.key },
      async fetch(req) {
        const hash = createHash('sha256')
        let bytes = 0
        if (req.body) {
          for await (const chunk of req.body) {
            begun()
            bytes += chunk.byteLength
            hash.update(chunk)
          }
        }
        return Response.json({ bytes, sha: hash.digest('hex') })
      },
    })

    let tcpConns = 0
    const srvPort = srv.port ?? 0
    const proxy = createServer(sock => {
      tcpConns += 1
      const upstream = netConnect(srvPort, '127.0.0.1')
      sock.pipe(upstream)
      upstream.pipe(sock)
      sock.on('error', () => upstream.destroy())
      upstream.on('error', () => sock.destroy())
    })
    await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r))
    const pPort = (proxy.address() as { port: number }).port

    const client = createPinnedFetch(a.cert)
    const chunk = Buffer.alloc(64 * 1024, 0x5a)
    const chunksPerPut = 128 // 8 MB across 128 chunks
    const expectedHash = createHash('sha256')
    for (let i = 0; i < chunksPerPut; i++) expectedHash.update(chunk)
    const expectedSha = expectedHash.digest('hex')

    // Its last chunk waits until the server has read the first ones: a body gathered whole before it
    // is sent never gets there (#1015).
    const makeStream = (onHeld: (reached: boolean) => void) => {
      let sent = 0
      const reached = new Promise<boolean>(resolve => {
        begun = () => resolve(true)
      })
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent >= chunksPerPut) {
            controller.close()
            return
          }
          sent += 1
          if (sent === chunksPerPut) onHeld(await Promise.race([reached, Bun.sleep(3000).then(() => false)]))
          controller.enqueue(chunk)
        },
      })
    }

    try {
      for (let round = 0; round < 2; round++) {
        let streamed: boolean | undefined
        const res = await client.fetch(`https://127.0.0.1:${pPort}/blob`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: makeStream(reached => {
            streamed = reached
          }),
          duplex: 'half',
        } as RequestInit)
        expect(res.status).toBe(200)
        expect(streamed).toBe(true)
        const out = (await res.json()) as { bytes: number; sha: string }
        expect(out.bytes).toBe(chunksPerPut * chunk.byteLength)
        expect(out.sha).toBe(expectedSha)
      }
      expect(tcpConns).toBe(1)

      const failingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          controller.error(new Error('stream aborted mid-put'))
        },
      })
      await expect(
        client.fetch(`https://127.0.0.1:${pPort}/blob`, {
          method: 'PUT',
          body: failingStream,
          duplex: 'half',
        } as RequestInit),
      ).rejects.toThrow()
    } finally {
      client.close()
      proxy.close()
      srv.stop(true)
    }
  })
})

describe('DeviceStore pinned cert persistence', () => {
  test('cert reads valid PEM on disk, rejects corrupt PEM, and dropCredentials removes door-cert.pem', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-store-cert-'))
    try {
      const store = createDeviceStore({ dir })
      const pair = generateDoorCert('mac-1')
      expect(store.cert('mac-1')).toBeNull()

      mkdirSync(store.dir('mac-1'), { recursive: true })
      writeFileSync(store.certPath('mac-1'), pair.cert, { mode: 0o600 })
      expect(store.cert('mac-1')).toBe(pair.cert)
      if (process.platform !== 'win32') expect(statSync(store.certPath('mac-1')).mode & 0o777).toBe(0o600)
      expect(readFileSync(store.certPath('mac-1'), 'utf8')).toBe(pair.cert)

      // Corrupt file on disk returns null instead of throwing
      mkdirSync(store.dir('mac-2'), { recursive: true })
      writeFileSync(store.certPath('mac-2'), 'corrupt\n')
      expect(store.cert('mac-2')).toBeNull()

      store.dropCredentials('mac-1')
      expect(existsSync(store.certPath('mac-1'))).toBe(false)
      expect(store.cert('mac-1')).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// Unit tests for PR #729 review fixes:
// 1. Half-open SSE reconnect supersedes stale client & fails waiting RPCs/streams; oversize break cancels reader.
// 2. Byte-bounded back-pressure on streamChunk holds ack until the MokuPilot reader drains.
// 3. openForNode security: caller cwd ignored, bare-UUID local fallback blocked, grant isolation between nodes.
// 4. startForItem link mode returns mokupilot:// link for any viewer (including NAT) while keeping node probe; auto/local unchanged (#754).
// 5. Longer timeouts for start/files RPCs and cleanup close(kill:true) when start finishes after 504.
import { describe, expect, onTestFinished, setSystemTime, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_BRIDGE_STREAM_BATCH_BYTES,
  PILOT_BRIDGE_NDJSON_TYPE,
  PILOT_BRIDGE_STREAM_HEADER,
  PILOT_BRIDGE_STREAM_NDJSON,
  type PilotBridgeRequest,
} from '../../src/core/pilot-call.ts'
import { profileSet } from '../../src/core/profiles.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { createNodePilotBridge } from '../../src/services/node/pilot-bridge.ts'
import type { NodePilotCall } from '../../src/services/node/pilot-call.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { createPilotBridgeRunner } from '../../src/services/nodes/pilot-bridge.ts'
import { createNodePilotCalls } from '../../src/services/nodes/pilot-call.ts'

const SID_MASTER = '11111111-2222-3333-4444-555555555555'
const SID_SERVER2 = '22222222-3333-4444-5555-666666666666'
const SID_UNLISTED = '33333333-4444-5555-6666-777777777777'
const RUN_ID = 'run-12345678'

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-bridge-unit-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeItem(over: Partial<Item> & { key: string; session: string; cwd: string }): Item {
  return {
    pane: 'p1',
    workspace: 'Personal',
    status: 'idle',
    name: 'Atlas',
    autoName: 'Atlas',
    category: 'personal',
    categorySet: true,
    column: 'idle',
    attention: '',
    agent: 'claude',
    profile: 'default',
    ...over,
  }
}

function makeBridge(over: Partial<Parameters<typeof createNodePilotBridge>[0]> = {}) {
  const dir = scratchDir()
  const profiles = profileSet(
    [{ id: 'default', title: 'Default', dir: join(dir, '.claude'), color: 'indigo', hidden: false }],
    join(dir, '.claude'),
  )
  const localPilotCall: NodePilotCall = {
    check: async () => ({ status: 404, body: { ok: false, error: 'not found' } }),
    start: async () => ({ status: 404, body: { ok: false } }),
    events: () => new Response('', { status: 404 }),
    stdin: () => ({ status: 404, body: { ok: false } }),
    mcpReply: () => ({ status: 404, body: { ok: false } }),
    close: () => ({ status: 404, body: { ok: false } }),
    uploadFiles: () => ({ status: 404, body: { ok: false } }),
    deliverReport: async () => ({ status: 404, body: { ok: false } }),
    deliverCallStart: async () => ({ status: 404, body: { ok: false } }),
    deliverCallEnd: async () => ({ status: 404, body: { ok: false } }),
    running: () => [],
    closeAll: () => {},
  }
  const bridge = createNodePilotBridge({
    cfg: { node: { id: 'server-1', port: 12430, workRoot: dir } } as Config,
    port: () => 12422,
    localPilotCall,
    items: () => [],
    profiles: () => profiles,
    log: () => {},
    stateDir: dir,
    ...over,
  })
  onTestFinished(() => bridge.close())
  return bridge
}

async function readBridgeReqs(res: Response): Promise<{
  reader: ReadableStreamDefaultReader<Uint8Array>
  nextReq: () => Promise<PilotBridgeRequest>
}> {
  if (!res.body) throw new Error('missing bridge stream body')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const queued: PilotBridgeRequest[] = []

  const nextReq = async (): Promise<PilotBridgeRequest> => {
    while (queued.length === 0) {
      const { done, value } = await reader.read()
      if (done) throw new Error('bridge stream ended before next req')
      buf += decoder.decode(value, { stream: true })
      for (;;) {
        const sep = buf.indexOf('\n\n')
        if (sep < 0) break
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        let name = 'message'
        let data = ''
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim()
          else if (line.startsWith('data:')) data += line.slice(5).trimStart()
        }
        if (name === 'req' && data) queued.push(JSON.parse(data) as PilotBridgeRequest)
      }
    }
    return queued.shift() as PilotBridgeRequest
  }
  return { reader, nextReq }
}

describe('NodePilotBridge reconnect, back-pressure, and timeouts (#729)', () => {
  test('reconnect supersedes half-open SSE, fails waiting RPCs/streams, and ignores late abort on old stream', async () => {
    const bridge = makeBridge()

    // Master connects stream #1, leaving its reader uncancelled (simulating half-open TCP).
    const ac1 = new AbortController()
    const stream1 = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge', { signal: ac1.signal }))
    const s1 = await readBridgeReqs(stream1)

    // Open a grant directly via /open responded over stream #1.
    const openP = bridge.open({ session: SID_MASTER })
    const openReq = await s1.nextReq()
    expect(openReq.op).toBe('open')
    bridge.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-12345678',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openRes = await openP
    const openBody = (await openRes.json()) as { ok: boolean; url: string; token: string }
    expect(openBody.ok).toBe(true)
    const grantId = openBody.url.split('/').pop() as string
    const grant = bridge.authorize(grantId, `Bearer ${openBody.token}`)
    expect(grant).not.toBeNull()
    if (!grant) throw new Error('expected grant')

    // Start an active events SSE stream AND an in-flight RPC while stream #1 is half-open.
    const eventsRes = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const evReq = await s1.nextReq()
    expect(evReq.op).toBe('events')

    const inflightRpc = bridge.sessions()
    const sessReq1 = await s1.nextReq()
    expect(sessReq1.op).toBe('sessions')

    // Master reconnects on stream #2 WITHOUT closing stream #1 first.
    const ac2 = new AbortController()
    const stream2 = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge', { signal: ac2.signal }))
    const s2 = await readBridgeReqs(stream2)

    // In-flight RPC must fail promptly with 503 and open events stream must close cleanly.
    const rpcRes = await inflightRpc
    expect(rpcRes.status).toBe(503)
    const evText = await eventsRes.text()
    expect(evText).toContain(': connected')

    // Old stream #1 reader sees EOF cleanly.
    let s1Closed = false
    for (;;) {
      const next = await s1.reader.read()
      if (next.done) {
        s1Closed = true
        break
      }
    }
    expect(s1Closed).toBe(true)

    // Late abort on old stream #1 must NOT kill stream #2.
    ac1.abort()
    const rpc2P = bridge.sessions()
    const sessReq2 = await s2.nextReq()
    expect(sessReq2.op).toBe('sessions')
    bridge.respond(sessReq2.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, sessions: [], masterOnline: true }),
    })
    const rpc2Res = await rpc2P
    expect(rpc2Res.status).toBe(200)
  })

  test('createPilotBridgeRunner cancels underlying stream when breaking on oversize event', async () => {
    let canceled = false
    let emitted = false
    const listeners = new Set<(id: string) => void>()

    const fakeLink: Pick<Link, 'fetch' | 'state'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string) {
        if (path !== '/api/node/pilot-bridge') return new Response('', { status: 404 })
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (emitted) return
            emitted = true
            // Exceed MOST_EVENT_CHARS (1 MiB) without a block terminator.
            controller.enqueue(new TextEncoder().encode(`event: req\ndata: ${'x'.repeat((1 << 20) + 128)}`))
          },
          cancel() {
            canceled = true
          },
        })
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    }

    const runner = createPilotBridgeRunner({
      links: {
        link: id => (id === 'server-1' ? (fakeLink as Link) : null),
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: createNodePilotCalls({
        cfg: {
          nodes: {
            id: 'laptop',
            devices: {
              'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:12430' } },
            },
          },
        } as Config,
        links: { link: () => null, onChange: () => () => {} },
        port: () => 12422,
        log: () => {},
        stateDir: scratchDir(),
      }),
      log: () => {},
    })

    for (const fn of listeners) fn('server-1')
    const deadline = Date.now() + 2000
    while (!canceled && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    await runner.close()
    expect(canceled).toBe(true)
  })

  test('streamChunk enforces byte-bounded back-pressure until reader drains and unblocks on close', async () => {
    const bridge = makeBridge({ streamQueueBytes: 1024 })
    const stream = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s = await readBridgeReqs(stream)

    const openP = bridge.open({ session: SID_MASTER })
    const openReq = await s.nextReq()
    bridge.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-bp-12345',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openBody = (await (await openP).json()) as { url: string; token: string }
    const grant = bridge.authorize(openBody.url.split('/').pop() as string, `Bearer ${openBody.token}`)
    if (!grant) throw new Error('expected grant')

    const eventsRes = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const evReq = await s.nextReq()
    const streamId = evReq.streamId as string
    if (!eventsRes.body) throw new Error('missing events body')
    const reader = eventsRes.body.getReader()

    // Stall consumer (no reads): push chunks past highWaterMark + streamQueueBytes (1024).
    const payloadA = 'A'.repeat(1200)
    const ack1 = await bridge.streamChunk(streamId, {
      events: [{ name: 'line', data: JSON.stringify({ line: payloadA }) }],
    })
    expect(ack1.status).toBe(200)

    const payloadB = 'B'.repeat(1200)
    let ack2Settled = false
    const ack2Promise = bridge
      .streamChunk(streamId, {
        events: [{ name: 'line', data: JSON.stringify({ line: payloadB }) }],
      })
      .then(ans => {
        ack2Settled = true
        return ans
      })

    await new Promise(r => setTimeout(r, 40))
    expect(ack2Settled).toBe(false)

    // Drain enough from the SSE reader to free queue capacity -> pending ack2 must resolve.
    const decoder = new TextDecoder()
    let collected = ''
    while (!ack2Settled) {
      const { done, value } = await reader.read()
      if (done) break
      collected += decoder.decode(value, { stream: true })
      await new Promise(r => setTimeout(r, 10))
    }
    expect(await ack2Promise).toEqual({ status: 200, body: { ok: true } })

    // Send done while completing read and verify full payload arrives cleanly.
    const ackDone = await bridge.streamChunk(streamId, { done: true })
    expect(ackDone).toEqual({ status: 200, body: { ok: true } })
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      collected += decoder.decode(value, { stream: true })
    }
    expect(collected).toContain(payloadA)
    expect(collected).toContain(payloadB)

    // Blocking streamChunk must also unblock with 404 when consumer closes the stream mid-stall.
    const ac = new AbortController()
    const evRes2 = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events', { signal: ac.signal }))
    const evReq2 = await s.nextReq()
    const sid2 = evReq2.streamId as string
    await bridge.streamChunk(sid2, { events: [{ name: 'line', data: 'x'.repeat(1200) }] })
    let blockedSettled = false
    const blocked = bridge.streamChunk(sid2, { events: [{ name: 'line', data: 'y'.repeat(1200) }] }).then(ans => {
      blockedSettled = true
      return ans
    })
    await new Promise(r => setTimeout(r, 30))
    expect(blockedSettled).toBe(false)
    ac.abort()
    await evRes2.body?.cancel().catch(() => {})
    expect(await blocked).toEqual({ status: 404, body: { ok: false, error: 'stream closed' } })
  })

  test('start and files use longer timeouts than default RPCs, and late start response cleans up orphan run', async () => {
    const bridge = makeBridge({ rpcTimeoutMs: 50, startTimeoutMs: 250, filesTimeoutMs: 250 })
    const stream = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s = await readBridgeReqs(stream)

    // Default op ('sessions') times out at ~50 ms -> 504.
    const slowSess = bridge.sessions()
    await s.nextReq()
    expect((await slowSess).status).toBe(504)

    // Open a remote grant for testing start and files.
    const openP = bridge.open({ session: SID_MASTER })
    const openReq = await s.nextReq()
    bridge.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-timeout-1',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openBody = (await (await openP).json()) as { url: string; token: string }
    const grant = bridge.authorize(openBody.url.split('/').pop() as string, `Bearer ${openBody.token}`)
    if (!grant) throw new Error('expected grant')

    // start and files survive 100 ms (> rpcTimeoutMs 50 ms) under their longer timeouts.
    const startOkP = bridge.startRun(grant, { fork: true })
    const startReq = await s.nextReq()
    await new Promise(r => setTimeout(r, 100))
    bridge.respond(startReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, id: RUN_ID }),
    })
    expect((await startOkP).status).toBe(200)

    const filesOkP = bridge.uploadFiles(grant, JSON.stringify({ files: [] }))
    const filesReq = await s.nextReq()
    await new Promise(r => setTimeout(r, 100))
    bridge.respond(filesReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, paths: {} }),
    })
    expect((await filesOkP).status).toBe(200)

    // When start actually times out (at 250 ms) and master answers late with { ok: true, id },
    // respond() returns 404 and emits a cleanup close(kill:true) request for the orphan run.
    const expiredStartP = bridge.startRun(grant, { fork: true })
    const expiredReq = await s.nextReq()
    expect((await expiredStartP).status).toBe(504)

    const lateAns = bridge.respond(expiredReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, id: RUN_ID }),
    })
    expect(lateAns.status).toBe(404)
    const cleanupReq = await s.nextReq()
    expect(cleanupReq.op).toBe('close')
    expect(cleanupReq.grantId).toBe('grant-timeout-1')
    expect(cleanupReq.runId).toBe(RUN_ID)
    expect(JSON.parse(cleanupReq.body ?? '{}')).toEqual({ kill: true })
  })
})

describe('NodePilotCalls security isolation & viewer check (#729)', () => {
  test('openForNode ignores caller cwd, refuses unlisted bare-UUID fallback, and isolates grants per device', async () => {
    const dir = scratchDir()
    const checkCwds: { target: string; cwd: string }[] = []

    const fakeLink = (id: string): Link =>
      ({
        id,
        state: () => ({ state: 'online', since: 0, heardAt: 0 }),
        async fetch(path: string, init?: RequestInit) {
          if (path === '/api/node/pilot-call/check') {
            const parsed = JSON.parse(String(init?.body ?? '{}')) as { session: string; cwd: string }
            checkCwds.push({ target: id, cwd: parsed.cwd })
            return new Response(JSON.stringify({ ok: true, cwd: parsed.cwd || '/srv/real', profile: 'default' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('', { status: 404 })
        },
      }) as unknown as Link

    const fakeLocalCall: NodePilotCall = {
      check: async body => {
        const b = body as { session: string; cwd: string }
        checkCwds.push({ target: 'master', cwd: b.cwd })
        return { status: 200, body: { ok: true, cwd: b.cwd || '/master/real', profile: 'default' } }
      },
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () => new Response('', { status: 404 }),
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const masterCardCwd = join(dir, 'anna-master-card')
    const server2CardCwd = join(dir, 'ben-server2-card')
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: masterCardCwd })
    const server2Item = makeItem({
      key: `@server-2:${SID_SERVER2}`,
      device: 'server-2',
      session: SID_SERVER2,
      cwd: server2CardCwd,
    })

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: {
            'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
            'server-2': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
          },
        },
      } as Config,
      links: {
        link: id => (id === 'server-1' || id === 'server-2' ? fakeLink(id) : null),
        onChange: () => () => {},
      },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocalCall,
      ownItems: () => [masterItem],
      remoteItems: () => [server2Item],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    // 1. Caller passes forged cwd for master card -> probe uses masterCardCwd, ignoring forged cwd.
    const rMaster = await calls.openForNode('server-1', { session: SID_MASTER, cwd: '/etc/shadow-forged' })
    expect(rMaster.status).toBe(200)
    expect(checkCwds.at(-1)).toEqual({ target: 'master', cwd: masterCardCwd })
    const masterGrantId = (rMaster.body as { grantId: string }).grantId

    // 2. Caller passes forged cwd for third node card -> probe uses server2CardCwd, ignoring forged cwd.
    const rThird = await calls.openForNode('server-1', {
      device: 'server-2',
      session: SID_SERVER2,
      cwd: '/etc/third-forged',
    })
    expect(rThird.status).toBe(200)
    expect(checkCwds.at(-1)).toEqual({ target: 'server-2', cwd: server2CardCwd })

    // 3. Unlisted bare-UUID fallback (transcript exists on disk/master, no board card) is refused for nodes,
    //    even with explicit device: 'laptop' / 'local' / 'server-2', while still allowed for master openLocal.
    const prevChecks = checkCwds.length
    expect((await calls.openForNode('server-1', { session: SID_UNLISTED, cwd: '/secret' })).status).toBe(404)
    expect(
      (await calls.openForNode('server-1', { device: 'laptop', session: SID_UNLISTED, cwd: '/secret' })).status,
    ).toBe(404)
    expect(
      (await calls.openForNode('server-1', { device: 'server-2', session: SID_UNLISTED, cwd: '/secret' })).status,
    ).toBe(404)
    expect(checkCwds.length).toBe(prevChecks)
    expect((await calls.openLocal({ session: SID_UNLISTED })).status).toBe(200)

    const localRemoteOpen = await calls.openLocal({ device: 'server-2', session: SID_SERVER2 })
    expect(localRemoteOpen.status).toBe(200)
    const localBody = (await localRemoteOpen.json()) as { url: string; token: string }
    const localGrantId = localBody.url.split('/').pop() as string

    // 4. Grant isolation across callers:
    // - server-1's grant is accepted for server-1, refused for server-2 and master loopback.
    expect(calls.authorizeForNode('server-1', masterGrantId)).not.toBeNull()
    expect(calls.authorizeForNode('server-2', masterGrantId)).toBeNull()
    expect(calls.authorize(masterGrantId, `Bearer ${localBody.token}`)).toBeNull()
    // - master's grant is accepted for master loopback and refused for any node.
    expect(calls.authorize(localGrantId, `Bearer ${localBody.token}`)).not.toBeNull()
    expect(calls.authorizeForNode('server-1', localGrantId)).toBeNull()
  })

  test('startForItem returns mokupilot:// link for any viewer in link and auto-remote modes while preserving node probe and local/auto-local launch (#754)', async () => {
    const dir = scratchDir()
    let probeCwd = dir
    let linkState: 'online' | 'offline' = 'online'
    let checkStatus = 200
    let checkBody: Record<string, unknown> = { ok: true, cwd: probeCwd, profile: 'default' }
    let launchCount = 0

    const fakeLink: Link = {
      id: 'server-1',
      state: () => ({ state: linkState, since: 0, heardAt: 0 }),
      async fetch(path: string) {
        if (path === '/api/node/pilot-call/check') {
          const body = checkStatus === 200 ? { ok: true, cwd: probeCwd, profile: 'default' } : checkBody
          return new Response(JSON.stringify(body), {
            status: checkStatus,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response('', { status: 404 })
      },
    } as unknown as Link

    const fakeLaunch = (async () => {
      launchCount++
      return {
        ok: true as const,
        state: 'launched' as const,
        file: '/bin/mokupilot',
        resolved: 'local' as const,
        why: 'mode-local' as const,
      }
    }) as unknown as NonNullable<Parameters<typeof createNodePilotCalls>[0]['launch']>

    const mkCalls = (mokupilot: Config['mokupilot']) => {
      const calls = createNodePilotCalls({
        cfg: {
          mokupilot,
          nodes: {
            id: 'laptop',
            devices: {
              'server-1': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
            },
          },
        } as unknown as Config,
        links: { link: id => (id === 'server-1' ? fakeLink : null), onChange: () => () => {} },
        port: () => 12422,
        log: () => {},
        stateDir: dir,
        own: () => ['100.64.0.1'],
        launch: fakeLaunch,
      })
      onTestFinished(() => calls.close())
      return calls
    }

    const nodeItem = makeItem({ key: `@server-1:${SID_MASTER}`, device: 'server-1', session: SID_MASTER, cwd: dir })

    // 1. mode: 'link' returns mokupilot:// link for every viewer (registered node, NAT, tunnel, or direct).
    const linkCalls = mkCalls({ mode: 'link' })
    for (const viewer of [
      undefined,
      { peer: '127.0.0.1', forwardedFor: null },
      { peer: '127.0.0.1', forwardedFor: '100.64.0.99' },
      { peer: '127.0.0.1', forwardedFor: '192.168.1.50' },
      { peer: '203.0.113.42', forwardedFor: null },
      { peer: '100.64.0.99', forwardedFor: '100.64.0.12' },
      { peer: '127.0.0.1', forwardedFor: '100.64.0.12' },
    ]) {
      const r = await linkCalls.startForItem(nodeItem, viewer)
      expect(r).toEqual({
        ok: true,
        state: 'link',
        url: `mokupilot://call?claude-session=${SID_MASTER}&cwd=${encodeURIComponent(dir)}`,
        resolved: 'link',
        why: 'mode-link',
      })
    }
    expect(launchCount).toBe(0)

    // Probe cwd (including Windows path, spaces, Cyrillic, and '%') is used and percent-encoded.
    probeCwd = 'C:\\Users\\anna\\atlas проект 100%'
    const winRes = await linkCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '192.168.1.50' })
    expect(winRes).toEqual({
      ok: true,
      state: 'link',
      url: `mokupilot://call?claude-session=${SID_MASTER}&cwd=${encodeURIComponent(probeCwd)}`,
      resolved: 'link',
      why: 'mode-link',
    })
    probeCwd = dir

    // Target node probe failures still surface in link mode (offline, outdated 404, failed check).
    linkState = 'offline'
    const offRes = await linkCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '192.168.1.50' })
    expect(offRes.ok).toBe(false)
    if (!offRes.ok) expect(offRes.error.toLowerCase()).toContain('offline')
    linkState = 'online'

    checkStatus = 404
    const oldRes = await linkCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '192.168.1.50' })
    expect(oldRes.ok).toBe(false)
    if (!oldRes.ok) expect(oldRes.error.toLowerCase()).toContain('update')

    checkStatus = 409
    checkBody = { ok: false, error: 'session folder missing' }
    const chkRes = await linkCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '192.168.1.50' })
    expect(chkRes.ok).toBe(false)
    if (!chkRes.ok) expect(chkRes.error).toContain('session folder missing')
    checkStatus = 200

    // 2. mode: 'auto': remote/NAT viewer gets link without launch; local viewer still launches locally.
    const autoCalls = mkCalls({ mode: 'auto' })
    const autoRemote = await autoCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '203.0.113.42' })
    expect(autoRemote).toEqual({
      ok: true,
      state: 'link',
      url: `mokupilot://call?claude-session=${SID_MASTER}&cwd=${encodeURIComponent(dir)}`,
      resolved: 'link',
      why: 'forwarded-other',
      viewer: '203.0.113.42',
    })
    expect(launchCount).toBe(0)

    const autoLocal = await autoCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '100.64.0.1' })
    expect(autoLocal.ok).toBe(true)
    expect(launchCount).toBe(1)

    // 3. mode: 'local': remote/NAT viewer still launches locally.
    const localCalls = mkCalls({ mode: 'local' })
    const localRemote = await localCalls.startForItem(nodeItem, { peer: '127.0.0.1', forwardedFor: '192.168.1.50' })
    expect(localRemote.ok).toBe(true)
    expect(launchCount).toBe(2)
  })
})

describe('MokuPilot bridge caps, opt-out, stdin order, and stream safety (#730, #738)', () => {
  test('NodePilotBridge is on by default for node, and refuses /open, /sessions, and /pilot-bridge SSE when pilotBridge: false or node missing', async () => {
    const dir = scratchDir()
    const defaultBridge = makeBridge({
      cfg: { node: { id: 'server-1', port: 12430, workRoot: dir } } as Config,
    })
    expect((await defaultBridge.open({ session: SID_MASTER })).status).toBe(503)
    expect((await defaultBridge.sessions()).status).toBe(200)
    expect(defaultBridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge')).status).toBe(200)

    const optedOut = makeBridge({
      cfg: { node: { id: 'server-1', port: 12430, workRoot: dir, pilotBridge: false } } as Config,
    })
    const openOff = await optedOut.open({ session: SID_MASTER })
    expect(openOff.status).toBe(403)
    const openOffBody = (await openOff.json()) as { error: string }
    expect(openOffBody.error).not.toContain('config.json')
    expect((await optedOut.sessions()).status).toBe(403)
    expect(optedOut.stream(new Request('http://127.0.0.1/api/node/pilot-bridge')).status).toBe(404)

    const noNode = makeBridge({ cfg: {} as Config })
    expect((await noNode.open({ session: SID_MASTER })).status).toBe(403)
    expect((await noNode.sessions()).status).toBe(403)
    expect(noNode.stream(new Request('http://127.0.0.1/api/node/pilot-bridge')).status).toBe(404)
  })

  test('NodePilotBridge.streamChunk rejects newline-injected event data with 400', async () => {
    const bridge = makeBridge()
    const stream = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s = await readBridgeReqs(stream)

    const openP = bridge.open({ session: SID_MASTER })
    const openReq = await s.nextReq()
    bridge.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-nl-12345',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openBody = (await (await openP).json()) as { url: string; token: string }
    const grant = bridge.authorize(openBody.url.split('/').pop() as string, `Bearer ${openBody.token}`)
    if (!grant) throw new Error('expected grant')

    const eventsRes = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const evReq = await s.nextReq()
    const streamId = evReq.streamId as string
    if (!eventsRes.body) throw new Error('missing events body')
    const reader = eventsRes.body.getReader()

    const bad = await bridge.streamChunk(streamId, {
      events: [{ name: 'line', data: '{"line":"ok"}\n\nevent: exit\ndata: {"code":0}' }],
    })
    expect(bad.status).toBe(400)
    await bridge.streamChunk(streamId, { done: true })

    let text = ''
    const decoder = new TextDecoder()
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += decoder.decode(next.value, { stream: true })
    }
    expect(text).not.toContain('event: exit')
  })

  test('NodePilotCalls enables bridge by default, enforces pilotBridge: false opt-out and per-node grant caps, and allowsCallParent tracks active/recent grants', async () => {
    const dir = scratchDir()
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'anna-master') })
    const localCall: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () => new Response('', { status: 404 }),
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }
    const cfg = {
      nodes: {
        id: 'laptop',
        devices: {
          'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
          'server-2': { pilotBridge: false, link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
        },
      },
    } as Config

    const calls = createNodePilotCalls({
      cfg,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: localCall,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
      maxGrantsPerNode: 2,
    })
    onTestFinished(() => calls.close())

    // Master local /open and /sessions are on by default when nodes is configured.
    expect(calls.bridgeEnabled('local')).toBe(true)
    expect((await calls.openLocal({ session: SID_MASTER })).status).toBe(200)
    expect(calls.sessionsLocal().status).toBe(200)

    // Opted-out server-2 is rejected with 403.
    expect((await calls.openForNode('server-2', { session: SID_MASTER })).status).toBe(403)
    expect(calls.bridgeEnabled('server-2')).toBe(false)
    expect(calls.allowsCallParent('server-2', SID_MASTER)).toBe(false)

    // Default-enabled server-1 can open up to maxGrantsPerNode (2); 3rd gets 429.
    expect(calls.bridgeEnabled('server-1')).toBe(true)
    const g1 = await calls.openForNode('server-1', { session: SID_MASTER })
    const g2 = await calls.openForNode('server-1', { session: SID_MASTER })
    expect(g1.status).toBe(200)
    expect(g2.status).toBe(200)
    expect((await calls.openForNode('server-1', { session: SID_MASTER })).status).toBe(429)
    expect(calls.allowsCallParent('server-1', SID_MASTER)).toBe(true)
    expect(calls.allowsCallParent('server-1', `@laptop:${SID_MASTER}`)).toBe(true)
    expect(calls.allowsCallParent('server-1', `@server-2:${SID_SERVER2}`)).toBe(false)

    // Ending one grant frees a slot while keeping recent call parent tracked; revoking clears it.
    const grant1 = calls.authorizeForNode('server-1', (g1.body as { grantId: string }).grantId)
    expect(grant1).not.toBeNull()
    if (!grant1) throw new Error('expected grant1')
    expect((await calls.end(grant1)).status).toBe(200)
    expect(calls.allowsCallParent('server-1', SID_MASTER)).toBe(true)
    const g3 = await calls.openForNode('server-1', { session: SID_MASTER })
    expect(g3.status).toBe(200)

    calls.revokeForNode('server-1')
    expect(calls.allowsCallParent('server-1', SID_MASTER)).toBe(false)
    expect(calls.authorizeForNode('server-1', (g3.body as { grantId: string }).grantId)).toBeNull()

    // Explicit local pilotBridge: false turns off local /open and /sessions; missing nodes leaves all off.
    const localOffCalls = createNodePilotCalls({
      cfg: { nodes: { id: 'laptop', devices: { local: { pilotBridge: false } } } } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: localCall,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => localOffCalls.close())
    expect(localOffCalls.bridgeEnabled('local')).toBe(false)
    expect((await localOffCalls.openLocal({ session: SID_MASTER })).status).toBe(403)
    expect(localOffCalls.sessionsLocal().status).toBe(403)

    const plainCalls = createNodePilotCalls({
      cfg: {} as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
    })
    onTestFinished(() => plainCalls.close())
    expect(plainCalls.bridgeEnabled('local')).toBe(false)
    expect(plainCalls.bridgeEnabled('server-1')).toBe(false)
  })

  test('PilotBridgeRunner enforces per-device dispatch, hasBody, and stream caps and orders stdin per run', async () => {
    const dir = scratchDir()
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'cleo-master') })
    const stdinDelivered: string[] = []
    let blockStartResolve: (() => void) | null = null
    let bodyGateResolve: (() => void) | null = null
    let bodyFetchCount = 0

    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => {
        await new Promise<void>(r => {
          blockStartResolve = r
        })
        return { status: 200, body: { ok: true, id: RUN_ID } }
      },
      events: () =>
        new Response(
          new ReadableStream({
            start() {
              // Keep open until cancelled.
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      stdin: (_runId, raw) => {
        stdinDelivered.push(String((raw as { line?: unknown }).line ?? ''))
        return { status: 200, body: { ok: true } }
      },
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: {
            'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
            'server-2': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
            'server-off': { pilotBridge: false, link: { kind: 'tailnet', address: '100.64.0.13', port: 12430 } },
          },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    // Pre-open a grant and run synchronously on server-1 (bypassing blocked start).
    const openGrant = await calls.openForNode('server-1', { session: SID_MASTER })
    const grantId = (openGrant.body as { grantId: string }).grantId
    const grantObj = calls.authorizeForNode('server-1', grantId)
    if (!grantObj) throw new Error('expected grant')
    grantObj.runs.add(RUN_ID)

    const open2 = await calls.openForNode('server-2', { session: SID_MASTER })
    const grant2Id = (open2.body as { grantId: string }).grantId

    const responses = new Map<string, { status: number; body: Record<string, unknown> }>()
    const streamChunks: { streamId: string; chunk: Record<string, unknown> }[] = []
    let pushReq1: ((req: PilotBridgeRequest) => void) | null = null
    let pushReq2: ((req: PilotBridgeRequest) => void) | null = null
    let serverOffFetched = false

    const makeFakeLink = (id: string): Pick<Link, 'fetch' | 'state'> => ({
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string, init?: RequestInit) {
        if (id === 'server-off') {
          serverOffFetched = true
          return new Response('', { status: 404 })
        }
        if (path === '/api/node/pilot-bridge') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (req: PilotBridgeRequest) => {
                controller.enqueue(new TextEncoder().encode(`event: req\ndata: ${JSON.stringify(req)}\n\n`))
              }
              if (id === 'server-1') pushReq1 = send
              else pushReq2 = send
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        if (path.startsWith('/api/node/pilot-bridge/req/') && path.endsWith('/body')) {
          bodyFetchCount++
          await new Promise<void>(r => {
            bodyGateResolve = r
          })
          return new Response(JSON.stringify({ line: 'first-large' }), { status: 200 })
        }
        if (path.startsWith('/api/node/pilot-bridge/res/')) {
          const reqId = path.split('/').pop() as string
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { status: number; body: string }
          responses.set(reqId, { status: parsed.status, body: JSON.parse(parsed.body) as Record<string, unknown> })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        if (path.startsWith('/api/node/pilot-bridge/stream/')) {
          const streamId = path.split('/').pop() as string
          const chunk = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          streamChunks.push({ streamId, chunk })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    })

    const listeners = new Set<(id: string) => void>()
    const linksMap: Record<string, Pick<Link, 'fetch' | 'state'>> = {
      'server-1': makeFakeLink('server-1'),
      'server-2': makeFakeLink('server-2'),
      'server-off': makeFakeLink('server-off'),
    }

    const runner = createPilotBridgeRunner({
      links: {
        link: id => (linksMap[id] as Link | undefined) ?? null,
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: calls,
      log: () => {},
      maxInflightPerDevice: 3,
      maxBodyFetchesPerDevice: 1,
      maxStreamsPerDevice: 1,
    })
    onTestFinished(() => runner.close())

    for (const fn of listeners) {
      fn('server-off')
      fn('server-1')
      fn('server-2')
    }

    await new Promise(r => setTimeout(r, 40))
    // Non-opted-in server-off is never subscribed to.
    expect(serverOffFetched).toBe(false)
    if (!pushReq1 || !pushReq2) throw new Error('expected bridge streams to connect')
    const send1: (r: PilotBridgeRequest) => void = pushReq1
    const send2: (r: PilotBridgeRequest) => void = pushReq2

    // 1. hasBody cap (1) + stdin ordering: slow hasBody stdin -> fast inline stdin -> extra hasBody (429).
    send1({ id: 'req-stdin-1', op: 'stdin', grantId, runId: RUN_ID, hasBody: true })
    send1({ id: 'req-stdin-2', op: 'stdin', grantId, runId: RUN_ID, body: JSON.stringify({ line: 'second-inline' }) })
    send1({ id: 'req-big-extra', op: 'files', grantId, hasBody: true })

    await new Promise(r => setTimeout(r, 40))
    // 2nd hasBody rejected with 429 before fetching its body; fast inline stdin waited behind req-stdin-1.
    expect(bodyFetchCount).toBe(1)
    expect(responses.get('req-big-extra')?.status).toBe(429)
    expect(stdinDelivered).toEqual([])

    // Inflight cap (3): req-stdin-1 and req-stdin-2 occupy 2 slots; add 1 more blocking start -> 4th gets 429.
    send1({ id: 'req-start-3', op: 'start', grantId, body: '{}' })
    send1({ id: 'req-sess-4', op: 'sessions', body: '{}' })
    // server-2 has its own cap and succeeds.
    send2({ id: 'req-s2-ok', op: 'sessions', body: '{}' })

    await new Promise(r => setTimeout(r, 40))
    expect(responses.get('req-sess-4')?.status).toBe(429)
    expect(responses.get('req-s2-ok')?.status).toBe(200)

    // Stream cap (1): 1st stream stays open, 2nd gets error chunk.
    send1({ id: 'req-ev-1', op: 'events', grantId, runId: RUN_ID, streamId: 'stream-1111' })
    send1({ id: 'req-ev-2', op: 'events', grantId, runId: RUN_ID, streamId: 'stream-2222' })
    await new Promise(r => setTimeout(r, 40))
    expect(streamChunks.some(c => c.streamId === 'stream-2222' && c.chunk.error === 'too many active streams')).toBe(
      true,
    )
    // events-close frees the stream slot even while inflight requests are full.
    send1({ id: 'req-ev-close', op: 'events-close', streamId: 'stream-1111' })
    await new Promise(r => setTimeout(r, 20))

    // Unblock body fetch and start -> stdin delivered strictly in [first-large, second-inline] order!
    ;(bodyGateResolve as (() => void) | null)?.()
    ;(blockStartResolve as (() => void) | null)?.()
    const deadline = Date.now() + 2000
    while (
      (!responses.has('req-stdin-1') || !responses.has('req-stdin-2') || !responses.has('req-start-3')) &&
      Date.now() < deadline
    ) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(responses.get('req-stdin-1')?.status).toBe(200)
    expect(responses.get('req-stdin-2')?.status).toBe(200)
    expect(stdinDelivered).toEqual(['first-large', 'second-inline'])

    // Slots freed after completion -> new sessions request succeeds on server-1 (and grant2 works on server-2).
    send1({ id: 'req-sess-after', op: 'sessions', body: '{}' })
    send2({ id: 'req-s2-end', op: 'end', grantId: grant2Id, body: '{}' })
    await new Promise(r => setTimeout(r, 40))
    expect(responses.get('req-sess-after')?.status).toBe(200)
    expect(responses.get('req-s2-end')?.status).toBe(200)
  })

  test('node pilot bridge forwards deliverCallEnd over bridge req stream', async () => {
    const bridge = makeBridge()
    const streamRes = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s = await readBridgeReqs(streamRes)
    const callP = bridge.deliverCallEnd(
      {
        id: 'local-grant-1',
        token: 'tok',
        remoteGrantId: 'grant12345',
        expiresAt: Date.now() + 60_000,
      },
      { callId: 'c1', reason: 'discarded', harness: 'agy' },
    )
    const req = await s.nextReq()
    expect(req.op).toBe('call-end')
    expect(req.grantId).toBe('grant12345')
    expect(JSON.parse(req.body ?? '{}')).toEqual({ callId: 'c1', reason: 'discarded', harness: 'agy' })
    bridge.respond(req.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, id: 'ce-1' }),
    })
    const res = await callP
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, id: 'ce-1' })
    await s.reader.cancel()
  })
})

describe('bridge grant persistence across restart (#1025)', () => {
  test('node bridge grants survive restart with 0600 state file, drop expired entries, and clear on end or opt-out', async () => {
    const dir = scratchDir()
    const grantsPath = join(dir, 'pilot-bridge-grants.json')

    const bridge1 = makeBridge({ stateDir: dir, grantTtlMs: 60_000 })
    const stream1 = bridge1.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s1 = await readBridgeReqs(stream1)

    const openP = bridge1.open({ session: SID_MASTER })
    const openReq = await s1.nextReq()
    bridge1.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-persist-remote',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openBody = (await (await openP).json()) as { ok: boolean; url: string; token: string }
    expect(openBody.ok).toBe(true)
    const grantId = openBody.url.split('/').pop() as string
    const token = openBody.token

    expect(existsSync(grantsPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(grantsPath).mode & 0o777).toBe(0o600)
    }

    // Simulated graceful restart: close first instance, create second over the same stateDir.
    await s1.reader.cancel()
    bridge1.close()

    const bridge2 = makeBridge({ stateDir: dir, grantTtlMs: 60_000 })
    expect(bridge2.authorize(grantId, 'Bearer wrong-token')).toBeNull()
    const grant2 = bridge2.authorize(grantId, `Bearer ${token}`)
    expect(grant2).not.toBeNull()
    expect(grant2?.remoteGrantId).toBe('grant-persist-remote')
    if (!grant2) throw new Error('expected persisted grant after restart')

    // Preserved remoteGrantId still forwards RPCs over a new bridge stream.
    const stream2 = bridge2.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const s2 = await readBridgeReqs(stream2)
    const callP = bridge2.deliverCallEnd(grant2, { callId: 'c-persist', reason: 'done' })
    const callReq = await s2.nextReq()
    expect(callReq.op).toBe('call-end')
    expect(callReq.grantId).toBe('grant-persist-remote')
    bridge2.respond(callReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, id: 'ce-persist' }),
    })
    expect((await callP).status).toBe(200)

    // Ending the grant removes it from disk so a third instance refuses it.
    const endP = bridge2.end(grant2)
    const endReq = await s2.nextReq()
    expect(endReq.op).toBe('end')
    bridge2.respond(endReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    })
    expect((await endP).status).toBe(200)
    expect(existsSync(grantsPath)).toBe(false)

    await s2.reader.cancel()
    bridge2.close()

    const bridge3 = makeBridge({ stateDir: dir, grantTtlMs: 60_000 })
    expect(bridge3.authorize(grantId, `Bearer ${token}`)).toBeNull()
    bridge3.close()

    // Expired grant is dropped on restart and pruned from disk.
    const expDir = scratchDir()
    const expPath = join(expDir, 'pilot-bridge-grants.json')
    const shortBridge = makeBridge({ stateDir: expDir, grantTtlMs: 30 })
    const expStream = shortBridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const sExp = await readBridgeReqs(expStream)
    const expOpenP = shortBridge.open({ session: SID_MASTER })
    const expReq = await sExp.nextReq()
    shortBridge.respond(expReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-expired-remote',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const expBody = (await (await expOpenP).json()) as { url: string; token: string }
    const expGrantId = expBody.url.split('/').pop() as string
    await sExp.reader.cancel()
    shortBridge.close()

    await new Promise(r => setTimeout(r, 50))
    const restartedExp = makeBridge({ stateDir: expDir, grantTtlMs: 60_000 })
    expect(restartedExp.authorize(expGrantId, `Bearer ${expBody.token}`)).toBeNull()
    expect(existsSync(expPath)).toBe(false)
    restartedExp.close()

    // Opting out via sync() clears persisted grants; disabled/unconfigured bridge writes nothing.
    const offDir = scratchDir()
    const offPath = join(offDir, 'pilot-bridge-grants.json')
    const nodeCfg: Record<string, unknown> = { id: 'server-1', port: 12430, workRoot: offDir }
    const cfgMutable = { node: nodeCfg } as Config
    const offBridge = makeBridge({ cfg: cfgMutable, stateDir: offDir, grantTtlMs: 60_000 })
    const offStream = offBridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    const sOff = await readBridgeReqs(offStream)
    const offOpenP = offBridge.open({ session: SID_MASTER })
    const offReq = await sOff.nextReq()
    offBridge.respond(offReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-optout-remote',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const offBody = (await (await offOpenP).json()) as { url: string; token: string }
    const offGrantId = offBody.url.split('/').pop() as string
    expect(existsSync(offPath)).toBe(true)
    nodeCfg.pilotBridge = false
    offBridge.sync()
    expect(existsSync(offPath)).toBe(false)
    expect(offBridge.authorize(offGrantId, `Bearer ${offBody.token}`)).toBeNull()
    await sOff.reader.cancel()
    offBridge.close()

    const plainDir = scratchDir()
    const plainBridge = makeBridge({ cfg: {} as Config, stateDir: plainDir })
    expect(existsSync(join(plainDir, 'pilot-bridge-grants.json'))).toBe(false)
    plainBridge.close()
  })

  test('master bridge grants survive restart with 0600 state file, keep limits and runs/forks, and drop expired entries', async () => {
    const dir = scratchDir()
    const grantsPath = join(dir, 'pilot-call-grants.json')
    const FORK_SID = '44444444-5555-6666-7777-888888888888'
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'atlas-master') })
    const server2Item = makeItem({
      key: `@server-2:${SID_SERVER2}`,
      device: 'server-2',
      session: SID_SERVER2,
      cwd: join(dir, 'atlas-server2'),
    })
    const startBodies: Record<string, unknown>[] = []

    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async raw => {
        startBodies.push(raw as Record<string, unknown>)
        return { status: 200, body: { ok: true, id: RUN_ID } }
      },
      events: () => {
        const initLine = JSON.stringify({
          line: JSON.stringify({ type: 'system', subtype: 'init', session_id: FORK_SID }),
        })
        const body = `event: line\ndata: ${initLine}\n\nevent: exit\ndata: {"code":0,"stderr":""}\n\n`
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const fakeServer2Link: Pick<Link, 'fetch' | 'state' | 'onState'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      onState: () => () => {},
      async fetch(path: string) {
        if (path === '/api/node/pilot-call/check') {
          return new Response(JSON.stringify({ ok: true, cwd: server2Item.cwd, profile: 'default' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (path === '/api/node/pilot-call/start') {
          return new Response(JSON.stringify({ ok: true, id: RUN_ID }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    }

    const mkCalls = (grantTtlMs = 60_000, cfgOverride?: Config) =>
      createNodePilotCalls({
        cfg:
          cfgOverride ??
          ({
            nodes: {
              id: 'laptop',
              devices: {
                'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
                'server-2': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
              },
            },
          } as Config),
        links: {
          link: id => (id === 'server-2' ? (fakeServer2Link as unknown as Link) : null),
          onChange: () => () => {},
        },
        port: () => 12422,
        log: () => {},
        stateDir: dir,
        localPilotCall: fakeLocal,
        ownItems: () => [masterItem],
        remoteItems: () => [server2Item],
        masterId: () => 'laptop',
        grantTtlMs,
        maxGrantsPerNode: 2,
      })

    const calls1 = mkCalls(60_000)
    const openBridge = await calls1.openForNode('server-1', { session: SID_MASTER })
    expect(openBridge.status).toBe(200)
    const bridgeGrantId = (openBridge.body as { grantId: string }).grantId
    const bridgeGrant1 = calls1.authorizeForNode('server-1', bridgeGrantId)
    if (!bridgeGrant1) throw new Error('expected bridge grant')

    const startRes = await calls1.startRun(bridgeGrant1, { fork: true })
    expect(startRes.status).toBe(200)
    const evRes = await calls1.events(bridgeGrant1, RUN_ID, new Request('http://127.0.0.1/events'))
    await evRes.text()

    const openLocalRes = await calls1.openLocal({ device: 'server-2', session: SID_SERVER2 })
    expect(openLocalRes.status).toBe(200)
    const localBody = (await openLocalRes.json()) as { url: string; token: string }
    const localGrantId = localBody.url.split('/').pop() as string
    const localGrant1 = calls1.authorize(localGrantId, `Bearer ${localBody.token}`)
    if (!localGrant1) throw new Error('expected local grant')
    expect((await calls1.startRun(localGrant1, { fork: true })).status).toBe(200)

    expect(existsSync(grantsPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(grantsPath).mode & 0o777).toBe(0o600)
    }

    // Simulated restart: close first instance, open second over same stateDir.
    calls1.close()
    const calls2 = mkCalls(60_000)

    const bridgeGrant2 = calls2.authorizeForNode('server-1', bridgeGrantId)
    expect(bridgeGrant2).not.toBeNull()
    expect(calls2.authorizeForNode('server-2', bridgeGrantId)).toBeNull()
    expect(calls2.authorize(bridgeGrantId, `Bearer ${localBody.token}`)).toBeNull()
    if (!bridgeGrant2) throw new Error('expected bridge grant after restart')

    const localGrant2 = calls2.authorize(localGrantId, `Bearer ${localBody.token}`)
    expect(localGrant2).not.toBeNull()
    if (!localGrant2) throw new Error('expected local grant after restart')
    expect(calls2.authorize(localGrantId, 'Bearer wrong-token')).toBeNull()
    expect(calls2.authorizeForNode('server-1', localGrantId)).toBeNull()
    expect(calls2.allowsCallParent('server-1', SID_MASTER)).toBe(true)

    // Local runs are dropped on master restart; remote node runs and observed fork UUIDs are kept.
    const postLocalRun = await calls2.runPost(
      bridgeGrant2,
      RUN_ID,
      'stdin',
      JSON.stringify({ line: '{"type":"user"}' }),
    )
    expect(postLocalRun.status).toBe(404)
    const postRemoteRun = await calls2.runPost(
      localGrant2,
      RUN_ID,
      'stdin',
      JSON.stringify({ line: '{"type":"user"}' }),
    )
    expect(postRemoteRun.status).toBe(200)
    const resumeFork = await calls2.startRun(bridgeGrant2, { fork: false, session: FORK_SID })
    expect(resumeFork.status).toBe(200)
    expect(startBodies.at(-1)?.session).toBe(FORK_SID)

    // Per-node grant limit (maxGrantsPerNode = 2) includes surviving grants.
    const secondGrant = await calls2.openForNode('server-1', { session: SID_MASTER })
    expect(secondGrant.status).toBe(200)
    const thirdGrant = await calls2.openForNode('server-1', { session: SID_MASTER })
    expect(thirdGrant.status).toBe(429)

    // Revoking server-1 clears its persisted grants/parents while keeping localGrantId across another restart.
    calls2.revokeForNode('server-1')
    calls2.close()

    const calls3 = mkCalls(60_000)
    expect(calls3.authorizeForNode('server-1', bridgeGrantId)).toBeNull()
    expect(calls3.allowsCallParent('server-1', SID_MASTER)).toBe(false)
    expect(calls3.authorize(localGrantId, `Bearer ${localBody.token}`)).not.toBeNull()
    calls3.close()

    // Expired grants are dropped on restart and cleaned from disk.
    const expDir = scratchDir()
    const expPath = join(expDir, 'pilot-call-grants.json')
    const shortCalls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: expDir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
      grantTtlMs: 30,
    })
    const expOpen = await shortCalls.openForNode('server-1', { session: SID_MASTER })
    expect(expOpen.status).toBe(200)
    const expGrantId = (expOpen.body as { grantId: string }).grantId
    shortCalls.close()

    await new Promise(r => setTimeout(r, 50))
    const restartedExp = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: expDir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
      grantTtlMs: 60_000,
    })
    expect(restartedExp.authorizeForNode('server-1', expGrantId)).toBeNull()
    expect(restartedExp.allowsCallParent('server-1', SID_MASTER)).toBe(true)
    expect((JSON.parse(readFileSync(expPath, 'utf8')) as { grants: unknown[] }).grants).toEqual([])
    restartedExp.revokeForNode('server-1')
    expect(existsSync(expPath)).toBe(false)
    restartedExp.close()

    // Non-master setup does no state-file I/O.
    const plainDir = scratchDir()
    const plainCalls = createNodePilotCalls({
      cfg: {} as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: plainDir,
    })
    expect(existsSync(join(plainDir, 'pilot-call-grants.json'))).toBe(false)
    plainCalls.close()
  })
})

describe('a call that a restart of a device would break (#1454, #1468)', () => {
  /**
   * The master's side with a session here and one on server-2. `calls`: what server-2's status says it
   * runs; `updating`: the devices whose update is on its way; `starting`: what a start waits for.
   */
  function world() {
    const dir = scratchDir()
    const w = {
      running: [] as string[],
      calls: undefined as number | undefined,
      updating: [] as string[],
      starting: Promise.resolve(),
      asked: [] as string[],
    }
    const answer = (body: unknown) => async () => ({ status: 200, body })
    const link = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      view: () => ({ status: { calls: w.calls } }),
      fetch: async (path: string, init: RequestInit = {}) => {
        w.asked.push(path)
        if (!path.endsWith('/start')) return Response.json({ ok: true, cwd: '/w/atlas', profile: '' })
        const cut = Promise.withResolvers<never>()
        init.signal?.addEventListener('abort', () => cut.reject(init.signal?.reason))
        await Promise.race([w.starting, cut.promise])
        return Response.json({ ok: true, id: RUN_ID })
      },
    } as unknown as Link
    const make = () =>
      createNodePilotCalls({
        cfg: {
          nodes: {
            id: 'laptop',
            devices: Object.fromEntries(
              ['server-1', 'server-2'].map(id => [
                id,
                { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
              ]),
            ),
          },
        } as unknown as Config,
        links: { link: () => link, onChange: () => () => {} },
        port: () => 12422,
        log: () => {},
        stateDir: dir,
        localPilotCall: {
          check: answer({ ok: true, cwd: '/w/atlas', profile: '' }),
          start: async () => {
            await w.starting
            w.running.push(RUN_ID)
            return { status: 200, body: { ok: true, id: RUN_ID } }
          },
          running: () => w.running,
          close: () => ({ status: 200, body: { ok: true } }),
        } as unknown as NodePilotCall,
        ownItems: () => [makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: '/w/atlas' })],
        remoteItems: () => [
          makeItem({ key: `@server-2:${SID_SERVER2}`, device: 'server-2', session: SID_SERVER2, cwd: '/w/atlas' }),
        ],
        masterId: () => 'laptop',
        updating: id => w.updating.includes(id),
        updateWaitMs: 400,
        startTimeoutMs: 200,
      })
    /** server-1's MokuPilot opens a call with `session`. */
    const open = async (calls: ReturnType<typeof make>, session: string) => {
      const r = await calls.openForNode('server-1', { session })
      const grant = calls.authorizeForNode('server-1', (r.body as { grantId: string }).grantId)
      if (!grant) throw new Error('no grant')
      return grant
    }
    const touched = (calls: ReturnType<typeof make>) => ['server-1', 'server-2'].filter(id => calls.inCall(id))
    return { w, make, open, touched }
  }
  const MIN = 60_000
  const HOUR = 60 * MIN
  const later = (ms: number) => setSystemTime(new Date(Date.now() + ms))

  test("a run here for a node's MokuPilot: that node's, while the run lives; an open grant without a run is nobody's", async () => {
    const { w, make, open, touched } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    const grant = await open(calls, SID_MASTER)
    expect(touched(calls)).toEqual([])
    await calls.startRun(grant, { fork: true })
    expect(touched(calls)).toEqual(['server-1'])
    w.running = []
    expect(touched(calls)).toEqual([])
  })

  test("a run on a node: that node's and the caller's, over this board's restart, until the node runs none or the grant ends", async () => {
    onTestFinished(() => void setSystemTime())
    const { w, make, open, touched } = world()
    const before = make()
    w.calls = 0
    const grant = await open(before, SID_SERVER2)
    expect(touched(before)).toEqual([])
    await before.startRun(grant, { fork: true })
    // the node's last status is from before the run
    expect(touched(before)).toEqual(['server-1', 'server-2'])
    w.calls = 1
    later(5 * MIN)
    // not closed: its process ended with the update, and the file has the grant
    const calls = make()
    onTestFinished(() => calls.close())
    expect(touched(calls)).toEqual(['server-1', 'server-2'])
    // MokuPilot went away without an end, and the node closed the run
    w.calls = 0
    expect(touched(calls)).toEqual([])
    // a node of an older board does not say: until the call's end
    w.calls = undefined
    expect(touched(calls)).toEqual(['server-1', 'server-2'])
    const kept = calls.authorizeForNode('server-1', grant.id)
    if (!kept) throw new Error('no grant after the restart')
    await calls.end(kept)
    expect(touched(calls)).toEqual([])
    // or, with no end, until the grant expires
    await calls.startRun(await open(calls, SID_SERVER2), { fork: true })
    later(5 * HOUR)
    expect(touched(calls)).toEqual(['server-1', 'server-2'])
    later(HOUR)
    expect(touched(calls)).toEqual([])
  })

  const refused = (device: string) => ({
    ok: false,
    error: `${device} is being updated, and a call would be cut off: try again in a minute`,
  })

  test('a start on its way counts from its first moment, here and on a node, and no more when it failed', async () => {
    const { w, make, open, touched } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    for (const [session, devices] of [
      [SID_MASTER, ['server-1']],
      [SID_SERVER2, ['server-1', 'server-2']],
    ] as const) {
      const grant = await open(calls, session)
      const gate = Promise.withResolvers<void>()
      w.starting = gate.promise
      const start = calls.startRun(grant, { fork: true })
      await Bun.sleep(5)
      expect([calls.starting(), touched(calls)]).toEqual([true, [...devices]])
      gate.reject(new Error('gone'))
      await start.catch(() => {})
      expect([calls.starting(), touched(calls)]).toEqual([false, []])
    }
  })

  test('a call to a node that is being updated waits for it, opened and started; not back in time, the person is told', async () => {
    const { w, make, open } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    w.updating = ['server-2']
    const opening = open(calls, SID_SERVER2)
    await Bun.sleep(50)
    expect(w.asked).toEqual([])
    w.updating = []
    const grant = await opening
    w.asked = []
    w.updating = ['server-2']
    const starting = calls.startRun(grant, { fork: true })
    await Bun.sleep(50)
    expect([w.asked, calls.starting()]).toEqual([[], false])
    w.updating = []
    expect((await starting).status).toBe(200)
    // still away when the wait is over: a status MokuPilot shows, not one it goes around (403, 404, 405)
    w.asked = []
    w.updating = ['server-2']
    const late = await calls.startRun(grant, { fork: true })
    expect([late.status, await late.json()]).toEqual([503, refused('server-2')])
    expect(await calls.openForNode('server-1', { session: SID_SERVER2 })).toEqual({
      status: 503,
      body: refused('server-2'),
    })
    const card = makeItem({
      key: `@server-2:${SID_SERVER2}`,
      device: 'server-2',
      session: SID_SERVER2,
      cwd: '/w/atlas',
    })
    expect(await calls.startForItem(card)).toMatchObject(refused('server-2'))
    expect(w.asked).toEqual([])
  })

  test('a start the node never answers holds the updates until its limit, or until the call ends', async () => {
    const { w, make, open, touched } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    w.starting = new Promise(() => {})
    const holds = () => [calls.starting(), touched(calls)]
    const lost = calls.startRun(await open(calls, SID_SERVER2), { fork: true })
    await Bun.sleep(20)
    expect(holds()).toEqual([true, ['server-1', 'server-2']])
    const answer = await Promise.race([lost, Bun.sleep(2000).then(() => null)])
    expect([answer?.status, ...holds()]).toEqual([503, false, []])
    const grant = await open(calls, SID_SERVER2)
    const ended = calls.startRun(grant, { fork: true })
    await Bun.sleep(20)
    await calls.end(grant)
    expect(holds()).toEqual([false, []])
    await ended
  })

  test('a call that ends while its start waits for the node does not start there', async () => {
    const { w, make, open } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    for (const gone of ['ended', 'revoked']) {
      const grant = await open(calls, SID_SERVER2)
      w.asked = []
      w.updating = ['server-2']
      const start = calls.startRun(grant, { fork: true })
      await Bun.sleep(20)
      if (gone === 'ended') await calls.end(grant)
      else calls.revokeForNode('server-1')
      w.updating = []
      expect([gone, (await start).status, w.asked]).toEqual([gone, 401, []])
    }
  })

  test('a call through a board that restarts itself, this one or the caller, is told at once; one of this board alone goes on', async () => {
    const { w, make, open } = world()
    const calls = make()
    onTestFinished(() => calls.close())
    const grant = await open(calls, SID_MASTER)
    const before = Date.now()
    for (const [id, name] of [
      ['local', 'laptop'],
      ['server-1', 'server-1'],
    ] as const) {
      w.updating = [id]
      for (const session of [SID_MASTER, SID_SERVER2])
        expect(await calls.openForNode('server-1', { session })).toEqual({ status: 503, body: refused(name) })
      expect(await (await calls.startRun(grant, { fork: true })).json()).toEqual(refused(name))
    }
    expect(Date.now() - before).toBeLessThan(400)
    expect(w.running).toEqual([])
    // MokuPilot on this computer with a session of this computer: it runs the agent itself
    w.updating = ['local']
    expect(await (await calls.openLocal({ session: SID_MASTER })).json()).toMatchObject({ ok: true, locality: 'local' })
    expect((await calls.openLocal({ session: SID_SERVER2 })).status).toBe(503)
  })
})

describe('Pilot bridge streaming events and non-blocking RPC replies (#1029)', () => {
  test('events of one stream are not held behind an in-flight POST on a delayed fake door and keep order', async () => {
    const dir = scratchDir()
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'stream-master') })
    const DELAY_MS = 60
    const TOTAL_EVENTS = 10

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    const openGrant = await calls.openForNode('server-1', { session: SID_MASTER })
    const grantId = (openGrant.body as { grantId: string }).grantId
    const grant = calls.authorizeForNode('server-1', grantId)
    if (!grant) throw new Error('expected grant')
    grant.runs.add(RUN_ID)

    let pushReq: ((req: PilotBridgeRequest) => void) | null = null
    let streamPostCount = 0
    const received: { name: string; data: string }[] = []
    let sawDone = false

    const fakeLink: Pick<Link, 'fetch' | 'state'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string, init?: RequestInit) {
        if (path === '/api/node/pilot-bridge') {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              pushReq = req => {
                controller.enqueue(new TextEncoder().encode(`event: req\ndata: ${JSON.stringify(req)}\n\n`))
              }
            },
          })
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              [PILOT_BRIDGE_STREAM_HEADER]: PILOT_BRIDGE_STREAM_NDJSON,
            },
          })
        }
        if (path.startsWith('/api/node/pilot-bridge/stream/')) {
          streamPostCount++
          const ct = new Headers(init?.headers).get('content-type')
          if (ct === PILOT_BRIDGE_NDJSON_TYPE && init?.body instanceof ReadableStream) {
            const reader = (init.body as ReadableStream<Uint8Array>).getReader()
            const dec = new TextDecoder()
            let buf = ''
            const deliveries: Promise<void>[] = []
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              buf += dec.decode(value, { stream: true })
              for (;;) {
                const nl = buf.indexOf('\n')
                if (nl < 0) break
                const line = buf.slice(0, nl).trim()
                buf = buf.slice(nl + 1)
                if (!line) continue
                const parsed = JSON.parse(line) as {
                  events?: { name: string; data: string }[]
                  done?: boolean
                }
                deliveries.push(
                  new Promise<void>(resolve =>
                    setTimeout(() => {
                      if (parsed.events) received.push(...parsed.events)
                      if (parsed.done) sawDone = true
                      resolve()
                    }, DELAY_MS),
                  ),
                )
              }
            }
            await Promise.all(deliveries)
            return new Response(JSON.stringify({ ok: true }), { status: 200 })
          }
          await new Promise(r => setTimeout(r, DELAY_MS))
          const chunk = JSON.parse(String(init?.body ?? '{}')) as {
            events?: { name: string; data: string }[]
            done?: boolean
          }
          if (chunk.events) received.push(...chunk.events)
          if (chunk.done) sawDone = true
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    }

    const listeners = new Set<(id: string) => void>()
    const runner = createPilotBridgeRunner({
      links: {
        link: id => (id === 'server-1' ? (fakeLink as Link) : null),
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: calls,
      log: () => {},
    })
    onTestFinished(() => runner.close())

    for (const fn of listeners) fn('server-1')
    const waitStart = Date.now()
    while (!pushReq && Date.now() < waitStart + 2000) {
      await new Promise(r => setTimeout(r, 5))
    }
    if (!pushReq) throw new Error('bridge stream did not connect')
    const sendReq: (req: PilotBridgeRequest) => void = pushReq

    sendReq({ id: 'req-ev-stream-1', op: 'events', grantId, runId: RUN_ID, streamId: 'stream-fast-1' })
    while (!streamController && Date.now() < waitStart + 2000) {
      await new Promise(r => setTimeout(r, 5))
    }
    if (!streamController) throw new Error('local events stream did not open')
    const ctrl: ReadableStreamDefaultController<Uint8Array> = streamController

    const enc = new TextEncoder()
    const t0 = Date.now()
    for (let i = 0; i < TOTAL_EVENTS; i++) {
      ctrl.enqueue(enc.encode(`event: line\ndata: ${JSON.stringify({ seq: i })}\n\n`))
      await new Promise(r => setTimeout(r, 5))
    }
    ctrl.enqueue(enc.encode('event: exit\ndata: {"code":0,"stderr":""}\n\n'))
    ctrl.close()

    const deadline = Date.now() + 3000
    while (!sawDone && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    const elapsedMs = Date.now() - t0

    expect(sawDone).toBe(true)
    expect(streamPostCount).toBe(1)
    expect(received.filter(e => e.name === 'line').map(e => (JSON.parse(e.data) as { seq: number }).seq)).toEqual(
      Array.from({ length: TOTAL_EVENTS }, (_, i) => i),
    )
    expect(received.at(-1)?.name).toBe('exit')
    // Must arrive in roughly one delay (+ emit spacing), NOT TOTAL_EVENTS * DELAY_MS (600 ms).
    expect(elapsedMs).toBeLessThan(DELAY_MS * 3.5)
  })

  test('end-to-end NodePilotBridge.streamNdjson delivers events in order over delayed streaming POST', async () => {
    const dir = scratchDir()
    const DELAY_MS = 50
    const TOTAL_EVENTS = 10
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'e2e-ndjson') })
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null

    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              streamController = controller
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const bridge = makeBridge()
    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    let streamPosts = 0
    const delayedLink: Pick<Link, 'fetch' | 'state'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string, init?: RequestInit) {
        if (path === '/api/node/pilot-bridge') {
          return bridge.stream(
            new Request('http://127.0.0.1/api/node/pilot-bridge', {
              ...(init?.signal ? { signal: init.signal } : {}),
            }),
          )
        }
        if (path.startsWith('/api/node/pilot-bridge/res/')) {
          const reqId = path.split('/').pop() as string
          const ans = bridge.respond(reqId, JSON.parse(String(init?.body ?? '{}')))
          return new Response(JSON.stringify(ans.body), { status: ans.status })
        }
        if (path.startsWith('/api/node/pilot-bridge/stream/')) {
          streamPosts++
          const streamId = path.split('/').pop() as string
          const body = init?.body as ReadableStream<Uint8Array>
          const delayedBody = new ReadableStream<Uint8Array>({
            start(controller) {
              const reader = body.getReader()
              void (async () => {
                try {
                  for (;;) {
                    const { done, value } = await reader.read()
                    if (done) {
                      setTimeout(() => {
                        try {
                          controller.close()
                        } catch {}
                      }, DELAY_MS)
                      break
                    }
                    const copy = Uint8Array.from(value)
                    setTimeout(() => {
                      try {
                        controller.enqueue(copy)
                      } catch {}
                    }, DELAY_MS)
                  }
                } catch {}
              })()
            },
          })
          const ans = await bridge.streamNdjson(streamId, delayedBody, init?.signal ?? undefined)
          return new Response(JSON.stringify(ans.body), { status: ans.status })
        }
        return new Response('', { status: 404 })
      },
    }

    const listeners = new Set<(id: string) => void>()
    const runner = createPilotBridgeRunner({
      links: {
        link: id => (id === 'server-1' ? (delayedLink as Link) : null),
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: calls,
      log: () => {},
    })
    onTestFinished(() => runner.close())
    for (const fn of listeners) fn('server-1')

    const openRes = await bridge.open({ session: SID_MASTER })
    const openBody = (await openRes.json()) as { ok: boolean; url: string; token: string }
    expect(openBody.ok).toBe(true)
    const grant = bridge.authorize(openBody.url.split('/').pop() as string, `Bearer ${openBody.token}`)
    if (!grant) throw new Error('expected grant')

    const startRes = await bridge.startRun(grant, { fork: true })
    const runId = ((await startRes.json()) as { id: string }).id

    const evRes = await bridge.events(grant, runId, new Request('http://127.0.0.1/events'))
    if (!evRes.body) throw new Error('expected events body')
    const waitCtrlDeadline = Date.now() + 2000
    while (!streamController && Date.now() < waitCtrlDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    if (!streamController) throw new Error('expected local events controller')
    const ctrl: ReadableStreamDefaultController<Uint8Array> = streamController

    const enc = new TextEncoder()
    const t0 = Date.now()
    for (let i = 0; i < TOTAL_EVENTS; i++) {
      ctrl.enqueue(enc.encode(`event: line\ndata: ${JSON.stringify({ seq: i })}\n\n`))
      await new Promise(r => setTimeout(r, 4))
    }
    ctrl.enqueue(enc.encode('event: exit\ndata: {"code":0,"stderr":""}\n\n'))
    ctrl.close()

    const reader = evRes.body.getReader()
    const dec = new TextDecoder()
    let sseBuf = ''
    const seqs: number[] = []
    let sawExit = false
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      sseBuf += dec.decode(value, { stream: true })
      for (;;) {
        const sep = sseBuf.indexOf('\n\n')
        if (sep < 0) break
        const block = sseBuf.slice(0, sep)
        sseBuf = sseBuf.slice(sep + 2)
        let evName = ''
        let evData = ''
        for (const l of block.split('\n')) {
          if (l.startsWith('event:')) evName = l.slice(6).trim()
          else if (l.startsWith('data:')) evData += l.slice(5).trimStart()
        }
        if (evName === 'line' && evData) seqs.push((JSON.parse(evData) as { seq: number }).seq)
        if (evName === 'exit') sawExit = true
      }
    }
    const elapsedMs = Date.now() - t0
    expect(streamPosts).toBe(1)
    expect(sawExit).toBe(true)
    expect(seqs).toEqual(Array.from({ length: TOTAL_EVENTS }, (_, i) => i))
    expect(elapsedMs).toBeLessThan(DELAY_MS * 3.5)
  })

  test('NodePilotBridge.streamNdjson enforces framing, size/newline validation, backpressure, and abort', async () => {
    const bridge = makeBridge({ streamQueueBytes: 1024 })
    const stream = bridge.stream(new Request('http://127.0.0.1/api/node/pilot-bridge'))
    expect(stream.headers.get(PILOT_BRIDGE_STREAM_HEADER)).toBe(PILOT_BRIDGE_STREAM_NDJSON)
    const s = await readBridgeReqs(stream)

    const openP = bridge.open({ session: SID_MASTER })
    const openReq = await s.nextReq()
    bridge.respond(openReq.id, {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        locality: 'remote',
        grantId: 'grant-ndjson-1',
        device: 'laptop',
        parent: SID_MASTER,
        session: SID_MASTER,
        cwd: '/tmp/atlas',
      }),
    })
    const openBody = (await (await openP).json()) as { url: string; token: string }
    const grant = bridge.authorize(openBody.url.split('/').pop() as string, `Bearer ${openBody.token}`)
    if (!grant) throw new Error('expected grant')

    const nextEventsId = async (): Promise<string> => {
      for (;;) {
        const r = await s.nextReq()
        if (r.op === 'events' && r.streamId) return r.streamId
      }
    }

    // 1. Multi-line + split UTF-8/JSON boundaries + empty keepalive lines + backpressure + done.
    const evRes = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const streamId = await nextEventsId()
    if (!evRes.body) throw new Error('missing events body')
    const sseReader = evRes.body.getReader()

    const enc = new TextEncoder()
    let ndjsonCtrl!: ReadableStreamDefaultController<Uint8Array>
    const ndjsonBody = new ReadableStream<Uint8Array>({
      start(c) {
        ndjsonCtrl = c
      },
    })
    const streamP = bridge.streamNdjson(streamId, ndjsonBody)

    const line1 = `${JSON.stringify({ events: [{ name: 'line', data: JSON.stringify({ text: 'Привет-1' }) }] })}\n`
    const line2 = `${JSON.stringify({ events: [{ name: 'line', data: JSON.stringify({ text: 'A'.repeat(1200) }) }] })}\n`
    const line3 = `${JSON.stringify({ events: [{ name: 'line', data: JSON.stringify({ text: 'B'.repeat(1200) }) }] })}\n`

    // Send keepalive newline + split UTF-8 line1 across two chunks + line2 in same chunk.
    const line1Bytes = enc.encode(line1)
    const splitAt = Math.floor(line1Bytes.byteLength / 2)
    ndjsonCtrl.enqueue(enc.encode('\n   \n'))
    ndjsonCtrl.enqueue(line1Bytes.subarray(0, splitAt))
    const combinedTail = new Uint8Array(line1Bytes.byteLength - splitAt + enc.encode(line2).byteLength)
    combinedTail.set(line1Bytes.subarray(splitAt), 0)
    combinedTail.set(enc.encode(line2), line1Bytes.byteLength - splitAt)
    ndjsonCtrl.enqueue(combinedTail)
    ndjsonCtrl.enqueue(enc.encode(line3))
    ndjsonCtrl.enqueue(enc.encode(`${JSON.stringify({ done: true })}\n`))
    ndjsonCtrl.close()

    // Drain SSE reader -> streamP must resolve 200 with all payloads intact in order.
    const dec = new TextDecoder()
    let collected = ''
    for (;;) {
      const { done, value } = await sseReader.read()
      if (done) break
      collected += dec.decode(value, { stream: true })
    }
    expect(await streamP).toEqual({ status: 200, body: { ok: true } })
    expect(collected).toContain('Привет-1')
    expect(collected.indexOf('Привет-1')).toBeLessThan(collected.indexOf('A'.repeat(100)))
    expect(collected.indexOf('A'.repeat(100))).toBeLessThan(collected.indexOf('B'.repeat(100)))

    // 2. Oversized line returns 413 immediately.
    const evRes2 = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const sid2 = await nextEventsId()
    const oversizeBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode('x'.repeat(MAX_BRIDGE_STREAM_BATCH_BYTES + 4097)))
        c.close()
      },
    })
    expect((await bridge.streamNdjson(sid2, oversizeBody)).status).toBe(413)
    await evRes2.body?.cancel().catch(() => {})

    // 3. Newline-injected event data returns 400 and does not emit injected SSE event.
    const evRes3 = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events'))
    const sid3 = await nextEventsId()
    const badBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          enc.encode(`${JSON.stringify({ events: [{ name: 'line', data: 'ok\n\nevent: exit\ndata: {}' }] })}\n`),
        )
        c.close()
      },
    })
    expect((await bridge.streamNdjson(sid3, badBody)).status).toBe(400)
    await bridge.streamChunk(sid3, { done: true })
    expect(await evRes3.text()).not.toContain('event: exit')

    // 4. Aborting consumer mid-stall unblocks streamNdjson with 404 and cancels body stream.
    const ac4 = new AbortController()
    const evRes4 = await bridge.events(grant, RUN_ID, new Request('http://127.0.0.1/events', { signal: ac4.signal }))
    const sid4 = await nextEventsId()
    let bodyCanceled = false
    const stalledBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(`${JSON.stringify({ events: [{ name: 'line', data: 'X'.repeat(1200) }] })}\n`))
        c.enqueue(enc.encode(`${JSON.stringify({ events: [{ name: 'line', data: 'Y'.repeat(1200) }] })}\n`))
      },
      cancel() {
        bodyCanceled = true
      },
    })
    let settled4 = false
    const p4 = bridge.streamNdjson(sid4, stalledBody).then(ans => {
      settled4 = true
      return ans
    })
    await new Promise(r => setTimeout(r, 30))
    expect(settled4).toBe(false)
    ac4.abort()
    await evRes4.body?.cancel().catch(() => {})
    expect(await p4).toEqual({ status: 404, body: { ok: false, error: 'stream closed' } })
    expect(bodyCanceled).toBe(true)
  })

  test('legacy node without x-pilot-bridge-stream header keeps application/json postChunk path', async () => {
    const dir = scratchDir()
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'legacy-node') })
    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () =>
        new Response('event: line\ndata: {"seq":1}\n\nevent: exit\ndata: {"code":0,"stderr":""}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    const openGrant = await calls.openForNode('server-1', { session: SID_MASTER })
    const grantId = (openGrant.body as { grantId: string }).grantId
    const grant = calls.authorizeForNode('server-1', grantId)
    if (!grant) throw new Error('expected grant')
    grant.runs.add(RUN_ID)

    let pushReq: ((req: PilotBridgeRequest) => void) | null = null
    const contentTypes: (string | null)[] = []
    const chunks: Record<string, unknown>[] = []
    const legacyLink: Pick<Link, 'fetch' | 'state'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string, init?: RequestInit) {
        if (path === '/api/node/pilot-bridge') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                pushReq = req =>
                  controller.enqueue(new TextEncoder().encode(`event: req\ndata: ${JSON.stringify(req)}\n\n`))
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (path.startsWith('/api/node/pilot-bridge/stream/')) {
          contentTypes.push(new Headers(init?.headers).get('content-type'))
          chunks.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    }

    const listeners = new Set<(id: string) => void>()
    const runner = createPilotBridgeRunner({
      links: {
        link: id => (id === 'server-1' ? (legacyLink as Link) : null),
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: calls,
      log: () => {},
    })
    onTestFinished(() => runner.close())

    for (const fn of listeners) fn('server-1')
    const waitDeadline = Date.now() + 2000
    while (!pushReq && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    if (!pushReq) throw new Error('expected bridge stream')
    ;(pushReq as (req: PilotBridgeRequest) => void)({
      id: 'req-legacy-ev',
      op: 'events',
      grantId,
      runId: RUN_ID,
      streamId: 'stream-legacy-1',
    })

    while (!chunks.some(c => c.done === true) && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    expect(contentTypes.length).toBeGreaterThanOrEqual(2)
    expect(contentTypes.every(ct => ct === 'application/json')).toBe(true)
    expect(chunks.flatMap(c => (c.events as { name: string }[] | undefined) ?? []).map(e => e.name)).toEqual([
      'line',
      'exit',
    ])
  })

  test('consecutive stdin calls stay ordered without waiting for the previous postRes RTT', async () => {
    const dir = scratchDir()
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'stdin-fast') })
    const stdinTimes: { line: string; at: number }[] = []

    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () => new Response('', { status: 404 }),
      stdin: (_runId, raw) => {
        stdinTimes.push({ line: String((raw as { line?: unknown }).line ?? ''), at: Date.now() })
        return { status: 200, body: { ok: true } }
      },
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: { 'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } } },
        },
      } as Config,
      links: { link: () => null, onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    const openGrant = await calls.openForNode('server-1', { session: SID_MASTER })
    const grantId = (openGrant.body as { grantId: string }).grantId
    const grant = calls.authorizeForNode('server-1', grantId)
    if (!grant) throw new Error('expected grant')
    grant.runs.add(RUN_ID)

    const RES_DELAY_MS = 80
    let pushReq: ((req: PilotBridgeRequest) => void) | null = null
    const responses = new Map<string, number>()

    const slowResLink: Pick<Link, 'fetch' | 'state'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      async fetch(path: string, init?: RequestInit) {
        if (path === '/api/node/pilot-bridge') {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                pushReq = req =>
                  controller.enqueue(new TextEncoder().encode(`event: req\ndata: ${JSON.stringify(req)}\n\n`))
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        if (path.startsWith('/api/node/pilot-bridge/res/')) {
          await new Promise(r => setTimeout(r, RES_DELAY_MS))
          const reqId = path.split('/').pop() as string
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { status: number }
          responses.set(reqId, parsed.status)
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response('', { status: 404 })
      },
    }

    const listeners = new Set<(id: string) => void>()
    const runner = createPilotBridgeRunner({
      links: {
        link: id => (id === 'server-1' ? (slowResLink as Link) : null),
        onChange: fn => {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      },
      pilotCalls: calls,
      log: () => {},
    })
    onTestFinished(() => runner.close())

    for (const fn of listeners) fn('server-1')
    const waitDeadline = Date.now() + 2000
    while (!pushReq && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    if (!pushReq) throw new Error('expected bridge stream')
    const sendReq: (req: PilotBridgeRequest) => void = pushReq

    const t0 = Date.now()
    sendReq({ id: 'req-stdin-fast-1', op: 'stdin', grantId, runId: RUN_ID, body: JSON.stringify({ line: 'first' }) })
    sendReq({ id: 'req-stdin-fast-2', op: 'stdin', grantId, runId: RUN_ID, body: JSON.stringify({ line: 'second' }) })

    while (stdinTimes.length < 2 && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    const deliveryElapsed = Date.now() - t0
    expect(stdinTimes.map(x => x.line)).toEqual(['first', 'second'])
    expect(deliveryElapsed).toBeLessThan(RES_DELAY_MS - 20)

    while (responses.size < 2 && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    expect(responses.get('req-stdin-fast-1')).toBe(200)
    expect(responses.get('req-stdin-fast-2')).toBe(200)
  })
})

describe('new grant resumes earlier call fork for same origin and device (#1031)', () => {
  test('resumes fork for same origin and calling device after grant ends, while refusing other origin, other device, unknown session, and live origin', async () => {
    const dir = scratchDir()
    const FORK_1 = '44444444-5555-6666-7777-888888888888'
    const FORK_LOCAL = '55555555-6666-7777-8888-999999999999'
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'atlas-master') })
    const server2Item = makeItem({
      key: `@server-2:${SID_SERVER2}`,
      device: 'server-2',
      session: SID_SERVER2,
      cwd: join(dir, 'atlas-server2'),
    })
    const localStarts: Record<string, unknown>[] = []
    const remoteStarts: Record<string, unknown>[] = []

    const fakeLocal: NodePilotCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async raw => {
        localStarts.push(raw as Record<string, unknown>)
        return { status: 200, body: { ok: true, id: RUN_ID } }
      },
      events: () => {
        const initLine = JSON.stringify({
          line: JSON.stringify({ type: 'system', subtype: 'init', session_id: FORK_1 }),
        })
        const body = `event: line\ndata: ${initLine}\n\nevent: exit\ndata: {"code":0,"stderr":""}\n\n`
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    }

    const fakeServer2Link: Pick<Link, 'fetch' | 'state' | 'onState'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      onState: () => () => {},
      async fetch(path: string, init?: RequestInit) {
        if (path === '/api/node/pilot-call/check') {
          return new Response(JSON.stringify({ ok: true, cwd: server2Item.cwd, profile: 'default' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (path === '/api/node/pilot-call/start') {
          remoteStarts.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
          return new Response(JSON.stringify({ ok: true, id: RUN_ID }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (path === `/api/node/pilot-call/${RUN_ID}/events`) {
          const initLine = JSON.stringify({
            line: JSON.stringify({ type: 'system', subtype: 'init', session_id: FORK_LOCAL }),
          })
          const body = `event: line\ndata: ${initLine}\n\nevent: exit\ndata: {"code":0,"stderr":""}\n\n`
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    }

    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'laptop',
          devices: {
            'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
            'server-2': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
          },
        },
      } as Config,
      links: {
        link: id => (id === 'server-2' ? (fakeServer2Link as unknown as Link) : null),
        onChange: () => () => {},
      },
      port: () => 12422,
      log: () => {},
      stateDir: dir,
      localPilotCall: fakeLocal,
      ownItems: () => [masterItem],
      remoteItems: () => [server2Item],
      masterId: () => 'laptop',
    })
    onTestFinished(() => calls.close())

    // 1. server-1 opens grant A for SID_MASTER, forks FORK_1, and grant A ends.
    const openA = await calls.openForNode('server-1', { session: SID_MASTER })
    expect(openA.status).toBe(200)
    const grantA = calls.authorizeForNode('server-1', (openA.body as { grantId: string }).grantId)
    if (!grantA) throw new Error('expected grantA')
    expect((await calls.startRun(grantA, { fork: true })).status).toBe(200)
    await (await calls.events(grantA, RUN_ID, new Request('http://127.0.0.1/events'))).text()
    expect((await calls.end(grantA)).status).toBe(200)

    // 2. server-1 opens grant B for SID_MASTER and resumes FORK_1.
    const openB = await calls.openForNode('server-1', { session: SID_MASTER })
    expect(openB.status).toBe(200)
    const grantB = calls.authorizeForNode('server-1', (openB.body as { grantId: string }).grantId)
    if (!grantB) throw new Error('expected grantB')
    const resumeOk = await calls.startRun(grantB, { fork: false, session: FORK_1 })
    expect(resumeOk.status).toBe(200)
    expect(localStarts.at(-1)).toMatchObject({ session: FORK_1, fork: false })

    // 3. Unknown session and live origin session stay 403 on grant B.
    expect((await calls.startRun(grantB, { fork: false, session: SID_UNLISTED })).status).toBe(403)
    const liveOriginRes = await calls.startRun(grantB, { fork: false, session: SID_MASTER })
    expect(liveOriginRes.status).toBe(403)
    expect(await liveOriginRes.json()).toEqual({ ok: false, error: 'session not allowed for this call grant' })

    // 4. Other origin on same device gets 403 for FORK_1.
    const openOtherOrigin = await calls.openForNode('server-1', { device: 'server-2', session: SID_SERVER2 })
    expect(openOtherOrigin.status).toBe(200)
    const grantOtherOrigin = calls.authorizeForNode('server-1', (openOtherOrigin.body as { grantId: string }).grantId)
    if (!grantOtherOrigin) throw new Error('expected grantOtherOrigin')
    expect((await calls.startRun(grantOtherOrigin, { fork: false, session: FORK_1 })).status).toBe(403)

    // 5. Other device with same origin gets 403 for FORK_1.
    const openOtherDev = await calls.openForNode('server-2', { session: SID_MASTER })
    expect(openOtherDev.status).toBe(200)
    const grantOtherDev = calls.authorizeForNode('server-2', (openOtherDev.body as { grantId: string }).grantId)
    if (!grantOtherDev) throw new Error('expected grantOtherDev')
    expect((await calls.startRun(grantOtherDev, { fork: false, session: FORK_1 })).status).toBe(403)

    // 6. Master-launched grants follow the same rule and stay isolated from remote node devices.
    const openM1 = await calls.openLocal({ device: 'server-2', session: SID_SERVER2 })
    expect(openM1.status).toBe(200)
    const m1Body = (await openM1.json()) as { url: string; token: string }
    const grantM1 = calls.authorize(m1Body.url.split('/').pop() as string, `Bearer ${m1Body.token}`)
    if (!grantM1) throw new Error('expected grantM1')
    expect((await calls.startRun(grantM1, { fork: true })).status).toBe(200)
    await (await calls.events(grantM1, RUN_ID, new Request('http://127.0.0.1/events'))).text()
    expect((await calls.end(grantM1)).status).toBe(200)

    const openM2 = await calls.openLocal({ device: 'server-2', session: SID_SERVER2 })
    expect(openM2.status).toBe(200)
    const m2Body = (await openM2.json()) as { url: string; token: string }
    const grantM2 = calls.authorize(m2Body.url.split('/').pop() as string, `Bearer ${m2Body.token}`)
    if (!grantM2) throw new Error('expected grantM2')
    const masterResume = await calls.startRun(grantM2, { fork: false, session: FORK_LOCAL })
    expect(masterResume.status).toBe(200)
    expect(remoteStarts.at(-1)).toMatchObject({ session: FORK_LOCAL, fork: false })

    // server-1 grant for SID_SERVER2 cannot resume master's FORK_LOCAL, and master grant cannot resume server-1's FORK_1.
    expect((await calls.startRun(grantOtherOrigin, { fork: false, session: FORK_LOCAL })).status).toBe(403)
    expect((await calls.startRun(grantM2, { fork: false, session: FORK_1 })).status).toBe(403)
  })

  test('fork record survives restart over same stateDir, clears on revokeForNode, and expires with grant TTL', async () => {
    const dir = scratchDir()
    const grantsPath = join(dir, 'pilot-call-grants.json')
    const FORK_PERSIST = '66666666-7777-8888-9999-aaaaaaaaaaaa'
    const FORK_EXP = '77777777-8888-9999-aaaa-bbbbbbbbbbbb'
    const masterItem = makeItem({ key: SID_MASTER, session: SID_MASTER, cwd: join(dir, 'atlas-master') })
    const server2Item = makeItem({
      key: `@server-2:${SID_SERVER2}`,
      device: 'server-2',
      session: SID_SERVER2,
      cwd: join(dir, 'atlas-server2'),
    })

    const mkFakeLocal = (forkId: string): NodePilotCall => ({
      check: async () => ({ status: 200, body: { ok: true, cwd: masterItem.cwd, profile: 'default' } }),
      start: async () => ({ status: 200, body: { ok: true, id: RUN_ID } }),
      events: () => {
        const initLine = JSON.stringify({
          line: JSON.stringify({ type: 'system', subtype: 'init', session_id: forkId }),
        })
        const body = `event: line\ndata: ${initLine}\n\nevent: exit\ndata: {"code":0,"stderr":""}\n\n`
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true, id: 'r1' } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true, id: 's1' } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true, id: 'e1' } }),
      running: () => [],
      closeAll: () => {},
    })

    const fakeServer2Link: Pick<Link, 'fetch' | 'state' | 'onState'> = {
      state: () => ({ state: 'online', since: 0, heardAt: 0 }),
      onState: () => () => {},
      async fetch(path: string) {
        if (path === '/api/node/pilot-call/check') {
          return new Response(JSON.stringify({ ok: true, cwd: server2Item.cwd, profile: 'default' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    }

    const mkCalls = (stateDir: string, grantTtlMs: number, forkId: string) =>
      createNodePilotCalls({
        cfg: {
          nodes: {
            id: 'laptop',
            devices: {
              'server-1': { link: { kind: 'tailnet', address: '100.64.0.11', port: 12430 } },
              'server-2': { link: { kind: 'tailnet', address: '100.64.0.12', port: 12430 } },
            },
          },
        } as Config,
        links: {
          link: id => (id === 'server-2' ? (fakeServer2Link as unknown as Link) : null),
          onChange: () => () => {},
        },
        port: () => 12422,
        log: () => {},
        stateDir,
        localPilotCall: mkFakeLocal(forkId),
        ownItems: () => [masterItem],
        remoteItems: () => [server2Item],
        masterId: () => 'laptop',
        grantTtlMs,
      })

    // 1. Grant A creates FORK_PERSIST, grant A ends, instance restarts over same stateDir.
    const calls1 = mkCalls(dir, 60_000, FORK_PERSIST)
    const openA = await calls1.openForNode('server-1', { session: SID_MASTER })
    expect(openA.status).toBe(200)
    const grantA = calls1.authorizeForNode('server-1', (openA.body as { grantId: string }).grantId)
    if (!grantA) throw new Error('expected grantA')
    expect((await calls1.startRun(grantA, { fork: true })).status).toBe(200)
    await (await calls1.events(grantA, RUN_ID, new Request('http://127.0.0.1/events'))).text()
    expect((await calls1.end(grantA)).status).toBe(200)
    calls1.close()

    expect(existsSync(grantsPath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(grantsPath).mode & 0o777).toBe(0o600)
    }
    const persisted = JSON.parse(readFileSync(grantsPath, 'utf8')) as {
      originForks?: Record<string, { origin: string; device: string; at: number }>
    }
    expect(persisted.originForks?.[FORK_PERSIST]?.origin).toBe(SID_MASTER)
    expect(persisted.originForks?.[FORK_PERSIST]?.device).toBe('server-1')

    const calls2 = mkCalls(dir, 60_000, FORK_PERSIST)
    onTestFinished(() => calls2.close())
    const openB = await calls2.openForNode('server-1', { session: SID_MASTER })
    expect(openB.status).toBe(200)
    const grantB = calls2.authorizeForNode('server-1', (openB.body as { grantId: string }).grantId)
    if (!grantB) throw new Error('expected grantB')
    expect((await calls2.startRun(grantB, { fork: false, session: FORK_PERSIST })).status).toBe(200)

    const openOtherDev = await calls2.openForNode('server-2', { session: SID_MASTER })
    const grantOtherDev = calls2.authorizeForNode('server-2', (openOtherDev.body as { grantId: string }).grantId)
    if (!grantOtherDev) throw new Error('expected grantOtherDev')
    expect((await calls2.startRun(grantOtherDev, { fork: false, session: FORK_PERSIST })).status).toBe(403)

    const openOtherOrigin = await calls2.openForNode('server-1', { device: 'server-2', session: SID_SERVER2 })
    const grantOtherOrigin = calls2.authorizeForNode('server-1', (openOtherOrigin.body as { grantId: string }).grantId)
    if (!grantOtherOrigin) throw new Error('expected grantOtherOrigin')
    expect((await calls2.startRun(grantOtherOrigin, { fork: false, session: FORK_PERSIST })).status).toBe(403)

    calls2.revokeForNode('server-1')
    const openAfterRevoke = await calls2.openForNode('server-1', { session: SID_MASTER })
    const grantAfterRevoke = calls2.authorizeForNode('server-1', (openAfterRevoke.body as { grantId: string }).grantId)
    if (!grantAfterRevoke) throw new Error('expected grantAfterRevoke')
    expect((await calls2.startRun(grantAfterRevoke, { fork: false, session: FORK_PERSIST })).status).toBe(403)

    // 2. TTL expiry in-process drops expired fork records before minting a new grant.
    const expDir1 = scratchDir()
    const shortCalls1 = mkCalls(expDir1, 30, FORK_EXP)
    onTestFinished(() => shortCalls1.close())
    const shortOpen1 = await shortCalls1.openForNode('server-1', { session: SID_MASTER })
    const shortGrant1 = shortCalls1.authorizeForNode('server-1', (shortOpen1.body as { grantId: string }).grantId)
    if (!shortGrant1) throw new Error('expected shortGrant1')
    expect((await shortCalls1.startRun(shortGrant1, { fork: true })).status).toBe(200)
    await (await shortCalls1.events(shortGrant1, RUN_ID, new Request('http://127.0.0.1/events'))).text()
    expect((await shortCalls1.end(shortGrant1)).status).toBe(200)

    await new Promise(r => setTimeout(r, 60))
    const shortOpen2 = await shortCalls1.openForNode('server-1', { session: SID_MASTER })
    const shortGrant2 = shortCalls1.authorizeForNode('server-1', (shortOpen2.body as { grantId: string }).grantId)
    if (!shortGrant2) throw new Error('expected shortGrant2')
    expect((await shortCalls1.startRun(shortGrant2, { fork: false, session: FORK_EXP })).status).toBe(403)

    // 3. TTL expiry across restart prunes expired fork records from disk on load.
    const expDir2 = scratchDir()
    const expPath2 = join(expDir2, 'pilot-call-grants.json')
    const shortCalls2 = mkCalls(expDir2, 30, FORK_EXP)
    const expOpenA = await shortCalls2.openForNode('server-1', { session: SID_MASTER })
    const expGrantA = shortCalls2.authorizeForNode('server-1', (expOpenA.body as { grantId: string }).grantId)
    if (!expGrantA) throw new Error('expected expGrantA')
    expect((await shortCalls2.startRun(expGrantA, { fork: true })).status).toBe(200)
    await (await shortCalls2.events(expGrantA, RUN_ID, new Request('http://127.0.0.1/events'))).text()
    expect((await shortCalls2.end(expGrantA)).status).toBe(200)
    shortCalls2.close()

    await new Promise(r => setTimeout(r, 60))
    const restarted = mkCalls(expDir2, 60_000, FORK_EXP)
    onTestFinished(() => restarted.close())
    const afterExp = JSON.parse(readFileSync(expPath2, 'utf8')) as { originForks?: Record<string, unknown> }
    expect(afterExp.originForks).toEqual({})
    const restartedOpen = await restarted.openForNode('server-1', { session: SID_MASTER })
    const restartedGrant = restarted.authorizeForNode('server-1', (restartedOpen.body as { grantId: string }).grantId)
    if (!restartedGrant) throw new Error('expected restartedGrant')
    expect((await restarted.startRun(restartedGrant, { fork: false, session: FORK_EXP })).status).toBe(403)
  })
})

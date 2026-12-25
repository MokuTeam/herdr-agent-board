import { afterEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HerdrError, snapshot } from '../../src/adapters/herdr.ts'
import {
  createHerdrSocket,
  createSnapshots,
  formatSocketEndpoint,
  type HerdrSocketEvent,
  HerdrSocketTransportError,
  type HerdrSubState,
  locateHerdrSocket,
} from '../../src/adapters/herdr-socket.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})
const after = (fn: () => void | Promise<void>) => cleanups.push(fn)

const until = async (fn: () => boolean, tries = 100, ms = 10) => {
  for (let i = 0; i < tries && !fn(); i++) await new Promise(r => setTimeout(r, ms))
  assert.ok(fn())
}

test('formatSocketEndpoint formats Windows named pipes and keeps POSIX paths', () => {
  assert.equal(formatSocketEndpoint('herdr-default', 'win32'), '\\\\.\\pipe\\herdr-default')
  assert.equal(formatSocketEndpoint('\\\\.\\pipe\\herdr-custom', 'win32'), '\\\\.\\pipe\\herdr-custom')
  assert.equal(formatSocketEndpoint('/tmp/herdr.sock', 'linux'), '/tmp/herdr.sock')
  assert.equal(formatSocketEndpoint('/Users/u/.config/herdr/herdr.sock', 'darwin'), '/Users/u/.config/herdr/herdr.sock')
})

test('locateHerdrSocket checks FAKE_HERDR_STATE, HERDR_SOCKET_PATH, XDG path, and status --json', async () => {
  assert.equal(
    await locateHerdrSocket({ env: { FAKE_HERDR_STATE: '/tmp/fake.json', HERDR_SOCKET_PATH: '/x.sock' } }),
    null,
  )
  assert.equal(
    await locateHerdrSocket({ env: { HERDR_SOCKET_PATH: '/run/herdr.sock' }, platform: 'linux' }),
    '/run/herdr.sock',
  )
  assert.equal(
    await locateHerdrSocket({ env: { HERDR_SOCKET_PATH: 'herdr-pipe' }, platform: 'win32' }),
    '\\\\.\\pipe\\herdr-pipe',
  )
  assert.equal(
    await locateHerdrSocket({
      env: { XDG_CONFIG_HOME: '/cfg', HERDR_SESSION: 'work' },
      platform: 'linux',
      exists: p => p === '/cfg/herdr/sessions/work/herdr.sock',
    }),
    '/cfg/herdr/sessions/work/herdr.sock',
  )
  assert.equal(
    await locateHerdrSocket({
      env: {},
      platform: 'win32',
      statusJson: async () => JSON.stringify({ server: { socket: 'herdr-win-pipe' } }),
    }),
    '\\\\.\\pipe\\herdr-win-pipe',
  )
  assert.equal(
    await locateHerdrSocket({
      env: {},
      platform: 'linux',
      exists: () => false,
      statusJson: async () => null,
    }),
    null,
  )
})

function tempSocketPath() {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-sock-'))
  after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'test.sock')
}

test('createHerdrSocket reuses persistent RPC connections, reconnects on single-shot close, and maps errors', async () => {
  const addr = tempSocketPath()
  let connections = 0
  let closeAfterOne = false
  const conns = new Set<Socket>()
  const srv = createServer(c => {
    connections++
    conns.add(c)
    c.on('close', () => conns.delete(c))
    c.on('error', () => {})
    let buf = ''
    c.on('data', d => {
      buf += d.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: string; method: string; params: Record<string, unknown> }
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (req.method === 'pane.get' && req.params.pane_id === 'gone') {
          c.write(`${JSON.stringify({ id: req.id, error: { code: 'pane_not_found', message: 'pane gone' } })}\n`)
        } else {
          c.write(`${JSON.stringify({ id: req.id, result: { type: 'ok', method: req.method, conn: connections } })}\n`)
        }
        if (closeAfterOne) c.end()
      }
    })
  })
  await new Promise<void>(r => srv.listen(addr, r))
  after(
    () =>
      new Promise<void>(r => {
        for (const c of [...conns]) c.destroy()
        srv.close(() => r())
      }),
  )

  const sock = createHerdrSocket({ endpoint: addr })
  after(() => sock.close())

  // Persistent mode reuses the same connection across calls once open beyond a turn.
  const r1 = (await sock.call('ping', {})) as { conn: number }
  await new Promise(r => setTimeout(r, 5))
  const r2 = (await sock.call('pane.read', { pane_id: 'w1:p1' })) as { conn: number }
  assert.equal(r1.conn, 1)
  assert.equal(r2.conn, 1)

  // Protocol error maps to HerdrError with exact code.
  await assert.rejects(
    () => sock.call('pane.get', { pane_id: 'gone' }),
    err => err instanceof HerdrError && err.code === 'pane_not_found',
  )

  // Single-shot mode (server closes after each response, as herdr 0.9.5 does) transparently opens fresh connections.
  closeAfterOne = true
  const r3 = (await sock.call('ping', {})) as { conn: number }
  await new Promise(r => setTimeout(r, 5))
  const r4 = (await sock.call('pane.send_input', { pane_id: 'w1:p1', text: 'a' })) as { conn: number }
  assert.ok(r4.conn > r3.conn)
})

test('createHerdrSocket never retries a request after its bytes were sent', async () => {
  const addr = tempSocketPath()
  let received = 0
  const conns = new Set<Socket>()
  const srv = createServer(c => {
    conns.add(c)
    c.on('close', () => conns.delete(c))
    c.on('error', () => {})
    let buf = ''
    c.on('data', d => {
      buf += d.toString('utf8')
      if (buf.includes('\n')) {
        received++
        // Drop immediately without replying after receiving the written request.
        c.destroy()
      }
    })
  })
  await new Promise<void>(r => srv.listen(addr, r))
  after(
    () =>
      new Promise<void>(r => {
        for (const c of [...conns]) c.destroy()
        srv.close(() => r())
      }),
  )

  const sock = createHerdrSocket({ endpoint: addr })
  after(() => sock.close())

  await assert.rejects(
    () => sock.call('pane.send_input', { pane_id: 'w1:p1', text: 'once' }),
    err => err instanceof HerdrSocketTransportError && err.sent === true,
  )
  assert.equal(received, 1)
})

test('createHerdrSocket subscribes to pane_output_changed, reconnects on drop, and downgrades on invalid_request', async () => {
  const addr = tempSocketPath()
  let rejectOutputSub = false
  const subClients = new Set<Socket>()
  const allConns = new Set<Socket>()
  const seenSubs: string[][] = []
  const srv = createServer(c => {
    allConns.add(c)
    c.on('close', () => allConns.delete(c))
    c.on('error', () => {})
    let buf = ''
    c.on('data', d => {
      buf += d.toString('utf8')
      let nl = buf.indexOf('\n')
      while (nl >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as {
          id: string
          method: string
          params: { subscriptions?: { type: string }[] }
        }
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (req.method === 'events.subscribe') {
          const types = (req.params.subscriptions ?? []).map(s => s.type)
          seenSubs.push(types)
          if (rejectOutputSub && types.includes('pane.output_changed')) {
            c.write(
              `${JSON.stringify({ id: req.id, error: { code: 'invalid_request', message: 'unknown variant pane.output_changed' } })}\n`,
            )
            c.end()
            continue
          }
          subClients.add(c)
          c.on('close', () => subClients.delete(c))
          c.write(`${JSON.stringify({ id: req.id, result: { type: 'subscription_started' } })}\n`)
        }
      }
    })
  })
  await new Promise<void>(r => srv.listen(addr, r))
  after(
    () =>
      new Promise<void>(r => {
        for (const sc of [...allConns]) sc.destroy()
        srv.close(() => r())
      }),
  )

  const sock = createHerdrSocket({ endpoint: addr, reconnectBaseMs: 20, reconnectMaxMs: 50 })
  after(() => sock.close())

  const events: HerdrSocketEvent[] = []
  const states: HerdrSubState[] = []
  const unsub = sock.subscribe(
    ev => events.push(ev),
    st => states.push(st),
  )
  await until(() => states.at(-1)?.connected === true)
  assert.deepEqual(states.at(-1), { connected: true, outputEvents: true })

  for (const sc of subClients) {
    sc.write(
      `${JSON.stringify({
        event: 'pane_output_changed',
        data: { type: 'pane_output_changed', pane_id: 'w1:p1', workspace_id: 'w1', revision: 7 },
      })}\n`,
    )
  }
  await until(() => events.length === 1)
  assert.deepEqual(events[0], { event: 'pane_output_changed', paneId: 'w1:p1', revision: 7 })

  // Drop connection and verify reconnect + event delivery resumes.
  for (const sc of [...subClients]) sc.destroy()
  await until(() => states.some(s => !s.connected) && states.at(-1)?.connected === true)
  for (const sc of subClients) {
    sc.write(
      `${JSON.stringify({ event: 'pane_closed', data: { type: 'pane_closed', pane_id: 'w1:p1', workspace_id: 'w1' } })}\n`,
    )
  }
  await until(() => events.length === 2)
  assert.deepEqual(events[1], { event: 'pane_closed', paneId: 'w1:p1' })
  unsub()

  // New socket where server rejects pane.output_changed -> downgrades gracefully to lifecycle events.
  rejectOutputSub = true
  const sock2 = createHerdrSocket({ endpoint: addr, reconnectBaseMs: 20, reconnectMaxMs: 50 })
  after(() => sock2.close())
  const states2: HerdrSubState[] = []
  const events2: HerdrSocketEvent[] = []
  const unsub2 = sock2.subscribe(
    ev => events2.push(ev),
    st => states2.push(st),
  )
  await until(() => states2.at(-1)?.connected === true)
  assert.deepEqual(states2.at(-1), { connected: true, outputEvents: false })
  assert.deepEqual(seenSubs.slice(-2), [
    ['pane.output_changed', 'pane.closed', 'pane.exited'],
    ['pane.closed', 'pane.exited'],
  ])
  unsub2()
})

test('the refresh has its snapshot from the socket, and from the CLI at once wherever the socket has none (#1463)', async () => {
  const box = await sandbox()
  enterSandbox(box)
  const pane = {
    pane_id: 'w1:p1',
    tab_id: 'w1:t1',
    workspace_id: 'w1',
    agent: 'claude',
    agent_status: 'working',
    cwd: '/home/anna w/Тест 50%',
    terminal_id: 'term_1',
  }
  const tabs = [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'x' }]
  box.state({ 'api snapshot': { result: { snapshot: { panes: [pane], tabs, workspaces: [] } } } })
  const printed = await snapshot()
  assert.equal(printed.panes[0]?.cwd, pane.cwd)
  const spawned = () => box.calls().filter(c => c[0] === 'api').length
  let at = 0
  let asked = 0
  let answer: () => unknown = () => ({ type: 'session_snapshot', snapshot: structuredClone(printed) })
  const ask = createSnapshots(
    {
      call: async <T>(method: string) => {
        assert.equal(method, 'session.snapshot')
        asked++
        return answer() as T
      },
    },
    () => at,
  )
  const before = spawned()
  assert.deepEqual(await ask(), printed)
  assert.deepEqual([asked, spawned() - before], [1, 0])
  const failures: (() => unknown)[] = [
    () => {
      throw new HerdrSocketTransportError('herdr socket path unavailable')
    },
    () => {
      throw new HerdrError(['session.snapshot'], 'invalid_request', 'unknown variant')
    },
    () => null,
  ]
  for (const fail of failures) {
    const [a, s] = [asked, spawned()]
    answer = fail
    assert.deepEqual(await ask(), printed)
    assert.deepEqual(await ask(), printed) // for a minute the socket is left alone
    assert.deepEqual([asked - a, spawned() - s], [1, 2])
    at += 60_000
  }
  // The CLI waits as long on the same socket: a refresh does not wait twice.
  const s = spawned()
  answer = () => {
    throw new HerdrError(['session.snapshot'], 'timeout', 'timed out')
  }
  await assert.rejects(ask, err => err instanceof HerdrError && err.code === 'timeout')
  assert.equal(spawned() - s, 0)
})

test('a letter split between two reads of an answer comes whole, on both ways to the socket (#1463)', async () => {
  const label = 'Проект Тест 50% 日本 🌸'
  const addr = tempSocketPath()
  const conns = new Set<Socket>()
  const srv = createServer(c => {
    conns.add(c)
    c.on('close', () => conns.delete(c))
    c.on('error', () => {})
    c.on('data', async d => {
      const { id } = JSON.parse(d.toString('utf8')) as { id: string }
      const bytes = Buffer.from(`${JSON.stringify({ id, result: { label } })}\n`)
      // Inside the first letter, then inside the flower.
      const cuts = [bytes.indexOf(Buffer.from('П')) + 1, bytes.indexOf(Buffer.from('🌸')) + 2]
      for (const [from, to] of [[0, cuts[0]], [cuts[0], cuts[1]], [cuts[1]]]) {
        c.write(bytes.subarray(from, to))
        await Bun.sleep(30)
      }
    })
  })
  await new Promise<void>(r => srv.listen(addr, r))
  after(
    () =>
      new Promise<void>(r => {
        for (const c of [...conns]) c.destroy()
        srv.close(() => r())
      }),
  )
  const ask = async () => {
    const sock = createHerdrSocket({ endpoint: addr })
    try {
      return await sock.call('session.snapshot', {})
    } finally {
      sock.close()
    }
  }
  assert.deepEqual(await ask(), { label })
  // As on Windows, where herdr's named pipe is read through node:net.
  const { connect } = Bun
  after(() => {
    Bun.connect = connect
  })
  Bun.connect = undefined as unknown as typeof connect
  assert.deepEqual(await ask(), { label })
})

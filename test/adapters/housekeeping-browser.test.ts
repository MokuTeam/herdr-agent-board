// Browser adapter safety tests (#652): CDP beforeunload cancel, duplicate-URL ambiguity refusal,
// early WebSocket close handling, and preserving tab seenAt timestamps across transient mokutab outages.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeProfileViaCdp,
  closeTabViaCdp,
  ensureSessionRestorePreference,
  inspectBrowserLeases,
  inspectBrowsers,
  readProfileState,
  readTabSeen,
  startBrowserProfile,
  updateProfileState,
  updateTabSeen,
} from '../../src/adapters/housekeeping-browser.ts'

const dirs: string[] = []
const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  while (servers.length) servers.pop()?.stop(true)
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function startFakeCdp(opts: {
  targets: (port: number) => { id: string; type: string; url: string; webSocketDebuggerUrl?: string }[]
  behavior: 'close' | 'beforeunload' | 'close-before-open'
}): number {
  const srv = Bun.serve<{ behavior: string }>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, server) {
      const url = new URL(req.url)
      if (url.pathname === '/json/list') {
        return Response.json(opts.targets(server.port as number))
      }
      if (url.pathname.startsWith('/ws/')) {
        if (server.upgrade(req, { data: { behavior: opts.behavior } })) return undefined
        return new Response('upgrade failed', { status: 400 })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        if (ws.data.behavior === 'close-before-open') {
          ws.close(1011, 'early')
        }
      },
      message(ws, message) {
        const msg = JSON.parse(String(message)) as { id?: number; method?: string; params?: { accept?: boolean } }
        if (msg.method === 'Page.close') {
          if (ws.data.behavior === 'close') {
            ws.close(1000, 'closed')
          } else if (ws.data.behavior === 'beforeunload') {
            ws.send(JSON.stringify({ method: 'Page.javascriptDialogOpening', params: { type: 'beforeunload' } }))
          }
        } else if (msg.method === 'Page.handleJavaScriptDialog' && msg.params?.accept === false) {
          // Even if the socket drops right after cancelling beforeunload, outcome MUST remain 'beforeunload'.
          ws.close(1000, 'kept')
        }
      },
    },
  })
  servers.push(srv)
  return srv.port as number
}

describe('closeTabViaCdp safety', () => {
  test('closes a uniquely matched tab cleanly', async () => {
    const port = startFakeCdp({
      behavior: 'close',
      targets: p => [
        { id: '1', type: 'page', url: 'https://old.example.com/a', webSocketDebuggerUrl: `ws://127.0.0.1:${p}/ws/1` },
      ],
    })
    const res = await closeTabViaCdp(port, 'https://old.example.com/a', 2000)
    expect(res).toEqual({ closed: true })
  })

  test('cancels and keeps tab when beforeunload dialog opens (even if socket closes during settle)', async () => {
    const port = startFakeCdp({
      behavior: 'beforeunload',
      targets: p => [
        {
          id: '1',
          type: 'page',
          url: 'https://form.example.com/edit',
          webSocketDebuggerUrl: `ws://127.0.0.1:${p}/ws/1`,
        },
      ],
    })
    const res = await closeTabViaCdp(port, 'https://form.example.com/edit', 2000)
    expect(res).toEqual({ closed: false, reason: 'beforeunload' })
  })

  test('refuses to close when multiple page targets share the exact same URL (protects pinned/leased duplicate)', async () => {
    const port = startFakeCdp({
      behavior: 'close',
      targets: p => [
        { id: '1', type: 'page', url: 'https://dup.example.com/', webSocketDebuggerUrl: `ws://127.0.0.1:${p}/ws/1` },
        { id: '2', type: 'page', url: 'https://dup.example.com/', webSocketDebuggerUrl: `ws://127.0.0.1:${p}/ws/2` },
      ],
    })
    const res = await closeTabViaCdp(port, 'https://dup.example.com/', 2000)
    expect(res).toEqual({ closed: false, reason: 'ambiguous', detail: 'multiple tabs share this URL' })
  })

  test('returns not-found when URL is absent', async () => {
    const port = startFakeCdp({
      behavior: 'close',
      targets: () => [],
    })
    expect(await closeTabViaCdp(port, 'https://missing.example.com/', 2000)).toEqual({
      closed: false,
      reason: 'not-found',
    })
  })
})

describe('updateTabSeen resilience', () => {
  test('preserves seenAt timestamps when mokutab-bridge is unreachable or a profile query fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hk-seen-'))
    dirs.push(dir)
    const file = join(dir, 'seen.json')
    const t0 = 1_780_000_000_000

    // Initial observation persists both profiles.
    const first = updateTabSeen(
      {},
      [
        {
          name: 'bsd',
          tabs: [
            { tabId: 10, windowId: 1, url: 'https://a.example.com', pinned: false, active: false, lastAccessed: null },
          ],
        },
        {
          name: 'bb',
          tabs: [
            { tabId: 20, windowId: 1, url: 'https://b.example.com', pinned: false, active: false, lastAccessed: null },
          ],
        },
      ],
      t0,
      file,
      true,
      true,
    )
    expect(first).toEqual({ 'bsd:10': t0, 'bb:20': t0 })

    // 1. Transient mokutab outage (reachable = false): MUST NOT wipe seen.json!
    const duringOutage = updateTabSeen(readTabSeen(file), [], t0 + 60_000, file, true, false)
    expect(duringOutage).toEqual({ 'bsd:10': t0, 'bb:20': t0 })
    expect(readTabSeen(file)).toEqual({ 'bsd:10': t0, 'bb:20': t0 })

    // 2. Single profile query error (`bb` errored, `bsd` succeeded with tab 10 still there): keeps bb:20 untouched!
    const partial = updateTabSeen(
      readTabSeen(file),
      [
        {
          name: 'bsd',
          tabs: [
            { tabId: 10, windowId: 1, url: 'https://a.example.com', pinned: false, active: false, lastAccessed: null },
          ],
        },
        { name: 'bb', tabs: [], error: true },
      ],
      t0 + 120_000,
      file,
      true,
      true,
    )
    expect(partial).toEqual({ 'bsd:10': t0, 'bb:20': t0 })
    expect(readTabSeen(file)).toEqual({ 'bsd:10': t0, 'bb:20': t0 })
  })
})

describe('profile CDP close, session restore preference, and on-demand start', () => {
  test('closeProfileViaCdp sends Browser.close and waits until CDP stops listening', async () => {
    let browserClosed = false
    let sawCloseMethod = false
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version') {
          if (browserClosed) return new Response('gone', { status: 503 })
          return Response.json({
            Browser: 'Chrome/155',
            webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/test`,
          })
        }
        if (url.pathname === '/devtools/browser/test') {
          if (server.upgrade(req)) return undefined
          return new Response('upgrade failed', { status: 400 })
        }
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as { id?: number; method?: string }
          if (msg.method === 'Browser.close') {
            sawCloseMethod = true
            browserClosed = true
            ws.send(JSON.stringify({ id: msg.id, result: {} }))
            ws.close(1000, 'closing')
          }
        },
      },
    })
    servers.push(srv)
    const res = await closeProfileViaCdp(srv.port as number, {
      timeoutMs: 2000,
      pollMs: 15,
      isExited: async () => true,
    })
    expect(sawCloseMethod).toBe(true)
    expect(res).toEqual({ closed: true, method: 'cdp' })
  })

  test('closeProfileViaCdp waits for isExited after CDP drops and times out if unit stays active', async () => {
    let browserClosed = false
    const exited = false
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version') {
          if (browserClosed) return new Response('gone', { status: 503 })
          return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/wait` })
        }
        if (url.pathname === '/devtools/browser/wait' && server.upgrade(req)) return undefined
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as { id?: number; method?: string }
          if (msg.method === 'Browser.close') {
            browserClosed = true
            ws.send(JSON.stringify({ id: msg.id, result: {} }))
            ws.close(1000, 'closing')
          }
        },
      },
    })
    servers.push(srv)

    const slow = await closeProfileViaCdp(srv.port as number, {
      timeoutMs: 80,
      pollMs: 15,
      isExited: async () => exited,
    })
    expect(slow.closed).toBe(false)
    if (!slow.closed) expect(slow.reason).toBe('timeout')

    browserClosed = false
    let checks = 0
    const ok = await closeProfileViaCdp(srv.port as number, {
      timeoutMs: 2000,
      pollMs: 15,
      isExited: async () => {
        checks++
        return checks >= 3
      },
    })
    expect(ok).toEqual({ closed: true, method: 'cdp' })
    expect(checks).toBeGreaterThanOrEqual(3)
  })

  test('closeProfileViaCdp returns not-running when port is closed and timeout without killing when server refuses', async () => {
    const idleSrv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version') {
          return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/x` })
        }
        if (url.pathname === '/devtools/browser/x' && server.upgrade(req)) return undefined
        return new Response('not found', { status: 404 })
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as { id?: number }
          ws.send(JSON.stringify({ id: msg.id, result: {} }))
        },
      },
    })
    const closedPort = idleSrv.port as number
    const timeoutRes = await closeProfileViaCdp(closedPort, { timeoutMs: 80, pollMs: 15 })
    expect(timeoutRes.closed).toBe(false)
    if (!timeoutRes.closed) expect(timeoutRes.reason).toBe('timeout')

    idleSrv.stop(true)
    const downRes = await closeProfileViaCdp(closedPort, { timeoutMs: 500, pollMs: 15 })
    expect(downRes).toEqual({ closed: false, reason: 'not-running' })
  })

  test('ensureSessionRestorePreference writes restore_on_startup=1 idempotently and preserves existing prefs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hk-prefs-'))
    dirs.push(dir)
    const defDir = join(dir, 'Default')
    mkdirSync(defDir, { recursive: true })
    writeFileSync(join(defDir, 'Preferences'), JSON.stringify({ profile: { name: 'bb' }, session: { other: true } }))

    expect(ensureSessionRestorePreference(dir)).toBe(true)
    const prefs = JSON.parse(readFileSync(join(defDir, 'Preferences'), 'utf8')) as {
      profile: { name: string }
      session: { restore_on_startup: number; other: boolean }
    }
    expect(prefs.profile.name).toBe('bb')
    expect(prefs.session.other).toBe(true)
    expect(prefs.session.restore_on_startup).toBe(1)

    // Second call is a no-op.
    expect(ensureSessionRestorePreference(dir)).toBe(false)
  })

  test('ensureSessionRestorePreference leaves unparseable or invalid Preferences untouched and logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hk-prefs-bad-'))
    dirs.push(dir)
    const defDir = join(dir, 'Default')
    mkdirSync(defDir, { recursive: true })
    const prefsFile = join(defDir, 'Preferences')
    const broken = '{"extensions":{"settings":{"a":1}'
    writeFileSync(prefsFile, broken)
    const logs: string[] = []

    expect(ensureSessionRestorePreference(dir, msg => logs.push(msg))).toBe(false)
    expect(readFileSync(prefsFile, 'utf8')).toBe(broken)
    expect(logs.some(l => l.includes('unparseable'))).toBe(true)

    writeFileSync(prefsFile, '[1,2,3]')
    expect(ensureSessionRestorePreference(dir, msg => logs.push(msg))).toBe(false)
    expect(readFileSync(prefsFile, 'utf8')).toBe('[1,2,3]')
  })

  test('startBrowserProfile sets session restore preference, invokes starter, and waits for CDP', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hk-start-'))
    dirs.push(home)
    mkdirSync(join(home, 'browser', 'profiles'), { recursive: true })
    let cdpUp = false
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/json/version' && cdpUp) {
          return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/s` })
        }
        return new Response('down', { status: 503 })
      },
    })
    servers.push(srv)
    const port = srv.port as number
    writeFileSync(join(home, 'browser', 'profiles', 'bb.env'), `PROFILE=bb\nCDP_PORT=${port}\n`)

    const startedNames: string[] = []
    const res = await startBrowserProfile({
      name: 'bb',
      home,
      timeoutMs: 2000,
      pollMs: 15,
      runStart: async name => {
        startedNames.push(name)
        // Must have already written restore_on_startup = 1 before starting Chrome.
        const prefs = JSON.parse(
          readFileSync(join(home, 'browser', 'profiles', 'bb', 'Default', 'Preferences'), 'utf8'),
        )
        expect(prefs.session.restore_on_startup).toBe(1)
        cdpUp = true
        return { ok: true }
      },
    })
    expect(res).toEqual({ started: true })
    expect(startedNames).toEqual(['bb'])

    // Already running: returns already-running without calling starter again.
    const again = await startBrowserProfile({
      name: 'bb',
      home,
      runStart: async () => {
        throw new Error('should not start again')
      },
    })
    expect(again).toEqual({ started: false, reason: 'already-running' })

    // Invalid or unknown profile names are rejected without creating any directories or calling runStart.
    for (const badName of ['../bad', '..', 'nosuch']) {
      const bad = await startBrowserProfile({
        name: badName,
        home,
        runStart: async () => {
          throw new Error('should not call runStart for unmanaged profile')
        },
      })
      expect(bad.started).toBe(false)
      if (!bad.started) expect(bad.reason).toBe('not-managed')
    }
    expect(existsSync(join(home, 'browser', 'Default'))).toBe(false)
    expect(existsSync(join(home, 'browser', 'profiles', 'nosuch'))).toBe(false)
  })

  test('inspectBrowsers marks managed=true only on Linux for discovered node profiles', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hk-inspect-'))
    dirs.push(home)
    mkdirSync(join(home, 'browser', 'profiles'), { recursive: true })
    writeFileSync(join(home, 'browser', 'profiles', 'bsd.env'), 'PROFILE=bsd\nCDP_PORT=9223\nUSERS=centium,avid\n')

    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async req => {
        const body = (await req.json().catch(() => ({}))) as { method?: string; params?: { name?: string } }
        if (body.method === 'initialize') {
          return Response.json(
            { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
            { headers: { 'mcp-session-id': 's1' } },
          )
        }
        if (body.method === 'tools/call' && body.params?.name === 'chrome_list_profiles') {
          return Response.json({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ connected_profiles: ['bsd', 'laptop'], leases: [] }) }],
            },
          })
        }
        if (body.method === 'tools/call' && body.params?.name === 'get_windows_and_tabs') {
          return Response.json({
            jsonrpc: '2.0',
            id: 3,
            result: { content: [{ type: 'text', text: JSON.stringify({ windows: [{ windowId: 1, tabs: [] }] }) }] },
          })
        }
        return new Response('', { status: 204 })
      },
    })
    servers.push(srv)

    const linuxRes = await inspectBrowsers({
      mokutabPort: srv.port as number,
      configuredProfiles: [],
      home,
      platform: 'linux',
    })
    expect(linuxRes.profiles.map(p => [p.name, p.managed, p.users])).toEqual([
      ['bsd', true, ['centium', 'avid']],
      ['laptop', false, undefined],
    ])

    const macRes = await inspectBrowsers({
      mokutabPort: srv.port as number,
      configuredProfiles: [{ name: 'bsd', cdpPort: 9223 }],
      home,
      platform: 'darwin',
    })
    expect(macRes.profiles.map(p => [p.name, p.managed])).toEqual([['bsd', false]])
  })

  test('updateProfileState preserves updates from concurrent writers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hk-state-lock-'))
    dirs.push(dir)
    const file = join(dir, 'housekeeping-profiles.json')
    updateProfileState(st => ({ ...st, stopped: { ...st.stopped, pf: 100 } }), file)
    updateProfileState(st => ({ ...st, started: { ...st.started, bb: 200 } }), file)
    updateProfileState(st => ({ ...st, active: { ...st.active, bsd: 300 } }), file)
    expect(readProfileState(file)).toEqual({
      seen: {},
      started: { bb: 200 },
      active: { bsd: 300 },
      stopped: { pf: 100 },
    })
  })

  test('inspectBrowserLeases calls chrome_list_profiles only without fetching tabs', async () => {
    const calls: string[] = []
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async req => {
        const body = (await req.json().catch(() => ({}))) as { method?: string; params?: { name?: string } }
        if (body.method === 'initialize') {
          return Response.json(
            { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
            { headers: { 'mcp-session-id': 's1' } },
          )
        }
        if (body.method === 'tools/call' && body.params?.name) {
          calls.push(body.params.name)
          return Response.json({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    connected_profiles: ['pf', 'empty'],
                    leases: [{ profile: 'pf', tabId: 7 }],
                  }),
                },
              ],
            },
          })
        }
        return new Response('', { status: 204 })
      },
    })
    servers.push(srv)

    const res = await inspectBrowserLeases({ mokutabPort: srv.port as number })
    expect(res).toEqual({
      reachable: true,
      leasesKnown: true,
      leases: [{ profile: 'pf', tabId: 7 }],
    })
    expect(calls).toEqual(['chrome_list_profiles'])
  })

  test('housekeeping client sends x-mokutab-inventory: 1 on initialize and calls, and parses bridge 2.12 activity fields (#1269)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'hk-inv-'))
    dirs.push(home)
    mkdirSync(join(home, 'browser', 'profiles'), { recursive: true })
    writeFileSync(join(home, 'browser', 'profiles', 'pf.env'), 'PROFILE=pf\nCDP_PORT=9225\n')

    const seenHeaders: { method: string; header: string | null }[] = []
    let replyWithInventory = true
    const callIso = '2026-12-14T05:50:00.000Z'
    const sinceIso = '2026-12-14T05:45:00.000Z'

    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async req => {
        if (req.method !== 'POST') return new Response('', { status: 204 })
        const body = (await req.json().catch(() => ({}))) as { method?: string; params?: { name?: string } }
        seenHeaders.push({
          method: body.params?.name ?? body.method ?? 'unknown',
          header: req.headers.get('x-mokutab-inventory'),
        })
        if (body.method === 'initialize') {
          return Response.json(
            { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
            { headers: { 'mcp-session-id': 's-inv' } },
          )
        }
        if (body.method === 'tools/call' && body.params?.name === 'chrome_list_profiles') {
          return Response.json({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    replyWithInventory
                      ? {
                          connected_profiles: ['pf'],
                          leases: [],
                          inventory_session: true,
                          last_call_at: { pf: callIso, broken: 'not-a-date' },
                          last_call_since: sinceIso,
                          active_watches: { pf: 2, idle: 0, neg: -1 },
                        }
                      : {
                          connected_profiles: ['pf'],
                          leases: [],
                          inventory_session: false,
                          last_call_at: { pf: callIso },
                          last_call_since: sinceIso,
                          active_watches: { pf: 1 },
                        },
                  ),
                },
              ],
            },
          })
        }
        if (body.method === 'tools/call' && body.params?.name === 'get_windows_and_tabs') {
          return Response.json({
            jsonrpc: '2.0',
            id: 3,
            result: { content: [{ type: 'text', text: JSON.stringify({ windows: [] }) }] },
          })
        }
        return new Response('', { status: 204 })
      },
    })
    servers.push(srv)

    const insp = await inspectBrowsers({
      mokutabPort: srv.port as number,
      configuredProfiles: [],
      home,
      platform: 'linux',
    })
    expect(insp.inventorySession).toBe(true)
    expect(insp.lastCallAt).toEqual({ pf: Date.parse(callIso) })
    expect(insp.lastCallSince).toBe(Date.parse(sinceIso))
    expect(insp.activeWatches).toEqual({ pf: 2 })
    expect(seenHeaders).toEqual([
      { method: 'initialize', header: '1' },
      { method: 'notifications/initialized', header: '1' },
      { method: 'chrome_list_profiles', header: '1' },
      { method: 'get_windows_and_tabs', header: '1' },
    ])

    seenHeaders.length = 0
    const leaseRes = await inspectBrowserLeases({ mokutabPort: srv.port as number })
    expect(leaseRes).toEqual({
      reachable: true,
      leasesKnown: true,
      leases: [],
      inventorySession: true,
      lastCallAt: { pf: Date.parse(callIso) },
      lastCallSince: Date.parse(sinceIso),
      activeWatches: { pf: 2 },
    })
    expect(seenHeaders).toEqual([
      { method: 'initialize', header: '1' },
      { method: 'notifications/initialized', header: '1' },
      { method: 'chrome_list_profiles', header: '1' },
    ])

    replyWithInventory = false
    const nonInv = await inspectBrowsers({
      mokutabPort: srv.port as number,
      configuredProfiles: [],
      home,
      platform: 'linux',
    })
    expect(nonInv.inventorySession).toBeUndefined()
  })
})

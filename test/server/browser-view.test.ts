import { describe, expect, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BrowserTab } from '../../src/core/browser-view.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import { browserRoute } from '../../src/server/routes/browser.ts'
import { createBrowserView } from '../../src/services/browser-view.ts'
import { isBoardPayload } from '../../web/src/api/client.ts'
import { serveBoard } from '../support/board-server.ts'
import { type FakeMokutabBridge, fakeMokutabBridge } from '../support/fake-mokutab-bridge.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

function tab(fields: Partial<BrowserTab> = {}): BrowserTab {
  return {
    pane: 'w1:p1',
    session: 's1',
    mcp_session_started: '2026-12-07T17:00:00.000Z',
    profile: 'work',
    tab_id: 11,
    window_id: 1,
    url: 'https://example.com/app',
    title: 'App',
    kind: 'lease',
    since: '2026-12-07T17:01:00.000Z',
    holder: { kind: 'agent', since: '2026-12-07T17:01:00.000Z' },
    ...fields,
  }
}

function herdrSnapshot(_cwd: string, panes: Record<string, unknown>[]) {
  return {
    'api snapshot': {
      result: {
        snapshot: { panes, tabs: [], workspaces: [] },
      },
    },
  }
}

async function startBoard(
  box: Sandbox,
  bridge: FakeMokutabBridge | null,
  cfg: Record<string, unknown> = {},
  panes?: Record<string, unknown>[],
) {
  const cwd = join(box.dir, 'work')
  mkdirSync(cwd, { recursive: true })
  box.state(
    herdrSnapshot(
      cwd,
      panes ?? [
        {
          pane_id: 'w1:p1',
          agent: 'claude',
          agent_session: { value: 's1' },
          agent_status: 'idle',
          cwd,
          started_at: '2026-12-07T16:50:00.000Z',
        },
        {
          pane_id: 'w1:p2',
          agent: 'agy',
          agent_status: 'idle',
          cwd,
          started_at: '2026-12-07T16:50:00.000Z',
        },
      ],
    ),
  )
  const { url, proc } = await serveBoard(
    box,
    {
      language: 'en',
      ...(bridge && { browserView: { url: bridge.url, dataDir: bridge.dataDir } }),
      ...cfg,
    },
    { BOARD_BROWSER_POLL_MS: '60' },
  )
  const payload = async (): Promise<BoardPayload> => (await (await fetch(`${url}/api/board`)).json()) as BoardPayload
  for (let i = 0; i < 50 && !(await payload()).items.length; i++) {
    proc.send('refresh')
    await Bun.sleep(60)
  }
  const post = async (path: string, body: unknown = {}, headers: Record<string, string> = { 'x-board': '1' }) => {
    const r = await fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: (await r.json()) as Record<string, unknown> }
  }
  return { url, proc, payload, post, cwd }
}

function openBoardEvents(url: string) {
  const ac = new AbortController()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const ready = fetch(`${url}/api/events`, { signal: ac.signal }).then(async res => {
    reader = res.body?.getReader()
    if (!reader) return
    await reader.read().catch(() => {})
    void (async () => {
      try {
        while (reader) {
          const { done } = await reader.read()
          if (done) break
        }
      } catch {
        // stream closed
      }
    })()
  })
  return {
    ready,
    close() {
      ac.abort()
      void reader?.cancel().catch(() => {})
    },
  }
}

async function openSse(url: string) {
  const ac = new AbortController()
  const res = await fetch(url, { signal: ac.signal })
  const reader = res.body?.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const nextEvent = async (ms = 5000): Promise<Record<string, unknown>> => {
    if (!reader) throw new Error('no body')
    const deadline = Date.now() + ms
    for (;;) {
      const idx = buf.indexOf('\n\n')
      if (idx >= 0) {
        const chunk = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data: ')) return JSON.parse(line.slice(6)) as Record<string, unknown>
        }
        continue
      }
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`timed out waiting for SSE event: ${buf}`)
      const read = await Promise.race([reader.read(), Bun.sleep(left).then(() => null)])
      if (!read) throw new Error(`timed out reading SSE: ${buf}`)
      if (read.done) throw new Error(`SSE ended early: ${buf}`)
      buf += decoder.decode(read.value, { stream: true })
    }
  }
  return {
    res,
    nextEvent,
    close() {
      ac.abort()
      void reader?.cancel().catch(() => {})
    },
  }
}

describe('browser view server routes & poller', () => {
  test('polls only while a board page is open, matches session and agy pane, ignores older mcp sessions', async () => {
    const bridge = await fakeMokutabBridge({
      tabs: [
        tab({ session: 's1', pane: 'w1:p1', tab_id: 11 }),
        tab({ session: null, pane: 'w1:p2', tab_id: 22 }),
        // Started before w1:p2's pane (16:50): must be ignored.
        tab({
          session: null,
          pane: 'w1:p2',
          tab_id: 23,
          mcp_session_started: '2026-12-07T16:40:00.000Z',
        }),
      ],
    })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, payload } = await startBoard(box, bridge)

    // No board page open: bridge is not polled yet.
    await Bun.sleep(150)
    expect(bridge.tabsCalls.length).toBe(0)
    const before = await payload()
    expect(before.browserView).toBe(true)
    expect(isBoardPayload(before)).toBe(true)
    expect(before.items.find(i => i.key === 's1')?.browser).toBeUndefined()

    // Open board SSE stream: poller runs and attaches summaries.
    const events = openBoardEvents(url)
    onTestFinished(() => events.close())
    await until(async () => {
      const p = await payload()
      return p.items.find(i => i.key === 's1')?.browser?.count === 1
    }, 5000)

    const withTabs = await payload()
    expect(withTabs.items.find(i => i.key === 's1')?.browser).toEqual({ count: 1, holder: 'agent' })
    expect(withTabs.items.find(i => i.key === 'pane-w1:p2')?.browser).toEqual({ count: 1, holder: 'agent' })

    const agyTok = withTabs.fsToken
    const agyTabs = await (
      await fetch(`${url}/api/browser/${encodeURIComponent('pane-w1:p2')}/tabs?t=${agyTok}`)
    ).json()
    expect((agyTabs as { tabs: BrowserTab[] }).tabs.map(t => t.tab_id)).toEqual([22])
  }, 30_000)

  test('re-reads view-token on 401 for both /view/tabs and WS /view/stream, and never leaks token', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab()] })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, proc, payload } = await startBoard(box, bridge)

    const events = openBoardEvents(url)
    onTestFinished(() => events.close())
    await until(async () => !!(await payload()).items.find(i => i.key === 's1')?.browser, 5000)

    // Rotate token; next poll gets 401, re-reads view-token, and recovers cleanly.
    const rotated = bridge.rotateToken('rotated-token-abc')
    bridge.setTabs([tab({ tab_id: 11 }), tab({ tab_id: 12 })])
    await until(async () => (await payload()).items.find(i => i.key === 's1')?.browser?.count === 2, 5000)

    // Rotate again right before opening stream: WS connect retries once with new token.
    const rotated2 = bridge.rotateToken('rotated-token-xyz')
    const token = (await payload()).fsToken
    const sse = await openSse(`${url}/api/browser/s1/stream?profile=work&tab_id=11&t=${token}`)
    onTestFinished(() => sse.close())
    expect(sse.res.status).toBe(200)
    const first = await sse.nextEvent()
    expect(first.type).toBe('control')

    const boardText = JSON.stringify(await payload())
    const tabsText = await (await fetch(`${url}/api/browser/s1/tabs?t=${token}`)).text()
    const logsText = JSON.stringify(proc.messages)
    for (const secret of [rotated, rotated2]) {
      expect(boardText).not.toContain(secret)
      expect(tabsText).not.toContain(secret)
      expect(logsText).not.toContain(secret)
    }
  }, 30_000)

  test('old bridge (404 on /view/tabs) shows no Browser button and no error', async () => {
    const bridge = await fakeMokutabBridge({ oldBridge: true })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, payload } = await startBoard(box, bridge)

    const events = openBoardEvents(url)
    onTestFinished(() => events.close())
    await until(() => bridge.tabsCalls.length > 0, 5000)

    const p = await payload()
    expect(p.items.find(i => i.key === 's1')?.browser).toBeUndefined()
    const res = await fetch(`${url}/api/browser/s1/tabs?t=${p.fsToken}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ tabs: [], supported: false })
  }, 30_000)

  test('guards and browserView: false switch', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab()] })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, proc, payload, post } = await startBoard(box, bridge)
    const fsToken = (await payload()).fsToken

    // fs-token + Origin guard on tabs & stream; X-Board + Origin + required session on input.
    expect((await fetch(`${url}/api/browser/s1/tabs`)).status).toBe(403)
    expect((await fetch(`${url}/api/browser/s1/tabs?t=wrong`)).status).toBe(403)
    expect(
      (await fetch(`${url}/api/browser/s1/tabs?t=${fsToken}`, { headers: { origin: 'http://evil.example' } })).status,
    ).toBe(403)
    expect((await fetch(`${url}/api/browser/s1/stream?profile=work&tab_id=11`)).status).toBe(403)
    expect(
      (
        await fetch(`${url}/api/browser/s1/stream?profile=work&tab_id=11&t=${fsToken}`, {
          headers: { origin: 'http://evil.example' },
        })
      ).status,
    ).toBe(403)
    expect((await post('/api/browser/s1/input', { session: 's1', type: 'take' }, {})).status).toBe(403)
    expect(
      (
        await post(
          '/api/browser/s1/input',
          { session: 's1', type: 'take' },
          { 'x-board': '1', origin: 'http://evil.example' },
        )
      ).status,
    ).toBe(403)
    expect((await post('/api/browser/nobody/input', { session: 'nobody', type: 'take' })).status).toBe(404)
    expect((await post('/api/browser/s1/input', { profile: 'work', tab_id: 11, type: 'take' })).status).toBe(409)
    expect(
      (await post('/api/browser/s1/input', { session: 'other', profile: 'work', tab_id: 11, type: 'take' })).status,
    ).toBe(409)

    // Stale herdr data refuses input POSTs with 409.
    box.state({ 'api snapshot': { error: 'offline' } })
    for (let i = 0; i < 50 && !(await payload()).stale; i++) {
      proc.send('refresh')
      await Bun.sleep(50)
    }
    const stale = await post('/api/browser/s1/input', { session: 's1', type: 'take' })
    expect(stale.status).toBe(409)

    // browserView: false turns every route into 404.
    const boxOff = await sandbox()
    const off = await startBoard(boxOff, bridge, { browserView: false })
    const offBoard = await off.payload()
    expect(offBoard.browserView).toBe(false)
    expect((await fetch(`${off.url}/api/browser/s1/tabs?t=${offBoard.fsToken}`)).status).toBe(404)
    expect((await fetch(`${off.url}/api/browser/s1/stream?profile=work&tab_id=11&t=${offBoard.fsToken}`)).status).toBe(
      404,
    )
    expect((await off.post('/api/browser/s1/input', { session: 's1', type: 'take' })).status).toBe(404)
  }, 30_000)

  test('streams frames with ack, takes over, echoes input, records on card, and releases on stream close', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab()] })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, payload, post } = await startBoard(box, bridge)
    const fsToken = (await payload()).fsToken

    const sse = await openSse(
      `${url}/api/browser/s1/stream?profile=work&tab_id=11&max_width=900&quality=70&t=${fsToken}`,
    )
    onTestFinished(() => sse.close())
    expect(sse.res.status).toBe(200)
    assert.equal(sse.res.headers.get('cache-control'), 'no-cache, no-transform')
    assert.equal(sse.res.headers.get('x-accel-buffering'), 'no')

    expect(await sse.nextEvent()).toEqual({ type: 'control', holder: 'agent' })
    expect(await sse.nextEvent()).toEqual({ type: 'meta', url: 'https://example.com/app', title: 'App' })
    expect(bridge.streamQueries[0]).toContain('max_width=900')
    expect(bridge.streamQueries[0]).toContain('quality=70')

    // Frame forwarded to SSE and acked back to bridge.
    bridge.pushFrame('work', 11, { ts: 777 })
    const frame = await sse.nextEvent()
    expect(frame.type).toBe('frame')
    expect(frame.ts).toBe(777)
    await until(() => bridge.acks.some(a => a.ts === 777), 3000)

    // Missing or mismatched session on input is refused while a stream is open.
    const noSession = await post('/api/browser/s1/input', {
      profile: 'work',
      tab_id: 11,
      type: 'take',
    })
    expect(noSession.status).toBe(409)
    expect(noSession.body.error).toBe('Another session is in that pane now')

    const wrongSession = await post('/api/browser/s1/input', {
      session: 'other-session',
      profile: 'work',
      tab_id: 11,
      type: 'take',
    })
    expect(wrongSession.status).toBe(409)

    // Input rejected before takeover.
    const notHeld = await post('/api/browser/s1/input', {
      session: 's1',
      profile: 'work',
      tab_id: 11,
      type: 'text',
      text: 'secret',
    })
    expect(notHeld.status).toBe(409)
    expect(notHeld.body.code).toBe('not_held')

    // held_by_other_viewer surfaced cleanly.
    bridge.setHeldByOtherViewer('work', 11, true)
    const conflict = await post('/api/browser/s1/input', {
      session: 's1',
      profile: 'work',
      tab_id: 11,
      type: 'take',
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body.code).toBe('held_by_other_viewer')
    expect(await sse.nextEvent()).toEqual({
      type: 'error',
      code: 'held_by_other_viewer',
      message: 'held by other viewer',
    })
    bridge.setHeldByOtherViewer('work', 11, false)

    // Take over, send mouse/wheel/key/text (with out-of-order HTTP 2 before 1), then hand back.
    const took = await post('/api/browser/s1/input', {
      session: 's1',
      profile: 'work',
      tab_id: 11,
      type: 'take',
    })
    expect(took.status).toBe(200)
    expect(await sse.nextEvent()).toEqual({ type: 'control', holder: 'person' })

    expect(
      (
        await post('/api/browser/s1/input', {
          session: 's1',
          profile: 'work',
          tab_id: 11,
          type: 'mouse',
          event: 'down',
          x: 50,
          y: 60,
          button: 'left',
          click_count: 1,
          modifiers: 0,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await post('/api/browser/s1/input', {
          session: 's1',
          profile: 'work',
          tab_id: 11,
          type: 'wheel',
          x: 50,
          y: 60,
          delta_x: 0,
          delta_y: 100,
          modifiers: 0,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await post('/api/browser/s1/input', {
          session: 's1',
          profile: 'work',
          tab_id: 11,
          type: 'key',
          event: 'down',
          key: 'Enter',
          code: 'Enter',
          key_code: 13,
          modifiers: 0,
        })
      ).status,
    ).toBe(200)

    // Fire ordered seq 2 before seq 1 and verify bridge receives 1 before 2 + echo header.
    const p2 = fetch(`${url}/api/browser/s1/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', 'x-browser-order': 'c1:2' },
      body: JSON.stringify({ session: 's1', profile: 'work', tab_id: 11, type: 'text', text: '2fa-second' }),
    })
    await Bun.sleep(25)
    const p1 = fetch(`${url}/api/browser/s1/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', 'x-browser-order': 'c1:1' },
      body: JSON.stringify({ session: 's1', profile: 'work', tab_id: 11, type: 'text', text: '2fa-first' }),
    })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(r1.headers.get('x-browser-order')).toBe('c1:1')
    expect(r2.headers.get('x-browser-order')).toBe('c1:2')

    await until(() => bridge.inputs.filter(i => i.msg.type === 'text').length >= 2, 3000)
    expect(bridge.inputs.map(i => (i.msg.type === 'text' ? i.msg.text : i.msg.type))).toEqual([
      'take',
      'mouse',
      'wheel',
      'key',
      '2fa-first',
      '2fa-second',
    ])

    const released = await post('/api/browser/s1/input', {
      session: 's1',
      profile: 'work',
      tab_id: 11,
      type: 'release',
    })
    expect(released.status).toBe(200)
    expect(await sse.nextEvent()).toEqual({ type: 'control', holder: 'agent' })

    // Take over again, receive unawaited bridge release (idle timeout), then close stream.
    expect(
      (await post('/api/browser/s1/input', { session: 's1', profile: 'work', tab_id: 11, type: 'take' })).status,
    ).toBe(200)
    await sse.nextEvent()
    bridge.pushControl('work', 11, 'agent')
    expect(await sse.nextEvent()).toEqual({ type: 'control', holder: 'agent' })

    // Take over once more and close the SSE stream: server must send release and record it on the card.
    expect(
      (await post('/api/browser/s1/input', { session: 's1', profile: 'work', tab_id: 11, type: 'take' })).status,
    ).toBe(200)
    await sse.nextEvent()
    sse.close()
    await until(
      () => bridge.releaseOnCloseCount >= 1 || bridge.inputs.filter(i => i.msg.type === 'release').length >= 2,
      5000,
    )

    const cardPath = join(box.cards, 's1.json')
    await until(() => {
      try {
        const card = JSON.parse(readFileSync(cardPath, 'utf8')) as { browserLog?: { op: string; reason?: string }[] }
        return (card.browserLog?.length ?? 0) >= 6
      } catch {
        return false
      }
    }, 5000)
    const saved = JSON.parse(readFileSync(cardPath, 'utf8')) as {
      browserLog: { op: string; profile: string; tabId: number; by: string; reason?: string }[]
    }
    expect(saved.browserLog.map(e => [e.op, e.reason])).toEqual([
      ['take', undefined],
      ['release', 'owner'],
      ['take', undefined],
      ['release', 'bridge'],
      ['take', undefined],
      ['release', 'close'],
    ])
    expect(saved.browserLog[0]).toMatchObject({ profile: 'work', tabId: 11, by: 'owner' })
    const sessionDetail = (await (await fetch(`${url}/api/session/s1?t=${fsToken}`)).json()) as {
      browserLog?: unknown[]
    }
    expect(sessionDetail.browserLog).toEqual(saved.browserLog)
  }, 30_000)

  test('a click the link from the master held up (#1605) is not done late; what lets go is while its page waits', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab()] })
    onTestFinished(() => bridge.close())
    const box = await sandbox()
    const { url, payload, post } = await startBoard(box, bridge)
    const sse = await openSse(`${url}/api/browser/s1/stream?profile=work&tab_id=11&t=${(await payload()).fsToken}`)
    onTestFinished(() => sse.close())
    await sse.nextEvent()
    const at = { session: 's1', profile: 'work', tab_id: 11 }
    const mouse = (event: string) => ({
      ...at,
      type: 'mouse',
      event,
      x: 5,
      y: 6,
      button: 'left',
      click_count: 1,
      modifiers: 0,
    })
    const sent = (ago: number | string) => ({
      'x-board': '1',
      'x-term-sent': typeof ago === 'number' ? String(Date.now() - ago) : ago,
    })
    const input = (body: object, headers: Record<string, string>) => post('/api/browser/s1/input', body, headers)
    const done = () => bridge.inputs.map(i => i.msg.event ?? i.msg.type)

    // Over 4 seconds on the way: neither control nor a click is taken.
    const late = await input({ ...at, type: 'take' }, sent(5000))
    expect([late.status, late.body.code, late.body.error]).toEqual([
      409,
      'late',
      expect.stringContaining('nothing was done'),
    ])
    expect((await input({ ...at, type: 'take' }, sent(1000))).status).toBe(200)
    expect((await input(mouse('down'), sent(5000))).status).toBe(409)
    expect((await input(mouse('down'), sent(1000))).status).toBe(200)
    // Its page still waits: the button comes up, however late. One whose page is gone does nothing.
    const givenUp = (body: object, ago: number) =>
      fetch(`${url}/api/browser/s1/input`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sent(ago) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(100),
      }).then(
        () => 'answered',
        () => 'given up',
      )
    expect(await Promise.all([givenUp(mouse('up'), 6000), givenUp(mouse('down'), 1000)])).toEqual([
      'given up',
      'given up',
    ])
    await Bun.sleep(500)
    expect(done()).toEqual(['take', 'down'])
    expect((await input(mouse('up'), sent(6000))).status).toBe(200)
    expect((await input({ ...at, type: 'release' }, sent(6000))).status).toBe(200)
    expect(done()).toEqual(['take', 'down', 'up', 'release'])
    // No time, or one that says nothing: as before.
    expect((await input({ ...at, type: 'take' }, sent('soon'))).status).toBe(200)
    expect((await input(mouse('down'), sent(-60_000))).status).toBe(200)
  }, 30_000)

  test('backpressure defers bridge frame acks until SSE consumer pulls, and poll re-checks tab ownership', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab()] })
    onTestFinished(() => bridge.close())

    let viewers = 1
    const recorded: { key: string; entry: unknown }[] = []
    const cfg = {
      browserView: { url: bridge.url, dataDir: bridge.dataDir },
    }
    const item = {
      key: 's1',
      session: 's1',
      pane: 'w1:p1',
      workspace: null,
      cwd: '/tmp',
      status: 'idle' as const,
      name: 's1',
      autoName: 's1',
      category: 'other',
      categorySet: true,
      column: 'idle' as const,
      attention: '' as const,
      sleeping: false,
    }
    const service = createBrowserView({
      cfg: cfg as never,
      items: () => [item],
      viewers: () => viewers,
      onChange: () => {},
      pollMs: 50,
      recordCard: (key, entry) => recorded.push({ key, entry }),
    })
    onTestFinished(() => service.stopAll())
    service.syncPolling()

    const route = browserRoute({
      cfg: cfg as never,
      browserView: service,
      find: key => (key === 's1' ? item : undefined),
    })

    const ac = new AbortController()
    const streamUrl = new URL('http://127.0.0.1/api/browser/s1/stream?profile=work&tab_id=11&t=ok')
    const streamReq = new Request(streamUrl, { method: 'GET', signal: ac.signal })
    const res = await route.handle(streamReq, {
      url: streamUrl,
      rawPath: '/api/browser/s1/stream',
      refuse: () => null,
      rawBody: async () => ({}),
      peer: () => '127.0.0.1',
    } as never)
    expect(res?.status).toBe(200)
    const reader = res?.body?.getReader()
    if (!reader) throw new Error('missing reader')

    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('"type":"meta"')) {
      const next = await reader.read()
      if (next.done) throw new Error('stream closed early')
      seen += decoder.decode(next.value, { stream: true })
    }

    bridge.pushFrame('work', 11, { ts: 901 })
    await Bun.sleep(40)
    expect(bridge.acks).toEqual([])

    while (!seen.includes('"ts":901')) {
      const next = await reader.read()
      if (next.done) throw new Error('stream closed')
      seen += decoder.decode(next.value, { stream: true })
    }
    await until(() => bridge.acks.some(a => a.ts === 901), 2000)

    const took = await service.sendInput(item, { session: 's1', profile: 'work', tab_id: 11, type: 'take' })
    expect(took.ok).toBe(true)

    bridge.setTabs([tab({ session: 's2', tab_id: 11 })])
    await until(() => recorded.some(r => (r.entry as { reason?: string }).reason === 'ownership'), 3000)

    while (!seen.includes('"code":"tab_closed"')) {
      const next = await reader.read()
      if (next.done) break
      seen += decoder.decode(next.value, { stream: true })
    }
    expect(seen).toContain('"code":"tab_closed"')

    const afterDrop = await service.sendInput(item, {
      session: 's1',
      profile: 'work',
      tab_id: 11,
      type: 'text',
      text: 'x',
    })
    expect(afterDrop.ok).toBe(false)
    expect(afterDrop.ok).toBe(false)
    if (!afterDrop.ok) expect(afterDrop.status).toBe(409)

    viewers = 0
    ac.abort()
    await reader.cancel().catch(() => {})
  }, 15_000)

  test('encodes profile names with spaces as %20 on WS /view/stream and stops on profile_gone', async () => {
    const bridge = await fakeMokutabBridge({ tabs: [tab({ profile: 'Profile 1', tab_id: 21 })] })
    onTestFinished(() => bridge.close())

    const recorded: { key: string; entry: unknown }[] = []
    const cfg = { browserView: { url: bridge.url, dataDir: bridge.dataDir } }
    const item = {
      key: 's1',
      session: 's1',
      pane: 'w1:p1',
      workspace: null,
      cwd: '/tmp',
      status: 'idle' as const,
      name: 's1',
      autoName: 's1',
      category: 'other',
      categorySet: true,
      column: 'idle' as const,
      attention: '' as const,
      sleeping: false,
    }
    const service = createBrowserView({
      cfg: cfg as never,
      items: () => [item],
      viewers: () => 1,
      onChange: () => {},
      pollMs: 50,
      recordCard: (key, entry) => recorded.push({ key, entry }),
    })
    onTestFinished(() => service.stopAll())
    service.syncPolling()

    const route = browserRoute({
      cfg: cfg as never,
      browserView: service,
      find: key => (key === 's1' ? item : undefined),
    })

    const ac = new AbortController()
    const streamUrl = new URL('http://127.0.0.1/api/browser/s1/stream?profile=Profile%201&tab_id=21&t=ok')
    const res = await route.handle(new Request(streamUrl, { method: 'GET', signal: ac.signal }), {
      url: streamUrl,
      rawPath: '/api/browser/s1/stream',
      refuse: () => null,
      rawBody: async () => ({}),
      peer: () => '127.0.0.1',
    } as never)
    expect(res?.status).toBe(200)
    expect(bridge.streamQueries[0]).toBe('?profile=Profile%201&tab_id=21')

    const reader = res?.body?.getReader()
    if (!reader) throw new Error('missing reader')
    const dec = new TextDecoder()
    let seen = ''
    while (!seen.includes('"type":"meta"')) {
      const next = await reader.read()
      if (next.done) throw new Error('stream closed early')
      seen += dec.decode(next.value, { stream: true })
    }

    const took = await service.sendInput(item, { session: 's1', profile: 'Profile 1', tab_id: 21, type: 'take' })
    expect(took.ok).toBe(true)

    bridge.pushError('Profile 1', 21, 'profile_gone', 'Profile disconnected', false)
    await until(() => recorded.some(r => (r.entry as { reason?: string }).reason === 'bridge'), 3000)

    while (!seen.includes('"code":"profile_gone"')) {
      const next = await reader.read()
      if (next.done) break
      seen += dec.decode(next.value, { stream: true })
    }
    expect(seen).toContain('"code":"profile_gone"')
    ac.abort()
    await reader.cancel().catch(() => {})
  }, 15_000)
})

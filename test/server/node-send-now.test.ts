import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { deliverUrgent } from '../../src/adapters/send-urgent.ts'
import type { Target } from '../../src/core/agent-send.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import { serveBoard } from '../support/board-server.ts'
import { type FakePane, nodePair, PAIR_ENV } from '../support/node-pair.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const rule = '─'.repeat(40)
const claudePrompt = (text = ''): string => [rule, `❯ ${text}`, rule, '  ? for shortcuts'].join('\n')

function claudeHerdr(
  box: Sandbox,
  panes: FakePane[],
  { status = 'working', screen = claudePrompt('') }: { status?: string; screen?: string } = {},
): void {
  const first = panes[0]
  const sid = (first?.agent_session as { value?: string } | undefined)?.value ?? null
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    ...(first && { 'pane get': { result: { pane: first } } }),
    'agent get': { result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: sid } } } },
    'agent read': { text: screen },
    'agent prompt': { result: {} },
  })
}

async function waitItem(url: string, key: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  for (;;) {
    const res = await fetch(`${url}/api/board`)
    if (res.ok) {
      const payload = (await res.json()) as BoardPayload
      if (payload.items.some(i => i.key === key)) return
    }
    if (Date.now() > deadline) throw new Error(`item ${key} never appeared`)
    await Bun.sleep(50)
  }
}

const sampleTarget = (overrides: Partial<Target> = {}): Target => ({
  key: '@server-1:22222222-3333-4444-8555-666666666666',
  name: 'Node Worker',
  names: ['Node Worker'],
  session: '22222222-3333-4444-8555-666666666666',
  agent: 'claude',
  device: 'server-1',
  pane: 'p1',
  cwd: '/tmp/work',
  sleeping: false,
  status: 'working',
  day: false,
  activity: 1,
  movedTo: null,
  movedAt: null,
  ...overrides,
})

describe('POST /api/session/<key>/urgent (#1126)', () => {
  test('local working Claude session types multi-line text via agent prompt; draft refuses with 409', async () => {
    const box = await sandbox()
    const sid = '11111111-2222-4333-8444-555555555555'
    const panes: FakePane[] = [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: sid }, agent_status: 'working', cwd: box.dir },
    ]
    claudeHerdr(box, panes)
    const { url } = await serveBoard(box, { language: 'en' }, PAIR_ENV)
    await waitItem(url, sid)

    const multiline = 'urgent local\n\nFile:\n/tmp/report.txt'
    const ok = await fetch(`${url}/api/session/${sid}/urgent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: multiline, session: sid, requestId: 'req-1' }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true })
    expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([
      ['agent', 'prompt', 'p1', multiline],
    ])

    // Draft in input box refuses without typing.
    claudeHerdr(box, panes, { screen: claudePrompt('unsent text') })
    const refused = await fetch(`${url}/api/session/${sid}/urgent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: 'must queue', session: sid, requestId: 'req-2' }),
    })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ ok: false, busy: true, draft: true, why: 'draft in input box' })
    expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toHaveLength(1)
  })

  test('proxies urgent delivery to a node, treats post-send drops as deliveryUnknown, and falls back for 404/offline-before-send', async () => {
    const sid = '22222222-3333-4444-8555-666666666666'
    const remoteKey = `@server-1:${sid}`
    const pair = await nodePair({
      panes: (_id, box) => [
        { pane_id: 'p1', agent: 'claude', agent_session: { value: sid }, agent_status: 'working', cwd: box.dir },
      ],
      masterPanes: () => [],
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    claudeHerdr(node.box, [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: sid }, agent_status: 'working', cwd: node.box.dir },
    ])
    await waitItem(pair.master.url, remoteKey)

    const port = Number(new URL(pair.master.url).port)
    const target = sampleTarget({ key: remoteKey, session: sid, cwd: node.box.dir })

    const multiline = 'urgent line 1\n\nFile:\n/tmp/a.txt'
    const ok = await deliverUrgent({ target, prompt: multiline, port })
    expect(ok).toEqual({ ok: true })
    expect(node.box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([
      ['agent', 'prompt', 'p1', multiline],
    ])
    expect(node.proxy.requests).toContain(`POST /api/session/${sid}/urgent`)

    // Simulate an older node whose door does not allow /urgent (returns 404 not found).
    node.proxy.intercept = async (method, path) => {
      if (method === 'POST' && path.endsWith('/urgent')) return Response.json({ error: 'not found' }, { status: 404 })
      return null
    }
    const older = await deliverUrgent({ target, prompt: 'older node ping', port })
    expect(older).toEqual({ ok: false, queue: true, why: 'older node does not support --now' })

    // Link drops mid-request on /urgent -> nodeProxy returns 503 deliveryUnknown, deliverUrgent does NOT queue.
    node.proxy.intercept = async (method, path) => {
      if (method === 'POST' && path.endsWith('/urgent')) {
        await node.proxy.cut('drop')
        return new Response('', { status: 502 })
      }
      return null
    }
    const dropped = await deliverUrgent({ target, prompt: 'mid drop', port })
    expect(dropped).toMatchObject({ ok: false, queue: false })

    // Node is offline before sending -> nodeProxy reach() answers 503 notSent: true -> safe to queue.
    await pair.waitDevice('server-1', d => d.link?.state !== 'online')
    const offlineBeforeSend = await deliverUrgent({ target, prompt: 'already offline', port })
    expect(offlineBeforeSend).toEqual({ ok: false, queue: true, why: 'node server-1 is offline' })
  })

  test('deliverUrgent error classification and sleeper fallback', async () => {
    let calls = 0
    const sleeper = await deliverUrgent({
      target: sampleTarget({ sleeping: true }),
      prompt: 'wake me',
      port: 1,
      fetchFn: async () => {
        calls++
        return new Response('{}')
      },
    })
    expect(sleeper).toEqual({ ok: false, queue: true, why: 'session is asleep' })
    expect(calls).toBe(0)

    const target = sampleTarget()
    const connRefused = await deliverUrgent({
      target,
      prompt: 'hi',
      port: 1,
      fetchFn: async () => {
        throw Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' })
      },
    })
    expect(connRefused).toEqual({ ok: false, queue: true, why: 'board server unavailable' })

    const postSendDrop = await deliverUrgent({
      target,
      prompt: 'hi',
      port: 1,
      fetchFn: async () => {
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })
      },
    })
    expect(postSendDrop).toMatchObject({ ok: false, queue: false })

    const proxyOfflineAfterSend = await deliverUrgent({
      target,
      prompt: 'hi',
      port: 1,
      fetchFn: async () => Response.json({ error: 'node-offline', device: 'server-1' }, { status: 503 }),
    })
    expect(proxyOfflineAfterSend).toMatchObject({ ok: false, queue: false })

    const proxyOfflineBeforeSend = await deliverUrgent({
      target,
      prompt: 'hi',
      port: 1,
      fetchFn: async () => Response.json({ error: 'node-offline', device: 'server-1', notSent: true }, { status: 503 }),
    })
    expect(proxyOfflineBeforeSend).toEqual({ ok: false, queue: true, why: 'node server-1 is offline' })

    const server500 = await deliverUrgent({
      target,
      prompt: 'hi',
      port: 1,
      fetchFn: async () => Response.json({ error: 'boom' }, { status: 500 }),
    })
    expect(server500).toMatchObject({ ok: false, queue: false })
  })
})

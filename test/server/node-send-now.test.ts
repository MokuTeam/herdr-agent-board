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
    'pane send-text': { result: {} },
    'pane send-keys': { result: {} },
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

describe('POST /api/session/<key>/urgent (#1126)', () => {
  test('local working Claude session types via pane send-text + enter; draft refuses with 409', async () => {
    const box = await sandbox()
    const sid = '11111111-2222-4333-8444-555555555555'
    const panes: FakePane[] = [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: sid }, agent_status: 'working', cwd: box.dir },
    ]
    claudeHerdr(box, panes)
    const { url } = await serveBoard(box, { language: 'en' }, PAIR_ENV)
    await waitItem(url, sid)

    const ok = await fetch(`${url}/api/session/${sid}/urgent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: 'urgent local', session: sid, requestId: 'req-1' }),
    })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true })
    expect(box.calls().filter(c => c[0] === 'pane')).toEqual([
      ['pane', 'send-text', 'p1', 'urgent local'],
      ['pane', 'send-keys', 'p1', 'enter'],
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
    expect(box.calls().filter(c => c[0] === 'pane')).toHaveLength(2)
  })

  test('proxies urgent delivery to a node and falls back cleanly for an older node returning 404', async () => {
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
    const target: Target = {
      key: remoteKey,
      name: 'Node Worker',
      names: ['Node Worker'],
      session: sid,
      agent: 'claude',
      device: 'server-1',
      pane: 'p1',
      cwd: node.box.dir,
      sleeping: false,
      status: 'working',
      day: false,
      activity: 1,
      movedTo: null,
      movedAt: null,
    }

    const ok = await deliverUrgent({ target, prompt: 'urgent node ping', port })
    expect(ok).toEqual({ ok: true })
    expect(node.box.calls().filter(c => c[0] === 'pane')).toEqual([
      ['pane', 'send-text', 'p1', 'urgent node ping'],
      ['pane', 'send-keys', 'p1', 'enter'],
    ])
    expect(node.proxy.requests).toContain(`POST /api/session/${sid}/urgent`)

    // Simulate an older node whose door does not allow /urgent (returns 404 not found).
    node.proxy.intercept = async (method, path) => {
      if (method === 'POST' && path.endsWith('/urgent')) return Response.json({ error: 'not found' }, { status: 404 })
      return null
    }
    const older = await deliverUrgent({ target, prompt: 'older node ping', port })
    expect(older).toEqual({ ok: false, queue: true, why: 'older node does not support --now' })
  })
})

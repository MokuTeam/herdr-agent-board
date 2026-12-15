// End-to-end master + node test for #1289: a pane-less MokuPilot Codex day session running on a
// node is listed in `board agents` on both master and node, sends via `board send` without
// `--session`, and receives replies addressed to `@<node>:<id>` or its name in MokuPilot's inbox/.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'

const DAY = '01a279f4-3909-7e70-bc61-aea44d76877a'
const CHILD = '01a279f4-3909-7e70-bc61-aea44d76877b'
const MASTER_SID = '7a2b4c6d-0000-4000-8000-000000000010'

function writeCodexDay(box: Sandbox, session: string, cwd = 'C:\\Work', name = 'work-c0'): void {
  const home = box.env.HOME as string
  const dayDir = join(home, '.meeting-copilot', 'day', dayName(new Date()))
  mkdirSync(dayDir, { recursive: true })
  writeFileSync(
    join(dayDir, 'state.json'),
    JSON.stringify({
      provider: 'codex',
      model: 'gpt-5.4',
      cwd,
      name,
      mode: 'agent',
      fork_session: session,
      ended_at: null,
    }),
  )
  const sessDir = join(home, '.codex', 'sessions', '2026', '12', '15')
  mkdirSync(sessDir, { recursive: true })
  writeFileSync(
    join(sessDir, `rollout-2026-12-15T08-00-00-${session}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: session, cwd, source: 'cli' } })}\n`,
  )
}

function inbox(box: Sandbox): { from: string; text: string; at: number }[] {
  const dir = join(box.env.HOME as string, '.meeting-copilot', 'day', dayName(new Date()), 'inbox')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => /^\d{16}-[0-9a-f]{8}\.json$/.test(f))
    .sort()
    .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { from: string; text: string; at: number })
}

test('pane-less Codex day on a node: listed on master and node, sends without --session, receives @node:id replies', async () => {
  const pair = await nodePair({
    masterCfg: { scheduleTickSec: 0.2 },
    masterPanes: box => [
      {
        pane_id: 'm1',
        agent: 'claude',
        agent_session: { value: MASTER_SID },
        agent_status: 'idle',
        cwd: box.dir,
        terminal_title_stripped: 'MasterAgent',
      },
    ],
    panes: () => [],
    nodeCfg: () => ({ scheduleTickSec: 0.2 }),
    nodeSetup: (_id, box) => writeCodexDay(box, DAY),
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)

  boardConfig(pair.master.box, pair.master.url, { nodes: pair.masterConfig.nodes })
  boardConfig(node.box, node.url, { node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } })

  // Wait for master's board aggregate to carry the node's Codex day card.
  const deadline = Date.now() + 15_000
  const nodeItemKey = `@${node.id}:${DAY}`
  while (Date.now() < deadline) {
    const mb = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      stale: boolean
      items: { key: string }[]
    }
    if (!mb.stale && mb.items.some(i => i.key === nodeItemKey)) break
    await Bun.sleep(25)
  }

  // 1. Master `board agents` lists `@<node>:<DAY>` as codex on node.
  const masterAgents = await pair.master.box.run('cli', {
    args: ['agents'],
    env: { CLAUDE_CODE_SESSION_ID: MASTER_SID },
  }).exited
  expect(masterAgents.code).toBe(0)
  expect(masterAgents.stdout).toContain(`work-c0 [${DAY.slice(0, 8)}]`)
  expect(masterAgents.stdout).toContain(`codex  ·  node ${node.id}`)

  // 2. Node `board agents` from the pane-less Codex day shell marks it (this session).
  const nodeAgents = await node.box.run('cli', {
    args: ['agents'],
    env: { CODEX_THREAD_ID: DAY, HERDR_PANE_ID: '' },
  }).exited
  expect(nodeAgents.code).toBe(0)
  expect(nodeAgents.stdout).toContain(`work-c0 [${DAY.slice(0, 8)}]`)
  expect(nodeAgents.stdout).toContain('(this session)')

  // 3. Node `board send` from the pane-less Codex day shell (no --session) queues for MasterAgent.
  const sent = await node.box.run('cli', {
    args: ['send', 'MasterAgent', 'status from laptop codex day'],
    env: { CODEX_THREAD_ID: DAY, HERDR_PANE_ID: '' },
  }).exited
  expect(sent.code).toBe(0)
  expect(sent.stdout).toContain('ok · queued for MasterAgent')

  // 4. Node `board send` from a child or unconfirmed CODEX_THREAD_ID is refused.
  const childSent = await node.box.run('cli', {
    args: ['send', 'MasterAgent', 'should fail'],
    env: { CODEX_THREAD_ID: CHILD, HERDR_PANE_ID: '' },
  }).exited
  expect(childSent.code).toBe(1)
  expect(childSent.stderr).toContain('cannot tell which session this is')

  // 5. Master replies to `@<node>:<DAY>`: delivered through node-proxy to MokuPilot inbox once.
  const reply = await pair.master.box.run('cli', {
    args: ['send', nodeItemKey, 'reply to codex day'],
    env: { CLAUDE_CODE_SESSION_ID: MASTER_SID },
  }).exited
  expect(reply.code).toBe(0)
  expect(reply.stdout).toContain(`ok · queued for work-c0 [${DAY.slice(0, 8)}]`)

  const schedDir = join(pair.master.box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'schedule')
  for (const f of readdirSync(schedDir).filter(x => /^[0-9a-f]{6}\.json$/.test(x))) {
    const e = JSON.parse(readFileSync(join(schedDir, f), 'utf8')) as Record<string, unknown>
    if (e.key === nodeItemKey) writeFileSync(join(schedDir, f), JSON.stringify({ ...e, next: Date.now() - 1000 }))
  }
  for (let tries = 0; inbox(node.box).length < 1; tries++) {
    if (tries > 200) throw new Error('reply did not reach node Codex day inbox')
    await Bun.sleep(50)
  }
  const delivered = inbox(node.box)
  expect(delivered).toHaveLength(1)
  expect(delivered[0]?.text).toContain('reply to codex day')
  expect(node.box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([])

  // 6. Node /mcp with X-Board-Session: <DAY> sets CODEX_THREAD_ID (not CLAUDE_CODE_SESSION_ID) and sends.
  const mcpSend = await tool(
    node.url,
    'agents',
    { op: 'send', to: 'MasterAgent', message: 'via mcp' },
    { 'x-board-session': DAY },
  )
  expect(mcpSend, mcpSend.text).toMatchObject({ error: false })
  expect(mcpSend.text).toContain('ok · queued for MasterAgent')
}, 90_000)

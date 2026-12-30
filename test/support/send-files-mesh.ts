// Shared fake node mesh harness for #1035 cross-device send and thread file tests.
import { expect } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type FakePane, nodePair, PAIR_ENV, type PairNode } from './node-pair.ts'
import { type Sandbox, until } from './sandbox.ts'
import { SCREEN } from './sleeper-fixtures.ts'
import { stateFolder } from './tunnel-board.ts'

export const M1 = 'aaaaaaaa-1111-4111-8111-111111111111'
export const M2 = 'aaaaaaaa-2222-4222-8222-222222222222'
export const S1 = 'bbbbbbbb-1111-4111-8111-111111111111'
export const S1B = 'bbbbbbbb-2222-4222-8222-222222222222'
export const S2 = 'cccccccc-1111-4111-8111-111111111111'

const ENV = {
  ...PAIR_ENV,
  BOARD_NODE_KEPT_MS: '1500',
  BOARD_NODE_READ_MS: '6000',
  BOARD_NODE_SLOW_MS: '15000',
}

function writeConfig(box: Sandbox, cfg: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 2))
}

const portOf = (url: string): number => Number(new URL(url).port)

function herdrOf(box: Sandbox, panes: FakePane[]): void {
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent prompt': { result: {} },
    'agent read': { text: SCREEN },
  })
}

export const cli = (box: Sandbox, args: string[]) => box.run('cli', { args, env: {} }).exited

export function readSchedule(box: Sandbox): { id: string; key: string; text: string; attachments?: string[] }[] {
  const dir = join(stateFolder(box), 'schedule')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { id: string; key: string; text: string })
}

export function uploadedPathsFromText(text: string): string[] {
  const idx = text.search(/\n\nFiles?:\n/)
  expect(idx).toBeGreaterThan(-1)
  return text
    .slice(idx)
    .replace(/^\n\nFiles?:\n/, '')
    .split('\n')
    .filter(Boolean)
}

export async function setupMesh(restricted = false) {
  const policy = restricted ? { codexOnly: {} } : {}
  const pair = await nodePair({
    count: 2,
    env: ENV,
    masterCfg: { ...policy, threads: true, scheduleTickSec: 600 },
    panes: (id, box) =>
      id === 'server-1'
        ? [
            { pane_id: 'p1', agent: 'claude', agent_session: { value: S1 }, agent_status: 'idle', cwd: box.dir },
            { pane_id: 'p1b', agent: 'claude', agent_session: { value: S1B }, agent_status: 'idle', cwd: box.dir },
          ]
        : [{ pane_id: 'p2', agent: 'claude', agent_session: { value: S2 }, agent_status: 'idle', cwd: box.dir }],
    masterPanes: box => [
      { pane_id: 'm1', agent: 'claude', agent_session: { value: M1 }, agent_status: 'idle', cwd: box.dir },
      { pane_id: 'm2', agent: 'claude', agent_session: { value: M2 }, agent_status: 'idle', cwd: box.dir },
    ],
  })
  const [node1, node2] = pair.nodes as [PairNode, PairNode]
  herdrOf(node1.box, [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: S1 }, agent_status: 'idle', cwd: node1.box.dir },
    { pane_id: 'p1b', agent: 'claude', agent_session: { value: S1B }, agent_status: 'idle', cwd: node1.box.dir },
  ])
  herdrOf(node2.box, [
    { pane_id: 'p2', agent: 'claude', agent_session: { value: S2 }, agent_status: 'idle', cwd: node2.box.dir },
  ])
  writeConfig(node1.box, {
    ...policy,
    language: 'en',
    port: portOf(node1.url),
    node: { id: node1.id, port: node1.doorPort, workRoot: node1.box.dir },
  })
  writeConfig(node2.box, {
    language: 'en',
    port: portOf(node2.url),
    node: { id: node2.id, port: node2.doorPort, workRoot: node2.box.dir },
  })
  writeConfig(pair.master.box, { ...policy, language: 'en', port: portOf(pair.master.url), threads: true })
  await pair.waitDevice(node1.id, d => d.link?.state === 'online', 10_000)
  await pair.waitDevice(node2.id, d => d.link?.state === 'online', 10_000)
  for (const [box, sid] of [
    [pair.master.box, M1],
    [pair.master.box, M2],
    [node1.box, S1],
    [node1.box, S1B],
    [node2.box, S2],
  ] as const) {
    expect((await cli(box, ['cat', 'atlas', '--session', sid])).code).toBe(0)
  }
  await until(async () => {
    const payload = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
    const keys = new Set(payload.items.map(i => i.key))
    return (
      keys.has(M1) &&
      keys.has(M2) &&
      keys.has(`@${node1.id}:${S1}`) &&
      keys.has(`@${node1.id}:${S1B}`) &&
      keys.has(`@${node2.id}:${S2}`)
    )
  }, 10_000)
  return {
    pair,
    node1,
    node2,
    node1Uploads: join(stateFolder(node1.box), 'uploads'),
    node2Uploads: join(stateFolder(node2.box), 'uploads'),
    masterUploads: join(stateFolder(pair.master.box), 'uploads'),
  }
}

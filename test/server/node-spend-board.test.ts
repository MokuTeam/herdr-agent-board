// End-to-end tests (#1003): board spend and GET /api/spend add up every device on the master,
// report per-device lines (and offline/old nodes), deduplicate moved sessions, count archived
// sessions once, and relay/fallback cleanly from a node.
import { expect, test } from 'bun:test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { projectFolderName } from '../../src/core/resume.ts'
import type { SpendReport } from '../../src/core/spend.ts'
import { isSpendReport } from '../../web/src/models/spend.ts'
import { nodePair, PAIR_ENV, type PairNode } from '../support/node-pair.ts'
import { root, type Sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S_MASTER = 'a1b2c3d4-0000-4000-8000-000000000001'
const S_MOVED = 'e5f6a7b8-0000-4000-8000-000000000002'
const S_NODE1 = 'b9c068ec-0000-4000-8000-000000000003'
const S_NODE1_ARCH = 'c1d2e3f4-0000-4000-8000-000000000004'
const S_NODE2 = 'f1e2d3c4-0000-4000-8000-000000000005'

const configPath = (box: Sandbox): string =>
  join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')

function seedClaudeSpend(
  box: Sandbox,
  sid: string,
  name: string,
  day: string,
  inputTokens: number,
  outputTokens: number,
  lane: string,
  opts: { movedTo?: string; archived?: boolean; cwd?: string } = {},
): void {
  const cwd = opts.cwd ?? join(box.dir, lane)
  mkdirSync(cwd, { recursive: true })
  const projDir = join(box.env.HOME as string, '.claude', 'projects', projectFolderName(cwd))
  mkdirSync(projDir, { recursive: true })
  const file = join(projDir, `${sid}.jsonl`)
  writeFileSync(
    file,
    `${[
      JSON.stringify({ type: 'user', cwd, sessionId: sid, timestamp: `${day}T09:00:00Z`, message: { content: 'hi' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: `${day}T10:00:00Z`,
        message: {
          id: `msg-${sid}`,
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        },
      }),
    ].join('\n')}\n`,
  )
  mkdirSync(box.cards, { recursive: true })
  const now = Date.now()
  if (opts.movedTo) utimesSync(file, new Date(now), new Date(now))
  writeFileSync(
    join(box.cards, `${sid}.json`),
    JSON.stringify({
      key: sid,
      name,
      category: lane,
      ...(opts.movedTo && { moved: { to: opts.movedTo, cwd, at: now } }),
    }),
  )
  if (opts.archived) {
    const archDir = join(stateFolder(box), 'archive')
    mkdirSync(archDir, { recursive: true })
    writeFileSync(
      join(archDir, `${sid}.json`),
      JSON.stringify({
        key: sid,
        session: sid,
        name,
        category: lane,
        cwd,
        pane: '',
        agent: 'claude',
        state: 'archived',
        at: now,
      }),
    )
  }
}

async function runBoardCli(box: Sandbox, args: string[]) {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
    cwd: root,
    env: { ...box.env, ...PAIR_ENV },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: `${o}${e}`.trim() }
}

test('board spend adds up all devices on master, deduplicates moved sessions, names offline/old nodes, and relays/falls back on nodes (#1003)', async () => {
  const today = new Date().toISOString().slice(0, 10)
  const pair = await nodePair({
    count: 2,
    nodesCfg: { order: ['local', 'server-1', 'server-2'] },
    masterCfg: { time: { on: true, zone: 'UTC' } },
    nodeCfg: () => ({ time: { on: true, zone: 'UTC' } }),
    masterPanes: box => [
      {
        pane_id: 'wM:p1',
        agent: 'claude',
        agent_session: { value: S_MASTER },
        agent_status: 'idle',
        cwd: join(box.dir, 'atlas'),
      },
    ],
    panes: (id, box) =>
      id === 'server-1'
        ? [
            {
              pane_id: 'w1:p1',
              agent: 'claude',
              agent_session: { value: S_NODE1 },
              agent_status: 'idle',
              cwd: join(box.dir, 'atlas'),
            },
            {
              pane_id: 'w1:p2',
              agent: 'claude',
              agent_session: { value: S_MOVED },
              agent_status: 'idle',
              cwd: join(box.dir, 'atlas'),
            },
          ]
        : [
            {
              pane_id: 'w2:p1',
              agent: 'claude',
              agent_session: { value: S_NODE2 },
              agent_status: 'idle',
              cwd: join(box.dir, 'personal'),
            },
          ],
    masterSetup: box => {
      seedClaudeSpend(box, S_MASTER, 'master-alpha', today, 300, 200, 'atlas')
      seedClaudeSpend(box, S_MOVED, 'moved-sess', today, 250, 150, 'atlas', { movedTo: 'server-1' })
    },
    nodeSetup: (id, box) => {
      if (id === 'server-1') {
        seedClaudeSpend(box, S_NODE1, 'node1-alpha', today, 500, 200, 'atlas')
        seedClaudeSpend(box, S_MOVED, 'moved-sess', today, 600, 300, 'atlas')
        seedClaudeSpend(box, S_NODE1_ARCH, 'node1-archived', today, 200, 100, 'personal', { archived: true })
      } else {
        seedClaudeSpend(box, S_NODE2, 'node2-beta', today, 800, 300, 'personal')
      }
    },
  })

  const master = pair.master
  const n1 = pair.nodes[0] as PairNode
  const n2 = pair.nodes[1] as PairNode

  mkdirSync(dirname(configPath(master.box)), { recursive: true })
  writeFileSync(
    configPath(master.box),
    JSON.stringify({ ...pair.masterConfig, port: Number(new URL(master.url).port) }),
  )
  for (const n of [n1, n2]) {
    mkdirSync(dirname(configPath(n.box)), { recursive: true })
    writeFileSync(
      configPath(n.box),
      JSON.stringify({
        language: 'en',
        time: { on: true, zone: 'UTC' },
        port: Number(new URL(n.url).port),
        node: { id: n.id, port: n.doorPort, workRoot: n.box.dir },
      }),
    )
  }

  await pair.waitDevice('server-1', d => d.link?.state === 'online', 10_000)
  await pair.waitDevice('server-2', d => d.link?.state === 'online', 10_000)
  // Wait for master-relay stream on server-1 and server-2
  for (const n of [n1, n2]) {
    await until(async () => {
      n.proc.send('refresh')
      const b = (await (await fetch(`${n.url}/api/board`)).json()) as {
        stale?: boolean
        relayedDevices?: { master?: string }
      }
      return !b.stale && b.relayedDevices?.master === 'laptop'
    }, 10_000)
  }

  // 1. Master GET /api/spend sums laptop (500) + server-1 (700 + 900 + 300 = 1900) + server-2 (1100) = 3500
  const res = await fetch(`${master.url}/api/spend?day=${today}`)
  expect(res.status).toBe(200)
  const report = await res.json()
  expect(isSpendReport(report)).toBe(true)
  if (!isSpendReport(report)) throw new Error('expected SpendReport')
  expect(report.total.total).toBe(3500)
  expect(report.devices?.map(d => [d.id, d.status, d.counts?.total, d.sessions])).toEqual([
    ['laptop', 'ok', 500, 1],
    ['server-1', 'ok', 1900, 3],
    ['server-2', 'ok', 1100, 1],
  ])
  expect(report.sessions.filter(s => s.key.includes(S_MOVED))).toHaveLength(1)
  expect(report.sessions.find(s => s.key === `@server-1:${S_MOVED}`)?.counts.total).toBe(900)
  expect(report.sessions.find(s => s.key === `@server-1:${S_NODE1_ARCH}`)?.counts.total).toBe(300)

  // 2. Master CLI prints summed total + per-device lines
  const masterCli = await runBoardCli(master.box, ['spend', '--day', today])
  expect(masterCli.code, masterCli.out).toBe(0)
  expect(masterCli.out).toContain(`spend · ${today} · total 3.5k`)
  expect(masterCli.out).toContain('laptop · 500')
  expect(masterCli.out).toContain('server-1 · 1.9k')
  expect(masterCli.out).toContain('server-2 · 1.1k')

  // 3. Node CLI (server-1) asks master via relay and gets identical board-wide total
  const nodeCli = await runBoardCli(n1.box, ['spend', '--day', today, '--json'])
  expect(nodeCli.code, nodeCli.out).toBe(0)
  const nodeReport = JSON.parse(nodeCli.out) as SpendReport
  expect(nodeReport.total.total).toBe(3500)
  expect(nodeReport.devices?.map(d => [d.id, d.status, d.counts?.total])).toEqual([
    ['laptop', 'ok', 500],
    ['server-1', 'ok', 1900],
    ['server-2', 'ok', 1100],
  ])

  // 4. Old node (404 on /api/spend): master still succeeds and marks server-2 as old
  n2.proxy.intercept = async (method, path) => {
    if (method === 'GET' && path === '/api/spend') return Response.json({ error: 'not found' }, { status: 404 })
    return null
  }
  const oldCli = await runBoardCli(master.box, ['spend', '--day', today])
  expect(oldCli.code, oldCli.out).toBe(0)
  expect(oldCli.out).toContain(`spend · ${today} · total 2.4k`)
  expect(oldCli.out).toContain('server-2: not counted, too old')
  n2.proxy.intercept = null

  // 5. Offline node (cut drop): master names server-2 as offline; server-2 CLI falls back to local only
  await n2.proxy.cut('drop')
  await pair.waitDevice('server-2', d => d.link?.state === 'offline', 10_000)

  const offlineMasterCli = await runBoardCli(master.box, ['spend', '--day', today])
  expect(offlineMasterCli.code, offlineMasterCli.out).toBe(0)
  expect(offlineMasterCli.out).toContain(`spend · ${today} · total 2.4k`)
  expect(offlineMasterCli.out).toContain('server-2: not counted, offline')

  const offlineNodeText = await runBoardCli(n2.box, ['spend', '--day', today])
  expect(offlineNodeText.code, offlineNodeText.out).toBe(0)
  expect(offlineNodeText.out).toContain('note: local only: master is offline')
  expect(offlineNodeText.out).toContain(`spend · ${today} · total 1.1k`)

  const offlineNodeJson = await runBoardCli(n2.box, ['spend', '--day', today, '--json'])
  expect(offlineNodeJson.code, offlineNodeJson.out).toBe(0)
  const offlineParsed = JSON.parse(offlineNodeJson.out) as SpendReport
  expect(offlineParsed.localOnly).toBe(true)
  expect(offlineParsed.total.total).toBe(1100)
  expect(offlineParsed.sessions.every(s => !('movedTo' in s))).toBe(true)

  // Offline node web API: relayed GET /api/spend returns 503 node-master-offline, while &local=1 returns local spend
  const relayedOffRes = await fetch(`${n2.url}/api/spend?day=${today}`)
  expect(relayedOffRes.status).toBe(503)
  expect(await relayedOffRes.json()).toMatchObject({ ok: false, error: 'node-master-offline' })

  const localFallbackRes = await fetch(`${n2.url}/api/spend?day=${today}&local=1`)
  expect(localFallbackRes.status).toBe(200)
  const localFallbackReport = await localFallbackRes.json()
  expect(isSpendReport(localFallbackReport)).toBe(true)
  if (!isSpendReport(localFallbackReport)) throw new Error('expected SpendReport')
  expect(localFallbackReport.total.total).toBe(1100)
  expect('devices' in localFallbackReport).toBe(false)
  expect(localFallbackReport.sessions.every(s => !('movedTo' in s))).toBe(true)
}, 45_000)

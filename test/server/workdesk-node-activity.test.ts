import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { workdeskStore } from '../../src/adapters/workdesk-store.ts'
import { changeWorkerRoster, workerRoster } from '../../src/adapters/workdesk-worker-store.ts'
import { nodeKey } from '../../src/core/nodes.ts'
import { type WorkdeskTask, workdeskTask } from '../../src/core/workdesk.ts'
import { type FakePane, nodePair } from '../support/node-pair.ts'
import { root, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'
import { mcp, workdeskThreads } from '../support/workdesk-fixture.ts'

const master = '018f5280-4ef2-42e8-9b0f-4517daaf0d36'
const worker = '019474a6-a64c-76f9-8fe2-951c9a0786ea'
const local = '019474a6-a64c-76f9-8fe2-951c9a0786eb'
const pane = (sid: string, pane_id: string, agent_status: string, label?: string): FakePane => ({
  pane_id,
  agent: sid === worker ? 'claude' : 'codex',
  agent_session: { value: sid },
  agent_status,
  label,
})
const snapshotPath = '/api/node/workdesk-sessions'
const realAdapter = join(root, 'test/support/workdesk-roster-fixture.mjs')
const realSource = process.env.BOARD_TEST_WORKDESK_SOURCE
type Heartbeat = {
  topology?: {
    device_id: string
    masters: { session_id: string; name: string; task_ids: number[]; workers_active: number | null }[]
  }
  worker_activity?: {
    device_id: string
    observed_at: number
    workers: { task_id: number; assignment_id: string; revision: number; name: string; phase: string }[]
  }
}

test('node worker spawn reaches Workdesk MCP and clears its activity on stale or disconnected snapshots', async () => {
  const masterCfg: Record<string, unknown> = { threads: true }
  let read: () => Heartbeat[] = () => []
  let control: ((mode: string, arg?: string) => unknown) | undefined
  type Readback = {
    tasks: { id: number; workers: string[] }[]
    seen: { key: string; board: { worker_active_until?: number } }[]
    activity: { device_id: string; workers: { name: string; phase: string }[] }[]
    view: { devices: { id: string; tasks: unknown[] }[] }
  }
  const readBack = () => control?.('readback') as Readback
  let remoteTask: WorkdeskTask | undefined
  let localTask: WorkdeskTask | undefined
  const pair = await nodePair({
    masterCfg,
    nodesCfg: { lanes: 'all', order: ['local', 'server-1'] },
    masterEnv: { BOARD_TEST_WORKDESK_NODE_REFRESH_MS: '350' },
    panes: () => [pane(master, 'wA:p1', 'idle')],
    masterPanes: () => [pane(local, 'p-local', 'idle')],
    nodeCfg: () => ({ workdesk: false }),
    masterSetup(box) {
      const fake = mcp(box.dir)
      let workdesk = fake.config
      const fixtureRows = ['Remote master', 'Local master'].map((executor, index) => ({
        id: index + 1,
        key: `WORKDESK-${index + 1}`,
        title: 'Synthetic task',
        project: 'Workdesk',
        status: 'doing',
        executor,
        executor_model: 'codex',
        url: 'https://workdesk.invalid',
        description: '',
        acceptance: '',
        assignment_id: `018f5280-4ef2-42e8-9b0f-4517daaf0d3${index + 7}`,
        revision: 1,
      }))
      let rows: unknown[] = fixtureRows
      if (realSource) {
        const node = Bun.which('node')
        if (!node) throw new Error('The Workdesk fixture needs Node')
        const args = [realAdapter, realSource]
        control = (mode, arg) => {
          const result = Bun.spawnSync([node, ...args, mode, ...(arg ? [arg] : [])], { cwd: box.dir })
          if (result.exitCode !== 0) throw new Error(result.stderr.toString())
          return JSON.parse(result.stdout.toString())
        }
        rows = control('seed') as unknown[]
        const log = join(box.dir, 'stand-heartbeats.jsonl')
        read = () =>
          existsSync(log)
            ? readFileSync(log, 'utf8')
                .trim()
                .split('\n')
                .filter(Boolean)
                .map(line => JSON.parse(line).arguments)
            : []
        // withWorkdeskMcp inherits the Board's cwd; resolve the fixture files explicitly.
        workdesk = { ...workdesk, executable: node, args: [...args, 'serve', box.dir] }
      } else {
        fake.write({ tasks: fixtureRows, topology: true, workerActivity: true })
        read = () => fake.calls('board_heartbeat').map(call => call.params.arguments as Heartbeat)
      }
      masterCfg.workdesk = { ...workdesk, intervalSec: 120, topology: { deviceId: 'laptop' } }
      const db = openDb({ path: join(stateFolder(box), 'board.db') })
      if (!db) throw new Error('fixture database missing')
      try {
        const store = workdeskStore(db)
        for (const row of rows.map(workdeskTask)) {
          if (!row?.key || !row.assignment || !row.executor) throw new Error('invalid fixture assignment')
          const remote = row.executor === 'Remote master'
          const sid = remote ? master : local
          const holder = { key: remote ? nodeKey('server-1', sid) : sid, sid, name: row.executor, lane: 'board' }
          store.reserve(row.id, holder)
          store.handoff(row, holder, Date.now(), workdeskThreads)
          if (remote) remoteTask = row
          else {
            localTask = row
            changeWorkerRoster(db, sid, { op: 'complete' })
          }
        }
      } finally {
        db.close()
      }
    },
  })
  const node = pair.nodes[0]
  if (!node || !remoteTask?.key || !remoteTask.assignment || !localTask) throw new Error('missing fixtures')
  const task = remoteTask as WorkdeskTask & { key: string; assignment: NonNullable<WorkdeskTask['assignment']> }
  const name = `${task.key} · Worker с пробелом %`
  await pair.waitDevice(node.id, device => device.link?.state === 'online')
  const nodeConfig = join(String(node.box.env.APPDATA), 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(nodeConfig, { recursive: true })
  writeFileSync(
    join(nodeConfig, 'config.json'),
    JSON.stringify({
      port: Number(new URL(node.url).port),
      node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
      workdesk: false,
    }),
  )
  const activePane = pane(worker, 'wA:p9', 'working', name)
  const localHart = () => read().filter(entry => entry.topology?.device_id === 'laptop')
  const remoteHart = () => read().filter(entry => entry.worker_activity?.device_id === node.id)
  const env = { HERDR_PANE_ID: 'wA:p1', HERDR_WORKSPACE_ID: 'wA', CODEX_THREAD_ID: master }
  const spawnWorker = () =>
    Bun.spawn(
      [
        process.execPath,
        join(root, 'src/entrypoints/spawn-agent.ts'),
        '--name',
        name,
        '--cwd',
        node.box.dir,
        '--workdesk-worker',
        '--timeout-sec',
        '6',
      ],
      { cwd: root, env: { ...node.box.env, ...env, BOARD_TEST_PACE: '0.02' }, stderr: 'pipe', stdout: 'pipe' },
    )

  node.box.state({
    'api snapshot': {
      result: { snapshot: { panes: [pane(master, 'wA:p1', 'idle'), activePane], tabs: [], workspaces: [] } },
    },
    'agent get wA:p1': { result: { agent: pane(master, 'wA:p1', 'idle') } },
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { result: { pane: { ...activePane, agent_status: 'idle', tab_id: 'wA:t9' } } },
    'agent list': { result: { agents: [{ pane_id: 'wA:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: `Session renamed to: ${name}` },
    'pane send-keys': { result: null },
  })
  const db = openDb({ path: join(stateFolder(pair.master.box), 'board.db'), create: false })
  if (!db) throw new Error('missing fixture master DB')
  try {
    await until(() => localHart().length > 0 && remoteHart().length > 0, 5500)
    const initialLocalPulses = localHart().length
    const masterKey = nodeKey(node.id, master)
    const rounds = () =>
      db.db.query("SELECT 1 FROM sqlite_schema WHERE name='workdesk_worker_rounds'").get()
        ? db.db.query('SELECT * FROM workdesk_worker_rounds').all()
        : []
    expect(rounds()).toEqual([])
    const launched = spawnWorker()
    const [out, err, code] = await Promise.all([
      new Response(launched.stdout).text(),
      new Response(launched.stderr).text(),
      launched.exited,
    ])
    expect({ code, err }).toEqual({ code: 0, err: '' })
    expect(out).toContain('pane=wA:p9')
    const starts = (calls: string[][]) => calls.filter(args => args[0] === 'pane' && args[1] === 'run')
    expect(starts(node.box.calls())).toHaveLength(1)
    expect(starts(pair.master.box.calls())).toEqual([])
    const placed = await fetch(`${pair.master.url}/api/board`)
    expect(placed.ok).toBe(true)
    expect(await placed.json()).toMatchObject({ launches: [] })
    await until(() => remoteHart().at(-1)?.worker_activity?.workers[0]?.name === name, 5500)
    expect(rounds()).toEqual([
      {
        worker_sid: nodeKey(node.id, worker),
        task_id: task.id,
        assignment_id: task.assignment.id,
        revision: task.assignment.revision,
      },
    ])
    expect(workerRoster(db, masterKey)).toBeNull()
    expect(remoteHart().at(-1)?.worker_activity?.workers[0]).toMatchObject({
      task_id: task.id,
      assignment_id: task.assignment.id,
      revision: task.assignment.revision,
      name,
      phase: 'running',
    })
    expect((await node.box.run('cli', { args: ['workdesk', 'workers', 'complete'], env }).exited).code).toBe(0)
    expect(workerRoster(db, masterKey)).toEqual([nodeKey(node.id, worker)])
    await until(() => remoteHart().at(-1)?.topology?.masters[0]?.workers_active === 1, 5500)
    const localExpected = [{ session_id: local, name: 'Local master', task_ids: [localTask.id], workers_active: 0 }]
    expect(localHart().at(-1)?.topology?.masters).toEqual(localExpected)
    if (control) {
      // Static display names use Workdesk's existing coordinator action on the exact round.
      expect((control('name', name) as { workers: string[] }).workers).toEqual([name])
      const real = readBack()
      expect(real.tasks.find(item => item.id === task.id)?.workers).toEqual([name])
      expect(real.activity.find(item => item.device_id === node.id)?.workers[0]).toMatchObject({
        name,
        phase: 'running',
      })
      expect(real.seen.find(item => item.key === task.key)?.board.worker_active_until).toBeGreaterThan(Date.now())
      expect(real.view.devices.find(item => item.id === node.id)?.tasks[0]).toMatchObject({
        id: task.id,
        master: 'Remote master',
        master_workers: 1,
      })
    }

    const prior = remoteHart().length
    node.proxy.intercept = async (method, route, forward) => {
      if (method !== 'GET' || route !== snapshotPath) return null
      const res = await forward()
      return Response.json({ ...((await res.json()) as object), observedAt: Date.now() - 60_000 })
    }
    await until(() => remoteHart().length > prior && remoteHart().at(-1)?.worker_activity?.workers.length === 0, 6000)
    expect(remoteHart().at(-1)?.topology?.masters).toEqual([])
    expect(localHart().at(-1)?.topology?.masters).toEqual(localExpected)
    if (control) expect(readBack().seen.find(item => item.key === task.key)?.board.worker_active_until).toBeUndefined()
    node.proxy.intercept = null
    await until(() => remoteHart().at(-1)?.worker_activity?.workers[0]?.name === name, 6000)

    const beforeOffline = remoteHart().length
    await node.proxy.cut('drop')
    await until(
      () => remoteHart().length > beforeOffline && remoteHart().at(-1)?.worker_activity?.workers.length === 0,
      6500,
    )
    expect(localHart().at(-1)?.topology?.masters).toEqual(localExpected)
    expect(localHart().every(entry => entry.worker_activity === undefined)).toBe(true)
    expect(localHart()).toHaveLength(initialLocalPulses)
    if (control) expect(readBack().seen.find(item => item.key === task.key)?.board.worker_active_until).toBeUndefined()
    if (control)
      console.log('real Workdesk MCP and owner readback: worker name, activity, stale and disconnected revocation')
  } finally {
    db.close()
  }
}, 35_000)

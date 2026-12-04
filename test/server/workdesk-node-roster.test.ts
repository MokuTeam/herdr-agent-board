import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { appendEntry } from '../../src/adapters/work-thread-store.ts'
import { workdeskHandoffReader, workdeskStore } from '../../src/adapters/workdesk-store.ts'
import { workerRoster } from '../../src/adapters/workdesk-worker-store.ts'
import { nodeKey } from '../../src/core/nodes.ts'
import { nodePair, type PairNode, showPanes } from '../support/node-pair.ts'
import { stateFolder } from '../support/tunnel-board.ts'
import { workdeskThreads } from '../support/workdesk-fixture.ts'

const master = '018f5280-4ef2-42e8-9b0f-4517daaf0d36'
const worker = '019474a6-a64c-76f9-8fe2-951c9a0786ea'
const path = '/api/node/workdesk-sessions'
const owner = { kind: 'owner' } as const
const pane = (sid: string, pane_id: string) => ({
  pane_id,
  agent: 'codex',
  agent_session: { value: sid },
  agent_status: 'idle',
})
const panes = () => [pane(master, 'p1'), pane(worker, 'p2')]

async function call(node: PairNode, argv: string[], session = master) {
  const response = await fetch(`${node.url}/api/node/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ cmd: 'workdesk', argv, session }),
  })
  expect(response.status).toBe(200)
  return response.json() as Promise<{ state: string; code: number; err: string[] }>
}

test('a Workdesk roster write binds to the authenticated node, unique fresh SID and exact open handoff', async () => {
  const pair = await nodePair({
    count: 2,
    masterCfg: { threads: true, workdesk: { executable: '/usr/bin/false', topology: { deviceId: 'laptop' } } },
    nodeCfg: () => ({ workdesk: false }),
    panes,
    masterSetup(box) {
      const db = openDb({ path: join(stateFolder(box), 'board.db') })
      if (!db) throw new Error('fixture database unavailable')
      try {
        const store = workdeskStore(db)
        const target = { key: nodeKey('server-1', master), name: 'Master с пробелом %', lane: 'board' }
        store.reserve(7, target)
        store.handoff(
          {
            id: 7,
            title: 'Fixture',
            project: 'Board',
            description: '',
            acceptance: '',
            url: 'https://workdesk.invalid/#tasks/7',
            executor: target.name,
            executor_model: 'codex',
            status: 'doing',
          },
          target,
          Date.now(),
          workdeskThreads,
        )
      } finally {
        db.close()
      }
    },
  })
  const [one, two] = pair.nodes
  if (!one || !two) throw new Error('fixture nodes unavailable')
  await Promise.all(pair.nodes.map(node => pair.waitDevice(node.id, device => device.link?.state === 'online')))
  const db = openDb({ path: join(stateFolder(pair.master.box), 'board.db'), create: false })
  if (!db) throw new Error('fixture database unavailable')
  try {
    const dir = join(String(one.box.env.APPDATA), 'herdr', 'plugins', 'config', 'agent-board')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        port: Number(new URL(one.url).port),
        node: { id: one.id, port: one.doorPort, workRoot: one.box.dir },
        workdesk: false,
      }),
    )
    const callFromCLI = (args: string[]) =>
      one.box.run('cli', {
        args: ['workdesk', 'workers', ...args],
        env: { HERDR_PANE_ID: 'p1', CODEX_THREAD_ID: master },
      }).exited
    one.box.state({
      'api snapshot': { result: { snapshot: { panes: panes(), tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: pane(master, 'p1') } },
    })
    expect(await callFromCLI(['link', worker])).toMatchObject({ code: 0, stderr: '' })
    expect(await callFromCLI(['complete'])).toMatchObject({ code: 0, stderr: '' })
    const scoped = nodeKey(one.id, master)
    const scopedWorker = nodeKey(one.id, worker)
    expect(workerRoster(db, scoped)).toEqual([scopedWorker])
    expect(workerRoster(db, master)).toBeNull()
    expect(workerRoster(db, nodeKey(two.id, master))).toBeNull()
    const audit = () =>
      db.db
        .query<{ after: string }, []>("SELECT after FROM journal WHERE store='workdesk workers' ORDER BY seq")
        .all()
        .map(row => JSON.parse(row.after))
    expect(audit()).toEqual([
      { device: one.id, claimedSid: master, op: 'link', worker: scopedWorker },
      { device: one.id, claimedSid: master, op: 'complete' },
    ])

    expect(await call(two, ['workers', 'incomplete'])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('handoff')],
    })
    expect(await call(one, ['workers', 'incomplete'], worker)).toMatchObject({
      code: 1,
      err: [expect.stringContaining('handoff')],
    })
    one.proxy.intercept = async (method, route, forward) => {
      if (method !== 'GET' || route !== path) return null
      const response = await forward()
      const body = (await response.json()) as Record<string, unknown>
      return Response.json({ ...body, observedAt: Date.now() - 60_000 })
    }
    expect(await call(one, ['workers', 'incomplete'])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('fresh')],
    })
    one.proxy.intercept = null
    showPanes(one.box, [...panes(), pane(master, 'p3')])
    expect(await call(one, ['workers', 'incomplete'])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('not unique')],
    })
    showPanes(one.box, [...panes(), pane(worker, 'p3')])
    expect(await call(one, ['workers', 'link', worker])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('worker SID')],
    })
    showPanes(one.box, panes())

    const thread = workdeskHandoffReader(db)(7)?.thread_id
    if (!thread) throw new Error('fixture handoff unavailable')
    db.write('fixture', tx =>
      appendEntry(tx, thread, {
        type: 'system',
        at: Date.now(),
        author: owner,
        set: { assignee: { kind: 'session', key: scoped, name: 'Different executor' } },
      }),
    )
    expect(await call(one, ['workers', 'incomplete'])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('handoff')],
    })
    db.write('fixture', tx =>
      appendEntry(tx, thread, {
        type: 'system',
        at: Date.now(),
        author: owner,
        set: { status: 'done', assignee: { kind: 'session', key: scoped, name: 'Master с пробелом %' } },
      }),
    )
    expect(await call(one, ['workers', 'incomplete'])).toMatchObject({
      code: 1,
      err: [expect.stringContaining('handoff')],
    })
    expect(workerRoster(db, scoped)).toEqual([scopedWorker])
    expect(audit()).toHaveLength(2)
    expect(one.proxy.requests).toContain(`GET ${path}`)
    expect(two.proxy.requests).toContain(`GET ${path}`)
  } finally {
    db.close()
  }
}, 30_000)

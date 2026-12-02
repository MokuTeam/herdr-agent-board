import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { workdeskStore } from '../../src/adapters/workdesk-store.ts'
import { changeWorkerRoster } from '../../src/adapters/workdesk-worker-store.ts'
import { nodeKey } from '../../src/core/nodes.ts'
import { WORKDESK_NODE_REMINDER } from '../../src/core/workdesk-node-reminder.ts'
import { type FakePane, nodePair } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'
import {
  asleepInFile,
  boardOnPath,
  herdrAsleep,
  projectDir,
  SCREEN,
  SID,
  stateDir,
  transcript,
} from '../support/sleeper-fixtures.ts'
import { stateFolder } from '../support/tunnel-board.ts'
import { mcp, task, workdeskThreads } from '../support/workdesk-fixture.ts'

const worker = '019474a6-a64c-76f9-8fe2-951c9a0786ea'
const label = 'BOARD-24 · Worker с пробелами %'
const pane = (sid: string, pane_id: string, agent_status: string, name: string): FakePane => ({
  pane_id,
  terminal_id: `term-${pane_id}`,
  agent: 'claude',
  agent_session: { value: sid },
  agent_status,
  label: name,
})

for (const scenario of ['finish', 'wake', 'ambiguous after wake'] as const) {
  test(`scoped Workdesk reminder on two nodes: ${scenario}`, async () => {
    const sleeper = scenario !== 'finish'
    const ambiguous = scenario === 'ambiguous after wake'
    const masterCfg: Record<string, unknown> = { scheduleTickSec: 0.2 }
    const pair = await nodePair({
      count: 2,
      masterCfg,
      panes: () => [pane(worker, 'p2', 'working', label), pane(SID, 'p1', 'idle', 'Report')],
      nodeCfg: () => ({ wake: false }),
      nodeSetup(_id, box) {
        Object.assign(box.env, boardOnPath(box))
      },
      masterSetup(box) {
        const fixture = mcp(box.dir)
        masterCfg.workdesk = { ...fixture.config, topology: { deviceId: 'mac' } }
        const db = openDb({ path: join(stateFolder(box), 'board.db') })
        if (!db) throw new Error('test DB unavailable')
        try {
          const owner = { key: nodeKey('server-1', SID), sid: SID, name: 'Report', lane: 'board' }
          const store = workdeskStore(db)
          store.reserve(24, owner)
          store.handoff(
            { ...task(24), key: 'BOARD-24', status: 'doing', executor: owner.name, executor_model: 'codex' },
            owner,
            Date.now(),
            workdeskThreads,
          )
          changeWorkerRoster(db, owner.key, { op: 'link', worker: nodeKey('server-1', worker) })
        } finally {
          db.close()
        }
      },
    })
    const [bound, foreign] = pair.nodes
    if (!bound || !foreign) throw new Error('missing fixture nodes')
    const requests = (node: typeof bound, op: string) =>
      node.proxy.received.filter(q => q.request.endsWith(WORKDESK_NODE_REMINDER) && JSON.parse(q.body).op === op)
    const prompts = (node: typeof bound) => node.box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')
    const wakes = (node: typeof bound) => node.box.calls().filter(c => c[0] === 'pane' && c[1] === 'run')
    await pair.waitDevice(bound.id, device => device.link?.state === 'online')
    await pair.waitDevice(foreign.id, device => device.link?.state === 'online')
    const events = join(stateFolder(pair.master.box), 'board-events.db')
    const running = () => {
      if (!existsSync(events)) return null
      const db = new Database(events, { readonly: true })
      try {
        db.exec('PRAGMA busy_timeout = 100')
        if (!db.query("SELECT 1 FROM sqlite_schema WHERE name='workdesk_worker_phases'").get()) return null
        return db
          .query<{ phase: string }, [string]>('SELECT phase FROM workdesk_worker_phases WHERE sid = ?')
          .get(nodeKey(bound.id, worker))
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return null
        throw error
      } finally {
        db.close()
      }
    }
    await until(() => running()?.phase === 'running', 7_000)
    const otherPane = pane(worker, 'p2', 'idle', label)
    const masterPane = pane(SID, 'p1', 'idle', 'Report')
    const snap = (...panes: object[]) => ({ result: { snapshot: { panes, tabs: [], workspaces: [] } } })
    const read = { 'agent read': { text: SCREEN }, 'agent prompt': { result: {} } }
    foreign.box.state({ 'api snapshot': snap(masterPane, otherPane), ...read })
    if (sleeper) {
      const cwd = projectDir(bound.box)
      const home = join(bound.box.env.HOME ?? '', '.claude')
      const row = { session: SID, name: 'Report', cwd, profileDir: home, seen_at: Date.now(), slept_at: Date.now() }
      asleepInFile(bound.box, { cwd, profileDir: home })
      transcript(home, cwd)
      mkdirSync(stateDir(bound.box), { recursive: true })
      writeFileSync(
        join(stateDir(bound.box), 'wake-sessions.json'),
        JSON.stringify({
          p1: row,
          p2: { ...row, session: worker, name: label },
        }),
      )
      const shell = { pane_id: 'p1', terminal_id: 'term-p1', cwd }
      const sleepingWorker = { pane_id: 'p2', terminal_id: 'term-p2', cwd }
      herdrAsleep(bound.box, cwd, {
        shell: process.platform === 'win32' ? 'pwsh.exe' : 'zsh',
        extra: {
          'api snapshot': {
            ...snap(shell, sleepingWorker),
            until: ['pane run'],
            // biome-ignore lint/suspicious/noThenProperty: fake herdr changes state on resume
            then: snap(
              { ...masterPane, cwd },
              sleepingWorker,
              ...(ambiguous ? [{ ...masterPane, pane_id: 'p4' }] : []),
            ),
          },
        },
      })
    } else {
      bound.box.state({
        'api snapshot': snap(masterPane, otherPane),
        'agent get p1': { result: { agent: masterPane } },
        ...read,
      })
    }

    const completed = () => (ambiguous ? wakes(bound).length === 1 : prompts(bound).length === 1)
    await until(completed, 12_000).catch(error => {
      throw new Error(
        JSON.stringify({
          deliveries: requests(bound, 'deliver').length,
          wakes: requests(bound, 'wake').length,
          calls: bound.box.calls().slice(-15),
        }),
        { cause: error },
      )
    })
    if (!ambiguous) {
      expect(requests(bound, 'deliver').map(q => JSON.parse(q.body).master)).toEqual([nodeKey(bound.id, SID)])
      expect(prompts(bound).map(call => call[2])).toEqual(['p1'])
      expect(prompts(bound)[0]?.[3]).toContain('BOARD-24')
    }
    expect(wakes(bound)).toHaveLength(sleeper ? 1 : 0)
    expect(requests(bound, 'wake')).toHaveLength(sleeper ? 1 : 0)
    if (sleeper) expect(wakes(bound)[0]?.join(' ')).toContain(SID)
    const observeCount = requests(bound, 'observe').length
    await until(() => requests(bound, 'observe').length > observeCount + 1)
    expect(requests(bound, 'deliver')).toHaveLength(ambiguous ? 0 : 1)
    expect(prompts(bound)).toHaveLength(ambiguous ? 0 : 1)
    expect(requests(foreign, 'deliver')).toEqual([])
    expect(wakes(foreign)).toEqual([])
    expect(prompts(foreign)).toEqual([])
  }, 30_000)
}

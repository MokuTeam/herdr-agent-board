// Offline node hold (#695): master schedule entries for a session on an offline node wait
// without counting against scheduleWaitMin, deliver in order with lateness or cron collapse when
// the node comes back, and end immediately as missed on revoke, forget, or gone session. A board
// without `nodes` and local sessions behave as before.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { messageEntry, targetsOf } from '../../src/core/agent-send.ts'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { NOTIFY_BY } from '../../src/core/work-threads.ts'
import { createNodeProxy } from '../../src/server/routes/node-proxy.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import { startScheduler } from '../../src/services/scheduler.ts'
import { serveBoard } from '../support/board-server.ts'
import { DEAD_MS, nodePair, PAIR_ENV, type Pair, showPanes } from '../support/node-pair.ts'
import { enterSandbox, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { asleepInFile, herdrAsleep, projectDir, SID } from '../support/sleeper-fixtures.ts'
import { stateFolder } from '../support/tunnel-board.ts'

setDefaultTimeout(30_000)

const S1 = '@server-1:s-server-1'

const configPath = (box: Sandbox): string =>
  join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')

function writeDiskConfig(box: Sandbox, value: Record<string, unknown>): void {
  const path = configPath(box)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ language: 'en', wakeUrl: '', port: 9, ...value }, null, 2))
}

function nodeHerdr(box: Sandbox, status: 'idle' | 'working' | 'blocked' = 'idle'): void {
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            {
              pane_id: 'p1',
              agent: 'claude',
              agent_session: { value: 's-server-1' },
              agent_status: status,
              cwd: box.dir,
            },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
    'agent get': {
      result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: 's-server-1' } } },
    },
    'agent read': { text: `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ? for shortcuts` },
    'agent prompt': { result: {} },
  })
}

function putEntry(box: Sandbox, entry: Record<string, unknown>): string {
  const dir = join(stateFolder(box), 'schedule')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${entry.id}.json`)
  writeFileSync(file, JSON.stringify({ key: S1, name: 's-server-1', created: Date.now(), ...entry }))
  return file
}

const readEntry = (box: Sandbox, id: string): Record<string, unknown> | null => {
  const file = join(stateFolder(box), 'schedule', `${id}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null
}

const readRuns = (box: Sandbox): Record<string, unknown>[] => {
  const file = join(stateFolder(box), 'schedule', 'log.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l) as Record<string, unknown>)
}

const prompts = (box: Sandbox): string[] =>
  box
    .calls()
    .filter(c => c[0] === 'agent' && c[1] === 'prompt')
    .map(c => c[3] as string)

async function boardJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${url}/api/board`)
  if (!res.ok) throw new Error(`GET /api/board: ${res.status}`)
  return (await res.json()) as Record<string, unknown>
}

async function waitOnline(pair: Pair): Promise<void> {
  await pair.waitDevice('server-1', d => d.link?.state === 'online' && d.payloadAt !== null, 15_000)
  await until(async () => {
    const b = await boardJson(pair.master.url)
    return ((b.items as { key: string }[]) ?? []).some(i => i.key === S1)
  }, 15_000)
}

describe('offline node hold (#695)', () => {
  test('entries held past scheduleWaitMin deliver in order with lateness and show per device', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 0.01 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)
    nodeHerdr(node.box, 'idle')

    const port = Number(new URL(pair.master.url).port)
    writeDiskConfig(pair.master.box, {
      port,
      nodes: {
        id: 'laptop',
        devices: { 'server-1': { link: { kind: 'direct', url: `http://127.0.0.1:${node.proxy.port}` } } },
      },
    })

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const now = Date.now()
    putEntry(pair.master.box, { id: 'a00001', text: 'first offline', at: now - 5 * 60_000, next: now - 5 * 60_000 })
    putEntry(pair.master.box, { id: 'a00002', text: 'second offline', at: now - 3 * 60_000, next: now - 3 * 60_000 })
    putEntry(pair.master.box, {
      id: 'a00003',
      idle: true,
      text: 'third notice',
      at: now - 60_000,
      next: now - 60_000,
      from: { key: 'pane-m', name: 'atlas' },
      replyBy: 'board',
      replyTo: 'atlas [12345678]',
    })

    await until(() => readEntry(pair.master.box, 'a00003')?.why === 'node-offline', 10_000)
    // Longer than scheduleWaitMin (0.01 min = 600 ms): must stay held, never expire.
    await Bun.sleep(1500)
    for (const id of ['a00001', 'a00002', 'a00003']) {
      const e = readEntry(pair.master.box, id)
      expect(e?.why).toBe('node-offline')
      expect(e?.waited).toBeUndefined()
    }
    expect(readRuns(pair.master.box)).toEqual([])
    expect(prompts(node.box)).toEqual([])

    const bHeld = await boardJson(pair.master.url)
    const devBoard = (bHeld.devices as { id: string; held?: number }[]).find(d => d.id === 'server-1')
    const localBoard = (bHeld.devices as { id: string; held?: number }[]).find(d => d.id === 'local')
    expect(devBoard?.held).toBe(3)
    expect(localBoard?.held).toBeUndefined()

    const devRoute = (await pair.devices()).find(d => d.id === 'server-1')
    expect(devRoute?.held).toBe(3)

    const cli = await pair.master.box.run('cli', { args: ['nodes'], env: {} }).exited
    expect(cli.code).toBe(0)
    expect(cli.stdout).toContain('· 3 held')

    node.proxy.restore()
    await until(() => prompts(node.box).length === 3 && readRuns(pair.master.box).length === 3, 15_000)
    const sent = prompts(node.box)
    expect(sent[0]).toMatch(/^\[board reminder; 5 min late, due .+\] first offline$/)
    expect(sent[1]).toMatch(/^\[board reminder; 3 min late, due .+\] second offline$/)
    expect(sent[2]).toMatch(
      /^\[board reminder from atlas; answer with board send "atlas \[12345678\]" "<your answer>"\] third notice$/,
    )
    for (const id of ['a00001', 'a00002', 'a00003']) expect(readEntry(pair.master.box, id)).toBeNull()
    expect(readRuns(pair.master.box).every(r => r.result === 'sent')).toBe(true)

    await until(async () => {
      const bAfter = await boardJson(pair.master.url)
      return (bAfter.devices as { id: string; held?: number }[]).find(d => d.id === 'server-1')?.held === undefined
    }, 10_000)
    expect((await pair.devices()).find(d => d.id === 'server-1')?.held).toBeUndefined()
  }, 60_000)

  test('cron entry held past scheduleWaitMin collapses missed runs into one on return', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 0.01 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)
    nodeHerdr(node.box, 'idle')

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const top = new Date()
    top.setSeconds(0, 0)
    const dueAt = top.getTime() - 4 * 60_000
    putEntry(pair.master.box, { id: 'c00001', text: 'hourly ping', cron: '* * * * *', next: dueAt })

    await until(() => readEntry(pair.master.box, 'c00001')?.why === 'node-offline', 10_000)
    await Bun.sleep(1500)
    expect(readEntry(pair.master.box, 'c00001')?.why).toBe('node-offline')
    expect(readRuns(pair.master.box)).toEqual([])

    node.proxy.restore()
    await until(() => prompts(node.box).length === 1 && readRuns(pair.master.box).length === 1, 15_000)
    expect(prompts(node.box)[0]).toMatch(
      /^\[board schedule c00001: \* \* \* \* \*; \d+ runs since .+, sent once\] hourly ping$/,
    )
    const after = readEntry(pair.master.box, 'c00001')
    expect(after).not.toBeNull()
    expect(Number(after?.next)).toBeGreaterThan(Date.now())
    expect(after?.runs).toBe(1)
    expect(after?.why).toBeUndefined()
  }, 60_000)

  test('held idle entry waits for working session after return without counting offline time', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 0.03 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const now = Date.now()
    putEntry(pair.master.box, { id: 'b00002', idle: true, text: 'wait until free', at: now - 1000, next: now - 1000 })
    await until(() => readEntry(pair.master.box, 'b00002')?.why === 'node-offline', 10_000)
    await Bun.sleep(2200)
    expect(readEntry(pair.master.box, 'b00002')?.why).toBe('node-offline')

    nodeHerdr(node.box, 'working')
    node.proc.send('refresh')
    await until(async () => {
      const b = await boardJson(node.url)
      return ((b.items as { key: string; status?: string }[]) ?? []).some(
        i => i.key === 's-server-1' && i.status === 'working',
      )
    }, 10_000)

    node.proxy.restore()
    await until(() => readEntry(pair.master.box, 'b00002')?.why === 'busy', 15_000)
    expect(prompts(node.box)).toEqual([])

    nodeHerdr(node.box, 'idle')
    node.proc.send('refresh')
    await until(() => prompts(node.box).length === 1 && readRuns(pair.master.box).length === 1, 15_000)
    expect(prompts(node.box)[0]).toContain('wait until free')
    expect(readRuns(pair.master.box)[0]?.result).toBe('sent')
  }, 60_000)

  test('an offline device is not a stuck session, however long; a dialog there once it is back is (#1389)', async () => {
    const pair = await nodePair({
      masterPanes: box => [
        { pane_id: 'm1', agent: 'claude', agent_session: { value: 's-master' }, agent_status: 'idle', cwd: box.dir },
      ],
      masterCfg: { scheduleTickSec: 0.2 },
      masterEnv: { BOARD_STUCK_MS: '600' },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)
    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const now = Date.now()
    const from = { key: 's-master', name: 'Sender' }
    // One after the other: once the node is back only the first is tried, the second waits behind it.
    const at = now - 1000
    putEntry(pair.master.box, { id: 'f00001', idle: true, text: 'one', at, next: at, created: at - 2000, from })
    putEntry(pair.master.box, { id: 'f00002', idle: true, text: 'two', at, next: at, created: at - 1000, from })
    await until(() => readEntry(pair.master.box, 'f00002')?.why === 'node-offline', 10_000)
    await Bun.sleep(1800)
    const lines = (): string[] =>
      readdirSync(join(stateFolder(pair.master.box), 'schedule'))
        .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
        .map(n => readEntry(pair.master.box, n.slice(0, 6)))
        .filter(e => e?.key === 's-master')
        .map(e => String(e?.text))
    expect(lines()).toEqual([])
    expect(readEntry(pair.master.box, 'f00001')?.stuckSince).toBeUndefined()

    nodeHerdr(node.box, 'blocked')
    node.proc.send('refresh')
    node.proxy.restore()
    await until(() => readEntry(pair.master.box, 'f00001')?.stuck === true, 15_000)
    expect(readEntry(pair.master.box, 'f00001')).toMatchObject({ stuckWhy: 'dialog', stuckTold: ['s-master'] })
    // For the card too: it waits for the session now, not for the device.
    await until(() => readEntry(pair.master.box, 'f00002')?.stuck === true)
    expect(readEntry(pair.master.box, 'f00002')?.why).toBeUndefined()
    // Waiting for its reader, or typed in already.
    const said = (): string[] => [...lines(), ...prompts(pair.master.box)]
    await until(() => said().length > 0)
    expect(lines().length).toBeLessThanOrEqual(1)
    expect(said()[0]).toMatch(
      /does not take what is due for it: 2 entries wait since .+\. A dialog is open in its terminal\. What is not taken after 4 h is given up$/,
    )
  }, 60_000)

  test('a sleeping session of a node: told at once only on the node’s word that its wake ran and failed (#1389)', async () => {
    const key = `@server-1:${SID}`
    const pair = await nodePair({
      masterPanes: box => [
        { pane_id: 'm1', agent: 'claude', agent_session: { value: 's-master' }, agent_status: 'idle', cwd: box.dir },
      ],
      masterCfg: { scheduleTickSec: 0.2 },
      // Asleep there, its transcript gone: the node may not wake it.
      nodeSetup: (_id, box) => {
        const cwd = projectDir(box)
        asleepInFile(box, { cwd, profileDir: join(box.env.HOME as string, '.claude') })
      },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    herdrAsleep(node.box, projectDir(node.box))
    node.proc.send('refresh')
    await until(async () => {
      const b = await boardJson(pair.master.url)
      return ((b.items as { key: string; sleeping?: boolean }[]) ?? []).some(i => i.key === key && i.sleeping)
    }, 15_000)

    const asked = (): number => node.proxy.requests.filter(r => r.endsWith(`/api/session/${SID}/message`)).length
    const answer = async (body: Record<string, unknown>): Promise<void> => {
      node.proxy.intercept = async (_method, path) =>
        path.endsWith('/message') ? Response.json(body, { status: 409 }) : null
      const before = asked()
      await until(() => asked() >= before + 3, 10_000)
    }
    const from = { key: 's-master', name: 'Sender' }
    node.proxy.intercept = async (_method, path) =>
      path.endsWith('/message') ? new Response('', { status: 500 }) : null
    putEntry(pair.master.box, { id: 'f10001', key, text: 'one', next: Date.now() - 1000, from })
    // No turn to start there, herdr not answering, another message on its way or an older node: a wait.
    await answer({ ok: false, wakeBusy: true, error: 'gave up after 40 s' })
    await answer({ ok: false, herdrDown: true, error: 'herdr timed out' })
    await answer({ ok: false, error: 'another message is on its way' })
    expect(readEntry(pair.master.box, 'f10001')).toMatchObject({ stuckWhy: 'node' })
    expect(readEntry(pair.master.box, 'f10001')?.stuck).toBeUndefined()
    // The node itself, which refuses the wake for good.
    node.proxy.intercept = null
    await until(() => readEntry(pair.master.box, 'f10001')?.stuck === true, 15_000)
    expect(readEntry(pair.master.box, 'f10001')).toMatchObject({ stuckTold: ['s-master'] })
    expect(String(readEntry(pair.master.box, 'f10001')?.stuckWhy)).toContain('Report')
  }, 60_000)

  test('revoking a device ends held entries immediately as missed with node-revoked', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 60 },
      masterSetup: box =>
        writeDiskConfig(box, {
          nodes: { id: 'laptop', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
        }),
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const now = Date.now()
    putEntry(pair.master.box, { id: 'd00001', text: 'one-off', at: now - 1000, next: now - 1000 })
    putEntry(pair.master.box, { id: 'd00002', text: 'cron', cron: '* * * * *', next: now - 1000 })
    // Its session was stuck before the device went, and its sender's line waits still (#1389).
    const told = { stuck: true, stuckSince: now - 5000, stuckFor: 4000, stuckWhy: 'dialog', stuckTold: ['s-away'] }
    const from = { key: 's-away', name: 'Away' }
    putEntry(pair.master.box, { id: 'd00003', text: 'told', at: now - 1000, next: now - 1000, from, ...told })
    const line = { key: 's-away', name: 'Away', text: 'it waits', alert: true, about: S1, noWake: true, idle: true }
    putEntry(pair.master.box, { id: 'd00004', at: now, next: now, ...line })
    await until(
      () =>
        readEntry(pair.master.box, 'd00001')?.why === 'node-offline' &&
        readEntry(pair.master.box, 'd00002')?.why === 'node-offline' &&
        readEntry(pair.master.box, 'd00003')?.why === 'node-offline',
      10_000,
    )

    const res = await fetch(`${pair.master.url}/api/nodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'revoke', id: 'server-1' }),
    })
    expect(res.status).toBe(200)

    await until(() => readRuns(pair.master.box).length === 3, 10_000)
    expect(readEntry(pair.master.box, 'd00001')).toBeNull()
    expect(readEntry(pair.master.box, 'd00002')).toBeNull()
    expect(
      readRuns(pair.master.box)
        .map(r => [r.id, r.result, r.why])
        .sort(),
    ).toEqual([
      ['d00001', 'missed', 'node-revoked'],
      ['d00002', 'missed', 'node-revoked'],
      ['d00003', 'missed', 'node-revoked'],
    ])
    expect(readEntry(pair.master.box, 'd00004')).toMatchObject({ gaveUp: { n: 1 } })
  }, 60_000)

  test('session gone after node returns ends held entry as missed with gone', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 60 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const now = Date.now()
    putEntry(pair.master.box, { id: 'e00001', text: 'gone session', at: now - 1000, next: now - 1000 })
    await until(() => readEntry(pair.master.box, 'e00001')?.why === 'node-offline', 10_000)

    showPanes(node.box, [])
    node.proc.send('refresh')
    await until(async () => {
      const b = await boardJson(node.url)
      return ((b.items as unknown[]) ?? []).length === 0
    }, 10_000)

    node.proxy.restore()
    await until(() => readRuns(pair.master.box).length === 1, 15_000)
    expect(readEntry(pair.master.box, 'e00001')).toBeNull()
    expect(readRuns(pair.master.box)[0]).toMatchObject({ id: 'e00001', result: 'missed', why: 'gone' })
  }, 60_000)

  test("a node back from sleep with its MokuPilot day's heartbeat still old: what was held for the day waits, and goes in once (#1498)", async () => {
    const DAY = '01a279f4-3909-7e70-bc61-aea44d7687a1'
    const key = `@server-1:${DAY}`
    const folder = (box: Sandbox): string =>
      join(box.env.HOME as string, '.meeting-copilot', 'day', dayName(new Date()))
    const beat = (box: Sandbox, ago: number, over: Record<string, unknown> = {}): void => {
      mkdirSync(folder(box), { recursive: true })
      const day = { provider: 'codex', fork_session: DAY, ended_at: null, cwd: box.dir, name: 'work-x0', ...over }
      writeFileSync(join(folder(box), 'state.json'), JSON.stringify({ ...day, alive_at: Date.now() / 1000 - ago }))
    }
    const inbox = (box: Sandbox): string[] => {
      const dir = join(folder(box), 'inbox')
      const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.json')) : []
      return files.sort().map(f => readFileSync(join(dir, f), 'utf8'))
    }
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 1.5, scheduleWaitMin: 0.01 },
      nodeCfg: () => ({ refreshSec: 1 }),
      nodeSetup: (_, box) => beat(box, 0),
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)
    const card = async () =>
      ((await boardJson(pair.master.url)).items as { key: string; day?: true; dayAway?: true }[]).find(
        i => i.key === key,
      )
    await until(async () => (await card())?.day, 10_000)
    expect(await card()).not.toHaveProperty('dayAway')

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)
    const now = Date.now()
    putEntry(pair.master.box, { id: 'd00001', key, name: 'work-x0', text: 'totals are in', at: now, next: now })
    await until(() => readEntry(pair.master.box, 'd00001')?.why === 'node-offline', 10_000)

    beat(node.box, 600)
    await Bun.sleep(1500)
    node.proxy.restore()
    await until(async () => (await card())?.dayAway, 15_000)
    await until(() => readEntry(pair.master.box, 'd00001')?.why === 'day-away', 10_000)
    // Longer than scheduleWaitMin (0.01 min = 600 ms).
    await Bun.sleep(1500)
    expect(readRuns(pair.master.box)).toEqual([])
    expect(inbox(node.box)).toEqual([])

    beat(node.box, 0)
    await until(() => readRuns(pair.master.box).length === 1, 15_000)
    expect(readRuns(pair.master.box)[0]?.result).toBe('sent')
    expect(readEntry(pair.master.box, 'd00001')).toBeNull()
    await Bun.sleep(600)
    expect(inbox(node.box)).toEqual([expect.stringContaining('totals are in')])

    // Away again, two held; back, and a newer one is there before they are tried: they go first.
    const put = (id: string, text: string, ago = 0): void => {
      const at = Date.now() - ago
      putEntry(pair.master.box, { id, key, name: 'work-x0', text, at, next: at, created: at })
    }
    const heldFor = (why: string, ...ids: string[]) =>
      until(() => ids.every(id => readEntry(pair.master.box, id)?.why === why), 10_000)
    beat(node.box, 600)
    await until(async () => (await card())?.dayAway, 15_000)
    put('d00002', 'second', 20)
    put('d00003', 'third', 10)
    await heldFor('day-away', 'd00002', 'd00003')
    beat(node.box, 0)
    await until(async () => (await card())?.dayAway === undefined, 15_000)
    put('d00004', 'fourth')
    await until(() => inbox(node.box).length === 4, 15_000)
    expect(inbox(node.box).slice(1)).toEqual(['second', 'third', 'fourth'].map(t => expect.stringContaining(t)))

    // Gone offline with something held, and back in a new conversation: it goes there, not "gone".
    beat(node.box, 600)
    await until(async () => (await card())?.dayAway, 15_000)
    put('d00005', 'fifth')
    await heldFor('day-away', 'd00005')
    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)
    await heldFor('node-offline', 'd00005')
    const NEXT_DAY = '01a279f4-3909-7e70-bc61-aea44d7687a2'
    beat(node.box, 0, { fork_session: NEXT_DAY, rotated_from: [DAY], name: 'work-x1' })
    await Bun.sleep(1500)
    node.proxy.restore()
    await until(() => inbox(node.box).length === 5 || readRuns(pair.master.box).length === 5, 15_000)
    expect(inbox(node.box)[4]).toContain('fifth')
    expect(readRuns(pair.master.box).map(r => r.result)).toEqual(Array(5).fill('sent'))
    expect(readRuns(pair.master.box)[4]).toMatchObject({ key: `@server-1:${NEXT_DAY}`, name: 'work-x1' })
  }, 90_000)

  test('a held message for one Codex whose card is gone when the node returns is missed, and its sender told (#1342)', async () => {
    const pair = await nodePair({
      masterPanes: () => [],
      masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 60 },
    })
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    await waitOnline(pair)

    await node.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline', DEAD_MS * 6)

    const next = Date.now() - 1000
    const from = { key: 'pane-m', name: 'atlas' }
    const fresh = { key: '@server-1:pane-p7', name: 'Fresh', next, from }
    putEntry(pair.master.box, { ...fresh, id: 'e00002', text: 'for one Codex', codexRun: '11@term_1' })
    await until(() => readEntry(pair.master.box, 'e00002')?.why === 'node-offline', 10_000)

    node.proxy.restore()
    await until(() => readRuns(pair.master.box).length === 1, 15_000)
    expect(readEntry(pair.master.box, 'e00002')).toBeNull()
    expect(readRuns(pair.master.box)[0]).toMatchObject({ id: 'e00002', result: 'missed', why: 'gone' })
    // The line for the sender waits for it as an entry of its own.
    const told = () =>
      readdirSync(join(stateFolder(pair.master.box), 'schedule'))
        .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
        .map(n => readEntry(pair.master.box, n.slice(0, 6)))
    await until(() => told().length === 1)
    expect(told()[0]).toMatchObject({ key: 'pane-m', idle: true, noWake: true })
    expect(told()[0]?.text).toStartWith('Your message to Fresh was not delivered')
    expect(told()[0]?.text).toEndWith('for one Codex')
  }, 60_000)

  test('forgotten device ends held entries immediately as missed with node-forgotten', async () => {
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env)
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.2,
      scheduleWaitMin: 60,
      nodes: { id: 'laptop', devices: {} },
    }
    const proxy = createNodeProxy({
      cfg: cfg as never,
      links: { link: () => null, onChange: () => () => {} },
      find: () => undefined,
      own: () => [],
      remote: () => [],
      local: [],
    })
    const now = Date.now()
    putEntry(box, { id: 'f00001', text: 'forgotten', next: now - 1000, why: 'node-offline' })
    putEntry(box, { id: 'f00002', text: 'forgotten cron', cron: '* * * * *', next: now - 1000, why: 'node-offline' })
    const sched = startScheduler({
      deps: defaultDeps(cfg as never),
      remote: () => proxy,
    })
    try {
      await until(() => readRuns(box).length === 2, 10_000)
      expect(readEntry(box, 'f00001')).toBeNull()
      expect(readEntry(box, 'f00002')).toBeNull()
      expect(
        readRuns(box)
          .map(r => [r.id, r.result, r.why])
          .sort(),
      ).toEqual([
        ['f00001', 'missed', 'node-forgotten'],
        ['f00002', 'missed', 'node-forgotten'],
      ])
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })

  test('#1689 a node resume refusal holds the queue past scheduleWaitMin and new work retries the head once', () =>
    refusedResume(false))
  test('#1689 a refused node wake holds a lane message without a backup', () => refusedResume(true))
  async function refusedResume(lane: boolean) {
    const box = await sandbox()
    enterSandbox(box)
    showPanes(box, [])
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.1,
      scheduleWaitMin: 0.005,
      nodes: { id: 'master', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
    }
    const item = {
      key: S1,
      pane: 'p1',
      session: 's-server-1',
      name: 'Remote',
      agent: 'claude',
      status: 'idle',
      sleeping: true,
    }
    const tried: string[] = []
    const error = 'board resume: not available to sessions of this profile'
    const link = {
      state: () => ({ state: 'online', since: 0, heardAt: null }),
      payload: () => ({ stale: false }),
      onState: () => () => {},
      async fetch(_path: string, init: RequestInit) {
        tried.push(JSON.parse(String(init.body)).text)
        if (!item.sleeping) return Response.json({ ok: true })
        // A normal failure is still tried again.
        if (tried.length === 1) return Response.json({ ok: false, wakeFailed: true, error: 'timeout' })
        return Response.json({ ok: false, wakeFailed: true, wakeRefused: true, error })
      },
    }
    const remoteItems = () => [item as never]
    const proxy = createNodeProxy({
      cfg: cfg as never,
      links: { link: () => link as never, onChange: () => () => {} },
      find: key => (key === S1 ? (item as never) : undefined),
      own: () => [],
      remote: remoteItems,
      local: [],
    })
    putEntry(box, {
      id: 'a16891',
      text: 'one',
      next: Date.now() - 1000,
      ...(lane && { laneRoute: { lane: 'other' } }),
    })
    const sched = startScheduler({ deps: defaultDeps(cfg as never), remote: () => proxy, remoteItems })
    try {
      const first = () => readEntry(box, 'a16891')
      await until(() => tried.length >= 2)
      await Bun.sleep(700)
      const one = '[board reminder] one'
      expect(tried).toEqual([one, one])
      expect(first()).toMatchObject({ why: error, stuck: true })
      expect(readRuns(box)).toEqual([])
      putEntry(box, { id: 'a16892', text: 'two', next: Date.now() })
      await until(() => tried.length >= 3)
      await Bun.sleep(700)
      expect(tried).toEqual([one, one, one])
      expect(readRuns(box)).toEqual([])
      item.sleeping = false
      await until(() => readRuns(box).length === 2)
      expect(tried.slice(3)).toEqual([one, '[board reminder] two'])
      expect(readRuns(box).map(r => r.result)).toEqual(['sent', 'sent'])
    } finally {
      sched.stop()
    }
  }

  test('a node that takes a delivery and never answers does not hold its session for good (#876)', async () => {
    // The laptop's update restarts its board in seconds: its link stays online, and a request the
    // node took before it went answers never. The entries queued behind it go once that one gives up.
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env, { BOARD_NODE_SEND_MS: '300' })
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.2,
      scheduleWaitMin: 60,
      nodes: { id: 'master', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
    }
    const typed: string[] = []
    let calls = 0
    const link = {
      state: () => ({ state: 'online', since: 0, heardAt: null }),
      payload: () => ({ stale: false }),
      onState: () => () => {},
      fetch: (_path: string, init: RequestInit): Promise<Response> => {
        calls++
        // The first one is lost on the way: no answer and no error, until the caller gives up.
        if (calls === 1)
          return new Promise((_, reject) =>
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
          )
        typed.push(String(JSON.parse(String(init.body)).text))
        return Promise.resolve(Response.json({ ok: true }))
      },
    }
    const proxy = createNodeProxy({
      cfg: cfg as never,
      links: { link: () => link as never, onChange: () => () => {} },
      find: key =>
        key === S1 ? ({ key, session: 's-server-1', name: 's-server-1', status: 'idle' } as never) : undefined,
      own: () => [],
      remote: () => [],
      local: [],
    })
    const now = Date.now()
    const send = { idle: true, by: 'agent', from: { key: 'pane-m', name: 'atlas' }, replyBy: 'board', replyTo: 'atlas' }
    putEntry(box, { id: 'b87601', text: 'first', at: now - 2000, next: now - 2000, created: now - 2000, ...send })
    putEntry(box, { id: 'b87602', text: 'second', at: now - 1000, next: now - 1000, created: now - 1000, ...send })
    const sched = startScheduler({ deps: defaultDeps(cfg as never), remote: () => proxy })
    try {
      await until(() => readRuns(box).length === 2, 10_000)
      expect(typed.map(t => t.replace(/^\[[^\]]*\] /, ''))).toEqual(['first', 'second'])
      expect(readEntry(box, 'b87601')).toBeNull()
      expect(readEntry(box, 'b87602')).toBeNull()
      expect(readRuns(box).map(r => [r.id, r.result])).toEqual([
        ['b87601', 'sent'],
        ['b87602', 'sent'],
      ])
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })

  test('#1677 a message to a node goes in while the session works, not over unsent text; one that waits until free waits', async () => {
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env)
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.2,
      scheduleWaitMin: 60,
      nodes: { id: 'master', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
    }
    const bodies: Record<string, unknown>[] = []
    const link = {
      state: () => ({ state: 'online', since: 0, heardAt: null }),
      payload: () => ({ stale: false }),
      onState: () => () => {},
      fetch: (_path: string, init: RequestInit): Promise<Response> => {
        bodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(Response.json({ ok: true }))
      },
    }
    const item = { key: S1, session: 's-server-1', name: 's-server-1', agent: 'claude', status: 'working' }
    const proxy = createNodeProxy({
      cfg: cfg as never,
      links: { link: () => link as never, onChange: () => () => {} },
      find: key => (key === S1 ? (item as never) : undefined),
      own: () => [],
      remote: () => [item as never],
      local: [],
    })
    const now = Date.now()
    const [target] = targetsOf([{ ...item, device: 'server-1', pane: 'p1' }])
    if (!target) throw new Error('no target')
    const said = messageEntry(target, 'into the turn', { key: 'pane-m', name: 'atlas' }, now - 1000)
    putEntry(box, { id: 'a16771', created: now - 1000, ...said })
    putEntry(box, {
      id: 'a16772',
      created: now - 900,
      ...said,
      text: 'a thread line',
      by: NOTIFY_BY,
      replyBy: undefined,
    })
    putEntry(box, { id: 'a16773', created: now - 800, ...said, text: 'once free', idle: true })
    const sched = startScheduler({ deps: defaultDeps(cfg as never), remote: () => proxy })
    try {
      await until(() => readRuns(box).length === 2, 10_000)
      await until(() => readEntry(box, 'a16773')?.why === 'busy', 10_000)
      expect(bodies.map(b => [String(b.text).replace(/^\[[^\]]*\] /, ''), b.draft])).toEqual([
        ['into the turn', true],
        ['a thread line', true],
      ])
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })

  test('local sessions and a board without nodes keep expiring as before', async () => {
    const plain = await sandbox()
    plain.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [
              {
                pane_id: 'p1',
                agent: 'claude',
                agent_session: { value: 's-local' },
                agent_status: 'blocked',
                cwd: plain.dir,
              },
            ],
            tabs: [],
            workspaces: [],
          },
        },
      },
      'agent get': {
        result: { agent: { agent: 'claude', agent_status: 'blocked', agent_session: { value: 's-local' } } },
      },
    })
    const { url } = await serveBoard(plain, { language: 'en', scheduleTickSec: 0.2, scheduleWaitMin: 0.01 }, PAIR_ENV)
    putEntry(plain, {
      id: 'b00001',
      key: 's-local',
      name: 'local',
      text: 'local blocked',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    await until(() => readRuns(plain).length === 1, 10_000)
    expect(readEntry(plain, 'b00001')).toBeNull()
    expect(readRuns(plain)[0]).toMatchObject({ id: 'b00001', result: 'missed', why: 'dialog' })
    const b = await boardJson(url)
    expect('devices' in b).toBe(false)
  }, 30_000)
})

describe('one-time recovery of bare node keys held as gone (#869)', () => {
  test('retargets a gone bare node key once and delivers via node (or holds offline), never re-matching pane-*/ambiguous/non-remote kinds', async () => {
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env)
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.2,
      scheduleWaitMin: 60,
      nodes: { id: 'master', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
    }
    const BARE_OK = '66666666-7777-4888-8999-000000000001'
    const BARE_GONE_ON_NODE = '66666666-7777-4888-8999-000000000002'
    const BARE_DUP = '66666666-7777-4888-8999-000000000003'
    const remoteList = [
      { key: `@server-1:${BARE_OK}`, session: BARE_OK, name: 'ok-node', status: 'idle' },
      { key: `@server-1:${BARE_GONE_ON_NODE}`, session: BARE_GONE_ON_NODE, name: 'gone-node', status: 'idle' },
      { key: `@server-1:${BARE_DUP}`, session: BARE_DUP, name: 'dup-1', status: 'idle' },
      { key: `@server-2:${BARE_DUP}`, session: BARE_DUP, name: 'dup-2', status: 'idle' },
      { key: '@server-1:pane-w1:p1', session: null, name: 'pane-node', status: 'idle' },
    ]
    const sent: { key: string; text: string }[] = []
    let goneAfterRetargetCalls = 0
    const proxy = {
      deviceState: () => 'online' as const,
      async send(key: string, text: string) {
        if (key === `@server-1:${BARE_GONE_ON_NODE}`) {
          goneAfterRetargetCalls++
          return { ok: false as const, error: 'gone', gone: true }
        }
        sent.push({ key, text })
        return { ok: true as const }
      },
    }
    const now = Date.now()
    // 1. Bare UUID held as gone -> retargeted once and delivered to @server-1:<uuid>
    putEntry(box, { id: 'a86901', key: BARE_OK, text: 'team notice', why: 'gone', next: now - 1000 })
    // 2. Bare UUID retargeted once; if node reports r.gone it stays @server-1:<uuid> and is not retargeted again
    putEntry(box, { id: 'a86902', key: BARE_GONE_ON_NODE, text: 'gone on node', why: 'gone', next: now - 1000 })
    // 3. Ambiguous bare key on two nodes -> stays bare
    putEntry(box, { id: 'a86903', key: BARE_DUP, text: 'ambiguous', why: 'gone', next: now - 1000 })
    // 4. Machine-local pane-* key -> stays bare
    putEntry(box, { id: 'a86904', key: 'pane-w1:p1', text: 'pane local', why: 'gone', next: now - 1000 })
    // 5. Local-only kind (restart) -> stays bare
    putEntry(box, { id: 'a86905', key: BARE_OK, kind: 'restart', text: 'restart', why: 'gone', next: now - 1000 })

    const sched = startScheduler({
      deps: defaultDeps(cfg as never),
      remote: () => proxy,
      remoteItems: () => remoteList as never,
    })
    try {
      await until(() => sent.length === 1 && goneAfterRetargetCalls >= 1, 10_000)
      expect(sent).toEqual([{ key: `@server-1:${BARE_OK}`, text: '[board reminder] team notice' }])
      expect(readEntry(box, 'a86901')).toBeNull()
      // a86902 was retargeted to @server-1:<BARE_GONE_ON_NODE> and kept that prefixed key.
      const r2 = readEntry(box, 'a86902')
      expect(r2?.key).toBe(`@server-1:${BARE_GONE_ON_NODE}`)
      expect(r2?.why).toBe('gone')
      // Non-eligible entries were not retargeted.
      expect(readEntry(box, 'a86903')?.key).toBe(BARE_DUP)
      expect(readEntry(box, 'a86904')?.key).toBe('pane-w1:p1')
      expect(readEntry(box, 'a86905')?.key).toBe(BARE_OK)
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })

  test('non-nodes board parity: bare gone entry without remote/remoteItems expires as before', async () => {
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env)
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      scheduleTickSec: 0.2,
      scheduleWaitMin: 0.001,
    }
    putEntry(box, {
      id: 'a86906',
      key: '66666666-7777-4888-8999-000000000009',
      text: 'missing local',
      why: 'gone',
      tried: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    const sched = startScheduler({ deps: defaultDeps(cfg as never) })
    try {
      await until(() => readRuns(box).length === 1, 10_000)
      expect(readEntry(box, 'a86906')).toBeNull()
      expect(readRuns(box)[0]).toMatchObject({ id: 'a86906', result: 'missed', why: 'gone' })
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })

  test('answered bare decision entry held as gone on a nodes board drops immediately via defaultDue (#869)', async () => {
    const box = await sandbox()
    showPanes(box, [])
    const savedEnv = { ...process.env }
    Object.assign(process.env, box.env)
    const cfg = {
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      decisions: true,
      scheduleTickSec: 0.2,
      scheduleWaitMin: 60,
      nodes: { id: 'master', devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' } } } },
    }
    const proxy = {
      deviceState: () => 'online' as const,
      async send() {
        return { ok: true as const }
      },
    }
    const now = Date.now()
    // Bare key does not match any node in remoteItems, so defaultDue runs and cancels the answered decision immediately.
    putEntry(box, {
      id: 'a86907',
      key: '66666666-7777-4888-8999-000000000010',
      text: 'go with option 1',
      decision: 'dec-answered',
      why: 'gone',
      next: now - 1000,
    })
    const sched = startScheduler({
      deps: defaultDeps(cfg as never),
      remote: () => proxy,
      remoteItems: () => [],
    })
    try {
      await until(() => readRuns(box).length === 1, 10_000)
      expect(readEntry(box, 'a86907')).toBeNull()
      expect(readRuns(box)[0]).toMatchObject({ id: 'a86907', result: 'cancelled', why: 'answered' })
    } finally {
      sched.stop()
      for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]
      Object.assign(process.env, savedEnv)
    }
  })
})

test('category delivery at a node distinguishes failed wake from unknown delivery', async () => {
  const pair = await nodePair({
    masterSetup: box => {
      const panes = ['sender', 'reserve'].map((value, n) => ({
        pane_id: `m${n}`,
        agent: 'claude',
        agent_session: { value },
        agent_status: 'idle',
        cwd: box.dir,
      }))
      box.state({
        'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
        'agent get m0': { result: { agent: panes[0] } },
        'agent get m1': { result: { agent: panes[1] } },
        'agent read': { text: `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ? for shortcuts` },
        'agent prompt': { result: {} },
      })
    },
    masterCfg: {
      scheduleTickSec: 0.2,
      categories: [
        {
          id: 'atlas',
          title: 'Atlas',
          color: 'blue',
          paths: [],
          laneMaster: { master: S1, backup: 'reserve', by: 'owner', at: 1 },
        },
      ],
    },
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('no node')
  await waitOnline(pair)
  let calls = 0
  let failure: Record<string, unknown> = { wakeFailed: true }
  node.proxy.intercept = async (_method, path) => {
    if (!path.endsWith('/message')) return null
    calls++
    return Response.json({ ok: false, error: 'failed', ...failure }, { status: 409 })
  }
  const put = (id: string, text: string) =>
    putEntry(pair.master.box, {
      id,
      text,
      from: { key: 'sender', name: 'Sender' },
      next: Date.now(),
      laneRoute: { lane: 'atlas', since: Date.now() - 610000 },
    })
  put('fe0101', 'wake test')
  await until(() => prompts(pair.master.box).some(p => p.includes('wake test')), 10000)
  failure = { deliveryUnknown: true, busy: true }
  put('fe0102', 'uncertain test')
  await until(() => prompts(pair.master.box).some(p => p.includes('unconfirmed')), 10000)
  expect(prompts(pair.master.box).filter(p => p.includes('uncertain test'))).toEqual([])
  expect(calls).toBe(2)
  failure = { wakeFailed: true, wakeRefused: true }
  putEntry(pair.master.box, {
    id: 'fe0103',
    text: 'permanent refusal',
    from: { key: 'sender', name: 'Sender' },
    next: Date.now(),
    laneRoute: { lane: 'atlas' },
  })
  await until(() => calls > 3 || prompts(pair.master.box).some(p => p.includes('permanent refusal')))
  expect(calls).toBe(3)
  expect(prompts(pair.master.box).filter(p => p.includes('permanent refusal'))).toHaveLength(1)
}, 30000)

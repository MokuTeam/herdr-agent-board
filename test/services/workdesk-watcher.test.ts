import { expect, onTestFinished, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { type BoardDb, dbFile, openDb } from '../../src/adapters/db.ts'
import { listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { entriesOf, getThread } from '../../src/adapters/work-thread-store.ts'
import { workdeskStore } from '../../src/adapters/workdesk-store.ts'
import { exactNativeCard } from '../../src/core/agy.ts'
import { normalizeConfig } from '../../src/core/categories.ts'
import { parseArgs as spawnArgs } from '../../src/core/launch/spawn-args.ts'
import type { Item } from '../../src/core/types.ts'
import { threadsConfig } from '../../src/core/work-threads.ts'
import { threadCmd } from '../../src/entrypoints/thread-cli.ts'
import { prepareCaseStart } from '../../src/services/launch/case-start.ts'
import { holdsDone, newThread } from '../../src/services/work-threads.ts'
import { createWorkdeskWatcher } from '../../src/services/workdesk-watcher.ts'
import { isolatedHome } from '../support/env.ts'
import { until } from '../support/sandbox.ts'
import { literal, mcp, rows, task, untrusted, workdeskThreads } from '../support/workdesk-fixture.ts'

function master(name: string, key: string, agent: 'claude' | 'codex', category = 'board'): Item {
  return {
    name,
    key,
    agent,
    category,
    categorySet: true,
    autoName: '',
    session: key.startsWith('pane-') ? null : key,
    pane: 'p1',
    workspace: null,
    cwd: '',
    status: 'idle',
    column: 'idle',
    attention: '',
  }
}

const testMasters = [
  master('Board-codex-master', 'pane-p1', 'codex'),
  master('Coordinator-backup', '79be4797-6712-4f60-90ce-05a38e1f48eb', 'claude', 'control'),
]

test('no config opens no Workdesk process or database; missing coordinator tools wait and log once, then heartbeat works on an empty queue', async () => {
  const fake = mcp(isolatedHome())
  const cfg = normalizeConfig({ threads: true })
  const logs: string[] = []
  const watcher = createWorkdeskWatcher({ cfg, items: () => [], onChange: () => {}, log: line => logs.push(line) })
  onTestFinished(() => watcher.stop())
  watcher.configChanged()
  expect(watcher.view()).toBeNull()
  expect(fake.calls()).toHaveLength(0)
  expect(existsSync(dbFile())).toBe(false)
  fake.write({ tasks: [], missing: true })
  cfg.workdesk = { ...fake.config, intervalSec: 1 }
  watcher.configChanged()
  await until(() => watcher.view()?.problem === 'tools')
  await until(() => fake.calls().filter(call => call.method === 'tools/list').length >= 2)
  expect(logs).toEqual(['Workdesk watcher: tools'])
  expect(fake.calls('claim_task')).toHaveLength(0)
  expect(existsSync(dbFile())).toBe(false)
  fake.write({ tasks: [] })
  await until(() => watcher.view()?.queue === 0 && watcher.view()?.problem === null)
  expect(fake.calls('board_heartbeat').map(call => call.params.arguments)).toEqual([{}])
  expect(fake.calls().every(call => call.literal === literal)).toBe(true)
})

test('parallel polls and restart route only eligible cards, resolve both masters and fallback, and keep one thread per card', async () => {
  const fake = mcp(isolatedHome())
  fake.write({
    tasks: [
      { ...task(1), acceptance: '  Observe  the one thread \r\n\r\n Check the wake  ' },
      task(2, 'Unknown Project'),
      task(3),
      { ...task(4), status: 'doing', executor: 'Board-codex-master' },
    ],
    dropClaim: 1,
    conflict: 3,
  })
  const cfg = normalizeConfig({
    threads: { cases: true, verify: { lanes: ['board', 'control'] } },
    workdesk: { ...fake.config, verifyProjects: [' unknown PROJECT '] },
  })
  const start = () => {
    const watcher = createWorkdeskWatcher({ cfg, items: () => testMasters, onChange: () => {}, log: () => {} })
    watcher.configChanged()
    onTestFinished(() => watcher.stop())
    return watcher
  }

  const first = start()
  await until(() => first.view()?.polledAt !== null)
  expect(first.view()?.problem).toBe('claim')
  expect(rows()).toHaveLength(0)
  await first.stop()
  const next = [start(), start()]
  await until(() => next.every(watcher => !!watcher.view()?.polledAt))
  const claims = fake.calls('claim_task').map(call => call.params.arguments)
  expect(
    claims.filter(claim => JSON.stringify(claim) === '{"task_id":1,"executor":"Board-codex-master"}').length,
  ).toBeGreaterThanOrEqual(2)
  expect(claims).toContainEqual({ task_id: 2, executor: 'Coordinator-backup' })
  expect(claims).toContainEqual({ task_id: 3, executor: 'Board-codex-master' })
  expect(claims).not.toContainEqual({ task_id: 4, executor: 'Board-codex-master' })
  expect(
    rows()
      .map(row => [row.title, row.lane, JSON.parse(row.assignee).key])
      .sort(),
  ).toEqual([
    ['Test card 1', 'board', testMasters[0]?.key],
    ['Test card 2', 'control', testMasters[1]?.key],
  ])
  expect(listEntries()).toHaveLength(2)
  expect(listEntries().every(entry => !entry.text.includes(untrusted) && entry.noWake !== true)).toBe(true)
  const db = openDb()
  if (!db) throw new Error('missing db')
  try {
    const thread = rows().find(row => row.lane === 'board')
    if (!thread) throw new Error('missing Workdesk thread')
    const note = entriesOf(db, thread.id)[1]
    expect(note?.text).toContain('укажи stage')
    expect(JSON.parse(note?.text.split('\n\n').at(-1) ?? '')).toMatchObject({ description: untrusted })
    expect(JSON.parse(note?.text.split('\n\n').at(-1) ?? '')).not.toHaveProperty('acceptance')
    expect(getThread(db, thread.id)).toMatchObject({
      ref: 'workdesk:1',
      status: 'doing',
      verify: { on: false, accept: ['Observe the one thread', 'Check the wake'] },
    })
    expect(note?.links).toEqual([{ url: task(1).url }])
    const ordinary = rows().find(row => row.lane === 'control')
    const on = ordinary && getThread(db, ordinary.id)
    const off = getThread(db, thread.id)
    const policy = threadsConfig(cfg.threads)
    if (!on || !off || !policy || on.assignee?.kind !== 'session') throw new Error('incomplete handoff')
    expect(on.verify).toMatchObject({ on: true, accept: ['Observe the one thread'] })
    const ctx = { cfg: policy, actor: on.assignee }
    expect(on.verify?.lane).toBeUndefined()
    expect(holdsDone(ctx, off, { status: 'done' })).toBe(false)
    expect(holdsDone(ctx, on, { status: 'done' })).toBe(true)
    const vanilla = newThread(
      { db, cfg: policy, now: Date.now(), actor: { kind: 'owner' } },
      {
        lane: 'board',
        title: 'Ordinary thread',
      },
    ).head
    expect(vanilla.verify).toMatchObject({ on: true, lane: true })

    const output: string[] = []
    const cli = {
      db,
      cfg,
      actor: off.assignee ?? { kind: 'owner' as const },
      lane: thread.lane,
      findSession: async () => null,
      out: (line: string) => output.push(line),
    }
    const progress = 'Check staging after restart'
    expect(await threadCmd(['post', thread.key, '--state', progress], cli)).toBe(0)
    expect(await threadCmd(['brief', thread.key], cli)).toBe(0)
    expect(output.at(-1)).toContain('Acceptance criteria:\n- Observe the one thread\n- Check the wake')
    expect(output.at(-1)).toContain(progress)
    const casesOff = { ...cli, cfg: { ...cfg, threads: true } }
    expect(await threadCmd(['brief', thread.key, '--json'], casesOff)).toBe(1)
    expect(await threadCmd(['post', thread.key, '--state', progress, '--json'], casesOff)).toBe(1)
    const args = spawnArgs(['--thread', thread.key, '--cwd', process.cwd()])
    if ('help' in args) throw new Error('unexpected spawn help')
    const spawn = await prepareCaseStart(args, {
      cfg,
      actor: cli.actor,
      resolvers: {},
    })
    expect(spawn.options.brief).toContain(progress)
  } finally {
    db.close()
  }
})

test('restart during thread creation rolls back assignment and retries with the exact SID and one wake', () => {
  isolatedHome()
  const db = openDb()
  if (!db) throw new Error('missing db')
  const sid = '79be4797-6712-4f60-90ce-05a38e1f48eb'
  const target = { key: `@laptop:${sid}`, sid, name: 'Board мастер %', lane: 'board' }
  const assignment = { id: '60ad2369-4292-443c-852f-fa8b45468d66', revision: 3 }
  const card = {
    ...task(12),
    executor_model: 'codex' as const,
    status: 'doing' as const,
    executor: target.name,
    assignment,
  }
  const store = workdeskStore(db)
  store.reserve(card.id, target)
  db.db.exec(`CREATE TEMP TRIGGER interrupt_handoff BEFORE UPDATE OF thread_id ON workdesk_handoffs
    BEGIN SELECT RAISE(ABORT, 'interrupted before assignment commit'); END;`)
  try {
    expect(() => store.handoff(card, target, Date.now(), workdeskThreads)).toThrow(
      'interrupted before assignment commit',
    )
    expect(store.find(card.id)?.thread_id).toBeNull()
    expect(rows()).toHaveLength(0)
    expect(listEntries()).toHaveLength(0)
  } finally {
    db.close()
  }

  const reopened = openDb()
  if (!reopened) throw new Error('missing persisted reservation')
  try {
    const restarted = workdeskStore(reopened)
    // A replacement session with the same name must not receive the handoff.
    restarted.handoff(card, { ...target, key: 'pane-replacement' }, Date.now(), workdeskThreads)
    expect(rows()).toHaveLength(0)
    restarted.handoff(card, target, Date.now(), workdeskThreads)
    restarted.release(undefined, Date.now())
    restarted.handoff(card, target, Date.now(), workdeskThreads)
    restarted.release(undefined, Date.now())
    expect(rows()).toHaveLength(1)
    const id = restarted.find(card.id)?.thread_id ?? ''
    expect(getThread(reopened, id)).toMatchObject({
      ref: 'workdesk:12',
      assignee: { kind: 'session', key: target.key, name: target.name },
      verify: { on: false, accept: [card.acceptance] },
    })
    expect(reopened.db.query('SELECT * FROM workdesk_dialog_bindings').all()).toEqual([
      {
        task_id: card.id,
        assignment_id: assignment.id,
        revision: assignment.revision,
        executor: target.name,
        thread_id: id,
        sid,
      },
    ])
    expect(listEntries()).toEqual([expect.objectContaining({ key: target.key, workdeskThread: id })])
  } finally {
    reopened.close()
  }
})

test('handoff preserves criteria at the limit and marks long or excess criteria explicitly', () => {
  isolatedHome()
  const db = openDb()
  if (!db) throw new Error('missing db')
  const target = { key: 'pane-p1', name: 'Board-codex-master', lane: 'board' }
  const store = workdeskStore(db)
  const handoff = (id: number, acceptance: string) => {
    const card = {
      ...task(id),
      acceptance,
      executor_model: 'codex' as const,
      status: 'doing' as const,
      executor: target.name,
    }
    store.reserve(id, target)
    store.handoff(card, target, Date.now(), workdeskThreads)
    const thread = getThread(db, store.find(id)?.thread_id ?? '')
    if (!thread) throw new Error('missing thread')
    return thread
  }
  try {
    const full = ['a'.repeat(200), ...Array.from({ length: 9 }, (_, i) => `criterion ${i + 2}`)]
    expect(handoff(13, full.join('\n')).verify?.accept).toEqual(full)
    const overflow = handoff(14, ['b'.repeat(201), ...full, 'criterion 12'].join('\n'))
    expect(overflow.verify?.accept).toEqual([
      `${'b'.repeat(199)}…`,
      ...full.slice(0, 8),
      `3 more acceptance criteria omitted. See the Workdesk card. ${task(14).url}`,
    ])
    const note = entriesOf(db, overflow.id)[1]
    expect(note?.text).toContain('Shortened acceptance criteria: 1 (marked …)')
    expect(note?.links).toEqual([{ url: task(14).url }])
    expect(JSON.parse(note?.text.split('\n\n').at(-1) ?? '')).not.toHaveProperty('acceptance')
  } finally {
    db.close()
  }
})

test('handoff retries preserve an existing dialogue binding and schedule one wake', () => {
  isolatedHome()
  const db = openDb()
  if (!db) throw new Error('missing db')
  const sid = '79be4797-6712-4f60-90ce-05a38e1f48eb'
  const target = { key: sid, sid, name: 'Board-codex-master', lane: 'board' }
  const assignment = { id: '60ad2369-4292-443c-852f-fa8b45468d66', revision: 3 }
  const card = {
    ...task(15),
    executor_model: 'codex' as const,
    status: 'doing' as const,
    executor: target.name,
    assignment,
  }
  const store = workdeskStore(db)
  try {
    store.reserve(card.id, target)
    db.db
      .query('INSERT INTO workdesk_dialog_bindings VALUES (?, ?, ?, ?, ?, ?)')
      .run(card.id, assignment.id, target.name, 'existing-thread', sid, 2)
    for (let i = 0; i < 2; i++) {
      store.handoff(card, target, Date.now(), workdeskThreads)
      store.release(undefined, Date.now())
    }
    const thread = store.find(card.id)?.thread_id
    expect(thread).toBeTruthy()
    expect(rows()).toHaveLength(1)
    expect(listEntries()).toEqual([expect.objectContaining({ key: sid, workdeskThread: thread })])
    expect(db.db.query('SELECT * FROM workdesk_dialog_bindings').all()).toEqual([
      {
        task_id: card.id,
        assignment_id: assignment.id,
        executor: target.name,
        thread_id: 'existing-thread',
        sid,
        revision: 2,
      },
    ])
  } finally {
    db.close()
  }
})

test('after a crash between thread, schedule reservation and activation, restart reuses the parked entry and a deleted thread stays deleted', () => {
  isolatedHome()
  const db = openDb()
  if (!db) throw new Error('missing db')
  const target = { key: 'pane-p1', name: 'Board-codex-master', lane: 'board' }
  const store = workdeskStore(db)
  const card = { ...task(10), executor_model: 'codex' as const, status: 'doing' as const, executor: target.name }
  store.reserve(card.id, target)
  store.handoff(card, target, Date.now(), workdeskThreads)
  // A process stopped after the schedule file was written, before SQLite committed its ID.
  const interrupted: BoardDb = {
    ...db,
    write: (by, fn) =>
      db.write(by, tx => {
        fn(tx)
        throw new Error('interrupted before commit')
      }),
  }
  expect(() => workdeskStore(interrupted).release(undefined, Date.now())).toThrow('interrupted before commit')
  const parked = listEntries()[0]
  expect(parked?.next).toBeGreaterThan(Date.now())
  db.close()

  const reopened = openDb()
  if (!reopened || !parked) throw new Error('lost persistent state')
  try {
    let writes = 0
    const interruptionAfterActivation: BoardDb = {
      ...reopened,
      write: (by, fn) =>
        reopened.write(by, tx => {
          if (++writes === 2) throw new Error('interrupted after activation')
          return fn(tx)
        }),
    }
    expect(() => workdeskStore(interruptionAfterActivation).release(undefined, Date.now())).toThrow(
      'interrupted after activation',
    )
    expect(listEntries().map(entry => entry.id)).toEqual([parked.id])
    expect(listEntries()[0]?.next).toBeLessThanOrEqual(Date.now())
    removeEntry(parked.id)
    const restarted = workdeskStore(reopened)
    restarted.release(undefined, Date.now())
    expect(listEntries()).toHaveLength(0)
    const original = restarted.find(card.id)?.thread_id
    if (!original) throw new Error('missing thread')
    reopened.write('test', ({ db: sql }) => {
      sql.query('DELETE FROM thread_entries WHERE thread = ?').run(original)
      sql.query('DELETE FROM threads WHERE id = ?').run(original)
    })
    expect(restarted.reserve(card.id, target)).toBeNull()
    restarted.handoff(card, target, Date.now(), workdeskThreads)
    restarted.release(undefined, Date.now())
    expect(getThread(reopened, original)).toBeNull()
    expect(rows()).toHaveLength(0)
    expect(listEntries()).toHaveLength(0)
  } finally {
    reopened.close()
  }
})

test('Tripio, Трипио and Hermes route to Tripio-master with verified executor models', async () => {
  const fake = mcp(isolatedHome())
  fake.write({
    tasks: [
      task(40, 'Tripio'),
      { ...task(41, 'Трипио'), executor_model: 'claude-opus' },
      { ...task(42, 'Hermes'), executor_model: 'codex' },
      { ...task(43, 'Hermes'), executor_model: 'claude --unsafe-custom-argument' },
      { ...task(44, 'Hermes'), executor_model: null },
    ],
  })
  const target = master('Tripio-master', 'pane-tripio', 'codex', 'tripio')
  const watcher = createWorkdeskWatcher({
    cfg: normalizeConfig({ threads: true, workdesk: fake.config }),
    items: () => [target],
    onChange: () => {},
    log: () => {},
  })
  onTestFinished(() => watcher.stop())
  watcher.configChanged()
  await until(() => !!watcher.view()?.polledAt)
  expect(watcher.view()?.problem).toBe('list')
  expect(fake.calls('claim_task').map(call => call.params.arguments)).toEqual([
    { task_id: 40, executor: 'Tripio-master' },
    { task_id: 41, executor: 'Tripio-master' },
    { task_id: 42, executor: 'Tripio-master' },
  ])
  const db = openDb()
  if (!db) throw new Error('missing db')
  try {
    expect(
      rows().map(row => {
        expect(JSON.parse(row.assignee)).toMatchObject({ key: target.key, name: target.name })
        const text = entriesOf(db, row.id)[1]?.text ?? ''
        const data = JSON.parse(text.split('\n\n').at(-1) ?? '')
        const launcher =
          data.executor_model === 'claude-opus'
            ? 'spawn-agent --agent claude --model opus --effort low'
            : 'spawn-agent --agent codex --effort low'
        expect(text).toContain(launcher)
        expect(text).toContain('на приёмку')
        return [data.title, data.executor_model]
      }),
    ).toEqual([
      ['Test card 40', 'codex'],
      ['Test card 41', 'claude-opus'],
      ['Test card 42', 'codex'],
    ])
  } finally {
    db.close()
  }
})

test('canonical project key routes both display forms while explicit routes and saved assignments win', async () => {
  const fake = mcp(isolatedHome())
  const other = master('Other-codex-master', 'pane-other', 'codex')
  const explicit = master('Explicit-master', 'pane-explicit', 'claude')
  const saved = master('Saved-master', 'pane-saved', 'claude')
  const db = openDb()
  if (!db) throw new Error('missing db')
  workdeskStore(db).reserve(106, { key: saved.key, name: saved.name, lane: saved.category })
  db.close()
  fake.write({
    includeKey: true,
    tasks: [
      { ...task(101, 'OTHER'), project_key: 'OTHER' },
      { ...task(102, 'Прочее'), project_key: 'OTHER' },
      { ...task(103, 'Explicit'), project_key: 'OTHER' },
      { ...task(104, 'No master'), project_key: 'MISSING' },
      task(105, 'OTHER'),
      { ...task(106, 'Explicit'), project_key: 'OTHER', status: 'doing', executor: saved.name },
      { ...task(107, 'Invalid key'), project_key: ' OTHER ' },
      { ...task(108, 'Canonical override'), project_key: 'OVERRIDE' },
    ],
  })
  const cfg = normalizeConfig({
    threads: true,
    workdesk: { ...fake.config, masters: { Explicit: explicit.name, OVERRIDE: explicit.name } },
  })
  const watcher = createWorkdeskWatcher({
    cfg,
    items: () => [...testMasters, other, explicit, saved],
    onChange: () => {},
    log: () => {},
  })
  onTestFinished(() => watcher.stop())
  watcher.configChanged()
  await until(() => !!watcher.view()?.polledAt)
  expect(fake.calls('list_board_tasks').map(call => call.params.arguments)).toEqual([{ include_key: true }])
  expect(fake.calls('claim_task').map(call => call.params.arguments)).toEqual(
    [
      other.name,
      other.name,
      explicit.name,
      'Coordinator-backup',
      'Coordinator-backup',
      saved.name,
      'Coordinator-backup',
      explicit.name,
    ].map((executor, index) => ({ task_id: 101 + index, executor, include_key: true })),
  )
})

test('canonical master collision leaves the card queued instead of claiming for either session or fallback', async () => {
  const fake = mcp(isolatedHome())
  fake.write({ includeKey: true, tasks: [{ ...task(109, 'Прочее'), project_key: 'OTHER' }] })
  const cfg = normalizeConfig({ threads: true, workdesk: { ...fake.config, routeNodeMasters: true } })
  const watcher = createWorkdeskWatcher({
    cfg,
    items: () => [...testMasters, master('Other-codex-master', 'pane-local-other', 'codex')],
    nodeItems: () => [master('other-CODEX-master', '@node:pane-other', 'codex')],
    onChange: () => {},
    log: () => {},
  })
  onTestFinished(() => watcher.stop())
  watcher.configChanged()
  await until(() => !!watcher.view()?.polledAt)
  expect(watcher.view()).toMatchObject({ queue: 1, problem: 'master' })
  expect(fake.calls('claim_task')).toHaveLength(0)
})

const agySid = '11111111-2222-4333-8444-555555555555'
const agyKey = `@fixture-node:${agySid}`
const agyMaster: Item = {
  ...master('Synthetic paired master', agyKey, 'codex'),
  agent: 'agy',
  session: agySid,
  device: 'fixture-node',
  sleeping: true,
  pane: null,
  status: 'sleeping',
}

test('explicit paired Antigravity recovers a lost claim ACK with one exact handoff across restarts', async () => {
  const fake = mcp(isolatedHome())
  fake.write({ tasks: [task(1271)], dropClaim: 1271 })
  const prior = openDb()
  if (!prior) throw new Error('missing db')
  try {
    prior.db.exec(`CREATE TABLE workdesk_handoffs (
      task_id INTEGER PRIMARY KEY, executor TEXT NOT NULL, session_key TEXT NOT NULL,
      thread_id TEXT, schedule_id TEXT, released INTEGER NOT NULL DEFAULT 0
    ) STRICT`)
  } finally {
    prior.close()
  }
  const cfg = normalizeConfig({
    threads: true,
    workdesk: { ...fake.config, routeNodeMasters: true, masters: { Board: agyKey } },
  })
  let node: Item | undefined = agyMaster
  const poll = async () => {
    const watcher = createWorkdeskWatcher({
      cfg,
      items: () => testMasters,
      nodeItems: () => (node ? [node] : []),
      pairedMaster: () => node,
      onChange: () => {},
      log: () => {},
    })
    try {
      watcher.configChanged()
      await until(() => !!watcher.view()?.polledAt)
      return watcher.view()
    } finally {
      await watcher.stop()
    }
  }
  expect(await poll()).toMatchObject({ problem: 'claim' })
  expect(rows()).toHaveLength(0)
  const db = openDb()
  if (!db) throw new Error('missing db')
  try {
    expect(workdeskStore(db).find(1271)).toMatchObject({
      session_key: agyKey,
      executor: agyMaster.name,
      thread_id: null,
    })
  } finally {
    db.close()
  }

  node = undefined
  expect(await poll()).toMatchObject({ problem: 'master' })
  node = { ...agyMaster, agent: 'claude' }
  expect(await poll()).toMatchObject({ problem: 'master' })
  node = { ...agyMaster, session: '88888888-2222-4333-8444-555555555555' }
  expect(await poll()).toMatchObject({ problem: 'master' })
  const wrongKey = agyKey.replace('fixture-node', 'other-node')
  cfg.workdesk = { ...fake.config, routeNodeMasters: true, masters: { Board: wrongKey } }
  node = { ...agyMaster, key: wrongKey, device: 'other-node' }
  expect(await poll()).toMatchObject({ problem: 'master' })
  cfg.workdesk = { ...fake.config, routeNodeMasters: true, masters: { Board: agyKey } }
  node = agyMaster
  fake.write({ tasks: [{ ...task(1271), status: 'doing', executor: agyMaster.name, device: 'other-node' }] })
  expect(await poll()).toMatchObject({ problem: 'master' })
  fake.write({ tasks: [{ ...task(1271), status: 'doing', executor: agyMaster.name, device: 'fixture-node' }] })
  expect(await poll()).toMatchObject({ problem: null })
  expect(await poll()).toMatchObject({ problem: null })
  expect(fake.calls('claim_task').map(call => call.params.arguments)).toEqual([
    { task_id: 1271, executor: agyMaster.name, device: 'fixture-node' },
  ])
  expect(rows()).toEqual([
    expect.objectContaining({ assignee: JSON.stringify({ kind: 'session', key: agyKey, name: agyMaster.name }) }),
  ])
  expect(listEntries()).toEqual([expect.objectContaining({ key: agyKey, workdeskTaskId: 1271, workdeskAgy: true })])
  expect(listEntries()[0]?.noWake).not.toBe(true)
})

test.each([
  ['no opt-in', agyKey, false, [agyMaster]],
  ['label', agyMaster.name, true, [agyMaster]],
  ['bare SID', agySid, true, [agyMaster]],
  ['partial SID', agyKey.slice(0, -1), true, [agyMaster]],
  ['different node', agyKey, true, [{ ...agyMaster, device: 'other-node' }]],
  ['different SID', agyKey, true, [{ ...agyMaster, session: '88888888-2222-4333-8444-555555555555' }]],
  ['different harness', agyKey, true, [{ ...agyMaster, agent: 'pi' }]],
  ['SID collision', agyKey, true, [agyMaster, { ...agyMaster, key: '@fixture-node:pane-other' }]],
  ['key collision', agyKey, true, [{ ...agyMaster, agent: 'claude' }, agyMaster]],
  ['offline', agyKey, true, []],
] as const)(
  'Antigravity %s leaves no reservation and does not fall back',
  async (_label, target, routeNodeMasters, remote) => {
    const fake = mcp(isolatedHome())
    fake.write({ tasks: [task(1271)] })
    const cfg = normalizeConfig({
      threads: true,
      workdesk: { ...fake.config, routeNodeMasters, masters: { Board: target } },
    })
    const watcher = createWorkdeskWatcher({
      cfg,
      items: () => testMasters,
      nodeItems: () => remote,
      pairedMaster: (device, sid) => {
        const raw = remote.map(item => ({ ...item, key: item.key.split(':')[1] ?? '' }))
        const found = exactNativeCard(raw, sid)
        return found && remote.find(item => item.device === device && item.key === `@${device}:${found.key}`)
      },
      onChange: () => {},
      log: () => {},
    })
    onTestFinished(() => watcher.stop())
    watcher.configChanged()
    await until(() => !!watcher.view()?.polledAt)
    expect(watcher.view()).toMatchObject({ queue: 1, problem: 'master' })
    expect(fake.calls('claim_task')).toHaveLength(0)
    const db = openDb()
    if (!db) throw new Error('missing db')
    try {
      expect(workdeskStore(db).find(1271)).toBeNull()
    } finally {
      db.close()
    }
  },
)

test('explicit qualified Claude and Codex session keys keep the ordinary claim path', async () => {
  const fake = mcp(isolatedHome())
  const claude = { ...agyMaster, name: 'Synthetic Claude', agent: 'claude' } as const
  const codexKey = '@fixture-node:44444444-2222-7333-8444-555555555555'
  const codex = {
    ...agyMaster,
    key: codexKey,
    session: codexKey.split(':')[1] ?? null,
    name: 'Synthetic Codex',
    agent: 'codex',
  } as const
  fake.write({ tasks: [task(41, 'FixtureClaude'), task(42, 'FixtureCodex')] })
  const cfg = normalizeConfig({
    threads: true,
    workdesk: {
      ...fake.config,
      routeNodeMasters: true,
      masters: { FixtureClaude: claude.key, FixtureCodex: codex.key },
    },
  })
  const watcher = createWorkdeskWatcher({
    cfg,
    items: () => testMasters,
    nodeItems: () => [claude, codex],
    onChange: () => {},
    log: () => {},
  })
  onTestFinished(() => watcher.stop())
  watcher.configChanged()
  await until(() => !!watcher.view()?.polledAt)
  expect(fake.calls('claim_task').map(call => call.params.arguments)).toEqual([
    { task_id: 41, executor: claude.key },
    { task_id: 42, executor: codex.key },
  ])
  expect(
    listEntries()
      .map(entry => [entry.key, entry.workdeskAgy])
      .sort(),
  ).toEqual([
    [claude.key, undefined],
    [codex.key, undefined],
  ])
})

// A start on a board without `nodes` (#504, docs/design/nodes 17): the launch pipeline in this
// process, against a sandbox's fake herdr, with every way a program starts and fetch spied. It runs
// no git command and no fetch, and its tab is created with the arguments it had before the placer.
import { spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createStartGate, type StartGate, type StartTake } from '../../src/adapters/start-gate.ts'
import { enterSandbox, sandbox, until } from '../support/sandbox.ts'

const READY = { result: { pane: { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'idle' } } }
const HERDR = {
  'api snapshot': {
    result: { snapshot: { panes: [], tabs: [], workspaces: [{ workspace_id: 'wA', label: 'Alpha' }] } },
  },
  'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9' } } },
  'tab rename': { result: null },
  'pane get': READY,
  'pane run': { result: null },
  'agent list': { result: { agents: [] } },
  'agent prompt': { result: null },
  'agent rename': { result: null },
  'pane read': { text: 'Session renamed to: Gamma job' },
}

test('without nodes a start runs no git command and no fetch, and its tab is created with main’s arguments', async () => {
  const box = await sandbox()
  box.state(HERDR)
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const dir = join(box.dir, 'Gamma')
  mkdirSync(join(dir, '.git'), { recursive: true }) // a checkout's look: still nothing asks git about it
  const home = box.env.HOME ?? ''
  mkdirSync(join(home, '.claude'), { recursive: true })
  // Loaded after the env is the sandbox's: herdr's binary is read once.
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { mergeProfiles, profileSet } = await import('../../src/core/profiles.ts')
  const cfg = normalizeConfig({ categories: [{ id: 'acme', title: 'Acme', color: 'blue', paths: [] }], wakeUrl: null })
  const own = join(home, '.claude')
  const profiles = profileSet(mergeProfiles([], [], home).list, own)
  const deps = { cfg, profiles: () => profiles, log: () => {} } as unknown as Parameters<
    typeof createLaunches
  >[0]['deps']

  const execs = spyOn(childProcess, 'execFile')
  const spawns = spyOn(childProcess, 'spawn')
  const bunSpawns = spyOn(Bun, 'spawn')
  const fetches = spyOn(globalThis, 'fetch')
  try {
    const launches = createLaunches({ deps })
    const r = await launches.start(
      { name: 'Gamma job', cwd: dir, category: 'acme', workspace: { id: 'wA', label: 'Alpha' }, message: 'Go.' },
      [],
    )
    assert.ok(r.ok, JSON.stringify(r))
    await until(() => ['done', 'failed'].includes(launches.list()[0]?.state ?? ''), 20_000)
    const l = launches.list()[0]
    assert.equal(l?.state, 'done', l?.error ?? '')
    // The fields a placed start adds are not there.
    assert.equal(l && 'place' in l, false)
    assert.deepEqual(
      box.calls().find(a => a[0] === 'tab' && a[1] === 'create'),
      ['tab', 'create', '--workspace', 'wA', '--cwd', dir, '--label', 'Gamma job', '--no-focus'],
    )
    assert.match(
      box.calls().find(a => a[0] === 'pane' && a[1] === 'run')?.[3] ?? '',
      /^claude --session-id [0-9a-f-]{36}$/,
    )
    const programs = [
      ...execs.mock.calls.map(c => String(c[0])),
      ...spawns.mock.calls.map(c => String(c[0])),
      ...bunSpawns.mock.calls.map(c => String(Array.isArray(c[0]) ? c[0][0] : (c[0] as { cmd?: string[] }).cmd?.[0])),
    ]
    // The spies saw the start's own programs (spawn-agent, herdr), so seeing no git means none ran.
    assert.ok(
      programs.some(p => p === process.execPath),
      programs.join('\n'),
    )
    assert.deepEqual(
      programs.filter(p => /(^|[\\/])git(\.exe|\.cmd)?$/i.test(p)),
      [],
    )
    assert.equal(fetches.mock.calls.length, 0)
  } finally {
    execs.mockRestore()
    spawns.mockRestore()
    bunSpawns.mockRestore()
    fetches.mockRestore()
  }
}, 40_000)

test('#1145 UI launch and options use the same local folder rule', async () => {
  const box = await sandbox()
  box.state(HERDR)
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const shared = join(box.dir, 'Shared')
  const outside = join(box.dir, 'Other')
  mkdirSync(shared)
  mkdirSync(outside)
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { profileSet } = await import('../../src/core/profiles.ts')
  const cfg = normalizeConfig({ node: { id: 'target', folders: 'strict', workRoot: shared } })
  const own = join(box.env.HOME ?? '', '.claude')
  mkdirSync(own, { recursive: true })
  const deps = {
    cfg,
    profiles: () => profileSet([{ id: 'default', title: 'Default', dir: own, color: 'blue', hidden: false }], own),
    homes: { recentFolders: async () => [outside, shared] },
    log: () => {},
  } as unknown as Parameters<typeof createLaunches>[0]['deps']
  const launches = createLaunches({ deps })
  const body = { name: 'Gamma job', cwd: outside, workspace: { id: 'wA', label: 'Alpha' } }
  const rejected = await launches.start(body)
  assert.equal(rejected.ok, false)
  assert.match(rejected.ok ? '' : rejected.error, /outside the configured roots/)
  assert.equal(
    box.calls().some(a => a[0] === 'tab' || a[0] === 'pane'),
    false,
  )
  const options = await launches.options()
  assert.equal(options.folders, 'strict')
  assert.deepEqual(options.recent, [realpathSync.native(shared)])
  const wanted = join(shared, 'New')
  assert.equal((await launches.start({ ...body, cwd: wanted })).ok, false)
  const accepted = await launches.start({ ...body, cwd: wanted, newFolder: true })
  assert.ok(accepted.ok, JSON.stringify(accepted))
  await until(() => ['done', 'failed'].includes(launches.list()[0]?.state ?? ''), 20_000)
  assert.equal(launches.list()[0]?.state, 'done', launches.list()[0]?.error ?? '')
  assert.ok(box.calls().some(a => a[0] === 'tab' && a[1] === 'create' && a.includes(realpathSync.native(wanted))))
}, 40_000)

test('#1207: a start waits its turn at the start gate, its card saying why; refused there, it fails with why', async () => {
  const box = await sandbox()
  box.state(HERDR)
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const home = box.env.HOME ?? ''
  const own = join(home, '.claude')
  mkdirSync(own, { recursive: true })
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { mergeProfiles, profileSet } = await import('../../src/core/profiles.ts')
  const cfg = normalizeConfig({ categories: [{ id: 'acme', title: 'Acme', color: 'blue', paths: [] }], wakeUrl: null })
  const profiles = profileSet(mergeProfiles([], [], home).list, own)
  const asked: Parameters<StartGate['take']>[0][] = []
  let grant: (r: StartTake) => void = () => {}
  const waiting: StartGate = {
    take(o) {
      asked.push(o)
      o.onWait?.({ kind: 'memory', freeMb: 812, needMb: 2048 })
      return new Promise(resolve => {
        grant = resolve
      })
    },
  }
  const depsWith = (startGate: StartGate) =>
    ({ cfg, profiles: () => profiles, log: () => {}, startGate }) as unknown as Parameters<
      typeof createLaunches
    >[0]['deps']
  const body = (name: string) => {
    const dir = join(box.dir, name)
    mkdirSync(dir, { recursive: true })
    return { name, cwd: dir, category: 'acme', workspace: { id: 'wA', label: 'Alpha' }, message: 'Go.' }
  }

  const launches = createLaunches({ deps: depsWith(waiting) })
  const r = await launches.start(body('Gamma job'), [])
  assert.ok(r.ok, JSON.stringify(r))
  await until(() => launches.list()[0]?.step === 'queue', 5000)
  // Its card says why it waits; nothing is opened meanwhile.
  assert.deepEqual(launches.list()[0]?.turn, { kind: 'memory', freeMb: 812, needMb: 2048 })
  assert.equal(launches.list()[0]?.state, 'starting')
  assert.equal(
    box.calls().some(a => a[0] === 'tab'),
    false,
  )
  let released = 0
  grant({ ok: true, release: () => void released++ })
  await until(() => ['done', 'failed'].includes(launches.list()[0]?.state ?? ''), 20_000)
  const l = launches.list()[0]
  assert.equal(l?.state, 'done', l?.error ?? '')
  assert.equal(l && 'turn' in l, false)
  // Its turn let go of once, when its agent was up.
  assert.equal(released, 1)
  assert.deepEqual(
    asked.map(o => [o.kind, o.name]),
    [['spawn', 'Gamma job']],
  )

  const why = 'waiting for memory: 812 MB free, the memory guard warns below 2048 MB; gave up after 40 s'
  const refused = createLaunches({ deps: depsWith({ take: async () => ({ ok: false, error: why }) }) })
  const tabs = box.calls().filter(a => a[0] === 'tab').length
  assert.ok((await refused.start(body('Delta job'), [])).ok)
  await until(() => ['done', 'failed'].includes(refused.list()[0]?.state ?? ''), 20_000)
  assert.equal(refused.list()[0]?.state, 'failed')
  assert.match(refused.list()[0]?.error ?? '', /waiting for memory: 812 MB free/)
  assert.equal(box.calls().filter(a => a[0] === 'tab').length, tabs)

  // Dismissed while it waits, at the real gate with its one turn taken: it opens nothing.
  const gate = createStartGate({
    dir: join(box.dir, 'starts'),
    rule: () => ({ atOnce: 1, waitSec: 30 }),
    headroom: async () => null,
  })
  const busy = await gate.take({ kind: 'wake', name: 'Someone' })
  const held = createLaunches({ deps: depsWith(gate) })
  assert.ok((await held.start(body('Epsilon job'), [])).ok)
  await until(() => held.list()[0]?.step === 'queue', 5000)
  const id = held.list()[0]?.id ?? ''
  assert.ok(held.dismiss(id).ok)
  // It gives up its wait (a dismissed launch that fails is taken off), long before the gate's 30 s.
  await until(() => held.state(id) === null, 5000)
  assert.equal(box.calls().filter(a => a[0] === 'tab').length, tabs)
  // Only the turn held by someone else is left in the queue.
  assert.equal(readdirSync(join(box.dir, 'starts')).filter(n => n.endsWith('.json')).length, 1)
  if (busy.ok) busy.release()
}, 40_000)

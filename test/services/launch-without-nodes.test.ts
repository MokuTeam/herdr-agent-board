// A start on a board without `nodes` (#504, docs/design/nodes 17): the launch pipeline in this
// process, against a sandbox's fake herdr, with every way a program starts and fetch spied. It runs
// no git command and no fetch, and its tab is created with the arguments it had before the placer.
import { spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { createStartGate, type StartGate, type StartTake } from '../../src/adapters/start-gate.ts'
import { enterSandbox, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { claudeTrustScreen, trustScreen } from '../support/trust-screen.ts'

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

test('a start in the seconds before the board restarts on its own update is refused and leaves nothing (#1479)', async () => {
  const box = await sandbox()
  box.state(HERDR)
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const dir = join(box.dir, 'Gamma')
  const own = join(box.env.HOME ?? '', '.claude')
  mkdirSync(dir)
  mkdirSync(own, { recursive: true })
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { mergeProfiles, profileSet } = await import('../../src/core/profiles.ts')
  const cfg = normalizeConfig({ categories: [{ id: 'acme', title: 'Acme', color: 'blue', paths: [] }], wakeUrl: null })
  const profiles = profileSet(mergeProfiles([], [], box.env.HOME ?? '').list, own)
  const deps = { cfg, profiles: () => profiles, log: () => {} } as unknown as Parameters<
    typeof createLaunches
  >[0]['deps']
  let restarts = false
  const launches = createLaunches({ deps, restarts: () => restarts })
  const body = {
    name: 'Gamma job',
    cwd: dir,
    category: 'acme',
    workspace: { id: 'wA', label: 'Alpha' },
    message: 'Go.',
  }
  const refused = {
    ok: false,
    field: '',
    error: 'The board is being updated, and a start would be cut off: try again in a minute',
    again: true,
  }
  // The update takes its last look, which finds no start, while this one's request is still being checked.
  const asked = launches.start(body)
  assert.deepEqual(launches.list(), [])
  restarts = true
  assert.deepEqual(await asked, refused)
  // Begun after that look: a new session, a Return from the archive, a fork, a verifier.
  const id = '44444444-4444-4444-8444-444444444444'
  for (const options of [{}, { resume: id }, { fork: id }, { sessionId: id, byHand: false }])
    assert.deepEqual(await launches.start(body, [], options), refused)
  assert.deepEqual(launches.list(), [])
  assert.deepEqual(box.calls(), [])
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

const sentKeys = (box: Sandbox) =>
  box
    .calls()
    .filter(c => c[1] === 'send-keys')
    .map(c => c[3])

test('spawn-agent checks repository trust again after moving the cursor (#1352)', async () => {
  const box = await sandbox()
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const { spawnAgent } = await import('../../src/services/launch/spawn-agent.ts')
  const { parseArgs } = await import('../../src/core/launch/spawn-args.ts')
  const repo = join(box.dir, 'repo')
  const cwd = join(repo, 'src')
  mkdirSync(cwd, { recursive: true })
  const args = parseArgs(['--name', 'Gamma job', '--cwd', cwd, '--workspace', 'wA', '--trust'])
  assert.ok(!('help' in args))
  const blocked = { result: { pane: { ...READY.result.pane, agent_status: 'blocked' } } }
  const dialog = (path: string, selected: 'no' | 'yes') => ({ text: claudeTrustScreen('repository', path, selected) })
  box.state({
    ...HERDR,
    'pane get': { seq: [blocked, blocked, blocked, READY] },
    'pane read': {
      seq: [dialog(repo, 'no'), dialog(join(box.dir, 'other'), 'yes'), dialog(repo, 'yes'), HERDR['pane read']],
    },
    'agent read': { text: '──────────\n❯ \n──────────' },
    'pane send-keys': { result: null },
  })
  await assert.rejects(spawnAgent({ ...args, trust: false }), /waits for a dialog/)
  assert.deepEqual(sentKeys(box), [])
  await assert.rejects(spawnAgent(args), /waits for a dialog/)
  assert.deepEqual(sentKeys(box), ['down'])
  await spawnAgent(args)
  assert.deepEqual(sentKeys(box), ['down', 'enter'])
})

test('a launch with trust answers the repository above its start folder (#1352)', async () => {
  const { box, createLaunches, deps } = await dialogLaunch()
  const repo = join(box.dir, 'repo')
  const cwd = join(repo, 'src')
  mkdirSync(cwd, { recursive: true })
  const dialog = (selected: 'no' | 'yes') => ({ text: claudeTrustScreen('repository', repo, selected) })
  box.state({
    ...HERDR,
    'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle' } } },
    'agent read': { text: '──────────\n❯ \n──────────' },
    'pane read': { seq: [dialog('no'), dialog('no'), dialog('yes'), HERDR['pane read']] },
    'pane send-keys': { result: null },
  })
  const launches = createLaunches({ deps })
  const r = await launches.start({ name: 'Gamma job', cwd, workspace: { id: 'wA' } }, [], { trust: true })
  assert.ok(r.ok, JSON.stringify(r))
  await until(() => ['done', 'failed'].includes(launches.list()[0]?.state ?? ''), 10_000)
  assert.equal(launches.list()[0]?.state, 'done', launches.list()[0]?.error ?? '')
  assert.deepEqual(sentKeys(box), ['down', 'enter'])
})

test('a linked worktree shows the main checkout and a click cannot approve a different root (#1352)', async () => {
  const { box, createLaunches, deps } = await dialogLaunch()
  const cwd = join(box.dir, 'wt', 'one')
  const folder = join(box.dir, 'proj')
  mkdirSync(cwd, { recursive: true })
  const blocked = {
    ...HERDR,
    'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'blocked' } } },
  }
  box.state({ ...blocked, 'pane read': { text: claudeTrustScreen('repository', folder, 'no', cwd) } })
  const launches = createLaunches({ deps })
  const r = await launches.start({ name: 'Gamma job', cwd, workspace: { id: 'wA' } })
  assert.ok(r.ok, JSON.stringify(r))
  try {
    await until(() => launches.state(r.id)?.state === 'trust')
    const view = launches.list()[0]
    assert.equal(view?.cwd, cwd)
    assert.deepEqual(view?.trustTarget, { folder, scope: 'repository' })
    box.state({ ...blocked, 'pane read': { text: claudeTrustScreen('repository', box.dir, 'yes', cwd) } })
    assert.equal((await launches.trust(r.id)).ok, false)
    assert.deepEqual(sentKeys(box), [])
  } finally {
    assert.ok(launches.dismiss(r.id).ok)
    await until(() => launches.state(r.id) === null)
  }
})

for (const [dir, trust, state] of [
  ['repo', false, 'trust'],
  ['repo-two', true, 'waiting'],
] as const) {
  test(`a launch in ${dir}/src with trust=${trust} leaves the repo dialog to the owner (#1352)`, async () => {
    const { box, createLaunches, deps } = await dialogLaunch()
    const cwd = join(box.dir, dir, 'src')
    mkdirSync(cwd, { recursive: true })
    box.state({
      ...HERDR,
      'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
      'agent get': { result: { agent: { agent: 'claude', agent_status: 'blocked' } } },
      'pane read': { text: claudeTrustScreen('repository', join(box.dir, 'repo')) },
    })
    const launches = createLaunches({ deps })
    const r = await launches.start({ name: 'Gamma job', cwd, workspace: { id: 'wA' } }, [], { trust })
    assert.ok(r.ok, JSON.stringify(r))
    try {
      await until(() => launches.state(r.id)?.state === state && box.calls().some(c => c[1] === 'get'))
    } finally {
      assert.ok(launches.dismiss(r.id).ok)
      await until(() => launches.state(r.id) === null)
    }
    assert.deepEqual(sentKeys(box), [])
  })
}

async function dialogLaunch() {
  const box = await sandbox()
  enterSandbox(box, { BOARD_TEST_PACE: '0.02' })
  const home = box.env.HOME ?? ''
  const own = join(home, '.claude')
  mkdirSync(own, { recursive: true })
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const { mergeProfiles, profileSet } = await import('../../src/core/profiles.ts')
  const cfg = normalizeConfig({
    categories: [{ id: 'acme', title: 'Acme', color: 'blue', paths: [] }],
    launch: { agent: 'claude' },
    wakeUrl: null,
  })
  const profiles = profileSet(mergeProfiles([], [], home).list, own)
  const logged: string[] = []
  const deps = { cfg, profiles: () => profiles, log: (line: string) => logged.push(line) } as unknown as Parameters<
    typeof createLaunches
  >[0]['deps']
  return { box, createLaunches, deps, logged }
}

test('#1287: failed launch log names the step and state it failed in; launch without trust stops at trust without sending keys', async () => {
  const { box, createLaunches, deps, logged } = await dialogLaunch()
  const body = (name: string) => {
    const dir = join(box.dir, name)
    mkdirSync(dir, { recursive: true })
    return { dir, req: { name, cwd: dir, category: 'acme', workspace: { id: 'wA', label: 'Alpha' }, message: 'Go.' } }
  }

  // 1. Failing in trust logs [step=trust, state=trust].
  {
    const { dir, req } = body('FailTrust')
    box.state({
      ...HERDR,
      'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
      'pane read': { text: trustScreen(dir) },
      'agent get': {
        seq: [{ result: { agent: { agent: 'claude', agent_status: 'blocked' } } }, { error: 'pane not found' }],
      },
    })
    const launches = createLaunches({ deps })
    const r = await launches.start(req, [])
    assert.ok(r.ok)
    await until(() => launches.list()[0]?.state === 'failed', 10_000)
    assert.ok(
      logged.some(l => /launch FailTrust \[step=trust, state=trust\]:/.test(l)),
      logged.join('\n'),
    )
  }

  // 2. Failing in dialog logs [step=dialog, state=waiting].
  {
    const { req } = body('FailDialog')
    box.state({
      ...HERDR,
      'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
      'pane read': { text: 'Allow MCP servers? [y/N]' },
      'agent get': {
        seq: [{ result: { agent: { agent: 'claude', agent_status: 'blocked' } } }, { error: 'pane not found' }],
      },
    })
    const launches = createLaunches({ deps })
    const r = await launches.start(req, [])
    assert.ok(r.ok)
    await until(() => launches.list()[0]?.state === 'failed', 10_000)
    assert.ok(
      logged.some(l => /launch FailDialog \[step=dialog, state=waiting\]:/.test(l)),
      logged.join('\n'),
    )
  }

  // 3. Failing while waiting for agent ready logs [step=ready, state=starting].
  {
    const { req } = body('FailReady')
    box.state({
      ...HERDR,
      'agent start': { error: 'timed out waiting for agent' },
    })
    const launches = createLaunches({ deps })
    const r = await launches.start(req, [])
    assert.ok(r.ok)
    await until(() => launches.list()[0]?.state === 'failed', 10_000)
    assert.ok(
      logged.some(l => /launch FailReady \[step=ready, state=starting\]:/.test(l)),
      logged.join('\n'),
    )
  }

  // 4. Failing while sending the brief logs [step=message, state=starting].
  {
    const { req } = body('FailMessage')
    box.state({
      ...HERDR,
      'agent start': { result: null },
      'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle' } } },
      'pane read': { text: 'Session renamed to: FailMessage\n❯ ' },
      'agent read': { text: '❯ ' },
      'agent prompt': {
        seq: [
          { result: null },
          { code: 'agent_prompt_stalled', error: 'agent_prompt_stalled' },
          { code: 'agent_prompt_stalled', error: 'agent_prompt_stalled' },
          { code: 'agent_prompt_stalled', error: 'agent_prompt_stalled' },
        ],
      },
    })
    const launches = createLaunches({ deps })
    const r = await launches.start(req, [])
    assert.ok(r.ok)
    await until(() => launches.list()[0]?.state === 'failed', 10_000)
    assert.ok(
      logged.some(l => /launch FailMessage \[step=message, state=starting\]:/.test(l)),
      logged.join('\n'),
    )
  }

  // 5. Normal launch without trust: true stops at trust without sending keys.
  {
    const { dir, req } = body('WaitTrust')
    box.state({
      ...HERDR,
      'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked' },
      'pane read': { text: trustScreen(dir) },
      'agent get': { result: { agent: { agent: 'claude', agent_status: 'blocked' } } },
    })
    const before = box.calls().length
    const launches = createLaunches({ deps })
    const r = await launches.start(req, [])
    assert.ok(r.ok)
    await until(() => launches.list()[0]?.state === 'trust', 10_000)
    assert.deepEqual(
      box
        .calls()
        .slice(before)
        .filter(c => c[0] === 'pane' && c[1] === 'send-keys'),
      [],
    )
    assert.ok(r.ok && launches.dismiss(r.id).ok)
  }
}, 40_000)

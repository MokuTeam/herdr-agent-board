import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { cliWakeHerdr } from '../../src/adapters/wake-herdr.ts'
import { resumedCodexSession } from '../../src/core/codex.ts'
import { codexDraft } from '../../src/core/dialogs/codex-input.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { wakeConfig } from '../../src/core/wake/config.ts'
import { wakeAgy } from '../../src/services/wake/agy.ts'
import { createWakeEngine, type WakeEngineDeps } from '../../src/services/wake/engine.ts'
import { hooksQuestion } from '../support/codex-hooks.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
const LINE = `board resume --codex ${ID}`
const PANE = 'w5:p9'
const label = 'Проект x 50%'
const cwd = 'C:\\Projects\\Проект x 50%'

function world() {
  const dir = isolatedHome()
  const pane: FakePane = {
    pane_id: PANE,
    workspace_id: 'w5',
    cwd,
    agent: 'codex',
    agent_status: 'idle',
    agent_session: { value: ID },
    terminal_title_stripped: label,
  }
  const io = fakeWakeHerdr({
    panes: [pane],
    workspaces: [{ workspace_id: 'w5', label: 'Workspace' }],
    inputBoxes: { [PANE]: '› \x1b[2mAsk Codex\x1b[0m' },
    shells: { [PANE]: 'pwsh.exe' },
  })
  io.busy.add(PANE)
  io.on(
    a => a[0] === 'agent' && a[1] === 'prompt' && a[3] === '/exit',
    () => {
      pane.agent = null
      pane.agent_session = null
      delete pane.agent_status
      io.busy.delete(PANE)
    },
  )
  io.on(
    a => a[0] === 'pane' && a[1] === 'run' && a[3] === LINE,
    a => {
      const woken = io.panes.find(p => p.pane_id === a[2])
      if (!woken) throw new Error('missing test pane')
      woken.agent = 'codex'
      woken.agent_session = { value: ID }
      woken.agent_status = 'idle'
    },
  )
  const clock = { now: 100_000 }
  const tabs: string[][] = []
  const log: string[] = []
  const file = join(dir, 'wake-codex.json')
  const deps: WakeEngineDeps & { codex: NonNullable<WakeEngineDeps['codex']> } = {
    herdr: io,
    homes: createProfileHomes(),
    profiles: () => profileSet([], join(dir, '.claude')),
    settings: () => wakeConfig({ enabled: true, reaper: { enabled: true, idleMinutes: 2 } }),
    sessionsFile: join(dir, 'wake-sessions.json'),
    codexFile: file,
    boardOnPath: () => true,
    archived: () => new Set(),
    scheduled: async () => false,
    log: text => log.push(text),
    now: () => clock.now,
    sleep: async ms => {
      clock.now += ms
    },
    codex: {
      herdr: io,
      codex: { line: id => `board resume --codex ${id}`, draft: codexDraft },
      hasConversation: id => id === ID,
      home: dir,
      exists: () => true,
      async newTab(workspace, folder, name) {
        tabs.push([workspace, folder, name])
        io.tabs.push({ tab_id: 't10', workspace_id: workspace, label: name })
        io.panes.push({ pane_id: 'w5:p10', tab_id: 't10', workspace_id: workspace, cwd: folder })
        return 'w5:p10'
      },
      async newWorkspace() {
        throw new Error('workspace still exists')
      },
    },
  }
  return { deps, pane, io, file, tabs, clock, log }
}

test('sleeps Codex, persists its card, and wakes the same conversation after the pane closes', async () => {
  const w = world()
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true, pane: PANE, name: label })
  expect(w.io.calls).toContainEqual(['agent', 'prompt', PANE, '/exit'])
  expect(w.io.calls).toContainEqual(['pane', 'send-text', PANE, LINE])
  expect(await engine.sleeping()).toEqual([])
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID, pane: PANE, cwd }])
  w.io.panes.splice(0)
  const reopened = createWakeEngine(w.deps)
  expect(await reopened.wake(ID)).toMatchObject({ ok: true, pane: 'w5:p10' })
  expect(w.tabs).toEqual([['w5', cwd, label]])
  expect(w.io.calls).toContainEqual(['pane', 'run', 'w5:p10', LINE])
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
})

test('the reaper logs each Codex refusal once per session and reason, even for identical names', async () => {
  const w = world()
  const other = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
  w.io.panes.push({ ...w.pane, pane_id: 'w5:p10', agent_session: { value: other } })
  w.deps.codex.hasConversation = () => true
  w.io.inputBoxes[PANE] = '› unfinished draft'
  w.io.inputBoxes['w5:p10'] = '› unfinished draft'
  const engine = createWakeEngine(w.deps)
  await engine.reapRound()
  w.clock.now += 120_000
  await engine.reapRound()
  await engine.reapRound()
  const draft = `reaper: ${label} did not go to sleep (busy, or text in its input box)`
  expect(w.log).toEqual([draft, draft])

  w.deps.boardOnPath = () => false
  await engine.reapRound()
  await engine.reapRound()
  w.deps.boardOnPath = () => true
  await engine.reapRound()
  const missing = expect.stringContaining(`reaper: ${label} cannot be put to sleep`)
  expect(w.log).toEqual([draft, draft, missing, missing])

  // Only the session that left the snapshot should log the same reason again.
  w.io.panes.shift()
  await engine.reapRound()
  w.io.panes.push(w.pane)
  await engine.reapRound()
  w.clock.now += 120_000
  await engine.reapRound()
  expect(w.log).toEqual([draft, draft, missing, missing, draft])
})

test('reaper times only idle Codex and preserves a draft, focus and recent activity', async () => {
  const w = world()
  const engine = createWakeEngine(w.deps)
  await engine.reapRound()
  w.clock.now += 120_000
  w.pane.focused = true
  await engine.reapRound()
  expect(w.io.calls.some(a => a[1] === 'prompt')).toBe(false)
  w.pane.focused = false
  w.io.inputBoxes[PANE] = '› unfinished draft'
  await engine.reapRound()
  expect(w.io.calls.some(a => a[1] === 'prompt')).toBe(false)
  w.io.inputBoxes[PANE] = '› \x1b[2mAsk Codex\x1b[0m'
  w.pane.agent_status = 'working'
  await engine.reapRound()
  w.pane.agent_status = 'done'
  await engine.reapRound()
  expect(w.io.calls.some(a => a[1] === 'prompt')).toBe(false)
  w.clock.now += 120_000
  await engine.reapRound()
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID }])
})

test('--reap-dry names a Codex pane as due exactly when the next round puts it to sleep, and says why not otherwise (#1617)', async () => {
  const MIN = 60_000
  type World = ReturnType<typeof world>
  const cases: [string, (w: World, engine: ReturnType<typeof createWakeEngine>) => void][] = [
    ['idle 2 min', () => {}],
    ['idle 1 min', w => (w.clock.now -= 1)],
    ['focused', w => (w.pane.focused = true)],
    ['herdr says working', w => (w.pane.agent_status = 'working')],
    ['excluded', w => (w.deps.settings = () => reaping({ exclude: [label] }))],
    ['excluded', w => (w.deps.settings = () => reaping({ exclude: ['workspace'] }))],
    ['held for move', (_, engine) => engine.hold(PANE, ID)],
    ['archived', w => (w.deps.archived = () => new Set([ID]))],
    ['cannot wake: ', w => (w.deps.boardOnPath = () => false)],
    ['cannot wake: ', w => (w.deps.codex.hasConversation = () => false)],
  ]
  const reaping = (more: object = {}) =>
    wakeConfig({ enabled: true, reaper: { enabled: true, idleMinutes: 2, ...more } })
  for (const [reason, change] of cases) {
    const w = world()
    const engine = createWakeEngine(w.deps)
    await engine.reapRound()
    w.clock.now += 2 * MIN
    change(w, engine)
    const plan = await engine.plan()
    expect(plan).toMatchObject([
      { pane: PANE, name: label, workspace: 'Workspace', reason: expect.stringContaining(reason) },
    ])
    expect(w.io.calls.filter(a => a[0] !== 'api')).toEqual([])
    await engine.reapRound()
    const slept = (await engine.sleepingAll()).length === 1
    expect([reason, plan[0]?.sleep]).toEqual([reason, slept])
    expect(slept).toBe(reason === 'idle 2 min')
  }
})

test('--reap-dry in a process that has not watched the pane counts a Codex idle from its last write (#1617)', async () => {
  const w = world()
  const verdict = async (lastActivity?: () => number | null) => {
    if (lastActivity) w.deps.codex.lastActivity = lastActivity
    return (await createWakeEngine({ ...w.deps, readOnly: true }).plan())[0]
  }
  expect(await verdict()).toMatchObject({ sleep: false, reason: 'idle time unknown' })
  expect(await verdict(() => null)).toMatchObject({ sleep: false, reason: 'idle time unknown' })
  expect(await verdict(() => w.clock.now - 60_000)).toMatchObject({ sleep: false, reason: 'idle 1 min', waiting: true })
  expect(await verdict(() => w.clock.now - 300_000)).toMatchObject({
    sleep: true,
    session: ID,
    cwd,
    reason: 'idle 5 min',
  })
  w.pane.agent_session = null
  expect(await verdict()).toMatchObject({ sleep: false, reason: 'no conversation id' })
})

test.each(['claude', 'agy', 'pi', undefined])('skips Codex reaper calls for pane kind %p', async kind => {
  const w = world()
  if (kind) w.pane.agent = kind
  else delete w.pane.agent
  const unexpected = () => {
    throw new Error('Codex ops used for another pane kind')
  }
  w.deps.codex.hasConversation = unexpected
  const engine = createWakeEngine(w.deps)
  await engine.reapRound()
  w.clock.now += 120_000
  await engine.reapRound()
  expect(w.io.calls.filter(a => a[0] !== 'api')).toEqual([])
})

test('closes Codex tab on sleep on win32 when beside only Sidebar and leaves pane open on linux (#888)', async () => {
  // Linux keeps original main behavior (pane stays open, no tab close).
  const wLinux = world()
  wLinux.pane.tab_id = 't2'
  wLinux.io.tabs.push(
    { tab_id: 't1', workspace_id: 'w5', label: '1', number: 1 },
    { tab_id: 't2', workspace_id: 'w5', label: 'Codex Work', number: 2 },
  )
  wLinux.io.panes.push(
    { pane_id: 'w5:p1', tab_id: 't1', workspace_id: 'w5', cwd, agent: 'claude' },
    { pane_id: 'w5:s2', tab_id: 't2', workspace_id: 'w5', cwd, label: 'Sidebar' },
  )
  wLinux.io.screens[PANE] = `PS ${cwd}> `
  const linuxEngine = createWakeEngine({ ...wLinux.deps, platform: 'linux' })
  expect(await linuxEngine.sleep(ID)).toEqual({ ok: true, pane: PANE, name: label })
  expect(wLinux.io.calls.some(c => c[1] === 'close')).toBe(false)

  // Windows closes the tab when only Sidebar sits beside it and preserves tabLabel on wake.
  const w = world()
  w.pane.tab_id = 't2'
  w.io.tabs.push(
    { tab_id: 't1', workspace_id: 'w5', label: '1', number: 1 },
    { tab_id: 't2', workspace_id: 'w5', label: 'Codex Work', number: 2 },
  )
  w.io.panes.push(
    { pane_id: 'w5:p1', tab_id: 't1', workspace_id: 'w5', cwd, agent: 'claude' },
    { pane_id: 'w5:s2', tab_id: 't2', workspace_id: 'w5', cwd, label: 'Sidebar' },
  )
  w.io.screens[PANE] = `PS ${cwd}> `
  const engine = createWakeEngine({
    ...w.deps,
    platform: 'win32',
    processTable: async () => [{ pid: 4000, ppid: 1, bytes: 1024, name: 'pwsh' }],
  })
  expect(await engine.sleep(ID)).toEqual({ ok: true, pane: PANE, name: label })
  expect(w.io.calls).toContainEqual(['tab', 'close', 't2'])
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID, pane: '' }])

  // Reopen via engine with tabLabel preserved in freed metadata.
  const reopened = createWakeEngine({ ...w.deps, platform: 'win32', processTable: async () => [] })
  expect(await reopened.wake(ID)).toEqual({ ok: true, pane: 'w5:p10', name: label })
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
})

test('submits the unchanged resume line once when pane run did not press Enter', async () => {
  const w = world()
  w.pane.terminal_id = 'terminal-original'
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true })
  w.io.on(
    a => a[1] === 'run' && a[3] === LINE,
    () => {
      w.pane.agent = null
      w.pane.agent_session = null
      delete w.pane.agent_status
      w.io.screens[PANE] = `user@Mac % ${LINE}`
    },
  )
  w.io.on(
    a => a[1] === 'send-keys' && a[3] === 'enter',
    () => {
      w.pane.agent = 'codex'
      w.pane.agent_session = { value: ID }
      w.pane.agent_status = 'idle'
    },
  )
  expect(await engine.wake(ID)).toMatchObject({ ok: true, pane: PANE })
  expect(w.io.calls.filter(a => a[1] === 'send-keys' && a[3] === 'enter')).toEqual([
    ['pane', 'send-keys', PANE, 'enter'],
  ])
})

test("Codex goes to sleep under the name it had before #1180, whatever herdr's agent name and its tab's label say", async () => {
  /** The world's Codex pane in a tab labelled as a name, with herdr's agent name for it. */
  const tabbed = () => {
    const w = world()
    w.pane.tab_id = 't2'
    w.io.tabs.push({ tab_id: 't2', workspace_id: 'w5', label: 'Codex Work', number: 2 })
    w.io.agents = [{ pane_id: PANE, name: 'codex-work' }]
    return w
  }
  const w = tabbed()
  expect(await createWakeEngine(w.deps).sleep(ID)).toEqual({ ok: true, pane: PANE, name: label })
  expect(w.pane.label).toBe(`💤 ${label}`)
  expect(JSON.parse(readFileSync(w.file, 'utf8'))[ID]).toMatchObject({ name: label })

  // No terminal title: its pane's label, as before; neither herdr's agent name nor its tab's.
  const unnamed = tabbed()
  delete unnamed.pane.terminal_title_stripped
  unnamed.pane.label = 'Codex Pane'
  expect(await createWakeEngine(unnamed.deps).sleep(ID)).toEqual({ ok: true, pane: PANE, name: 'Codex Pane' })
  expect(JSON.parse(readFileSync(unnamed.file, 'utf8'))[ID]).toMatchObject({ name: 'Codex Pane' })
})

test('#1248 Codex sleeps under its launch name unless pinned', async () => {
  for (const card of [{ spawnName: 'Helper' }, { spawnName: 'Helper', name: 'Pinned' }]) {
    const w = world()
    const engine = createWakeEngine({ ...w.deps, agyCard: () => card })
    expect(await engine.sleep(ID)).toMatchObject({ ok: true, name: card.name ?? card.spawnName })
  }
})

test('#1296 recognizes Codex woken in a new tab via cmd.exe resume wrapper, clears sleeper and logs outcome', async () => {
  const w = world()
  const baseIo = w.io
  const cmdArgs = ['C:\\WINDOWS\\system32\\cmd.exe', '/c', 'codex', '--no-daemon', 'resume', ID]
  const paneArgv = new Map<string, string[]>()
  const verifyIo: typeof baseIo = {
    ...baseIo,
    async pane(id, options) {
      const p = await baseIo.pane(id, options)
      if (!p) return null
      if (options?.verifyCodexResume && p.agent === 'codex' && !p.agent_session?.value) {
        const sid = resumedCodexSession(paneArgv.get(id) ?? [])
        if (sid) return { ...p, agent_session: { value: sid, source: 'board:codex-resume' } }
      }
      return p
    },
  }
  w.deps.herdr = verifyIo
  w.deps.codex.herdr = verifyIo

  baseIo.on(
    a => a[0] === 'pane' && a[1] === 'run' && a[3] === LINE,
    a => {
      const woken = baseIo.panes.find(p => p.pane_id === a[2])
      if (!woken) throw new Error('missing test pane')
      woken.agent = 'codex'
      woken.agent_session = null
      woken.agent_status = 'idle'
      paneArgv.set(a[2] as string, cmdArgs)
      baseIo.screens[a[2] as string] = '› Ask Codex to do anything\n  GPT-6.3-Astra · Ready · ? for shortcuts'
    },
  )

  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  baseIo.panes.splice(0)
  const reopened = createWakeEngine(w.deps)
  expect(await reopened.wake(ID)).toEqual({ ok: true, pane: 'w5:p10', name: label })
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
  expect(w.log).toContain(`woke ${label} (codex) in w5:p10 on request`)
})

test('#1296 engine clears sleeper and reuses pane when a live Codex pane already runs that thread', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  w.io.panes.splice(0)
  w.io.panes.push({
    pane_id: 'w5:p1V',
    tab_id: 't1V',
    workspace_id: 'w5',
    cwd,
    agent: 'codex',
    agent_status: 'idle',
    terminal_title_stripped: label,
    agent_session: { value: ID },
  })
  w.io.screens['w5:p1V'] = '› Ask Codex to do anything\n  GPT-6.3-Astra · Ready · ? for shortcuts'

  const reopened = createWakeEngine(w.deps)
  expect(await reopened.wake(ID)).toEqual({ ok: true, pane: 'w5:p1V', name: label, already: true })
  expect(w.tabs).toEqual([])
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
  expect(w.log).toContain(`${label} (codex) is awake again: no longer asleep in ${PANE}`)
})

test('#1296 wakeAgy second-tab guard reuses a running Codex pane and skips unrelated session-less panes', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  const sleeper = JSON.parse(readFileSync(w.file, 'utf8'))[ID]
  w.io.panes.splice(0)
  w.io.panes.push(
    {
      pane_id: 'w5:pOther',
      tab_id: 'tOther',
      workspace_id: 'w5',
      cwd,
      agent: 'codex',
      agent_status: 'idle',
      agent_session: null,
    },
    {
      pane_id: 'w5:p1V',
      tab_id: 't1V',
      workspace_id: 'w5',
      cwd,
      agent: 'codex',
      agent_status: 'idle',
      terminal_title_stripped: label,
      agent_session: { value: ID },
    },
  )
  w.io.screens['w5:p1V'] = '› Ask Codex to do anything\n  GPT-6.3-Astra · Ready · ? for shortcuts'
  w.io.calls.length = 0

  const emptySnap = { workspaces: [{ workspace_id: 'w5', label: 'Workspace' }], panes: [] }
  const outcome = await wakeAgy(w.deps.codex, sleeper, emptySnap, {
    timeoutMs: 5000,
    now: () => w.clock.now,
    sleep: async ms => {
      w.clock.now += ms
    },
    log: text => w.log.push(text),
  })
  expect(outcome).toEqual({ ok: true, pane: 'w5:p1V', already: true })
  expect(w.tabs).toEqual([])
  expect(w.io.calls).not.toContainEqual(['pane', 'get', 'w5:pOther'])
  expect(w.log).toContain(`reusing existing pane w5:p1V for ${label} (codex)`)
})

// The real snapshot() and its 10 s cache over the fake herdr binary: herdr names no session of either pane, and
// the one that counts runs Codex as Windows starts it, through cmd.exe.
test.each([
  ['no session', []],
  ['another one', ['codex', 'resume', '01a15a8a-bd97-7701-a7f7-401e4bec3150']],
] as const)(
  '#1303 a Codex resumed in a pane the snapshot has just cached with %s is found: no second tab',
  async (_, before) => {
    const w = world()
    expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
    const sleeper = JSON.parse(readFileSync(w.file, 'utf8'))[ID]
    const box = await sandbox()
    enterSandbox(box)
    const pane = (pane_id: string) => ({
      pane_id,
      tab_id: `t-${pane_id}`,
      workspace_id: 'w5',
      terminal_id: `term-${box.dir}-${pane_id}`,
      agent: 'codex',
      agent_status: 'idle',
      cwd,
    })
    const argv = (args: readonly string[]) => ({
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: args }] } },
    })
    const state = (args: readonly string[]) =>
      box.state({
        'api snapshot': {
          result: {
            snapshot: { workspaces: [{ workspace_id: 'w5' }], tabs: [], panes: [pane('w5:p1'), pane('w5:p2')] },
          },
        },
        'pane get w5:p1': { result: { pane: pane('w5:p1') } },
        'pane get w5:p2': { result: { pane: pane('w5:p2') } },
        'pane process-info --pane w5:p1': argv(['codex']),
        'pane process-info --pane w5:p2': argv(args),
        'pane read': { text: '› Ask Codex to do anything\n  GPT-6.3-Astra · Ready · ? for shortcuts' },
      })
    state(before)
    const seen = await cliWakeHerdr.snapshot()
    expect(seen.panes.map(p => p.agent_session?.value)).toEqual([undefined, before[2]])

    state(['C:\\WINDOWS\\system32\\cmd.exe', '/c', 'codex', '--no-daemon', 'resume', ID])
    const outcome = await wakeAgy({ ...w.deps.codex, herdr: cliWakeHerdr }, sleeper, seen, {
      timeoutMs: 200,
      now: () => w.clock.now,
      sleep: async ms => {
        w.clock.now += ms
      },
      log: text => w.log.push(text),
    })
    expect(outcome).toEqual({ ok: true, pane: 'w5:p2', already: true })
    expect(w.tabs).toEqual([])
    expect(box.calls().filter(c => ['run', 'send-keys', 'send-text', 'prompt'].includes(c[1] ?? ''))).toEqual([])
  },
)

test.each(['idle', 'blocked'] as const)(
  '#1296 treats Codex lock screen (%s) in new tab as a failed wake, closes opened tab, keeps sleeper and logs',
  async status => {
    const w = world()
    w.io.on(
      a => a[0] === 'pane' && a[1] === 'run' && a[3] === LINE,
      a => {
        const woken = w.io.panes.find(p => p.pane_id === a[2])
        if (!woken) throw new Error('missing test pane')
        woken.agent = 'codex'
        woken.agent_session = { value: ID }
        woken.agent_status = status
        w.io.screens[a[2] as string] = [
          '  🔒  This conversation is open in another app                                                             r to retry',
          '      Close it there and press R to continue here.',
          '   r retry   f fork   ←/esc command center   ctrl+c/q exit   ctrl+t transcript',
        ].join('\n')
      },
    )
    expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
    w.io.panes.splice(0)

    const reopened = createWakeEngine(w.deps)
    expect(await reopened.wake(ID)).toEqual({ ok: false, error: 'this conversation is open in another app' })
    expect(w.io.calls).toContainEqual(['tab', 'close', 't10'])
    expect(w.io.panes.find(p => p.pane_id === 'w5:p10')).toBeUndefined()
    expect(JSON.parse(readFileSync(w.file, 'utf8'))).toHaveProperty(ID)
    expect(w.log).toContain(`closed tab for ${label} (codex) (w5:p10): this conversation is open in another app`)
    expect(w.log).toContain(`${label} (codex) did not wake: this conversation is open in another app`)
  },
)

test('#1296 pre-existing locked pane opens no second tab, closes nothing, and logs failure', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  w.io.panes.splice(0)
  w.io.tabs.push({ tab_id: 't1W', workspace_id: 'w5', label })
  w.io.panes.push({
    pane_id: 'w5:p1W',
    tab_id: 't1W',
    workspace_id: 'w5',
    cwd,
    agent: 'codex',
    agent_status: 'blocked',
    agent_session: { value: ID },
  })
  w.io.screens['w5:p1W'] = [
    '  🔒  This conversation is open in another app                                                             r to retry',
    '      Close it there and press R to continue here.',
    '   r retry   f fork   ←/esc command center   ctrl+c/q exit   ctrl+t transcript',
  ].join('\n')

  const reopened = createWakeEngine(w.deps)
  expect(await reopened.wake(ID)).toEqual({ ok: false, error: 'this conversation is open in another app' })
  expect(w.tabs).toEqual([])
  expect(w.io.calls.some(c => c[1] === 'close')).toBe(false)
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toHaveProperty(ID)
  expect(w.log).toContain(
    `existing pane w5:p1W for ${label} (codex) is locked: this conversation is open in another app`,
  )
  expect(w.log).toContain(`${label} (codex) did not wake: this conversation is open in another app`)
})

/** Codex 0.178.0's lock screen under the conversation, as a pane 120 columns wide shows it. */
const LOCKED = [
  '› rename the invoices',
  '',
  '• Done.',
  '',
  '  🔒  This conversation is open in another app                                                             r to retry',
  '      Close it there and press R to continue here.',
  '',
  '   r retry   f fork   ←/esc command center   ^c/q exit   ^t transcript',
].join('\n')
const typedIn = (calls: string[][]) => calls.filter(a => a[0] !== 'api' && /^(?:send|run|prompt)/.test(a[1] ?? ''))

for (const asleep of [true, false])
  for (const status of ['idle', 'blocked'])
    test(`#1622 a wake of a Codex left on its lock screen presses r once and looks again (${asleep ? 'asleep for wake' : 'up already'}, herdr calls it ${status})`, async () => {
      for (const held of [false, true]) {
        const w = world()
        if (asleep) expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
        Object.assign(w.pane, { agent: 'codex', agent_session: { value: ID }, agent_status: status })
        w.io.screens[PANE] = LOCKED
        w.io.on(
          a => a[1] === 'send-keys',
          () => {
            if (held) return
            w.io.screens[PANE] = '› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  GPT-6.1-Sol low · /work/Acme · Helper'
            w.pane.agent_status = 'idle'
          },
        )
        w.io.calls.length = 0
        const answer = await createWakeEngine(w.deps).wake(ID)
        expect(answer).toMatchObject(
          held ? { ok: false, error: 'this conversation is open in another app' } : { ok: true, pane: PANE },
        )
        expect(typedIn(w.io.calls)).toEqual([['pane', 'send-keys', PANE, 'r']])
        expect(w.tabs).toEqual([])
        expect(w.io.calls.some(c => c[1] === 'close')).toBe(false)
        if (asleep) expect(ID in JSON.parse(readFileSync(w.file, 'utf8'))).toBe(held)
      }
    })

test('#1622 no key goes to a Codex that is up on any other screen', async () => {
  const update = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
  const quoted = `• It said "This conversation is open in another app", "Close it there and press R to continue here."\n\n› \x1b[2mAsk Codex\x1b[0m\n\n  GPT-6.1-Sol low · /work/Acme · Helper`
  for (const shown of [update, hooksQuestion(3), quoted])
    for (const status of ['idle', 'blocked'] as const) {
      const w = world()
      expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
      Object.assign(w.pane, { agent: 'codex', agent_session: { value: ID }, agent_status: status })
      w.io.screens[PANE] = shown
      w.io.calls.length = 0
      await createWakeEngine(w.deps).wake(ID)
      expect(typedIn(w.io.calls)).toEqual([])
    }
})

test('#1622 no key goes into a draft that quotes the lock screen, nor on that screen without its hints', async () => {
  const quoted = [
    '› The wake stops at this screen:',
    '  This conversation is open in another app',
    '  Close it there and press R to continue here.',
    '  Can you look why it stays',
    '  there when the session is',
    '  free again?',
    '',
    '  GPT-6.1-Sol low · /work/Acme · Helper',
  ].join('\n')
  for (const shown of [quoted, LOCKED.split('\n').slice(0, -1).join('\n')])
    for (const asleep of [true, false]) {
      const w = world()
      if (asleep) expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
      Object.assign(w.pane, { agent: 'codex', agent_session: { value: ID }, agent_status: 'idle' })
      w.io.screens[PANE] = shown
      w.io.calls.length = 0
      expect(await createWakeEngine(w.deps).wake(ID)).toMatchObject({
        ok: false,
        error: 'this conversation is open in another app',
      })
      expect(typedIn(w.io.calls)).toEqual([])
    }
})

test('#1622 a screen that comes back empty after r is still locked for a wake', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  Object.assign(w.pane, { agent: 'codex', agent_session: { value: ID }, agent_status: 'idle' })
  w.io.screens[PANE] = LOCKED
  w.io.on(
    a => a[1] === 'send-keys',
    () => {
      w.io.screens[PANE] = ''
    },
  )
  w.io.calls.length = 0
  expect(await createWakeEngine(w.deps).wake(ID)).toMatchObject({
    ok: false,
    error: 'this conversation is open in another app',
  })
  expect(typedIn(w.io.calls)).toEqual([['pane', 'send-keys', PANE, 'r']])
})

test('#1296 start-gate afterWait checks lock screen when pane comes up during wait', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  w.io.panes.splice(0)
  const lockScreen = [
    '  🔒  This conversation is open in another app',
    '      Close it there and press R to continue here.',
  ].join('\n')
  const startGate: NonNullable<WakeEngineDeps['startGate']> = {
    async take(o) {
      o.onWait?.({ kind: 'memory', freeMb: 800, needMb: 2048 })
      w.io.tabs.push({ tab_id: 't1W', workspace_id: 'w5', label })
      w.io.panes.push({
        pane_id: 'w5:p1W',
        tab_id: 't1W',
        workspace_id: 'w5',
        cwd,
        agent: 'codex',
        agent_status: 'idle',
        terminal_title_stripped: label,
        agent_session: { value: ID },
      })
      w.io.screens['w5:p1W'] = lockScreen
      return { ok: true, release() {} }
    },
  }

  const reopened = createWakeEngine({ ...w.deps, startGate })
  expect(await reopened.wake(ID)).toEqual({ ok: false, error: 'this conversation is open in another app' })
  expect(w.tabs).toEqual([])
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toHaveProperty(ID)
  expect(w.log).toContain(
    `existing pane w5:p1W for ${label} (codex) is locked: this conversation is open in another app`,
  )
  expect(w.log).toContain(`${label} (codex) did not wake: this conversation is open in another app`)
})

test('#1296 rememberCodex caches lock-screen reads per terminal', async () => {
  const w = world()
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  w.io.panes.splice(0)
  w.io.panes.push({
    pane_id: 'w5:p1W',
    tab_id: 't1W',
    workspace_id: 'w5',
    terminal_id: 'term-1W',
    cwd,
    agent: 'codex',
    agent_status: 'blocked',
    agent_session: { value: ID },
  })
  w.io.screens['w5:p1W'] = [
    '  🔒  This conversation is open in another app',
    '      Close it there and press R to continue here.',
  ].join('\n')
  w.io.calls.length = 0

  const reopened = createWakeEngine(w.deps)
  await reopened.remember()
  w.clock.now += 1000
  await reopened.remember()
  w.clock.now += 1000
  await reopened.remember()
  expect(w.io.calls.filter(c => c[0] === 'pane' && c[1] === 'read')).toHaveLength(1)

  w.clock.now += 10_000
  await reopened.remember()
  expect(w.io.calls.filter(c => c[0] === 'pane' && c[1] === 'read')).toHaveLength(2)
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toHaveProperty(ID)
})

test.each(['timeout', 'blocked'] as const)('#1296 logs Codex wake failure for %s', async why => {
  const w = world()
  w.deps.settings = () => wakeConfig({ enabled: true, wakeTimeoutSec: 1 })
  w.io.on(
    a => a[0] === 'pane' && a[1] === 'run' && a[3] === LINE,
    a => {
      const woken = w.io.panes.find(p => p.pane_id === a[2])
      if (!woken) throw new Error('missing test pane')
      woken.agent = 'codex'
      woken.agent_session = { value: ID }
      woken.agent_status = why === 'blocked' ? 'blocked' : 'working'
      w.io.screens[a[2] as string] = '› \x1b[2mAsk Codex\x1b[0m'
    },
  )
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  w.io.panes.splice(0)

  const expected = why === 'blocked' ? 'it waits for an answer in its terminal' : 'it did not start in time'
  expect(await createWakeEngine(w.deps).wake(ID)).toEqual({ ok: false, error: expected })
  expect(w.log).toContain(`${label} (codex) did not wake: ${expected}`)
})

test('a Codex that wakes to the question about its hooks waits for the owner: no key goes there, whatever herdr calls it (#1565)', async () => {
  for (const status of ['idle', 'blocked'] as const) {
    const w = world()
    const engine = createWakeEngine(w.deps)
    expect(await engine.sleep(ID)).toMatchObject({ ok: true })
    let asked = -1
    w.io.on(
      a => a[1] === 'run' && a[3] === LINE,
      () => {
        w.pane.agent_status = status
        w.io.screens[PANE] = hooksQuestion(3)
        asked = w.io.calls.length
      },
    )
    expect(await engine.wake(ID)).toEqual({ ok: false, error: 'it waits for an answer in its terminal' })
    expect(asked).toBeGreaterThan(0)
    expect(w.io.calls.slice(asked).filter(a => /^send/.test(a[1] ?? ''))).toEqual([])
  }
})

/** Codex takes /exit and is out of its pane only `ms` later, its shell free or behind `busy` another program. */
function slowExit(w: ReturnType<typeof world>, ms: number, then: 'free' | 'busy' | 'closed' = 'free') {
  const wait = w.deps.sleep
  let gone = Number.POSITIVE_INFINITY
  const back = { agent: w.pane.agent, agent_session: w.pane.agent_session }
  w.io.on(
    a => a[0] === 'agent' && a[1] === 'prompt' && a[3] === '/exit',
    () => {
      Object.assign(w.pane, back, { agent_status: 'idle' })
      w.io.busy.add(PANE)
      gone = w.clock.now + ms
    },
  )
  const pass = () => {
    if (w.clock.now < gone) return
    gone = Number.POSITIVE_INFINITY
    w.pane.agent = null
    w.pane.agent_session = null
    delete w.pane.agent_status
    if (then === 'free') w.io.busy.delete(PANE)
    if (then === 'closed') w.io.panes.splice(w.io.panes.indexOf(w.pane), 1)
  }
  w.deps.sleep = async n => {
    await wait?.(n)
    pass()
  }
  return pass
}

test('#1726 a Codex gone from a pane whose shell is not free sleeps: its record stays, no line is typed, it wakes in a tab', async () => {
  const w = world()
  slowExit(w, 1000, 'busy')
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true, pane: PANE, name: label })
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID, pane: PANE, cwd }])
  expect(w.io.calls.filter(a => a[1] === 'send-text')).toEqual([])
  expect(Object.keys(JSON.parse(readFileSync(w.file, 'utf8')))).toEqual([ID])
  expect(await engine.wake(ID)).toMatchObject({ ok: true, pane: 'w5:p10' })
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
})

test('#1726 a Codex whose pane closes on its exit sleeps', async () => {
  const w = world()
  slowExit(w, 1000, 'closed')
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true, name: label })
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID, pane: '' }])
})

for (const then of ['free', 'busy', 'closed'] as const)
  test(`#1726 a Codex that leaves after the wait for its exit is asleep from then on (${then})`, async () => {
    const w = world()
    w.io.panes.push({ pane_id: 'w5:p1', workspace_id: 'w5', cwd })
    const pass = slowExit(w, 40_000, then)
    const engine = createWakeEngine(w.deps)
    const refused = `${label} did not go to sleep (Codex did not exit)`
    expect(await engine.sleep(ID)).toEqual({ ok: false, error: refused })
    expect(await engine.sleepingAll()).toEqual([])
    w.clock.now += 40_000
    pass()
    await engine.reapRound()
    const at = then === 'closed' ? '' : PANE
    expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID, pane: at, cwd }])
    expect(Object.keys(JSON.parse(readFileSync(w.file, 'utf8')))).toEqual([ID])
    expect(w.log.at(-1)).toBe(`${label} (codex) left ${PANE} after the wait for its exit: asleep`)
    expect(await engine.wake(ID)).toMatchObject({ ok: true })
  })

test('#1726 a Codex that stays up keeps no record, and its user quitting it later is no sleep', async () => {
  const w = world()
  const pass = slowExit(w, 3_600_000)
  w.deps.settings = () => wakeConfig({ enabled: true })
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: false })
  await engine.reapRound()
  expect(await engine.sleepingAll()).toEqual([])
  w.clock.now += 3_600_000
  await engine.sleepingAll()
  pass()
  await engine.reapRound()
  expect(await engine.sleepingAll()).toEqual([])
  expect(JSON.parse(readFileSync(w.file, 'utf8'))).toEqual({})
})

test('#1726 a second try refused before its /exit keeps waiting for the first one to leave', async () => {
  const w = world()
  const pass = slowExit(w, 40_000)
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: false })
  w.io.inputBoxes[PANE] = ''
  expect(await engine.sleep(ID)).toMatchObject({ ok: false })
  w.clock.now += 40_000
  pass()
  await engine.reapRound()
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID }])
})

test('#1726 herdr failing while Codex leaves does not lose it', async () => {
  const w = world()
  const pass = slowExit(w, 5000)
  const read = w.io.pane
  const engine = createWakeEngine(w.deps)
  const start = w.clock.now
  w.io.pane = async (...a) => {
    if (w.clock.now > start) throw new Error('herdr timed out')
    return read(...a)
  }
  await expect(engine.sleep(ID)).rejects.toThrow('herdr timed out')
  w.io.pane = read
  w.clock.now += 5000
  pass()
  await engine.reapRound()
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID }])
})

test('#1726 a herdr that shows no pane while it starts over puts no running Codex to sleep', async () => {
  const w = world()
  slowExit(w, 3_600_000)
  w.deps.settings = () => wakeConfig({ enabled: true })
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: false })
  w.io.panes.splice(0)
  await engine.sleep('nobody')
  expect(await engine.sleepingAll()).toEqual([])
  w.io.panes.push(w.pane)
  await engine.sleep('nobody')
  expect(await engine.sleepingAll()).toEqual([])
})

test('#1726 another terminal in a pane of the same id does not get the label', async () => {
  const w = world()
  w.pane.terminal_id = 'term-1'
  const pass = slowExit(w, 40_000)
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: false })
  w.clock.now += 40_000
  pass()
  w.pane.terminal_id = 'term-2'
  await engine.sleep('nobody')
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'codex', session: ID }])
  expect(w.io.calls.filter(a => a[1] === 'rename')).toEqual([])
})

for (const [what, went] of [
  ['works on', { agent_status: 'working' }],
  ['goes on to another session', { agent_session: { value: '18fb0773-7c19-4e3d-8e9b-ceadaef29211' } }],
] as const)
  test(`#1726 a Codex that ${what} after the refusal and is quit by its user is no sleep`, async () => {
    const w = world()
    const pass = slowExit(w, 60_000)
    w.deps.settings = () => wakeConfig({ enabled: true })
    const engine = createWakeEngine(w.deps)
    expect(await engine.sleep(ID)).toMatchObject({ ok: false })
    Object.assign(w.pane, went)
    await engine.sleep('nobody')
    w.clock.now += 60_000
    pass()
    await engine.sleep('nobody')
    expect(await engine.sleepingAll()).toEqual([])
  })

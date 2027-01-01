// Antigravity (`agy`) sessions put to sleep and woken by the wake engine (#631), against the
// in-memory fake herdr and a fake clock: only an idle agy with no running subagents and an empty
// input box goes to sleep via `/exit` (with Enter retry and `Ctrl+D Ctrl+D` fallback), what wakes
// it is kept in `wake-agy.json`, `/sleeping` stays Claude-only while `/sleeping?agents=all` adds
// agy, it wakes in its pane or a new tab and reports its conversation UUID when herdr has not yet
// seen a PreInvocation, and Claude's behavior stays untouched.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAgyHome } from '../../src/adapters/agy-home.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { profileSet } from '../../src/core/profiles.ts'
import type { AgySleepers } from '../../src/core/wake/agy.ts'
import { wakeConfig } from '../../src/core/wake/config.ts'
import { type AgyOps, defaultAgyOps } from '../../src/services/wake/agy.ts'
import { createWakeEngine, type WakeEngineDeps } from '../../src/services/wake/engine.ts'
import { BLOCKED, DRAFT, deliverLive } from '../../src/services/wake/telegram.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, type FakeWakeHerdr, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { spawnCollector } from '../support/spawn-collect.ts'
import { runningSession } from '../support/wake-fixtures.ts'

const ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
const ID2 = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
const LINE = `board resume --agy ${ID}`
const RULE = '─'.repeat(40)
const agyScreen = (box = '> ') => ['● Done.', '', RULE, box, RULE, '? for shortcuts   Gemini 4 Neon · high'].join('\n')
const SURVEY_SCREEN = [
  '● Done.',
  '',
  RULE,
  '> ',
  RULE,
  " How's the CLI experience so far? Help us improve:",
  ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
].join('\n')

interface World {
  dir: string
  home: string
  project: string
  agyFile: string
  io: FakeWakeHerdr
  pane: FakePane
  ops: AgyOps
  reported: [string, string][]
  tabs: string[][]
  log: string[]
  clock: { at: number }
  hasConv: boolean
  runningHelpers: boolean
  archivedIds: Set<string>
  deps: WakeEngineDeps
}

function world(
  o: {
    argv?: string[]
    status?: string
    screen?: string
    runningHelpers?: boolean
    hasConv?: boolean
    boardOnPath?: boolean
    reaper?: { enabled?: boolean; idleMinutes?: number; exclude?: string[]; maxPerRound?: number }
    exitOn?: 'prompt' | 'enter' | 'ctrl-d' | 'ctrl-d-first' | 'never'
    reportOnWake?: boolean
  } = {},
): World {
  const dir = isolatedHome()
  const home = join(dir, 'home')
  const project = join(home, 'Проект x 50%')
  mkdirSync(project, { recursive: true })
  const pane: FakePane = {
    pane_id: 'w5:p9',
    tab_id: 't9',
    workspace_id: 'w5',
    cwd: project,
    agent: 'agy',
    agent_status: o.status ?? 'idle',
    agent_session: { value: ID },
    terminal_title_stripped: 'Gemini Dev',
  }
  const io = fakeWakeHerdr({
    panes: [pane],
    workspaces: [{ workspace_id: 'w5', label: 'Server' }],
    shells: { 'w5:p9': 'bash' },
    screens: { 'w5:p9': o.screen ?? agyScreen() },
    inputBoxes: { 'w5:p9': o.screen ?? agyScreen() },
  })
  io.busy.add('w5:p9')

  const exitOn = o.exitOn ?? 'prompt'
  const clearPane = (p: FakePane) => {
    p.agent = null
    p.agent_session = null
    delete p.agent_status
    io.busy.delete(p.pane_id)
  }

  let ctrlDCount = 0
  const basePrompt = io.prompt.bind(io)
  io.prompt = async (paneId, text) => {
    await basePrompt(paneId, text)
    if (paneId === 'w5:p9' && text === '/exit') {
      if (exitOn === 'prompt') {
        clearPane(pane)
        return
      }
      if (exitOn === 'enter') {
        io.screens['w5:p9'] = agyScreen('> /exit')
        const err = Object.assign(new Error('agent_prompt_stalled'), { code: 'agent_prompt_stalled' })
        throw err
      }
      if (exitOn === 'ctrl-d' || exitOn === 'ctrl-d-first' || exitOn === 'never') {
        const err = Object.assign(new Error('agent_prompt_stalled'), { code: 'agent_prompt_stalled' })
        throw err
      }
    }
  }

  const baseSendKeys = io.sendKeys.bind(io)
  io.sendKeys = async (paneId, key) => {
    await baseSendKeys(paneId, key)
    if (paneId === 'w5:p9' && key === 'enter' && exitOn === 'enter') clearPane(pane)
    if (paneId === 'w5:p9' && key === 'ctrl+d' && (exitOn === 'ctrl-d' || exitOn === 'ctrl-d-first')) {
      ctrlDCount++
      if (exitOn === 'ctrl-d-first' || ctrlDCount >= 2) clearPane(pane)
    }
  }

  const baseRun = io.run.bind(io)
  io.run = async (paneId, line) => {
    await baseRun(paneId, line)
    if (line === LINE) {
      const target = io.panes.find(p => p.pane_id === paneId)
      if (target) {
        target.agent = 'agy'
        target.agent_status = 'idle'
        // Simulate herdr not yet knowing agent_session before PreInvocation when reportOnWake is true.
        target.agent_session = o.reportOnWake ? null : { value: ID }
        io.busy.add(paneId)
      }
    }
  }

  const reported: [string, string][] = []
  const tabs: string[][] = []
  let next = 20
  const newPane = (workspace: string, cwd: string): string => {
    const id = `${workspace}:p${next++}`
    io.panes.push({ pane_id: id, workspace_id: workspace, cwd })
    io.shells[id] = 'bash'
    return id
  }

  const state = { hasConv: o.hasConv ?? true, runningHelpers: o.runningHelpers ?? false }
  const archivedIds = new Set<string>()
  const ops: AgyOps = {
    herdr: io,
    agyProcess: async p =>
      p === 'w5:p9' && pane.agent === 'agy'
        ? { pid: 9001, argv: o.argv ?? ['agy', '--dangerously-skip-permissions', '--conversation', ID] }
        : null,
    hasConversation: id => state.hasConv && id.toLowerCase() === ID.toLowerCase(),
    hasRunningHelpers: () => state.runningHelpers,
    sessionTitle: () => '',
    async reportSession(paneId, session) {
      reported.push([paneId, session])
      const target = io.panes.find(p => p.pane_id === paneId)
      if (target) target.agent_session = { value: session }
    },
    exists: p => existsSync(p),
    home,
    async newTab(workspace, cwd, label) {
      tabs.push(['tab', workspace, cwd, label])
      return newPane(workspace, cwd)
    },
    async newWorkspace(cwd, label) {
      tabs.push(['ws', cwd, label])
      const ws = `w${next}`
      io.workspaces.push({ workspace_id: ws, label })
      return newPane(ws, cwd)
    },
  }

  const clock = { at: Date.UTC(2026, 10, 23, 15, 0, 0) }
  const log: string[] = []
  const sessionsFile = join(dir, 'wake-sessions.json')
  const agyFile = join(dir, 'wake-agy.json')
  const deps: WakeEngineDeps = {
    herdr: io,
    homes: createProfileHomes(),
    profiles: () => profileSet([], join(home, '.claude')),
    settings: () => wakeConfig({ enabled: true, wakeTimeoutSec: 10, ...(o.reaper && { reaper: o.reaper }) }),
    sessionsFile,
    agyFile,
    agy: ops,
    agyCard: () => ({ name: 'Gemini Dev' }),
    archived: ids => new Set(ids.filter(id => archivedIds.has(id))),
    boardOnPath: () => o.boardOnPath ?? true,
    scheduled: async () => false,
    log: text => log.push(text),
    now: () => clock.at,
    sleep: async ms => {
      clock.at += ms
    },
  }
  return {
    dir,
    home,
    project,
    agyFile,
    io,
    pane,
    ops,
    reported,
    tabs,
    log,
    clock,
    get hasConv() {
      return state.hasConv
    },
    set hasConv(v) {
      state.hasConv = v
    },
    get runningHelpers() {
      return state.runningHelpers
    },
    set runningHelpers(v) {
      state.runningHelpers = v
    },
    archivedIds,
    deps,
  }
}

test('puts an idle agy session to sleep via /exit, keeps wake-agy.json, keeps /sleeping Claude-only, and wakes in its pane', async () => {
  const w = world({ reportOnWake: true })
  const engine = createWakeEngine(w.deps)

  const slept = await engine.sleep(ID)
  expect(slept).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(w.pane.label).toBe('💤 Gemini Dev')
  expect(w.io.calls).toContainEqual(['pane', 'send-text', 'w5:p9', LINE])

  const saved = JSON.parse(readFileSync(w.agyFile, 'utf8')) as AgySleepers
  expect(saved[ID]).toMatchObject({
    session: ID,
    name: 'Gemini Dev',
    pane: 'w5:p9',
    workspace: 'w5',
    workspaceLabel: 'Server',
    cwd: w.project,
    argv: ['agy', '--dangerously-skip-permissions', '--conversation', ID],
  })

  // /sleeping stays Claude-only; /sleeping?agents=all includes agy.
  expect(await engine.sleeping()).toEqual([])
  expect(await engine.sleepingAll()).toEqual([
    {
      name: 'Gemini Dev',
      pane: 'w5:p9',
      session: ID,
      workspace: 'Server',
      slept_at: new Date(saved[ID]?.slept_at ?? 0).toISOString(),
      exited: false,
      agent: 'agy',
      cwd: w.project,
    },
  ])

  // Wake in its own pane: clears prompt line, runs board resume --agy <id>, reports session UUID to herdr, clears 💤.
  const woke = await engine.wake(ID)
  expect(woke).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(w.io.calls).toContainEqual(['pane', 'send-keys', 'w5:p9', 'ctrl+u'])
  expect(w.io.calls).toContainEqual(['pane', 'run', 'w5:p9', LINE])
  expect(w.reported).toEqual([['w5:p9', ID]])
  expect(w.pane.label).toBeUndefined()
  expect(await engine.sleepingAll()).toEqual([])
})

test('handles /exit completion Enter retry and Ctrl+D Ctrl+D fallback', async () => {
  const wEnter = world({ exitOn: 'enter' })
  const eEnter = createWakeEngine(wEnter.deps)
  expect(await eEnter.sleep('w5:p9')).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(wEnter.io.calls).toContainEqual(['pane', 'send-keys', 'w5:p9', 'enter'])

  const wCtrlD = world({ exitOn: 'ctrl-d' })
  const eCtrlD = createWakeEngine(wCtrlD.deps)
  expect(await eCtrlD.sleep('w5:p9')).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(wCtrlD.io.calls.filter(c => c[0] === 'pane' && c[1] === 'send-keys' && c[3] === 'ctrl+d')).toHaveLength(2)

  // If agy already exits on the first Ctrl+D, do not send a second Ctrl+D to the shell.
  const wCtrlDFirst = world({ exitOn: 'ctrl-d-first' })
  const eCtrlDFirst = createWakeEngine(wCtrlDFirst.deps)
  expect(await eCtrlDFirst.sleep('w5:p9')).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(wCtrlDFirst.io.calls.filter(c => c[0] === 'pane' && c[1] === 'send-keys' && c[3] === 'ctrl+d')).toHaveLength(1)

  // If agy refuses to exit at all, marks.stayed() removes the sleeper record.
  const wStuck = world({ exitOn: 'never' })
  const eStuck = createWakeEngine(wStuck.deps)
  const res = await eStuck.sleep(ID)
  expect(res.ok).toBe(false)
  expect(await eStuck.sleepingAll()).toEqual([])
})

test('refuses to sleep when working, blocked, running subagents, draft text, missing board, or missing conversation', async () => {
  for (const [label, opts, match] of [
    ['working', { status: 'working' }, /not idle/],
    ['blocked', { status: 'blocked' }, /not idle/],
    ['subagents', { runningHelpers: true }, /subagents/],
    ['draft', { screen: agyScreen('> half typed') }, /input box/],
    ['no board on PATH', { boardOnPath: false }, /board is not on PATH/],
    ['no conversation', { hasConv: false }, /no transcript/],
  ] as const) {
    const w = world(opts)
    const engine = createWakeEngine(w.deps)
    const r = await engine.sleep(ID)
    expect(r.ok, label).toBe(false)
    if (!r.ok) expect(r.error, label).toMatch(match)
    expect(w.pane.agent, label).toBe('agy')
  }
})

test('wakes in a new tab when the original pane is gone or repurposed, and supports wakePane + remember cleanup', async () => {
  const w = world()
  const engine = createWakeEngine(w.deps)
  expect((await engine.sleep(ID)).ok).toBe(true)

  // Remove the pane -> sleepingAll shows pane '', wake opens a new tab in workspace w5.
  w.io.panes.length = 0
  expect((await engine.sleepingAll())[0]?.pane).toBe('')
  const woke = await engine.wake('Gemini Dev [509dfc37]')
  expect(woke).toEqual({ ok: true, pane: 'w5:p20', name: 'Gemini Dev' })
  expect(w.tabs).toEqual([['tab', 'w5', w.project, 'Gemini Dev']])

  // Sleep again in w5:p9 (restore pane), test Telegram seen() + wakePane().
  const w2 = world()
  const engine2 = createWakeEngine(w2.deps)
  expect((await engine2.sleep(ID)).ok).toBe(true)
  const seen = await engine2.seen()
  expect(seen.sessions['w5:p9']?.session).toBe(ID)
  const wp = await engine2.wakePane('w5:p9')
  expect(wp).toEqual({ ok: true })
  expect(await engine2.sleepingAll()).toEqual([])

  // Archived agy sleeper is forgotten on remember().
  const w3 = world()
  const engine3 = createWakeEngine(w3.deps)
  expect((await engine3.sleep(ID)).ok).toBe(true)
  w3.archivedIds.add(ID)
  await engine3.remember()
  expect(await engine3.sleepingAll()).toEqual([])
})

const CLAUDE_ID = '2fbcc149-2101-4190-892f-f3dbf6beca67'
const CLAUDE_BOX = [RULE, '❯ ', RULE, '? for shortcuts'].join('\n')

test('plain Claude setup never calls AgyOps, and same-shape Claude + agy UUIDs stay isolated', async () => {
  const dir = isolatedHome()
  const home = join(dir, 'home')
  const project = join(home, 'repo')
  mkdirSync(project, { recursive: true })
  const clock = { at: Date.UTC(2026, 10, 23, 15, 0, 0) }
  const claudeDir = join(home, '.claude')
  runningSession(claudeDir, {
    id: CLAUDE_ID,
    name: 'Claude Master',
    cwd: project,
    status: 'idle',
    statusUpdatedAt: clock.at - 120_000,
  })

  const claudePane: FakePane = {
    pane_id: 'w1:p1',
    tab_id: 't1',
    workspace_id: 'w1',
    cwd: project,
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: CLAUDE_ID },
    terminal_title_stripped: 'Claude Master',
  }
  const io = fakeWakeHerdr({
    panes: [claudePane],
    workspaces: [{ workspace_id: 'w1', label: 'Main' }],
    shells: { 'w1:p1': 'bash' },
    screens: { 'w1:p1': CLAUDE_BOX },
    inputBoxes: { 'w1:p1': CLAUDE_BOX },
  })
  io.busy.add('w1:p1')
  const basePrompt = io.prompt.bind(io)
  io.prompt = async (paneId, text) => {
    await basePrompt(paneId, text)
    if (paneId === 'w1:p1' && text === '/exit') {
      claudePane.agent = null
      claudePane.agent_session = null
      delete claudePane.agent_status
      io.busy.delete('w1:p1')
    }
  }
  const baseRun = io.run.bind(io)
  io.run = async (paneId, line) => {
    await baseRun(paneId, line)
    if (paneId === 'w1:p1' && line.startsWith(`board resume ${CLAUDE_ID}`)) {
      claudePane.agent = 'claude'
      claudePane.agent_status = 'idle'
      claudePane.agent_session = { value: CLAUDE_ID }
      io.busy.add('w1:p1')
    }
  }

  const bomb = (name: string): never => {
    throw new Error(`AgyOps.${name} must not be called for a plain Claude setup`)
  }
  const throwingAgy: AgyOps = {
    herdr: io,
    agyProcess: async () => bomb('agyProcess'),
    hasConversation: () => bomb('hasConversation'),
    hasRunningHelpers: () => bomb('hasRunningHelpers'),
    reportSession: async () => bomb('reportSession'),
    sessionTitle: () => bomb('sessionTitle'),
    exists: () => bomb('exists'),
    home,
    newTab: async () => bomb('newTab'),
    newWorkspace: async () => bomb('newWorkspace'),
  }
  const sessionsFile = join(dir, 'wake-sessions.json')
  const agyFile = join(dir, 'wake-agy.json')
  const engine = createWakeEngine({
    herdr: io,
    homes: createProfileHomes(),
    profiles: () => profileSet([], claudeDir),
    settings: () => wakeConfig({ enabled: true, closePanes: false, wakeTimeoutSec: 10 }),
    sessionsFile,
    agyFile,
    agy: throwingAgy,
    boardOnPath: () => true,
    scheduled: async () => false,
    log: () => {},
    now: () => clock.at,
    sleep: async ms => {
      clock.at += ms
    },
  })

  await engine.remember()
  expect(await engine.awake()).toHaveLength(1)
  expect(await engine.plan()).toHaveLength(1)
  expect(await engine.sleeping()).toEqual([])
  expect(await engine.sleepingAll()).toEqual([])

  expect(await engine.sleep(CLAUDE_ID)).toEqual({ ok: true, pane: 'w1:p1', name: 'Claude Master' })
  expect(existsSync(agyFile)).toBe(false)
  expect((await engine.sleeping()).map(s => s.session)).toEqual([CLAUDE_ID])
  expect((await engine.sleepingAll()).map(s => s.session)).toEqual([CLAUDE_ID])

  expect(await engine.wake(CLAUDE_ID)).toEqual({ ok: true, pane: 'w1:p1', name: 'Claude Master' })
  expect(existsSync(agyFile)).toBe(false)

  // Now add a sleeping agy session with a same-shape UUID beside the sleeping Claude session:
  // /sleeping returns only Claude, /sleeping?agents=all returns both, and waking Claude leaves agy asleep.
  const agySleeper = {
    session: ID,
    name: 'Gemini Dev',
    pane: 'w5:p9',
    workspace: 'w5',
    workspaceLabel: 'Server',
    cwd: project,
    argv: ['agy'],
    slept_at: clock.at,
  }
  writeFileSync(agyFile, JSON.stringify({ [ID]: agySleeper }))
  expect((await engine.sleep(CLAUDE_ID)).ok).toBe(true)

  const mixed = createWakeEngine({
    herdr: io,
    homes: createProfileHomes(),
    profiles: () => profileSet([], claudeDir),
    settings: () => wakeConfig({ enabled: true, closePanes: false, wakeTimeoutSec: 10 }),
    sessionsFile,
    agyFile,
    agy: { ...throwingAgy, hasConversation: id => id === ID },
    boardOnPath: () => true,
    scheduled: async () => false,
    log: () => {},
    now: () => clock.at,
    sleep: async ms => {
      clock.at += ms
    },
  })
  expect((await mixed.sleeping()).map(s => s.session)).toEqual([CLAUDE_ID])
  const all = await mixed.sleepingAll()
  expect(all.map(s => [s.session, 'agent' in s ? s.agent : 'claude'])).toEqual([
    [CLAUDE_ID, 'claude'],
    [ID, 'agy'],
  ])
  expect(await mixed.wake(CLAUDE_ID)).toEqual({ ok: true, pane: 'w1:p1', name: 'Claude Master' })
  expect(await mixed.sleeping()).toEqual([])
  expect((await mixed.sleepingAll()).map(s => s.session)).toEqual([ID])
})

test('closes agy tab on sleep on win32 when closePanes is on, leaves pane open on linux, and restores tabLabel (#888)', async () => {
  const wLinux = world()
  wLinux.io.tabs.push(
    { tab_id: 't1', workspace_id: 'w5', label: '1', number: 1 },
    { tab_id: 't9', workspace_id: 'w5', label: 'Agy Tab', number: 2 },
  )
  wLinux.io.panes.push(
    { pane_id: 'w5:p1', tab_id: 't1', workspace_id: 'w5', cwd: wLinux.project, agent: 'claude' },
    { pane_id: 'w5:s9', tab_id: 't9', workspace_id: 'w5', cwd: wLinux.project, label: 'Sidebar' },
  )
  wLinux.io.screens['w5:p9'] = `PS ${wLinux.project}> `
  expect(await createWakeEngine({ ...wLinux.deps, platform: 'linux' }).sleep(ID)).toEqual({
    ok: true,
    pane: 'w5:p9',
    name: 'Gemini Dev',
  })
  expect(wLinux.io.calls.some(c => c[1] === 'close')).toBe(false)

  const w = world()
  w.io.tabs.push(
    { tab_id: 't1', workspace_id: 'w5', label: '1', number: 1 },
    { tab_id: 't9', workspace_id: 'w5', label: 'Agy Tab', number: 2 },
  )
  w.io.panes.push({ pane_id: 'w5:p1', tab_id: 't1', workspace_id: 'w5', cwd: w.project, agent: 'claude' }, {
    pane_id: 'w5:s9',
    tab_id: 't9',
    workspace_id: 'w5',
    cwd: w.project,
    label: 'Sidebar',
    tokens: { 'herdr-sidebar-git': '1' },
  } as FakePane)
  w.io.screens['w5:p9'] = `PS ${w.project}> `
  const engine = createWakeEngine({
    ...w.deps,
    platform: 'win32',
    processTable: async () => [{ pid: 4000, ppid: 1, bytes: 1024, name: 'pwsh' }],
  })
  expect(await engine.sleep(ID)).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
  expect(w.io.calls).toContainEqual(['tab', 'close', 't9'])
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'agy', session: ID, pane: '' }])

  const woke = await engine.wake(ID)
  expect(woke).toEqual({ ok: true, pane: 'w5:p20', name: 'Gemini Dev' })
  expect(w.tabs).toEqual([['tab', 'w5', w.project, 'Agy Tab']])
  expect(await engine.sleepingAll()).toEqual([])
})

const SHELL = 'user@host: ~/Проект x 50%'
const TAB = 'Счёт 50% Main'
const QUOTED = `Q4's "Счёт" 50%`

/**
 * The world's agy pane as the board names it while it runs (#1180): no name on its card unless
 * `card`, the shell's terminal title, its tab labelled `tab` (a number by default), herdr's agent
 * name `agent`, its pane's `label`, its conversation titled `title` ('' by default).
 */
function named(o: { tab?: string; agent?: string; label?: string; title?: string; card?: string } = {}) {
  const w = world()
  w.pane.terminal_title_stripped = SHELL
  w.io.tabs.push({ tab_id: 't9', workspace_id: 'w5', label: o.tab ?? '1' })
  if (o.agent)
    w.io.agents = [
      { pane_id: 'w5:p1', name: 'another-agent' },
      { pane_id: 'w5:p9', name: o.agent },
    ]
  if (o.label) w.pane.label = o.label
  const engine = createWakeEngine({
    ...w.deps,
    agy: { ...w.ops, sessionTitle: id => (id === ID ? (o.title ?? '') : '') },
    agyCard: () => (o.card ? { name: o.card } : {}),
  })
  return { w, engine }
}

test("an agy session goes to sleep under the name the board shows it by: herdr's agent name, its tab's label, both, its pane's label, its conversation's title (#1180)", async () => {
  for (const [why, o, name] of [
    ["herdr's agent name, its tab numbered", { agent: 'gemini-dev-2' }, 'gemini-dev-2'],
    ["its tab's label", { tab: TAB }, TAB],
    ["its tab's label, quotes in it", { tab: QUOTED }, QUOTED],
    ["herdr's agent name the slug of its tab's label", { tab: TAB, agent: 'schet-50-main' }, TAB],
    ["its pane's label", { label: 'Pane 50%' }, 'Pane 50%'],
    ["its conversation's title", { title: 'Квартальный отчёт 50%' }, 'Квартальный отчёт 50%'],
  ] as const) {
    const { w, engine } = named(o)
    expect(await engine.sleep(ID), why).toEqual({ ok: true, pane: 'w5:p9', name })
    expect(w.pane.label, why).toBe(`💤 ${name}`)
    const saved = JSON.parse(readFileSync(w.agyFile, 'utf8')) as AgySleepers
    expect(saved[ID]?.name, why).toBe(name)
    expect(
      (await engine.sleepingAll()).map(s => [s.name, s.pane]),
      why,
    ).toEqual([[name, 'w5:p9']])
  }
})

test('a name its card was given wins; a session with nothing but a terminal title sleeps under it, as before; naming asks herdr nothing (#1180)', async () => {
  /** What herdr was asked, the 💤 label's name left out. */
  const asked = (w: World) => w.io.calls.map(c => c.join(' ').replace(/💤 .*/, '💤'))
  const pinned = named({ tab: TAB, agent: 'schet-50-main', title: 'Title', card: 'Pinned 50%' })
  expect(await pinned.engine.sleep(ID)).toEqual({ ok: true, pane: 'w5:p9', name: 'Pinned 50%' })
  expect(pinned.w.pane.label).toBe('💤 Pinned 50%')

  const bare = named()
  expect(await bare.engine.sleep(ID)).toEqual({ ok: true, pane: 'w5:p9', name: SHELL })
  expect(bare.w.pane.label).toBe(`💤 ${SHELL}`)
  const bareAsked = asked(bare.w)
  expect((await bare.engine.sleepingAll()).map(s => s.name)).toEqual([SHELL])

  // herdr is asked the same, whatever the name comes from: the snapshot already taken holds it.
  const tabbed = named({ tab: TAB, agent: 'schet-50-main' })
  expect((await tabbed.engine.sleep(ID)).ok).toBe(true)
  expect(asked(tabbed.w)).toEqual(bareAsked)
  expect(asked(pinned.w)).toEqual(bareAsked)
})

test('an agy sleeper named by its tab is woken by that name, in a new tab under it when its pane is gone (#1180)', async () => {
  for (const o of [{ tab: TAB, agent: 'schet-50-main' }, { tab: QUOTED }]) {
    const { w, engine } = named(o)
    expect((await engine.sleep(ID)).ok, o.tab).toBe(true)
    w.io.panes.length = 0
    expect(await engine.wake(o.tab), o.tab).toEqual({ ok: true, pane: 'w5:p20', name: o.tab })
    expect(w.tabs, o.tab).toEqual([['tab', 'w5', w.project, o.tab]])
    expect(w.io.calls, o.tab).toContainEqual(['pane', 'run', 'w5:p20', LINE])
    expect(await engine.sleepingAll(), o.tab).toEqual([])
  }
})

test("the real AgyOps read a conversation's title from agy's home, its preview when it has none: what wake names an agy sleeper by (#1180)", () => {
  const UNTITLED = '7c0f6a2e-1d3b-4e5f-9a8b-0c1d2e3f4a5b'
  const root = join(isolatedHome(), 'agy')
  mkdirSync(root, { recursive: true })
  const db = new Database(join(root, 'conversation_summaries.db'))
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      killed numeric NOT NULL DEFAULT false
    )
  `)
  const add = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, 4, ?, ?, ?, ?, ?, 0)')
  const at = '2026-11-23 12:47:20+00:00'
  const where = JSON.stringify(['file:///home/user/project'])
  add.run(ID, 'Квартальный отчёт 50%', 'Сделай отчёт', at, where, 'CASCADE_RUN_STATUS_IDLE', '', '')
  add.run(UNTITLED, '', ` ${QUOTED} `, at, where, 'CASCADE_RUN_STATUS_IDLE', '', '')
  db.close(false)

  const ops = defaultAgyOps(fakeWakeHerdr(), createAgyHome(root))
  expect(ops.sessionTitle(ID)).toBe('Квартальный отчёт 50%')
  expect(ops.sessionTitle(UNTITLED)).toBe(QUOTED)
  expect(ops.sessionTitle('0d6f1c2a-3b4c-4d5e-8f9a-0b1c2d3e4f5a')).toBe('')
})

test('sleep dismisses the agy feedback survey with 0 when idle or done, logs it, and never skips when working, blocked, or on real questions', async () => {
  for (const status of ['idle', 'done'] as const) {
    const w = world({ status, screen: SURVEY_SCREEN })
    w.io.on(
      a => a[0] === 'pane' && a[1] === 'send-text' && a[2] === 'w5:p9' && a[3] === '0',
      () => {
        w.io.inputBoxes['w5:p9'] = agyScreen()
        w.io.screens['w5:p9'] = agyScreen()
      },
    )
    const engine = createWakeEngine(w.deps)
    expect(await engine.sleep(ID)).toEqual({ ok: true, pane: 'w5:p9', name: 'Gemini Dev' })
    expect(w.io.calls).toContainEqual(['pane', 'send-text', 'w5:p9', '0'])
    expect(w.io.calls).toContainEqual(['agent', 'prompt', 'w5:p9', '/exit'])
    expect(w.log).toContain('dismissed feedback survey in Gemini Dev (w5:p9)')
  }

  for (const [why, status, screen, match] of [
    ['working', 'working', SURVEY_SCREEN, /not idle/],
    ['blocked', 'blocked', SURVEY_SCREEN, /not idle/],
    [
      'draft above survey',
      'idle',
      [RULE, '> unsent', RULE, ...SURVEY_SCREEN.split('\n').slice(4)].join('\n'),
      /input box/,
    ],
    ['real model question', 'idle', ['Pick one:', ' [1] Yes  [2] No  [3] Later  [0] Skip'].join('\n'), /input box/],
  ] as const) {
    const w = world({ status, screen })
    const engine = createWakeEngine(w.deps)
    const res = await engine.sleep(ID)
    expect(res.ok, why).toBe(false)
    if (!res.ok) expect(res.error, why).toMatch(match)
    expect(
      w.io.calls.some(c => c[1] === 'send-text' && c[3] === '0'),
      why,
    ).toBe(false)
  }
})

test("the end of a terminal's answer in the box holds back neither sleep nor Telegram; other text does (#1781)", async () => {
  const cleared = (w: World) =>
    w.io.on(
      a => a[1] === 'send-keys' && a[3] === 'ctrl+u',
      () => {
        w.io.inputBoxes['w5:p9'] = agyScreen()
      },
    )
  const keys = (w: World) => w.io.calls.filter(a => a[1] === 'send-keys').map(a => a[3])
  const w = world({ screen: agyScreen('> 26;2$y') })
  cleared(w)
  expect(await deliverLive(w.io, 'w5:p9', 'hello', w.deps)).toEqual({ ok: true })
  expect(keys(w)).toEqual(['ctrl+u'])
  w.io.inputBoxes['w5:p9'] = agyScreen('> 26;2$y')
  expect(await createWakeEngine(w.deps).sleep(ID)).toMatchObject({ ok: true })
  expect(keys(w)).toEqual(['ctrl+u', 'ctrl+u'])
  expect(w.log).toContain("cleared the end of a terminal's answer from the input box of Gemini Dev (w5:p9)")

  // The survey under Telegram's message; a turn or another session that began meanwhile gets nothing typed.
  for (const [then, result] of [
    [(p: FakePane) => p, { ok: true }],
    [(p: FakePane) => Object.assign(p, { agent_status: 'blocked' }), BLOCKED],
    [(p: FakePane) => Object.assign(p, { agent_session: { value: 'another' } }), BLOCKED],
  ] as const) {
    const t = world({ screen: SURVEY_SCREEN })
    t.io.on(
      a => a[1] === 'send-text' && a[3] === '0',
      () => {
        t.io.inputBoxes['w5:p9'] = agyScreen()
        then(t.pane)
      },
    )
    expect(await deliverLive(t.io, 'w5:p9', 'hello', t.deps)).toEqual(result)
    expect(t.io.calls.filter(a => a[1] === 'prompt')).toHaveLength(result === BLOCKED ? 0 : 1)
  }

  const own = world({ screen: agyScreen('> why 26;2$y') })
  expect(await deliverLive(own.io, 'w5:p9', 'hello', own.deps)).toEqual(DRAFT)
  expect((await createWakeEngine(own.deps).sleep(ID)).ok).toBe(false)
  const stays = world({ screen: agyScreen('> 26;2$y') })
  expect(await deliverLive(stays.io, 'w5:p9', 'hello', stays.deps)).toEqual(DRAFT)
  expect(stays.io.calls.some(a => a[1] === 'prompt')).toBe(false)
})

test('delivery and the reaper accept a coloured agy mode hint and protect a typed copy', async () => {
  const hint = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
  const w = world({ screen: agyScreen(`> ${hint}`), reaper: { enabled: true, idleMinutes: 5 } })
  const engine = createWakeEngine(w.deps)
  expect(await deliverLive(w.io, 'w5:p9', 'hello', {})).toEqual(DRAFT)
  await engine.reapRound()
  w.clock.at += 5 * 60_000
  await engine.reapRound()
  await engine.reapRound()
  expect(w.io.calls.some(a => a[1] === 'prompt')).toBe(false)
  const refusal = 'reaper: Gemini Dev did not go to sleep (busy, or text in its input box)'
  expect(w.log).toEqual([refusal])

  w.io.inputBoxes['w5:p9'] = agyScreen(`> \x1b[38;5;8m${hint}\x1b[0m`)
  expect(await deliverLive(w.io, 'w5:p9', 'hello', {})).toEqual({ ok: true })
  await engine.reapRound()
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'agy', session: ID }])

  // Sleep and wake between snapshots: the reaper never sees the session leave.
  expect((await engine.wake(ID)).ok).toBe(true)
  w.io.inputBoxes['w5:p9'] = agyScreen(`> ${hint}`)
  w.clock.at += 5 * 60_000
  await engine.reapRound()
  expect(w.log.filter(line => line === refusal)).toHaveLength(2)
})

test('repeated agy exit failures give one reaper log entry', async () => {
  const w = world({ exitOn: 'never', reaper: { enabled: true, idleMinutes: 5 } })
  const engine = createWakeEngine(w.deps)
  await engine.reapRound()
  w.clock.at += 5 * 60_000
  await engine.reapRound()
  await engine.reapRound()
  expect(w.log).toEqual(['reaper: Gemini Dev did not go to sleep (Antigravity did not exit)'])
})

test('idle reaper puts idle/done agy sessions to sleep after idleMinutes and respects focus, exclude, hold, maxPerRound, helpers, and deleted cwd', async () => {
  const w = world({ status: 'done', screen: SURVEY_SCREEN, reaper: { enabled: true, idleMinutes: 5 } })
  w.io.on(
    a => a[0] === 'pane' && a[1] === 'send-text' && a[2] === 'w5:p9' && a[3] === '0',
    () => {
      w.io.inputBoxes['w5:p9'] = agyScreen()
      w.io.screens['w5:p9'] = agyScreen()
    },
  )
  const engine = createWakeEngine(w.deps)

  // First round records idle start; not yet due.
  await engine.reapRound()
  expect(w.pane.agent).toBe('agy')
  expect((await engine.plan()).find(p => p.pane === 'w5:p9')).toMatchObject({
    pane: 'w5:p9',
    sleep: false,
    waiting: true,
    reason: 'idle 0 min',
  })

  // Transitioning through working resets the idle timer.
  w.clock.at += 4 * 60_000
  w.pane.agent_status = 'working'
  await engine.reapRound()
  w.clock.at += 4 * 60_000
  w.pane.agent_status = 'done'
  await engine.reapRound()
  expect(w.pane.agent).toBe('agy')

  // Focused tab keeps it up even past idleMinutes.
  w.clock.at += 5 * 60_000
  w.pane.focused = true
  expect((await engine.plan()).find(p => p.pane === 'w5:p9')).toMatchObject({ sleep: false, reason: 'focused' })
  await engine.reapRound()
  expect(w.pane.agent).toBe('agy')

  // Unfocused -> due in plan() and reaped (dismissing the survey along the way).
  w.pane.focused = false
  expect((await engine.plan()).find(p => p.pane === 'w5:p9')).toMatchObject({ sleep: true, session: ID })
  await engine.reapRound()
  expect(w.pane.agent).toBeNull()
  expect(w.io.calls).toContainEqual(['pane', 'send-text', 'w5:p9', '0'])
  expect(await engine.sleepingAll()).toMatchObject([{ agent: 'agy', session: ID }])

  // Excluded, held for move, running helpers, and deleted cwd all stay up and report their reason in plan().
  const wGuards = world({
    reaper: { enabled: true, idleMinutes: 5, exclude: ['Gemini Dev'] },
  })
  const eGuards = createWakeEngine(wGuards.deps)
  await eGuards.reapRound()
  wGuards.clock.at += 10 * 60_000
  expect((await eGuards.plan())[0]).toMatchObject({ sleep: false, reason: 'excluded' })
  await eGuards.reapRound()
  expect(wGuards.pane.agent).toBe('agy')

  const wHold = world({ reaper: { enabled: true, idleMinutes: 5 } })
  const eHold = createWakeEngine(wHold.deps)
  await eHold.reapRound()
  wHold.clock.at += 10 * 60_000
  eHold.hold('w5:p9', ID)
  expect((await eHold.plan())[0]).toMatchObject({ sleep: false, reason: 'held for move' })
  await eHold.reapRound()
  expect(wHold.pane.agent).toBe('agy')

  const wHelpers = world({ runningHelpers: true, reaper: { enabled: true, idleMinutes: 5 } })
  const eHelpers = createWakeEngine(wHelpers.deps)
  await eHelpers.reapRound()
  wHelpers.clock.at += 10 * 60_000
  expect((await eHelpers.plan())[0]).toMatchObject({ sleep: false, reason: 'has running helpers' })
  await eHelpers.reapRound()
  expect(wHelpers.pane.agent).toBe('agy')

  const wDeleted = world({ reaper: { enabled: true, idleMinutes: 5 } })
  wDeleted.pane.cwd = `${wDeleted.project}-gone (deleted)`
  const eDeleted = createWakeEngine(wDeleted.deps)
  await eDeleted.reapRound()
  wDeleted.clock.at += 10 * 60_000
  expect((await eDeleted.plan())[0]).toMatchObject({
    sleep: false,
    reason: 'cannot wake: its folder was deleted',
  })
  await eDeleted.reapRound()
  expect(wDeleted.pane.agent).toBe('agy')

  // maxPerRound is shared across agents (here two idle agy panes with maxPerRound: 1).
  const wMax = world({ reaper: { enabled: true, idleMinutes: 5, maxPerRound: 1 } })
  wMax.io.panes.push({
    pane_id: 'w5:p10',
    tab_id: 't10',
    workspace_id: 'w5',
    cwd: wMax.project,
    agent: 'agy',
    agent_status: 'idle',
    agent_session: { value: ID2 },
    terminal_title_stripped: 'Gemini Two',
  })
  wMax.io.inputBoxes['w5:p10'] = agyScreen()
  wMax.io.screens['w5:p10'] = agyScreen()
  wMax.ops.hasConversation = id => id === ID || id === ID2
  const basePromptMax = wMax.io.prompt.bind(wMax.io)
  wMax.io.prompt = async (paneId, text) => {
    await basePromptMax(paneId, text)
    if (text === '/exit') {
      const target = wMax.io.panes.find(p => p.pane_id === paneId)
      if (target) {
        target.agent = null
        target.agent_session = null
        delete target.agent_status
      }
    }
  }
  const eMax = createWakeEngine(wMax.deps)
  await eMax.reapRound()
  wMax.clock.at += 10 * 60_000
  await eMax.reapRound()
  expect(await eMax.sleepingAll()).toHaveLength(1)
})

test('#1248 native rename survives sleep and wake on the same SID', async () => {
  const title = 'Новое имя 50%-ab'
  const w = world()
  w.ops.sessionNativeTitle = () => title
  w.ops.sessionTitle = () => title
  const engine = createWakeEngine({ ...w.deps, agyCard: () => ({ spawnName: 'Helper' }) })
  const check = await spawnCollector(w.io, engine, ID)
  await check(false, title)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true, name: title })
  await check(true, title)
  await check(true, title, '')
  expect(await engine.wake(ID)).toMatchObject({ ok: true, name: title })
  await check(false, title)
})

test('#1296 agy wake timeout logs outcome and skips Codex lock-screen pane reads', async () => {
  const w = world()
  w.deps.settings = () => wakeConfig({ enabled: true, wakeTimeoutSec: 2 })
  const engine = createWakeEngine(w.deps)
  expect(await engine.sleep(ID)).toMatchObject({ ok: true })
  w.io.run = async (paneId, line) => {
    w.io.calls.push(['pane', 'run', paneId, line])
  }
  w.io.calls.length = 0
  expect(await engine.wake(ID)).toEqual({ ok: false, error: 'it did not start in time' })
  expect(w.log).toContain('Gemini Dev (agy) did not wake: it did not start in time')
  expect(w.io.calls.some(c => c[0] === 'pane' && c[1] === 'read')).toBe(false)
})

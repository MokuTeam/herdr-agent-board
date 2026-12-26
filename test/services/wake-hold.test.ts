// A pane a move to another agent holds (#1117, `board switch`): the wake engine
// (src/services/wake/engine.ts) and its Telegram router (src/services/wake/telegram.ts) leave it
// alone while the board swaps the session in it, against the in-memory fake herdr, a fake clock and
// a temp home. Once the move is done, wake forgets the old session wherever it kept it, so nothing
// wakes it into that pane again.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { findProfileDirs } from '../../src/adapters/profiles.ts'
import { createMoveRecord, listMoveRecords, type MoveRecord } from '../../src/adapters/switch-records.ts'
import { askWakeToForget, peekWakeForget } from '../../src/adapters/wake-files.ts'
import { scheduledJobs } from '../../src/adapters/wake-transcripts.ts'
import { mergeProfiles, profileSet } from '../../src/core/profiles.ts'
import { wakeConfig } from '../../src/core/wake/config.ts'
import type { RouteItem } from '../../src/core/wake/route.ts'
import { isFreed, type WakeSessions } from '../../src/core/wake/sessions.ts'
import type { BoardWake } from '../../src/integrations/wake.ts'
import { recoverSwitches } from '../../src/services/session-switch.ts'
import type { AgyOps } from '../../src/services/wake/agy.ts'
import { createWakeEngine, type WakeEngineDeps } from '../../src/services/wake/engine.ts'
import { withPane } from '../../src/services/wake/pane-ops.ts'
import type { TabOps } from '../../src/services/wake/tabs.ts'
import { AWAY, createTelegram, MOVING as MOVING_NOTE } from '../../src/services/wake/telegram.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, type FakeWakeHerdr, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { runningSession, SID, SID2 } from '../support/wake-fixtures.ts'

/** An Antigravity conversation id. */
const AGY = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const AGY2 = '4e5f6071-8293-4b4c-9d5e-f6a7b8c9d0e1'
/** A project folder with spaces, Cyrillic and %. */
const PROJECT = process.platform === 'win32' ? 'C:\\Work\\Проект x 50%' : '/work/Проект x 50%'
const MINUTE = 60_000
const MOVING = 'it is being moved to another agent: try again in a minute'

// Claude Code's input box as `herdr agent read --ansi` captures it, with nothing typed in it.
const RULE = `\x1b[38;2;136;136;136m${'─'.repeat(60)}\x1b[0m`
const EMPTY_BOX = ['● done', '', RULE, `❯ \x1b[2mTry "fix the tests"\x1b[0m`, RULE, '  ⏵⏵ bypass permissions on'].join(
  '\n',
)

/**
 * A temp home with a Default profile folder, a fake herdr with these panes (each with an empty input
 * box), wake's session file (and its agy file) when given, wake on, and a clock that moves on at once
 * by what is slept.
 */
function world(o: { panes: FakePane[]; sessions?: WakeSessions; agys?: unknown; reaper?: boolean }) {
  const dir = isolatedHome()
  const home = join(dir, 'home')
  const claude = join(home, '.claude')
  mkdirSync(claude, { recursive: true })
  writeFileSync(join(claude, 'settings.json'), '{}')
  const file = join(dir, 'state', 'wake-sessions.json')
  mkdirSync(dirname(file), { recursive: true })
  if (o.sessions) writeFileSync(file, JSON.stringify(o.sessions))
  if (o.agys) writeFileSync(join(dirname(file), 'wake-agy.json'), JSON.stringify(o.agys))
  const io = fakeWakeHerdr({
    panes: o.panes,
    workspaces: [{ workspace_id: 'w1', label: 'Main' }],
    inputBoxes: Object.fromEntries(o.panes.map(p => [p.pane_id, EMPTY_BOX])),
  })
  const set = profileSet(mergeProfiles(undefined, findProfileDirs(home), home, claude).list, claude)
  const settings = wakeConfig({ enabled: true, reaper: { enabled: o.reaper ?? false } })
  const clock = { at: Date.now() }
  const log: string[] = []
  const deps: WakeEngineDeps = {
    herdr: io,
    homes: createProfileHomes(),
    profiles: () => set,
    settings: () => settings,
    sessionsFile: file,
    boardOnPath: () => true,
    scheduled: path => scheduledJobs(path, clock.at),
    log: text => {
      log.push(text)
    },
    now: () => clock.at,
    sleep: ms => {
      clock.at += ms
      return Promise.resolve()
    },
  }
  return { dir, claude, file, io, log, clock, deps }
}

const claudePane = (pane: string, session: string): FakePane => ({
  pane_id: pane,
  tab_id: 't1',
  workspace_id: 'w1',
  cwd: PROJECT,
  agent: 'claude',
  agent_status: 'idle',
  agent_session: { value: session },
})

const is =
  (...words: string[]) =>
  (argv: string[]) =>
    words.every((w, i) => argv[i] === w)

/** Claude leaves the pane on /exit, and its registry entry (`registry`) goes with it. */
function exitsOnPrompt(io: FakeWakeHerdr, pane: FakePane, registry: string): void {
  io.on(is('agent', 'prompt', pane.pane_id, '/exit'), () => leaves(io, pane, registry))
}

/** Claude gone from the pane (the board typed /exit there), its registry entry with it. */
function leaves(io: FakeWakeHerdr, pane: FakePane, registry: string): void {
  pane.agent = null
  pane.agent_session = null
  delete pane.agent_status
  io.busy.delete(pane.pane_id)
  rmSync(registry, { force: true })
}

const readSessions = (file: string): WakeSessions => JSON.parse(readFileSync(file, 'utf8'))
/** What was typed or pressed in a pane, and its renames. */
const touched = (io: FakeWakeHerdr): string[][] =>
  io.calls.filter(
    c => (c[0] === 'pane' && ['run', 'send-keys', 'send-text', 'rename'].includes(c[1] ?? '')) || c[1] === 'prompt',
  )
/** The panes /exit was typed into, in order. */
const exits = (io: FakeWakeHerdr): string[] =>
  io.calls.filter(c => c[0] === 'agent' && c[1] === 'prompt' && c[3] === '/exit').map(c => c[2] ?? '')

test('a held pane: Claude leaving it is neither marked exited nor renamed; without the hold it is', async () => {
  for (const held of [true, false]) {
    const pane = claudePane('w1:p1', SID)
    const w = world({ panes: [pane] })
    runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
    const engine = createWakeEngine(w.deps)
    await engine.remember()
    if (held) expect(engine.hold('w1:p1', SID)).toEqual({ ok: true, until: w.clock.at + 10 * MINUTE })
    leaves(w.io, pane, join(w.claude, 'sessions', '1.json'))
    w.clock.at += MINUTE
    await engine.remember()

    const entry = readSessions(w.file)['w1:p1']
    expect(entry?.session).toBe(SID)
    if (held) {
      expect(entry?.slept_at).toBeUndefined()
      expect(entry?.exited).toBeUndefined()
      expect(touched(w.io)).toEqual([])
    } else {
      expect(entry).toMatchObject({ exited: true })
      expect(touched(w.io)).toEqual([['pane', 'rename', 'w1:p1', '💤 Billing']])
    }
  }
})

test('while a move holds the pane, wake and sleep refuse it by pane, session id or name, and wakePane waits', async () => {
  const pane = claudePane('w1:p1', SID)
  const w = world({ panes: [pane] })
  runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
  exitsOnPrompt(w.io, pane, join(w.claude, 'sessions', '1.json'))
  const engine = createWakeEngine(w.deps)
  await engine.remember()
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  expect(engine.held('w1:p1')).toBe(true)
  expect(engine.held('w1:p2')).toBe(false)

  for (const target of ['w1:p1', SID, SID.toUpperCase(), 'Billing']) {
    expect(await engine.sleep(target)).toEqual({ ok: false, error: MOVING })
    expect(await engine.wake(target)).toEqual({ ok: false, error: MOVING })
  }
  expect(await engine.wakePane('w1:p1')).toEqual({ ok: false, why: 'busy', error: MOVING })
  expect(touched(w.io)).toEqual([])

  // Let go of: as before.
  expect(engine.release('w1:p1', SID)).toEqual({ ok: true, released: true })
  expect(engine.held('w1:p1')).toBe(false)
  expect(await engine.sleep('w1:p1')).toEqual({ ok: true, pane: 'w1:p1', name: 'Billing' })
  expect(exits(w.io)).toEqual(['w1:p1'])
})

test('a held pane is refused by the name of the agy session in it too, and nothing is typed', async () => {
  const pane: FakePane = { ...claudePane('w1:p1', AGY), agent: 'agy', terminal_title_stripped: 'Notes' }
  const w = world({ panes: [pane] })
  const engine = createWakeEngine(w.deps)
  await engine.remember()
  expect(engine.hold('w1:p1', AGY)).toMatchObject({ ok: true })

  for (const target of ['w1:p1', AGY, 'Notes', 'notes']) {
    expect(await engine.wake(target)).toEqual({ ok: false, error: MOVING })
    expect(await engine.sleep(target)).toEqual({ ok: false, error: MOVING })
  }
  expect(touched(w.io)).toEqual([])
})

test('a sleeper a move holds (#1129) by its session id: refused by its id or name, agy too; nothing opened until let go of', async () => {
  const at = Date.now() - MINUTE
  const freed = { pane: 'w1:p7', workspace: 'w1', workspaceLabel: 'Main', topic: 'Billing', at }
  const w = world({
    panes: [],
    sessions: {
      [SID]: {
        session: SID,
        name: 'Billing',
        cwd: PROJECT,
        seen_at: at,
        slept_at: at,
        freed: { ...freed, at: Date.now() },
      },
    },
    agys: {
      [AGY]: {
        session: AGY,
        name: 'Notes',
        pane: 'w1:p3',
        workspace: 'w1',
        cwd: PROJECT,
        argv: [],
        slept_at: at,
        freed,
      },
    },
  })
  const opened: string[] = []
  const tabs: TabOps = {
    newTab: async (ws, _cwd, label) => {
      opened.push(`${ws} ${label}`)
      throw new Error('no new tab in this test')
    },
    newWorkspace: async (_cwd, label) => {
      opened.push(label)
      throw new Error('no new workspace in this test')
    },
    exists: () => true,
    home: w.dir,
  }
  const agy: AgyOps = {
    ...tabs,
    herdr: w.io,
    hasConversation: () => true,
    agyProcess: async () => null,
    hasRunningHelpers: () => false,
    reportSession: async () => {},
    sessionTitle: () => '',
  }
  const engine = createWakeEngine({ ...w.deps, tabs, agy })
  expect(engine.hold(AGY, AGY)).toMatchObject({ ok: true })
  expect(engine.hold(SID, SID)).toMatchObject({ ok: true })
  for (const target of [AGY, 'Notes', 'notes', SID, 'Billing'])
    expect(await engine.wake(target)).toEqual({ ok: false, error: MOVING })
  expect(await engine.wakePane(SID)).toEqual({ ok: false, why: 'busy', error: MOVING })
  // Its pane closed a moment ago, picked by the router before that (#243): held as well.
  expect(await engine.wakePane('w1:p7')).toEqual({ ok: false, why: 'busy', error: MOVING })
  expect(opened).toEqual([])
  expect(touched(w.io)).toEqual([])

  // Let go of: woken by its name as before, in a new tab where it was.
  expect(engine.release(AGY, AGY)).toEqual({ ok: true, released: true })
  await engine.wake('Notes').catch(() => null)
  expect(opened).toEqual(['w1 Notes'])
})

test("a sleeper's move kept as it is (#1129): held again at every look, past the hold's ten minutes and a wake started again; nothing wakes the old session", async () => {
  const long = Date.now() - 60 * MINUTE
  // The target agy at its folder's trust question, herdr naming no session for it yet: in the pane
  // the kept sleeper slept in, and in the tab the move opened for the one whose pane wake closed.
  const atDialog = (pane: string, tab: string, terminal: string): FakePane => ({
    pane_id: pane,
    tab_id: tab,
    workspace_id: 'w1',
    cwd: PROJECT,
    agent: 'agy',
    agent_status: 'blocked',
    terminal_id: terminal,
  })
  const w = world({
    // The kept pane keeps its 💤 label until the move ends.
    panes: [{ ...atDialog('w1:p2', 't2', 'term-2'), label: '💤 Notes' }, atDialog('w1:p7', 't7', 'term-7')],
    sessions: {
      'w1:p2': { session: SID2, name: 'Notes', cwd: PROJECT, seen_at: long, slept_at: long },
      [SID]: {
        session: SID,
        name: 'Billing',
        cwd: PROJECT,
        seen_at: long,
        slept_at: long,
        freed: { pane: 'w1:p1', workspace: 'w1', workspaceLabel: 'Main', topic: 'Billing', at: long },
      },
    },
  })
  const opened: string[] = []
  const tabs: TabOps = {
    newTab: async (ws, _cwd, label) => {
      opened.push(`${ws} ${label}`)
      throw new Error('no new tab in this test')
    },
    newWorkspace: async (_cwd, label) => {
      opened.push(label)
      throw new Error('no new workspace in this test')
    },
    exists: () => true,
    home: w.dir,
  }
  const agy: AgyOps = {
    ...tabs,
    herdr: w.io,
    hasConversation: () => true,
    agyProcess: async () => null,
    hasRunningHelpers: () => false,
    reportSession: async () => {},
    sessionTitle: () => '',
  }
  const record = (
    key: string,
    name: string,
    pane: string,
    terminal: string,
    slept: NonNullable<MoveRecord['slept']>,
  ): MoveRecord => ({
    v: 1,
    pid: process.pid,
    at: long,
    ended: Date.now(),
    phase: 'starting',
    key,
    name,
    pane,
    terminal,
    cwd: PROJECT,
    label: null,
    log: `claude-${key}`,
    source: { agent: 'claude', session: key, profile: 'default' },
    target: { agent: 'agy', session: AGY },
    typedAt: Date.now() - 5 * MINUTE,
    slept,
  })
  const start = () => createWakeEngine({ ...w.deps, tabs, agy })
  type Engine = ReturnType<typeof start>
  // The web board's look, with wake as the board reaches it.
  const look = (engine: Engine) =>
    recoverSwitches({
      io: w.io,
      agyRoot: w.dir,
      agyProgram: ['agy'],
      commit: async () => ({ ok: true }),
      log: () => {},
      now: () => w.clock.at,
      wake: {
        hold: async (pane: string, session: string, release?: boolean, renew?: boolean) =>
          release ? engine.release(pane, session) : engine.hold(pane, session, renew),
        moved: async (pane: string, from: string) => engine.moved(pane, from),
      } as unknown as BoardWake,
    })
  const refused = async (engine: Engine) => {
    // By its name wake finds nothing asleep in a pane the target runs in; by its id or pane, held.
    expect(await engine.wake('Notes')).toEqual({ ok: false, error: 'no session named Notes in herdr' })
    for (const target of [SID2, 'Billing', 'billing', SID])
      expect([target, await engine.wake(target)]).toEqual([target, { ok: false, error: MOVING }])
    for (const pane of ['w1:p2', SID])
      expect([pane, await engine.wakePane(pane)]).toEqual([pane, { ok: false, why: 'busy', error: MOVING }])
  }

  // The moves held both as they began, and stopped at agy's question.
  const first = start()
  expect(first.hold('w1:p2', SID2)).toMatchObject({ ok: true })
  expect(first.hold(SID, SID)).toMatchObject({ ok: true })
  createMoveRecord(record(SID2, 'Notes', 'w1:p2', 'term-2', { hold: 'w1:p2' }))
  createMoveRecord(record(SID, 'Billing', 'w1:p7', 'term-7', { hold: SID, opened: true }))
  // The web board looks every half minute, past the hold's ten minutes.
  for (let i = 0; i < 21; i++) {
    w.clock.at += MINUTE / 2
    expect((await look(first)).settled).toBe(0)
  }
  await refused(first)
  // Wake started again holds nothing until the next look, which holds both again.
  const again = start()
  await look(again)
  await refused(again)
  expect(opened).toEqual([])
  expect(touched(w.io)).toEqual([])
  expect(listMoveRecords()).toHaveLength(2)
  // A hold taken again while it lasts is not said again: once by each wake.
  expect(w.log.filter(l => l === `w1:p2 held for ${SID2}: it moves to another agent`)).toHaveLength(2)
})

test("a sleeper's move that waits for wake to forget it (#1129): its old session held by its id; the target in its pane sleeps as any, the old session wakes by nothing", async () => {
  const long = Date.now() - 60 * MINUTE
  // Claude sleeper Notes moved to agy in its own pane; wake keeps its entry there.
  const target: FakePane = { ...claudePane('w1:p2', AGY), agent: 'agy', terminal_title_stripped: 'Agy' }
  const w = world({
    panes: [target],
    sessions: { 'w1:p2': { session: SID2, name: 'Notes', cwd: PROJECT, seen_at: long, slept_at: long } },
  })
  const engine = createWakeEngine(w.deps)
  expect(engine.hold(SID2, SID2)).toMatchObject({ ok: true })
  // The pane is the target's: nothing holds it.
  expect(engine.held('w1:p2')).toBe(false)
  expect(await engine.sleep('w1:p2')).not.toEqual({ ok: false, error: MOVING })
  // The old session, by its id or the pane wake keeps it under; by its name once the pane is at a shell.
  expect(await engine.wake(SID2)).toEqual({ ok: false, error: MOVING })
  expect(await engine.wakePane('w1:p2')).toEqual({ ok: false, why: 'busy', error: MOVING })
  delete target.agent
  delete target.agent_status
  delete target.agent_session
  w.io.calls.length = 0
  for (const name of ['Notes', 'w1:p2', SID2])
    expect([name, await engine.wake(name)]).toEqual([name, { ok: false, error: MOVING }])
  expect(await engine.wakePane('w1:p2')).toEqual({ ok: false, why: 'busy', error: MOVING })
  expect(touched(w.io)).toEqual([])
  // Let go of: as before.
  expect(engine.release(SID2, SID2)).toEqual({ ok: true, released: true })
  expect(await engine.wake('Notes')).not.toEqual({ ok: false, error: MOVING })
})

test("an agy sleeper held by its id (#1129): the router's wakePane of its own pane refused, nothing typed; let go of, woken there as before", async () => {
  const at = Date.now() - MINUTE
  // Moved to Claude Code, wake did not forget it; the target exited, and its pane shows a shell again.
  const w = world({
    panes: [{ pane_id: 'w1:p3', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT }],
    agys: {
      [AGY]: { session: AGY, name: 'Notes', pane: 'w1:p3', workspace: 'w1', cwd: PROJECT, argv: [], slept_at: at },
    },
  })
  const agy: AgyOps = {
    newTab: async () => {
      throw new Error('no new tab in this test')
    },
    newWorkspace: async () => {
      throw new Error('no new workspace in this test')
    },
    exists: () => true,
    home: w.dir,
    herdr: w.io,
    hasConversation: () => true,
    agyProcess: async () => null,
    hasRunningHelpers: () => false,
    reportSession: async () => {},
    sessionTitle: () => '',
  }
  const engine = createWakeEngine({ ...w.deps, agy })
  expect(engine.hold(AGY, AGY)).toMatchObject({ ok: true })
  expect(await engine.wakePane('w1:p3')).toEqual({ ok: false, why: 'busy', error: MOVING })
  expect(touched(w.io)).toEqual([])
  // Let go of: the router wakes it in its own pane, as before.
  expect(engine.release(AGY, AGY)).toEqual({ ok: true, released: true })
  expect(await engine.wakePane('w1:p3')).not.toEqual({ ok: false, why: 'busy', error: MOVING })
  expect(touched(w.io).length).toBeGreaterThan(0)
})

test('a hold runs out after ten minutes; release lets go only of the session it names', async () => {
  const w = world({ panes: [claudePane('w1:p1', SID)] })
  const engine = createWakeEngine(w.deps)
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  w.clock.at += 10 * MINUTE - 1
  expect(engine.held('w1:p1')).toBe(true)
  w.clock.at += 1
  expect(engine.held('w1:p1')).toBe(false)
  expect(w.log).toContain(`the hold on w1:p1 for ${SID} ran out`)

  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  // A release for another session lets go of nothing, and says so.
  expect(engine.release('w1:p1', SID2)).toEqual({ ok: false, error: `w1:p1 is held for ${SID}` })
  expect(engine.held('w1:p1')).toBe(true)
  expect(engine.release('w1:p1', SID)).toEqual({ ok: true, released: true })
  expect(engine.held('w1:p1')).toBe(false)
  expect(engine.release('w1:p1', SID)).toEqual({ ok: true, released: false })
})

test('a hold is refused while wake works in the pane, or holds it for another session', async () => {
  const w = world({ panes: [claudePane('w1:p1', SID)] })
  const engine = createWakeEngine(w.deps)
  let done = (): void => {}
  const gate = new Promise<void>(resolve => {
    done = resolve
  })
  const busy = withPane('w1:p1', () => gate)
  expect(engine.hold('w1:p1', SID)).toEqual({
    ok: false,
    error: 'wake is busy with w1:p1 right now: try again in a minute',
  })
  done()
  await busy
  await Bun.sleep(0)
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  expect(engine.hold('w1:p1', SID2)).toEqual({ ok: false, error: `w1:p1 is held for ${SID}` })
  // The same session again: held anew.
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  expect(engine.hold('', SID)).toEqual({ ok: false, error: 'a hold names a pane and a session' })
  expect(engine.hold('w1:p1', undefined)).toEqual({ ok: false, error: 'a hold names a pane and a session' })
})

test('moved: the old session forgotten wherever wake keeps it, the hold let go of, the others kept', async () => {
  const at = Date.now() - MINUTE
  const w = world({
    panes: [claudePane('w1:p2', SID2), { pane_id: 'w1:p1', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT }],
    sessions: {
      'w1:p1': { session: SID, name: 'Billing', seen_at: at },
      // An older pane it was asleep in, and a sleeper of it whose pane wake closed (#204), kept
      // under its session id: forgotten too.
      'w1:p9': { session: SID, name: 'Billing', seen_at: at - MINUTE, slept_at: at - MINUTE, exited: true },
      [SID]: {
        session: SID,
        name: 'Billing',
        seen_at: at - 2 * MINUTE,
        slept_at: at - 2 * MINUTE,
        freed: { pane: 'w1:p7', workspace: 'w1', workspaceLabel: 'Main', topic: 'Billing', at: at - 2 * MINUTE },
      },
      'w1:p2': { session: SID2, name: 'Ledger', seen_at: at },
    },
    agys: { [AGY]: { session: AGY, name: 'Notes', pane: 'w1:p3', cwd: PROJECT, argv: [], slept_at: at } },
  })
  const engine = createWakeEngine(w.deps)
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })

  expect(isFreed(readSessions(w.file)[SID])).toBe(true)
  expect(engine.moved('w1:p1', SID.toUpperCase())).toEqual({ ok: true, forgot: 3 })
  expect(engine.held('w1:p1')).toBe(false)
  expect(Object.keys(readSessions(w.file))).toEqual(['w1:p2'])
  // agy to Claude: the agy session forgotten, the Claude one that now runs in the pane kept.
  expect(engine.moved('w1:p2', AGY)).toEqual({ ok: true, forgot: 1 })
  expect(Object.keys(readSessions(w.file))).toEqual(['w1:p2'])
  expect(JSON.parse(readFileSync(join(dirname(w.file), 'wake-agy.json'), 'utf8'))).toEqual({})
  expect(engine.moved('w1:p2', AGY)).toEqual({ ok: true, forgot: 0 })
  expect(engine.moved('w1:p2', '')).toEqual({ ok: false, error: 'a move names its pane and the session it left' })
  expect(await engine.sleepingAll()).toEqual([])
})

test('a renewal that comes after the move ended (#1181): refused, the pane held by nothing; one of a sleeper wake still keeps, taken', async () => {
  const at = Date.now() - 60 * MINUTE
  for (const agent of ['claude', 'agy'] as const) {
    const id = agent === 'claude' ? SID : AGY
    const w = world({
      panes: [{ pane_id: 'w1:p1', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT }],
      ...(agent === 'claude'
        ? { sessions: { 'w1:p1': { session: SID, name: 'Billing', cwd: PROJECT, seen_at: at, slept_at: at } } }
        : { agys: { [AGY]: { session: AGY, name: 'Billing', pane: 'w1:p1', cwd: PROJECT, argv: [], slept_at: at } } }),
    })
    const engine = createWakeEngine(w.deps)
    expect(engine.hold('w1:p1', id)).toMatchObject({ ok: true })
    expect(engine.hold('w1:p1', id.toUpperCase(), true)).toMatchObject({ ok: true })
    expect(engine.moved('w1:p1', id)).toEqual({ ok: true, forgot: 1 })
    // The look read the move's record before its end, and its renewal lands after it.
    expect(engine.hold('w1:p1', id, true)).toEqual({
      ok: false,
      error: `wake keeps ${id} no more: its hold is not renewed`,
    })
    expect(engine.held('w1:p1')).toBe(false)
  }
})

/** Two moved sleepers wake still keeps, Claude's in its pane and by its id, agy's, and one no move took. */
function movedSleepers(at: number) {
  const freed = { pane: 'w1:p7', workspace: 'w1', workspaceLabel: 'Main', topic: 'Billing', at }
  const agy = { name: 'Notes', cwd: PROJECT, argv: [], slept_at: at }
  return {
    panes: [
      { pane_id: 'w1:p1', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT },
      { pane_id: 'w1:p2', tab_id: 't2', workspace_id: 'w1', cwd: PROJECT, label: '💤 Ledger' },
    ] satisfies FakePane[],
    sessions: {
      'w1:p1': { session: SID, name: 'Billing', cwd: PROJECT, seen_at: at, slept_at: at },
      [SID]: { session: SID, name: 'Billing', cwd: PROJECT, seen_at: at, slept_at: at, freed },
      'w1:p2': { session: SID2, name: 'Ledger', cwd: PROJECT, seen_at: at, slept_at: at },
    } as WakeSessions,
    agys: { [AGY]: { session: AGY, pane: 'w1:p3', ...agy }, [AGY2]: { session: AGY2, pane: 'w1:p4', ...agy } },
  }
}

test('wake down as a move was given up, started later (#1172): the old sessions the board wrote down are dropped at its start, the others stay, and the file goes', async () => {
  const at = Date.now() - 60 * MINUTE
  const w = world(movedSleepers(at))
  const file = join(dirname(w.file), 'wake-forget.json')
  askWakeToForget(SID.toUpperCase(), Date.now(), file)
  askWakeToForget(AGY, Date.now(), file)
  const engine = createWakeEngine(w.deps)
  expect(Object.keys(readSessions(w.file))).toEqual(['w1:p2'])
  expect(Object.keys(JSON.parse(readFileSync(join(dirname(w.file), 'wake-agy.json'), 'utf8')))).toEqual([AGY2])
  expect(existsSync(file)).toBe(false)
  for (const target of [SID, 'Billing', AGY])
    expect(await engine.wake(target)).toEqual({ ok: false, error: `no session named ${target} in herdr` })
  expect((await engine.sleepingAll()).map(s => s.session)).toContain(SID2)
})

test('wake up but refusing as a move was given up (#1172): dropped at its next look with the hold the move left; nothing written by a wake that only reads', async () => {
  const at = Date.now() - 60 * MINUTE
  const w = world(movedSleepers(at))
  const file = join(dirname(w.file), 'wake-forget.json')
  const engine = createWakeEngine(w.deps)
  await engine.remember()
  expect(engine.hold(SID, SID)).toMatchObject({ ok: true })
  askWakeToForget(SID, Date.now(), file)
  // Held until that look, as the move left it.
  expect(await engine.wakePane('w1:p1')).toEqual({ ok: false, why: 'busy', error: MOVING })
  const peeking = createWakeEngine({ ...w.deps, readOnly: true })
  await peeking.remember()
  expect(existsSync(file)).toBe(true)
  expect(Object.keys(readSessions(w.file))).toContain('w1:p1')

  await engine.remember()
  expect(Object.values(readSessions(w.file)).map(s => s.session)).toEqual([SID2])
  expect(engine.held(SID)).toBe(false)
  expect(existsSync(file)).toBe(false)
  expect(await engine.wakePane('w1:p1')).toEqual({
    ok: false,
    why: 'line',
    error: 'no Claude session is known in w1:p1',
  })
  expect(touched(w.io)).toEqual([])
})

test('an old session its owner resumed after the give-up, asleep again (#1172): kept, the entry of the file gone', async () => {
  const given = Date.now() - 30 * MINUTE
  const w = world(movedSleepers(given + MINUTE))
  const file = join(dirname(w.file), 'wake-forget.json')
  askWakeToForget(SID, given, file)
  askWakeToForget(AGY, given, file)
  createWakeEngine(w.deps)
  expect(Object.keys(readSessions(w.file)).sort()).toEqual([SID, 'w1:p1', 'w1:p2'].sort())
  expect(Object.keys(JSON.parse(readFileSync(join(dirname(w.file), 'wake-agy.json'), 'utf8')))).toEqual([AGY, AGY2])
  expect(existsSync(file)).toBe(false)
})

test('moved to another device (#681): from the moment it is written down it is not listed nor woken in its pane, no look between; moved back and asleep again, listed and woken as any', async () => {
  const w = world(movedSleepers(Date.now() - 60 * MINUTE))
  const file = join(dirname(w.file), 'wake-forget.json')
  const unknown = (pane: string) =>
    ({ ok: false, why: 'line', error: `no Claude session is known in ${pane}` }) as const
  const asked = {
    listed: async (e: ReturnType<typeof createWakeEngine>) =>
      expect((await e.sleeping()).map(s => s.session)).toEqual([SID2]),
    'listed with every agent': async (e: ReturnType<typeof createWakeEngine>) =>
      expect((await e.sleepingAll()).map(s => s.session)).not.toContain(SID),
    'woken in its pane': async (e: ReturnType<typeof createWakeEngine>) =>
      expect(await e.wakePane('w1:p1')).toEqual(unknown('w1:p1')),
    'woken by its id, its pane closed': async (e: ReturnType<typeof createWakeEngine>) =>
      expect(await e.wakePane(SID)).toEqual(unknown(SID)),
  }
  const kept = readFileSync(w.file, 'utf8')
  for (const ask of Object.values(asked)) {
    writeFileSync(w.file, kept)
    const engine = createWakeEngine(w.deps)
    askWakeToForget(SID, w.clock.at, file)
    await ask(engine)
    expect(Object.values(readSessions(w.file)).map(s => s.session)).toEqual([SID2])
    expect(existsSync(file)).toBe(false)
  }
  expect(touched(w.io)).toEqual([])

  // Moved back: resumed in a pane here, then asleep again.
  const engine = createWakeEngine(w.deps)
  w.clock.at += MINUTE
  const pane = claudePane('w1:p5', SID)
  w.io.panes.push(pane)
  w.io.inputBoxes['w1:p5'] = EMPTY_BOX
  runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
  exitsOnPrompt(w.io, pane, join(w.claude, 'sessions', '1.json'))
  await engine.remember()
  expect(await engine.sleep(SID)).toMatchObject({ ok: true })
  expect((await engine.sleeping()).map(s => s.session)).toContain(SID)
  w.io.on(is('pane', 'run', 'w1:p5'), () => {
    Object.assign(pane, { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } })
    runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
  })
  expect(await engine.wake(SID)).toMatchObject({ ok: true })
  expect(w.io.calls.filter(c => c[1] === 'run').map(c => c[3])).toEqual([
    expect.stringContaining(`board resume ${SID}`),
  ])
})

test("wake's own file that cannot be saved (#1172): the old session stays written down until a later look saves it", async () => {
  const w = world(movedSleepers(Date.now() - 60 * MINUTE))
  const file = join(dirname(w.file), 'wake-forget.json')
  askWakeToForget(SID, Date.now(), file)
  // A folder where the save writes its temporary file: every save of the session file fails.
  const inTheWay = `${w.file}.${process.pid}.tmp`
  mkdirSync(inTheWay)
  const engine = createWakeEngine(w.deps)
  await engine.remember()
  expect([...peekWakeForget(file).keys()]).toEqual([SID])
  expect(await engine.wake(SID)).toEqual({ ok: false, error: `no session named ${SID} in herdr` })
  rmdirSync(inTheWay)
  await engine.remember()
  expect(Object.values(readSessions(w.file)).map(s => s.session)).toEqual([SID2])
  expect(existsSync(file)).toBe(false)
})

test('a wake on a board that gave no move up: its sleepers and its files as before, none of them new', async () => {
  const w = world(movedSleepers(Date.now() - 60 * MINUTE))
  const before = readFileSync(w.file, 'utf8')
  const engine = createWakeEngine(w.deps)
  expect(readFileSync(w.file, 'utf8')).toBe(before)
  await engine.remember()
  expect(Object.values(readSessions(w.file)).map(s => s.session)).toContain(SID)
  expect(readdirSync(dirname(w.file)).filter(n => n.includes('forget'))).toEqual([])
})

test('the reaper leaves a held pane up, and puts it to sleep once let go of', async () => {
  const pane = claudePane('w1:p1', SID)
  const w = world({ panes: [pane], reaper: true })
  runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
  exitsOnPrompt(w.io, pane, join(w.claude, 'sessions', '1.json'))
  const engine = createWakeEngine(w.deps)
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  await engine.reapRound()
  expect(exits(w.io)).toEqual([])
  engine.release('w1:p1', SID)
  await engine.reapRound()
  expect(exits(w.io)).toEqual(['w1:p1'])
})

test('a hold taken while the reaper puts an earlier pane of its round to sleep: the held pane is left up', async () => {
  const p1 = claudePane('w1:p1', SID)
  const p2 = claudePane('w1:p2', SID2)
  const w = world({ panes: [p1, p2], reaper: true })
  runningSession(w.claude, { id: SID, name: 'Billing', cwd: PROJECT, n: 1 })
  runningSession(w.claude, { id: SID2, name: 'Ledger', cwd: PROJECT, n: 2 })
  const engine = createWakeEngine(w.deps)
  let held: unknown = null
  // The move asks wake to hold w1:p2 while the reaper is busy with w1:p1.
  w.io.on(is('agent', 'prompt', 'w1:p1', '/exit'), () => {
    held = engine.hold('w1:p2', SID2)
    leaves(w.io, p1, join(w.claude, 'sessions', '1.json'))
  })
  exitsOnPrompt(w.io, p2, join(w.claude, 'sessions', '2.json'))
  await engine.reapRound()
  expect(held).toMatchObject({ ok: true })
  expect(exits(w.io)).toEqual(['w1:p1'])
  expect(touched(w.io).filter(c => c.includes('w1:p2'))).toEqual([])
  expect(engine.held('w1:p2')).toBe(true)
})

test('asleep for a move to another device, which may run it by now (#1529): wake brings it up by nothing, its pane there or closed; a message from Telegram waits; let go of, woken as any', async () => {
  const at = Date.now() - 60 * MINUTE
  const w = world({
    panes: [{ pane_id: 'w1:p1', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT }],
    sessions: {
      'w1:p1': { session: SID, name: 'Billing', cwd: PROJECT, seen_at: at, slept_at: at },
      [SID2]: {
        session: SID2,
        name: 'Notes',
        cwd: PROJECT,
        seen_at: at,
        slept_at: at,
        freed: { pane: 'w1:p2', workspace: 'w1', workspaceLabel: 'Main', topic: 'Notes', at },
      },
    },
  })
  const opened: string[] = []
  const tabs: TabOps = {
    newTab: async (_ws, _cwd, label) => {
      opened.push(label ?? '')
      throw new Error('no new tab in this test')
    },
    newWorkspace: async () => {
      throw new Error('no new workspace in this test')
    },
    exists: () => true,
    home: w.dir,
  }
  const engine = createWakeEngine({ ...w.deps, tabs })
  const telegram = createTelegram({
    engine,
    herdr: w.io,
    target: () => null,
    machine: 'TESTBOX',
    pollTimeoutSec: () => 25,
    log: () => {},
  })
  const item: RouteItem = {
    id: 1,
    key: PROJECT,
    topic: 'Billing',
    text: 'check the bill',
    meta: { message_id: '41' },
    queued_at: new Date().toISOString(),
  }
  for (const key of [SID, SID2]) writeCard(key, { leaving: { move: 'move-1', at, to: 'server-1' } })
  const away = { ok: false, error: expect.stringContaining('may run there already') }
  for (const target of ['w1:p1', SID, 'Billing', SID2, 'Notes']) expect(await engine.wake(target)).toMatchObject(away)
  expect(await engine.wakePane('w1:p1')).toMatchObject({ ...away, why: 'away' })
  expect(await telegram.route([item])).toEqual(AWAY)
  expect([touched(w.io), opened]).toEqual([[], []])
  for (const key of [SID, SID2]) writeCard(key, { leaving: '' })
  await telegram.route([item])
  await engine.wake(SID2).catch(() => null)
  expect(
    touched(w.io)
      .filter(c => c[1] === 'run')
      .map(c => c[3]),
  ).toEqual([expect.stringContaining(`board resume ${SID}`)])
  expect(opened.length).toBe(1)
})

test('the Telegram router waits while a move holds the pane: nothing typed, retried later', async () => {
  const w = world({ panes: [claudePane('w1:p1', SID)] })
  const engine = createWakeEngine(w.deps)
  const telegram = createTelegram({
    engine,
    herdr: w.io,
    target: () => null,
    machine: 'TESTBOX',
    pollTimeoutSec: () => 25,
    log: text => {
      w.log.push(text)
    },
  })
  const item: RouteItem = {
    id: 1,
    key: PROJECT,
    topic: 'Billing',
    text: 'проверь счёт',
    meta: { message_id: '41' },
    queued_at: new Date().toISOString(),
  }
  expect(engine.hold('w1:p1', SID)).toMatchObject({ ok: true })
  expect(await telegram.route([item])).toEqual(MOVING_NOTE)
  expect(touched(w.io)).toEqual([])
  engine.release('w1:p1', SID)
  expect(await telegram.route([item])).toEqual({ ok: true })
  expect(touched(w.io)).toEqual([['agent', 'prompt', 'w1:p1', '[telegram message_id=41]\nпроверь счёт']])
})

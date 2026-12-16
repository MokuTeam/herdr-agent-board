// Safety net for Claude's large-session resume question on paths that skip wake/launch waits
// (herdr restart #1228, manual resume #1293): unit tests of resumeLargeObserver plus end-to-end
// board server tests against fake herdr.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HerdrPane, HerdrSnapshot } from '../../src/adapters/herdr.ts'
import { wakeLogTail } from '../../src/adapters/wake-files.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { resumeLargeObserver } from '../../src/services/resume-dialog.ts'
import { serveBoard } from '../support/board-server.ts'
import { isolatedHome } from '../support/env.ts'
import { resumeScreen } from '../support/resume-screen.ts'
import { sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SID = '8d4840d2-7ad2-422e-81a9-30db68c02ae3'
const RULE = '─'.repeat(60)
const QUOTED = `${resumeScreen()}\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on`
const EMPTY_INPUT = `${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on`

const wakeLogOf = (box: { env: Record<string, string | undefined> }): string => {
  const file = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'wake.log')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

function unitHarness(resumeLarge: 'summary' | 'full' | 'ask' = 'summary') {
  isolatedHome()
  const cfg = { wake: { resumeLarge } } as Config
  const screens = new Map<string, string>()
  const livePanes = new Map<string, HerdrPane>()
  const reads: string[] = []
  const sent: { pane: string; kind: 'keys' | 'text'; value: string }[] = []
  const invalidated: string[] = []
  let busy = false
  let switching = false
  let clock = 1_000

  const observe = resumeLargeObserver(
    { cfg },
    {
      read: async pane => {
        reads.push(pane)
        return screens.get(pane) ?? ''
      },
      pane: async pane => livePanes.get(pane) ?? null,
      quietSend: async (pane, choose) => {
        const action = await choose()
        if (!action) return false
        sent.push({ pane, kind: action.kind, value: action.value })
        return true
      },
      paneBusy: () => busy,
      switchUnderWay: () => switching,
      invalidateDialog: pane => invalidated.push(pane),
      now: () => clock,
    },
  )

  const snapOf = (panes: HerdrPane[]): HerdrSnapshot => ({ workspaces: [], tabs: [], panes })
  const itemFor = (pane: string, name: string, session: string | null = SID): Item =>
    ({ key: session ?? `pane-${pane}`, session, pane, agent: 'claude', name, sleeping: false }) as Item

  const flush = () => Bun.sleep(10)

  return {
    cfg,
    screens,
    livePanes,
    reads,
    sent,
    invalidated,
    setBusy: (v: boolean) => {
      busy = v
    },
    setSwitching: (v: boolean) => {
      switching = v
    },
    advance: (ms: number) => {
      clock += ms
    },
    observe,
    snapOf,
    itemFor,
    flush,
  }
}

test('answers once per appearance on idle, done and blocked newly started or restarted panes, and logs it', async () => {
  for (const status of ['idle', 'done', 'blocked'] as const) {
    const h = unitHarness('summary')
    const steady: HerdrPane = { pane_id: 'p0', terminal_id: 't0', agent: 'claude', agent_status: 'idle' }
    h.livePanes.set('p0', steady)
    h.screens.set('p0', EMPTY_INPUT)
    // Snapshot 1 seeds existing panes as settled with zero reads.
    h.observe(h.snapOf([steady]), [h.itemFor('p0', 'Steady')], undefined, new Map())
    await h.flush()
    expect(h.reads).toEqual([])

    // A new or restarted Claude pane arrives on snapshot 2 with the resume question.
    const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: status }
    h.livePanes.set('p1', p1)
    h.screens.set('p1', resumeScreen(1))
    h.observe(h.snapOf([steady, p1]), [h.itemFor('p0', 'Steady'), h.itemFor('p1', 'Master')], undefined, new Map())
    await h.flush()
    expect(h.sent).toEqual([{ pane: 'p1', kind: 'keys', value: 'enter' }])
    expect(h.invalidated).toEqual(['p1'])
    expect(wakeLogTail(20)).toContain('answered the large-session resume question in Master (p1): summary')

    // Subsequent refreshes on the same screen never press a second key, even if status changes.
    const sentBefore = h.sent.length
    const readsBefore = h.reads.length
    p1.agent_status = status === 'blocked' ? 'idle' : 'blocked'
    h.observe(h.snapOf([steady, p1]), [h.itemFor('p0', 'Steady'), h.itemFor('p1', 'Master')], undefined, new Map())
    await h.flush()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.reads).toHaveLength(readsBefore)
  }
})

test('answers again on a second appearance (shell -> claude, new terminal_id, or cleared startupResume)', async () => {
  const h = unitHarness('full')
  const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
  h.livePanes.set('p1', p1)
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], undefined, new Map())
  await h.flush()

  // 1. Restarted terminal (new terminal_id) with resumeScreen(2).
  p1.terminal_id = 't2'
  h.screens.set('p1', resumeScreen(2))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], undefined, new Map())
  await h.flush()
  expect(h.sent).toEqual([{ pane: 'p1', kind: 'keys', value: 'enter' }])

  // 2. Shell -> Claude transition resets state so the next appearance is answered.
  h.observe(h.snapOf([{ pane_id: 'p1', terminal_id: 't2' }]), [], undefined, new Map())
  p1.agent_status = 'done'
  h.screens.set('p1', resumeScreen(1))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], undefined, new Map())
  await h.flush()
  expect(h.sent).toEqual([
    { pane: 'p1', kind: 'keys', value: 'enter' },
    { pane: 'p1', kind: 'text', value: '2' },
  ])

  // 3. startupResume clears the question (null) then detects a later appearance (1).
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], undefined, new Map([['p1', null]]))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], undefined, new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toEqual([
    { pane: 'p1', kind: 'keys', value: 'enter' },
    { pane: 'p1', kind: 'text', value: '2' },
    { pane: 'p1', kind: 'text', value: '2' },
  ])
})

test('never presses option 3, never answers quoted questions or ask mode, and skips busy/non-Claude panes', async () => {
  for (const mode of ['summary', 'full'] as const) {
    for (const cursor of [1, 2, 3] as const) {
      const h = unitHarness(mode)
      h.observe(h.snapOf([]), [], undefined, new Map())
      const p: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
      h.livePanes.set('p1', p)
      h.screens.set('p1', resumeScreen(cursor))
      h.observe(h.snapOf([p]), [h.itemFor('p1', 'Test')], undefined, new Map())
      await h.flush()
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.value).not.toBe('3')
      const wantCursor = mode === 'summary' ? 1 : 2
      if (cursor === wantCursor) expect(h.sent[0]).toEqual({ pane: 'p1', kind: 'keys', value: 'enter' })
      else expect(h.sent[0]).toEqual({ pane: 'p1', kind: 'text', value: String(wantCursor) })
    }
  }

  // Quoted question above input box: read once on startup, settled, never answered.
  const quoted = unitHarness('summary')
  quoted.observe(quoted.snapOf([]), [], undefined, new Map())
  const pq: HerdrPane = { pane_id: 'pq', terminal_id: 'tq', agent: 'claude', agent_status: 'idle' }
  quoted.livePanes.set('pq', pq)
  quoted.screens.set('pq', QUOTED)
  quoted.observe(quoted.snapOf([pq]), [quoted.itemFor('pq', 'Quoted')], undefined, new Map())
  await quoted.flush()
  expect(quoted.sent).toEqual([])
  expect(quoted.reads).toEqual(['pq'])
  quoted.observe(quoted.snapOf([pq]), [quoted.itemFor('pq', 'Quoted')], undefined, new Map())
  await quoted.flush()
  expect(quoted.reads).toEqual(['pq'])

  // ask mode: zero reads, zero sends even on startup or board hit.
  const ask = unitHarness('ask')
  ask.observe(ask.snapOf([]), [], undefined, new Map())
  const pa: HerdrPane = { pane_id: 'pa', terminal_id: 'ta', agent: 'claude', agent_status: 'blocked' }
  ask.livePanes.set('pa', pa)
  ask.screens.set('pa', resumeScreen())
  ask.observe(ask.snapOf([pa]), [ask.itemFor('pa', 'Ask')], undefined, new Map([['pa', 1]]))
  await ask.flush()
  expect(ask.reads).toEqual([])
  expect(ask.sent).toEqual([])

  // Non-Claude panes, working Claude panes, paneBusy, switchUnderWay: zero reads, zero sends.
  const skipped = unitHarness('summary')
  skipped.observe(skipped.snapOf([]), [], undefined, new Map())
  skipped.setBusy(true)
  const pBusy: HerdrPane = { pane_id: 'pb', terminal_id: 'tb', agent: 'claude', agent_status: 'idle' }
  const pCodex: HerdrPane = { pane_id: 'pc', terminal_id: 'tc', agent: 'codex', agent_status: 'idle' }
  const pWork: HerdrPane = { pane_id: 'pw', terminal_id: 'tw', agent: 'claude', agent_status: 'working' }
  skipped.livePanes.set('pb', pBusy)
  skipped.screens.set('pb', resumeScreen())
  skipped.observe(
    skipped.snapOf([pBusy, pCodex, pWork]),
    [skipped.itemFor('pb', 'Busy'), skipped.itemFor('pw', 'Work', null)],
    undefined,
    new Map(),
  )
  await skipped.flush()
  expect(skipped.reads).toEqual([])
  expect(skipped.sent).toEqual([])
})

test('serveBoard integration: answers blocked pre-SID startup and herdr-restarted idle pane once, skips quoted and ask', async () => {
  // 1. Blocked pre-SID Claude pane on initial board startup -> answered once, logged to wake.log.
  const box1 = await sandbox()
  const paneBlocked = {
    pane_id: 'w1:p1',
    tab_id: 'w1:t1',
    workspace_id: 'w1',
    terminal_id: 'term-1',
    agent: 'claude',
    agent_session: null,
    agent_status: 'blocked',
    cwd: box1.dir,
    label: 'Billing',
  }
  const paneIdle = {
    pane_id: 'w1:p2',
    tab_id: 'w1:t2',
    workspace_id: 'w1',
    terminal_id: 'term-2',
    agent: 'claude',
    agent_session: { value: SID },
    agent_status: 'idle',
    cwd: box1.dir,
    label: 'Other',
  }
  const state1: Record<string, unknown> = {
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [
            { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Billing' },
            { tab_id: 'w1:t2', workspace_id: 'w1', label: 'Other' },
          ],
          panes: [paneBlocked, paneIdle],
        },
      },
    },
    'pane get w1:p1': { result: { pane: paneBlocked } },
    'pane get w1:p2': { result: { pane: paneIdle } },
    'agent read w1:p1': { text: resumeScreen() },
    'pane read w1:p1': { text: resumeScreen() },
    'agent read w1:p2': { text: EMPTY_INPUT },
    'pane read w1:p2': { text: EMPTY_INPUT },
    'pane send-keys': { result: null },
  }
  box1.state(state1)
  await serveBoard(box1, { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'summary' } })
  await until(() => box1.calls().some(c => c[0] === 'pane' && c[1] === 'send-keys'))
  await until(() => box1.calls().filter(c => c[1] === 'snapshot').length >= 3)
  expect(box1.calls().filter(c => c[0] === 'pane' && c[1] === 'send-keys')).toEqual([
    ['pane', 'send-keys', 'w1:p1', 'enter'],
  ])
  expect(wakeLogOf(box1)).toContain('answered the large-session resume question in Billing (w1:p1): summary')

  // 2. Herdr restart simulation: existing pane changes terminal_id with idle status and resumeScreen().
  state1['api snapshot'] = {
    result: {
      snapshot: {
        workspaces: [{ workspace_id: 'w1', label: 'Main' }],
        tabs: [
          { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Billing' },
          { tab_id: 'w1:t2', workspace_id: 'w1', label: 'Other' },
        ],
        panes: [
          paneBlocked,
          { ...paneIdle, terminal_id: 'term-2-restarted', agent_session: null, agent_status: 'idle' },
        ],
      },
    },
  }
  state1['pane get w1:p2'] = {
    result: { pane: { ...paneIdle, terminal_id: 'term-2-restarted', agent_session: null, agent_status: 'idle' } },
  }
  state1['pane read w1:p2'] = { text: resumeScreen() }
  box1.state(state1)
  await until(() => wakeLogOf(box1).includes('answered the large-session resume question in Other (w1:p2): summary'))
  expect(box1.calls().filter(c => c[0] === 'pane' && c[1] === 'send-keys' && c[2] === 'w1:p2')).toEqual([
    ['pane', 'send-keys', 'w1:p2', 'enter'],
  ])

  // 3. Quoted question above input box & ask mode: zero keys sent.
  const box2 = await sandbox()
  const paneQuoted = {
    pane_id: 'w1:pQ',
    tab_id: 'w1:tQ',
    workspace_id: 'w1',
    terminal_id: 'term-q',
    agent: 'claude',
    agent_session: null,
    agent_status: 'blocked',
    cwd: box2.dir,
    label: 'Quoted',
  }
  box2.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [{ tab_id: 'w1:tQ', workspace_id: 'w1', label: 'Quoted' }],
          panes: [paneQuoted],
        },
      },
    },
    'pane get w1:pQ': { result: { pane: paneQuoted } },
    'agent read w1:pQ': { text: QUOTED },
    'pane read w1:pQ': { text: QUOTED },
  })
  await serveBoard(box2, { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'summary' } })
  await until(() => box2.calls().filter(c => c[1] === 'snapshot').length >= 3)
  expect(box2.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text')).toEqual([])

  const box3 = await sandbox()
  box3.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'Billing' }],
          panes: [paneBlocked],
        },
      },
    },
    'pane get w1:p1': { result: { pane: paneBlocked } },
    'agent read w1:p1': { text: resumeScreen() },
    'pane read w1:p1': { text: resumeScreen() },
  })
  await serveBoard(box3, { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'ask' } })
  await until(() => box3.calls().filter(c => c[1] === 'snapshot').length >= 3)
  expect(box3.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text')).toEqual([])
})

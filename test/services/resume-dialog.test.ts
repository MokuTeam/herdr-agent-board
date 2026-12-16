// Safety net for Claude's large-session resume question on paths that skip wake/launch waits
// (herdr restart #1228, manual resume #1293): unit tests of resumeLargeObserver plus end-to-end
// board server tests against fake herdr.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HerdrPane, HerdrSnapshot } from '../../src/adapters/herdr.ts'
import type { LiveHit } from '../../src/adapters/profile-homes.ts'
import { wakeLogTail } from '../../src/adapters/wake-files.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { probeWakingDialogBg } from '../../src/services/board.ts'
import { RESUME_STAND_MS, resumeLargeObserver } from '../../src/services/resume-dialog.ts'
import { largeResume } from '../../src/services/wake/resume-large.ts'
import { serveBoard } from '../support/board-server.ts'
import { isolatedHome } from '../support/env.ts'
import { COMPACTING_SCREEN, resumeScreen } from '../support/resume-screen.ts'
import { sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SID = '8d4840d2-7ad2-422e-81a9-30db68c02ae3'
const SID_STEADY = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const RULE = '─'.repeat(60)
const QUOTED = `${resumeScreen()}\n${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on`
const EMPTY_INPUT = `${RULE}\n❯ \n${RULE}\n  ⏵⏵ bypass permissions on`

const wakeLogOf = (box: { env: Record<string, string | undefined> }): string => {
  const file = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'wake.log')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

const liveMap = (...sids: string[]): Map<string, LiveHit> => new Map(sids.map(id => [id, {} as LiveHit]))

function unitHarness(resumeLarge: 'summary' | 'full' | 'ask' = 'summary', stand = RESUME_STAND_MS) {
  isolatedHome()
  const cfg = { wake: { resumeLarge } } as Config
  const screens = new Map<string, string>()
  const livePanes = new Map<string, HerdrPane>()
  const reads: string[] = []
  const sent: { pane: string; kind: 'keys' | 'text'; value: string }[] = []
  const invalidated: string[] = []
  let busy = false
  let launching = false
  let switching = false
  let paneBusyCalls = 0
  let launchBusyCalls = 0
  let switchUnderWayCalls = 0
  let clock = 1_000
  let onSend: ((pane: string, action: { kind: 'keys' | 'text'; value: string }) => void) | null = null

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
        onSend?.(pane, action)
        return true
      },
      paneBusy: () => {
        paneBusyCalls++
        return busy
      },
      launchBusy: () => {
        launchBusyCalls++
        return launching
      },
      switchUnderWay: () => {
        switchUnderWayCalls++
        return switching
      },
      invalidateDialog: pane => invalidated.push(pane),
      standMs: () => stand,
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
    counts: () => ({ paneBusyCalls, launchBusyCalls, switchUnderWayCalls, reads: reads.length }),
    resetCounts: () => {
      paneBusyCalls = 0
      launchBusyCalls = 0
      switchUnderWayCalls = 0
      reads.length = 0
    },
    setBusy: (v: boolean) => {
      busy = v
    },
    setLaunching: (v: boolean) => {
      launching = v
    },
    setSwitching: (v: boolean) => {
      switching = v
    },
    setOnSend: (fn: ((pane: string, action: { kind: 'keys' | 'text'; value: string }) => void) | null) => {
      onSend = fn
    },
    advance: (ms: number) => {
      clock += ms
    },
    now: () => clock,
    observe,
    snapOf,
    itemFor,
    flush,
  }
}

test('answers once per appearance on idle, done and blocked newly started or restarted panes, and logs it', async () => {
  for (const status of ['idle', 'done', 'blocked'] as const) {
    const h = unitHarness('summary')
    const steady: HerdrPane = {
      pane_id: 'p0',
      terminal_id: 't0',
      agent: 'claude',
      agent_status: 'idle',
      agent_session: { value: SID_STEADY },
    }
    h.livePanes.set('p0', steady)
    h.screens.set('p0', EMPTY_INPUT)
    // Snapshot 1 seeds already-running panes (SID in live) as settled with zero reads.
    h.observe(h.snapOf([steady]), [h.itemFor('p0', 'Steady', SID_STEADY)], liveMap(SID_STEADY), new Map())
    await h.flush()
    expect(h.reads).toEqual([])

    // A new or restarted Claude pane arrives on snapshot 2 with the resume question.
    const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: status }
    h.livePanes.set('p1', p1)
    h.screens.set('p1', resumeScreen(1))
    h.observe(
      h.snapOf([steady, p1]),
      [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master')],
      liveMap(SID_STEADY),
      new Map(),
    )
    await h.flush()
    // Initial probe records questionSince; does not key before RESUME_STAND_MS.
    expect(h.sent).toEqual([])

    h.advance(RESUME_STAND_MS - 1_000)
    h.observe(
      h.snapOf([steady, p1]),
      [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master')],
      liveMap(SID_STEADY),
      new Map(),
    )
    await h.flush()
    expect(h.sent).toEqual([])

    h.advance(1_000)
    h.observe(
      h.snapOf([steady, p1]),
      [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master')],
      liveMap(SID_STEADY),
      new Map(),
    )
    await h.flush()
    expect(h.sent).toEqual([{ pane: 'p1', kind: 'keys', value: 'enter' }])
    expect(h.invalidated).toEqual(['p1'])
    expect(wakeLogTail(20)).toContain('answered the large-session resume question in Master (p1): summary')

    // Subsequent refreshes on the same screen never press a second key, even if status changes.
    const sentBefore = h.sent.length
    const readsBefore = h.reads.length
    p1.agent_status = status === 'blocked' ? 'idle' : 'blocked'
    h.observe(
      h.snapOf([steady, p1]),
      [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master')],
      liveMap(SID_STEADY),
      new Map(),
    )
    await h.flush()
    expect(h.sent).toHaveLength(sentBefore)
    expect(h.reads).toHaveLength(readsBefore)
  }
})

test('answers again on a second appearance (shell -> claude, new terminal_id, or cleared startupResume)', async () => {
  const h = unitHarness('full', 0)
  const p1: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  h.livePanes.set('p1', p1)
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], liveMap(SID), new Map())
  await h.flush()

  // 1. Restarted terminal (new terminal_id) with resumeScreen(2).
  p1.terminal_id = 't2'
  delete p1.agent_session
  h.screens.set('p1', resumeScreen(2))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], new Map(), new Map())
  await h.flush()
  expect(h.sent).toEqual([{ pane: 'p1', kind: 'keys', value: 'enter' }])

  // 2. Shell -> Claude transition resets state so the next appearance is answered.
  h.observe(h.snapOf([{ pane_id: 'p1', terminal_id: 't2' }]), [], new Map(), new Map())
  p1.agent_status = 'done'
  h.screens.set('p1', resumeScreen(1))
  h.setOnSend((_, action) => {
    if (action.kind === 'text') h.screens.set('p1', '')
  })
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], new Map(), new Map())
  await h.flush()
  // Confirm cycle sees screen cleared and transitions to settled/answered with no 2nd key.
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], new Map(), new Map())
  await h.flush()
  expect(h.sent).toEqual([
    { pane: 'p1', kind: 'keys', value: 'enter' },
    { pane: 'p1', kind: 'text', value: '2' },
  ])

  // 3. startupResume clears the question (null) then detects a later appearance (1).
  h.screens.set('p1', resumeScreen(1))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], new Map(), new Map([['p1', null]]))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'One')], new Map(), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toEqual([
    { pane: 'p1', kind: 'keys', value: 'enter' },
    { pane: 'p1', kind: 'text', value: '2' },
    { pane: 'p1', kind: 'text', value: '2' },
  ])
})

test('digit-only cursor movement gets one follow-up Enter (2 keys max, 1 log line), stuck digit sends no repeat', async () => {
  // Case A: digit moves cursor from 1 -> 2, next collect sends Enter, third sends nothing.
  const h = unitHarness('full', 0)
  h.observe(h.snapOf([]), [], new Map(), new Map())
  const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
  h.livePanes.set('p1', p1)
  h.screens.set('p1', resumeScreen(1))
  h.setOnSend((_, action) => {
    if (action.kind === 'text') h.screens.set('p1', resumeScreen(2))
    else h.screens.set('p1', '')
  })

  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'DigitOnly')], new Map(), new Map())
  await h.flush()
  expect(h.sent).toEqual([{ pane: 'p1', kind: 'text', value: '2' }])

  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'DigitOnly')], new Map(), new Map())
  await h.flush()
  expect(h.sent).toEqual([
    { pane: 'p1', kind: 'text', value: '2' },
    { pane: 'p1', kind: 'keys', value: 'enter' },
  ])

  // Third collect does nothing even if question reappears without clear.
  h.screens.set('p1', resumeScreen(2))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'DigitOnly')], new Map(), new Map())
  await h.flush()
  expect(h.sent).toHaveLength(2)
  const logLines = wakeLogTail(50)
    .split('\n')
    .filter(l => l.includes('DigitOnly (p1)'))
  expect(logLines).toHaveLength(1)

  // Case B: digit does not move cursor (stays on 1); follow-up sees cursor !== 2 and never repeats digit.
  const stuck = unitHarness('full', 0)
  stuck.observe(stuck.snapOf([]), [], new Map(), new Map())
  const p2: HerdrPane = { pane_id: 'p2', terminal_id: 't2', agent: 'claude', agent_status: 'idle' }
  stuck.livePanes.set('p2', p2)
  stuck.screens.set('p2', resumeScreen(1))
  stuck.observe(stuck.snapOf([p2]), [stuck.itemFor('p2', 'Stuck')], new Map(), new Map())
  await stuck.flush()
  expect(stuck.sent).toEqual([{ pane: 'p2', kind: 'text', value: '2' }])
  stuck.observe(stuck.snapOf([p2]), [stuck.itemFor('p2', 'Stuck')], new Map(), new Map())
  await stuck.flush()
  expect(stuck.sent).toEqual([{ pane: 'p2', kind: 'text', value: '2' }])
})

test('never collides with launchBusy or a separate-process launch wait on the same pane', async () => {
  // Case A: launchBusy skips the pane even past RESUME_STAND_MS, while largeResume answers it cleanly.
  const h = unitHarness('summary')
  h.observe(h.snapOf([]), [], new Map(), new Map())
  h.setLaunching(true)
  const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
  h.livePanes.set('p1', p1)
  h.screens.set('p1', resumeScreen(1))
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'Launch')], new Map(), new Map([['p1', 1]]))
  await h.flush()
  h.advance(RESUME_STAND_MS + 5_000)
  h.observe(h.snapOf([p1]), [h.itemFor('p1', 'Launch')], new Map(), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toEqual([])

  // Case B: separate-process spawn-agent (launchBusy=false) with digit-only move ('2' then 'enter' at 6s)
  // shares a quiet-claim lock; RESUME_STAND_MS ensures the observer never competes or causes HerdrError busy.
  const shared = unitHarness('full', RESUME_STAND_MS)
  shared.observe(shared.snapOf([]), [], new Map(), new Map())
  const pWait: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
  shared.livePanes.set('p1', pWait)
  shared.screens.set('p1', resumeScreen(1))

  const waitKeys: string[] = []
  let locked = false
  const waitIo = {
    screen: async () => shared.screens.get('p1') ?? '',
    sendKeys: async (_pane: string, key: string) => {
      if (locked) throw new Error('HerdrError: busy: quiet claim active')
      locked = true
      waitKeys.push(key)
      shared.screens.set('p1', COMPACTING_SCREEN)
      locked = false
    },
    sendText: async (_pane: string, text: string) => {
      if (locked) throw new Error('HerdrError: busy: quiet claim active')
      locked = true
      waitKeys.push(text)
      shared.screens.set('p1', resumeScreen(text === '2' ? 2 : 1))
      locked = false
    },
  }
  const large = largeResume(waitIo, 'p1', { resumeLarge: 'full', name: 'Spawn', now: shared.now })

  // At t=0: spawn wait sends '2', observer probes and notes questionSince without keying.
  expect(await large.step('idle')).toBeGreaterThan(0)
  shared.observe(shared.snapOf([pWait]), [shared.itemFor('p1', 'Spawn')], new Map(), new Map())
  await shared.flush()
  expect(shared.sent).toEqual([])

  // At t=2000 and t=4000 (within SETTLE_MS): largeResume holds, observer waits on standMs.
  for (const dt of [2000, 2000]) {
    shared.advance(dt)
    expect(await large.step('idle')).toBeGreaterThan(0)
    shared.observe(shared.snapOf([pWait]), [shared.itemFor('p1', 'Spawn')], new Map(), new Map())
    await shared.flush()
    expect(shared.sent).toEqual([])
  }

  // At t=6000 (past SETTLE_MS): spawn wait sends 'enter' and clears screen without quiet-claim conflict.
  shared.advance(2000)
  expect(await large.step('idle')).toBeGreaterThan(0)
  expect(waitKeys).toEqual(['2', 'enter'])

  // At t=20000: observer wakes past standMs, pre-reads cleared screen, and sends 0 keys.
  shared.advance(RESUME_STAND_MS)
  shared.observe(shared.snapOf([pWait]), [shared.itemFor('p1', 'Spawn')], new Map(), new Map())
  await shared.flush()
  expect(shared.sent).toEqual([])
})

test('caps concurrent reads at 4 across many starting panes and drains remaining panes across collects', async () => {
  const h = unitHarness('summary', 0)
  h.observe(h.snapOf([]), [], new Map(), new Map())
  const resolvers = new Map<string, (s: string) => void>()
  let active = 0
  let peak = 0
  const seenReads: string[] = []
  const observeCapped = resumeLargeObserver(
    { cfg: h.cfg },
    {
      read: pane => {
        seenReads.push(pane)
        active++
        peak = Math.max(peak, active)
        return new Promise<string>(resolve => {
          resolvers.set(pane, s => {
            active--
            resolve(s)
          })
        })
      },
      pane: async () => null,
      quietSend: async () => false,
      standMs: () => 0,
      now: h.now,
    },
  )
  observeCapped(h.snapOf([]), [], new Map(), new Map())
  const panes: HerdrPane[] = Array.from({ length: 10 }, (_, i) => ({
    pane_id: `p${i}`,
    terminal_id: `t${i}`,
    agent: 'claude',
    agent_status: 'idle',
  }))
  const items = panes.map(p => h.itemFor(p.pane_id, p.pane_id))
  observeCapped(h.snapOf(panes), items, new Map(), new Map())
  expect(seenReads).toEqual(['p0', 'p1', 'p2', 'p3'])
  expect(peak).toBe(4)

  for (const id of ['p0', 'p1', 'p2', 'p3']) resolvers.get(id)?.(EMPTY_INPUT)
  await h.flush()
  observeCapped(h.snapOf(panes), items, new Map(), new Map())
  expect(seenReads).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'])
  expect(peak).toBe(4)

  for (const id of ['p4', 'p5', 'p6', 'p7']) resolvers.get(id)?.(EMPTY_INPUT)
  await h.flush()
  observeCapped(h.snapOf(panes), items, new Map(), new Map())
  expect(seenReads).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'])
  for (const id of ['p8', 'p9']) resolvers.get(id)?.(EMPTY_INPUT)
  await h.flush()
})

test('gates settled idle panes before paneBusy/launchBusy/switchUnderWay and ignores failed reads on re-arm', async () => {
  const h = unitHarness('summary', 0)
  const steady: HerdrPane = {
    pane_id: 'p0',
    terminal_id: 't0',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID_STEADY },
  }
  h.livePanes.set('p0', steady)
  h.observe(h.snapOf([steady]), [h.itemFor('p0', 'Steady', SID_STEADY)], liveMap(SID_STEADY), new Map())
  h.resetCounts()

  // Steady settled idle pane never calls paneBusy, launchBusy, switchUnderWay, or read.
  h.observe(h.snapOf([steady]), [h.itemFor('p0', 'Steady', SID_STEADY)], liveMap(SID_STEADY), new Map())
  await h.flush()
  expect(h.counts()).toEqual({ paneBusyCalls: 0, launchBusyCalls: 0, switchUnderWayCalls: 0, reads: 0 })

  // Failed read (absent from startupResume / undefined) never re-arms an answered pane; explicit null does.
  const p1: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'blocked' }
  h.livePanes.set('p1', p1)
  h.screens.set('p1', resumeScreen(1))
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(1)

  // Absent hint (failed read) must NOT re-arm.
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map())
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(1)

  // Explicit null hint (successful read showing dialog gone) re-arms for a new appearance.
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', null]]))
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(2)

  // probeWakingDialogBg rejects cleanly without publishing a cached resume=null clear.
  expect(
    probeWakingDialogBg('pFAIL', 'claude', 'term-fail', SID, 5_000, () => Promise.reject(new Error('read failed'))),
  ).toBe('')
  await h.flush()
})

test('clears questionSince when hint === null in starting or settled so a later dialog waits the full stand time', async () => {
  const h = unitHarness('summary')
  const steady: HerdrPane = {
    pane_id: 'pS',
    terminal_id: 'term-S',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID_STEADY },
  }
  const p1: HerdrPane = { pane_id: 'p1', terminal_id: 'term-1', agent: 'claude', agent_status: 'idle' }
  h.livePanes.set('pS', steady)
  h.livePanes.set('p1', p1)
  h.screens.set('p1', resumeScreen(1))

  // Prime with steady pane, then see question on p1 at t=0 (phase starting).
  h.observe(h.snapOf([steady]), [h.itemFor('pS', 'Steady', SID_STEADY)], liveMap(SID_STEADY), new Map())
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(0)

  // Question disappears (hint === null) at t=15s while phase is still starting.
  h.advance(15_000)
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', null]]))
  await h.flush()
  expect(h.sent).toHaveLength(0)

  // Re-appears in the same terminal at t=16s: must not key at t=21s using the stale t=0 timestamp.
  h.advance(1_000)
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(0)

  h.advance(5_000)
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(0)

  // Full 20s from the second appearance (t=16s -> t=36s) answers it.
  h.advance(15_000)
  h.observe(h.snapOf([steady, p1]), [h.itemFor('p1', 'One')], liveMap(SID_STEADY), new Map([['p1', 1]]))
  await h.flush()
  expect(h.sent).toHaveLength(1)
})

test('probes pre-SID or unlisted idle panes once on first collect (self-update/herdr restart)', async () => {
  const h = unitHarness('summary', 0)
  const preSidQuestion: HerdrPane = { pane_id: 'pQ', terminal_id: 'tQ', agent: 'claude', agent_status: 'idle' }
  const preSidEmpty: HerdrPane = { pane_id: 'pE', terminal_id: 'tE', agent: 'claude', agent_status: 'idle' }
  const running: HerdrPane = {
    pane_id: 'pR',
    terminal_id: 'tR',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID_STEADY },
  }
  h.livePanes.set('pQ', preSidQuestion)
  h.livePanes.set('pE', preSidEmpty)
  h.livePanes.set('pR', running)
  h.screens.set('pQ', resumeScreen(1))
  h.screens.set('pE', EMPTY_INPUT)
  h.screens.set('pR', EMPTY_INPUT)

  // Snapshot 1 (!primed): pR is already running in `live` (0 reads); pQ and pE are probed once.
  h.observe(
    h.snapOf([preSidQuestion, preSidEmpty, running]),
    [h.itemFor('pQ', 'Restarted', null), h.itemFor('pE', 'Clean', null), h.itemFor('pR', 'Running', SID_STEADY)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toEqual([{ pane: 'pQ', kind: 'keys', value: 'enter' }])
  expect(h.reads.filter(p => p === 'pR')).toEqual([])

  // Snapshot 2: pE already used its 1 initial startup probe and settled (no repeated reads).
  h.resetCounts()
  h.observe(
    h.snapOf([preSidQuestion, preSidEmpty, running]),
    [h.itemFor('pQ', 'Restarted', null), h.itemFor('pE', 'Clean', null), h.itemFor('pR', 'Running', SID_STEADY)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.counts()).toEqual({ paneBusyCalls: 0, launchBusyCalls: 0, switchUnderWayCalls: 0, reads: 0 })
})

test('never presses option 3, never answers quoted questions or ask mode, and skips busy/non-Claude panes', async () => {
  for (const mode of ['summary', 'full'] as const) {
    for (const cursor of [1, 2, 3] as const) {
      const h = unitHarness(mode, 0)
      h.observe(h.snapOf([]), [], new Map(), new Map())
      const p: HerdrPane = { pane_id: 'p1', terminal_id: 't1', agent: 'claude', agent_status: 'idle' }
      h.livePanes.set('p1', p)
      h.screens.set('p1', resumeScreen(cursor))
      h.observe(h.snapOf([p]), [h.itemFor('p1', 'Test')], new Map(), new Map())
      await h.flush()
      expect(h.sent).toHaveLength(1)
      expect(h.sent[0]?.value).not.toBe('3')
      const wantCursor = mode === 'summary' ? 1 : 2
      if (cursor === wantCursor) expect(h.sent[0]).toEqual({ pane: 'p1', kind: 'keys', value: 'enter' })
      else expect(h.sent[0]).toEqual({ pane: 'p1', kind: 'text', value: String(wantCursor) })
    }
  }

  // Quoted question above input box: read once on startup, settled, never answered.
  const quoted = unitHarness('summary', 0)
  quoted.observe(quoted.snapOf([]), [], new Map(), new Map())
  const pq: HerdrPane = { pane_id: 'pq', terminal_id: 'tq', agent: 'claude', agent_status: 'idle' }
  quoted.livePanes.set('pq', pq)
  quoted.screens.set('pq', QUOTED)
  quoted.observe(quoted.snapOf([pq]), [quoted.itemFor('pq', 'Quoted')], new Map(), new Map())
  await quoted.flush()
  expect(quoted.sent).toEqual([])
  expect(quoted.reads).toEqual(['pq'])
  quoted.observe(quoted.snapOf([pq]), [quoted.itemFor('pq', 'Quoted')], new Map(), new Map())
  await quoted.flush()
  expect(quoted.reads).toEqual(['pq'])

  // ask mode: zero reads, zero sends even on startup or board hit.
  const ask = unitHarness('ask', 0)
  ask.observe(ask.snapOf([]), [], new Map(), new Map())
  const pa: HerdrPane = { pane_id: 'pa', terminal_id: 'ta', agent: 'claude', agent_status: 'blocked' }
  ask.livePanes.set('pa', pa)
  ask.screens.set('pa', resumeScreen())
  ask.observe(ask.snapOf([pa]), [ask.itemFor('pa', 'Ask')], new Map(), new Map([['pa', 1]]))
  await ask.flush()
  expect(ask.reads).toEqual([])
  expect(ask.sent).toEqual([])

  // Non-Claude panes, working Claude panes, paneBusy, switchUnderWay: zero reads, zero sends.
  const skipped = unitHarness('summary', 0)
  skipped.observe(skipped.snapOf([]), [], new Map(), new Map())
  skipped.setBusy(true)
  const pBusy: HerdrPane = { pane_id: 'pb', terminal_id: 'tb', agent: 'claude', agent_status: 'idle' }
  const pCodex: HerdrPane = { pane_id: 'pc', terminal_id: 'tc', agent: 'codex', agent_status: 'idle' }
  const pWork: HerdrPane = { pane_id: 'pw', terminal_id: 'tw', agent: 'claude', agent_status: 'working' }
  skipped.livePanes.set('pb', pBusy)
  skipped.screens.set('pb', resumeScreen())
  skipped.observe(
    skipped.snapOf([pBusy, pCodex, pWork]),
    [skipped.itemFor('pb', 'Busy'), skipped.itemFor('pw', 'Work', null)],
    new Map(),
    new Map(),
  )
  await skipped.flush()
  expect(skipped.reads).toEqual([])
  expect(skipped.sent).toEqual([])
})

test('serveBoard integration: answers startup blocked/idle pre-SID and herdr-restarted idle panes once, skips quoted and ask', async () => {
  // 1. Blocked and idle pre-SID Claude panes on initial board startup -> both answered once, logged to wake.log.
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
  const paneIdleStart = {
    pane_id: 'w1:p0',
    tab_id: 'w1:t0',
    workspace_id: 'w1',
    terminal_id: 'term-0',
    agent: 'claude',
    agent_session: null,
    agent_status: 'idle',
    cwd: box1.dir,
    label: 'StartupIdle',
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
            { tab_id: 'w1:t0', workspace_id: 'w1', label: 'StartupIdle' },
            { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Billing' },
            { tab_id: 'w1:t2', workspace_id: 'w1', label: 'Other' },
          ],
          panes: [paneIdleStart, paneBlocked, paneIdle],
        },
      },
    },
    'pane get w1:p0': { result: { pane: paneIdleStart } },
    'pane get w1:p1': { result: { pane: paneBlocked } },
    'pane get w1:p2': { result: { pane: paneIdle } },
    'agent read w1:p0': { text: resumeScreen() },
    'pane read w1:p0': { text: resumeScreen() },
    'agent read w1:p1': { text: resumeScreen() },
    'pane read w1:p1': { text: resumeScreen() },
    'agent read w1:p2': { text: EMPTY_INPUT },
    'pane read w1:p2': { text: EMPTY_INPUT },
    'pane send-keys': { result: null },
  }
  box1.state(state1)
  await serveBoard(
    box1,
    { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'summary' } },
    { BOARD_RESUME_SAFETY_MS: '1' },
  )
  await until(
    () =>
      wakeLogOf(box1).includes('Billing (w1:p1): summary') && wakeLogOf(box1).includes('StartupIdle (w1:p0): summary'),
  )
  await until(() => box1.calls().filter(c => c[1] === 'snapshot').length >= 4)
  expect(box1.calls().filter(c => c[0] === 'pane' && c[1] === 'send-keys' && c[2] === 'w1:p0')).toEqual([
    ['pane', 'send-keys', 'w1:p0', 'enter'],
  ])
  expect(box1.calls().filter(c => c[0] === 'pane' && c[1] === 'send-keys' && c[2] === 'w1:p1')).toEqual([
    ['pane', 'send-keys', 'w1:p1', 'enter'],
  ])

  // 2. Herdr restart simulation: existing pane changes terminal_id with idle status and resumeScreen().
  state1['api snapshot'] = {
    result: {
      snapshot: {
        workspaces: [{ workspace_id: 'w1', label: 'Main' }],
        tabs: [
          { tab_id: 'w1:t0', workspace_id: 'w1', label: 'StartupIdle' },
          { tab_id: 'w1:t1', workspace_id: 'w1', label: 'Billing' },
          { tab_id: 'w1:t2', workspace_id: 'w1', label: 'Other' },
        ],
        panes: [
          paneIdleStart,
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
  await serveBoard(
    box2,
    { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'summary' } },
    { BOARD_RESUME_SAFETY_MS: '1' },
  )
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
  await serveBoard(
    box3,
    { language: 'en', refreshSec: 0.2, wake: { resumeLarge: 'ask' } },
    { BOARD_RESUME_SAFETY_MS: '1' },
  )
  await until(() => box3.calls().filter(c => c[1] === 'snapshot').length >= 3)
  expect(box3.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text')).toEqual([])
})

test('does not settle a new resumed pane on agent_session alone: answers a late question drawn a few polls later (#1295)', async () => {
  const h = unitHarness('summary', RESUME_STAND_MS)
  const steady: HerdrPane = {
    pane_id: 'p0',
    terminal_id: 't0',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID_STEADY },
  }
  h.livePanes.set('p0', steady)
  h.screens.set('p0', EMPTY_INPUT)
  // Prime snapshot 1 with steady pane in liveMap.
  h.observe(h.snapOf([steady]), [h.itemFor('p0', 'Steady', SID_STEADY)], liveMap(SID_STEADY), new Map())
  await h.flush()

  // Snapshot 2: new resumed pane p1 arrives with agent_session already set and empty screen.
  const p1: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  h.livePanes.set('p1', p1)
  h.screens.set('p1', '')
  h.observe(
    h.snapOf([steady, p1]),
    [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toEqual([])
  expect(h.reads).toEqual(['p1'])

  // Rapid event-driven refreshes within 3s must be skipped without burning probe budget.
  for (let i = 0; i < 5; i++) {
    h.advance(500)
    h.observe(
      h.snapOf([steady, p1]),
      [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
      liveMap(SID_STEADY),
      new Map(),
    )
    await h.flush()
    expect(h.reads).toEqual(['p1'])
  }

  // Poll 2 at t+3000: screen still empty; must continue probing instead of settling on agent_session.
  h.advance(500)
  h.observe(
    h.snapOf([steady, p1]),
    [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toEqual([])
  expect(h.reads).toEqual(['p1', 'p1'])

  // Poll 3 at t+6000: resume question appears; records questionSince without keying before standMs.
  h.advance(3_000)
  h.screens.set('p1', resumeScreen(1))
  h.observe(
    h.snapOf([steady, p1]),
    [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toEqual([])

  // Past RESUME_STAND_MS: answers once and logs it.
  h.advance(RESUME_STAND_MS)
  h.observe(
    h.snapOf([steady, p1]),
    [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toEqual([{ pane: 'p1', kind: 'keys', value: 'enter' }])
  expect(h.invalidated).toEqual(['p1'])
  expect(wakeLogTail(20)).toContain('answered the large-session resume question in Master (p1): summary')

  // Subsequent refresh on the same screen sends no second key and makes no extra reads.
  const readsBefore = h.reads.length
  h.observe(
    h.snapOf([steady, p1]),
    [h.itemFor('p0', 'Steady', SID_STEADY), h.itemFor('p1', 'Master', SID)],
    liveMap(SID_STEADY),
    new Map(),
  )
  await h.flush()
  expect(h.sent).toHaveLength(1)
  expect(h.reads).toHaveLength(readsBefore)
})

test('settles a starting pane with agent_session on input box, probe budget, or startup window (bounded reads, #1295)', async () => {
  // Case A: input box drawn -> settles on probe 1.
  const caseA = unitHarness('summary', 0)
  caseA.observe(caseA.snapOf([]), [], new Map(), new Map())
  const pA: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  caseA.livePanes.set('p1', pA)
  caseA.screens.set('p1', EMPTY_INPUT)
  caseA.observe(caseA.snapOf([pA]), [caseA.itemFor('p1', 'A')], new Map(), new Map())
  await caseA.flush()
  caseA.observe(caseA.snapOf([pA]), [caseA.itemFor('p1', 'A')], new Map(), new Map())
  await caseA.flush()
  expect(caseA.reads).toHaveLength(1)
  expect(caseA.sent).toEqual([])

  // Case B: probe budget (MAX_STARTUP_PROBES = 5) bounds reads when screen stays empty across 3s intervals.
  const caseB = unitHarness('summary', 0)
  caseB.observe(caseB.snapOf([]), [], new Map(), new Map())
  const pB: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  caseB.livePanes.set('p1', pB)
  caseB.screens.set('p1', '')
  for (let i = 0; i < 8; i++) {
    caseB.observe(caseB.snapOf([pB]), [caseB.itemFor('p1', 'B')], new Map(), new Map())
    await caseB.flush()
    caseB.advance(3_000)
  }
  expect(caseB.reads).toHaveLength(5)
  expect(caseB.sent).toEqual([])

  // Case C: startup window (15s) settles after second probe at t=15_000.
  const caseC = unitHarness('summary', 0)
  caseC.observe(caseC.snapOf([]), [], new Map(), new Map())
  const pC: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  caseC.livePanes.set('p1', pC)
  caseC.screens.set('p1', '')
  caseC.observe(caseC.snapOf([pC]), [caseC.itemFor('p1', 'C')], new Map(), new Map())
  await caseC.flush()
  caseC.advance(15_000)
  caseC.observe(caseC.snapOf([pC]), [caseC.itemFor('p1', 'C')], new Map(), new Map())
  await caseC.flush()
  caseC.advance(4_000)
  caseC.observe(caseC.snapOf([pC]), [caseC.itemFor('p1', 'C')], new Map(), new Map())
  await caseC.flush()
  expect(caseC.reads).toHaveLength(2)
  expect(caseC.sent).toEqual([])

  // Case D: ask mode makes zero reads and sends nothing.
  const caseD = unitHarness('ask', 0)
  caseD.observe(caseD.snapOf([]), [], new Map(), new Map())
  const pD: HerdrPane = {
    pane_id: 'p1',
    terminal_id: 't1',
    agent: 'claude',
    agent_status: 'idle',
    agent_session: { value: SID },
  }
  caseD.livePanes.set('p1', pD)
  caseD.screens.set('p1', '')
  caseD.observe(caseD.snapOf([pD]), [caseD.itemFor('p1', 'D')], new Map(), new Map())
  await caseD.flush()
  caseD.observe(caseD.snapOf([pD]), [caseD.itemFor('p1', 'D')], new Map(), new Map())
  await caseD.flush()
  expect(caseD.reads).toEqual([])
  expect(caseD.sent).toEqual([])
})

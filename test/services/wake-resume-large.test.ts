// A wake that meets Claude's large-session resume question (#1226, services/wake/resume-large.ts),
// against the in-memory fake herdr and a fake clock: answered by wake.resumeLarge, the wake then
// lasting while the conversation is compacted, and every other pane gone through as before.
import { expect, test } from 'bun:test'
import { wakeLogTail } from '../../src/adapters/wake-files.ts'
import type { ResumeLarge } from '../../src/core/wake/config.ts'
import { waitReady, wakeInPane } from '../../src/services/wake/pane-ops.ts'
import { largeResume } from '../../src/services/wake/resume-large.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { COMPACTING_SCREEN, resumeScreen } from '../support/resume-screen.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const EMPTY_INPUT = `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ⏵⏵ bypass permissions on`

interface Ask {
  /** How long the compaction after "from summary" takes. */
  compactMs?: number
  /** What herdr calls Claude while the question is up. */
  initialStatus?: string
  /** Initial cursor position on the question. */
  cursor?: 1 | 2 | 3
  /** What herdr calls Claude while it compacts. */
  status?: string
  /** A digit only moves the cursor: Enter picks. */
  moves?: boolean
  /** No key does anything. */
  stuck?: boolean
}

/** A wake whose resumed Claude asks the question; what was typed, wake.log's answers and the time it took. */
async function wake(resumeLarge: ResumeLarge | undefined, o: Ask = {}) {
  isolatedHome()
  const pane: FakePane = { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1' }
  const io = fakeWakeHerdr({ panes: [pane], shells: { p1: 'bash' } })
  const clock = { at: 0 }
  let cursor: 1 | 2 | 3 = o.cursor ?? 1
  let doneAt = Number.POSITIVE_INFINITY
  io.on(
    argv => argv[1] === 'run',
    () => {
      Object.assign(pane, { agent: 'claude', agent_status: o.initialStatus ?? 'blocked' })
      io.screens.p1 = resumeScreen(cursor)
    },
  )
  const pick = (option: 1 | 2 | 3): void => {
    if (option === 3) throw new Error('unexpected option 3')
    const summary = option === 1
    doneAt = clock.at + (summary ? (o.compactMs ?? 60_000) : 0)
    pane.agent_status = summary ? (o.status ?? 'working') : 'idle'
    io.screens.p1 = summary ? COMPACTING_SCREEN : ''
  }
  io.on(
    argv => argv[1] === 'send-text' || (argv[1] === 'send-keys' && argv[3] === 'enter'),
    argv => {
      if (o.stuck) return
      if (argv[1] === 'send-keys') return pick(cursor)
      if (!o.moves) return pick(argv[3] === '2' ? 2 : 1)
      cursor = argv[3] === '2' ? 2 : 1
      io.screens.p1 = resumeScreen(cursor)
    },
  )
  io.on(
    argv => argv[1] === 'get',
    () => {
      if (clock.at < doneAt) return
      pane.agent_status = 'idle'
      io.screens.p1 = ''
    },
  )
  const outcome = await wakeInPane(
    io,
    { pane: 'p1', session: SID },
    {
      timeoutMs: 120_000,
      resumeLarge,
      name: 'Billing',
      now: () => clock.at,
      sleep: ms => {
        clock.at += ms
        return Promise.resolve()
      },
    },
  )
  const keys = io.calls.filter(c => c[1] === 'send-text' || (c[1] === 'send-keys' && c[3] !== 'ctrl+u'))
  // Each line without its time.
  const answers = wakeLogTail(100)
    .split('\n')
    .filter(l => l.includes('resume question'))
    .map(l => l.slice(l.indexOf(' ') + 1))
  return { outcome, keys: keys.map(c => c[3]), answers, took: clock.at, calls: io.calls }
}

const answered = (mode: string) => [`answered the large-session resume question in Billing (p1): ${mode}`]

test('summary: option 1, and the wake lasts through a compaction longer than its timeout', async () => {
  for (const status of ['working', 'idle', 'blocked']) {
    const r = await wake('summary', { compactMs: 300_000, status })
    expect([r.outcome, r.keys, r.answers]).toEqual([{ ok: true }, ['enter'], answered('summary')])
    expect(r.took).toBeGreaterThanOrEqual(300_000)
  }
})

test('summary: a compaction that never ends fails the wake after the limit, nothing typed again', async () => {
  const r = await wake('summary', { compactMs: Number.POSITIVE_INFINITY })
  expect([r.outcome.ok, r.keys]).toEqual([false, ['enter']])
  expect(r.took).toBeGreaterThanOrEqual(600_000)
  expect(r.took).toBeLessThan(700_000)
  expect(r.calls.filter(c => c[1] === 'run')).toHaveLength(1)
})

test('full: option 2, by its digit, with Enter where the digit only moves the cursor', async () => {
  const picks = await wake('full')
  expect([picks.outcome, picks.keys, picks.answers]).toEqual([{ ok: true }, ['2'], answered('full')])
  const moves = await wake('full', { moves: true })
  expect([moves.outcome, moves.keys, moves.answers]).toEqual([{ ok: true }, ['2', 'enter'], answered('full')])
})

test('ask, or no setting handed in: the question is left to a person', async () => {
  for (const mode of ['ask', undefined] as const) {
    const r = await wake(mode)
    expect([r.outcome, r.keys, r.answers]).toEqual([
      { ok: false, why: 'blocked', error: 'it waits for an answer in its terminal' },
      [],
      [],
    ])
  }
})

test('a question that does not go away gets at most 3 keys, and never option 3', async () => {
  for (const mode of ['summary', 'full'] as const) {
    const r = await wake(mode, { stuck: true })
    expect(r.outcome).toMatchObject({ ok: false, why: 'blocked' })
    expect(r.keys).toEqual(Array(3).fill(mode === 'summary' ? 'enter' : '2'))
  }
})

test('ask: not even a blocked screen is read where the wait has no dialogs of its own', async () => {
  isolatedHome()
  const io = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen() } })
  expect(await largeResume(io, 'p1', { resumeLarge: 'ask', now: () => 0 }).step('blocked')).toBeNull()
  expect(io.calls).toEqual([])
})

test('a session that does not ask: ask reads nothing, summary reads idle once and presses nothing', async () => {
  isolatedHome()
  for (const [resumeLarge, expectedReads] of [
    ['summary', 1],
    ['ask', 0],
    [undefined, 0],
  ] as const) {
    const pane: FakePane = { pane_id: 'p1' }
    const io = fakeWakeHerdr({ panes: [pane], shells: { p1: 'bash' }, screens: { p1: EMPTY_INPUT } })
    io.on(
      argv => argv[1] === 'run',
      () => Object.assign(pane, { agent: 'claude', agent_status: 'idle' }),
    )
    const o = { timeoutMs: 10_000, resumeLarge, sleep: () => Promise.resolve() }
    expect(await wakeInPane(io, { pane: 'p1', session: SID }, o)).toEqual({ ok: true })
    expect(io.calls.filter(c => c[1] === 'read')).toHaveLength(expectedReads)
    expect(io.calls.filter(c => c[1] === 'send-text' || (c[1] === 'send-keys' && c[3] !== 'ctrl+u'))).toEqual([])
  }
})

test('idle or done with the question on screen is not ready: answers by wake.resumeLarge (#1293)', async () => {
  for (const initialStatus of ['idle', 'done'] as const) {
    const sum = await wake('summary', { initialStatus, compactMs: 120_000 })
    expect([sum.outcome, sum.keys, sum.answers]).toEqual([{ ok: true }, ['enter'], answered('summary')])
    expect(sum.took).toBeGreaterThanOrEqual(120_000)

    const full = await wake('full', { initialStatus, moves: true })
    expect([full.outcome, full.keys, full.answers]).toEqual([{ ok: true }, ['2', 'enter'], answered('full')])

    // Cursor on option 3 ("Don't ask again"): never presses Enter on 3.
    const c3Summary = await wake('summary', { initialStatus, cursor: 3, compactMs: 0 })
    expect([c3Summary.outcome, c3Summary.keys, c3Summary.answers]).toEqual([{ ok: true }, ['1'], answered('summary')])
    const c3Full = await wake('full', { initialStatus, cursor: 3 })
    expect([c3Full.outcome, c3Full.keys, c3Full.answers]).toEqual([{ ok: true }, ['2'], answered('full')])

    const stuck = await wake('summary', { initialStatus, stuck: true })
    expect(stuck.outcome).toMatchObject({ ok: false, why: 'blocked' })
    expect(stuck.keys).toEqual(['enter', 'enter', 'enter'])
  }
})

test('largeResume.step handles idle and done when answering, and reads nothing in ask (#1293)', async () => {
  isolatedHome()
  for (const status of ['idle', 'done'] as const) {
    const io = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen(2) } })
    const r = largeResume(io, 'p1', { resumeLarge: 'summary', now: () => 0 })
    expect(await r.step(status)).toBe(60_000)
    expect(io.calls.filter(c => c[1] === 'send-text')).toEqual([['pane', 'send-text', 'p1', '1']])

    const askIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen() } })
    expect(await largeResume(askIo, 'p1', { resumeLarge: 'ask', now: () => 0 }).step(status)).toBeNull()
    expect(askIo.calls).toEqual([])

    const emptyIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: '' } })
    expect(await largeResume(emptyIo, 'p1', { resumeLarge: 'summary', now: () => 0 }).step(status)).toBe('waiting')
    expect(emptyIo.calls.filter(c => c[1] === 'send-text' || c[1] === 'send-keys')).toEqual([])

    const boxIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: EMPTY_INPUT } })
    expect(await largeResume(boxIo, 'p1', { resumeLarge: 'summary', now: () => 0 }).step(status)).toBeNull()
    expect(boxIo.calls.filter(c => c[1] === 'send-text' || c[1] === 'send-keys')).toEqual([])
  }

  const askEmptyIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: '' } })
  expect(await largeResume(askEmptyIo, 'p1', { resumeLarge: 'ask', now: () => 0 }).step('idle')).toBeNull()
  expect(askEmptyIo.calls).toEqual([])

  const blockedEmptyIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: '' } })
  expect(await largeResume(blockedEmptyIo, 'p1', { resumeLarge: 'summary', now: () => 0 }).step('blocked')).toBeNull()

  let settledAt = 0
  const settledIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen(1) } })
  const settled = largeResume(settledIo, 'p1', { resumeLarge: 'summary', name: 'Settled', now: () => settledAt })
  expect(await settled.step('idle')).toBe(60_000)
  settledAt += 6000
  settledIo.screens.p1 = ''
  expect(await settled.step('idle')).toBeNull()

  // Stuck question returns 'blocked' after MAX_KEYS once SETTLE_MS has elapsed instead of treating idle as ready.
  let stuckAt = 0
  const stuckIo = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen() } })
  const stuck = largeResume(stuckIo, 'p1', { resumeLarge: 'summary', now: () => stuckAt })
  for (let i = 0; i < 3; i++) {
    expect(await stuck.step('idle')).toBe(stuckAt + 60_000)
    stuckAt += 6000
  }
  expect(await stuck.step('idle')).toBe('blocked')

  const logLines = wakeLogTail(20)
    .split('\n')
    .filter(l => l.includes('answered the large-session resume question in p1: summary'))
  expect(logLines).toHaveLength(3)
})

test('waitReady waits when idle starts with an empty screen and answers a late resume question once (#1295)', async () => {
  for (const initialStatus of ['idle', 'done'] as const) {
    for (const mode of ['summary', 'full'] as const) {
      isolatedHome()
      const pane: FakePane = { pane_id: 'p1', tab_id: 't1', workspace_id: 'w1' }
      const io = fakeWakeHerdr({ panes: [pane], shells: { p1: 'bash' }, screens: { p1: '' } })
      const clock = { at: 0 }
      let reads = 0
      let doneAt = Number.POSITIVE_INFINITY
      io.on(
        argv => argv[1] === 'run',
        () => {
          Object.assign(pane, {
            agent: 'claude',
            agent_status: initialStatus,
            agent_session: { value: SID },
          })
        },
      )
      io.on(
        argv => argv[1] === 'read',
        () => {
          reads++
          if (reads === 4) io.screens.p1 = resumeScreen(1)
        },
      )
      io.on(
        argv => argv[1] === 'send-text' || (argv[1] === 'send-keys' && argv[3] === 'enter'),
        () => {
          const summary = mode === 'summary'
          doneAt = clock.at + (summary ? 10_000 : 0)
          pane.agent_status = summary ? 'working' : 'idle'
          io.screens.p1 = summary ? COMPACTING_SCREEN : ''
        },
      )
      io.on(
        argv => argv[1] === 'get',
        () => {
          if (clock.at < doneAt) return
          pane.agent_status = 'idle'
          io.screens.p1 = ''
        },
      )
      const outcome = await wakeInPane(
        io,
        { pane: 'p1', session: SID },
        {
          timeoutMs: 120_000,
          resumeLarge: mode,
          name: 'Master',
          now: () => clock.at,
          sleep: ms => {
            clock.at += ms
            return Promise.resolve()
          },
        },
      )
      const keys = io.calls
        .filter(c => c[1] === 'send-text' || (c[1] === 'send-keys' && c[3] !== 'ctrl+u'))
        .map(c => c[3])
      const answers = wakeLogTail(100)
        .split('\n')
        .filter(l => l.includes('resume question'))
      expect(outcome).toEqual({ ok: true })
      expect(keys).toEqual(mode === 'summary' ? ['enter'] : ['2'])
      expect(answers).toHaveLength(1)
      expect(answers[0]).toEndWith(`answered the large-session resume question in Master (p1): ${mode}`)
      expect(reads).toBeGreaterThanOrEqual(4)
    }
  }
})

test('waitReady returns ready at deadline when idle never draws input box or question, and still times out on working (#1295)', async () => {
  isolatedHome()

  // Case 1: idle with empty screen until deadline returns 'ready' in summary mode with 0 keys.
  const pane1: FakePane = { pane_id: 'p1', agent: 'claude', agent_status: 'idle' }
  const io1 = fakeWakeHerdr({ panes: [pane1], screens: { p1: '' } })
  const clock1 = { at: 0 }
  const res1 = await waitReady(io1, 'p1', 10_000, {
    resumeLarge: 'summary',
    now: () => clock1.at,
    sleep: ms => {
      clock1.at += ms
      return Promise.resolve()
    },
  })
  expect(res1).toBe('ready')
  expect(clock1.at).toBeGreaterThanOrEqual(10_000)
  expect(io1.calls.filter(c => c[1] === 'send-text' || c[1] === 'send-keys')).toEqual([])

  // Case 2: idle empty first, then turns working before deadline -> returns 'timeout'.
  const pane2: FakePane = { pane_id: 'p1', agent: 'claude', agent_status: 'idle' }
  const io2 = fakeWakeHerdr({ panes: [pane2], screens: { p1: '' } })
  const clock2 = { at: 0 }
  let gets = 0
  io2.on(
    argv => argv[1] === 'get',
    () => {
      gets++
      if (gets >= 3) pane2.agent_status = 'working'
    },
  )
  const res2 = await waitReady(io2, 'p1', 10_000, {
    resumeLarge: 'summary',
    now: () => clock2.at,
    sleep: ms => {
      clock2.at += ms
      return Promise.resolve()
    },
  })
  expect(res2).toBe('timeout')

  // Case 3: ask and undefined modes return 'ready' immediately with 0 screen reads.
  for (const mode of ['ask', undefined] as const) {
    const pane3: FakePane = { pane_id: 'p1', agent: 'claude', agent_status: 'idle' }
    const io3 = fakeWakeHerdr({ panes: [pane3], screens: { p1: '' } })
    const clock3 = { at: 0 }
    const res3 = await waitReady(io3, 'p1', 10_000, {
      resumeLarge: mode,
      now: () => clock3.at,
      sleep: ms => {
        clock3.at += ms
        return Promise.resolve()
      },
    })
    expect(res3).toBe('ready')
    expect(clock3.at).toBe(0)
    expect(io3.calls.filter(c => c[1] === 'read')).toEqual([])
  }
})

/** waitReady on a Claude herdr calls `status`, whose screen herdr fails to show at the reads `fails` names. */
async function waitWith(status: string, screen: string, fails: (read: number) => boolean) {
  isolatedHome()
  const pane: FakePane = { pane_id: 'p1', agent: 'claude', agent_status: status }
  const io = fakeWakeHerdr({ panes: [pane], screens: { p1: screen } })
  const clock = { at: 0 }
  const lines: string[] = []
  let reads = 0
  io.on(
    argv => argv[1] === 'read',
    () => {
      if (fails(++reads)) throw new Error('herdr: timed out')
    },
  )
  io.on(
    argv => argv[1] === 'send-keys' || argv[1] === 'send-text',
    () => {
      pane.agent_status = 'idle'
      io.screens.p1 = COMPACTING_SCREEN
    },
  )
  const state = await waitReady(io, 'p1', 30_000, {
    resumeLarge: 'summary',
    now: () => clock.at,
    log: text => void lines.push(text),
    sleep: ms => {
      clock.at += ms
      // The summary is made by then.
      if (io.screens.p1 === COMPACTING_SCREEN && clock.at > 20_000) io.screens.p1 = EMPTY_INPUT
      return Promise.resolve()
    },
  })
  const keys = io.calls.filter(c => c[1] === 'send-text' || c[1] === 'send-keys').map(c => c[3])
  return { state, keys, reads, took: clock.at, lines }
}

test('waitReady: a screen herdr could not show is read again on the next look, nothing pressed meanwhile (#1433)', async () => {
  for (const status of ['idle', 'done']) {
    // Ready only once the input box was seen, not on the read that failed.
    expect(await waitWith(status, EMPTY_INPUT, n => n === 1)).toMatchObject({ state: 'ready', keys: [], reads: 2 })
  }
  for (const status of ['idle', 'blocked']) {
    // The question behind the failed read gets its one answer; a failed read of the compaction ends nothing.
    const r = await waitWith(status, resumeScreen(), n => n === 1 || n === 3)
    expect([r.state, r.keys]).toEqual(['ready', ['enter']])
    expect(r.took).toBeGreaterThan(20_000)
  }
  // A dialog that is a person's to answer is told as one after the failed read, as before it.
  expect(await waitWith('blocked', 'Do you want to proceed?\n❯ 1. Yes', n => n === 1)).toMatchObject({
    state: 'blocked',
    keys: [],
    reads: 2,
  })
})

test('waitReady: no read that works until the time is up is neither ready nor a dialog, and the wake says why (#1433)', async () => {
  for (const status of ['idle', 'blocked']) {
    const r = await waitWith(status, EMPTY_INPUT, () => true)
    expect([r.state, r.keys, r.took]).toEqual(['unread', [], 30_000])
    expect(r.lines).toEqual(['herdr could not show the screen of p1'])
  }
  // An empty screen that was read is not taken for ready either once the last look had none.
  expect((await waitWith('idle', '', n => n > 1)).state).toBe('unread')

  const pane: FakePane = { pane_id: 'p1' }
  const io = fakeWakeHerdr({ panes: [pane], shells: { p1: 'bash' } })
  io.on(
    argv => argv[1] === 'run',
    () => Object.assign(pane, { agent: 'claude', agent_status: 'idle' }),
  )
  io.on(
    argv => argv[1] === 'read',
    () => {
      throw new Error('herdr: timed out')
    },
  )
  let at = 0
  const o = {
    timeoutMs: 10_000,
    resumeLarge: 'full' as const,
    now: () => at,
    sleep: (ms: number) => {
      at += ms
      return Promise.resolve()
    },
  }
  expect(await wakeInPane(io, { pane: 'p1', session: SID }, o)).toEqual({
    ok: false,
    why: 'timeout',
    error: 'it did not get ready in time: herdr could not show its screen',
  })
})

test('waitReady: a pane herdr could not look up is looked up again, one it no longer has ends the wait (#1433)', async () => {
  isolatedHome()
  const wait = async (fails: (look: number) => boolean, panes: FakePane[]) => {
    const io = fakeWakeHerdr({ panes, screens: { p1: EMPTY_INPUT } })
    let at = 0
    let looks = 0
    io.on(
      argv => argv[0] === 'pane' && argv[1] === 'get',
      () => {
        if (fails(++looks)) throw new Error('herdr: timed out')
      },
    )
    const state = await waitReady(io, 'p1', 30_000, {
      now: () => at,
      log: () => {},
      sleep: ms => {
        at += ms
        return Promise.resolve()
      },
    })
    return [state, at]
  }
  const idle: FakePane = { pane_id: 'p1', agent: 'claude', agent_status: 'idle' }
  expect((await wait(n => n === 1, [idle]))[0]).toBe('ready')
  expect(await wait(() => true, [idle])).toEqual(['unread', 30_000])
  expect(await wait(() => false, [])).toEqual(['timeout', 0])
})

test('largeResume.step: a failed read is unread, then judged by the next one (#1433)', async () => {
  isolatedHome()
  for (const status of ['idle', 'done', 'blocked']) {
    const io = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen() } })
    let fail = true
    io.on(
      argv => argv[1] === 'read',
      () => {
        if (fail) throw new Error('herdr: timed out')
      },
    )
    let at = 0
    const r = largeResume(io, 'p1', { resumeLarge: 'summary', now: () => at })
    expect([await r.step(status), r.answered]).toEqual(['unread', false])
    fail = false
    expect([await r.step(status), r.answered]).toEqual([60_000, true])
    // Past the settling: whether it compacts is not known either, and the wait is not made longer for it.
    at = 6000
    fail = true
    expect(await r.step(status)).toBe('unread')
    expect(io.calls.filter(c => c[1] === 'send-keys')).toHaveLength(1)
  }
})

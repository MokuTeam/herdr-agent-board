// A wake that meets Claude's large-session resume question (#1226, services/wake/resume-large.ts),
// against the in-memory fake herdr and a fake clock: answered by wake.resumeLarge, the wake then
// lasting while the conversation is compacted, and every other pane gone through as before.
import { expect, test } from 'bun:test'
import { wakeLogTail } from '../../src/adapters/wake-files.ts'
import type { ResumeLarge } from '../../src/core/wake/config.ts'
import { wakeInPane } from '../../src/services/wake/pane-ops.ts'
import { largeResume } from '../../src/services/wake/resume-large.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { COMPACTING_SCREEN, resumeScreen } from '../support/resume-screen.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'

interface Ask {
  /** How long the compaction after "from summary" takes. */
  compactMs?: number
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
  let cursor: 1 | 2 = 1
  let doneAt = Number.POSITIVE_INFINITY
  io.on(
    argv => argv[1] === 'run',
    () => {
      Object.assign(pane, { agent: 'claude', agent_status: 'blocked' })
      io.screens.p1 = resumeScreen()
    },
  )
  const pick = (option: 1 | 2): void => {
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
  const io = fakeWakeHerdr({ panes: [{ pane_id: 'p1' }], screens: { p1: resumeScreen() } })
  expect(await largeResume(io, 'p1', { resumeLarge: 'ask', now: () => 0 }).step('blocked')).toBeNull()
  expect(io.calls).toEqual([])
})

test('a session that does not ask: no screen read, nothing pressed', async () => {
  const pane: FakePane = { pane_id: 'p1' }
  const io = fakeWakeHerdr({ panes: [pane], shells: { p1: 'bash' } })
  io.on(
    argv => argv[1] === 'run',
    () => Object.assign(pane, { agent: 'claude', agent_status: 'idle' }),
  )
  const o = { timeoutMs: 10_000, resumeLarge: 'summary' as const, sleep: () => Promise.resolve() }
  expect(await wakeInPane(io, { pane: 'p1', session: SID }, o)).toEqual({ ok: true })
  expect(io.calls.map(c => c[1])).toEqual(['process-info', 'send-keys', 'run', 'get'])
})

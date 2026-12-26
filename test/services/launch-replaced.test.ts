// A start that failed and was made again (#1646): the failed card goes once its pane is closed and the
// later identical start has a live session, whichever of the two the board sees first. Anything
// that differs keeps it. The launches are adopted as they stand, so nothing is started here.
import { expect, test } from 'bun:test'
import type { Item } from '../../src/core/types.ts'
import type { Launch } from '../../src/services/launch/run.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const PANE = 'wA:p1'
const logged: string[] = []

async function board() {
  const box = await sandbox()
  enterSandbox(box, { CLAUDE_CODE_SESSION_ID: '' })
  const { createLaunches } = await import('../../src/services/launch/launches.ts')
  const { newLaunch } = await import('../../src/services/launch/run.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const cfg = normalizeConfig({ categories: [], wakeUrl: null })
  logged.length = 0
  const deps = { cfg, log: (line: string) => logged.push(line) } as unknown as Parameters<
    typeof createLaunches
  >[0]['deps']
  const launches = createLaunches({ deps })
  const t0 = Date.now() - 60_000
  let n = 0
  const make = (over: Partial<Launch> = {}): Launch => {
    const request = {
      name: 'job',
      label: 'job',
      cwd: '/work/alpha',
      category: 'other',
      workspaceId: 'wA',
      workspaceLabel: 'Alpha',
      newWorkspace: false,
      message: 'do the job',
      worktree: null,
      profile: 'default',
      profileDir: '',
      configDir: null,
      parent: null,
      profileArgs: [],
      profileCommand: null,
      agent: 'claude' as const,
      model: null,
    }
    n += 1
    return { ...newLaunch(request), startedAt: t0 + n * 1000, ...over }
  }
  const failed = (over: Partial<Launch> = {}): Launch => make({ state: 'failed', pane: PANE, error: 'gone', ...over })
  const up = (over: Partial<Launch> = {}): Launch => {
    const l = make({ state: 'done', doneAt: Date.now(), pane: 'wA:p2', ...over })
    const key = `session-${n}`
    return { ...l, sessionId: key, key, carded: key }
  }
  const item = (l: Launch, over: Partial<Item> = {}) =>
    ({ key: l.key, session: l.key, pane: l.pane, agent: 'claude', cwd: l.cwd, ...over }) as Item
  const open = new Map<string, string | null>([['wA:p2', null]])
  const ids = () => launches.list().map(l => l.id)
  return { launches, make, failed, up, item, open, ids }
}

test('the second start comes up after the first failed: the failed card goes', async () => {
  const b = await board()
  const first = b.failed()
  b.launches.adopt(first)
  b.launches.observe([], b.open)
  expect(b.ids()).toEqual([first.id])
  const second = b.up()
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toEqual([second.id])
  expect(logged).toEqual([`launch job (${first.id}): replaced by launch ${second.id}, its card is dismissed`])
})

test('the first failure is noticed once the second start is off the list: its live session says so', async () => {
  const b = await board()
  const first = b.make()
  const second = b.up({ doneAt: Date.now() - 9000 })
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toEqual([first.id])
  Object.assign(first, { state: 'failed', pane: PANE })
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toEqual([])
})

test.each<[string, Partial<Item> | null]>([
  ['is gone', null],
  ['sleeps', { sleeping: true }],
])('the second session %s by the time the first failure shows: the card stays', async (_, over) => {
  const b = await board()
  const first = b.make()
  const second = b.up({ doneAt: Date.now() - 9000 })
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  Object.assign(first, { state: 'failed', pane: PANE })
  b.launches.observe(over ? [b.item(second, over)] : [], b.open)
  expect(b.ids()).toEqual([first.id])
})

test('two failed starts and a third that comes up: both failed cards go', async () => {
  const b = await board()
  const starts = [b.failed(), b.failed({ pane: 'wA:p3' })]
  const third = b.up()
  for (const l of [...starts, third]) b.launches.adopt(l)
  b.launches.observe([b.item(third)], b.open)
  expect(b.ids()).toEqual([third.id])
})

test('the same folder written another way, and a resume of the same id, are the same start', async () => {
  const b = await board()
  const first = b.failed({ cwd: 'C:\\Work\\Alpha', resume: 'old-id', message: '' })
  const second = b.up({ cwd: 'c:/work/alpha/', resume: 'old-id', message: '' })
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toEqual([second.id])
})

test('a pane herdr gave to another terminal since is closed too', async () => {
  const b = await board()
  const first = b.failed({ terminal: 'term_1' })
  const second = b.up()
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], new Map([...b.open, [PANE, 'term_2']]))
  expect(b.ids()).toEqual([second.id])
})

test.each<[string, Partial<Launch>]>([
  ['another name', { name: 'other job' }],
  ['another folder', { cwd: '/work/beta' }],
  ['another profile', { profile: 'work' }],
  ['another model', { model: 'opus' }],
  ['another device', { place: { device: 'node-b' } }],
  ['another first message', { message: 'do another job' }],
  ['another worktree', { worktree: { branch: 'side' } }],
  ['a resume', { resume: 'old-id' }],
  ['a fork', { fork: 'old-id' }],
  ['started before it', { startedAt: 0 }],
])('the live start has %s: the failed card stays', async (_, over) => {
  const b = await board()
  const first = b.failed()
  const second = b.up(over)
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toContain(first.id)
})

test.each<[string, string]>([
  ['resume', 'resume'],
  ['fork', 'fork'],
])('a failed %s is not replaced by a plain new start', async (_, field) => {
  const b = await board()
  const first = b.failed({ [field]: 'old-id' })
  const second = b.up()
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], b.open)
  expect(b.ids()).toContain(first.id)
})

test('its pane is still open, or herdr did not say which panes there are: the card stays', async () => {
  const b = await board()
  const first = b.failed()
  const second = b.up()
  b.launches.adopt(first)
  b.launches.adopt(second)
  b.launches.observe([b.item(second)], new Map([...b.open, [PANE, null]]))
  b.launches.observe([b.item(second)])
  expect(b.ids()).toContain(first.id)
})

test('the second start failed too: both cards stay', async () => {
  const b = await board()
  const starts = [b.failed(), b.failed({ pane: 'wA:p3' })]
  for (const l of starts) b.launches.adopt(l)
  b.launches.observe([], b.open)
  expect(b.ids()).toEqual(starts.map(l => l.id))
})

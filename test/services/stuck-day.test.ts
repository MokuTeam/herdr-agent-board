// "The day's session" as the one told of a stuck session (#1447): whichever session runs MokuPilot's day
// when there is something to say, here or on a device, also a day that began yesterday; none: only the
// senders hear. A line the day's session has not got yet goes on to the day's next conversation.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { type FakePane, nodePair, PAIR_ENV, type PairNode, showPanes } from '../support/node-pair.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { SCREEN, scheduleDir } from '../support/sleeper-fixtures.ts'

setDefaultTimeout(60_000)

const DAY = '3dbb2396-0000-4000-8000-000000001447'
const NEXT = '3dbb2396-0000-4000-8000-000000001448'
const STUCK = { BOARD_STUCK_MS: '600' }

const save = (file: string, value: unknown): void => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(value))
}
const dayFolder = (box: Sandbox, date: string): string => join(box.env.HOME as string, '.meeting-copilot', 'day', date)
const TODAY = dayName(new Date())
const YESTERDAY = dayName(new Date(Date.now() - 24 * 3_600_000))

/** MokuPilot's day in a sandbox: its state.json, and its session in Claude's registry (this test's pid: alive). */
function day(
  box: Sandbox,
  { session = DAY, status = 'idle', date = TODAY, ...state }: Record<string, unknown> & { date?: string } = {},
): void {
  save(join(box.env.HOME as string, '.claude', 'settings.json'), {})
  save(join(box.env.HOME as string, '.claude', 'sessions', `${process.pid}.json`), {
    pid: process.pid,
    sessionId: session,
    cwd: box.dir,
    startedAt: Date.now() - 600_000,
    kind: 'interactive',
    entrypoint: 'sdk-cli',
    name: 'work-a7',
    status,
    statusUpdatedAt: Date.now() - 5_000,
  })
  save(join(dayFolder(box, date), 'state.json'), {
    provider: 'claude',
    mode: 'agent',
    name: 'Ева',
    cwd: box.dir,
    fork_session: session,
    ended_at: null,
    alive_at: Date.now() / 1000,
    ...state,
  })
}
/** What MokuPilot types into the day's session. */
function inbox(box: Sandbox, date = TODAY): string[] {
  const dir = join(dayFolder(box, date), 'inbox')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { text: string }).text)
}

const pane = (box: Sandbox, n: number, status: string): FakePane => ({
  pane_id: `p${n}`,
  agent: 'claude',
  agent_session: { value: `s${n}` },
  agent_status: status,
  cwd: box.dir,
})
/** s1 at a dialog, s2 and s3 free. */
function herdr(box: Sandbox): void {
  const panes = ['blocked', 'idle', 'idle'].map((s, i) => pane(box, i + 1, s))
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    ...Object.fromEntries(panes.map(p => [`agent get ${p.pane_id}`, { result: { agent: p } }])),
    'agent read': { text: SCREEN },
    'agent prompt': { result: {} },
  })
}
const prompts = (box: Sandbox, n: number): string[] =>
  box
    .calls()
    .filter(a => a[1] === 'prompt' && a[2] === `p${n}`)
    .map(a => a[3] as string)

/** What s2 sent to s1, due now. */
const send = (box: Sandbox): void => {
  const due = Date.now() - 1000
  save(join(scheduleDir(box), 'aaaa01.json'), {
    id: 'aaaa01',
    key: 's1',
    name: 'Target',
    text: 'secret one',
    from: { key: 's2', name: 'p2' },
    at: due,
    next: due,
    created: due,
    idle: true,
  })
}
const entries = (box: Sandbox): Record<string, unknown>[] =>
  readdirSync(scheduleDir(box))
    .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
    .flatMap(n => {
      // Gone since the folder was listed: the board took it.
      try {
        return [JSON.parse(readFileSync(join(scheduleDir(box), n), 'utf8')) as Record<string, unknown>]
      } catch {
        return []
      }
    })
const told = (box: Sandbox): unknown => entries(box).find(e => e.id === 'aaaa01')?.stuckTold

async function scheduler(box: Sandbox, alertTo: unknown = 'day') {
  const proc = box.run(
    'scheduler',
    {
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      wake: { enabled: false, alertTo },
      scheduleTickSec: 0.2,
    },
    STUCK,
  )
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  return proc
}
const LINE = /p1 does not take what is due for it: 1 entry waits since .+\. A dialog is open in its terminal/

test.each([
  ['today', TODAY],
  ['yesterday, and it runs on', YESTERDAY],
])('the day that began %s: its session hears once, in the day’s inbox, and so does the sender', async (_when, date) => {
  const box = await sandbox()
  herdr(box)
  day(box, { date })
  send(box)
  await scheduler(box)
  await until(() => inbox(box, date).length === 1 && prompts(box, 2).length === 1, 10_000)
  expect(inbox(box, date)[0]).toMatch(LINE)
  expect(inbox(box, date)[0]).not.toContain('secret')
  await Bun.sleep(1000)
  expect(inbox(box, date)).toHaveLength(1)
  expect(told(box)).toEqual(['s2', DAY])
})

test('no day now: only the sender hears; a day that begins while it lasts hears then', async () => {
  const box = await sandbox()
  herdr(box)
  day(box, { ended_at: Date.now() / 1000 })
  send(box)
  await scheduler(box)
  await until(() => prompts(box, 2).length === 1, 10_000)
  await Bun.sleep(800)
  expect(inbox(box)).toEqual([])
  expect(prompts(box, 3)).toEqual([])
  expect(told(box)).toEqual(['s2'])
  day(box)
  await until(() => inbox(box).length === 1, 10_000)
  await Bun.sleep(600)
  expect([inbox(box).length, prompts(box, 2).length]).toEqual([1, 1])
})

test('the day goes on in a new conversation before the line went in: that one gets it, once', async () => {
  const box = await sandbox()
  herdr(box)
  // At work, so the line waits.
  day(box, { status: 'busy' })
  send(box)
  await scheduler(box)
  const line = () => entries(box).find(e => e.about === 's1')
  await until(() => line()?.key === DAY && line()?.why === 'busy', 10_000)
  day(box, { session: NEXT, rotated_from: [DAY], status: 'busy' })
  await until(() => line()?.key === NEXT, 10_000)
  expect(told(box)).toEqual(['s2', NEXT])
  expect(inbox(box)).toEqual([])
  day(box, { session: NEXT, rotated_from: [DAY] })
  await until(() => inbox(box).length === 1, 10_000)
  await Bun.sleep(1000)
  expect(inbox(box)).toHaveLength(1)
  expect(entries(box)).toHaveLength(1)
})

test('one session picked, as before: it hears, the day’s does not', async () => {
  const box = await sandbox()
  herdr(box)
  day(box)
  send(box)
  await scheduler(box, { key: 's3', name: 'p3' })
  await until(() => prompts(box, 3).length === 1, 10_000)
  await Bun.sleep(600)
  expect(prompts(box, 3)[0]).toMatch(LINE)
  expect(inbox(box)).toEqual([])
})

test('a day on a device: its session there hears', async () => {
  const pair = await nodePair({
    env: PAIR_ENV,
    masterEnv: STUCK,
    masterCfg: { scheduleTickSec: 0.2, wake: { enabled: false, alertTo: 'day' } },
    panes: () => [],
    nodeSetup: (_id, box) => day(box),
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const { box } = pair.master
  herdr(box)
  showPanes(node.box, [])
  send(box)
  await until(() => inbox(node.box).length === 1, 20_000)
  expect(inbox(node.box)[0]).toMatch(LINE)
  expect(told(box)).toEqual(['s2', `@${node.id}:${DAY}`])
})

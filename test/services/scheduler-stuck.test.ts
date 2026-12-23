import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { reportHash, reportIdentity } from '../../src/adapters/call-receipts.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import {
  asleepInFile,
  boardOnPath,
  herdrAsleep,
  projectDir,
  SCREEN,
  SID,
  scheduleDir,
  stateDir,
  transcript,
  twoProfiles,
  wakeRuns,
} from '../support/sleeper-fixtures.ts'

setDefaultTimeout(30_000)

// A session that does not take what is due for it (#1389): whoever sent it and the session picked in
// Settings hear of it once a stretch, in one line for all that waits, never with its text. At once
// when the wake failed, else after a while of tries. A session at work, one asleep that nothing is to
// wake, and the quiet window tell nobody.

type Stored = Record<string, unknown> & { key: string; why?: string }
const put = (box: Sandbox, entry: Record<string, unknown>): void => {
  mkdirSync(scheduleDir(box), { recursive: true })
  const due = Date.now() - 1000
  writeFileSync(
    join(scheduleDir(box), `${entry.id}.json`),
    JSON.stringify({ key: 's1', name: 'Target', at: due, next: due, created: due, idle: true, ...entry }),
  )
}
const read = (box: Sandbox, id: string): Stored | null => {
  const file = join(scheduleDir(box), `${id}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}
const all = (box: Sandbox): Stored[] =>
  readdirSync(scheduleDir(box))
    .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
    .map(n => JSON.parse(readFileSync(join(scheduleDir(box), n), 'utf8')) as Stored)
const prompts = (box: Sandbox, pane: string): string[] =>
  box
    .calls()
    .filter(a => a[1] === 'prompt' && a[2] === pane)
    .map(a => a[3] as string)

const EMPTY = { text: SCREEN }
const pane = (box: Sandbox, n: number, status: string) => ({
  pane_id: `p${n}`,
  agent: 'claude',
  agent_session: { value: `s${n}` },
  agent_status: status,
  cwd: box.dir,
})
const agent = (n: number, status: string) => ({
  result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: `s${n}` } } },
})

/** s1 (pane p1) with `status`; s2 (`second`), s3 and s4 beside it, free. */
function herdrWith(box: Sandbox, status: string, second = 'idle'): void {
  const states = [status, second, 'idle', 'idle']
  box.state({
    'api snapshot': {
      result: { snapshot: { panes: states.map((s, i) => pane(box, i + 1, s)), tabs: [], workspaces: [] } },
    },
    ...Object.fromEntries(states.map((s, i) => [`agent get p${i + 1}`, agent(i + 1, s)])),
    'agent read': EMPTY,
    'agent prompt': { result: {} },
  })
}

const S2 = { key: 's2', name: 'Sender' }
const S3 = { key: 's3', name: 'Other sender' }
const PICKED = { alertTo: { key: 's4', name: 'p4' } }

async function scheduler(box: Sandbox, cfg: Record<string, unknown> = {}, env: Record<string, string> = {}) {
  const proc = box.run(
    'scheduler',
    {
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      wake: { enabled: false, ...PICKED },
      scheduleTickSec: 0.2,
      restartSettleSec: 0,
      ...cfg,
    },
    { BOARD_STUCK_MS: '600', ...env },
  )
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  return proc
}

test('a dialog: each sender and the picked session hear once, in one line without the texts, the stuck one never', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  put(box, { id: 'aaaa01', text: 'secret one', from: S2 })
  put(box, { id: 'aaaa02', text: 'secret two', from: S2 })
  put(box, { id: 'aaaa03', text: 'secret three', from: S3 })
  await scheduler(box)
  await until(() => [2, 3, 4].every(n => prompts(box, `p${n}`).length === 1), 10_000)
  for (const n of [2, 3, 4]) {
    const [line] = prompts(box, `p${n}`)
    expect(line).toMatch(
      /^\[board reminder\] p1 does not take what is due for it: 3 entries wait since .+\. A dialog is open in its terminal$/,
    )
    expect(line).not.toContain('secret')
  }
  // On every entry, for the card and for a board that starts again.
  for (const id of ['aaaa01', 'aaaa02', 'aaaa03'])
    expect(read(box, id)).toMatchObject({ stuck: true, stuckWhy: 'dialog', stuckTold: ['s2', 's3', 's4'] })
  await Bun.sleep(1200)
  expect([2, 3, 4].map(n => prompts(box, `p${n}`).length)).toEqual([1, 1, 1])
  expect(prompts(box, 'p1')).toEqual([])
  expect(all(box).filter(e => e.key === 's1')).toHaveLength(3)
})

test('a board that starts again does not tell a stretch twice; a new sender hears, the others do not', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  put(box, { id: 'bbbb01', text: 'one', from: S2 })
  const first = await scheduler(box)
  await until(() => prompts(box, 'p2').length === 1 && prompts(box, 'p4').length === 1, 10_000)
  first.kill()
  await first.exited
  await scheduler(box)
  await Bun.sleep(1200)
  put(box, { id: 'bbbb02', text: 'two', from: S3 })
  await until(() => prompts(box, 'p3').length === 1, 10_000)
  await Bun.sleep(600)
  expect([2, 3, 4].map(n => prompts(box, `p${n}`).length)).toEqual([1, 1, 1])
})

test('at work: never called stuck; a stretch ends there, and the next dialog is a new one', async () => {
  const box = await sandbox()
  herdrWith(box, 'working')
  put(box, { id: 'cccc01', text: 'one', from: S2 })
  await scheduler(box)
  await until(() => read(box, 'cccc01')?.why === 'busy')
  await Bun.sleep(1200)
  expect(read(box, 'cccc01')?.stuckSince).toBeUndefined()
  expect([2, 4].map(n => prompts(box, `p${n}`).length)).toEqual([0, 0])
  herdrWith(box, 'blocked')
  await until(() => prompts(box, 'p2').length === 1 && prompts(box, 'p4').length === 1, 10_000)
  herdrWith(box, 'working')
  await until(() => read(box, 'cccc01')?.why === 'busy' && read(box, 'cccc01')?.stuck === undefined)
  herdrWith(box, 'blocked')
  await until(() => prompts(box, 'p2').length === 2 && prompts(box, 'p4').length === 2, 10_000)
})

test('a sender that is stuck too hears only once it is free; the picked one is never told of itself', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked', 'blocked')
  put(box, { id: 'abab01', text: 'one', from: S2 })
  put(box, { id: 'abab02', key: 's2', name: 'Sender', text: 'two', from: S3 })
  await scheduler(box, { wake: { enabled: false, alertTo: { key: 's2', name: 'p2' } } })
  await until(() => prompts(box, 'p3').length === 1, 10_000)
  expect(prompts(box, 'p3')[0]).toContain('p2 does not take what is due for it: 1 entry waits')
  await Bun.sleep(1000)
  expect(all(box)).toHaveLength(2)
  herdrWith(box, 'blocked')
  await until(() => prompts(box, 'p2').length === 2, 10_000)
  expect(prompts(box, 'p2').join('\n')).toContain('p1 does not take what is due for it: 1 entry waits')
  expect(prompts(box, 'p2').join('\n')).not.toContain('p2 does not take')
})

test('no session picked: only the senders hear; with no one to tell the entry still says it for the card', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  put(box, { id: 'dddd01', text: 'the owner wrote', by: 'user' })
  put(box, { id: 'dddd02', text: 'to myself', from: { key: 's1', name: 'Target' } })
  await scheduler(box, { wake: false })
  await until(() => read(box, 'dddd01')?.stuck === true && read(box, 'dddd02')?.stuck === true, 10_000)
  await Bun.sleep(600)
  expect([1, 2, 3, 4].flatMap(n => prompts(box, `p${n}`))).toEqual([])
  expect(all(box)).toHaveLength(2)
})

test('the quiet window: nobody is told in it, and its hours are not counted', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  const hours = Date.now() - 5 * 3_600_000
  put(box, { id: 'eeee01', text: 'one', from: S2, why: 'dialog', stuckSince: hours, stuckFor: 0, tried: hours })
  const proc = await scheduler(
    box,
    { quietWindow: { start: '00:00', end: '23:59', timeZone: 'UTC' } },
    { BOARD_STUCK_MS: '7000' },
  )
  await Bun.sleep(1000)
  expect(read(box, 'eeee01')?.tried).toBe(hours)
  proc.send({ cfg: { quietWindow: false } })
  await until(() => Number(read(box, 'eeee01')?.stuckFor) > 0)
  // The five hours count as one gap between two tries (5.4 s here), not as five hours.
  expect(Number(read(box, 'eeee01')?.stuckFor)).toBeLessThan(7000)
  expect(prompts(box, 'p2')).toEqual([])
  await until(() => prompts(box, 'p2').length === 1, 10_000)
})

test('a repeating entry given up as missed and due again soon keeps who was told', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  put(box, { id: 'ffff01', text: 'check', cron: '* * * * *', from: S2 })
  await scheduler(box, { scheduleWaitMin: 0.05 })
  await until(() => read(box, 'ffff01')?.missed === 1, 15_000)
  expect(read(box, 'ffff01')).toMatchObject({ stuck: true, stuckTold: ['s2', 's4'] })
  expect(prompts(box, 'p2')).toHaveLength(1)
})

test('a line not delivered yet goes with its stretch: the session took it, or the last entry was cancelled', async () => {
  const box = await sandbox()
  // The sender is at work, so its line waits.
  herdrWith(box, 'blocked', 'working')
  put(box, { id: 'acac01', text: 'one', from: S2 })
  await scheduler(box, { wake: false })
  const lines = () => all(box).filter(e => e.key === 's2')
  await until(() => lines().length === 1, 10_000)
  expect(lines()[0]).toMatchObject({ alert: true, about: 's1' })
  herdrWith(box, 'idle', 'working')
  await until(() => prompts(box, 'p1').length === 1 && lines().length === 0, 10_000)
  // Again, and now the entry is cancelled while the session stays as it is.
  herdrWith(box, 'blocked', 'working')
  put(box, { id: 'acac02', text: 'two', from: S2 })
  await until(() => lines().length === 1, 10_000)
  rmSync(join(scheduleDir(box), 'acac02.json'))
  await until(() => lines().length === 0, 10_000)
  herdrWith(box, 'blocked')
  await Bun.sleep(800)
  expect(prompts(box, 'p2')).toEqual([])
})

test('a sender that did /clear is found by its name; the board’s own senders are nobody', async () => {
  const box = await sandbox()
  herdrWith(box, 'blocked')
  put(box, { id: 'adad01', text: 'one', from: { key: 'before-clear', name: 'p2' } })
  put(box, { id: 'adad02', text: 'two', from: { key: 'watch', name: 'p3' } })
  await scheduler(box, { wake: false })
  await until(() => prompts(box, 'p2').length === 1, 10_000)
  await Bun.sleep(600)
  expect(prompts(box, 'p3')).toEqual([])
  expect(read(box, 'adad01')?.stuckTold).toEqual(['s2'])
})

test('a call report behind unsent text in a session at work waits for its turn: not stuck', async () => {
  const box = await sandbox()
  const [top, rule] = SCREEN.split('\n') as [string, string]
  const at = { ...pane(box, 1, 'working'), agent_session: { value: SID } }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [at, pane(box, 2, 'idle')], tabs: [], workspaces: [] } } },
    'agent get p1': { result: { agent: at } },
    'agent get p2': agent(2, 'idle'),
    'agent read p1': { text: [top, rule, '❯ half a thought', rule, '  ? for shortcuts'].join('\n') },
    'agent read p2': EMPTY,
    'agent prompt': { result: {} },
  })
  const receipt = reportIdentity(SID, 'report-1', reportHash('the report'))
  mkdirSync(stateDir(box), { recursive: true })
  writeFileSync(
    join(stateDir(box), 'call-receipts.json'),
    JSON.stringify({ version: 1, records: { [receipt.key]: { ...receipt, entryId: 'aeae01', state: 'queued' } } }),
  )
  put(box, { id: 'aeae01', key: SID, kind: 'call', text: 'the report', receipt, from: S2, idle: false })
  await scheduler(box)
  await until(() => read(box, 'aeae01')?.why === 'draft', 10_000)
  await Bun.sleep(1200)
  expect(read(box, 'aeae01')).toMatchObject({ why: 'draft' })
  expect(read(box, 'aeae01')?.stuckSince).toBeUndefined()
  expect(all(box)).toHaveLength(1)
})

/** The session asleep in p1, s2 (`second`) beside it; `answer`: what wake says when asked to wake it. */
async function sleeper(box: Sandbox, answer: Record<string, unknown> | (() => unknown), second = 'idle') {
  const { work, list } = twoProfiles(box)
  const cwd = projectDir(box)
  transcript(work, cwd)
  asleepInFile(box, { cwd, profileDir: work, profile: 'work' })
  const shell = { pane_id: 'p1', workspace_id: 'w1', tab_id: 't1', cwd }
  herdrAsleep(box, cwd, {
    extra: {
      'api snapshot': {
        result: {
          snapshot: {
            workspaces: [{ workspace_id: 'w1', label: 'w' }],
            tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
            panes: [shell, pane(box, 2, second)],
          },
        },
      },
      'agent get p2': agent(2, second),
    },
  })
  const wake = await fakeWake({
    sleeping: [{ session: SID, pane: 'p1', name: 'Report', slept_at: new Date().toISOString() }],
    wake: () => (typeof answer === 'function' ? answer() : answer),
  })
  wakeRuns(box)
  const tried = (): number => wake.requests().filter(q => q.method === 'POST' && q.path === '/wake').length
  return { cfg: { wake: { enabled: true, port: wake.port }, profiles: list }, tried }
}

test('a wake that fails is told at once, in its own words; the tries after it say nothing more', async () => {
  const box = await sandbox()
  const { cfg, tried } = await sleeper(box, { ok: false, error: 'it waits for an answer in its terminal' })
  put(box, { id: 'a1a101', key: SID, name: 'Report', text: 'one', from: S2 })
  put(box, { id: 'a1a102', key: SID, name: 'Report', text: 'two', from: S2, next: Date.now() - 300_000 })
  // The wait is the real one, 30 minutes.
  await scheduler(box, cfg, { ...boardOnPath(box), BOARD_STUCK_MS: '1800000' })
  await until(() => prompts(box, 'p2').length === 1, 10_000)
  expect(prompts(box, 'p2')[0]).toMatch(
    /Report does not take what is due for it: 2 entries wait since .+\. Could not wake Report: it waits for an answer in its terminal$/,
  )
  const before = tried()
  await until(() => tried() >= before + 3, 10_000)
  expect(prompts(box, 'p2')).toHaveLength(1)
})

test('a wake that ends at a dialog is told at once', async () => {
  const box = await sandbox()
  const { cfg } = await sleeper(box, () => {
    const up = { ...pane(box, 1, 'blocked'), agent_session: { value: SID } }
    box.state({
      'api snapshot': { result: { snapshot: { panes: [up, pane(box, 2, 'idle')], tabs: [], workspaces: [] } } },
      'agent get p1': {
        result: { agent: { agent: 'claude', agent_status: 'blocked', agent_session: { value: SID } } },
      },
      'agent get p2': agent(2, 'idle'),
      'agent read': EMPTY,
      'agent prompt': { result: {} },
    })
    return { ok: true }
  })
  put(box, { id: 'a2a201', key: SID, name: 'Report', text: 'one', from: S2 })
  await scheduler(box, cfg, { ...boardOnPath(box), BOARD_STUCK_MS: '1800000' })
  await until(() => prompts(box, 'p2').length === 1, 10_000)
  expect(prompts(box, 'p2')[0]).toEndWith('. A dialog is open in its terminal')
})

test('a picked session that cannot be woken gets one wake for a line, which then waits', async () => {
  const box = await sandbox()
  const { cfg, tried } = await sleeper(box, { ok: false, error: 'its folder is gone' }, 'blocked')
  put(box, { id: 'b2b201', key: 's2', name: 'Sender', text: 'one' })
  await scheduler(box, { ...cfg, wake: { ...cfg.wake, alertTo: { key: SID, name: 'Report' } } }, boardOnPath(box))
  await until(() => tried() === 1, 10_000)
  await Bun.sleep(1500)
  expect(tried()).toBe(1)
  expect(all(box).find(e => e.key === SID)).toMatchObject({ about: 's2', noWake: true, why: 'asleep' })
})

test('a wake that had no turn to start is no failure of the session: told after the wait, not at once', async () => {
  const box = await sandbox()
  const { cfg, tried } = await sleeper(box, { ok: false, busy: true, error: 'gave up after 40 s: memory is short' })
  put(box, { id: 'b1b101', key: SID, name: 'Report', text: 'one', from: S2 })
  await scheduler(box, cfg, { ...boardOnPath(box), BOARD_STUCK_MS: '1800000' })
  await until(() => tried() >= 4, 10_000)
  expect(read(box, 'b1b101')).toMatchObject({ stuckWhy: 'wake' })
  expect(prompts(box, 'p2')).toEqual([])
})

test('asleep on purpose, with entries that do not wake it: nobody is told', async () => {
  const box = await sandbox()
  const { cfg, tried } = await sleeper(box, { ok: true })
  put(box, { id: 'c1c101', key: SID, name: 'Report', text: 'one', from: S2, noWake: true })
  await scheduler(box, cfg, boardOnPath(box))
  await until(() => read(box, 'c1c101')?.why === 'asleep')
  await Bun.sleep(1200)
  expect(read(box, 'c1c101')?.stuckSince).toBeUndefined()
  expect(prompts(box, 'p2')).toEqual([])
  expect(tried()).toBe(0)
})

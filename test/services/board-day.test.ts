// A MokuPilot day session on the board (#331), against a fake MokuPilot: a temp HOME with the day's
// folder (~/.meeting-copilot/day/<today>/state.json) and the session in Claude's registry, which
// MokuPilot runs as `claude -p` with every hook off, in the herdr pane MokuPilot runs in (herdr
// names no session there). The day has one card under its Claude name with no pane, and what is
// sent to it goes to the day's inbox, in `meet day --report`'s format. Without a running day, or
// with `"mokupilot": false`, that pane's card is as it was.
import { expect, setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const DAY = '3dbb2396-0000-4000-8000-000000000331'
const OTHER = '7a2b4c6d-0000-4000-8000-000000000002'
const PANE = 'w1:p9N'

const home = (box: Sandbox): string => box.env.HOME as string
const configDir = (box: Sandbox): string => join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
const stateDir = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
const dayFolder = (box: Sandbox, date = dayName(new Date())): string => join(home(box), '.meeting-copilot', 'day', date)
const put = (file: string, value: unknown): void => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
}

/** herdr's view: MokuPilot's pane, where herdr sees Claude but names no session, and a session of its own. */
function herdrState(box: Sandbox): void {
  const snapshot = {
    workspaces: [{ workspace_id: 'w1', label: 'Моя работа 100%' }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
    panes: [
      {
        pane_id: PANE,
        tab_id: 't1',
        workspace_id: 'w1',
        agent: 'claude',
        agent_status: 'idle',
        cwd: join(box.dir, 'MokuPilot'),
        terminal_title_stripped: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      },
      {
        pane_id: 'w1:p1',
        tab_id: 't1',
        workspace_id: 'w1',
        agent: 'claude',
        agent_session: { value: OTHER },
        agent_status: 'idle',
        cwd: box.dir,
        terminal_title_stripped: 'Invoices',
      },
    ],
  }
  box.state({ 'api snapshot': { result: { snapshot } } })
}

/** The same with nothing but a shell in MokuPilot's pane: it is closed. */
function herdrPlain(box: Sandbox): void {
  herdrState(box)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  delete state['api snapshot'].result.snapshot.panes[0].agent
  box.state(state)
}

/** The day session in a profile's registry (the default one's), as Claude writes it; this test's pid: alive. */
function registry(box: Sandbox, status = 'idle', profile = '.claude', cwd = 'C:\\Work'): void {
  put(join(home(box), profile, 'settings.json'), {})
  put(join(home(box), profile, 'sessions', `${process.pid}.json`), {
    pid: process.pid,
    sessionId: DAY,
    cwd,
    startedAt: Date.now() - 600_000,
    kind: 'interactive',
    entrypoint: 'sdk-cli',
    name: 'work-a7',
    status,
    statusUpdatedAt: Date.now() - 5_000,
  })
}

/** The day's state.json as MokuPilot writes it, with the keys of the contract (#331). */
function dayState(box: Sandbox, over: Record<string, unknown> = {}, date?: string): void {
  put(join(dayFolder(box, date), 'state.json'), {
    provider: 'claude',
    model: 'opus',
    cwd: 'C:\\Work',
    claude_config_dir: null,
    name: 'Ева',
    mode: 'agent',
    fork_session: DAY,
    ended_at: null,
    herdr_pane: PANE,
    ...over,
  })
}

/** The messages in the day's inbox, oldest first, as MokuPilot's watcher reads them. */
function inbox(box: Sandbox, date?: string): { from: string; text: string; at: number }[] {
  const dir = join(dayFolder(box, date), 'inbox')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => /^\d{16}-[0-9a-f]{8}\.json$/.test(f))
    .sort()
    .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')) as { from: string; text: string; at: number })
}

async function board(
  box: Sandbox,
  cfg: Record<string, unknown> = {},
): Promise<{ url: string; items: Record<string, unknown>[] }> {
  const wake = await fakeWake({ sleeping: [] })
  const { url } = await serveBoard(box, { language: 'en', wakeUrl: wake.url, ...cfg })
  return { url, items: await itemsOf(url) }
}

async function itemsOf(url: string): Promise<Record<string, unknown>[]> {
  for (let tries = 0; ; tries++) {
    const b = (await (await fetch(`${url}/api/board`)).json()) as { stale: boolean; items: Record<string, unknown>[] }
    if (!b.stale) return b.items
    if (tries > 200) throw new Error('the board did not refresh')
    await Bun.sleep(25)
  }
}

async function cli(box: Sandbox, args: string[], env: Record<string, string> = {}): Promise<string> {
  const out = await box.run('cli', { args, env }).exited
  assert.equal(out.code, 0, out.stderr)
  return out.stdout.trim()
}

const post = (url: string, key: string, act: string, body: unknown) =>
  fetch(`${url}/api/session/${key}/${act}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify(body),
  })

test('a MokuPilot day session: one card under its Claude name in its pane’s workspace; messages go to its inbox', async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box, 'busy')
  dayState(box)
  const { url, items } = await board(box, { scheduleTickSec: 0.2 })

  // MokuPilot's pane is the day's card: by the session's id and Claude name, with no pane.
  expect(items.map(i => i.key).sort()).toEqual([DAY, OTHER].sort())
  const day = items.find(i => i.key === DAY)
  expect(day).toMatchObject({
    session: DAY,
    pane: null,
    name: 'work-a7',
    workspace: 'Моя работа 100%',
    agent: 'claude',
    status: 'working',
    sleeping: false,
    day: true,
  })
  expect(items.find(i => i.key === OTHER)).not.toHaveProperty('day')

  // A message from the sheet: into the inbox, from the user. herdr is not asked to type anything.
  const before = box.calls().length
  const res = await post(url, DAY, 'message', { session: DAY, text: 'Check the invoices, please' })
  expect([res.status, await res.json()]).toEqual([200, { ok: true }])
  expect(inbox(box)).toEqual([
    { from: 'the user, on the agent board', text: 'Check the invoices, please', at: expect.any(Number) },
  ])
  // A look at another pane's screen is a refresh's own (services/resume-dialog.ts); none at MokuPilot's (#1364).
  const look = ['pane', 'read', 'w1:p1', '--source', 'visible'].join(' ')
  expect(
    box
      .calls()
      .slice(before)
      .filter(c => c[1] !== 'snapshot' && c.join(' ') !== look),
  ).toEqual([])
  expect(box.calls().filter(c => c.includes(PANE))).toEqual([])

  // Nothing of herdr's for it: its pane is MokuPilot's console.
  for (const act of ['sleep', 'restart', 'archive', 'focus', 'fork', 'mokupilot']) {
    const r = await post(url, DAY, act, {})
    expect([act, r.status, ((await r.json()) as { error?: string }).error]).toEqual([
      act,
      409,
      'The session has no pane',
    ])
  }

  // `board remind --session <its Claude name>` finds it; the scheduler puts the reminder in the inbox.
  await cli(box, ['remind', 'in', '1m', '--session', 'work-a7', 'Report the totals'])
  const dir = join(stateDir(box), 'schedule')
  const [file] = readdirSync(dir).filter(f => /^[0-9a-f]{6}\.json$/.test(f))
  assert.ok(file, 'no entry written')
  const entry = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>
  expect(entry.key).toBe(DAY)
  writeFileSync(join(dir, file), JSON.stringify({ ...entry, next: Date.now() - 1000 }))
  for (let tries = 0; inbox(box).length < 2; tries++) {
    if (tries > 200) throw new Error('the reminder did not reach the inbox')
    await Bun.sleep(50)
  }
  expect(inbox(box)[1]).toEqual({ from: 'agent board', text: expect.any(String), at: expect.any(Number) })
  expect(inbox(box)[1]?.text).toStartWith('[board reminder')
  expect(inbox(box)[1]?.text).toEndWith('Report the totals')

  // Its own `board doing` (Claude Code's session id in its Bash tool) is on its card.
  await cli(box, ['doing', 'Разбираю почту'], { CLAUDE_CODE_SESSION_ID: DAY })
  expect((await board(box)).items.find(i => i.key === DAY)?.doing).toBe('Разбираю почту')
})

test('a day that runs past midnight (#1373): its card stays, and what is sent to it goes to the inbox it reads', async () => {
  const box = await sandbox()
  const date = '2026-11-05'
  herdrState(box)
  registry(box)
  dayState(box, {}, date)
  const started = new Date(2026, 10, 5, 12).getTime() / 1000
  put(join(home(box), '.meeting-copilot', 'app.json'), { pid: process.pid, started })
  const { url, items } = await board(box, { scheduleTickSec: 0.2 })
  expect(items.map(i => i.key).sort()).toEqual([DAY, OTHER].sort())
  expect(items.find(i => i.key === DAY)).toMatchObject({ pane: null, name: 'work-a7', day: true })

  const res = await post(url, DAY, 'message', { session: DAY, text: 'Check the invoices, please' })
  expect([res.status, await res.json()]).toEqual([200, { ok: true }])
  put(join(configDir(box), 'config.json'), { language: 'en', port: Number(new URL(url).port) })
  const sent = await cli(box, ['send', 'work-a7', 'The totals are in'], { CLAUDE_CODE_SESSION_ID: OTHER })
  expect(sent).toContain('ok · queued for work-a7')
  for (let tries = 0; inbox(box, date).length < 2; tries++) {
    if (tries > 200) throw new Error('the message did not reach the inbox')
    await Bun.sleep(50)
  }
  expect(inbox(box, date).map(m => m.text)).toEqual([
    'Check the invoices, please',
    expect.stringContaining('The totals are in'),
  ])
  expect(readdirSync(join(home(box), '.meeting-copilot', 'day'))).toEqual([date])
})

test('a day whose heartbeat stopped (#1498): its card says so, what is sent to it waits, however long, and goes in once when it is back', async () => {
  const box = await sandbox()
  const beat = (sec: number) => ({ alive_at: sec && Date.now() / 1000 - sec })
  const cwd = join(box.dir, 'day')
  herdrState(box)
  registry(box, 'busy', '.claude', cwd)
  dayState(box, { cwd, ...beat(1) })
  const { url, items } = await board(box, { scheduleTickSec: 0.2, scheduleWaitMin: 0.01, refreshSec: 1 })
  expect(items.find(i => i.key === DAY)).toMatchObject({ status: 'working', day: true })
  expect(items.find(i => i.key === DAY)).not.toHaveProperty('dayAway')
  put(join(configDir(box), 'config.json'), { language: 'en', port: Number(new URL(url).port) })
  const day = async (ok: (i: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    for (let tries = 0; ; tries++) {
      const all = await itemsOf(url)
      const i = all.find(x => x.key === DAY)
      // Never another card for it, or for MokuPilot's pane.
      expect(all.map(x => x.key).filter(k => k !== DAY && k !== OTHER)).toEqual([])
      if (i && ok(i)) return i
      if (tries > 200) throw new Error(`the day's card did not change: ${JSON.stringify(i)}`)
      await Bun.sleep(50)
    }
  }

  // The computer slept: Claude's process is there, MokuPilot has not written yet.
  dayState(box, { cwd, ...beat(600) })
  expect(await day(i => i.dayAway === true)).toMatchObject({ name: 'work-a7', pane: null, day: true, status: 'idle' })
  // MokuPilot closed or crashed, its Claude with it: the card stays, under its name.
  dayState(box, { cwd, ...beat(0) })
  put(join(home(box), '.claude', 'sessions', `${process.pid}.json`), '')
  herdrPlain(box)
  await Bun.sleep(2500) // two refreshes
  expect(await day(i => i.dayAway === true)).toMatchObject({ name: 'work-a7', cwd, day: true })

  const sent = await cli(box, ['send', 'work-a7', 'The totals are in'], { CLAUDE_CODE_SESSION_ID: OTHER })
  expect(sent).toContain('ok · queued for work-a7')
  expect(await cli(box, ['agents'], { CLAUDE_CODE_SESSION_ID: OTHER })).toMatch(/^\s*work-a7 .*· {2}away$/m)
  const direct = await post(url, DAY, 'message', { session: DAY, text: 'Are you there?' })
  expect([direct.status, ((await direct.json()) as { error?: string }).error]).toEqual([
    409,
    'work-a7: MokuPilot is not running now, nothing was sent',
  ])
  // Longer than scheduleWaitMin (0.01 min = 600 ms): held, not given up.
  await Bun.sleep(1500)
  const dir = join(stateDir(box), 'schedule')
  const waiting = readdirSync(dir).filter(f => /^[0-9a-f]{6}\.json$/.test(f))
  expect(waiting).toHaveLength(1)
  expect(inbox(box)).toEqual([])

  // The same day goes on after the start.
  registry(box, 'idle', '.claude', cwd)
  herdrState(box)
  dayState(box, { cwd, ...beat(1) })
  await day(i => !i.dayAway)
  for (let tries = 0; !inbox(box).length; tries++) {
    if (tries > 200) throw new Error('the message did not reach the inbox')
    await Bun.sleep(50)
  }
  await Bun.sleep(600)
  expect(inbox(box).map(m => m.text)).toEqual([expect.stringContaining('The totals are in')])
  expect(readdirSync(dir).filter(f => /^[0-9a-f]{6}\.json$/.test(f))).toEqual([])
})

/** Entries in the schedule folder, by id. */
function putEntries(box: Sandbox, entries: Record<string, unknown>[]): void {
  for (const e of entries)
    put(join(stateDir(box), 'schedule', `${e.id}.json`), {
      key: DAY,
      name: 'work-a7',
      created: e.next,
      at: e.next,
      ...e,
    })
}
function schedule(box: Sandbox): Record<string, unknown>[] {
  const dir = join(stateDir(box), 'schedule')
  const files = existsSync(dir) ? readdirSync(dir).filter(f => /^[0-9a-f]{6}\.json$/.test(f)) : []
  return files.flatMap(f => {
    try {
      return [JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>]
    } catch {
      return [] // sent a moment ago
    }
  })
}
async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
  for (let tries = 0; !(await ok()); tries++) {
    if (tries > 300) throw new Error(`not in time: ${what}`)
    await Bun.sleep(50)
  }
}
const NEXT = '3dbb2396-0000-4000-8000-000000000332'
const nowSec = (): number => Date.now() / 1000
/** The day's process ended, and with it the session in Claude's registry and in MokuPilot's pane. */
function closed(box: Sandbox): void {
  put(join(home(box), '.claude', 'sessions', `${process.pid}.json`), '')
  herdrPlain(box)
}
/** MokuPilot started again and the day went on in a new conversation. */
function rotated(box: Sandbox, cwd: string): void {
  const file = join(home(box), '.claude', 'sessions', `${process.pid}.json`)
  registry(box, 'idle', '.claude', cwd)
  put(file, { ...JSON.parse(readFileSync(file, 'utf8')), sessionId: NEXT, name: 'work-b8' })
  dayState(box, { cwd, fork_session: NEXT, rotated_from: [DAY], alive_at: nowSec() })
}
/** The places of `texts` in the day's inbox, each there once. */
function placesOf(box: Sandbox, texts: string[]): number[] {
  const all = inbox(box)
    .map(m => m.text)
    .join('\n')
  expect(texts.map(text => [text, all.split(text).length - 1])).toEqual(texts.map(text => [text, 1]))
  return texts.map(text => all.indexOf(text))
}

test('a day that goes on in a new conversation after it was away (#1498): what waited goes there, over 30 of them, oldest first, each once', async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  herdrPlain(box)
  put(join(home(box), '.claude', 'settings.json'), {})
  dayState(box, { cwd, name: 'work-a7', alive_at: 0 })
  // A wait of one try is over the limit here (0.01 min = 600 ms).
  const { url } = await board(box, { scheduleTickSec: 2, scheduleWaitMin: 0.01, refreshSec: 1 })
  put(join(configDir(box), 'config.json'), { language: 'en', port: Number(new URL(url).port) })

  const from = { key: OTHER, name: 'Invoices' }
  const minute = Math.floor(Date.now() / 60_000) * 60_000 - 60_000
  const reports = Array.from({ length: 31 }, (_, i) => `report ${String(i + 1).padStart(2, '0')};`)
  putEntries(box, [
    ...reports.map((text, i) => ({ id: `a000${String(i).padStart(2, '0')}`, text, next: minute + i, from })),
    { id: 'b00001', text: 'from the phone;', kind: 'telegram', next: minute + 100 },
    {
      id: 'b00002',
      text: 'atlas-1 done;',
      by: 'threads',
      from: { key: 'threads', name: 'threads' },
      next: minute + 200,
    },
    { id: 'b00003', text: 'the evening list;', next: Date.now() + 3_600_000 },
  ])
  const due = () => schedule(box).filter(e => e.id !== 'b00003')
  await until('all held', () => due().length === 33 && due().every(e => e.why === 'day-away'))
  // One more than a session's 30 entries: taken too.
  expect(await cli(box, ['send', 'work-a7', 'one more report;'], { CLAUDE_CODE_SESSION_ID: OTHER })).toContain(
    'ok · queued',
  )
  await until('that one held', () => due().length === 34 && due().every(e => e.why === 'day-away'))
  expect(inbox(box)).toEqual([])

  rotated(box, cwd)
  await until('the new conversation', async () => (await itemsOf(url)).some(i => i.key === NEXT && i.day === true))
  putEntries(box, [{ id: 'c00001', key: NEXT, name: 'work-b8', text: 'after the start;', next: Date.now() }])
  await until('the inbox', () => due().length === 0)
  const places = placesOf(box, [...reports, 'from the phone;', 'atlas-1 done;', 'one more report;', 'after the start;'])
  expect(places).toEqual([...places].sort((a, b) => a - b))
  // Not due yet: it is the new conversation's now.
  expect(schedule(box)).toEqual([expect.objectContaining({ id: 'b00003', key: NEXT, name: 'work-b8' })])
})

test("a call's report, start and end with an id (#1537): they go on with the day, each once, and their receipts say where", async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  herdrState(box)
  registry(box, 'busy', '.claude', cwd)
  dayState(box, { cwd, alive_at: nowSec() })
  const { url } = await board(box, { scheduleTickSec: 1, refreshSec: 1 })
  put(join(configDir(box), 'config.json'), { language: 'en', port: Number(new URL(url).port) })
  const file = join(box.dir, 'report.md')
  writeFileSync(file, 'the results;')
  const start = ['--title', 'Weekly 100%', '--start', new Date().toISOString(), '--call-id', 'call-1']
  const call = async (args: string[], session = DAY): Promise<Record<string, unknown>> =>
    JSON.parse(await cli(box, [args[0] as string, '--session', session, ...args.slice(1)]))
  const held = (why: string, n: number) => () => {
    const all = schedule(box)
    return all.length === n && all.every(e => e.why === why)
  }

  // One waits for the busy day when MokuPilot is closed, the others are sent after that.
  expect(await call(['call-start', ...start])).toMatchObject({ session: DAY, state: 'queued' })
  await until('busy', held('busy', 1))
  closed(box)
  dayState(box, { cwd, alive_at: 0 })
  await until('away', held('day-away', 1))
  const sent = await call(['call-report', '--report-id', 'rep-1', '--file', file])
  expect(sent).toEqual({ reportId: 'rep-1', session: DAY, entryId: sent.entryId, state: 'queued', reused: false })
  await call(['call-end', '--call-id', 'call-1'])
  await until('all held', held('day-away', 3))
  expect(inbox(box)).toEqual([])

  rotated(box, cwd)
  await until('the inbox', () => schedule(box).length === 0)
  const texts = ['[mokupilot call start]', 'the results;', '[mokupilot call end]']
  const places = placesOf(box, texts)
  expect(places).toEqual([...places].sort((a, b) => a - b))

  // Whoever sent it asks, or sends it again, by the conversation it knows: the earlier one or the one of now.
  const done = { session: DAY, state: 'sent', followedTo: NEXT }
  for (const session of [DAY, NEXT]) {
    expect(await call(['call-report', '--report-id', 'rep-1', '--status'], session)).toEqual({
      ...sent,
      ...done,
    })
    expect(await call(['call-start', '--call-id', 'call-1', '--status'], session)).toMatchObject(done)
    expect(await call(['call-end', '--call-id', 'call-1', '--status'], session)).toMatchObject(done)
    for (const again of [
      ['call-report', '--report-id', 'rep-1', '--file', file],
      ['call-start', ...start],
      ['call-end', '--call-id', 'call-1'],
    ])
      expect(await call(again, session)).toMatchObject({ ...done, reused: true })
  }
  expect(schedule(box)).toEqual([])

  // One the running day takes itself: its receipt is as before.
  const own = await call(['call-report', '--report-id', 'rep-2', '--file', file], NEXT)
  await until('its own', () => schedule(box).length === 0)
  expect(await call(['call-report', '--report-id', 'rep-2', '--status'], NEXT)).toEqual({ ...own, state: 'sent' })
  expect(inbox(box)).toHaveLength(4)
})

test("a call's report sent again by the next conversation's id before it went on there (#1537): it arrives once, other content under the id too", async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  put(join(home(box), '.claude', 'settings.json'), {})
  put(join(configDir(box), 'config.json'), { language: 'en', port: 9, wakeUrl: null })
  herdrPlain(box)
  dayState(box, { cwd, name: 'work-a7', alive_at: 0 })
  const at = new Date().toISOString()
  // No board runs, so nothing goes on to the next conversation between the two.
  const call = async (session: string, args: string[]): Promise<Record<string, unknown>> =>
    JSON.parse(await cli(box, [args[0] as string, '--session', session, ...args.slice(1)]))
  const send = async (session: string, other: string, more: string[]): Promise<Record<string, unknown>[]> => {
    const report = async (id: string, text: string): Promise<Record<string, unknown>> => {
      writeFileSync(join(box.dir, 'report.md'), text)
      return await call(session, ['call-report', '--report-id', id, '--file', join(box.dir, 'report.md')])
    }
    return [
      await report('rep-1', 'the results;'),
      await call(session, ['call-start', '--call-id', 'call-1', '--title', 'Weekly', '--start', at, ...more]),
      await call(session, ['call-end', '--call-id', 'call-1']),
      await report('rep-2', other),
    ]
  }
  await send(DAY, 'first text;', [])
  rotated(box, cwd)
  const again = await send(NEXT, 'second text;', ['--fork', OTHER])
  expect(again.map(r => r.state)).toEqual(['queued', 'queued', 'queued', 'queued'])
  expect(schedule(box)).toHaveLength(8)

  await board(box, { scheduleTickSec: 1, refreshSec: 1 })
  await until('the inbox', () => schedule(box).length === 0)
  placesOf(box, [
    'the results;',
    '[mokupilot call start]',
    OTHER,
    '[mokupilot call end]',
    'Call "Weekly" ended',
    'first text;',
    'second text;',
  ])
  expect(inbox(box)).toHaveLength(5)

  // Both ids tell of the one that arrived; nothing is sent by asking or by sending it once more.
  for (const [i, asked] of [
    ['call-report', '--report-id', 'rep-1'],
    ['call-start', '--call-id', 'call-1'],
    ['call-end', '--call-id', 'call-1'],
  ].entries()) {
    const { updated: _u, ...sent } = { ...again[i], state: 'sent' } as Record<string, unknown>
    expect(await call(NEXT, [...asked, '--status'])).toEqual(sent)
    expect(await call(DAY, [...asked, '--status'])).toEqual({ ...sent, session: DAY, followedTo: NEXT })
  }
  for (const session of [DAY, NEXT])
    expect((await send(session, session === DAY ? 'first text;' : 'second text;', [])).map(r => r.reused)).toEqual([
      true,
      true,
      true,
      true,
    ])
  expect(schedule(box)).toEqual([])
})

test("a call's end in a later conversation than its start (#1537): the same end by either id, with the call's title", async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  herdrState(box)
  registry(box, 'idle', '.claude', cwd)
  dayState(box, { cwd, alive_at: nowSec() })
  put(join(configDir(box), 'config.json'), { language: 'en', port: 9, wakeUrl: null })
  const cfg = { language: 'en', wakeUrl: (await fakeWake({ sleeping: [] })).url, scheduleTickSec: 1, refreshSec: 1 }
  const call = async (session: string, args: string[]): Promise<Record<string, unknown>> =>
    JSON.parse(await cli(box, [args[0] as string, '--session', session, ...args.slice(1)]))
  const first = await serveBoard(box, cfg)
  for (const [id, title] of [
    ['call-1', 'One'],
    ['call-2', 'Two'],
  ] as const)
    await call(DAY, ['call-start', '--call-id', id, '--title', title, '--start', new Date().toISOString()])
  await until('the starts', () => inbox(box).length === 2 && schedule(box).length === 0)
  first.proc.kill()
  await first.proc.exited

  closed(box)
  dayState(box, { cwd, alive_at: 0 })
  for (const id of ['call-1', 'call-2']) await call(DAY, ['call-end', '--call-id', id])
  rotated(box, cwd)
  // One again before it went on, one after.
  await call(NEXT, ['call-end', '--call-id', 'call-1'])
  await serveBoard(box, cfg)
  await until('the ends', () => schedule(box).length === 0)
  placesOf(box, ['Call "One" ended', 'Call "Two" ended'])
  for (const id of ['call-1', 'call-2'])
    for (const session of [DAY, NEXT])
      expect(await call(session, ['call-end', '--call-id', id])).toMatchObject({ state: 'sent', reused: true })
  expect(inbox(box)).toHaveLength(4)
})

test('threads and a new conversation after the day was away (#1498): a pending line goes there once, one sent to the day alone too', async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  herdrState(box)
  registry(box, 'idle', '.claude', cwd)
  dayState(box, { cwd, alive_at: nowSec() })
  const cfg = { language: 'en', threads: true, scheduleTickSec: 0.2, scheduleWaitMin: 0.01, refreshSec: 1 }
  const { url } = await board(box, cfg)
  put(join(configDir(box), 'config.json'), { ...cfg, port: Number(new URL(url).port) })
  await cli(box, ['thread', 'new', '--session', 'work-a7', '--lane', 'atlas', 'Collect the invoices'])
  closed(box)
  dayState(box, { cwd, alive_at: 0 })
  await until('the day away', async () => (await itemsOf(url)).some(i => i.key === DAY && i.dayAway === true))
  const other = { CLAUDE_CODE_SESSION_ID: OTHER }
  await cli(box, ['thread', 'done', 'atlas-1', '12 invoices collected'], other)
  await until('the line held', () => schedule(box).some(e => e.why === 'day-away'))
  rotated(box, cwd)
  await until('the inbox', () => inbox(box).length > 0 && schedule(box).length === 0)
  await Bun.sleep(2500) // two refreshes more: nothing is told again
  placesOf(box, ['12 invoices collected'])
})

test('a day away over a restart of the board (#1498): it keeps its name, and what waited goes before what comes once it is back', async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'day')
  herdrState(box)
  registry(box, 'idle', '.claude', cwd)
  dayState(box, { cwd, alive_at: nowSec() })
  const cfg = { language: 'en', wakeUrl: (await fakeWake({ sleeping: [] })).url, scheduleTickSec: 3, refreshSec: 1 }
  const first = await serveBoard(box, cfg)
  expect((await itemsOf(first.url)).find(i => i.key === DAY)).toMatchObject({ name: 'work-a7' })
  first.proc.kill()
  await first.proc.exited

  closed(box)
  dayState(box, { cwd, alive_at: 0 })
  const { url } = await serveBoard(box, cfg)
  expect((await itemsOf(url)).find(i => i.key === DAY)).toMatchObject({ name: 'work-a7', dayAway: true })
  put(join(configDir(box), 'config.json'), { ...cfg, port: Number(new URL(url).port) })
  expect(await cli(box, ['send', 'work-a7', 'sent first;'], { CLAUDE_CODE_SESSION_ID: OTHER })).toContain(
    'queued for work-a7',
  )
  await until('held', () => schedule(box).every(e => typeof e.why === 'string'))

  registry(box, 'idle', '.claude', cwd)
  herdrState(box)
  dayState(box, { cwd, alive_at: nowSec() })
  putEntries(box, [{ id: 'c00001', text: 'sent second;', next: Date.now() }])
  await until('the inbox', () => schedule(box).length === 0)
  const [one = 0, two = 0] = placesOf(box, ['sent first;', 'sent second;'])
  expect(one).toBeLessThan(two)
})

test("a terminal day whose MokuPilot is away (#1498): the owner's session is in its own pane meanwhile", async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box)
  dayState(box, { mode: 'terminal', fork_session: OTHER, herdr_pane: undefined, alive_at: 0 })
  const { items } = await board(box)
  expect(items.find(i => i.key === OTHER)).toMatchObject({ pane: 'w1:p1' })
  expect(items.some(i => i.day)).toBe(false)
})

test('a day in another profile than the default one: its card says that profile, as its hooks would', async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box, 'idle', '.claude-work 100%')
  put(join(home(box), '.claude', 'settings.json'), {})
  dayState(box, { claude_config_dir: join(home(box), '.claude-work 100%') })
  const { items } = await board(box)
  expect(items.find(i => i.key === DAY)).toMatchObject({ name: 'work-a7', profile: 'work-100', day: true })
})

test('a day with no herdr_pane: its own card, and MokuPilot’s pane keeps its card', async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box)
  dayState(box, { herdr_pane: undefined })
  const { items } = await board(box)
  expect(items.map(i => i.key).sort()).toEqual([DAY, OTHER, `pane-${PANE}`].sort())
  expect(items.find(i => i.key === DAY)).toMatchObject({ pane: null, name: 'work-a7', status: 'idle', day: true })
  expect(items.find(i => i.key === `pane-${PANE}`)).toMatchObject({
    pane: PANE,
    name: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  })
})

test('no day card: an ended day, one whose session is not running, a day of pi, or "mokupilot": false', async () => {
  const cases: [string, (box: Sandbox) => void, Record<string, unknown>][] = [
    [
      'ended',
      box => {
        registry(box)
        dayState(box, { ended_at: 1793870263.9 })
      },
      {},
    ],
    ['not running', box => dayState(box), {}],
    [
      'of an earlier date, its app started since',
      box => {
        registry(box)
        dayState(box, {}, '2026-11-05')
        put(join(home(box), '.meeting-copilot', 'app.json'), { pid: process.pid, started: Date.now() / 1000 })
      },
      {},
    ],
    [
      'pi',
      box => {
        registry(box)
        dayState(box, { provider: 'pi' })
      },
      {},
    ],
    [
      'off',
      box => {
        registry(box)
        dayState(box)
      },
      { mokupilot: false },
    ],
  ]
  for (const [what, setUp, cfg] of cases) {
    const box = await sandbox()
    herdrState(box)
    setUp(box)
    const { items } = await board(box, cfg)
    // The pane's card as it was before #331: keyed by its pane, named by its terminal title.
    expect([what, items.map(i => i.key).sort()]).toEqual([what, [OTHER, `pane-${PANE}`].sort()])
    expect(items.some(i => i.day)).toBe(false)
  }
})

test('`board list` without MokuPilot on the computer prints what it printed before', async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box)
  const wake = await fakeWake({ sleeping: [] })
  put(join(configDir(box), 'config.json'), { language: 'en', wakeUrl: wake.url })
  const out = await cli(box, ['list'])
  expect(out).toContain('pwsh.exe')
  expect(out).not.toContain('work-a7')
})

test('threads (#379): a day session writes with --session as itself, and its event goes to its inbox', async () => {
  const box = await sandbox()
  herdrState(box)
  registry(box)
  dayState(box)
  const wake = await fakeWake({ sleeping: [] })
  // The command reads config.json itself: threads on, and the fake wake, never the live one.
  put(join(configDir(box), 'config.json'), { language: 'en', port: 9, wakeUrl: wake.url, threads: true })
  await serveBoard(box, { language: 'en', wakeUrl: wake.url, threads: true, scheduleTickSec: 0.2 })
  // MokuPilot passes the day session by its Claude name, as its MCP tools will (5.4).
  expect(await cli(box, ['thread', 'new', '--session', 'work-a7', '--lane', 'atlas', 'Collect the invoices'])).toBe(
    'ok · atlas-1 · next',
  )
  expect(
    await cli(box, ['thread', 'done', 'atlas-1', '12 invoices collected'], { CLAUDE_CODE_SESSION_ID: OTHER }),
  ).toBe('ok · atlas-1 · done')
  for (let tries = 0; inbox(box).length < 1; tries++) {
    if (tries > 200) throw new Error('the event did not reach the inbox')
    await Bun.sleep(50)
  }
  expect(inbox(box)).toEqual([
    {
      from: 'agent board',
      text: '[board reminder from threads] atlas-1 done: 12 invoices collected. More: board thread changes',
      at: expect.any(Number),
    },
  ])
  // Nothing typed into a pane: the day has none.
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([])
})

test('threads (#393): a day session with no pane writes by its id, in the lane of its own folder; its event goes to its inbox', async () => {
  const box = await sandbox()
  herdrState(box)
  const work = join(box.dir, 'atlas')
  registry(box, 'idle', '.claude', work)
  dayState(box, { herdr_pane: undefined, cwd: work })
  const wake = await fakeWake({ sleeping: [] })
  const categories = [
    { id: 'atlas', title: 'Atlas', color: 'gray', paths: [work] },
    { id: 'inbox', title: 'Inbox', color: 'gray', paths: [box.dir] },
  ]
  put(join(configDir(box), 'config.json'), { language: 'en', port: 9, wakeUrl: wake.url, threads: true, categories })
  await serveBoard(box, { language: 'en', wakeUrl: wake.url, threads: true, categories, scheduleTickSec: 0.2 })
  // MokuPilot knows the day by its Claude session id; the command runs in MokuPilot's own folder.
  expect(await cli(box, ['thread', 'new', '--session', DAY, 'Collect the invoices'])).toBe('ok · atlas-1 · next')
  const made = JSON.parse(await cli(box, ['thread', 'show', 'atlas-1', '--json']))
  expect(made.thread.createdBy).toEqual({ kind: 'session', key: DAY, name: 'work-a7' })
  // Another session by its id goes as before: its lane is the command's folder (none here), not its card's.
  const other = await box.run('cli', { args: ['thread', 'new', '--session', OTHER, 'Not the day'], env: {} }).exited
  expect([other.code, other.stderr]).toEqual([1, expect.stringContaining('no lane')])
  expect(
    await cli(box, ['thread', 'done', 'atlas-1', '12 invoices collected'], { CLAUDE_CODE_SESSION_ID: OTHER }),
  ).toBe('ok · atlas-1 · done')
  for (let tries = 0; inbox(box).length < 1; tries++) {
    if (tries > 200) throw new Error('the event did not reach the inbox')
    await Bun.sleep(50)
  }
  expect(inbox(box).map(m => m.text)).toEqual([
    '[board reminder from threads] atlas-1 done: 12 invoices collected. More: board thread changes',
  ])
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([])
})

test("threads (#393): a pi day's task board is in threads within a refresh, and a change of it follows", async () => {
  const box = await sandbox()
  herdrState(box)
  const PI = 'pi-session-0393'
  const work = join(box.dir, 'atlas')
  dayState(box, { provider: 'pi', fork_session: PI, herdr_pane: undefined, cwd: work })
  const tasks = join(home(box), '.agent-boards', 'pi', `${PI}.json`)
  const board = (items: Record<string, unknown>[]) =>
    put(tasks, { format: 'agent-board', version: 1, harness: 'pi', session_id: PI, writer: 'pi', items })
  const at = new Date().toISOString()
  const item = { owner: '', owner_id: '', created_at: at, started_at: null, done_at: null, updated_at: at }
  board([
    { ...item, id: 't1', text: 'Draft the import plan', status: 'doing', started_at: at },
    { ...item, id: 't2', text: 'Ask ben for the price list', status: 'next' },
  ])
  const wake = await fakeWake({ sleeping: [] })
  const categories = [{ id: 'atlas', title: 'Atlas', color: 'gray', paths: [work] }]
  const cfg = { language: 'en', wakeUrl: wake.url, threads: true, categories }
  put(join(configDir(box), 'config.json'), { ...cfg, port: 9 })
  const { url } = await serveBoard(box, { ...cfg, refreshSec: 1 })
  const rev = async (): Promise<number> =>
    ((await (await fetch(`${url}/api/board`)).json()) as { threads?: { rev: number } }).threads?.rev ?? 0
  const until = async (ok: () => Promise<boolean>): Promise<void> => {
    for (let tries = 0; !(await ok()); tries++) {
      if (tries > 200) throw new Error('the board did not copy the task board')
      await Bun.sleep(50)
    }
  }
  await until(async () => (await rev()) > 0)
  const list = JSON.parse(await cli(box, ['thread', 'list', '--all', '--json'])) as {
    threads: { key: string; status: string; title: string; origin: unknown }[]
  }
  expect(list.threads.map(t => [t.key, t.status, t.title]).sort()).toEqual([
    ['atlas-1', 'doing', 'Draft the import plan'],
    ['atlas-2', 'next', 'Ask ben for the price list'],
  ])
  expect(list.threads[0]?.origin).toMatchObject({ agentBoard: { harness: 'pi', session: PI }, mirrored: true })
  const before = await rev()
  board([
    { ...item, id: 't1', text: 'Draft the import plan', status: 'done', started_at: at, done_at: at },
    { ...item, id: 't2', text: 'Ask ben for the price list', status: 'next' },
  ])
  await until(async () => (await rev()) > before)
  expect(JSON.parse(await cli(box, ['thread', 'show', 'atlas-1', '--json'])).thread.status).toBe('done')
  // On the board it is pi's: the owner's edit is refused with the reason.
  const out = await box.run('cli', { args: ['thread', 'post', 'atlas-2', '--status', 'doing'], env: {} }).exited
  expect(out.code).toBe(1)
  expect(out.stderr).toContain("pi's task board")
})

test('a Codex day session without herdr: listed in board agents, sends without --session, receives replies via inbox', async () => {
  const box = await sandbox()
  const CODEX_DAY = '01a279f4-3909-7e70-bc61-aea44d76877a'
  const CHILD = '01a279f4-3909-7e70-bc61-aea44d76877b'
  const codexSessDir = join(home(box), '.codex', 'sessions', '2026', '12', '15')
  put(
    join(codexSessDir, `rollout-2026-12-15T08-00-00-${CODEX_DAY}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: CODEX_DAY, cwd: 'C:\\Work', source: 'cli' } })}\n`,
  )
  herdrState(box)
  dayState(box, {
    provider: 'codex',
    model: 'gpt-5.4',
    cwd: 'C:\\Work',
    name: 'work-c0',
    herdr_pane: '',
    fork_session: CODEX_DAY,
  })
  const { url, items } = await board(box, { scheduleTickSec: 0.2 })
  // Update config.json port so `board agents` and `board send` hit the test server.
  const port = Number(new URL(url).port)
  put(join(configDir(box), 'config.json'), { language: 'en', port, scheduleTickSec: 0.2 })

  const day = items.find(i => i.key === CODEX_DAY)
  expect(day).toMatchObject({
    session: CODEX_DAY,
    pane: null,
    name: 'work-c0',
    cwd: 'C:\\Work',
    agent: 'codex',
    status: 'idle',
    sleeping: false,
    day: true,
  })

  // `board agents` without HERDR_PANE_ID lists the Codex day as (this session) (case-insensitive).
  const agentsSelf = await cli(box, ['agents'], { CODEX_THREAD_ID: CODEX_DAY.toUpperCase(), HERDR_PANE_ID: '' })
  expect(agentsSelf).toContain(`work-c0 [${CODEX_DAY.slice(0, 8)}]`)
  expect(agentsSelf).toContain('(this session)')

  // Unconfirmed/child CODEX_THREAD_ID is not marked (this session) and cannot send without --session.
  const agentsChild = await cli(box, ['agents'], { CODEX_THREAD_ID: CHILD, HERDR_PANE_ID: '' })
  expect(agentsChild).not.toContain('(this session)')
  const childSend = await box.run('cli', {
    args: ['send', OTHER, 'hello from child'],
    env: { CODEX_THREAD_ID: CHILD, HERDR_PANE_ID: '' },
  }).exited
  expect(childSend.code).toBe(1)
  expect(childSend.stderr).toContain('cannot tell which session this is')

  // /mcp with X-Board-Workspace alone must not resolve to a pane-less Codex day.
  const mcpRes = (await (
    await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board-workspace': 'w1' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'card', arguments: { op: 'doing', text: 'wrong ws' } },
      }),
    })
  ).json()) as { result?: { isError?: boolean } }
  expect(mcpRes.result?.isError).toBe(true)
  expect(existsSync(join(box.cards, `${CODEX_DAY}.json`))).toBe(false)

  // Matching Codex day sends without --session to OTHER; signed with work-c0 [ref].
  const sent = await cli(box, ['send', OTHER, 'ping from codex day'], {
    CODEX_THREAD_ID: CODEX_DAY.toUpperCase(),
    HERDR_PANE_ID: '',
  })
  expect(sent).toContain('ok · queued for')

  // OTHER replies to work-c0 (name and key); scheduler delivers to MokuPilot inbox once without codexDeliveryConfirmed.
  const reply = await cli(box, ['send', 'work-c0', 'reply from other'], { CLAUDE_CODE_SESSION_ID: OTHER })
  expect(reply).toContain('ok · queued for work-c0')
  const schedDir = join(stateDir(box), 'schedule')
  for (const f of readdirSync(schedDir).filter(x => /^[0-9a-f]{6}\.json$/.test(x))) {
    const e = JSON.parse(readFileSync(join(schedDir, f), 'utf8')) as Record<string, unknown>
    if (e.key === CODEX_DAY) writeFileSync(join(schedDir, f), JSON.stringify({ ...e, next: Date.now() - 1000 }))
  }
  for (let tries = 0; inbox(box).length < 1; tries++) {
    if (tries > 200) throw new Error('the reply did not reach the Codex day inbox')
    await Bun.sleep(50)
  }
  expect(inbox(box)).toEqual([
    { from: 'agent board', text: expect.stringContaining('reply from other'), at: expect.any(Number) },
  ])
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([])

  // Rollout cwd fallback applies when state.json lacks cwd, and dayPane leaves herdr panes untouched.
  const box2 = await sandbox()
  const codexSessDir2 = join(home(box2), '.codex', 'sessions', '2026', '12', '15')
  put(
    join(codexSessDir2, `rollout-2026-12-15T08-00-00-${CODEX_DAY}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: CODEX_DAY, cwd: 'C:\\Work\\FromRollout', source: 'cli' } })}\n`,
  )
  const paneCodex = '01a279f4-3909-7e70-bc61-aea44d76877c'
  box2.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
          panes: [
            { pane_id: 'p-mp', tab_id: 't1', workspace_id: 'w1', agent: 'claude', agent_status: 'idle', cwd: 'C:\\MP' },
            {
              pane_id: 'p-codex',
              tab_id: 't1',
              workspace_id: 'w1',
              agent: 'codex',
              agent_session: { value: paneCodex },
              agent_status: 'idle',
              cwd: 'C:\\Pane',
            },
          ],
        },
      },
    },
  })
  dayState(box2, { provider: 'codex', cwd: '', name: 'work-c0', herdr_pane: 'p-mp', fork_session: CODEX_DAY })
  const { items: items2 } = await board(box2)
  expect(items2.find(i => i.key === CODEX_DAY)).toMatchObject({ cwd: 'C:\\Work\\FromRollout', pane: null, day: true })
  expect(items2.find(i => i.key === 'pane-p-mp')).toBeDefined()
  expect(items2.find(i => i.key === paneCodex)).toMatchObject({ pane: 'p-codex', agent: 'codex' })

  // A herdr pane running the same session id (even with different UUID case) does not get a duplicate pane-less day card.
  const box3 = await sandbox()
  box3.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
          panes: [
            {
              pane_id: 'p-same',
              tab_id: 't1',
              workspace_id: 'w1',
              agent: 'codex',
              agent_session: { value: CODEX_DAY.toUpperCase() },
              agent_status: 'idle',
              cwd: 'C:\\Pane',
            },
          ],
        },
      },
    },
  })
  dayState(box3, { provider: 'codex', cwd: 'C:\\Work', name: 'work-c0', herdr_pane: '', fork_session: CODEX_DAY })
  const { items: items3 } = await board(box3)
  expect(items3.filter(i => typeof i.session === 'string' && i.session.toLowerCase() === CODEX_DAY)).toHaveLength(1)
  expect(items3.find(i => i.pane === 'p-same')).toMatchObject({ agent: 'codex', pane: 'p-same' })
})

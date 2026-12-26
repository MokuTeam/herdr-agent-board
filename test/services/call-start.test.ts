import { setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import {
  CALL_WAIT_TTL_MS,
  callStartWaitText,
  effectiveCardCallWait,
  formatCallEndText,
  formatCallStartText,
  formatStartDisplay,
  formatStartHHMM,
  parseCallEndInput,
  parseCallStartInput,
  pruneExpiredCallWaits,
} from '../../src/core/call-start.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { boardNotice, CALL_START_NOTE, callNotice, isNotice } from '../../src/core/notices.ts'
import { promptOf } from '../../src/core/schedule-rules.ts'
import { type CallChild, startCall } from '../../src/services/mokupilot.ts'
import { noticeLine } from '../../web/src/models/notice.ts'
import { entryText } from '../../web/src/models/schedule.ts'
import { type ChildResult, type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SID = '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e'
const FORK_SID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

const stateDir = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
const schedDir = (box: Sandbox): string => join(stateDir(box), 'schedule')

const entriesOf = (box: Sandbox): Record<string, unknown>[] =>
  existsSync(schedDir(box))
    ? readdirSync(schedDir(box))
        .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
        .map(n => JSON.parse(readFileSync(join(schedDir(box), n), 'utf8')))
    : []

const cardOf = (box: Sandbox, key = SID): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

function writeConfig(box: Sandbox, extra: Record<string, unknown> = {}): void {
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({ language: 'en', port: 9, wakeUrl: null, time: { zone: 'Asia/Tbilisi' }, ...extra }),
  )
}

function recentTbilisiStart(minutesAgo = 5): { iso: string; hhmm: string; display: string } {
  const ms = Date.now() - minutesAgo * 60_000
  const shifted = new Date(ms + 4 * 3600 * 1000)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const iso = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:00+04:00`
  return {
    iso,
    hhmm: formatStartHHMM(iso, 'Asia/Tbilisi'),
    display: formatStartDisplay(iso, 'Asia/Tbilisi'),
  }
}

const cli = (box: Sandbox, args: string[], env: Record<string, string> = {}): Promise<ChildResult> =>
  box.run('cli', { args, env }).exited

function herdrIdle(box: Sandbox, session = SID): void {
  const rule = '─'.repeat(40)
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            {
              pane_id: 'p1',
              agent: 'claude',
              agent_session: { value: session },
              agent_status: 'idle',
              cwd: box.dir,
              terminal_title_stripped: 'Loadsmart',
            },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: session } } } },
    'agent read': { text: ['● done', rule, '❯ ', rule, '  ⏵⏵ bypass permissions on'].join('\n') },
    'agent prompt': { result: {} },
  })
}

const promptsOf = (box: Sandbox): string[] =>
  box
    .calls()
    .filter(a => a[1] === 'prompt')
    .map(a => a[3] as string)

test('core/call-start: validation, formatting, promptOf, notices, and web models', () => {
  const parsed = parseCallStartInput({
    session: SID,
    fork: FORK_SID,
    title: '  Loadsmart\x07  bi-weekly\n call  ',
    start: '2026-11-30T21:00:00+04:00',
    callId: 'call-42',
  })
  assert.deepEqual(parsed, {
    session: SID,
    fork: FORK_SID,
    title: 'Loadsmart bi-weekly call',
    start: '2026-11-30T21:00:00+04:00',
    callId: 'call-42',
    harness: null,
  })

  // Explicit zone converts offset timestamps into the board's configured schedule zone.
  assert.equal(formatStartHHMM('2026-11-30T21:00:00+04:00', 'Asia/Tbilisi'), '21:00')
  assert.equal(formatStartHHMM('2026-11-30T21:00:00+04:00', 'Europe/Moscow'), '20:00')
  assert.equal(formatStartHHMM('2026-11-30T17:00:00Z', 'Asia/Tbilisi'), '21:00')
  assert.equal(formatStartDisplay('2026-11-30T21:00:00+04:00', 'Europe/Moscow'), '2026-11-30 20:00 (GMT+3)')
  assert.equal(
    callStartWaitText('Loadsmart bi-weekly', '2026-11-30T21:00:00+04:00', 'Asia/Tbilisi'),
    'на звонке MokuPilot: Loadsmart bi-weekly с 21:00',
  )
  assert.equal(callStartWaitText(null, '2026-11-30T21:00:00+04:00', 'Asia/Tbilisi'), 'на звонке MokuPilot с 21:00')
  const longTitle = 'A'.repeat(150)
  const shortWait = callStartWaitText(longTitle, '2026-11-30T21:00:00+04:00', 'Asia/Tbilisi')
  assert.ok(shortWait.startsWith('на звонке MokuPilot: '))
  assert.ok(shortWait.includes('... с 21:00'))

  // Optional --fork and --title omit cleanly while still validating malformed values.
  assert.deepEqual(parseCallStartInput({ session: SID, start: '2026-11-30T21:00:00Z' }), {
    session: SID,
    fork: null,
    title: null,
    start: '2026-11-30T21:00:00Z',
    callId: null,
    harness: null,
  })
  assert.equal(
    formatCallEndText({ title: 'Sync', reason: 'discarded' }),
    'Call "Sync" ended without a report (discarded).',
  )
  assert.equal(formatCallEndText({ title: null, reason: 'no-report' }), 'Call ended without a report.')

  for (const bad of [
    { session: 'bad', fork: FORK_SID, title: 'Sync', start: '2026-11-30T21:00:00Z' },
    { session: SID, fork: '../bad', title: 'Sync', start: '2026-11-30T21:00:00Z' },
    { session: SID, fork: FORK_SID, title: 'Sync', start: 'not-a-date' },
    { session: SID, fork: FORK_SID, title: 'Sync', start: '2026-11-30T21:00:00Z', callId: 'bad id' },
    { session: SID, start: '2026-11-30T21:00:00Z', harness: 'codex' },
  ]) {
    assert.equal('error' in parseCallStartInput(bad), true)
  }
  assert.equal('error' in parseCallEndInput({ callId: '' }), true)
  assert.equal('error' in parseCallEndInput({ callId: 'c1', reason: 'bad' }), true)

  if ('error' in parsed) throw new Error(String(parsed.error))
  const text = formatCallStartText(parsed, 'Asia/Tbilisi')
  assert.equal(text, `# Loadsmart bi-weekly call\nStart: 2026-11-30 21:00 (GMT+4)\nFork: ${FORK_SID}`)

  const prompt = promptOf({ id: 'cs1', key: SID, kind: 'call-start', idle: true, text, next: Date.now() }, Date.now())
  assert.equal(prompt, `[mokupilot call start]\n${text}\n\n${CALL_START_NOTE}`)
  assert.equal(isNotice(prompt), true)

  const notice = callNotice(prompt)
  assert.deepEqual(notice, {
    kind: 'call',
    start: true,
    status: 'event',
    name: 'Loadsmart bi-weekly call',
    note: '',
    detail: text,
  })
  assert.deepEqual(boardNotice(prompt), notice)

  const en = translator('en')
  const ru = translator('ru')
  assert.deepEqual(noticeLine(notice, en), {
    text: 'MokuPilot call started: Loadsmart bi-weekly call',
    sub: '',
    tone: 'info',
  })
  assert.deepEqual(noticeLine(notice, ru), {
    text: 'Звонок в MokuPilot начался: Loadsmart bi-weekly call',
    sub: '',
    tone: 'info',
  })
  assert.equal(entryText({ kind: 'call-start', text }, en), 'MokuPilot call started: Loadsmart bi-weekly call')
  assert.equal(entryText({ kind: 'call-start', text }, ru), 'Звонок в MokuPilot начался: Loadsmart bi-weekly call')
})

test('board call-start delivers service note to local idle session, sets card wait, and call-report clears it', async () => {
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)
  const start = recentTbilisiStart(5)

  const r = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Bi-weekly Loadsmart',
    '--start',
    start.iso,
  ])
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^ok · call start ([0-9a-f]{6}) for Loadsmart, typed in once the session is free/)

  const entries = entriesOf(box)
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.kind, 'call-start')
  assert.equal(entries[0]?.idle, true)
  assert.equal(entries[0]?.by, 'mokupilot')
  assert.match(String(entries[0]?.text), /Bi-weekly Loadsmart/)
  assert.match(String(entries[0]?.text), new RegExp(FORK_SID))

  const during = cardOf(box)
  assert.equal(during?.wait, `на звонке MokuPilot: Bi-weekly Loadsmart с ${start.hhmm}`)
  assert.ok(during?.callWait)

  const proc = box.run('scheduler', {
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    wakeUrl: null,
    scheduleTickSec: 0.2,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  await until(() => promptsOf(box).length === 1, 10_000)
  proc.kill()
  await proc.exited

  const delivered = promptsOf(box)[0] ?? ''
  assert.ok(delivered.startsWith('[mokupilot call start]\n'))
  assert.ok(delivered.includes('Bi-weekly Loadsmart'))
  assert.ok(delivered.includes(start.display))
  assert.ok(delivered.includes(FORK_SID))
  assert.ok(delivered.includes('board call-report'))

  const reportFile = join(box.dir, 'report.md')
  writeFileSync(reportFile, '# Bi-weekly Loadsmart\n- Agreed on timeline')
  const rep = await cli(box, ['call-report', '--session', SID, '--file', reportFile])
  assert.equal(rep.code, 0, rep.stderr)

  const after = cardOf(box)
  assert.equal(after?.wait, undefined)
  assert.equal(after?.waitSince, undefined)
  assert.equal(after?.callWait, undefined)
})

test('board call-start wakes a sleeping session before delivering the service note', async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  let wakes = 0
  const wake = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/sleeping') {
      return res.end(
        JSON.stringify(
          wakes ? [] : [{ session: SID, pane: 'p1', name: 'Loadsmart', slept_at: new Date().toISOString() }],
        ),
      )
    }
    wakes++
    herdrIdle(box, SID)
    res.end('{"ok":true}')
  })
  await new Promise<void>(resolve => wake.listen(0, '127.0.0.1', resolve))
  try {
    const wakeUrl = `http://127.0.0.1:${(wake.address() as AddressInfo).port}`
    writeConfig(box, { wakeUrl })
    const start = recentTbilisiStart(5)
    const r = await cli(box, [
      'call-start',
      '--session',
      SID,
      '--fork',
      FORK_SID,
      '--title',
      'Wake Call',
      '--start',
      start.iso,
    ])
    assert.equal(r.code, 0, r.stderr)

    const proc = box.run('scheduler', {
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl,
      scheduleTickSec: 0.2,
    })
    await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
    await until(() => promptsOf(box).length === 1, 12_000)
    proc.kill()
    await proc.exited

    assert.equal(wakes, 1)
    assert.ok(promptsOf(box)[0]?.startsWith('[mokupilot call start]\n'))
  } finally {
    await new Promise(resolve => wake.close(resolve))
  }
})

test('card wait is cleared by doing, done, clear, or a new wait, and call-report never clears a manual wait', async () => {
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)
  const start = recentTbilisiStart(5)

  const startArgs = ['call-start', '--session', SID, '--fork', FORK_SID, '--title', 'Sync A', '--start', start.iso]

  // doing clears it
  assert.equal((await cli(box, startArgs)).code, 0)
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot: Sync A с ${start.hhmm}`)
  assert.equal((await cli(box, ['--session', SID, 'doing', 'back to work'])).code, 0)
  assert.equal(cardOf(box)?.wait, undefined)
  assert.equal(cardOf(box)?.callWait, undefined)

  // done clears it
  assert.equal((await cli(box, startArgs)).code, 0)
  assert.equal((await cli(box, ['--session', SID, 'done', 'finished'])).code, 0)
  assert.equal(cardOf(box)?.wait, undefined)
  assert.equal(cardOf(box)?.callWait, undefined)

  // clear clears it
  assert.equal((await cli(box, startArgs)).code, 0)
  assert.equal((await cli(box, ['--session', SID, 'clear'])).code, 0)
  assert.equal(cardOf(box)?.wait, undefined)
  assert.equal(cardOf(box)?.callWait, undefined)

  // manual wait replaces it and subsequent call-report leaves manual wait intact
  assert.equal((await cli(box, startArgs)).code, 0)
  assert.equal((await cli(box, ['--session', SID, 'wait', 'CI run'])).code, 0)
  assert.equal(cardOf(box)?.wait, 'CI run')
  assert.equal(cardOf(box)?.callWait, undefined)

  const reportFile = join(box.dir, 'report.md')
  writeFileSync(reportFile, '# Sync A\nDone.')
  assert.equal((await cli(box, ['call-report', '--session', SID, '--file', reportFile])).code, 0)
  assert.equal(cardOf(box)?.wait, 'CI run')
})

test('board call-start --call-id is idempotent, detects conflicts, separates namespace from call-report, and reports --status', async () => {
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)
  const start = recentTbilisiStart(5)

  const first = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Weekly Sync',
    '--start',
    start.iso,
    '--call-id',
    'meeting-42',
  ])
  assert.equal(first.code, 0, first.stderr)
  const r1 = JSON.parse(first.stdout) as {
    callId: string
    session: string
    entryId: string
    state: string
    reused: boolean
  }
  assert.deepEqual(r1, {
    callId: 'meeting-42',
    session: SID,
    entryId: r1.entryId,
    state: 'queued',
    reused: false,
    updated: false,
  })
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot: Weekly Sync с ${start.hhmm}`)

  // Clear wait via doing, then retry call-start with same call-id: must not duplicate entry or resurrect wait.
  assert.equal((await cli(box, ['--session', SID, 'doing', 'coding'])).code, 0)
  const retry = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Weekly Sync',
    '--start',
    start.iso,
    '--call-id',
    'meeting-42',
  ])
  assert.equal(retry.code, 0, retry.stderr)
  const r2 = JSON.parse(retry.stdout) as typeof r1
  assert.equal(r2.entryId, r1.entryId)
  assert.equal(r2.reused, true)
  assert.equal(entriesOf(box).length, 1)
  assert.equal(cardOf(box)?.wait, undefined)

  // Conflict under same call-id fails cleanly.
  const conflict = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Changed Title',
    '--start',
    start.iso,
    '--call-id',
    'meeting-42',
  ])
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /conflict/i)
  assert.equal(entriesOf(box).length, 1)

  // Same ID in call-report --report-id does not collide with call-start --call-id.
  const reportFile = join(box.dir, 'report.md')
  writeFileSync(reportFile, '# Weekly Sync\nReport body.')
  const rep = await cli(box, ['call-report', '--session', SID, '--report-id', 'meeting-42', '--file', reportFile])
  assert.equal(rep.code, 0, rep.stderr)
  const repReceipt = JSON.parse(rep.stdout) as { reportId: string; entryId: string; reused: boolean }
  assert.equal(repReceipt.reportId, 'meeting-42')
  assert.notEqual(repReceipt.entryId, r1.entryId)
  assert.equal(repReceipt.reused, false)
  assert.equal(entriesOf(box).length, 2)

  // --status reflects queued then sent after scheduler runs.
  const stQueued = await cli(box, ['call-start', '--session', SID, '--call-id', 'meeting-42', '--status'])
  assert.equal(stQueued.code, 0, stQueued.stderr)
  assert.equal((JSON.parse(stQueued.stdout) as { state: string }).state, 'queued')

  const proc = box.run('scheduler', {
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    wakeUrl: null,
    scheduleTickSec: 0.2,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  await until(() => promptsOf(box).length === 2, 10_000)
  proc.kill()
  await proc.exited

  const stSent = await cli(box, ['call-start', '--session', SID, '--call-id', 'meeting-42', '--status'])
  assert.equal(stSent.code, 0, stSent.stderr)
  assert.equal((JSON.parse(stSent.stdout) as { state: string }).state, 'sent')
})

test('startCall emits no duplicate started note in launched or link mode', async () => {
  const box = await sandbox()
  const prevLocal = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
  try {
    const run = () => {
      const child = new EventEmitter() as EventEmitter & { unref(): void }
      child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      return child as unknown as CallChild
    }
    const item = { key: SID, session: SID, agent: 'claude', cwd: box.dir, transcript: null }
    const launched = await startCall({ mokupilot: { mode: 'local', command: [process.execPath] } }, item, {
      platform: 'linux',
      env: box.env,
      run,
    })
    assert.equal(launched.ok, true)
    assert.equal(launched.ok ? launched.state : '', 'launched')

    const linked = await startCall({ mokupilot: { mode: 'link' } }, item, { platform: 'linux', env: box.env })
    assert.equal(linked.ok, true)
    assert.equal(linked.ok ? linked.state : '', 'link')

    assert.equal(entriesOf(box).length, 0)
    assert.equal(cardOf(box), null)
  } finally {
    process.env.LOCALAPPDATA = prevLocal
  }
})

test('repeat call-start by --call-id fills optional fork/title in-place while queued, or emits one update note after sent', async () => {
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)
  const startQ = recentTbilisiStart(8)
  const startSent = recentTbilisiStart(3)

  // 1. Queued fill-in: start with neither fork nor title, then repeat with both.
  const first = await cli(box, ['call-start', '--session', SID, '--start', startQ.iso, '--call-id', 'fill-q'])
  assert.equal(first.code, 0, first.stderr)
  const f1 = JSON.parse(first.stdout) as { entryId: string; reused: boolean; updated?: boolean }
  assert.equal(f1.reused, false)
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot с ${startQ.hhmm}`)

  const fillQueued = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Filled Sync',
    '--start',
    startQ.iso,
    '--call-id',
    'fill-q',
  ])
  assert.equal(fillQueued.code, 0, fillQueued.stderr)
  const f2 = JSON.parse(fillQueued.stdout) as { entryId: string; reused: boolean; updated?: boolean }
  assert.equal(f2.entryId, f1.entryId)
  assert.equal(f2.reused, true)
  assert.equal(f2.updated, true)
  assert.equal(entriesOf(box).length, 1)
  assert.match(String(entriesOf(box)[0]?.text), /Filled Sync/)
  assert.match(String(entriesOf(box)[0]?.text), new RegExp(FORK_SID))
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot: Filled Sync с ${startQ.hhmm}`)

  // 2. Sent fill-in: start without fork, let scheduler deliver it, then repeat with fork -> at most one short line.
  const s1 = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--title',
    'Late Fork Call',
    '--start',
    startSent.iso,
    '--call-id',
    'fill-sent',
  ])
  assert.equal(s1.code, 0, s1.stderr)
  const proc = box.run('scheduler', {
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    wakeUrl: null,
    scheduleTickSec: 0.2,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  await until(() => promptsOf(box).length === 2, 10_000)

  const fillSent = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Late Fork Call',
    '--start',
    startSent.iso,
    '--call-id',
    'fill-sent',
  ])
  assert.equal(fillSent.code, 0, fillSent.stderr)
  const fs = JSON.parse(fillSent.stdout) as { reused: boolean; updated?: boolean }
  assert.equal(fs.reused, true)
  assert.equal(fs.updated, true)

  await until(() => promptsOf(box).length === 3, 10_000)
  proc.kill()
  await proc.exited
  assert.equal(promptsOf(box)[2], `[mokupilot call start] fork id is now ${FORK_SID}`)

  // Third repeat with the same fields is a plain reused no-op (no second fork update line).
  const countBefore = entriesOf(box).length
  const fillRepeat = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    FORK_SID,
    '--title',
    'Late Fork Call',
    '--start',
    startSent.iso,
    '--call-id',
    'fill-sent',
  ])
  assert.equal(fillRepeat.code, 0, fillRepeat.stderr)
  assert.equal((JSON.parse(fillRepeat.stdout) as { updated?: boolean }).updated, false)
  assert.equal(entriesOf(box).length, countBefore)

  // Trying to overwrite already-set fork fails with conflict.
  const conflict = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--fork',
    'other-fork',
    '--title',
    'Late Fork Call',
    '--start',
    startSent.iso,
    '--call-id',
    'fill-sent',
  ])
  assert.equal(conflict.code, 1)
  assert.match(conflict.stderr, /conflict/i)
})

test('a call-start that went on with a MokuPilot day (#1537) is filled in where it waits now, by either conversation', async () => {
  const box = await sandbox()
  writeConfig(box)
  const at = recentTbilisiStart(8).iso
  const start = async (session: string, more: string[] = []): Promise<Record<string, unknown>> => {
    const r = await cli(box, ['call-start', '--session', session, '--start', at, '--call-id', 'day-1', ...more])
    assert.equal(r.code, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  const first = await start(SID)
  // As the scheduler leaves them once the day went on: the entry for the new conversation, its receipt saying so.
  const next = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
  const journal = join(stateDir(box), 'call-receipts.json')
  const saved = JSON.parse(readFileSync(journal, 'utf8')) as { records: Record<string, Record<string, unknown>> }
  for (const r of Object.values(saved.records)) r.went = [next]
  writeFileSync(journal, JSON.stringify(saved))
  writeFileSync(join(schedDir(box), `${first.entryId}.json`), JSON.stringify({ ...entriesOf(box)[0], key: next }))

  const same = { session: SID, entryId: first.entryId, state: 'queued', reused: true, updated: true, followedTo: next }
  assert.deepEqual(await start(next, ['--title', 'Weekly']), { callId: 'day-1', ...same })
  assert.deepEqual(await start(SID, ['--fork', FORK_SID]), { callId: 'day-1', ...same })
  const [entry, ...others] = entriesOf(box)
  assert.deepEqual(others, [])
  assert.equal(entry?.key, next)
  assert.match(String(entry?.text), /Weekly/)
  assert.match(String(entry?.text), new RegExp(FORK_SID))
})

test('concurrent calls clear per --call-id via call-report and call-end (with and without --session)', async () => {
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)

  const t1 = new Date(Date.now() - 10 * 60_000).toISOString()
  const t2 = new Date(Date.now() - 2 * 60_000).toISOString()
  const hh1 = formatStartHHMM(t1, 'Asia/Tbilisi')
  const hh2 = formatStartHHMM(t2, 'Asia/Tbilisi')

  assert.equal(
    (await cli(box, ['call-start', '--session', SID, '--title', 'Call One', '--start', t1, '--call-id', 'c-one'])).code,
    0,
  )
  assert.equal(
    (await cli(box, ['call-start', '--session', SID, '--title', 'Call Two', '--start', t2, '--call-id', 'c-two'])).code,
    0,
  )
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot: Call Two с ${hh2}`)
  assert.equal((cardOf(box)?.callWaits as unknown[] | undefined)?.length, 2)

  // Closing c-two without a report (omitting --session) leaves c-one waiting on the card.
  const endTwo = await cli(box, ['call-end', '--call-id', 'c-two', '--reason', 'discarded'])
  assert.equal(endTwo.code, 0, endTwo.stderr)
  const e2 = JSON.parse(endTwo.stdout) as { callId: string; session: string; entryId: string; reused: boolean }
  assert.equal(e2.callId, 'c-two')
  assert.equal(e2.session, SID)
  assert.equal(e2.reused, false)
  assert.equal(cardOf(box)?.wait, `на звонке MokuPilot: Call One с ${hh1}`)

  const endEntry = entriesOf(box).find(e => e.id === e2.entryId)
  assert.equal(endEntry?.kind, 'call-end')
  assert.match(String(endEntry?.text), /Call Two/)
  assert.match(String(endEntry?.text), /discarded/)

  // Retrying call-end --call-id c-two is idempotent and check --status works too.
  const endTwoRetry = await cli(box, ['call-end', '--call-id', 'c-two', '--reason', 'discarded'])
  assert.equal(endTwoRetry.code, 0, endTwoRetry.stderr)
  assert.equal((JSON.parse(endTwoRetry.stdout) as { reused: boolean }).reused, true)
  const endTwoStatus = await cli(box, ['call-end', '--call-id', 'c-two', '--status'])
  assert.equal(endTwoStatus.code, 0, endTwoStatus.stderr)
  assert.equal((JSON.parse(endTwoStatus.stdout) as { entryId: string }).entryId, e2.entryId)

  // Now call-report --call-id c-one clears the remaining call wait.
  const reportFile = join(box.dir, 'c-one.md')
  writeFileSync(reportFile, '# Call One\nResult.')
  const repOne = await cli(box, ['call-report', '--session', SID, '--file', reportFile, '--call-id', 'c-one'])
  assert.equal(repOne.code, 0, repOne.stderr)
  assert.equal(cardOf(box)?.wait, undefined)
  assert.equal(cardOf(box)?.callWait, undefined)
  assert.equal(cardOf(box)?.callWaits, undefined)
})

test('4-hour call wait TTL counts from earlier of --start and now and expires during board collect()', async () => {
  const now = Date.now()
  const ttl = CALL_WAIT_TTL_MS
  // 1. --start > 4h ago even with fresh `at = now` expires.
  const oldStartWait = {
    wait: 'на звонке MokuPilot: Old Start',
    callId: 'old-start',
    start: new Date(now - ttl - 60_000).toISOString(),
    at: now,
  }
  assert.equal(pruneExpiredCallWaits([oldStartWait], now, ttl).expired, true)
  // 2. Future --start with `at` > 4h ago also expires.
  const oldAtWait = {
    wait: 'на звонке MokuPilot: Old At',
    callId: 'old-at',
    start: new Date(now + 3600_000).toISOString(),
    at: now - ttl - 60_000,
  }
  assert.equal(pruneExpiredCallWaits([oldAtWait], now, ttl).expired, true)
  // 3. Both within 4h stay active.
  const activeWait = {
    wait: 'на звонке MokuPilot: Active',
    callId: 'fresh',
    start: new Date(now - 30 * 60_000).toISOString(),
    at: now - 10 * 60_000,
  }
  const eff = effectiveCardCallWait(
    { wait: activeWait.wait, waitSince: activeWait.at, callWait: activeWait, callWaits: [activeWait] },
    now,
    ttl,
  )
  assert.equal(eff.changed, false)

  // 4. End-to-end: card with `--start` 5h ago (and fresh `at`) is auto-cleared & persisted on `board list`.
  const box = await sandbox()
  writeConfig(box)
  herdrIdle(box)
  const fiveHoursAgo = new Date(Date.now() - 5 * 3600 * 1000).toISOString()
  assert.equal(
    (
      await cli(box, [
        'call-start',
        '--session',
        SID,
        '--title',
        'Stale Call',
        '--start',
        fiveHoursAgo,
        '--call-id',
        'ttl-1',
      ])
    ).code,
    0,
  )
  assert.ok(String(cardOf(box)?.wait).includes('Stale Call'))

  const listRes = await cli(box, ['list'], { BOARD_CALL_WAIT_TTL_MS: String(4 * 3600 * 1000) })
  assert.equal(listRes.code, 0, listRes.stderr)
  assert.equal(listRes.stdout.includes('Stale Call'), false)
  assert.equal(cardOf(box)?.wait, undefined)
  assert.equal(cardOf(box)?.callWait, undefined)
  assert.equal(cardOf(box)?.callWaits, undefined)
})

test('pane-<id> card keys and Windows-style cwd work cleanly across call-start and call-end', async () => {
  const box = await sandbox()
  writeConfig(box)
  const winCwd = 'C:\\Work\\Client Demo\\repo'
  const rule = '─'.repeat(40)
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            {
              pane_id: 'p9',
              agent: 'claude',
              agent_session: { value: SID },
              agent_status: 'idle',
              cwd: winCwd,
              terminal_title_stripped: 'Win Session',
            },
            {
              pane_id: 'p10',
              agent: 'claude',
              agent_session: null,
              agent_status: 'idle',
              cwd: winCwd,
              terminal_title_stripped: 'PaneCard',
            },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } } } },
    'agent read': { text: ['done', rule, '❯ ', rule].join('\n') },
    'agent prompt': { result: {} },
  })

  // Seed a `pane-p10` card with callWait/callWaits and confirm `board doing` clears both without touching SID.
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, 'pane-p10.json'),
    JSON.stringify({
      key: 'pane-p10',
      wait: 'на звонке MokuPilot: Pane Call с 19:00',
      waitSince: Date.now(),
      callWait: {
        wait: 'на звонке MokuPilot: Pane Call с 19:00',
        callId: 'pane-call-1',
        title: 'Pane Call',
        start: new Date().toISOString(),
        at: Date.now(),
      },
      callWaits: [
        {
          wait: 'на звонке MokuPilot: Pane Call с 19:00',
          callId: 'pane-call-1',
          title: 'Pane Call',
          start: new Date().toISOString(),
          at: Date.now(),
        },
      ],
    }),
  )

  const recent = new Date(Date.now() - 2 * 60_000).toISOString()
  const winStart = await cli(box, [
    'call-start',
    '--session',
    SID,
    '--title',
    'Windows CWD Call',
    '--start',
    recent,
    '--call-id',
    'win-call-1',
  ])
  assert.equal(winStart.code, 0, winStart.stderr)
  const wsReceipt = JSON.parse(winStart.stdout) as { entryId: string }
  const wsEntry = entriesOf(box).find(e => e.id === wsReceipt.entryId)
  assert.equal(wsEntry?.cwd, winCwd)
  assert.equal(wsEntry?.pane, 'p9')
  assert.equal(wsEntry?.name, 'Win Session')

  const paneDoing = await cli(box, ['--session', 'p10', 'doing', 'back on pane'])
  assert.equal(paneDoing.code, 0, paneDoing.stderr)
  assert.equal(cardOf(box, 'pane-p10')?.wait, undefined)
  assert.equal(cardOf(box, 'pane-p10')?.callWait, undefined)
  assert.equal(cardOf(box, 'pane-p10')?.callWaits, undefined)
  assert.ok(String(cardOf(box, SID)?.wait).includes('Windows CWD Call'))

  const winEnd = await cli(box, ['call-end', '--call-id', 'win-call-1', '--reason', 'no-report'])
  assert.equal(winEnd.code, 0, winEnd.stderr)
  const weReceipt = JSON.parse(winEnd.stdout) as { entryId: string }
  const weEntry = entriesOf(box).find(e => e.id === weReceipt.entryId)
  assert.equal(weEntry?.cwd, winCwd)
  assert.equal(cardOf(box, SID)?.wait, undefined)
})

test('board call-start, call-report, and call-end accept --harness agy cleanly', async () => {
  const box = await sandbox()
  writeConfig(box)
  const AGY_SID = '12345678-1234-4123-8123-123456789abc'
  const rule = '─'.repeat(40)
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            {
              pane_id: 'p-agy',
              agent: 'agy',
              agent_session: { value: AGY_SID },
              agent_status: 'idle',
              cwd: box.dir,
              terminal_title_stripped: 'AgySession',
            },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
    'agent get': { result: { agent: { agent: 'agy', agent_status: 'idle', agent_session: { value: AGY_SID } } } },
    'agent read': { text: ['done', rule, '> ', rule].join('\n') },
    'agent prompt': { result: {} },
  })

  const start = recentTbilisiStart(5)
  const startRes = await cli(box, [
    'call-start',
    '--session',
    AGY_SID,
    '--title',
    'Agy Call',
    '--start',
    start.iso,
    '--call-id',
    'agy-call-1',
    '--harness',
    'agy',
  ])
  assert.equal(startRes.code, 0, startRes.stderr)
  const r = JSON.parse(startRes.stdout) as { entryId: string; session: string }
  const entry = entriesOf(box).find(e => e.id === r.entryId)
  assert.equal(entry?.harness, 'agy')
  assert.equal(entry?.name, 'AgySession')
  assert.equal(cardOf(box, AGY_SID)?.wait, `на звонке MokuPilot: Agy Call с ${start.hhmm}`)

  const endRes = await cli(box, ['call-end', '--call-id', 'agy-call-1', '--harness', 'agy'])
  assert.equal(endRes.code, 0, endRes.stderr)
  const er = JSON.parse(endRes.stdout) as { entryId: string }
  assert.equal(entriesOf(box).find(e => e.id === er.entryId)?.harness, 'agy')
  assert.equal(cardOf(box, AGY_SID)?.wait, undefined)
})

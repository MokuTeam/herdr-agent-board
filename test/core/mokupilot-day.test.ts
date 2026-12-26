// MokuPilot's day folder as the board reads and writes it (#331): the running day's state.json, and
// a message in its inbox in `meet day --report`'s format (MokuPilot day_inbox.py).
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readMokupilotApp } from '../../src/adapters/mokupilot-app.ts'
import {
  currentDay,
  currentPiDay,
  type DayLook,
  dayGate,
  dayPredecessors,
  reportToDay,
  runningCodexDay,
} from '../../src/adapters/mokupilot-day.ts'
import { dayName, earlierAgentDay, parseDayState, reportName, rotatedFrom } from '../../src/core/mokupilot-day.ts'

const SID = '3dbb2396-0539-4168-a668-213f1041ed3f'

/** The day running now: not one that is away (#1498). */
const runningDay = (look: DayLook) => {
  const day = currentDay(look)
  return day?.away ? null : day
}

test('parseDayState: a running Claude or Codex day, its session, pane, cwd and name; anything else is none', () => {
  const day = { provider: 'claude', fork_session: SID, ended_at: null }
  expect(parseDayState(day)).toEqual({ provider: 'claude', session: SID, pane: '', cwd: '', name: '' })
  expect(parseDayState({ ...day, herdr_pane: ' wP:p9N ', cwd: ' C:\\Work ', name: ' Ева ' })).toEqual({
    provider: 'claude',
    session: SID,
    pane: 'wP:p9N',
    cwd: 'C:\\Work',
    name: 'Ева',
  })
  expect(parseDayState({ ...day, ended_at: undefined })).toEqual({
    provider: 'claude',
    session: SID,
    pane: '',
    cwd: '',
    name: '',
  })
  // A pane id that is no herdr id is left out, the day still shows.
  expect(parseDayState({ ...day, herdr_pane: 'a b' })).toEqual({
    provider: 'claude',
    session: SID,
    pane: '',
    cwd: '',
    name: '',
  })
  expect(parseDayState({ ...day, herdr_pane: 5 })).toEqual({
    provider: 'claude',
    session: SID,
    pane: '',
    cwd: '',
    name: '',
  })
  expect(
    parseDayState({ provider: 'codex', fork_session: SID, ended_at: null, cwd: 'C:\\Work', name: 'work-c0' }),
  ).toEqual({
    provider: 'codex',
    session: SID,
    pane: '',
    cwd: 'C:\\Work',
    name: 'work-c0',
  })
  for (const not of [
    null,
    [],
    'x',
    { ...day, ended_at: 1793870263.9 },
    { ...day, provider: 'pi' },
    { ...day, provider: 'codex', fork_session: 'not-a-codex-uuid' },
    { ...day, provider: 'codex', ended_at: 1793870263.9 },
    { ...day, provider: undefined },
    { ...day, fork_session: '' },
    { ...day, fork_session: null },
    { ...day, fork_session: '../x' },
  ])
    expect(parseDayState(not)).toBeNull()
})

test('dayName is the local date; reportName sorts in the order written', () => {
  expect(dayName(new Date(2026, 10, 5, 0, 30))).toBe('2026-11-05')
  expect(dayName(new Date(2026, 0, 9, 23, 59))).toBe('2026-01-09')
  expect(reportName(1793870264661000, 'ab12cd34')).toBe('1793870264661000-ab12cd34.json')
  expect(reportName(42, '00000000')).toBe('0000000000000042-00000000.json')
})

test('reportToDay: one whole file per message, in order, in the format MokuPilot reads', () => {
  const folder = mkdtempSync(join(tmpdir(), 'день 100% '))
  const at = 1793870264661
  reportToDay(folder, 'agent board', '[board reminder] first', at)
  reportToDay(folder, 'agent board', 'second\nline', at) // the same millisecond: still after the first
  const names = readdirSync(join(folder, 'inbox'))
  expect(names.every(n => /^\d{16}-[0-9a-f]{8}\.json$/.test(n))).toBe(true)
  const read = names.sort().map(n => JSON.parse(readFileSync(join(folder, 'inbox', n), 'utf8')))
  expect(read).toEqual([
    { from: 'agent board', text: '[board reminder] first', at: at / 1000 },
    { from: 'agent board', text: 'second\nline', at: at / 1000 },
  ])
})

test('runningDay reads today’s folder; strips UTF-8 BOM; the gate reads nothing where MokuPilot is off or never ran', () => {
  const root = mkdtempSync(join(tmpdir(), 'days '))
  const today = new Date()
  expect(runningDay({ root, now: today })).toBeNull()
  const folder = join(root, dayName(today))
  reportToDay(folder, 'x', 'y') // makes the folder
  writeFileSync(
    join(folder, 'state.json'),
    `\uFEFF${JSON.stringify({ provider: 'claude', fork_session: SID, ended_at: null })}`,
  )
  expect(runningDay({ root, now: today })).toEqual({
    provider: 'claude',
    session: SID,
    pane: '',
    cwd: '',
    name: '',
    folder,
  })
  expect(runningDay({ root, now: new Date(today.getTime() + 86_400_000), app: () => null })).toBeNull()

  let reads = 0
  const read = () => {
    reads++
    return { provider: 'claude' as const, session: SID, pane: '', cwd: '', name: '' }
  }
  expect(dayGate({ here: () => true, read })({ mokupilot: false })).toBeNull()
  expect(dayGate({ here: () => false, read })({})).toBeNull()
  expect(reads).toBe(0)
  expect(dayGate({ here: () => true, read })({})).toEqual({
    provider: 'claude',
    session: SID,
    pane: '',
    cwd: '',
    name: '',
  })
})

test('rotatedFrom and earlierAgentDay: the conversations a Claude or Codex day had, ids only, each once', () => {
  const day = { provider: 'claude', fork_session: SID, ended_at: null }
  expect(rotatedFrom({ ...day, rotated_from: ['a1', '../x', 5, 'a2', 'a1', SID] })).toEqual(['a1', 'a2'])
  expect(rotatedFrom(day)).toEqual([])
  expect(rotatedFrom({ ...day, ended_at: 1, rotated_from: ['a1'] })).toEqual([])
  expect(rotatedFrom({ ...day, provider: 'pi', rotated_from: ['a1'] })).toEqual([])
  expect(rotatedFrom({ provider: 'codex', fork_session: SID, ended_at: null, rotated_from: ['a1', 'a2'] })).toEqual([
    'a1',
    'a2',
  ])
  // A terminal day's session is the owner's own: nothing before it is the day's.
  expect(rotatedFrom({ ...day, mode: 'terminal', rotated_from: ['a1'] })).toEqual([])
  expect(rotatedFrom({ ...day, mode: 'agent', rotated_from: ['a1'] })).toEqual(['a1'])
  const ended = { provider: 'claude', mode: 'agent', fork_session: SID, ended_at: 1795104031.0, rotated_from: ['a1'] }
  expect(earlierAgentDay(ended)).toEqual(['a1', SID])
  expect(earlierAgentDay({ ...ended, provider: 'codex' })).toEqual(['a1', SID])
  // Never marked as ended (#1373): over all the same once a later day runs.
  expect(earlierAgentDay({ ...ended, ended_at: null })).toEqual(['a1', SID])
  // The owner's own terminal session, or neither Claude nor Codex: nothing to follow on from.
  for (const not of [{ ...ended, mode: 'terminal' }, { ...ended, provider: 'pi' }, null])
    expect(earlierAgentDay(not)).toEqual([])
})

/** A root of day folders, each with the state.json given, text as it is. */
function dayFolders() {
  const root = mkdtempSync(join(tmpdir(), 'дни 100% '))
  const put = (name: string, state: unknown) => {
    mkdirSync(join(root, name), { recursive: true })
    writeFileSync(join(root, name, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state))
  }
  return { root, put }
}
const ended = { provider: 'claude', mode: 'agent', ended_at: 1795104031.0 }
const now = new Date(2026, 10, 20, 9, 0)

test("dayPredecessors: every earlier agent day's conversations, oldest first, then today's rotated ones", () => {
  const { root, put } = dayFolders()
  put('2026-11-17', { ...ended, fork_session: 'old' })
  put('2026-11-19', { ...ended, fork_session: 'y2', rotated_from: ['y1'] })
  put('2026-11-21', { ...ended, fork_session: 'tomorrow' })
  mkdirSync(join(root, 'notes'))
  expect(dayPredecessors('t3', { root, now })).toBeNull() // no day today
  put('2026-11-20', { provider: 'claude', fork_session: 't3', ended_at: null, rotated_from: ['t1', 't2'] })
  expect(dayPredecessors('t3', { root, now })).toEqual(['old', 'y1', 'y2', 't1', 't2'])
  // Not today's running conversation (yet): look again later.
  expect(dayPredecessors('t2', { root, now })).toBeNull()
  expect(dayPredecessors('t3', { root: join(root, 'missing'), now })).toBeNull()
})

test("dayPredecessors: a folder that is broken, empty, pi's or the owner's terminal day hides no other; an unfinished day counts", () => {
  const { root, put } = dayFolders()
  put('2026-11-12', { ...ended, provider: 'codex', fork_session: 'first' })
  put('2026-11-13', '{ "provider": "claude", "fork')
  mkdirSync(join(root, '2026-11-14'))
  put('2026-11-15', { ...ended, ended_at: null, fork_session: 'unfinished' })
  put('2026-11-16', { ...ended, provider: 'pi', fork_session: 'pi' })
  put('2026-11-17', { ...ended, fork_session: 'later' })
  put('2026-11-19', { ...ended, mode: 'terminal', fork_session: 'own', rotated_from: ['own0'] })
  put('2026-11-20', { provider: 'claude', mode: 'agent', fork_session: 'today', ended_at: null })
  expect(dayPredecessors('today', { root, now })).toEqual(['first', 'unfinished', 'later'])
})

test("dayPredecessors: the owner's terminal day follows on from nothing, its own earlier ones neither", () => {
  const { root, put } = dayFolders()
  put('2026-11-19', { ...ended, fork_session: 'agent' })
  put('2026-11-20', { ...ended, mode: 'terminal', fork_session: 'own', ended_at: null, rotated_from: ['own0'] })
  expect(dayPredecessors('own', { root, now })).toEqual([])
})

test("dayPredecessors: the earlier folders are read once for each conversation, today's each time", () => {
  const { root, put } = dayFolders()
  const today = { provider: 'claude', mode: 'agent', ended_at: null }
  put('2026-11-18', { ...ended, fork_session: 'a' })
  put('2026-11-20', { ...today, fork_session: 't1' })
  expect(dayPredecessors('t1', { root, now })).toEqual(['a'])
  put('2026-11-18', { ...ended, fork_session: 'changed' })
  put('2026-11-19', { ...ended, fork_session: 'b' })
  put('2026-11-20', { ...today, fork_session: 't1', rotated_from: ['t0'] })
  expect(dayPredecessors('t1', { root, now })).toEqual(['a', 't0'])
  put('2026-11-20', { ...today, fork_session: 't2', rotated_from: ['t0', 't1'] })
  expect(dayPredecessors('t2', { root, now })).toEqual(['changed', 'b', 't0', 't1'])
})

// A day that runs past midnight (#1373): MokuPilot keeps the folder of the date it started on.
const running = { provider: 'claude', mode: 'agent', fork_session: SID, ended_at: null }
/** 2026-11-20, 9:00, or so many seconds later; the day of the 19th runs on. */
const later = (sec = 0): Date => new Date(now.getTime() + sec * 1000)
/** MokuPilot's app.json as the board reads it: its process 7, started then; only the `live` pids run. */
function appFile(started: Date | null, live = [7]) {
  const file = join(mkdtempSync(join(tmpdir(), 'app ')), 'app.json')
  writeFileSync(file, JSON.stringify({ pid: 7, ...(started && { started: started.getTime() / 1000 }) }))
  return () => readMokupilotApp({ file, alive: pid => live.includes(pid) })
}
const evening = new Date(2026, 10, 19, 20, 0)

test('a day past midnight without alive_at: runs while the app that started it does', () => {
  const day = (app: () => ReturnType<typeof readMokupilotApp>) => {
    const { root, put } = dayFolders()
    put('2026-11-18', { ...running, fork_session: 'done', ended_at: 1 })
    put('2026-11-19', running)
    mkdirSync(join(root, '2026-11-20', 'inbox'), { recursive: true }) // a folder without a day
    const found = runningDay({ root, now, app })
    if (found) expect(found.folder).toBe(join(root, '2026-11-19'))
    return found?.session ?? null
  }
  expect(day(appFile(evening))).toBe(SID)
  expect(day(appFile(new Date(2026, 10, 19, 23, 59, 59)))).toBe(SID)
  // Its process is gone; one started after midnight, which does not resume the day; no start, no file.
  expect(day(appFile(evening, []))).toBeNull()
  expect(day(appFile(new Date(2026, 10, 20, 0, 0)))).toBeNull()
  expect(day(appFile(null))).toBeNull()
  expect(day(() => readMokupilotApp({ file: join(tmpdir(), 'no such app.json') }))).toBeNull()
})

test('a day past midnight with alive_at: runs while that is not older than 2 minutes, whatever app.json says', () => {
  const { root, put } = dayFolders()
  const beat = (at: Date) => put('2026-11-19', { ...running, alive_at: at.getTime() / 1000 })
  const app = appFile(evening)
  beat(later(-120))
  expect(runningDay({ root, now, app: () => null })?.folder).toBe(join(root, '2026-11-19'))
  expect(runningDay({ root, now: later(1), app })).toBeNull()
  // The computer slept: the heartbeat goes on, and so does the day.
  beat(later(40))
  expect(runningDay({ root, now: later(41), app })?.session).toBe(SID)
})

test("#1498 today's day: old or 0 alive_at does not run and is away, not over; fresh, or none written, runs", () => {
  const { root, put } = dayFolders()
  const app = () => {
    throw new Error('app.json is not needed')
  }
  const folder = join(root, '2026-11-20')
  const day = (alive: Record<string, unknown>, more: Record<string, unknown> = {}) => {
    put('2026-11-20', { ...running, ...more, ...alive })
    const current = currentDay({ root, now, app })
    return [runningDay({ root, now, app })?.folder ?? null, current && [current.session, current.away ?? false]]
  }
  const at = (sec: number) => ({ alive_at: later(sec).getTime() / 1000 })
  expect(day({})).toEqual([folder, [SID, false]])
  expect(day(at(-30))).toEqual([folder, [SID, false]])
  expect(day(at(-120))).toEqual([folder, [SID, false]])
  expect(day(at(-121))).toEqual([null, [SID, true]])
  expect(day({ alive_at: 0 })).toEqual([null, [SID, true]])
  // It goes on: the same day at once. Its end is an end, whatever the heartbeat says.
  expect(day(at(0))).toEqual([folder, [SID, false]])
  for (const alive of [at(0), { alive_at: 0 }]) expect(day(alive, { ended_at: 1 })).toEqual([null, null])
})

test('#1498 a day past midnight with an old alive_at: away while the app that had it runs, else over', () => {
  const { root, put } = dayFolders()
  put('2026-11-19', { ...running, alive_at: later(-3600).getTime() / 1000 })
  expect(currentDay({ root, now, app: appFile(evening) })).toMatchObject({ session: SID, away: true })
  // Looked at again on the next refresh, not half a minute later: the computer has just woken up.
  put('2026-11-19', { ...running, alive_at: later(1).getTime() / 1000 })
  expect(currentDay({ root, now: later(2), app: appFile(evening) })).not.toHaveProperty('away')
  // Closed, and started again after midnight: that one begins a new day.
  put('2026-11-19', { ...running, alive_at: 0 })
  for (const app of [appFile(evening, []), appFile(new Date(2026, 10, 20, 8, 0))])
    expect(currentDay({ root, now: later(4), app })).toBeNull()
})

test("#1498 an away day keeps what is its own: its session's commands, its earlier conversations, pi's task board", () => {
  const { root, put } = dayFolders()
  const look = { root, now }
  put('2026-11-19', { ...ended, fork_session: 'before' })
  put('2026-11-20', { ...running, provider: 'codex', rotated_from: ['first'], alive_at: 0 })
  expect(runningDay(look)).toBeNull()
  expect(runningCodexDay(SID, { ...look, disabled: false })?.session).toBe(SID)
  expect(dayPredecessors(SID, look)).toEqual(['before', 'first'])
  put('2026-11-20', { ...running, provider: 'pi', name: 'work-p0', alive_at: 0 })
  expect(currentPiDay(look)).toEqual({ session: SID, cwd: '', name: 'work-p0' })
})

test('an abandoned day never comes back: two unfinished folders, a newer day that ended, one of today', () => {
  const app = appFile(new Date(2026, 10, 17, 9, 0)) // the same app ran all of them
  const { root, put } = dayFolders()
  put('2026-11-17', { ...running, fork_session: 'abandoned' })
  put('2026-11-19', running)
  expect(runningDay({ root, now, app })?.session).toBe(SID)
  // It ends: seen at once, and the older one stays over.
  put('2026-11-19', { ...running, ended_at: 1 })
  for (const sec of [2, 4, 60]) expect(runningDay({ root, now: later(sec), app })).toBeNull()

  const second = dayFolders()
  second.put('2026-11-19', running)
  second.put('2026-11-20', { ...running, fork_session: 'today' })
  expect(runningDay({ root: second.root, now, app })?.session).toBe('today')
  // Between two conversations, then over.
  second.put('2026-11-20', { ...running, fork_session: null, rotated_from: ['today'] })
  expect(runningDay({ root: second.root, now: later(2), app })).toBeNull()
  second.put('2026-11-20', { ...running, fork_session: 'today', ended_at: 1 })
  expect(runningDay({ root: second.root, now: later(40), app })).toBeNull()
})

test('behind a newer folder that had a day none is read: an unfinished one stays off, its heartbeat fresh or not', () => {
  const app = appFile(evening)
  const alive = { ...running, alive_at: now.getTime() / 1000 }
  const { root, put } = dayFolders()
  put('2026-11-17', alive)
  put('2026-11-18', { ...running, fork_session: null, ended_at: 1 }) // never got a session: no day
  expect(runningDay({ root, now, app })?.folder).toBe(join(root, '2026-11-17'))

  for (const newer of ['2026-11-18', '2026-11-20']) {
    const over = dayFolders()
    over.put('2026-11-17', alive)
    over.put(newer, { ...running, fork_session: 'newer', ended_at: 1 })
    expect([newer, runningDay({ root: over.root, now, app })]).toEqual([newer, null])
  }
})

test('the earlier folders: not looked at while a day of today runs, listed once a date, a broken one again', () => {
  const app = appFile(evening)
  const { root, put } = dayFolders()
  put('2026-11-20', { ...running, fork_session: 'today' })
  const asked = () => {
    throw new Error('app.json is not needed')
  }
  expect(runningDay({ root, now, app: asked })?.session).toBe('today')
  const none = dayFolders()
  none.put('2026-11-18', { ...running, ended_at: 1 })
  expect(runningDay({ root: none.root, now, app: asked })).toBeNull()
  none.put('2026-11-19', { ...running, alive_at: later(3).getTime() / 1000 })
  expect(runningDay({ root: none.root, now: later(4), app: asked })).toBeNull()

  // Caught half-written at midnight: read again half a minute later.
  const second = dayFolders()
  second.put('2026-11-19', '{ "provider": "claude", "fork')
  expect(runningDay({ root: second.root, now, app })).toBeNull()
  second.put('2026-11-19', running)
  expect(runningDay({ root: second.root, now: later(30), app })?.session).toBe(SID)
  // Between two conversations it has no session for a moment: found again with the next one at once.
  second.put('2026-11-19', { ...running, fork_session: null })
  expect(runningDay({ root: second.root, now: later(32), app })).toBeNull()
  second.put('2026-11-19', { ...running, fork_session: 'next', rotated_from: [SID] })
  expect(runningDay({ root: second.root, now: later(34), app })?.session).toBe('next')

  // The same at the first look past midnight.
  const third = dayFolders()
  third.put('2026-11-18', { ...running, ended_at: 1 })
  third.put('2026-11-19', { ...running, fork_session: null })
  expect(runningDay({ root: third.root, now, app })).toBeNull()
  third.put('2026-11-19', running)
  expect(runningDay({ root: third.root, now: later(30), app })?.session).toBe(SID)
})

test('past midnight the Codex day, the pi day and the predecessors are of the folder found', () => {
  const app = appFile(evening)
  const codex = dayFolders()
  codex.put('2026-11-17', { ...running, fork_session: 'a' })
  codex.put('2026-11-18', { ...running, fork_session: 'c', rotated_from: ['b'], ended_at: 1 })
  codex.put('2026-11-19', { ...running, provider: 'codex', rotated_from: ['d'] })
  const look = { root: codex.root, now, app }
  expect(runningCodexDay(SID.toUpperCase(), { ...look, disabled: false })?.folder).toBe(join(codex.root, '2026-11-19'))
  expect(runningCodexDay(SID, { ...look, disabled: true })).toBeNull()
  expect(currentPiDay(look)).toBeNull()
  expect(dayPredecessors(SID, look)).toEqual(['a', 'b', 'c', 'd'])
  // The next day runs: the one that never got ended_at is among those it follows on from.
  codex.put('2026-11-20', { ...running, fork_session: 'next' })
  expect(dayPredecessors('next', look)).toEqual(['a', 'b', 'c', 'd', SID])

  const pi = dayFolders()
  pi.put('2026-11-19', { ...running, provider: 'pi', cwd: '/work', name: 'work-p0' })
  expect(currentPiDay({ root: pi.root, now, app })).toEqual({ session: SID, cwd: '/work', name: 'work-p0' })
  expect(runningDay({ root: pi.root, now, app })).toBeNull()
})

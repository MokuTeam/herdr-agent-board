import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SYNTHETIC_FROM_KEYS } from '../../src/core/db-rekey.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

// Messages that wait behind unsent text in a session's input box (#1327): the wait keeps which text
// it is and since when, the card says so after a while, and the senders are told once. The board
// types nothing into that box meanwhile.

const dirOf = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')
type Stored = Record<string, unknown> & { why?: string; held?: boolean; told?: number; draftId?: string }
const put = (box: Sandbox, entry: Record<string, unknown>): void => {
  mkdirSync(dirOf(box), { recursive: true })
  writeFileSync(
    join(dirOf(box), `${entry.id}.json`),
    JSON.stringify({ key: 's1', name: 'Target', created: Date.now(), ...entry }),
  )
}
const read = (box: Sandbox, id: string): Stored | null =>
  existsSync(join(dirOf(box), `${id}.json`)) ? JSON.parse(readFileSync(join(dirOf(box), `${id}.json`), 'utf8')) : null
const all = (box: Sandbox): Stored[] =>
  existsSync(dirOf(box))
    ? readdirSync(dirOf(box))
        .filter(n => /^[0-9a-z]+\.json$/.test(n))
        .map(n => JSON.parse(readFileSync(join(dirOf(box), n), 'utf8')) as Stored)
    : []
const prompts = (box: Sandbox, pane: string): string[] =>
  box
    .calls()
    .filter(a => a[1] === 'prompt' && a[2] === pane)
    .map(a => a[3] as string)
const typedInto = (box: Sandbox, pane: string): string[][] =>
  box.calls().filter(a => ['prompt', 'send-keys', 'send-text'].includes(a[1] ?? '') && a[2] === pane)

const RULE = '─'.repeat(40)
const screen = (typed = ''): string => ['● done', RULE, `❯ ${typed}`, RULE, '  ⏵⏵ bypass permissions on'].join('\n')

/** The target s1 (pane p1) with `status` and `typed` in its box; the sender s2 (pane p2), idle and empty. */
function herdrWith(
  box: Sandbox,
  status: string,
  typed: string,
  over: { read?: Record<string, unknown>; got?: string } = {},
): void {
  const pane = (id: string, session: string, st: string) => ({
    pane_id: id,
    agent: 'claude',
    agent_session: { value: session },
    agent_status: st,
    cwd: box.dir,
  })
  box.state({
    'api snapshot': {
      result: { snapshot: { panes: [pane('p1', 's1', status), pane('p2', 's2', 'idle')], tabs: [], workspaces: [] } },
    },
    'agent get p1': {
      result: { agent: { agent: 'claude', agent_status: over.got ?? status, agent_session: { value: 's1' } } },
    },
    'agent get p2': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: 's2' } } } },
    'agent read p1': over.read ?? { text: screen(typed) },
    'agent read p2': { text: screen() },
    'agent prompt': { result: {} },
  })
}

async function scheduler(
  box: Sandbox,
  heldMs = 700,
  env: Record<string, string> = {},
  cfg: Record<string, unknown> = {},
) {
  const proc = box.run(
    'scheduler',
    { categories: [{ id: 'other', title: 'Other', color: 'gray' }], wakeUrl: null, scheduleTickSec: 0.2, ...cfg },
    { BOARD_HELD_PROMPT_MS: String(heldMs), ...env },
  )
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  return proc
}

const due = Date.now() - 1000
const from = { key: 's2', name: 'Sender' }
const message = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  text: `message ${id}`,
  at: due,
  next: due,
  idle: true,
  from,
  ...extra,
})

test('the same unsent text for long enough: flagged held, the sender told once, nothing typed into its box', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('aaaa01'))
  put(box, message('aaaa02'))
  await scheduler(box)
  await until(() => read(box, 'aaaa01')?.why === 'draft' && read(box, 'aaaa01')?.held === false)
  const first = read(box, 'aaaa01') as Stored
  expect(typeof first.draftId).toBe('string')
  expect(String(first.draftId)).not.toContain('half a thought')
  // Held after the wait it was set to; both entries behind the same text, with the one since.
  await until(() => read(box, 'aaaa01')?.held === true && read(box, 'aaaa02')?.held === true)
  expect(read(box, 'aaaa02')?.draftId).toBe(first.draftId)
  expect(read(box, 'aaaa02')?.draftSince).toBe(first.draftSince)
  // One line for the sender, for both messages; marked told so it is not made again.
  await until(() => prompts(box, 'p2').length === 1)
  const [told] = prompts(box, 'p2')
  expect(told).toStartWith('[board reminder] Your 2 messages to p1 wait: its input box has held the same unsent text')
  expect(told).toContain('The board does not clear or send that text')
  expect(read(box, 'aaaa01')?.told).toBeNumber()
  expect(read(box, 'aaaa02')?.told).toBeNumber()
  await Bun.sleep(800)
  expect(prompts(box, 'p2')).toHaveLength(1)
  // The box with the unsent text got nothing: no prompt, no key, no text.
  expect(typedInto(box, 'p1')).toEqual([])
  expect(all(box).filter(e => e.key === 's1')).toHaveLength(2)
})

test('another text in the box starts the count again', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'first thought')
  put(box, message('bbbb01'))
  await scheduler(box, 60_000)
  await until(() => read(box, 'bbbb01')?.draftId !== undefined)
  const before = read(box, 'bbbb01') as Stored
  herdrWith(box, 'done', 'a different thought')
  await until(() => read(box, 'bbbb01')?.draftId !== before.draftId)
  const after = read(box, 'bbbb01') as Stored
  expect(after.draftSince as number).toBeGreaterThan(before.draftSince as number)
  expect(after.held).toBe(false)
})

test('the box emptied: the waiting message goes in, nothing was held against anyone', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('cccc01'))
  await scheduler(box, 60_000)
  await until(() => read(box, 'cccc01')?.why === 'draft')
  herdrWith(box, 'done', '')
  await until(() => prompts(box, 'p1').length === 1)
  expect(prompts(box, 'p1')[0]).toContain('message cccc01')
  expect(prompts(box, 'p2')).toEqual([])
})

test('a session at work is not called stuck, and nobody is told', async () => {
  const box = await sandbox()
  herdrWith(box, 'working', 'half a thought')
  put(box, message('dddd01', { idle: false }))
  await scheduler(box, 300)
  await until(() => read(box, 'dddd01')?.why === 'draft')
  await Bun.sleep(900)
  expect(read(box, 'dddd01')?.held).toBe(false)
  expect(prompts(box, 'p2')).toEqual([])
})

test("an entry with no one to tell (the owner's, a session's own) is flagged held and told to no one", async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('eeee01', { from: undefined, by: 'user' }))
  put(box, message('eeee02', { from: { key: 's1', name: 'Target' } }))
  await scheduler(box, 300)
  await until(() => read(box, 'eeee01')?.held === true && read(box, 'eeee02')?.held === true)
  await Bun.sleep(600)
  expect(prompts(box, 'p2')).toEqual([])
  expect(prompts(box, 'p1')).toEqual([])
  expect(read(box, 'eeee01')?.told).toBeUndefined()
})

test("the board's own lines (threads, watch and the like) have no one to tell: nothing is queued for them (#1408)", async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  const own = [...SYNTHETIC_FROM_KEYS]
  expect(own).toContain('threads')
  own.forEach((key, i) => {
    put(box, message(`d4d4d${i}`, { from: { key, name: key } }))
  })
  // Beside them a session, and one on a device that is away: both are told, the second one later.
  put(box, message('e5e5e1'))
  put(box, message('e5e5e2', { from: { key: '@laptop:s9', name: 'Far' } }))
  await scheduler(box, 300)
  await until(() => prompts(box, 'p2').length === 1)
  await until(() => own.every((_, i) => read(box, `d4d4d${i}`)?.held === true))
  await Bun.sleep(600)
  expect(
    all(box)
      .filter(e => e.key !== 's1')
      .map(e => e.key),
  ).toEqual(['@laptop:s9'])
  expect(own.map((_, i) => read(box, `d4d4d${i}`)?.told)).toEqual(own.map(() => undefined))
  expect(typedInto(box, 'p1')).toEqual([])
})

test('a ping from a thread held by unsent text: whoever wrote the post is told once, the owner and thread news nobody (#1782)', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  const threads = { key: 'threads', name: 'threads' }
  put(box, message('dede01', { by: 'threads-notify', from: threads, pinger: from }))
  put(box, message('dede02', { by: 'threads-notify', from: threads, pinger: from }))
  put(box, message('dede03', { by: 'threads-notify', from: threads }))
  put(box, message('dede04', { by: 'threads', from: threads }))
  await scheduler(box, 300)
  await until(() => prompts(box, 'p2').length === 1)
  expect(prompts(box, 'p2')[0]).toStartWith('[board reminder] Your 2 messages to p1 wait')
  await Bun.sleep(600)
  expect(prompts(box, 'p2')).toHaveLength(1)
  expect(all(box).filter(e => e.key !== 's1')).toEqual([])
  expect(['dede03', 'dede04'].map(id => read(box, id)?.told)).toEqual([undefined, undefined])
  expect(typedInto(box, 'p1')).toEqual([])
})

test('a sender already told for this text is not told again for its later message', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('ffff01'))
  await scheduler(box, 300)
  await until(() => prompts(box, 'p2').length === 1)
  put(box, message('ffff02'))
  await until(() => read(box, 'ffff02')?.held === true && typeof read(box, 'ffff02')?.told === 'number')
  await Bun.sleep(600)
  expect(prompts(box, 'p2')).toHaveLength(1)
  expect(typedInto(box, 'p1')).toEqual([])
})

test('a wait that is no longer behind the text forgets it: the session works again', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('a1a1a1'))
  await scheduler(box, 60_000)
  await until(() => read(box, 'a1a1a1')?.draftId !== undefined)
  // The board's list still says done, the session itself says it works: the send is refused as busy.
  herdrWith(box, 'done', '', { got: 'working' })
  await until(() => read(box, 'a1a1a1')?.why === 'busy')
  const waiting = read(box, 'a1a1a1') as Stored
  expect(waiting.draftId).toBeUndefined()
  expect(waiting.draftSince).toBeUndefined()
  expect(waiting.held).toBeUndefined()
})

test('a message with a picture typed in with its Enter unconfirmed counts as typed: gone from the queue, never typed again', async () => {
  const box = await sandbox()
  const png = '/home/me/uploads/2026-12-17/113401-screenshot-153400.png'
  // The box is empty for the check before typing, then shows the message with its picture as a mark.
  herdrWith(box, 'done', '', {
    read: { seq: [{ text: screen() }, { text: screen('[board reminder] see [Image #1]') }] },
  })
  put(box, message('b2b2b2', { text: `see ${png}`, from: undefined, by: 'user' }))
  await scheduler(box, 60_000, { BOARD_TEST_PACE: '0.02' })
  await until(() => read(box, 'b2b2b2') === null)
  expect(prompts(box, 'p1')).toHaveLength(1)
  await Bun.sleep(800)
  expect(prompts(box, 'p1')).toHaveLength(1)
})

test('unsent text past the wait of a stuck session (#1389): the sender hears of it from the line above alone', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  put(box, message('d4d4d4', { from: { key: 's3', name: 'Off the board' } }))
  put(box, message('d5d5d5'))
  const proc = box.run(
    'scheduler',
    {
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      wakeUrl: null,
      wake: { enabled: false },
      scheduleTickSec: 0.2,
    },
    { BOARD_HELD_PROMPT_MS: '1500', BOARD_STUCK_MS: '400' },
  )
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  await until(() => prompts(box, 'p2').length === 1)
  await Bun.sleep(600)
  expect(prompts(box, 'p2')).toHaveLength(1)
  expect(prompts(box, 'p2')[0]).toContain('its input box has held the same unsent text')
  expect(read(box, 'd5d5d5')).toMatchObject({ stuck: true, stuckWhy: 'draft' })
})

test('a ping behind unsent text by the session picked in Settings: one line, also with thread news beside it (#1782)', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'half a thought')
  const threads = { key: 'threads', name: 'threads' }
  put(box, message('d7d7d1', { by: 'threads-notify', from: threads, pinger: from }))
  put(box, message('d7d7d2', { by: 'threads', from: threads }))
  await scheduler(box, 300, { BOARD_STUCK_MS: '1500' }, { wake: { enabled: false, alertTo: from } })
  await until(() => prompts(box, 'p2').length === 1)
  await until(() => read(box, 'd7d7d1')?.stuck === true)
  await Bun.sleep(600)
  expect(prompts(box, 'p2')).toHaveLength(1)
  expect(prompts(box, 'p2')[0]).toContain('its input box has held the same unsent text')
  expect(read(box, 'd7d7d1')?.stuckTold).toEqual(['s2'])
})

test('another text in the box is another stretch: the sender is told again for it', async () => {
  const box = await sandbox()
  herdrWith(box, 'done', 'first thought')
  put(box, message('c3c3c3'))
  await scheduler(box, 300)
  await until(() => prompts(box, 'p2').length === 1)
  herdrWith(box, 'done', 'a different thought')
  await until(() => prompts(box, 'p2').length === 2)
  expect(prompts(box, 'p2')[1]).toContain('wait')
  expect(typedInto(box, 'p1')).toEqual([])
})

test('a Codex that asks whether to update holds its messages: the sender is told once, nothing is typed into it (#1342)', async () => {
  const box = await sandbox()
  const shown = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
  const codex = { pane_id: 'p1', terminal_id: 'term_1', agent: 'codex', agent_status: 'blocked', cwd: box.dir }
  const sender = { pane_id: 'p2', agent: 'claude', agent_session: { value: 's2' }, agent_status: 'idle', cwd: box.dir }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [codex, sender], tabs: [], workspaces: [] } } },
    'agent get p1': { result: { agent: codex } },
    'agent get p2': { result: { agent: sender } },
    'pane get p1': { result: { pane: codex } },
    'pane process-info --pane p1': {
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex'] }] } },
    },
    'agent read p1': { text: shown },
    'agent read p2': { text: screen() },
    'agent prompt': { result: {} },
  })
  put(box, message('d4d4d4', { key: 'pane-p1', pane: 'p1', codexRun: '11@term_1' }))
  await scheduler(box, 300, { BOARD_STUCK_MS: '600' })
  await until(() => prompts(box, 'p2').length === 1)
  expect(prompts(box, 'p2')[0]).toContain('Your 1 message to p1 waits: its Codex has been asking')
  expect(prompts(box, 'p2')[0]).toContain('whether to update')
  expect(read(box, 'd4d4d4')).toMatchObject({ why: 'dialog', held: true })
  await Bun.sleep(800)
  expect(prompts(box, 'p2')).toHaveLength(1)
  expect(typedInto(box, 'p1')).toEqual([])
})

const NAMED = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5c'
/** A Codex in pane p1, idle at its empty input box, as process 11 of terminal term_1; the sender s2 in pane p2. */
function freshCodex(box: Sandbox, session?: string, agent_status = 'idle', over: Record<string, unknown> = {}): void {
  const codex = {
    pane_id: 'p1',
    terminal_id: 'term_1',
    agent: 'codex',
    agent_status,
    cwd: box.dir,
    ...(session && { agent_session: { value: session } }),
  }
  const sender = { pane_id: 'p2', agent: 'claude', agent_session: { value: 's2' }, agent_status: 'idle', cwd: box.dir }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [codex, sender], tabs: [], workspaces: [] } } },
    'agent get p1': { result: { agent: codex } },
    'agent get p2': { result: { agent: sender } },
    'pane get p1': { result: { pane: codex } },
    'pane process-info --pane p1': {
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex'] }] } },
    },
    'agent read p1': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  GPT-6.1-Sol low · /work/Acme · Helper' },
    'agent read p2': { text: screen() },
    'agent prompt': { result: {} },
    ...over,
  })
}
const logged = (box: Sandbox): Record<string, unknown>[] =>
  existsSync(join(dirOf(box), 'log.jsonl'))
    ? readFileSync(join(dirOf(box), 'log.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []

for (const [name, codexRun, session] of [
  ['another terminal took its pane', '11@term_0', undefined],
  ['another one was started in the same shell', '7@term_1', undefined],
  ['another one there has a session already', '7@term_1', NAMED],
] as const) {
  test(`a message for a Codex that is gone is not typed into the one in its pane: ${name} (#1342)`, async () => {
    const box = await sandbox()
    freshCodex(box, session)
    put(box, message('e5e5e5', { key: 'pane-p1', name: 'Первый 100%', pane: 'p1', cwd: box.dir, codexRun }))
    await scheduler(box)
    await until(() => prompts(box, 'p2').length === 1)
    expect(prompts(box, 'p2')[0]).toContain('Your message to Первый 100% was not delivered')
    expect(prompts(box, 'p2')[0]).toContain('message e5e5e5')
    expect(read(box, 'e5e5e5')).toBeNull()
    expect(logged(box).find(l => l.id === 'e5e5e5')).toMatchObject({ result: 'missed', why: 'gone' })
    await Bun.sleep(600)
    expect(prompts(box, 'p2')).toHaveLength(1)
    expect(typedInto(box, 'p1')).toEqual([])
  })
}

for (const [name, over, why, told] of [
  ['herdr never says which one runs there', { 'pane process-info --pane p1': { result: {} } }, 'journal', 1],
  ['it is at work all that time', {}, 'busy', 0],
] as const) {
  test(`a message for one Codex runs out of time, and the sender hears it when the board could not reach it: ${name} (#1342)`, async () => {
    const box = await sandbox()
    freshCodex(box, undefined, told ? 'idle' : 'working', over)
    put(box, message('b8b8b8', { key: 'pane-p1', name: 'p1', pane: 'p1', cwd: box.dir, codexRun: '11@term_1' }))
    // Past the wait of a stuck session (#1389), and with its sender picked to hear of one: still one line for it.
    await scheduler(
      box,
      60_000,
      { BOARD_STUCK_MS: '400' },
      { scheduleWaitMin: 0.03, wake: { enabled: false, alertTo: from } },
    )
    await until(() => logged(box).some(l => l.id === 'b8b8b8'))
    expect(logged(box).find(l => l.id === 'b8b8b8')).toMatchObject({ result: 'missed' })
    expect(logged(box).find(l => l.id === 'b8b8b8')?.why).toContain(why)
    if (told) await until(() => prompts(box, 'p2').length === told)
    await Bun.sleep(600)
    expect(prompts(box, 'p2').filter(p => p.includes('Your message to p1 was not delivered'))).toHaveLength(told)
    expect(prompts(box, 'p2')).toHaveLength(told)
    expect(typedInto(box, 'p1')).toEqual([])
  })
}

test('a message that does not say which Codex it is for waits, and is not typed into one with no session (#1342)', async () => {
  const box = await sandbox()
  freshCodex(box)
  put(box, message('f6f6f6', { key: 'pane-p1', pane: 'p1', cwd: box.dir }))
  await scheduler(box)
  await until(() => !!read(box, 'f6f6f6')?.why)
  await Bun.sleep(600)
  expect(read(box, 'f6f6f6')?.why).toContain('journal')
  expect(typedInto(box, 'p1')).toEqual([])
})

const R_KEY = { 'pane send-keys p1': { result: {} } }
/** The Codex NAMED in pane p1 on its lock screen, with a rollout. */
function lockedCodex(box: Sandbox): void {
  const locked = {
    text: [
      '  🔒  This conversation is open in another app                                                         r to retry',
      '      Close it there and press R to continue here.',
      '   r retry   f fork   ←/esc command center   ^c/q exit   ^t transcript',
    ].join('\n'),
  }
  const day = join(box.env.USERPROFILE as string, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(day, { recursive: true })
  const meta = { type: 'session_meta', payload: { id: NAMED, cwd: box.dir } }
  writeFileSync(join(day, `rollout-2026-12-20T09-00-00-${NAMED}.jsonl`), `${JSON.stringify(meta)}\n`)
  freshCodex(box, NAMED, 'idle', { ...R_KEY, 'agent read p1': locked, 'pane read p1': locked })
}

test('a reminder for a Codex on its lock screen waits, and goes in once the session is free (#1622)', async () => {
  const box = await sandbox()
  lockedCodex(box)
  put(box, message('b8b8b8', { key: NAMED, name: 'p1', text: 'fix the parser' }))
  await scheduler(box, 700, { BOARD_TEST_PACE: '0.02' })
  // Tried again and again, and each time only the key that looks again went in.
  await until(() => typedInto(box, 'p1').length >= 2 && read(box, 'b8b8b8')?.why === 'dialog')
  expect(new Set(typedInto(box, 'p1').map(a => a.join(' ')))).toEqual(new Set(['pane send-keys p1 r']))
  freshCodex(box, NAMED, 'idle', R_KEY)
  await until(() => prompts(box, 'p1').length === 1)
  expect(prompts(box, 'p1')[0]).toContain('fix the parser')
})

test('a board that stops right after the r delivers that reminder when it is back (#1622)', async () => {
  const box = await sandbox()
  lockedCodex(box)
  put(box, message('b9b9b9', { key: NAMED, name: 'p1', text: 'fix the parser' }))
  // One try, a second before the board stops: far from the next one.
  const first = await scheduler(box, 700, {}, { scheduleTickSec: 5 })
  await until(() => typedInto(box, 'p1').length === 1)
  await Bun.sleep(1000)
  first.kill()
  await first.exited
  expect(typedInto(box, 'p1')).toEqual([['pane', 'send-keys', 'p1', 'r']])
  freshCodex(box, NAMED)
  await scheduler(box)
  await until(() => prompts(box, 'p1').length === 1)
  expect(prompts(box, 'p1')[0]).toContain('fix the parser')
})

test('a message for a Codex named by its first prompt since goes to its session (#1342)', async () => {
  const box = await sandbox()
  freshCodex(box, NAMED)
  put(box, message('a7a7a7', { key: 'pane-p1', name: 'p1', pane: 'p1', cwd: box.dir, codexRun: '7,11@term_1' }))
  await scheduler(box)
  await until(() => read(box, 'a7a7a7')?.key === NAMED)
  expect(read(box, 'a7a7a7')).not.toHaveProperty('codexRun')
  expect(read(box, 'a7a7a7')).not.toHaveProperty('movedFrom')
  expect(prompts(box, 'p2')).toEqual([])
})

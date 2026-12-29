import { Database } from 'bun:sqlite'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import { AGY_SCHEMA } from '../../src/core/agy-conversation.ts'
import { encodeStep, STEP_COLUMNS, userInputStep } from '../../src/core/agy-steps.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(12_000)
const sid = 'a0a00000-0000-4000-8000-000000000001'
const pane = 'p1'
const text = 'Please verify the current version 100%'
const tail = 'current version 100%'
const boxAt = (draft = '') => ({ text: ['────────────', `> ${draft}`, '────────────', '? for shortcuts'].join('\n') })
const agent = (status = 'idle', session = sid) => ({
  result: { agent: { pane_id: pane, agent: 'agy', agent_status: status, agent_session: { value: session } } },
})
const after = (command: string, reply: unknown) => ({
  ...agent(),
  until: [command],
  // biome-ignore lint/suspicious/noThenProperty: fake herdr transition
  then: reply,
})
const env = { BOARD_TEST_PACE: '0.02', BOARD_AGY_DELIVERY_MS: '1200' }
const item = { pane, session: sid, agent: 'agy', name: 'Test' }
function fixture(box: Sandbox, reads: unknown[], get: unknown = agent(), prompt: unknown = { result: {} }) {
  box.state({
    'api snapshot': { result: { snapshot: { panes: [agent().result.agent], tabs: [], workspaces: [] } } },
    'agent get': get,
    'agent read': { seq: reads },
    'agent prompt': prompt,
    'agent send-keys': { result: {} },
    'pane send-text': { result: {} },
  })
}
const writes = (box: Sandbox) =>
  box
    .calls()
    .filter(c => ['prompt', 'send-keys', 'send-text'].includes(c[1] ?? ''))
    .map(c => c[3])
const send = (box: Sandbox, opts = {}, extra = {}) =>
  box.run('send', { item, text, cfg: { language: 'en' }, opts }, { ...env, ...extra }).exited.then(out => {
    expect(out.code, out.stderr).toBe(0)
    return JSON.parse(out.stdout)
  })

test('a wake with no stable box times out without typing', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), { text: 'loading' }])
  expect(await send(box, { woken: true }, { BOARD_AGY_READY_MS: '300' })).toMatchObject({ ok: false, dialog: true })
  expect(writes(box)).toEqual([])
})

test('already awake, a full unsent line gets Enter once and a fresh working state confirms it', async () => {
  const box = await sandbox()
  fixture(
    box,
    [boxAt(), boxAt(text.replace('current version', 'current\n  version'))],
    after('agent send-keys', agent('working')),
    { code: 'agent_prompt_stalled', error: 'stalled' },
  )
  expect(await send(box)).toEqual({ ok: true })
  expect(writes(box)).toEqual([text, 'enter'])
})

test('only our stable suffix is cleared and the prompt retried once after the empty box returns', async () => {
  const box = await sandbox()
  fixture(
    box,
    [boxAt(), boxAt(tail), boxAt(tail), boxAt(tail), boxAt(), boxAt(text)],
    after('agent send-keys p1 enter', agent('working')),
  )
  expect(await send(box)).toEqual({ ok: true })
  expect(writes(box)).toEqual([text, 'ctrl+u', text, 'enter'])
})

test('an interrupted clear never appends to a new draft', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), boxAt(tail), boxAt(tail), boxAt(tail), boxAt('different draft')])
  expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
  expect(writes(box)).toEqual([text, 'ctrl+u'])
})

test('a draft blocks even a direct send', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(tail)])
  expect(await send(box)).toMatchObject({ ok: false, draft: true })
  expect(writes(box)).toEqual([])
})

for (const [why, reads] of [
  ['a vanished prompt', [boxAt(), boxAt(tail)]],
  ['a short ambiguous fragment', [boxAt('100%')]],
  ['an edited suffix', [boxAt(tail), boxAt(tail), boxAt('different draft')]],
  ['an edited full prompt', [boxAt(text), boxAt(text), boxAt(`${text}!`)]],
  ['an unreadable screen', [{ text: 'loading' }, boxAt(tail)]],
] as const) {
  test(`${why} is not cleared, submitted or retyped`, async () => {
    const box = await sandbox()
    fixture(box, [boxAt(), ...reads])
    expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
    expect(writes(box)).toEqual([text])
  })
}

test('a short turn is confirmed by a new matching native input even on a stalled RPC', async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'conversations')
  mkdirSync(dir)
  using db = new Database(join(dir, `${sid}.db`))
  for (const sql of AGY_SCHEMA) db.run(sql)
  db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [sid])
  function add(idx: number, at: number, message: string) {
    const row = encodeStep(userInputStep(idx, at, newAgyIds(), message))
    db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`).run(
      ...STEP_COLUMNS.map(col => row[col]),
    )
  }
  add(0, Date.now() - 60_000, text)
  fixture(box, [boxAt()], agent(), { error: 'agent_prompt_stalled' })
  const home = { ANTIGRAVITY_APP_DATA_DIR: box.dir }
  expect(await send(box, {}, home)).toMatchObject({ ok: false, deliveryUnknown: true })
  const result = send(box, {}, home)
  await until(() => writes(box).length === 2)
  add(1, Date.now(), text)
  expect(await result).toEqual({ ok: true })
  expect(writes(box)).toEqual([text, text])
})

test('send anyway waits for the turn after submitting the visible line', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), boxAt(), boxAt(text)], { ...after('agent send-keys', agent('working')), ...agent('blocked') })
  expect(await send(box, { look: true, anyway: true })).toEqual({ ok: true })
  expect(writes(box)).toEqual([text, 'enter'])
  expect(box.calls().at(-1)?.slice(0, 2)).toEqual(['agent', 'get'])
})

test('a working session before the prompt is not evidence of a new turn', async () => {
  const box = await sandbox()
  fixture(box, [boxAt()], agent('working'))
  expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
  expect(writes(box)).toEqual([text])
})

test('a lost response with text in the box never gets replayed', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), boxAt(text)], agent(), { error: 'response lost' })
  expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
  expect(writes(box)).toEqual([text])
})

test('a lost Enter still needs a receipt and is retried only once', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), boxAt(text)])
  expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
  expect(writes(box)).toEqual([text, 'enter'])
})

test('a replacement session never gets recovery keys', async () => {
  const box = await sandbox()
  fixture(box, [boxAt(), boxAt(tail)], after('agent prompt', agent('working', 'replacement')))
  expect(await send(box)).toMatchObject({ ok: false, deliveryUnknown: true })
  expect(writes(box)).toEqual([text])
})

test('a scheduler interrupted at the prompt cannot replay it after a restart', async () => {
  const box = await sandbox()
  fixture(box, [boxAt()], agent(), { waitFor: join(box.dir, 'pending') })
  const dir = join(dirname(box.cards), 'schedule')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'affe02.json')
  const log = join(dir, 'log.jsonl')
  writeFileSync(file, JSON.stringify({ id: 'affe02', key: sid, text, next: Date.now() - 500 }))
  const run = () => box.run('scheduler', { scheduleTickSec: 0.15, wakeUrl: null }, env)
  const proc = run()
  await until(() => writes(box).length > 0)
  proc.kill()
  await proc.exited
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  expect(saved.why).toBe('delivery-unknown')
  saved.claim.at = 0
  writeFileSync(file, JSON.stringify(saved))
  run()
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('affe02'))
  expect(JSON.parse(readFileSync(log, 'utf8').trim()).result).toBe('delivery-unknown')
  expect(existsSync(file)).toBe(false)
  expect(writes(box)).toHaveLength(1)
})

test('an unconfirmed reminder tells its sender once and advances the cron without replay', async () => {
  const box = await sandbox()
  fixture(box, [boxAt()])
  const dir = join(dirname(box.cards), 'schedule')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'affe01.json')
  const log = join(dir, 'log.jsonl')
  const from = { key: 'sender', name: 'Sender' }
  writeFileSync(
    file,
    JSON.stringify({
      id: 'affe01',
      key: sid,
      name: 'Target',
      text,
      from,
      by: 'agent',
      next: Date.now() - 500,
      cron: '0 * * * *',
    }),
  )
  box.run('scheduler', { language: 'en', scheduleTickSec: 0.15, wakeUrl: null }, env)
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('affe01'))
  expect(JSON.parse(readFileSync(log, 'utf8').trim()).result).toBe('delivery-unknown')
  const notices = () =>
    readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
      .filter(e => e.key === from.key)
  await until(() => notices().length > 0)
  expect(notices()).toMatchObject([{ noWake: true, alert: true, text: expect.stringContaining('could not confirm') }])
  const next = JSON.parse(readFileSync(file, 'utf8'))
  expect(next.next).toBeGreaterThan(Date.now())
  expect(next.missed).toBe(1)
  expect(writes(box)).toHaveLength(1)
})

for (const kind of ['claude', 'codex', 'pi']) {
  test(`${kind} keeps its send commands`, async () => {
    const box = await sandbox()
    const prompt = 'Проверить C:\\Two words\\100% — 測試'
    box.state({
      'agent get': { result: { agent: { agent: kind, agent_session: { value: sid }, agent_status: 'idle' } } },
      'agent read': { text: kind === 'claude' ? '────────────\n❯ \n────────────' : '› ' },
      'agent prompt': { result: {} },
    })
    const out = await box.run('send', { item: { ...item, agent: kind, key: 'pane-p1' }, cfg: {}, text: prompt }).exited
    expect(JSON.parse(out.stdout)).toEqual({ ok: true })
    expect(box.calls().filter(c => c[0] === 'agent' || c[0] === 'pane')).toEqual([
      ['agent', 'get', pane],
      ...(kind === 'pi'
        ? []
        : [
            ['agent', 'read', pane, '--source', 'visible', '--ansi'],
            ['agent', 'get', pane],
          ]),
      ['agent', 'prompt', pane, prompt],
    ])
  })
}

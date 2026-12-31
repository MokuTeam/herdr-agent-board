import { Database } from 'bun:sqlite'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import { AGY_SCHEMA } from '../../src/core/agy-conversation.ts'
import { encodeStep, STEP_COLUMNS, userInputStep } from '../../src/core/agy-steps.ts'
import { serveBoard } from '../support/board-server.ts'
import { nodePair } from '../support/node-pair.ts'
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
const env = { BOARD_TEST_PACE: '0.02', BOARD_AGY_DELIVERY_MS: '1200', BOARD_AGY_SETTLE_MS: '1500' }
const item = { pane, session: sid, agent: 'agy', name: 'Test' }
function fixture(box: Sandbox, reads: unknown[] | object, get: unknown = agent(), prompt: unknown = { result: {} }) {
  box.state({
    'api snapshot': { result: { snapshot: { panes: [agent().result.agent], tabs: [], workspaces: [] } } },
    'agent get': get,
    'agent read': Array.isArray(reads) ? { seq: reads } : reads,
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

const SURVEY = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip']
const surveyAt = (draft = '', lines = SURVEY) => ({
  text: ['────────────', `> ${draft}`, '────────────', ...lines, '? for shortcuts'].join('\n'),
})
const REPLY = '26;2$y'

/** The screen until that key goes in, and what it shows then (both at once: agy-way.test.ts). */
const untilKey = (screen: object, command: string, next: object) => ({
  ...screen,
  until: [command],
  // biome-ignore lint/suspicious/noThenProperty: fake herdr transition
  then: next,
})
const SKIP = 'pane send-text p1 0'
const CLEAR = 'agent send-keys p1 ctrl+u'

for (const [why, screen, keys] of [
  ['the feedback survey', untilKey(surveyAt(), SKIP, boxAt()), ['0']],
  [
    'the survey wrapped by a narrow pane',
    untilKey(surveyAt('', [" How's the CLI experience so far?", ' Help us improve:', SURVEY[1] ?? '']), SKIP, boxAt()),
    ['0'],
  ],
  ["the end of a terminal's answer", untilKey(boxAt(REPLY), CLEAR, boxAt()), ['ctrl+u']],
] as const)
  test(`${why} is cleared and the message goes in (#1779, #1781)`, async () => {
    const box = await sandbox()
    fixture(box, screen, after('agent prompt', agent('working')))
    expect(await send(box)).toEqual({ ok: true })
    expect(writes(box)).toEqual([...keys, text])
  })

test('what does not go away is typed over by nobody (#1779, #1781)', async () => {
  for (const [screen, key, held] of [
    [boxAt(REPLY), 'ctrl+u', { draft: true }],
    [surveyAt(), '0', { dialog: true }],
  ] as const) {
    const box = await sandbox()
    fixture(box, [screen])
    expect(await send(box)).toMatchObject({ ok: false, ...held })
    expect(writes(box)).toEqual([key])
  }
})

test('text typed while the box is cleared stays there', async () => {
  const box = await sandbox()
  fixture(box, untilKey(boxAt(REPLY), CLEAR, boxAt('my own words')))
  expect(await send(box)).toMatchObject({ ok: false, draft: true })
  expect(writes(box)).toEqual(['ctrl+u'])
})

test('nothing is cleared in a box with other words, in a session at work or gone, or by a probe', async () => {
  for (const [screen, status, session, opts] of [
    [boxAt(`see ${REPLY}`), 'idle', sid, {}],
    [surveyAt('my own words'), 'idle', sid, {}],
    [boxAt(REPLY), 'working', sid, {}],
    [surveyAt(), 'working', sid, {}],
    [boxAt(REPLY), 'idle', 'replacement', {}],
    [boxAt(REPLY), 'idle', sid, { probe: true }],
    [surveyAt(), 'idle', sid, { probe: true }],
  ] as const) {
    const box = await sandbox()
    fixture(box, [screen], agent(status, session))
    expect(await send(box, opts)).toMatchObject({ ok: false })
    expect(writes(box)).toEqual([])
  }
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

function conversation(box: Sandbox) {
  const dir = join(box.dir, 'conversations')
  mkdirSync(dir)
  const db = new Database(join(dir, `${sid}.db`))
  for (const sql of AGY_SCHEMA) db.run(sql)
  db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [sid])
  function add(idx: number, at: number, message: string) {
    const row = encodeStep(userInputStep(idx, at, newAgyIds(), message))
    db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`).run(
      ...STEP_COLUMNS.map(col => row[col]),
    )
  }
  return { add, [Symbol.dispose]: () => db.close() }
}

test('a short turn is confirmed by a new matching native input even on a stalled RPC', async () => {
  const box = await sandbox()
  using history = conversation(box)
  const { add } = history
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

test.each(['page', 'idle', 'refused', 'scheduled'])(
  'agy message endpoint while a turn may be running (%s)',
  async mode => {
    const box = await sandbox()
    const live = agent(mode === 'idle' ? 'idle' : 'working')
    fixture(box, [boxAt()], live, mode === 'refused' ? { error: 'response lost' } : { result: {} })
    const { url } = await serveBoard(box, { language: 'en' }, { ...env, BOARD_AGY_DELIVERY_MS: '350' })
    await until(async () =>
      (await (await fetch(`${url}/api/board`)).json()).items?.some((i: typeof item) => i.session === sid),
    )
    const post = () =>
      fetch(`${url}/api/session/${sid}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({
          session: sid,
          text,
          requestId: 'same-request',
          ...(mode === 'scheduled' && { holdAtLimit: true }),
        }),
      })
    const res = await post()
    const body = await res.json()
    if (mode === 'page') {
      expect(res.status).toBe(200)
      expect(body.ok).toBe(true)
      expect(body.agyDeliveryConfirmed).toBeUndefined()
      const calls = box.calls()
      expect(
        calls.slice(calls.findIndex(c => c[1] === 'prompt') + 1).filter(c => c[0] === 'agent' && c[1] === 'get'),
      ).toEqual([])
    } else expect(body).toMatchObject({ ok: false, deliveryUnknown: true })
    expect(await (await post()).json()).toEqual(body)
    expect(writes(box)).toEqual([text])
  },
)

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

test.each(['working', 'idle', 'node'])('late agy input counts once after the initial window (%s)', async mode => {
  const status = mode === 'idle' ? 'idle' : 'working'
  const live = agent(status)
  const timing = { ...env, BOARD_AGY_DELIVERY_MS: '200', BOARD_AGY_SETTLE_MS: mode === 'idle' ? '5000' : '500' }
  const pair =
    mode === 'node'
      ? await nodePair({
          panes: () => [live.result.agent],
          masterPanes: () => [],
          masterCfg: { scheduleTickSec: 0.15 },
          masterEnv: timing,
          nodeEnv: () => timing,
          nodeSetup: (_id, box) => {
            box.env.ANTIGRAVITY_APP_DATA_DIR = box.dir
          },
        })
      : null
  const node = pair?.nodes[0]
  const box = node?.box ?? (await sandbox())
  const master = pair?.master.box ?? box
  const key = node ? `@${node.id}:${sid}` : sid
  using history = conversation(box)
  box.state({
    'api snapshot': { result: { snapshot: { panes: [live.result.agent], tabs: [], workspaces: [] } } },
    'agent get': live,
    'agent read': boxAt(),
    'agent prompt': { result: {} },
  })
  if (node && pair) await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const dir = join(dirname(master.cards), 'schedule')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'affe05.json')
  const log = join(dir, 'log.jsonl')
  const from = { key: 'sender', name: 'Sender' }
  writeFileSync(
    file,
    JSON.stringify({ id: 'affe05', key, text, from, by: 'agent', next: Date.now() - 500, cron: '0 * * * *' }),
  )
  if (!node)
    box.run('scheduler', { scheduleTickSec: 0.15, wakeUrl: null }, { ...timing, ANTIGRAVITY_APP_DATA_DIR: box.dir })
  await until(() => writes(box).length > 0)
  const prompt = String(writes(box)[0])
  history.add(0, Date.now() - 60_000, prompt)
  history.add(1, Date.now(), 'different input')
  await Bun.sleep(1050)
  expect(existsSync(log)).toBe(false)
  expect(readdirSync(dir).filter(f => f.endsWith('.json'))).toEqual(['affe05.json'])
  expect(JSON.parse(readFileSync(file, 'utf8')).why).toBe('delivery-unknown')
  history.add(2, Date.now(), prompt)
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('affe05'))
  expect(JSON.parse(readFileSync(log, 'utf8').trim()).result).toBe('sent')
  const next = JSON.parse(readFileSync(file, 'utf8'))
  expect(next.next).toBeGreaterThan(Date.now())
  expect(next.runs).toBe(1)
  expect(next.missed).toBeUndefined()
  expect(writes(box)).toEqual([prompt])
})

test('one late agy input cannot settle two identical reminders', async () => {
  const box = await sandbox()
  using history = conversation(box)
  fixture(box, [boxAt()])
  const dir = join(dirname(box.cards), 'schedule')
  mkdirSync(dir, { recursive: true })
  const put = (id: string) =>
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, key: sid, text, next: Date.now() - 500 }))
  const log = join(dir, 'log.jsonl')
  put('affe06')
  box.run(
    'scheduler',
    { scheduleTickSec: 0.15, wakeUrl: null },
    {
      ...env,
      BOARD_AGY_DELIVERY_MS: '200',
      BOARD_AGY_SETTLE_MS: '2500',
      ANTIGRAVITY_APP_DATA_DIR: box.dir,
    },
  )
  await until(() => writes(box).length === 1)
  put('affe07')
  await until(() => writes(box).length === 2)
  const prompt = String(writes(box)[1])
  history.add(0, Date.now(), prompt)
  await until(() => existsSync(log) && readFileSync(log, 'utf8').trim().split('\n').length === 2)
  const runs = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  expect(runs).toMatchObject([
    { id: 'affe07', result: 'sent' },
    { id: 'affe06', result: 'delivery-unknown' },
  ])
  expect(writes(box)).toEqual([prompt, prompt])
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

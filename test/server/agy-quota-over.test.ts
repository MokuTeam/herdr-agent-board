// An agy quota stop whose session goes on with another model (#1791): the mark ends with the next answer
// or with the model's quota, a later stop in the same turn marks it again, and whoever sent a message
// refused meanwhile hears of it.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import { AGY_SCHEMA } from '../../src/core/agy-conversation.ts'
import {
  type AgyStep,
  encodeStep,
  plannerStep,
  STEP,
  STEP_COLUMNS,
  STEP_STATUS,
  userInputStep,
} from '../../src/core/agy-steps.ts'
import { messageField, stringField, varintField } from '../../src/core/protobuf.ts'
import type { Item } from '../../src/core/types.ts'
import { serveBoard } from '../support/board-server.ts'
import { sandbox, until } from '../support/sandbox.ts'

const SID = 'a0a00000-0000-4000-8000-000000000001'
const SENDER = 'b0b00000-0000-4000-8000-000000000002'
const ERROR =
  'ResourceExhausted: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 70h10m2s.'
const SCREEN = ['─'.repeat(80), '>', '─'.repeat(80), '? for shortcuts'].join('\n')

test('a quota mark ends with an answer or another quota, and a refused message is told of', async () => {
  const box = await sandbox()
  mkdirSync(box.cards, { recursive: true })
  const state = dirname(box.cards)
  const agyRoot = join(box.dir, 'agy-fixture')
  mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
  const logs = join(agyRoot, 'brain', SID, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  const models = join(state, 'agy-models')
  mkdirSync(models, { recursive: true })
  const on = (group: string) =>
    writeFileSync(join(models, `${SID}.json`), JSON.stringify({ model: `${group}-x`, group }))
  on('gemini')
  const answer = (at: number, model: string, status = 'DONE') => ({
    type: 'PLANNER_RESPONSE',
    status,
    created_at: new Date(at).toISOString(),
    model,
    content: 'Fixture answer',
  })
  const transcript = (...lines: unknown[]) =>
    writeFileSync(join(logs, 'transcript.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
  using db = new Database(join(agyRoot, 'conversations', `${SID}.db`))
  for (const sql of AGY_SCHEMA) db.run(sql)
  db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [SID])
  const ids = { ...newAgyIds(), cascade: SID }
  const put = (step: AgyStep) => {
    const row = encodeStep(step)
    db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`).run(
      ...STEP_COLUMNS.map(col => row[col]),
    )
  }
  const stop = (idx: number, at: number) =>
    put({
      ...plannerStep(idx, at, ids, '', []),
      type: STEP.ERROR_MESSAGE,
      payload: [
        varintField(1, STEP.ERROR_MESSAGE),
        varintField(4, STEP_STATUS.DONE),
        messageField(24, [stringField(3, ERROR), varintField(6, 1)]),
      ],
    })

  const pane = {
    pane_id: 'p-fixture',
    tab_id: 't-fixture',
    workspace_id: 'w-fixture',
    agent: 'agy',
    agent_status: 'idle',
    terminal_id: 'term-fixture',
    cwd: box.dir,
    agent_session: { kind: 'id', agent: 'agy', source: 'herdr:agy', value: SID },
    state_change_seq: 5,
    revision: 23,
  }
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [pane],
          agents: [pane],
          tabs: [],
          workspaces: [{ workspace_id: 'w-fixture', label: 'Fixture' }],
        },
      },
    },
    'agent get p-fixture': { result: { agent: pane } },
    'pane read p-fixture': { text: SCREEN },
    'agent read p-fixture': { text: SCREEN },
    'agent prompt p-fixture': { result: {} },
    'notification show': { result: null },
  })

  const t0 = Date.now() - 60_000
  put(userInputStep(1, t0, ids, 'fixture'))
  stop(2, t0 + 1000)
  transcript(answer(t0, 'gemini-4-neon-high'))
  // A turn whose first screen could not be read: the check at its end never runs.
  writeFileSync(
    join(box.cards, `${SID}.json`),
    JSON.stringify({
      key: SID,
      agyQuotaStep: 2,
      agyQuotaTurn: { step: 2, pane: 'p-fixture', terminal: 'term-fixture' },
    }),
  )
  const server = await serveBoard(
    box,
    { launch: { agy: 'agy' }, refreshSec: 1, scheduleTickSec: 0.2 },
    { ANTIGRAVITY_APP_DATA_DIR: agyRoot, BOARD_TEST_PACE: '0.02' },
  )
  const access = async () => {
    const { items } = (await (await fetch(`${server.url}/api/board`)).json()) as { items: Item[] }
    const item = items.find(i => i.key === SID)
    return item ? (item.lostAccess ?? null) : undefined
  }
  await until(async () => (await access())?.at === t0 + 1000)

  const schedule = join(state, 'schedule')
  mkdirSync(schedule, { recursive: true })
  const due = (id: string, more: object) =>
    writeFileSync(
      join(schedule, `${id}.json`),
      JSON.stringify({ id, key: SID, name: 'Fixture', at: 1, next: Date.now() - 500, by: 'agent', ...more }),
    )
  const entries = () =>
    readdirSync(schedule)
      .filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(readFileSync(join(schedule, f), 'utf8')))
  due('aaa111', { text: 'the lost one', from: { key: SENDER, name: 'Sender' } })
  due('aaa112', { text: 'board news', from: { key: 'threads', name: 'threads' } })
  await until(() => entries().some(e => e.key === SENDER))
  const told = entries().filter(e => e.key !== SID)
  expect(told).toHaveLength(1)
  expect(told[0]).toMatchObject({ key: SENDER, noWake: true, idle: true })
  expect(told[0].text).toContain('was not delivered and does not wait. Antigravity individual quota reached. Reset')
  expect(told[0].text).toContain('the lost one')
  const log = () => (existsSync(join(schedule, 'log.jsonl')) ? readFileSync(join(schedule, 'log.jsonl'), 'utf8') : '')
  await until(() => log().includes('aaa112'))
  expect(entries().filter(e => e.key !== SID)).toHaveLength(1)
  // The board's own line has nobody to go back to: it waits. An answer that failed ends nothing.
  due('aaa114', { text: 'a line of the board', alert: true, noWake: true, idle: true })
  transcript(answer(t0, 'gemini-4-neon-high'), answer(t0 + 1500, 'gemini-4-neon-high', 'ERROR'))
  await Bun.sleep(1500)
  expect((await access())?.at).toBe(t0 + 1000)
  expect(entries().map(e => e.id)).toContain('aaa114')
  expect(log()).not.toContain('aaa114')

  // The same turn goes on with another model, tools and all: what is sent now goes in.
  transcript(answer(t0, 'gemini-4-neon-high'), answer(t0 + 2000, 'claude-sonnet-5-5-medium'))
  await until(async () => (await access()) === null)
  due('aaa113', { text: 'goes in', by: 'user' })
  for (const text of ['goes in', 'a line of the board'])
    await until(() => box.calls().some(c => c[1] === 'prompt' && c[3]?.includes(text)), 15_000)

  // That model's quota runs out too, still in that turn.
  on('3p')
  stop(3, t0 + 3000)
  await until(async () => (await access())?.at === t0 + 3000)
  expect((await access())?.quota).toBe('3p')

  // Switch model, and no answer yet: its status line says the quota is another one. And back again.
  on('gpt')
  await until(async () => (await access()) === null)
  on('3p')
  await until(async () => (await access())?.at === t0 + 3000)
})

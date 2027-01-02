// The checks in front of the keys: services/answer.ts and the server's answer/permit route against the
// fake herdr. Every refusal must come before a key is sent.

import { spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { parseDialog } from '../../src/core/dialogs/questions.ts'
import { lang, useLanguage as setLanguage } from '../../src/core/lang.ts'
import { messageGate } from '../../src/core/message-gate.ts'
import type { Item } from '../../src/core/types.ts'
import * as answers from '../../src/services/answer.ts'
import { codexApprovalFingerprint } from '../../src/services/answer.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { inputScreen, PI_IDLE, PI_INPUT, PI_SELECT, selectScreen } from '../support/fake-pi.ts'
import { enterSandbox, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { codexTrustScreen } from '../support/trust-screen.ts'

const screen = (name: string): string =>
  readFileSync(new URL(`../support/screens/${name}.txt`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const BASH = screen('permission-bash')
const parsed = parseDialog(BASH)
if (parsed?.kind !== 'permission') throw new Error('permission-bash.txt is not a permission prompt')
const FINGERPRINT = parsed.fingerprint
// Claude's input box and no dialog: what the pane shows once a dialog is answered.
const IDLE = ['● Done.', '', '─'.repeat(60), '❯ ', '─'.repeat(60), '  ⏵⏵ manual mode on'].join('\n')
const COLOR = {
  questions: [
    {
      question: 'Which color should the test widget use?',
      header: 'Color',
      multiSelect: false,
      options: [
        { label: 'Red', description: 'A warm red, good for alerts' },
        { label: 'Green', description: 'Calm green for success states' },
        { label: 'Blue', description: 'Neutral blue, the default' },
      ],
    },
  ],
}

const QUESTION = 'Which color should the test widget use?'
const agent = (status = 'blocked', session = 's1') => ({
  result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: session } } },
})
const item = (box: Sandbox, extra: Record<string, unknown> = {}) => ({
  key: 's1',
  session: 's1',
  pane: 'p1',
  agent: 'claude',
  name: 'Probe',
  transcript: join(box.dir, 's1.jsonl'),
  ...extra,
})
const keysSent = (box: Sandbox) => box.calls().filter(a => a[1] === 'send-keys' || a[1] === 'send-text')

/** A transcript whose last call is this AskUserQuestion, answered or not. */
function transcript(path: string, id: string, answered = false) {
  const ask = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: COLOR }] },
  }
  const result = {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] },
    toolUseResult: { answers: { [QUESTION]: 'Blue' } },
  }
  writeFileSync(path, `${JSON.stringify(ask)}\n${answered ? `${JSON.stringify(result)}\n` : ''}`)
}

async function run(box: Sandbox, input: unknown) {
  const out = await box.run('answer', input).exited
  assert.equal(out.code, 0, out.stderr)
  return JSON.parse(out.stdout)
}

test('refusals come before any key: not Claude, another session, not waiting, no fresh question', async () => {
  const box = await sandbox()
  transcript(join(box.dir, 's1.jsonl'), 'toolu_1')
  box.state({ 'agent get': agent(), 'agent read': { text: screen('question-single') } })
  // Codex answers its own prompts since #426 (see below): another agent is still refused.
  const notClaude = await run(box, {
    kind: 'permit',
    item: item(box, { agent: 'opencode' }),
    body: { fingerprint: FINGERPRINT, option: 1 },
  })
  assert.match(notClaude.error, /not a Claude session/)
  const noSession = await run(box, {
    kind: 'answer',
    item: item(box, { session: null }),
    body: { toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] },
  })
  assert.equal(noSession.ok, false)
  assert.equal(box.calls().length, 0) // refused before asking herdr anything

  box.state({ 'agent get': agent('blocked', 'someone-else'), 'agent read': { text: screen('question-single') } })
  assert.match(
    (
      await run(box, {
        kind: 'answer',
        item: item(box),
        body: { toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] },
      })
    ).error,
    /another session/,
  )
  box.state({ 'agent get': agent('working'), 'agent read': { text: screen('question-single') } })
  const working = await run(box, {
    kind: 'answer',
    item: item(box),
    body: { toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] },
  })
  assert.equal(working.gone, true)
  assert.match(working.error, /no longer waits/)

  box.state({ 'agent get': agent(), 'agent read': { text: screen('question-single') } })
  const other = await run(box, {
    kind: 'answer',
    item: item(box),
    body: { toolUseId: 'toolu_older', answers: [{ options: ['Blue'] }] },
  })
  assert.equal(other.gone, true)
  assert.match(other.error, /no longer open/)
  transcript(join(box.dir, 's1.jsonl'), 'toolu_1', true)
  assert.equal(
    (
      await run(box, {
        kind: 'answer',
        item: item(box),
        body: { toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] },
      })
    ).gone,
    true,
  )
  transcript(join(box.dir, 's1.jsonl'), 'toolu_1')
  assert.match(
    (
      await run(box, {
        kind: 'answer',
        item: item(box),
        body: { toolUseId: 'toolu_1', answers: [{ options: ['Teal'] }] },
      })
    ).error,
    /every question/,
  )
  // A permission prompt that is not the one the user saw.
  box.state({ 'agent get': agent(), 'agent read': { text: screen('permission-write') } })
  const changed = await run(box, { kind: 'permit', item: item(box), body: { fingerprint: FINGERPRINT, option: 1 } })
  assert.match(changed.error, /another dialog/)
  assert.equal(changed.stopped, false)
  assert.deepEqual(keysSent(box), [])
}, 30_000)

test('an answer goes in, and counts as done once the transcript has it', async () => {
  const box = await sandbox()
  const path = join(box.dir, 's1.jsonl')
  transcript(path, 'toolu_1')
  box.state({
    'agent get': agent(),
    'agent read': { text: screen('question-single') },
    'agent send-keys': { result: null },
  })
  const running = box.run('answer', {
    kind: 'answer',
    item: item(box),
    body: { toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] },
  })
  await until(() => keysSent(box).length > 0, 10_000)
  // The screen is still the old one (a slow redraw); the transcript already has the answer.
  transcript(path, 'toolu_1', true)
  const out = await running.exited
  assert.equal(out.code, 0, out.stderr)
  assert.deepEqual(JSON.parse(out.stdout), { ok: true, answers: [{ question: QUESTION, answer: 'Blue' }] })
  assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p1', '3']])
}, 30_000)

test('a permission prompt: one key, done when the input box is back twice; a blank screen proves nothing', async () => {
  const box = await sandbox()
  box.state({ 'agent get': agent(), 'agent read': { text: BASH }, 'agent send-keys': { result: null } })
  const running = box.run('answer', { kind: 'permit', item: item(box), body: { fingerprint: FINGERPRINT, option: 1 } })
  await until(() => keysSent(box).length > 0, 10_000)
  box.state({ 'agent get': agent(), 'agent read': { text: IDLE }, 'agent send-keys': { result: null } })
  const out = await running.exited
  assert.deepEqual(JSON.parse(out.stdout), { ok: true })
  assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p1', '1']])

  // Blank after the key: not taken for done.
  const blank = await sandbox()
  blank.state({ 'agent get': agent(), 'agent read': { text: BASH }, 'agent send-keys': { result: null } })
  const second = blank.run('answer', {
    kind: 'permit',
    item: item(blank),
    body: { fingerprint: FINGERPRINT, option: 4 },
  })
  await until(() => keysSent(blank).length > 0, 10_000)
  blank.state({ 'agent get': agent(), 'agent read': { text: '\n\n' }, 'agent send-keys': { result: null } })
  const r = JSON.parse((await second.exited).stdout)
  assert.equal(r.ok, false)
  assert.equal(r.stopped, true)
  assert.match(r.error, /never showed the dialog closing/)
}, 30_000)

test('herdr failing: before any key it says so; after keys it says the dialog may be partly filled in', async () => {
  const box = await sandbox()
  box.state({ 'agent get': agent(), 'agent read': { error: 'pipe closed' } })
  const before = await run(box, { kind: 'permit', item: item(box), body: { fingerprint: FINGERPRINT, option: 1 } })
  assert.match(before.error, /herdr did not answer: .*pipe closed/)
  assert.ok(!before.stopped)
  box.state({ 'agent get': agent(), 'agent read': { text: BASH }, 'agent send-keys': { error: 'pipe closed' } })
  const after = await run(box, { kind: 'permit', item: item(box), body: { fingerprint: FINGERPRINT, option: 1 } })
  assert.equal(after.stopped, true)
  assert.match(after.error, /partly filled in/)
  assert.match(after.screen, /Do you want to proceed\?/)
}, 30_000)

test('an own answer that starts with a dash gets a space before it', async () => {
  const box = await sandbox()
  box.state({ 'pane send-text': { result: null } })
  await run(box, { kind: 'text', item: { pane: 'p1' }, text: '-1 day' })
  await run(box, { kind: 'text', item: { pane: 'p1' }, text: 'plain' })
  assert.deepEqual(keysSent(box), [
    ['pane', 'send-text', 'p1', ' -1 day'],
    ['pane', 'send-text', 'p1', 'plain'],
  ])
}, 10_000)

// ---------------------------------------------------------------- pi

// herdr reports a pi pane's session by its file, which is the session's key on the board.
const PI_FILE = '/home/u/.pi/agent/sessions/--tmp-probe--/2026-10-20T20-16-28-825Z_01a15af5.jsonl'
const piAgent = (status = 'blocked', session = PI_FILE) => ({
  result: { agent: { agent: 'pi', agent_status: status, agent_session: { value: session } } },
})
const PI_ITEM = { key: PI_FILE, session: PI_FILE, pane: 'p1', agent: 'pi', name: 'pi probe' }
/** The fingerprint of pi's dialog on `screen` ('' when there is none: the tests that need it fail). */
const fingerprintOf = (screen: string): string => {
  const d = parseDialog(screen, 'pi')
  return d?.kind === 'select' || d?.kind === 'input' ? d.fingerprint : ''
}
const MENU = fingerprintOf(PI_SELECT)
const NOTE = fingerprintOf(PI_INPUT)

test("a pi pane's menu: one arrow key, then Enter once the screen shows the cursor on the option", async () => {
  const box = await sandbox()
  const shows = (text: string) =>
    box.state({ 'agent get': piAgent(), 'agent read': { text }, 'agent send-keys': { result: null } })
  shows(PI_SELECT)
  const running = box.run('answer', { kind: 'permit', item: PI_ITEM, body: { fingerprint: MENU, option: 2 } })
  await until(() => keysSent(box).length === 1, 10_000)
  shows(selectScreen(2))
  await until(() => keysSent(box).length === 2, 10_000)
  shows(PI_IDLE)
  const out = await running.exited
  assert.deepEqual(JSON.parse(out.stdout), { ok: true }, out.stderr)
  assert.deepEqual(keysSent(box), [
    ['agent', 'send-keys', 'p1', 'down'],
    ['agent', 'send-keys', 'p1', 'enter'],
  ])
}, 30_000)

test("a pi pane's text input: the note typed, Enter once the field shows it", async () => {
  const box = await sandbox()
  const shows = (text: string) =>
    box.state({
      'agent get': piAgent(),
      'agent read': { text },
      'agent send-keys': { result: null },
      'pane send-text': { result: null },
    })
  shows(PI_INPUT)
  const running = box.run('answer', {
    kind: 'permit',
    item: PI_ITEM,
    body: { fingerprint: NOTE, text: '  use a branch\nnot main  ' },
  })
  await until(() => keysSent(box).length === 1, 10_000)
  shows(inputScreen('use a branch not main'))
  await until(() => keysSent(box).length === 2, 10_000)
  shows(PI_IDLE)
  const out = await running.exited
  assert.deepEqual(JSON.parse(out.stdout), { ok: true }, out.stderr)
  assert.deepEqual(keysSent(box), [
    ['pane', 'send-text', 'p1', 'use a branch not main'],
    ['agent', 'send-keys', 'p1', 'enter'],
  ])
}, 30_000)

test("pi refusals come before any key; a Claude pane does not take pi's menu", async () => {
  const box = await sandbox()
  box.state({ 'agent get': piAgent(), 'agent read': { text: PI_SELECT }, 'agent send-keys': { result: null } })
  for (const body of [
    { option: 1 },
    { fingerprint: MENU, option: 0 },
    { fingerprint: MENU, option: 51 },
    { fingerprint: MENU, option: 'two' },
    { fingerprint: NOTE, text: '  \n ' },
  ]) {
    const r = await run(box, { kind: 'permit', item: PI_ITEM, body })
    assert.match(r.error, /every question|not valid|invalid/i, JSON.stringify(body))
  }
  assert.equal(box.calls().length, 0) // refused before asking herdr anything
  // A pi item whose key is not a session file is not one the board reads.
  const odd = await run(box, {
    kind: 'permit',
    item: { ...PI_ITEM, session: 'abc' },
    body: { fingerprint: MENU, option: 1 },
  })
  assert.match(odd.error, /not a Claude session/)
  // herdr says another session, or no longer waiting.
  box.state({ 'agent get': piAgent('blocked', '/other.jsonl'), 'agent read': { text: PI_SELECT } })
  assert.match(
    (await run(box, { kind: 'permit', item: PI_ITEM, body: { fingerprint: MENU, option: 1 } })).error,
    /another session/,
  )
  box.state({ 'agent get': piAgent('working'), 'agent read': { text: PI_SELECT } })
  assert.equal((await run(box, { kind: 'permit', item: PI_ITEM, body: { fingerprint: MENU, option: 1 } })).gone, true)
  // The text for a menu, an option for the input: the screen shows another dialog.
  box.state({ 'agent get': piAgent(), 'agent read': { text: PI_SELECT }, 'agent send-keys': { result: null } })
  const typed = await run(box, { kind: 'permit', item: PI_ITEM, body: { fingerprint: MENU, text: 'x' } })
  assert.match(typed.error, /another dialog/)
  box.state({ 'agent get': piAgent(), 'agent read': { text: PI_INPUT }, 'agent send-keys': { result: null } })
  const picked = await run(box, { kind: 'permit', item: PI_ITEM, body: { fingerprint: NOTE, option: 1 } })
  assert.match(picked.error, /another dialog/)
  // A Claude session's pane is read as before: pi's menu there is no prompt of Claude's.
  box.state({ 'agent get': agent(), 'agent read': { text: PI_SELECT }, 'agent send-keys': { result: null } })
  const claude = await run(box, { kind: 'permit', item: item(box), body: { fingerprint: MENU, option: 1 } })
  assert.match(claude.error, /another dialog/)
  assert.deepEqual(keysSent(box), [])
}, 40_000)

// ---------------------------------------------------------------- the route

async function unusedPort(): Promise<number> {
  const server = http.createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  await new Promise(resolve => server.close(resolve))
  return port
}

const SNAPSHOT = {
  result: {
    snapshot: {
      panes: [{ pane_id: 'p1', agent: 'claude', agent_session: { value: 's1' }, agent_status: 'blocked', cwd: '' }],
      tabs: [],
      workspaces: [],
    },
  },
}

/** The server against the fake herdr; `prepare` sets up files before it first reads them. */
async function board(state: unknown, prepare: (box: Sandbox) => void = () => {}) {
  const box = await sandbox()
  mkdirSync(join(box.env.HOME as string, '.claude', 'projects', 'p'), { recursive: true })
  box.state(state)
  prepare(box)
  const port = await unusedPort()
  const proc = box.run('server', {
    port,
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    wakeUrl: null,
    refreshSec: 3600,
    language: 'en',
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  const post = (action: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/api/session/s1/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
      body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, body: (await r.json()) as { error: string } }))
  return { box, proc, port, post }
}

test('the route: stale data, another page, another session, one answer at a time', async () => {
  const gate = (await sandbox()).dir
  const { box, proc, port, post } = await board({
    'api snapshot': SNAPSHOT,
    'agent get': { ...agent(), waitFor: join(gate, 'go') },
    'agent read': { text: BASH },
    'agent send-keys': { result: null },
  })
  await until(() => box.calls().some(a => a[1] === 'snapshot'))
  proc.send('refresh')
  await until(() => proc.messages.some(m => (m as { refreshed?: boolean }).refreshed))

  const page = await post(
    'permit',
    { session: 's1', fingerprint: FINGERPRINT, option: 1 },
    { origin: 'http://evil.example' },
  )
  assert.equal(page.status, 403)
  const other = await post('permit', { session: 's2', fingerprint: FINGERPRINT, option: 1 })
  assert.equal(other.status, 409)
  assert.match(other.body.error, /another session/)

  // The first holds in herdr; a second one at the same time is turned away.
  const first = post('permit', { session: 's1', fingerprint: FINGERPRINT, option: 1 })
  await until(() => box.calls().some(a => a[1] === 'get'))
  const second = await post('permit', { session: 's1', fingerprint: FINGERPRINT, option: 2 })
  assert.equal(second.status, 409, JSON.stringify(second.body) + JSON.stringify(proc.messages))
  assert.match(second.body.error, /already being typed/)
  box.state({
    'api snapshot': SNAPSHOT,
    'agent get': agent(),
    'agent read': { text: BASH },
    'agent send-keys': { result: null },
  })
  writeFileSync(join(gate, 'go'), '')
  await until(() => keysSent(box).length > 0, 10_000)
  box.state({
    'api snapshot': SNAPSHOT,
    'agent get': agent(),
    'agent read': { text: IDLE },
    'agent send-keys': { result: null },
  })
  const done = await first
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p1', '1']])

  // herdr gone: the board's data goes stale and answers wait for it.
  box.state({ 'api snapshot': { error: 'offline' } })
  for (let i = 0; i < 50 && !(await fetch(`http://127.0.0.1:${port}/api/board`).then(r => r.json())).stale; i++) {
    proc.send('refresh')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const stale = await post('answer', { session: 's1', toolUseId: 'toolu_1', answers: [] })
  assert.equal(stale.status, 409, JSON.stringify(stale.body))
  assert.match(stale.body.error, /No fresh data/)
  assert.equal(keysSent(box).length, 1)
}, 40_000)

test("the route: a pi pane's detail has its menu, a Claude pane's is read as before, and the menu is answered", async () => {
  const panes = [
    { pane_id: 'p1', agent: 'claude', agent_session: { value: 's1' }, agent_status: 'blocked', cwd: '' },
    { pane_id: 'p2', agent: 'pi', agent_session: { value: PI_FILE }, agent_status: 'blocked', cwd: '' },
  ]
  const { box, proc, port } = await board({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent read p1': { text: PI_SELECT },
    'agent read p2': { text: PI_SELECT },
  })
  await until(() => box.calls().some(a => a[1] === 'snapshot'))
  proc.send('refresh')
  await until(() => proc.messages.some(m => (m as { refreshed?: boolean }).refreshed))
  const detail = async (key: string) =>
    (await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(key)}`).then(r => r.json())) as {
      dialog: Record<string, unknown> | null
    }
  // A Claude pane that shows pi's words: no dialog, as before.
  assert.equal((await detail('s1')).dialog, null)
  const pi = (await detail(PI_FILE)).dialog
  assert.equal(pi?.kind, 'select')
  assert.equal(pi?.title, 'Git approval needed: git commit')
  assert.equal(pi?.fingerprint, MENU)
  assert.deepEqual(pi?.options, [
    { n: 1, label: 'Approve' },
    { n: 2, label: 'Reject' },
    { n: 3, label: 'Reject with a note' },
  ])
  // A Claude pane with Claude's prompt: as before.
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent read p1': { text: BASH },
    'agent read p2': { seq: [{ text: PI_SELECT }, { text: PI_IDLE }] },
    'agent get': piAgent(),
    'agent send-keys': { result: null },
  })
  assert.equal((await detail('s1')).dialog?.fingerprint, FINGERPRINT)
  const permit = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(PI_FILE)}/permit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ session: PI_FILE, fingerprint: MENU, option: 1 }),
  })
  assert.deepEqual([permit.status, await permit.json()], [200, { ok: true }])
  assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p2', 'enter']])
}, 40_000)

// ---------------------------------------------------------------- a question Claude Code holds back

// In auto and plan mode Claude Code 2.1.303 writes the response that asks only once it is answered:
// while the dialog is open, the transcript ends with the call before it. The board's PreToolUse
// hook put the question on the card (core/held-question.ts).
const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`
const bashCall = line({
  type: 'assistant',
  timestamp: '2026-10-21T08:53:33.724Z',
  message: {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'ls' } }],
  },
})
const bashResult = line({
  type: 'user',
  timestamp: '2026-10-21T08:53:38.887Z',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'denied' }] },
})
const REPORTED = Date.parse('2026-10-21T08:53:44.700Z')
const ASKING = {
  id: 'toolu_1',
  detail: QUESTION,
  questions: [{ ...COLOR.questions[0], preview: false }],
  at: REPORTED,
}
/** What Claude Code writes once the question is answered: the call (from before the report) and the answer. */
const heldLines = (id = 'toolu_1') =>
  line({
    type: 'assistant',
    timestamp: '2026-10-21T08:53:44.667Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: COLOR }] },
  }) +
  line({
    type: 'user',
    timestamp: '2026-10-21T08:57:53.973Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'answered' }] },
    toolUseResult: { answers: { [QUESTION]: 'Blue' } },
  })
type BoardItem = { key: string; attention: string; question: string; tool: Record<string, unknown> | null }
const itemOf = async (port: number): Promise<BoardItem | undefined> =>
  ((await fetch(`http://127.0.0.1:${port}/api/board`).then(r => r.json())) as { items: BoardItem[] }).items.find(
    i => i.key === 's1',
  )

test('a question Claude Code holds back: the hook’s copy on the board, answered from it; an old one is not', async () => {
  const transcriptOf = (box: Sandbox) => join(box.env.HOME as string, '.claude', 'projects', 'p', 's1.jsonl')
  const { box, proc, port, post } = await board(
    {
      'api snapshot': SNAPSHOT,
      'agent get': agent(),
      'agent read': { text: screen('question-single') },
      'agent send-keys': { result: null },
    },
    box => writeFileSync(transcriptOf(box), bashCall + bashResult),
  )
  const path = transcriptOf(box)
  const refresh = async () => {
    const n = proc.messages.filter(m => (m as { refreshed?: boolean }).refreshed).length
    proc.send('refresh')
    await until(() => proc.messages.filter(m => (m as { refreshed?: boolean }).refreshed).length > n)
  }
  const card = (extra: Record<string, unknown>) => {
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(join(box.cards, 's1.json'), JSON.stringify({ key: 's1', category: 'other', ...extra }))
  }

  // Without the hook's copy (an install from before it, or any other setup): as before.
  card({})
  await refresh()
  const before = await itemOf(port)
  assert.equal(before?.attention, 'decision')
  assert.equal(before?.question, '')
  assert.deepEqual(before?.tool, { id: 'toolu_bash', name: 'Bash', label: 'Bash', detail: 'ls', pending: false })

  // With it: the question and its form, as if the transcript had the call.
  card({ asking: ASKING })
  await refresh()
  const held = await itemOf(port)
  assert.equal(held?.question, QUESTION)
  assert.equal(held?.tool?.id, 'toolu_1')
  assert.equal(held?.tool?.pending, true)
  assert.deepEqual(held?.tool?.questions, ASKING.questions)

  // Answered from the board: the keys go in, and it is done once Claude Code writes call and answer.
  const answering = post('answer', { session: 's1', toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] })
  await until(() => keysSent(box).length > 0, 10_000)
  writeFileSync(path, bashCall + bashResult + heldLines())
  const done = await answering
  assert.deepEqual([done.status, done.body], [200, { ok: true, answers: [{ question: QUESTION, answer: 'Blue' }] }])
  assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p1', '3']])

  // The transcript has it now: the transcript's, answered; the card's copy is not shown again.
  await refresh()
  assert.equal((await itemOf(port))?.tool?.pending, false)
  // A copy older than the transcript's last line (the session went on without it): not shown, not answered.
  writeFileSync(path, bashCall + bashResult)
  card({ asking: { ...ASKING, at: Date.parse('2026-10-21T08:50:00.000Z') } })
  await refresh()
  assert.equal((await itemOf(port))?.question, '')
  const old = await post('answer', { session: 's1', toolUseId: 'toolu_1', answers: [{ options: ['Blue'] }] })
  assert.match(old.body.error, /no longer open/)
  assert.equal(keysSent(box).length, 1)
}, 40_000)

// ---------------------------------------------------------------- Codex's command approval (#426)

const CODEX_3 = screen('codex-permission-3')
const CODEX_2 = screen('codex-permission-2')
const CODEX_SESSION = '01a1e9a1-0037-7510-b480-5ee1c3f01e5a'
// What herdr says of a Codex pane waiting on its prompt; `seq` moves with each of its state changes.
const codexAgent = (status = 'blocked', seq = 7, session: string | null = CODEX_SESSION) => ({
  result: {
    agent: {
      agent: 'codex',
      agent_status: status,
      terminal_id: 'term_1',
      state_change_seq: seq,
      ...(session && { agent_session: { value: session } }),
    },
  },
})
const codexItem = (box: Sandbox) => item(box, { agent: 'codex', key: CODEX_SESSION, session: CODEX_SESSION })
// The fingerprint the sheet got: the screen's, bound to herdr's terminal and state change (session.ts).
const codexFingerprint = (text: string, seq = 7): string => {
  const d = parseDialog(text, 'codex')
  if (d?.kind !== 'permission') throw new Error('not a Codex prompt')
  return codexApprovalFingerprint(JSON.stringify(['p1', 'term_1', seq, CODEX_SESSION]), d.fingerprint)
}
// The prompt gone: Codex's input box again.
const CODEX_IDLE = [
  '• Ran pwd',
  '  └ /tmp/codex-probe',
  '',
  '› Ask Codex to do anything',
  '',
  '  GPT-6.1-Sol low · /tmp',
].join('\n')

test('a Codex prompt: allowed once with y, denied with esc, done once its input box is back', async () => {
  for (const [text, option, sent] of [
    [CODEX_3, 1, 'y'],
    [CODEX_3, 3, 'esc'],
    [CODEX_2, 1, 'y'],
    [CODEX_2, 2, 'esc'],
  ] as const) {
    const box = await sandbox()
    box.state({ 'agent get': codexAgent(), 'agent read': { text }, 'agent send-keys': { result: null } })
    const running = box.run('answer', {
      kind: 'permit',
      item: codexItem(box),
      body: { fingerprint: codexFingerprint(text), option },
    })
    await until(() => keysSent(box).length > 0, 10_000)
    box.state({ 'agent get': codexAgent('working', 8), 'agent read': { text: CODEX_IDLE } })
    const out = await running.exited
    assert.equal(out.code, 0, out.stderr)
    assert.deepEqual(JSON.parse(out.stdout), { ok: true }, `${option} on ${text === CODEX_3 ? 3 : 2} options`)
    assert.deepEqual(keysSent(box), [['agent', 'send-keys', 'p1', sent]])
  }
}, 60_000)

test('a Codex prompt is refused before any key: another state change, not waiting, another session, the screen’s own fingerprint, "don’t ask again"', async () => {
  const box = await sandbox()
  const permit = (body: Record<string, unknown>) => run(box, { kind: 'permit', item: codexItem(box), body })
  // herdr's state moved on since the sheet read it: the same text is another request.
  box.state({ 'agent get': codexAgent('blocked', 9), 'agent read': { text: CODEX_3 } })
  const moved = await permit({ fingerprint: codexFingerprint(CODEX_3, 7), option: 1 })
  assert.equal(moved.ok, false)
  assert.match(moved.error, /another dialog/)
  // Not blocked, or another session in the pane: it no longer waits.
  box.state({ 'agent get': codexAgent('working'), 'agent read': { text: CODEX_3 } })
  assert.equal((await permit({ fingerprint: codexFingerprint(CODEX_3), option: 1 })).gone, true)
  box.state({
    'agent get': codexAgent('blocked', 7, '01a1e9a1-0000-7510-b480-5ee1c3f01e5a'),
    'agent read': { text: CODEX_3 },
  })
  assert.equal((await permit({ fingerprint: codexFingerprint(CODEX_3), option: 1 })).gone, true)
  // The bare screen fingerprint, not bound to herdr's state; option 2 of three is never offered.
  box.state({ 'agent get': codexAgent(), 'agent read': { text: CODEX_3 } })
  const bare = parseDialog(CODEX_3, 'codex')
  assert.equal(bare?.kind, 'permission')
  assert.equal((await permit({ fingerprint: bare?.fingerprint, option: 1 })).ok, false)
  assert.equal((await permit({ fingerprint: codexFingerprint(CODEX_3), option: 2 })).ok, false)
  // Another prompt on screen than the one seen.
  box.state({ 'agent get': codexAgent(), 'agent read': { text: CODEX_3.replace('$ pwd', '$ rm -rf build') } })
  assert.equal((await permit({ fingerprint: codexFingerprint(CODEX_3), option: 1 })).ok, false)
  assert.deepEqual(keysSent(box), [])
}, 30_000)

for (const session of [CODEX_SESSION, null]) {
  test(`Codex startup on the owner route binds the exact choice once across update and trust (${session ? 'named' : 'before session'})`, async () => {
    const box = await sandbox()
    enterSandbox(box)
    const cwd = join(box.dir, 'Example 100% мир')
    const pane = session ? 'p1' : 'p-new'
    const key = session ?? `pane-${pane}`
    const terminal = session ? 'term_1' : 'term_new'
    let pid = 42
    let currentTerminal = terminal
    let currentSession = session
    const keys: string[][] = []
    const update = screen('codex-update')
    const trust = codexTrustScreen(cwd, { ansi: false, width: Math.max(cwd.length, 66) })
    let visible = update
    // Only replace the transport. Keep the actual adapter, process and terminal
    // checks, pane input lock, fresh collect, HTTP guards and route handlers.
    const cli = (
      file: string,
      args: string[],
      _options: unknown,
      done: (err: null, out: string, stderr: string) => void,
    ) => {
      assert.equal(file, box.env.HERDR_BIN_PATH)
      const agent = { ...codexAgent('blocked', 7, currentSession).result.agent, terminal_id: currentTerminal }
      const target = { ...agent, pane_id: pane, cwd }
      let result: unknown
      switch (args.slice(0, 2).join(' ')) {
        case 'api snapshot':
          result = { snapshot: { ...SNAPSHOT.result.snapshot, panes: [target] } }
          break
        case 'agent read':
          assert.equal(args[2], pane)
          return done(null, visible, '')
        case 'agent get':
          assert.equal(args[2], pane)
          result = { agent }
          break
        case 'pane get':
          assert.equal(args[2], pane)
          result = { pane: target }
          break
        case 'pane process-info':
          assert.equal(args[3], pane)
          result = { process_info: { shell_pid: 1, foreground_processes: [{ pid, argv: ['codex'] }] } }
          break
        case 'agent send-keys':
          keys.push(args)
          result = null
          break
        default:
          throw new Error(`Unexpected fixture command ${args.join(' ')}`)
      }
      done(null, JSON.stringify({ result }), '')
    }
    const previousLanguage = lang()
    const exec = spyOn(childProcess, 'execFile').mockImplementation(cli as unknown as typeof childProcess.execFile)
    try {
      setLanguage('en')
      const { dispatch } = await import('../../src/server/http.ts')
      const { sessionRoutes } = await import('../../src/server/routes/session.ts')
      const { defaultDeps } = await import('../../src/services/deps.ts')
      const { normalizeConfig } = await import('../../src/core/categories.ts')
      const deps = defaultDeps(normalizeConfig({ categories: [], wakeUrl: null, language: 'en' }))
      const fixture = {
        ...codexItem(box),
        key,
        session,
        pane,
        terminal,
        ...(!session && { codexRun: `42@${terminal}` }),
        cwd,
        status: 'blocked',
      } as Item
      const routes = sessionRoutes({
        deps,
        find: () => fixture,
        items: () => [fixture],
        refresh() {},
        answering: new Set(),
        gate: messageGate(),
      })
      const request = (suffix: string, init?: RequestInit) => {
        const url = new URL(`http://127.0.0.1:12345/api/session/${key}${suffix}`)
        return dispatch(routes, new Request(url, init), url, url.pathname, {
          port: 12345,
          token: 'fixture',
          stale: () => false,
        })
      }
      const detail = async () => {
        const response = await request('')
        assert.equal(response.status, 200)
        const data = await response.json()
        assert.equal(data.screen, visible.trim().replace(/\r\n/g, '\n'))
        return data.dialog
      }
      const send = (fingerprint: string, option: number) =>
        request('/permit', {
          method: 'POST',
          headers: { 'x-board': '1', 'content-type': 'application/json' },
          body: JSON.stringify({ session, fingerprint, option }),
        })
      deps.cfg.terminal = false
      assert.equal(await detail(), null)
      deps.cfg.terminal = true
      pid = 0
      assert.equal(await detail(), null)
      pid = 42
      const d = await detail()
      assert.ok(d, 'actionable update')
      deps.cfg.terminal = false
      assert.equal((await send(d.fingerprint, 2)).status, 409)
      deps.cfg.terminal = true
      assert.match(d.options.find((o: { n: number }) => o.n === 2).label, /brief/)
      if (session) assert.equal(d.startupRun, `42@${terminal}`)
      pid = 43
      assert.equal((await send(d.fingerprint, 2)).status, 409)
      assert.deepEqual(keys, [])
      pid = 42
      if (!session) {
        currentSession = CODEX_SESSION
        assert.equal((await send(d.fingerprint, 2)).status, 409)
        currentSession = null
      }
      currentTerminal = 'term_2'
      assert.equal((await send(d.fingerprint, 2)).status, 409)
      currentTerminal = terminal
      visible = trust
      assert.equal((await send(d.fingerprint, 2)).status, 409)
      const folder = await detail()
      assert.ok(folder, 'actionable folder trust')
      assert.ok(folder.body.join(' ').includes(cwd))
      visible = update
      assert.equal((await send(folder.fingerprint, 1)).status, 409)
      assert.deepEqual(keys, [])
      const fresh = await detail()
      assert.ok(fresh)
      assert.notEqual(fresh.fingerprint, d.fingerprint)
      assert.equal((await send(d.fingerprint, 2)).status, 409)
      assert.deepEqual(keys, [])
      const result = await send(fresh.fingerprint, 2)
      assert.match((await result.json()).error, /unknown/i)
      assert.equal((await send(fresh.fingerprint, 2)).status, 409)
      assert.deepEqual(keys, [['agent', 'send-keys', pane, 'esc']])
      assert.equal(await detail(), null)
      // A missed identity check leaves the screen visible, but cannot rearm Skip.
      currentTerminal = 'unverified'
      assert.equal(await detail(), null)
      currentTerminal = terminal
      assert.equal(await detail(), null)
      assert.equal((await send(fresh.fingerprint, 2)).status, 409)
      visible = trust
      const changed = await detail()
      assert.ok(changed)
      assert.notEqual(changed.fingerprint, fresh.fingerprint)
      assert.equal((await send(fresh.fingerprint, 1)).status, 409)
      assert.deepEqual(keys, [['agent', 'send-keys', pane, 'esc']])
    } finally {
      exec.mockRestore()
      setLanguage(previousLanguage)
    }
  }, 30000)
}

test('Codex startup /permit never forwards an offline choice or a disabled terminal choice', async () => {
  const { dispatch } = await import('../../src/server/http.ts')
  const { createNodeProxy } = await import('../../src/server/routes/node-proxy.ts')
  const { normalizeConfig } = await import('../../src/core/categories.ts')
  const cfg = normalizeConfig({
    categories: [],
    wakeUrl: null,
    nodes: { devices: { lab: { link: { kind: 'direct', url: 'http://127.0.0.1:45001' } } } },
  })
  let online = false
  let forwarded = 0
  let local = 0
  const link = {
    state: () => ({ state: online ? 'online' : 'offline', since: 0, heardAt: null }),
    onState: () => () => {},
    fetch: async () => {
      forwarded++
      return new Response()
    },
  } as unknown as Link
  const proxy = createNodeProxy({
    cfg,
    links: { link: id => (id === 'lab' ? link : null), onChange: () => () => {} },
    find: () => undefined,
    own: () => [],
    remote: () => [],
    local: [],
  })
  const url = new URL('http://127.0.0.1:12345/api/session/%40lab%3Apane-p-new/permit')
  const send = () =>
    dispatch(
      [
        proxy.route,
        {
          method: 'POST',
          path: /^\//,
          handle: () => {
            local++
            return new Response()
          },
        },
      ],
      new Request(url, {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ session: null, fingerprint: 'startup:fixture', option: 2 }),
      }),
      url,
      decodeURIComponent(url.pathname),
      { port: 12345, token: 'fixture', stale: () => false },
    )
  const response = await send()
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: 'node-offline', device: 'lab' })
  online = true
  cfg.terminal = false
  assert.equal((await send()).status, 404)
  assert.equal(forwarded, 0)
  assert.equal(local, 0)
})

test('startup choices invalidate on screen, identity or policy changes and never replay', async () => {
  const cwd = '/tmp/Example 100% мир'
  const it = {
    key: 'pane-p1',
    agent: 'codex',
    session: null,
    pane: 'p1',
    terminal: 'term_1',
    codexRun: '42@term_1',
    cwd,
    name: 'Fixture',
  } as Item
  const update = screen('codex-update')
  const trust = codexTrustScreen(cwd, { ansi: false })
  let briefRuns = 0
  let visible = update
  let identity: string | null = 'fixture'
  const keys: string[] = []
  const io = {
    read: async () => visible,
    quiet: async (choose: () => Promise<string | null>) => {
      const key = await choose()
      if (!key) return false
      keys.push(key)
      if (visible === update && key === 'esc') briefRuns++
      return true
    },
    identity: async () => identity,
  }
  const show = () => answers.startupPrompt(it, visible, io)
  const send = (fingerprint: string, option: number, enabled = true) =>
    answers.answerStartup(it, fingerprint, option, () => enabled, io)
  const d = await show()
  assert.ok(d)
  visible = trust
  assert.equal((await send(d.fingerprint, 2)).ok, false)
  const folder = await show()
  assert.ok(folder)
  assert.ok(folder.body.includes(cwd))
  identity = 'another terminal'
  assert.equal((await send(folder.fingerprint, 1)).ok, false)
  identity = null
  assert.equal(await show(), null)
  identity = 'fixture'
  visible = update
  const fresh = await show()
  assert.ok(fresh)
  await send(fresh.fingerprint, 2, false)
  await send(fresh.fingerprint, 3)
  for (const changed of [
    { device: 'remote' },
    { pane: 'other' },
    { session: CODEX_SESSION },
    { codexRun: '43@term_1' },
  ]) {
    await answers.answerStartup({ ...it, ...changed }, fresh.fingerprint, 2, () => true, io)
  }
  await answers.answerStartup(it, fresh.fingerprint, 2, () => true, {
    ...io,
    quiet: async choose => {
      visible = trust
      return io.quiet(choose)
    },
  })
  visible = update
  assert.deepEqual(keys, [])
  assert.equal(briefRuns, 0)
  const next = await show()
  assert.ok(next)
  await Promise.all([send(next.fingerprint, 2), send(next.fingerprint, 2)])
  await send(next.fingerprint, 2)
  assert.deepEqual(keys, ['esc'])
  assert.equal(briefRuns, 1)
  // A client using whatever token it sees after recovery must not send a second Esc.
  identity = null
  assert.equal(await show(), null)
  identity = 'fixture'
  const retry = await show()
  if (retry) await send(retry.fingerprint, 2)
  assert.deepEqual(keys, ['esc'])
  assert.equal(retry, null)
  assert.equal(await show(), null)
  visible = trust
  const yes = await show()
  assert.ok(yes)
  assert.notEqual(yes.fingerprint, next.fingerprint)
  await send(next.fingerprint, 1)
  assert.deepEqual(keys, ['esc'])
  const result = await send(yes.fingerprint, 1)
  assert.ok(!result.ok && result.stopped && result.error)
  assert.deepEqual(keys, ['esc', 'enter'])
  for (visible of [
    trust.replace(cwd, '/wrong'),
    `${update}\nHooks need review`,
    'Hooks need review\n› 1. Review hooks',
    update.replace('2. Skip', '2. Other'),
  ])
    assert.equal(await show(), null)
})

test('Codex startup stays preview-only across unreadable screens and reconnects until a verified change', async () => {
  const cwd = '/tmp/fixture'
  const it = {
    key: 'pane-reconnect',
    agent: 'codex',
    pane: 'reconnect',
    terminal: 'term',
    cwd,
    name: 'Fixture',
  } as Item
  const update = screen('codex-update')
  const trust = codexTrustScreen(cwd, { ansi: false })
  let id: string | null = 'before'
  let visible = update
  const keys: string[] = []
  const io = {
    identity: async () => id,
    read: async () => visible,
    quiet: async (choose: () => Promise<string | null>) => {
      const key = await choose()
      if (!key) return false
      keys.push(key)
      return true
    },
  }
  const show = (text = visible) => answers.startupPrompt(it, text, io)
  const send = (token: string, n: number) => answers.answerStartup(it, token, n, () => true, io)
  const first = await show()
  assert.ok(first)
  await send(first.fingerprint, 2)
  id = 'reconnected'
  assert.equal(await show(), null)
  assert.equal(await show(''), null)
  assert.equal(await show(trust), null) // A second read still shows the update.
  id = null
  visible = trust
  assert.equal(await show(), null)
  // The target vanishes between the two matching reads of the trust dialog.
  let checks = 0
  const unstable = await answers.startupPrompt(it, trust, {
    ...io,
    identity: async () => (++checks === 1 ? 'briefly online' : null),
  })
  assert.equal(unstable, null)
  visible = update.trim()
  id = 'restored'
  assert.equal(await show(), null)
  await send(first.fingerprint, 2)
  assert.deepEqual(keys, ['esc'])
  visible = trust
  const second = await show()
  assert.ok(second)
  await send(first.fingerprint, 1)
  assert.deepEqual(keys, ['esc'])
  await send(second.fingerprint, 1)
  assert.deepEqual(keys, ['esc', 'enter'])
  visible = codexTrustScreen(cwd, { ansi: false, selected: 'no' })
  assert.equal(await show(), null)
})

test('only the node that saw the startup process register can associate a new session with its warning', async () => {
  const { rememberStartup, registeredStartup } = await import('../../src/services/startup-run.ts')
  const lookup = async () => ({ session: 's1', run: '42,51@t1' })
  rememberStartup('pA', 't1', '42@t1')
  assert.equal(await registeredStartup('pA', 't2', 's1', lookup), undefined)
  assert.equal(await registeredStartup('pA', 't1', 's2', lookup), undefined)
  assert.equal(await registeredStartup('pA', 't1', 's1', lookup), '42@t1')
  assert.equal(await registeredStartup('pA', 't1', 's2', lookup), undefined)
  rememberStartup('pA', 't1', '55@t1')
  assert.equal(await registeredStartup('pA', 't1', 's1', lookup), undefined)
})

test('Codex startup warning does not follow a replacement process in the same registered session', async () => {
  const { rememberStartup, registeredStartup } = await import('../../src/services/startup-run.ts')
  const pane = 'p-reused'
  const session = 'same-session'
  const registered = (run: string) => registeredStartup(pane, 't1', session, async () => ({ session, run }))
  rememberStartup(pane, 't1', '42@t1')
  assert.equal(await registered('42,51@t1'), '42@t1')
  assert.equal(await registered('42@t1'), '42@t1')
  assert.equal(await registered('77@t1'), undefined)
  // Seeing the former PID again cannot revive an association that was lost.
  assert.equal(await registered('42@t1'), undefined)
})

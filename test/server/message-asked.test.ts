// An answer from the question's block (#1633) names the question it was written for: the board types it
// only while that is the one up, so an old answer never reaches a newer question.
import { beforeAll, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectFolderName } from '../../src/core/resume.ts'
import type { Item } from '../../src/core/types.ts'
import { serveBoard, sharedSandbox } from '../support/board-server.ts'

const SESSION = '7ec0a000-0000-4000-8000-000000001633'
const sandbox = sharedSandbox()
let base = ''
let item: Item
let calls: () => string[][]

beforeAll(async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'Проект 100% x')
  mkdirSync(cwd, { recursive: true })
  const projects = join(box.dir, 'home', '.claude', 'projects', projectFolderName(cwd))
  mkdirSync(projects, { recursive: true })
  const row = (o: Record<string, unknown>) => JSON.stringify({ timestamp: new Date().toISOString(), ...o })
  writeFileSync(
    join(projects, `${SESSION}.jsonl`),
    `${[
      row({ type: 'user', message: { content: 'go on' } }),
      row({ type: 'assistant', message: { content: [{ type: 'text', text: 'Ready.\n\nShip it?' }] } }),
    ].join('\n')}\n`,
  )
  const agent = { agent: 'claude', agent_status: 'idle', cwd, agent_session: { value: SESSION } }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [{ pane_id: 'p', ...agent }], tabs: [], workspaces: [] } } },
    'agent get': { result: { agent } },
    'agent read': { text: ['─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'].join('\n') },
    'agent prompt': { result: {} },
  })
  calls = () => box.calls()
  base = (await serveBoard(box, { language: 'en' })).url
  const deadline = Date.now() + 5000
  for (;;) {
    const board = (await (await fetch(`${base}/api/board`)).json()) as { items: Item[] }
    if (board.items[0]?.question) {
      item = board.items[0]
      return
    }
    if (Date.now() > deadline) throw new Error('no question on the board')
    await Bun.sleep(10)
  }
}, 20_000)

const post = async (requestId: string, asked: Record<string, unknown>) => {
  const r = await fetch(`${base}/api/session/${encodeURIComponent(item.key)}/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ text: 'Yes', session: SESSION, requestId, asked }),
  })
  return (await r.json()) as Record<string, unknown>
}
const typed = () => calls().filter(a => a[1] === 'prompt' || a[1] === 'send-keys' || a[1] === 'send-text')

test('an answer to another question is refused and nothing is typed; the one up takes it', async () => {
  expect(item).toMatchObject({ question: 'Ship it?', attention: 'question' })
  expect(await post('a1', { question: 'Drop it?', last: item.lastText })).toMatchObject({ ok: false, code: 'asked' })
  // The same last sentence, another message.
  expect(await post('a2', { question: item.question, last: 'Earlier. Ship it?' })).toMatchObject({ code: 'asked' })
  expect(typed()).toEqual([])
  expect(await post('a3', { question: item.question, last: item.lastText })).toMatchObject({ ok: true })
  expect(typed().length).toBeGreaterThan(0)
}, 30_000)

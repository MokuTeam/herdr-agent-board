// A reaction to a message of a session's thread (server/routes/session.ts): the board keeps it and
// sends the session nothing; it counts as told only once a message that names it went through.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MessageReaction } from '../../src/core/message-reactions.ts'
import { serveBoard } from '../support/board-server.ts'
import { jsonl, line } from '../support/helper-fixtures.ts'
import { sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

type Json = Record<string, unknown>
const rule = '─'.repeat(40)

async function board() {
  const box = await sandbox()
  const claude = join(box.env.HOME ?? '', '.claude')
  const project = join(claude, 'projects', 'work-shop')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(claude, 'sessions'), { recursive: true })
  writeFileSync(
    join(claude, 'sessions', 'a.json'),
    JSON.stringify({ pid: process.pid, sessionId: 's1', kind: 'interactive', name: 'Shop', startedAt: 0 }),
  )
  writeFileSync(
    join(project, 's1.jsonl'),
    jsonl([line.user(0, 'Build the page.'), line.said(1, 'Done, 3 files.')].map(o => ({ ...o, isSidechain: false }))),
  )
  const pane = {
    pane_id: 'p1',
    agent: 'claude',
    agent_session: { value: 's1' },
    agent_status: 'idle',
    cwd: '/work/shop',
  }
  const herdr = (more: Json = {}) =>
    box.state({
      'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: pane } },
      'agent read': { text: [rule, '❯ ', rule, '  ? for shortcuts'].join('\n') },
      'agent prompt': { result: {} },
      'agent send-keys': { result: { type: 'ok' } },
      ...more,
    })
  herdr()
  const { url } = await serveBoard(box, { language: 'en' })
  const get = async (path: string): Promise<Json> => (await fetch(`${url}${path}`)).json() as Promise<Json>
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(25)) {
    const now = await get('/api/board')
    if (!now.stale && (now.items as Json[]).some(i => i.key === 's1')) break
  }
  const post = async (action: string, body: Json, headers: Record<string, string> = { 'x-board': '1' }) => {
    const res = await fetch(`${url}/api/session/s1/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ session: 's1', ...body }),
    })
    return { status: res.status, body: (await res.json()) as Json & { reactions?: MessageReaction[] } }
  }
  const detail = () => get('/api/session/s1') as Promise<Json & { reactions?: MessageReaction[]; conversation: Json[] }>
  return {
    box,
    herdr,
    post,
    detail,
    file: join(box.env.LOCALAPPDATA ?? '', 'herdr', 'plugins', 'agent-board', 'message-reactions.json'),
  }
}

test('kept and shown, with nothing sent; told once a message that names it went through', async () => {
  const b = await board()
  const first = await b.detail()
  expect(first).not.toHaveProperty('reactions')
  const answer = first.conversation.at(-1) as Json
  expect(answer.role).toBe('assistant')
  const turn = { role: 'assistant', at: answer.at, text: answer.text }
  const before = b.box.calls().filter(c => c[1] === 'prompt' || c[1] === 'send-keys').length

  expect((await b.post('react', { turn, emoji: '👍' }, {})).status).toBe(403)
  const set = await b.post('react', { turn, emoji: '👍' })
  expect(set.status).toBe(200)
  await b.post('react', { turn, emoji: '🔥' })
  const [thumb, fire] = (await b.detail()).reactions ?? []
  expect([thumb?.emoji, fire?.emoji]).toEqual(['👍', '🔥'])
  expect(thumb).toMatchObject({ role: 'assistant', at: answer.at, text: 'Done, 3 files.' })
  expect(thumb).not.toHaveProperty('told')
  expect(b.box.calls().filter(c => c[1] === 'prompt' || c[1] === 'send-keys')).toHaveLength(before)

  // Taken off again before the session heard of it.
  expect((await b.post('react', { turn, emoji: '🔥', remove: true })).body.reactions).toHaveLength(1)

  // Not delivered: not told.
  b.herdr({ 'agent prompt': { error: 'herdr is away' } })
  const refused = await b.post('message', { text: '> …\n\nyes', reactions: [thumb?.id], requestId: 'r0' })
  expect(refused.body.ok).toBe(false)
  expect((await b.detail()).reactions?.[0]).not.toHaveProperty('told')

  b.herdr()
  const sent = await b.post('message', { text: '> …\n\nyes', reactions: [thumb?.id, 'unknown', 7], requestId: 'r1' })
  expect(sent.body).toMatchObject({ ok: true })
  expect((await b.detail()).reactions?.[0]?.told).toBeGreaterThan(0)
  expect(JSON.parse(readFileSync(b.file, 'utf8'))).toHaveLength(1)
})

test('refused without a message or an emoji, or for another session', async () => {
  const b = await board()
  const turn = { role: 'assistant', at: 1000, text: 'Done' }
  for (const body of [
    { emoji: '👍' },
    { turn },
    { turn, emoji: 'text' },
    { turn: { ...turn, role: 'tool' }, emoji: '👍' },
  ])
    expect(await b.post('react', body)).toMatchObject({ status: 409, body: { ok: false } })
  expect((await b.post('react', { turn, emoji: '👍', session: 's2' })).body.ok).toBe(false)
  expect(await b.detail()).not.toHaveProperty('reactions')
})

test('a file that holds something else, or a broken entry, costs no more than that entry', async () => {
  const b = await board()
  const good = { id: 'a', session: 's1', role: 'user', at: 5, text: 'x', emoji: '👍', set: 5 }
  writeFileSync(b.file, JSON.stringify([good, { ...good, id: 'b', emoji: 'nope' }, null, 3]))
  expect((await b.detail()).reactions?.map(r => r.id)).toEqual(['a'])
  writeFileSync(b.file, '{"broken')
  expect(await b.detail()).not.toHaveProperty('reactions')
  expect((await b.post('react', { turn: good, emoji: '🎉' })).body.reactions).toHaveLength(1)
})

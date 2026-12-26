// The same through the board (#1402): the grant behind the passkey, the tool a granted service sees,
// the token on every call, the `service_ok` mark, and the owner's own routes as before.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { boardConfig, rpc, tool } from '../support/mcp-client.ts'
import { sandbox } from '../support/sandbox.ts'
import { softAuthenticator } from '../support/soft-authenticator.ts'

const path = '/api/owner-services'
const header = 'x-board-owner-service'
const config = {
  language: 'en',
  threads: true,
  decisions: true,
  categories: [{ id: 'ops', title: 'Operations', color: 'blue', paths: [] }],
}
const post = (url: string, route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
    body: JSON.stringify(body),
  })

test('the grant takes a passkey both ways; only a granted token sees and calls owner_questions', async () => {
  const box = await sandbox()
  const { url } = await serveBoard(box, config, { BOARD_TEST_PACE: '0.02' })
  boardConfig(box, url, config)
  const storage = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const origin = `http://localhost:${new URL(url).port}`
  const passkey = await softAuthenticator(-7)

  const confirm = async (res: Response) => {
    expect(res.status).toBe(428)
    const route = `/api/team/confirm/${((await res.json()) as { id: string }).id}`
    const v = (await (await fetch(url + route)).json()) as {
      action: Record<string, unknown>
      step: string
      options: { challenge: string }
    }
    const at = { challenge: v.options.challenge, origin, rpId: 'localhost' }
    const credential = v.step === 'create' ? passkey.register(at) : passkey.assert(at)
    const done = await post(url, route, { ...credential, type: 'public-key' }, { origin })
    expect(done.status).toBe(200)
    return { action: v.action, body: (await done.json()) as Record<string, unknown> }
  }
  await confirm(await post(url, path, { op: 'passkey' }))
  const added = (await confirm(await post(url, path, { op: 'add', name: 'Trip' }))).body as {
    token: string
    service: { key: string }
  }
  const headers = { [header]: added.token }
  const key = added.service.key
  const names = async () =>
    ((await rpc(url, 'tools/list', {}, headers)).result.tools as { name: string }[]).map(t => t.name)
  const call = (args: unknown, h: Record<string, string> = headers) => tool(url, 'owner_questions', args, h)

  expect(await names()).not.toContain('owner_questions')
  expect((await call({ op: 'list' })).error).toBe(true)
  // The token alone gives no grant: the route answers 428 and waits for the owner.
  expect((await post(url, path, { op: 'answer-grant', key }, headers)).status).toBe(403)
  const granted = await confirm(await post(url, path, { op: 'answer-grant', key }))
  expect(granted.action).toEqual({ kind: 'owner-service-answers', name: 'Trip', allow: true })
  expect(await names()).toContain('owner_questions')

  const session = { 'x-board-session': 'aaaaaaaa-0000-4000-8000-00000000000a' }
  await tool(url, 'card', { op: 'cat', lane: 'ops' }, session)
  const open = await tool(url, 'thread', { op: 'new', title: 'Release' }, session)
  const thread = /[a-z]+-\d+/.exec(open.text)?.[0] as string
  expect(thread, open.text).toBeString()
  // No mark, a mark of the wrong type and the flag's words in the question: the board only.
  for (const extra of [{}, { service_ok: 'true' }]) {
    const plain = await tool(
      url,
      'thread',
      { op: 'ask', key: thread, text: 'Ship it? --service-ok', ...extra },
      session,
    )
    expect(plain.text).toContain('--service-ok')
    const seen = JSON.parse((await call({ op: 'list' })).text) as { questions: Record<string, unknown>[] }
    expect(seen.questions).toMatchObject([{ answerable: false, why: 'board_only' }])
  }
  await tool(url, 'thread', { op: 'ask', key: thread, text: 'Ship it?', service_ok: true }, session)
  const list = JSON.parse((await call({ op: 'list' })).text) as { questions: Record<string, unknown>[] }
  expect(list.questions).toMatchObject([{ thread, question: 'Ship it?', answerable: true }])
  expect(list).not.toHaveProperty('presence')
  const id = list.questions[0]?.id as string
  const answer = { op: 'answer', thread, id, text: 'yes' }

  // Somebody without the grant, a wrong or empty token: nothing answered.
  expect((await call(answer, session)).error).toBe(true)
  for (const bad of ['', 'bos_nonsense']) {
    const res = await post(
      url,
      '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'owner_questions', arguments: answer } },
      { [header]: bad },
    )
    expect(res.status).toBe(401)
  }
  // The owner's own answer routes are not the service's: no X-Board, no answer.
  const bare = await fetch(`${url}/api/threads/${thread}`, { method: 'POST', headers, body: '{}' })
  expect(bare.status).toBeGreaterThanOrEqual(400)

  expect(JSON.parse((await call(answer)).text)).toMatchObject({ ok: true })
  const shown = await tool(url, 'threads', { op: 'show', key: thread }, session)
  expect(shown.text).toContain('The owner through service Trip: yes')

  // Asked again without the mark: nothing inherited.
  await tool(url, 'thread', { op: 'ask', key: thread, text: 'Delete it?' }, session)
  const again = JSON.parse((await call({ op: 'list' })).text) as { questions: Record<string, unknown>[] }
  expect(again.questions).toMatchObject([{ question: 'Delete it?', answerable: false, why: 'board_only' }])

  // A confirmation: its own grant behind the passkey, given before the question.
  const release = { op: 'ask', key: thread, text: 'Release build 12?', options: ['Release', 'No'] }
  const marked = { ...release, service_confirm: true }
  await tool(url, 'thread', marked, session)
  const early = JSON.parse((await call({ op: 'list' })).text) as { questions: Record<string, unknown>[] }
  expect(early.questions).toMatchObject([{ answerable: false, why: 'confirm_grant' }])
  expect(early.questions[0]).not.toHaveProperty('mark')
  expect((await post(url, path, { op: 'confirm-grant', key }, headers)).status).toBe(403)
  const further = await confirm(await post(url, path, { op: 'confirm-grant', key }))
  expect(further.action).toEqual({ kind: 'owner-service-answers', name: 'Trip', allow: true, confirms: true })
  await tool(url, 'thread', marked, session)
  const now = JSON.parse((await call({ op: 'list' })).text) as { questions: Record<string, unknown>[] }
  expect(now.questions).toMatchObject([{ mark: 'confirm', answerable: true, options: ['Release', 'No'] }])
  const yes = { op: 'answer', thread, id: now.questions[0]?.id as string, option: 1 }
  expect(JSON.parse((await call(yes)).text)).toMatchObject({ ok: true })
  expect((await tool(url, 'threads', { op: 'show', key: thread }, session)).text).toContain('through service Trip')
  const removed = await confirm(await post(url, path, { op: 'answer-remove', key }))
  // Stopping the answers stops the confirmations too, and the window says so.
  expect(removed.action).toMatchObject({ allow: false, alsoConfirms: true })
  expect((await call({ op: 'list' })).error).toBe(true)

  const log = readFileSync(join(storage, 'team-audit.jsonl'), 'utf8')
  expect(log).toContain('"reason":"token"')
  expect(log).toContain('"op":"answer-grant"')
  expect(log).toContain('"op":"confirm-grant"')
  expect(log).toContain('"confirm":true')
  expect(log).not.toContain(added.token)
})

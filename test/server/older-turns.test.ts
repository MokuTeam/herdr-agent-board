// An older page of a session's conversation, `GET /api/session/<key>?before=&file=`
// (server/routes/session.ts, core/thread-pages.ts), on running boards: what the detail says for
// reading back, the pages with their turns as the detail shows them, what is no cursor, and who may
// ask. It is the detail's own route, so it goes wherever the detail goes: the owner's domain behind
// its login, and a node's session through its master; nowhere the detail does not.
import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { messageKey } from '../../src/core/message-key.ts'
import { doorRefusal } from '../../src/core/node-door.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { OlderPage, ThreadHistory } from '../../src/core/thread-pages.ts'
import { type ConversationTurn, parseConversation } from '../../src/core/transcript.ts'
import { sharedSandbox } from '../support/board-server.ts'
import { longSession, rounds } from '../support/long-transcript.ts'
import { nodePair } from '../support/node-pair.ts'
import { absorbed, jsonl, said, ts, user } from '../support/queue-fixtures.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { seedAccess, startTunnelBoard, stateFolder, viaCaddy, writeState } from '../support/tunnel-board.ts'

const LOGIN = 'L'.repeat(43)
const CODEX = '01a15a8a-bd97-7701-a7f7-401e4bec3147'

interface Detail {
  item: { key: string }
  conversation: ConversationTurn[]
  history?: ThreadHistory
}

/** Claude sessions (their transcripts by id) and any other panes in a sandbox's fake herdr. */
function sessions(box: Sandbox, transcripts: Record<string, string>, others: Record<string, unknown>[] = []): void {
  const project = join(box.env.HOME ?? '', '.claude', 'projects', 'w')
  mkdirSync(project, { recursive: true })
  for (const [id, text] of Object.entries(transcripts)) writeFileSync(join(project, `${id}.jsonl`), text)
  const panes = Object.keys(transcripts).map(id => ({
    pane_id: `p-${id}`,
    agent: 'claude',
    agent_session: { value: id },
    agent_status: 'idle',
    cwd: box.dir,
  }))
  box.state({ 'api snapshot': { result: { snapshot: { panes: [...panes, ...others], tabs: [], workspaces: [] } } } })
}

async function shown(url: string, keys: string[]): Promise<void> {
  for (const deadline = Date.now() + 10_000; ; ) {
    const b = (await (await fetch(`${url}/api/board`)).json()) as BoardPayload
    if (keys.every(k => b.items.some(i => i.key === k))) return
    if (Date.now() > deadline) throw new Error(`no ${keys.join(', ')} on the board: ${b.items.map(i => i.key)}`)
    await Bun.sleep(25)
  }
}

type Get = (path: string) => Promise<Response>
const at = (key: string, query = '') => `/api/session/${encodeURIComponent(key)}${query}`
const detail = async (get: Get, key: string): Promise<Detail> => (await (await get(at(key))).json()) as Detail
const page = (get: Get, key: string, h: { before: number | null; file: string }) =>
  get(at(key, `?before=${h.before}&file=${h.file}`))

/** The whole conversation of `key` as a sheet reads it back: the detail's window, then page by page. */
async function readBack(get: Get, key: string): Promise<{ turns: ConversationTurn[]; pages: number }> {
  const { conversation, history } = await detail(get, key)
  if (!history) throw new Error('the detail does not say where it is read back from')
  const turns = [...conversation]
  let pages = 0
  for (let before = history.before; before !== null; pages++) {
    const res = await page(get, key, { ...history, before })
    if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`)
    const older = (await res.json()) as OlderPage
    expect(older.places).toHaveLength(older.conversation.length)
    turns.unshift(...older.conversation)
    before = older.before
  }
  return { turns, pages }
}

/** The turns of a transcript, as the page gets them: no message pipes in them. */
const whole = (text: string): ConversationTurn[] =>
  parseConversation(text.split('\n'), Number.POSITIVE_INFINITY).map(m => {
    if (m.role !== 'peer') return m
    const { pipe: _pipe, ...rest } = m
    return rest
  })

describe('a session’s older turns', () => {
  const shared = sharedSandbox()
  let box: Sandbox
  let local: Get
  let tunnel = ''
  const LONG = longSession(70)

  beforeAll(async () => {
    box = await shared()
    const folder = join(box.env.CODEX_HOME ?? join(box.env.HOME ?? '', '.codex'), 'sessions', '2026', '10', '20')
    mkdirSync(folder, { recursive: true })
    const row = (role: string, text: string) => ({
      timestamp: ts(0),
      type: 'response_item',
      payload: { type: 'message', role, content: [{ type: 'input_text', text }] },
    })
    writeFileSync(
      join(folder, `rollout-2026-10-20T08-00-00-${CODEX}.jsonl`),
      jsonl([
        { timestamp: ts(0), type: 'session_meta', payload: { id: CODEX, cwd: box.dir } },
        ...Array.from({ length: 90 }, (_, i) => row(i % 2 ? 'assistant' : 'user', `Line ${i}`)),
      ]),
    )
    // Message 3 went from the board with a picture while its session worked: Claude Code kept no path of it.
    const picture = join(stateFolder(box), 'uploads', '2026-10-19', 'shot.png')
    const pictures = [
      ...rounds(0, 3),
      absorbed(200, '[Image #1]look at this\nFile:', 200),
      said(201, 'I see it'),
      ...rounds(4, 30),
    ]
    sessions(box, { s1: LONG, s2: jsonl([user(0, 'hi'), said(1, 'hello')]), s3: jsonl(pictures) }, [
      {
        pane_id: 'p-codex',
        agent: 'codex',
        agent_session: { value: CODEX },
        agent_status: 'idle',
        cwd: box.dir,
      },
    ])
    const sent = { session: 's3', key: messageKey(`look at this\n\nFile:\n${picture}`), pictures: [picture] }
    writeState(box, 'sent-pictures.json', [{ ...sent, at: Date.parse(ts(199)) }])
    await seedAccess(box, { logins: [{ token: LOGIN }] })
    const board = await startTunnelBoard(box, {})
    tunnel = board.tunnel
    local = path => fetch(board.url + path)
    await shown(board.url, ['s1', 's2', 's3', CODEX])
  }, 60_000)

  test('the detail is as it was, with where its window begins; the pages before it are the rest of the conversation', async () => {
    const d = await detail(local, 's1')
    expect(d.conversation).toHaveLength(60)
    expect(d.history?.places).toHaveLength(60)
    const { turns, pages } = await readBack(local, 's1')
    expect(turns).toEqual(whole(LONG))
    expect(pages).toBeGreaterThan(3)
    // Nothing before a conversation that fits in the window.
    expect((await detail(local, 's2')).history?.before).toBeNull()
  })

  test('a page’s messages have their sent pictures back, as the detail’s do', async () => {
    const { turns } = await readBack(local, 's3')
    const message = turns.find(m => m.role === 'user' && m.text.startsWith('look at this'))
    expect(message).toMatchObject({ text: expect.stringMatching(/shot\.png$/) })
  })

  test('only with what the detail said: no cursor is a 400, another transcript or a place past its end a 409, no session a 404', async () => {
    const { history } = await detail(local, 's1')
    const { file, before } = history as ThreadHistory
    const asked = async (query: string, key = 's1') => {
      const res = await local(at(key, query))
      return [res.status, ((await res.json()) as { error?: string }).error]
    }
    expect(await asked(`?before=${before}`)).toEqual([400, 'cursor'])
    expect(await asked(`?before=x&file=${file}`)).toEqual([400, 'cursor'])
    expect(await asked(`?before=0&file=${file}`)).toEqual([400, 'cursor'])
    expect(await asked(`?before=${before}&file=${encodeURIComponent('/etc/passwd')}`)).toEqual([400, 'cursor'])
    expect(await asked(`?before=${before}&file=000000000000`)).toEqual([409, 'cursor'])
    expect(await asked(`?before=999999999999&file=${file}`)).toEqual([409, 'cursor'])
    // Another session's transcript is not read by this one's offsets.
    expect(await asked(`?before=${before}&file=${file}`, 's2')).toEqual([409, 'cursor'])
    expect((await asked(`?before=${before}&file=${file}`, 'nobody'))[0]).toBe(404)
    expect(file).not.toContain('/')
  })

  test('board tail’s read of the detail, and another agent’s session, say nothing of older pages', async () => {
    const tail = (await (await local(at('s1', '?tail=5'))).json()) as Detail
    expect(tail.conversation).toHaveLength(5)
    expect('history' in tail).toBe(false)
    const codex = await detail(local, CODEX)
    expect(codex.conversation.length).toBeGreaterThan(0)
    expect('history' in codex).toBe(false)
    const res = await page(local, CODEX, { before: 100, file: '0123456789ab' })
    expect([res.status, await res.json()]).toEqual([409, { error: 'cursor' }])
  })

  test('on the owner’s domain: with its login as here, without one refused as the detail is', async () => {
    const mine = viaCaddy(tunnel, `__Host-board-login=${LOGIN}`)
    const { turns } = await readBack(mine.get, 's1')
    expect(turns).toEqual(whole(LONG))
    const { history } = await detail(local, 's1')
    const stranger = viaCaddy(tunnel)
    const refused = await stranger.get(at('s1'))
    const older = await page(stranger.get, 's1', history as ThreadHistory)
    expect(refused.status).toBe(401)
    expect([older.status, await older.text()]).toEqual([refused.status, await refused.text()])
  })

  // Last: it takes s2's transcript away.
  test('a transcript gone meanwhile is a 409 too', async () => {
    const { history } = await detail(local, 's2')
    rmSync(join(box.env.HOME ?? '', '.claude', 'projects', 'w', 's2.jsonl'))
    const res = await page(local, 's2', { before: 10, file: (history as ThreadHistory).file })
    expect(res.status).toBe(409)
  })
})

describe('a node’s session through its master', () => {
  test('its older turns come the same way, by the key the master gives it; the door takes nothing new', async () => {
    const pair = await nodePair()
    const [node] = pair.nodes
    if (!node) throw new Error('no node')
    const text = longSession(40)
    sessions(node.box, { n1: text })
    const key = '@server-1:n1'
    await shown(pair.master.url, [key])
    const { turns, pages } = await readBack(path => fetch(pair.master.url + path), key)
    expect(turns).toEqual(whole(text))
    expect(pages).toBeGreaterThan(1)
    // The detail's own route on the door, with a query.
    expect(node.proxy.requests.filter(r => r.startsWith('GET /api/session/')).every(r => /\/n1(\?|$)/.test(r))).toBe(
      true,
    )
    expect(doorRefusal('GET', '/api/session/n1', '/api/session/n1')).toBeNull()
    expect(doorRefusal('GET', '/api/session/n1/older', '/api/session/n1/older')).not.toBeNull()
  }, 60_000)
})

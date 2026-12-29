// A background helper asks for permission: herdr goes by "Waiting for 1 background agent to finish" above the
// prompt and says the session works, Claude's own session record says it waits. The card says so too, shows the
// prompt and takes the answer.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { claudeStatus } from '../../src/core/board.ts'
import { serveBoard } from '../support/board-server.ts'
import { jsonl, type Line, line } from '../support/helper-fixtures.ts'
import { root, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

type Json = Record<string, unknown>
const PROMPT = readFileSync(join(root, 'test/support/screens/ask-permission-helper.txt'), 'utf8')
const IDLE = ['● Done.', '', '─'.repeat(60), '❯ ', '─'.repeat(60), '  ⏵⏵ manual mode on'].join('\n')

/** The board with one session whose turn is over while its helpers run; `record`: what its registry adds. */
async function board(record: Json, helpers = ['Client page'], pending = false, status = 'working') {
  const box = await sandbox()
  const claude = join(box.env.HOME ?? '', '.claude')
  const project = join(claude, 'projects', 'work-shop')
  mkdirSync(join(project, 's1', 'subagents'), { recursive: true })
  mkdirSync(join(claude, 'sessions'), { recursive: true })
  const registry = (more: Json) =>
    writeFileSync(
      join(claude, 'sessions', 'a.json'),
      JSON.stringify({ pid: process.pid, sessionId: 's1', kind: 'interactive', name: 'Shop', startedAt: 0, ...more }),
    )
  registry(record)
  const main = (o: Line): Line => ({ ...o, isSidechain: false })
  writeFileSync(
    join(project, 's1.jsonl'),
    jsonl([
      main(line.user(0, 'Build the page.')),
      ...helpers.flatMap((description, i) => [
        main(line.call(1, `ag${i}`, 'Agent', { description, subagent_type: 'general-purpose' })),
        main(line.result(2, `ag${i}`, 'Async agent launched.', { toolUseResult: { agentId: `a${i}` } })),
      ]),
      ...(pending ? [main(line.call(3, 'own', 'Bash', { command: 'sleep 60' }))] : []),
    ]),
  )
  helpers.forEach((description, i) => {
    const file = join(project, 's1', 'subagents', `agent-a${i}`)
    const meta = { agentType: 'general-purpose', description, toolUseId: `ag${i}`, requestShape: 'background' }
    writeFileSync(`${file}.meta.json`, JSON.stringify(meta))
    writeFileSync(
      `${file}.jsonl`,
      jsonl([line.user(0, 'Take screenshots.'), line.call(1, 'b1', 'Bash', { command: 'rm -f $O/*.png' })]),
    )
  })
  const pane = {
    pane_id: 'p1',
    agent: 'claude',
    agent_session: { value: 's1' },
    agent_status: status,
    cwd: '/work/shop',
  }
  const herdr = (text: string) =>
    box.state({
      'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: pane } },
      'agent read': { text },
      'agent send-keys': { result: null },
    })
  herdr(PROMPT)
  const { url } = await serveBoard(box, { language: 'en' })
  const get = async (path: string): Promise<Json> => (await fetch(`${url}${path}`)).json() as Promise<Json>
  let item: Json | undefined
  for (const end = Date.now() + 10_000; !item && Date.now() < end; await Bun.sleep(25)) {
    const now = await get('/api/board')
    if (!now.stale) item = (now.items as Json[]).find(i => i.key === 's1')
  }
  return { box, url, get, herdr, registry, item: item ?? {} }
}
const waits = { status: 'waiting', waitingFor: 'permission prompt' }

test("a helper's permission prompt: the card waits for the user, shows it and answers it", async () => {
  const b = await board(waits)
  expect(b.item).toMatchObject({
    status: 'blocked',
    column: 'me',
    attention: 'decision',
    question: 'A helper waits for your permission: Client page',
  })
  const detail = await b.get('/api/session/s1')
  const dialog = detail.dialog as { title: string; fingerprint: string; options: { label: string }[] }
  expect(dialog.title).toBe('Bash command · from the general-purpose agent')
  expect(dialog.options.map(o => o.label)).toEqual(['Yes', 'No'])

  const permit = (fingerprint: string) =>
    fetch(`${b.url}/api/session/s1/permit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ session: 's1', fingerprint, option: 2 }),
    })
  const keys = () => b.box.calls().filter(a => a[1] === 'send-keys')
  // Another prompt than the one the user saw gets no key.
  expect((await permit('0'.repeat(24))).ok).toBe(false)
  expect(keys()).toEqual([])
  const answered = permit(dialog.fingerprint)
  await until(() => keys().length > 0, 10_000)
  b.registry({ status: 'busy' })
  b.herdr(IDLE)
  expect((await answered).status).toBe(200)
  expect(keys()).toEqual([['agent', 'send-keys', 'p1', '2']])
})

test('what cannot be told is not said: several helpers, a call of its own running, another reason', async () => {
  const [two, own, input] = await Promise.all([
    board(waits, ['Client page', 'Server part']),
    board(waits, ['Client page'], true),
    board({ status: 'waiting', waitingFor: 'input needed' }),
  ])
  expect(two.item).toMatchObject({ column: 'me', question: 'A helper waits for your permission' })
  expect(own.item).toMatchObject({ column: 'me', question: 'waits for a decision in the terminal' })
  expect(input.item).toMatchObject({ column: 'me', question: 'waits for a decision in the terminal' })
})

test('every other session has the status herdr gives it', async () => {
  const [busy, silent, blocked] = await Promise.all([
    board({ status: 'busy' }),
    board({}),
    board(waits, ['Client page'], true, 'blocked'),
  ])
  for (const { item } of [busy, silent])
    expect(item).toMatchObject({ status: 'working', column: 'work', attention: '' })
  // herdr says it itself: the card's text is the one it had before.
  expect(blocked.item).toMatchObject({ status: 'blocked', question: 'Permission: Bash · sleep 60' })
  expect(claudeStatus('working', { status: 'waiting', waitingFor: 'dialog open' })).toBe('working')
  for (const status of ['idle', 'done', 'unknown'] as const) expect(claudeStatus(status, waits)).toBe(status)
  expect(claudeStatus('working', null)).toBe('working')
})

// How an owner service's answer reaches its session (#1402): behind unsent text it waits, a node's goes
// by the schedule under one request id, and a revoke says by name what it did not deliver. Real master and
// node.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addOwnerService, setAnswerGrant } from '../../src/adapters/owner-services.ts'
import { tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const A = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const M = '9c3f5e4a-7d8f-4a0b-9c2d-3e4f5a6b7c8e'
const DRAFT = 'do not delete the staging'
const OPTIONS = ['--option', 'Delete', '--option', 'Keep']

function configure(box: Sandbox, cfg: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
}

const pane = (box: Sandbox, pane_id: string, value: string) => ({
  pane_id,
  agent: 'claude',
  agent_session: { value },
  agent_status: 'idle',
  cwd: box.dir,
})

/** The box's one session, with `draft` in its input box. */
function screen(box: Sandbox, id: string, sid: string, draft = ''): void {
  const one = pane(box, id, sid)
  box.state({
    'api snapshot': { result: { snapshot: { panes: [one], tabs: [], workspaces: [] } } },
    'pane get': { result: { pane: one } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: sid } } } },
    'agent read': { text: ['─'.repeat(40), `❯ ${draft}`, '─'.repeat(40), '  ? for shortcuts'].join('\n') },
    'agent prompt': { result: {} },
  })
}

async function setup() {
  const pair = await nodePair({
    count: 1,
    masterCfg: { threads: true, decisions: true, scheduleTickSec: 0.2 },
    masterPanes: box => [pane(box, 'm1', M)],
    panes: (_id, box) => [pane(box, 'p1', A)],
  })
  const node = pair.nodes[0] as PairNode
  const master = pair.master
  configure(master.box, { ...pair.masterConfig, port: Number(new URL(master.url).port) })
  configure(node.box, {
    language: 'en',
    port: Number(new URL(node.url).port),
    node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
  })
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  screen(master.box, 'm1', M)
  screen(node.box, 'p1', A)

  const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  Object.assign(process.env, { APPDATA: master.box.env.APPDATA, LOCALAPPDATA: master.box.env.LOCALAPPDATA })
  const added = addOwnerService('Trip')
  if (!added.ok) throw new Error(added.error)
  setAnswerGrant(added.service.key, true)
  Object.assign(process.env, saved)
  const call = async (args: Record<string, unknown>) =>
    JSON.parse((await tool(master.url, 'owner_questions', args, { 'x-board-owner-service': added.token })).text) as {
      ok?: boolean
      code?: string
      repeated?: boolean
      queued?: boolean
      questions: { id: string; session: string; question: string; answerable: boolean; why?: string }[]
    }
  const open = async (question: string) => {
    let found: Awaited<ReturnType<typeof call>>['questions'][number] | undefined
    await until(async () => {
      found = (await call({ op: 'list' })).questions.find(q => q.question === question && q.answerable)
      return found !== undefined
    }, 15_000)
    return found as NonNullable<typeof found>
  }
  const onNode = (...args: string[]) =>
    node.box.run('cli', { args, env: { HERDR_PANE_ID: 'p1', CLAUDE_CODE_SESSION_ID: A } }).exited
  const onMaster = (...args: string[]) =>
    master.box.run('cli', { args, env: { HERDR_PANE_ID: 'm1', CLAUDE_CODE_SESSION_ID: M } }).exited
  const typed = (box: Sandbox, words: string) =>
    box.calls().filter(c => c.includes('prompt') && c.join(' ').includes(words))
  /** A node's ask is taken by a service once the master knows the node's board does. */
  const ready = async () => {
    await until(async () => {
      const r = await onNode('ask', '--service-ok', ...OPTIONS, 'Ready?')
      expect(r.code).toBe(0)
      return (await call({ op: 'list' })).questions.some(q => q.question === 'Ready?' && q.why !== 'old_node')
    }, 15_000)
  }
  return { node, master, added, call, open, onNode, onMaster, typed, ready }
}

for (const where of ['here', 'on a node'] as const)
  test(`an answer waits behind unsent text ${where}`, async () => {
    const s = await setup()
    await s.ready()
    const here = where === 'here'
    const box = here ? s.master.box : s.node.box
    const [id, sid, ask] = here ? (['m1', M, s.onMaster] as const) : (['p1', A, s.onNode] as const)
    expect((await ask('ask', '--service-ok', ...OPTIONS, 'Delete it?')).code).toBe(0)
    const q = await s.open('Delete it?')
    screen(box, id, sid, DRAFT)
    expect(await s.call({ op: 'answer', session: q.session, id: q.id, option: 1 })).toMatchObject({
      ok: true,
      queued: true,
    })
    await Bun.sleep(1500)
    expect(s.typed(box, 'Delete it?')).toEqual([])
    screen(box, id, sid)
    await until(() => s.typed(box, 'Delete it?').length === 1, 20_000)
    expect(s.typed(box, 'Delete it?')[0]?.at(-1)).toStartWith('[board reminder: owner service]')
  }, 120_000)

test('a revoke names its service in what it did not deliver', async () => {
  const s = await setup()
  await s.ready()
  const made = await s.onNode('thread', 'new', '--lane', 'atlas', 'Views')
  const key = /atlas-\d+/.exec(made.stdout)?.[0] as string
  await s.onNode('thread', 'ask', key, '--service-ok', 'Drop the views?')
  const q = await s.open('Drop the views?')
  // The line waits, so that there is one to take back.
  await s.node.proxy.cut('silent')
  expect(await s.call({ op: 'answer', thread: key, id: q.id, text: 'Drop' })).toMatchObject({ queued: true })
  const revoked = await fetch(`${s.master.url}/api/owner-services`, {
    method: 'POST',
    headers: { 'x-board': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'revoke', key: s.added.service.key }),
  })
  expect(revoked.status).toBe(200)
  s.node.proxy.restore()
  await until(async () => (await s.onNode('thread', 'show', key, '--full')).stdout.includes('not delivered'), 15_000)
  expect((await s.onNode('thread', 'show', key, '--full')).stdout).toContain(
    'The answer through service Trip was not delivered and is not in force.',
  )
}, 120_000)

test("a node's reply lost on the way: the line is typed once and counts as delivered", async () => {
  const s = await setup()
  await s.ready()
  await s.onNode('ask', '--service-ok', ...OPTIONS, 'Ship it?')
  const q = await s.open('Ship it?')
  let lost = 0
  s.node.proxy.intercept = async (method, path, forward) => {
    if (method !== 'POST' || !path.endsWith('/message') || lost) return null
    lost++
    await forward()
    // The node typed it, and its hook takes the question off the card there.
    const hook = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/entrypoints/hook.ts')], {
      env: { ...s.node.box.env, HERDR_PANE_ID: 'p1' },
      stdin: new TextEncoder().encode(
        JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: A,
          cwd: s.node.box.dir,
          prompt: s.typed(s.node.box, 'Ship it?')[0]?.at(-1),
        }),
      ),
      stdout: 'ignore',
      stderr: 'inherit',
    })
    await hook.exited
    return new Response('', { status: 502 })
  }
  const answer = { op: 'answer', session: q.session, id: q.id, option: 1 }
  expect(await s.call(answer)).toMatchObject({ ok: true })
  const sends = () => s.node.proxy.received.filter(r => r.request.endsWith('/message')).length
  await until(() => sends() >= 2, 30_000)
  await Bun.sleep(1500)
  expect(s.typed(s.node.box, 'Ship it?')).toHaveLength(1)
  expect(await s.call(answer)).toMatchObject({ ok: true, repeated: true })
}, 120_000)

test("a node's ask with options for its own id from a bare shell is taken, as before", async () => {
  const s = await setup()
  await s.ready()
  const made = await s.onNode('thread', 'new', '--lane', 'atlas', 'Prices')
  const key = /atlas-\d+/.exec(made.stdout)?.[0] as string
  const bare = await s.node.box.run('cli', {
    args: ['thread', 'ask', key, '--option', 'one', '--option', 'two', '--session', A, 'Which price?'],
  }).exited
  expect(bare.code, bare.stderr).toBe(0)
}, 60_000)

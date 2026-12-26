// A confirmation on its way to its session (#1647): it waits behind unsent text, and stops with its grant,
// here and on a node. Real master and node.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addOwnerService, setAnswerGrant } from '../../src/adapters/owner-services.ts'
import { listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { serviceAnswer } from '../../src/adapters/service-answers.ts'
import { tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const A = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const M = '9c3f5e4a-7d8f-4a0b-9c2d-3e4f5a6b7c8e'
const DRAFT = 'do not delete the staging'
const OPTIONS = ['--option', 'Delete', '--option', 'Keep', '--service-confirm']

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

async function setup(env: Record<string, string> = {}) {
  const pair = await nodePair({
    count: 1,
    masterEnv: env,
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
  setAnswerGrant(added.service.key, true, Date.now(), true)
  Object.assign(process.env, saved)
  /** Something done to the master's own files, as its owner's click there would. */
  const atMaster = <T>(fn: () => T): T => {
    Object.assign(process.env, { APPDATA: master.box.env.APPDATA, LOCALAPPDATA: master.box.env.LOCALAPPDATA })
    try {
      return fn()
    } finally {
      Object.assign(process.env, saved)
    }
  }
  const takeGrant = () => atMaster(() => setAnswerGrant(added.service.key, false, Date.now(), true))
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
      const r = await onNode('ask', ...OPTIONS, 'Ready?')
      expect(r.code).toBe(0)
      return (await call({ op: 'list' })).questions.some(q => q.question === 'Ready?' && q.why !== 'old_node')
    }, 15_000)
  }
  return { node, master, added, call, open, onNode, onMaster, typed, ready, atMaster, takeGrant }
}

const LOST = 'The answer through service Trip was not delivered and is not in force.'

type Setup = Awaited<ReturnType<typeof setup>>

/** A confirmation asked by the session here or on the node, and answered while its box holds a draft. */
async function waiting(s: Setup, where: 'here' | 'on a node') {
  const here = where === 'here'
  const box = here ? s.master.box : s.node.box
  const [id, sid, ask] = here ? (['m1', M, s.onMaster] as const) : (['p1', A, s.onNode] as const)
  expect((await ask('ask', ...OPTIONS, 'Delete it?')).code).toBe(0)
  const q = await s.open('Delete it?')
  screen(box, id, sid, DRAFT)
  const answer = { op: 'answer', session: q.session, id: q.id, option: 1 }
  expect(await s.call(answer)).toMatchObject({ ok: true, queued: true })
  await Bun.sleep(1500)
  expect(s.typed(box, 'Delete it?')).toEqual([])
  const clear = () => screen(box, id, sid)
  return { box, q, answer, clear }
}

const closed = async (s: Setup) => (await s.onMaster('decisions', '--done')).stdout

for (const where of ['here', 'on a node'] as const) {
  test(`a confirmation ${where} waits behind unsent text, then is typed once`, async () => {
    const s = await setup()
    await s.ready()
    const w = await waiting(s, where)
    w.clear()
    await until(() => s.typed(w.box, 'Delete it?').length === 1, 20_000)
    expect(s.typed(w.box, 'Delete it?')[0]?.at(-1)).toContain('It holds once and only for what this question names')
    await Bun.sleep(1500)
    expect(s.typed(w.box, 'Delete it?')).toHaveLength(1)
    expect(await s.call(w.answer)).toMatchObject({ ok: true, repeated: true })
    expect(await closed(s)).not.toContain(LOST)
  }, 120_000)

  test(`the grant taken away stops a confirmation ${where} that waits`, async () => {
    const s = await setup()
    await s.ready()
    const w = await waiting(s, where)
    // Only the grant, with nothing taken back: the look before the typing alone must hold it.
    s.takeGrant()
    w.clear()
    await until(async () => (await closed(s)).includes(LOST), 20_000)
    expect(s.typed(w.box, 'Delete it?')).toEqual([])
  }, 120_000)

  test(`a confirmation ${where} whose line is cancelled is recorded as not delivered`, async () => {
    const s = await setup()
    await s.ready()
    const w = await waiting(s, where)
    s.atMaster(() => {
      for (const e of listEntries()) if (e.asked) removeEntry(e.id)
    })
    await until(async () => (await closed(s)).includes(LOST), 20_000)
    w.clear()
    await Bun.sleep(1000)
    expect(s.typed(w.box, 'Delete it?')).toEqual([])
  }, 120_000)
}

/** A prompt typed into the session: its own hook runs. */
async function prompt(box: Sandbox, pane: string, sid: string, text: string): Promise<void> {
  const hook = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/entrypoints/hook.ts')], {
    env: { ...box.env, HERDR_PANE_ID: pane },
    stdin: new TextEncoder().encode(
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sid, cwd: box.dir, prompt: text }),
    ),
    stdout: 'ignore',
    stderr: 'inherit',
  })
  expect(await hook.exited).toBe(0)
}

for (const where of ['here', 'on a node'] as const)
  for (const since of ['the owner answered in the terminal', 'the session asked again'] as const)
    test(`a confirmation ${where} is not typed once ${since}`, async () => {
      const s = await setup()
      await s.ready()
      const w = await waiting(s, where)
      const [pane, sid, ask] = where === 'here' ? (['m1', M, s.onMaster] as const) : (['p1', A, s.onNode] as const)
      if (since === 'the session asked again') expect((await ask('ask', 'Something else?')).code).toBe(0)
      else await prompt(w.box, pane, sid, 'No. Keep it, do not delete anything.')
      w.clear()
      await until(async () => (await closed(s)).includes(LOST), 20_000)
      await Bun.sleep(1000)
      expect(s.typed(w.box, 'Delete it?')).toEqual([])
    }, 120_000)

const UNKNOWN = 'It is not known whether the answer through service Trip arrived'

for (const after of ['the next try gets through', 'no later try does'] as const)
  test(`a node's reply lost after it typed a confirmation, and ${after}: never typed twice nor called void`, async () => {
    const s = await setup(after === 'no later try does' ? { BOARD_CONFIRM_TTL_MS: '8000' } : {})
    await s.ready()
    await s.onNode('ask', ...OPTIONS, 'Ship it?')
    const q = await s.open('Ship it?')
    let lost = 0
    s.node.proxy.intercept = async (method, path, forward) => {
      if (method !== 'POST' || !path.endsWith('/message') || (lost && after === 'the next try gets through'))
        return null
      if (lost++) return new Response('', { status: 502 })
      await forward()
      return new Response('', { status: 502 })
    }
    expect(await s.call({ op: 'answer', session: q.session, id: q.id, option: 1 })).toMatchObject({ ok: true })
    const settled = () => s.atMaster(() => serviceAnswer(q.id))
    await until(() => settled()?.sent === true || settled()?.lost === true, 40_000)
    await Bun.sleep(1500)
    expect(s.typed(s.node.box, 'Ship it?')).toHaveLength(1)
    const records = await closed(s)
    expect(records).not.toContain(LOST)
    expect(records.includes(UNKNOWN)).toBe(after === 'no later try does')
  }, 120_000)

test('a confirmation that waited too long is not typed', async () => {
  const s = await setup({ BOARD_CONFIRM_TTL_MS: '4000' })
  await s.ready()
  const w = await waiting(s, 'here')
  await until(async () => (await closed(s)).includes(LOST), 20_000)
  w.clear()
  await Bun.sleep(1000)
  expect(s.typed(w.box, 'Delete it?')).toEqual([])
}, 120_000)

test('a node asks its master right before typing: the grant taken while the send is under way', async () => {
  const s = await setup()
  await s.ready()
  await s.onNode('ask', ...OPTIONS, 'Ship it?')
  const q = await s.open('Ship it?')
  let taken = false
  s.node.proxy.intercept = async (method, path, forward) => {
    if (method !== 'POST' || !path.endsWith('/message') || taken) return null
    taken = true
    // Past every look of the master's own.
    s.takeGrant()
    return forward()
  }
  expect(await s.call({ op: 'answer', session: q.session, id: q.id, option: 1 })).toMatchObject({ ok: true })
  await until(async () => (await closed(s)).includes(LOST), 20_000)
  expect(taken).toBe(true)
  expect(s.typed(s.node.box, 'Ship it?')).toEqual([])
}, 120_000)

test('a node that cannot ask its master types no confirmation', async () => {
  const s = await setup()
  await s.ready()
  await s.onNode('ask', ...OPTIONS, 'Ship it?')
  const q = await s.open('Ship it?')
  let dropped = 0
  s.node.proxy.intercept = async (method, path) => {
    if (method !== 'POST' || !path.includes('/api/node/uplink/')) return null
    dropped++
    return new Response('', { status: 502 })
  }
  expect(await s.call({ op: 'answer', session: q.session, id: q.id, option: 1 })).toMatchObject({ ok: true })
  // The node gives the master 10 s, and then says no.
  await Bun.sleep(14_000)
  s.node.proxy.intercept = null
  expect(dropped).toBeGreaterThan(0)
  expect(s.typed(s.node.box, 'Ship it?')).toEqual([])
  await until(async () => (await closed(s)).includes(LOST), 20_000)
}, 120_000)

// A node session asks in another session's name (#1402): `board thread ask --session` there reaches the
// master under the named session's key, and is not marked for owner services. Real master and node.
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addOwnerService, setAnswerGrant } from '../../src/adapters/owner-services.ts'
import { dropWaiting } from '../../src/services/service-answers.ts'
import { tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const A = '7a1f3c2e-5b6d-4e8f-9a0b-1c2d3e4f5a6c'
const B = '8b2e4d3f-6c7e-4f9a-8b1c-2d3e4f5a6b7d'

function configure(box: Sandbox, cfg: Record<string, unknown>): void {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
}

test("a node's ask in another session's name is never marked for services; its own is", async () => {
  const pair = await nodePair({
    count: 1,
    masterCfg: { threads: true, decisions: true, scheduleTickSec: 0.2 },
    masterPanes: () => [],
    panes: (_id, box) =>
      [A, B].map((value, i) => ({
        pane_id: `p${i + 1}`,
        agent: 'claude',
        agent_session: { value },
        agent_status: 'idle',
        cwd: box.dir,
      })),
  })
  const node = pair.nodes[0] as PairNode
  configure(pair.master.box, { ...pair.masterConfig, port: Number(new URL(pair.master.url).port) })
  configure(node.box, {
    language: 'en',
    port: Number(new URL(node.url).port),
    node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
  })
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)

  const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  Object.assign(process.env, { APPDATA: pair.master.box.env.APPDATA, LOCALAPPDATA: pair.master.box.env.LOCALAPPDATA })
  const added = addOwnerService('Trip')
  if (!added.ok) throw new Error(added.error)
  setAnswerGrant(added.service.key, true)
  Object.assign(process.env, saved)
  const list = async () =>
    JSON.parse(
      (await tool(pair.master.url, 'owner_questions', { op: 'list' }, { 'x-board-owner-service': added.token })).text,
    ).questions as { id: string; question: string; answerable: boolean; why?: string }[]

  const untilOpen = async (question: string) => {
    let found: Awaited<ReturnType<typeof list>>[number] | undefined
    await until(async () => {
      found = (await list()).find(q => q.question === question && q.answerable)
      return found !== undefined
    }, 15_000)
    return found as NonNullable<typeof found>
  }

  // As session A in its own pane.
  const asA = (...args: string[]) =>
    node.box.run('cli', { args, env: { HERDR_PANE_ID: 'p1', CLAUDE_CODE_SESSION_ID: A } }).exited
  const made = await asA('thread', 'new', '--lane', 'atlas', 'Prices')
  const key = /atlas-\d+/.exec(made.stdout)?.[0] as string
  expect(key, made.stderr).toBeString()
  // The node is known to take a named answer once its status came.
  await until(async () => {
    const own = await asA('thread', 'ask', key, '--service-ok', 'Mine?')
    expect(own.code, own.stderr).toBe(0)
    return (await list()).some(q => q.question === 'Mine?' && q.why !== 'old_node')
  }, 15_000)
  // Its card here follows the node's a moment later.
  await untilOpen('Mine?')

  const foreign = await asA('thread', 'ask', key, '--service-ok', 'Theirs?', '--session', B)
  expect(foreign.code, foreign.stderr).toBe(0)
  expect((await list()).filter(q => q.question === 'Theirs?')).toMatchObject([{ answerable: false, why: 'board_only' }])

  // Its own plain question, answered through the service: the line reaches the node, whose hook takes
  // the question off the card there.
  await asA('thread', 'ask', key, '--service-ok', 'Ship it?')
  const q = await untilOpen('Ship it?')
  const pane = { pane_id: 'p1', agent: 'claude', agent_session: { value: A }, agent_status: 'idle', cwd: node.box.dir }
  node.box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
    'pane get': { result: { pane } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: A } } } },
    'agent read': { text: ['─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'].join('\n') },
    'agent prompt': { result: {} },
  })
  const card = () => JSON.parse(readFileSync(join(node.box.cards, `${A}.json`), 'utf8')) as { ask?: string }
  expect(card().ask).toBe('Ship it?')
  const got = await tool(
    pair.master.url,
    'owner_questions',
    { op: 'answer', thread: key, id: q.id, text: 'yes' },
    { 'x-board-owner-service': added.token },
  )
  expect(JSON.parse(got.text)).toMatchObject({ ok: true })
  const typed = () => node.box.calls().find(c => c.join(' ').includes('[board reminder: owner service]'))
  await until(() => typed() !== undefined, 15_000)
  // A prompt typed into the session on the node: the owner's, or the service's line.
  const prompt = async (text: string) => {
    const hook = Bun.spawn([process.execPath, join(import.meta.dir, '../../src/entrypoints/hook.ts')], {
      env: { ...node.box.env, HERDR_PANE_ID: 'p1' },
      stdin: new TextEncoder().encode(
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: A, cwd: node.box.dir, prompt: text }),
      ),
      stdout: 'ignore',
      stderr: 'inherit',
    })
    expect(await hook.exited).toBe(0)
  }
  await prompt(typed()?.at(-1) as string)
  expect(card().ask ?? '').toBe('')

  const answer = async (thread: string, id: string) =>
    JSON.parse(
      (
        await tool(
          pair.master.url,
          'owner_questions',
          { op: 'answer', thread, id, text: 'Delete' },
          { 'x-board-owner-service': added.token },
        )
      ).text,
    ) as { ok: boolean; code?: string; queued?: boolean }
  const newThread = async (title: string) => {
    const out = await asA('thread', 'new', '--lane', 'atlas', title)
    return /atlas-\d+/.exec(out.stdout)?.[0] as string
  }
  const typedWith = (words: string) => node.box.calls().filter(c => c.includes('prompt') && c.join(' ').includes(words))

  // Two open threads with the same words: the first was answered in the terminal, the second asks anew.
  const rows = await newThread('Rows')
  await asA('thread', 'ask', rows, '--service-ok', 'Delete the rows?')
  const first = await untilOpen('Delete the rows?')
  await prompt('Keep them')
  await asA('thread', 'ask', await newThread('More rows'), 'Delete the rows?')
  await new Promise(r => setTimeout(r, 1000))
  expect(await answer(rows, first.id)).toMatchObject({ ok: false, code: 'gone' })
  expect(card().ask).toBe('Delete the rows?')
  expect(typedWith('Delete the rows?')).toEqual([])

  // Answered in the node's terminal while the master cannot hear of it: the node does not type the
  // service's answer, and the service is told that it did not arrive.
  const table = await newThread('Table')
  await asA('thread', 'ask', table, '--service-ok', 'Drop the table?')
  const last = await untilOpen('Drop the table?')
  await node.proxy.cut('silent')
  await prompt('Keep it')
  expect(card().ask ?? '').toBe('')
  expect(await answer(table, last.id)).toMatchObject({ ok: true, queued: true })
  node.proxy.restore()
  await until(async () => (await answer(table, last.id)).code === 'undelivered', 30_000)
  expect(typedWith('Drop the table?')).toEqual([])
  // The master's thread does not show it as the owner's answer.
  const shown = (await asA('thread', 'show', table, '--full')).stdout
  expect(shown).toContain('The answer through service Trip was not delivered and is not in force.')

  // The grant taken away while the line still waits: the question, open on the node, is the owner's again.
  const views = await newThread('Views')
  await asA('thread', 'ask', views, '--service-ok', 'Drop the views?')
  const open = await untilOpen('Drop the views?')
  await node.proxy.cut('silent')
  expect(await answer(views, open.id)).toMatchObject({ ok: true, queued: true })
  Object.assign(process.env, { APPDATA: pair.master.box.env.APPDATA, LOCALAPPDATA: pair.master.box.env.LOCALAPPDATA })
  setAnswerGrant(added.service.key, false)
  dropWaiting(added.service.key)
  Object.assign(process.env, saved)
  node.proxy.restore()
  await until(async () => (await asA('thread', 'show', views, '--full')).stdout.includes('not delivered'), 15_000)
  expect((await asA('thread', 'show', views)).stdout).toMatch(/\bowner\b.*Drop the views\?/s)
  expect(card().ask).toBe('Drop the views?')
  expect(typedWith('Drop the views?')).toEqual([])
}, 120_000)

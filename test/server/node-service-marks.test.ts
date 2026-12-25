// A node session asks in another session's name (#1402): `board thread ask --session` there reaches the
// master under the named session's key, and is not marked for owner services. Real master and node.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addOwnerService, setAnswerGrant } from '../../src/adapters/owner-services.ts'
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
    masterCfg: { threads: true, decisions: true },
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
    return (await list()).some(q => q.question === 'Mine?' && q.answerable)
  }, 15_000)

  const foreign = await asA('thread', 'ask', key, '--service-ok', 'Theirs?', '--session', B)
  expect(foreign.code, foreign.stderr).toBe(0)
  expect((await list()).filter(q => q.question === 'Theirs?')).toMatchObject([{ answerable: false, why: 'board_only' }])

  // A confirmation: refused in another session's name, with the reason; its own goes through.
  const release = ['--option', 'Release', '--option', 'No', '--service-confirm']
  const refused = await asA('thread', 'ask', key, ...release, 'Release theirs?', '--session', B)
  expect(refused.code).not.toBe(0)
  expect(refused.stderr + refused.stdout).toContain('the session --session names did not ask it')
  const card = await asA('ask', ...release, 'Release card?', '--session', B)
  expect(card.code).not.toBe(0)
  expect((await list()).map(q => q.question)).not.toContain('Release theirs?')
  Object.assign(process.env, { APPDATA: pair.master.box.env.APPDATA, LOCALAPPDATA: pair.master.box.env.LOCALAPPDATA })
  setAnswerGrant(added.service.key, true, Date.now(), true)
  Object.assign(process.env, saved)
  const own = await asA('thread', 'ask', key, ...release, 'Release mine?')
  expect(own.code, own.stderr).toBe(0)
  expect((await list()).filter(q => q.question === 'Release mine?')).toMatchObject([
    { mark: 'confirm', answerable: true },
  ])
}, 90_000)

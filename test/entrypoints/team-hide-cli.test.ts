// `board team hide | unhide` (#1718) against a running board in a sandbox and a hub in this process:
// a topic goes out of the list and back, the general chat is refused, the other side gets nothing,
// and a closed profile's session is refused the whole command.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSED_COMMANDS } from '../../src/core/closed-view.ts'
import { generateKey, type KeyPair } from '../../src/core/team.ts'
import { teamAgents } from '../../src/entrypoints/team-agents-cli.ts'
import { type Harness, question, startHarness } from '../hub/harness.ts'
import { serveBoard } from '../support/board-server.ts'
import { sandbox } from '../support/sandbox.ts'

setDefaultTimeout(60_000)

const TOPIC = '6f1c2a4e-8b3d-4c5e-9f7a-1b2c3d4e5f60'

let hub: Harness
beforeAll(async () => {
  hub = await startHarness()
})
afterAll(() => hub.stop())

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 10_000
  for (;;) {
    const v = await fn()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error(`timed out: ${what} (${JSON.stringify(v)})`)
    await Bun.sleep(50)
  }
}

test('board team hide and unhide on a running board', async () => {
  const box = await sandbox()
  const me = await generateKey()
  const anna = (await generateKey()) as KeyPair
  ;(await hub.join(me, 'me')).close()
  const annaClient = await hub.join(anna, 'anna')
  const state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'team-key.json'), JSON.stringify({ v: 1, ...me }), { mode: 0o600 })
  const { url } = await serveBoard(box, { language: 'en', team: { hub: hub.url.replace(/\/v1$/, ''), name: 'me' } })
  const view = await waitFor(
    async () => (await (await fetch(`${url}/api/team`)).json()) as { state?: string; roster?: unknown[] },
    v => v.state === 'online' && (v.roster?.length ?? 0) > 0,
    'the board online at the hub with anna in the roster',
  )
  annaClient.send({
    t: 'send',
    env: await question(anna, me.pub, 'done, thanks', {
      body: { text: 'done, thanks', thread: { id: TOPIC, title: 'Old report' } },
    }),
  })
  const threads = async () =>
    ((await (await fetch(`${url}/api/team/threads`)).json()) as { threads: { id: string; hidden?: boolean }[] }).threads
  const hidden = async () => (await threads()).find(t => t.id === TOPIC)?.hidden
  await waitFor(threads, list => list.some(t => t.id === TOPIC), 'the topic is here')

  const ctx = {
    webPort: Number(new URL(url).port),
    roster: view.roster ?? [],
    self: () => Promise.reject(new Error('not asked')),
    find: () => Promise.reject(new Error('not asked')),
  }
  expect(await teamAgents('hide', [TOPIC.slice(0, 8)], ctx)).toContain('hidden from the list')
  expect(await hidden()).toBe(true)
  expect(await teamAgents('unhide', [TOPIC.slice(0, 8)], ctx)).toBe('ok · back in the list')
  expect(await hidden()).toBeUndefined()
  await expect(teamAgents('hide', ['anna'], ctx)).rejects.toThrow('no such thread')
  await expect(teamAgents('hide', [TOPIC.slice(0, 8)], { ...ctx, canRead: () => false })).rejects.toThrow(
    'no lane shared',
  )
  expect(await hidden()).toBeUndefined()
  // A closed profile's session is refused every `board team` command (#1642).
  expect(CLOSED_COMMANDS.team).toBe('refused')
})

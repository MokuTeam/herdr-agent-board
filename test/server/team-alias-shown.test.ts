// A leading `@Name.handle` is read as `@alias` (#1685) where the reader's board sees the alias: in
// `board team thread`, never in `--json`. What is sent stays the full address, as before.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKey, type KeyPair } from '../../src/core/team.ts'
import type { DirectoryEntry } from '../../src/core/team-wire.ts'
import { teamAgents } from '../../src/entrypoints/team-agents-cli.ts'
import { type Client, type Harness, msgOf, question, startHarness } from '../hub/harness.ts'
import { serveBoard, sharedSandbox } from '../support/board-server.ts'
import type { Sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const stateOf = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
const get = async <T>(url: string, path: string): Promise<T> => (await (await fetch(url + path)).json()) as T

describe('a published alias in a thread read by this board (#1685)', () => {
  const sandbox = sharedSandbox()
  let url = ''
  let hub: Harness
  let me: KeyPair
  let anna: KeyPair
  let bob: KeyPair
  let annaClient: Client
  let bobClient: Client
  let sent = 0
  let thread = ''
  const until = async (cond: () => Promise<boolean>, what: string) => {
    const end = Date.now() + 8000
    while (!(await cond())) {
      if (Date.now() > end) throw new Error(`timed out: ${what}`)
      await Bun.sleep(25)
    }
  }
  /** A peer's directory, as this board then keeps it. */
  async function publish(from: KeyPair, client: Client, agents: DirectoryEntry[], listed = agents) {
    // Aliases travel in the signed text, the entries keep their shape (#1656).
    const text = `agent directory aliases/1 ${JSON.stringify(agents.map(a => a.alias ?? null))}`
    const env = await question(
      from,
      me.pub,
      text,
      { body: { text, agents: agents.map(({ alias: _, ...a }) => a) } },
      new Date(Date.now() + ++sent).toISOString(),
    )
    client.send({ t: 'send', env })
    const aliases = JSON.stringify(listed.map(a => a.alias ?? null))
    await until(async () => {
      const { peers } = await get<{ peers: { peer: string; agents: DirectoryEntry[] }[] }>(url, '/api/team/directory')
      const kept = peers.find(p => p.peer === from.pub)
      return JSON.stringify(kept?.agents.map(a => a.alias ?? null)) === aliases
    }, 'the directory')
  }
  const read = async (...flags: string[]) => {
    const { roster } = await get<{ roster: unknown[] }>(url, '/api/team')
    return teamAgents('thread', [thread, ...flags], {
      webPort: Number(new URL(url).port),
      roster,
      self: () => Promise.reject(new Error('no session')),
      find: () => Promise.reject(new Error('no session')),
    })
  }

  beforeAll(async () => {
    hub = await startHarness()
    me = await generateKey()
    anna = await generateKey()
    bob = await generateKey()
    ;(await hub.join(me, 'me')).close()
    annaClient = await hub.join(anna, 'anna', undefined, ['threads', 'replies'])
    bobClient = await hub.join(bob, 'bob', undefined, ['threads', 'replies'])
    const box = await sandbox()
    mkdirSync(stateOf(box), { recursive: true })
    writeFileSync(join(stateOf(box), 'team-key.json'), JSON.stringify({ v: 1, ...me }), { mode: 0o600 })
    ;({ url } = await serveBoard(box, { language: 'en', team: { hub: hub.url.replace(/\/v1$/, ''), name: 'me' } }))
    await until(
      async () =>
        (await get<{ roster: { online: boolean }[] }>(url, '/api/team')).roster.filter(p => p.online).length === 2,
      'the roster',
    )
    await publish(anna, annaClient, [{ code: 'helper', alias: 'desk' }, { code: 'ops' }])
  })
  afterAll(() => hub.stop())

  test('sent in full as before; read short, and as written with --json', async () => {
    const r = await fetch(`${url}/api/team/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ to: anna.pub, text: '@desk ping' }),
    })
    thread = ((await r.json()) as { thread: string }).thread
    expect(msgOf((await annaClient.take('deliver')).env).body).toMatchObject({
      text: '@anna.helper ping',
      at: 'helper',
    })
    expect(await read()).toContain('| @desk ping')
    expect(await read('--json')).toContain('"text":"@anna.helper ping"')
  })

  test('the alias moved to another agent: the message shows whom it was written to, in full', async () => {
    await publish(anna, annaClient, [{ code: 'helper' }, { code: 'ops', alias: 'desk' }])
    expect(await read()).toContain('| @anna.helper ping')
  })

  test('a word two boards publish: in full', async () => {
    await publish(anna, annaClient, [{ code: 'helper', alias: 'desk' }, { code: 'ops' }])
    expect(await read()).toContain('| @desk ping')
    // The board lists an alias two peers publish for neither.
    await publish(bob, bobClient, [{ code: 'rev', alias: 'desk' }], [{ code: 'rev' }])
    expect(await read()).toContain('| @anna.helper ping')
  })
})

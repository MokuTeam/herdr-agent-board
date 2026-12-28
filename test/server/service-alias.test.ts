// A service's word after the service is gone (#1662), through the real routes: a service agent of the
// team and an owner service are added, their words go out in the directory, and while they are there
// an alias of that word is refused as a service's. Removed, the word can be a session's alias; a
// message to `@Name.word` and to `@word` reaches that session, and the same service added again
// gets the word with a number.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { addOwnerService, revokeOwnerService } from '../../src/adapters/owner-services.ts'
import { listEntries } from '../../src/adapters/schedule-store.ts'
import { generateKey } from '../../src/core/team.ts'
import { type Harness, question, startHarness } from '../hub/harness.ts'
import { serveBoard } from '../support/board-server.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(60_000)

const CLAUDE = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'

let hub: Harness
beforeAll(async () => {
  hub = await startHarness()
})
afterAll(() => hub.stop())

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 15_000
  for (;;) {
    const v = await fn()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error(`timed out: ${what} (${JSON.stringify(v)})`)
    await Bun.sleep(50)
  }
}

/** The board's own modules run against the box's folders. */
function inBox<T>(box: Sandbox, fn: () => T): T {
  const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  process.env.APPDATA = box.env.APPDATA
  process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

interface Agents {
  exposed?: { code: string; alias?: string; session: { key: string } }[]
}

test('a removed service frees its word for an alias; a service there holds it', async () => {
  const box = await sandbox()
  const me = await generateKey()
  const anna = await generateKey()
  ;(await hub.join(me, 'me', undefined, ['threads'])).close()
  const annaClient = await hub.join(anna, 'anna', undefined, ['threads'])
  const state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'team-key.json'), JSON.stringify({ v: 1, ...me }), { mode: 0o600 })
  const cfg = {
    language: 'en',
    categories: [{ id: 'home', title: 'Home', color: 'green' }],
    wakeUrl: null,
    refreshSec: 1,
    team: { hub: hub.url.replace(/\/v1$/, ''), name: 'me' },
  }
  const file = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(cfg))
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            { pane_id: 'p1', agent: 'claude', agent_session: { value: CLAUDE }, agent_status: 'working', cwd: box.dir },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
  })
  const { url } = await serveBoard(box, cfg, { TEST_LIVE_CONFIG: '1' })
  const get = async <T>(path: string): Promise<T> => (await (await fetch(`${url}${path}`)).json()) as T
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(body),
    })
    return [res.status, (await res.json()) as Record<string, unknown>] as const
  }
  const alias = (name: string | null) => post('/api/team/agents', { publishAlias: { key: CLAUDE, name } })
  const exposed = async () => (await get<Agents>('/api/team/agents')).exposed ?? []
  const codeOf = async (key: string) => (await exposed()).find(e => e.session.key === key)?.code
  // A switch saved sends the list again: a card that has just come up gets its word at once.
  const listed = (key: string) =>
    waitFor(
      async () => {
        await post('/api/team/agents', { peer: anna.pub, on: true, lanes: ['home'] })
        return codeOf(key)
      },
      c => !!c,
      `a word for ${key}`,
    )

  await waitFor(
    () => get<{ state?: string; roster?: unknown[] }>('/api/team'),
    v => v.state === 'online' && (v.roster?.length ?? 0) > 0,
    'anna in the roster',
  )
  expect((await post('/api/team/agents', { peer: anna.pub, on: true, lanes: ['home'] }))[0]).toBe(200)

  inBox(box, () => writeCard(CLAUDE, { category: 'home', name: 'Scout' }))

  // The same two paths for a service agent of the team and for an owner service.
  const kinds = [
    {
      word: 'juno',
      add: async () => {
        expect((await post('/api/team/services', { add: { name: 'Juno', lane: 'home' } }))[0]).toBe(200)
        return 'service-juno'
      },
      remove: async (key: string) => expect((await post('/api/team/services', { remove: key }))[0]).toBe(200),
    },
    {
      word: 'vesta',
      add: async () =>
        inBox(box, () => {
          const r = addOwnerService('Vesta')
          if (!r.ok) throw new Error(r.error)
          return r.service.key
        }),
      remove: async (key: string) => {
        inBox(box, () => String(revokeOwnerService(key)))
      },
    },
  ]
  await listed(CLAUDE)
  for (const { word, add, remove } of kinds) {
    const key = await add()
    expect(await listed(key)).toBe(word)

    expect(await alias(word)).toEqual([409, { ok: false, error: 'alias_service' }])

    await remove(key)
    await waitFor(
      () => codeOf(key),
      c => !c,
      `${key} gone`,
    )
    expect(await alias(word)).toEqual([200, { ok: true }])
    expect((await exposed()).find(e => e.session.key === CLAUDE)).toMatchObject({ alias: word, former: true })

    // Added again under its name: the alias keeps the word, the service gets it with a number.
    const again = await add()
    expect(await listed(again)).toBe(`${word}-2`)
    expect((await exposed()).find(e => e.session.key === CLAUDE)?.alias).toBe(word)

    // To `@me.word` and to `@word`: both are the session's.
    for (const to of [`@me.${word}`, `@${word}`]) {
      const id = crypto.randomUUID()
      annaClient.send({
        t: 'send',
        env: await question(anna, me.pub, `${to} hi`, {
          // Anna's board writes the word of `@Name.word` as the message's `at`, from the list this board sent.
          body: { text: `${to} hi`, thread: { id, title: to }, ...(to.startsWith('@me.') && { at: word }) },
        }),
      })
      await waitFor(
        async () => inBox(box, listEntries),
        entries => entries.some(e => e.key === CLAUDE && String(e.teamThread).endsWith(id)),
        `${to} for the session`,
      )
    }
    expect((await alias(null))[0]).toBe(200)
  }
  annaClient.close()
})

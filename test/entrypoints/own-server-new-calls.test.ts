// main's calls to the web board's port since the board on its own server last met it (#811-#1207:
// board tail and the others through boardCall, board team channel, board ns-sessions, board send
// --now, board switch's commit, the MCP's stdio relay `board mcp --http`) on the board's own server:
// its port there takes nothing without the board's local key (server/app.ts), so each sends it
// (adapters/local-key.ts localFetch), as the board command's older calls do
// (own-server-calls.test.ts). On a PC each goes as it went: no key, even with one on file. The board
// here is a stand-in on a port of the test's own that refuses a call without the key, as the board
// does on its server.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOCAL_KEY_HEADER, localFetch } from '../../src/adapters/local-key.ts'
import { deliverUrgent } from '../../src/adapters/send-urgent.ts'
import { createHttpRelay } from '../../src/entrypoints/mcp-relay.ts'
import { boardCall } from '../../src/entrypoints/node-remote-cli.ts'
import { nsSessionsCommand } from '../../src/entrypoints/ns-sessions-cli.ts'
import { commitThrough } from '../../src/entrypoints/switch-cli.ts'
import { teamChannel } from '../../src/entrypoints/team-agents-cli.ts'
import { isolatedHome } from '../support/env.ts'
import { board, socketIn, writeConfig } from '../support/own-server.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(60_000)

const KEY = 'k'.repeat(43)
const CHANNEL = '0123abcd-4567-49ab-8def-0123456789ab'
/** The channel as `board team channel` takes it: its id's start. */
const REF = CHANNEL.slice(0, 8)
const SERVER = { serverMode: { domain: 'board.example.com', socket: '/srv/board/board.sock' } }

/** The web board on a port of the test's own: the paths asked and the key each sent ('' for none). */
function boardStub(key: string | null) {
  const asked: [string, string][] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      asked.push([path, req.headers.get(LOCAL_KEY_HEADER) ?? ''])
      if (key !== null && req.headers.get(LOCAL_KEY_HEADER) !== key)
        return Response.json({ error: 'key' }, { status: 403 })
      if (path === '/api/team')
        return Response.json({ hub: 'ws://hub.example.com:7443', state: 'online', me: { name: 'me' }, roster: [] })
      if (path === '/api/team/threads')
        return Response.json({
          threads: [{ key: `team/${CHANNEL}`, scope: 'team', id: CHANNEL, title: 'Ops', members: [] }],
        })
      if (path === '/api/ns-sessions/list') return Response.json({ ok: true, entries: [] })
      if (path === '/mcp') return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
      return Response.json({ ok: true })
    },
  })
  return { port: Number(server.port), asked, stop: () => void server.stop(true) }
}

/** The board's local key in the sandbox's state folder, as the board makes it. */
function keyOnFile(box: Sandbox): void {
  const state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'local-key'), `${KEY}\n`, { mode: 0o600 })
}

/** Each helper as the board command calls it, with `cfg`'s fetch for the port. */
async function helpers(port: number, cfg: Record<string, unknown>): Promise<void> {
  const ask = localFetch(cfg)
  expect((await boardCall(port, '/api/session/k?tail=3', { ask }))?.status).toBe(200)
  expect(await nsSessionsCommand(['list'], port, { fetch: ask, print: () => {} })).toBe(0)
  expect(typeof (await teamChannel(['delete', REF], { webPort: port, roster: [], ask }))).toBe('string')
  expect(await commitThrough(port, { from: 'a', to: 'b' }, ask)).toEqual({ ok: true })
  const target = { key: 'k', session: 'k', pane: 'w1-1', agent: 'claude', device: null, day: false, sleeping: false }
  expect(await deliverUrgent({ target: target as never, prompt: 'hi', port, fetchFn: ask })).toEqual({ ok: true })
  const relay = createHttpRelay({ url: `http://127.0.0.1:${port}/mcp`, headers: {}, fetch: ask })
  expect(await relay.handle('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')).toContain('"tools"')
}

const HELPER_PATHS = [
  '/api/session/k',
  '/api/ns-sessions/list',
  '/api/team/threads',
  `/api/team/threads/team/${CHANNEL}/delete`,
  '/api/switch/commit',
  '/api/session/k/urgent',
  '/mcp',
]

describe("the board's own server: main's new calls carry the key", () => {
  test('tail (boardCall), ns-sessions, team channel, switch commit, send --now, the MCP relay', async () => {
    isolatedHome()
    const { ensureLocalKey } = await import('../../src/adapters/local-key.ts')
    const key = ensureLocalKey()
    const stub = boardStub(key)
    try {
      await helpers(stub.port, SERVER)
      expect(stub.asked).toEqual(HELPER_PATHS.map(p => [p, key]))
    } finally {
      stub.stop()
    }
  })

  test('the board command: board ns-sessions list and board team channel delete send it', async () => {
    const box = await sandbox()
    keyOnFile(box)
    const stub = boardStub(KEY)
    try {
      writeConfig(box, {
        serverMode: { domain: 'board.example.com', socket: socketIn(box.dir) },
        port: stub.port,
        team: { hub: 'ws://hub.example.com:7443', name: 'me' },
      })
      const ns = await board(box, ['ns-sessions', 'list'])
      expect([ns.code, ns.stdout]).toEqual([0, 'no NetSuite sessions in the store\n'])
      const ch = await board(box, ['team', 'channel', 'delete', REF])
      expect(ch.code).toBe(0)
      expect(stub.asked.filter(([p]) => p !== '/api/team')).toEqual([
        ['/api/ns-sessions/list', KEY],
        ['/api/team/threads', KEY],
        [`/api/team/threads/team/${CHANNEL}/delete`, KEY],
      ])
      expect(stub.asked.every(([, k]) => k === KEY)).toBe(true)
    } finally {
      stub.stop()
    }
  })
})

describe('a PC (no serverMode): the calls as they went', () => {
  test('no key, even with one on file', async () => {
    isolatedHome()
    const { ensureLocalKey } = await import('../../src/adapters/local-key.ts')
    ensureLocalKey()
    const stub = boardStub(null)
    try {
      await helpers(stub.port, {})
      expect(stub.asked).toEqual(HELPER_PATHS.map(p => [p, '']))
    } finally {
      stub.stop()
    }
  })

  test('the board command: no key', async () => {
    const box = await sandbox()
    keyOnFile(box)
    const stub = boardStub(null)
    try {
      writeConfig(box, { port: stub.port, team: { hub: 'ws://hub.example.com:7443', name: 'me' } })
      const ns = await board(box, ['ns-sessions', 'list'])
      expect([ns.code, ns.stdout]).toEqual([0, 'no NetSuite sessions in the store\n'])
      expect((await board(box, ['team', 'channel', 'delete', REF])).code).toBe(0)
      expect(stub.asked.every(([, k]) => k === '')).toBe(true)
      expect(stub.asked.map(([p]) => p)).toContain(`/api/team/threads/team/${CHANNEL}/delete`)
    } finally {
      stub.stop()
    }
  })
})

// /mcp's own guards (#813, server/routes/mcp.ts), as the route table dispatches it: the network side
// never reaches it (a remote listener and a relayed request are marked remote, a peer that is not
// loopback is refused) and the caller headers are read on every request, never kept.
import { describe, expect, test } from 'bun:test'
import type { Caller, HttpMcp } from '../../src/entrypoints/mcp-http.ts'
import { dispatch, type GuardState } from '../../src/server/http.ts'
import { callerOf, type FindCaller, mcpRoutes, readCaller } from '../../src/server/routes/mcp.ts'

const state: GuardState = { port: 12422, token: 't', stale: () => false }

function routes() {
  const seen: (Caller | null)[] = []
  const mcp: HttpMcp = {
    async handle(text, caller) {
      seen.push(caller)
      const id = (JSON.parse(text) as { id?: unknown }).id
      return id === undefined ? null : JSON.stringify({ jsonrpc: '2.0', id, result: {} })
    },
  }
  const find = (ref: { pane?: string; session?: string; workspace?: string }) =>
    ref.session === 'anna-1' || ref.pane === 'p1'
      ? { pane: 'p1', cwd: '/work/anna', configDir: '/home/anna/.claude-work' }
      : ref.session === 'day-1'
        ? { cwd: '/work/day', configDir: '/home/day/.claude' }
        : ref.session === 'codex-day-1'
          ? { agent: 'codex', day: true, cwd: 'C:\\Work' }
          : ref.workspace === 'w12'
            ? { session: 'day-1', cwd: '/work/day', configDir: '/home/day/.claude' }
            : null
  return { table: mcpRoutes({ mcp, find }), seen }
}

const req = (headers: Record<string, string> = {}, body = '{"jsonrpc":"2.0","id":1,"method":"ping"}') =>
  new Request('http://127.0.0.1:12422/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })

const send = (table: ReturnType<typeof routes>['table'], r: Request, s: GuardState = state, peer = '127.0.0.1') =>
  dispatch(table, r, new URL(r.url), '/mcp', s, () => peer)

describe('/mcp', () => {
  test('through a remote listener or a relay, and from a peer that is not loopback: not found, nothing run', async () => {
    const { table, seen } = routes()
    expect((await send(table, req(), { ...state, remote: true })).status).toBe(404)
    expect((await send(table, req(), state, '192.168.1.20')).status).toBe(404)
    expect((await send(table, req(), state, '100.64.0.7')).status).toBe(404)
    const service = req({ 'x-board-owner-service': 'invalid' })
    expect((await send(table, service, { ...state, remote: true })).status).toBe(404)
    expect((await send(table, service, state, '100.64.0.7')).status).toBe(404)
    expect(seen).toEqual([])
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1'])
      expect((await send(table, req(), state, peer)).status).toBe(200)
  })

  test('the caller per request: a pane, a key the board knows, headless session/workspace, none', async () => {
    const { table, seen } = routes()
    await send(table, req({ 'x-board-pane': 'p1' }))
    await send(table, req({ 'x-board-pane': 'p1', 'x-board-session': 'stale-old', 'x-board-workspace': 'w0' }))
    await send(table, req({ 'x-board-session': 'anna-1' }))
    await send(table, req({ 'x-board-session': 'day-1', 'x-board-workspace': 'w12' }))
    await send(table, req({ 'x-board-session': 'codex-day-1' }))
    await send(table, req({ 'x-board-workspace': 'w12' }))
    await send(table, req({ 'x-board-workspace': 'w99' }))
    await send(table, req({ 'x-board-session': 'pane-w2:p9' }))
    await send(table, req())
    expect(seen).toEqual([
      { pane: 'p1', cwd: '/work/anna', configDir: '/home/anna/.claude-work' },
      { pane: 'p1', cwd: '/work/anna', configDir: '/home/anna/.claude-work', workspace: 'w0' },
      { pane: 'p1', session: 'anna-1', cwd: '/work/anna', configDir: '/home/anna/.claude-work' },
      { session: 'day-1', cwd: '/work/day', configDir: '/home/day/.claude', workspace: 'w12' },
      { session: 'codex-day-1', agent: 'codex', day: true, cwd: 'C:\\Work' },
      { session: 'day-1', cwd: '/work/day', configDir: '/home/day/.claude', workspace: 'w12' },
      { workspace: 'w99' },
      { session: 'pane-w2:p9' },
      null,
    ])
  })

  test('a notification: 202 and no body; a message too large: 413', async () => {
    const { table } = routes()
    const note = await send(table, req({}, '{"jsonrpc":"2.0","method":"notifications/initialized"}'))
    expect([note.status, await note.text()]).toEqual([202, ''])
    expect((await send(table, req({}, `"${'x'.repeat(1 << 20)}"`))).status).toBe(413)
  })

  test('caller headers that cannot be a pane, key or workspace', () => {
    const find = () => null
    const of = (h: Record<string, string>) => callerOf(new Request('http://127.0.0.1/mcp', { headers: h }), find)
    expect(of({ 'x-board-pane': 'w5:p2P' })).toEqual({ pane: 'w5:p2P' })
    expect(of({ 'x-board-pane': '-x' })).toBe('X-Board-Pane is not a herdr pane id')
    expect(of({ 'x-board-pane': 'a b' })).toBe('X-Board-Pane is not a herdr pane id')
    expect(of({ 'x-board-workspace': 'w12' })).toEqual({ workspace: 'w12' })
    expect(of({ 'x-board-workspace': '-x' })).toBe('X-Board-Workspace is not a herdr workspace id')
    expect(of({ 'x-board-workspace': 'a b' })).toBe('X-Board-Workspace is not a herdr workspace id')
    expect(of({ 'x-board-session': '--session' })).toBe('X-Board-Session is not a session key')
    expect(of({ 'x-board-session': 'C:/Users/anna/.pi/sessions/one file.jsonl' })).toEqual({
      session: 'C:/Users/anna/.pi/sessions/one file.jsonl',
    })
    expect(of({})).toBeNull()
  })
})

describe('the caller of a start, on a board that has not read herdr yet (#1552)', () => {
  const anna = { pane: 'p1', cwd: '/work/anna', configDir: '/home/anna/.claude-work' }
  /** A board that knows its sessions once `read`; `answers`: herdr answers it. */
  function board(o: { read: boolean; answers?: boolean; stale?: boolean; card?: { configDir: string } }) {
    let { read, stale = !read } = o
    let refreshes = 0
    const find: FindCaller = ref => {
      if (!read) return (ref.session && o.card) || null
      if (ref.pane === 'p1' || ref.session === 'anna-1') return anna
      return ref.workspace === 'w12' ? { session: 'day-1', configDir: '/home/day/.claude' } : null
    }
    const refresh = async () => {
      refreshes++
      if (o.answers === undefined) return new Promise<void>(() => {})
      if (o.answers) [read, stale] = [true, false]
    }
    return {
      of: (caller: Caller) => readCaller(caller, { find, stale: () => stale, refresh, ms: 20 }),
      asked: () => refreshes,
    }
  }

  test('herdr is read first, and the caller is the session it shows: by pane, key or workspace', async () => {
    for (const [caller, known] of [
      [
        { pane: 'p1', workspace: 'wA' },
        { ...anna, workspace: 'wA' },
      ],
      [{ session: 'anna-1' }, { ...anna, session: 'anna-1' }],
      [{ workspace: 'w12' }, { session: 'day-1', configDir: '/home/day/.claude', workspace: 'w12' }],
      // Not on the board: as before, with what it says of itself.
      [{ pane: 'p9' }, { pane: 'p9' }],
    ] as const) {
      const b = board({ read: false, answers: true })
      expect(await b.of(caller)).toEqual(known)
      expect(b.asked()).toBe(1)
    }
  })

  test('read between the request and the start: known without another look', async () => {
    const b = board({ read: true })
    expect(await b.of({ pane: 'p1' })).toEqual(anna)
    expect(b.asked()).toBe(0)
  })

  test('older data that has the session is enough; a session a read board does not have is not waited for', async () => {
    const old = board({ read: true, stale: true })
    expect(await old.of({ pane: 'p1' })).toEqual(anna)
    const fresh = board({ read: true })
    expect(await fresh.of({ pane: 'p9' })).toEqual({ pane: 'p9' })
    expect([old.asked(), fresh.asked()]).toEqual([0, 0])
  })

  test('a key whose card says the profile alone: herdr is read for its pane and folder, and goes on without them when it fails', async () => {
    const card = { configDir: anna.configDir }
    const read = board({ read: false, answers: true, card })
    expect(await read.of({ session: 'anna-1', ...card })).toEqual({ ...anna, session: 'anna-1' })
    const failed = board({ read: false, answers: false, card })
    expect(await failed.of({ session: 'anna-1', ...card })).toEqual({ session: 'anna-1', ...card })
    expect([read.asked(), failed.asked()]).toEqual([1, 1])
  })

  test('herdr that fails, or is not done in time: null', async () => {
    expect(await board({ read: false, answers: false }).of({ pane: 'p1' })).toBeNull()
    expect(await board({ read: false }).of({ pane: 'p1' })).toBeNull()
  })
})

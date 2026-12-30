// The "web" action with a pane (a notification clicked): the running board is asked to show that
// session, and its window comes up or a new one opens on it; it never starts the board. Windows
// are fakes here; the board is a stand-in answering /api/reveal.
import { afterEach, expect, test } from 'bun:test'
import { useLanguage } from '../../src/core/lang.ts'
import type { BoardWindow } from '../../src/integrations/edge-window.ts'
import { openWeb, reminderClick } from '../../src/services/web-open.ts'
import { unusedPort } from '../support/board-server.ts'

function fakeWindow(raised: boolean) {
  const did: string[] = []
  const win: BoardWindow = {
    async open(url) {
      did.push(`open ${url}`)
    },
    async raise() {
      did.push('raise')
      return raised
    },
    launch(url) {
      did.push(`launch ${url}`)
    },
  }
  return { win, did }
}

/** A board that answers /api/reveal with `status` and `body`, and records what it was asked. */
function standIn(status: number, body: unknown) {
  const asked: { headers: Record<string, string>; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/api/reveal') return new Response('', { status: 404 })
      asked.push({ headers: Object.fromEntries(req.headers), body: await req.json() })
      return Response.json(body, { status })
    },
  })
  return { cfg: { port: server.port }, asked, stop: () => server.stop(true) }
}

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

test('the board’s window comes up and shows the session, a page in it open or asleep', async () => {
  for (const pages of [1, 0]) {
    const board = standIn(200, { ok: true, key: 's1', pages })
    stops.push(board.stop)
    const { win, did } = fakeWindow(true)
    const url = `http://127.0.0.1:${board.cfg.port}/`
    expect(await openWeb(board.cfg, { pane: 'w1:p1', window: win })).toEqual({ ok: true, url, key: 's1' })
    expect(did).toEqual(['raise'])
    expect(board.asked).toHaveLength(1)
    expect(board.asked[0]?.body).toMatchObject({ pane: 'w1:p1', clickedAt: expect.any(Number) })
    expect(board.asked[0]?.headers['x-board']).toBe('1')
  }
})

test('no board window to raise: a new window opens on the session', async () => {
  const board = standIn(200, { ok: true, key: 'a b', pages: 0 })
  stops.push(board.stop)
  const { win, did } = fakeWindow(false)
  const url = `http://127.0.0.1:${board.cfg.port}/`
  expect(await openWeb(board.cfg, { pane: 'p', window: win })).toEqual({ ok: true, url })
  expect(did).toEqual(['raise', `launch ${url}#session=a%20b`])
})

test('no session in that pane, or no board: nothing opens, and the caller is told (missing)', async () => {
  useLanguage('en')
  const board = standIn(404, { ok: false, error: 'The session is no longer on the board' })
  stops.push(board.stop)
  const { win, did } = fakeWindow(true)
  expect(await openWeb(board.cfg, { pane: 'w1:p2', window: win })).toEqual({
    ok: false,
    missing: true,
    error: 'The session is no longer on the board',
  })
  const port = await unusedPort()
  expect(await openWeb({ port }, { pane: 'w1:p2', window: win })).toEqual({
    ok: false,
    missing: true,
    error: 'The board is not running: open it once with Ctrl+B, A',
  })
  expect(did).toEqual([])
})

/** A board that answers /api/calendar-reminders with `status` and `body` (#335). */
function reminderStandIn(status: number, body: unknown) {
  const asked: { headers: Record<string, string>; body: unknown }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/api/calendar-reminders')
        return new Response('', { status: 404 })
      asked.push({ headers: Object.fromEntries(req.headers), body: await req.json() })
      return Response.json(body, { status })
    },
  })
  return { cfg: { port: server.port }, asked, stop: () => server.stop(true) }
}

test('a reminder’s button on the desktop: the board is told, from the desktop; Open brings its window up, a snooze does not', async () => {
  const board = reminderStandIn(200, { ok: true, event: { source: 'work', id: 'e1', start: 'x' } })
  try {
    const snooze = fakeWindow(true)
    expect(await reminderClick('snooze', 'AbCdEfGhIjKlMn_-', board.cfg, { window: snooze.win })).toEqual({
      ok: true,
      url: `http://127.0.0.1:${board.cfg.port}/`,
    })
    expect(snooze.did).toEqual([])
    expect(board.asked[0]?.body).toEqual({ id: 'AbCdEfGhIjKlMn_-', act: 'snooze', desktop: true })
    expect(board.asked[0]?.headers['x-board']).toBe('1')
    const raised = fakeWindow(true)
    await reminderClick('open', 'AbCdEfGhIjKlMn_-', board.cfg, { window: raised.win })
    expect(raised.did).toEqual(['raise'])
    const closed = fakeWindow(false)
    await reminderClick('open', 'AbCdEfGhIjKlMn_-', board.cfg, { window: closed.win })
    expect(closed.did).toEqual(['raise', `launch http://127.0.0.1:${board.cfg.port}/`])
  } finally {
    board.stop()
  }
})

test('a reminder’s button: nothing asked for an act or id that is not one; a board that refuses or is not there says so', async () => {
  useLanguage('en')
  const board = reminderStandIn(404, { ok: false, error: 'That reminder is gone' })
  try {
    for (const [act, id] of [
      ['delete', 'AbCdEfGhIjKlMn_-'],
      ['snooze', 'short'],
      ['snooze', 'AbCdEfGhIjKlMn_-;x'],
    ] as const)
      expect((await reminderClick(act, id, board.cfg, { window: fakeWindow(true).win })).ok).toBe(false)
    expect(board.asked).toEqual([])
    const win = fakeWindow(true)
    expect(await reminderClick('open', 'AbCdEfGhIjKlMn_-', board.cfg, { window: win.win })).toEqual({
      ok: false,
      error: 'That reminder is gone',
    })
    expect(win.did).toEqual([])
  } finally {
    board.stop()
  }
  const gone = await reminderClick('snooze', 'AbCdEfGhIjKlMn_-', { port: await unusedPort() })
  expect(gone).toMatchObject({ ok: false, missing: true })
})

/** A node's board, whose master answers a new window's ticket with `status` and `body` (#755). */
function nodeStandIn(status: number, body: unknown) {
  const asked: { headers: Record<string, string>; method: string }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/board') return Response.json({})
      if (path === '/api/reveal') return Response.json({ ok: true, key: 'a b' })
      if (path !== '/api/node-viewer') return new Response('', { status: 404 })
      asked.push({ headers: Object.fromEntries(req.headers), method: req.method })
      return Response.json(body, { status })
    },
  })
  stops.push(() => server.stop(true))
  return { port: server.port, asked, url: `http://127.0.0.1:${server.port}/` }
}

const TICKET = `${'Ab_-'.repeat(10)}xyz`
const NODE = { id: 'server-1' }
/** What says the shell came from another computer: this run's own may have it. */
const AWAY = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'VSCODE_IPC_HOOK_CLI']

async function withShell(vars: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const saved = AWAY.map(name => [name, process.env[name]] as const)
  for (const name of AWAY) delete process.env[name]
  Object.assign(process.env, vars)
  try {
    await run()
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  }
}

test("a new window on a node takes the master's ticket along, whatever it opens on (#755)", () =>
  withShell({}, async () => {
    const board = nodeStandIn(200, { ok: true, ticket: TICKET })
    const cfg = { port: board.port, node: NODE }
    const session = fakeWindow(false)
    // What the caller prints names no ticket.
    expect(await openWeb(cfg, { pane: 'p1', window: session.win })).toEqual({ ok: true, url: board.url })
    expect(session.did).toEqual(['raise', `launch ${board.url}?viewer=${TICKET}#session=a%20b`])
    const plain = fakeWindow(false)
    expect(await openWeb(cfg, { window: plain.win })).toEqual({ ok: true, url: board.url })
    expect(plain.did).toEqual(['raise', `launch ${board.url}?viewer=${TICKET}`])
    expect(board.asked).toHaveLength(2)
    expect(board.asked[0]?.method).toBe('POST')
    expect(board.asked[0]?.headers['x-board']).toBe('1')
    // As a program, not a page: the node refuses a browser's Origin.
    expect(board.asked[0]?.headers.origin).toBeUndefined()
  }))

test('no ticket is asked for where the window may not be at the node, nor on any other board (#755)', async () => {
  const board = nodeStandIn(200, { ok: true, ticket: TICKET })
  const opens = async (node: unknown, raised: boolean): Promise<string[]> => {
    const w = fakeWindow(raised)
    await openWeb({ port: board.port, ...(node !== undefined && { node: node as never }) }, { window: w.win })
    return w.did
  }
  await withShell({}, async () => {
    // A board that is no node opens as it always did.
    expect(await opens(undefined, false)).toEqual([`open ${board.url}`])
    // The window open already is raised as it is.
    expect(await opens(NODE, true)).toEqual(['raise'])
    // A node whose MokuPilot does not go through its board has no use for one.
    expect(await opens({ ...NODE, pilotBridge: false }, false)).toEqual(['raise', `launch ${board.url}`])
  })
  // A shell reached from another computer: its opener may show the page there.
  for (const name of AWAY)
    await withShell({ [name]: 'x' }, async () => {
      expect(await opens(NODE, false)).toEqual(['raise', `launch ${board.url}`])
    })
  expect(board.asked).toEqual([])
})

test('a master that gives no ticket (older, or without a domain): the window opens as before (#755)', () =>
  withShell({}, async () => {
    for (const [status, body] of [
      [404, { ok: false, error: 'master-relay-path' }],
      [409, { ok: false, error: 'viewer' }],
      [503, { ok: false, error: 'node-master-offline' }],
      [200, { ok: true }],
      [200, { ok: true, ticket: 'x"&calc' }],
    ] as const) {
      const board = nodeStandIn(status, body)
      const w = fakeWindow(false)
      expect(await openWeb({ port: board.port, node: NODE }, { window: w.win })).toEqual({ ok: true, url: board.url })
      expect(w.did).toEqual(['raise', `launch ${board.url}`])
    }
  }))

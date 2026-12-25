// board switch for another device's session (#1117, server/routes/node-proxy.ts): the master hands
// the move to the node's own board switch, with a Claude profile as the node names it, and takes its
// own threads, time and schedule along to the new key; a delivery the node refuses because the
// session is being moved waits as for a session at work, and `board send --now` falls back to it.
import { afterEach, describe, expect, test } from 'bun:test'
import { createNodeStore } from '../../src/adapters/node-store.ts'
import { deliverUrgent } from '../../src/adapters/send-urgent.ts'
import type { Route, RouteContext } from '../../src/server/http.ts'
import { createNodeListener, doorMaster } from '../../src/server/node-listener.ts'
import { createNodeProxy } from '../../src/server/routes/node-proxy.ts'
import { unusedPort } from '../support/board-server.ts'
import { isolatedHome } from '../support/env.ts'

const OLD = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const NEW = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const MASTER_OLD = `@server-1:${OLD}`

function proxyWith(
  answer: (path: string, body: unknown, init: RequestInit) => Response | Promise<Response>,
  state = 'online',
  card: Record<string, unknown> = { status: 'idle' },
) {
  const asked: { path: string; body: unknown }[] = []
  const switched: [string, string, string][] = []
  const link = {
    state: () => ({ state, since: 0, heardAt: null }),
    payload: () => ({ stale: false }),
    onState: () => () => {},
    fetch: (path: string, init: RequestInit): Promise<Response> => {
      const body = init.body ? JSON.parse(String(init.body)) : null
      asked.push({ path, body })
      // A link that drops while it carries the request: its fetch fails.
      try {
        return Promise.resolve(answer(path, body, init))
      } catch (err) {
        return Promise.reject(err)
      }
    },
  }
  const proxy = createNodeProxy({
    cfg: {
      language: 'en',
      categories: [],
      nodes: {
        id: 'master',
        devices: { 'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:1' }, profiles: { work: 'job' } } },
      },
    } as never,
    links: { link: () => link as never, onChange: () => () => {} },
    find: key => (key === MASTER_OLD ? ({ key, session: OLD, name: 'Счёт 50%', ...card } as never) : undefined),
    own: () => [],
    remote: () => [],
    local: [],
    onNodeSwitch: (from, to, name) => {
      switched.push([from, to, name])
    },
  })
  return { proxy, asked, switched }
}

async function post(
  proxy: ReturnType<typeof createNodeProxy>,
  body: unknown,
  action = 'switch',
  key = MASTER_OLD,
  signal?: AbortSignal,
) {
  const rawPath = `/api/session/${encodeURIComponent(key)}/${action}`
  const ctx = {
    rawPath,
    path: decodeURIComponent(rawPath),
    url: new URL(`http://127.0.0.1${rawPath}`),
    params: [],
    refuse: () => null,
    rawBody: async () => body,
    body: async () => body,
  } as unknown as RouteContext
  const res = (await proxy.route.handle(
    new Request(`http://127.0.0.1${rawPath}`, { method: 'POST', ...(signal && { signal }) }),
    ctx,
  )) as Response
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe("board switch for a node's session", () => {
  test("the node's own move, a Claude profile as the node names it; the master's keys follow", async () => {
    const outcome = { ok: true, from: OLD, to: NEW, session: NEW, log: `claude-${OLD}`, text: 'ok', left: {} }
    const { proxy, asked, switched } = proxyWith(() => Response.json(outcome))
    const r = await post(proxy, { to: 'claude:work', trust: true })
    expect(asked).toEqual([{ path: `/api/session/${OLD}/switch`, body: { to: 'claude:job', trust: true } }])
    expect(r).toEqual({ status: 200, body: { ...outcome, from: MASTER_OLD, to: `@server-1:${NEW}` } })
    expect(switched).toEqual([[MASTER_OLD, `@server-1:${NEW}`, 'Счёт 50%']])
  })

  test("a node's sleeper (#1129): handed to the node as any, which moves it without waking it; the master's keys follow", async () => {
    const outcome = { ok: true, from: OLD, to: NEW, session: NEW, log: `claude-${OLD}`, text: 'ok', left: {} }
    const asleep = { status: 'sleeping', sleeping: true, pane: null }
    const { proxy, asked, switched } = proxyWith(() => Response.json(outcome), 'online', asleep)
    const r = await post(proxy, { to: 'agy' })
    expect(asked).toEqual([{ path: `/api/session/${OLD}/switch`, body: { to: 'agy' } }])
    expect(r).toEqual({ status: 200, body: { ...outcome, from: MASTER_OLD, to: `@server-1:${NEW}` } })
    expect(switched).toEqual([[MASTER_OLD, `@server-1:${NEW}`, 'Счёт 50%']])
  })

  test("give-up of a node's move kept as it is: forwarded by its key though this board shows no card for it", async () => {
    const answer = { ok: true, gaveUp: true, text: 'given up there' }
    const { proxy, asked, switched } = proxyWith(() => Response.json(answer))
    const gone = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
    expect(await post(proxy, { giveUp: true }, 'switch', `@server-1:${gone}`)).toEqual({ status: 200, body: answer })
    expect(asked).toEqual([{ path: `/api/session/${gone}/switch`, body: { giveUp: true } }])
    expect(switched).toEqual([])
  })

  test('--allow-cut goes to the node as it came, as --trust does', async () => {
    const { proxy, asked } = proxyWith(() => Response.json({ ok: false, error: 'Refused: x' }, { status: 409 }))
    await post(proxy, { to: 'agy', allowCut: true })
    expect(asked).toEqual([{ path: `/api/session/${OLD}/switch`, body: { to: 'agy', allowCut: true } }])
  })

  test('a refusal there comes back as it is, and nothing moves here', async () => {
    const { proxy, switched } = proxyWith(() => Response.json({ ok: false, error: 'Refused: x' }, { status: 409 }))
    expect(await post(proxy, { to: 'agy' })).toEqual({ status: 409, body: { ok: false, error: 'Refused: x' } })
    expect(switched).toEqual([])
  })

  test('the link dropping once the move was asked: the answer is lost, the move may run on there (#1119); a node down before it was sent: not reachable, nothing asked', async () => {
    const dropped = proxyWith(() => {
      throw new Error('the link went down')
    })
    expect(await post(dropped.proxy, { to: 'agy' })).toEqual({
      status: 503,
      body: { error: 'node-offline', device: 'server-1', deliveryUnknown: true },
    })
    expect([dropped.asked.length, dropped.switched]).toEqual([1, []])
    const down = proxyWith(() => Response.json({ ok: true }), 'offline')
    expect(await post(down.proxy, { to: 'agy' })).toEqual({
      status: 503,
      body: { error: 'node-offline', device: 'server-1' },
    })
    expect([down.asked, down.switched]).toEqual([[], []])
  })

  describe('how long it is waited for (#1522)', () => {
    afterEach(() => {
      delete process.env.BOARD_SWITCH_RUN_MS
    })
    /** A node that never answers; what Bun's own limit was, and when the request was given up. */
    const silent = () => {
      const seen = { own: [] as unknown[], ended: 0 }
      const { proxy } = proxyWith((_path, _body, init) => {
        seen.own.push((init as BunFetchRequestInit).timeout)
        return new Promise((_, no) =>
          init.signal?.addEventListener('abort', () => {
            seen.ended = Date.now()
            no(init.signal?.reason)
          }),
        )
      })
      return { proxy, seen }
    }

    test("the node's 10 minutes and a little more: Bun's own limit, 5 without a byte, is off", async () => {
      process.env.BOARD_SWITCH_RUN_MS = '200'
      const { proxy, seen } = silent()
      const from = Date.now()
      const r = await post(proxy, { to: 'agy' })
      expect(r).toEqual({ status: 503, body: { error: 'node-offline', device: 'server-1', deliveryUnknown: true } })
      expect(seen.own).toEqual([false])
      expect(seen.ended - from).toBeGreaterThanOrEqual(200)
    })

    test('a page or a command that goes away ends it at once; what answers fast keeps the limit it has', async () => {
      const { proxy, seen } = silent()
      const page = new AbortController()
      const gone = post(proxy, { to: 'agy' }, 'switch', MASTER_OLD, page.signal)
      await Bun.sleep(20)
      expect(seen.ended).toBe(0)
      page.abort()
      expect((await gone).status).toBe(503)
      const other = proxyWith((_path, _body, init) => {
        seen.own.push((init as BunFetchRequestInit).timeout)
        return Response.json({ ok: true })
      })
      await post(other.proxy, {}, 'rename')
      expect(seen.own).toEqual([false, undefined])
    })
  })

  test('a delivery refused because the session is being moved waits, as for one at work', async () => {
    const { proxy } = proxyWith(() =>
      Response.json({ ok: false, code: 'moving', error: 'it is being moved' }, { status: 409 }),
    )
    const sent = await proxy.send(MASTER_OLD, 'hi', { requestId: 'r1' } as never)
    expect(sent).toMatchObject({ ok: false, busy: true })
  })

  test('board send --now to it: refused there as it is, and queued here, saying why', async () => {
    const refusal = {
      ok: false,
      code: 'moving',
      error: 'it is being moved',
      why: 'session is being moved to the other agent',
    }
    const { proxy, asked } = proxyWith(() => Response.json(refusal, { status: 409 }))
    const r = await post(proxy, { text: 'stop the tests', session: OLD, requestId: 'r1' }, 'urgent')
    expect(asked.map(a => a.path)).toEqual([`/api/session/${OLD}/urgent`])
    expect(r).toEqual({ status: 409, body: refusal })
    // What the master's board send --now makes of that answer: the schedule, which holds it until the
    // move ended and then takes it to the new key (onNodeSwitch).
    const answer = (): Promise<Response> => Promise.resolve(Response.json(r.body, { status: r.status }))
    const target = {
      key: MASTER_OLD,
      name: 'Счёт 50%',
      names: ['Счёт 50%'],
      session: OLD,
      agent: 'claude',
      device: 'server-1',
      pane: 'p1',
      cwd: '/work',
      sleeping: false,
      status: 'working',
      day: false,
      activity: 1,
      movedTo: null,
      movedAt: null,
    }
    expect(await deliverUrgent({ target, prompt: 'stop the tests', port: 1, fetchFn: answer })).toEqual({
      ok: false,
      queue: true,
      why: 'session is being moved to the other agent',
    })
  })
})

describe("the node's side: a board route the master asked through the door", () => {
  test("knows which master asked; the same route asked on the node's own port does not", async () => {
    isolatedHome()
    const store = createNodeStore()
    const { token } = store.add('Office', 'claim')
    const port = await unusedPort()
    const seen: (string | null)[] = []
    const route: Route = {
      method: 'POST',
      path: /^\/api\/session\/([^/]+)\/switch$/,
      handle: req => {
        seen.push(doorMaster(req)?.name ?? null)
        return Response.json({ ok: true })
      },
    }
    const listener = createNodeListener({
      cfg: { node: { id: 'laptop', port, listen: 'loopback', tls: false } } as never,
      routes: [route],
      guards: { csrf: () => null, origin: () => null, boardHeader: () => null, ownFiles: () => null } as never,
      hello: () => ({ ok: true }) as never,
      store,
      doorRoutes: [],
      log: () => {},
    })
    try {
      await listener.sync()
      const res = await fetch(`http://127.0.0.1:${port}/api/session/k/switch`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-board': '1', 'content-type': 'application/json' },
        body: '{}',
      })
      expect(res.status).toBe(200)
      // What the board's own server hands the same route: a request the door never saw.
      await route.handle(new Request('http://127.0.0.1/api/session/k/switch', { method: 'POST' }), {} as RouteContext)
      expect(seen).toEqual(['Office', null])
    } finally {
      await listener.close()
    }
  })
})

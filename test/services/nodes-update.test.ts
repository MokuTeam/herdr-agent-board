// The master ships its commit to a node (#590, services/nodes/update.ts), with fake links and a test
// clock: a node online on another commit with no session in a turn gets it once; a session in a
// turn holds it until the turn ends; asked, it goes at once; a failure is said and not tried again
// by itself for the same commits; a board with no git checkout says it cannot send; a node that
// does not come back on the commit is a failure. The other machines' sessions in the node's payload
// hold nothing, a wait says what for, and a node behind for hours is told to the owner once (#1454).
import { describe, expect, test } from 'bun:test'
import type { DeviceAsk, DeviceBehind } from '../../src/adapters/node-store.ts'
import { type DeviceUpdate, type UpdateWait, updateWaitWords } from '../../src/core/nodes.ts'
import { BEHIND_MS } from '../../src/core/self-update.ts'
import { createNodeUpdater, type NodeUpdaterOptions } from '../../src/services/nodes/update.ts'
import { fakeClock } from '../support/fake-tunnel.ts'

const OURS = 'b'.repeat(40)
const THEIRS = 'a'.repeat(40)
const ARCHIVE = new TextEncoder().encode('the plugin as a tar')
const SHA = new Bun.CryptoHasher('sha256').update(ARCHIVE).digest('hex')

type Reply = { status: number; body: Record<string, unknown> }

/** A start as a node's payload shows it; `asked`: a pane at the folder-trust question that the board did not start (#805). */
const launchOf = (id: string, state: string) => ({
  id,
  name: id,
  cwd: '/work',
  category: 'other',
  workspace: '',
  workspaceId: state === 'asked' ? null : 'w1',
  state: state === 'asked' ? 'trust' : state,
  step: 'tab',
  error: '',
  kind: '',
  pane: null,
  key: null,
  startedAt: 1,
  doneAt: null,
  message: '',
  worktree: null,
  newWorkspace: false,
})

function fakeNode(id: string) {
  const node = {
    id,
    state: 'online' as 'online' | 'offline' | 'connecting',
    commit: THEIRS,
    items: [] as { key: string; status: string; name?: string; device?: string }[],
    launches: 0,
    /** The states of the starts its payload shows. */
    starts: [] as string[],
    calls: undefined as number | undefined,
    requests: [] as string[],
    /** Bun's own limit of each request, as it was asked for. */
    limits: [] as unknown[],
    /** What the node answers `POST /api/node/update`; the blob is answered with its sha256. */
    update: { status: 200, body: { ok: true, commit: OURS, restarting: true } } as Reply,
    /** Held until released, for a test of what comes meanwhile. */
    hold: null as Promise<void> | null,
    link: null as unknown,
  }
  node.link = {
    id,
    state: () => ({ state: node.state, since: 0, heardAt: null }),
    view: () => ({ id, status: { commit: node.commit, launches: node.launches, calls: node.calls } }),
    payload: () => ({
      items: node.items.map(i => ({ name: i.key, ...i })),
      launches: node.starts.map((state, i) => launchOf(`l-${i}`, state)),
    }),
    async fetch(path: string, init: RequestInit = {}) {
      node.requests.push(`${init.method ?? 'GET'} ${path}`)
      node.limits.push((init as BunFetchRequestInit).timeout)
      if (node.hold) await node.hold
      if (path === '/api/node/update/blob') {
        const bytes = new Uint8Array(await new Response(init.body).arrayBuffer())
        const sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
        return Response.json({ ok: true, sha256, size: bytes.length })
      }
      return Response.json(node.update.body, { status: node.update.status })
    },
  }
  return node
}

function harness(over: Partial<NodeUpdaterOptions> = {}, ids = ['server-1']) {
  const nodes = new Map(ids.map(id => [id, fakeNode(id)]))
  const fns = new Set<(id: string) => void>()
  const time = fakeClock()
  const logs: string[] = []
  let archives = 0
  let published = 0
  const behind = new Map<string, DeviceBehind>()
  const asks = new Map<string, DeviceAsk>()
  const told: [string, number][] = []
  const updater = createNodeUpdater({
    links: {
      on: () => true,
      link: id => (nodes.get(id)?.link as never) ?? null,
      onChange(fn) {
        fns.add(fn)
        return () => fns.delete(fn)
      },
    },
    commit: async () => OURS,
    canShip: async () => true,
    archive: async () => {
      archives++
      return ARCHIVE
    },
    onChange: () => {
      published++
    },
    store: {
      behind: id => behind.get(id) ?? null,
      setBehind: (id, v) => void (v ? behind.set(id, v) : behind.delete(id)),
      asked: id => asks.get(id) ?? null,
      setAsked: (id, v) => void (v ? asks.set(id, v) : asks.delete(id)),
    },
    tellBehind: (id, ms) => told.push([id, ms]),
    log: t => logs.push(t),
    clock: time.clock,
    backMs: 180_000,
    ...over,
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await Bun.sleep(1)
  }
  const change = async (id = 'server-1'): Promise<void> => {
    for (const fn of fns) fn(id)
    await settle()
  }
  return {
    updater,
    time,
    logs,
    node: (id = 'server-1') => nodes.get(id) as ReturnType<typeof fakeNode>,
    behind,
    asks,
    told,
    archives: () => archives,
    published: () => published,
    /** The link brings a payload, a state or a status. */
    change,
    /** Time goes by while the link brings something every few minutes. */
    async stay(ms: number): Promise<void> {
      for (let left = ms; left > 0; left -= 10 * 60_000) {
        await time.advance(Math.min(left, 10 * 60_000))
        await change()
      }
    },
    settle,
  }
}

const state = (u: DeviceUpdate | null): string | null => u?.state ?? null

describe('the master ships its commit to a node by itself', () => {
  test('online on another commit with no session in a turn: shipped once, restarting until its status names the commit', async () => {
    const h = harness()
    await h.change()
    await h.change()
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
    expect(h.updater.view('server-1')).toEqual({ state: 'restarting', commit: OURS, at: h.time.now() })
    expect(h.updater.updating('server-1')).toBe(true)
    // the node comes back on the new commit
    h.node().commit = OURS
    await h.change()
    expect(h.updater.view('server-1')).toBeNull()
    expect(h.updater.updating('server-1')).toBe(false)
    expect(h.logs.join('\n')).toContain(`server-1 runs ${OURS.slice(0, 12)} now`)
    expect(h.node().requests).toHaveLength(2)
    expect(h.published()).toBeGreaterThan(0)
  })

  test("the node's unpack and install have their whole limit: Bun's own, 5 minutes without a byte, is off (#1481)", async () => {
    const h = harness()
    await h.change()
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
    expect(h.node().limits[1]).toBe(false)
  })

  test("the update names the commit and the archive's sha256", async () => {
    const h = harness()
    const bodies: string[] = []
    const link = h.node().link as { fetch(p: string, i?: RequestInit): Promise<Response> }
    const fetch = link.fetch.bind(link)
    link.fetch = async (p, i) => {
      if (p === '/api/node/update') bodies.push(String(i?.body))
      return fetch(p, i)
    }
    await h.change()
    expect(bodies.map(b => JSON.parse(b))).toEqual([{ commit: OURS, sha256: SHA }])
  })

  test('a session in a turn holds it; it goes when the turn ends', async () => {
    const h = harness()
    h.node().items = [
      { key: 's-1', status: 'working' },
      { key: 's-2', status: 'idle' },
    ]
    await h.change()
    await h.change()
    expect(h.node().requests).toEqual([])
    expect(h.updater.view('server-1')).toBeNull()
    h.node().items = [
      { key: 's-1', status: 'idle' },
      { key: 's-2', status: 'blocked' },
    ]
    await h.change()
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
  })

  test("the other machines' sessions at work, which its payload carries for its page, do not hold it (#1454)", async () => {
    const h = harness()
    h.node().items = [
      { key: 's-1', status: 'done' },
      { key: '@laptop:9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e', device: 'laptop', status: 'working' },
      { key: '@laptop:pane-w1:p2', device: 'laptop', status: 'working' },
      { key: '@win-laptop:C:\\Users\\Анна Мария 100%', device: 'win-laptop', status: 'working' },
    ]
    await h.change()
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
  })

  test('a session of its own in a turn holds it, whatever its key is (#1454)', async () => {
    for (const key of ['9b2e4c1d-3a5f-4b6c-8d7e-0f1a2b3c4d5e', 'pane-w1:p2', 'C:\\Users\\Анна Мария 100%\\s.jsonl']) {
      const h = harness()
      h.node().items = [{ key, name: 'Анна 100%', status: 'working' }]
      await h.change()
      expect(h.node().requests).toEqual([])
      expect(h.updater.waits('server-1')).toEqual({ turns: 1, names: ['Анна 100%'], starts: 0 })
      h.node().items = [{ key, name: 'Анна 100%', status: 'blocked' }]
      await h.change()
      expect(h.node().requests).toHaveLength(2)
    }
  })

  test('a wait says what for: in the view while it lasts, in the log once per pair of commits (#1454)', async () => {
    const h = harness()
    const waitLines = () => h.logs.filter(l => l.includes('waits for'))
    h.node().items = [
      { key: 's-1', name: 'docs\u001b[2J', status: 'working' },
      { key: 's-2', name: 'idle one', status: 'idle' },
      { key: '@laptop:s-3', name: "the master's", device: 'laptop', status: 'working' },
    ]
    await h.change()
    expect(h.updater.waits('server-1')).toEqual({ turns: 1, names: ['docs\u001b[2J'], starts: 0 })
    expect(waitLines()).toEqual([
      `nodes: the update of server-1 to ${OURS.slice(0, 12)} waits for 1 session in a turn (docs [2J)`,
    ])
    const published = h.published()
    await h.change()
    expect(h.published()).toBe(published)
    // more of them, and a start: the view follows, the log has said it
    h.node().items = ['a', 'b', 'c', 'd'].map(key => ({ key, status: 'working' }))
    h.node().launches = 2
    await h.change()
    const wait = h.updater.waits('server-1')
    expect(wait).toEqual({ turns: 4, names: ['a', 'b', 'c', '…'], starts: 2 })
    expect(wait && updateWaitWords(wait)).toBe('4 sessions in a turn (a, b, c, …), 2 starts on the way there')
    expect(h.published()).toBe(published + 1)
    expect(waitLines()).toHaveLength(1)
    // the node on another commit: a new pair, said again
    h.node().commit = 'c'.repeat(40)
    await h.change()
    expect(waitLines()).toHaveLength(2)
    // away, its row says that instead; back and free, it goes, and nothing waits
    h.node().state = 'offline'
    await h.change()
    expect(h.updater.waits('server-1')).toBeNull()
    h.node().state = 'online'
    h.node().items = []
    h.node().launches = 0
    await h.change()
    expect(h.updater.waits('server-1')).toBeNull()
    expect(h.node().requests).toHaveLength(2)
  })

  test('a node online and behind for hours is told to the owner once, over restarts of this board, until it catches up (#1454)', async () => {
    const h = harness()
    const working = [{ key: 's-1', status: 'working' }]
    h.node().items = working
    await h.change()
    await h.stay(BEHIND_MS - 1000)
    expect(h.told).toEqual([])
    // this board updates itself meanwhile: another commit, the same stretch; its link connects first
    const store = {
      behind: (id: string) => h.behind.get(id) ?? null,
      setBehind: (id: string, v: DeviceBehind | null) => void (v ? h.behind.set(id, v) : h.behind.delete(id)),
      asked: () => null,
      setAsked: () => {},
    }
    const next = harness({ commit: async () => 'd'.repeat(40), store, clock: h.time.clock })
    next.node().items = working
    next.node().state = 'connecting'
    await next.change()
    next.node().state = 'online'
    await next.change()
    expect(next.told).toEqual([])
    await h.time.advance(1000)
    await next.change()
    await next.change()
    expect(next.told).toEqual([['server-1', BEHIND_MS]])
    await h.time.advance(BEHIND_MS * 2)
    await next.change()
    expect(next.told).toHaveLength(1)
    // caught up: the next time it falls behind is a stretch of its own
    next.node().commit = 'd'.repeat(40)
    await next.change()
    expect(h.behind.size).toBe(0)
    next.node().commit = THEIRS
    await next.change()
    await h.time.advance(BEHIND_MS)
    await next.change()
    expect(next.told).toHaveLength(2)
  })

  test("a night with this board off is not the node's: its time behind starts again (#1454)", async () => {
    for (const [off, told] of [
      [15 * 60 * 60_000, 0],
      [20 * 60_000, 1],
    ] as const) {
      const h = harness()
      const now = h.time.now()
      h.behind.set('server-1', { since: now - off - BEHIND_MS + 60_000, told: false, seen: now - off })
      h.node().items = [{ key: 's-1', status: 'working' }]
      await h.change()
      expect(h.told).toHaveLength(told)
      await h.stay(BEHIND_MS)
      expect(h.told).toHaveLength(1)
      if (!told) expect(h.told[0]?.[1]).toBe(BEHIND_MS)
    }
  })

  test('a node that was away starts its time again; one whose update failed counts as behind (#1454)', async () => {
    const h = harness()
    h.node().items = [{ key: 's-1', status: 'working' }]
    await h.change()
    await h.time.advance(BEHIND_MS)
    h.node().state = 'offline'
    await h.change()
    h.node().state = 'online'
    await h.change()
    expect(h.told).toEqual([])
    h.node().items = []
    h.node().update = { status: 500, body: { ok: false, error: 'install' } }
    await h.change()
    expect(state(h.updater.view('server-1'))).toBe('failed')
    await h.time.advance(BEHIND_MS)
    await h.change()
    expect(h.told).toHaveLength(1)
  })

  test('asked, it goes at once though a session is in a turn', async () => {
    const h = harness()
    h.node().items = [{ key: 's-1', status: 'working' }]
    expect(await h.updater.ship('server-1')).toEqual({ ok: true, commit: OURS })
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
    expect(state(h.updater.view('server-1'))).toBe('restarting')
  })

  test('a failure is said and kept, not tried again by itself for the same commits; asked, or on another commit, it is', async () => {
    const h = harness()
    h.node().update = {
      status: 500,
      body: { ok: false, error: 'install', detail: 'error: could not reach the registry' },
    }
    await h.change()
    expect(h.updater.view('server-1')).toEqual({
      state: 'failed',
      commit: OURS,
      error: 'install',
      detail: 'error: could not reach the registry',
      at: h.time.now(),
    })
    expect(h.logs.join('\n')).toContain('the update of server-1')
    for (let i = 0; i < 5; i++) await h.change()
    await h.time.advance(600_000)
    expect(h.node().requests).toHaveLength(2)
    // asked: once more
    expect((await h.updater.ship('server-1')).error).toBe('install')
    expect(h.node().requests).toHaveLength(4)
    // the node reports another commit than before: a new pair, tried once by itself
    h.node().commit = 'c'.repeat(40)
    await h.change()
    await h.change()
    expect(h.node().requests).toHaveLength(6)
  })

  test('a node that does not come back on the commit within the wait is a failure, said once', async () => {
    const h = harness()
    await h.change()
    expect(state(h.updater.view('server-1'))).toBe('restarting')
    await h.time.advance(179_000)
    expect(state(h.updater.view('server-1'))).toBe('restarting')
    await h.time.advance(2000)
    expect(h.updater.view('server-1')).toMatchObject({ state: 'failed', error: 'not-back' })
    await h.change()
    expect(h.node().requests).toHaveLength(2)
    expect(h.time.pending()).toBe(0)
  })

  test('a board with no git checkout says it cannot send, and sends nothing', async () => {
    const h = harness({ canShip: async () => false })
    await h.change()
    expect(h.updater.view('server-1')).toMatchObject({ state: 'failed', error: 'no-checkout' })
    await h.change()
    expect(await h.updater.ship('server-1')).toMatchObject({ ok: false, error: 'no-checkout' })
    expect(h.node().requests).toEqual([])
    expect(h.archives()).toBe(0)
  })

  test('a board whose commit is not known ships nothing by itself and, asked, says it cannot send', async () => {
    const h = harness({ commit: async () => '' })
    await h.change()
    expect(h.updater.view('server-1')).toBeNull()
    expect((await h.updater.ship('server-1')).error).toBe('no-checkout')
    expect(h.node().requests).toEqual([])
  })

  test('a node on this commit, or offline, gets nothing by itself; offline and asked, it is said', async () => {
    const h = harness()
    h.node().commit = OURS
    await h.change()
    expect(await h.updater.ship('server-1')).toEqual({ ok: true, current: true, commit: OURS })
    h.node().commit = THEIRS
    h.node().state = 'offline'
    await h.change()
    expect(h.node().requests).toEqual([])
    expect(await h.updater.ship('server-1')).toMatchObject({ ok: false, error: 'offline' })
    expect(h.node().requests).toEqual([])
  })

  test('asked while one runs: busy; the node answering current clears the row', async () => {
    const h = harness()
    let release = (): void => {}
    h.node().hold = new Promise<void>(resolve => {
      release = resolve
    })
    const first = h.updater.ship('server-1')
    await h.settle()
    expect(state(h.updater.view('server-1'))).toBe('updating')
    expect(await h.updater.ship('server-1')).toEqual({ ok: false, commit: OURS, error: 'busy' })
    h.node().update = { status: 200, body: { ok: true, current: true, commit: OURS } }
    h.node().hold = null
    release()
    expect(await first).toEqual({ ok: true, current: true, commit: OURS })
    expect(h.updater.view('server-1')).toBeNull()
  })

  test('the archive is made once for two nodes on another commit; a node too old for the route is said', async () => {
    const h = harness({}, ['server-1', 'server-2'])
    const old = h.node('server-2').link as { fetch(p: string, i?: RequestInit): Promise<Response> }
    old.fetch = async () => Response.json({ error: 'not found' }, { status: 404 })
    await h.change('server-1')
    await h.change('server-2')
    expect(h.archives()).toBe(1)
    expect(state(h.updater.view('server-1'))).toBe('restarting')
    expect(h.updater.view('server-2')).toMatchObject({ state: 'failed', error: 'not-built' })
  })

  test('two asks at once, or an ask while it ships by itself: one update, the other told busy', async () => {
    const h = harness()
    const [a, b] = await Promise.all([h.updater.ship('server-1'), h.updater.ship('server-1')])
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    expect([a.error, b.error]).toContain('busy')
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
    const g = harness()
    const auto = g.change()
    const asked = await g.updater.ship('server-1')
    await auto
    expect(asked).toMatchObject({ ok: false, error: 'busy' })
    expect(g.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
  })

  test('changes that come while it looks are looked at once it is done, not lost', async () => {
    let release = (): void => {}
    const slow = new Promise<void>(resolve => {
      release = resolve
    })
    const h = harness({
      commit: async () => {
        await slow
        return OURS
      },
    })
    h.node().items = [{ key: 's-1', status: 'working' }]
    const first = h.change()
    // the turn ends while the first look still waits for the commit
    h.node().items = [{ key: 's-1', status: 'idle' }]
    await h.change()
    release()
    await first
    await h.settle()
    expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
  })

  test('a start on its way to the node holds it as a turn does', async () => {
    const h = harness()
    h.node().launches = 1
    await h.change()
    expect(h.node().requests).toEqual([])
    h.node().launches = 0
    await h.change()
    expect(h.node().requests).toHaveLength(2)
  })

  test('a call holds it, one the node says it runs and one this board knows of; so does a move (#1454)', async () => {
    const held = { call: false, move: false }
    const h = harness({ inCall: () => held.call, inMove: () => held.move })
    const waits = async (): Promise<string | null> => {
      await h.change()
      expect(h.node().requests).toEqual([])
      const w = h.updater.waits('server-1')
      return w && updateWaitWords(w)
    }
    h.node().calls = 1
    expect(await waits()).toBe('a MokuPilot call')
    h.node().calls = 0
    held.call = true
    expect(await waits()).toBe('a MokuPilot call')
    held.move = true
    expect(await waits()).toBe('a MokuPilot call, a session on the move to or from it')
    held.call = false
    expect(await waits()).toBe('a session on the move to or from it')
    expect(h.logs.filter(l => l.includes('waits for'))).toHaveLength(1)
    held.move = false
    await h.change()
    expect(h.updater.waits('server-1')).toBeNull()
    expect(h.node().requests).toHaveLength(2)
  })

  test('asked during a call or a move: refused with what holds it, and it goes by itself after; by force it goes now (#1024)', async () => {
    const held = { call: true, move: true }
    const h = harness({ inCall: () => held.call, inMove: () => held.move })
    // a session in a turn is no reason of its own, and a pair that failed before is asked for again
    h.node().items = [{ key: 's-1', status: 'working' }]
    const works = h.node().update
    h.node().update = { status: 500, body: { ok: false, error: 'install' } }
    expect(await h.updater.ship('server-1', { force: true, by: 'asked by the command line, server-1' })).toMatchObject({
      error: 'install',
    })
    expect(h.logs[0]).toBe(
      `nodes: updating server-1 to ${OURS.slice(0, 12)} (asked by the command line, server-1, --force)`,
    )
    h.node().update = works
    const sent = h.node().requests.length
    expect(await h.updater.ship('server-1')).toEqual({ ok: false, commit: OURS, error: 'busy-call' })
    held.call = false
    expect(await h.updater.ship('server-1')).toEqual({ ok: false, commit: OURS, error: 'busy-move' })
    expect(h.updater.waits('server-1')).toMatchObject({ turns: 0, move: true })
    expect(h.node().requests).toHaveLength(sent)
    // the node's own word for a call counts the same
    held.move = false
    h.node().calls = 1
    expect((await h.updater.ship('server-1')).error).toBe('busy-call')
    h.node().calls = 0
    await h.change()
    expect(h.node().requests.length).toBeGreaterThan(sent)
    expect(h.logs.at(-1)).toBe(`nodes: updating server-1 to ${OURS.slice(0, 12)}`)
    // on this commit already, or away: said as before
    const c = harness({ inCall: () => true })
    c.node().commit = OURS
    expect(await c.updater.ship('server-1')).toMatchObject({ ok: true, current: true })
    const away = harness({ inCall: () => true })
    away.node().state = 'offline'
    expect((await away.updater.ship('server-1')).error).toBe('offline')
  })

  test('asked and refused: it goes once the call or the move is over, with a session still in its turn and a start on its way, over a restart too (#1024)', async () => {
    const by = 'asked by the page, this computer'
    for (const what of ['call', 'move'] as const)
      for (const restarted of [false, true]) {
        const held = { call: what === 'call', move: what === 'move' }
        const over = { inCall: () => held.call, inMove: () => held.move }
        const first = harness(over)
        first.node().items = [{ key: 's-1', status: 'working' }]
        expect((await first.updater.ship('server-1', { by })).error).toBe(`busy-${what}`)
        const h = restarted ? harness(over) : first
        for (const [id, ask] of first.asks) h.asks.set(id, ask)
        h.node().items = [{ key: 's-1', status: 'working' }]
        h.node().launches = 1
        await h.change()
        expect(h.updater.waits('server-1')).toMatchObject({ turns: 0, names: [], starts: 0, [what]: true })
        expect(h.node().requests).toEqual([])
        held.call = held.move = false
        await h.change()
        expect(h.node().requests).toEqual(['PUT /api/node/update/blob', 'POST /api/node/update'])
        expect(h.logs.at(-1)).toBe(`nodes: updating server-1 to ${OURS.slice(0, 12)} (${by})`)
        expect(h.asks.size).toBe(0)
      }
    // one nobody asked for still waits for the turn
    const h = harness()
    h.node().items = [{ key: 's-1', status: 'working' }]
    await h.change()
    expect(h.node().requests).toEqual([])
  })

  test('a move that begins while git is asked holds it: nothing is sent until it is over (#1454)', async () => {
    let moving = false
    const h = harness({
      canShip: async () => {
        moving = true
        return true
      },
      inMove: () => moving,
    })
    await h.change()
    expect(h.node().requests).toEqual([])
    expect(h.updater.waits('server-1')).toEqual({ turns: 0, names: [], starts: 0, move: true })
  })

  test('a handoff this board forwards holds it while the status still says no start, asked it goes (#1499)', async () => {
    let handoffs = 1
    const h = harness({ handoffs: () => handoffs })
    await h.change()
    expect(h.node().requests).toEqual([])
    expect(h.updater.waits('server-1')).toEqual({ turns: 0, names: [], starts: 1 })
    // the status counts it too, later: one start all the same
    h.node().launches = 1
    await h.change()
    expect(h.updater.waits('server-1')).toMatchObject({ starts: 1 })
    h.node().launches = handoffs = 0
    await h.change()
    expect(h.node().requests).toHaveLength(2)
    handoffs = 1
    const asked = harness({ handoffs: () => handoffs })
    expect(await asked.updater.ship('server-1')).toMatchObject({ ok: true })
  })

  test('a start the node makes itself holds it as soon as its payload shows it, one that ended or failed does not (#1510)', async () => {
    for (const live of ['starting', 'waiting', 'trust']) {
      let handoffs = 0
      const h = harness({ handoffs: () => handoffs })
      // the status, asked every 30 s, still says no start
      h.node().starts = ['failed', live]
      await h.change()
      expect(h.node().requests).toEqual([])
      expect(h.updater.waits('server-1')).toEqual({ turns: 0, names: [], starts: 1 })
      // the same start in the status too, and forwarded by this board: one start all the same
      h.node().launches = handoffs = 1
      await h.change()
      expect(h.updater.waits('server-1')).toMatchObject({ starts: 1 })
      h.node().launches = handoffs = 0
      h.node().starts = ['failed', 'done']
      await h.change()
      expect(h.node().requests).toHaveLength(2)
    }
    const asked = harness()
    asked.node().starts = ['starting']
    expect(await asked.updater.ship('server-1')).toMatchObject({ ok: true })
  })

  test('a pane at the folder-trust question that the node did not start does not hold it: nobody may ever answer (#805)', async () => {
    const h = harness()
    h.node().starts = ['asked']
    await h.change()
    expect(h.node().requests).toHaveLength(2)
  })

  test("a wait of a kind this version does not know, a newer master's, is something else (#1454)", () => {
    expect(updateWaitWords({ turns: 0, names: [], starts: 0, later: 2 } as UpdateWait)).toBe('something else')
  })

  test('a revoked device gets nothing, by itself or asked', async () => {
    const h = harness({ revoked: id => id === 'server-1' })
    await h.change()
    expect(await h.updater.ship('server-1')).toEqual({ ok: false, error: 'revoked' })
    expect(h.node().requests).toEqual([])
    expect(h.updater.view('server-1')).toBeNull()
  })

  test('a node that knows no commit of its own is given this one', async () => {
    const h = harness()
    h.node().commit = ''
    await h.change()
    expect(h.node().requests).toHaveLength(2)
  })

  test('an archive larger than a node takes is said, not sent', async () => {
    const h = harness({ archive: async () => new Uint8Array(101 * 1024 * 1024) })
    await h.change()
    expect(h.updater.view('server-1')).toMatchObject({ state: 'failed', error: 'too-big' })
    expect(h.node().requests).toEqual([])
  })

  test('closed: no more looks, no timer left', async () => {
    const h = harness()
    await h.change()
    h.updater.close()
    expect(h.time.pending()).toBe(0)
    h.node().commit = 'c'.repeat(40)
    await h.change()
    expect(h.node().requests).toHaveLength(2)
  })
})

// `board switch` (#1117, entrypoints/switch-cli.ts) up to the move itself: it goes through the web
// board, so it refuses when config.json turns that off or it does not answer, and a move of the card
// cut short is handed to the web board's recovery before anything else. A stand-in web board on a
// free port answers; nothing here reaches herdr, Claude or agy.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob } from 'bun'
import { createNodeStore } from '../../src/adapters/node-store.ts'
import { paneHeld } from '../../src/adapters/pane-guard.ts'
import {
  createMoveRecord,
  listMoveRecords,
  type MoveRecord,
  readMoveRecord,
  switchesDir,
} from '../../src/adapters/switch-records.ts'
import { t } from '../../src/core/lang.ts'
import type { Config, Item } from '../../src/core/types.ts'
import {
  commitThrough,
  giveUpAtOf,
  masterRemote,
  runSwitch,
  type SwitchCliContext,
} from '../../src/entrypoints/switch-cli.ts'
import type { Deps } from '../../src/services/deps.ts'
import { whichMove } from '../../src/services/session-switch.ts'
import { isolatedHome } from '../support/env.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const KEY = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const NAME = 'Счёт 50%'
/** Mid-turn: refused before anything reads the pane. */
const ITEM = {
  key: KEY,
  name: NAME,
  agent: 'claude',
  status: 'working',
  pane: 'w1:p1',
  session: KEY,
  cwd: '/w',
} as Item

const ctx = (cfg: Partial<Config>, words = ['--to', 'agy']): SwitchCliContext => ({
  cfg: cfg as Config,
  deps: {} as Deps,
  words,
  target: KEY,
  collect: async () => [ITEM],
})

const TARGET = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
/** A move of KEY kept as it is: its target runs in pane w1:p1, the card that moved is on no board. */
const kept = (): void => {
  createMoveRecord({
    v: 1,
    pid: 0,
    at: Date.now(),
    phase: 'committing',
    key: KEY,
    name: NAME,
    pane: 'w1:p1',
    cwd: '/w',
    label: null,
    log: `claude-${KEY}`,
    source: { agent: 'claude', session: KEY },
    target: { agent: 'agy', session: TARGET },
    kept: { why: 'switch.err.commitStuck', at: Date.now(), detail: 'x' },
  })
}
/** A move kept as it is, of `key` named `name`, whose pane is `pane`. */
const keptMove = (key: string, name: string, pane: string, more: Partial<MoveRecord> = {}): void => {
  createMoveRecord({
    v: 1,
    pid: 0,
    at: Date.now(),
    phase: 'committing',
    key,
    name,
    pane,
    cwd: '/w',
    label: null,
    log: `claude-${key}`,
    source: { agent: 'claude', session: key },
    target: { agent: 'agy', session: `${key.slice(0, 8)}-0000-4000-8000-000000000000` },
    kept: { why: 'switch.err.commitStuck', at: Date.now(), detail: 'x' },
    ...more,
  })
}
/** The target's own card in the pane, as the board shows it while the move is kept. */
const TARGET_ITEM = {
  key: TARGET,
  name: 'agy',
  agent: 'agy',
  status: 'idle',
  pane: 'w1:p1',
  session: TARGET,
  cwd: '/w',
} as Item

const servers: { stop(): void }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop()
})

/** A web board that answers /api/process and records what it is asked to recover. */
function webBoard(): { port: number; recovered: unknown[] } {
  const recovered: unknown[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/api/process') return Response.json({ board: 'agent-board', pid: 1 })
      if (path.startsWith('/api/session/') && req.headers.get('x-board') === '1') {
        recovered.push({ path, body: await req.json() })
        return Response.json({ ok: true, from: 'a', to: 'b', session: 'b', log: 'l', text: 'moved there', left: {} })
      }
      if (path === '/api/switch/commit' && req.headers.get('x-board') === '1') {
        const body = (await req.json()) as { to?: string }
        recovered.push({ commit: body })
        if (body.to === 'own')
          return Response.json({ ok: false, error: 'holds a card', forGood: true }, { status: 409 })
        return Response.json(body.to === 'later' ? { ok: false, error: 'busy' } : { ok: true })
      }
      if (path === '/api/switch/recover' && req.headers.get('x-board') === '1') {
        const body = (await req.json()) as { giveUp?: boolean }
        recovered.push(body)
        return Response.json({ ok: true, lines: body.giveUp ? ['given up', 'and said where'] : [] })
      }
      return new Response('no', { status: 404 })
    },
  })
  servers.push(server)
  return { port: server.port as number, recovered }
}

describe('board switch before the move', () => {
  test('config.json turns the web board off, or it does not answer', async () => {
    isolatedHome()
    expect(await runSwitch(ctx({ web: false }))).toEqual({ ok: false, error: t('switch.err.noWeb') })
    const closed = webBoard()
    servers.pop()?.stop()
    expect(await runSwitch(ctx({ port: closed.port }))).toEqual({ ok: false, error: t('switch.err.webDown') })
  })

  test('the words are checked first; a session that is not on the board is named', async () => {
    isolatedHome()
    const web = webBoard()
    expect(await runSwitch(ctx({ port: web.port }, ['--to', 'codex']))).toMatchObject({ ok: false })
    expect(await runSwitch({ ...ctx({ port: web.port }), target: 'nobody' })).toEqual({
      ok: false,
      error: 'no session "nobody" on the board',
    })
  })

  test("a move of the card cut short goes to the web board's recovery first", async () => {
    isolatedHome()
    const web = webBoard()
    createMoveRecord({
      v: 1,
      pid: 0,
      at: Date.now(),
      phase: 'asleep',
      key: KEY,
      name: NAME,
      pane: 'w1:p1',
      cwd: '/w',
      label: null,
      log: `claude-${KEY}`,
      source: { agent: 'claude', session: KEY },
      target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
    })
    const out = await runSwitch(ctx({ port: web.port }))
    expect(web.recovered).toEqual([{ key: KEY }])
    // Still there (this web board only listens): said before what else is said of the card.
    expect(out).toEqual({ ok: false, error: t('switch.err.unfinished', { name: NAME, agent: 'claude' }) })
    expect(readMoveRecord(KEY)?.phase).toBe('asleep')
  })

  test('with no move of the card cut short the web board is told first too: its card shows the move from its next refresh (#1119)', async () => {
    isolatedHome()
    const web = webBoard()
    // Mid-turn: refused before anything reads the pane, after the web board was told.
    const out = await runSwitch(ctx({ port: web.port }))
    expect(web.recovered).toEqual([{ key: KEY }])
    expect(out).toMatchObject({ ok: false })
    expect(listMoveRecords()).toEqual([])
  })
})

describe('board switch on a node a master claimed', () => {
  test("refused unless the master's door asked for it; a node no master claimed moves as any board", async () => {
    isolatedHome()
    const web = webBoard()
    const cfg = { port: web.port, node: { id: 'server-1' } } as Partial<Config>
    kept()
    expect(await runSwitch(ctx(cfg, ['--give-up']))).toMatchObject({ ok: true })
    createNodeStore().add('Office', 'claim')
    expect(await runSwitch(ctx(cfg, ['--give-up']))).toEqual({
      ok: false,
      error: t('switch.err.node', { master: 'Office' }),
    })
    process.env.BOARD_SWITCH_FROM_MASTER = '1'
    try {
      expect(await runSwitch(ctx(cfg, ['--give-up']))).toMatchObject({ ok: true })
    } finally {
      delete process.env.BOARD_SWITCH_FROM_MASTER
    }
    expect(web.recovered).toHaveLength(2)
  })
})

describe('board switch --give-up', () => {
  test("asks the web board to give up the card's move; its lines are the answer", async () => {
    isolatedHome()
    const web = webBoard()
    kept()
    expect(await runSwitch(ctx({ port: web.port }, ['--give-up']))).toEqual({
      ok: true,
      gaveUp: true,
      text: 'given up\nand said where',
    })
    expect(web.recovered).toEqual([{ key: KEY, giveUp: true }])
  })

  test('the move found by its record: the card that moved is on no board while it is kept', async () => {
    isolatedHome()
    const web = webBoard()
    kept()
    // The source's key, the target's id, the pane, the card's name, or the target's card the board shows.
    for (const word of [KEY, TARGET, 'w1:p1', NAME, 'agy']) {
      const out = await runSwitch({
        ...ctx({ port: web.port }, ['--give-up']),
        target: word,
        collect: async () => [TARGET_ITEM],
      })
      expect([word, out]).toEqual([word, { ok: true, gaveUp: true, text: 'given up\nand said where' }])
    }
    expect(web.recovered).toEqual(Array(5).fill({ key: KEY, giveUp: true }))
  })

  test("a word for more than one move: refused with each one's command, the web board not asked; the key gives one up", async () => {
    isolatedHome()
    const web = webBoard()
    const A = '11111111-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const B = '22222222-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const one = keptMove
    one(A, 'worker', 'w1:p7')
    one(B, 'Worker', 'w1:p7')
    const ask = (word: string) =>
      runSwitch({ ...ctx({ port: web.port }, ['--give-up']), target: word, collect: async () => [] })
    for (const word of ['worker', 'w1:p7'])
      expect(await ask(word)).toEqual({ ok: false, error: whichMove(word, listMoveRecords()) })
    expect(await ask('worker')).toMatchObject({ error: expect.stringContaining(`worker: board switch ${A} --give-up`) })
    expect(await ask('worker')).toMatchObject({ error: expect.stringContaining(`Worker: board switch ${B} --give-up`) })
    expect(web.recovered).toEqual([])
    expect(await ask(A)).toEqual({ ok: true, gaveUp: true, text: 'given up\nand said where' })
    expect(web.recovered).toEqual([{ key: A, giveUp: true }])
  })

  test('by its pane, a move that holds a terminal is found exactly while the pane guard holds that pane for it', async () => {
    isolatedHome()
    const box = await sandbox()
    enterSandbox(box)
    const web = webBoard()
    keptMove(KEY, 'third', 'w1:p9', { terminal: 'term-1' })
    const pane = (more: Record<string, unknown>) => ({ result: { pane: { pane_id: 'w1:p9', ...more } } })
    const herdrSays: [string, unknown][] = [
      ['no answer', { error: 'herdr is starting', code: 'unavailable' }],
      ['its terminal', pane({ terminal_id: 'term-1' })],
      ['no terminal named', pane({})],
      ['another terminal', pane({ terminal_id: 'term-2' })],
      ['the pane gone', { error: 'pane w1:p9 not found', code: 'pane_not_found' }],
    ]
    const seen: [string, boolean, boolean][] = []
    for (const [what, answer] of herdrSays) {
      box.state({ 'pane get': answer })
      web.recovered.length = 0
      await runSwitch({ ...ctx({ port: web.port }, ['--give-up']), target: 'w1:p9', collect: async () => [] })
      seen.push([what, web.recovered.length === 1, (await paneHeld('w1:p9')) !== null])
    }
    expect(seen).toEqual([
      ['no answer', true, true],
      ['its terminal', true, true],
      ['no terminal named', true, true],
      ['another terminal', false, false],
      ['the pane gone', false, false],
    ])
  })

  test("a record that does not read is found by its card's key: the web board is asked to remove it", async () => {
    isolatedHome()
    const web = webBoard()
    kept()
    const dir = switchesDir()
    writeFileSync(join(dir, readdirSync(dir)[0] as string), '{"v":1,"pid":0,"key":"0f3c')
    expect(await runSwitch(ctx({ port: web.port }, ['--give-up']))).toMatchObject({ ok: true, gaveUp: true })
    expect(web.recovered).toEqual([{ key: KEY, giveUp: true }])
  })

  test('no move open: said so, the web board not asked', async () => {
    isolatedHome()
    const web = webBoard()
    expect(await runSwitch(ctx({ port: web.port }, ['--give-up']))).toEqual({
      ok: true,
      gaveUp: true,
      text: t('switch.giveUp.none', { key: KEY }),
    })
    expect(web.recovered).toEqual([])
  })

  test("another device's session: asked through this board, which hands it to the node", async () => {
    isolatedHome()
    const web = webBoard()
    await runSwitch({
      ...ctx({ port: web.port }, ['--give-up']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(web.recovered).toEqual([{ path: '/api/session/%40server-1%3Aabc/switch', body: { giveUp: true } }])
  })
})

describe("a session file is read in the board command's process only", () => {
  test('a move runs only as the command, and only the command gives the reader its collector', () => {
    // Each source file on its own, kept only as its name.
    const root = join(import.meta.dir, '../../src')
    const files = [...new Glob('**/*.ts').scanSync(root)].sort()
    const naming = (re: RegExp): string[] => files.filter(f => re.test(readFileSync(join(root, f), 'utf8')))
    // The ports of a move, the only way to its reads of a session file, are built by the command alone;
    // the web board runs the command as a child (server/routes/switch.ts runSwitchChild).
    expect(naming(/:\s*SwitchPorts\s*=/)).toEqual(['entrypoints/switch-cli.ts'])
    expect(naming(/\bswitchSession\(/)).toEqual(['entrypoints/switch-cli.ts', 'services/session-switch.ts'])
    expect(naming(/['"]\.\/switch-cli\.ts['"]/)).toEqual(['entrypoints/cli.ts'])
    // A full collection stops the whole process: given by that command, used nowhere else.
    expect(naming(/\bfullCollection\b/)).toEqual(['adapters/file-lines.ts', 'entrypoints/switch-cli.ts'])
  })
})

describe("the card follows the move through the web board's commit", () => {
  test('its refusal as it is; one for good said so, so the move keeps itself as it is', async () => {
    const web = webBoard()
    expect(await commitThrough(web.port, { from: KEY, to: 'x' })).toEqual({ ok: true })
    expect(await commitThrough(web.port, { from: KEY, to: 'later' })).toEqual({ ok: false, error: 'busy' })
    expect(await commitThrough(web.port, { from: KEY, to: 'own' })).toEqual({
      ok: false,
      error: 'holds a card',
      forGood: true,
    })
  })
})

describe('a move on a node a master claimed is given up on the master', () => {
  test("its record names the master's key and the master; on any other board, none", () => {
    isolatedHome()
    expect(giveUpAtOf({} as Config, KEY)).toBeUndefined()
    const node = { node: { id: 'server-1' } } as Partial<Config> as Config
    expect(giveUpAtOf(node, KEY)).toBeUndefined()
    createNodeStore().add('Office', 'claim')
    expect(giveUpAtOf(node, KEY)).toEqual({ key: `@server-1:${KEY}`, master: 'Office' })
  })
})

describe("board switch's word on a master: another device's session", () => {
  test('a move takes only what the board finds; --give-up also a node key the board does not show', async () => {
    const m = (found: string | null, more: Partial<Parameters<typeof masterRemote>[2]> = {}) => ({
      onNode: false,
      ownId: 'office',
      resolve: async () => found,
      ...more,
    })
    // The board finds it: either form.
    expect(await masterRemote('far away', false, m('@server-1:abc'))).toBe('@server-1:abc')
    expect(await masterRemote('far away', true, m('@server-1:abc'))).toBe('@server-1:abc')
    // A node's key the board does not show: --give-up only, and never one of this board's own device.
    expect(await masterRemote(' @server-1:abc ', false, m(null))).toBeNull()
    expect(await masterRemote(' @server-1:abc ', true, m(null))).toBe('@server-1:abc')
    expect(await masterRemote('@office:abc', true, m(null))).toBeNull()
    expect(await masterRemote('far away', true, m(null))).toBeNull()
    // On a node, or on a board with no nodes: none, and the board is not asked.
    let asked = 0
    const resolve = async (): Promise<string | null> => {
      asked++
      return '@server-1:abc'
    }
    expect(await masterRemote('@server-1:abc', true, m(null, { onNode: true, resolve }))).toBeNull()
    expect(await masterRemote('@server-1:abc', true, m(null, { ownId: null, resolve }))).toBeNull()
    expect(asked).toBe(0)
  })

  test("--give-up asks for a node's key, a move does not; a node's trouble is put into words", async () => {
    isolatedHome()
    const asked: unknown[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/api/process') return Response.json({ board: 'agent-board', pid: 1 })
        asked.push(path)
        return Response.json({ error: 'node-offline', device: 'server-1' }, { status: 503 })
      },
    })
    servers.push(server)
    const via = (words: string[], target = '@server-1:abc') =>
      runSwitch({
        ...ctx({ port: server.port as number }, words),
        target,
        collect: async () => [],
        remote: async (word, giveUp) =>
          giveUp && word === '@server-1:abc' ? word : !giveUp && word === 'far away' ? '@server-1:abc' : null,
      })
    expect(await via(['--to', 'agy'])).toEqual({ ok: false, error: 'no session "@server-1:abc" on the board' })
    expect(asked).toEqual([])
    expect(await via(['--give-up'])).toEqual({ ok: false, error: 'node "server-1" is not reachable now' })
    expect(asked).toEqual(['/api/session/%40server-1%3Aabc/switch'])
    // A move through the master says it in the same words.
    expect(await via(['--to', 'agy'], 'far away')).toEqual({ ok: false, error: 'node "server-1" is not reachable now' })
    expect(asked).toHaveLength(2)
  })
})

describe("board switch for another device's session, on a master", () => {
  test('asked through this board, which hands it to the node', async () => {
    isolatedHome()
    const web = webBoard()
    const out = await runSwitch({
      ...ctx({ port: web.port }, ['--to', 'claude:work', '--model', 'opus', '--trust']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(out).toMatchObject({ ok: true, text: 'moved there' })
    await runSwitch({
      ...ctx({ port: web.port }, ['--to', 'agy', '--allow-cut']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(web.recovered).toEqual([
      { path: '/api/session/%40server-1%3Aabc/switch', body: { to: 'claude:work', model: 'opus', trust: true } },
      { path: '/api/session/%40server-1%3Aabc/switch', body: { to: 'agy', allowCut: true } },
    ])
  })

  test("a move there may take 10 minutes: Bun's own limit, 5 without a byte, is off (#1522)", async () => {
    isolatedHome()
    const web = webBoard()
    const asked = spyOn(globalThis, 'fetch')
    try {
      await runSwitch({
        ...ctx({ port: web.port }, ['--to', 'agy']),
        target: 'far away',
        remote: async word => (word === 'far away' ? '@server-1:abc' : null),
      })
      const move = asked.mock.calls.find(([url]) => String(url).endsWith('/switch'))
      expect((move?.[1] as BunFetchRequestInit | undefined)?.timeout).toBe(false)
    } finally {
      asked.mockRestore()
    }
  })

  test("a refusal that is not a node's trouble comes back as the node said it", async () => {
    isolatedHome()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: req =>
        new URL(req.url).pathname === '/api/process'
          ? Response.json({ board: 'agent-board', pid: 1 })
          : Response.json({ error: 'Refused: the session is at work', kept: true }, { status: 409 }),
    })
    servers.push(server)
    const out = await runSwitch({
      ...ctx({ port: server.port as number }, ['--to', 'agy']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(out).toEqual({ ok: false, error: 'Refused: the session is at work', kept: true })
  })

  test("the node's refusal for agy's view comes back with the way through it, for the page's \"move anyway\" (#1119)", async () => {
    isolatedHome()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: req =>
        new URL(req.url).pathname === '/api/process'
          ? Response.json({ board: 'agent-board', pid: 1 })
          : Response.json({ ok: false, error: 'Refused: too big for agy', allowCut: true }, { status: 409 }),
    })
    servers.push(server)
    const out = await runSwitch({
      ...ctx({ port: server.port as number }, ['--to', 'agy']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(out).toEqual({ ok: false, error: 'Refused: too big for agy', allowCut: true })
  })

  test("the node's failure once its move began comes back marked so, for its card's end (#1119)", async () => {
    isolatedHome()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: req =>
        new URL(req.url).pathname === '/api/process'
          ? Response.json({ board: 'agent-board', pid: 1 })
          : Response.json({ ok: false, error: 'Not moved: agy did not come up', begun: true }, { status: 409 }),
    })
    servers.push(server)
    const out = await runSwitch({
      ...ctx({ port: server.port as number }, ['--to', 'agy']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(out).toEqual({ ok: false, error: 'Not moved: agy did not come up', begun: true })
  })

  test('the link to the node dropping once the move was asked: the move may run on there, not said to have failed, and marked so for the page (#1119)', async () => {
    isolatedHome()
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: req =>
        new URL(req.url).pathname === '/api/process'
          ? Response.json({ board: 'agent-board', pid: 1 })
          : Response.json({ error: 'node-offline', device: 'server-1', deliveryUnknown: true }, { status: 503 }),
    })
    servers.push(server)
    const out = await runSwitch({
      ...ctx({ port: server.port as number }, ['--to', 'agy']),
      target: 'far away',
      remote: async word => (word === 'far away' ? '@server-1:abc' : null),
    })
    expect(out).toEqual({
      ok: false,
      deliveryUnknown: true,
      error:
        'The answer of node "server-1" did not come back: the link dropped after the move was asked, so it may still run there. Its card shows how it ends',
    })
  })
})

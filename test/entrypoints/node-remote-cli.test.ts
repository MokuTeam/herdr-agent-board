// board archive on a node (#798): another machine's session named by its id or name, found among
// the master's `board agents --json` views and named in the node's terms for the relay.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RELAY_ERRORS } from '../../src/core/master-relay.ts'
import {
  assessMoveOutcomes,
  boardItemsOf,
  foreignMatch,
  foreignTargets,
  snapshotMoveTargets,
  verifyDeviceMoveOnNode,
  verifyUpdateOnNode,
} from '../../src/entrypoints/node-remote-cli.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const views = [
  // The master's own session: no device in its own terms.
  { key: 'b1c2d3e4-0000-4000-8000-000000000001', name: 'atlas', names: ['atlas'], device: null, pane: 'w1:p1' },
  // server-2's session, by its prefixed key.
  {
    key: `@server-2:${SID}`,
    name: 'agent-board-android-c5',
    names: ['agent-board-android-c5', 'cleo'],
    device: 'server-2',
    pane: 'wZ:p1',
    session: SID,
  },
  // This node's own session (laptop): looked for on the node first, never matched here.
  { key: '@laptop:c0ffee00-0000-4000-8000-000000000002', name: 'ben', names: ['ben'], device: 'laptop', pane: 'w1:p2' },
]

test("another machine's session by its bare id, its prefixed key, ref, pane or its name, in the node's terms", () => {
  expect(foreignMatch(views, SID, 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, SID.slice(0, 8), 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, 'wZ:p1', 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, `@server-2:${SID.slice(0, 8)}`, 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, '@server-2:wZ:p1', 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, SID.toUpperCase(), 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, `@server-2:${SID}`, 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, 'Agent-Board-Android-C5', 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, 'cleo', 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, `cleo [${SID.slice(0, 8)}]`, 'laptop', 'server-1')).toEqual({ key: `@server-2:${SID}` })
  expect(foreignMatch(views, '@server-1:b1c2d3e4-0000-4000-8000-000000000001', 'laptop', 'server-1')).toEqual({
    key: '@server-1:b1c2d3e4-0000-4000-8000-000000000001',
  })
  expect(foreignMatch(views, '@server-1:b1c2d3e4', 'laptop', 'server-1')).toEqual({
    key: '@server-1:b1c2d3e4-0000-4000-8000-000000000001',
  })
  expect(foreignMatch(views, 'w1:p1', 'laptop', 'server-1')).toEqual({
    key: '@server-1:b1c2d3e4-0000-4000-8000-000000000001',
  })
  const paneKeyed = [
    ...views,
    {
      key: '@server-3:pane-w3:p4',
      name: 'pane-s',
      names: ['pane-s'],
      device: 'server-3',
      pane: 'w3:p4',
      session: 'deadbeef-0000-4000-8000-000000000009',
    },
  ]
  expect(foreignMatch(paneKeyed, 'deadbeef', 'laptop', 'server-1')).toEqual({ key: '@server-3:pane-w3:p4' })
  const sameNames = [
    ...views,
    { key: '@server-3:deadbeef-0000-4000-8000-000000000009', name: 'cleo', names: ['cleo'], device: 'server-3' },
  ]
  expect(foreignMatch(sameNames, 'cleo [deadbeef]', 'laptop', 'server-1')).toEqual({
    key: '@server-3:deadbeef-0000-4000-8000-000000000009',
  })
})

test("the master's own session goes by the master's id; without it known, a plain error", () => {
  expect(foreignMatch(views, 'atlas', 'laptop', 'server-1')).toEqual({
    key: '@server-1:b1c2d3e4-0000-4000-8000-000000000001',
  })
  expect(foreignMatch(views, 'atlas', 'laptop', '')).toEqual({ error: expect.stringContaining('does not know') })
})

test("this node's own sessions and names nobody has are no match", () => {
  expect(foreignMatch(views, 'ben', 'laptop', 'server-1')).toBeNull()
  expect(foreignMatch(views, 'nobody', 'laptop', 'server-1')).toBeNull()
  expect(foreignMatch('not a list', SID, 'laptop', 'server-1')).toBeNull()
  expect(foreignMatch([{ name: 'x' }, null, 3], 'x', 'laptop', 'server-1')).toBeNull()
})

test('a name two sessions answer to is refused, naming both', () => {
  const two = [...views, { key: '@server-3:dd', name: 'cleo', names: ['cleo'], device: 'server-3' }]
  const m = foreignMatch(two, 'cleo', 'laptop', 'server-1')
  expect(m && 'error' in m && m.error).toContain('fits 2 sessions')
})

test("a key with another machine's prefix is foreign; a bare one or this node's own is not (as before)", () => {
  expect(foreignTargets([`@server-2:${SID}`], 'laptop')).toBe(true)
  expect(foreignTargets([SID, 'atlas', '@laptop:x'], 'laptop')).toBe(false)
})

// The command itself, on a node whose board is a stand-in on a port of the test's: nothing of this
// computer's fits, so the master's agents are asked and the archive goes up by the prefixed key.
const ME = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b'

function standIn(archived: unknown[], o: { unreachable?: boolean } = {}) {
  const calls: unknown[] = []
  /** Every other POST: its path and body. */
  const posted: { path: string; body: unknown }[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({ items: [], relayedDevices: { master: 'server-1' } })
      if (req.method === 'POST' && path === '/api/node/call') {
        const body = await req.json()
        calls.push(body)
        if (o.unreachable) return Response.json({ state: 'unreachable' })
        return Response.json({
          state: 'answered',
          code: 0,
          out: ['[', ...views.map((v, i, a) => `${JSON.stringify(v)}${i < a.length - 1 ? ',' : ''}`), ']'],
          err: [],
        })
      }
      if (req.method === 'POST' && path === '/api/archive') {
        archived.push(await req.json())
        return Response.json({ ok: true, failed: [] })
      }
      if (req.method === 'POST') {
        const body: unknown = await req.json().catch(() => null)
        posted.push({ path, body })
        if (path === '/api/sleep') return Response.json({ results: [{ target: 'x', name: 'cleo', result: 'asleep' }] })
        if (path === '/api/move') return Response.json({ results: [{ target: 'x', name: 'cleo', result: 'moved' }] })
        if (path.endsWith('/fork')) return Response.json({ ok: true, name: 'cleo fork' })
      }
      return new Response(null, { status: 404 })
    },
  })
  return { port: server.port as number, calls, posted, stop: () => server.stop(true) }
}

async function nodeCli(box: Sandbox, port: number, args: string[], extraEnv: Record<string, string> = {}) {
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ language: 'en', wakeUrl: null, port, node: { id: 'laptop', port: 12430, workRoot: '/srv/work' } }),
  )
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
    cwd: root,
    env: { ...box.env, CLAUDE_CODE_SESSION_ID: ME, ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: `${o}${e}`.trim() }
}

const archiveCli = (box: Sandbox, port: number, target: string) => nodeCli(box, port, ['archive', '--session', target])

test("board archive on a node: another machine's session by its id or its name goes to the master by its prefixed key", async () => {
  const box = await sandbox()
  // This computer's herdr: no session at all.
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  const archived: unknown[] = []
  const board = standIn(archived)
  try {
    const byName = await archiveCli(box, board.port, 'agent-board-android-c5')
    expect(byName).toEqual({
      code: 0,
      out: "ok · archived agent-board-android-c5: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    })
    expect(board.calls).toEqual([{ cmd: 'agents', argv: ['--json'], session: ME, lane: null, files: [] }])
    expect((await archiveCli(box, board.port, SID)).code).toBe(0)
    expect((await archiveCli(box, board.port, SID.slice(0, 8))).code).toBe(0)
    expect((await archiveCli(box, board.port, 'wZ:p1')).code).toBe(0)
    expect((await archiveCli(box, board.port, 'atlas')).code).toBe(0)
    expect(archived).toEqual([
      { op: 'archive', keys: [`@server-2:${SID}`], immediate: true },
      { op: 'archive', keys: [`@server-2:${SID}`], immediate: true },
      { op: 'archive', keys: [`@server-2:${SID}`], immediate: true },
      { op: 'archive', keys: [`@server-2:${SID}`], immediate: true },
      { op: 'archive', keys: ['@server-1:b1c2d3e4-0000-4000-8000-000000000001'], immediate: true },
    ])
    // A name no machine has: the same answer as before, nothing archived.
    const none = await archiveCli(box, board.port, 'nobody')
    expect(none).toEqual({ code: 1, out: 'board: no session "nobody" on the board' })
    expect(archived).toHaveLength(5)
  } finally {
    board.stop()
  }
}, 30_000)

test("board sleep, fork and move --device on a node: another machine's session by its bare id or name goes up by its key", async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  const board = standIn([])
  try {
    const slept = await nodeCli(box, board.port, ['sleep', 'cleo'])
    expect(slept.code).toBe(0)
    expect(slept.out).toStartWith('ok · 1 put to sleep')
    const forked = await nodeCli(box, board.port, ['fork', '--session', SID])
    expect(forked.code).toBe(0)
    const moved = await nodeCli(box, board.port, ['move', 'atlas', '--device', 'local'])
    expect(moved.code).toBe(0)
    expect(board.posted).toEqual([
      { path: '/api/sleep', body: { targets: [`@server-2:${SID}`], explicit: true } },
      { path: `/api/session/${encodeURIComponent(`@server-2:${SID}`)}/fork`, body: {} },
      { path: '/api/move', body: { targets: ['@server-1:b1c2d3e4-0000-4000-8000-000000000001'], device: 'local' } },
    ])
  } finally {
    board.stop()
  }
}, 30_000)

test('the master not reachable is said as such, not as "no session"; nothing is archived', async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  const archived: unknown[] = []
  const board = standIn(archived, { unreachable: true })
  try {
    const r = await archiveCli(box, board.port, 'cleo')
    expect(r).toEqual({
      code: 1,
      out: "board: the board's computer could not be asked for other machines' sessions: it is not reachable from here now",
    })
    expect(archived).toEqual([])
  } finally {
    board.stop()
  }
}, 30_000)

test('snapshotMoveTargets and assessMoveOutcomes track moved, not-moved, duplicate-card and unknown states (#990)', () => {
  const S_SCALE = '11111111-2222-4333-8444-555555555555'
  const S_PANE = '22222222-3333-4444-8555-666666666666'
  const before = boardItemsOf([
    { key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' },
    { key: 'pane-p1', session: S_PANE, pane: 'p1', name: 'Тест 100%' },
    { key: `@server-2:${SID}`, session: SID, name: 'cleo', device: 'server-2' },
    null,
    { key: '' },
  ])
  const refs = snapshotMoveTargets(['Centium-Scale', 'Тест 100%', `@server-2:${SID}`, 'missing'], before)
  expect(refs).toEqual([
    { target: 'Centium-Scale', bareKey: S_SCALE, session: S_SCALE, name: 'Centium-Scale', from: 'local' },
    { target: 'Тест 100%', bareKey: 'pane-p1', session: S_PANE, name: 'Тест 100%', from: 'local' },
    { target: `@server-2:${SID}`, bareKey: SID, session: SID, name: 'cleo', from: 'server-2' },
    { target: 'missing' },
  ])

  // Node -> server-2: Centium-Scale moved, Тест 100% moved (pane-keyed matched by session UUID) with old card still on local, cleo moved to local.
  expect(
    assessMoveOutcomes(refs.slice(0, 2), 'server-2', [
      { key: `@server-2:${S_SCALE}`, session: S_SCALE, name: 'Centium-Scale', device: 'server-2' },
      { key: `@server-2:${S_PANE}`, session: S_PANE, name: 'Тест 100%', device: 'server-2' },
      { key: 'pane-p1', session: S_PANE, pane: 'p1', name: 'Тест 100%' },
    ]),
  ).toEqual([
    {
      target: 'Centium-Scale',
      name: 'Centium-Scale',
      status: 'moved',
      newKey: `@server-2:${S_SCALE}`,
    },
    {
      target: 'Тест 100%',
      name: 'Тест 100%',
      status: 'moved',
      newKey: `@server-2:${S_PANE}`,
      oldCardStays: true,
      stillOn: 'local',
    },
  ])

  const [refScale, , refCleo, refMissing] = refs
  if (!refScale || !refCleo || !refMissing) throw new Error('expected 4 refs')

  // Not moved and unknown.
  expect(
    assessMoveOutcomes([refScale, refMissing], 'server-2', [{ key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' }]),
  ).toEqual([
    { target: 'Centium-Scale', name: 'Centium-Scale', status: 'not-moved', stillOn: 'local' },
    { target: 'missing', status: 'unknown' },
  ])

  // Master/other -> local.
  expect(assessMoveOutcomes([refCleo], 'local', [{ key: SID, session: SID, name: 'cleo' }])).toEqual([
    { target: `@server-2:${SID}`, name: 'cleo', status: 'moved', newKey: SID },
  ])
})

test('verifyDeviceMoveOnNode polls until moved, handles local arrival when slices are down, and reports unreachable (#990)', async () => {
  const S_SCALE = '11111111-2222-4333-8444-555555555555'
  const refs = [{ target: 'Centium-Scale', bareKey: S_SCALE, session: S_SCALE, name: 'Centium-Scale', from: 'local' }]

  let step = 0
  const ok = await verifyDeviceMoveOnNode({
    port: 0,
    refs,
    device: 'server-2',
    waitMs: 500,
    pollMs: 10,
    fetchBoard: async () => (step < 2 ? [{ key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' }] : []),
    fetchSlices: async () => {
      step++
      if (step === 1) return null
      if (step === 2) return []
      return [{ key: `@server-2:${S_SCALE}`, session: S_SCALE, name: 'Centium-Scale', device: 'server-2' }]
    },
  })
  expect(ok).toEqual({
    reachable: true,
    outcomes: [{ target: 'Centium-Scale', name: 'Centium-Scale', status: 'moved', newKey: `@server-2:${S_SCALE}` }],
  })

  // Moving to local: even if slices stay unreachable, local board arrival confirms the move.
  const localOk = await verifyDeviceMoveOnNode({
    port: 0,
    refs: [{ target: `@server-2:${SID}`, bareKey: SID, session: SID, name: 'cleo', from: 'server-2' }],
    device: 'local',
    waitMs: 100,
    pollMs: 10,
    fetchBoard: async () => [{ key: SID, session: SID, name: 'cleo' }],
    fetchSlices: async () => null,
  })
  expect(localOk).toEqual({
    reachable: true,
    outcomes: [{ target: `@server-2:${SID}`, name: 'cleo', status: 'moved', newKey: SID }],
  })

  const down = await verifyDeviceMoveOnNode({
    port: 0,
    refs,
    device: 'server-2',
    waitMs: 30,
    pollMs: 10,
    fetchBoard: async () => [],
    fetchSlices: async () => null,
  })
  expect(down.reachable).toBe(false)
})

function moveStandIn(o: { moveStatus: number; moveBody: unknown; boardItems: unknown[]; slicesItems: unknown[] }) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({ items: o.boardItems, relayedDevices: { master: 'server-1' } })
      if (req.method === 'GET' && path === '/api/board-slices')
        return Response.json({ ok: true, slices: { items: o.slicesItems } })
      if (req.method === 'POST' && path === '/api/node/call')
        return Response.json({ state: 'answered', code: 0, out: ['[]'], err: [] })
      if (req.method === 'POST' && path === '/api/move') return Response.json(o.moveBody, { status: o.moveStatus })
      return new Response(null, { status: 404 })
    },
  })
  return { port: server.port as number, stop: () => server.stop(true) }
}

test('board move --device recovers from 504/502 master-relay-unknown by checking where the session is (#990)', async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
  const S_SCALE = '11111111-2222-4333-8444-555555555555'

  // 1. 504 master-relay-unknown, move actually succeeded -> exit 0 with verified output.
  let movedOnMaster = false
  const okServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({
          items: movedOnMaster ? [] : [{ key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' }],
          relayedDevices: { master: 'server-1' },
        })
      if (req.method === 'GET' && path === '/api/board-slices')
        return Response.json({
          ok: true,
          slices: {
            items: movedOnMaster
              ? [{ key: `@server-2:${S_SCALE}`, session: S_SCALE, name: 'Centium-Scale', device: 'server-2' }]
              : [],
          },
        })
      if (req.method === 'POST' && path === '/api/node/call')
        return Response.json({ state: 'answered', code: 0, out: ['[]'], err: [] })
      if (req.method === 'POST' && path === '/api/move') {
        movedOnMaster = true
        return Response.json({ ok: false, error: RELAY_ERRORS.unknown, message: 'lost' }, { status: 504 })
      }
      return new Response(null, { status: 404 })
    },
  })
  try {
    const res = await nodeCli(box, okServer.port as number, ['move', S_SCALE, '--device', 'server-2'])
    expect(res.code).toBe(0)
    expect(res.out).toContain('ok · 1 moved to server-2')
    expect(res.out).toContain(
      `Centium-Scale: moved to server-2 (@server-2:${S_SCALE}) · relay answer lost; verified on server-2`,
    )
  } finally {
    okServer.stop(true)
  }

  // 2. 502 master-relay-unknown, move did NOT happen -> exit 1 saying not moved (no bare 502/504).
  const stayed = moveStandIn({
    moveStatus: 502,
    moveBody: { ok: false, error: RELAY_ERRORS.unknown, message: 'lost' },
    boardItems: [{ key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' }],
    slicesItems: [],
  })
  try {
    const res = await nodeCli(box, stayed.port, ['move', S_SCALE, '--device', 'server-2'], {
      BOARD_MOVE_RECOVER_MS: '150',
      BOARD_TEST_PACE: '0.02',
    })
    expect(res.code).toBe(1)
    expect(res.out).toContain('Centium-Scale: not moved (still on this computer; relay answer was lost)')
    expect(res.out).not.toContain('the board said 502')
  } finally {
    stayed.stop()
  }

  // 3. 504 on --dry-run -> exit 1 saying nothing was moved.
  const dry = moveStandIn({
    moveStatus: 504,
    moveBody: { ok: false, error: RELAY_ERRORS.unknown, message: 'lost' },
    boardItems: [{ key: S_SCALE, session: S_SCALE, name: 'Centium-Scale' }],
    slicesItems: [],
  })
  try {
    const res = await nodeCli(box, dry.port, ['move', S_SCALE, '--device', 'server-2', '--dry-run'])
    expect(res.code).toBe(1)
    expect(res.out).toContain('dry-run')
    expect(res.out).toContain('nothing was moved')
  } finally {
    dry.stop()
  }

  // 4. Short normal move -> unchanged output.
  const normal = moveStandIn({
    moveStatus: 200,
    moveBody: {
      ok: true,
      results: [{ target: S_SCALE, name: 'Centium-Scale', result: 'moved', newKey: `@server-2:${S_SCALE}` }],
    },
    boardItems: [],
    slicesItems: [],
  })
  try {
    const res = await nodeCli(box, normal.port, ['move', S_SCALE, '--device', 'server-2'])
    expect(res.code).toBe(0)
    expect(res.out).toBe(`ok · 1 moved to server-2\nCentium-Scale: moved to server-2 (@server-2:${S_SCALE})`)
  } finally {
    normal.stop()
  }
}, 30_000)

test('board move --profile and --device from a node resolve board-wide (including sessionless), keep local local, and support mixed batches (#994)', async () => {
  const box = await sandbox()
  const LOCAL_SID = '4f5a6b7c-8d9e-4f0a-8b1c-2d3e4f5a6b7c'
  const MASTER_SID = 'b1c2d3e4-0000-4000-8000-000000000001'
  const home = box.env.USERPROFILE as string
  const claude = join(home, '.claude')
  const workDir = join(home, '.claude-work')
  for (const d of [claude, workDir]) {
    mkdirSync(join(d, 'projects', 'p'), { recursive: true })
    writeFileSync(join(d, 'settings.json'), '{}')
  }
  const cwd = join(box.dir, 'proj')
  mkdirSync(cwd, { recursive: true })
  const projName = cwd.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-')
  mkdirSync(join(claude, 'projects', projName), { recursive: true })
  writeFileSync(
    join(claude, 'projects', projName, `${LOCAL_SID}.jsonl`),
    `${JSON.stringify({ cwd, sessionId: LOCAL_SID })}\n`,
  )
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${LOCAL_SID}.json`),
    JSON.stringify({ key: LOCAL_SID, name: 'LocalWorker', profile: 'default', profileDir: claude }),
  )
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [{ pane_id: 'p1', agent: null, cwd }],
          tabs: [],
          workspaces: [],
        },
      },
    },
  })
  // Fake wake listing LOCAL_SID asleep.
  const wakeServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/sleeping')
        return Response.json([
          { session: LOCAL_SID, pane: 'p1', name: 'LocalWorker', slept_at: new Date().toISOString() },
        ])
      return Response.json({}, { status: 404 })
    },
  })
  const calls: { path: string; body: unknown }[] = []
  let relayUnknown = false
  const board = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      const body: unknown = req.method === 'POST' ? await req.json().catch(() => null) : null
      if (req.method === 'GET' && path === '/api/board')
        return Response.json({ items: [], relayedDevices: { master: 'server-1' } })
      if (req.method === 'POST' && (path === '/api/node/call' || path === '/api/node-cli')) {
        calls.push({ path, body })
        const b = body as { cmd?: string } | null
        if (b?.cmd === 'unschedule') {
          return Response.json({
            state: 'answered',
            code: 0,
            out: ["ok · removed 0 entries held by the board's computer"],
            err: [],
          })
        }
        return Response.json({
          state: 'answered',
          code: 0,
          out: [JSON.stringify(views)],
          err: [],
        })
      }
      if (req.method === 'POST' && path === '/api/archive') {
        calls.push({ path, body })
        const b = body as { keys?: string[] }
        return Response.json({
          ok: true,
          done: (b.keys ?? []).map(k => ({
            key: k,
            name: k === `@server-1:${MASTER_SID}` ? 'atlas' : 'cleo',
            held: 0,
            closed: true,
          })),
          failed: [],
        })
      }
      if (req.method === 'POST' && path === '/api/sleep') {
        calls.push({ path, body })
        const b = body as { targets?: string[] }
        return Response.json({
          ok: true,
          results: (b.targets ?? []).map(t => ({
            target: t,
            key: t,
            name: t === `@server-1:${MASTER_SID}` ? 'atlas' : 'cleo',
            result: 'asleep',
          })),
        })
      }
      if (req.method === 'POST' && path === '/api/schedule') {
        calls.push({ path, body })
        const b = body as { op?: string; id?: string; key?: string }
        if (b.op === 'cancel') {
          return Response.json({ ok: true, id: b.id, name: 'atlas', next: Date.now() + 60_000, text: 'ping' })
        }
        if (b.op === 'cancel-all') return Response.json({ ok: true, removed: 2 })
      }
      if (req.method === 'POST' && path === '/api/move') {
        calls.push({ path, body })
        if (relayUnknown) {
          return Response.json(
            {
              error: 'master-relay-unknown',
              message: "the link to the board's computer went before its answer came back",
            },
            { status: 504 },
          )
        }
        const b = body as { targets?: string[]; device?: string }
        if (b.device !== undefined) {
          return Response.json({
            ok: true,
            results: (b.targets ?? []).map(t => ({
              target: t,
              name: t === `@server-1:${MASTER_SID}` ? 'atlas' : 'cleo',
              result: 'moved',
              newKey: t,
            })),
          })
        }
        return Response.json({
          ok: true,
          results: (b.targets ?? []).map(t => ({
            target: t === `@server-1:${MASTER_SID}` ? MASTER_SID : t,
            key: t === `@server-1:${MASTER_SID}` ? MASTER_SID : t,
            name: t === `@server-1:${MASTER_SID}` ? 'atlas' : 'cleo',
            result: 'moved',
            notes: ['folder trust copied'],
          })),
        })
      }
      return new Response(null, { status: 404 })
    },
  })
  try {
    const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
    mkdirSync(cfgDir, { recursive: true })
    const runWithCfg = async (args: string[], extraEnv: Record<string, string>) => {
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify({
          language: 'en',
          wakeUrl: `http://127.0.0.1:${wakeServer.port}`,
          port: board.port,
          profiles: [{ id: 'work', title: 'Work', dir: workDir, hidden: false }],
          node: { id: 'laptop', port: 12430, workRoot: '/srv/work' },
        }),
      )
      const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/cli.ts'), ...args], {
        cwd: root,
        env: { ...box.env, ...extraEnv },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [o, e] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      return { code: await proc.exited, out: `${o}${e}`.trim() }
    }

    // 1. Local session keeps today's local path (no board / master calls made), including duplicate aliases.
    const localOnly = await runWithCfg(['move', 'LocalWorker', LOCAL_SID, '--profile', 'work', '--json'], {
      CLAUDE_CODE_SESSION_ID: ME,
    })
    expect(localOnly.code).toBe(0)
    expect(JSON.parse(localOnly.out)).toEqual({
      ok: true,
      results: [
        {
          target: 'LocalWorker',
          result: 'moved',
          notes: ['folder not trusted in work: Claude will ask once'],
          key: LOCAL_SID,
          name: 'LocalWorker',
          pane: 'p1',
        },
        {
          target: LOCAL_SID,
          result: 'moved',
          notes: ['folder not trusted in work: Claude will ask once'],
          key: LOCAL_SID,
          name: 'LocalWorker',
          pane: 'p1',
        },
      ],
    })
    expect(calls).toEqual([])

    // 2. Foreign sessions (master + another node) from a sessionless terminal go via /api/node-cli + /api/move.
    const foreign = await runWithCfg(['move', 'atlas', 'cleo', '--profile', 'default', '--when-free', '--json'], {
      CLAUDE_CODE_SESSION_ID: '',
    })
    expect(foreign.code).toBe(0)
    expect(JSON.parse(foreign.out)).toEqual({
      ok: true,
      results: [
        { target: 'atlas', key: MASTER_SID, name: 'atlas', result: 'moved', notes: ['folder trust copied'] },
        { target: 'cleo', key: `@server-2:${SID}`, name: 'cleo', result: 'moved', notes: ['folder trust copied'] },
      ],
    })
    expect(calls).toEqual([
      { path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } },
      {
        path: '/api/move',
        body: { targets: [`@server-1:${MASTER_SID}`, `@server-2:${SID}`], profile: 'default', whenFree: true },
      },
    ])

    // 3. Mixed batch (local + foreign) moves local locally and relays foreign, in asked order.
    calls.length = 0
    const mixed = await runWithCfg(['move', 'LocalWorker', 'atlas', '--profile', 'default'], {
      CLAUDE_CODE_SESSION_ID: ME,
    })
    expect(mixed.code).toBe(0)
    expect(mixed.out.split('\n')).toEqual([
      'ok · 2 moved to default',
      'LocalWorker (p1): moved to default · its conversation was there already, from a move cut off before · folder not trusted in default: Claude will ask once',
      'atlas: moved to default · folder trust copied',
    ])
    expect(calls).toEqual([
      { path: '/api/node/call', body: { cmd: 'agents', argv: ['--json'], session: ME, lane: null, files: [] } },
      { path: '/api/move', body: { targets: [`@server-1:${MASTER_SID}`], profile: 'default' } },
    ])

    // 4. Device move sessionless from a node resolves master & another node sessions board-wide.
    calls.length = 0
    const dev = await runWithCfg(['move', 'atlas', `cleo [${SID.slice(0, 8)}]`, '--device', 'local', '--json'], {
      CLAUDE_CODE_SESSION_ID: '',
    })
    expect(dev.code).toBe(0)
    expect(JSON.parse(dev.out)).toEqual({
      ok: true,
      results: [
        { target: 'atlas', name: 'atlas', result: 'moved', newKey: `@server-1:${MASTER_SID}` },
        { target: `cleo [${SID.slice(0, 8)}]`, name: 'cleo', result: 'moved', newKey: `@server-2:${SID}` },
      ],
    })
    expect(calls).toEqual([
      { path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } },
      { path: '/api/move', body: { targets: [`@server-1:${MASTER_SID}`, `@server-2:${SID}`], device: 'local' } },
    ])

    // 5. master-relay-unknown on a node --profile move says it may have moved and points to board agents.
    calls.length = 0
    relayUnknown = true
    const lost = await runWithCfg(['move', 'atlas', '--profile', 'default'], { CLAUDE_CODE_SESSION_ID: ME })
    relayUnknown = false
    expect(lost.code).not.toBe(0)
    expect(lost.out).not.toContain('nothing was moved')
    expect(lost.out).toContain('may have moved to default')
    expect(lost.out).toContain('board agents')

    // 6. Sessionless board archive, board sleep, mixed local+remote sleep, and board unschedule (#997).
    calls.length = 0
    const arch = await runWithCfg(['archive', '--session', 'atlas'], { CLAUDE_CODE_SESSION_ID: '' })
    expect(arch.code).toBe(0)
    expect(arch.out).toBe(
      "ok · archived atlas: its pane is closed; the user can bring it back from the board's archive (Archive on the toolbar)",
    )
    expect(calls).toEqual([
      { path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } },
      { path: '/api/archive', body: { op: 'archive', keys: [`@server-1:${MASTER_SID}`], immediate: true } },
    ])

    // Local session archive makes zero master calls (local path keeps today's path; refused here only because fake herdr lacks pane get).
    calls.length = 0
    await runWithCfg(['archive', '--session', 'LocalWorker'], { CLAUDE_CODE_SESSION_ID: ME })
    expect(calls).toEqual([])

    // Sessionless sleep and mixed local+remote sleep.
    calls.length = 0
    const sleptSessionless = await runWithCfg(['sleep', SID.slice(0, 8)], { CLAUDE_CODE_SESSION_ID: '' })
    expect(sleptSessionless.code).toBe(0)
    expect(sleptSessionless.out).toBe('ok · 1 put to sleep\ncleo: asleep')
    expect(calls).toEqual([
      { path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } },
      { path: '/api/sleep', body: { targets: [`@server-2:${SID}`], explicit: true } },
    ])

    calls.length = 0
    const sleptMixed = await runWithCfg(['sleep', 'LocalWorker', 'wZ:p1'], { CLAUDE_CODE_SESSION_ID: ME })
    expect(sleptMixed.code).toBe(0)
    expect(sleptMixed.out).toBe('ok · 1 put to sleep, 1 asleep already\nLocalWorker (p1): asleep already\ncleo: asleep')
    expect(calls).toEqual([
      { path: '/api/node/call', body: { cmd: 'agents', argv: ['--json'], session: ME, lane: null, files: [] } },
      { path: '/api/sleep', body: { targets: [`@server-2:${SID}`], explicit: true } },
    ])

    // Explicit @device:<id> unschedule and unschedule all --session <remote>.
    calls.length = 0
    const unschedId = await runWithCfg(['unschedule', '@server-1:e1e2e3'], { CLAUDE_CODE_SESSION_ID: '' })
    expect(unschedId.code).toBe(0)
    expect(unschedId.out).toContain('ok · removed @server-1:e1e2e3')
    const unschedAll = await runWithCfg(['unschedule', 'all', '--session', 'atlas'], { CLAUDE_CODE_SESSION_ID: '' })
    expect(unschedAll.code).toBe(0)
    expect(unschedAll.out).toBe('ok · removed 2 entries')
    expect(calls).toEqual([
      { path: '/api/schedule', body: { op: 'cancel', id: '@server-1:e1e2e3' } },
      { path: '/api/node-cli', body: { cmd: 'agents', argv: ['--json'] } },
      { path: '/api/schedule', body: { op: 'cancel-all', key: `@server-1:${MASTER_SID}` } },
    ])

    // 7. Local-only sleep, unschedule <id>, and unschedule all --session make zero master lookup or relay calls.
    calls.length = 0
    const sleptLocal = await runWithCfg(['sleep', 'LocalWorker'], { CLAUDE_CODE_SESSION_ID: ME })
    expect(sleptLocal.code).toBe(0)
    expect(sleptLocal.out).toBe('ok · 0 put to sleep, 1 asleep already\nLocalWorker (p1): asleep already')
    expect(calls).toEqual([])

    const schedDir = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')
    mkdirSync(schedDir, { recursive: true })
    const putLocalEntry = (id: string, text: string) => {
      const next = Date.now() + 60_000
      writeFileSync(
        join(schedDir, `${id}.json`),
        JSON.stringify({
          id,
          key: LOCAL_SID,
          name: 'LocalWorker',
          text,
          at: next,
          next,
          created: Date.now(),
          by: 'agent',
        }),
      )
    }
    putLocalEntry('ab12cd', 'local ping')
    calls.length = 0
    const unschedLocalId = await runWithCfg(['unschedule', 'ab12cd'], { CLAUDE_CODE_SESSION_ID: ME })
    expect(unschedLocalId.code).toBe(0)
    expect(existsSync(join(schedDir, 'ab12cd.json'))).toBe(false)
    expect(calls).toEqual([])

    putLocalEntry('ab12ce', 'local ping 2')
    calls.length = 0
    const unschedLocalAll = await runWithCfg(['unschedule', 'all', '--session', 'LocalWorker'], {
      CLAUDE_CODE_SESSION_ID: ME,
    })
    expect(unschedLocalAll.code).toBe(0)
    expect(unschedLocalAll.out).toContain('ok · removed 1 entry')
    expect(existsSync(join(schedDir, 'ab12ce.json'))).toBe(false)
    // Zero /api/node-cli, zero agents lookup, zero /api/schedule calls; only #806's masterUnscheduleAll uplink remains.
    expect(calls.filter(c => c.path !== '/api/node/call' || (c.body as { cmd?: string }).cmd !== 'unschedule')).toEqual(
      [],
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      path: '/api/node/call',
      body: { cmd: 'unschedule', argv: ['all'], session: LOCAL_SID },
    })
  } finally {
    wakeServer.stop(true)
    board.stop(true)
  }
}, 30_000)

// `board update` on a node (#1400): the update restarts the board its answer comes back through. The
// board here is a stand-in whose GET /api/nodes gives the answers of the list, the last one again.
const NEW = 'abcdef0123456789abcdef0123456789abcdef01'
const WAS = '0123456789abcdef0123456789abcdef01234567'
const mine = (sameCommit: boolean, ownUpdate?: Record<string, unknown>): Response =>
  Response.json({
    master: 'server-1',
    devices: [
      { id: 'server-1', status: { commit: NEW }, sameCommit: null },
      { id: 'local', status: { commit: sameCommit ? NEW : WAS }, sameCommit },
    ],
    ...(ownUpdate && { ownUpdate }),
  })
const away = (): Response => Response.json({ ok: false, error: RELAY_ERRORS.offline }, { status: 503 })

function updating(post: () => Response | Promise<Response>, answers: (() => Response)[]) {
  const asked = { post: 0, get: 0 }
  const fetch = (req: Request): Response | Promise<Response> => {
    if (new URL(req.url).pathname !== '/api/nodes') return new Response(null, { status: 404 })
    if (req.method === 'POST') {
      asked.post++
      return post()
    }
    const answer = answers[Math.min(asked.get++, answers.length - 1)]
    return answer ? answer() : new Response(null, { status: 404 })
  }
  let server = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 0, fetch })
  const port = server.port as number
  return {
    port,
    asked,
    /** The board gone with its open requests, and back after `ms`. */
    async restart(ms: number) {
      await server.stop(true)
      await Bun.sleep(ms)
      server = Bun.serve({ hostname: '127.0.0.1', port, fetch })
    },
    stop: () => server.stop(true),
  }
}
const unknownAnswer = (): Response => Response.json({ ok: false, error: RELAY_ERRORS.unknown }, { status: 504 })
const PACED = { BOARD_TEST_PACE: '0.02' }

test('board update on a node: its answer lost with the restart, it says the update went through once the board is back', async () => {
  const box = await sandbox()
  // The relay's own word that the answer was lost, and the node's board gone with the connection.
  const relayed = updating(unknownAnswer, [
    away,
    () => mine(false, { state: 'restarting', commit: NEW, at: 1 }),
    () => mine(true),
  ])
  const dropped = updating(() => {
    void dropped.restart(200)
    return new Promise<Response>(() => {})
  }, [() => mine(true)])
  try {
    for (const board of [relayed, dropped]) {
      const r = await nodeCli(box, board.port, ['update'], PACED)
      expect(r).toEqual({
        code: 0,
        out: 'ok · laptop runs abcdef012345 now: its board restarted on it, its sessions keep running',
      })
      expect(board.asked.post).toBe(1)
    }
    expect(relayed.asked.get).toBe(3)
  } finally {
    relayed.stop()
    dropped.stop()
  }
}, 30_000)

test('board update on a node: a lost answer to an update that failed, never came, or cannot be looked up', async () => {
  const box = await sandbox()
  const env = { ...PACED, BOARD_UPDATE_RECOVER_MS: '300' }
  const said = async (answers: (() => Response)[], args = ['update']) => {
    const board = updating(unknownAnswer, answers)
    try {
      return { ...(await nodeCli(box, board.port, args, env)), get: board.asked.get }
    } finally {
      board.stop()
    }
  }
  const failed = await said([
    () => mine(false, { state: 'updating', commit: NEW, at: 1 }),
    () => mine(false, { state: 'failed', commit: NEW, error: 'install', detail: 'no space left', at: 2 }),
  ])
  expect([failed.code, failed.get]).toEqual([1, 2])
  expect(failed.out).toStartWith('not updated · laptop: ')
  expect(failed.out).toContain('no space left')
  // An older master says nothing of the update: the commit alone decides, at the end of the wait.
  const older = await said([() => mine(false)])
  expect(older.code).toBe(1)
  expect(older.out).toBe(
    "not updated yet · laptop: its board runs 0123456789ab, not the master's; board nodes says when that changes",
  )
  const lost = await said([away])
  expect(lost.code).toBe(1)
  expect(lost.out).toStartWith('not known · laptop: ')
  // Another device's update restarts nothing here: its answer is told as it came.
  const other = await said([() => mine(true)], ['nodes', 'update', 'server-2'])
  expect([other.code, other.get]).toEqual([1, 0])
  expect(other.out).toContain('not updated · server-2: ')
}, 60_000)

test("board nodes update waits for its own limit, not Bun's, for a board that works that long before it answers (#1522)", async () => {
  const box = await sandbox()
  const board = updating(() => Bun.sleep(10_000).then(() => Response.json({ ok: true, commit: NEW })), [])
  try {
    // Bun's own limit without a byte, 5 minutes unless this says less: at 1 it ends a request within 8 s.
    const r = await nodeCli(box, board.port, ['nodes', 'update', 'server-2'], { BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1' })
    expect(r).toEqual({
      code: 0,
      out: 'ok · server-2 took abcdef012345: its board restarts on it, its sessions keep running',
    })
  } finally {
    board.stop()
  }
}, 40_000)

test('board update on a node: an answer that came is told as before, and no board at all is said at once', async () => {
  const box = await sandbox()
  const board = updating(() => Response.json({ ok: true, commit: NEW }), [])
  try {
    expect(await nodeCli(box, board.port, ['update'], PACED)).toEqual({
      code: 0,
      out: 'ok · laptop took abcdef012345: its board restarts on it, its sessions keep running',
    })
    expect(board.asked.get).toBe(0)
  } finally {
    board.stop()
  }
  const none = await nodeCli(box, board.port, ['update'], PACED)
  expect(none.code).toBe(1)
  expect(none.out).toContain('the board')
}, 30_000)

test('verifyUpdateOnNode: a node the master counts as unheard may yet come back; one under way is waited for past the wait', async () => {
  const board = updating(unknownAnswer, [
    () => mine(false, { state: 'failed', commit: NEW, error: 'offline', at: 1 }),
    ...Array.from({ length: 8 }, () => () => mine(false, { state: 'restarting', commit: NEW, at: 2 })),
    () => mine(true),
  ])
  try {
    expect(await verifyUpdateOnNode({ port: board.port, waitMs: 120, pollMs: 30 })).toEqual({
      state: 'updated',
      commit: NEW.slice(0, 12),
    })
    expect(board.asked.get).toBe(10)
  } finally {
    board.stop()
  }
  const gone = updating(unknownAnswer, [() => mine(false, { state: 'failed', commit: NEW, error: 'offline', at: 1 })])
  try {
    expect(await verifyUpdateOnNode({ port: gone.port, waitMs: 60, pollMs: 20 })).toEqual({
      state: 'failed',
      error: 'offline',
      detail: undefined,
    })
  } finally {
    gone.stop()
  }
})

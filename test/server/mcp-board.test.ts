// The board's HTTP MCP on a running board (#813): a client initializes, lists the tools and calls
// them at /mcp; each call is the board command run as its caller.
// - Two sessions through the same endpoint at once: each card gets its own text (the caller is read
//   per call from X-Board-Pane or X-Board-Session, never fixed when the server starts).
// - A new conversation in the same pane (#630): the next call is the new session's.
// - No caller: the owner, as the command outside a session; the command's own line comes back as
//   a tool error.
// - What is not this computer's own client is refused: another site's page, a GET, a body that
//   does not say it is JSON.
import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { serveBoard } from '../support/board-server.ts'
import { boardConfig, rpc, tool } from '../support/mcp-client.ts'
import { type FakePane, showPanes } from '../support/node-pair.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const claude = (box: Sandbox, pane: string, session: string): FakePane => ({
  pane_id: pane,
  agent: 'claude',
  agent_session: { value: session },
  agent_status: 'idle',
  cwd: box.dir,
})

const doingOf = (box: Sandbox, key: string): unknown => {
  try {
    return JSON.parse(readFileSync(join(box.cards, `${key}.json`), 'utf8')).doing
  } catch {
    return undefined
  }
}

test('initialize, the tools, and two sessions through one endpoint, each as itself', async () => {
  const box = await sandbox()
  showPanes(box, [claude(box, 'p1', 'anna-1'), claude(box, 'p2', 'ben-1')])
  const { url } = await serveBoard(box, { language: 'en' })
  boardConfig(box, url)

  const init = await rpc(url, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't' },
  })
  expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'agent-board' } })
  const note = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  expect([note.status, await note.text()]).toEqual([202, ''])
  const list = await rpc(url, 'tools/list', {})
  expect((list.result.tools as { name: string }[]).map(t => t.name)).toEqual([
    'card',
    'schedule',
    'agents',
    'threads',
    'thread',
    'team',
    'spawn',
    'cal',
    'move',
  ])

  // At once, one by its pane, one by its session key.
  const [a, b] = await Promise.all([
    tool(url, 'card', { op: 'doing', text: 'mapping the atlas' }, { 'x-board-pane': 'p1' }),
    tool(url, 'card', { op: 'doing', text: 'ben ☃ 100% done-ish' }, { 'x-board-session': 'ben-1' }),
  ])
  expect(a).toMatchObject({ error: false })
  expect(a.text).toStartWith('ok · ')
  expect(b).toMatchObject({ error: false })
  expect(doingOf(box, 'anna-1')).toBe('mapping the atlas')
  expect(doingOf(box, 'ben-1')).toBe('ben ☃ 100% done-ish')

  // #630: a new conversation in pane p1; the same client, the same header, the new session.
  showPanes(box, [claude(box, 'p1', 'anna-2'), claude(box, 'p2', 'ben-1')])
  expect((await tool(url, 'card', { op: 'doing', text: 'after /clear' }, { 'x-board-pane': 'p1' })).error).toBe(false)
  expect(doingOf(box, 'anna-2')).toBe('after /clear')
  expect(doingOf(box, 'anna-1')).toBe('mapping the atlas')

  // No caller: the owner, so a card op has nobody's card; the command's line as the error.
  const owner = await tool(url, 'card', { op: 'doing', text: 'x' })
  expect(owner).toEqual({
    error: true,
    text: 'board: cannot tell which session this is: run it from a Claude session, or pass --session',
  })
  // A schedule entry for the caller, listed for it and for nobody else.
  const remind = await tool(
    url,
    'schedule',
    { op: 'remind', when: 'in 2h', text: 'check CI' },
    { 'x-board-pane': 'p2' },
  )
  expect(remind.error).toBe(false)
  expect(remind.text).toMatch(/reminder [0-9a-f]{6}/)
  expect((await tool(url, 'schedule', { op: 'list' }, { 'x-board-pane': 'p2' })).text).toMatch(/check CI/)
  expect((await tool(url, 'schedule', { op: 'list' }, { 'x-board-pane': 'p1' })).text).toBe(
    'nothing scheduled for this session',
  )
}, 60_000)

test("refused: another site's page, a GET, a body that is not JSON, a header that is no pane", async () => {
  const box = await sandbox()
  showPanes(box, [])
  const { url } = await serveBoard(box, { language: 'en' })
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const post = (headers: Record<string, string>) => fetch(`${url}/mcp`, { method: 'POST', headers, body })
  expect((await post({ 'content-type': 'application/json', origin: 'https://evil.example' })).status).toBe(403)
  expect((await post({ 'content-type': 'text/plain' })).status).toBe(415)
  expect((await post({ 'content-type': 'application/json', 'x-board-pane': '--session' })).status).toBe(400)
  const get = await fetch(`${url}/mcp`)
  expect([get.status, get.headers.get('allow')]).toEqual([405, 'POST'])
  // The board's own page may.
  expect((await post({ 'content-type': 'application/json', origin: url })).status).toBe(200)
}, 30_000)

// spawn as spawn-agent run in the caller's session: a tab in its pane's workspace (#813 review: no
// workspace failed every start), in its profile (its card's Claude folder) unless it names one.
async function spawnBox(snapshot: Record<string, unknown> = {}) {
  const box = await sandbox()
  const home = box.env.HOME as string
  const work = join(home, '.claude-work')
  for (const dir of [join(home, '.claude'), work]) mkdirSync(dir, { recursive: true })
  const project = join(box.dir, 'Acme project')
  mkdirSync(project)
  const ready = { result: { pane: { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'idle' } } }
  box.state({
    'api snapshot': {
      result: {
        snapshot: { panes: [{ ...claude(box, 'p1', 'anna-1'), workspace_id: 'wA' }], tabs: [], workspaces: [] },
      },
      ...snapshot,
    },
    // The owner looks at another workspace.
    'workspace list': { result: { workspaces: [{ workspace_id: 'wB', label: 'Beta', focused: true }] } },
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, ready] },
    'agent list': { result: { agents: [{ pane_id: 'wA:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: 'Session renamed to: Acme invoices' },
    'pane send-keys': { result: null },
  })
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, 'anna-1.json'), JSON.stringify({ profileDir: work }))
  const profiles = [
    { id: 'default', title: 'Private', dir: join(home, '.claude'), color: 'indigo', hidden: false },
    { id: 'work', title: 'Work', dir: work, color: 'teal', hidden: false },
  ]
  const { url } = await serveBoard(box, { language: 'en', profiles }, { BOARD_TEST_PACE: '0.02' })
  boardConfig(box, url, { profiles })
  const spawn = (
    more: Record<string, unknown> = {},
    as: Record<string, string> = { 'x-board-pane': 'p1', 'x-board-workspace': 'wA' },
  ) => tool(url, 'spawn', { name: 'Acme invoices', cwd: project, brief: 'start', ...more }, as)
  const created = () => box.calls().find(c => c[0] === 'tab' && c[1] === 'create')
  return { box, project, work, spawn, created }
}

/** A file whose making lets the fake herdr answer the board's first look. */
function herdrGate(): string {
  const gate = join(mkdtempSync(join(tmpdir(), 'mcp-gate-')), 'open')
  onTestFinished(() => rmSync(join(gate, '..'), { recursive: true, force: true }))
  return gate
}

test("spawn through /mcp: a new tab in the caller's workspace and profile, also before the board has read herdr (#1552)", async () => {
  // herdr answers the board's first look only once the start was asked for.
  const gate = herdrGate()
  const { box, project, work, spawn, created } = await spawnBox({ waitFor: gate })
  const asked = spawn()
  await Bun.sleep(200)
  expect(created()).toBeUndefined()
  writeFileSync(gate, '')
  const r = await asked
  expect(r, r.text).toMatchObject({ error: false })
  expect(r.text).toContain('pane=wA:p9')
  // Counted for the session in the pane, as a start from its own shell is (#829).
  const { entries } = JSON.parse(readFileSync(join(stateFolder(box), 'spawns.json'), 'utf8'))
  expect(entries.map((e: { by: unknown }) => e.by)).toEqual([{ session: 'anna-1', pane: 'p1' }])
  expect(created()).toEqual([
    'tab',
    'create',
    '--workspace',
    'wA',
    '--cwd',
    project,
    '--label',
    'Acme invoices',
    '--env',
    `CLAUDE_CONFIG_DIR=${work}`,
    '--no-focus',
  ])
}, 60_000)

test('spawn through /mcp by a session key before the board has read herdr: in the workspace of its pane, not the one looked at (#1552)', async () => {
  const gate = herdrGate()
  const { work, spawn, created } = await spawnBox({ waitFor: gate })
  // Its card says the profile at once, but not where it runs.
  const asked = spawn({}, { 'x-board-session': 'anna-1' })
  await Bun.sleep(200)
  writeFileSync(gate, '')
  const r = await asked
  expect(r, r.text).toMatchObject({ error: false })
  expect(created()?.slice(2, 4)).toEqual(['--workspace', 'wA'])
  expect(created()).toContain(`CLAUDE_CONFIG_DIR=${work}`)
}, 60_000)

test('spawn through /mcp while herdr does not answer the board: refused with the reason, never in another profile; one that names its profile goes on (#1552)', async () => {
  const { work, spawn, created } = await spawnBox({ error: 'no answer' })
  const r = await spawn()
  expect(r.error).toBe(true)
  expect(r.text).toContain('the profile this session runs in is not known: nothing was started')
  expect(created()).toBeUndefined()
  const named = await spawn({ profile: 'work' })
  expect(named, named.text).toMatchObject({ error: false })
  expect(created()).toContain(`CLAUDE_CONFIG_DIR=${work}`)
}, 60_000)

test('spawn through /mcp from a headless MokuPilot day session: without device, device local, workspace-only, and fallback workspace', async () => {
  const box = await sandbox()
  const home = box.env.HOME as string
  const defDir = join(home, '.claude')
  const work = join(home, '.claude-work')
  for (const dir of [defDir, work]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), '{}')
  }
  const project = join(box.dir, 'Day project')
  mkdirSync(project)
  const DAY = '3dbb2396-0000-4000-8000-000000000967'
  const dayDir = join(home, '.meeting-copilot', 'day', dayName(new Date()))
  mkdirSync(dayDir, { recursive: true })
  writeFileSync(
    join(dayDir, 'state.json'),
    JSON.stringify({
      provider: 'claude',
      model: 'opus',
      cwd: project,
      claude_config_dir: work,
      name: 'Day Master',
      mode: 'agent',
      fork_session: DAY,
      ended_at: null,
    }),
  )
  mkdirSync(join(work, 'sessions'), { recursive: true })
  writeFileSync(
    join(work, 'sessions', `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: DAY,
      cwd: project,
      startedAt: Date.now() - 60_000,
      kind: 'interactive',
      entrypoint: 'sdk-cli',
      name: 'day-master',
      status: 'idle',
      statusUpdatedAt: Date.now() - 5_000,
    }),
  )
  const workspaces = [
    { workspace_id: 'w12', label: 'MokuPilot', focused: false },
    { workspace_id: 'wA', label: 'Acme', focused: true },
  ]
  box.state({
    'api snapshot': {
      result: {
        snapshot: { panes: [{ ...claude(box, 'p1', 'anna-1'), workspace_id: 'wA' }], tabs: [], workspaces },
      },
    },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'w12:t9' }, root_pane: { pane_id: 'w12:p9', terminal_id: 'term-9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { result: { pane: { pane_id: 'w12:p9', tab_id: 'w12:t9', agent: 'claude', agent_status: 'idle' } } },
    'agent list': { result: { agents: [{ pane_id: 'w12:p9' }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: 'Session renamed to: Worker' },
    'pane send-keys': { result: null },
  })
  const profiles = [
    { id: 'default', title: 'Private', dir: defDir, color: 'indigo', hidden: false },
    { id: 'work', title: 'Work', dir: work, color: 'teal', hidden: false },
  ]
  const { url } = await serveBoard(box, { language: 'en', profiles }, { BOARD_TEST_PACE: '0.02' })
  boardConfig(box, url, { profiles })

  // Wait until the board snapshot includes the headless day card.
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const b = (await (await fetch(`${url}/api/board`)).json()) as { stale: boolean; items: { key: string }[] }
    if (!b.stale && b.items.some(i => i.key === DAY)) break
    await Bun.sleep(25)
  }

  const tabCreates = () => box.calls().filter(c => c[0] === 'tab' && c[1] === 'create')

  // 1. Headless session + workspace headers, no device -> starts in w12 with day session's profile.
  const r1 = await tool(
    url,
    'spawn',
    { name: 'Worker 1', cwd: project, brief: 'start' },
    { 'x-board-session': DAY, 'x-board-workspace': 'w12' },
  )
  expect(r1, r1.text).toMatchObject({ error: false })
  expect(r1.text).toContain('pane=w12:p9')
  expect(tabCreates().at(-1)).toEqual([
    'tab',
    'create',
    '--workspace',
    'w12',
    '--cwd',
    project,
    '--label',
    'Worker 1',
    '--env',
    `CLAUDE_CONFIG_DIR=${work}`,
    '--no-focus',
  ])

  // 2. Same caller with device: 'local' -> works too.
  const r2 = await tool(
    url,
    'spawn',
    { name: 'Worker 2', cwd: project, brief: 'start', device: 'local' },
    { 'x-board-session': DAY, 'x-board-workspace': 'w12' },
  )
  expect(r2, r2.text).toMatchObject({ error: false })
  expect(tabCreates().at(-1)?.[3]).toBe('w12')

  // 3. Workspace header alone (empty pane and session) -> resolves to the headless day card and starts in w12.
  const r3 = await tool(
    url,
    'spawn',
    { name: 'Worker 3', cwd: project, brief: 'start' },
    { 'x-board-workspace': 'w12' },
  )
  expect(r3, r3.text).toMatchObject({ error: false })
  expect(tabCreates().at(-1)).toEqual([
    'tab',
    'create',
    '--workspace',
    'w12',
    '--cwd',
    project,
    '--label',
    'Worker 3',
    '--env',
    `CLAUDE_CONFIG_DIR=${work}`,
    '--no-focus',
  ])

  // 4. Session header without workspace header -> falls back to focused workspace (wA).
  const r4 = await tool(url, 'spawn', { name: 'Worker 4', cwd: project, brief: 'start' }, { 'x-board-session': DAY })
  expect(r4, r4.text).toMatchObject({ error: false })
  expect(tabCreates().at(-1)?.[3]).toBe('wA')

  // 5. Pane-based caller still resolves by live pane workspace (wA), ignoring stale session/workspace headers.
  const r5 = await tool(
    url,
    'spawn',
    { name: 'Worker 5', cwd: project, brief: 'start' },
    { 'x-board-pane': 'p1', 'x-board-session': 'stale-old', 'x-board-workspace': 'w12' },
  )
  expect(r5, r5.text).toMatchObject({ error: false })
  expect(tabCreates().at(-1)?.[3]).toBe('wA')
}, 60_000)

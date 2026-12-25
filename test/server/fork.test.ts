// A fork of a session against the fake herdr: POST /api/session/<key>/fork starts a new session
// in a new tab with a copy of the conversation (claude --resume <id> --fork-session, an id of its
// own), in the session's folder, lane and workspace, named and briefed; the session itself is not
// touched. These run the server and the board's spawn-agent, as the archive's Return tests do.
import { Database } from 'bun:sqlite'
import { expect, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createAgyHome } from '../../src/adapters/agy-home.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { unusedPort } from '../support/board-server.ts'
import { codexHome, hooksQuestion, trustIn } from '../support/codex-hooks.ts'
import { nodePair } from '../support/node-pair.ts'
import { type Child, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { codexTrustScreen } from '../support/trust-screen.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const CODEX_FORK = 'b9d417d7-9b02-4e83-9dba-ec64536ae951'
const calls = (box: Sandbox) => box.calls().map(a => a.join(' '))
const configFile = (box: Sandbox) => join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
const cardOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

/** A project folder with Claude's transcript of S in it, and S's card. */
function project(box: Sandbox): string {
  const dir = join(box.dir, 'probe')
  mkdirSync(dir, { recursive: true })
  const projects = join(box.env.HOME as string, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projects, { recursive: true })
  const line = { type: 'user', cwd: dir, sessionId: S, message: { role: 'user', content: 'run the probe' } }
  writeFileSync(join(projects, `${S}.jsonl`), `${JSON.stringify({ ...line, timestamp: new Date().toISOString() })}\n`)
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${S}.json`),
    JSON.stringify({ key: S, name: 'Probe card', category: 'personal', result: 'tests green' }),
  )
  return dir
}

/** herdr with S idle in wP:p1 (workspace Personal), and a new tab wP:t9 whose Claude comes up idle. */
function herdrWith(box: Sandbox, dir: string, kind = 'claude'): void {
  const pane = {
    pane_id: 'wP:p1',
    tab_id: 'wP:t1',
    workspace_id: 'wP',
    agent: kind,
    agent_session: { value: S },
    agent_status: 'idle',
    cwd: dir,
    terminal_title_stripped: 'Probe',
  }
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: kind,
    agent_status: 'idle',
    cwd: dir,
  }
  const workspaces = [{ workspace_id: 'wP', label: 'Personal' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces } } },
    'pane list': { result: { panes: [pane] } },
    'pane get wP:p1': { result: { pane } },
    'pane get wP:p9': { seq: [{ result: { pane: { ...fresh, agent: null } } }, { result: { pane: fresh } }] },
    'agent get': {
      result: {
        agent: { agent: kind, agent_status: 'idle', agent_session: { value: kind === 'codex' ? CODEX_FORK : S } },
      },
    },
    'agent start': { result: null },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: `Session renamed to: Probe card · fork\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}` },
  })
}

async function board(box: Sandbox, cfg: Record<string, unknown> = {}) {
  const port = await unusedPort()
  const proc: Child = box.run('server', {
    port,
    categories: [{ id: 'personal', title: 'Personal', color: 'blue' }],
    wakeUrl: null,
    refreshSec: 3600,
    language: 'en',
    ...cfg,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready), 10_000)
  const url = `http://127.0.0.1:${port}`
  const payload = async () => (await (await fetch(`${url}/api/board`)).json()) as Record<string, unknown>
  // The session on the board, from a refresh (the first one may have started before herdr was set).
  for (const end = Date.now() + 10_000; ; ) {
    if (((await payload()).items as { key: string }[]).some(i => i.key === S)) break
    if (Date.now() > end) throw new Error(`not on the board: ${JSON.stringify(proc.messages)}`)
    proc.send('refresh')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const post = (path: string, body: unknown) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(body),
    }).then(async r => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }))
  return { proc, port, url, payload, post }
}

function seedAgyConversationDb(homeDir: string, id: string): { agyRoot: string; dbPath: string } {
  const agyRoot = join(homeDir, '.gemini', 'antigravity-cli')
  const convDir = join(agyRoot, 'conversations')
  mkdirSync(convDir, { recursive: true })
  const dbPath = join(convDir, `${id}.db`)
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE trajectory_meta (id INTEGER PRIMARY KEY, trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
  `)
  db.query('INSERT INTO trajectory_meta (id, trajectory_id, cascade_id) VALUES (1, ?, ?)').run(
    'aaaaaaaa-1111-2222-3333-444444444444',
    id,
  )
  db.query('INSERT INTO steps (idx, data) VALUES (0, ?)').run(Buffer.from('agy-prompt'))
  db.close(false)
  return { agyRoot, dbPath }
}

function writeFakeAgyBin(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, 'agy')
  writeFileSync(bin, `#!/bin/sh\necho "${version}"\n`)
  chmodSync(bin, 0o755)
}

function agyProject(box: Sandbox, opts: { version?: string | null; seedDb?: boolean } = {}) {
  if (opts.version !== null) {
    const binDir = join(box.dir, 'agy-bin')
    writeFakeAgyBin(binDir, opts.version ?? '1.5.19')
    box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`
  }
  const dir = join(box.dir, 'Agy проект 100%')
  mkdirSync(dir, { recursive: true })
  const seeded = opts.seedDb === false ? null : seedAgyConversationDb(box.env.HOME as string, S)
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${S}.json`),
    JSON.stringify({ key: S, name: 'Agy source', category: 'personal', result: 'keep me' }),
  )
  return {
    dir,
    agyRoot: seeded?.agyRoot ?? join(box.env.HOME as string, '.gemini', 'antigravity-cli'),
    dbPath: seeded?.dbPath,
  }
}

function codexProject(box: Sandbox): string {
  const bin = join(box.dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex'), 'echo fake-codex', { mode: 0o755 })
  box.env.PATH = `${bin}${delimiter}${box.env.PATH}`
  const dir = join(box.dir, 'Codex проект 100%')
  mkdirSync(dir, { recursive: true })
  const sessions = join(box.env.USERPROFILE as string, '.codex/sessions/2026/10/20')
  mkdirSync(sessions, { recursive: true })
  const lines = [
    { type: 'session_meta', payload: { id: S, cwd: dir } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run the probe' }] },
    },
  ]
  writeFileSync(join(sessions, `rollout-test-${S}.jsonl`), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${S}.json`),
    JSON.stringify({ key: S, name: 'Codex source', category: 'personal', result: 'keep me' }),
  )
  return dir
}

async function settled(b: Awaited<ReturnType<typeof board>>, id: unknown) {
  for (const end = Date.now() + 10_000; ; ) {
    const launch = ((await b.payload()).launches as Record<string, unknown>[]).find(l => l.id === id)
    if (launch?.state === 'done' || launch?.state === 'failed') return launch
    if (Date.now() > end) throw new Error(`launch did not settle: ${JSON.stringify(launch)}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('Codex Fork uses its own launcher and new identity, keeps the source and accepts literal Unicode, percent signs and a leading dash in the message', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  // The shell can be elsewhere when Codex was started with --cd.
  herdrWith(box, box.dir, 'codex')
  const before = readFileSync(join(box.cards, `${S}.json`), 'utf8')
  const b = await board(box, { launch: { agent: 'pi', args: ['--continue'] } })
  const name = 'Форк 100% & review'
  const message = '-Try %USERNAME% $env:HOME & `literal` "quotes" ^ 100%\nвторая строка'
  const r = await b.post(`/api/session/${S}/fork`, { name, message, profile: 'missing-profile', agent: 'claude' })
  expect(r.status).toBe(200)
  expect(await b.payload()).toMatchObject({ fork: false, codexFork: true })
  expect(await settled(b, r.body.id)).toMatchObject({ state: 'done', fork: S })
  const start = box.calls().find(c => c[0] === 'agent' && c[1] === 'start')
  expect(start?.slice(3)).toEqual([
    ...['--kind', 'codex', '--pane', 'wP:p9', '--timeout', '120000'],
    ...['--', '-c', 'check_for_update_on_startup=false', 'fork', S],
  ])
  expect(box.calls()).toContainEqual([
    'tab',
    'create',
    '--workspace',
    'wP',
    '--cwd',
    dir,
    '--label',
    name,
    '--no-focus',
  ])
  expect(calls(box).some(c => /^pane run/.test(c))).toBe(false)
  expect(box.calls()).toContainEqual(['agent', 'prompt', 'wP:p9', ` ${message}`])
  expect(cardOf(box, CODEX_FORK)).toMatchObject({ name, category: 'personal', forkOf: S })
  expect(cardOf(box, CODEX_FORK)?.profileWant).toBeUndefined()
  expect(readFileSync(join(box.cards, `${S}.json`), 'utf8')).toBe(before)
}, 30_000)

// Codex looks the session it forks up in CODEX_HOME. A fork from the usual home with no env file: the test above.
for (const [what, dedicated, envFile] of [
  [
    '#1591: a Codex fork gets the variables of the node’s env file and the home of its session, not the file’s',
    false,
    true,
  ],
  ['#1591: so does a Codex fork from codexHome', true, true],
  ['#1598: a Codex fork from codexHome gets that home without an env file too', true, false],
] as const)
  test(what, async () => {
    const box = await sandbox()
    const dir = codexProject(box)
    // This Codex takes --no-daemon: without it the fork would run in the shared server, with the server's env.
    const [bin, help] =
      process.platform === 'win32' ? ['codex.cmd', '@echo --no-daemon'] : ['codex', '#!/bin/sh\necho --no-daemon']
    writeFileSync(join(box.dir, 'bin', bin), `${help}\n`, { mode: 0o755 })
    herdrWith(box, dir, 'codex')
    let home = join(box.env.USERPROFILE as string, '.codex')
    if (dedicated) {
      const own = join(box.dir, 'herdr codex 100%')
      renameSync(home, own)
      home = own
      mkdirSync(dirname(configFile(box)), { recursive: true })
      writeFileSync(configFile(box), JSON.stringify({ codexHome: home }))
    }
    codexHome(home)
    if (envFile) {
      const env = join(stateFolder(box), 'node', 'env')
      mkdirSync(env, { recursive: true })
      writeFileSync(join(env, 'default.env'), "CODEX_HOME=/elsewhere\nMCP_DOCS_AUTHORIZATION='Bearer c4n4ry x'\n")
    }
    const b = await board(box)
    const r = await b.post(`/api/session/${S}/fork`, { name: 'Fork', message: '' })
    expect(r.status).toBe(200)
    expect(await settled(b, r.body.id)).toMatchObject({ state: 'done', fork: S })
    const tab = box.calls().find(c => c[0] === 'tab' && c[1] === 'create') ?? []
    expect(tab.filter((_, i) => tab[i - 1] === '--env').sort()).toEqual([
      `CODEX_HOME=${home}`,
      ...(envFile ? ['MCP_DOCS_AUTHORIZATION=Bearer c4n4ry x'] : []),
    ])
    const start = box.calls().find(c => c[0] === 'agent' && c[1] === 'start')
    const options = ['--no-daemon', '-c', 'check_for_update_on_startup=false']
    expect(start?.slice(-6)).toEqual(['--', ...options, 'fork', S])
    // The board's own hooks are trusted in the home the fork runs in.
    expect(Object.keys(trustIn(home))).toHaveLength(3)
  }, 30_000)

test('a Codex fork without a first message runs no turn and waits for a delayed session identity', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const b = await board(box)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  state['agent get'] = {
    seq: [
      { result: { agent: { agent: 'codex', agent_status: 'idle' } } },
      { result: { agent: { agent: 'codex', agent_status: 'idle', agent_session: { value: CODEX_FORK } } } },
    ],
  }
  box.state(state)
  const r = await b.post(`/api/session/${S}/fork`, {})
  expect(r.status).toBe(200)
  expect(await settled(b, r.body.id)).toMatchObject({ state: 'done' })
  const start = box.calls().find(c => c[0] === 'agent' && c[1] === 'start')
  expect(start?.slice(-2)).toEqual(['fork', S])
  expect(cardOf(box, CODEX_FORK)).toMatchObject({ name: 'Codex source · fork', forkOf: S })
  expect(calls(box).some(c => c.startsWith('agent prompt'))).toBe(false)
}, 30_000)

test('a fork refuses a replaced agent or the source id reported for the new pane, without changing either card', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const b = await board(box)
  const before = readFileSync(join(box.cards, `${S}.json`), 'utf8')
  for (const [kind, id] of [
    ['codex', S],
    ['codex', S.toUpperCase()],
    ['claude', CODEX_FORK],
  ]) {
    const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
    state['agent get'] = { result: { agent: { agent: kind, agent_status: 'idle', agent_session: { value: id } } } }
    box.state(state)
    const r = await b.post(`/api/session/${S}/fork`, {})
    expect(r.status).toBe(200)
    expect(await settled(b, r.body.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('did not report a new Codex session'),
    })
    expect(cardOf(box, CODEX_FORK)).toBeNull()
    expect(readFileSync(join(box.cards, `${S}.json`), 'utf8')).toBe(before)
  }
}, 30_000)

test('a Codex startup dialog stays for the user, without Claude trust keys or a second copy of the first message', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const b = await board(box)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  state['agent start'] = { code: 'agent_not_ready', error: 'agent_not_ready: blocked during startup' }
  state['agent get'] = {
    seq: [
      { result: { agent: { agent: 'codex', agent_status: 'blocked' } } },
      { result: { agent: { agent: 'codex', agent_status: 'idle', agent_session: { value: CODEX_FORK } } } },
    ],
  }
  box.state(state)
  const r = await b.post(`/api/session/${S}/fork`, { message: 'First turn' })
  expect(r.status).toBe(200)
  expect(await settled(b, r.body.id)).toMatchObject({ state: 'done' })
  expect(cardOf(box, CODEX_FORK)).toMatchObject({ forkOf: S })
  expect(calls(box).some(c => /^(pane read|pane send-keys)/.test(c))).toBe(false)
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([
    ['agent', 'prompt', 'wP:p9', 'First turn'],
  ])
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'start')).toHaveLength(1)
}, 30_000)

test('#1407: a Codex fork that stops at a dialog names it on its card while it waits, and goes on once it is answered', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const b = await board(box)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const at = (status: string, screen: string, session?: string) =>
    box.state({
      ...state,
      'agent start': { code: 'agent_not_ready', error: 'agent_not_ready: blocked during startup' },
      'agent get': {
        result: {
          agent: { agent: 'codex', agent_status: status, ...(session && { agent_session: { value: session } }) },
        },
      },
      'agent read': { text: screen },
    })
  const update = readFileSync(join(import.meta.dir, '../support/screens/codex-update.txt'), 'utf8')
  at('blocked', update)
  const { body } = await b.post(`/api/session/${S}/fork`, { message: 'First turn' })
  const shown = async () =>
    ((await b.payload()).launches as Record<string, unknown>[]).find(l => l.id === body.id) ?? {}
  const waits = async (what: unknown) => {
    for (const end = Date.now() + 10_000; ; await Bun.sleep(50)) {
      const l = await shown()
      if (l.state === 'waiting' && l.dialog === what) return
      if (Date.now() > end) throw new Error(`not at ${what}: ${JSON.stringify(l)}`)
    }
  }
  await waits('Codex update question (Esc skips it)')
  // herdr can call it idle at the next dialog; another folder than the source's is only named.
  at('idle', codexTrustScreen(dir))
  await waits('Codex folder trust dialog')
  // Hooks that are not the board's are the owner's to trust (#1565).
  at('idle', hooksQuestion(2))
  await waits('Codex hooks review')
  expect(calls(box).some(c => /^(pane send-keys|agent prompt)/.test(c))).toBe(false)
  at('idle', '› ', CODEX_FORK)
  expect(await settled(b, body.id)).toMatchObject({ state: 'done' })
  expect((await shown()).dialog).toBeUndefined()
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')).toEqual([
    ['agent', 'prompt', 'wP:p9', 'First turn'],
  ])
}, 30_000)

test('a long first Codex turn does not hold up or fail its launch', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const agent = { agent: 'codex', agent_session: { value: CODEX_FORK } }
  state['agent get'] = {
    result: { agent: { ...agent, agent_status: 'idle' } },
    until: ['agent prompt'],
    // biome-ignore lint/suspicious/noThenProperty: the fake herdr fixture changes its reply after a command.
    then: { result: { agent: { ...agent, agent_status: 'working' } } },
  }
  box.state(state)
  const b = await board(box)
  const r = await b.post(`/api/session/${S}/fork`, { message: 'A slow first turn' })
  expect(await settled(b, r.body.id)).toMatchObject({ state: 'done' })
  const seen = box.calls()
  const prompt = seen.findIndex(c => c[0] === 'agent' && c[1] === 'prompt')
  const identity = seen.findIndex(c => c[0] === 'agent' && c[1] === 'get')
  expect(prompt).toBeGreaterThan(identity)
  expect(seen.slice(prompt + 1).some(c => c[0] === 'agent' && c[1] === 'get')).toBe(false)
}, 30_000)

test('a Codex identity arriving after ten seconds remains one pending fork and then links the card', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  state['agent get'] = { result: { agent: { agent: 'codex', agent_status: 'working' } } }
  box.state(state)
  const b = await board(box)
  const r = await b.post(`/api/session/${S}/fork`, {})
  await new Promise(resolve => setTimeout(resolve, 11_000))
  const pending = ((await b.payload()).launches as Record<string, unknown>[]).find(l => l.id === r.body.id)
  expect(pending).toMatchObject({ state: 'waiting', error: '' })
  expect(cardOf(box, CODEX_FORK)).toBeNull()
  state['agent get'] = {
    result: { agent: { agent: 'codex', agent_status: 'working', agent_session: { value: CODEX_FORK } } },
  }
  box.state(state)
  expect(await settled(b, r.body.id)).toMatchObject({ state: 'done' })
  expect(cardOf(box, CODEX_FORK)).toMatchObject({ forkOf: S, category: 'personal' })
  expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'start')).toHaveLength(1)
}, 30_000)

test('dismissing a pending Codex fork cancels identity polling and does not send a late prompt', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  herdrWith(box, dir, 'codex')
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  state['agent get'] = { result: { agent: { agent: 'codex', agent_status: 'idle' } } }
  box.state(state)
  const b = await board(box)
  const r = await b.post(`/api/session/${S}/fork`, { message: 'Do not send this after dismiss' })
  await until(() => calls(box).some(c => c.startsWith('agent get')))
  expect((await b.post(`/api/launch/${r.body.id}/dismiss`, {})).status).toBe(200)
  state['agent get'] = {
    result: { agent: { agent: 'codex', agent_status: 'idle', agent_session: { value: CODEX_FORK } } },
  }
  box.state(state)
  await new Promise(resolve => setTimeout(resolve, 800))
  expect((await b.payload()).launches).toEqual([])
  expect(cardOf(box, CODEX_FORK)).toBeNull()
  expect(calls(box).some(c => c.startsWith('agent prompt'))).toBe(false)
}, 30_000)

test('Codex Fork is unavailable without Codex on PATH, and the route also refuses it before opening a tab', async () => {
  const box = await sandbox()
  const dir = codexProject(box)
  box.env.PATH = dirname(process.execPath)
  herdrWith(box, dir, 'codex')
  const b = await board(box)
  // The payload has codexFork only where a Codex session can fork (server/board-state.ts).
  expect(await b.payload()).not.toHaveProperty('codexFork')
  const r = await b.post(`/api/session/${S}/fork`, {})
  expect(r.status).toBe(409)
  expect(r.body.error).toContain('not on the board’s PATH')
  expect(calls(box).some(c => /^(tab create|agent start)/.test(c))).toBe(false)
}, 30_000)

test('Codex without a local rollout and pi remain refused before a tab opens', async () => {
  const box = await sandbox()
  const dir = project(box)
  for (const kind of ['codex', 'pi']) {
    herdrWith(box, dir, kind)
    const b = await board(box)
    const r = await b.post(`/api/session/${S}/fork`, {})
    expect(r.status).toBe(409)
    expect(calls(box).some(c => /^(tab create|pane run|agent start)/.test(c))).toBe(false)
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('Fork starts a new session in a new tab with a copy of the conversation, in its folder and workspace, named and briefed; the session is not touched', async () => {
  const box = await sandbox()
  const dir = project(box)
  herdrWith(box, dir)
  // S runs in wP:p1, as Claude Code's own list of running sessions says: the board does not look
  // at the screen of a pane whose session already ran when it started (services/resume-dialog.ts).
  const running = join(box.env.HOME as string, '.claude', 'sessions')
  mkdirSync(running, { recursive: true })
  writeFileSync(
    join(running, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: S, cwd: dir, kind: 'interactive', status: 'idle' }),
  )
  mkdirSync(join(configFile(box), '..'), { recursive: true })
  // pi as the default for new sessions changes nothing here: a fork is Claude Code's.
  const launch = { claude: ['claude-tg', '--dangerously-skip-permissions'], default: 'pi', pi: 'pi' }
  writeFileSync(configFile(box), JSON.stringify({ launch }))
  const b = await board(box, { launch })
  assert.equal((await b.payload()).fork, true)
  const r = await b.post(`/api/session/${S}/fork`, { name: 'Probe card · fork', message: 'Try the other way.' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  expect(r.body).toMatchObject({ ok: true, name: 'Probe card · fork', launch: { fork: S, parent: S } })
  await until(() => calls(box).some(c => c === 'agent prompt wP:p9 Try the other way.'), 20_000)
  const seen = calls(box)
  assert.ok(
    seen.includes(`tab create --workspace wP --cwd ${dir} --label Probe card · fork --no-focus`),
    seen.join('\n'),
  )
  const run = seen.find(c => c.startsWith('pane run wP:p9')) ?? ''
  const id = /--session-id ([0-9a-f-]{36})$/.exec(run)?.[1] ?? ''
  assert.equal(
    run,
    `pane run wP:p9 claude-tg --dangerously-skip-permissions --resume ${S} --fork-session --session-id ${id}`,
  )
  assert.ok(seen.includes('agent prompt wP:p9 /rename Probe card · fork'), seen.join('\n'))
  // The fork's card: the session's lane, in its profile, under its own id.
  // Whose fork it is, and since when (its copied lines are older): the board links the two by it.
  expect(cardOf(box, id)).toMatchObject({ category: 'personal', profileWant: 'default', forkOf: S })
  assert.ok(Number(cardOf(box, id)?.forkAt) > Date.now() - 60_000)
  // Nothing went to the session itself, and its card is as it was.
  assert.deepEqual(
    seen.filter(c => c.includes('wP:p1') && !c.startsWith('pane get')),
    [],
  )
  expect(cardOf(box, S)).toMatchObject({ name: 'Probe card', category: 'personal', result: 'tests green' })
  // Without a name it gets the session's with "· fork" after it.
  const again = await b.post(`/api/session/${S}/fork`, {})
  expect(again.body).toMatchObject({ ok: true, name: 'Probe card · fork' })
}, 60_000)

test('a fork is refused before anything starts for a session that is not Claude’s, and offered only where the launcher can fork', async () => {
  const box = await sandbox()
  const dir = project(box)
  herdrWith(box, dir)
  // launch.agent for another agent cannot resume a session by its id: the board offers no fork.
  const b = await board(box, { launch: { agent: 'codex' } })
  assert.equal((await b.payload()).fork, false)
  const r = await b.post(`/api/session/${S}/fork`, { name: 'x' })
  assert.equal(r.status, 409)
  assert.match(String(r.body.error), /cannot fork one that way/)
  assert.equal(
    calls(box).some(c => /^(tab create|pane run|agent start)/.test(c)),
    false,
  )
}, 60_000)

test('a moved Claude session forks in its target folder before and after local turns (#621)', async () => {
  // Subcase A: freshly moved session before any new turn on target (transcript only has foreign source cwd).
  const boxA = await sandbox()
  const nodeDirA = join(boxA.dir, 'atlas проект 100%')
  mkdirSync(nodeDirA, { recursive: true })
  const projectsA = join(boxA.env.HOME as string, '.claude', 'projects', projectFolderName(nodeDirA))
  mkdirSync(projectsA, { recursive: true })
  writeFileSync(
    join(projectsA, `${S}.jsonl`),
    `${JSON.stringify({
      type: 'user',
      cwd: 'C:\\Work\\atlas',
      sessionId: S,
      message: { role: 'user', content: 'from source' },
      timestamp: new Date().toISOString(),
    })}\n`,
  )
  mkdirSync(boxA.cards, { recursive: true })
  writeFileSync(join(boxA.cards, `${S}.json`), JSON.stringify({ key: S, name: 'Moved card', category: 'personal' }))
  herdrWith(boxA, nodeDirA)
  const bA = await board(boxA)
  try {
    const rA = await bA.post(`/api/session/${S}/fork`, { name: 'Moved fork A' })
    assert.equal(rA.status, 200, JSON.stringify(rA.body))
    await until(() => calls(boxA).some(c => c.startsWith('agent rename wP:p9')), 20_000)
    assert.ok(
      calls(boxA).includes(`tab create --workspace wP --cwd ${nodeDirA} --label Moved fork A --no-focus`),
      calls(boxA).join('\n'),
    )
  } finally {
    bA.proc.kill()
    await bA.proc.exited
  }

  // Subcase B: moved session after a local turn, when the pane cd'd into a subdirectory.
  const boxB = await sandbox()
  const nodeDirB = join(boxB.dir, 'atlas проект 100%')
  const subDirB = join(nodeDirB, 'sub')
  mkdirSync(subDirB, { recursive: true })
  const projectsB = join(boxB.env.HOME as string, '.claude', 'projects', projectFolderName(nodeDirB))
  mkdirSync(projectsB, { recursive: true })
  writeFileSync(
    join(projectsB, `${S}.jsonl`),
    `${[
      JSON.stringify({
        type: 'user',
        cwd: 'C:\\Work\\atlas',
        sessionId: S,
        message: { role: 'user', content: 'from source' },
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: 'user',
        cwd: nodeDirB,
        sessionId: S,
        message: { role: 'user', content: 'on node' },
        timestamp: new Date().toISOString(),
      }),
    ].join('\n')}\n`,
  )
  mkdirSync(boxB.cards, { recursive: true })
  writeFileSync(join(boxB.cards, `${S}.json`), JSON.stringify({ key: S, name: 'Moved card', category: 'personal' }))
  herdrWith(boxB, subDirB)
  const bB = await board(boxB)
  try {
    const rB = await bB.post(`/api/session/${S}/fork`, { name: 'Moved fork B' })
    assert.equal(rB.status, 200, JSON.stringify(rB.body))
    await until(() => calls(boxB).some(c => c.startsWith('agent rename wP:p9')), 20_000)
    assert.ok(
      calls(boxB).includes(`tab create --workspace wP --cwd ${nodeDirB} --label Moved fork B --no-focus`),
      calls(boxB).join('\n'),
    )
  } finally {
    bB.proc.kill()
    await bB.proc.exited
  }
}, 60_000)

test('an unmoved Claude session whose pane cd’d into a subdirectory still forks in its transcript’s first cwd', async () => {
  const box = await sandbox()
  const dir = project(box)
  const sub = join(dir, 'sub')
  mkdirSync(sub, { recursive: true })
  herdrWith(box, sub)
  const b = await board(box)
  try {
    const r = await b.post(`/api/session/${S}/fork`, { name: 'Unmoved fork' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await until(() => calls(box).some(c => c.startsWith('agent rename wP:p9')), 20_000)
    assert.ok(
      calls(box).includes(`tab create --workspace wP --cwd ${dir} --label Unmoved fork --no-focus`),
      calls(box).join('\n'),
    )
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('Antigravity Fork clones conversation DB, spawns --conversation, populates parent links, works via CLI, and leaves source untouched', async () => {
  const box = await sandbox()
  const { dir, agyRoot, dbPath } = agyProject(box)
  if (!dbPath) throw new Error('expected seeded db')
  const srcBytesBefore = readFileSync(dbPath)
  const srcCardBefore = readFileSync(join(box.cards, `${S}.json`), 'utf8')
  herdrWith(box, dir, 'agy')
  const b = await board(box)
  try {
    expect((await b.payload()).agyFork).toBe(true)

    const r = await b.post(`/api/session/${S}/fork`, { name: 'Agy · review', message: '-Try 100%' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    expect(await settled(b, r.body.id)).toMatchObject({ state: 'done', fork: S })

    const runCall = calls(box).find(c => c.startsWith('pane run wP:p9 ')) ?? ''
    const forkId = /--conversation ([0-9a-f-]{36})$/.exec(runCall)?.[1] ?? ''
    expect(forkId).not.toBe('')
    expect(forkId).not.toBe(S)
    expect(runCall).toBe(`pane run wP:p9 agy --conversation ${forkId}`)
    expect(box.calls()).toContainEqual([
      'tab',
      'create',
      '--workspace',
      'wP',
      '--cwd',
      dir,
      '--label',
      'Agy · review',
      '--no-focus',
    ])
    expect(calls(box)).toContain('agent prompt wP:p9 /rename Agy · review')
    expect(box.calls()).toContainEqual(['agent', 'prompt', 'wP:p9', ' -Try 100%'])

    expect(createAgyHome(agyRoot).forkParent(forkId)).toBe(S)
    expect(cardOf(box, forkId)).toMatchObject({ category: 'personal', forkOf: S })
    expect(cardOf(box, forkId)?.profileWant).toBeUndefined()
    expect(readFileSync(dbPath).equals(srcBytesBefore)).toBe(true)
    expect(readFileSync(join(box.cards, `${S}.json`), 'utf8')).toBe(srcCardBefore)

    // Even if fork card has no forkOf on disk, parent_references on disk links forkId <-> S in board items.
    rmSync(join(box.cards, `${forkId}.json`), { force: true })
    const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
    const panes = state['api snapshot'].result.snapshot.panes as Record<string, unknown>[]
    panes.push({
      pane_id: 'wP:p9',
      tab_id: 'wP:t9',
      workspace_id: 'wP',
      agent: 'agy',
      agent_session: { value: forkId },
      agent_status: 'idle',
      cwd: dir,
      terminal_title_stripped: 'Agy · review',
    })
    writeFileSync(box.env.FAKE_HERDR_STATE as string, JSON.stringify(state))
    b.proc.send('refresh')
    for (const end = Date.now() + 10_000; ; ) {
      const items = (await b.payload()).items as {
        key: string
        links?: { from?: { key: string; fork?: boolean }; started?: { key: string; fork?: boolean }[] }
      }[]
      const childItem = items.find(i => i.key === forkId)
      const parentItem = items.find(i => i.key === S)
      if (childItem && parentItem) {
        expect(childItem.links?.from).toMatchObject({ key: S, name: 'Agy source', fork: true })
        expect(parentItem.links?.started).toEqual(
          expect.arrayContaining([expect.objectContaining({ key: forkId, fork: true })]),
        )
        break
      }
      if (Date.now() > end) throw new Error(`fork item ${forkId} missing from payload`)
      b.proc.send('refresh')
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    // `board fork --session <agy>` works through the sandbox server without touching live config/ports.
    mkdirSync(dirname(configFile(box)), { recursive: true })
    writeFileSync(configFile(box), JSON.stringify({ port: b.port }))
    const cliProc = Bun.spawn(
      [process.execPath, join(root, 'src', 'entrypoints', 'cli.ts'), 'fork', '--session', S, '--name', 'CLI Agy Fork'],
      {
        cwd: root,
        env: { ...box.env, BOARD_TEST_PACE: '0.02' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [cliOut, cliErr] = await Promise.all([
      new Response(cliProc.stdout).text(),
      new Response(cliProc.stderr).text(),
    ])
    expect(await cliProc.exited).toBe(0)
    expect(cliErr).toBe('')
    expect(cliOut).toContain('CLI Agy Fork')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 45_000)

test('Antigravity Fork refuses missing agy, < 1.5.18, and missing DB before opening a tab', async () => {
  // 1. Outdated agy (< 1.5.18)
  const oldBox = await sandbox()
  const { dir: oldDir } = agyProject(oldBox, { version: '1.5.17' })
  herdrWith(oldBox, oldDir, 'agy')
  const oldBoard = await board(oldBox)
  try {
    expect((await oldBoard.payload()).agyFork).toBeUndefined()
    const res = await oldBoard.post(`/api/session/${S}/fork`, {})
    expect(res.status).toBe(409)
    expect(String(res.body.error)).toContain('1.5.18')
    expect(calls(oldBox).some(c => /^(tab create|pane run|agent start)/.test(c))).toBe(false)
  } finally {
    oldBoard.proc.kill()
    await oldBoard.proc.exited
  }

  // 2. Missing agy binary on PATH
  const missBox = await sandbox()
  const { dir: missDir } = agyProject(missBox, { version: null })
  herdrWith(missBox, missDir, 'agy')
  const missBoard = await board(missBox)
  try {
    expect((await missBoard.payload()).agyFork).toBeUndefined()
    const res = await missBoard.post(`/api/session/${S}/fork`, {})
    expect(res.status).toBe(409)
    expect(calls(missBox).some(c => /^(tab create|pane run|agent start)/.test(c))).toBe(false)
  } finally {
    missBoard.proc.kill()
    await missBoard.proc.exited
  }

  // 3. agy 1.5.19 present, but local conversation DB is absent
  const noDbBox = await sandbox()
  const { dir: noDbDir } = agyProject(noDbBox, { version: '1.5.19', seedDb: false })
  herdrWith(noDbBox, noDbDir, 'agy')
  const noDbBoard = await board(noDbBox)
  try {
    const res = await noDbBoard.post(`/api/session/${S}/fork`, {})
    expect(res.status).toBe(409)
    expect(calls(noDbBox).some(c => /^(tab create|pane run|agent start)/.test(c))).toBe(false)
  } finally {
    noDbBoard.proc.kill()
    await noDbBoard.proc.exited
  }
}, 45_000)

test('Node Antigravity Fork exposes device agyFork, clones & spawns on the node, and preserves parent links on master', async () => {
  const agyBinDir = mkdtempSync(join(tmpdir(), 'board-node-agy-bin-'))
  onTestFinished(() => rmSync(agyBinDir, { recursive: true, force: true }))
  writeFakeAgyBin(agyBinDir, '1.5.19')

  const pair = await nodePair({
    nodeEnv: () => ({ PATH: `${agyBinDir}${delimiter}${dirname(process.execPath)}` }),
    nodeSetup: (_id, box) => {
      seedAgyConversationDb(box.env.HOME as string, S)
      mkdirSync(box.cards, { recursive: true })
      writeFileSync(
        join(box.cards, `${S}.json`),
        JSON.stringify({ key: S, name: 'Node Agy Source', category: 'personal' }),
      )
    },
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('expected node')
  const nodeDir = join(node.box.dir, 'node-agy-proj')
  mkdirSync(nodeDir, { recursive: true })
  herdrWith(node.box, nodeDir, 'agy')
  node.proc.send('refresh')
  pair.master.proc.send('refresh')

  const readMaster = async () =>
    (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      agyFork?: boolean
      devices?: { id: string; agyFork?: boolean }[]
      items: { key: string; agent?: string }[]
    }
  let masterBoard = await readMaster()
  for (const end = Date.now() + 10_000; ; ) {
    const dev = masterBoard.devices?.find(d => d.id === node.id)
    if (dev?.agyFork === true && masterBoard.items.some(i => i.key === `@${node.id}:${S}`)) break
    if (Date.now() > end) {
      throw new Error(`node agy session not ready on master: ${JSON.stringify(masterBoard.devices)}`)
    }
    node.proc.send('refresh')
    pair.master.proc.send('refresh')
    await new Promise(resolve => setTimeout(resolve, 100))
    masterBoard = await readMaster()
  }
  expect(masterBoard.agyFork).toBe(true)

  const res = await fetch(`${pair.master.url}/api/session/${encodeURIComponent(`@${node.id}:${S}`)}/fork`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ name: 'Node Agy Fork' }),
  })
  const body = (await res.json()) as Record<string, unknown>
  expect(res.status).toBe(200)
  expect(body).toMatchObject({ ok: true, name: 'Node Agy Fork' })

  await until(
    () =>
      node.box
        .calls()
        .map(a => a.join(' '))
        .some(c => c.startsWith('agent prompt wP:p9 /rename Node Agy Fork')),
    15_000,
  )
  const runCall =
    node.box
      .calls()
      .map(a => a.join(' '))
      .find(c => c.startsWith('pane run wP:p9 ')) ?? ''
  const forkId = /--conversation ([0-9a-f-]{36})$/.exec(runCall)?.[1] ?? ''
  expect(forkId).not.toBe('')
  expect(forkId).not.toBe(S)

  const nodeAgyRoot = join(node.box.env.HOME as string, '.gemini', 'antigravity-cli')
  expect(createAgyHome(nodeAgyRoot).forkParent(forkId)).toBe(S)
  expect(cardOf(node.box, forkId)).toMatchObject({ category: 'personal', forkOf: S })
  expect(cardOf(node.box, S)).toMatchObject({ name: 'Node Agy Source' })
}, 45_000)

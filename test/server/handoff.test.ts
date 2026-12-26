// Integration tests for session handoff (#634) against sandboxed server and fake herdr.
import { expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { addEntry, getEntry } from '../../src/adapters/time-store.ts'
import { createThread, threadByKey } from '../../src/adapters/work-thread-store.ts'
import { TOOL_DETAIL_MAX } from '../../src/core/handoff.ts'
import { unusedPort } from '../support/board-server.ts'
import { nodePair, PAIR_ENV } from '../support/node-pair.ts'
import { gitDir, pluginRepo } from '../support/plugin-tar.ts'
import { type Child, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { agyTrustScreen, trustScreen } from '../support/trust-screen.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const NEW_CODEX = 'b2c3d4e5-f6a7-4b8c-9d0e-1234567890bc'
const RULE = '─'.repeat(40)
const CLAUDE_PROMPT = [RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n')

const calls = (box: Sandbox) => box.calls().map(a => a.join(' '))
const configFile = (box: Sandbox) => join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
const cardOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}
const archiveOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const safe = key.replace(/[^A-Za-z0-9_-]/g, '_')
  const file = join(stateFolder(box), 'archive', `${safe}.json`)
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null
}

function writeFakeAgentBin(dir: string, name: string, output = '1.5.19'): void {
  mkdirSync(dir, { recursive: true })
  const bin = join(dir, process.platform === 'win32' ? `${name}.cmd` : name)
  writeFileSync(bin, `#!/bin/sh\necho "${output}"\n`)
  chmodSync(bin, 0o755)
}

function claudeProject(box: Sandbox, sessionId = S, toolLen = 400): string {
  const dir = join(box.dir, 'proj')
  mkdirSync(dir, { recursive: true })
  const projects = join(box.env.HOME as string, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projects, { recursive: true })
  const lines = [
    {
      type: 'user',
      cwd: dir,
      sessionId,
      message: { role: 'user', content: 'Initial goal: ship the #634 handoff flow cleanly' },
      timestamp: '2026-11-28T10:00:00Z',
    },
    {
      type: 'assistant',
      cwd: dir,
      sessionId,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'T'.repeat(toolLen) } }],
      },
      timestamp: '2026-11-28T10:01:00Z',
    },
    {
      type: 'user',
      cwd: dir,
      sessionId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] },
      timestamp: '2026-11-28T10:01:05Z',
    },
    {
      type: 'assistant',
      cwd: dir,
      sessionId,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Backend wired; ready to continue in agy.' }] },
      timestamp: '2026-11-28T10:02:00Z',
    },
  ]
  writeFileSync(join(projects, `${sessionId}.jsonl`), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${sessionId}.json`),
    JSON.stringify({ key: sessionId, name: 'Probe card', category: 'personal', doing: 'card memo' }),
  )
  return dir
}

const TIME_CFG = {
  zone: 'UTC',
  excludeTags: [] as string[],
  masterPattern: null,
  billingMasters: [] as string[],
  problems: [],
  clients: {
    personal: {
      on: true,
      projects: ['core'],
      retired: [] as string[],
      billable: true,
      nonBillable: [] as string[],
      systems: [],
      projectSystems: {},
      ref: '',
      zone: null,
      billing: [],
    },
  },
}

function seedDbForSession(box: Sandbox, sessionKey: string, sessionName: string) {
  const db = openDb({ path: join(stateFolder(box), 'board.db') })
  if (!db) throw new Error('expected board.db')
  try {
    const made = db.write('owner', tx =>
      createThread(tx, {
        lane: 'personal',
        title: 'Handoff tracking thread',
        status: 'doing',
        author: { kind: 'owner' },
        at: Date.now(),
        assignee: { kind: 'session', key: sessionKey, name: sessionName },
      }),
    )
    const time = addEntry(
      db,
      TIME_CFG,
      {
        client: 'personal',
        project: 'core',
        description: 'Worked on handoff backend',
        start: Date.parse('2026-11-28T09:00:00Z'),
        stop: Date.parse('2026-11-28T09:30:00Z'),
        startGiven: true,
      },
      { key: sessionKey, name: sessionName },
      Date.now(),
    )
    return { threadKey: made.head.key, entryId: time.entry.id }
  } finally {
    db.close()
  }
}

function herdrHandoff(
  box: Sandbox,
  dir: string,
  opts: {
    sourceAgent?: string
    sourceSession?: string
    sourceStatus?: 'idle' | 'working'
    nextAgent?: string
    nextSession?: string
    sourceRead?: string
    agentRead?: string
    state?: Record<string, unknown>
  } = {},
): void {
  const srcAgent = opts.sourceAgent ?? 'claude'
  const srcSession = opts.sourceSession ?? S
  const srcStatus = opts.sourceStatus ?? 'idle'
  const nextAgent = opts.nextAgent ?? 'agy'
  const nextSession = opts.nextSession ?? NEW_CODEX
  // Codex gets its first message only once its input line is up (#831).
  const agentRead = opts.agentRead ?? (nextAgent === 'codex' ? '› ' : CLAUDE_PROMPT)
  const pane = {
    pane_id: 'wP:p1',
    tab_id: 'wP:t1',
    workspace_id: 'wP',
    agent: srcAgent,
    agent_session: { value: srcSession },
    agent_status: srcStatus,
    cwd: dir,
    terminal_title_stripped: 'Probe card',
  }
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: nextAgent,
    agent_session: { value: nextSession },
    agent_status: 'idle',
    cwd: dir,
  }
  const workspaces = [{ workspace_id: 'wP', label: 'Personal' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces } } },
    'pane list': { result: { panes: [pane] } },
    'pane get wP:p1': { result: { pane } },
    'pane get wP:p9': { seq: [{ result: { pane: { ...fresh, agent: null } } }, { result: { pane: fresh } }] },
    'agent get wP:p1': {
      result: { agent: { agent: srcAgent, agent_status: srcStatus, agent_session: { value: srcSession } } },
    },
    'agent get wP:p9': {
      result: { agent: { agent: nextAgent, agent_status: 'idle', agent_session: { value: nextSession } } },
    },
    'agent read wP:p1': { text: opts.sourceRead ?? CLAUDE_PROMPT },
    'agent read wP:p9': { text: agentRead },
    'agent read': { text: agentRead },
    'pane read wP:p9': { text: opts.agentRead ?? '❯ ' },
    'pane read': { text: '❯ ' },
    'agent start': { result: null },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane send-keys': { result: null },
    'pane close': { result: null },
    ...opts.state,
  })
}

async function startBoard(
  box: Sandbox,
  cfg: Record<string, unknown> = {},
  waitKey = S,
  env: Record<string, string> = {},
) {
  const port = await unusedPort()
  const proc: Child = box.run(
    'server',
    {
      port,
      categories: [{ id: 'personal', title: 'Personal', color: 'blue' }],
      wakeUrl: null,
      refreshSec: 3600,
      language: 'en',
      ...cfg,
    },
    {
      BOARD_TEST_PACE: '0.02',
      BOARD_HANDOFF_WAIT_MS: '8000',
      CODEX_HOME: join(box.env.HOME as string, '.codex'),
      PI_CODING_AGENT_DIR: join(box.env.HOME as string, '.pi', 'agent'),
      ...env,
    },
  )
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready), 10_000)
  const url = `http://127.0.0.1:${port}`
  const payload = async () => (await (await fetch(`${url}/api/board`)).json()) as Record<string, unknown>
  for (const end = Date.now() + 10_000; ; ) {
    if (((await payload()).items as { key: string }[]).some(i => i.key === waitKey)) break
    if (Date.now() > end) throw new Error(`session ${waitKey} not on board: ${JSON.stringify(proc.messages)}`)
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

test('handoff moves Claude session to agy with bounded brief, moves thread/lane/time, archives old with link, and works from CLI', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  writeFakeAgentBin(binDir, 'codex')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S, 400)
  const { threadKey, entryId } = seedDbForSession(box, S, 'Probe card')
  herdrHandoff(box, dir, { nextAgent: 'agy' })

  const b = await startBoard(box, { time: TIME_CFG })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, {
      to: 'agy',
      name: 'Agy cont',
      note: 'finish tests',
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const agyKey = String(res.body.key ?? '')
    expect(agyKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(res.body).toMatchObject({
      ok: true,
      key: agyKey,
      oldKey: S,
      name: 'Agy cont',
      agent: 'agy',
      archived: true,
      threadsMoved: 1,
      timeMoved: 1,
    })

    // New agy session started in same folder with bounded prompt carrying goal, recent turns & clipped tool output.
    expect(box.calls()).toContainEqual([
      'tab',
      'create',
      '--workspace',
      'wP',
      '--cwd',
      dir,
      '--label',
      'Agy cont',
      '--no-focus',
    ])
    expect(calls(box)).toContain('pane run wP:p9 agy')
    const promptCall = box
      .calls()
      .findLast(c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9' && !c[3]?.startsWith('/rename'))
    expect(promptCall).toBeTruthy()
    const promptText = promptCall?.[3] ?? ''
    expect(promptText).toContain('Initial goal')
    expect(promptText).toContain('ship the #634 handoff flow cleanly')
    expect(promptText).toContain('Backend wired; ready to continue in agy.')
    expect(promptText).toContain(`Threads: ${threadKey}`)
    expect(promptText).toContain('Card note: card memo')
    expect(promptText).toContain('Owner note: finish tests')
    expect(promptText).not.toContain('T'.repeat(TOOL_DETAIL_MAX + 5))

    // Card metadata & archive link written cleanly.
    expect(cardOf(box, agyKey)).toMatchObject({
      category: 'personal',
      parent: S,
      name: 'Agy cont',
      handoffFrom: { key: S, name: 'Probe card', agent: 'claude' },
    })
    const archived = archiveOf(box, S)
    expect(archived).toMatchObject({
      key: S,
      handoffTo: { key: agyKey, name: 'Agy cont', agent: 'agy' },
    })

    // SQLite thread assignee and time entry moved atomically to agyKey.
    const db = openDb({ path: join(stateFolder(box), 'board.db') })
    if (!db) throw new Error('expected board.db')
    try {
      expect(threadByKey(db, threadKey)?.assignee).toEqual({ kind: 'session', key: agyKey, name: 'Agy cont' })
      expect(getEntry(db, entryId)?.by).toEqual({ key: agyKey, name: 'Agy cont' })
    } finally {
      db.close()
    }

    // Exercise `board handoff <session> --to codex` via CLI using sandbox config and port.
    herdrHandoff(box, dir, {
      sourceAgent: 'agy',
      sourceSession: agyKey,
      nextAgent: 'codex',
      nextSession: NEW_CODEX,
    })
    b.proc.send('refresh')
    for (const end = Date.now() + 10_000; ; ) {
      if (((await b.payload()).items as { key: string }[]).some(i => i.key === agyKey)) break
      if (Date.now() > end) throw new Error(`agy session ${agyKey} never appeared on board`)
      b.proc.send('refresh')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    mkdirSync(dirname(configFile(box)), { recursive: true })
    writeFileSync(configFile(box), JSON.stringify({ port: b.port }))
    const cliProc = Bun.spawn(
      [
        process.execPath,
        join(root, 'src', 'entrypoints', 'cli.ts'),
        'handoff',
        agyKey,
        '--to',
        'codex',
        '--name',
        'CLI Codex',
        'check edge cases',
      ],
      {
        cwd: root,
        env: { ...box.env, BOARD_TEST_PACE: '0.02', BOARD_HANDOFF_WAIT_MS: '8000' },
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
    expect(cliOut).toContain('handed off')
    expect(cliOut).toContain(NEW_CODEX)
    expect(calls(box)).toContain(
      'agent start cli-codex --kind codex --pane wP:p9 --timeout 120000 -- -c check_for_update_on_startup=false',
    )
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 45_000)

test('the board’s own update waits for a handoff that still looks for its new session once the launch is done (#1499)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'codex')
  box.env.PATH = [binDir, gitDir(), box.env.PATH].join(delimiter)
  // The board's checkout, one commit behind.
  const repo = pluginRepo(join(box.dir, 'repo'))
  const mine = join(box.dir, 'plugin')
  Bun.spawnSync(['git', 'clone', '-q', repo.dir, mine])
  Bun.spawnSync(['git', '-C', mine, 'reset', '-q', '--hard', repo.a])

  const dir = claudeProject(box, S, 400)
  const { threadKey } = seedDbForSession(box, S, 'Probe card')
  // Once the brief is typed, herdr takes its time to say what runs in the new pane.
  const gate = join(box.dir, 'answered')
  const pane = { pane_id: 'wP:p9', tab_id: 'wP:t9', workspace_id: 'wP', agent: 'codex', agent_status: 'idle', cwd: dir }
  herdrHandoff(box, dir, {
    nextAgent: 'codex',
    state: {
      'pane get wP:p9': {
        until: ['agent prompt wP:p9'],
        result: { pane },
        // biome-ignore lint/suspicious/noThenProperty: the fake herdr's field
        then: { waitFor: gate, result: { pane: { ...pane, agent_session: { value: NEW_CODEX } } } },
      },
      'agent get wP:p9': { result: { agent: { agent: 'codex', agent_status: 'idle' } } },
    },
  })
  const b = await startBoard(box, { time: TIME_CFG }, S, { BOARD_TEST_PLUGIN_ROOT: mine })
  const handoff = b.post(`/api/session/${S}/handoff`, { to: 'codex', name: 'Codex cont' })
  await until(async () => ((await b.payload()).launches as { state: string }[])[0]?.state === 'done', 20_000)
  const check = async () => (await b.post('/api/self-update', { op: 'check', by: 'page' })).body.result
  expect(await check()).toMatchObject({ outcome: 'skipped', reason: 'busy' })
  writeFileSync(gate, '')
  expect((await handoff).body).toMatchObject({ ok: true, key: NEW_CODEX, threadsMoved: 1 })
  const db = openDb({ path: join(stateFolder(box), 'board.db') })
  expect(db && threadByKey(db, threadKey)?.assignee).toMatchObject({ key: NEW_CODEX })
  db?.close()
  expect(await check()).toMatchObject({ outcome: 'updated', restarting: true })
}, 45_000)

test('handoff refuses mid-turn working session and leaves card, archive, thread, and time untouched', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const { threadKey, entryId } = seedDbForSession(box, S, 'Probe card')
  herdrHandoff(box, dir, { sourceAgent: 'claude', sourceStatus: 'working', nextAgent: 'agy' })

  const b = await startBoard(box, { time: TIME_CFG })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'agy', name: 'Should fail' })
    expect(res.status).toBe(409)
    expect(String(res.body.error)).toMatch(/mid-turn/i)
    expect(calls(box).some(c => /^(tab create|pane run|agent start)/.test(c))).toBe(false)
    expect(archiveOf(box, S)).toBeNull()
    expect(cardOf(box, S)?.handoffTo).toBeUndefined()

    const db = openDb({ path: join(stateFolder(box), 'board.db') })
    if (!db) throw new Error('expected board.db')
    try {
      expect(threadByKey(db, threadKey)?.assignee).toEqual({ kind: 'session', key: S, name: 'Probe card' })
      expect(getEntry(db, entryId)?.by).toEqual({ key: S, name: 'Probe card' })
    } finally {
      db.close()
    }
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff supports switching to another Claude profile when two profiles are configured', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'claude')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dirA = join(box.env.HOME as string, '.claude')
  const dirB = join(box.env.HOME as string, '.claude-work')
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  const dir = claudeProject(box, S)
  writeFileSync(
    join(box.cards, `${S}.json`),
    JSON.stringify({ key: S, name: 'Probe card', category: 'personal', profile: 'default', profileDir: dirA }),
  )
  herdrHandoff(box, dir, { sourceAgent: 'claude', nextAgent: 'claude' })

  const profiles = [
    { id: 'default', title: 'Default', dir: dirA, color: 'blue', hidden: false },
    { id: 'work', title: 'Work', dir: dirB, color: 'green', hidden: false },
  ]
  mkdirSync(dirname(configFile(box)), { recursive: true })
  writeFileSync(configFile(box), JSON.stringify({ profiles }))
  const b = await startBoard(box, { profiles })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'claude:work', name: 'Work profile' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const claudeKey = String(res.body.key ?? '')
    expect(claudeKey).toMatch(/^[0-9a-f-]{36}$/)
    expect(res.body).toMatchObject({ ok: true, key: claudeKey, agent: 'claude', profile: 'work', archived: true })
    expect(cardOf(box, claudeKey)).toMatchObject({ category: 'personal', parent: S, profileWant: 'work' })
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff on a node executes on the node, forwards master threads into brief, and rekeys master threads and time', async () => {
  const codexBin = join(dirname(process.execPath))
  const fakeBin = join(dirname(stateFolder(await sandbox())), 'shared-codex-bin')
  writeFakeAgentBin(fakeBin, 'codex')
  let nodeDir = ''
  const pair = await nodePair({
    env: { ...PAIR_ENV, BOARD_HANDOFF_WAIT_MS: '8000' },
    masterCfg: { categories: [{ id: 'personal', title: 'Personal', color: 'blue' }], time: TIME_CFG },
    nodeCfg: () => ({ categories: [{ id: 'personal', title: 'Personal', color: 'blue' }] }),
    nodeEnv: () => ({ PATH: `${fakeBin}${delimiter}${codexBin}` }),
    nodeSetup: (_id, box) => {
      nodeDir = claudeProject(box, 's-server-1', 350)
    },
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('expected node')
  herdrHandoff(node.box, nodeDir, {
    sourceAgent: 'claude',
    sourceSession: 's-server-1',
    nextAgent: 'codex',
    nextSession: NEW_CODEX,
  })
  node.proc.send('refresh')
  pair.master.proc.send('refresh')

  const masterOldKey = `@${node.id}:s-server-1`
  const masterNewKey = `@${node.id}:${NEW_CODEX}`
  const { threadKey, entryId } = seedDbForSession(pair.master.box, masterOldKey, 'Probe card')

  const readMaster = async () =>
    (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
  for (const end = Date.now() + 10_000; ; ) {
    if ((await readMaster()).items.some(i => i.key === masterOldKey)) break
    if (Date.now() > end) throw new Error('node session never appeared on master')
    node.proc.send('refresh')
    pair.master.proc.send('refresh')
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  const res = await fetch(`${pair.master.url}/api/session/${encodeURIComponent(masterOldKey)}/handoff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify({ to: 'codex', name: 'Node Codex', note: 'node follow-up' }),
  })
  const body = (await res.json()) as Record<string, unknown>
  assert.equal(res.status, 200, JSON.stringify(body))
  expect(body).toMatchObject({
    ok: true,
    key: masterNewKey,
    oldKey: masterOldKey,
    agent: 'codex',
    archived: true,
    threadsMoved: 1,
    timeMoved: 1,
  })

  // Master thread & time entry rekeyed cleanly; node transcript & thread key reached the new prompt.
  const db = openDb({ path: join(stateFolder(pair.master.box), 'board.db') })
  if (!db) throw new Error('expected master board.db')
  try {
    expect(threadByKey(db, threadKey)?.assignee).toEqual({ kind: 'session', key: masterNewKey, name: 'Node Codex' })
    expect(getEntry(db, entryId)?.by).toEqual({ key: masterNewKey, name: 'Node Codex' })
  } finally {
    db.close()
  }
  const nodePrompt = node.box.calls().find(c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9')?.[3] ?? ''
  expect(nodePrompt).toContain(`Threads: ${threadKey}`)
  expect(nodePrompt).toContain('ship the #634 handoff flow cleanly')
  expect(archiveOf(node.box, 's-server-1')).toMatchObject({
    handoffTo: { key: NEW_CODEX, name: 'Node Codex', agent: 'codex' },
  })
}, 45_000)

test('handoff on a plain board without board.db succeeds without creating board.db', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  herdrHandoff(box, dir, { nextAgent: 'agy' })
  const dbPath = join(stateFolder(box), 'board.db')
  expect(existsSync(dbPath)).toBe(false)

  const b = await startBoard(box)
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'agy' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(String(res.body.key ?? '')).toMatch(/^[0-9a-f-]{36}$/)
    expect(res.body).toMatchObject({ ok: true, threadsMoved: 0, timeMoved: 0, archived: true })
    expect(existsSync(dbPath)).toBe(false)
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff launches a fake pi binary as target, names it with /name, and moves card state (#984)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'pi')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const { threadKey, entryId } = seedDbForSession(box, S, 'Probe card')
  const piOutFile = join(
    box.env.HOME as string,
    '.pi',
    'agent',
    'sessions',
    'proj',
    '2026-11-28T10-05-00Z_pi-out-1.jsonl',
  )
  herdrHandoff(box, dir, {
    nextAgent: 'pi',
    nextSession: piOutFile,
    agentRead: 'Session name set\n❯ ',
  })

  const b = await startBoard(box, { time: TIME_CFG })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, {
      to: 'pi',
      name: 'Pi cont',
      note: 'pick up in pi',
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    const newKey = String(res.body.key ?? '')
    expect(newKey.length).toBeGreaterThan(0)
    expect(res.body).toMatchObject({
      ok: true,
      key: newKey,
      oldKey: S,
      name: 'Pi cont',
      agent: 'pi',
      archived: true,
      threadsMoved: 1,
      timeMoved: 1,
    })

    expect(calls(box).some(c => c === 'pane run wP:p9 pi' || c.startsWith('pane run wP:p9 pi '))).toBe(true)
    const piPrompts = box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9')
    expect(piPrompts.some(c => c[3] === '/name Pi cont')).toBe(true)
    const briefPrompt = piPrompts.findLast(c => c[3] && !c[3].startsWith('/name'))?.[3] ?? ''
    expect(briefPrompt).toContain('Initial goal')
    expect(briefPrompt).toContain('ship the #634 handoff flow cleanly')
    expect(briefPrompt).toContain('Owner note: pick up in pi')
    expect(archiveOf(box, S)).toMatchObject({
      key: S,
      handoffTo: { key: newKey, name: 'Pi cont', agent: 'pi' },
    })

    const db = openDb({ path: join(stateFolder(box), 'board.db') })
    if (!db) throw new Error('expected board.db')
    try {
      expect(threadByKey(db, threadKey)?.assignee).toEqual({ kind: 'session', key: newKey, name: 'Pi cont' })
      expect(getEntry(db, entryId)?.by).toEqual({ key: newKey, name: 'Pi cont' })
    } finally {
      db.close()
    }
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff reads Codex rollout transcript context as source (#984)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = join(box.dir, 'codex-proj')
  mkdirSync(dir, { recursive: true })
  const codexSrc = 'c3d4e5f6-a7b8-4c9d-ae0f-1234567890cd'
  const rolloutDir = join(box.env.HOME as string, '.codex', 'sessions', '2026', '11', '28')
  mkdirSync(rolloutDir, { recursive: true })
  const rolloutLines = [
    { type: 'session_meta', timestamp: '2026-11-28T10:00:00Z', payload: { id: codexSrc, cwd: dir } },
    {
      type: 'response_item',
      timestamp: '2026-11-28T10:00:01Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Initial Codex goal: migrate handoff parser' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-28T10:00:02Z',
      payload: {
        type: 'function_call',
        call_id: 'call-1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'bun test test/core/handoff.test.ts' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-28T10:00:03Z',
      payload: { type: 'function_call_output', call_id: 'call-1', output: 'pass' },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-28T10:00:04Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Codex work finished; hand off to agy.' }],
      },
    },
  ]
  writeFileSync(
    join(rolloutDir, `rollout-2026-11-28T10-00-00-${codexSrc}.jsonl`),
    `${rolloutLines.map(l => JSON.stringify(l)).join('\n')}\n`,
  )
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${codexSrc}.json`),
    JSON.stringify({ key: codexSrc, name: 'Codex card', category: 'personal' }),
  )

  herdrHandoff(box, dir, { sourceAgent: 'codex', sourceSession: codexSrc, nextAgent: 'agy', sourceRead: '› ' })
  const b = await startBoard(box, {}, codexSrc)
  try {
    const res = await b.post(`/api/session/${codexSrc}/handoff`, { to: 'agy', name: 'From Codex' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(res.body).toMatchObject({ ok: true, oldKey: codexSrc, agent: 'agy', archived: true })

    const briefPrompt =
      box
        .calls()
        .findLast(
          c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9' && !c[3]?.startsWith('/rename'),
        )?.[3] ?? ''
    expect(briefPrompt).toContain('(codex,')
    expect(briefPrompt).toContain('Initial Codex goal: migrate handoff parser')
    expect(briefPrompt).toContain('Codex work finished; hand off to agy.')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff reads pi session transcript context as source (#984)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = join(box.dir, 'pi-proj')
  mkdirSync(dir, { recursive: true })
  const piSessionDir = join(box.env.HOME as string, '.pi', 'agent', 'sessions', 'proj')
  mkdirSync(piSessionDir, { recursive: true })
  const piSrcFile = join(piSessionDir, '2026-11-28T10-00-00Z_pi-src-1.jsonl')
  const piLines = [
    { type: 'session', version: 3, id: 'pi-src-1', timestamp: '2026-11-28T10:00:00Z', cwd: dir },
    {
      type: 'message',
      id: 'm1',
      parentId: null,
      timestamp: '2026-11-28T10:00:01Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Initial pi goal: verify pi handoff source' }] },
    },
    {
      type: 'message',
      id: 'm2',
      parentId: 'm1',
      timestamp: '2026-11-28T10:00:02Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Pi transcript ready for handoff.' }],
        stopReason: 'stop',
      },
    },
  ]
  writeFileSync(piSrcFile, `${piLines.map(l => JSON.stringify(l)).join('\n')}\n`)
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, `${piSrcFile.replace(/[^A-Za-z0-9_-]/g, '_')}.json`),
    JSON.stringify({ key: piSrcFile, name: 'Pi card', category: 'personal' }),
  )

  herdrHandoff(box, dir, { sourceAgent: 'pi', sourceSession: piSrcFile, nextAgent: 'agy' })
  const b = await startBoard(box, {}, piSrcFile)
  try {
    const res = await b.post(`/api/session/${encodeURIComponent(piSrcFile)}/handoff`, { to: 'agy', name: 'From Pi' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(res.body).toMatchObject({ ok: true, oldKey: piSrcFile, agent: 'agy', archived: false })
    expect(String(res.body.archiveError ?? '')).toContain('Claude')

    const briefPrompt =
      box
        .calls()
        .findLast(
          c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9' && !c[3]?.startsWith('/rename'),
        )?.[3] ?? ''
    expect(briefPrompt).toContain('(pi,')
    expect(briefPrompt).toContain('Initial pi goal: verify pi handoff source')
    expect(briefPrompt).toContain('Pi transcript ready for handoff.')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff keeps a pane-only source session open on the board', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`
  const dir = join(box.dir, 'pane-only-src')
  mkdirSync(dir, { recursive: true })
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(
    join(box.cards, 'pane-wP_p1.json'),
    JSON.stringify({ key: 'pane-wP:p1', name: 'Pane only src', category: 'personal' }),
  )
  const pane = {
    pane_id: 'wP:p1',
    tab_id: 'wP:t1',
    workspace_id: 'wP',
    agent: 'claude',
    agent_session: null,
    agent_status: 'idle',
    cwd: dir,
    terminal_title_stripped: 'Pane only src',
  }
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: 'agy',
    agent_session: { value: NEW_CODEX },
    agent_status: 'idle',
    cwd: dir,
  }
  const workspaces = [{ workspace_id: 'wP', label: 'Personal' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces } } },
    'pane list': { result: { panes: [pane] } },
    'pane get wP:p1': { result: { pane } },
    'pane get wP:p9': { seq: [{ result: { pane: { ...fresh, agent: null } } }, { result: { pane: fresh } }] },
    'agent get wP:p1': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: null } } },
    'agent get wP:p9': {
      result: { agent: { agent: 'agy', agent_status: 'idle', agent_session: { value: NEW_CODEX } } },
    },
    'agent read wP:p1': { text: CLAUDE_PROMPT },
    'agent read wP:p9': { text: CLAUDE_PROMPT },
    'agent read': { text: CLAUDE_PROMPT },
    'pane read wP:p9': { text: '❯ ' },
    'pane read': { text: '❯ ' },
    'agent start': { result: null },
    'tab create': { result: { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane send-keys': { result: null },
    'pane close': { result: null },
    'workspace list': { result: { workspaces } },
  })
  const b = await startBoard(box, {}, 'pane-wP:p1')
  try {
    const res = await b.post(`/api/session/${encodeURIComponent('pane-wP:p1')}/handoff`, {
      to: 'agy',
      name: 'From pane only',
    })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(res.body).toMatchObject({ ok: true, oldKey: 'pane-wP:p1', agent: 'agy', archived: false })
    expect(box.calls().some(c => c[1] === 'close')).toBe(false)
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff to agy into an untrusted folder answers agy folder-trust dialog and completes (#1287)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: 'agy',
    agent_session: { value: NEW_CODEX },
    agent_status: 'idle',
    cwd: dir,
  }
  herdrHandoff(box, dir, {
    nextAgent: 'agy',
    state: {
      'pane get wP:p9': {
        seq: [
          { result: { pane: { ...fresh, agent: null } } },
          { result: { pane: { ...fresh, agent_status: 'blocked' } } },
          { result: { pane: fresh } },
        ],
      },
      'pane read wP:p9': {
        seq: [{ text: agyTrustScreen(dir) }, { text: 'Conversation renamed to: Untrusted Agy\n' }],
      },
    },
  })

  const b = await startBoard(box)
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'agy', name: 'Untrusted Agy' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(res.body).toMatchObject({ ok: true, agent: 'agy', archived: true })
    expect(box.calls()).toContainEqual(['pane', 'send-keys', 'wP:p9', 'enter'])
    const briefPrompt =
      box
        .calls()
        .findLast(
          c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9' && !c[3]?.startsWith('/rename'),
        )?.[3] ?? ''
    expect(briefPrompt).toContain('ship the #634 handoff flow cleanly')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('handoff to Claude into an untrusted folder answers Claude folder-trust dialog and completes (#1287)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'claude')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: 'claude',
    agent_session: { value: NEW_CODEX },
    agent_status: 'blocked',
    cwd: dir,
  }
  herdrHandoff(box, dir, {
    nextAgent: 'claude',
    state: {
      'pane get wP:p9': {
        seq: [{ result: { pane: { ...fresh, agent: null } } }, { result: { pane: fresh } }],
      },
      'agent get wP:p9': {
        seq: [
          { result: { agent: { agent: 'claude', agent_status: 'blocked', agent_session: { value: NEW_CODEX } } } },
          { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: NEW_CODEX } } } },
        ],
      },
      'pane read wP:p9': {
        seq: [
          { text: trustScreen(dir, { selected: 'no' }) },
          { text: trustScreen(dir, { selected: 'no' }) },
          { text: trustScreen(dir, { selected: 'yes' }) },
          { text: 'Session renamed to: Untrusted Claude' },
        ],
      },
    },
  })

  const b = await startBoard(box)
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'claude', name: 'Untrusted Claude' })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    expect(res.body).toMatchObject({ ok: true, agent: 'claude', archived: true })
    expect(box.calls()).toContainEqual(['pane', 'send-keys', 'wP:p9', 'down'])
    expect(box.calls()).toContainEqual(['pane', 'send-keys', 'wP:p9', 'enter'])
    const briefPrompt =
      box
        .calls()
        .findLast(
          c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9' && !c[3]?.startsWith('/rename'),
        )?.[3] ?? ''
    expect(briefPrompt).toContain('ship the #634 handoff flow cleanly')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('timed-out handoff while waiting on a dialog cancels launch, closes tab, removes card, and never types brief (#1287)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'agy')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const blockedPane = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    terminal_id: 'term-9',
    workspace_id: 'wP',
    agent: 'agy',
    agent_session: { value: NEW_CODEX },
    agent_status: 'blocked',
    cwd: dir,
  }
  const baseBlockedState = {
    'pane get wP:p9': {
      seq: [{ result: { pane: { ...blockedPane, agent: null } } }, { result: { pane: blockedPane } }],
    },
    'agent get wP:p9': {
      result: { agent: { agent: 'agy', agent_status: 'blocked', agent_session: { value: NEW_CODEX } } },
    },
    'pane read wP:p9': { text: 'Allow MCP servers? [y/N]' },
    'tab close': { result: null },
  }
  herdrHandoff(box, dir, {
    nextAgent: 'agy',
    state: baseBlockedState,
  })

  const b = await startBoard(box, {}, S, { BOARD_HANDOFF_WAIT_MS: '600' })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'agy', name: 'Stuck Dialog' })
    expect(res.body).toMatchObject({ ok: false, why: 'handoff.err.timeout' })
    expect(box.calls()).toContainEqual(['tab', 'close', 'wP:t9'])
    expect((await b.payload()).launches).toEqual([])
    expect(archiveOf(box, S)).toBeNull()

    // Even if the pane later becomes idle, the cancelled launch must not rename, brief, or leave a card.
    herdrHandoff(box, dir, {
      nextAgent: 'agy',
      state: {
        ...baseBlockedState,
        'agent get wP:p9': {
          result: { agent: { agent: 'agy', agent_status: 'idle', agent_session: { value: NEW_CODEX } } },
        },
      },
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9')).toEqual([])
    expect(cardOf(box, NEW_CODEX)).toBeNull()
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

test('timed-out handoff during herdrLauncher agent start aborts launch, closes tab, and never types brief if agent starts later (#1287)', async () => {
  const box = await sandbox()
  const binDir = join(box.dir, 'bin')
  writeFakeAgentBin(binDir, 'codex')
  box.env.PATH = `${binDir}${delimiter}${box.env.PATH}`

  const dir = claudeProject(box, S)
  const gate = join(box.dir, 'agent-start-gate')
  const codexPane = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    terminal_id: 'term-9',
    workspace_id: 'wP',
    agent: 'codex',
    agent_session: { value: NEW_CODEX },
    agent_status: 'idle',
    cwd: dir,
  }
  herdrHandoff(box, dir, {
    nextAgent: 'codex',
    state: {
      'pane get wP:p9': { result: { pane: codexPane } },
      'agent start': { result: { type: 'ok' }, waitFor: gate },
      'tab close': { result: null },
    },
  })

  const b = await startBoard(box, {}, S, { BOARD_HANDOFF_WAIT_MS: '600' })
  try {
    const res = await b.post(`/api/session/${S}/handoff`, { to: 'codex', name: 'Late Codex' })
    expect(res.body).toMatchObject({ ok: false, why: 'handoff.err.timeout' })
    expect(box.calls()).toContainEqual(['tab', 'close', 'wP:t9'])
    expect((await b.payload()).launches).toEqual([])

    writeFileSync(gate, '')
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt' && c[2] === 'wP:p9')).toEqual([])
    expect(cardOf(box, NEW_CODEX)).toBeNull()
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
}, 30_000)

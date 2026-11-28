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
import { type Child, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'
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
  } = {},
): void {
  const srcAgent = opts.sourceAgent ?? 'claude'
  const srcSession = opts.sourceSession ?? S
  const srcStatus = opts.sourceStatus ?? 'idle'
  const nextAgent = opts.nextAgent ?? 'agy'
  const nextSession = opts.nextSession ?? NEW_CODEX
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
    'agent read': { text: CLAUDE_PROMPT },
    'pane read': { text: '❯ ' },
    'agent start': { result: null },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane close': { result: null },
  })
}

async function startBoard(box: Sandbox, cfg: Record<string, unknown> = {}, waitKey = S) {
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
    { BOARD_TEST_PACE: '0.02', BOARD_HANDOFF_WAIT_MS: '8000' },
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
    expect(calls(box)).toContain('agent start cli-codex --kind codex --pane wP:p9 --timeout 120000')
  } finally {
    b.proc.kill()
    await b.proc.exited
  }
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

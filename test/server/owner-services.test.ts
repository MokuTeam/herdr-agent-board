import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { sandbox } from '../support/sandbox.ts'
import { softAuthenticator } from '../support/soft-authenticator.ts'

const path = '/api/owner-services'
const header = 'x-board-owner-service'
const name = 'Atlas 100% · Сервис'
const config = {
  categories: [{ id: 'ops', title: 'Operations', color: 'blue', paths: [] }],
  spawnLimits: { perHour: 1 },
  calendar: { on: true },
  threads: true,
}
const post = (url: string, route: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
    body: JSON.stringify(body),
  })

interface Reply {
  id: string
  token: string
  service: { key: string; name: string }
}

test('a passkey issues an isolated MCP identity with attribution, spawn limits and immediate revocation', async () => {
  const box = await sandbox()
  const project = join(box.dir, 'Project 100% 日本語')
  mkdirSync(project)
  const pane = { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'idle' }
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: [
            {
              pane_id: 'wB:p4',
              agent: 'claude',
              agent_status: 'idle',
              agent_session: { value: 'f81d4fae-7dec-41d0-a765-00a0c91e6bf6' },
              cwd: project,
              terminal_title_stripped: 'Existing agent',
            },
          ],
          tabs: [],
          workspaces: [],
        },
      },
    },
    'workspace list': { result: { workspaces: [{ workspace_id: 'wA', focused: true }] } },
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: pane.pane_id, terminal_id: 'term-9' } } },
    'tab rename': { result: null },
    'pane run': { result: null },
    'pane get': { seq: [{ result: { pane: { pane_id: pane.pane_id, agent: null } } }, { result: { pane } }] },
    'agent list': { result: { agents: [{ pane_id: pane.pane_id }] } },
    'agent rename': { result: null },
    'agent prompt': { result: null },
    'pane read': { text: 'Session renamed to: Inventory' },
    'pane send-keys': { result: null },
  })
  const { url } = await serveBoard(box, { ...config, language: 'en' }, { BOARD_TEST_PACE: '0.02' })
  boardConfig(box, url, config)
  const storage = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const origin = `http://localhost:${new URL(url).port}`
  const key = await softAuthenticator(-7)
  const list = () => fetch(url + path).then(res => res.json())
  const rpc = (headers: Record<string, string>) => post(url, '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, headers)

  const answer = async (id: string, expected: object) => {
    const route = `/api/team/confirm/${id}`
    const res = await fetch(url + route)
    expect(res.status).toBe(200)
    const v = (await res.json()) as { action: unknown; step: string; options: { challenge: string } }
    expect(v.action).toMatchObject(expected)
    const at = { challenge: v.options.challenge, origin, rpId: 'localhost' }
    const credential = v.step === 'create' ? key.register(at) : key.assert(at)
    return post(url, route, { ...credential, type: 'public-key' }, { origin })
  }

  expect(await list()).toEqual({ services: [], hasPasskey: false })
  expect((await post(url, path, { op: 'add', name })).status).toBe(403)
  const register = await post(url, path, { op: 'passkey' })
  expect(register.status).toBe(428)
  expect((await answer(((await register.json()) as Reply).id, { kind: 'passkey-add' })).status).toBe(200)

  // The Team confirmation switch is off and Team itself is disabled. Adding a service still asks.
  const ask = await post(url, path, { op: 'add', name }, { 'x-board-unlock': 'ignored' })
  expect(ask.status).toBe(428)
  expect(await list()).toEqual({ services: [], hasPasskey: true })
  const id = ((await ask.json()) as Reply).id
  const finish = await answer(id, { kind: 'owner-service-add', name })
  expect(finish.status).toBe(200)
  const { service, token } = (await finish.json()) as Reply
  expect(token).toMatch(/^bos_[A-Za-z0-9_-]{43}$/)
  expect(await list()).toEqual({ services: [service], hasPasskey: true })
  expect(readFileSync(join(storage, 'owner-services.json'), 'utf8')).not.toContain(token)
  expect((await post(url, `/api/team/confirm/${id}`, {}, { origin })).status).toBe(404)

  const headers = { [header]: token }
  const teamThread = 'team/general'
  const teamThreadsFile = join(storage, 'team-threads.json')
  const threadRecord = { scope: 'team', id: 'general', title: 'Inbox', createdAt: 1 }
  const writeThreads = (threads: Record<string, object>) =>
    writeFileSync(teamThreadsFile, JSON.stringify({ v: 1, threads }))
  writeThreads({ [teamThread]: threadRecord })
  const line = 'fdba4f0e-d594-437d-b97f-1e18f5138165'
  const fileArgs = { op: 'file', thread: teamThread, line, attachment: line, offset: 0 }
  const denied = { error: true, text: 'not found' }
  const grant = { op: 'attachment-grant', key: service.key, thread: teamThread }
  expect(await tool(url, 'team', fileArgs, headers)).toEqual(denied)
  expect(await tool(url, 'team', fileArgs)).toEqual(denied)
  expect((await post(url, path, grant, headers)).status).toBe(403)
  const askGrant = await post(url, path, grant)
  expect(askGrant.status).toBe(428)
  expect(await list()).toEqual({ services: [service], hasPasskey: true })
  const granted = await answer(((await askGrant.json()) as Reply).id, {
    kind: 'owner-service-attachment-grant',
    name,
    thread: teamThread,
    title: 'Inbox',
  })
  expect(granted.status).toBe(200)
  expect(await list()).toEqual({ services: [{ ...service, attachmentThreads: [teamThread] }], hasPasskey: true })
  expect((await post(url, path, { ...grant, op: 'attachment-remove' })).status).toBe(200)
  expect(await list()).toEqual({ services: [{ ...service, attachmentThreads: [] }], hasPasskey: true })
  expect(await tool(url, 'team', fileArgs, headers)).toEqual(denied)
  const staleGrant = await post(url, path, grant)
  expect(staleGrant.status).toBe(428)
  writeThreads({ [teamThread]: { ...threadRecord, createdAt: 2 } })
  expect(
    (await answer(((await staleGrant.json()) as Reply).id, { kind: 'owner-service-attachment-grant' })).status,
  ).toBe(404)
  const grantAgain = await post(url, path, grant)
  expect(
    (await answer(((await grantAgain.json()) as Reply).id, { kind: 'owner-service-attachment-grant' })).status,
  ).toBe(200)

  expect((await rpc(headers)).status).toBe(200)
  expect((await rpc({ [header]: 'invalid' })).status).toBe(401)
  expect((await rpc({ 'x-board-session': service.key })).status).toBe(401)
  expect((await rpc({ ...headers, 'x-board-session': 'pane-wA:p9' })).status).toBe(400)
  expect((await rpc({ ...headers, 'x-board-pane': 'wA:p9' })).status).toBe(400)
  expect((await rpc({ ...headers, 'x-board-workspace': 'w12' })).status).toBe(400)
  expect((await rpc({ ...headers, origin: 'https://example.com' })).status).toBe(403)
  expect((await fetch(url + path, { headers })).status).toBe(403)
  expect((await post(url, path, { op: 'revoke', key: service.key }, headers)).status).toBe(403)
  for (const route of [
    '/api/settings',
    '/api/team/passkeys',
    '/api/backup',
    '/api/nodes',
    '/api/launch',
    '/api/ns-sessions',
  ])
    expect((await post(url, route, {}, headers)).status).toBe(403)
  for (const name of ['settings', 'secrets', 'backup', 'nodes', 'spend'])
    expect((await tool(url, name, {}, headers)).error).toBe(true)

  expect((await tool(url, 'card', { op: 'cat', lane: 'missing', text: 'New lane' }, headers)).error).toBe(true)
  expect((await tool(url, 'card', { op: 'wait', text: 'probe', probe: 'ignored' }, headers)).error).toBe(true)
  expect((await tool(url, 'card', { op: 'cat', lane: 'missing' }, headers)).error).toBe(true)
  expect((await tool(url, 'card', { op: 'cat', lane: 'ops' }, headers)).error).toBe(false)
  expect((await tool(url, 'card', { op: 'doing', text: 'Inventory 100%' }, headers)).error).toBe(false)
  const noPane = 'Owner services have no pane for scheduled prompts. Use list or unschedule.'
  expect(await tool(url, 'schedule', { op: 'remind', when: 'in 2h', text: 'Inventory' }, headers)).toEqual({
    error: true,
    text: noPane,
  })
  expect(await tool(url, 'schedule', { op: 'every', cron: '0 9 * * *', text: 'Inventory' }, headers)).toEqual({
    error: true,
    text: noPane,
  })
  expect((await tool(url, 'schedule', { op: 'list' }, headers)).text).toBe('nothing scheduled for this session')

  const schedule = join(storage, 'schedule')
  mkdirSync(schedule, { recursive: true })
  const idOfEntry = 'abcdef'
  writeFileSync(
    join(schedule, `${idOfEntry}.json`),
    JSON.stringify({ id: idOfEntry, key: service.key, next: Date.now() + 7200000, text: 'Existing reminder' }),
  )
  expect((await tool(url, 'schedule', { op: 'list' }, headers)).text).toContain('Existing reminder')
  expect(await tool(url, 'schedule', { op: 'unschedule', id: idOfEntry }, headers)).toEqual({
    error: false,
    text: expect.stringContaining('ok · removed abcdef'),
  })
  expect((await tool(url, 'schedule', { op: 'list' }, headers)).text).toBe('nothing scheduled for this session')
  expect((await tool(url, 'agents', { op: 'list' }, headers)).text).toContain('Existing agent')

  const calendar = await tool(url, 'cal', {}, headers)
  expect(calendar, calendar.text).toMatchObject({ error: false })
  const made = await tool(url, 'thread', { op: 'new', title: 'Owner service task' }, headers)
  expect(made, made.text).toMatchObject({ error: false })
  expect((await tool(url, 'threads', { op: 'list' }, headers)).text).toContain('Owner service task')
  expect(
    (
      await tool(
        url,
        'thread',
        {
          op: 'post',
          key: 'missing-1',
          files: [join(storage, 'owner-services.json')],
        },
        headers,
      )
    ).text,
  ).toContain('board uploads')
  expect((await tool(url, 'spawn', { name: 'Inventory', cwd: project, trust: true }, headers)).error).toBe(true)
  const spawned = await tool(url, 'spawn', { name: 'Inventory', cwd: project }, headers)
  expect(spawned, spawned.text).toMatchObject({ error: false })
  expect(spawned.text).toContain('pane=wA:p9')
  expect((await tool(url, 'spawn', { name: 'Another', cwd: project }, headers)).error).toBe(true)
  expect(box.calls().filter(c => c[0] === 'tab' && c[1] === 'create')).toHaveLength(1)
  const ledger = JSON.parse(readFileSync(join(storage, 'spawns.json'), 'utf8'))
  expect(ledger.entries).toEqual([expect.objectContaining({ by: { session: service.key } })])
  const cards = (await (await fetch(`${url}/api/board`)).json()) as { items: unknown[] }
  expect(cards.items).toContainEqual(expect.objectContaining({ key: service.key, by: `service ${name}` }))
  expect(cards.items.find(item => (item as { name?: string }).name === 'Existing agent')).not.toHaveProperty('by')
  const childKey = ledger.entries[0].child.session ?? `pane-${pane.pane_id}`
  const cardFile = join(box.cards, `${childKey.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
  expect(JSON.parse(readFileSync(cardFile, 'utf8'))).toMatchObject({ serviceStartBy: `service ${name}` })

  expect((await post(url, path, { op: 'revoke', key: service.key })).status).toBe(200)
  expect((await rpc(headers)).status).toBe(401)
  expect(await tool(url, 'team', fileArgs, headers)).toEqual(denied)
  expect((await rpc({ 'x-board-session': service.key })).status).toBe(401)
  expect(await list()).toEqual({ services: [], hasPasskey: true })
  const hasCard = async () => {
    const board = (await (await fetch(`${url}/api/board`)).json()) as { items: { key: string }[] }
    return board.items.some(item => item.key === service.key)
  }
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && (await hasCard())) await Bun.sleep(20)
  expect(await hasCard()).toBe(false)
  const log = readFileSync(join(storage, 'team-audit.jsonl'), 'utf8')
  expect(log).toContain('"op":"add"')
  expect(log).toContain('"op":"spawn"')
  expect(log).toContain('"op":"revoke"')
  expect(log).not.toContain(token)
}, 60_000)

test('local MCP returns Team bytes only for the authenticated service and exact granted thread', async () => {
  const box = await sandbox()
  const opts = { team: { hub: 'ws://127.0.0.1:1', name: 'Board fixture' }, language: 'en' }
  const { url } = await serveBoard(box, opts)
  boardConfig(box, url, opts)
  const storage = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const uploads = join(storage, 'uploads')
  mkdirSync(uploads, { recursive: true })
  const fixture = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01])
  const filePath = join(uploads, 'fixture.dat')
  writeFileSync(filePath, fixture)
  const digest = (b: Buffer | string) => createHash('sha256').update(b)
  const sha256 = digest(fixture).digest('hex')
  const peer = 'B'.repeat(43)
  const threadA = 'team/general'
  const threadB = 'team/3555dd23-c3fd-43cc-a2c6-11f600e88f26'
  const lineA = 'fdba4f0e-d594-437d-b97f-1e18f5138165'
  const lineB = 'fdba4f0e-d594-437d-b97f-1e18f5138166'
  const lineHeld = 'fdba4f0e-d594-437d-b97f-1e18f5138167'
  const now = Date.now()
  const record = (id: string) => ({
    scope: 'team',
    id,
    title: null,
    link: null,
    handler: null,
    muted: false,
    by: peer,
    createdAt: now,
    lastAt: now,
  })
  writeFileSync(
    join(storage, 'team-threads.json'),
    JSON.stringify({
      v: 1,
      threads: { [threadA]: record('general'), [threadB]: record(threadB.slice(5)) },
    }),
  )
  const incoming = (id: string, thread: string, held = false) => ({
    id,
    thread,
    held,
    from: peer,
    text: '',
    ts: new Date(now).toISOString(),
    receivedAt: now,
    ackedAt: now,
    file: { state: 'ready', size: fixture.length, path: filePath, plaintextSha256: sha256 },
  })
  writeFileSync(
    join(storage, 'team-inbox.json'),
    JSON.stringify({
      v: 1,
      peers: { [peer]: [incoming(lineA, threadA), incoming(lineB, threadB), incoming(lineHeld, threadA, true)] },
    }),
  )
  const token = `bos_${'a'.repeat(43)}`
  const service = {
    key: 'owner-service-00000000-0000-4000-8000-000000000001',
    name: 'Fixture',
    hash: digest(token).digest('base64url'),
    attachmentThreads: ['invalid/key', 1, threadA],
  }
  const otherToken = `bos_${'b'.repeat(43)}`
  const otherService = {
    key: 'owner-service-00000000-0000-4000-8000-000000000002',
    name: 'Other fixture',
    hash: digest(otherToken).digest('base64url'),
    attachmentThreads: 'invalid',
  }
  writeFileSync(join(storage, 'owner-services.json'), JSON.stringify([service, otherService]))
  expect(await fetch(url + path).then(r => r.json())).toEqual({
    services: [
      { key: service.key, name: service.name, attachmentThreads: [threadA] },
      { key: otherService.key, name: otherService.name },
    ],
    hasPasskey: false,
  })
  const grantWithoutPasskey = await post(url, path, {
    op: 'attachment-grant',
    key: service.key,
    thread: threadB,
  })
  expect(grantWithoutPasskey.status).toBe(403)
  expect(await grantWithoutPasskey.json()).toEqual({ ok: false, error: 'passkey' })
  const headers = { [header]: token }
  const request = { op: 'file', thread: threadA, line: lineA, attachment: lineA, offset: 0 }
  const call = (overrides = {}) => tool(url, 'team', { ...request, ...overrides }, headers)
  expect(await tool(url, 'team', request, { [header]: otherToken })).toEqual({ error: true, text: 'not found' })
  expect((await call({ offset: 1 })).error).toBe(false)
  const ok = await call()
  expect(ok.error).toBe(false)
  expect(JSON.parse(ok.text)).toEqual({
    size: fixture.length,
    sha256,
    mime: 'audio/mpeg',
    offset: 0,
    bytes_b64: fixture.toString('base64'),
  })
  for (const reference of [
    { thread: threadB, line: lineB, attachment: lineB },
    { line: lineB, attachment: lineB },
    { attachment: lineB },
    { line: lineHeld, attachment: lineHeld },
  ])
    expect(await call(reference)).toEqual({ error: true, text: 'not found' })
  expect((await call({ offset: 2 })).error).toBe(false)
  const audit = () =>
    readFileSync(join(storage, 'team-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line))
  const reads = audit().filter(entry => entry.op === 'attachment-read')
  expect(reads).toEqual(
    [1, 0, 2].map(offset => ({
      at: expect.any(Number),
      action: 'owner-service',
      peer: null,
      op: 'attachment-read',
      key: service.key,
      by: 'service Fixture',
      thread: threadA,
      line: lineA,
      size: fixture.length,
      offset,
    })),
  )
  const remove = { op: 'attachment-remove', key: service.key, thread: threadA }
  expect((await post(url, path, remove)).status).toBe(200)
  expect((await post(url, path, remove)).status).toBe(200)
  expect(audit().filter(entry => entry.op === 'attachment-remove')).toHaveLength(1)
  expect(await call()).toEqual({ error: true, text: 'not found' })
})

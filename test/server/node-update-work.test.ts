// A node's restart for an update cuts what runs inside its board's process (#1398): a message on its
// way into a session is waited for and typed exactly once, a MokuPilot call and a session move hold
// the update. A master and a node on sandbox boards (test/support/node-pair.ts); the node's plugin
// is a scratch folder at commit A, the master's at B. The node's proxy keeps the update request back
// until the test has started the work it is about.
import { describe, expect, onTestFinished, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { writeTree } from '../../src/adapters/plugin-update.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { readTar } from '../../src/core/tar.ts'
import { serveBoard } from '../support/board-server.ts'
import { type FakePane, nodePair, PAIR_ENV } from '../support/node-pair.ts'
import { gitDir, pluginRepo } from '../support/plugin-tar.ts'
import { type Sandbox, until } from '../support/sandbox.ts'
import { SCREEN } from '../support/sleeper-fixtures.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const SIDS = ['11111111-2222-3333-4444-555555555555', '22222222-3333-4444-5555-666666666666']
const KEY = (n: number): string => `@server-1:${SIDS[n]}`

/** A claude that runs until its stdin ends: a call's process. */
function fakeClaude(dir: string): string {
  const script = join(dir, 'fake-claude.mjs')
  writeFileSync(
    script,
    "#!/usr/bin/env bun\nprocess.stdin.on('data', () => {})\nprocess.stdin.on('end', () => process.exit(0))\n",
  )
  chmodSync(script, 0o755)
  return script
}

async function busyNode(o: { nodeEnv?: Record<string, string>; masterCfg?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'node-update-work-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const repo = pluginRepo(join(dir, 'repo'))
  const root = join(dir, 'node', 'agent-board')
  const read = readTar(repo.archive(repo.a))
  if ('error' in read) throw new Error(read.error)
  writeTree(root, [
    ...read.entries,
    { kind: 'file', path: '.archive-commit', mode: 0o644, data: new TextEncoder().encode(`${repo.a}\n`) },
  ])
  let release = (): void => {}
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  let cwd = ''
  let shown: FakePane[] = []
  const panes = (_id: string, box: Sandbox): FakePane[] => {
    cwd = join(box.dir, 'project')
    mkdirSync(cwd, { recursive: true })
    const projects = join(box.env.HOME ?? box.dir, '.claude', 'projects', projectFolderName(cwd))
    mkdirSync(projects, { recursive: true })
    shown = SIDS.map((sid, n) => {
      writeFileSync(
        join(projects, `${sid}.jsonl`),
        `${JSON.stringify({ type: 'user', cwd, sessionId: sid, message: { role: 'user', content: 'hello' } })}\n`,
      )
      return { pane_id: `p${n + 1}`, agent: 'claude', agent_session: { value: sid }, agent_status: 'idle', cwd }
    })
    return shown
  }
  const nodeEnv = {
    BOARD_TEST_PLUGIN_ROOT: root,
    BOARD_TEST_PLATFORM: 'linux',
    CLAUDE_BIN: fakeClaude(dir),
    ...o.nodeEnv,
  }
  const pair = await nodePair({
    env: nodeEnv,
    panes,
    masterPanes: () => [],
    masterCfg: { scheduleTickSec: 0.2, ...o.masterCfg },
    masterEnv: {
      BOARD_TEST_PLUGIN_ROOT: repo.dir,
      PATH: [dirname(process.execPath), gitDir()].join(delimiter),
      BOARD_NODE_UPDATE_RETRY_MS: '300',
      BOARD_NODE_HELD_MS: '1000',
    },
    intercept: async (method, path) => {
      if (method === 'POST' && path === '/api/node/update') await held
      return null
    },
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('no node')
  await until(async () => {
    const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
    return SIDS.every((_, n) => b.items.some(i => i.key === KEY(n)))
  }, 10_000)
  await until(() => node.proxy.requests.includes('POST /api/node/update'), 30_000)
  return {
    pair,
    node,
    repo,
    release,
    panes: () => shown,
    commit: () => readFileSync(join(root, '.archive-commit'), 'utf8').trim(),
    /** The node's board ended with 75 within `ms`, else null. */
    ended: (ms: number) => Promise.race([node.proc.exited.then(e => e.code), Bun.sleep(ms).then(() => null)]),
  }
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { 'x-board': '1', 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

describe('what a restart would cut on a node holds its update (#1398)', () => {
  test('nothing under way: the update goes at once', async () => {
    const h = await busyNode()
    h.release()
    expect(await h.ended(30_000)).toBe(75)
    expect(h.commit()).toBe(h.repo.b)
  }, 120_000)

  test('a message on its way is waited for; one sent meanwhile waits; each is typed exactly once', async () => {
    const h = await busyNode()
    const gate = join(h.node.box.dir, 'typed')
    const snapshot = { panes: h.panes(), tabs: [], workspaces: [] }
    h.node.box.state({
      'api snapshot': { result: { snapshot } },
      ...Object.fromEntries(
        SIDS.map((value, n) => [
          `agent get p${n + 1}`,
          {
            result: {
              agent: { pane_id: `p${n + 1}`, agent: 'claude', agent_session: { value }, agent_status: 'idle' },
            },
          },
        ]),
      ),
      'agent prompt': { result: {}, waitFor: gate },
      'agent read': { text: SCREEN },
    })
    const typed = (word: string): number =>
      h.node.box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt' && (c[3] ?? '').includes(word)).length
    const schedule = join(stateFolder(h.pair.master.box), 'schedule')
    // A reminder due now, as `board remind` for a node's session leaves it on the master.
    const later = (n: number, id: string, text: string): void => {
      mkdirSync(schedule, { recursive: true })
      const entry = { id, key: KEY(n), text, next: Date.now(), created: Date.now() }
      writeFileSync(join(schedule, `${id}.json`), JSON.stringify(entry))
    }
    later(0, 'aaaaa1', 'first-words')
    await until(() => typed('first-words') === 1, 15_000)
    h.release()
    // The board has closed once a message is answered restarting (a wrong session, so nothing is ever typed).
    await until(async () => {
      const r = await post(`${h.pair.master.url}/api/session/${encodeURIComponent(KEY(1))}/message`, {
        text: 'probe',
        session: 'another',
      })
      return ((await r.json()) as { code?: string }).code === 'restarting'
    }, 30_000)
    later(1, 'aaaaa2', 'second-words')
    // A Telegram message for a session there, sent while the node is closed: held, not lost.
    const telegram = await post(`${h.pair.master.url}/api/nodes/telegram`, {
      items: [
        {
          id: 1,
          key: h.panes()[0]?.cwd,
          text: 'telegram-words',
          meta: { message_id: '1' },
          queued_at: new Date().toISOString(),
        },
      ],
    })
    expect(await telegram.json()).toMatchObject({ matched: true, result: { ok: true } })
    expect(typed('telegram-words')).toBe(0)
    expect(await h.ended(2000)).toBeNull()
    expect(typed('second-words')).toBe(0)
    writeFileSync(gate, '')
    expect(await h.ended(30_000)).toBe(75)
    await serveBoard(
      h.node.box,
      { language: 'en', node: { id: h.node.id, port: h.node.doorPort, workRoot: h.node.box.dir } },
      { ...PAIR_ENV, BOARD_TEST_PLUGIN_ROOT: join(dirname(gate), 'none'), BOARD_TEST_PLATFORM: 'linux' },
    )
    await until(() => typed('second-words') === 1 && typed('telegram-words') === 1, 30_000)
    await Bun.sleep(2000)
    expect([typed('first-words'), typed('second-words'), typed('telegram-words')]).toEqual([1, 1, 1])
  }, 180_000)

  test('a session move to the node holds it until it is settled', async () => {
    const h = await busyNode()
    const blob = new TextEncoder().encode('a file of a moved session')
    const sha = new Bun.CryptoHasher('sha256').update(blob).digest('hex')
    const door = `http://127.0.0.1:${h.node.doorPort}`
    const auth = { authorization: `Bearer ${h.node.token}`, 'x-board': '1' }
    const put = await fetch(`${door}/api/node/move/in/blob/${sha}`, { method: 'PUT', headers: auth, body: blob })
    expect(await put.json()).toEqual({ ok: true })
    h.release()
    expect(await h.ended(5000)).toBeNull()
    expect(h.commit()).toBe(h.repo.a)
    // Held long: `board nodes` says what holds it and since when.
    await h.pair.waitDevice('server-1', d => d.update?.error === 'held-move', 10_000)
    const config = join(h.pair.master.box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
    mkdirSync(config, { recursive: true })
    writeFileSync(
      join(config, 'config.json'),
      JSON.stringify({ ...h.pair.masterConfig, port: Number(new URL(h.pair.master.url).port) }),
    )
    const listed = await h.pair.master.box.run('cli', { args: ['nodes'], env: { CLAUDE_CODE_SESSION_ID: '' } }).exited
    expect(listed.stdout).toMatch(/a session move has been under way on the node .* \(since \d\d:\d\d\)/)
  }, 120_000)

  test('a MokuPilot call holds it; the update goes once the call ends', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'node-update-call-'))
    onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
    const capture = join(tmp, 'call.json')
    const pilot = join(tmp, 'fake-mokupilot.mjs')
    writeFileSync(
      pilot,
      `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ url: process.env.MOKUPILOT_NODE_CALL_URL, token: process.env.MOKUPILOT_NODE_CALL_TOKEN }))
`,
    )
    const h = await busyNode({ masterCfg: { mokupilot: { mode: 'local', command: [process.execPath, pilot] } } })
    expect((await post(`${h.pair.master.url}/api/session/${encodeURIComponent(KEY(0))}/mokupilot`, {})).status).toBe(
      200,
    )
    await until(() => existsSync(capture), 10_000)
    const call = JSON.parse(readFileSync(capture, 'utf8')) as { url: string; token: string }
    const auth = { authorization: `Bearer ${call.token}`, 'content-type': 'application/json' }
    const started = await fetch(`${call.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ fork: true, model: 'sonnet', effort: 'medium', fullAccess: false }),
    })
    const run = (await started.json()) as { ok: boolean; id: string }
    expect(run.ok).toBe(true)
    h.release()
    expect(await h.ended(5000)).toBeNull()
    expect(h.commit()).toBe(h.repo.a)
    const closed = await fetch(`${call.url}/runs/${run.id}/close`, { method: 'POST', headers: auth, body: '{}' })
    expect(closed.status).toBe(200)
    expect(await h.ended(30_000)).toBe(75)
    expect(h.commit()).toBe(h.repo.b)
  }, 120_000)
})

import { afterEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { nodeRelayKeyPath, nodeRelayPidFile, relayKeyPath } from '../../src/adapters/node-store.ts'
import { isAlive } from '../../src/adapters/process.ts'
import { readPidRecord } from '../../src/adapters/ssh.ts'
import { unusedPort } from '../support/board-server.ts'
import { fakeSshBin } from '../support/fake-ssh-bin.ts'
import { root, type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

// `bun src/entrypoints/server.ts`: the web board alone, against the sandbox's fake herdr. Wake off:
// with it on (the default) the board would start wake's start and ask 127.0.0.1:12421.
function config(box: Sandbox, port: number, more: Record<string, unknown> = {}): void {
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ language: 'en', port, wakeUrl: null, refreshSec: 3600, wake: false, ...more }),
  )
}

function startServer(box: Sandbox, env: Record<string, string> = box.env) {
  return Bun.spawn([process.execPath, join(root, 'src', 'entrypoints', 'server.ts')], {
    cwd: root,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

/** Reads the stream until `text` shows up (or it ends); everything read so far. */
async function readUntil(stream: ReadableStream<Uint8Array>, text: string, timeout = 10_000): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const deadline = Date.now() + timeout
  let out = ''
  try {
    while (!out.includes(text) && Date.now() < deadline) {
      const { value, done } = await reader.read()
      if (done) break
      out += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  return out
}

test('the web board alone: says where it listens, answers, and refuses a second one on the same port', async () => {
  const box = await sandbox()
  const port = await unusedPort()
  config(box, port)
  const first = startServer(box)
  try {
    const url = `http://127.0.0.1:${port}/`
    assert.equal((await readUntil(first.stdout, '\n')).trim(), `agent board: ${url}`)
    const res = await fetch(`${url}api/board`)
    assert.equal(res.status, 200)
    assert.ok(Array.isArray(((await res.json()) as { items?: unknown }).items))

    const second = startServer(box)
    const [stdout, stderr] = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text()])
    assert.equal(await second.exited, 1)
    assert.equal(stdout, '')
    assert.equal(stderr.trim(), 'agent board: the port is taken, another board already serves it')
  } finally {
    first.kill()
    await first.exited
  }
}, 20_000)

const sshLog = (box: Sandbox): string => join(box.dir, 'ssh.jsonl')
/** The fake ssh processes that held a forward for the board so far. */
const forwards = (box: Sandbox): number[] =>
  existsSync(`${sshLog(box)}.pids`)
    ? readFileSync(`${sshLog(box)}.pids`, 'utf8')
        .trim()
        .split('\n')
        .map(Number)
    : []

/** The boards started with an ssh; what they leave is ended after each test, before the sandbox goes with its list of them. */
const withSsh: { box: Sandbox; board: ReturnType<typeof startServer> }[] = []
afterEach(() => {
  for (const { box, board } of withSsh.splice(0)) {
    board.kill('SIGKILL')
    for (const pid of forwards(box)) if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  }
})

/**
 * The web board with `bin` as its ssh, without the sandbox's no-orphans flag: that one would end the
 * ssh by itself, and a real board has none.
 */
function startWithSsh(box: Sandbox, bin: string, more: Record<string, string> = {}) {
  const state = join(box.dir, 'ssh-state.json')
  writeFileSync(state, JSON.stringify({ ssh: { mode: 'forward' } }))
  const { BUN_FEATURE_FLAG_NO_ORPHANS: _, ...env } = box.env
  const board = startServer(box, {
    ...env,
    BOARD_SSH_BIN_PATH: bin,
    BOARD_SSH_KEYGEN_BIN_PATH: bin,
    FAKE_SSH_STATE: state,
    FAKE_SSH_LOG: sshLog(box),
    ...more,
  })
  withSsh.push({ box, board })
  return board
}

const answers = (port: number): Promise<boolean> =>
  new Promise(resolve => {
    const socket = connect(port, '127.0.0.1', () => resolve(true)).on('error', () => resolve(false))
    socket.on('connect', () => socket.destroy())
  })

// Windows has no SIGTERM: a board ended there runs no code of its own.
test.skipIf(process.platform === 'win32')(
  'ended by SIGTERM, the board ends the ssh of its relay link with it (#1429)',
  async () => {
    const box = await sandbox()
    const relay = { host: 'ssh.example.com', sshPort: 22, user: 'agent-board-relay-n', socket: 'nat-1' }
    const node = { id: 'nat-1', port: await unusedPort(), workRoot: box.dir, tls: true, relay }
    config(box, await unusedPort(), { node })
    const dir = join(stateFolder(box), 'node')
    mkdirSync(dir, { recursive: true })
    writeFileSync(nodeRelayKeyPath(dir), 'fake-node-relay-key\n', { mode: 0o600 })
    const board = startWithSsh(box, await fakeSshBin())
    // Not before the link is up: the fake still speaking when its stderr closes would end of that alone.
    const up = 'relay dial: connected'
    assert.ok((await readUntil(board.stderr, up)).includes(up))
    const ssh = readPidRecord(nodeRelayPidFile(dir))?.pid ?? 0
    assert.ok(ssh > 0 && isAlive(ssh))
    board.kill('SIGTERM')
    await board.exited
    await until(() => !isAlive(ssh))
  },
  30_000,
)

test.skipIf(process.platform === 'win32')(
  'ended by SIGTERM while it waits for an added computer, the board ends the ssh it asks for it with (#1429)',
  async () => {
    const box = await sandbox()
    const port = await unusedPort()
    const relay = { host: 'ssh.example.com', sshPort: 22, user: 'agent-board-relay-m' }
    config(box, port, { nodes: { id: 'laptop', relay, devices: {} } })
    const nodes = join(stateFolder(box), 'nodes')
    const tunnel = join(stateFolder(box), 'tunnel')
    for (const dir of [join(nodes, 'relay'), tunnel]) mkdirSync(dir, { recursive: true })
    for (const kind of ['master', 'enrol'] as const)
      writeFileSync(relayKeyPath(kind, nodes), 'fake-relay-key\n', { mode: 0o600 })
    writeFileSync(join(tunnel, 'known_hosts'), '')
    // The fake ssh, which knows neither the relay's `add <name> <key>` nor `ssh-keygen -F <host>`.
    const bin = join(box.dir, 'ssh')
    const script = `#!/bin/sh
for last; do :; done
case "$2 $last" in
  "none add "*) set -- $last; echo "@@added $2" ;;
  "ssh.example.com "*) echo "$2 ssh-ed25519 AAAAFAKEHOST" ;;
  *) exec '${await fakeSshBin()}' "$@" ;;
esac
`
    writeFileSync(bin, script, { mode: 0o755 })
    const board = startWithSsh(box, bin, { BOARD_NODE_JOIN_POLL_MS: '50' })
    assert.ok((await readUntil(board.stdout, '\n')).includes(`:${port}/`))
    const res = await fetch(`http://127.0.0.1:${port}/api/nodes/computer/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ op: 'start' }),
    })
    assert.deepEqual(await res.json(), { ok: true })
    await until(() => forwards(box).length > 0, 10_000)
    // Its forward is up, so it has said all it says (as above).
    const local = Number(/"127\.0\.0\.1:(\d+):/.exec(readFileSync(sshLog(box), 'utf8'))?.[1])
    await until(() => answers(local))
    const [ssh = 0] = forwards(box)
    assert.ok(isAlive(ssh))
    board.kill('SIGTERM')
    await board.exited
    await until(() => !isAlive(ssh))
  },
  30_000,
)

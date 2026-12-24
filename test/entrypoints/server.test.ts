import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nodeRelayKeyPath, nodeRelayPidFile } from '../../src/adapters/node-store.ts'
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
    const state = join(box.dir, 'ssh-state.json')
    writeFileSync(state, JSON.stringify({ ssh: { mode: 'forward' } }))
    const bin = await fakeSshBin()
    // Without the sandbox's no-orphans flag, which would end the ssh by itself: a real board has none.
    const { BUN_FEATURE_FLAG_NO_ORPHANS: _, ...env } = box.env
    const board = startServer(box, {
      ...env,
      BOARD_SSH_BIN_PATH: bin,
      BOARD_SSH_KEYGEN_BIN_PATH: bin,
      FAKE_SSH_STATE: state,
    })
    let ssh = 0
    onTestFinished(() => {
      board.kill('SIGKILL')
      if (ssh && isAlive(ssh)) process.kill(ssh, 'SIGKILL')
    })
    // Not before the link is up: the fake still speaking when its stderr closes would end of that alone.
    const up = 'relay dial: connected'
    assert.ok((await readUntil(board.stderr, up)).includes(up))
    ssh = readPidRecord(nodeRelayPidFile(dir))?.pid ?? 0
    assert.ok(ssh > 0 && isAlive(ssh))
    board.kill('SIGTERM')
    await board.exited
    await until(() => !isAlive(ssh))
  },
  30_000,
)

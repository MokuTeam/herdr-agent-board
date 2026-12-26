// A pi session that does not run Claude cannot ask for a confirmation (#1647): the board does not see
// what the owner types there. Its plain questions and simple marks go as before.
import { setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const NO = 'a pi session that does not run Claude cannot ask for a confirmation'

function cli(box: Sandbox, args: string[], self: string): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    const env = { ...box.env, CLAUDE_CODE_SESSION_ID: self }
    const proc = spawn(process.execPath, [join(root, 'src/entrypoints/cli.ts'), ...args], { cwd: root, env })
    let out = ''
    const take = (c: Buffer) => {
      out += c
    }
    proc.stdout.on('data', take)
    proc.stderr.on('data', take)
    proc.on('close', code => resolve({ code, out: out.trim() }))
  })
}

test('board ask and board thread ask refuse --service-confirm to a pi session on another provider', async () => {
  const box = await sandbox()
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', port: 9, decisions: true, threads: true }))
  const session = (provider: string): string => {
    const path = join(box.dir, `2026-12-26_${provider}.jsonl`)
    const change = { type: 'model_change', id: 'a', parentId: null, provider, modelId: 'm' }
    writeFileSync(path, `${JSON.stringify({ type: 'session', id: 's', cwd: box.dir })}\n${JSON.stringify(change)}\n`)
    return path
  }
  box.state({
    'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } },
    'workspace list': { result: { workspaces: [] } },
  })
  const other = session('openai')
  const made = await cli(box, ['thread', 'new', 'Release'], other)
  const key = /ok · (\S+)/.exec(made.out)?.[1] as string
  const marked = ['--option', 'yes', '--option', 'no', '--service-confirm']
  for (const args of [
    ['ask', 'Delete it?', ...marked],
    ['thread', 'ask', key, 'Delete it?', ...marked],
  ]) {
    const r = await cli(box, args, other)
    assert.equal(r.code, 1, r.out)
    assert.ok(r.out.includes(NO), r.out)
  }
  const plain = await cli(box, ['ask', 'Which branch?', '--service-ok'], other)
  assert.equal(plain.code, 0, plain.out)
  const bridge = session('claude-bridge')
  const ok = await cli(box, ['ask', 'Delete it?', ...marked], bridge)
  assert.equal(ok.code, 0, ok.out)
})

// `board resume … --model <name>` (#1117) run as herdr runs it in a pane: Claude and Antigravity
// (`agy`) started with that model, and a model that is not a plain word refused before either runs.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fakeClaudeOn } from '../support/fake-claude.ts'
import { inTerminal, root, type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const AGY = '509dfc37-b58e-4851-9988-a8c7befe9f0d'

/** `agy` in `bin` that writes the arguments it got to FAKE_AGY_LOG and exits 7. */
function fakeAgyOn(bin: string): void {
  mkdirSync(bin, { recursive: true })
  const script = join(bin, 'fake-agy.ts')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
writeFileSync(String(process.env.FAKE_AGY_LOG), JSON.stringify({ args: process.argv.slice(2) }))
process.exit(7)
`,
  )
  if (process.platform === 'win32')
    writeFileSync(join(bin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  else {
    writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(join(bin, 'agy'), 0o755)
  }
}

/** A sandbox with the fake Claude and agy on PATH, a Default profile, and the agy conversation's transcript. */
function setUp(box: Sandbox): { env: Record<string, string>; claudeLog: string; agyLog: string } {
  const home = box.env.USERPROFILE as string
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ language: 'en', port: 9 }))
  const agyRoot = join(box.dir, 'agy-root')
  const logs = join(agyRoot, 'brain', AGY, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  writeFileSync(join(logs, 'transcript.jsonl'), '{"type":"USER_INPUT","content":"hi"}\n')
  const bin = join(box.dir, 'bin')
  fakeClaudeOn(bin)
  fakeAgyOn(bin)
  const claudeLog = join(box.dir, 'claude.json')
  const agyLog = join(box.dir, 'agy.json')
  return {
    env: {
      PATH: `${bin}${delimiter}${box.env.PATH}`,
      ANTIGRAVITY_APP_DATA_DIR: agyRoot,
      FAKE_CLAUDE_LOG: claudeLog,
      FAKE_CLAUDE_EXIT: '7',
      FAKE_AGY_LOG: agyLog,
    },
    claudeLog,
    agyLog,
  }
}

async function boardResume(
  box: Sandbox,
  env: Record<string, string>,
  args: string[],
): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([process.execPath, ...inTerminal, join(root, 'src/entrypoints/cli.ts'), 'resume', ...args], {
    cwd: box.dir,
    env: { ...box.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, out: `${stdout}${stderr}`.trim() }
}

const argsIn = (log: string): string[] | null => (existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')).args : null)

test('board resume <id> --model and board resume --agy <id> --model: each started on that model', async () => {
  const box = await sandbox()
  const s = setUp(box)
  expect(await boardResume(box, s.env, [SID, '--model', 'claude-opus-4-1'])).toMatchObject({ code: 7 })
  expect(argsIn(s.claudeLog)).toEqual(['--model', 'claude-opus-4-1', '--resume', SID])
  expect(await boardResume(box, s.env, ['--agy', AGY, '--model', 'gemini-3.1-pro'])).toMatchObject({ code: 7 })
  expect(argsIn(s.agyLog)).toEqual(['--model', 'gemini-3.1-pro', '--conversation', AGY])
  expect(box.calls()).toEqual([])
})

test('a model that is not a plain word: refused with the usage, nothing started', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const claude = await boardResume(box, s.env, [SID, '--model', 'opus;id'])
  expect(claude.code).toBe(1)
  expect(claude.out).toMatch(/^board: --model needs a model name/)
  const agy = await boardResume(box, s.env, ['--agy', AGY, '--model', '$(id)'])
  expect(agy.code).toBe(1)
  expect(agy.out).toMatch(/^board: --model needs a model name/)
  expect(argsIn(s.claudeLog)).toBeNull()
  expect(argsIn(s.agyLog)).toBeNull()
})

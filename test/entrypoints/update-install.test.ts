// The install as an update runs it (#711): `install.ts --update` refreshes the agents the board is
// installed for and adds none, and adapters/self-update.ts runInstaller runs `--codex` again for each
// Codex home with the board's hooks. The threads skill on a node goes by its master's flags. Only
// ever in a sandbox's home; the agents' programs are empty files or a stand-in that prints a version.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { StepResult } from '../../src/services/self-update.ts'
import { unusedPort } from '../support/board-server.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SKILLS = ['herdr-agents', 'agent-board-team', 'agent-board-threads'] as const
const OLD = '---\nname: x\n---\n<!-- agent-board: installed by the install action -->\nan older copy\n'

function put(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}
const read = (...path: string[]): string => readFileSync(join(...path), 'utf8')
const skillIn = (dir: string, name: string): string => join(dir, 'skills', name, 'SKILL.md')
const shipped = (name: string): string => read(root, 'skills', name, 'SKILL.md')

function boardConfig(box: Sandbox, more: Record<string, unknown> = {}): void {
  put(
    join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json'),
    JSON.stringify({ language: 'en', wakeUrl: '', wake: false, ...more }),
  )
}
/** What a master last sent this node (adapters/master-flags-store.ts). */
const masterFlags = (box: Sandbox, on: string[]): string =>
  put(
    join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/node/master-flags.json'),
    JSON.stringify({ master: 'laptop', on, at: 1 }),
  )

/** An `agy` a Windows install finds on PATH; never run. */
function agyOnPath(box: Sandbox): Record<string, string> {
  const bin = join(box.dir, 'agy-bin')
  put(join(bin, 'agy.cmd'), '@echo off\r\n')
  return {
    BOARD_TEST_PLATFORM: 'win32',
    PATH: '',
    Path: `${dirname(process.execPath)};"${bin}"`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
  }
}

async function install(box: Sandbox, args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/install.ts'), ...args], {
    cwd: root,
    env: { ...box.env, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: `${out}${err}` }
}

/** runInstaller in a process of its own: in this one homedir() stays the real one, whatever HOME says. */
async function runInstaller(box: Sandbox, extra: Record<string, string>): Promise<StepResult> {
  const from = JSON.stringify(pathToFileURL(join(root, 'src/adapters/self-update.ts')).href)
  const code = `console.log(JSON.stringify(await (await import(${from})).runInstaller(${JSON.stringify(root)})))`
  const proc = Bun.spawn([process.execPath, '-e', code], {
    cwd: root,
    env: { ...box.env, ...extra },
    stdout: 'pipe',
    stderr: 'inherit',
  })
  return JSON.parse(await new Response(proc.stdout).text())
}

test('an update adds no agy hooks, skills or MCP where agy is only on the computer; a plain install still does', async () => {
  const box = await sandbox()
  boardConfig(box)
  const home = box.env.USERPROFILE as string
  const env = agyOnPath(box)
  // The board installed for Claude, before agy came.
  expect((await install(box, [])).code).toBe(0)
  const update = await install(box, ['--update'], env)
  expect(update.code, update.out).toBe(0)
  expect(update.out).toContain('Antigravity CLI hooks: not changed: not installed here')
  expect(update.out).not.toContain('ignored')
  expect(existsSync(join(home, '.gemini'))).toBe(false)
  expect(existsSync(join(home, '.pi'))).toBe(false)
  expect((await install(box, [], env)).code).toBe(0)
  expect(existsSync(join(home, '.gemini/config/hooks.json'))).toBe(true)
}, 60_000)

test('an update refreshes agy where the board is installed for it, found on PATH or not, and leaves Claude alone when it is not', async () => {
  const box = await sandbox()
  boardConfig(box)
  const home = box.env.USERPROFILE as string
  const agy = join(home, '.gemini', 'config')
  expect((await install(box, ['--agy'])).code).toBe(0)
  const hooks = read(agy, 'hooks.json')
  for (const name of SKILLS.slice(0, 2)) writeFileSync(skillIn(agy, name), OLD)
  // The board's daemon does not find agy (no such program in the sandbox).
  const update = await install(box, ['--update'])
  expect(update.code, update.out).toBe(0)
  for (const name of SKILLS.slice(0, 2)) expect(read(skillIn(agy, name))).toBe(shipped(name))
  expect(read(agy, 'hooks.json')).toBe(hooks)
  expect(update.out).toContain('Claude hooks: not changed: not installed here')
  expect(existsSync(join(home, '.claude'))).toBe(false)
  expect(existsSync(join(home, '.claude.json'))).toBe(false)
}, 60_000)

test("an update keeps pi's MCP entry where it is and puts none beside a pi that has none", async () => {
  const box = await sandbox()
  boardConfig(box)
  const pi = join(box.env.USERPROFILE as string, '.pi', 'agent')
  mkdirSync(pi, { recursive: true })
  expect((await install(box, ['--update'])).code).toBe(0)
  expect(existsSync(join(pi, 'mcp.json'))).toBe(false)
  put(join(pi, 'mcp.json'), JSON.stringify({ mcpServers: { 'agent-board': { command: 'old', args: [] } } }))
  expect((await install(box, ['--update'])).code).toBe(0)
  expect(JSON.parse(read(pi, 'mcp.json')).mcpServers['agent-board'].command).toBe(process.execPath)
}, 60_000)

test('a node whose master has threads on gets their skill for Claude and agy; without the flag, or on a board that is no node, none', async () => {
  const node = { id: 'server-1', port: 12430, workRoot: '/srv/work' }
  for (const [cfg, on, want] of [
    [{ node }, ['threads', 'watches'], true],
    [{ node }, ['watches'], false],
    [{}, ['threads'], false],
  ] as const) {
    const box = await sandbox()
    boardConfig(box, cfg)
    masterFlags(box, [...on])
    const home = box.env.USERPROFILE as string
    const agy = await install(box, ['--agy'])
    expect(agy.code, agy.out).toBe(0)
    const plain = await install(box, [])
    expect(plain.code, plain.out).toBe(0)
    for (const dir of [join(home, '.gemini', 'config'), join(home, '.claude')]) {
      expect(existsSync(skillIn(dir, 'agent-board-threads'))).toBe(want)
      expect(existsSync(skillIn(dir, 'agent-board-team'))).toBe(true)
    }
  }
}, 60_000)

test('runInstaller refreshes every Codex home with the board in it, keeps a master its rules, and touches no other', async () => {
  const box = await sandbox()
  boardConfig(box)
  const plain = join(box.dir, 'codex plain')
  const own = join(box.dir, 'Codex дом 100%')
  // A stand-in for `codex --version`, all the installer runs of it.
  const win = process.platform === 'win32'
  writeFileSync(
    join(box.dir, win ? 'codex.cmd' : 'codex'),
    win ? '@echo codex-cli 0.178.0\r\n' : '#!/bin/sh\necho codex-cli 0.178.0\n',
    { mode: 0o755 },
  )
  const env = { PATH: `${box.dir}${delimiter}${box.env.PATH}`, CODEX_HOME: plain }
  expect((await install(box, ['--codex', '--codex-home', own, '--codex-master'], env)).code).toBe(0)
  const rules = read(own, 'rules/agent-board.rules')
  expect(rules).toContain('"herdr"')
  const hooks = read(own, 'hooks.json')
  // As an older board left it: an old skill, and a hook from a copy of the board elsewhere.
  writeFileSync(skillIn(own, 'agent-board-threads'), OLD)
  const older = hooks.replaceAll(join(root, 'src').replaceAll('\\', '/'), '/old/agent-board/src')
  writeFileSync(join(own, 'hooks.json'), older)

  const first = await runInstaller(box, env)
  expect(first.ok, first.detail).toBe(true)
  expect(read(skillIn(own, 'agent-board-threads'))).toBe(shipped('agent-board-threads'))
  expect(read(own, 'hooks.json')).not.toContain('/old/agent-board')
  expect(read(own, 'rules/agent-board.rules')).toBe(rules)
  // CODEX_HOME has nothing of the board: nothing is put there, nor into agy's or Claude's folders.
  expect(existsSync(plain)).toBe(false)
  for (const dir of ['.gemini', '.claude']) expect(existsSync(join(box.env.HOME as string, dir))).toBe(false)

  // Installed there too, it is refreshed there; one that cannot be is said, and the rest stands.
  expect((await install(box, ['--codex'], env)).code).toBe(0)
  const unnamed = read(plain, 'hooks.json')
  writeFileSync(join(own, 'hooks.json'), `${hooks}broken`)
  const second = await runInstaller(box, env)
  expect(second.ok, second.detail).toBe(true)
  expect(second.detail).toContain(`Codex hooks in ${own}: not changed: `)
  expect(read(plain, 'hooks.json')).toBe(unnamed)
  expect(second.detail).toContain(`in ${join(plain, 'hooks.json')}`)
}, 90_000)

test('a dedicated Codex home that is ~/.codex in another spelling: the update says so and changes no hook there (#1538)', async () => {
  const box = await sandbox()
  const own = join(box.dir, 'codex own')
  const global = join(box.env.HOME as string, '.codex')
  boardConfig(box)
  expect((await install(box, ['--codex', '--codex-home', own])).code).toBe(0)
  // As a version before left it: the hooks of a dedicated home, with their names, in ~/.codex itself.
  renameSync(own, global)
  const hooks = read(global, 'hooks.json').replaceAll(join(root, 'src').replaceAll('\\', '/'), '/old/agent-board/src')
  writeFileSync(join(global, 'hooks.json'), hooks)
  boardConfig(box, { codexHome: `${global}/` })
  const update = await runInstaller(box, {})
  expect(update.ok, update.detail).toBe(true)
  expect(update.detail).toContain(`Codex hooks in ${global}/: not changed: `)
  expect(update.detail).toContain('the dedicated Codex home is the global one')
  expect(read(global, 'hooks.json')).toBe(hooks)
}, 60_000)

test('board doctor has a line per installed agent: which board skills it has, and the install that puts them right', async () => {
  const box = await sandbox()
  boardConfig(box, { port: await unusedPort(), node: { id: 'server-1', port: 12430, workRoot: '/srv/work' } })
  expect((await install(box, ['--agy'])).code).toBe(0)
  // The master turned threads on since.
  masterFlags(box, ['threads'])
  const doctor = await box.run('cli', { args: ['doctor'], env: {} }).exited
  expect(doctor.stdout).toContain('Board skills for Antigravity CLI')
  expect(doctor.stdout).toContain('current: herdr-agents, agent-board-team; missing: agent-board-threads')
  expect(doctor.stdout).toContain('bun src/entrypoints/install.ts --agy')
  expect(doctor.stdout).not.toContain('Board skills for Claude Code')
}, 60_000)

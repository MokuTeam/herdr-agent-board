import { afterEach, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { normalizeConfig } from '../../src/core/categories.ts'
import { CODEX_NAMING } from '../../src/core/codex.ts'
import { codexCommand } from '../../src/core/launch/agents.ts'
import { parseArgs, type SpawnOptions } from '../../src/core/launch/spawn-args.ts'
import { openInProfile } from '../../src/services/launch/launcher.ts'
import { askBoard } from '../../src/services/launch/spawn-board.ts'
import { codexHome, hooksQuestion, LOCKED_CONFIG, trustIn } from '../support/codex-hooks.ts'
import { gitDir, pluginRepo } from '../support/plugin-tar.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

// spawn-agent --agent codex (#426, stage B): its command line, its start against the fake herdr,
// and what the other agents' starts must not pick up from it.
const SPAWN = join(root, 'src', 'entrypoints', 'spawn-agent.ts')
const SID = '01a1e9be-5ce4-7991-a753-2d63c38efc55'
// Every start: no question whether to update (#1342).
const NO_UPDATE = '-c check_for_update_on_startup=false'
const CODEX = (extra: Record<string, unknown> = {}) => ({
  result: { pane: { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'codex', agent_status: 'done', ...extra } },
})
const WITH_SESSION = CODEX({ agent_session: { agent: 'codex', kind: 'id', value: SID } })
// Codex's screen with its input field up; the name ends the status line once /rename took.
const CODEX_READY =
  '› Ask Codex to do anything\n  GPT-6.1-Sol low · /work/Acme · Acme invoices · Helper\n  ← for agents'
const STATE = {
  'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
  'tab rename': { result: null },
  'pane run': { result: null },
  'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, CODEX(), CODEX(), WITH_SESSION] },
  'agent list': { result: { agents: [{ name: 'acme-invoices', pane_id: 'wB:p1' }, { pane_id: 'wA:p9' }] } },
  'agent rename': { result: null },
  'agent prompt': { result: null },
  // What Codex's screen shows once /rename took: the name ends the status line.
  'pane read': { text: CODEX_READY },
  'pane send-keys': { result: null },
}

async function runSpawn(box: Sandbox, args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, SPAWN, ...args], {
    cwd: root,
    env: { ...box.env, BOARD_TEST_PACE: '0.02', ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

function boardConfig(box: Sandbox, cfg: unknown) {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
}

/** Codex's model list, as ~/.codex/models_cache.json has it. */
function modelCache(box: Sandbox) {
  const dir = join(box.env.HOME as string, '.codex')
  mkdirSync(dir, { recursive: true })
  const levels = ['low', 'medium', 'high'].map(effort => ({ effort }))
  writeFileSync(
    join(dir, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', visibility: 'list', supported_reasoning_levels: levels }] }),
  )
}

async function codexBox(cfg: unknown = {}, state: unknown = STATE) {
  const box = await sandbox()
  box.state(state)
  boardConfig(box, cfg)
  modelCache(box)
  const dir = join(box.dir, 'Acme project')
  mkdirSync(dir)
  return { box, dir }
}

const callList = (box: Sandbox) => {
  const calls = box.calls().map(a => (a.slice(0, 2).join(' ') === 'pane get' ? 'pane get' : a.join(' ')))
  return calls.filter((c, i) => c !== 'pane get' || calls[i - 1] !== 'pane get')
}
const cardOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

const BASE = ['--name', 'Acme invoices', '--cwd', '/work/Acme']

test('--agent codex: its options are parsed, and nothing that is only Claude’s is taken with it', () => {
  expect(
    parseArgs([
      ...BASE,
      '--agent',
      'Codex',
      '--model',
      'gpt-6.1-sol',
      '--effort',
      'high',
      '--approval',
      'on-request',
      '--sandbox',
      'workspace-write',
    ]),
  ).toMatchObject({
    agent: 'codex',
    model: 'gpt-6.1-sol',
    effort: 'high',
    approval: 'on-request',
    sandbox: 'workspace-write',
  })
  const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e'
  for (const [flags, shown] of [
    [['--resume', SESSION], '--resume'],
    [['--fork', SESSION], '--fork'],
    [['--session-id', SESSION], '--session-id'],
    [['--profile', 'work'], '--profile'],
    [['--config-dir', '/x'], '--config-dir'],
    [['--keep-env'], '--keep-env'],
    [['--resume', SESSION, '--trust'], '--resume'],
  ] as const)
    expect(() => parseArgs([...BASE, '--agent', 'codex', ...flags])).toThrow(
      `--agent codex starts a new Codex session: give it no ${shown}`,
    )
  expect(() => parseArgs([...BASE, '--agent', 'codex', '--approval', 'untrusted'])).toThrow(/--approval must be/)
  expect(() => parseArgs([...BASE, '--agent', 'codex', '--sandbox', 'none'])).toThrow(/--sandbox must be/)
  expect(() => parseArgs([...BASE, '--agent', 'codex', '--effort', 'very high'])).toThrow(/--effort must be/)
  expect(() => parseArgs([...BASE, '--agent', 'gemini'])).toThrow('--agent must be claude, pi, agy or codex')
})

test('Codex’s options are for Codex: any other agent, and none, refuses them; their own flags are as they were', () => {
  for (const agent of [[], ['--agent', 'claude'], ['--agent', 'pi']])
    for (const flag of ['--effort', '--approval', '--sandbox'])
      expect(() => parseArgs([...BASE, ...agent, flag, 'low'])).toThrow(`${flag} is for --agent codex`)
  const SESSION = '0f8fad5b-d9cb-469f-a165-70867728950e'
  // As on the commit before: pi refuses --resume, Claude takes the rest with no agent named.
  expect(() => parseArgs([...BASE, '--agent', 'pi', '--resume', SESSION])).toThrow(/--agent pi starts a new session/)
  const claude = parseArgs([...BASE, '--resume', SESSION, '--profile', 'work', '--trust'])
  expect(claude).toMatchObject({ resume: SESSION, profile: 'work', trust: true })
  expect(claude).not.toHaveProperty('agent')
  expect(parseArgs([...BASE, '--agent', 'pi', '--model', 'a/b'])).toMatchObject({ agent: 'pi', model: 'a/b' })
  // A Windows folder, a name with spaces, Cyrillic and %: as given.
  expect(
    parseArgs(['--name', 'Тест 100%', '--cwd', 'C:\\Рабочие файлы\\Acme project', '--agent', 'codex']),
  ).toMatchObject({ name: 'Тест 100%', cwd: 'C:\\Рабочие файлы\\Acme project', agent: 'codex' })
})

test('launch.codex is the program and its arguments, codex when it is unset', () => {
  expect(codexCommand(undefined)).toEqual(['codex'])
  expect(codexCommand('  ')).toEqual(['codex'])
  expect(codexCommand('/opt/bin/codex')).toEqual(['/opt/bin/codex'])
  expect(codexCommand(['codex', '--search'])).toEqual(['codex', '--search'])
  expect(() => codexCommand(['codex', "it's"])).toThrow(/launch\.codex/)
  expect(() => codexCommand(7)).toThrow(/launch\.codex/)
})

test('Codex shows its name at the end of the status line: that is what /rename took', () => {
  const shown = '  GPT-6.1-Sol low · /work/Acme · Acme invoices\n  ← for agents'
  expect(CODEX_NAMING.doneFor?.('Acme invoices').test(shown)).toBe(true)
  expect(CODEX_NAMING.doneFor?.('Acme  invoices').test(shown)).toBe(true)
  expect(CODEX_NAMING.doneFor?.('Other').test(shown)).toBe(false)
  // A name with regex characters, and one the status line cuts.
  expect(CODEX_NAMING.doneFor?.('Case (100%) [a+b]').test('x · /w · Case (100%) [a+b]')).toBe(true)
  expect(CODEX_NAMING.doneFor?.('Тест 100%').test('x · /w · Тест 100%')).toBe(true)
  expect(() => CODEX_NAMING.doneFor?.('\\'.repeat(45))).not.toThrow()
})

test('spawn-agent --agent codex: codex in a new tab, named with /rename, briefed; no env, no session id', async () => {
  const { box, dir } = await codexBox()
  const r = await runSpawn(box, [
    '--name',
    'Acme invoices',
    '--cwd',
    dir,
    '--workspace',
    'wA',
    '--agent',
    'codex',
    '--model',
    'gpt-6.1-sol',
    '--brief',
    '-Check the invoices.',
  ])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.stdout.trim(), 'pane=wA:p9 name=Acme invoices agent=acme-invoices-2 kind=codex')
  assert.deepEqual(callList(box), [
    `tab create --workspace wA --cwd ${dir} --label Acme invoices --no-focus`,
    `pane run wA:p9 codex ${NO_UPDATE} --model gpt-6.1-sol`,
    'pane get',
    'pane read wA:p9 --source visible',
    'agent list',
    'agent rename wA:p9 acme-invoices-2',
    // No startup dialog on its screen, before the name and again before the brief (#1252).
    'agent read wA:p9 --source visible --ansi',
    'agent prompt wA:p9 /rename Acme invoices',
    'pane read wA:p9 --source visible',
    'agent read wA:p9 --source visible --ansi',
    'agent prompt wA:p9  -Check the invoices.',
    'pane get',
    'pane read wA:p9 --source visible',
    'pane get',
  ])
  // Codex has its id only after the first prompt: the card of the model is written under it then.
  expect(cardOf(box, SID)).toMatchObject({ key: SID, modelWant: 'gpt-6.1-sol' })
}, 30_000)

/** A `codex` on PATH that answers --help with `help`. */
function fakeCodex(box: Sandbox, help: string): Record<string, string> {
  const bin = join(box.dir, 'bin-codex')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho '${help}'\n`, { mode: 0o755 })
  return { PATH: `${bin}:${box.env.PATH}` }
}

test('a Codex that takes --no-daemon gets it, so the session runs with the pane’s env and herdr learns its id; one that does not, or a line that has it, is left as it is', async () => {
  if (process.platform === 'win32') return
  const ask = (box: Sandbox, dir: string, env: Record<string, string>) =>
    runSpawn(
      box,
      ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex', '--model', 'gpt-6.1-sol'],
      env,
    )
  const yes = await codexBox()
  const r = await ask(
    yes.box,
    yes.dir,
    fakeCodex(yes.box, '      --no-daemon\n          Run without the shared background server'),
  )
  assert.equal(r.code, 0, r.stderr)
  assert.equal(callList(yes.box)[1], `pane run wA:p9 codex --no-daemon ${NO_UPDATE} --model gpt-6.1-sol`)
  const old = await codexBox()
  await ask(old.box, old.dir, fakeCodex(old.box, '      --search'))
  assert.equal(callList(old.box)[1], `pane run wA:p9 codex ${NO_UPDATE} --model gpt-6.1-sol`)
  const own = await codexBox({ launch: { codex: ['codex', '--no-daemon'] } })
  await ask(own.box, own.dir, fakeCodex(own.box, '      --no-daemon'))
  assert.equal(callList(own.box)[1], `pane run wA:p9 codex --no-daemon ${NO_UPDATE} --model gpt-6.1-sol`)
}, 60_000)

for (const [asks, dialog] of [
  [
    'whether to update, which a managed config can bring back',
    readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8'),
  ],
  ['about the folder', '› 1. Trust and continue\n  2. Quit\n\n  enter continue · esc quit'],
] as const) {
  test(`Codex that asks ${asks}: the start stops, says which question it is and types nothing (#1342)`, async () => {
    const { box, dir } = await codexBox(
      {},
      {
        ...STATE,
        'pane get': CODEX({ agent_status: 'blocked' }),
        'pane read': { text: dialog },
      },
    )
    const args = ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex', '--brief', 'go']
    const r = await runSpawn(box, args)
    expect(r.code).toBe(1)
    const update = asks.startsWith('whether')
    expect(r.stderr).toContain(
      `Codex in wA:p9 waits for a dialog (${update ? 'its update question: Esc skips it' : 'folder trust?'})`,
    )
    expect(box.calls().filter(c => ['prompt', 'send-keys', 'send-text'].includes(c[1] ?? ''))).toEqual([])
  })
}

test('--effort, --approval and --sandbox become -c, -a and -s after the model; launch.codex is typed first', async () => {
  const { box, dir } = await codexBox({ launch: { codex: ['codex', '--search'] } })
  const r = await runSpawn(box, [
    '--name',
    'Acme invoices',
    '--cwd',
    dir,
    '--workspace',
    'wA',
    '--agent',
    'codex',
    '--model',
    'gpt-6.1-sol',
    '--effort',
    'high',
    '--approval',
    'on-request',
    '--sandbox',
    'workspace-write',
  ])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(
    callList(box)[1],
    `pane run wA:p9 codex --search ${NO_UPDATE} --model gpt-6.1-sol -c model_reasoning_effort=high -a on-request -s workspace-write`,
  )
}, 30_000)

test('with no options Codex is started as it is: the user’s config.toml decides, nothing is passed', async () => {
  const { box, dir } = await codexBox()
  const r = await runSpawn(box, ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(callList(box)[0], `tab create --workspace wA --cwd ${dir} --label Helper --no-focus`)
  assert.equal(callList(box)[1], `pane run wA:p9 codex ${NO_UPDATE}`)
  // No brief and no model: nothing waits for a session id, and no card is made.
  expect(callList(box).filter(c => c === 'pane get')).toHaveLength(1)
}, 30_000)

test('the node’s env file goes to a Codex without its CODEX_HOME, which only codexHome in config.json sets (#1593)', async () => {
  const home = '/Users/me/.config/herdr/codex 100%'
  for (const [cfg, own] of [
    [{}, ''],
    [{ codexHome: home }, ` --env CODEX_HOME=${home}`],
  ] as const) {
    const { box, dir } = await codexBox(cfg)
    const env = join(stateFolder(box), 'node', 'env')
    mkdirSync(env, { recursive: true })
    writeFileSync(join(env, 'default.env'), 'CODEX_HOME=/elsewhere\nMCP_DOCS_AUTHORIZATION=c4n4ry\n')
    const r = await runSpawn(box, ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(
      callList(box)[0],
      `tab create --workspace wA --cwd ${dir} --label Helper --env MCP_DOCS_AUTHORIZATION=c4n4ry${own} --no-focus`,
    )
    assert.match(r.stderr, /CODEX_HOME in default\.env is left out for a Codex/)
    assert.equal(/c4n4ry|elsewhere/.test(r.stderr), false)
  }
}, 60_000)

test('codexHome in config.json is CODEX_HOME of the new tab; without it the tab has no env', async () => {
  const home = '/Users/me/.config/herdr/codex 100%'
  const set = await codexBox({ codexHome: home })
  const r = await runSpawn(set.box, ['--name', 'Helper', '--cwd', set.dir, '--workspace', 'wA', '--agent', 'codex'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(
    callList(set.box)[0],
    `tab create --workspace wA --cwd ${set.dir} --label Helper --env CODEX_HOME=${home} --no-focus`,
  )
  // A pane keeps the env it has: with the home set, --pane is refused before herdr is asked.
  const pane = await runSpawn(set.box, ['--name', 'Helper', '--cwd', set.dir, '--pane', 'wA:p3', '--agent', 'codex'])
  assert.equal(pane.code, 1)
  assert.match(pane.stderr, /--pane keeps the env the pane has, so it cannot get CODEX_HOME/)
  // Blank, or not a string: none.
  for (const codexHome of ['', 7, null]) {
    const none = await codexBox({ codexHome })
    await runSpawn(none.box, ['--name', 'Helper', '--cwd', none.dir, '--workspace', 'wA', '--agent', 'codex'])
    assert.equal(callList(none.box)[0], `tab create --workspace wA --cwd ${none.dir} --label Helper --no-focus`)
  }
}, 60_000)

test('a named model with an unsupported effort is refused before herdr is asked', async () => {
  const { box, dir } = await codexBox()
  const ask = (...extra: string[]) =>
    runSpawn(box, ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex', ...extra])
  const unknown = await ask('--model', 'gpt-9', '--effort', 'high')
  assert.match(unknown.stderr, /no model gpt-9/)
  const bad = await ask('--model', 'gpt-6.1-sol', '--effort', 'extreme')
  assert.match(bad.stderr, /--effort extreme: gpt-6.1-sol takes low, medium, high/)
  assert.deepEqual(box.calls(), [])
}, 30_000)

test('Codex options the placer would drop stay here even with nodes enabled (#1309)', async () => {
  const cfg = normalizeConfig({ nodes: {} })
  const calls: string[] = []
  const deps = {
    profiles: [],
    env: { HERDR_WORKSPACE_ID: 'wA' },
    home: '/home',
    fetch: (async (url: string) => {
      calls.push(url)
      return Response.json({}, { status: 503 })
    }) as typeof fetch,
  }
  const options = (...args: string[]) => parseArgs([...BASE, '--agent', 'codex', ...args]) as SpawnOptions
  for (const flags of [['--approval', 'never'], ['--sandbox', 'read-only'], ['--effort', 'high'], ['--trust']])
    expect(await askBoard(options(...flags), cfg, deps)).toBeNull()
  expect(calls).toEqual([])
  await expect(askBoard(options('--device', 'server-2', '--approval', 'never'), cfg, deps)).rejects.toThrow(
    'require a local start',
  )
  expect(await askBoard(options('--model', 'gpt-6.1-sol'), cfg, deps)).toBeNull()
  expect(calls).toHaveLength(1)
})

test('Codex gets all four options after --no-daemon on Linux and Windows (#1309)', async () => {
  for (const [platform, program] of [
    ['linux', 'codex'],
    ['win32', 'C:\\Tools\\codex.cmd'],
  ] as const) {
    const { box, dir } = await codexBox()
    const args = [
      '--name',
      'Helper',
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--agent',
      'codex',
      '--model',
      'gpt-6.1-sol',
      '--effort',
      'high',
      '--approval',
      'never',
      '--sandbox',
      'danger-full-access',
    ]
    const script = `
      import { spawnAgent } from './src/services/launch/spawn-agent.ts'
      import { parseArgs } from './src/core/launch/spawn-args.ts'
      await spawnAgent(parseArgs(${JSON.stringify(args)}), {
        platform: '${platform}', codex: [${JSON.stringify(program)}, '--no-daemon']
      })
    `
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: root,
      env: { ...box.env, BOARD_TEST_PACE: '0.02' },
      stderr: 'pipe',
    })
    const err = await new Response(proc.stderr).text()
    assert.equal(await proc.exited, 0, err)
    expect(box.calls()[1]).toEqual([
      'pane',
      'run',
      'wA:p9',
      `${program} --no-daemon ${NO_UPDATE} --model gpt-6.1-sol -c model_reasoning_effort=high -a never -s danger-full-access`,
    ])
  }
}, 30_000)

test('Codex accepts effort on the default model and trusts only the named folder (#1309)', async () => {
  const { box, dir } = await codexBox({ launch: { codex: ['codex', '--no-daemon'] } })
  const home = join(box.dir, 'Codex дом 100%')
  mkdirSync(home)
  const file = join(home, 'config.toml')
  const before = `# my settings\r\n[projects.${JSON.stringify(realpathSync(dir))}]\r\ntrust_level = "untrusted" # here\r\nother = 1\r\n[projects.other]\r\ntrust_level = "untrusted"\r\n`
  writeFileSync(file, before)
  const args = [
    '--name',
    'Helper',
    '--cwd',
    dir,
    '--workspace',
    'wA',
    '--agent',
    'codex',
    '--effort',
    'high',
    '--approval',
    'never',
    '--sandbox',
    'danger-full-access',
    '--trust',
  ]
  const r = await runSpawn(box, args, { CODEX_HOME: home })
  assert.equal(r.code, 0, r.stderr)
  expect(box.calls()[0]).toContain(`CODEX_HOME=${home}`)
  expect(callList(box)[1]).toBe(
    `pane run wA:p9 codex --no-daemon ${NO_UPDATE} -c model_reasoning_effort=high -a never -s danger-full-access`,
  )
  expect(readFileSync(file, 'utf8')).toBe(before.replace('"untrusted"', '"trusted"'))
  expect(readFileSync(`${file}.bak-agent-board`, 'utf8')).toBe(before)
}, 30_000)

test('Codex --trust in a worktree records the main checkout in the dedicated home (#1309)', async () => {
  const { box, dir } = await codexBox()
  const repo = pluginRepo(join(box.dir, 'Проект 100%'))
  const wt = join(box.dir, 'linked tree')
  execFileSync('git', ['-C', repo.dir, 'worktree', 'add', '--detach', wt], { stdio: 'pipe' })
  boardConfig(box, { codexHome: dir })
  const result = await runSpawn(
    box,
    ['--name', 'Helper', '--cwd', wt, '--workspace', 'wA', '--agent', 'codex', '--trust'],
    { PATH: `${box.env.PATH}${delimiter}${gitDir()}` },
  )
  assert.equal(result.code, 0, result.stderr)
  const project = realpathSync(repo.dir)
  const key = process.platform === 'win32' ? project.replace(/[A-Z]/g, c => c.toLowerCase()) : project
  expect(Bun.TOML.parse(readFileSync(join(dir, 'config.toml'), 'utf8'))).toEqual({
    projects: { [key]: { trust_level: 'trusted' } },
  })
  expect(existsSync(join(box.env.HOME as string, '.codex/config.toml'))).toBe(false)
}, 30_000)

test('Codex --trust refuses an existing pane and leaves trust alone if a new tab fails (#1309)', async () => {
  const { box, dir } = await codexBox({}, { 'tab create': { error: 'cannot open a tab' } })
  const file = join(box.env.HOME as string, '.codex/config.toml')
  const before = 'model = "mine"\n'
  writeFileSync(file, before)
  const args = ['--name', 'Helper', '--cwd', dir, '--agent', 'codex', '--trust']
  const pane = await runSpawn(box, [...args, '--pane', 'wA:p9'])
  expect(pane.code).toBe(1)
  expect(pane.stderr).toContain('--trust with --agent codex needs a new tab')
  expect(box.calls()).toEqual([])
  const failed = await runSpawn(box, [...args, '--workspace', 'wA'])
  expect(failed.code).toBe(1)
  expect(box.calls()[0]?.slice(0, 2)).toEqual(['tab', 'create'])
  expect(readFileSync(file, 'utf8')).toBe(before)
  expect(existsSync(`${file}.bak-agent-board`)).toBe(false)
})

test('Codex --trust uses ~/.codex without requiring herdr --env by default (#1309)', async () => {
  const { box, dir } = await codexBox()
  const r = await runSpawn(box, ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex', '--trust'])
  assert.equal(r.code, 0, r.stderr)
  expect(callList(box)[0]).toBe(`tab create --workspace wA --cwd ${dir} --label Helper --no-focus`)
  expect(readFileSync(join(box.env.HOME as string, '.codex/config.toml'), 'utf8')).toContain('trust_level = "trusted"')
})

test('a malformed Codex config closes the new idle tab before running Codex (#1309)', async () => {
  const pane = { pane_id: 'wA:p9', tab_id: 'wA:t9', workspace_id: 'wA', terminal_id: 'term-9', agent: null }
  const { box, dir } = await codexBox(
    {},
    {
      ...STATE,
      'pane get': { result: { pane } },
      'pane process-info': { result: { process_info: { shell_pid: 4000, foreground_processes: [{ pid: 4000 }] } } },
      'pane list': { result: { panes: [pane] } },
      'tab close': { result: null },
    },
  )
  const file = join(box.env.HOME as string, '.codex/config.toml')
  writeFileSync(file, '[broken')
  const r = await runSpawn(box, ['--name', 'Helper', '--cwd', dir, '--workspace', 'wA', '--agent', 'codex', '--trust'])
  expect(r.code).toBe(1)
  expect(callList(box)).toContain('tab close wA:t9')
  expect(box.calls().some(args => args[1] === 'run')).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe('[broken')
})

test('Codex waiting for a dialog, or never coming up: said as Codex’s; another agent in the tab is not taken for it', async () => {
  const blocked = await codexBox(
    {},
    {
      ...STATE,
      'pane get': {
        seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, CODEX({ agent_status: 'blocked' })],
      },
    },
  )
  const b = await runSpawn(blocked.box, [
    ...['--name', 'Helper', '--cwd', blocked.dir, '--workspace', 'wA', '--agent', 'codex'],
  ])
  assert.equal(b.code, 1)
  assert.match(b.stderr, /Codex in wA:p9 waits for a dialog .*\/rename Helper/)
  const claude = await codexBox(
    {},
    { ...STATE, 'pane get': { result: { pane: { pane_id: 'wA:p9', agent: 'claude', agent_status: 'idle' } } } },
  )
  const c = await runSpawn(claude.box, [
    ...['--name', 'Helper', '--cwd', claude.dir, '--workspace', 'wA', '--agent', 'codex', '--timeout-sec', '1'],
  ])
  assert.equal(c.code, 1)
  assert.match(c.stderr, /Codex did not get ready in wA:p9 within 1 s/)
  expect(claude.box.calls().some(a => a[0] === 'agent' && a[1] === 'prompt')).toBe(false)
}, 30_000)

// openInProfile: what a start from the board's window opens its tab or workspace with.
const dirs: string[] = []
const savedAppData = process.env.APPDATA
afterEach(() => {
  if (savedAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = savedAppData
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function withConfig(config: unknown): void {
  const dir = mkdtempSync(join(tmpdir(), 'codex-env-'))
  dirs.push(dir)
  process.env.APPDATA = join(dir, 'config')
  const file = join(dir, 'config/herdr/plugins/config/agent-board/config.json')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(config))
}

const envOf = (l: Parameters<typeof openInProfile>[0]) => openInProfile(l, async env => env)

test('a Codex start from the board’s window opens its tab with CODEX_HOME when config.json names a home; no one else does', async () => {
  withConfig({ codexHome: '/h/codex 100%' })
  expect(await envOf({ configDir: null, agent: 'codex' })).toEqual({ CODEX_HOME: '/h/codex 100%' })
  // Claude and pi: the env is what it was, whatever config.json says about Codex.
  expect(await envOf({ configDir: null, agent: 'claude' })).toBeUndefined()
  expect(await envOf({ configDir: null, agent: 'pi' })).toBeUndefined()
  expect(await envOf({ configDir: null })).toBeUndefined()
  expect(await envOf({ configDir: '/c/Рабочий профиль', agent: 'claude' })).toEqual({
    CLAUDE_CONFIG_DIR: '/c/Рабочий профиль',
  })
  withConfig({})
  expect(await envOf({ configDir: null, agent: 'codex' })).toBeUndefined()
})

test('herdr without --env: a Codex start says CODEX_HOME, not the Claude profile', async () => {
  withConfig({ codexHome: '/h/codex' })
  const old = async () => {
    throw new Error("error: unexpected argument '--env' found")
  }
  await expect(openInProfile({ configDir: null, agent: 'codex' }, old)).rejects.toThrow(/CODEX_HOME=\/h\/codex/)
  await expect(openInProfile({ configDir: null, agent: 'claude' }, old)).rejects.toThrow(/unexpected argument/)
})

// Codex's screens (#427): herdr calls Codex idle before its input takes anything.
const SPLASH = '>_ OpenAI Codex (v0.169.0)\n  Starting SessionStart hooks…'
const HOOKS = '  2 hooks need review before they can run\n  t trust · esc back'
const SPAWN_ARGS = [
  '--name',
  'Acme invoices',
  '--workspace',
  'wA',
  '--agent',
  'codex',
  '--brief',
  'Check the invoices.',
]
const argsFor = (dir: string) => [...SPAWN_ARGS, '--cwd', dir]
const promptsOf = (box: Sandbox) => box.calls().filter(a => a[0] === 'agent' && a[1] === 'prompt')
const briefsOf = (box: Sandbox) => promptsOf(box).filter(a => a[3]?.trim() === 'Check the invoices.')
const FIELD = '› Ask Codex to do anything\n  GPT-6.1-Sol low · /work/Acme · Acme invoices · Helper'
const IDLE = [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, CODEX({ agent_status: 'idle' })]

test('Codex counts as ready when its input field is up, not when herdr says idle: nothing is typed into the splash', async () => {
  const { box, dir } = await codexBox(
    {},
    { ...STATE, 'pane read': { seq: [{ text: SPLASH }, { text: SPLASH }, { text: CODEX_READY }] } },
  )
  const r = await runSpawn(box, argsFor(dir))
  assert.equal(r.code, 0, r.stderr)
  const calls = box.calls().map(a => a.slice(0, 2).join(' '))
  // Two splash reads and the field before the first prompt.
  expect(calls.slice(0, calls.indexOf('agent prompt')).filter(c => c === 'pane read').length).toBeGreaterThanOrEqual(3)
  expect(promptsOf(box)[0]?.slice(3)).toEqual(['/rename Acme invoices'])
}, 30_000)

test('the hooks-review screen is a dialog: a clear error, nothing typed', async () => {
  const { box, dir } = await codexBox({}, { ...STATE, 'pane read': { text: HOOKS } })
  const r = await runSpawn(box, argsFor(dir))
  assert.equal(r.code, 1)
  expect(r.stderr).toContain('waits for its hooks to be trusted')
  expect(r.stderr).toContain('(t, then esc)')
  expect(r.stderr).toContain('herdr agent prompt wA:p9 "/rename Acme invoices"')
  expect(promptsOf(box)).toHaveLength(0)
}, 30_000)

test("before Codex starts, its home gets the missing trust of the board's hooks; the dedicated home when there is one (#1565)", async () => {
  for (const dedicated of [false, true]) {
    const { box, dir } = await codexBox()
    const own = codexHome(join(box.env.HOME as string, '.codex'), { foreign: ['Stop'] })
    const other = codexHome(join(box.dir, 'Codex дом 100%'))
    if (dedicated) boardConfig(box, { codexHome: other })
    const r = await runSpawn(box, argsFor(dir))
    assert.equal(r.code, 0, r.stderr)
    expect(Object.keys(trustIn(dedicated ? other : own))).toHaveLength(3)
    expect(existsSync(join(dedicated ? own : other, 'config.toml'))).toBe(false)
    expect(box.calls().some(a => a[1] === 'send-keys')).toBe(false)
  }
}, 30_000)

test('a CODEX_HOME the caller has from its profile’s env file is not the new Codex’s, for the tab and the trust alike; another one still counts (#1593)', async () => {
  for (const [what, profile, given, trust] of [
    ['the file’s', 'default', 'theirs', false],
    ['the file’s, --trust', 'default', 'theirs', true],
    ['of another profile’s file, --trust', 'work', 'theirs/', true],
    ['its own, --trust', 'default', 'own home', true],
  ] as const) {
    const { box, dir } = await codexBox()
    const usual = codexHome(join(box.env.HOME as string, '.codex'))
    const inherited = codexHome(join(box.dir, given))
    const env = join(stateFolder(box), 'node', 'env')
    mkdirSync(env, { recursive: true })
    writeFileSync(join(env, `${profile}.env`), `CODEX_HOME='${join(box.dir, 'theirs')}'\n`)
    const r = await runSpawn(box, [...argsFor(dir), ...(trust ? ['--trust'] : [])], {
      CODEX_HOME: given.endsWith('/') ? `${inherited}/` : inherited,
    })
    assert.equal(r.code, 0, `${what}: ${r.stderr}`)
    const counts = given === 'own home'
    const tab = box.calls().find(a => a[0] === 'tab' && a[1] === 'create') ?? []
    expect(
      tab.filter((_, i) => tab[i - 1] === '--env'),
      what,
    ).toEqual(counts ? [`CODEX_HOME=${inherited}`] : [])
    const [runsIn, other] = counts ? [inherited, usual] : [usual, inherited]
    expect(Object.keys(trustIn(runsIn)), what).toHaveLength(3)
    expect(existsSync(join(other, 'config.toml')), what).toBe(false)
  }
}, 60_000)

test('at "Hooks need review" spawn-agent presses nothing and names the keys of that screen, for the board\'s hooks alone too (#1565)', async () => {
  for (const foreign of [[], ['Stop']]) {
    const question = { text: hooksQuestion(3 + foreign.length) }
    const { box, dir } = await codexBox({}, { ...STATE, 'pane read': question })
    codexHome(join(box.env.HOME as string, '.codex'), { foreign, config: LOCKED_CONFIG })
    const r = await runSpawn(box, argsFor(dir))
    assert.equal(r.code, 1)
    expect(r.stderr).toContain("the trust of the board's hooks could not be written")
    expect(r.stderr).toContain('waits for its hooks to be trusted')
    expect(r.stderr).toContain('(Trust all and continue, or Review hooks to see them)')
    expect(box.calls().filter(a => a[1] === 'send-keys')).toEqual([])
    expect(promptsOf(box)).toEqual([])
  }
}, 30_000)

test('a /rename that was dropped is typed again; a name that never shows is an error that names the way out', async () => {
  const bare = FIELD.replace(' · Acme invoices · Helper', '')
  const dropped = await codexBox(
    {},
    {
      ...STATE,
      'pane read': {
        seq: [
          { text: CODEX_READY },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: bare },
          { text: CODEX_READY },
        ],
      },
    },
  )
  const ok = await runSpawn(dropped.box, argsFor(dropped.dir))
  assert.equal(ok.code, 0, ok.stderr)
  expect(promptsOf(dropped.box).filter(a => a[3] === '/rename Acme invoices').length).toBeGreaterThanOrEqual(2)
  expect(briefsOf(dropped.box)).toHaveLength(1)

  const never = await codexBox({}, { ...STATE, 'pane read': { text: bare } })
  const bad = await runSpawn(never.box, argsFor(never.dir))
  assert.equal(bad.code, 1)
  expect(bad.stderr).toContain('The name did not reach Codex')
  // Three tries at most, and the brief was not sent.
  expect(promptsOf(never.box)).toHaveLength(3)
  expect(briefsOf(never.box)).toHaveLength(0)
}, 60_000)

test('a brief that was dropped is typed again; one on screen, or typed and waiting for Enter, is never sent twice', async () => {
  const sent = `› Check the invoices.\n${FIELD}`
  const dropped = await codexBox(
    {},
    {
      ...STATE,
      'pane get': { seq: IDLE },
      'pane read': {
        seq: [
          { text: CODEX_READY },
          { text: CODEX_READY },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: FIELD },
          { text: sent },
        ],
      },
    },
  )
  const r1 = await runSpawn(dropped.box, argsFor(dropped.dir))
  assert.equal(r1.code, 0, r1.stderr)
  expect(briefsOf(dropped.box).length).toBeGreaterThanOrEqual(2)

  const shown = await codexBox({}, { ...STATE, 'pane get': { seq: IDLE }, 'pane read': { text: sent } })
  const r2 = await runSpawn(shown.box, argsFor(shown.dir))
  assert.equal(r2.code, 0, r2.stderr)
  expect(briefsOf(shown.box)).toHaveLength(1)

  const typed = `› Check the invoices.\n  GPT-6.1-Sol low · /work/Acme · Acme invoices · Helper`
  const waiting = await codexBox(
    {},
    {
      ...STATE,
      'pane get': { seq: IDLE },
      'pane read': {
        seq: [
          { text: CODEX_READY },
          { text: CODEX_READY },
          { text: typed },
          { text: typed },
          { text: typed },
          { text: typed },
          { text: sent },
        ],
      },
    },
  )
  const r3 = await runSpawn(waiting.box, argsFor(waiting.dir))
  assert.equal(r3.code, 0, r3.stderr)
  expect(briefsOf(waiting.box)).toHaveLength(1)
  expect(waiting.box.calls().some(a => a.join(' ').startsWith('pane send-keys wA:p9 enter'))).toBe(true)
}, 90_000)

test('spawn-agent --agent codex inherits caller lane when unmatched and respects --lane (#903)', async () => {
  const CALLER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const b1 = await codexBox()
  mkdirSync(b1.box.cards, { recursive: true })
  writeFileSync(join(b1.box.cards, `${CALLER}.json`), JSON.stringify({ key: CALLER, category: 'agent-board' }))
  const r1 = await runSpawn(
    b1.box,
    ['--name', 'Acme invoices', '--cwd', b1.dir, '--workspace', 'wA', '--agent', 'codex', '--brief', 'Go.'],
    { CLAUDE_CODE_SESSION_ID: CALLER },
  )
  assert.equal(r1.code, 0, r1.stderr)
  expect(cardOf(b1.box, SID)).toMatchObject({ key: SID, category: 'agent-board' })
  expect(cardOf(b1.box, 'pane-wA_p9')).toMatchObject({ parent: CALLER })

  const b2 = await codexBox()
  boardConfig(b2.box, { categories: [{ id: 'acme', title: 'Acme', color: 'blue', paths: [b2.dir] }] })
  const r2 = await runSpawn(
    b2.box,
    [
      '--name',
      'Acme invoices',
      '--cwd',
      b2.dir,
      '--workspace',
      'wA',
      '--agent',
      'codex',
      '--lane',
      'agent-board',
      '--brief',
      'Go.',
    ],
    { CLAUDE_CODE_SESSION_ID: CALLER },
  )
  assert.equal(r2.code, 0, r2.stderr)
  expect(cardOf(b2.box, SID)).toMatchObject({ key: SID, category: 'agent-board' })
}, 60_000)

test('#1747 spawn-agent defaults to Astra low and refuses other explicit agents before opening a tab', async () => {
  const { box, dir } = await codexBox({ codexOnly: {} })
  const cache = join(box.env.HOME as string, '.codex', 'models_cache.json')
  writeFileSync(cache, readFileSync(cache, 'utf8').replace('gpt-6.1-sol', 'gpt-6.3-astra'))
  const args = ['--name', 'Acme invoices', '--cwd', dir, '--workspace', 'wA']
  for (const agent of ['claude', 'agy', 'pi']) {
    const refused = await runSpawn(box, [...args, '--agent', agent])
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /only Codex/)
  }
  expect(callList(box).some(line => line.startsWith('tab create') || line.startsWith('pane run'))).toBe(false)
  const result = await runSpawn(box, args)
  assert.equal(result.code, 0, result.stderr)
  expect(callList(box)).toContain(
    `pane run wA:p9 codex ${NO_UPDATE} --model gpt-6.3-astra -c model_reasoning_effort=low`,
  )
}, 30000)

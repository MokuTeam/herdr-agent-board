import { expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { BOARD_RULES } from '../../src/adapters/codex-dedicated.ts'
import { codexHookHashes, planCodexHooks } from '../../src/core/codex-hooks.ts'
import { HTTP_TOOLS } from '../../src/entrypoints/mcp-http.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

function codexVersion(box: Sandbox, version = '0.178.0') {
  const win = process.platform === 'win32'
  const file = join(box.dir, win ? 'codex.cmd' : 'codex')
  const check = win ? '@if not "%1"=="--version" exit /b 1\r\n@' : '#!/bin/sh\n[ "$1" = --version ] || exit 1\n'
  writeFileSync(file, `${check}echo codex-cli ${version}\n`, { mode: 0o755 })
  return { PATH: `${box.dir}${delimiter}${box.env.PATH}` }
}

async function install(box: Sandbox, args = ['--codex'], extra = {}) {
  const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/install.ts'), ...args], {
    cwd: root,
    env: { ...box.env, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

test('Codex install warns when the hook cannot find Bun on PATH', async () => {
  const box = await sandbox()
  const result = await install(box, ['--codex'], { PATH: box.dir })
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('warning: bun is not on PATH')
  expect(result.stdout).toContain('add Bun to PATH before starting Codex')
  expect(result.stdout).toContain('review hooks in /hooks')
})

test('--codex installs only Codex hooks and commands, preserving herdr and the original backup on repeated installs', async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'Codex дом 100%')
  mkdirSync(dir)
  const file = join(dir, 'hooks.json')
  const before = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'herdr-state' }] }] } })
  writeFileSync(file, before)
  let afterHerdr = ''
  for (let n = 0; n < 2; n++) {
    const result = await install(box, ['--codex'], { CODEX_HOME: dir })
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).not.toContain('review and trust')
    const text = readFileSync(file, 'utf8')
    expect(text).toContain('herdr-state')
    expect(text.match(/codex-hook\.ts/g)).toHaveLength(3)
    expect(readFileSync(`${file}.bak-agent-board`, 'utf8')).toBe(before)
    if (n === 0) {
      // herdr's real installer appends its own hook after ours.
      const settings = JSON.parse(text)
      settings.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'herdr-installed-later' }] })
      afterHerdr = JSON.stringify(settings)
      writeFileSync(file, afterHerdr)
    } else expect(text).toBe(afterHerdr)
  }
  expect(existsSync(join(box.env.USERPROFILE as string, '.claude'))).toBe(false)
  expect(existsSync(join(box.env.USERPROFILE as string, '.local/bin/board.cmd'))).toBe(true)
  expect(box.calls()).toEqual([
    ['integration', 'install', 'codex'],
    ['integration', 'install', 'codex'],
  ])
})

test('Codex 0.178 trusted hashes match all four recorded on server-2 (#1309)', () => {
  const file = '/home/agent-board/.codex/hooks.json'
  const script = '/home/agent-board/agent-board/src/entrypoints/codex-hook.ts'
  const command = "bash '/home/agent-board/.codex/herdr-agent-state.sh' session"
  const settings = planCodexHooks({}, script)
  const hooks = settings.hooks as Record<string, unknown[]>
  hooks.SessionStart?.push({ hooks: [{ type: 'command', command, timeout: 10 }] })
  const { hashes, herdrTrusted } = codexHookHashes(settings, file, script, command)
  expect(herdrTrusted).toBe(true)
  expect(Object.fromEntries(hashes)).toEqual({
    [`${file}:session_start:0:0`]: 'sha256:4705ac8e72a02beb20d6cd01470690cb92420fb555390bef4c0cef73228607cc',
    [`${file}:session_start:1:0`]: 'sha256:463973674ced86b1f0f2baaff87a809aaeab858d3655a61fc196121d8f4ae4bc',
    [`${file}:user_prompt_submit:0:0`]: 'sha256:8680943a4b3efa0e22743d5d870899c353d0cb295d669bea68110d89c43a71a7',
    [`${file}:stop:0:0`]: 'sha256:1032a8d6d4b09e974bf36594676319506859461faa23249f18bc400effb36f80',
  })
})

test('--codex trusts only installed handlers and board tools, preserving explicit owner policies (#1309)', async () => {
  const box = await sandbox()
  box.state({ 'integration install codex': { text: 'installed' } })
  const dir = join(realpathSync(box.dir), 'Codex дом 100%')
  mkdirSync(dir)
  const file = join(dir, 'hooks.json')
  const command = `bash '${join(dir, 'herdr-agent-state.sh')}' session`
  const herdr = { command, type: 'command', timeout: 10 }
  const foreign = [
    { ...herdr, command: `echo ${command}` },
    { ...herdr, command: `${command} && other` },
    { ...herdr, commandWindows: 'other' },
    { ...herdr, command: "bash '/other/herdr-agent-state.sh' session" },
  ]
  writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [...foreign, herdr] }] } }))
  const config = join(dir, 'config.toml')
  const before = [
    '# keep this',
    '[hooks.state.mine]',
    'trusted_hash = "own"',
    '[mcp_servers.other.tools.card]',
    'approval_mode = "prompt"',
    '[mcp_servers.agent-board.tools.spawn]',
    'approval_mode = "prompt"',
    '[mcp_servers.agent-board.tools.card]',
    'enabled = true',
    '',
  ].join('\n')
  writeFileSync(config, before)
  const run = () => install(box, ['--codex'], { CODEX_HOME: dir, ...codexVersion(box) })
  const result = await run()
  expect(result.code, result.stderr).toBe(0)
  expect(result.stdout).not.toContain('herdr hook not trusted')
  const after = readFileSync(config, 'utf8')
  const parsed = Bun.TOML.parse(after) as {
    hooks: { state: Record<string, { trusted_hash: string }> }
    mcp_servers: Record<string, { tools: Record<string, { approval_mode: string }> }>
  }
  expect(Object.keys(parsed.hooks.state).sort()).toEqual(
    [
      'mine',
      `${file}:session_start:0:4`,
      `${file}:session_start:1:0`,
      `${file}:user_prompt_submit:0:0`,
      `${file}:stop:0:0`,
    ].sort(),
  )
  expect(parsed.hooks.state.mine?.trusted_hash).toBe('own')
  expect(parsed.mcp_servers.other?.tools).toEqual({ card: { approval_mode: 'prompt' } })
  const tools = parsed.mcp_servers['agent-board']?.tools
  expect(Object.keys(tools ?? {}).sort()).toEqual(HTTP_TOOLS.map(t => t.name).sort())
  for (const { name } of HTTP_TOOLS) expect(tools?.[name]?.approval_mode).toBe(name === 'spawn' ? 'prompt' : 'approve')
  expect(tools?.card).toMatchObject({ enabled: true })
  expect(readFileSync(`${config}.bak-agent-board`, 'utf8')).toBe(before)
  expect((await run()).code).toBe(0)
  expect(readFileSync(config, 'utf8')).toBe(after)
})

test('untested Codex versions keep hook state and still register and approve board tools (#1309)', async () => {
  const before = '[hooks.state.mine]\ntrusted_hash = "own"\n'
  for (const version of ['0.179.0', '0.180.1', '0.178.0-alpha.1']) {
    const box = await sandbox()
    const config = join(box.dir, 'config.toml')
    writeFileSync(config, before)
    const r = await install(box, ['--codex'], { CODEX_HOME: box.dir, ...codexVersion(box, version) })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('review hooks in /hooks')
    const parsed = Bun.TOML.parse(readFileSync(config, 'utf8')) as Record<string, unknown>
    expect(parsed.hooks).toEqual({ state: { mine: { trusted_hash: 'own' } } })
    expect(parsed.mcp_servers).toMatchObject({
      'agent-board': { url: expect.stringMatching(/^http:.*\/mcp$/), tools: { spawn: { approval_mode: 'approve' } } },
    })
    expect(readFileSync(`${config}.bak-agent-board`, 'utf8')).toBe(before)
  }
})

test('hook trust checks launch.codex with its arguments even when PATH has a different version (#1309)', async () => {
  const box = await sandbox()
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(dirname(config), { recursive: true })
  const wrapper = join(box.dir, 'my codex.ts')
  writeFileSync(wrapper, "if (process.argv.slice(2).join(' ') === 'cli --version') console.log('codex-cli 0.178.1')")
  writeFileSync(config, JSON.stringify({ launch: { codex: ['bun', wrapper, 'cli'] } }))
  const r = await install(box, ['--codex'], { CODEX_HOME: box.dir, ...codexVersion(box, '0.179.0') })
  expect(r.code, r.stderr).toBe(0)
  expect(r.stdout).not.toContain('version unknown')
  expect(readFileSync(join(box.dir, 'config.toml'), 'utf8').match(/trusted_hash/g)).toHaveLength(3)
})

test('an unexpected herdr hook is reported and spawn remains approved on Codex 0.178.x (#1309)', async () => {
  const box = await sandbox()
  box.state({ 'integration install codex': { text: 'installed' } })
  const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'herdr-new', timeout: 10 }] }] }
  writeFileSync(join(box.dir, 'hooks.json'), JSON.stringify({ hooks }))
  const r = await install(box, ['--codex'], { CODEX_HOME: box.dir, ...codexVersion(box, '0.178.2') })
  expect(r.code, r.stderr).toBe(0)
  expect(r.stdout).toContain('herdr hook not trusted, review in /hooks')
  const text = readFileSync(join(box.dir, 'config.toml'), 'utf8')
  expect(text).not.toContain(':session_start:0:0')
  expect(text.match(/trusted_hash/g)).toHaveLength(3)
  expect(Bun.TOML.parse(text)).toMatchObject({
    mcp_servers: { 'agent-board': { tools: { spawn: { approval_mode: 'approve' } } } },
  })
})

test('config errors leave the installed hooks in place with a warning and exit zero (#1309)', async () => {
  const box = await sandbox()
  const config = join(box.dir, 'config.toml')
  for (const before of ['[broken', 'mcp_servers.agent-board.url = "mine"\n']) {
    writeFileSync(config, before)
    const r = await install(box, ['--codex'], { CODEX_HOME: box.dir, ...codexVersion(box) })
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('hook trust not recorded:')
    expect(readFileSync(config, 'utf8')).toBe(before)
    expect(readFileSync(join(box.dir, 'hooks.json'), 'utf8')).toContain('codex-hook.ts')
  }
})

test('with MCP off and herdr install failed, only board hooks get trust (#1309)', async () => {
  const box = await sandbox()
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, '{"boardMcp":false}')
  const dir = join(box.dir, 'codex-home')
  mkdirSync(dir)
  const command = `bash '${join(dir, 'herdr-agent-state.sh')}' session`
  const hooks = { SessionStart: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] }
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ hooks }))
  const r = await install(box, ['--codex'], { CODEX_HOME: dir, ...codexVersion(box) })
  expect(r.code, r.stderr).toBe(0)
  const text = readFileSync(join(dir, 'config.toml'), 'utf8')
  expect(text).not.toContain('mcp_servers')
  expect(text).not.toContain(':session_start:0:0')
  expect(text.match(/trusted_hash/g)).toHaveLength(3)
})

test('an empty Codex hooks file is a new configuration, and the first backup is never overwritten', async () => {
  const box = await sandbox()
  const dir = join(box.env.USERPROFILE as string, '.codex')
  mkdirSync(dir)
  const file = join(dir, 'hooks.json')
  writeFileSync(file, '')
  expect((await install(box)).code).toBe(0)
  expect(readFileSync(`${file}.bak-agent-board`, 'utf8')).toBe('')
  // A changed source path forces a rewrite, but the original backup must still survive.
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replaceAll('entrypoints/codex-hook.ts', 'previous/entrypoints/codex-hook.ts'),
  )
  expect((await install(box)).code).toBe(0)
  expect(readFileSync(`${file}.bak-agent-board`, 'utf8')).toBe('')
  expect(readFileSync(file, 'utf8')).not.toContain('previous/entrypoints')
})

test('an invalid Codex hooks file stops before writing hooks, backup or command shims', async () => {
  const box = await sandbox()
  const dir = join(box.env.USERPROFILE as string, '.codex')
  mkdirSync(dir)
  const file = join(dir, 'hooks.json')
  for (const text of ['{broken', '{"hooks":[]}']) {
    writeFileSync(file, text)
    const result = await install(box)
    expect(result.code).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(text)
    expect(existsSync(`${file}.bak-agent-board`)).toBe(false)
    expect(existsSync(join(box.env.USERPROFILE as string, '.local/bin/board'))).toBe(false)
  }
})

test('the normal Claude install leaves an invalid Codex configuration alone', async () => {
  const box = await sandbox()
  const dir = join(box.env.USERPROFILE as string, '.codex')
  mkdirSync(dir)
  writeFileSync(join(dir, 'hooks.json'), '{broken')
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, '{"language":"en","wakeUrl":"","wake":false}')
  const result = await install(box, [])
  expect(result.code).toBe(0)
  expect(readFileSync(join(dir, 'hooks.json'), 'utf8')).toBe('{broken')
  expect(existsSync(join(dir, 'hooks.json.bak-agent-board'))).toBe(false)
  expect(existsSync(join(box.env.USERPROFILE as string, '.claude/settings.json'))).toBe(true)
})

test('Codex install rejects Claude notification flags before writing anything', async () => {
  const box = await sandbox()
  for (const option of ['--toast', '--no-toast']) {
    const result = await install(box, ['--codex', option])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('--codex does not take --toast or --no-toast')
    expect(existsSync(join(box.env.USERPROFILE as string, '.codex'))).toBe(false)
    expect(existsSync(join(box.env.USERPROFILE as string, '.local/bin/board'))).toBe(false)
  }
})

test('--codex --codex-home puts hooks, links and skills in the dedicated folder and leaves ~/.codex alone', async () => {
  const box = await sandbox()
  const home = box.env.USERPROFILE as string
  const global = join(home, '.codex')
  mkdirSync(join(global, 'skills/mine'), { recursive: true })
  writeFileSync(join(global, 'auth.json'), '{"t":1}')
  writeFileSync(join(global, 'config.toml'), 'model = "m"\n')
  const globalHooks = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"herdr-state"}]}]}}'
  writeFileSync(join(global, 'hooks.json'), globalHooks)
  const dir = join(box.dir, 'Codex дом 100%')
  const run = () => install(box, ['--codex', '--codex-home', dir], { CODEX_HOME: global, ...codexVersion(box) })
  for (let n = 0; n < 2; n++) {
    const result = await run()
    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    expect(readFileSync(join(dir, 'hooks.json'), 'utf8').match(/codex-hook\.ts/g)).toHaveLength(3)
    // Named in Codex's /hooks instead of "Unnamed hook", once each however often it runs.
    expect(readFileSync(join(dir, 'hooks.json'), 'utf8').match(/"statusMessage"/g)).toHaveLength(2)
    expect(readFileSync(join(dir, 'auth.json'), 'utf8')).toBe('{"t":1}')
    expect(lstatSync(join(dir, 'config.toml')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(dir, 'skills/mine')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(dir, 'skills')).isSymbolicLink()).toBe(false)
    expect(existsSync(join(dir, 'skills/agent-board-threads/SKILL.md'))).toBe(true)
  }
  // The global folder keeps its hooks, and nothing of the board went into it.
  expect(readFileSync(join(global, 'hooks.json'), 'utf8')).toBe(globalHooks)
  expect(existsSync(join(global, 'hooks.json.bak-agent-board'))).toBe(false)
  expect(existsSync(join(global, 'skills/agent-board-threads'))).toBe(false)
  expect(existsSync(join(global, 'rules'))).toBe(false)
  expect(readFileSync(join(dir, 'rules/agent-board.rules'), 'utf8')).toContain('prefix_rule')
  // The board is told where the rollouts of these sessions are.
  const config = JSON.parse(
    readFileSync(join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json'), 'utf8'),
  )
  expect(config.codexHome).toBe(dir)
  expect(box.calls()).toEqual([
    ['integration', 'install', 'codex'],
    ['integration', 'install', 'codex'],
  ])
})

test('--codex-home without a folder takes ~/.config/herdr/codex; a plain --codex stays as it was', async () => {
  const box = await sandbox()
  const home = box.env.USERPROFILE as string
  const result = await install(box, ['--codex', '--codex-home'])
  expect(result.code).toBe(0)
  expect(existsSync(join(home, '.config/herdr/codex/hooks.json'))).toBe(true)
  expect(existsSync(join(home, '.codex'))).toBe(false)
  const plain = await install(box, ['--codex'])
  expect(plain.stdout).not.toContain('Codex home:')
  // A plain --codex writes its hooks unnamed, as before: a name would change their trusted hash.
  expect(readFileSync(join(home, '.codex/hooks.json'), 'utf8')).not.toContain('statusMessage')
})

test('a plain --codex says what a sandboxed Codex needs for board and writes no rule itself (#893)', async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'Codex дом 100%')
  mkdirSync(join(dir, 'rules'), { recursive: true })
  const mine = join(dir, 'rules/default.rules')
  writeFileSync(mine, 'prefix_rule(pattern=["ls"], decision="allow")\n')
  const plain = await install(box, ['--codex'], { CODEX_HOME: dir })
  expect(plain.code).toBe(0)
  expect(plain.stdout).toContain(
    'For the sessions the board and spawn-agent start, run the install with --codex --codex-home',
  )
  expect(plain.stdout).toContain(`A codex you start yourself still reads ${dir}.`)
  expect(plain.stdout).toContain(`add these lines to ${mine} and restart Codex`)
  expect(plain.stdout).toContain(`\n${BOARD_RULES}\n`)
  expect(plain.stdout).toContain('run each board command as a call of its own')
  expect(readdirSync(join(dir, 'rules'))).toEqual(['default.rules'])
  expect(readFileSync(mine, 'utf8')).toBe('prefix_rule(pattern=["ls"], decision="allow")\n')
  // The dedicated home has these same rules, so its install has nothing to say about them.
  const own = join(box.dir, 'own')
  const dedicated = await install(box, ['--codex', '--codex-home', own])
  expect(dedicated.stdout).not.toContain('prefix_rule')
  expect(readFileSync(join(own, 'rules/agent-board.rules'), 'utf8')).toContain(`\n${BOARD_RULES}\n`)
  // The README gives the same lines.
  const readme = readFileSync(join(root, 'README.md'), 'utf8').replaceAll('\r', '')
  expect(readme).toContain(BOARD_RULES.replace(/^/gm, '  '))
})

test('--codex-master adds the herdr agent rule to the dedicated home; without it, and with a plain --codex, there is none', async () => {
  const box = await sandbox()
  const home = box.env.USERPROFILE as string
  const dir = join(box.dir, 'Codex master')
  const plain = await install(box, ['--codex', '--codex-home', dir])
  expect(plain.code).toBe(0)
  expect(plain.stdout).not.toContain('ignored')
  expect(readFileSync(join(dir, 'rules/agent-board.rules'), 'utf8')).not.toContain('"herdr"')
  const master = await install(box, ['--codex', '--codex-home', dir, '--codex-master'])
  expect(master.code).toBe(0)
  expect(master.stdout).not.toContain('ignored')
  expect(readFileSync(join(dir, 'rules/agent-board.rules'), 'utf8')).toContain('["prompt", "read", "list", "get"]')
  // Without a dedicated home there is no rule file to put it in: said, and nothing written.
  const alone = await install(box, ['--codex', '--codex-master'], { CODEX_HOME: join(box.dir, 'plain') })
  expect(alone.stdout).toContain('ignored --codex-master')
  expect(existsSync(join(box.dir, 'plain/rules'))).toBe(false)
  expect(existsSync(join(home, '.config/herdr/codex'))).toBe(false)
})

test("--codex-home --codex-master leaves the board's rules and skill of ~/.codex alone and says which link went (#1538)", async () => {
  const box = await sandbox()
  const global = join(box.env.USERPROFILE as string, '.codex')
  const dir = join(box.dir, 'Codex дом 100%')
  const rules = 'prefix_rule(pattern=["board"], decision="allow")\n'
  const skill = readFileSync(join(root, 'skills/herdr-agents/SKILL.md'), 'utf8')
  for (const [name, text] of [
    ['rules/agent-board.rules', rules],
    ['skills/herdr-agents/SKILL.md', skill],
  ] as const) {
    mkdirSync(dirname(join(global, name)), { recursive: true })
    writeFileSync(join(global, name), text)
  }
  // As an earlier install left it.
  mkdirSync(join(dir, 'rules'), { recursive: true })
  symlinkSync(join(global, 'rules/agent-board.rules'), join(dir, 'rules/agent-board.rules'))
  for (let n = 0; n < 2; n++) {
    const result = await install(box, ['--codex', '--codex-home', dir, '--codex-master'])
    expect(result.code).toBe(0)
    expect(result.stdout.includes(`no longer a link: ${join('rules', 'agent-board.rules')}.`)).toBe(n === 0)
    expect(readFileSync(join(global, 'rules/agent-board.rules'), 'utf8')).toBe(rules)
    expect(readFileSync(join(global, 'skills/herdr-agents/SKILL.md'), 'utf8')).toBe(skill)
    expect(readFileSync(join(dir, 'rules/agent-board.rules'), 'utf8')).toContain('"herdr"')
    expect(readFileSync(join(dir, 'skills/herdr-agents/SKILL.md'), 'utf8')).not.toBe(skill)
  }
  // ~/.codex with the slash a shell's completion adds is the global folder all the same.
  const same = await install(box, ['--codex', '--codex-home', `${global}/`])
  expect([same.code, same.stderr]).toEqual([1, expect.stringContaining('is the global one')])
  expect(existsSync(join(global, 'hooks.json'))).toBe(false)
})

test("the dedicated home gets the Codex herdr-agents skill; Claude's skill file is the one it was", async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'Codex skill')
  expect((await install(box, ['--codex', '--codex-home', dir])).code).toBe(0)
  const codex = readFileSync(join(dir, 'skills/herdr-agents/SKILL.md'), 'utf8')
  expect(codex).toBe(readFileSync(join(root, 'skills/herdr-agents/SKILL.codex.md'), 'utf8'))
  expect(codex).toContain('agent-board: installed by')
  expect(codex).not.toMatch(/SendMessage|ListAgents|CronCreate|claude --resume/)
  for (const need of ['herdr agent prompt', 'thread new', 'thread done', '--agent', 'board restart [note]'])
    expect(codex).toContain(need)
  expect(readFileSync(join(root, 'skills/herdr-agents/SKILL.md'), 'utf8')).toContain('SendMessage')
  // A second run changes nothing; Claude's install writes the Claude one.
  expect((await install(box, ['--codex', '--codex-home', dir])).stdout).toContain('skill:')
  expect(readFileSync(join(dir, 'skills/herdr-agents/SKILL.md'), 'utf8')).toBe(codex)
})

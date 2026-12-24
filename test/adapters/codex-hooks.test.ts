import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { trustOwnCodexHooks } from '../../src/adapters/codex-hooks.ts'
import { herdrCodexCommand } from '../../src/core/codex-hooks.ts'
import { codexSetting } from '../../src/core/mcp-register.ts'
import { codexHome, LOCKED_CONFIG, trustIn } from '../support/codex-hooks.ts'
import { isolatedHome } from '../support/env.ts'

// The board's trust in its own Codex hooks before a start (#1565).
const home = (more?: Parameters<typeof codexHome>[1]) =>
  codexHome(join(realpathSync(isolatedHome()), 'Codex дом 100%'), more)

test('before a start the hashes our hooks lack go into config.toml, theirs never, and nothing else there changes', () => {
  const config = '# mine\nmodel = "m"\n\n[hooks.state.mine]\ntrusted_hash = "own"\n'
  const dir = home({ foreign: ['SessionStart', 'PreCompact', 'Stop'], config })
  trustOwnCodexHooks(dir)
  const file = join(dir, 'hooks.json')
  expect(Object.keys(trustIn(dir)).sort()).toEqual(
    ['mine', `${file}:session_start:1:0`, `${file}:stop:1:0`, `${file}:user_prompt_submit:0:0`].sort(),
  )
  const text = readFileSync(join(dir, 'config.toml'), 'utf8')
  expect(text.startsWith(config)).toBe(true)
  trustOwnCodexHooks(dir)
  expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(text)
})

test("a home that is a link gets the hashes by both paths: Codex keeps the default one's as given and resolves CODEX_HOME", () => {
  const real = home({ foreign: ['Stop'] })
  const link = join(real, '..', '.codex')
  symlinkSync(real, link, 'junction')
  const at = (dir: string) =>
    ['session_start:0:0', 'stop:1:0', 'user_prompt_submit:0:0'].map(k => `${join(dir, 'hooks.json')}:${k}`)
  trustOwnCodexHooks(link)
  const trusted = trustIn(real)
  expect(Object.keys(trusted).sort()).toEqual([...at(link), ...at(real)].sort())
  for (const [i, key] of at(link).entries()) expect(trusted[key]).toBe(trusted[at(real)[i] ?? ''] ?? '')
  // Trusted by one path only, as before this: the other is added, and a hash of Codex's own stays.
  const config = join(real, 'config.toml')
  const [mine = '', other = ''] = at(link)
  writeFileSync(config, codexSetting('', ['hooks', 'state', mine], 'trusted_hash', 'sha256:codex-counted'))
  trustOwnCodexHooks(link)
  expect(trustIn(real)).toEqual({ ...trusted, [mine]: 'sha256:codex-counted' })
  expect(trusted[other]).toStartWith('sha256:')
})

test("herdr's hook gets its hash only while its script is there; a home without the board's hooks is left alone", () => {
  const dir = home()
  const file = join(dir, 'hooks.json')
  const settings = JSON.parse(readFileSync(file, 'utf8'))
  const win = process.platform === 'win32'
  settings.hooks.SessionStart.push({
    hooks: [{ type: 'command', command: herdrCodexCommand(dir, win), timeout: 10 }],
  })
  writeFileSync(file, JSON.stringify(settings))
  trustOwnCodexHooks(dir)
  expect(Object.keys(trustIn(dir))).toHaveLength(3)
  writeFileSync(join(dir, `herdr-agent-state.${win ? 'ps1' : 'sh'}`), '')
  trustOwnCodexHooks(dir)
  expect(Object.keys(trustIn(dir))).toHaveLength(4)
  expect(Object.keys(trustIn(dir))).toContain(`${file}:session_start:1:0`)

  const bare = join(dir, 'bare')
  mkdirSync(bare)
  writeFileSync(join(bare, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [settings.hooks.SessionStart[1]] } }))
  trustOwnCodexHooks(bare)
  expect(() => trustIn(bare)).toThrow('ENOENT')
})

test('a config.toml that cannot be edited is left as it was, and one line of the log says so and nothing of what it holds', () => {
  for (const config of [`token = "s3cret"\n${LOCKED_CONFIG}`, 'token = "s3cret" oops [']) {
    const dir = home({ config })
    const log: string[] = []
    trustOwnCodexHooks(dir, text => log.push(text))
    expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(config)
    expect(log).toHaveLength(1)
    expect(log.join()).toContain('could not be written')
    expect(log.join()).not.toContain('s3cret')
  }
})

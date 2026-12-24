import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ownCodexHooksWaiting, trustOwnCodexHooks } from '../../src/adapters/codex-hooks.ts'
import { herdrCodexCommand } from '../../src/core/codex-hooks.ts'
import { trustOwnHooksOnScreen } from '../../src/services/codex-trust.ts'
import { codexHome, hooksQuestion, LOCKED_CONFIG, trustIn } from '../support/codex-hooks.ts'
import { isolatedHome } from '../support/env.ts'

// The board's trust in its own Codex hooks before a start and at Codex's question about them (#1565).
const home = (more?: Parameters<typeof codexHome>[1]) => codexHome(join(isolatedHome(), 'Codex дом 100%'), more)

/** A Codex at that question: its mark moves with the arrows, and Enter ends it. `screens` come first, one a read. */
function codexAt(count: number, screens: string[] = []) {
  const keys: string[] = []
  let marked = 1
  let over = false
  return {
    keys,
    async screen() {
      return screens.shift() ?? (over ? '› Ask Codex to do anything' : hooksQuestion(count, marked))
    },
    async sendKeys(_pane: string, key: string) {
      keys.push(key)
      if (key === 'enter') over = true
      else marked += key === 'down' ? 1 : -1
    },
  }
}

test('before a start the hashes our hooks lack go into config.toml, theirs never, and nothing else there changes', () => {
  const config = '# mine\nmodel = "m"\n\n[hooks.state.mine]\ntrusted_hash = "own"\n'
  const dir = home({ foreign: ['SessionStart', 'PreCompact', 'Stop'], config })
  expect(ownCodexHooksWaiting(dir)).toBe(3)
  trustOwnCodexHooks(dir)
  const file = join(dir, 'hooks.json')
  expect(Object.keys(trustIn(dir)).sort()).toEqual(
    ['mine', `${file}:session_start:1:0`, `${file}:stop:1:0`, `${file}:user_prompt_submit:0:0`].sort(),
  )
  const text = readFileSync(join(dir, 'config.toml'), 'utf8')
  expect(text.startsWith(config)).toBe(true)
  expect(ownCodexHooksWaiting(dir)).toBe(0)
  trustOwnCodexHooks(dir)
  expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toBe(text)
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
  expect(ownCodexHooksWaiting(dir)).toBe(3)
  writeFileSync(join(dir, `herdr-agent-state.${win ? 'ps1' : 'sh'}`), '')
  expect(ownCodexHooksWaiting(dir)).toBe(4)
  trustOwnCodexHooks(dir)
  expect(Object.keys(trustIn(dir))).toContain(`${file}:session_start:1:0`)

  const bare = join(dir, 'bare')
  mkdirSync(bare)
  writeFileSync(join(bare, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [settings.hooks.SessionStart[1]] } }))
  trustOwnCodexHooks(bare)
  expect(() => trustIn(bare)).toThrow('ENOENT')
})

test('a config.toml that cannot be edited is left as it was, and the log says nothing of what it holds', () => {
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

test('at the question about our hooks only, the mark goes to "Trust all and continue" and Enter with it there', async () => {
  const dir = home({ config: LOCKED_CONFIG })
  const codex = codexAt(3)
  expect(await trustOwnHooksOnScreen('w1:p1', dir, codex)).toBe(true)
  expect(codex.keys).toEqual(['down', 'enter'])
  // The mark was already moved, or its move is drawn late: one arrow for each mark seen.
  const below = codexAt(3, [hooksQuestion(3, 3)])
  await trustOwnHooksOnScreen('w1:p1', dir, below)
  expect(below.keys[0]).toBe('up')
  const slow = codexAt(3, [hooksQuestion(3, 1), hooksQuestion(3, 1), hooksQuestion(3, 1)])
  expect(await trustOwnHooksOnScreen('w1:p1', dir, slow)).toBe(true)
  expect(slow.keys).toEqual(['down', 'enter'])
})

test('no key where a hook is not ours, or it cannot be told', async () => {
  const other = 'sha256:0000'
  const states = (keys: string[], hash: string) =>
    `[hooks]\nstate = { ${keys.map(k => `${JSON.stringify(k)} = { trusted_hash = "${hash}" }`).join(', ')} }\n`
  const mine = home({ config: LOCKED_CONFIG })
  // One of a project, a plugin or somebody else among them: the screen counts more than ours.
  const more = codexAt(4)
  expect(await trustOwnHooksOnScreen('w1:p1', mine, more)).toBe(false)
  const beside = home({ foreign: ['Stop'], config: LOCKED_CONFIG })
  const four = codexAt(4)
  expect(await trustOwnHooksOnScreen('w1:p1', beside, four)).toBe(false)
  // Ours have a hash that may be Codex's own: three others could be the ones it asks about.
  const file = join(mine, 'hooks.json')
  writeFileSync(join(mine, 'config.toml'), states([`${file}:stop:0:0`], other))
  expect(ownCodexHooksWaiting(mine)).toBe(0)
  const unsure = codexAt(2)
  expect(await trustOwnHooksOnScreen('w1:p1', mine, unsure)).toBe(false)
  // Ours are trusted: whatever it asks about is not ours.
  const trusted = home()
  trustOwnCodexHooks(trusted)
  const theirs = codexAt(3)
  expect(await trustOwnHooksOnScreen('w1:p1', trusted, theirs)).toBe(false)
  expect([more.keys, four.keys, unsure.keys, theirs.keys]).toEqual([[], [], [], []])
})

test('a screen that changed before the key gets none', async () => {
  const dir = home({ config: LOCKED_CONFIG })
  for (const next of [
    '› Ask Codex to do anything',
    hooksQuestion(4, 2),
    hooksQuestion(3, 2).replace('enter confirm', ''),
  ]) {
    const codex = codexAt(3, [hooksQuestion(3, 1), next])
    expect(await trustOwnHooksOnScreen('w1:p1', dir, codex)).toBe(false)
    expect(codex.keys).toEqual(['down'])
  }
})

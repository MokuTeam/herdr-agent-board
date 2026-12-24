// `board doctor`'s line per installed agent (#711): which board skills are there and whether they are
// this copy's. Only in a temp home.
import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentSkills } from '../../src/adapters/skill-facts.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { agentSkillChecks } from '../../src/core/setup.ts'
import { root } from '../support/sandbox.ts'

function put(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const shipped = (name: string): string => readFileSync(join(root, 'skills', name, 'SKILL.md'), 'utf8')
const HOOKS = JSON.stringify({
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: '"bun" "/x/agent-board/src/entrypoints/hook.ts"' }] }],
  },
})

function home() {
  const dir = mkdtempSync(join(tmpdir(), 'board-skill-facts-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const claude = join(dir, '.claude')
  const agy = join(dir, '.gemini', 'config')
  const codex = join(dir, '.codex')
  const skill = (at: string, name: string, text = shipped(name)): void =>
    put(join(at, 'skills', name, 'SKILL.md'), text)
  const checks = (threads: boolean, codexHome: string | null = null) =>
    agentSkillChecks(
      agentSkills({
        profiles: [{ id: 'default', title: 'Default', dir: claude }],
        threads,
        codexHome,
        root,
        home: dir,
        env: {},
      }),
      translator('en'),
    )
  return { dir, claude, agy, codex, skill, checks }
}

test('no agent the board is installed for: no line', () => {
  const h = home()
  put(join(h.claude, 'settings.json'), '{}')
  put(join(h.agy, 'hooks.json'), '{"herdr":{}}')
  put(join(h.codex, 'hooks.json'), '{}')
  expect(h.checks(true)).toEqual([])
})

test('Claude and agy: current, older, missing and foreign copies by name, the install to run', () => {
  const h = home()
  put(join(h.claude, 'settings.json'), HOOKS)
  put(join(h.agy, 'hooks.json'), '{"agent-board":{}}')
  h.skill(h.claude, 'herdr-agents')
  h.skill(h.claude, 'agent-board-team')
  h.skill(h.agy, 'herdr-agents', `${shipped('herdr-agents')}old\n`)
  h.skill(h.agy, 'agent-board-team', '---\nname: agent-board-team\n---\nmine\n')
  expect(h.checks(false)).toEqual([
    {
      id: 'skills:claude:default',
      level: 'ok',
      title: 'Board skills for Claude Code',
      detail: 'current: herdr-agents, agent-board-team',
      fix: '',
      code: '',
    },
    {
      id: 'skills:agy',
      level: 'warn',
      title: 'Board skills for Antigravity CLI',
      detail: "an older copy: herdr-agents; not the board's: agent-board-team",
      fix: 'In the plugin’s folder, run:',
      code: 'bun src/entrypoints/install.ts --agy',
    },
  ])
  // Threads on here (config.json's or the master's): their skill is missed.
  const [claude] = h.checks(true)
  expect([claude?.level, claude?.detail]).toEqual([
    'warn',
    'current: herdr-agents, agent-board-team; missing: agent-board-threads',
  ])
  // Off, with a copy still there: told, not asked for.
  h.skill(h.claude, 'agent-board-threads')
  expect(h.checks(false)[0]?.detail).toBe('current: herdr-agents, agent-board-team, agent-board-threads')
})

test('Codex: a home of its own is asked for its two skills, the plain one for none', () => {
  const h = home()
  const own = join(h.dir, 'Codex дом')
  const codexHooks = '{"hooks":{"Stop":[{"hooks":[{"command":"bun /x/src/entrypoints/codex-hook.ts"}]}]}}'
  put(join(h.codex, 'hooks.json'), codexHooks)
  put(join(own, 'hooks.json'), codexHooks)
  h.skill(own, 'agent-board-threads')
  const [plain, dedicated] = h.checks(true, own)
  expect([plain?.level, plain?.title]).toEqual(['ok', `Board skills for Codex (${h.codex})`])
  expect(plain?.detail).toStartWith('none:')
  expect([dedicated?.level, dedicated?.detail, dedicated?.code]).toEqual([
    'warn',
    'current: agent-board-threads; missing: herdr-agents',
    `bun src/entrypoints/install.ts --codex --codex-home "${own}"`,
  ])
  // Made for a master: the command keeps its rules, or the next update takes the home for a plain one.
  put(join(own, 'rules', 'agent-board.rules'), '# written by install.ts --codex-master\n')
  expect(h.checks(true, own)[1]?.code).toBe(
    `bun src/entrypoints/install.ts --codex --codex-home "${own}" --codex-master`,
  )
})

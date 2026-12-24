import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installSkill } from '../../src/adapters/agents-skill.ts'
import { prepareCodexHome } from '../../src/adapters/codex-dedicated.ts'
import { createCodexHome } from '../../src/adapters/codex-home.ts'

const GLOBAL = '01a15a8a-bd97-7701-a7f7-401e4bec3147'
const OWN = '01a15a8a-bd97-7701-a7f7-401e4bec3148'
const dirs: string[] = []
const saved = process.env.APPDATA
afterEach(() => {
  if (saved === undefined) delete process.env.APPDATA
  else process.env.APPDATA = saved
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function rollout(root: string, id: string): void {
  const day = join(root, 'sessions', '2026', '10', '20')
  mkdirSync(day, { recursive: true })
  const line = (type: string, payload: unknown) => JSON.stringify({ timestamp: '2026-10-20T08:00:00Z', type, payload })
  writeFileSync(
    join(day, `rollout-2026-10-20T08-00-00-${id}.jsonl`),
    `${line('session_meta', { id, cwd: '/work/Дом 100%' })}\n`,
  )
}

function boxWith(config: unknown | ((own: string) => unknown)) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-dedicated-'))
  dirs.push(dir)
  process.env.APPDATA = join(dir, 'config')
  const own = join(dir, 'herdr codex')
  const file = join(dir, 'config/herdr/plugins/config/agent-board/config.json')
  const value = typeof config === 'function' ? config(own) : config
  if (value !== undefined) {
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  return { dir, global: join(dir, '.codex'), own }
}

test('rollouts of the dedicated Codex home are found beside the global one when config.json names it', async () => {
  const b = boxWith((own: string) => ({ codexHome: own }))
  rollout(b.global, GLOBAL)
  rollout(b.own, OWN)
  const home = createCodexHome(b.global)
  expect(await home.cwdOf(OWN)).toBe('/work/Дом 100%')
  expect(await home.cwdOf(GLOBAL)).toBe('/work/Дом 100%')
})

test('without codexHome in config.json the dedicated folder is not looked in', async () => {
  for (const config of [undefined, {}, { codexHome: '' }, { codexHome: 5 }]) {
    const b = boxWith(config)
    rollout(b.global, GLOBAL)
    rollout(b.own, OWN)
    const home = createCodexHome(b.global)
    expect(await home.cwdOf(GLOBAL)).toBe('/work/Дом 100%')
    expect(await home.cwdOf(OWN)).toBeNull()
  }
})

test('prepareCodexHome links what is shared, never replaces, and keeps skills a real folder', () => {
  const b = boxWith(undefined)
  mkdirSync(join(b.global, 'skills/mine'), { recursive: true })
  mkdirSync(join(b.global, 'rules'), { recursive: true })
  writeFileSync(join(b.global, 'rules/default.rules'), 'R')
  writeFileSync(join(b.global, 'auth.json'), 'A')
  writeFileSync(join(b.global, 'config.toml'), 'C')
  mkdirSync(join(b.own), { recursive: true })
  writeFileSync(join(b.own, 'config.toml'), 'own copy')
  const out = prepareCodexHome(b.own, b.global)
  expect(out.failed).toEqual([])
  expect(out.linked.sort()).toEqual(['auth.json', join('rules', 'default.rules'), join('skills', 'mine')])
  expect(readFileSync(join(b.own, 'config.toml'), 'utf8')).toBe('own copy')
  expect(lstatSync(join(b.own, 'auth.json')).isSymbolicLink()).toBe(true)
  expect(lstatSync(join(b.own, 'skills')).isSymbolicLink()).toBe(false)
  expect(prepareCodexHome(b.own, b.global).linked).toEqual([])
  expect(readFileSync(join(b.own, 'rules', 'agent-board.rules'), 'utf8')).toContain('prefix_rule(pattern=["board"]')
  expect(lstatSync(join(b.own, 'rules')).isSymbolicLink()).toBe(false)
  expect(() => prepareCodexHome(b.global, b.global)).toThrow('is the global one')
})

test('prepareCodexHome: the master rule for herdr agent only with master, and only the four commands', () => {
  const b = boxWith(() => ({}))
  const rules = join(b.own, 'rules/agent-board.rules')
  prepareCodexHome(b.own, b.global)
  expect(readFileSync(rules, 'utf8')).not.toContain('"herdr"')
  prepareCodexHome(b.own, b.global, { master: true })
  const master = readFileSync(rules, 'utf8')
  expect(master).toContain('prefix_rule(pattern=["board"], decision="allow")')
  expect(master).toContain(
    'prefix_rule(pattern=["herdr", "agent", ["prompt", "read", "list", "get"]], decision="allow")',
  )
  expect(master).not.toMatch(/send-keys|"pane"|"tab"|server/)
  prepareCodexHome(b.own, b.global, { master: true })
  expect(readFileSync(rules, 'utf8')).toBe(master)
  // Installed again without the option, the file is the default one.
  prepareCodexHome(b.own, b.global)
  expect(readFileSync(rules, 'utf8')).not.toContain('"herdr"')
})

// The board's own files in the dedicated home never go through a link into the global one (#1538).
const MARK = '<!-- agent-board: installed by the install action -->\n'
const SKILLS = ['herdr-agents', 'agent-board-threads']
const RULES = join('rules', 'agent-board.rules')
const isLink = (...path: string[]) => lstatSync(join(...path)).isSymbolicLink()
const put = (file: string, text: string) => {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
}
/** What install.ts --codex-home does with these folders. */
function install(own: string, global: string, master = false) {
  const out = prepareCodexHome(own, global, { master })
  for (const name of SKILLS) installSkill(own, `${MARK}new ${name}\n`, name)
  return out
}
/** Every file under `dir` with its text, links followed by none. */
function filesOf(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  return Object.fromEntries(
    files.map(e => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), 'utf8')]),
  )
}

test("the board's rules and skills in the global folder stay as they are; the dedicated home has its own", () => {
  const b = boxWith(undefined)
  put(join(b.global, 'auth.json'), 'A')
  put(join(b.global, 'config.toml'), 'C')
  put(join(b.global, 'rules/default.rules'), 'D')
  put(join(b.global, RULES), 'by hand\n')
  put(join(b.global, 'skills/mine/SKILL.md'), 'M')
  for (const name of SKILLS) put(join(b.global, 'skills', name, 'SKILL.md'), `${MARK}old\n`)
  const before = filesOf(b.global)
  for (const master of [false, true, true, false]) {
    const out = install(b.own, b.global, master)
    expect(filesOf(b.global)).toEqual(before)
    expect(out).toMatchObject({ failed: [], unlinked: [] })
    expect(isLink(b.own, RULES)).toBe(false)
    expect(readFileSync(join(b.own, RULES), 'utf8').includes('"herdr"')).toBe(master)
    for (const name of SKILLS) {
      expect(isLink(b.own, 'skills', name)).toBe(false)
      expect(readFileSync(join(b.own, 'skills', name, 'SKILL.md'), 'utf8')).toBe(`${MARK}new ${name}\n`)
    }
    for (const shared of ['auth.json', 'config.toml', 'rules/default.rules', 'skills/mine'])
      expect(isLink(b.own, shared)).toBe(true)
  }
})

test('a link of an earlier install gives way to a file of its own, also one that leads nowhere', () => {
  for (const there of [true, false]) {
    const b = boxWith(undefined)
    const names = [RULES, ...SKILLS.map(name => join('skills', name))]
    if (there) {
      put(join(b.global, RULES), 'an earlier install wrote here\n')
      for (const name of SKILLS) put(join(b.global, 'skills', name, 'SKILL.md'), `${MARK}old\n`)
    } else for (const folder of ['rules', 'skills']) mkdirSync(join(b.global, folder), { recursive: true })
    for (const folder of ['rules', 'skills']) mkdirSync(join(b.own, folder), { recursive: true })
    for (const name of names) symlinkSync(join(b.global, name), join(b.own, name))
    const before = filesOf(b.global)
    const out = install(b.own, b.global, true)
    expect(filesOf(b.global)).toEqual(before)
    expect(out.unlinked).toEqual(names)
    for (const name of names) expect(isLink(b.own, name)).toBe(false)
    expect(readFileSync(join(b.own, RULES), 'utf8')).toContain('"herdr"')
    expect(install(b.own, b.global, true).unlinked).toEqual([])
  }
})

test('a rules or skills folder linked whole becomes a real one with a link per entry', () => {
  const b = boxWith(undefined)
  put(join(b.global, 'rules/default.rules'), 'D')
  put(join(b.global, 'skills/mine/SKILL.md'), 'M')
  mkdirSync(b.own)
  for (const folder of ['rules', 'skills']) symlinkSync(join(b.global, folder), join(b.own, folder))
  const before = filesOf(b.global)
  const out = install(b.own, b.global)
  expect(filesOf(b.global)).toEqual(before)
  expect(out.unlinked.sort()).toEqual(['rules', 'skills'])
  expect(out.linked.sort()).toEqual([join('rules', 'default.rules'), join('skills', 'mine')])
})

test('a rules or skills folder linked whole to one that is gone becomes a real one, and the other keeps working (#1538)', () => {
  for (const [gone, there] of [
    ['rules', 'skills'],
    ['skills', 'rules'],
  ] as const) {
    const b = boxWith(undefined)
    put(join(b.global, 'rules/default.rules'), 'D')
    put(join(b.global, 'skills/mine/SKILL.md'), 'M')
    mkdirSync(b.own)
    for (const folder of ['rules', 'skills']) symlinkSync(join(b.global, folder), join(b.own, folder))
    rmSync(join(b.global, gone), { recursive: true })
    const before = filesOf(b.global)
    expect(install(b.own, b.global).unlinked.sort()).toEqual(['rules', 'skills'])
    expect(filesOf(b.global)).toEqual(before)
    expect(existsSync(join(b.global, gone))).toBe(false)
    for (const folder of [gone, there]) expect(isLink(b.own, folder)).toBe(false)
    expect(isLink(b.own, there, there === 'skills' ? 'mine' : 'default.rules')).toBe(true)
    expect(readFileSync(join(b.own, RULES), 'utf8')).toContain('"board"')
    for (const name of SKILLS)
      expect(readFileSync(join(b.own, 'skills', name, 'SKILL.md'), 'utf8')).toBe(`${MARK}new ${name}\n`)
    expect(install(b.own, b.global).unlinked).toEqual([])
  }
})

test("someone else's skill of a board name stays linked and is left alone", () => {
  const b = boxWith(undefined)
  put(join(b.global, 'skills/herdr-agents/SKILL.md'), '# mine\n')
  for (let n = 0; n < 2; n++) {
    install(b.own, b.global)
    expect(isLink(b.own, 'skills/herdr-agents')).toBe(true)
    expect(readFileSync(join(b.global, 'skills/herdr-agents/SKILL.md'), 'utf8')).toBe('# mine\n')
  }
})

test('the global folder under another spelling is still the global one: refused, nothing written', () => {
  const b = boxWith(undefined)
  put(join(b.global, 'auth.json'), 'A')
  symlinkSync(b.global, b.own)
  for (const dir of [b.global, `${b.global}/`, b.own])
    expect(() => prepareCodexHome(dir, b.global)).toThrow('is the global one')
  expect(readdirSync(b.global)).toEqual(['auth.json'])
})

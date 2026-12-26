import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CallerFacts, closedCaller, hasClosedProfile, visibleItems } from '../../src/core/closed-view.ts'
import type { Item } from '../../src/core/types.ts'
import { LINE_KINDS } from '../../src/services/closed-veil.ts'

const profiles = [
  { id: 'default', title: 'Default', dir: '/h/.claude', color: 'indigo', hidden: false },
  { id: 'work', title: 'Work', dir: '/h/.claude-work', color: 'teal', hidden: false, closed: true },
]
const caller = (over: Partial<CallerFacts>): ReturnType<typeof closedCaller> =>
  closedCaller({ profiles, env: {}, home: '/h', platform: 'linux', card: null, agent: null, ...over })
const claude = { CLAUDE_CODE_SESSION_ID: 'x' }

test('#1642 only config.json closes a profile', () => {
  expect(hasClosedProfile({ profiles })).toBe(true)
  expect(hasClosedProfile({ profiles: [profiles[0]] })).toBe(false)
  expect(hasClosedProfile(null)).toBe(false)
  expect(closedCaller({ profiles: [profiles[0] as never], env: claude, home: '/h', card: null, agent: null })).toBe(
    false,
  )
})

test('#1642 who is a closed caller', () => {
  const work = { profile: 'work' }
  const unknown = { profile: null }
  // The folder of the process, of the card, or of a process it came from.
  expect(caller({ env: { ...claude, CLAUDE_CONFIG_DIR: '/h/.claude-work' } })).toEqual(work)
  expect(caller({ env: claude, card: { profileDir: '/h/.claude-work' } })).toEqual(work)
  expect(caller({ ancestorDirs: ['/h/.claude-work'] })).toEqual(work)
  // A closed folder closes even an agent the board knows.
  expect(caller({ agent: 'codex', card: { profileDir: '/h/.claude-work' } })).toEqual(work)
  // Open: its own profile is known and not closed.
  expect(caller({ env: claude })).toBe(false)
  expect(caller({ env: claude, card: { profileDir: '/h/.claude' } })).toBe(false)
  // A Claude session in a folder no profile has is closed, not the owner.
  expect(caller({ env: { ...claude, CLAUDE_CONFIG_DIR: '/elsewhere' } })).toEqual(unknown)
  expect(caller({ env: claude, card: { profile: 'gone' } })).toEqual(unknown)
  // The owner's terminal and the other agents are as before.
  expect(caller({})).toBe(false)
  expect(caller({ agent: 'codex' })).toBe(false)
  expect(caller({ agent: 'agy', viaMcp: true })).toBe(false)
  // Through the MCP server nobody is the owner, and the server's own CLAUDECODE says nothing.
  expect(caller({ viaMcp: true, env: { CLAUDECODE: '1' } })).toEqual(unknown)
  expect(caller({ viaMcp: true, env: claude, card: { profileDir: '/h/.claude' } })).toBe(false)
})

test('#1642 a closed session sees itself and its profile, with no other lane named', () => {
  const item = (key: string, profile: string | null, category: string) =>
    ({ key, profile, category, subLane: 's' }) as unknown as Item
  const items = [item('me', 'work', 'mine'), item('mate', 'work', 'secret'), item('other', 'default', 'mine')]
  const seen = visibleItems({ self: 'me', profile: 'work', lane: 'mine' }, items)
  expect(seen.map(i => [i.key, i.category, i.subLane])).toEqual([
    ['me', 'mine', 's'],
    ['mate', '', undefined],
  ])
  // With its profile not known it sees only itself.
  expect(visibleItems({ self: 'me', profile: null, lane: null }, items).map(i => i.key)).toEqual(['me'])
})

test('#1642 a renamed folder on the card gives way to the open profile the parent is registered in', () => {
  const card = { profileDir: '/h/.claude-renamed' }
  expect(caller({ env: claude, card, ancestorDirs: ['/h/.claude'] })).toBe(false)
  expect(caller({ env: claude, card })).toEqual({ profile: null })
  expect(caller({ env: claude, card, ancestorDirs: ['/h/.claude-work'] })).toEqual({ profile: 'work' })
})

test('#1642 every kind of line the board schedules says what a closed session gets of it', async () => {
  const root = join(import.meta.dir, '../..')
  // `by` in these files that is no line's kind: who did an edit, a sleep, a page's action.
  const notLines = new Set(['cli', 'default', 'import', 'owner'])
  const found = new Set<string>()
  for (const path of new Bun.Glob('src/**/*.ts').scanSync(root)) {
    const text = readFileSync(join(root, path), 'utf8')
    if (!/\b(addEntry|holdEntry|schedule\.add)\b/.test(text) && !/_BY = '/.test(text)) continue
    for (const m of text.matchAll(/(?:\bby: |_BY = )'([a-z-]+)'/g)) found.add(m[1] as string)
  }
  expect([...found].filter(by => !(by in LINE_KINDS) && !notLines.has(by)).sort()).toEqual([])
})

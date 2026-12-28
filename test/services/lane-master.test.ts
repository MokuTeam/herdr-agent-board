import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isProjectMaster, manuallyMarked, writeCard } from '../../src/adapters/cards.ts'
import { configFile, editCategories, loadConfig, rekeyLaneMasters } from '../../src/adapters/config-file.ts'
import { configDir } from '../../src/adapters/paths.ts'
import { listEntries } from '../../src/adapters/schedule-store.ts'
import type { Item } from '../../src/core/types.ts'
import { queueLane, runLaneMaster } from '../../src/services/lane-master.ts'
import { isolatedHome } from '../support/env.ts'

test('category editing persists roles independently of Team and sends one notice per master', () => {
  isolatedHome()
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(
    configFile(),
    JSON.stringify({ categories: [{ id: 'atlas', paths: [], color: 'blue', title: 'Atlas', alwaysShow: true }] }),
  )
  const all = ['a', 'b', 'c', 'd'].map(
    key => ({ key, name: key, session: key, agent: 'claude', pane: `p${key}`, status: 'idle' }) as Item,
  )
  const run = (by: string, ...args: string[]) => runLaneMaster(['atlas', ...args], by, all)
  expect(run('a', '--master', 'b', '--backup', 'c').code).toBe(0)
  expect(run('a', '--master', 'd').code).toBe(1)
  expect(run('c', '--master', 'd').code).toBe(0)
  expect(
    listEntries()
      .map(e => e.key)
      .sort(),
  ).toEqual(['b', 'b', 'd'])
  expect(loadConfig().categories[0]).toMatchObject({
    alwaysShow: true,
    laneMaster: { master: 'd', backup: 'c', by: 'c' },
  })
  expect(editCategories({ op: 'update', id: 'atlas', alwaysShow: false }).ok).toBe(true)
  expect(loadConfig().categories[0]?.laneMaster?.master).toBe('d')
  expect(manuallyMarked('d')).toBe(false)
  expect(isProjectMaster('d')).toBe(true)
  expect(isProjectMaster('c')).toBe(true)
  expect(isProjectMaster('b')).toBe(false)
  writeCard('b', { teamMaster: true })
  expect(isProjectMaster('b')).toBe(true)
  expect(queueLane('atlas', 'hello', 'a', all, '', new Set(), false).code).toBe(0)
  expect(
    listEntries()
      .filter(e => e.text === 'hello')
      .map(e => e.key),
  ).toEqual(['d'])
  rekeyLaneMasters('c', '@desk:new')
  expect(loadConfig().categories[0]?.laneMaster?.backup).toBe('@desk:new')
  expect(run('a', '--master', '-', '--backup', '-', '--force').out[0]).toContain('--force')
  expect(isProjectMaster('d')).toBe(false)
})

test('review: no notices to the actor or for backup-only edits', () => {
  isolatedHome()
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(
    configFile(),
    JSON.stringify({ categories: [{ id: 'atlas', paths: [], color: 'blue', title: 'Atlas' }] }),
  )
  const all = ['a', 'b', 'c'].map(
    key => ({ key, name: key, session: key, agent: 'claude', pane: `p${key}`, status: 'idle' }) as Item,
  )
  for (const args of [
    ['--master', 'a'],
    ['--backup', 'b'],
    ['--master', 'c'],
  ])
    expect(runLaneMaster(['atlas', ...args], 'a', all).code).toBe(0)
  expect(listEntries().map(e => e.key)).toEqual(['c'])
})

test('review: confirmed archival or removal uses the backup without a grace period', async () => {
  isolatedHome()
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(
    configFile(),
    JSON.stringify({
      categories: [
        { id: 'atlas', paths: [], color: 'blue', laneMaster: { master: 'gone', backup: 'b', by: 'owner', at: 1 } },
      ],
    }),
  )
  const all = ['author', 'b'].map(
    key => ({ key, name: key, session: key, agent: 'claude', pane: `p${key}`, status: 'idle' }) as Item,
  )
  const { updateArchived, logArchive } = await import('../../src/adapters/archive-store.ts')
  updateArchived('gone', () => ({
    key: 'gone',
    session: 'gone',
    name: 'Gone',
    autoName: '',
    category: 'atlas',
    cwd: '',
    workspace: '',
    workspaceId: '',
    pane: '',
    tab: '',
    note: '',
    title: '',
    sleeping: false,
    activity: 0,
    archivedAt: 1,
    by: 'user',
    state: 'archived',
    closeAt: 1,
    held: [],
  }))
  const send = () => queueLane('atlas', 'hello', 'author', all, '', new Set(), false)
  expect(send().out[0]).toContain('backup')
  updateArchived('gone', () => null)
  logArchive({ key: 'gone', result: 'removed', at: Date.now(), name: 'Gone' })
  expect(send().out[0]).toContain('backup')
  expect(listEntries().map(e => e.key)).toEqual(['b', 'b'])
})

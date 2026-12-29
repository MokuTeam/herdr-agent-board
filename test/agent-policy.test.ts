import { expect, test } from 'bun:test'
import { blocked, resumeArgs, scope } from '../src/core/agent-policy.ts'
import { normalizeConfig } from '../src/core/categories.ts'
import { parseArgs } from '../src/core/launch/spawn-args.ts'
import { mergeProfiles, profileSet } from '../src/core/profiles.ts'
import type { Item } from '../src/core/types.ts'
import { send, wake } from '../src/services/actions.ts'
import type { Deps } from '../src/services/deps.ts'
import { createLaunches } from '../src/services/launch/launches.ts'
import { findNotifyTarget } from '../src/services/work-threads.ts'

const codexOnly = {
  isolatedDevice: 'mac',
  isolatedProfile: 'private',
  resume: ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
}
const args = ['--name', 'Имя % 1', '--cwd', '/work here']
test('restricted default and explicit starts', () => {
  const opts = { codexOnly, subLanes: () => false }
  expect(parseArgs(args, opts)).toMatchObject({ agent: 'codex', model: 'gpt-6.3-astra', effort: 'low' })
  for (const agent of ['claude', 'agy', 'pi'])
    expect(() => parseArgs([...args, '--agent', agent], opts)).toThrow(/Codex/)
  expect(parseArgs([...args, '--profile', 'private', '--lane', 'private'], opts)).toEqual(
    parseArgs([...args, '--profile', 'private', '--lane', 'private']),
  )
  expect(parseArgs(args)).not.toHaveProperty('agent')
})
test('no delivery or wake before identity checks', async () => {
  const deps = { cfg: { codexOnly } } as unknown as Deps
  for (const agent of ['claude', 'agy', 'pi', undefined]) {
    const i = { agent, category: 'private', profile: 'default', key: 'pane-12', sleeping: true } as Item
    for (const r of [await send(deps, i, 'private'), await wake(deps, i)])
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('Codex') })
  }
})

test('resume override only for the configured id', () => {
  const sid = codexOnly.resume[0] ?? ''
  expect(resumeArgs(codexOnly, sid.toUpperCase())).toEqual([
    '--model',
    'gpt-6.3-astra',
    '-c',
    'model_reasoning_effort=low',
    'resume',
    sid,
  ])
  for (const other of ['bbbbbbbb-cccc-dddd-eeee-aaaaaaaaaaaa', 'cccccccc-dddd-eeee-aaaa-bbbbbbbbbbbb'])
    expect(resumeArgs(codexOnly, other)).toEqual(['resume', other])
  expect(resumeArgs(undefined, sid)).toEqual(['resume', sid])
  const identity = { profile: 'private', closed: true, category: 'private', key: 'sid' }
  const cfg = normalizeConfig({ codexOnly, node: { id: 'mac' }, profiles: [{ id: 'private', closed: true }] })
  const policy = scope(cfg)
  expect(blocked(policy, 'claude', identity)).toBe(false)
  for (const stale of [
    { category: 'elsewhere' },
    { closed: false },
    { profile: 'elsewhere' },
    { device: 'other' },
    { key: '@other:sid' },
    { category: undefined },
  ])
    expect(blocked(policy, 'claude', { ...identity, ...stale })).toBe(true)
  expect(blocked(scope({ ...cfg, profiles: [] }), 'claude', identity)).toBe(true)
  expect(blocked(scope({ ...cfg, node: { id: 'elsewhere' } }), 'claude', identity)).toBe(true)
  expect(blocked(codexOnly, 'claude', identity)).toBe(true)
  expect(blocked(policy, 'agy', identity)).toBe(true)
})
test('notify reports unavailable, even with a Codex-like label', () => {
  const items = [{ key: 'pane-12', name: 'Codex', agent: 'claude', profile: 'default', pane: '12', status: 'done' }]
  expect(findNotifyTarget(items, 'Codex', '', codexOnly)?.unavailable).toBe(true)
  expect(findNotifyTarget(items, 'Codex')?.unavailable).toBeUndefined()
})
test('server placement requires both the isolated profile and lane for Claude', async () => {
  const cfg = normalizeConfig({
    codexOnly,
    node: { id: 'mac' },
    profiles: [{ id: 'private', closed: true }],
    launch: { codex: ['codex'] },
    categories: [
      { id: 'atlas', title: 'Atlas' },
      { id: 'private', title: 'Private' },
    ],
  })
  const profiles = profileSet(mergeProfiles([], [], process.cwd()).list, process.cwd())
  profiles.list.push({
    id: 'private',
    closed: true,
    title: 'Private',
    dir: process.cwd(),
    hidden: false,
    color: 'blue',
  })
  const deps = { cfg, profiles: () => profiles, log: () => {} } as unknown as Deps
  const taken: unknown[] = []
  const placer = {
    take: (l: unknown) => {
      taken.push(l)
    },
    cancel: () => {},
    shown: () => false,
    observe: () => {},
  }
  const launches = createLaunches({ deps, placer: () => placer })
  const body = {
    name: 'Проверка',
    cwd: process.cwd(),
    category: 'atlas',
    workspace: { id: 'wA', label: 'Alpha' },
    message: 'test',
  }
  for (const agent of ['agy', 'claude', 'pi']) expect((await launches.start({ ...body, agent })).ok).toBe(false)
  const result = await launches.start(body)
  expect(result).toMatchObject({ ok: true })
  expect(taken).toHaveLength(1)
  expect(taken[0]).toMatchObject({ agent: 'codex', model: 'gpt-6.3-astra', effort: 'low' })

  const isolated = { ...body, agent: 'claude', profile: 'private' }
  expect((await launches.start(isolated)).ok).toBe(false)
  expect((await launches.start({ ...isolated, category: 'private' })).ok).toBe(true)
  expect(taken[1]).toMatchObject({ agent: 'claude', profile: 'private', category: 'private' })
})

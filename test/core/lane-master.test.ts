import { expect, test } from 'bun:test'
import { parseSendArgs, planSend, targetsOf } from '../../src/core/agent-send.ts'
import { assignment, changeMaster, lanePlan, routeAction } from '../../src/core/lane-master.ts'
import { remapAssignments } from '../../src/core/lane-roles.ts'
import type { Category, Item } from '../../src/core/types.ts'

const item = (key: string, name = key, more: Partial<Item> = {}) =>
  ({ key, name, session: key, pane: `p${key}`, category: 'atlas', agent: 'claude', status: 'idle', ...more }) as Item
const items = [item('a', 'First'), item('b', 'Stand by'), item('x', 'atlas'), item('author')]
const cats = (): Category[] => [{ id: 'atlas', color: 'blue', paths: [], subLanes: [{ id: 'art' }] }]
test('the explicit lane does not capture session names, pane keys, paths or Team addresses', () => {
  expect(parseSendArgs(['--lane', 'atlas', '--', 'hello'])).toEqual({
    lane: true,
    to: 'atlas',
    message: 'hello',
    files: [],
  })
  for (const name of ['atlas', 'pane-w1:p2', 'C:\\My folder\\Работа 50%', '@team.agent']) {
    expect(parseSendArgs([name, '--', 'hi'])).toEqual({ to: name, message: 'hi', files: [] })
  }
  const normal = planSend({
    targets: targetsOf(items),
    to: 'atlas',
    message: 'hi',
    from: { key: 'author', name: 'Author', device: null },
    own: '',
    now: 1,
  })
  expect('target' in normal && normal.target.key).toBe('x')
})
test('authority is checked on both roles, a sub-lane inherits, force and clearing are recorded', () => {
  const lanes = cats()
  const set = (by: string, lane: string, master: string, force = false) =>
    changeMaster(lanes, lane, { master, backup: 'b', force }, by, items, 12)
  expect(set('author', 'atlas', 'a').ok).toBe(true)
  expect(assignment(lanes, 'atlas/art')?.master).toBe('a')
  expect(set('x', 'atlas', 'x').ok).toBe(false)
  expect(set('x', 'atlas/art', 'x').ok).toBe(false)
  expect(set('b', 'atlas/art', 'x').ok).toBe(true)
  expect(set('x', 'atlas', 'x', true).ok).toBe(true)
  // Two changes in the same millisecond still have distinct revisions for undo.
  expect(assignment(lanes, 'atlas')).toMatchObject({ master: 'x', backup: 'b', by: 'x', at: 13, forced: true })
  expect(changeMaster(lanes, 'atlas', { master: 'a', expected: 12 }, null, items, 14)).toEqual({
    ok: false,
    error: 'stale',
  })
  expect(changeMaster(lanes, 'atlas', { master: '', backup: '' }, 'b', items, 13).ok).toBe(true)
  expect(assignment(lanes, 'atlas')?.master).toBeUndefined()
  expect(assignment(lanes, 'atlas/art')?.master).toBe('x')
  expect(items.some(i => i.teamMaster)).toBe(false)
})
test('closed profiles cannot assign or learn another lane, only the page may appoint them in their own lane', () => {
  const lanes = cats()
  const closed = item('closed', 'Private', { closed: true })
  const all = [...items, closed]
  const other = item('hidden', 'Hidden Master', { category: 'away' })
  const outside = [...all, other]
  expect(
    lanePlan(
      [{ id: 'away', paths: [], color: 'blue', laneMaster: { master: 'hidden', at: 1, by: 'owner' } }],
      'away',
      'hello',
      'closed',
      outside,
      '',
      new Set(),
      1,
    ),
  ).toEqual({ error: 'Category unavailable to this profile' })
  expect(changeMaster(lanes, 'atlas', { master: 'a', force: true }, 'closed', all, 1).ok).toBe(false)
  expect(changeMaster(lanes, 'atlas', { master: 'closed' }, 'a', all, 1).ok).toBe(false)
  expect(changeMaster(lanes, 'atlas', { master: 'closed' }, null, all, 1).ok).toBe(true)
  expect(
    changeMaster(lanes, 'atlas', { master: 'closed' }, null, [...items, { ...closed, category: 'other' }], 1).ok,
  ).toBe(false)
})
test('one exact destination, no self or name fallback, no backup on uncertainty or mere activity', () => {
  const lanes = cats()
  const plan = (who: string, all = items, offline = new Set<string>()) =>
    lanePlan(lanes, 'atlas', 'hi', who, all, '', offline, 100)
  expect(plan('author')).toHaveProperty('error')
  changeMaster(lanes, 'atlas', { master: 'a', backup: 'b' }, 'x', items, 1)
  expect(plan('a')).toHaveProperty('error')
  expect(plan('author', [...items.filter(i => i.key !== 'a'), item('a', 'First', { sleeping: true })])).toMatchObject({
    entry: { key: 'a' },
  })
  expect(
    plan(
      'author',
      items.filter(i => i.key !== 'a'),
    ),
  ).toMatchObject({ entry: { key: 'a', laneRoute: { missingSince: 100 } } })
  expect(routeAction({ lane: 'atlas', missingSince: 10 }, 'missing', 60009)).toBe('hold')
  expect(routeAction({ lane: 'atlas', missingSince: 10 }, 'missing', 60010)).toBe('backup')
  expect(routeAction({ lane: 'atlas', attempted: true, since: 1 }, 'gone', 700000)).toBe('unknown')
  expect(routeAction({ lane: 'atlas', since: 1 }, 'available', 700000)).toBe('send')
  expect(routeAction({ lane: 'atlas', since: 1 }, 'offline', 600000)).toBe('hold')
  expect(routeAction({ lane: 'atlas', since: 1 }, 'offline', 600001)).toBe('backup')
  expect(routeAction({ lane: 'atlas' }, 'gone', 10)).toBe('backup')
})
test('one key may cover several categories and roles through native and device changes', () => {
  const lanes = cats()
  changeMaster(lanes, 'atlas', { master: 'a', backup: 'b' }, 'x', items, 1)
  changeMaster(lanes, 'atlas/art', { master: 'x', backup: 'a' }, 'a', items, 1)
  expect(remapAssignments(lanes, k => (k === 'a' ? '@desk:new' : k))).toBe(2)
  expect(assignment(lanes, 'atlas')?.master).toBe('@desk:new')
  expect(assignment(lanes, 'atlas/art')?.backup).toBe('@desk:new')
})

test('review: a sub-lane inherits each role separately', () => {
  const lanes = cats()
  changeMaster(lanes, 'atlas', { master: 'a', backup: 'b' }, 'x', items, 1)
  expect(changeMaster(lanes, 'atlas/art', { backup: 'x' }, 'a', items, 2).ok).toBe(true)
  expect(assignment(lanes, 'atlas/art')).toMatchObject({ master: 'a', backup: 'x' })
  expect(lanePlan(lanes, 'atlas/art', 'hello', 'author', items, '', new Set(), 3)).toMatchObject({
    entry: { key: 'a' },
  })
  expect(changeMaster(lanes, 'atlas/art', { master: 'x', backup: '' }, 'a', items, 4).ok).toBe(true)
  expect(assignment(lanes, 'atlas/art')).toMatchObject({ master: 'x', backup: 'b' })
})
test('review: one missing snapshot at enqueue does not bypass the master', () => {
  const lanes = cats()
  changeMaster(lanes, 'atlas', { master: 'a' }, 'x', items, 1)
  expect(
    lanePlan(
      lanes,
      'atlas',
      'hi',
      'author',
      items.filter(i => i.key !== 'a'),
      '',
      new Set(),
      10,
    ),
  ).toMatchObject({ entry: { key: 'a', laneRoute: { missingSince: 10 } } })
})

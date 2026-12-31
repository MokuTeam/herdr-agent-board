import { expect, test } from 'bun:test'
import { categoriesEdited } from '../../src/adapters/config-file.ts'
import { normalizeConfig } from '../../src/core/categories.ts'
import { laneParents } from '../../src/core/lane-tree.ts'

test('visual parents survive rename and rollback without rewriting addresses', () => {
  const categories = [
    { id: 'a', group: 'Old', subLanes: [{ id: 'one', paths: ['/tmp/one'] }], laneMaster: { master: 'left' } },
    { id: 'b', group: 'Other' },
  ]
  const raw = {
    categories: structuredClone(categories),
    subLanes: false,
    laneParents: undefined as undefined | { id: string; title: string; children: string[] }[],
  }
  normalizeConfig(raw)
  expect(raw.laneParents).toBeUndefined()
  expect(categoriesEdited(raw, { op: 'move', id: 'a', group: 'Other', before: null }).ok).toBe(true)
  const id = raw.laneParents?.[0]?.id
  if (!id || !categories[0] || !raw.categories[1]) throw new Error('missing lane or parent')
  expect(categoriesEdited(raw, { op: 'group', from: 'Other', group: 'New' }).ok).toBe(true)
  expect(raw.laneParents).toEqual([{ id, title: 'New', children: ['b', 'a'] }])
  expect(raw.categories[1]).toEqual({ ...categories[0], group: 'New' })
  expect(normalizeConfig({ ...raw, laneParents: undefined }).categories).toEqual(normalizeConfig(raw).categories)
  raw.categories[1].group = 'Legacy edit'
  expect(normalizeConfig(raw).categories[1]?.group).toBe('Legacy edit')
})

test('bad visual relationships never hide cards or turn a parent into an address', () => {
  const a = { id: 'a', group: 'G' }
  const parent = { id: 'parent:1', title: 'G', children: ['a'] }
  for (const invalid of [
    [parent, parent],
    [{ ...parent, parent: 'parent:1' }],
    [{ ...parent, children: ['a', 'parent:1'] }],
    [{ ...parent, children: ['a', 'a'] }],
  ]) {
    expect(laneParents([a], invalid).size).toBe(0)
  }
  expect(laneParents([a, a], [parent]).size).toBe(0)
  expect(laneParents([{ id: 'a' }], [parent]).size).toBe(0)
  expect([...laneParents([a], undefined).values()]).toEqual([{ id: 'legacy:G', title: 'G', children: ['a'] }])
})

test('an initial rename can recover the old named filter without startup migration', () => {
  const raw = { categories: [{ id: 'fern', group: 'Old' }] }
  expect(categoriesEdited(raw, { op: 'group', from: 'Old', group: 'Garden' }).ok).toBe(true)
  expect(raw).toMatchObject({ laneParents: [{ id: 'parent:legacy:Old', title: 'Garden', children: ['fern'] }] })
})

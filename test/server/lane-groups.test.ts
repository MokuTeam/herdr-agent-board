import { expect, test } from 'bun:test'
import { categoriesEdited } from '../../src/adapters/config-file.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import { directoryBody, directoryFor } from '../../src/core/team-directory.ts'
import { nodePair } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'

test('only lanes take a short group title, clearing omits it and leaves routing alone', () => {
  const raw = { categories: [{ id: 'sprout' }] as Record<string, unknown>[] }
  const edit = (op: string, group: unknown) =>
    expect(categoriesEdited(raw, { op, id: 'fern', group, sub: 'bud' }).ok).toBe(true)
  edit('create', '  Garden  ')
  expect(raw.categories[1]?.group).toBe('Garden')
  edit('update', 123)
  expect(raw.categories[1]?.group).toBe('Garden')
  edit('update', 'a'.repeat(50))
  expect(raw.categories[1]?.group).toBe('a'.repeat(40))
  edit('sub-create', 'Ignored')
  edit('sub-update', 'Also ignored')
  edit('update', '   ')
  expect(raw.categories).toEqual([
    { id: 'sprout' },
    { id: 'fern', title: 'fern', color: 'blue', paths: [], subLanes: [{ id: 'bud', title: 'bud' }] },
  ])
})

test('the node takes the group of a shared lane from the main board', async () => {
  const pair = await nodePair({
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: { categories: [{ id: 'fern', title: 'Fern', group: 'Garden', alwaysShow: true }] },
    nodeCfg: () => ({ categories: [{ id: 'fern', title: 'Fern', group: 'Local' }] }),
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('no node')
  const group = async (url: string) =>
    ((await (await fetch(`${url}/api/board`)).json()) as BoardPayload).categories.find(c => c.id === 'fern')?.group
  expect(await group(pair.master.url)).toBe('Garden')
  await until(async () => (await group(node.url)) === 'Garden', 15000)
  const payload = (await (await fetch(`${node.url}/api/board`)).json()) as BoardPayload
  expect(payload.categories.find(c => c.id === 'fern')?.alwaysShow).toBe(true)
}, 30000)

test('a group neither grants access to a service nor goes into the Team directory', () => {
  const ownerServiceLanes = [{ id: 'fern', group: 'Garden' }]
  const wire = (lane: string) =>
    directoryBody(
      directoryFor('peer', {
        off: false,
        handles: { desk: 'desk' },
        peers: { peer: { on: true, lanes: [lane] } },
        sessions: [{ key: 'desk', name: 'Desk', lane: '', ownerServiceLanes }],
      }),
    )
  expect(wire('Garden').agents).toEqual([])
  expect(wire('fern')).toEqual(directoryBody([{ code: 'desk' }]))
})

test('Always show is optional and accepts only a boolean on a category', () => {
  const raw = { categories: [{ id: 'seed' }] as Record<string, unknown>[] }
  const edit = (op: string, alwaysShow: unknown) =>
    expect(categoriesEdited(raw, { op, id: 'fog', sub: 'dew', alwaysShow }).ok).toBe(true)
  edit('create', true)
  expect(raw.categories[1]?.alwaysShow).toBe(true)
  edit('update', 'false')
  edit('sub-create', true)
  edit('sub-update', false)
  expect(raw.categories[1]).toMatchObject({ alwaysShow: true, subLanes: [{ id: 'dew', title: 'dew' }] })
  edit('update', false)
  expect(raw.categories[1]).not.toHaveProperty('alwaysShow')
  edit('update', true)
  expect(raw.categories[1]?.alwaysShow).toBe(true)
})

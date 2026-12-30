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

  // These servers serve fixed payloads. Seed the editable project on the master
  // and prove the node wrote there by renaming the destination on the master.
  const edit = async (url: string, body: unknown) => {
    const reply = await fetch(`${url}/api/categories`, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect([reply.status, await reply.json()]).toEqual([200, { ok: true }])
  }
  await edit(pair.master.url, { op: 'create', id: 'fern', group: 'Garden' })
  await edit(node.url, { op: 'move', id: 'fern', group: 'River', before: null })
  await edit(pair.master.url, { op: 'group', from: 'River', group: 'Lake' })
  await edit(pair.master.url, { op: 'create', id: 'lily', group: 'Pond' })
  await edit(pair.master.url, { op: 'order', ids: ['fern', 'lily'] })
  await edit(node.url, { op: 'top-step', block: 'group:Pond', neighbor: 'group:Lake', direction: -1 })
  await edit(pair.master.url, { op: 'top-step', block: 'group:Pond', neighbor: 'group:Lake', direction: 1 })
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

test('one move edits membership and position, preserving unrelated entries and rejecting a stale anchor', () => {
  const fern = { id: 'fern', group: 'Plants', paths: ['C:\\A B\\Проект 50%'], profile: 'desk' }
  const reed = { id: 'reed', group: 'River' }
  const pond = { id: 'pond', group: 'River' }
  const raw = { categories: [fern, 'keep', reed, pond] }
  const move = { op: 'move', id: 'fern', group: 'River', before: 'pond' }
  expect(categoriesEdited(raw, move)).toEqual({ ok: true })
  expect(raw.categories).toEqual([reed, 'keep', { ...fern, group: 'River' }, pond])
  expect(fern.group).toBe('River')
  const snapshot = structuredClone(raw)
  for (const bad of [
    { before: 'missing' },
    { group: 'Elsewhere' },
    { group: 42 },
    { id: 'gone' },
    { before: 'fern' },
  ]) {
    expect(categoriesEdited(raw, { ...move, ...bad }).ok).toBe(false)
    expect(raw).toEqual(snapshot)
  }
  expect(categoriesEdited(raw, { ...move, group: '', before: null }).ok).toBe(true)
  expect(raw.categories.at(-1)).toBe(fern)
  expect(fern).not.toHaveProperty('group')
})

test('rename and remove update the whole group together, never merging an existing group', () => {
  const raw: { categories: { id: string; group?: string }[] } = {
    categories: [
      { id: 'a', group: 'A' },
      { id: 'b', group: 'B' },
      { id: 'c', group: 'A' },
    ],
  }
  const change = (from: string, group: string) => categoriesEdited(raw, { op: 'group', from, group }).ok
  expect(change('A', 'B')).toBe(false)
  expect(change('A', ' Общее ')).toBe(true)
  expect(raw.categories.map(c => c.group)).toEqual(['Общее', 'B', 'Общее'])
  expect(change('Общее', '')).toBe(true)
  expect(raw.categories).toEqual([{ id: 'a' }, { id: 'b', group: 'B' }, { id: 'c' }])
  expect(change('', 'X')).toBe(false)
})

test('reordering within a group leaves other groups in their slots', () => {
  const a = { id: 'a', group: 'A' },
    b = { id: 'b', group: 'B' },
    c = { id: 'c', group: 'A' }
  const raw = { categories: [a, b, c] }
  expect(categoriesEdited(raw, { op: 'move', id: 'a', group: 'A', before: null }).ok).toBe(true)
  expect(raw.categories).toEqual([c, b, a])
  expect(categoriesEdited(raw, { op: 'move', id: 'a', group: 'A', before: 'c' }).ok).toBe(true)
  expect(raw.categories).toEqual([a, b, c])
})

test('top row moves adjacent groups and single categories as blocks and rejects stale or edge steps', () => {
  const a = { id: 'a', group: 'G1', paths: ['/one'] },
    b = { id: 'b', group: 'G1' },
    c = { id: 'c', group: 'G2' },
    d = { id: 'd', group: 'G2' },
    x = { id: 'x' },
    y = { id: 'y' }
  const raw = { categories: [a, 'keep', c, b, x, d, y] }
  const step = (block: string, neighbor: string, direction: number) =>
    categoriesEdited(raw, { op: 'top-step', block, neighbor, direction }).ok
  const original = structuredClone(raw)
  expect(step('group:G1', 'group:G2', -1)).toBe(false)
  expect(step('category:y', 'category:x', 1)).toBe(false)
  expect(step('group:G2', 'category:y', 1)).toBe(false)
  expect(step('group:G1', 'group:G2', 0)).toBe(false)
  expect(raw).toEqual(original)
  expect(step('group:G2', 'group:G1', -1)).toBe(true)
  expect(raw.categories).toEqual([c, 'keep', d, a, b, x, y])
  expect(step('group:G2', 'group:G1', -1)).toBe(false)
  expect(step('category:x', 'group:G1', -1)).toBe(true)
  expect(raw.categories).toEqual([c, 'keep', d, x, a, b, y])
  expect(step('group:G2', 'group:G1', 1)).toBe(false)
  expect(raw.categories).toEqual([c, 'keep', d, x, a, b, y])
  expect(step('category:x', 'group:G1', 1)).toBe(true)
  expect(step('group:G2', 'group:G1', 1)).toBe(true)
  expect(raw.categories).toEqual([a, 'keep', b, c, d, x, y])
})

test('category directory saves exact roles through a node and refuses a stale undo', async () => {
  const pair = await nodePair({
    masterPanes: () => [],
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: {
      categories: [
        {
          id: 'fern',
          title: 'Fern',
          color: 'blue',
          laneMaster: { master: '@server-1:s-server-1', by: 'owner', at: 7 },
        },
      ],
    },
  })
  const node = pair.nodes[0]
  if (!node) throw new Error('no node')
  const read = async (url: string) => (await (await fetch(`${url}/api/board`)).json()) as BoardPayload
  await until(async () => (await read(node.url)).categories.some(c => c.id === 'fern' && c.laneMaster?.at === 7), 15000)
  const post = async (url: string, body: unknown) =>
    fetch(`${url}/api/categories`, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  expect((await post(pair.master.url, { op: 'create', id: 'fern', title: 'Fern' })).status).toBe(200)
  const change = { op: 'lane-master', id: 'fern', role: 'master', key: '@server-1:s-server-1', expected: 0 }
  const saved = await post(node.url, change)
  expect(saved.status).toBe(200)
  const { at } = (await saved.json()) as { at: number }
  expect(at).toBeGreaterThan(0)
  const stale = await post(pair.master.url, { ...change, key: '' })
  expect(stale.status).toBe(409)
  expect(await stale.json()).toMatchObject({ error: 'stale' })
  expect((await post(node.url, { ...change, key: '', expected: at })).status).toBe(200)
}, 30000)

test('the parent travels with the lane, node edits still use the bare address', async () => {
  const pair = await nodePair({
    env: { BOARD_NODE_SLICES_MS: '200' },
    masterCfg: {
      laneParents: [{ id: 'parent:one', title: 'Garden', children: ['fern'] }],
      categories: [{ id: 'fern', group: 'Garden', title: 'Fern' }],
    },
    nodeCfg: () => ({ categories: [{ id: 'fern', group: 'Local' }, { id: 'here' }] }),
  })
  const node = pair.nodes[0]
  if (!node) throw Error('missing node')
  await until(
    async () =>
      ((await (await fetch(`${node.url}/api/board`)).json()) as BoardPayload).categories.some(
        c => c.id === 'fern' && c.parentId === 'parent:one' && c.group === 'Garden',
      ),
    15000,
  )
  const edit = async (url: string, body: unknown) =>
    (
      await fetch(`${url}/api/categories`, {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status
  expect(await edit(pair.master.url, { op: 'create', id: 'fern', group: 'Garden' })).toBe(200)
  expect(await edit(node.url, { op: 'sub-create', id: 'fern', sub: 'bud' })).toBe(200)
  expect(await edit(pair.master.url, { op: 'sub-update', id: 'fern', sub: 'bud', title: 'Bud' })).toBe(200)
  expect(await edit(node.url, { op: 'sub-create', id: 'here', sub: 'bud' })).toBe(409)
}, 30000)

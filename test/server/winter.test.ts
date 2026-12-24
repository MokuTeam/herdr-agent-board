import { expect, test } from 'bun:test'
import { dispatch } from '../../src/server/http.ts'
import { winterRoutes } from '../../src/server/routes/winter.ts'
import { remoteRefusal } from '../../src/server/streams.ts'
import { isolatedHome } from '../support/env.ts'

const url = new URL('http://127.0.0.1:12999/api/winter')
const ask = (init?: RequestInit) =>
  dispatch(winterRoutes(), new Request(url, init), url, url.pathname, { port: 12999, stale: () => false, token: '' })
const post = (body: unknown, headers: Record<string, string> = { 'x-board': '1' }) =>
  ask({ method: 'POST', headers, body: JSON.stringify(body) })

test('one op in, the whole winter out; the guards of every board write', async () => {
  isolatedHome()
  const op = { op: 'snowman', id: 'left', x: 0.5, r: [30, 22, 15], look: 'a.b' }
  expect((await post(op, {})).status).toBe(403)
  expect((await post(op, { 'x-board': '1', origin: 'https://example.com' })).status).toBe(403)
  expect((await post({ op: 'everything' })).status).toBe(400)
  // Both answers say that this board keeps a tree as well: the page puts none up without it.
  expect(await (await ask()).json()).toMatchObject({ ok: true, tree: true, winter: { snowmen: [] } })
  expect(await (await post(op)).json()).toMatchObject({
    ok: true,
    tree: true,
    winter: { built: 1, snowmen: [{ id: 'left' }] },
  })
  expect(await (await ask()).json()).toMatchObject({ winter: { snowmen: [{ id: 'left', melt: 0 }] } })
})

test('two devices hang at the same moment and each gets both back', async () => {
  isolatedHome()
  await post({ op: 'tree-done', id: 'r-duck', won: ['duck', 'coffee'] })
  const hang = (id: string, from: string) => post({ op: 'tree-hang', id, x: 0.5, y: 0.5, from })
  expect((await post({ op: 'tree-hang', id: 'duck', x: 4, y: 0.5, from: 'desktop' })).status).toBe(400)
  await Promise.all([hang('duck', 'desktop'), hang('coffee', 'phone')])
  expect(await (await ask()).json()).toMatchObject({ winter: { tree: { hung: [{ id: 'duck' }, { id: 'coffee' }] } } })
})

test("away from the computer it is the owner's own logins', nobody else's, in any spelling", () => {
  expect(remoteRefusal('/api/winter', '/api/winter', false, false, true)).toBeNull()
  expect(remoteRefusal('/api/winter', '/api/winter')?.status).toBe(403)
  expect(remoteRefusal('/api/%77inter', '/api/winter')?.status).toBe(403)
})

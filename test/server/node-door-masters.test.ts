// The node's door with a damaged masters.json (#1232): with a good copy, the master's call goes
// through and the file is put back; with none, every call is refused as before and the hello says the
// file is damaged, so the master shows why instead of a plain offline.
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNodeStore, MASTERS_DAMAGED } from '../../src/adapters/node-store.ts'
import { nodeDir } from '../../src/adapters/paths.ts'
import type { Route } from '../../src/server/http.ts'
import { createNodeListener } from '../../src/server/node-listener.ts'
import { unusedPort } from '../support/board-server.ts'
import { isolatedHome } from '../support/env.ts'

async function door(lines: string[]) {
  const store = createNodeStore({ log: line => lines.push(line) })
  const port = await unusedPort()
  // A board route the door lets a master ask (node-switch.test.ts).
  const route: Route = {
    method: 'POST',
    path: /^\/api\/session\/([^/]+)\/switch$/,
    handle: () => Response.json({ ok: true }),
  }
  const listener = createNodeListener({
    cfg: { node: { id: 'laptop', port, listen: 'loopback', tls: false } } as never,
    routes: [route],
    guards: { csrf: () => null, origin: () => null, boardHeader: () => null, ownFiles: () => null } as never,
    hello: () => ({ ok: true }) as never,
    store,
    doorRoutes: [],
    log: () => {},
  })
  await listener.sync()
  const at = (path: string) => fetch(`http://127.0.0.1:${port}${path}`)
  const call = (token: string) =>
    fetch(`http://127.0.0.1:${port}/api/session/k/switch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-board': '1', 'content-type': 'application/json' },
      body: '{}',
    })
  return { listener, at, call }
}

test('masters.json of zeros with a good copy: the door takes the master, the file is put back, the zeros kept aside', async () => {
  isolatedHome()
  const { token } = createNodeStore().add('Office', 'claim')
  const file = join(nodeDir(), 'masters.json')
  const good = readFileSync(file, 'utf8')
  writeFileSync(file, Buffer.alloc(226))
  const lines: string[] = []
  const { listener, at, call } = await door(lines)
  try {
    const res = await call(token)
    expect(res.status).toBe(200)
    expect(readFileSync(file, 'utf8')).toBe(good)
    expect(readdirSync(nodeDir()).filter(n => n.startsWith(MASTERS_DAMAGED))).toHaveLength(1)
    expect(lines).toHaveLength(1)
    const hello = (await (await at('/api/hello')).json()) as { node: Record<string, unknown> }
    expect(hello.node.claimed).toBe(true)
    expect(hello.node.damaged).toBeUndefined()
  } finally {
    await listener.close()
  }
})

test('neither readable: every call refused as before, the hello says claimed and damaged', async () => {
  isolatedHome()
  const { token } = createNodeStore().add('Office', 'claim')
  const file = join(nodeDir(), 'masters.json')
  rmSync(`${file}.good`)
  writeFileSync(file, Buffer.alloc(226))
  const lines: string[] = []
  const { listener, at, call } = await door(lines)
  try {
    const res = await call(token)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'server' })
    const hello = (await (await at('/api/hello')).json()) as { node: Record<string, unknown> }
    expect(hello.node).toMatchObject({ id: 'laptop', claimed: true, damaged: 'masters' })
    expect(hello.node.join).toBeUndefined()
    expect(readFileSync(file)).toEqual(Buffer.alloc(226))
    expect(lines).toEqual([])
  } finally {
    await listener.close()
  }
})

test('a masters.json that reads: the hello is as before, with no damaged field', async () => {
  isolatedHome()
  createNodeStore().add('Office', 'claim')
  const { listener, at } = await door([])
  try {
    const hello = (await (await at('/api/hello')).json()) as { node: Record<string, unknown> }
    expect(hello.node.claimed).toBe(true)
    expect('damaged' in hello.node).toBe(false)
  } finally {
    await listener.close()
  }
})

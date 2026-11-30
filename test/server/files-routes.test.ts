import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from '../../src/core/types.ts'
import { dispatch, type GuardState } from '../../src/server/http.ts'
import { createHtmlTickets, fsRoutes, HTML_CSP } from '../../src/server/routes/fs.ts'
import { createNodeProxy } from '../../src/server/routes/node-proxy.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { serveBoard } from '../support/board-server.ts'
import { sandbox } from '../support/sandbox.ts'

type StatItem = { exists: boolean; dir?: boolean; kind?: string; line: number | null }

test('file API: stat, preview, raw bytes behind the token with ranges, and refusals', async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { error: 'offline' } })
  const files = join(box.dir, 'files')
  mkdirSync(files)
  writeFileSync(join(files, 'pic.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
  writeFileSync(join(files, 'note.txt'), 'hello')
  const { url } = await serveBoard(box)
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-board': '1' }) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  const stat = (await (
    await post('/api/fs/stat', { cwd: files, paths: ['note.txt:3', 'pic.png', 'missing.md', files] })
  ).json()) as { items: StatItem[] }
  assert.deepEqual(
    stat.items.map(i => [i.exists, i.dir ?? null, i.kind ?? null, i.line]),
    [
      [true, false, 'text', 3],
      [true, false, 'image', null],
      [false, null, null, null],
      [true, true, 'dir', null],
    ],
  )
  assert.equal((await post('/api/fs/stat', { paths: [] }, {})).status, 403)

  const note = (await (await post('/api/fs/preview', { path: join(files, 'note.txt') })).json()) as { text: string }
  assert.equal(note.text, 'hello')

  const board = (await (await fetch(`${url}/api/board`)).json()) as { fsToken: string }
  assert.ok(board.fsToken)
  const raw = (token: string) =>
    fetch(`${url}/api/fs/raw?path=${encodeURIComponent(join(files, 'pic.png'))}&t=${token}`)
  assert.equal((await raw('wrong')).status, 403)
  const ok = await raw(board.fsToken)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/png')
  assert.match(ok.headers.get('content-security-policy') ?? '', /sandbox/)
  assert.equal(Buffer.from(await ok.arrayBuffer()).length, 16)
  const part = await fetch(`${url}/api/fs/raw?path=${encodeURIComponent(join(files, 'pic.png'))}&t=${board.fsToken}`, {
    headers: { range: 'bytes=4-7' },
  })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 4-7/16')
  assert.deepEqual([...Buffer.from(await part.arrayBuffer())], [0x0d, 0x0a, 0x1a, 0x0a])
  // Text files never come raw: no page of theirs runs on this origin.
  assert.equal(
    (await fetch(`${url}/api/fs/raw?path=${encodeURIComponent(join(files, 'note.txt'))}&t=${board.fsToken}`)).status,
    404,
  )

  assert.equal((await post('/api/open-url', { url: 'javascript:alert(1)' })).status, 400)
  assert.equal((await post('/api/fs/open', { path: join(files, 'nope.txt') })).status, 404)

  if (process.platform !== 'win32') {
    const winCwd = 'C:\\Projects\\Demo'
    const winAbs = 'C:/Projects/Demo/dist/popup.html'
    const foreignStat = (await (
      await post('/api/fs/stat', { cwd: winCwd, paths: [winAbs, 'dist/popup.html', '/srv/demo/nope.txt'] })
    ).json()) as { items: { raw: string; path: string; name?: string; exists: boolean }[] }
    assert.deepEqual(foreignStat.items, [
      { raw: winAbs, line: null, path: 'C:\\Projects\\Demo\\dist\\popup.html', name: 'popup.html', exists: false },
      {
        raw: 'dist/popup.html',
        line: null,
        path: 'C:\\Projects\\Demo\\dist\\popup.html',
        name: 'popup.html',
        exists: false,
      },
      { raw: '/srv/demo/nope.txt', line: null, path: '/srv/demo/nope.txt', name: 'nope.txt', exists: false },
    ])
    const foreignPreview = (await (await post('/api/fs/preview', { cwd: winCwd, path: winAbs })).json()) as {
      path: string
      exists: boolean
      error?: string
    }
    assert.deepEqual(foreignPreview, {
      path: 'C:\\Projects\\Demo\\dist\\popup.html',
      name: 'popup.html',
      exists: false,
      error: 'missing',
    })
    const foreignOpen = await post('/api/fs/open', { cwd: winCwd, path: winAbs })
    assert.equal(foreignOpen.status, 404)
    assert.equal(
      ((await foreignOpen.json()) as { error: string }).error,
      'Not found: C:\\Projects\\Demo\\dist\\popup.html',
    )
  }
}, 20_000)

test('HTML preview route: single-use expiring tickets, wrong path refused, CSP and sandbox headers, node proxy (#986)', async () => {
  const box = await sandbox()
  box.state({ 'api snapshot': { error: 'offline' } })
  const files = join(box.dir, 'html-files')
  mkdirSync(files)
  const htmlPath = join(files, 'report.html')
  const otherHtmlPath = join(files, 'other.html')
  const notePath = join(files, 'note.txt')
  const hugePath = join(files, 'huge.html')
  writeFileSync(htmlPath, '<!doctype html><html><body><script>window.x=1</script></body></html>')
  writeFileSync(otherHtmlPath, '<p>other</p>')
  writeFileSync(notePath, '<p>not html</p>')
  writeFileSync(hugePath, Array.from({ length: 6000 }, (_, i) => `<p>${i}</p>`).join('\n'))
  const { url } = await serveBoard(box)
  const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-board': '1' }) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  // Unauthenticated ticket minting, non-HTML, missing, and truncated files are refused.
  assert.equal((await post('/api/fs/html', { path: htmlPath }, {})).status, 403)
  assert.equal((await post('/api/fs/html', { path: notePath })).status, 403)
  assert.equal((await post('/api/fs/html', { path: join(files, 'missing.html') })).status, 404)
  assert.equal((await post('/api/fs/html', { path: hugePath })).status, 413)

  // Run token cannot open GET /api/fs/html without a minted ticket.
  const board = (await (await fetch(`${url}/api/board`)).json()) as { fsToken: string }
  assert.equal((await fetch(`${url}/api/fs/html?path=${encodeURIComponent(htmlPath)}&t=${board.fsToken}`)).status, 403)

  // Mint ticket -> serves HTML with strict CSP + sandbox headers -> single use (second fetch refused).
  const minted = (await (await post('/api/fs/html', { path: htmlPath })).json()) as { ticket: string }
  assert.ok(minted.ticket)
  const served = await fetch(`${url}/api/fs/html?ticket=${encodeURIComponent(minted.ticket)}`)
  assert.equal(served.status, 200)
  assert.equal(served.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(served.headers.get('content-security-policy'), HTML_CSP)
  // The header's sandbox applies when the ticket URL is opened outside the frame: never the board's origin.
  assert.match(HTML_CSP, /sandbox allow-scripts allow-popups(;|$)/)
  assert.doesNotMatch(HTML_CSP, /allow-same-origin/)
  assert.equal(served.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(served.headers.get('cache-control'), 'no-store')
  assert.equal(await served.text(), '<!doctype html><html><body><script>window.x=1</script></body></html>')
  assert.equal((await fetch(`${url}/api/fs/html?ticket=${encodeURIComponent(minted.ticket)}`)).status, 403)

  // Wrong path bound to the ticket is refused and consumes the single-use ticket.
  const minted2 = (await (await post('/api/fs/html', { path: htmlPath })).json()) as { ticket: string }
  const wrongPath = await fetch(
    `${url}/api/fs/html?ticket=${encodeURIComponent(minted2.ticket)}&path=${encodeURIComponent(otherHtmlPath)}`,
  )
  assert.equal(wrongPath.status, 403)
  assert.equal((await fetch(`${url}/api/fs/html?ticket=${encodeURIComponent(minted2.ticket)}`)).status, 403)

  // Expiry check with deterministic clock, plus node proxy HTML ticket flow.
  let now = 1000
  const tickets = createHtmlTickets({ ttlMs: 60_000, now: () => now })
  const guards: GuardState = {
    port: 12421,
    origins: ['http://127.0.0.1:12421'],
    token: 'run-tok',
    stale: () => false,
    ownFiles: () => false,
    remote: false,
  }
  const expiredTicket = tickets.mint({ path: htmlPath })
  now += 60_001
  const localRoutes = fsRoutes(tickets)
  const call = async (
    method: string,
    rawPath: string,
    body?: unknown,
    headers: Record<string, string> = {},
    withBoard = true,
  ) => {
    const reqUrl = new URL(`http://127.0.0.1:12421${rawPath}`)
    const req = new Request(reqUrl, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json', ...(withBoard ? { 'x-board': '1' } : {}) } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return dispatch(routes, req, reqUrl, reqUrl.pathname, guards)
  }
  let routes = localRoutes
  const expiredRes = await call('GET', `/api/fs/html?ticket=${encodeURIComponent(expiredTicket)}`)
  assert.equal(expiredRes.status, 403)

  let nodeTruncated = false
  let nodeCalls = 0
  const fakeLink = {
    id: 'win-node',
    state: () => ({ state: 'online' }),
    payload: () => ({ stale: false, fsToken: 'node-tok' }),
    onState: () => () => {},
    async fetch(path: string) {
      nodeCalls++
      if (path === '/api/fs/preview') {
        return new Response(
          JSON.stringify({
            path: 'C:\\Reports\\out.html',
            name: 'out.html',
            exists: true,
            kind: 'html',
            text: '<h1>Node</h1>',
            truncated: nodeTruncated,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    },
  } as unknown as Link
  const cfg = {
    nodes: { id: 'master', devices: { 'win-node': { link: { kind: 'direct', url: 'http://127.0.0.1:12429' } } } },
  } as unknown as Config
  const proxy = createNodeProxy({
    cfg,
    links: { link: id => (id === 'win-node' ? fakeLink : null), onChange: () => () => {} },
    find: () => undefined,
    own: () => [],
    remote: () => [],
    local: localRoutes,
    htmlTickets: tickets,
  })
  routes = [proxy.route, ...localRoutes]

  const noHeader = await call('POST', '/api/fs/html', { path: 'C:\\Reports\\out.html', key: '@win-node:s1' }, {}, false)
  assert.equal(noHeader.status, 403)
  assert.deepEqual(await noHeader.json(), { error: 'header' })
  assert.equal(nodeCalls, 0)

  const nodeMint = await call('POST', '/api/fs/html', { path: 'C:\\Reports\\out.html', key: '@win-node:s1' })
  assert.equal(nodeMint.status, 200)
  const { ticket: nodeTicket } = (await nodeMint.json()) as { ticket: string }
  assert.ok(nodeTicket)
  assert.equal((await call('GET', `/api/fs/html?ticket=${encodeURIComponent(nodeTicket)}&key=@other:s2`)).status, 403)

  const nodeMint2 = await call('POST', '/api/fs/html', { path: 'C:\\Reports\\out.html', key: '@win-node:s1' })
  const { ticket: nodeTicket2 } = (await nodeMint2.json()) as { ticket: string }
  const nodeHtml = await call('GET', `/api/fs/html?ticket=${encodeURIComponent(nodeTicket2)}`)
  assert.equal(nodeHtml.status, 200)
  assert.equal(nodeHtml.headers.get('content-security-policy'), HTML_CSP)
  assert.equal(nodeHtml.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(nodeHtml.headers.get('cache-control'), 'no-store')
  assert.equal(await nodeHtml.text(), '<h1>Node</h1>')
  assert.equal((await call('GET', `/api/fs/html?ticket=${encodeURIComponent(nodeTicket2)}`)).status, 403)

  nodeTruncated = true
  assert.equal((await call('POST', '/api/fs/html', { path: 'C:\\Reports\\out.html', key: '@win-node:s1' })).status, 413)
}, 20_000)

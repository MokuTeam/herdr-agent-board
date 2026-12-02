// Files sent to sessions from the board: stored under uploads/<day>/, served back inline for
// raster images and as downloads otherwise, never over 30 MB.
import { beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeTar } from '../../src/core/tar.ts'
import { serveBoard, sharedSandbox } from '../support/board-server.ts'
import { tarOf } from '../support/plugin-tar.ts'

type Upload = { ok: boolean; path: string; name: string; size: number; url: string; error?: string }

describe('uploads', () => {
  const sandbox = sharedSandbox()
  let url = ''
  let uploads = ''
  const upload = (name: string, body: BodyInit, headers: Record<string, string> = { 'x-board': '1' }) =>
    fetch(`${url}/api/upload`, {
      method: 'POST',
      headers: { 'x-filename': encodeURIComponent(name), ...headers },
      body,
    })

  beforeAll(async () => {
    const box = await sandbox()
    box.state({ 'api snapshot': { error: 'offline' } })
    uploads = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/uploads')
    ;({ url } = await serveBoard(box))
  }, 20_000)

  test('an image: stored under the day with a safe name, then shown inline', async () => {
    const res = await upload('Скрин шот (1).png', new Uint8Array([1, 2, 3]))
    expect(res.status).toBe(200)
    const r = (await res.json()) as Upload
    const day = new Date().toISOString().slice(0, 10)
    expect(r.ok).toBe(true)
    expect(r.size).toBe(3)
    expect(r.name).toMatch(/^\d{6}-Скрин-шот-1\.png$/)
    expect(r.path).toBe(join(uploads, day, r.name))
    expect(r.url).toBe(`/uploads/${day}/${encodeURIComponent(r.name)}`)
    expect([...readFileSync(r.path)]).toEqual([1, 2, 3])
    const back = await fetch(url + r.url)
    expect(back.status).toBe(200)
    expect(back.headers.get('content-type')).toBe('image/png')
    expect(back.headers.get('content-disposition')).toBe('inline')
    expect(back.headers.get('content-security-policy')).toBe("default-src 'none'")
    expect(back.headers.get('x-content-type-options')).toBe('nosniff')
    expect(back.headers.get('cache-control')).toBe('private, max-age=86400')
    expect([...new Uint8Array(await back.arrayBuffer())]).toEqual([1, 2, 3])
  })

  test('anything else only downloads; unsafe or unknown names are not found', async () => {
    const r = (await (await upload('../page.html', '<script>alert(1)</script>')).json()) as Upload
    expect(r.name).toMatch(/^\d{6}-page\.html$/)
    const back = await fetch(url + r.url)
    expect(back.headers.get('content-type')).toBe('application/octet-stream')
    expect(back.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${encodeURIComponent(r.name)}`)
    const day = r.url.split('/')[2]
    for (const path of [`/uploads/${day}/a%20b.png`, `/uploads/${day}/missing.png`, '/uploads/2020-1-1/x.png'])
      expect([path, (await fetch(url + path)).status]).toEqual([path, 404])
  })

  test('the header guard, and no name at all', async () => {
    expect((await upload('x.png', 'x', {})).status).toBe(403)
    const res = await fetch(`${url}/api/upload`, { method: 'POST', headers: { 'x-board': '1' }, body: '' })
    const r = (await res.json()) as Upload
    expect([res.status, r.size]).toEqual([200, 0])
    expect(r.name).toMatch(/^\d{6}-file$/)
  })

  test('over 30 MB: 413 with the reason, and nothing left on disk', async () => {
    const before = existsSync(uploads) ? readdirSync(uploads, { recursive: true }).length : 0
    const res = await upload('big.bin', new Uint8Array((30 << 20) + 1))
    expect(res.status).toBe(413)
    expect(await res.json()).toEqual({ ok: false, error: 'File larger than 30 MB' })
    expect(readdirSync(uploads, { recursive: true }).length).toBe(before)
  }, 20_000)

  test('x-unpack: tar unpacks into slot, returns paths, and refuses bad/traversal archives', async () => {
    const enc = new TextEncoder()
    const archive = writeTar([
      { kind: 'folder', path: 'bundle' },
      { kind: 'folder', path: 'bundle/empty-sub' },
      { kind: 'file', path: 'bundle/nested/a.txt', mode: 0o644, data: enc.encode('hello tar') },
    ])
    const res = await upload('send.tar', Buffer.concat([archive]), { 'x-board': '1', 'x-unpack': 'tar' })
    expect(res.status).toBe(200)
    const r = (await res.json()) as Upload & { paths?: string[] }
    expect(r.ok).toBe(true)
    expect(r.url).toBe('')
    expect(r.paths).toEqual([join(r.path, 'bundle')])
    expect(readFileSync(join(r.path, 'bundle', 'nested', 'a.txt'), 'utf8')).toBe('hello tar')
    expect(existsSync(join(r.path, 'bundle', 'empty-sub'))).toBe(true)

    const before = readdirSync(uploads, { recursive: true }).length
    const bad = await upload('evil', Buffer.concat([tarOf([{ name: '../evil.txt', data: 'nope' }])]), {
      'x-board': '1',
      'x-unpack': 'tar',
    })
    expect(bad.status).toBe(400)
    expect(readdirSync(uploads, { recursive: true }).length).toBe(before)

    const badHdr = await upload('x', 'x', { 'x-board': '1', 'x-unpack': 'zip' })
    expect(badHdr.status).toBe(400)
  })

  test('x-sha256 deduplicates uploads and refreshes old-day hits into today', async () => {
    const data = new TextEncoder().encode('cached thread report')
    const sha = createHash('sha256').update(data).digest('hex')
    const up1 = await upload('report.md', data, { 'x-board': '1', 'x-sha256': sha })
    expect(up1.status).toBe(200)
    const stored = (await up1.json()) as Upload
    expect(stored.ok).toBe(true)
    expect(readFileSync(stored.path, 'utf8')).toBe('cached thread report')

    const up2 = await upload('report.md', data, { 'x-board': '1', 'x-sha256': sha })
    expect(up2.status).toBe(200)
    expect((await up2.json()) as Upload).toMatchObject({ ok: true, path: stored.path })

    const badSha = await upload('report.md', 'tampered', { 'x-board': '1', 'x-sha256': sha })
    expect(badSha.status).toBe(400)

    // Old-day cache hit is copied into today's uploads folder so pruneUploads keeps it.
    const oldData = new TextEncoder().encode('from earlier day')
    const oldSha = createHash('sha256').update(oldData).digest('hex')
    const oldDir = join(uploads, '2020-01-01')
    mkdirSync(oldDir, { recursive: true })
    writeFileSync(join(oldDir, `${oldSha.slice(0, 32)}-old.md`), oldData)
    const refreshed = await upload('old.md', oldData, { 'x-board': '1', 'x-sha256': oldSha })
    expect(refreshed.status).toBe(200)
    const hit = (await refreshed.json()) as Upload
    const today = new Date().toISOString().slice(0, 10)
    expect(hit.path).toBe(join(uploads, today, `${oldSha.slice(0, 32)}-old.md`))
    expect(readFileSync(hit.path, 'utf8')).toBe('from earlier day')
  })
})

// Sub-lanes on the web board's server (#1251): while config.json's switch is on, each session's
// sub-lane comes with whatever gave it its lane (its card, its folder), the payload lists each lane's
// sub-lanes, and the card route sets or clears one. Off, none of it: no field, no list, the route's
// subLane not read; only a card that goes to another lane leaves a sub-lane it had behind, on or off.
// A sub-lane's folder set as the categories panel sets it (#1315) puts a session started there in
// its lane and sub-lane; off, in the lane alone.
import { beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardPayload } from '../../src/core/payload.ts'
import { serveBoard, sharedSandbox } from '../support/board-server.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const cardsDir = (box: Sandbox) => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/cards')

/** A board whose three panes sit in a sub-lane's folder, the lane's folder and elsewhere (with a card). */
async function boardWith(box: Sandbox, on: boolean) {
  const lane = join(box.dir, 'acme')
  const web = join(lane, 'web')
  mkdirSync(web, { recursive: true })
  const pane = (n: number, cwd: string) => ({
    pane_id: `p${n}`,
    agent: 'claude',
    agent_session: { value: `s${n}` },
    agent_status: 'idle',
    cwd,
  })
  box.state({
    'api snapshot': {
      result: { snapshot: { panes: [pane(1, web), pane(2, lane), pane(3, box.dir)], tabs: [], workspaces: [] } },
    },
  })
  mkdirSync(cardsDir(box), { recursive: true })
  writeFileSync(join(cardsDir(box), 's3.json'), JSON.stringify({ key: 's3', category: 'acme', subLane: 'api' }))
  const { url } = await serveBoard(box, {
    language: 'en',
    categories: [
      { id: 'acme', title: 'Acme', color: 'blue', paths: [lane], subLanes: [{ id: 'ui', title: 'UI', paths: [web] }] },
      { id: 'other', title: 'Other', color: 'gray', paths: [] },
    ],
    ...(on && { subLanes: true }),
  })
  return url
}

describe('sub-lanes on the server', () => {
  const sandbox = sharedSandbox()
  let on: Sandbox
  let off: Sandbox
  let onUrl = ''
  let offUrl = ''
  const card = (box: Sandbox, key: string) => {
    const file = join(cardsDir(box), `${key}.json`)
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null
  }
  const set = (url: string, key: string, body: unknown) =>
    fetch(`${url}/api/session/${key}/card`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify(body),
    }).then(r => r.json())
  const payload = async (url: string) => (await (await fetch(`${url}/api/board`)).json()) as BoardPayload
  async function boardWhen(url: string, ok: (p: BoardPayload) => boolean): Promise<BoardPayload> {
    const deadline = Date.now() + 5000
    for (;;) {
      const now = await payload(url)
      if (ok(now) || Date.now() > deadline) return now
      await Bun.sleep(20)
    }
  }

  beforeAll(async () => {
    ;[on, off] = await Promise.all([sandbox(), sandbox()])
    ;[onUrl, offUrl] = await Promise.all([boardWith(on, true), boardWith(off, false)])
    await Promise.all([boardWhen(onUrl, p => p.items.length === 3), boardWhen(offUrl, p => p.items.length === 3)])
  }, 30_000)

  test('on: a sub-lane from the folder or the card; the lane lists its own and the ones only cards name', async () => {
    const p = await payload(onUrl)
    expect(p.subLanes).toBe(true)
    expect(p.items.map(i => [i.key, i.category, i.subLane])).toEqual([
      ['s1', 'acme', 'ui'],
      ['s2', 'acme', undefined],
      ['s3', 'acme', 'api'],
    ])
    expect(p.items[1]).not.toHaveProperty('subLane')
    const acme = p.categories.find(c => c.id === 'acme')
    expect(acme?.subLanes?.map(s => [s.id, s.title, s.configured])).toEqual([
      ['ui', 'UI', true],
      ['api', 'api', false],
    ])
    expect(p.categories.find(c => c.id === 'other')).not.toHaveProperty('subLanes')
  })

  test('off: no field, no list, no flag, though config.json and the card name them', async () => {
    const p = await payload(offUrl)
    expect(p).not.toHaveProperty('subLanes')
    expect(p.items.map(i => [i.key, i.category])).toEqual([
      ['s1', 'acme'],
      ['s2', 'acme'],
      ['s3', 'acme'],
    ])
    expect(p.items.some(i => 'subLane' in i)).toBe(false)
    expect(p.categories.some(c => 'subLanes' in c)).toBe(false)
  })

  test("on: the card route sets one, '' clears it, a bad id is refused, another lane takes it off", async () => {
    expect(await set(onUrl, 's2', { subLane: 'UI' })).toEqual({ ok: true })
    expect(card(on, 's2')).toEqual(expect.objectContaining({ subLane: 'ui' }))
    expect(await set(onUrl, 's2', { subLane: 'a/b' })).toMatchObject({ ok: false })
    expect(card(on, 's2')).toEqual(expect.objectContaining({ subLane: 'ui' }))
    expect(await set(onUrl, 's2', { subLane: '' })).toEqual({ ok: true })
    expect(card(on, 's2')).not.toHaveProperty('subLane')
    // The same lane keeps it; a lane of its own without one takes it off.
    expect(await set(onUrl, 's3', { category: 'acme' })).toEqual({ ok: true })
    expect(card(on, 's3')).toEqual(expect.objectContaining({ subLane: 'api' }))
    expect(await set(onUrl, 's3', { category: 'other' })).toEqual({ ok: true })
    expect(card(on, 's3')).toEqual(expect.objectContaining({ category: 'other' }))
    expect(card(on, 's3')).not.toHaveProperty('subLane')
    expect(await set(onUrl, 's3', { category: 'acme', subLane: 'ui' })).toEqual({ ok: true })
    expect(card(on, 's3')).toEqual(expect.objectContaining({ category: 'acme', subLane: 'ui' }))
    const after = await boardWhen(onUrl, p => p.items.find(i => i.key === 's3')?.subLane === 'ui')
    expect(after.items.find(i => i.key === 's3')?.subLane).toBe('ui')
  })

  test('off: the route does not read subLane; the same lane keeps one a card had, another lane takes it off', async () => {
    expect(await set(offUrl, 's2', { subLane: 'ui' })).toEqual({ ok: true })
    expect(card(off, 's2') ?? {}).not.toHaveProperty('subLane')
    expect(await set(offUrl, 's2', { subLane: 'a/b' })).toEqual({ ok: true })
    expect(await set(offUrl, 's3', { category: 'acme' })).toEqual({ ok: true })
    expect(card(off, 's3')).toEqual(expect.objectContaining({ category: 'acme', subLane: 'api' }))
    expect(await set(offUrl, 's3', { category: 'other' })).toEqual({ ok: true })
    expect(card(off, 's3')).toEqual(expect.objectContaining({ category: 'other' }))
    expect(card(off, 's3')).not.toHaveProperty('subLane')
    // A card without one gets none.
    expect(await set(offUrl, 's2', { category: 'other' })).toEqual({ ok: true })
    expect(card(off, 's2')).not.toHaveProperty('subLane')
  })
})

// An end-to-end regression test: it passes on main too, routing by a sub-lane's folder being older
// than the panel's field; it pins that what the field sends puts the session where the issue says.
describe('a sub-lane folder set in the categories panel (#1315)', () => {
  const sandbox = sharedSandbox()
  const pane = (n: number, cwd: string) => ({
    pane_id: `p${n}`,
    agent: 'claude',
    agent_session: { value: `s${n}` },
    agent_status: 'idle',
    cwd,
  })
  const snapshot = (...panes: unknown[]) => ({ result: { snapshot: { panes, tabs: [], workspaces: [] } } })

  /**
   * A board that reads config.json as it changes (TEST_LIVE_CONFIG), lane Centium with its folder
   * and a session there; the panel makes sub-lane Zevra and adds the Zevra folder inside Centium's
   * to it, as its "+ folder" does; then a session starts in a folder of Zevra's. The board once it
   * shows that session, and config.json as the edits left it.
   */
  async function startedInSubFolder(on: boolean | undefined) {
    const box = await sandbox()
    const centium = join(box.dir, 'centium')
    const zevra = join(centium, 'Zevra')
    mkdirSync(join(zevra, 'src'), { recursive: true })
    const cfg = {
      language: 'en',
      categories: [
        {
          id: 'centium',
          title: 'Centium',
          color: 'blue',
          paths: [centium],
          ...(on === false && { subLanes: [{ id: 'zevra', title: 'Zevra', paths: [zevra] }] }),
        },
        { id: 'other', title: 'Other', color: 'gray', paths: [] },
      ],
      wakeUrl: null,
      refreshSec: 3600,
      browserView: false,
      subLanes: on,
    }
    const configPath = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
    mkdirSync(join(configPath, '..'), { recursive: true })
    writeFileSync(configPath, JSON.stringify(cfg, null, 2))
    box.state({ 'api snapshot': snapshot(pane(1, centium)) })
    const { url, proc } = await serveBoard(box, cfg, { TEST_LIVE_CONFIG: '1' })
    const reloads = () => proc.messages.filter(m => (m as { reloaded?: boolean }).reloaded).length
    const edit = (body: unknown) =>
      fetch(`${url}/api/categories`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify(body),
      }).then(r => r.json())
    // Each edit as the panel sends it, once the board has read it again.
    for (const body of [
      { op: 'sub-create', id: 'centium', sub: 'zevra', title: 'Zevra' },
      { op: 'sub-update', id: 'centium', sub: 'zevra', paths: [zevra] },
    ]) {
      if (on === false) {
        expect(await edit(body)).toMatchObject({ ok: false })
        continue
      }
      const n = reloads()
      expect(await edit(body)).toEqual({ ok: true })
      await until(() => reloads() > n, 10_000)
    }
    // A new session, in a folder of the sub-lane's.
    box.state({ 'api snapshot': snapshot(pane(1, centium), pane(2, join(zevra, 'src'))) })
    let board: BoardPayload | null = null
    for (const deadline = Date.now() + 10_000; ; await Bun.sleep(50)) {
      const n = proc.messages.length
      proc.send('refresh')
      await until(() => proc.messages.slice(n).some(m => (m as { refreshed?: boolean }).refreshed), 10_000)
      board = (await (await fetch(`${url}/api/board`)).json()) as BoardPayload
      if (board.items.some(i => i.key === 's2') || Date.now() > deadline) break
    }
    const saved = JSON.parse(readFileSync(configPath, 'utf8')) as { categories: Record<string, unknown>[] }
    return { board, zevra, lane: saved.categories.find(c => c.id === 'centium') }
  }

  test("on: a session started in the folder lands in the lane and the sub-lane; one in the lane's folder, in the lane", async () => {
    const { board, zevra, lane } = await startedInSubFolder(true)
    expect(lane?.subLanes).toEqual([{ id: 'zevra', title: 'Zevra', paths: [zevra] }])
    expect(board?.items.map(i => [i.key, i.category, i.subLane])).toEqual([
      ['s1', 'centium', undefined],
      ['s2', 'centium', 'zevra'],
    ])
    const centium = board?.categories.find(c => c.id === 'centium')
    expect(centium?.subLanes?.map(s => [s.id, s.title, s.paths, s.configured])).toEqual([
      ['zevra', 'Zevra', [zevra], true],
    ])
  }, 30_000)

  test('adding the first part enables its folder on the running board', async () => {
    const { board } = await startedInSubFolder(undefined)
    expect(board?.subLanes).toBe(true)
    expect(board?.items.find(i => i.key === 's2')?.subLane).toBe('zevra')
  }, 30_000)

  test('off: the same folder in config.json, the session lands in the lane alone, as before', async () => {
    const { board, zevra, lane } = await startedInSubFolder(false)
    expect(lane?.subLanes).toEqual([{ id: 'zevra', title: 'Zevra', paths: [zevra] }])
    expect(board?.subLanes).toBe(false)
    expect(board?.items.map(i => [i.key, i.category])).toEqual([
      ['s1', 'centium'],
      ['s2', 'centium'],
    ])
    expect(board?.items.some(i => 'subLane' in i)).toBe(false)
    expect(board?.categories.some(c => 'subLanes' in c)).toBe(false)
  }, 30_000)
})

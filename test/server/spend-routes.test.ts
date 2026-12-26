import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCodexHome } from '../../src/adapters/codex-home.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { nodesConfig } from '../../src/core/nodes.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { addDays } from '../../src/core/spend.ts'
import type { Config } from '../../src/core/types.ts'
import { dispatch } from '../../src/server/http.ts'
import { spendRoutes } from '../../src/server/routes/spend.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { isSessionDetail } from '../../web/src/api/client.ts'
import { isSpendReport } from '../../web/src/models/spend.ts'
import { serveBoard } from '../support/board-server.ts'
import { isolatedHome, pushEnvRestore } from '../support/env.ts'
import { sandbox, until } from '../support/sandbox.ts'

describe('spend HTTP routes', () => {
  test('shares simultaneous reports until the last caller disconnects', async () => {
    const home = join(isolatedHome(), 'home')
    for (const key of ['CODEX_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR']) {
      const previous = process.env[key]
      delete process.env[key]
      pushEnvRestore(() => {
        if (previous !== undefined) process.env[key] = previous
      })
    }
    const conf = nodesConfig(
      {
        id: 'laptop',
        order: ['local', 'server'],
        devices: {
          local: { title: 'Laptop' },
          server: { title: 'Server', link: { kind: 'direct', url: 'http://127.0.0.1:1' } },
        },
      },
      'laptop',
    )
    if (!conf) throw new Error('expected valid nodesConfig')
    const calls: { signal: AbortSignal; release(): void }[] = []
    const link = {
      state: () => ({ state: 'online' }),
      fetch: (_: string, { signal }: { signal: AbortSignal }) =>
        new Promise<Response>((resolve, reject) => {
          calls.push({ signal, release: () => resolve(new Response(null, { status: 503 })) })
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    } as unknown as Link
    let scans = 0
    const routes = spendRoutes({
      cfg: { categories: [] } as unknown as Config,
      items: () => {
        scans++
        return []
      },
      deps: {
        profiles: () => profileSet([], join(home, '.claude')),
        homes: createProfileHomes(),
        codex: createCodexHome(join(home, '.codex')),
      },
      nodes: () => ({ conf, links: { link: () => link } }),
    })
    const ask = (query: string, controller = new AbortController()) => {
      const url = new URL(`http://localhost/api/spend?zone=UTC&${query}`)
      return dispatch(routes, new Request(url, { signal: controller.signal }), url, url.pathname, {
        port: 13001,
        token: '',
        stale: () => false,
      })
    }
    const month = 'month=2026-01'
    const first = new AbortController()
    const a = ask(month, first)
    const b = ask('from=2026-01-01&to=2026-01-31')
    expect(scans).toBe(1)
    expect(calls).toHaveLength(1)
    first.abort()
    expect((await a).status).toBe(499)
    expect(calls[0]?.signal.aborted).toBe(false)
    const local = ask(`${month}&local=1`)
    expect(scans).toBe(2)
    calls[0]?.release()
    expect((await b).status).toBe(200)
    expect((await local).status).toBe(200)

    const last = new AbortController()
    const next = ask(month, last)
    last.abort()
    expect((await next).status).toBe(499)
    expect(calls[1]?.signal.aborted).toBe(true)
    const retry = ask(month)
    expect(calls).toHaveLength(3)
    calls[2]?.release()
    expect((await retry).status).toBe(200)
  })

  test('GET /api/spend and GET /api/session/<key> return spend while /api/board stays unchanged and agy has no spend', async () => {
    const box = await sandbox()
    const home = box.env.HOME as string
    const claudeRoot = join(home, '.claude')
    const codexRoot = join(home, '.codex')
    const piRoot = join(home, '.pi', 'agent', 'sessions')
    const projDir = join(home, 'work-atlas')
    mkdirSync(projDir, { recursive: true })

    const today = new Date().toISOString().slice(0, 10)
    const cId = 'aaaaaaaa-1111-4111-8111-111111111111'
    const xId = 'bbbbbbbb-2222-4222-8222-222222222222'
    const aId = 'cccccccc-3333-4333-8333-333333333333'

    const cProj = join(claudeRoot, 'projects', projectFolderName(projDir))
    mkdirSync(cProj, { recursive: true })
    writeFileSync(
      join(cProj, `${cId}.jsonl`),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: `${today}T10:00:00Z`,
        message: {
          id: 'cm1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 500 },
        },
      })}\n`,
    )

    const [y, m, d] = today.split('-') as [string, string, string]
    const xDir = join(codexRoot, 'sessions', y, m, d)
    mkdirSync(xDir, { recursive: true })
    writeFileSync(
      join(xDir, `rollout-${today}T10-00-00-${xId}.jsonl`),
      `${[
        JSON.stringify({ timestamp: `${today}T10:00:00Z`, type: 'session_meta', payload: { id: xId, cwd: projDir } }),
        JSON.stringify({
          timestamp: `${today}T10:01:00Z`,
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 200, output_tokens: 50 } },
          },
        }),
      ].join('\n')}\n`,
    )

    mkdirSync(piRoot, { recursive: true })
    const piFile = join(piRoot, `${today}T10-00-00-000Z_dddddddd-4444-4444-8444-444444444444.jsonl`)
    writeFileSync(
      piFile,
      `${[
        JSON.stringify({ type: 'session', version: 3, id: 'dddd', timestamp: `${today}T10:00:00Z`, cwd: projDir }),
        JSON.stringify({
          type: 'message',
          id: 'pm1',
          parentId: null,
          timestamp: `${today}T10:02:00Z`,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input: 10, output: 15, cacheRead: 100, cacheWrite: 5 },
          },
        }),
      ].join('\n')}\n`,
    )

    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [
              { pane_id: 'p1', agent: 'claude', agent_session: { value: cId }, agent_status: 'idle', cwd: projDir },
              { pane_id: 'p2', agent: 'codex', agent_session: { value: xId }, agent_status: 'idle', cwd: projDir },
              { pane_id: 'p3', agent: 'pi', agent_session: { value: piFile }, agent_status: 'idle', cwd: projDir },
              { pane_id: 'p4', agent: 'agy', agent_session: { value: aId }, agent_status: 'idle', cwd: projDir },
            ],
            tabs: [],
            workspaces: [],
          },
        },
      },
    })

    const { url } = await serveBoard(box, {
      language: 'en',
      categories: [
        { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [projDir] },
        { id: 'other', title: 'Other', color: 'gray', paths: [] },
      ],
      time: { on: true, zone: 'UTC' },
    })

    // The server listens before its first read of herdr: until then the board is stale and empty (#1542).
    let board: { stale: boolean; items: Record<string, unknown>[] } = { stale: true, items: [] }
    await until(async () => {
      board = await (await fetch(`${url}/api/board`)).json()
      return !board.stale && board.items.length === 4
    })

    // Board payload stays unchanged (no spend field on payload or items).
    expect('spend' in board).toBe(false)
    for (const it of board.items) expect('spend' in it).toBe(false)

    // Detail includes spend for Claude, Codex, and pi; omits for agy.
    for (const [key, expectedTotal] of [
      [cId, 650],
      [xId, 450],
      [piFile, 130],
    ] as const) {
      const detail = await (await fetch(`${url}/api/session/${encodeURIComponent(key)}`)).json()
      expect(isSessionDetail(detail)).toBe(true)
      expect(detail.spend?.total.total).toBe(expectedTotal)
    }
    const agyDetail = await (await fetch(`${url}/api/session/${encodeURIComponent(aId)}`)).json()
    expect(isSessionDetail(agyDetail)).toBe(true)
    expect('spend' in agyDetail).toBe(false)

    // GET /api/spend aggregates across all 3 transcripts for today in UTC.
    const spendRes = await fetch(`${url}/api/spend?day=${today}`)
    expect(spendRes.status).toBe(200)
    const report = await spendRes.json()
    expect(isSpendReport(report)).toBe(true)
    if (!isSpendReport(report)) throw new Error('expected SpendReport')
    expect('devices' in report).toBe(false)
    expect('localOnly' in report).toBe(false)
    expect(report.total.total).toBe(650 + 450 + 130)
    expect(report.lanes.map(l => [l.lane, l.sessions])).toEqual([['atlas', 3]])

    const month = await fetch(`${url}/api/spend?month=${y}-${m}`)
    expect(await month.json()).toMatchObject({ from: `${y}-${m}-01`, to: today, total: report.total })
    const leap = await fetch(`${url}/api/spend?month=2024-02&zone=Asia/Tokyo`)
    expect(await leap.json()).toMatchObject({ from: '2024-02-01', to: '2024-02-29', zone: 'Asia/Tokyo' })
    const future = addDays(today, 32)
    const max = await fetch(`${url}/api/spend?from=${addDays(today, -91)}&to=${future}`)
    expect(max.status).toBe(200)
    expect(await max.json()).toMatchObject({ from: addDays(today, -91), to: today })
    const tooLong = await fetch(`${url}/api/spend?from=${addDays(today, -92)}&to=${today}`)
    expect(tooLong.status).toBe(400)
    expect(await tooLong.json()).toMatchObject({ error: expect.stringContaining('92') })

    // Invalid query parameters return 400.
    for (const query of [`month=${future.slice(0, 7)}`, `day=${future}`, `from=${future}`]) {
      const res = await fetch(`${url}/api/spend?${query}`)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: expect.stringContaining('future') })
    }
    expect((await fetch(`${url}/api/spend?month=2026-13`)).status).toBe(400)
    expect((await fetch(`${url}/api/spend?month=2026-11&day=today`)).status).toBe(400)
    expect((await fetch(`${url}/api/spend?month=2026-11&from=${today}`)).status).toBe(400)
    expect((await fetch(`${url}/api/spend?day=not-a-date`)).status).toBe(400)
    expect((await fetch(`${url}/api/spend?day=${today}&from=${today}`)).status).toBe(400)
  }, 20_000)
})

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { createCodexHome } from '../../src/adapters/codex-home.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import * as reader from '../../src/adapters/spend-reader.ts'
import { nodesConfig } from '../../src/core/nodes.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { SpendReport } from '../../src/core/spend.ts'
import type { Config, Item } from '../../src/core/types.ts'
import type { Link } from '../../src/services/nodes/link.ts'
import { collectBoardSpend, collectSpend, nodeSpendTimeoutMs, sessionSpend } from '../../src/services/spend.ts'
import { isolatedHome } from '../support/env.ts'

afterEach(() => {
  reader.clearSpendCache()
})

function cfgOf(homeDir: string, extra: Partial<Config> = {}): Config {
  return {
    language: 'en',
    categories: [
      { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [join(homeDir, 'atlas')] },
      { id: 'personal', title: 'Personal', color: 'green', paths: [] },
      { id: 'other', title: 'Other', color: 'gray', paths: [] },
    ],
    placement: 'workspace',
    workspace: 'Board',
    refreshSec: 2,
    wakeUrl: null,
    scheduleWaitMin: 240,
    ...extra,
  }
}

describe('spend service', () => {
  test('an aborted scan finishes the current file without starting another', async () => {
    const home = join(isolatedHome(), 'home')
    const controller = new AbortController()
    const read = spyOn(reader, 'readTranscriptSpend').mockImplementation(async () => {
      controller.abort(new Error('aborted scan'))
      return null
    })
    try {
      const scan = collectSpend({
        cfg: cfgOf(home),
        deps: {
          profiles: () => profileSet([], join(home, '.claude')),
          homes: createProfileHomes(),
          codex: createCodexHome(join(home, '.codex')),
        },
        from: '2026-01-01',
        to: '2026-01-31',
        codexRoots: [],
        piRoots: [],
        items: Array.from({ length: 12 }, (_, i) => ({ key: String(i), transcript: join(home, `${i}.jsonl`) }) as Item),
        signal: controller.signal,
      })
      await expect(scan).rejects.toThrow('abort')
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  test('aggregates Claude, Codex, and pi transcripts into lanes and days, respects forkAt and mtime cutoff', async () => {
    const dir = isolatedHome()
    const home = join(dir, 'home')
    const claudeRoot = join(home, '.claude')
    const codexRoot = join(home, '.codex')
    const piRoot = join(home, '.pi', 'agent', 'sessions')
    const atlasDir = join(home, 'atlas')
    mkdirSync(atlasDir, { recursive: true })

    // 1. Claude session in atlas (resolved via cwd path rule)
    const cProj = join(claudeRoot, 'projects', projectFolderName(atlasDir))
    mkdirSync(cProj, { recursive: true })
    const cId = '11111111-1111-4111-8111-111111111111'
    writeFileSync(
      join(cProj, `${cId}.jsonl`),
      `${[
        JSON.stringify({ type: 'user', cwd: atlasDir, timestamp: '2026-11-23T09:00:00Z', message: { content: 'hi' } }),
        JSON.stringify({ type: 'ai-title', aiTitle: 'anna-api' }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-11-23T09:01:00Z',
          message: {
            id: 'm1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 500 },
          },
        }),
      ].join('\n')}\n`,
    )

    // 2. Forked Claude session with forkAt: ignores parent line before forkAt
    const fId = '22222222-2222-4222-8222-222222222222'
    const forkAt = Date.parse('2026-11-23T11:00:00Z')
    writeCard(fId, { category: 'personal', name: 'ben-fork', forkOf: cId, forkAt })
    writeFileSync(
      join(cProj, `${fId}.jsonl`),
      `${[
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-11-23T09:01:00Z',
          message: {
            id: 'm1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 500 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-11-23T11:05:00Z',
          message: { id: 'm2', model: 'claude-sonnet-4-6', usage: { input_tokens: 50, output_tokens: 20 } },
        }),
      ].join('\n')}\n`,
    )

    // 3. Old Claude transcript with mtime far before range: skipped
    const oldId = '33333333-3333-4333-8333-333333333333'
    const oldFile = join(cProj, `${oldId}.jsonl`)
    writeFileSync(
      oldFile,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-10-01T10:00:00Z',
        message: { id: 'old', model: 'claude-sonnet-4-6', usage: { input_tokens: 9999, output_tokens: 1 } },
      })}\n`,
    )
    const oldTime = new Date('2026-10-01T10:00:00Z')
    utimesSync(oldFile, oldTime, oldTime)

    // 4. Codex rollout
    const codexId = '44444444-4444-4444-8444-444444444444'
    const codexDir = join(codexRoot, 'sessions', '2026', '11', '23')
    mkdirSync(codexDir, { recursive: true })
    writeCard(codexId, { category: 'atlas', name: 'cleo-codex' })
    writeFileSync(
      join(codexDir, `rollout-2026-11-23T12-00-00-${codexId}.jsonl`),
      `${[
        JSON.stringify({
          timestamp: '2026-11-23T12:00:00Z',
          type: 'session_meta',
          payload: { id: codexId, cwd: atlasDir, account_scoped: true, creator_account_id: 'private-id' },
        }),
        JSON.stringify({
          timestamp: '2026-11-23T12:01:00Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: { input_tokens: 400, cached_input_tokens: 300, output_tokens: 30 } },
          },
        }),
      ].join('\n')}\n`,
    )

    // 5. pi session
    const piSub = join(piRoot, '--atlas--')
    mkdirSync(piSub, { recursive: true })
    const piFile = join(piSub, '2026-11-23T13-00-00-000Z_55555555-5555-4555-8555-555555555555.jsonl')
    writeFileSync(
      piFile,
      `${[
        JSON.stringify({ type: 'session', version: 3, id: '5555', timestamp: '2026-11-23T13:00:00Z', cwd: atlasDir }),
        JSON.stringify({ type: 'session_info', id: 'sinfo', parentId: null, name: 'atlas-pi' }),
        JSON.stringify({
          type: 'message',
          id: 'pm1',
          parentId: 'sinfo',
          timestamp: '2026-11-23T13:01:00Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input: 20, output: 10, cacheRead: 100, cacheWrite: 0 },
          },
        }),
      ].join('\n')}\n`,
    )

    const cfg = cfgOf(home)
    const homes = createProfileHomes()
    const codex = createCodexHome(codexRoot)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeRoot, hidden: false, color: 'cyan' }],
      claudeRoot,
    )
    const deps = {
      profiles: () => profiles,
      homes,
      codex,
    }

    const report = await collectSpend({
      cfg,
      deps,
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      codexRoots: [codexRoot],
      piRoots: [piRoot],
    })

    expect(report.total.total).toBe(640 + 70 + 430 + 130)
    expect(report.lanes.map(l => [l.lane, l.counts.total, l.sessions])).toEqual([
      ['atlas', 640 + 430 + 130, 3],
      ['personal', 70, 1],
    ])
    expect(report.sessions.find(s => s.key === cId)?.name).toBe('anna-api')
    expect(report.sessions.find(s => s.key === fId)?.counts.total).toBe(70)
    expect(report.sessions.find(s => s.key === codexId)?.name).toBe('cleo-codex')
    expect(report.sessions.find(s => s.key === piFile)?.name).toBe('atlas-pi')
    expect(report.breakdown?.providers.find(p => p.name === 'pi')?.models[0]).toMatchObject({
      name: 'claude-sonnet-5-5',
      tokens: 130,
      byDay: { '2026-11-23': { tokens: 130, usd: 0.00015 } },
      estimateUsd: 0.00015,
    })
    expect(report.breakdown?.profiles.some(p => p.name === 'Codex' && p.tokens === 430)).toBe(true)
    expect(report.breakdown?.profiles.find(p => !p.name)?.tokens).toBe(130)
    expect(JSON.stringify(report)).not.toContain('private-id')
  })

  test('a session moved here with no card counts in the lane of its folder here, not of the one it began in (#689)', async () => {
    const home = join(isolatedHome(), 'home')
    const claudeRoot = join(home, '.claude')
    const atlasDir = join(home, 'atlas')
    // Not looked for on disk: a folder gone since keeps its lane.
    const proj = join(claudeRoot, 'projects', projectFolderName(atlasDir))
    mkdirSync(proj, { recursive: true })
    const lines = (cwds: string[]): string =>
      [
        ...cwds.map(cwd => ({ type: 'user', cwd, timestamp: '2026-11-23T09:00:00Z', message: { content: 'hi' } })),
        {
          type: 'assistant',
          timestamp: '2026-11-23T09:01:00Z',
          message: { id: 'm1', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 40 } },
        },
      ]
        .map(l => `${JSON.stringify(l)}\n`)
        .join('')
    const moved = '66666666-6666-4666-8666-666666666666'
    const stayed = '77777777-7777-4777-8777-777777777777'
    writeFileSync(join(proj, `${moved}.jsonl`), lines(['C:\\Work\\ben', atlasDir]))
    writeFileSync(join(proj, `${stayed}.jsonl`), lines([atlasDir, join(home, 'elsewhere')]))
    const report = await collectSpend({
      cfg: cfgOf(home),
      deps: {
        profiles: () => profileSet([], claudeRoot),
        homes: createProfileHomes(),
        codex: createCodexHome(join(home, 'no-codex')),
      },
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
    })
    expect(report.sessions.map(s => [s.key, s.lane]).sort()).toEqual([
      [moved, 'atlas'],
      [stayed, 'atlas'],
    ])
  })

  test('sessionSpend returns null for agy items, transcript-less panes, and setups without Codex/pi dirs', async () => {
    const dir = isolatedHome()
    const home = join(dir, 'home')
    const cfg = cfgOf(home)
    const deps = {
      cfg,
      codex: createCodexHome(join(home, 'no-codex')),
      profiles: () => profileSet([], join(home, '.claude')),
      homes: createProfileHomes(),
    }
    const base: Item = {
      key: 'pane-1',
      session: null,
      pane: 'p1',
      workspace: 'ws',
      cwd: home,
      status: 'idle',
      name: 'anna',
      autoName: 'anna',
      category: 'atlas',
      categorySet: true,
      column: 'idle',
      attention: '',
    }
    expect(await sessionSpend(deps, base)).toBeNull()
    expect(
      await sessionSpend(deps, { ...base, agent: 'agy', session: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
    ).toBeNull()
  })

  test('node spend waits 15 seconds through a week and 45 for longer reports', () => {
    expect(nodeSpendTimeoutMs(1)).toBe(15_000)
    expect(nodeSpendTimeoutMs(7)).toBe(15_000)
    expect(nodeSpendTimeoutMs(8)).toBe(45_000)
    expect(nodeSpendTimeoutMs(92)).toBe(45_000)
  })

  test('collectSpend tags card.moved.to unless modified after move, and collectBoardSpend merges online/offline/old/timeout nodes', async () => {
    const dir = isolatedHome()
    const home = join(dir, 'home')
    const claudeRoot = join(home, '.claude')
    const atlasDir = join(home, 'atlas')
    mkdirSync(atlasDir, { recursive: true })
    const cProj = join(claudeRoot, 'projects', projectFolderName(atlasDir))
    mkdirSync(cProj, { recursive: true })

    const movedId = '66666666-6666-4666-8666-666666666666'
    const resumedId = '77777777-7777-4777-8777-777777777777'
    const movedFile = join(cProj, `${movedId}.jsonl`)
    const resumedFile = join(cProj, `${resumedId}.jsonl`)

    writeFileSync(
      movedFile,
      `${JSON.stringify({
        type: 'assistant',
        cwd: atlasDir,
        timestamp: '2026-11-23T10:00:00Z',
        message: { id: 'mv1', usage: { input_tokens: 100, output_tokens: 50 } },
      })}\n`,
    )
    const moveAt = Date.now()
    utimesSync(movedFile, new Date(moveAt), new Date(moveAt))
    writeCard(movedId, { name: 'moved-sess', category: 'atlas', moved: { to: 'server-1', at: moveAt } })

    writeFileSync(
      resumedFile,
      `${JSON.stringify({
        type: 'assistant',
        cwd: atlasDir,
        timestamp: '2026-11-23T10:05:00Z',
        message: { id: 'rs1', usage: { input_tokens: 200, output_tokens: 50 } },
      })}\n`,
    )
    const oldMoveAt = Date.now() - 60_000
    writeCard(resumedId, { name: 'resumed-sess', category: 'atlas', moved: { to: 'server-1', at: oldMoveAt } })

    const cfg = cfgOf(home)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeRoot, hidden: false, color: 'cyan' }],
      claudeRoot,
    )
    const deps = {
      profiles: () => profiles,
      homes: createProfileHomes(),
      codex: createCodexHome(join(home, 'no-codex')),
    }

    // Without nodes: unchanged single-machine report (no devices array and no movedTo)
    const single = await collectBoardSpend({
      cfg,
      deps,
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
    })
    expect('devices' in single).toBe(false)
    expect(single.sessions.every(s => !('movedTo' in s))).toBe(true)

    // With includeMoved: true (used internally for multi-device merge): tags movedId, skips resumedId
    const withMoved = await collectSpend({
      cfg,
      deps,
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
      includeMoved: true,
    })
    expect(withMoved.sessions.find(s => s.key === movedId)?.movedTo).toBe('server-1')
    expect(withMoved.sessions.find(s => s.key === resumedId)?.movedTo).toBeUndefined()

    const conf = nodesConfig(
      {
        id: 'laptop',
        order: ['local', 'server-1', 'server-2', 'server-3', 'server-4'],
        devices: {
          local: { title: 'Laptop' },
          'server-1': { title: 'Server 1', link: { kind: 'direct', url: 'http://127.0.0.1:1' } },
          'server-2': { title: 'Server 2', link: { kind: 'direct', url: 'http://127.0.0.1:2' } },
          'server-3': { title: 'Server 3', link: { kind: 'direct', url: 'http://127.0.0.1:3' } },
          'server-4': { title: 'Server 4', link: { kind: 'direct', url: 'http://127.0.0.1:4' } },
        },
      },
      'laptop',
    )
    if (!conf) throw new Error('expected valid nodesConfig')

    const s1Report: SpendReport = {
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      lane: null,
      total: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 },
      lanes: [],
      days: [],
      sessions: [
        {
          key: movedId,
          name: 'moved-sess',
          lane: 'atlas',
          agent: 'claude',
          counts: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 },
          byDay: {
            '2026-11-23': { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600, responses: 2 },
          },
        },
      ],
    }

    const fakeLinks: Record<string, Link> = {
      'server-1': {
        state: () => ({ state: 'online', since: 1, heardAt: 1 }),
        fetch: async (path: string) => {
          expect(path).toContain('local=1')
          expect(path).toContain('moved=1')
          return Response.json(s1Report)
        },
      } as unknown as Link,
      'server-2': {
        state: () => ({ state: 'offline', since: 1, reason: 'down', detail: 'down' }),
        fetch: async () => new Response('offline', { status: 503 }),
      } as unknown as Link,
      'server-3': {
        state: () => ({ state: 'online', since: 1, heardAt: 1 }),
        fetch: async () => Response.json({ error: 'not found' }, { status: 404 }),
      } as unknown as Link,
      'server-4': {
        state: () => ({ state: 'online', since: 1, heardAt: 1 }),
        fetch: async (_path: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          }),
      } as unknown as Link,
    }

    const merged = await collectBoardSpend({
      cfg,
      deps,
      from: '2026-11-23',
      to: '2026-11-23',
      zone: 'UTC',
      codexRoots: [],
      piRoots: [],
      nodeTimeoutMs: 25,
      nodes: { conf, links: { link: id => fakeLinks[id] ?? null } },
    })

    // movedId counted once (on server-1: 600), resumedId counted on laptop (250); movedTo stripped
    expect(merged.total.total).toBe(850)
    // The old node sends no usage or breakdown. Its winning row still contributes to the comparison.
    expect(merged.breakdown?.total.unpricedTokens).toBe(850)
    expect(merged.breakdown?.profiles.find(p => !p.name)).toMatchObject({ tokens: 600, estimateUsd: null })
    expect(merged.breakdown?.providers[0]?.models.find(m => !m.name)?.tokens).toBe(850)
    expect(merged.sessions.every(s => !('movedTo' in s))).toBe(true)
    expect(merged.devices?.map(d => [d.id, d.status, d.counts?.total, d.detail])).toEqual([
      ['laptop', 'ok', 250, undefined],
      ['server-1', 'ok', 600, undefined],
      ['server-2', 'offline', undefined, undefined],
      ['server-3', 'old', undefined, undefined],
      ['server-4', 'error', undefined, 'timeout'],
    ])

    // A previous release rejects an otherwise valid 43-day request. Preserve ordinary 400s.
    const usage = 'Invalid spend query parameters.'
    const rejected = async (from: string, status: { spendMaxDays?: number } | null, error = usage) => {
      const rejecting = {
        state: () => ({ state: 'online', since: 1, heardAt: 1 }),
        view: () => ({ status, sameCommit: status ? false : null }),
        fetch: async () => Response.json({ error }, { status: 400 }),
      } as unknown as Link
      const report = await collectBoardSpend({
        cfg,
        deps,
        from,
        to: '2026-11-23',
        zone: 'UTC',
        codexRoots: [],
        piRoots: [],
        nodes: { conf, links: { link: id => (id === 'server-1' ? rejecting : null) } },
      })
      return report.devices?.find(d => d.id === 'server-1')
    }
    expect(await rejected('2026-10-12', {})).toMatchObject({ status: 'old', detail: 'range' })
    expect(await rejected('2026-10-13', {})).toMatchObject({ status: 'error', detail: usage })
    expect(await rejected('2026-10-12', null)).toMatchObject({ status: 'error', detail: usage })
    expect(await rejected('2026-10-12', { spendMaxDays: 92 })).toMatchObject({ status: 'error', detail: usage })
    expect(await rejected('2026-10-12', {}, 'Unknown zone')).toMatchObject({ status: 'error', detail: 'Unknown zone' })
    expect(await rejected('2026-10-12', null, '')).toMatchObject({ status: 'error', detail: 'HTTP 400' })
  })
})

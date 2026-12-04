// A card's spend over the chain of its native sessions (#1119): the card sheet's line sums the
// chain's Claude Code sessions, each from its file in its own profile, and says what it covers (agy
// has no spend yet, #1152); the board's report counts a card's earlier sessions into the card's row.
// A card with no chain, or a chain of one link, reads as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rewriteCard } from '../../src/adapters/cards.ts'
import { createCodexHome } from '../../src/adapters/codex-home.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { clearSpendCache } from '../../src/adapters/spend-reader.ts'
import { type ChainLink, chainView } from '../../src/core/card-chain.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { parseClaudeSpend } from '../../src/core/spend.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { collectSpend, sessionSpend } from '../../src/services/spend.ts'
import { isolatedHome } from '../support/env.ts'

afterEach(() => {
  clearSpendCache()
})

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' // Claude Code, in the work profile, a fork
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' // agy
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' // Claude Code again, the card's session now
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' // a session of no chain
const PA = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0' // an earlier session of the probes below
const PC = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0'
const PD = 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0'
const FORK_AT = Date.parse('2026-11-22T10:00:00Z')
const MOVED_1 = Date.parse('2026-11-23T08:00:00Z')
const MOVED_2 = Date.parse('2026-11-23T09:00:00Z')

const line = (obj: unknown): string => JSON.stringify(obj)
const turn = (id: string, at: string, input: number, output: number): string =>
  line({
    type: 'assistant',
    timestamp: at,
    message: { id, model: 'claude-sonnet-4-6', usage: { input_tokens: input, output_tokens: output } },
  })
const rendered = (id: string, at: string): string =>
  line({
    type: 'assistant',
    timestamp: at,
    message: {
      id,
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  })

const LINES: Record<string, string[]> = {
  // The parent's turn the fork copied (before FORK_AT), then the fork's own.
  [A]: [
    turn('parent-1', '2026-11-22T09:00:00Z', 9000, 900),
    turn('a1', '2026-11-22T12:00:00Z', 100, 50),
    turn('a2', '2026-11-23T07:00:00Z', 200, 20),
  ],
  // What the board rendered of A and B (zero usage), then its own turn.
  [C]: [
    rendered('r1', '2026-11-22T12:00:00Z'),
    rendered('r2', '2026-11-23T08:30:00Z'),
    turn('c1', '2026-11-23T10:00:00Z', 300, 30),
  ],
  [D]: [turn('d1', '2026-11-23T11:00:00Z', 40, 2)],
  // 100 before it moved on, 1000 once resumed by hand (the first probe).
  [PA]: [turn('pa1', '2026-11-22T12:00:00Z', 60, 40), turn('pa2', '2026-11-23T12:00:00Z', 900, 100)],
  [PC]: [turn('pc1', '2026-11-23T13:00:00Z', 8, 2)],
  [PD]: [turn('pd1', '2026-11-23T14:00:00Z', 1, 0)],
}

function cfgOf(home: string): Config {
  return {
    language: 'en',
    categories: [
      { id: 'atlas', title: 'Atlas', color: 'cyan', paths: [join(home, 'atlas')] },
      { id: 'personal', title: 'Personal', color: 'green', paths: [] },
      { id: 'other', title: 'Other', color: 'gray', paths: [] },
    ],
    placement: 'workspace',
    workspace: 'Board',
    refreshSec: 2,
    wakeUrl: null,
    scheduleWaitMin: 240,
  }
}

/** Two profiles, a folder in the atlas lane, the sessions' files in their profiles. */
function setup(files: Record<string, string> = { [A]: 'work', [C]: 'default', [D]: 'default' }) {
  const home = join(isolatedHome(), 'home')
  const dirs = { default: join(home, '.claude'), work: join(home, '.claude-work') }
  const cwd = join(home, 'atlas', 'Проект 100% x')
  mkdirSync(cwd, { recursive: true })
  const paths: Record<string, string> = {}
  for (const [id, profile] of Object.entries(files)) {
    const proj = join(dirs[profile as keyof typeof dirs], 'projects', projectFolderName(cwd))
    mkdirSync(proj, { recursive: true })
    paths[id] = join(proj, `${id}.jsonl`)
    writeFileSync(paths[id], `${(LINES[id] ?? []).join('\n')}\n`)
  }
  const profiles = profileSet(
    [
      { id: 'default', title: 'Default', dir: dirs.default, hidden: false, color: 'cyan' },
      { id: 'work', title: 'Work', dir: dirs.work, hidden: false, color: 'teal' },
    ],
    dirs.default,
  )
  const cfg = cfgOf(home)
  const deps = {
    cfg,
    profiles: () => profiles,
    homes: createProfileHomes(),
    codex: createCodexHome(join(home, 'no-codex')),
  }
  return { home, cwd, paths, cfg, deps }
}

const CHAIN: ChainLink[] = [
  {
    provider: 'claude',
    profile: 'work',
    session: A,
    to: MOVED_1,
    card: { profile: 'work', forkOf: D, forkAt: FORK_AT },
  },
  { provider: 'agy', session: B, from: MOVED_1, to: MOVED_2, card: {} },
  { provider: 'claude', profile: 'default', session: C, from: MOVED_2 },
]

function itemOf(fields: Partial<Item> & Pick<Item, 'key' | 'cwd'>): Item {
  return {
    session: fields.key,
    pane: 'w1:p1',
    workspace: 'ws',
    status: 'idle',
    name: 'Moved card',
    autoName: 'Moved card',
    category: 'atlas',
    categorySet: true,
    column: 'idle',
    attention: '',
    ...fields,
  }
}

const counts = (input: number, output: number, responses: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  total: input + output,
  responses,
})

describe("the card sheet's spend over the chain", () => {
  test('two Claude Code sessions in two profiles summed, days merged; the agy one named as not counted', async () => {
    const { cwd, paths, deps } = setup()
    rewriteCard(C, () => ({ key: C, name: 'Moved card', category: 'atlas', chain: CHAIN }))
    const item = itemOf({ key: C, cwd, agent: 'claude', transcript: paths[C] ?? '', chain: chainView(CHAIN) })
    const spend = await sessionSpend(deps, item, { zone: 'UTC' })
    // A from its fork on (its parent's copied turn left out), the rendered history of C counted as nothing.
    expect(spend).toEqual({
      total: counts(600, 100, 3),
      byDay: { '2026-11-22': counts(100, 50, 1), '2026-11-23': counts(500, 50, 2) },
      chain: { sessions: 3, counted: 2, agy: 1, missing: 0, elsewhere: 0 },
    })
  })

  test("an agy card's line is its earlier Claude Code session's, its own named as not counted", async () => {
    const { cwd, deps } = setup()
    const chain: ChainLink[] = [
      { provider: 'claude', profile: 'work', session: A, to: MOVED_1, card: { forkAt: FORK_AT } },
      { provider: 'agy', session: B, from: MOVED_1 },
    ]
    rewriteCard(B, () => ({ key: B, chain }))
    const item = itemOf({ key: B, cwd, agent: 'agy', chain: chainView(chain) })
    const spend = await sessionSpend(deps, item, { zone: 'UTC' })
    expect(spend?.total.total).toBe(370)
    expect(spend?.chain).toEqual({ sessions: 2, counted: 1, agy: 1, missing: 0, elsewhere: 0 })
    // Nothing of a Claude Code session to count: no line, as for an agy card before.
    const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    const bare = await sessionSpend(
      deps,
      itemOf({
        key: F,
        cwd,
        agent: 'agy',
        chain: [
          { provider: 'claude', session: 'gone' },
          { provider: 'agy', session: F },
        ],
      }),
      { zone: 'UTC' },
    )
    expect(bare).toBeNull()
  })

  test("a link with no profile known here is looked for in every profile's folder; one not found is not counted", async () => {
    const { cwd, paths, deps } = setup()
    // No card on disk: the item's chain alone (no fork known, so A's copied parent turn counts).
    const chain = [
      { provider: 'claude', profile: 'gone', session: A, to: MOVED_1 },
      { provider: 'claude', session: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', from: MOVED_1, to: MOVED_2 },
      { provider: 'claude', profile: 'default', session: C, from: MOVED_2 },
    ]
    const item = itemOf({ key: C, cwd, agent: 'claude', transcript: paths[C] ?? '', chain })
    const spend = await sessionSpend(deps, item, { zone: 'UTC' })
    expect(spend?.total.total).toBe(9900 + 150 + 220 + 330)
    expect(spend?.chain).toEqual({ sessions: 3, counted: 2, agy: 0, missing: 1, elsewhere: 0 })
  })

  test("a session whose file is gone, or of another agent, is named as not read, the card's own too", async () => {
    const { cwd, deps } = setup()
    const chain = [
      { provider: 'claude', profile: 'work', session: A, to: MOVED_1 },
      { provider: 'codex', session: '0199aaaa-0000-7000-8000-000000000001', from: MOVED_1, to: MOVED_2 },
      { provider: 'claude', profile: 'default', session: C, from: MOVED_2 },
    ]
    // Its own session's file removed (Claude Code removes old ones): the earlier one still counts.
    const item = itemOf({ key: C, cwd, agent: 'claude', transcript: join(cwd, 'gone.jsonl'), chain })
    const spend = await sessionSpend(deps, item, { zone: 'UTC' })
    expect(spend?.total.total).toBe(9900 + 150 + 220)
    expect(spend?.chain).toEqual({ sessions: 3, counted: 1, agy: 0, missing: 2, elsewhere: 0 })
  })

  test('no chain, or a chain of one link: the same numbers as before, nothing about a chain', async () => {
    const { cwd, paths, deps } = setup()
    const plain = parseClaudeSpend(LINES[D] ?? [], { zone: 'UTC' })
    for (const key of [D, 'pane-7', 'Проект 100% anna b']) {
      const item = itemOf({ key, session: D, cwd, agent: 'claude', transcript: paths[D] ?? '', name: key })
      expect(await sessionSpend(deps, item, { zone: 'UTC' })).toEqual(plain)
      const one = await sessionSpend(deps, { ...item, chain: [{ provider: 'claude', session: D }] }, { zone: 'UTC' })
      expect(one).toEqual(plain)
      expect(one).not.toHaveProperty('chain')
    }
    expect(await sessionSpend(deps, itemOf({ key: 'pane-8', session: null, cwd }), { zone: 'UTC' })).toBeNull()
    expect(await sessionSpend(deps, itemOf({ key: B, cwd, agent: 'agy' }), { zone: 'UTC' })).toBeNull()
  })
})

describe('an earlier session counted once, on the sheet as in the report', () => {
  const range = { from: '2026-11-22', to: '2026-11-23', zone: 'UTC', codexRoots: [], piRoots: [] }
  const probe = (withD = true) => setup({ [PA]: 'default', [PC]: 'default', ...(withD && { [PD]: 'work' }) })
  const link = (session: string, to: number): ChainLink => ({ provider: 'claude', session, to })
  const head = (session: string, from: number): ChainLink => ({ provider: 'claude', session, from })
  const rows = async (s: ReturnType<typeof setup>) =>
    (await collectSpend({ ...range, cfg: s.cfg, deps: s.deps })).sessions.map(r => [r.key, r.counts.total])

  test('a session resumed by hand, with a card of its own again, is counted on that card only', async () => {
    const s = probe(false)
    const chain = [link(PA, MOVED_1), head(PC, MOVED_1)]
    rewriteCard(PC, () => ({ key: PC, chain }))
    rewriteCard(PA, () => ({ key: PA, name: 'Resumed by hand' }))
    const c = await sessionSpend(
      s.deps,
      itemOf({ key: PC, cwd: s.cwd, agent: 'claude', transcript: s.paths[PC] ?? '', chain: chainView(chain) }),
      { zone: 'UTC' },
    )
    const a = await sessionSpend(
      s.deps,
      itemOf({ key: PA, cwd: s.cwd, agent: 'claude', transcript: s.paths[PA] ?? '' }),
      {
        zone: 'UTC',
      },
    )
    expect([c?.total.total, a?.total.total]).toEqual([10, 1100])
    expect(c?.chain).toEqual({ sessions: 2, counted: 1, agy: 0, missing: 0, elsewhere: 1 })
    expect(await rows(s)).toEqual([
      [PA, 1100],
      [PC, 10],
    ])
  })

  test('two cards naming one earlier session: the card that left it last has it, on the sheet as in the report', async () => {
    const s = probe()
    const cChain = [link(PA, MOVED_1), head(PC, MOVED_1)]
    const dChain = [link(PA, MOVED_2), head(PD, MOVED_2)]
    rewriteCard(PC, () => ({ key: PC, chain: cChain }))
    rewriteCard(PD, () => ({ key: PD, chain: dChain }))
    const sheet = async (key: string, chain: ChainLink[]) =>
      (
        await sessionSpend(
          s.deps,
          itemOf({ key, cwd: s.cwd, agent: 'claude', transcript: s.paths[key] ?? '', chain: chainView(chain) }),
          { zone: 'UTC' },
        )
      )?.total.total
    expect([await sheet(PC, cChain), await sheet(PD, dChain)]).toEqual([10, 1101])
    expect(await rows(s)).toEqual([
      [PD, 1101],
      [PC, 10],
    ])
  })

  test('two cards that left it at the same time: the smaller key has it, on the sheet as in the report', async () => {
    const s = probe()
    const cChain = [link(PA, MOVED_1), head(PC, MOVED_1)]
    const dChain = [link(PA, MOVED_1), head(PD, MOVED_1)]
    // Written in the other order too: the rule does not go by the order the cards are listed in.
    rewriteCard(PD, () => ({ key: PD, chain: dChain }))
    rewriteCard(PC, () => ({ key: PC, chain: cChain }))
    const sheet = async (key: string, chain: ChainLink[]) =>
      (
        await sessionSpend(
          s.deps,
          itemOf({ key, cwd: s.cwd, agent: 'claude', transcript: s.paths[key] ?? '', chain: chainView(chain) }),
          { zone: 'UTC' },
        )
      )?.total.total
    expect([await sheet(PC, cChain), await sheet(PD, dChain)]).toEqual([1110, 1])
    expect(await rows(s)).toEqual([
      [PC, 1110],
      [PD, 1],
    ])
  })

  test('a link naming a profile whose folder no longer has its file: found in another, on the sheet as in the report', async () => {
    const s = probe()
    // PA was left in the work profile; the board has moved its file to the default one since.
    const chain: ChainLink[] = [{ provider: 'claude', profile: 'work', session: PA, to: MOVED_1 }, head(PC, MOVED_1)]
    rewriteCard(PC, () => ({ key: PC, chain }))
    const c = await sessionSpend(
      s.deps,
      itemOf({ key: PC, cwd: s.cwd, agent: 'claude', transcript: s.paths[PC] ?? '', chain: chainView(chain) }),
      { zone: 'UTC' },
    )
    expect(c?.total.total).toBe(1110)
    expect(c?.chain).toEqual({ sessions: 2, counted: 2, agy: 0, missing: 0, elsewhere: 0 })
    expect(await rows(s)).toEqual([
      [PC, 1110],
      [PD, 1],
    ])
  })
})

describe("the board's report over the chain", () => {
  const range = { from: '2026-11-22', to: '2026-11-23', zone: 'UTC', codexRoots: [], piRoots: [] }

  test("a card's earlier session is counted into the card's row, not as a row of its own", async () => {
    const { cfg, deps } = setup()
    rewriteCard(C, () => ({ key: C, name: 'Moved card', category: 'personal', chain: CHAIN }))
    const report = await collectSpend({ ...range, cfg, deps })
    expect(report.sessions.map(s => [s.key, s.name, s.lane, s.agent, s.counts.total])).toEqual([
      [C, 'Moved card', 'personal', 'claude', 700],
      [D, 'dddddddd', 'other', 'claude', 42],
    ])
    expect(report.sessions.find(s => s.key === A)).toBeUndefined()
    expect(report.sessions[0]?.byDay).toEqual({
      '2026-11-22': counts(100, 50, 1),
      '2026-11-23': counts(500, 50, 2),
    })
    expect(report.lanes.map(l => [l.lane, l.counts.total, l.sessions])).toEqual([
      ['personal', 700, 1],
      ['other', 42, 1],
    ])
    // Its lane filter counts the earlier session too.
    const personal = await collectSpend({ ...range, cfg, deps, lane: 'personal' })
    expect(personal.sessions.map(s => [s.key, s.counts.total])).toEqual([[C, 700]])
  })

  test("with the board's items, the card's row has its item's name and lane; an agy card's row is its earlier sessions'", async () => {
    const { cwd, paths, cfg, deps } = setup()
    rewriteCard(C, () => ({ key: C, chain: CHAIN }))
    const agyChain: ChainLink[] = [
      { provider: 'claude', profile: 'default', session: D, to: MOVED_1 },
      { provider: 'agy', session: B, from: MOVED_1 },
    ]
    rewriteCard(B, () => ({ key: B, chain: agyChain }))
    const items = [
      itemOf({
        key: C,
        cwd,
        agent: 'claude',
        transcript: paths[C] ?? '',
        name: 'Its item',
        category: 'personal',
        chain: chainView(CHAIN),
      }),
      itemOf({ key: B, cwd, agent: 'agy', name: 'Проект 100% agy', category: 'atlas', chain: chainView(agyChain) }),
    ]
    const report = await collectSpend({ ...range, cfg, deps, items })
    expect(report.sessions.map(s => [s.key, s.name, s.lane, s.agent, s.counts.total])).toEqual([
      [C, 'Its item', 'personal', 'claude', 700],
      [B, 'Проект 100% agy', 'atlas', 'claude', 42],
    ])
  })
})

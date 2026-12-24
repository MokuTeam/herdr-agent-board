// The model on the card of a session that moved to another agent (#1179, services/board.ts
// withoutCarriedModel), on the web board's server with the model rule on (#429): until the session's
// first turn there its records hold only the turns the move carried, and the model of the last one is the
// source's. The card shows what the move asked for, or none, and no "expected Opus" tag; from its first
// turn on, what it runs. Cards that did not move, or followed their session within one agent: as before.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Item } from '../../src/core/types.ts'
import { serveBoard } from '../support/board-server.ts'
import { sandbox } from '../support/sandbox.ts'

const AT = Date.now() - 60_000
const HAIKU = 'claude-haiku-5-5'
const CARBON = 'gemini-4-carbon-low'
const id = (n: number) => `18fb0773-7c19-4e3d-8e9b-ceadaef2921${n}`
const [ASKED, PLAIN, RAN, OWN, BACK, REKEYED] = [1, 2, 3, 4, 5, 6].map(id) as [
  string,
  string,
  string,
  string,
  string,
  string,
]
const iso = (at: number) => new Date(at).toISOString()

test('a moved card shows the model asked for or none until its first turn, and no wrong-model tag; the others as before', async () => {
  const box = await sandbox()
  const cwd = join(box.dir, 'Проект 50% x')
  mkdirSync(cwd, { recursive: true })
  const agyRoot = join(box.dir, 'Agy дом 100%')
  /** An agy conversation whose answers ran on `models`, each at its time. */
  const agy = (session: string, ...models: [string, number][]) => {
    const dir = join(agyRoot, 'brain', session, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    const lines = models.flatMap(([model, at], i) => [
      { step_index: 2 * i, type: 'USER_INPUT', created_at: iso(at - 1000), content: 'Посчитай 50%' },
      { step_index: 2 * i + 1, type: 'PLANNER_RESPONSE', created_at: iso(at), model, content: 'Готово.' },
    ])
    writeFileSync(join(dir, 'transcript.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
  }
  agy(ASKED, [HAIKU, AT - 5000])
  agy(PLAIN, [HAIKU, AT - 5000])
  agy(RAN, [HAIKU, AT - 5000], [CARBON, AT + 5000])
  agy(OWN, [HAIKU, AT - 5000])
  const claude = join(box.dir, 'home', '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(claude, { recursive: true })
  for (const [session, model] of [
    [BACK, 'unknown'],
    [REKEYED, HAIKU],
  ] as const)
    writeFileSync(
      join(claude, `${session}.jsonl`),
      `${JSON.stringify({ type: 'assistant', timestamp: iso(AT - 5000), message: { model, content: [{ type: 'text', text: 'Done.' }] } })}\n`,
    )
  mkdirSync(box.cards, { recursive: true })
  const card = (key: string, from: string, to: string, more: Record<string, unknown> = {}) =>
    writeFileSync(
      join(box.cards, `${key}.json`),
      JSON.stringify({
        key,
        chain: [
          { provider: from, session: `${key.slice(0, -1)}f`, to: AT },
          { provider: to, session: key, from: AT },
        ],
        ...more,
      }),
    )
  card(ASKED, 'claude', 'agy', { modelWant: CARBON })
  card(PLAIN, 'claude', 'agy')
  card(RAN, 'claude', 'agy', { modelWant: 'gemini-4-neon-high' })
  card(BACK, 'agy', 'claude')
  card(REKEYED, 'claude', 'claude')
  const pane = (session: string, agent: string, n: number) => ({
    pane_id: `p${n}`,
    agent,
    agent_session: { value: session },
    agent_status: 'idle',
    cwd,
  })
  const panes = [
    ...[ASKED, PLAIN, RAN, OWN].map((s, i) => pane(s, 'agy', i + 1)),
    pane(BACK, 'claude', 5),
    pane(REKEYED, 'claude', 6),
  ]
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'notification show': { result: null },
  })
  const { url } = await serveBoard(
    box,
    { language: 'en', models: { expect: 'opus' } },
    { ANTIGRAVITY_APP_DATA_DIR: agyRoot },
  )
  let items: Item[] = []
  for (let i = 0; i < 200 && !items.length; i++) {
    const b = (await (await fetch(`${url}/api/board`)).json()) as { stale: boolean; items: Item[] }
    if (!b.stale) items = b.items
    else await Bun.sleep(25)
  }
  const shown = new Map(items.map(i => [i.key, [i.model, i.effort, i.modelWrong ?? null]]))
  const wrong = { runs: HAIKU, want: 'opus' }
  expect([ASKED, PLAIN, RAN, OWN, BACK, REKEYED].map(k => shown.get(k))).toEqual([
    [CARBON, 'low', null],
    [null, null, null],
    [CARBON, 'low', null],
    // An agy conversation that never moved, and a card that followed its session within Claude Code.
    [HAIKU, null, wrong],
    [null, null, null],
    [HAIKU, null, wrong],
  ])
  // The start asked for is on the card either way, and the conversation is whole.
  expect(items.find(i => i.key === ASKED)).toMatchObject({ modelAsked: CARBON, lastText: 'Готово.' })
}, 30_000)

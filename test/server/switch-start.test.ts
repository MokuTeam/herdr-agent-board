// The web board's side of board switch (#1117), in a board run against the fake herdr: a move cut
// short before the board started is undone at its start, one cut short after it (a board switch the
// MCP adapter's 120 s stopped in its ready wait, say) at the board's next look, and the card follows
// a move through POST /api/switch/commit only when the record of the move says its target runs.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readCard, writeCard } from '../../src/adapters/cards.ts'
import {
  createMoveRecord,
  listMoveRecords,
  type MoveRecord,
  readMoveRecord,
  switchesDir,
} from '../../src/adapters/switch-records.ts'
import { chainOf } from '../../src/core/card-chain.ts'
import { serveBoard } from '../support/board-server.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
const AGY = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'

/** `fn` with this process's state folder the sandbox's, as the board in it has it. */
function inBox<T>(box: Sandbox, fn: () => T): T {
  const was = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
  try {
    return fn()
  } finally {
    if (was === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = was
  }
}

const record = (key: string, pid: number, phase: MoveRecord['phase']): MoveRecord => ({
  v: 1,
  pid,
  at: Date.now(),
  phase,
  key,
  name: 'Anna',
  pane: 'p',
  cwd: '/w',
  label: null,
  log: `claude-${key}`,
  source: { agent: 'claude', session: key, profile: 'default' },
  target: { agent: 'agy', session: AGY },
})

describe('the web board and board switch', () => {
  let box: Sandbox
  let base = ''
  const cleanups: (() => void | Promise<void>)[] = []

  beforeAll(async () => {
    box = await sandbox({ after: fn => void cleanups.push(fn) })
    box.state({
      'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } },
      'pane get': { error: 'pane not found', code: 'pane_not_found' },
    })
    // Cut short before the board started, nothing done yet but the checks.
    inBox(box, () => createMoveRecord(record(OTHER, 0, 'checked')))
    base = (await serveBoard(box)).url
  })
  afterAll(async () => {
    for (const fn of cleanups) await fn()
  })

  test('a move cut short before the start is undone at it', async () => {
    await until(() => inBox(box, () => listMoveRecords().every(r => r.key !== OTHER)), 10_000)
  })

  test('the card follows only the move a record says is ready, then once again is ok', async () => {
    inBox(box, () => writeCard(SID, { name: 'Anna', note: 'kept' }))
    const commit = (to: string) =>
      fetch(`${base}/api/switch/commit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ from: SID, to }),
      }).then(async r => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }))
    expect((await commit(AGY)).status).toBe(409)
    // Without the board header: refused before the route.
    const bare = await fetch(`${base}/api/switch/commit`, {
      method: 'POST',
      body: JSON.stringify({ from: SID, to: AGY }),
    })
    expect(bare.status).toBeGreaterThanOrEqual(400)
    inBox(box, () => createMoveRecord(record(SID, process.pid, 'committing')))
    expect(await commit(AGY)).toEqual({ status: 200, body: { ok: true } })
    const card = inBox(box, () => [readCard(SID), readCard(AGY)])
    expect(card[0]).toBeNull()
    expect([card[1]?.note, card[1]?.sessionLog]).toEqual(['kept', `claude-${SID}`])
    expect(chainOf(card[1] ?? null)?.map(l => l.provider)).toEqual(['claude', 'agy'])
    expect(await commit(AGY)).toEqual({ status: 200, body: { ok: true } })
  }, 30_000)
})

describe("a move cut short after the board started: the board's next look settles it", () => {
  const LATE = '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b'
  const cleanups: (() => void | Promise<void>)[] = []
  afterAll(async () => {
    for (const fn of cleanups) await fn()
  })

  test('a record left in the ready wait, its target up since: finished, and the folder goes with it', async () => {
    const box = await sandbox({ after: fn => void cleanups.push(fn) })
    box.state({
      'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } },
      'pane get': {
        result: { pane: { pane_id: 'p', agent: 'agy', agent_status: 'idle', agent_session: { value: AGY } } },
      },
    })
    await serveBoard(box, {}, { BOARD_SWITCH_LOOK_MS: '200' })
    // No move at the start; then a board switch stopped while its target was starting.
    expect(inBox(box, () => existsSync(switchesDir()))).toBe(false)
    inBox(box, () => {
      writeCard(LATE, { name: 'Anna', note: 'kept' })
      createMoveRecord({ ...record(LATE, 0, 'starting'), typedAt: Date.now() - 5_000 })
    })
    await until(() => inBox(box, () => !readMoveRecord(LATE)), 10_000)
    const card = inBox(box, () => [readCard(LATE), readCard(AGY)])
    expect(card[0]).toBeNull()
    expect([card[1]?.note, card[1]?.sessionLog]).toEqual(['kept', `claude-${LATE}`])
    expect(inBox(box, () => existsSync(switchesDir()))).toBe(false)
  }, 30_000)
})

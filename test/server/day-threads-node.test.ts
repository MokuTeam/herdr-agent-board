// A MokuPilot day on a node goes on in a new conversation (#1358), end to end: the node's board reads
// its day folder and says on the day's card what it follows on from; the master, which has the
// threads, moves the day's open ones to the new conversation, each time the day goes on.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { createThread, getThread } from '../../src/adapters/work-thread-store.ts'
import { dayName } from '../../src/core/mokupilot-day.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'

const DAYS = ['a1', 'a2', 'a3'].map(n => `01a279f4-3909-7e70-bc61-aea44d7687${n}`)

/** The day's `n`th conversation running, as MokuPilot writes it. */
function dayRuns(box: Sandbox, n: number): void {
  const folder = join(box.env.HOME as string, '.meeting-copilot', 'day', dayName(new Date()))
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, 'state.json'),
    JSON.stringify({
      provider: 'codex',
      cwd: box.dir,
      name: `work-c${n}`,
      mode: 'agent',
      fork_session: DAYS[n],
      rotated_from: DAYS.slice(0, n),
      ended_at: null,
    }),
  )
}

test("a day on a node: its open threads on the master follow it, a closed one and another session's do not", async () => {
  const pair = await nodePair({
    masterCfg: { threads: true, refreshSec: 1 },
    masterPanes: () => [],
    panes: () => [],
    nodeCfg: () => ({ refreshSec: 1 }),
    nodeSetup: (_id, box) => dayRuns(box, 0),
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const at = (n: number): string => `@${node.id}:${DAYS[n]}`

  const file = join(pair.master.box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'board.db')
  const db = openDb({ path: file, create: true })
  if (!db) throw new Error('no board.db')
  try {
    const day = { kind: 'session' as const, key: at(0), name: 'work-c0' }
    const ben = { kind: 'session' as const, key: 'ben-key', name: 'Бен 100%' }
    const [made, held, closed, other] = db.write('test', tx => [
      createThread(tx, { lane: 'atlas', title: 'map', status: 'doing', author: day, assignee: ben, at: 1 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'tiles', status: 'doing', author: ben, assignee: day, at: 2 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'docs', status: 'done', author: day, at: 3 }).head.id,
      createThread(tx, { lane: 'atlas', title: 'units', status: 'doing', author: ben, at: 4 }).head.id,
    ]) as [string, string, string, string]
    const key = (id: string, who: 'createdBy' | 'assignee') => {
      const p = getThread(db, id)?.[who]
      return p?.kind === 'session' ? p.key : null
    }
    for (const n of [1, 2]) {
      dayRuns(node.box, n)
      await until(() => key(made, 'createdBy') === at(n), 20_000)
      expect(key(held, 'assignee')).toBe(at(n))
    }
    expect([key(made, 'assignee'), key(held, 'createdBy')]).toEqual([ben.key, ben.key])
    expect([key(closed, 'createdBy'), key(other, 'createdBy')]).toEqual([at(0), ben.key])
  } finally {
    db.close()
  }
}, 90_000)

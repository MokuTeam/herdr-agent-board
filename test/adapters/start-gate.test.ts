// The start gate's tickets (src/adapters/start-gate.ts, #1207) over a temp folder, with the memory
// reading and the setting given: at most so many at once, in the order asked, none while memory is
// short, a wait that runs out says why, and a ticket whose process is gone counts no more.
import { afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStartGate, START_CANCELLED, type StartGate } from '../../src/adapters/start-gate.ts'
import type { StartWait } from '../../src/core/start-gate.ts'

const made: string[] = []
const pace = process.env.BOARD_TEST_PACE
const lockMs = process.env.BOARD_LOCK_TIMEOUT_MS
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  if (pace === undefined) delete process.env.BOARD_TEST_PACE
  else process.env.BOARD_TEST_PACE = pace
  if (lockMs === undefined) delete process.env.BOARD_LOCK_TIMEOUT_MS
  else process.env.BOARD_LOCK_TIMEOUT_MS = lockMs
})
/** A temp folder for the tickets; the gate's look again every 20 ms. */
const folder = (): string => {
  process.env.BOARD_TEST_PACE = '0.02'
  const dir = mkdtempSync(join(tmpdir(), 'board-start-gate-'))
  made.push(dir)
  return dir
}

type Room = { freeMb: number; warnMb: number } | null
const gateIn = (
  dir: string,
  o: { atOnce?: number; waitSec?: number; room?: () => Room; alive?: (pid: number) => boolean } = {},
): StartGate =>
  createStartGate({
    dir,
    rule: () => ({ atOnce: o.atOnce ?? 2, waitSec: o.waitSec ?? 30 }),
    headroom: async () => o.room?.() ?? null,
    ...(o.alive && { alive: o.alive }),
  })

/** The tickets in the folder, as written. */
const tickets = (dir: string): Record<string, unknown>[] =>
  readdirSync(dir)
    .filter(n => n.endsWith('.json'))
    .map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')))
const named = (dir: string, name: string) => tickets(dir).find(t => t.name === name)

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(ok: () => boolean, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !ok(); await sleep(10)) if (Date.now() > end) throw new Error('timed out')
}

test('at most two at once; the others wait their turn in the order they asked', async () => {
  const dir = folder()
  const gate = gateIn(dir, { atOnce: 2 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  const b = await gate.take({ kind: 'spawn', name: 'B' })
  expect(a.ok && b.ok).toBe(true)
  const order: string[] = []
  const waits: StartWait[] = []
  const c = gate.take({ kind: 'wake', name: 'C', session: 'sid-c', onWait: w => waits.push(w) }).then(r => {
    order.push('C')
    return r
  })
  await until(() => waits.length > 0)
  expect(waits).toEqual([{ kind: 'starts', running: 2, max: 2 }])
  // Its ticket says why it waits, for the board's card; it has no turn yet.
  expect(named(dir, 'C')).toMatchObject({
    kind: 'wake',
    session: 'sid-c',
    wait: { kind: 'starts', running: 2, max: 2 },
  })
  expect(named(dir, 'C')).not.toHaveProperty('since')
  await sleep(100)
  const d = gate.take({ kind: 'wake', name: 'D' }).then(r => {
    order.push('D')
    return r
  })
  await sleep(100)
  expect(order).toEqual([])

  if (a.ok) a.release()
  await until(() => order.length === 1)
  // C asked first: it goes, D waits behind B and C.
  expect(order).toEqual(['C'])
  expect(named(dir, 'C')).toHaveProperty('since')
  expect(named(dir, 'C')).not.toHaveProperty('wait')
  await sleep(100)
  expect(order).toEqual(['C'])

  if (b.ok) b.release()
  await until(() => order.length === 2)
  expect(order).toEqual(['C', 'D'])
  for (const r of [await c, await d]) if (r.ok) r.release()
  expect(tickets(dir)).toEqual([])
})

test('two processes that wake one session: the second begins once the first has ended', async () => {
  const dir = folder()
  // Each with a gate of its own, as the board and the wake process have.
  const [board, wake] = [gateIn(dir, { atOnce: 5 }), gateIn(dir, { atOnce: 5 })]
  const first = await board.take({ kind: 'wake', name: 'A', session: 'sid-a' })
  const waits: StartWait[] = []
  let began = false
  const second = wake.take({ kind: 'wake', name: 'A', session: 'sid-a', onWait: w => waits.push(w) }).then(r => {
    began = true
    return r
  })
  await until(() => waits.length > 0)
  const other = await wake.take({ kind: 'wake', name: 'B', session: 'sid-b' })
  expect([other.ok, began, waits]).toEqual([true, false, [{ kind: 'order', ahead: 1 }]])
  if (first.ok) first.release()
  expect((await second).ok).toBe(true)
})

test('memory under the guard’s warn level holds it; once memory is back it goes', async () => {
  const dir = folder()
  let room: Room = { freeMb: 800, warnMb: 2048 }
  const gate = gateIn(dir, { room: () => room })
  const waits: StartWait[] = []
  let done = false
  const turn = gate.take({ kind: 'wake', name: 'M', onWait: w => waits.push(w) }).then(r => {
    done = true
    return r
  })
  await until(() => waits.length > 0)
  expect(waits).toEqual([{ kind: 'memory', freeMb: 800, needMb: 2048 }])
  await sleep(100)
  expect(done).toBe(false)
  // The same reason is said once.
  expect(waits).toHaveLength(1)
  room = { freeMb: 3000, warnMb: 2048 }
  const r = await turn
  expect(r.ok).toBe(true)
  if (r.ok) r.release()
})

test('a wait that runs out gives up, saying why, and leaves no ticket', async () => {
  const dir = folder()
  const gate = gateIn(dir, { atOnce: 1, waitSec: 0.3 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  expect(await gate.take({ kind: 'spawn', name: 'B' })).toEqual({
    ok: false,
    error: 'waiting for a turn: 1 of 1 starts and wakes under way; gave up after 0.3 s',
  })
  expect(tickets(dir).map(t => t.name)).toEqual(['A'])
  if (a.ok) a.release()

  const short = gateIn(dir, { waitSec: 0.3, room: () => ({ freeMb: 812, warnMb: 2048 }) })
  const r = await short.take({ kind: 'wake', name: 'M' })
  expect(r.ok).toBe(false)
  expect(r.ok ? '' : r.error).toBe(
    'waiting for memory: 812 MB free, the memory guard warns below 2048 MB; gave up after 0.3 s',
  )
  expect(tickets(dir)).toEqual([])
})

test('a ticket whose process is gone counts no more, and the next look removes it', async () => {
  const dir = folder()
  const gone = { id: '000000001-999999-0', kind: 'wake', name: 'Gone', pid: 999_999, at: 1, since: 2 }
  writeFileSync(join(dir, `${gone.id}.json`), JSON.stringify(gone))
  const gate = gateIn(dir, { atOnce: 1, waitSec: 5, alive: pid => pid === process.pid })
  const r = await gate.take({ kind: 'wake', name: 'A' })
  expect(r.ok).toBe(true)
  expect(tickets(dir).map(t => t.name)).toEqual(['A'])
  // Let go of twice: nothing more happens, and the next one has its turn at once.
  if (r.ok) {
    r.release()
    r.release()
  }
  expect(tickets(dir)).toEqual([])
  const next = await gate.take({ kind: 'spawn', name: 'B' })
  expect(next.ok).toBe(true)
  if (next.ok) next.release()
})

test('a folder that cannot be written holds no one back', async () => {
  const dir = folder()
  const blocker = join(dir, 'a-file')
  writeFileSync(blocker, '')
  const gate = gateIn(join(blocker, 'starts'), { atOnce: 1 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  const b = await gate.take({ kind: 'wake', name: 'B' })
  expect(a.ok && b.ok).toBe(true)
})

test('the folder’s lock held by another is waited out at the next look, not taken for a broken folder', async () => {
  const dir = folder()
  // Each look gives up on the lock after 50 ms (json-store.ts lockFile).
  process.env.BOARD_LOCK_TIMEOUT_MS = '50'
  const gate = gateIn(dir, { atOnce: 1 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  if (a.ok) a.release()
  mkdirSync(join(dir, 'gate.lock'))
  let done = false
  const b = gate.take({ kind: 'wake', name: 'B' }).then(r => {
    done = true
    return r
  })
  await sleep(500)
  // Still waiting, its ticket without a turn: the lock that stays held lets no one through.
  expect(done).toBe(false)
  expect(named(dir, 'B')).not.toHaveProperty('since')
  rmdirSync(join(dir, 'gate.lock'))
  const r = await b
  expect(r.ok).toBe(true)
  expect(named(dir, 'B')).toHaveProperty('since')
  if (r.ok) r.release()
  expect(tickets(dir)).toEqual([])
})

test('one whose caller gave up on it stops waiting and leaves no ticket', async () => {
  const dir = folder()
  const gate = gateIn(dir, { atOnce: 1 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  let gaveUp = false
  const b = gate.take({ kind: 'spawn', name: 'B', cancelled: () => gaveUp })
  await until(() => named(dir, 'B')?.wait !== undefined)
  gaveUp = true
  expect(await b).toEqual({ ok: false, error: START_CANCELLED })
  expect(tickets(dir).map(t => t.name)).toEqual(['A'])
  if (a.ok) a.release()
})

test('free memory that moves a little is the same wait: said once; a real change is said again', async () => {
  const dir = folder()
  let looks = 0
  // Tens of MB up and down at every look, as MemAvailable moves; then 400 MB less.
  const room = (): Room => {
    looks++
    return { freeMb: looks > 8 ? 400 : 800 + (looks % 2 ? 37 : -21), warnMb: 2048 }
  }
  const gate = gateIn(dir, { waitSec: 1, room })
  const waits: StartWait[] = []
  const r = await gate.take({ kind: 'wake', name: 'M', onWait: w => waits.push(w) })
  expect(r.ok).toBe(false)
  expect(looks).toBeGreaterThan(10)
  expect(waits).toEqual([
    { kind: 'memory', freeMb: 837, needMb: 2048 },
    { kind: 'memory', freeMb: 400, needMb: 2048 },
  ])
})

test('onWait that throws: the take fails and its ticket goes, holding back no one behind it', async () => {
  const dir = folder()
  const gate = gateIn(dir, { atOnce: 1 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  await expect(
    gate.take({
      kind: 'wake',
      name: 'B',
      onWait: () => {
        throw new Error('the board went away')
      },
    }),
  ).rejects.toThrow('the board went away')
  expect(tickets(dir).map(t => t.name)).toEqual(['A'])
  if (a.ok) a.release()
})

test('the setting is read at each look: one more at once lets the one waiting go', async () => {
  const dir = folder()
  let atOnce = 1
  const gate = createStartGate({ dir, rule: () => ({ atOnce, waitSec: 30 }), headroom: async () => null })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  const b = gate.take({ kind: 'wake', name: 'B' })
  await until(() => named(dir, 'B')?.wait !== undefined)
  atOnce = 2
  const r = await b
  expect(r.ok).toBe(true)
  for (const t of [a, r]) if (t.ok) t.release()
})

test('a caller’s own wait wins over the setting; a ticket with no real pid is not read', async () => {
  const dir = folder()
  writeFileSync(
    join(dir, '000000001-0-0.json'),
    JSON.stringify({ id: '000000001-0-0', kind: 'wake', name: 'Zero', pid: 0, at: 1, since: 2 }),
  )
  const gate = gateIn(dir, { atOnce: 1, waitSec: 30 })
  const a = await gate.take({ kind: 'wake', name: 'A' })
  expect(a.ok).toBe(true)
  const b = await gate.take({ kind: 'spawn', name: 'B', waitSec: 0.2 })
  expect(b).toEqual({ ok: false, error: 'waiting for a turn: 1 of 1 starts and wakes under way; gave up after 0.2 s' })
  if (a.ok) a.release()
})

test('a temporary file a writer left behind goes once it is old; a fresh one stays', async () => {
  const dir = folder()
  const old = join(dir, 'old.tmp')
  const fresh = join(dir, 'fresh.tmp')
  writeFileSync(old, '{')
  writeFileSync(fresh, '{')
  const then = new Date(Date.now() - 5 * 60_000)
  utimesSync(old, then, then)
  const r = await gateIn(dir).take({ kind: 'wake', name: 'A' })
  expect(r.ok).toBe(true)
  if (r.ok) r.release()
  expect(readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual(['fresh.tmp'])
})

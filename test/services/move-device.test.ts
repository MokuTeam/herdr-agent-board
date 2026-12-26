// The master carrying a session between two boards (#616, services/nodes/move-device.ts), against a
// stub of this board's halves and a node's door as a fetch: a step that fails or throws before the
// target's start calls the move off at the source (which wakes it again when it was awake), a start
// that fails does too, a door that does not answer a poll is waited on rather than taken for a
// start that is gone, and once the start has come up what fails is a note and the source is
// finished all the same.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenMoves, type OpenMove } from '../../src/adapters/open-moves.ts'
import { type MovePack, rekeyMovedWatch } from '../../src/core/move-device.ts'
import type { LinkStatus, NodesConfig } from '../../src/core/nodes.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import type { Item } from '../../src/core/types.ts'
import type { WatchEntry } from '../../src/core/watches.ts'
import type { MoveIn } from '../../src/services/move-in.ts'
import type { MoveOut } from '../../src/services/move-out.ts'
import {
  type DeviceMoveOptions,
  type DeviceMoveOutcome,
  type MasterScheduleOps,
  moveToDevice,
  resumeMoves,
} from '../../src/services/nodes/move-device.ts'
import { until } from '../support/sandbox.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const SHA = 'a'.repeat(64)
let dir = ''
let pace: string | undefined
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'board-move-device-'))
  writeFileSync(join(dir, 't.jsonl'), '{}\n')
  pace = process.env.BOARD_TEST_PACE
  process.env.BOARD_TEST_PACE = '0.01'
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
  if (pace === undefined) delete process.env.BOARD_TEST_PACE
  else process.env.BOARD_TEST_PACE = pace
})

const PACK: MovePack = {
  v: 1,
  session: S,
  name: 'Atlas',
  category: 'atlas',
  profile: 'default',
  workspace: 'Atlas',
  cwd: '/w/atlas',
  folder: {
    url: 'git@github.com:anna/atlas.git',
    address: 'github.com/anna/atlas',
    branch: 'feature-x',
    subdir: '',
    head: 'c'.repeat(40),
    deleted: [],
  },
  files: [{ kind: 'transcript', path: '', size: 3, sha256: SHA, mode: 0o644 }],
  entries: [],
  trusted: false,
  from: 'laptop',
}

const NODES = {
  id: 'laptop',
  order: ['server-1', 'local'],
  whenFull: 'local',
  lanes: [],
  relay: null,
  devices: {
    'server-1': { id: 'server-1', title: 'Server 1', link: { kind: 'direct', url: 'http://x' }, profiles: {} },
    local: { id: 'local', title: 'local', link: null, profiles: {} },
  },
  problems: [],
} as unknown as NodesConfig

type Door = (path: string, init: RequestInit) => Promise<Response> | Response
const ok = (body: unknown): Response => Response.json(body)

/** The source here (a stub that says what was asked of it), the target a node answering by `door`. */
function world(door: Door, over: Partial<DeviceMoveOptions> = {}, state = () => 'online') {
  const asked: string[] = []
  const out: MoveOut = {
    pack: async () => {
      asked.push('pack')
      return { ok: true, pack: PACK, key: S, wasAwake: true }
    },
    holds: () => false,
    file: () => join(dir, 't.jsonl'),
    abort: async () => {
      asked.push('abort')
      return { ok: true, woken: true }
    },
    callOff: async () => {
      asked.push('callOff')
      return { ok: true, woken: true }
    },
    hold: async () => {
      asked.push('hold')
      return { ok: true }
    },
    finish: async () => {
      asked.push('finish')
      return { ok: true, notes: [] }
    },
  }
  const seen: string[] = []
  const link = {
    state: () => ({ state: state(), since: 0 }) as unknown as LinkStatus,
    fetch: async (path: string, init: RequestInit = {}) => {
      seen.push(`${init.method ?? 'GET'} ${path}`)
      if (init.body instanceof ReadableStream) await new Response(init.body).arrayBuffer()
      return door(path, init)
    },
  }
  const options: DeviceMoveOptions = {
    nodes: () => NODES,
    link: () => link,
    out,
    in: {} as MoveIn,
    items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
    rekeyThreads: () => asked.push('rekey'),
    log: () => {},
    startWaitMs: 2000,
    ...over,
  }
  const run = (to = 'server-1') => moveToDevice(options, [S], to)
  return { asked, seen, out, options, run }
}

/** A door that takes every step, with `over` answering some paths its own way. */
const doorWith =
  (over: (path: string) => Response | null | Promise<Response | null> = () => null): Door =>
  async path => {
    const own = await over(path)
    if (own) return own
    if (path === '/api/node/move/in/check') return ok({ ok: true, cwd: '/n/atlas', missing: [SHA], ids: true })
    if (path.startsWith('/api/node/move/in/blob/')) return ok({ ok: true })
    if (path === '/api/node/move/in/commit') return ok({ ok: true, cwd: '/n/atlas', launch: 'L1', notes: [] })
    if (path.startsWith('/api/node/move/in/launch/')) return ok({ state: 'done' })
    if (path === '/api/node/move/in/settle') return ok({ ok: true, entries: 0 })
    return new Response('', { status: 404 })
  }

test('the whole way: checked, the file sent, committed, its start seen, settled, the source finished', async () => {
  const w = world(doorWith())
  const [r] = await w.run()
  expect(r).toMatchObject({ result: 'moved', newKey: `@server-1:${S}` })
  expect(w.asked).toEqual(['pack', 'finish', 'rekey'])
})

test('the node gone while a file goes: called off at the source, which wakes it again', async () => {
  const w = world(
    doorWith(path => {
      if (path.startsWith('/api/node/move/in/blob/')) throw new Error('socket closed')
      return null
    }),
  )
  const [r] = await w.run()
  expect(r?.result).toBe('refused')
  expect(r?.why).toContain('socket closed')
  expect(w.asked).toEqual(['pack', 'callOff'])
})

test('its start failed there: called off, nothing settled', async () => {
  const w = world(doorWith(path => (path.startsWith('/api/node/move/in/launch/') ? ok({ state: 'failed' }) : null)))
  const [r] = await w.run()
  expect(r?.result).toBe('refused')
  expect(w.asked).toEqual(['pack', 'callOff'])
  expect(w.seen.some(s => s.endsWith('/settle'))).toBe(false)
})

test('a poll the door does not answer is waited on, not taken for a start that is gone', async () => {
  let polls = 0
  const w = world(
    doorWith(path => {
      if (!path.startsWith('/api/node/move/in/launch/')) return null
      polls++
      if (polls === 1) throw new Error('reset')
      if (polls === 2) return new Response('', { status: 503 })
      return ok({ state: polls < 4 ? 'starting' : 'done' })
    }),
  )
  const [r] = await w.run()
  expect(r?.result).toBe('moved')
  expect(polls).toBe(4)
  expect(r?.notes?.some(n => n.includes('no longer shown'))).toBe(false)
})

const REMINDER = { id: 'abc123', text: 'check the map', next: 1000 }
const WITH_REMINDER: MovePack = { ...PACK, entries: [REMINDER] }
/** The node's answer to the check on a board that puts a move's reminders in once (#1541). */
const checkOnce = (path: string): Response | null =>
  path === '/api/node/move/in/check' ? ok({ ok: true, cwd: '/n/atlas', missing: [], ids: true, once: true }) : null

test('reminders a target before #1541 did not take are a note, asked once: the source is finished all the same', async () => {
  const w = world(
    doorWith(path => {
      if (path === '/api/node/move/in/settle') throw new Error('reset')
      return null
    }),
  )
  w.out.pack = async () => ({ ok: true, pack: WITH_REMINDER, key: S, wasAwake: true })
  const [r] = await w.run()
  expect(r?.result).toBe('moved')
  expect(r?.notes?.join('\n')).toContain('its schedule entries may not have arrived on server-1 (')
  await Bun.sleep(400)
  expect([w.asked, w.seen.filter(s => s.endsWith('/settle')).length]).toEqual([['finish', 'rekey'], 1])
})

test('reminders that did not arrive are asked for until they have, from what this board keeps, over a restart of it too; the source is finished at once (#1541)', async () => {
  const kept = join(dir, 'reminders')
  const moves: unknown[] = []
  const logs: string[] = []
  const store = memoryMasterSchedule(
    [
      { ...REMINDER, key: S, name: 'Atlas' },
      { id: 'd1', key: S, name: 'Atlas', text: 'choose', next: 2000, decision: 'dec-1' },
    ],
    [],
  )
  let answer = (): Response => gone()
  const start = (open: ReturnType<typeof createOpenMoves>) => {
    const w = world(
      async (path, init) => {
        if (path !== '/api/node/move/in/settle') return doorWith(checkOnce)(path, init)
        moves.push((JSON.parse(String(init.body)) as { move?: unknown }).move)
        return answer()
      },
      { open, masterSchedule: store.ops, log: text => logs.push(text) },
    )
    w.out.pack = async () => ({ ok: true, pack: WITH_REMINDER, key: S, wasAwake: true })
    return w
  }
  const first = createOpenMoves(kept)
  const w = start(first)
  const [r] = await w.run()
  expect(r).toMatchObject({ result: 'moved', newKey: `@server-1:${S}` })
  expect(r?.notes?.join('\n')).toContain('have not arrived on server-1 yet')
  // Nothing of it is left here to go off, be cancelled or changed; what the target is not sent follows it.
  expect(w.asked).toEqual(['finish', 'rekey'])
  expect([...store.entries.values()].map(e => [e.id, e.key])).toEqual([['d1', `@server-1:${S}`]])
  // No answer, then a refusal.
  await until(() => moves.length > 2, 3000)
  answer = () => ok({ ok: false, why: 'disk full' })
  const lost = moves.length
  await until(() => moves.length > lost + 1, 3000)
  // Not settled, so it goes nowhere else meanwhile.
  expect((await w.run())[0]?.why).toContain('is not settled yet')
  // This board stops; the next one goes on from what is on disk.
  const [rec] = first.all()
  if (!rec) throw new Error('no open move')
  first.drop(rec.move)
  writeFileSync(join(kept, `${rec.move}.json`), JSON.stringify(rec))
  const now = start(createOpenMoves(kept))
  resumeMoves({ ...now.options, open: createOpenMoves(kept) })
  const before = moves.length
  await until(() => moves.length > before, 3000)
  answer = () => ok({ ok: true, entries: 1 })
  await until(() => !createOpenMoves(kept).all().length, 3000)
  const all = moves.length
  await Bun.sleep(400)
  // The source has answered: only the target was asked again, by the id of the move.
  expect([now.asked, moves.length, [...new Set(moves)]]).toEqual([[], all, [rec.move]])
  expect(w.seen.filter(s => s.includes('/in/launch/')).length).toBe(1)
  expect(logs).toEqual([
    'move: Atlas moved from local to server-1, its schedule entries not yet',
    'move: Atlas: its 1 schedule entry arrived on server-1, 1 late',
  ])
})

test('a source and a target that come back in either order: each is asked until it has answered, and no more (#1541)', async () => {
  for (const order of [
    ['source', 'target'],
    ['target', 'source'],
  ]) {
    const back = new Set<string>()
    const open = createOpenMoves()
    const logs: string[] = []
    const settles = () => w.seen.filter(s => s.endsWith('/settle')).length
    const finishes = () => w.asked.filter(s => s === 'finish').length
    const w = world(
      doorWith(path =>
        path === '/api/node/move/in/settle'
          ? back.has('target')
            ? ok({ ok: true, entries: 1 })
            : gone()
          : checkOnce(path),
      ),
      { open, log: text => logs.push(text) },
      () => (settles() && !back.has('target') ? 'offline' : 'online'),
    )
    const pack = { ...PACK, entries: [{ ...REMINDER, next: Date.now() + 86_400_000 }] }
    w.out.pack = async () => ({ ok: true, pack, key: S, wasAwake: true })
    w.out.finish = async () => {
      w.asked.push('finish')
      return back.has('source') ? { ok: true, notes: [] } : { ok: false, why: 'not read yet', lost: true }
    }
    expect((await w.run())[0]?.result).toBe('moved')
    await until(() => finishes() > 2, 3000)
    // Away: nothing is asked of it.
    expect([order, settles()]).toEqual([order, 1])
    back.add(order[0] as string)
    const flag = order[0] === 'source' ? 'finished' : 'settled'
    await until(() => open.all()[0]?.[flag] === true, 3000)
    const said = [settles(), finishes()]
    await Bun.sleep(400)
    expect(open.all().length).toBe(1)
    if (order[0] === 'source') expect([settles(), finishes()]).toEqual(said)
    else expect(settles()).toBe(said[0] as number)
    back.add(order[1] as string)
    await until(() => !open.all().length, 3000)
    expect([settles(), w.asked.filter(s => s === 'rekey').length]).toEqual([2, 1])
    expect(logs).toContain('move: Atlas: its 1 schedule entry arrived on server-1')
    expect(logs).toContain('move: Atlas: its old card on local is gone')
  }
})

test('a move known to run there finishes its source also while the target is away, over a restart of this board (#1541)', async () => {
  const open = createOpenMoves()
  let state = 'offline'
  const w = world(
    doorWith(path => (state === 'offline' ? new Response('', { status: 503 }) : checkOnce(path))),
    { open, startWaitMs: 1 },
    () => state,
  )
  const there = { cwd: '/n/atlas', launch: '' }
  const rec = { v: 1, move: MOVE, source: 'local', target: 'server-1', session: S, pack: WITH_REMINDER } as const
  open.save({ ...rec, state: 'runs', once: true, there })
  resumeMoves({ ...w.options, open })
  await until(() => w.asked.includes('rekey'), 3000)
  await Bun.sleep(400)
  expect([w.asked, open.all().length]).toEqual([['finish', 'rekey'], 1])
  state = 'online'
  await until(() => !open.all().length, 3000)
  expect(w.asked).toEqual(['finish', 'rekey'])
})

test('a target before #1541 is asked only once, so its source is not finished before it is back, over a restart of this board (#1541)', async () => {
  const open = createOpenMoves()
  let state = 'offline'
  const w = world(
    doorWith(() => (state === 'offline' ? new Response('', { status: 503 }) : null)),
    { open, startWaitMs: 1 },
    () => state,
  )
  const there = { cwd: '/n/atlas', launch: '' }
  open.save({
    v: 1,
    move: MOVE,
    source: 'local',
    target: 'server-1',
    session: S,
    pack: WITH_REMINDER,
    state: 'runs',
    there,
  })
  resumeMoves({ ...w.options, open })
  await Bun.sleep(600)
  expect([w.asked, w.seen, open.all().length]).toEqual([[], [], 1])
  state = 'online'
  await until(() => !open.all().length, 3000)
  expect([w.asked, w.seen.filter(s => s.endsWith('/settle')).length]).toEqual([['finish', 'rekey'], 1])
})

/** What a restart of this board finds of `open`'s one move, written in the folder `kept`. */
function restartOf(open: ReturnType<typeof createOpenMoves>, kept: string): ReturnType<typeof createOpenMoves> {
  const [rec] = open.all()
  if (!rec) throw new Error('no open move')
  open.drop(rec.move)
  writeFileSync(join(kept, `${rec.move}.json`), JSON.stringify(rec))
  return createOpenMoves(kept)
}

/** The node's answer to the check on a board that keeps how a start ended too (#1582). */
const checkEnds = (path: string): Response | null =>
  path === '/api/node/move/in/check'
    ? ok({ ok: true, cwd: '/n/atlas', missing: [], ids: true, once: true, ends: true })
    : null
const onItsWay = () => ok({ ok: true, started: true, cwd: '/n/atlas', launch: 'L1', notes: [] })

test('a start that failed while its target was away never has its source finished, over a restart of this board too (#1582)', async () => {
  for (const restart of [false, true]) {
    // A board before #1582 says how a start went while it still shows its launch.
    for (const ends of [true, false]) {
      const kept = join(dir, `start-${restart}-${ends}`)
      let state = 'online'
      const w = world(
        doorWith(path => {
          if (state === 'offline') return new Response('', { status: 503 })
          if (path === '/api/node/move/in/outcome' || path.startsWith('/api/node/move/in/launch/')) {
            expect(path.endsWith('/outcome')).toBe(ends)
            if (state === 'back') return ok(ends ? { ok: true, started: false, why: 'it failed' } : { state: 'failed' })
            state = 'offline'
            return ends ? onItsWay() : ok({ state: 'starting' })
          }
          return (ends ? checkEnds : checkOnce)(path)
        }),
        { startWaitMs: 40 },
        () => (state === 'offline' ? 'offline' : 'online'),
      )
      const first = createOpenMoves(kept)
      const [r] = await moveToDevice({ ...w.options, open: first }, [S], 'server-1')
      expect(r?.result).toBe('refused')
      expect(r?.why).toContain('its start on server-1 has not come up yet: it may run there')
      const open = restart ? restartOf(first, kept) : first
      if (restart) resumeMoves({ ...w.options, open })
      await Bun.sleep(400)
      expect([w.asked, open.all().length]).toEqual([['pack', 'hold'], 1])
      state = 'back'
      await until(() => !open.all().length, 3000)
      expect(w.asked).toEqual(['pack', 'hold', 'callOff'])
    }
  }
})

test('a move that a board before #1582 wrote down as running, its start not seen to its end: the target says first how it went', async () => {
  for (const [state, end] of [
    ['done', ['finish', 'rekey']],
    ['failed', ['callOff']],
  ] as const) {
    const open = createOpenMoves()
    let link = 'offline'
    const w = world(
      doorWith(path => {
        if (link === 'offline') return new Response('', { status: 503 })
        return path.startsWith('/api/node/move/in/launch/') ? ok({ state }) : checkOnce(path)
      }),
      { open, startWaitMs: 1 },
      () => link,
    )
    const rec = { v: 1, move: MOVE, source: 'local', target: 'server-1', session: S, pack: WITH_REMINDER } as const
    open.save({ ...rec, state: 'runs', once: true, there: { cwd: '/n/atlas', launch: 'L1' } })
    resumeMoves({ ...w.options, open })
    await Bun.sleep(400)
    expect([w.asked, open.all().length]).toEqual([['hold'], 1])
    link = 'online'
    await until(() => !open.all().length, 3000)
    expect(w.asked).toEqual(['hold', ...end])
  }
})

test('a start that takes longer than the move waits: the source is finished once it has come up, or gets its session back once it failed (#1582)', async () => {
  for (const [launch, end] of [
    ['', ['finish', 'rekey']],
    [null, ['callOff']],
  ] as const) {
    let over = false
    const w = world(
      doorWith(path => {
        if (path !== '/api/node/move/in/outcome') return checkEnds(path)
        if (!over) return onItsWay()
        return ok({ ok: true, started: launch !== null, cwd: '/n/atlas', launch, notes: [], why: 'it failed' })
      }),
      { startWaitMs: 20 },
    )
    const [r] = await w.run()
    expect(r?.why).toContain('its start on server-1 has not come up yet')
    await Bun.sleep(400)
    expect(w.asked).toEqual(['pack', 'hold'])
    over = true
    await until(() => w.asked.includes(end[0]), 3000)
    await Bun.sleep(50)
    expect(w.asked).toEqual(['pack', 'hold', ...end])
  }
})

test('a target before #1582 whose start is still on its way after the wait, or forgotten there: the source is finished as before', async () => {
  for (const state of ['starting', null]) {
    // Before #1529 it knows no move by its id.
    for (const ids of [false, true]) {
      const w = world(
        doorWith(path => {
          if (path === '/api/node/move/in/check')
            return ok({ ok: true, cwd: '/n/atlas', missing: [], ...(ids && { ids }) })
          return path.startsWith('/api/node/move/in/launch/') ? ok({ state }) : null
        }),
        { startWaitMs: 20 },
      )
      const [r] = await w.run()
      expect([r?.result, w.asked]).toEqual(['moved', ['pack', 'finish', 'rekey']])
      expect(r?.notes).toContain(state === null ? 'its start there is no longer shown' : 'its start there is starting')
    }
  }
})

test('a reminder cancelled at the source before that is finished does not come back at the target, whichever answers first (#1582)', async () => {
  const kept = { id: 'def456', text: 'look at the log', next: 2000 }
  for (const first of ['source', 'target']) {
    const open = createOpenMoves()
    const logs: string[] = []
    const settles: { ids: string[]; cancelled: unknown }[] = []
    let back = false
    const w = world(
      async (path, init) => {
        if (path === '/api/node/move/out') return ok({ ok: true, pack: { ...PACK, entries: [REMINDER, kept] }, key: S })
        if (path.includes('/file/')) return new Response('{}\n')
        if (!path.endsWith('/finish')) return doorWith()(path, init)
        return first === 'source' || back ? ok({ ok: true, notes: [], cancelled: [REMINDER.id] }) : gone()
      },
      {
        open,
        log: text => logs.push(text),
        items: () => [{ key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item],
        in: {
          check: async () => ({ ok: true, cwd: '/w/atlas', missing: [], ids: true, once: true }),
          commit: async () => ({ ok: true, cwd: '/w/atlas', launch: 'L1', notes: [] }),
          launchState: () => 'done',
          settle: (pack: MovePack, _move: string, cancelled: unknown) => {
            settles.push({ ids: pack.entries.map(e => e.id), cancelled })
            return { ok: true, entries: pack.entries.length }
          },
        } as unknown as MoveIn,
      },
    )
    const [r] = await w.run('local')
    expect([first, r?.result]).toEqual([first, 'moved'])
    const after = { ids: [kept.id], cancelled: [REMINDER.id] }
    if (first === 'source') expect([settles, open.all()]).toEqual([[after], []])
    else {
      // It has them all by now: asked once more, it takes the cancelled one out.
      expect(settles).toEqual([{ ids: [REMINDER.id, kept.id], cancelled: undefined }])
      back = true
      await until(() => !open.all().length, 3000)
      expect(settles.slice(1)).toEqual([after])
      expect(logs.some(text => text.includes('arrived'))).toBe(false)
    }
  }
})

test('a session its owner has up at the source keeps its reminders there: they are not sent to the target too (#1541)', async () => {
  for (const up of [true, false]) {
    let settles = 0
    const here = {
      check: async () => ({ ok: true, cwd: '/w/atlas', missing: [], ids: true, once: true }),
      put: async () => ({ ok: true }),
      commit: async () => ({ ok: true, cwd: '/w/atlas', launch: 'L1', notes: [] }),
      settle: () => {
        settles++
        return { ok: true, entries: 1 }
      },
      launchState: () => 'done',
    } as unknown as MoveIn
    const open = createOpenMoves()
    const w = world(
      path => {
        if (path === '/api/node/move/out') return ok({ ok: true, pack: WITH_REMINDER, key: S, wasAwake: true })
        if (path.includes('/file/')) return new Response('{}\n')
        // A node before #1541 does not say so: asked as before.
        return ok({ ok: false, why: 'it was woken here meanwhile', ...(up && { up }) })
      },
      {
        in: here,
        open,
        items: () => [{ key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item],
      },
    )
    const [r] = await w.run('local')
    expect([r?.result, settles, open.all()]).toEqual(['moved', up ? 0 : 1, []])
    expect(r?.notes?.join('\n')).toContain('the old card stays on server-1 (it was woken here meanwhile)')
  }
})

test('its device is no device here any more before its reminders arrived: the log says whose and how many (#1541)', async () => {
  for (const revoked of [false, true]) {
    let nodes = NODES
    const open = createOpenMoves()
    const logs: string[] = []
    const w = world(
      doorWith(path => (path === '/api/node/move/in/settle' ? gone() : checkOnce(path))),
      { open, nodes: () => nodes, log: text => logs.push(text) },
    )
    w.out.pack = async () => ({ ok: true, pack: WITH_REMINDER, key: S, wasAwake: true })
    await w.run()
    expect(open.all().length).toBe(1)
    const { 'server-1': server, ...rest } = NODES.devices
    nodes = {
      ...NODES,
      devices: { ...rest, ...(revoked && { 'server-1': { ...server, revoked: true } }) },
    } as NodesConfig
    await until(() => !open.all().length, 3000)
    expect(logs.at(-1)).toBe(
      'move: Atlas: its 1 schedule entry did not arrive on server-1, which is not a device of this board any more',
    )
    expect(w.asked).toEqual(['finish', 'rekey'])
  }
})

test('a node without these routes is said to need an update; the source called off', async () => {
  const w = world(path => (path === '/api/node/move/in/check' ? new Response('', { status: 404 }) : ok({})))
  const [r] = await w.run()
  expect(r?.why).toBe('server-1 runs a board without device moves: update it first')
  expect(w.asked).toEqual(['pack', 'callOff'])
})

test('a device whose update is on its way takes no move and gives none: refused before anything is asked (#1454)', async () => {
  const w = world(doorWith(), { updating: id => id === 'server-1' })
  const [to] = await w.run()
  expect(to).toMatchObject({ result: 'refused', why: 'Server 1 is being updated: try again in a minute' })
  let updating = 'server-2'
  const from = world(doorWith(), {
    updating: id => id === updating,
    nodes: () =>
      ({
        ...NODES,
        devices: { ...NODES.devices, 'server-2': { ...NODES.devices['server-1'], id: 'server-2', title: '' } },
      }) as NodesConfig,
    items: () => [{ key: `@server-2:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item],
  })
  expect((await from.run())[0]?.why).toBe('server-2 is being updated: try again in a minute')
  // this board carries a move between two nodes too: its own update refuses it as well (#1468)
  updating = 'local'
  expect((await from.run())[0]?.why).toBe('laptop is being updated: try again in a minute')
  expect([...w.asked, ...w.seen, ...from.asked, ...from.seen]).toEqual([])
})

test('a move that runs is in `moves` by its two devices, to its end and when it fails (#1454)', async () => {
  for (const fails of [false, true]) {
    const moves = new Set<readonly string[]>()
    const during: string[] = []
    const w = world(
      doorWith(path => {
        during.push([...moves].flat().join('>'))
        if (fails && path === '/api/node/move/in/commit') throw new Error('reset')
        return null
      }),
      { moves },
    )
    expect((await w.run())[0]?.result).toBe(fails ? 'refused' : 'moved')
    expect(new Set(during)).toEqual(new Set(['local>server-1']))
    expect(moves.size).toBe(0)
  }
})

test('a node that stops answering a move does not hold it for good: each request has a limit (#1467)', async () => {
  const limits = { askMs: 60, workMs: 90 }
  // the path hangs until the request is given up
  const hangs = (at: string): Door => {
    const rest = doorWith()
    return (path, init) =>
      path.includes(at)
        ? new Promise((_, no) => init.signal?.addEventListener('abort', () => no(init.signal?.reason)))
        : rest(path, init)
  }
  const run = async (door: Door, over: Partial<DeviceMoveOptions> = {}, to?: string) => {
    const moves = new Set<readonly string[]>()
    const w = world(door, { moves, limits, startWaitMs: 1, ...over })
    w.out.pack = async () => ({ ok: true, pack: WITH_REMINDER, key: S, wasAwake: true })
    const [r] = (await Promise.race([w.run(to), Bun.sleep(3000).then(() => [])])) as DeviceMoveOutcome[]
    return { r, w, held: [...moves].filter(m => m.length > 1).length }
  }
  for (const [at, result, says] of [
    ['/in/check', 'refused', 'server-1 did not answer ('],
    ['/in/blob/', 'refused', 'a file did not go to server-1: server-1 did not answer ('],
    ['/in/commit', 'refused', 'server-1 did not answer ('],
    ['/in/launch/', 'refused', 'its start on server-1 has not come up yet: it may run there'],
    ['/in/settle', 'moved', 'its schedule entries may not have arrived on server-1 (server-1 did not answer ('],
  ] as const) {
    const { r, w, held } = await run(hangs(at))
    expect([at, r?.result, held]).toEqual([at, result, 0])
    expect(r?.why ?? r?.notes?.join('\n')).toContain(says)
    // The commit may have come through: it is not called off before the node says so (#1529).
    expect(w.asked.includes('callOff')).toBe(at === '/in/check' || at === '/in/blob/')
  }
  // from the node to this board
  const here: MoveIn = {
    check: async () => ({ ok: true, cwd: '/w/atlas', missing: [SHA] }),
    put: async (_sha, body) => {
      await new Response(body).arrayBuffer()
      return { ok: true }
    },
    commit: async () => ({ ok: true, cwd: '/w/atlas', launch: 'L1', notes: [] }),
    settle: () => ({ ok: true, entries: 0 }),
    outcome: async () => ({ ok: false, why: 'not asked' }),
    launchState: () => 'done',
  }
  const items = () => [{ key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item]
  const source = (at: string): Door => {
    const hung = hangs(at)
    return (path, init) => {
      if (path.includes(at)) return hung(path, init)
      if (path === '/api/node/move/out') return ok({ ok: true, pack: PACK, key: S, wasAwake: true })
      return path.includes('/file/') ? new Response('{}\n') : ok({ ok: true, notes: [] })
    }
  }
  for (const [at, result, says] of [
    ['/node/move/out', 'refused', 'server-1 did not answer ('],
    ['/file/', 'refused', 'a file did not come from server-1: server-1 did not answer ('],
    ['/finish', 'moved', 'the old card stays on server-1 (server-1 did not answer ('],
  ] as const) {
    const { r, held } = await run(source(at), { in: here, items }, 'local')
    expect([at, r?.result, held]).toEqual([at, result, 0])
    expect(r?.why ?? r?.notes?.join('\n')).toContain(says)
  }
})

/** A move from server-1 to this board whose pack `answers`; what was asked of the node after it, and with which move id. */
async function lostPack(
  answers: () => Response,
  after: (path: string, n: number) => Response,
  over: Partial<DeviceMoveOptions> = {},
  state?: () => string,
) {
  const asked: { path: string; move: unknown }[] = []
  const w = world(
    (path, init) => {
      const { move } = JSON.parse(String(init.body)) as { move?: unknown }
      asked.push({ path: path.replace('/api/node/move/out', ''), move })
      return path === '/api/node/move/out' ? answers() : after(path, asked.length - 1)
    },
    { items: () => [{ key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item], ...over },
    state,
  )
  const [r] = await w.run('local')
  return { r, asked, after: () => asked.slice(1).map(a => a.path) }
}
const gone = (): Response => {
  throw new Error('socket closed')
}

test('a pack that got no answer is called off at its node by the id of the move, again until the node says so (#1482)', async () => {
  for (const answers of [gone, () => new Response('', { status: 502 })]) {
    const w = await lostPack(answers, (_path, n) =>
      n === 1 ? gone() : n === 2 ? new Response('', { status: 503 }) : ok({ ok: true, woken: true }),
    )
    expect(w.r?.result).toBe('refused')
    expect(w.r?.why).toContain('the move is called off there as soon as it can be reached')
    await until(() => w.asked.length === 4)
    await Bun.sleep(400) // the wait before a next try: 15 s at this pace
    expect(w.after()).toEqual(['/abort', '/abort', '/abort'])
    const ids = new Set(w.asked.map(a => a.move))
    expect([ids.size, typeof [...ids][0]]).toEqual([1, 'string'])
  }
})

test('while the node is away nothing is asked; it is as soon as it is back, and no update of it or of this board goes before (#1482)', async () => {
  let state = 'online'
  const moves = new Set<readonly string[]>()
  const logs: string[] = []
  let answered = false
  const w = await lostPack(
    () => {
      state = 'offline'
      return gone()
    },
    () => (answered ? ok({ ok: true, woken: true }) : ok({ ok: false, woken: false })),
    { moves, log: text => logs.push(text) },
    () => state,
  )
  const held = (): boolean => [...moves].some(m => m.includes('server-1'))
  // longer than the waits between two tries ever were at their start: 15, 30 and 60 s at this pace
  await Bun.sleep(1200)
  expect([w.after(), held()]).toEqual([[], true])
  state = 'online'
  await Bun.sleep(400)
  // It answered that the session is not awake again yet: asked again, held still.
  expect([w.after().length > 1, held(), logs]).toEqual([true, true, []])
  answered = true
  await until(() => !held())
  expect(logs).toEqual([`move: ${S} stays on server-1: server-1 did not answer (socket closed)`])
})

test('an older node is called off by the session however long another move from it ran before; a few minutes of tries, then given up (#1482)', async () => {
  const pace = process.env.BOARD_TEST_PACE
  process.env.BOARD_TEST_PACE = '0.001'
  try {
    const running = ['server-1', 'server-2']
    const moves = new Set<readonly string[]>([running])
    const w = await lostPack(
      gone,
      path => (path.endsWith('/out/abort') ? new Response('', { status: 404 }) : ok({ ok: true, woken: false })),
      { moves },
    )
    await Bun.sleep(700) // 40 tries and more
    const bySession = (): number => w.after().filter(p => p === `/${S}/abort`).length
    expect(bySession()).toBe(0)
    moves.delete(running)
    await until(() => moves.size === 0 && bySession() > 0)
    expect(bySession()).toBe(20)
  } finally {
    process.env.BOARD_TEST_PACE = pace
  }
})

test('a call-off is asked for until the node answers, however long it is away; after an hour it holds no update any more, and a restart of this board goes on with it (#1529)', async () => {
  const pace = process.env.BOARD_TEST_PACE
  process.env.BOARD_TEST_PACE = '0.0001' // an hour in 0.4 s
  try {
    const kept = join(dir, 'lost-pack')
    const moves = new Set<readonly string[]>()
    const before: unknown[] = []
    let deaf = true
    const w = await lostPack(
      () => {
        before.push(...createOpenMoves(kept).all())
        return gone()
      },
      () => (deaf ? gone() : ok({ ok: true, woken: true })),
      { moves, open: createOpenMoves(kept) },
    )
    // On disk before the node is asked: this board may stop with the pack on its way.
    expect(before).toMatchObject([{ state: 'off', source: 'server-1', session: S, pack: null }])
    expect(moves.size).toBe(1)
    await until(() => moves.size === 0)
    const tries = w.after().length
    await until(() => w.after().length > tries)
    const open = createOpenMoves(kept)
    expect(open.all().length).toBe(1)
    deaf = false
    await until(() => !createOpenMoves(kept).all().length)
    // The board started again has only what is on disk.
    const told: unknown[] = []
    const again = world((path, init) => {
      told.push([path, JSON.parse(String(init.body)).move])
      return ok({ ok: true, woken: true })
    })
    resumeMoves({ ...again.options, open })
    await until(() => !open.all().length)
    expect(told).toEqual([['/api/node/move/out/abort', w.asked[0]?.move]])
  } finally {
    process.env.BOARD_TEST_PACE = pace
  }
})

test('a node that refused the pack, or was never asked, is not told to call anything off: it may hold the move of somebody else (#1482)', async () => {
  for (const [answer, why] of [
    [
      () => ok({ ok: false, kind: 'busy', why: 'a move of it is on its way already' }),
      'a move of it is on its way already',
    ],
    [() => new Response('', { status: 503 }), 'server-1 is not reachable now'],
    [() => new Response('', { status: 404 }), 'server-1 runs a board without device moves: update it first'],
  ] as const) {
    const w = await lostPack(answer, gone)
    expect(w.r).toMatchObject({ result: 'refused', why })
    await Bun.sleep(50)
    expect(w.after()).toEqual([])
  }
})

test('a node on a board before #1482 knows no move by its id: called off by the session a few times, not while another move from it runs', async () => {
  const older = (path: string, n: number): Response =>
    path.endsWith('/out/abort') ? new Response('', { status: 404 }) : ok({ ok: true, woken: n > 4 })
  const w = await lostPack(gone, older)
  await until(() => w.asked.length === 7)
  await Bun.sleep(700)
  expect(w.after()).toEqual(['/abort', `/${S}/abort`, '/abort', `/${S}/abort`, '/abort', `/${S}/abort`])
  // another one's pack is there under the same session, for all this board knows
  const moves = new Set<readonly string[]>([['server-1', 'server-2']])
  const held = await lostPack(gone, older, { moves })
  await until(() => held.asked.length >= 3)
  expect(new Set(held.after())).toEqual(new Set(['/abort']))
  moves.clear()
  await until(() => held.after().includes(`/${S}/abort`))
})

/** This board as the target, which says no once the session is packed. */
const refusing = { check: async () => ({ ok: false, error: 'repo', why: 'no room' }) } as unknown as MoveIn
const packed = (): Response => ok({ ok: true, pack: PACK, key: S, wasAwake: true })

test('a move that fails after the pack is called off at its node until that one answers, by the id of the move (#1523)', async () => {
  const w = await lostPack(
    packed,
    (_path, n) => (n === 1 ? gone() : n === 2 ? new Response('', { status: 503 }) : ok({ ok: true, woken: true })),
    { in: refusing },
  )
  expect(w.r).toMatchObject({
    result: 'refused',
    why: 'no room: the move is called off on server-1 as soon as it can be reached',
  })
  await until(() => w.asked.length === 4, 3000)
  await Bun.sleep(400) // two more waits, at this pace
  expect(w.after()).toEqual(['/abort', '/abort', '/abort'])
  expect(typeof w.asked[0]?.move).toBe('string')
  expect(new Set(w.asked.map(a => a.move)).size).toBe(1)
  // One that answers is asked once, whether the session slept before or not.
  for (const woken of [true, false]) {
    const once = await lostPack(packed, () => ok({ ok: true, woken }), { in: refusing })
    expect(once.r).toMatchObject({ result: 'refused', why: 'no room' })
    await Bun.sleep(400)
    expect(once.after()).toEqual(['/abort'])
  }
  // Not over there yet (its wake failed): asked again, for an hour at most, as each try may open a tab there.
  const failed = await lostPack(packed, (_path, n) => ok({ ok: n > 1, woken: n > 1 }), { in: refusing })
  await until(() => failed.asked.length === 3, 3000)
  const pace = process.env.BOARD_TEST_PACE
  process.env.BOARD_TEST_PACE = '0.0001'
  try {
    const [logs, open] = [[] as string[], createOpenMoves()]
    const never = await lostPack(packed, () => ok({ ok: false, woken: false }), {
      in: refusing,
      open,
      log: text => logs.push(text),
    })
    await until(() => !open.all().length, 10_000)
    // Every 15 seconds for an hour would be 240 tabs.
    expect(never.after().length).toBe(8)
    expect(logs).toEqual([expect.stringContaining('could not be woken again there: if it sleeps, wake it by hand')])
  } finally {
    process.env.BOARD_TEST_PACE = pace
  }
})

test('a failed move from a node before #1482 is called off by its session, until it answers (#1523)', async () => {
  const w = await lostPack(
    packed,
    (path, n) =>
      n < 3
        ? gone()
        : path === '/api/node/move/out/abort'
          ? new Response('', { status: 404 })
          : ok({ ok: true, woken: false }),
    { in: refusing },
  )
  await until(() => w.asked.length === 5, 3000)
  await Bun.sleep(400)
  expect(w.after()).toEqual(['/abort', '/abort', '/abort', `/${S}/abort`])
})

test('a commit that never went (the link had no door) is called off; so is a move this board was still carrying when it stopped (#1523)', async () => {
  const kept = join(dir, 'carried')
  const during: unknown[] = []
  const w = world(
    doorWith(path => {
      if (path.includes('/in/blob/')) during.push(...createOpenMoves(kept).all())
      return path === '/api/node/move/in/commit' ? new Response('', { status: 503 }) : null
    }),
    { open: createOpenMoves(kept) },
  )
  expect((await w.run())[0]).toMatchObject({ result: 'refused', why: 'server-1 is not reachable now' })
  expect([w.asked, createOpenMoves(kept).all()]).toEqual([['pack', 'callOff'], []])

  expect(during).toMatchObject([{ state: 'off', source: 'local', target: 'server-1' }])
  const open = createOpenMoves()
  for (const rec of during) open.save(rec as OpenMove)
  const now = world(doorWith())
  resumeMoves({ ...now.options, open })
  await until(() => now.asked.length > 0, 3000)
  await Bun.sleep(400)
  expect([now.asked, now.seen, open.all()]).toEqual([['callOff'], [], []])
})

const MOVE = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

/** A move to server-1 whose commit `answers` with nothing readable; `says`: what the node says came of it, look by look. */
async function lostCommit(
  answers: () => Response,
  says: (n: number) => Response | Promise<Response> | { ok: boolean; started?: boolean },
  over: Partial<DeviceMoveOptions> = {},
  state?: () => string,
) {
  let looks = 0
  const w = world(
    doorWith(async path => {
      if (path === '/api/node/move/in/commit') return answers()
      if (path !== '/api/node/move/in/outcome') return null
      const r = await says(looks++)
      return r instanceof Response ? r : ok({ cwd: '/n/atlas', launch: 'L1', notes: [], why: 'not yet', ...r })
    }),
    over,
    state,
  )
  const [r] = await w.run()
  return { ...w, r, looks: () => looks }
}

test('a commit that got no answer: the node is asked what came of it, and only what it says ends the move at the source (#1529)', async () => {
  const lost = [
    gone,
    () => new Response('', { status: 502 }),
    () => Response.json({ error: 'server' }, { status: 500 }),
  ]
  for (const answers of lost) {
    const runs = await lostCommit(answers, () => ({ ok: true, started: true }))
    expect(runs.r).toMatchObject({ result: 'moved', newKey: `@server-1:${S}` })
    expect(runs.asked).toEqual(['pack', 'hold', 'finish', 'rekey'])
    const not = await lostCommit(answers, () => ({ ok: true, started: false }))
    expect(not.r).toMatchObject({ result: 'refused', why: 'it did not start on server-1, and stays on local' })
    expect(not.asked).toEqual(['pack', 'hold', 'callOff'])
  }
  // It says nothing yet: the session stays asleep where it is, its card says so, once.
  const quiet = [gone, () => new Response('', { status: 503 }), () => ({ ok: false }), gone]
  for (const [started, end] of [
    [true, ['finish', 'rekey']],
    [false, ['callOff']],
  ] as const) {
    const w = await lostCommit(gone, n => quiet[n]?.() ?? { ok: true, started })
    expect(w.r?.why).toContain('it may run there, so it stays asleep on local until server-1 says')
    expect(w.asked).toEqual(['pack', 'hold'])
    await until(() => w.asked.length > 2, 3000)
    await Bun.sleep(400)
    expect([w.asked, w.looks()]).toEqual([['pack', 'hold', ...end], quiet.length + 1])
  }
})

test('a node away since the commit is asked once it is back, and holds no update until then (#1529)', async () => {
  let state = 'online'
  const moves = new Set<readonly string[]>()
  const away = () => {
    state = 'offline'
    return gone()
  }
  const w = await lostCommit(
    away,
    () => ({ ok: true, started: true }),
    { moves },
    () => state,
  )
  await Bun.sleep(400)
  expect([w.asked, w.looks(), moves.size]).toEqual([['pack', 'hold'], 0, 0])
  state = 'online'
  await until(() => w.asked.includes('rekey'), 3000)
  expect(w.asked).toEqual(['pack', 'hold', 'finish', 'rekey'])
})

test('a board before #1529 cannot say what came of a commit: only the session up there does, not one asleep; without it nothing is chosen', async () => {
  const items: Item[] = [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item]
  let looks = 0
  const older = doorWith(path => {
    if (path === '/api/node/move/in/check') return ok({ ok: true, cwd: '/n/atlas', missing: [] })
    if (path === '/api/node/move/in/commit') return gone()
    // Updated since, it has kept nothing of that commit: its word would be that it never came.
    if (path === '/api/node/move/in/outcome') looks++
    return null
  })
  const w = world(older, { items: () => items })
  expect((await w.run())[0]?.result).toBe('refused')
  const there = { key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude', cwd: '/n/atlas' } as Item
  items.push({ ...there, sleeping: true } as Item)
  await Bun.sleep(400)
  expect([w.asked, looks]).toEqual([['pack', 'hold'], 0])
  items[1] = there
  await until(() => w.asked.includes('rekey'), 3000)
  expect(w.asked).toEqual(['pack', 'hold', 'finish', 'rekey'])
})

test('a move whose silent side is no device here any more is dropped, its source told: the session is free to move again (#1529)', async () => {
  for (const server of [undefined, { ...NODES.devices['server-1'], revoked: true }]) {
    let nodes = NODES
    const open = createOpenMoves()
    const lines: string[] = []
    const w = await lostCommit(gone, () => ({ ok: false }), { open, nodes: () => nodes, log: line => lines.push(line) })
    expect(open.all().length).toBe(1)
    const { 'server-1': _gone, ...rest } = NODES.devices
    nodes = { ...NODES, devices: { ...rest, ...(server && { 'server-1': server }) } } as NodesConfig
    await until(() => !open.all().length, 3000)
    expect(w.asked).toEqual(['pack', 'hold'])
    expect(lines.join('\n')).toContain('server-1 is not a device of this board any more')
  }
  // The target runs it and the source is gone: nothing is left to finish.
  const open = createOpenMoves()
  open.save({ v: 1, move: MOVE, source: 'server-9', target: 'local', session: S, pack: PACK, state: 'finish' })
  resumeMoves({ ...world(doorWith()).options, open })
  await until(() => !open.all().length, 3000)
})

test('a move dropped while its target was asked stays dropped: the next one of the session is not touched (#1529)', async () => {
  const open = createOpenMoves()
  let answer = (_: Response): void => {}
  const w = await lostCommit(gone, n => (n ? new Promise<Response>(done => (answer = done)) : { ok: false }), {
    open,
  })
  await until(() => w.looks() === 2, 3000)
  open.drop(open.all()[0]?.move ?? '')
  answer(ok({ ok: true, started: false, why: 'never came' }))
  await Bun.sleep(300)
  expect([w.asked, open.all()]).toEqual([['pack', 'hold'], []])
})

test('its reminders go in at the target once, over a restart of this board too: one that fired there since does not come back (#1529)', async () => {
  const kept = join(dir, 'settled')
  const w = world(doorWith(), { open: createOpenMoves(kept) })
  w.out.finish = async () => ({ ok: false, why: 'not read yet', lost: true })
  await w.run()
  // This board stops: what is on disk then is all that the next one knows.
  const open = createOpenMoves(kept)
  expect(open.all()).toMatchObject([{ state: 'finish', settled: true }])
  const now = world(doorWith())
  resumeMoves({ ...now.options, open })
  await until(() => now.asked.includes('finish'), 3000)
  expect(now.seen.filter(s => s.endsWith('/settle'))).toEqual([])
})

test('a session whose move is not settled goes nowhere else; awake where it left from, its owner settled it (#1529)', async () => {
  const open = createOpenMoves()
  const items: Item[] = [{ key: S, session: S, name: 'Atlas', agent: 'claude', sleeping: true } as Item]
  const w = await lostCommit(gone, () => ({ ok: false }), { open, items: () => items })
  const [again] = await w.run()
  expect(again?.why).toBe('its move to Server 1 is not settled yet: try again once both devices have answered')
  expect(w.asked).toEqual(['pack', 'hold'])
  items[0] = { ...items[0], sleeping: false } as Item
  const first = open.all()[0]?.move
  await w.run()
  expect(w.asked.filter(a => a === 'pack').length).toBe(2)
  expect(open.all().map(r => r.move === first)).toEqual([false])
})

test('a source that did not answer the finish is asked again until it does; one that lost its pack goes by the one it is given (#1529)', async () => {
  const here: MoveIn = {
    check: async () => ({ ok: true, cwd: '/w/atlas', missing: [] }),
    put: async () => ({ ok: true }),
    commit: async () => ({ ok: true, cwd: '/w/atlas', launch: 'L1', notes: [] }),
    outcome: async () => ({ ok: false, why: 'not asked' }),
    settle: () => ({ ok: true, entries: 0 }),
    launchState: () => 'done',
  }
  const run = async (finish: (n: number) => Response) => {
    const bodies: Record<string, unknown>[] = []
    const w = world(
      (path, init) => {
        if (path === '/api/node/move/out') return ok({ ok: true, pack: PACK, key: S, wasAwake: true })
        if (!path.endsWith('/finish')) return new Response('', { status: 404 })
        bodies.push(JSON.parse(String(init.body)))
        return finish(bodies.length)
      },
      { in: here, items: () => [{ key: `@server-1:${S}`, session: S, name: 'Atlas', agent: 'claude' } as Item] },
    )
    const [r] = await w.run('local')
    return { r, w, bodies }
  }
  const done = () => ok({ ok: true, notes: [] })
  const lost = await run(n => (n === 1 ? gone() : n === 2 ? new Response('', { status: 502 }) : done()))
  expect(lost.r?.result).toBe('moved')
  expect(lost.r?.notes?.join('\n')).toContain('until it answers: do not wake it there')
  await until(() => lost.bodies.length === 3, 3000)
  await Bun.sleep(400)
  // Only the finish: the rest was done the first time.
  expect([lost.bodies.length, lost.w.asked]).toEqual([3, ['rekey']])
  const restarted = await run(n => (n === 1 ? ok({ ok: false, why: 'no move of it', gone: true }) : done()))
  expect(restarted.bodies).toEqual([{ to: 'laptop' }, { to: 'laptop', pack: PACK }])
  // An older board that refuses has answered.
  const older = await run(() => ok({ ok: false, why: 'no move of it is on its way here' }))
  await Bun.sleep(400)
  expect(older.bodies.length).toBe(1)
})

test('a restart of this board settles the moves it left open, from what it wrote down (#1529)', async () => {
  const kept = join(dir, 'open')
  const w = await lostCommit(gone, () => ({ ok: false }), { open: createOpenMoves(kept) })
  expect(w.asked).toEqual(['pack', 'hold'])
  writeFileSync(join(kept, 'odd.json'), '{"v":1}')
  // The board started again reads the folder; the one before is gone with its process.
  const open = createOpenMoves(kept)
  expect(open.all()).toMatchObject([{ source: 'local', target: 'server-1', state: 'asked', told: true, pack: PACK }])
  const file = join(kept, `${open.all()[0]?.move}.json`)
  if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
  const now = world(
    doorWith(path =>
      path === '/api/node/move/in/outcome'
        ? ok({ ok: true, started: true, cwd: '/n/atlas', launch: 'L1', notes: [] })
        : null,
    ),
  )
  resumeMoves({ ...now.options, open })
  await until(() => now.asked.includes('rekey'), 3000)
  expect([now.asked, existsSync(file), createOpenMoves(kept).all()]).toEqual([['finish', 'rekey'], false, []])
})

test("the node's work has its whole limit: Bun's own, 5 minutes without a byte, is off (#1467)", async () => {
  const own = new Map<string, unknown>()
  const rest = doorWith()
  const w = world((path, init) => {
    own.set(path, (init as BunFetchRequestInit).timeout)
    return rest(path, init)
  })
  expect((await w.run())[0]?.result).toBe('moved')
  expect(['check', 'commit'].map(step => own.get(`/api/node/move/in/${step}`))).toEqual([false, false])
})

test('a file has more time the bigger it is (#1467)', async () => {
  // 16 bytes a millisecond on top of the 60 ms: 260 ms for this one
  const pack = { ...PACK, files: [{ ...PACK.files[0], size: 3200 }] } as MovePack
  const slow = doorWith(path => (path.includes('/in/blob/') ? Bun.sleep(150).then(() => ok({ ok: true })) : null))
  const door: Door = (path, init) =>
    Promise.race([
      Promise.resolve(slow(path, init)),
      new Promise<Response>((_, no) => init.signal?.addEventListener('abort', () => no(init.signal?.reason))),
    ])
  const w = world(door, { limits: { askMs: 60, workMs: 90 } })
  w.out.pack = async () => ({ ok: true, pack, key: S, wasAwake: true })
  expect((await w.run())[0]?.result).toBe('moved')
})

test('refusals use the device title when renamed (#601)', async () => {
  const customNodes = {
    ...NODES,
    devices: {
      'server-1': { id: 'server-1', title: 'Atlas Box', link: { kind: 'direct', url: 'http://x' }, profiles: {} },
      local: { id: 'local', title: 'Work Laptop', link: null, profiles: {} },
    },
  } as unknown as NodesConfig
  const offline = await moveToDevice(
    {
      nodes: () => customNodes,
      link: () => ({
        state: () => ({ state: 'offline', since: 0 }) as unknown as LinkStatus,
        fetch: async () => ok({}),
      }),
      out: {} as MoveOut,
      in: {} as MoveIn,
      items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
      rekeyThreads: () => {},
      log: () => {},
    },
    [S],
    'server-1',
  )
  expect(offline[0]).toMatchObject({ result: 'refused', why: 'Atlas Box is not reachable now' })

  const already = await moveToDevice(
    {
      nodes: () => customNodes,
      link: () => null,
      out: {} as MoveOut,
      in: {} as MoveIn,
      items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
      rekeyThreads: () => {},
      log: () => {},
    },
    [S],
    'local',
  )
  expect(already[0]).toMatchObject({ result: 'refused', why: 'it is on Work Laptop already' })

  const unnamedNodes = {
    ...NODES,
    id: 'server-2',
    devices: {
      ...NODES.devices,
      'server-1': { id: 'server-1', title: 'Local', link: { kind: 'direct', url: 'http://x' }, profiles: {} },
      local: { id: 'local', title: 'LOCAL', link: null, profiles: {} },
    },
  } as unknown as NodesConfig
  const alreadyUnnamed = await moveToDevice(
    {
      nodes: () => unnamedNodes,
      link: () => null,
      out: {} as MoveOut,
      in: {} as MoveIn,
      items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
      rekeyThreads: () => {},
      log: () => {},
    },
    [S],
    'local',
  )
  expect(alreadyUnnamed[0]).toMatchObject({ result: 'refused', why: 'it is on server-2 already' })

  const remoteLocalTitleOffline = await moveToDevice(
    {
      nodes: () => unnamedNodes,
      link: () => ({
        state: () => ({ state: 'offline', since: 0 }) as unknown as LinkStatus,
        fetch: async () => ok({}),
      }),
      out: {} as MoveOut,
      in: {} as MoveIn,
      items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
      rekeyThreads: () => {},
      log: () => {},
    },
    [S],
    'server-1',
  )
  expect(remoteLocalTitleOffline[0]).toMatchObject({ result: 'refused', why: 'server-1 is not reachable now' })
})

function memoryMasterSchedule(
  initialEntries: ScheduleEntry[],
  initialWatches: WatchEntry[],
): {
  ops: MasterScheduleOps
  entries: Map<string, ScheduleEntry>
  watches: Map<string, WatchEntry>
} {
  const entries = new Map(initialEntries.map(e => [e.id, structuredClone(e)]))
  const watches = new Map(initialWatches.map(w => [w.id, structuredClone(w)]))
  return {
    entries,
    watches,
    ops: {
      listEntries: () => [...entries.values()],
      updateEntry(id, change) {
        const cur = entries.get(id)
        if (!cur) return undefined
        const next = change(structuredClone(cur))
        if (next === undefined) return undefined
        if (next === null) {
          entries.delete(id)
          return null
        }
        entries.set(id, next)
        return next
      },
      removeEntry(id) {
        const cur = entries.get(id) ?? null
        entries.delete(id)
        return cur
      },
      listWatches: () => [...watches.values()],
      rekeyWatch(id, oldKey, newKey, opts) {
        const cur = watches.get(id)
        if (!cur) return undefined
        const next = rekeyMovedWatch(structuredClone(cur), oldKey, newKey, opts)
        if (!next) return undefined
        watches.set(id, next)
        return next
      },
    },
  }
}

test('node to master move re-keys master-held entries and watches without duplicating pack entries (#996)', async () => {
  const S_OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const oldKey = `@server-1:${S}`
  const nodePack: MovePack = {
    ...PACK,
    from: 'server-1',
    entries: [
      { id: 'n1', text: 'node-only reminder', next: 1000 },
      { id: 'dup1', text: 'shared reminder', next: 2000 },
    ],
  }
  const store = memoryMasterSchedule(
    [
      {
        id: 'm1',
        key: oldKey,
        name: 'OldAtlas',
        pane: 'w9:p1',
        cwd: '/node/atlas',
        why: 'node-offline',
        tried: 100,
        waited: 50,
        gone: 1,
        pendingSince: 90,
        text: 'master held reminder',
        next: 3000,
        from: { key: oldKey, name: 'OldAtlas' },
      },
      { id: 'dup1', key: oldKey, name: 'OldAtlas', text: 'shared reminder', next: 2000 },
      { id: 'mr1', key: oldKey, name: 'OldAtlas', text: '', next: 4000, kind: 'restart' },
      { id: 'o1', key: `@server-1:${S_OTHER}`, name: 'Other', text: 'do not touch', next: 5000 },
    ],
    [
      {
        id: 'w1',
        kind: 'watch',
        key: oldKey,
        name: 'OldAtlas',
        pane: 'w9:p1',
        cwd: '/node/atlas',
        goneSince: 100,
        text: 'wait ci',
        next: 6000,
        probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
      },
      {
        id: 'w2',
        kind: 'watch',
        key: `@server-1:${S_OTHER}`,
        name: 'Other',
        text: 'other watch',
        next: 7000,
        probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
      },
    ],
  )
  const settledPacks: MovePack[] = []
  const link = {
    state: () => ({ state: 'online', since: 0 }) as unknown as LinkStatus,
    fetch: async (path: string) => {
      if (path === '/api/node/move/out') return ok({ ok: true, pack: nodePack, key: S, wasAwake: false })
      if (path.startsWith(`/api/node/move/out/${S}/finish`)) return ok({ ok: true, notes: [] })
      return new Response('', { status: 404 })
    },
  }
  const localIn: MoveIn = {
    check: async () => ({ ok: true, cwd: '/master/atlas', missing: [] }),
    put: async () => ({ ok: true }),
    commit: async () => ({ ok: true, cwd: '/master/atlas', launch: 'L1', notes: [] }),
    settle: raw => {
      const p = raw as MovePack
      settledPacks.push(p)
      return { ok: true, entries: p.entries.length }
    },
    outcome: async () => ({ ok: false, why: 'not asked' }),
    launchState: () => 'done',
  }
  const opts = {
    nodes: () => NODES,
    link: () => link,
    out: {} as MoveOut,
    in: localIn,
    items: () => [{ key: oldKey, session: S, name: 'Atlas', agent: 'claude' } as Item],
    rekeyThreads: () => {},
    masterSchedule: store.ops,
    log: () => {},
    startWaitMs: 2000,
  }

  const [dry] = await moveToDevice(opts, [oldKey], 'local', { dryRun: true })
  expect(dry).toMatchObject({ result: 'plan', plan: { entries: 3, watches: 1 } })
  expect(store.entries.get('m1')?.key).toBe(oldKey)

  const [moved] = await moveToDevice(opts, [oldKey], 'local')
  expect(moved).toMatchObject({ result: 'moved', newKey: S })
  expect(moved?.notes).toContain('3 schedule entries moved')
  expect(moved?.notes).toContain('1 watch moved')
  expect(settledPacks[0]?.entries.map(e => e.id)).toEqual(['n1'])
  expect(store.entries.get('m1')).toEqual({
    id: 'm1',
    key: S,
    name: 'Atlas',
    text: 'master held reminder',
    next: 3000,
    from: { key: S, name: 'Atlas' },
  })
  expect(store.entries.get('dup1')).toMatchObject({ key: S, name: 'Atlas', text: 'shared reminder' })
  expect(store.entries.get('mr1')?.key).toBe(oldKey)
  expect(store.entries.get('o1')?.key).toBe(`@server-1:${S_OTHER}`)
  expect(store.watches.get('w1')).toMatchObject({
    key: S,
    name: 'Atlas',
    cwd: '/master/atlas',
    probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
  })
  expect(store.watches.get('w1')?.pane).toBeUndefined()
  expect(store.watches.get('w1')?.goneSince).toBeUndefined()
  expect(store.watches.get('w2')?.key).toBe(`@server-1:${S_OTHER}`)
})

test('node to node move re-keys master-held entries to target node and drops duplicate master copy (#996)', async () => {
  const S_OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const nodes2 = {
    ...NODES,
    devices: {
      ...NODES.devices,
      'server-2': { id: 'server-2', title: 'Server 2', link: { kind: 'direct', url: 'http://y' }, profiles: {} },
    },
  } as unknown as NodesConfig
  const oldKey = `@server-1:${S}`
  const newKey = `@server-2:${S}`
  const nodePack: MovePack = {
    ...PACK,
    from: 'server-1',
    entries: [
      { id: 'n1', text: 'node-only reminder', next: 1000 },
      { id: 'dup1', text: 'shared reminder', next: 2000 },
    ],
  }
  const store = memoryMasterSchedule(
    [
      { id: 'm1', key: oldKey, name: 'OldAtlas', pane: 'w1:p1', cwd: '/s1/atlas', text: 'master held', next: 3000 },
      { id: 'dup1', key: oldKey, name: 'OldAtlas', text: 'shared reminder', next: 2000 },
      { id: 'o1', key: `@server-1:${S_OTHER}`, text: 'unrelated', next: 4000 },
    ],
    [],
  )
  const settledCounts: number[] = []
  const linkFor = (id: string) => ({
    state: () => ({ state: 'online', since: 0 }) as unknown as LinkStatus,
    fetch: async (path: string, init: RequestInit = {}) => {
      if (id === 'server-1') {
        if (path === '/api/node/move/out') return ok({ ok: true, pack: nodePack, key: S, wasAwake: false })
        if (path.startsWith(`/api/node/move/out/${S}/finish`)) return ok({ ok: true, notes: [] })
      }
      if (id === 'server-2') {
        if (path === '/api/node/move/in/check') return ok({ ok: true, cwd: '/s2/atlas', missing: [] })
        if (path === '/api/node/move/in/commit') return ok({ ok: true, cwd: '/s2/atlas', launch: 'L2', notes: [] })
        if (path.startsWith('/api/node/move/in/launch/')) return ok({ state: 'done' })
        if (path === '/api/node/move/in/settle') {
          const body = JSON.parse(String(init.body ?? '{}')) as { pack?: MovePack }
          const n = body.pack?.entries.length ?? 0
          settledCounts.push(n)
          return ok({ ok: true, entries: n })
        }
      }
      return new Response('', { status: 404 })
    },
  })
  const opts = {
    nodes: () => nodes2,
    link: (id: string) => linkFor(id),
    out: {} as MoveOut,
    in: {} as MoveIn,
    items: () => [{ key: oldKey, session: S, name: 'Atlas', agent: 'claude' } as Item],
    rekeyThreads: () => {},
    masterSchedule: store.ops,
    log: () => {},
    startWaitMs: 2000,
  }

  const [dry] = await moveToDevice(opts, [oldKey], 'server-2', { dryRun: true })
  expect(dry).toMatchObject({ result: 'plan', plan: { entries: 3, watches: 0 } })

  const [moved] = await moveToDevice(opts, [oldKey], 'server-2')
  expect(moved).toMatchObject({ result: 'moved', newKey })
  expect(settledCounts).toEqual([2])
  expect(moved?.notes).toContain('3 schedule entries moved')
  expect(store.entries.get('m1')).toEqual({
    id: 'm1',
    key: newKey,
    name: 'Atlas',
    text: 'master held',
    next: 3000,
  })
  expect(store.entries.has('dup1')).toBe(false)
  expect(store.entries.get('o1')?.key).toBe(`@server-1:${S_OTHER}`)
})

test('master to node move carries pack entries and re-keys non-pack master entries and watches (#996)', async () => {
  const S_OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
  const newKey = `@server-1:${S}`
  const masterPack: MovePack = {
    ...PACK,
    from: 'laptop',
    entries: [{ id: 'p1', text: 'plain carried', next: 1000 }],
  }
  const store = memoryMasterSchedule(
    [
      { id: 'p1', key: S, name: 'Atlas', text: 'plain carried', next: 1000 },
      {
        id: 'd1',
        key: S,
        name: 'Atlas',
        pane: 'w1:p1',
        cwd: '/m/atlas',
        text: 'choose',
        next: 2000,
        decision: 'dec-1',
      },
      { id: 'r1', key: S, name: 'Atlas', text: '', next: 3000, kind: 'restart' },
      { id: 'o1', key: S_OTHER, name: 'Other', text: 'other', next: 4000 },
    ],
    [
      {
        id: 'w1',
        kind: 'watch',
        key: S,
        name: 'Atlas',
        pane: 'w1:p1',
        cwd: '/m/atlas',
        text: 'wait deploy',
        next: 5000,
        probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
      },
    ],
  )
  const localOut: MoveOut = {
    pack: async () => ({ ok: true, pack: masterPack, key: S, wasAwake: false }),
    holds: () => false,
    file: () => join(dir, 't.jsonl'),
    abort: async () => ({ ok: true, woken: false }),
    callOff: async () => ({ ok: true, woken: false }),
    hold: async () => ({ ok: true }),
    finish: async () => {
      store.ops.removeEntry('p1')
      return { ok: true, notes: [] }
    },
  }
  const link = {
    state: () => ({ state: 'online', since: 0 }) as unknown as LinkStatus,
    fetch: async (path: string, init: RequestInit = {}) => {
      if (path === '/api/node/move/in/check') return ok({ ok: true, cwd: '/n/atlas', missing: [] })
      if (path === '/api/node/move/in/commit') return ok({ ok: true, cwd: '/n/atlas', launch: 'L1', notes: [] })
      if (path.startsWith('/api/node/move/in/launch/')) return ok({ state: 'done' })
      if (path === '/api/node/move/in/settle') {
        const body = JSON.parse(String(init.body ?? '{}')) as { pack?: MovePack }
        return ok({ ok: true, entries: body.pack?.entries.length ?? 0 })
      }
      return new Response('', { status: 404 })
    },
  }
  const opts = {
    nodes: () => NODES,
    link: () => link,
    out: localOut,
    in: {} as MoveIn,
    items: () => [{ key: S, session: S, name: 'Atlas', agent: 'claude' } as Item],
    rekeyThreads: () => {},
    masterSchedule: store.ops,
    log: () => {},
    startWaitMs: 2000,
  }

  const [dry] = await moveToDevice(opts, [S], 'server-1', { dryRun: true })
  expect(dry).toMatchObject({ result: 'plan', plan: { entries: 2, watches: 1 } })

  const [moved] = await moveToDevice(opts, [S], 'server-1')
  expect(moved).toMatchObject({ result: 'moved', newKey })
  expect(moved?.notes).toContain('2 schedule entries moved')
  expect(moved?.notes).toContain('1 watch moved')
  expect(store.entries.has('p1')).toBe(false)
  expect(store.entries.get('d1')).toEqual({
    id: 'd1',
    key: newKey,
    name: 'Atlas',
    text: 'choose',
    next: 2000,
    decision: 'dec-1',
  })
  expect(store.entries.get('r1')?.key).toBe(S)
  expect(store.entries.get('o1')?.key).toBe(S_OTHER)
  expect(store.watches.get('w1')).toMatchObject({
    key: newKey,
    name: 'Atlas',
    cwd: '/m/atlas',
    probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
  })
  expect(store.watches.get('w1')?.pane).toBeUndefined()
})

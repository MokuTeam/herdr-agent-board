// Verified done (#492, services/work-verify.ts, core/work-verify.ts) in this process: `board thread`
// as the sessions run it, the board's verifier side over a host that records what it would start and
// archive, the schedule and the database in a temp state folder. The start against the fake herdr is
// test/server/verify.test.ts.

import { describe, expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getArchived, updateArchived } from '../../src/adapters/archive-store.ts'
import { configFile } from '../../src/adapters/config-file.ts'
import { type BoardDb, openDb } from '../../src/adapters/db.ts'
import { addEntry, listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { entriesOf, getThread, rekeySession, setScope, threadByKey } from '../../src/adapters/work-thread-store.ts'
import { MAX_PER_SESSION, MAX_TEXT, type ScheduleEntry } from '../../src/core/schedule-rules.ts'
import type { Item } from '../../src/core/types.ts'
import { NOTIFY_BY, type Party, type ThreadHead, threadsConfig } from '../../src/core/work-threads.ts'
import { THREAD_USAGE, type ThreadCmdContext, threadCmd, VERIFY_USAGE } from '../../src/entrypoints/thread-cli.ts'
import { holdEntries } from '../../src/services/archive.ts'
import {
  commandLauncher,
  herdrLauncher,
  type LaunchContext,
  spawnAgentLauncher,
} from '../../src/services/launch/launcher.ts'
import type { LaunchState, StartOptions, StartResult } from '../../src/services/launch/launches.ts'
import { scheduleFollows } from '../../src/services/session-switch.ts'
import { outgoing } from '../../src/services/work-share.ts'
import { answerAsk, keepOpen } from '../../src/services/work-threads.ts'
import { createVerifier, SWITCHED_OFF, type VerifyHost, verdictMissed } from '../../src/services/work-verify.ts'
import { isolatedHome } from '../support/env.ts'

const NOW = Date.parse('2026-11-12T14:00:00Z')
const master: Party = { kind: 'session', key: '11111111-1111-4111-8111-111111111111', name: 'master' }
const ben: Party = { kind: 'session', key: '22222222-2222-4222-8222-222222222222', name: 'ben' }
const cleo: Party = { kind: 'session', key: '33333333-3333-4333-8333-333333333333', name: 'cleo' }
const owner: Party = { kind: 'owner' }
const sessions: Record<string, Party> = { master, ben, cleo }
const VERIFY = { agents: true, verify: { model: 'opus', lanes: ['vlane'] } }

function setUp(threads: unknown = VERIFY) {
  const dir = isolatedHome()
  let now = NOW
  const run = async (actor: Party, args: string[], over: Partial<ThreadCmdContext> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await threadCmd(args, {
      cfg: { threads, port: 12422 },
      actor,
      lane: 'atlas',
      findSession: async w => sessions[w] ?? null,
      self: async () => (actor.kind === 'session' ? { key: actor.key } : { why: 'it runs in no Claude session' }),
      out: l => out.push(l),
      err: l => err.push(l),
      now,
      ...over,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const json = async (actor: Party, args: string[], over: Partial<ThreadCmdContext> = {}) =>
    JSON.parse((await run(actor, [...args, '--json'], over)).out)
  const head = (key: string): ThreadHead => {
    const db = openDb() as BoardDb
    try {
      return threadByKey(db, key) as ThreadHead
    } finally {
      db.close()
    }
  }
  // The worker's folder and its card on the board.
  const folder = join(dir, 'work')
  mkdirSync(folder, { recursive: true })
  const items: Item[] = [
    {
      key: ben.kind === 'session' ? ben.key : '',
      name: 'ben',
      cwd: folder,
      category: 'atlas',
      agent: 'claude',
      session: (ben as { key: string }).key,
      pane: 'wP:p2',
    } as Item,
  ]
  const started: { body: Record<string, unknown>; options: StartOptions }[] = []
  const archived: string[] = []
  const launches = new Map<string, LaunchState>()
  let startResult: StartResult | null = null
  let busy = false
  let shown = 1
  const host: VerifyHost = {
    cfg: { threads, categories: [{ id: 'atlas', title: 'Atlas', color: 'blue' }] } as unknown as VerifyHost['cfg'],
    log: () => {},
    start: async (body, _items, options) => {
      started.push({ body: body as Record<string, unknown>, options })
      const r = startResult ?? { ok: true as const, id: `l${started.length}` }
      if (r.ok) launches.set(r.id, { state: 'starting', error: '', sessionId: options.sessionId ?? null })
      return r
    },
    launchState: id => launches.get(id) ?? null,
    workspaces: async () => [{ id: 'wP', label: 'Atlas' }],
    archive: async item => {
      if (busy) return 'busy'
      archived.push(item.key)
      // As askArchive does: a record, and the session's entries taken into it.
      updateArchived(
        item.key,
        () =>
          ({ key: item.key, session: item.key, name: item.name, state: 'closing', closeAt: now, held: [] }) as never,
      )
      holdEntries(item.key)
      return 'ok'
    },
    withDb: fn => {
      const db = openDb()
      const out = fn(db)
      if (out instanceof Promise) return out.finally(() => db?.close()) as typeof out
      db?.close()
      return out
    },
    now: () => now,
    profiles: () => shown,
  }
  const verifier = () => createVerifier(host)
  return {
    dir,
    folder,
    items,
    run,
    json,
    head,
    host,
    verifier,
    started,
    archived,
    launches,
    setStart: (r: typeof startResult) => {
      startResult = r
    },
    setBusy: (b: boolean) => {
      busy = b
    },
    setProfiles: (n: number) => {
      shown = n
    },
    at: (t: number) => {
      now = t
    },
  }
}

const events = (p: Party): ScheduleEntry[] =>
  listEntries().filter(e => e.key === (p as { key: string }).key && e.by === 'threads' && e.kind !== 'verify')
const deliver = (p: Party): void => {
  for (const e of events(p)) removeEntry(e.id)
}
const limits = (): ScheduleEntry[] => listEntries().filter(e => e.kind === 'verify')
const verifierOf = (h: ThreadHead): Party => ({
  kind: 'session',
  key: h.verify?.run?.key ?? '',
  name: h.verify?.run?.name ?? '',
})

/** atlas-1 with verify on and two acceptance lines, given to ben by the master. */
async function verifyThread(s: ReturnType<typeof setUp>) {
  const r = await s.run(master, [
    'new',
    '--to',
    'ben',
    '--verify',
    '--accept',
    'the report lists every row',
    '--accept',
    'nothing else changed',
    'Map the price columns',
  ])
  assert.equal(r.out, 'ok · atlas-1 · doing · ben')
  return r
}

test('a done is held on a verify thread and not on another; the owner’s is not; a thread waiting on the owner keeps its proposal', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(master, ['new', '--to', 'ben', 'Plain one'])
  deliver(master)
  deliver(ben)
  assert.equal(
    (await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])).out,
    'ok · atlas-1 · doing · done held: a verifier checks it',
  )
  const h = s.head('atlas-1')
  expect(h.proposed).toMatchObject({ by: ben, why: 'all rows mapped', verify: true })
  assert.equal(h.status, 'doing')
  assert.equal(h.summary, '')
  expect(h.verify).toMatchObject({
    on: true,
    accept: ['the report lists every row', 'nothing else changed'],
    run: null,
  })
  // The master, who watches its status, hears nothing yet: no "done" before the verdict.
  assert.deepEqual(events(master), [])
  // The plain thread is done at once, as on main.
  assert.equal((await s.run(ben, ['done', 'atlas-2', 'done plainly'])).out, 'ok · atlas-2 · done')
  assert.equal(s.head('atlas-2').verify, undefined)
  // The owner's own done is never held.
  await s.run(master, ['new', '--verify', 'Owner closes'])
  assert.equal((await s.run(owner, ['done', 'atlas-3', 'closed by the owner'])).out, 'ok · atlas-3 · done')
  // A verify thread that waits on the owner: today's proposal to the owner, no verifier.
  await s.run(master, ['new', '--to', 'ben', '--verify', 'Asks first'])
  await s.run(ben, ['ask', 'atlas-4', 'which file?'])
  assert.equal(
    (await s.run(ben, ['done', 'atlas-4', 'did it'])).out,
    'ok · atlas-4 · owner · proposed done, the owner confirms',
  )
  assert.equal(s.head('atlas-4').proposed?.verify, undefined)
})

test('show and list say a done is held and what verifies it', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const shown = (await s.run(master, ['show', 'atlas-1'])).out.split('\n')
  assert.equal(shown[0], 'atlas-1 · doing, done proposed (verifying) · ben · Map the price columns')
  assert.match(shown[1] as string, /done proposed by ben, waiting for a verifier: all rows mapped/)
  assert.equal(shown[2], 'verify on · 2 acceptance lines')
  assert.equal(shown[3], 'accept: the report lists every row')
  assert.equal(shown[4], 'accept: nothing else changed')
  assert.match((await s.run(master, ['list'])).out, /^atlas-1 · doing, done proposed \(verifying\) · ben/)
})

test('threads.verify absent: --verify, --accept and verdict are not there, as on main; a done is a done, heads carry no verify field', async () => {
  const s = setUp(true)
  // The usage is main's, and the flags and the command are refused as main refuses any unknown one.
  assert.equal((await s.run(master, ['--help'])).out, THREAD_USAGE)
  assert.equal((await s.json(master, ['new', '--verify', 'X'])).error, 'usage')
  await s.run(master, ['new', '--to', 'ben', 'Map it'])
  assert.equal((await s.json(ben, ['post', 'atlas-1', '--accept', 'y'])).error, 'usage')
  assert.equal((await s.json(ben, ['set', 'atlas-1', '--verify', 'on'])).error, 'usage')
  const verdict = await s.run(ben, ['verdict', 'atlas-1', 'pass', 'ok'])
  assert.equal(verdict.err, `no command "board thread verdict"\n${THREAD_USAGE}`)
  assert.equal((await s.run(ben, ['done', 'atlas-1', 'mapped'])).out, 'ok · atlas-1 · done')
  const j = await s.json(master, ['show', 'atlas-1'])
  assert.equal('verify' in j.thread, false)
  assert.equal(
    (await s.json(master, ['list', '--done'])).threads.some((t: object) => 'verify' in t),
    false,
  )
  // The sweep reads nothing and starts nothing.
  await s.verifier().sweep(async () => s.items)
  assert.deepEqual(s.started, [])
})

test('the board starts one verifier for a held done, with the brief, model, folder and a session id it chose', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  assert.equal(s.started.length, 1)
  const { body, options } = s.started[0] as (typeof s.started)[number]
  const h = s.head('atlas-1')
  const run = h.verify?.run
  assert.ok(run)
  assert.equal(options.sessionId, run.key)
  expect(options.parent).toMatchObject({ key: (ben as { key: string }).key })
  expect(body).toMatchObject({
    name: 'verify-atlas-1',
    cwd: s.folder,
    category: 'atlas',
    model: 'opus',
    workspace: { id: 'wP', label: 'Atlas' },
  })
  const brief = String(body.message)
  assert.match(brief, /^\[board verify\] You are the verifier of thread atlas-1/)
  assert.match(brief, /you change nothing/)
  assert.match(brief, /board thread verdict atlas-1 pass --file <report.md>/)
  assert.match(brief, /board thread verdict atlas-1 unsure/)
  assert.match(brief, /Case atlas-1 · doing · Map the price columns/)
  assert.match(brief, /- the report lists every row\n- nothing else changed/)
  assert.match(brief, /The done it proposed \(#\d+, [^)]+\): all rows mapped/)
  // The default checklist, general: evidence looked at, never the worker's word.
  assert.match(brief, /Checklist:\n# Verifying a done/)
  assert.ok(brief.length <= 12_000)
  assert.equal(run.until, NOW + 30 * 60_000)
  assert.deepEqual(
    limits().map(e => ({ key: e.key, next: e.next, thread: e.thread })),
    [{ key: run.key, next: run.until, thread: h.id }],
  )
  // Once: the next tick starts none, nor does a second done held on the same thread.
  await v.sweep(async () => s.items)
  assert.equal((await s.json(ben, ['done', 'atlas-1', 'all rows mapped, again'])).error, 'held')
  assert.equal(s.head('atlas-1').proposed?.why, 'all rows mapped')
  await v.sweep(async () => s.items)
  assert.equal(s.started.length, 1)
  assert.match(
    (await s.run(master, ['show', 'atlas-1'])).out,
    /verification running \(verify-atlas-1 until \d\d:\d\d\)/,
  )
})

test('two verifiers at once: a third held done waits, and starts when one is done', async () => {
  const s = setUp()
  for (const n of [1, 2, 3]) {
    await s.run(master, ['new', '--to', 'ben', '--verify', `Task ${n}`])
    await s.run(ben, ['done', `atlas-${n}`, `task ${n} done`])
  }
  const v = s.verifier()
  await v.sweep(async () => s.items)
  assert.deepEqual(
    s.started.map(x => x.body.name),
    ['verify-atlas-1', 'verify-atlas-2'],
  )
  assert.equal(s.head('atlas-3').verify?.run, null)
  assert.match((await s.run(master, ['show', 'atlas-3'])).out, /waiting for a verifier \(2 running\)/)
  const first = verifierOf(s.head('atlas-1'))
  await s.run(first, ['verdict', 'atlas-1', 'fail', 'rows missing'])
  await v.sweep(async () => s.items)
  assert.deepEqual(
    s.started.map(x => x.body.name),
    ['verify-atlas-1', 'verify-atlas-2', 'verify-atlas-3'],
  )
})

test('the quiet window: no verifier starts in it, a running one goes on, and the held dones start in their order after it', async () => {
  const s = setUp()
  s.host.cfg.quietWindow = { start: '23:00', end: '08:00', timeZone: 'UTC' }
  const held = async (n: number) => {
    await s.run(master, ['new', '--to', 'ben', '--verify', `Task ${n}`])
    await s.run(ben, ['done', `atlas-${n}`, `task ${n} done`])
  }
  const names = () => s.started.map(x => x.body.name)
  const v = s.verifier()
  s.at(Date.parse('2026-11-12T22:55:00Z'))
  await held(1)
  await v.sweep(async () => s.items)
  assert.deepEqual(names(), ['verify-atlas-1'])
  // In the window: three more held dones wait, however often the sweep comes by.
  s.at(Date.parse('2026-11-12T23:05:00Z'))
  for (const n of [2, 3, 4]) await held(n)
  for (const at of ['2026-11-12T23:05:00Z', '2026-11-13T03:00:00Z', '2026-11-13T07:59:00Z']) {
    s.at(Date.parse(at))
    await v.sweep(async () => s.items)
  }
  assert.deepEqual(names(), ['verify-atlas-1'])
  assert.match((await s.run(master, ['show', 'atlas-2'])).out, /waiting for a verifier/)
  assert.equal(limits().length, 1, 'a held done has no time limit before its verifier')
  // The one that ran before it gives its verdict in it.
  const first = verifierOf(s.head('atlas-1'))
  assert.equal((await s.run(first, ['verdict', 'atlas-1', 'fail', 'rows missing'])).code, 0)
  assert.equal(s.head('atlas-1').status, 'doing')
  await v.sweep(async () => s.items)
  assert.deepEqual(names(), ['verify-atlas-1'], 'its place is not given away in the window')
  // The window ends: the oldest first, two at once at most, each with its whole time limit.
  const end = Date.parse('2026-11-13T08:00:00Z')
  s.at(end)
  await v.sweep(async () => s.items)
  assert.deepEqual(names(), ['verify-atlas-1', 'verify-atlas-2', 'verify-atlas-3'])
  assert.equal(s.head('atlas-2').verify?.run?.until, end + 30 * 60_000)
  assert.equal(s.head('atlas-4').verify?.run, null)
})

test('no quiet window, or one that cannot be read: a held done gets its verifier at night too', async () => {
  for (const quietWindow of [undefined, null, false, { start: '23:00', end: '25:00' }]) {
    const s = setUp()
    s.host.cfg.quietWindow = quietWindow
    await verifyThread(s)
    s.at(Date.parse('2026-11-12T03:00:00Z'))
    await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
    await s.verifier().sweep(async () => s.items)
    assert.equal(s.started.length, 1, JSON.stringify(quietWindow))
  }
})

test('only the verifier gives the verdict, from its own session; a pass needs its report', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  for (const who of [ben, master, owner]) {
    const r = await s.json(who, ['verdict', 'atlas-1', 'pass', '--file', join(s.dir, 'x'), 'ok'])
    assert.equal(r.error, 'not_verifier', JSON.stringify(r))
  }
  // As --session names it, from another session: refused.
  assert.equal(
    (
      await s.json(vf, ['verdict', 'atlas-1', 'fail', 'no'], {
        self: async () => ({ key: (ben as { key: string }).key }),
      })
    ).error,
    'not_verifier',
  )
  assert.equal((await s.json(vf, ['verdict', 'atlas-1', 'pass', 'looks fine'])).error, 'report')
  // The verifier changes nothing but its verdict.
  assert.equal((await s.json(vf, ['post', 'atlas-1', 'a note'])).error, 'verifier')
  assert.equal(s.head('atlas-1').proposed?.verify, true)
})

test('pass: done (verified), the master hears it, the verifier is archived once it is free', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  deliver(master)
  const report = join(s.dir, 'report.md')
  writeFileSync(report, '- the report lists every row: read report rows 1-217\n')
  const r = await s.run(vf, ['verdict', 'atlas-1', 'pass', '--file', report, 'both lines checked'])
  assert.equal(r.out, 'ok · atlas-1 · done · verdict pass')
  const h = s.head('atlas-1')
  assert.equal(h.status, 'done')
  assert.equal(h.summary, 'all rows mapped')
  expect(h.verify).toMatchObject({ run: null, last: 'pass', fails: 0 })
  assert.equal(events(master)[0]?.text, 'atlas-1 done (verified): all rows mapped. More: board thread changes')
  // Its limit is due now: the archive, once the verifier is free.
  const [limit] = limits()
  assert.ok(limit && limit.next <= NOW)
  const verifierItem = {
    key: vf.kind === 'session' ? vf.key : '',
    name: 'verify-atlas-1',
    session: (vf as { key: string }).key,
    agent: 'claude',
    pane: 'wP:p9',
  } as Item
  s.setBusy(true)
  await v.due(limit, [verifierItem])
  assert.deepEqual(s.archived, [])
  assert.ok((limits()[0]?.next ?? 0) > NOW)
  s.setBusy(false)
  s.at(NOW + 61_000)
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  assert.deepEqual(s.archived, [(vf as { key: string }).key])
  assert.deepEqual(limits(), [])
  // Its limit does not wait in the archive record to come back with it.
  assert.deepEqual(getArchived((vf as { key: string }).key)?.held, [])
})

test('fail: back to the worker, who hears it in one line; the second fail in a row goes to the owner', async () => {
  const s = setUp()
  await verifyThread(s)
  deliver(ben)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  deliver(master)
  const vf = verifierOf(s.head('atlas-1'))
  assert.equal(
    (await s.run(vf, ['verdict', 'atlas-1', 'fail', 'rows 3-9 missing'])).out,
    'ok · atlas-1 · doing · verdict fail',
  )
  expect(s.head('atlas-1')).toMatchObject({
    status: 'doing',
    proposed: null,
    verify: { fails: 1, last: 'fail', run: null },
  })
  assert.equal(
    events(ben)[0]?.text,
    'atlas-1 verification failed: rows 3-9 missing. Reasons: board thread show atlas-1. More: board thread changes',
  )
  // The master hears nothing of it: it is the worker's.
  assert.deepEqual(events(master), [])
  deliver(ben)
  await s.run(ben, ['done', 'atlas-1', 'now all rows'])
  await v.sweep(async () => s.items)
  const vf2 = verifierOf(s.head('atlas-1'))
  assert.notEqual((vf2 as { key: string }).key, (vf as { key: string }).key)
  await s.run(vf2, ['verdict', 'atlas-1', 'fail', 'row 4 still missing'])
  const h = s.head('atlas-1')
  expect(h).toMatchObject({ status: 'owner', waitingOn: 'verification failed twice: row 4 still missing' })
  expect(h.verify).toMatchObject({ fails: 0, last: 'fail' })
  assert.equal(
    events(master)[0]?.text,
    'atlas-1 needs the owner: verification failed twice: row 4 still missing. More: board thread changes',
  )
})

test('unsure goes to the owner with its line and is no fail', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  await s.run(vf, ['verdict', 'atlas-1', 'unsure', 'no access to the order system'])
  expect(s.head('atlas-1')).toMatchObject({
    status: 'owner',
    waitingOn: 'the verifier could not check: no access to the order system',
    verify: { fails: 0, last: 'unsure' },
  })
})

test('the time limit: no verdict in time sends the thread to the owner, and the verifier is archived', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  const [limit] = limits()
  assert.ok(limit)
  // Not yet: due early, it waits for its time.
  await v.due({ ...limit, next: NOW }, [])
  assert.equal(s.head('atlas-1').verify?.run?.key, (vf as { key: string }).key)
  s.at(NOW + 31 * 60_000)
  const verifierItem = {
    key: (vf as { key: string }).key,
    name: 'verify-atlas-1',
    session: (vf as { key: string }).key,
    agent: 'claude',
    pane: 'wP:p9',
  } as Item
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  expect(s.head('atlas-1')).toMatchObject({
    status: 'owner',
    waitingOn: 'no verdict within 30 min',
    verify: { last: 'timeout', run: null },
  })
  assert.deepEqual(s.archived, [(vf as { key: string }).key])
  // Its word no longer counts.
  assert.equal((await s.json(vf, ['verdict', 'atlas-1', 'fail', 'late'])).error, 'no_verify')
})

test('a launch refused or failed sends the thread to the owner with the reason', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  s.setStart({ ok: false, field: 'launcher', error: 'cannot start a verifier' })
  const v = s.verifier()
  await v.sweep(async () => s.items)
  expect(s.head('atlas-1')).toMatchObject({
    status: 'owner',
    waitingOn: 'no verifier: the start was refused: cannot start a verifier',
    verify: { last: 'error', run: null },
  })
  assert.deepEqual(limits(), [])
  // Started, then failed: the next tick sees it.
  await s.run(master, ['new', '--to', 'ben', '--verify', 'Second'])
  await s.run(ben, ['done', 'atlas-2', 'done'])
  s.setStart(null)
  await v.sweep(async () => s.items)
  const id = [...s.launches.keys()].at(-1) as string
  s.launches.set(id, { state: 'failed', error: 'claude did not come up', sessionId: null })
  await v.sweep(async () => s.items)
  expect(s.head('atlas-2')).toMatchObject({ status: 'owner', waitingOn: 'no verifier: claude did not come up' })
})

test('a verifier refused as the board restarts on its own update: not the owner’s, the next board starts one (#1479)', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  s.setStart({ ok: false, field: '', error: 'try again in a minute', again: true })
  await s.verifier().sweep(async () => s.items)
  expect(s.head('atlas-1')).toMatchObject({ status: 'doing', proposed: { verify: true }, verify: { run: null } })
  assert.deepEqual(limits(), [])
  s.setStart(null)
  await s.verifier().sweep(async () => s.items)
  const run = s.head('atlas-1').verify?.run
  assert.equal(run?.key, s.started[1]?.options.sessionId)
  assert.deepEqual(
    limits().map(e => e.key),
    [run?.key],
  )
})

test('a board that restarts keeps what it was doing: a running verifier keeps its limit, a held done gets its verifier', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(master, ['new', '--to', 'ben', '--verify', 'Second'])
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  // The first board starts it, and its limit file goes missing with it.
  await s.verifier().sweep(async () => s.items)
  for (const e of limits()) removeEntry(e.id)
  await s.run(ben, ['done', 'atlas-2', 'second done'])
  // A new board process: nothing in memory.
  const again = s.verifier()
  await again.sweep(async () => s.items)
  const run1 = s.head('atlas-1').verify?.run
  assert.ok(run1)
  assert.equal(s.started.length, 2)
  assert.deepEqual(
    limits()
      .map(e => e.key)
      .sort(),
    [run1.key, s.head('atlas-2').verify?.run?.key].sort(),
  )
  // The verdict reaches the thread after the restart all the same.
  const report = join(s.dir, 'r.md')
  writeFileSync(report, 'ok')
  assert.equal(
    (await s.run(verifierOf(s.head('atlas-1')), ['verdict', 'atlas-1', 'pass', '--file', report, 'fine'])).out,
    'ok · atlas-1 · done · verdict pass',
  )
})

test('the gate is not lifted by the session it gates; a lane’s verification only by the owner', async () => {
  const s = setUp()
  await verifyThread(s)
  assert.equal((await s.json(ben, ['set', 'atlas-1', '--verify', 'off'])).error, 'owner_only')
  await s.run(master, ['new', '--verify', 'Unassigned'])
  await s.run(cleo, ['done', 'atlas-2', 'did it'])
  assert.equal((await s.json(cleo, ['set', 'atlas-2', '--verify', 'off'])).error, 'owner_only')
  // Another session may turn it off; the owner too.
  assert.equal((await s.run(master, ['set', 'atlas-1', '--verify', 'off'])).out, 'ok · atlas-1 · doing · ben')
  // A lane in verify.lanes: on from the start, and only the owner turns it off.
  await s.run(master, ['new', '--lane', 'vlane', 'In a verified lane'])
  expect(s.head('vlane-1').verify).toMatchObject({ on: true, lane: true })
  assert.equal((await s.json(master, ['set', 'vlane-1', '--verify', 'off'])).error, 'owner_only')
  assert.equal((await s.run(owner, ['set', 'vlane-1', '--verify', 'off'])).code, 0)
  assert.equal(s.head('vlane-1').verify?.on, false)
})

test('the owner may confirm a held done or keep it open, which sends it back to its worker', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const { keepOpen, confirmClose } = await import('../../src/services/work-threads.ts')
  const db = openDb() as BoardDb
  try {
    const ctx = { db, cfg: { agents: true, gapSec: 60, share: true, verify: null }, actor: owner, now: NOW }
    const vf = verifierOf(s.head('atlas-1'))
    deliver(ben)
    const kept = keepOpen(ctx, getThread(db, s.head('atlas-1').id) as ThreadHead)
    expect(kept.head).toMatchObject({ status: 'doing', proposed: null, verify: { run: null } })
    // Its worker hears it in one line; the verifier ends as a verdict ends it: archived once free, its word void.
    assert.equal(
      events(ben)[0]?.text,
      'atlas-1 kept open by the owner: your done is back with you. More: board thread changes',
    )
    expect(limits()[0]).toMatchObject({ key: (vf as { key: string }).key, next: NOW, archive: true })
    assert.equal((await s.json(vf, ['verdict', 'atlas-1', 'fail', 'late'])).error, 'no_verify')
    await s.run(ben, ['done', 'atlas-1', 'again'])
    const done = confirmClose(ctx, getThread(db, s.head('atlas-1').id) as ThreadHead)
    expect(done.head).toMatchObject({ status: 'done', summary: 'again' })
  } finally {
    db.close()
  }
})

test('a shared thread: a held done goes out without its status, a fail stays here, a pass goes as a plain done', async () => {
  const s = setUp()
  await verifyThread(s)
  const db = openDb() as BoardDb
  try {
    const id = s.head('atlas-1').id
    db.write('test', tx =>
      setScope(tx, id, { kind: 'peer', peer: 'peer-ben', topic: `peer-ben/${id}`, key: 'atlas-1', by: 'me', at: NOW }),
    )
  } finally {
    db.close()
  }
  const held = await s.json(ben, ['done', 'atlas-1', 'all rows mapped'])
  const look = (entry: string) => {
    const d = openDb() as BoardDb
    try {
      const h = getThread(d, s.head('atlas-1').id) as ThreadHead
      const e = d.db.query('SELECT id FROM thread_entries WHERE id = ?').get(entry) as { id: string } | null
      assert.ok(e)
      const { entriesOf } = require('../../src/adapters/work-thread-store.ts')
      const entryRow = (entriesOf(d, h.id) as { id: string }[]).find(x => x.id === entry)
      return outgoing(d, h, entryRow as never, 'me-peer', r => r)
    } finally {
      d.close()
    }
  }
  const out = look(held.entry.id)
  assert.ok(out)
  assert.equal(out.work.set?.status, undefined)
  assert.equal(out.work.set?.summary, undefined)
  await s.verifier().sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  const failed = await s.json(vf, ['verdict', 'atlas-1', 'fail', 'rows missing'])
  assert.equal(failed.entry.private, true)
  assert.equal(look(failed.entry.id), null)
  await s.run(ben, ['done', 'atlas-1', 'all rows now'])
  await s.verifier().sweep(async () => s.items)
  const report = join(s.dir, 'r.md')
  writeFileSync(report, 'ok')
  const passed = await s.json(verifierOf(s.head('atlas-1')), ['verdict', 'atlas-1', 'pass', '--file', report, 'fine'])
  const p = look(passed.entry.id)
  expect(p?.work.set).toMatchObject({ status: 'done', summary: 'all rows now' })
  // The verifier's line and report stay here: the peers get the plain done main would have sent.
  assert.equal(p?.file, undefined)
  assert.equal(p?.text, 'done: all rows now')
  // Verification's own fields are private there too.
  const acc = await s.json(master, ['post', 'atlas-1', '--accept', 'one more check'])
  assert.equal(acc.entry.private, true)
})

test('a launcher that cannot start Claude under the board’s session id refuses a verifier before it opens anything', async () => {
  const l = {
    id: 'l1',
    name: 'verify-atlas-1',
    label: 'verify-atlas-1',
    cwd: '.',
    workspaceId: 'wP',
    workspaceLabel: 'Atlas',
    category: 'atlas',
    message: '',
    profile: 'default',
    profileDir: '',
    configDir: null,
    profileArgs: [],
    profileCommand: null,
    agent: 'claude',
    model: null,
    rootPane: null,
    rootTab: null,
    sessionId: null,
    resume: null,
    fork: null,
    pane: null,
    sessionGiven: '44444444-4444-4444-8444-444444444444',
    exactSession: true,
  } as LaunchContext
  const on = { step: () => {}, pane: () => {}, session: () => {} }
  const refused = /cannot start a verifier/
  await expect(commandLauncher({ command: ['pwsh', '-File', 'start.ps1', '{name}'] }).start(l, on)).rejects.toThrow(
    refused,
  )
  await expect(herdrLauncher({ agent: 'codex' }).start(l, on)).rejects.toThrow(refused)
  await expect(herdrLauncher({ agent: 'claude', args: ['--continue'] }).start(l, on)).rejects.toThrow(refused)
  await expect(spawnAgentLauncher({ claude: ['claude', '--continue'] }).start(l, on)).rejects.toThrow(refused)
})

test('review: the gate is not lifted by giving the thread up, nor by asking for verify in a verified lane', async () => {
  const s = setUp()
  await verifyThread(s)
  assert.equal((await s.run(ben, ['set', 'atlas-1', '--assignee', 'none'])).code, 0)
  assert.equal((await s.json(ben, ['set', 'atlas-1', '--verify', 'off'])).error, 'owner_only')
  await s.run(ben, ['new', '--lane', 'vlane', '--verify', '--doing', 'Mine'])
  expect(s.head('vlane-1').verify).toMatchObject({ on: true, lane: true })
  assert.equal((await s.json(ben, ['set', 'vlane-1', '--verify', 'off'])).error, 'owner_only')
  // Its maker, which is neither its assignee nor holds a done, may.
  await s.run(cleo, ['new', '--to', 'ben', '--verify', 'Made by cleo'])
  assert.equal((await s.run(cleo, ['set', 'atlas-2', '--verify', 'off'])).code, 0)
})

test('review: no session reads a running verifier’s session id, but the verifier itself', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const key = s.head('atlas-1').verify?.run?.key as string
  for (const args of [
    ['show', 'atlas-1', '--json', '--full'],
    ['list', '--json'],
    ['show', 'atlas-1', '--full'],
  ])
    assert.equal((await s.run(ben, args)).out.includes(key), false, args.join(' '))
  assert.equal((await s.run(verifierOf(s.head('atlas-1')), ['show', 'atlas-1', '--json'])).out.includes(key), true)
  // The owner's command is the owner's.
  assert.equal((await s.run(owner, ['show', 'atlas-1', '--json'])).out.includes(key), true)
})

test('review: a done confirmed while its verifier was being started gets none, and is never sent to the owner', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const { confirmClose } = await import('../../src/services/work-threads.ts')
  const workspaces = s.host.workspaces
  s.host.workspaces = async () => {
    const db = openDb() as BoardDb
    try {
      confirmClose(
        { db, cfg: { agents: true, gapSec: 60, share: true, verify: null }, actor: owner, now: NOW },
        getThread(db, s.head('atlas-1').id) as ThreadHead,
      )
    } finally {
      db.close()
    }
    return workspaces()
  }
  const v = s.verifier()
  await v.sweep(async () => s.items)
  assert.deepEqual(s.started, [])
  expect(s.head('atlas-1')).toMatchObject({ status: 'done', verify: { run: null } })
  assert.deepEqual(limits(), [])
})

test('review: a verifier named before a restart that never launched is started afresh; one that went from the board goes to the owner', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const first = s.head('atlas-1').verify?.run?.key
  // A new board process, minutes later: the session never came (no card), so it starts again.
  s.at(NOW + 4 * 60_000)
  const again = s.verifier()
  await again.sweep(async () => s.items)
  const second = s.head('atlas-1').verify?.run?.key
  assert.ok(second && second !== first)
  assert.equal(s.started.length, 2)
  // It had a card and is gone from the board: the owner hears it.
  const { writeCard } = await import('../../src/adapters/cards.ts')
  writeCard(second, { category: 'atlas' })
  s.at(NOW + 8 * 60_000)
  await s.verifier().sweep(async () => s.items)
  expect(s.head('atlas-1')).toMatchObject({
    status: 'owner',
    waitingOn: 'no verifier: the verifier verify-atlas-1 is gone from the board',
  })
})

test('review: "done (verified)" only for a done a verifier passed', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const report = join(s.dir, 'r.md')
  writeFileSync(report, 'ok')
  await s.run(verifierOf(s.head('atlas-1')), ['verdict', 'atlas-1', 'pass', '--file', report, 'fine'])
  // Reopened, verification off, done again: a plain done.
  await s.run(owner, ['post', 'atlas-1', '--status', 'doing'])
  await s.run(owner, ['set', 'atlas-1', '--verify', 'off'])
  deliver(master)
  await s.run(ben, ['done', 'atlas-1', 'second done, never verified'])
  assert.equal(events(master)[0]?.text, 'atlas-1 done: second done, never verified. More: board thread changes')
})

test('review 2: the sweep leaves a limit in its archive phase alone, so a busy verifier is tried every minute, not every tick', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  const key = (vf as { key: string }).key
  const report = join(s.dir, 'report.md')
  writeFileSync(report, 'ok')
  await s.run(vf, ['verdict', 'atlas-1', 'pass', '--file', report, 'checked'])
  const verifierItem = { key, name: 'verify-atlas-1', session: key, agent: 'claude', pane: 'wP:p9' } as Item
  s.setBusy(true)
  // Due, busy: the next try in a minute. Ticks in between leave it there, and use up no try.
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  expect(limits()[0]).toMatchObject({ next: NOW + 60_000, tries: 1, archive: true })
  for (const t of [NOW + 1000, NOW + 20_000, NOW + 59_000]) {
    s.at(t)
    await v.sweep(async () => [...s.items, verifierItem])
    expect(limits()[0]).toMatchObject({ next: NOW + 60_000, tries: 1 })
  }
  s.at(NOW + 60_000)
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  await v.sweep(async () => [...s.items, verifierItem])
  expect(limits()[0]).toMatchObject({ next: NOW + 120_000, tries: 2 })
  s.setBusy(false)
  s.at(NOW + 120_000)
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  assert.deepEqual(s.archived, [key])
  assert.deepEqual(limits(), [])
})

test('review 2: the time limit and a run that ended elsewhere also leave the limit to its archive retries', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const key = (verifierOf(s.head('atlas-1')) as { key: string }).key
  const verifierItem = { key, name: 'verify-atlas-1', session: key, agent: 'claude', pane: 'wP:p9' } as Item
  s.setBusy(true)
  s.at(NOW + 31 * 60_000)
  await v.due(limits()[0] as ScheduleEntry, [verifierItem])
  assert.equal(s.head('atlas-1').verify?.last, 'timeout')
  const retry = NOW + 31 * 60_000 + 60_000
  expect(limits()[0]).toMatchObject({ next: retry, archive: true })
  s.at(NOW + 31 * 60_000 + 5000)
  await v.sweep(async () => [...s.items, verifierItem])
  expect(limits()[0]).toMatchObject({ next: retry })
})

test('review 2: a verdict is refused, saying why, when herdr cannot confirm the pane it runs in; herdr is asked only for the verifier', async () => {
  const { paneSelf } = await import('../../src/services/work-verify.ts')
  const vkey = '44444444-4444-4444-8444-444444444444'
  const held = (v: string | null) => async () => v
  assert.deepEqual(await paneSelf(null, 'wP:p9', held(vkey)), { why: 'it runs in no Claude session' })
  assert.deepEqual(await paneSelf(vkey, undefined, held(vkey)), {
    why: 'HERDR_PANE_ID is not set, so herdr cannot confirm the session it runs in',
  })
  assert.deepEqual(
    await paneSelf(vkey, 'wP:p9', async () => {
      throw new Error('herdr is not running')
    }),
    { why: 'herdr did not say which session pane wP:p9 holds: herdr is not running' },
  )
  assert.deepEqual(await paneSelf(vkey, 'wP:p9', held(null)), { why: 'herdr names no session in pane wP:p9' })
  assert.deepEqual(await paneSelf(vkey, 'wP:p9', held('other')), { why: 'pane wP:p9 holds another session' })
  assert.deepEqual(await paneSelf(vkey, 'wP:p9', held(vkey)), { key: vkey })

  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  let asked = 0
  const ask = (answer: { key: string } | { why: string }) => ({
    self: async () => {
      asked++
      return answer
    },
  })
  const r = await s.run(
    vf,
    ['verdict', 'atlas-1', 'fail', 'rows missing'],
    ask({ why: 'herdr names no session in pane wP:p9' }),
  )
  assert.equal(r.code, 1)
  assert.match(
    r.err,
    /only the verifier the board started for atlas-1 gives its verdict, from its own session: herdr names no session in pane wP:p9/,
  )
  assert.equal(asked, 1)
  // No self at all (a node's forwarded call): refused.
  assert.equal(
    (await s.json(vf, ['verdict', 'atlas-1', 'fail', 'x'], { self: undefined } as unknown as Partial<ThreadCmdContext>))
      .error,
    'not_verifier',
  )
  // Another session, or verification off: refused before herdr is asked.
  assert.equal((await s.json(ben, ['verdict', 'atlas-1', 'fail', 'x'], ask({ key: 'x' }))).error, 'not_verifier')
  assert.equal(s.head('atlas-1').proposed?.verify, true)
  const off = setUp(true)
  await off.run(master, ['new', '--to', 'ben', 'Plain'])
  assert.equal((await off.json(ben, ['verdict', 'atlas-1', 'pass', 'x'], ask({ key: 'x' }))).error, 'usage')
  assert.equal(asked, 1)
})

test('plan change 5: a pi or Codex worker’s verifier is Claude in verify.profile; with no profile to keep and two shown, the owner hears why', async () => {
  const s = setUp({ agents: true, verify: { model: 'opus', profile: 'work' } })
  ;(s.items[0] as { agent?: string }).agent = 'pi'
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  assert.equal(s.started.length, 1)
  assert.equal(s.started[0]?.body.profile, 'work')
  assert.equal(s.started[0]?.options.parent, undefined)
  // A Claude worker's keeps its own profile: verify.profile is not read.
  const c = setUp({ agents: true, verify: { model: 'opus', profile: 'work' } })
  await verifyThread(c)
  await c.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await c.verifier().sweep(async () => c.items)
  assert.equal(c.started[0]?.body.profile, undefined)
  assert.equal(c.started[0]?.options.parent?.key, (ben as { key: string }).key)
  // No verify.profile: the one profile the board shows; with two, no start and the owner hears why.
  const one = setUp()
  ;(one.items[0] as { agent?: string }).agent = 'codex'
  await verifyThread(one)
  await one.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await one.verifier().sweep(async () => one.items)
  assert.equal(one.started.length, 1)
  assert.equal(one.started[0]?.body.profile, undefined)
  const two = setUp()
  ;(two.items[0] as { agent?: string }).agent = 'codex'
  two.setProfiles(2)
  await verifyThread(two)
  await two.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await two.verifier().sweep(async () => two.items)
  assert.equal(two.started.length, 0)
  expect(two.head('atlas-1')).toMatchObject({
    status: 'owner',
    waitingOn:
      "no verifier: no worker's profile to keep and no threads.verify.profile, while the board shows 2 profiles",
    verify: { last: 'error', run: null },
  })
})

test('second pass 1: a run that ends before the verifier’s card exists keeps its limit until the card comes, then archives it', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const key = (verifierOf(s.head('atlas-1')) as { key: string }).key
  // Its tab is still opening when the owner keeps the done open.
  const { keepOpen } = await import('../../src/services/work-threads.ts')
  const db = openDb() as BoardDb
  try {
    const ctx = { db, cfg: { agents: true, gapSec: 60, share: true, verify: null }, actor: owner, now: NOW }
    keepOpen(ctx, getThread(db, s.head('atlas-1').id) as ThreadHead)
  } finally {
    db.close()
  }
  expect(limits()[0]).toMatchObject({ key, next: NOW, archive: true })
  // No card yet, the launch still starting: the entry stays.
  await v.due(limits()[0] as ScheduleEntry, s.items)
  expect(limits()[0]).toMatchObject({ key, next: NOW + 60_000 })
  // The launch is done but no card yet, still within the grace of its start: it stays.
  for (const [id, l] of s.launches) s.launches.set(id, { ...l, state: 'done' })
  s.at(NOW + 60_000)
  await v.due(limits()[0] as ScheduleEntry, s.items)
  expect(limits()[0]).toMatchObject({ key, next: NOW + 120_000 })
  // The card came: archived.
  s.at(NOW + 120_000)
  const verifierItem = { key, name: 'verify-atlas-1', session: key, agent: 'claude', pane: 'wP:p9' } as Item
  await v.due(limits()[0] as ScheduleEntry, [...s.items, verifierItem])
  assert.deepEqual(s.archived, [key])
  assert.deepEqual(limits(), [])
})

test('second pass 1: past the grace with no card and no launch on its way, the limit goes', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const v = s.verifier()
  await v.sweep(async () => s.items)
  const key = (verifierOf(s.head('atlas-1')) as { key: string }).key
  const report = join(s.dir, 'report.md')
  writeFileSync(report, 'ok')
  await s.run(verifierOf(s.head('atlas-1')), ['verdict', 'atlas-1', 'pass', '--file', report, 'checked'])
  for (const [id, l] of s.launches) s.launches.set(id, { ...l, state: 'done' })
  s.at(NOW + 3 * 60_000 + 1)
  await v.due(limits()[0] as ScheduleEntry, s.items)
  assert.deepEqual(limits(), [])
  assert.deepEqual(s.archived, [])
  assert.equal(key.length, 36)
})

test('last pass 4: with threads.verify on, the usage adds its own lines after main’s', async () => {
  const s = setUp()
  assert.equal((await s.run(master, ['--help'])).out, `${THREAD_USAGE}\n${VERIFY_USAGE}`)
})

test('last pass 3: on a shared thread an entry with only case and verification fields stays here', async () => {
  const s = setUp({ agents: true, cases: true, verify: { model: 'opus', lanes: ['vlane'] } })
  await verifyThread(s)
  const db = openDb() as BoardDb
  try {
    const id = s.head('atlas-1').id
    db.write('test', tx =>
      setScope(tx, id, { kind: 'peer', peer: 'peer-ben', topic: `peer-ben/${id}`, key: 'atlas-1', by: 'me', at: NOW }),
    )
  } finally {
    db.close()
  }
  const both = await s.json(master, [
    'post',
    'atlas-1',
    '--state',
    'rows 1-100 mapped, the rest next',
    '--accept',
    'rows match',
  ])
  assert.equal(both.ok, true, JSON.stringify(both))
  assert.equal(both.entry.private, true)
  const set = await s.json(owner, ['set', 'atlas-1', '--ref', 'T-17', '--verify', 'off'])
  assert.equal(set.ok, true, JSON.stringify(set))
  assert.equal(set.entry.private, true)
  // An entry with words still goes out.
  assert.notEqual((await s.json(master, ['post', 'atlas-1', '--accept', 'one more', 'a note'])).entry.private, true)
})

for (const how of ['confirm', 'doing'] as const)
  test(`last pass 5: ${how === 'confirm' ? 'Confirm' : 'the worker’s doing'} before the verifier’s card exists keeps its limit until the card comes`, async () => {
    const s = setUp()
    await verifyThread(s)
    await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
    const v = s.verifier()
    await v.sweep(async () => s.items)
    const key = (verifierOf(s.head('atlas-1')) as { key: string }).key
    if (how === 'confirm') {
      const { confirmClose } = await import('../../src/services/work-threads.ts')
      const db = openDb() as BoardDb
      try {
        const ctx = { db, cfg: { agents: true, gapSec: 60, share: true, verify: null }, actor: owner, now: NOW }
        confirmClose(ctx, getThread(db, s.head('atlas-1').id) as ThreadHead)
      } finally {
        db.close()
      }
      assert.equal(s.head('atlas-1').status, 'done')
    } else {
      assert.equal((await s.run(ben, ['post', 'atlas-1', '--status', 'doing', 'taking it back'])).code, 0)
      assert.equal(s.head('atlas-1').proposed, null)
    }
    // The next tick moves the limit to its archive phase; no card yet, the launch still starting: it stays.
    await v.sweep(async () => s.items)
    expect(limits()[0]).toMatchObject({ key, next: NOW, archive: true })
    await v.due(limits()[0] as ScheduleEntry, s.items)
    expect(limits()[0]).toMatchObject({ key, next: NOW + 60_000 })
    s.at(NOW + 60_000)
    const verifierItem = { key, name: 'verify-atlas-1', session: key, agent: 'claude', pane: 'wP:p9' } as Item
    await v.due(limits()[0] as ScheduleEntry, [...s.items, verifierItem])
    assert.deepEqual(s.archived, [key])
    assert.deepEqual(limits(), [])
  })

test('#693 verify switchedOff writes owner notes without waking or directly scheduling the assignee', async () => {
  const s = setUp()
  await verifyThread(s)
  await s.run(ben, ['watch', 'atlas-1', '--what', 'status'])
  deliver(ben)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  deliver(ben)

  const turnedOff = s.verifier().switchedOff()
  assert.equal(turnedOff, 1)
  const benEvents = events(ben)
  expect(benEvents.every(e => e.noWake === true)).toBe(true)
  expect(benEvents.some(e => e.ownerPosts !== undefined)).toBe(false)
})

// ------------------------------------------------------------------ who settles it (#1189)

type S = ReturnType<typeof setUp>
const keyOf = (p: Party): string => (p as { key: string }).key
/** The board's own look-up of a session by its key, as `--notify` has it. */
const onBoard = (...there: Party[]): Partial<ThreadCmdContext> => ({
  findNotify: async word => {
    const p = there.find(x => keyOf(x) === word)
    return p?.kind === 'session' ? { key: p.key, name: p.name, agent: 'claude' } : null
  },
})
const card = (p: Party, over: Partial<Item> = {}): Item =>
  ({
    key: keyOf(p),
    session: keyOf(p),
    name: (p as { name: string }).name,
    pane: 'wP:p1',
    status: 'idle',
    ...over,
  }) as Item
const notices = (p: Party): ScheduleEntry[] => listEntries().filter(e => e.key === keyOf(p) && e.by === NOTIFY_BY)
const withDb = <T>(fn: (db: BoardDb) => T): T => {
  const db = openDb() as BoardDb
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const ownerCtx = (db: BoardDb) => ({
  db,
  cfg: { agents: true, gapSec: 60, share: true, verify: null },
  actor: owner,
  now: NOW,
})

/** `worker` says done, a verifier starts and gives `outcome`. */
async function judged(s: S, key: string, outcome: string, line: string, over: Partial<ThreadCmdContext>, worker = ben) {
  await s.run(worker, ['done', key, 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  deliver(master)
  deliver(ben)
  return s.run(verifierOf(s.head(key)), ['verdict', key, outcome, line], over)
}
/** The verdict that asks somebody: the second fail in a row, or an unsure. */
async function asks(s: S, how: string, over: Partial<ThreadCmdContext>, worker = ben) {
  if (how === 'unsure') return judged(s, 'atlas-1', 'unsure', 'no access to the orders', over, worker)
  await judged(s, 'atlas-1', 'fail', 'rows 3-9 missing', over, worker)
  return judged(s, 'atlas-1', 'fail', 'row 4 still missing', over, worker)
}
const SAID: Record<string, string> = {
  'second fail': 'verification failed twice: row 4 still missing',
  unsure: 'the verifier could not check: no access to the orders',
}
const BOTH = Object.keys(SAID)

test.each(BOTH)('%s on a thread a session made: that session is asked, at once, not the owner', async how => {
  const s = setUp()
  await verifyThread(s)
  const r = await asks(s, how, onBoard(master, ben))
  expect(r).toEqual({ code: 0, out: `ok · atlas-1 · waiting · verdict ${how === 'unsure' ? how : 'fail'}`, err: '' })
  expect(s.head('atlas-1')).toMatchObject({
    status: 'waiting',
    waitingOn: `master: ${SAID[how]}`,
    verify: { fails: 0, last: how === 'unsure' ? how : 'fail', run: null },
  })
  const [line, ...more] = notices(master)
  expect(more).toEqual([])
  expect(line?.text).toBe(
    `atlas-1 waits on master: ${SAID[how]}. Yours to settle: accept the work with board thread done atlas-1 "<summary>", or send it back with board thread post atlas-1 --status doing "<what to fix>". Reasons: board thread show atlas-1`,
  )
  // It wakes a sleeping creator and goes now; its watch says nothing on top of it.
  expect(line?.noWake).toBeUndefined()
  expect(line?.next).toBe(NOW)
  expect(events(master)).toEqual([])
  // Asleep, it is still there to answer: nothing moves on.
  const v = s.verifier()
  for (const t of [0, 10 * 60_000]) {
    s.at(NOW + t)
    await v.sweep(async () => [...s.items, card(master, { status: 'sleeping', sleeping: true })])
  }
  expect(s.head('atlas-1').status).toBe('waiting')
})

test.each(['atlas', 'vlane'])('accepted: the done of the creator closes it unverified, in lane %s', async lane => {
  const s = setUp()
  await s.run(master, ['new', '--lane', lane, '--to', 'ben', '--verify', 'Map the price columns'])
  const key = `${lane}-1`
  await judged(s, key, 'unsure', 'no access to the orders', onBoard(master))
  deliver(ben)
  expect((await s.run(master, ['done', key, 'checked the orders myself'])).out).toBe(`ok · ${key} · done`)
  expect(s.head(key)).toMatchObject({ status: 'done', summary: 'checked the orders myself', proposed: null })
  expect(s.head(key).verify).not.toHaveProperty('asked')
  expect(events(ben)[0]?.text).toBe(`${key} done: checked the orders myself. More: board thread changes`)
  // Its notice had not gone out yet: there is nothing left to settle.
  expect(notices(master)).toEqual([])
})

test.each(BOTH)(
  '%s, then the worker is faster than the creator: nothing it says starts a verifier or takes the question away',
  async how => {
    const s = setUp()
    await verifyThread(s)
    await asks(s, how, onBoard(master))
    const line = events(ben)[0]?.text
    // It hears of a fail whom the thread waits on now, not only that it failed.
    if (how === 'unsure') expect(line).toBeUndefined()
    else
      expect(line).toBe(
        'atlas-1 verification failed, waits on master: row 4 still missing. Reasons: board thread show atlas-1. More: board thread changes',
      )
    const before = s.head('atlas-1')
    const started = s.started.length
    for (const args of [
      ['done', 'atlas-1', 'now all of them'],
      ['post', 'atlas-1', '--status', 'doing', 'on it again'],
      ['post', 'atlas-1', '--waiting', 'nobody'],
      ['ask', 'atlas-1', 'is it fine so?'],
    ])
      for (const who of [ben, cleo]) {
        const r = await s.run(who, args)
        expect(r.code).toBe(1)
        expect(r.err).toContain('atlas-1 waits on master, who accepts the work or sends it back')
      }
    await s.verifier().sweep(async () => [...s.items, card(master)])
    expect(s.head('atlas-1')).toEqual(before)
    expect(s.started).toHaveLength(started)
    // What it found out meanwhile it may still say.
    expect((await s.run(ben, ['post', 'atlas-1', 'row 4 is empty in the source'])).code).toBe(0)
    expect((await s.run(master, ['done', 'atlas-1', 'row 4 is empty, fine'])).out).toBe('ok · atlas-1 · done')
  },
)

test('a fail its worker has not read yet, the work accepted meanwhile: the line says done, not what to fix', async () => {
  const s = setUp()
  await s.run(master, ['new', '--verify', 'Map the price columns'])
  await asks(s, 'second fail', onBoard(master))
  expect(events(ben)[0]?.text).toStartWith('atlas-1 verification failed, waits on master: ')
  await s.run(master, ['done', 'atlas-1', 'row 4 is empty, fine'])
  expect(events(ben).map(e => e.text)).toEqual(['atlas-1 done: row 4 is empty, fine. More: board thread changes'])
})

test('sent back: the worker hears it, its next done is verified again and the count starts anew', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  await s.run(master, ['post', 'atlas-1', '--status', 'doing', 'fix row 4 on sheet 2'])
  expect(events(ben).map(e => e.text)).toEqual([`${FIX}. More: board thread changes`])
  expect(notices(master)).toEqual([])
  expect(s.head('atlas-1').verify).not.toHaveProperty('asked')
  // The creator's word was for that verdict only: from here its own done is held as any.
  const again = await judged(s, 'atlas-1', 'fail', 'row 5 missing', onBoard(master))
  expect(again.out).toBe('ok · atlas-1 · doing · verdict fail')
  expect(s.head('atlas-1').verify?.fails).toBe(1)
  expect((await s.run(master, ['done', 'atlas-1', 'fine'])).out).toContain('done held')
})

const FIX = 'atlas-1 sent back by master: fix row 4 on sheet 2'
test.each([
  ['no assignee', ['new', '--verify', 'Map the price columns'], [ben]],
  ['another assignee', ['new', '--to', 'cleo', '--verify', 'Map the price columns'], [ben, cleo]],
])('sent back on a thread with %s: whoever said the done hears it, with the words', async (_what, args, hear) => {
  const s = setUp()
  await s.run(master, args)
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  deliver(cleo)
  await s.run(master, ['post', 'atlas-1', '--status', 'doing', 'fix row 4 on sheet 2'])
  for (const p of hear) expect(events(p).map(e => e.text)).toEqual([`${FIX}. More: board thread changes`])
  // Said once: a later note of the creator is not the worker's to hear on a thread it does not hold.
  deliver(ben)
  await s.run(master, ['post', 'atlas-1', 'thanks'])
  expect(events(ben)).toEqual([])
})

const HANDED =
  'atlas-1 (handed to you) doing: verification failed twice: row 4 still missing. Reasons: board thread show atlas-1. More: board thread changes'
test.each([
  ['the creator', 'an assignee', master, ['new', '--to', 'ben', '--verify', 'Map the price columns']],
  ['the creator', 'no assignee', master, ['new', '--verify', 'Map the price columns']],
  ['the owner', 'an assignee', owner, ['new', '--to', 'ben', '--verify', 'Map the price columns']],
])(
  'handed to another session by %s, on a thread with %s: that one alone goes on with it',
  async (_who, _what, by, args) => {
    const s = setUp()
    await s.run(master, args)
    await asks(s, 'second fail', onBoard(master))
    deliver(ben)
    expect((await s.run(by, ['set', 'atlas-1', '--assignee', 'cleo'])).out).toBe('ok · atlas-1 · doing · cleo')
    expect(s.head('atlas-1')).toMatchObject({ status: 'doing', waitingOn: '', assignee: cleo })
    expect(s.head('atlas-1').verify).not.toHaveProperty('asked')
    expect(events(cleo).map(e => e.text)).toEqual([HANDED])
    expect(events(ben)).toEqual([])
    expect(notices(master)).toEqual([])
    // Its done is verified as any, and what the creator writes from here is for it alone.
    deliver(cleo)
    expect((await s.run(cleo, ['done', 'atlas-1', 'row 4 too'])).out).toContain('done held')
    await s.run(cleo, ['post', 'atlas-1', '--status', 'doing', 'not yet'])
    await s.run(master, ['post', 'atlas-1', '--status', 'waiting', '--waiting', 'the May export'])
    expect(events(cleo)[0]?.text).toStartWith('atlas-1 waiting: the May export')
    expect(events(ben)).toEqual([])
  },
)

test('handed over before the worker read of the fail: its line says another session has it', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'second fail', onBoard(master))
  expect(events(ben)[0]?.text).toStartWith('atlas-1 verification failed, waits on master: ')
  await s.run(master, ['set', 'atlas-1', '--assignee', 'cleo'])
  expect(events(ben).map(e => e.text)).toEqual([
    'atlas-1 (handed to someone else) verification failed: row 4 still missing. Reasons: board thread show atlas-1. More: board thread changes',
  ])
  expect(events(cleo).map(e => e.text)).toEqual([HANDED])
})

test('handed to the worker that said the done: it hears that, and no send-back', async () => {
  const s = setUp()
  await s.run(master, ['new', '--to', 'cleo', '--verify', 'Map the price columns'])
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  deliver(cleo)
  await s.run(master, ['set', 'atlas-1', '--assignee', 'ben'])
  expect(events(ben).map(e => e.text)).toEqual([HANDED])
  expect(events(cleo)).toEqual([])
})

test('while the creator decides, no other session hands the thread over; the same or no assignee settles nothing', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'unsure', onBoard(master))
  for (const [who, to] of [
    [ben, 'cleo'],
    [ben, 'none'],
    [cleo, 'cleo'],
  ] as const)
    expect((await s.json(who, ['set', 'atlas-1', '--assignee', to])).error).toBe('asked')
  // Its title is nobody's question.
  expect((await s.run(ben, ['set', 'atlas-1', '--title', 'Map the prices'])).code).toBe(0)
  for (const to of ['ben', 'none']) {
    await s.run(master, ['set', 'atlas-1', '--assignee', to])
    expect(s.head('atlas-1')).toMatchObject({ status: 'waiting', verify: { asked: ben } })
  }
  expect(notices(master)).toHaveLength(1)
})

test('handed over while the creator asks the owner: the question stays, the new one is not held up, the answer lets it go on', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'unsure', onBoard(master))
  await s.run(master, ['ask', 'atlas-1', 'May it go without the orders?'])
  await s.run(master, ['set', 'atlas-1', '--assignee', 'cleo'])
  expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: 'May it go without the orders?' })
  expect(events(cleo)[0]?.text).toBe(
    'atlas-1 (handed to you) needs the owner: the verifier could not check: no access to the orders. Reasons: board thread show atlas-1. More: board thread changes',
  )
  expect((await s.run(cleo, ['done', 'atlas-1', 'found the orders'])).out).toContain('proposed done')
  withDb(db => keepOpen(ownerCtx(db), getThread(db, s.head('atlas-1').id) as ThreadHead))
  withDb(db => answerAsk(ownerCtx(db), getThread(db, s.head('atlas-1').id) as ThreadHead, 'yes'))
  expect(s.head('atlas-1')).toMatchObject({ status: 'doing', waitingOn: '' })
})

test.each([
  ['the creator', master, 'master'],
  ['the owner', owner, 'the owner'],
])('verification turned off by %s: the work is back with its worker, whose done closes it', async (_who, by, name) => {
  const s = setUp()
  await s.run(master, ['new', '--verify', 'Map the price columns'])
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  // The one it gates still may not.
  expect((await s.json(ben, ['set', 'atlas-1', '--verify', 'off'])).error).toBe('owner_only')
  expect((await s.run(by, ['set', 'atlas-1', '--verify', 'off'])).out).toBe('ok · atlas-1 · doing')
  expect(s.head('atlas-1').verify).not.toHaveProperty('asked')
  expect(notices(master)).toEqual([])
  expect(events(ben).map(e => e.text)).toEqual([
    `atlas-1 sent back by ${name}: it is not verified any more. More: board thread changes`,
  ])
  expect((await s.run(ben, ['done', 'atlas-1', 'all but row 4'])).out).toBe('ok · atlas-1 · done')
})

test('verification turned off while the creator asks the owner: the question stays, nothing is refused', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'unsure', onBoard(master))
  await s.run(master, ['ask', 'atlas-1', 'May it go without the orders?'])
  await s.run(master, ['set', 'atlas-1', '--verify', 'off'])
  expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: 'May it go without the orders?' })
  expect((await s.run(ben, ['done', 'atlas-1', 'found them'])).out).toContain('proposed done')
})

const KEEP = 'Do NOT delete the old rows until the May export is in'
test.each([
  ['the creator', 'the assignee', master, 'master', ['new', '--to', 'ben', '--verify', 'Map the price columns']],
  ['the creator', 'a worker that is not', master, 'master', ['new', '--verify', 'Map the price columns']],
  ['the owner', 'the assignee', owner, 'the owner', ['new', '--to', 'ben', '--verify', 'Map the price columns']],
  ['the owner', 'a worker that is not', owner, 'the owner', ['new', '--verify', 'Map the price columns']],
])('the words of %s to %s go in whole, and where they cannot the line says so', async (_who, _what, by, name, args) => {
  const s = setUp()
  await s.run(master, args)
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  const words = `fix row 4, ${'row by row, '.repeat(60)}${KEEP}`
  await s.run(by, ['post', 'atlas-1', '--status', 'doing', words])
  expect(events(ben).map(e => e.text)).toEqual([`atlas-1 sent back by ${name}: ${words}. More: board thread changes`])
  deliver(ben)
  // Longer than a line may be: cut where the reader sees it, with the command that shows the rest.
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  const more = `fix row 5, ${'row by row, '.repeat(200)}${KEEP}`
  await s.run(by, ['post', 'atlas-1', '--status', 'doing', more])
  const [line = ''] = events(ben).map(e => e.text)
  expect(line.length).toBeLessThanOrEqual(MAX_TEXT)
  expect(line.length).toBeGreaterThan(MAX_TEXT - 200)
  expect(line).toStartWith(`atlas-1 sent back by ${name}: fix row 5, row by row, `)
  expect(line).toEndWith('… In full: board thread show atlas-1 --full. More: board thread changes')
  expect((await s.run(ben, ['show', 'atlas-1', '--full'])).out).toContain(KEEP)
})

test('a summary and a text of a send-back, and a note of the owner after it: the line has them all', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  await s.run(owner, ['post', 'atlas-1', '--status', 'doing', '--summary', 'one row left', 'fix row 4 on sheet 2'])
  await s.run(owner, ['post', 'atlas-1', 'the May export is in the folder'])
  expect(events(ben).map(e => e.text)).toEqual([
    'atlas-1 sent back by the owner: one row left · fix row 4 on sheet 2 · the May export is in the folder. More: board thread changes',
  ])
})

test('sent back by the owner from the page: the same line, in the name of the owner', async () => {
  const s = setUp()
  await s.run(master, ['new', '--verify', 'Map the price columns'])
  await asks(s, 'unsure', onBoard(master))
  await s.run(owner, ['post', 'atlas-1', '--status', 'doing', 'use the export of May'])
  expect(events(ben)[0]?.text).toStartWith('atlas-1 sent back by the owner: use the export of May')
  expect(notices(master)).toEqual([])
})

test('sent back by the owner to the assignee: the note in full, as any of the owner', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'unsure', onBoard(master))
  const note = `use the export of May, ${'row by row, '.repeat(40)}then say done`
  await s.run(owner, ['post', 'atlas-1', '--status', 'doing', note])
  expect(events(ben).map(e => e.text)).toEqual([`atlas-1 sent back by the owner: ${note}. More: board thread changes`])
})

test('a worker that moved to another device while the creator decides: it hears the send-back, also in a line made again', async () => {
  const s = setUp()
  await s.run(master, ['new', '--verify', 'Map the price columns'])
  await asks(s, 'second fail', onBoard(master))
  deliver(ben)
  const move = (from: string, to: string) => {
    withDb(db => db.write('test', tx => rekeySession(tx, from, to)))
    scheduleFollows(from, to)
  }
  const far: Party = { kind: 'session', key: `@laptop:${keyOf(ben)}`, name: 'ben' }
  move(keyOf(ben), keyOf(far))
  await s.run(master, ['post', 'atlas-1', '--status', 'doing', 'fix row 4 on sheet 2'])
  expect(events(far).map(e => e.text)).toEqual([`${FIX}. More: board thread changes`])
  move(keyOf(far), keyOf(ben))
  await s.run(far, ['watch', 'atlas-1', '--what', 'all'])
  await s.run(master, ['post', 'atlas-1', 'and row 5'])
  expect(events(ben)[0]?.text).toStartWith(FIX)
})

test('it asks the owner when it cannot decide, and the answer puts the thread back with it', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'unsure', onBoard(master))
  await s.run(master, ['ask', 'atlas-1', 'May it go without the orders?'])
  expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: 'May it go without the orders?' })
  const answered = withDb(db => answerAsk(ownerCtx(db), getThread(db, s.head('atlas-1').id) as ThreadHead, 'yes'))
  expect(answered.asker).toEqual(master as never)
  expect(s.head('atlas-1')).toMatchObject({ status: 'waiting', waitingOn: `master: ${SAID.unsure}` })
  expect((await s.run(master, ['done', 'atlas-1', 'without the orders'])).out).toBe('ok · atlas-1 · done')
})

const share = (s: S): void =>
  withDb(db => {
    const id = s.head('atlas-1').id
    db.write('test', tx =>
      setScope(tx, id, { kind: 'peer', peer: 'peer-ben', topic: `peer-ben/${id}`, key: 'atlas-1', by: 'me', at: NOW }),
    )
  })
const fromMaster = ['new', '--to', 'ben', '--verify', 'Map the price columns']
const toOwner: [
  string,
  { by?: Party; args?: string[]; worker?: Party; over: Partial<ThreadCmdContext>; shared?: true },
][] = [
  [
    'the owner made it',
    { by: owner, args: ['new', '--lane', 'atlas', ...fromMaster.slice(1)], over: onBoard(master, ben) },
  ],
  ['its creator is archived or gone', { over: onBoard(ben) }],
  [
    'its creator went on in a new conversation (/clear)',
    { over: { findNotify: async () => ({ key: keyOf(cleo), name: 'master', agent: 'claude' }) } },
  ],
  [
    'the board cannot say who it is',
    {
      over: {
        findNotify: async () => {
          throw new Error('fits more than one session')
        },
      },
    },
  ],
  ['its creator is the worker itself', { by: ben, over: onBoard(ben) }],
  ['its creator said the done of a thread it gave away', { worker: master, over: onBoard(master, ben) }],
  ['it is shared', { over: onBoard(master), shared: true }],
]
for (const how of BOTH)
  test.each(toOwner)(`${how}, %s: the owner is asked, as before`, async (_what, c) => {
    const s = setUp()
    s.items.push({ ...card(master), cwd: s.folder } as Item)
    await s.run(c.by ?? master, c.args ?? fromMaster)
    if (c.shared) share(s)
    const r = await asks(s, how, c.over, c.worker)
    expect(r.code).toBe(0)
    expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID[how] })
    expect(s.head('atlas-1').verify).not.toHaveProperty('asked')
    expect([...notices(master), ...notices(ben), ...notices(cleo)]).toEqual([])
  })

test('the schedule takes no notice for the creator: the owner is asked', async () => {
  const s = setUp()
  await verifyThread(s)
  for (let i = 0; i < MAX_PER_SESSION; i++)
    addEntry({ key: keyOf(master), text: `later ${i}`, at: NOW, next: NOW + 1e9 })
  const r = await asks(s, 'second fail', onBoard(master))
  expect(r.code).toBe(0)
  expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID['second fail'] })
})

describe('a creator that goes away after it was asked', () => {
  const MIN = 60_000
  const asked = async (creator: Party = master) => {
    const s = setUp()
    await s.run(creator, fromMaster)
    await asks(s, 'second fail', onBoard(creator))
    expect(s.head('atlas-1').status).toBe('waiting')
    return s
  }

  test('three minutes off the board: the thread goes to the owner, once', async () => {
    const s = await asked()
    const v = s.verifier()
    const tick = (min: number, ...there: Item[]) => {
      s.at(NOW + min * MIN)
      return v.sweep(async () => [...s.items, ...there])
    }
    await tick(0)
    await tick(2)
    // Back within the grace (a restart, a move): the count starts again.
    await tick(2.5, card(master))
    await tick(4)
    await tick(6)
    expect(s.head('atlas-1').status).toBe('waiting')
    await tick(7)
    expect(s.head('atlas-1')).toMatchObject({
      status: 'owner',
      waitingOn: SAID['second fail'],
      verify: { last: 'fail' },
    })
    // What the owner makes of it stays as the owner put it.
    await s.run(owner, ['post', 'atlas-1', '--status', 'waiting', '--waiting', 'the client'])
    await tick(8)
    await tick(20)
    expect(s.head('atlas-1')).toMatchObject({ status: 'waiting', waitingOn: 'the client' })
  })

  test('one on a device that is offline: the owner after the same time; online it stays its own', async () => {
    const far: Party = { kind: 'session', key: `@laptop:${keyOf(master)}`, name: 'master' }
    const s = await asked(far)
    let online = true
    s.host.node = () => ({ configured: true, online, status: null })
    const v = s.verifier()
    const tick = (min: number) => {
      s.at(NOW + min * MIN)
      return v.sweep(async () => [...s.items, card(far, { device: 'laptop' })])
    }
    await tick(0)
    await tick(10)
    expect(s.head('atlas-1').status).toBe('waiting')
    online = false
    await tick(11)
    await tick(14)
    expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID['second fail'] })
    // Back online it finds no notice of a thread that is the owner's by now.
    expect(notices(far)).toEqual([])
  })

  test('its notice was missed: the owner is asked, once, and only while the thread waits on it', async () => {
    const s = await asked()
    const [notice] = notices(master) as [ScheduleEntry]
    expect(notice.verdictOf).toBe(s.head('atlas-1').id)
    removeEntry(notice.id)
    const cfg = threadsConfig(VERIFY)
    expect(verdictMissed(notice, cfg, NOW)).toBe(true)
    expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID['second fail'] })
    expect(verdictMissed(notice, cfg, NOW)).toBe(false)
    // Any other line that is missed is none of this.
    expect(verdictMissed({}, cfg, NOW)).toBe(false)
  })

  test('its notice was missed after it asked the owner itself: that question stays', async () => {
    const s = await asked()
    const [notice] = notices(master) as [ScheduleEntry]
    await s.run(master, ['ask', 'atlas-1', 'May row 4 stay empty?'])
    expect(verdictMissed(notice, threadsConfig(VERIFY), NOW)).toBe(false)
    expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: 'May row 4 stay empty?' })
  })

  test('verified done switched off: the thread goes to the owner, as the held ones do', async () => {
    const s = await asked()
    expect(s.verifier().switchedOff()).toBe(1)
    expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID['second fail'] })
    withDb(db => expect(entriesOf(db, s.head('atlas-1').id).at(-1)?.text).toBe(SWITCHED_OFF))
    expect(notices(master)).toEqual([])
    expect(s.verifier().switchedOff()).toBe(0)
  })

  test('moved to another device: it settles the thread by its new key', async () => {
    const s = await asked()
    const far: Party = { kind: 'session', key: `@laptop:${keyOf(master)}`, name: 'master' }
    withDb(db => db.write('test', tx => rekeySession(tx, keyOf(master), keyOf(far))))
    const v = s.verifier()
    for (const min of [0, 10]) {
      s.at(NOW + min * MIN)
      await v.sweep(async () => [...s.items, card(far, { device: 'laptop' })])
    }
    expect(s.head('atlas-1').status).toBe('waiting')
    expect((await s.run(far, ['done', 'atlas-1', 'row 4 is empty in the source'])).out).toBe('ok · atlas-1 · done')
  })

  test('nothing waits on a creator: the board is not read for it', async () => {
    const s = setUp()
    await verifyThread(s)
    await s.run(master, ['post', 'atlas-1', '--status', 'waiting', '--waiting', 'the client'])
    let read = 0
    await s.verifier().sweep(async () => {
      read++
      return []
    })
    expect(read).toBe(0)
  })
})

test('a thread that waited on the owner before the update stays there; its creator says done as a proposal', async () => {
  const s = setUp()
  await verifyThread(s)
  await asks(s, 'second fail', {})
  expect(s.head('atlas-1').status).toBe('owner')
  const v = s.verifier()
  for (const t of [0, 10 * 60_000]) {
    s.at(NOW + t)
    await v.sweep(async () => [...s.items, card(master)])
  }
  expect(s.head('atlas-1')).toMatchObject({ status: 'owner', waitingOn: SAID['second fail'] })
  expect((await s.run(master, ['done', 'atlas-1', 'fine'])).out).toContain('proposed done, the owner confirms')
  withDb(db => expect(entriesOf(db, s.head('atlas-1').id).filter(e => e.set?.verdict)).toHaveLength(2))
})

test('#1642 a closed profile’s worker gets no verifier: the thread says so and waits on the owner', async () => {
  const s = setUp()
  mkdirSync(dirname(configFile()), { recursive: true })
  writeFileSync(configFile(), JSON.stringify({ profiles: [{ id: 'work', dir: join(s.dir, 'cw'), closed: true }] }))
  const worker = s.items[0] as Item
  worker.profile = 'work'
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  await s.verifier().sweep(async () => s.items)
  assert.deepEqual(s.started, [])
  expect(s.head('atlas-1').status).toBe('owner')
  expect(s.head('atlas-1').waitingOn).toContain('closed profile')
})

test('#1642 a closed worker archived before the verifier’s turn gets none either', async () => {
  const s = setUp()
  mkdirSync(dirname(configFile()), { recursive: true })
  writeFileSync(configFile(), JSON.stringify({ profiles: [{ id: 'work', dir: join(s.dir, 'cw'), closed: true }] }))
  await verifyThread(s)
  await s.run(ben, ['done', 'atlas-1', 'all rows mapped'])
  const worker = s.items[0] as Item
  updateArchived(
    worker.key,
    () =>
      ({
        key: worker.key,
        session: worker.key,
        state: 'archived',
        name: worker.name,
        cwd: worker.cwd ?? s.dir,
        agent: 'claude',
        profile: 'work',
        category: worker.category,
        archivedAt: NOW,
        by: 'agent',
        held: [],
      }) as never,
  )
  expect(getArchived(worker.key)?.profile).toBe('work')
  await s.verifier().sweep(async () => s.items.slice(1))
  assert.deepEqual(s.started, [])
  expect(s.head('atlas-1').waitingOn).toContain('closed profile')
})

test('#1775 a held result waits for verification even with notify, then reaches the creator once', async () => {
  assert.ok(master.kind === 'session')
  const s = setUp({ ...VERIFY, actionOnly: [master.key] })
  await verifyThread(s)
  deliver(master)
  const held = await s.run(ben, ['done', 'atlas-1', '--notify', 'master', 'result'])
  assert.equal(held.code, 0, held.err)
  assert.equal(listEntries().filter(e => e.key === master.key).length, 0)
  await s.verifier().sweep(async () => s.items)
  const vf = verifierOf(s.head('atlas-1'))
  const report = join(s.dir, 'report.md')
  writeFileSync(report, 'checked')
  const result = await s.run(vf, ['verdict', 'atlas-1', 'pass', '--file', report, 'passed'])
  assert.equal(result.code, 0, result.err)
  assert.equal(events(master).length, 1)
})

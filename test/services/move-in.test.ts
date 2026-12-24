// The target's half of a move to another device (#616 part 2, services/move-in.ts), with real git:
// a checkout here that the session left from (the master's case), its remote a bare repository of
// the test. The changes that come are written in it last and taken out again when the resume does
// not start, so the next try finds it clean; a file that becomes a folder is deleted first; check()
// changes nothing in a checkout; a file of the checkout's own that git does not show is never written over.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { claudeProjects } from '../../src/adapters/known-folders.ts'
import { transcriptPath } from '../../src/adapters/move-pack.ts'
import { stateDir } from '../../src/adapters/paths.ts'
import { addEntry, listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { worktreePath } from '../../src/core/launch/names.ts'
import type { MovePack } from '../../src/core/move-device.ts'
import { nodesConfig } from '../../src/core/nodes.ts'
import type { Item, LaunchView } from '../../src/core/types.ts'
import { createMoveIn, defaultMoveRepo, type MoveIn, type MoveInDeps, openStarts } from '../../src/services/move-in.ts'
import { isolatedHome } from '../support/env.ts'
import { until } from '../support/sandbox.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const ENV = {
  GIT_AUTHOR_NAME: 'Anna',
  GIT_AUTHOR_EMAIL: 'anna@example.com',
  GIT_COMMITTER_NAME: 'Anna',
  GIT_COMMITTER_EMAIL: 'anna@example.com',
}
let home = ''
let co = ''
let bare = ''
let started: { body: Record<string, unknown>; session: string }[] = []
let startOk = true
const envKept: Record<string, string | undefined> = {}

function setEnv(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in envKept)) envKept[k] = process.env[k]
    process.env[k] = v
  }
}

afterEach(() => {
  for (const [k, v] of Object.entries(envKept)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete envKept[k]
  }
})

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...ENV } })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}
const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

beforeEach(() => {
  home = isolatedHome()
  bare = join(home, 'remote.git')
  mkdirSync(bare)
  git(bare, 'init', '--bare', '--quiet', '-b', 'main')
  co = join(home, 'atlas')
  mkdirSync(co)
  git(co, 'init', '--quiet', '-b', 'feature-x')
  writeFileSync(join(co, 'README.md'), 'atlas\n')
  writeFileSync(join(co, 'foo'), 'a file\n')
  writeFileSync(join(co, '.gitignore'), '.env\n')
  git(co, 'add', '.')
  git(co, 'commit', '--quiet', '-m', 'first')
  git(co, 'remote', 'add', 'origin', bare)
  git(co, 'push', '--quiet', '-u', 'origin', 'feature-x')
  // The session left from here: its card says where.
  writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
  started = []
  startOk = true
})

const head = (): string => git(co, 'rev-parse', 'HEAD')

function moveIn(over: Partial<MoveInDeps> = {}): MoveIn {
  const dir = join(home, '.claude')
  mkdirSync(dir, { recursive: true })
  return createMoveIn({
    node: () => null,
    profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }) as never,
    start: async (body, session) => {
      started.push({ body: body as Record<string, unknown>, session })
      return startOk ? { ok: true, id: 'L1' } : { ok: false, field: 'launch', error: 'herdr did not answer' }
    },
    launch: () => undefined,
    workspaces: async () => [],
    lanes: () => new Set(['atlas']),
    log: () => {},
    repo: {
      ...defaultMoveRepo(),
      // The remote is a folder of the test: its address is what the pack says.
      checkout: async d => (existsSync(d) ? { root: co, address: 'github.com/anna/atlas' } : null),
    },
    ...over,
  })
}

async function put(m: MoveIn, text: string): Promise<string> {
  const h = sha(text)
  const r = await m.put(h, new Response(text).body)
  if (!r.ok) throw new Error(r.why)
  return h
}

async function pack(m: MoveIn, changes: Record<string, string>, deleted: string[] = []): Promise<MovePack> {
  const t = await put(m, `${JSON.stringify({ cwd: '/elsewhere', sessionId: S })}\n`)
  const files: MovePack['files'] = [{ kind: 'transcript', path: '', size: 10, sha256: t, mode: 0o644 }]
  for (const [path, text] of Object.entries(changes))
    files.push({ kind: 'change', path, size: text.length, sha256: await put(m, text), mode: 0o644 })
  return {
    v: 1,
    session: S,
    name: 'Atlas',
    category: 'atlas',
    profile: 'default',
    workspace: 'Atlas',
    cwd: '/elsewhere',
    folder: {
      url: 'git@github.com:anna/atlas.git',
      address: 'github.com/anna/atlas',
      branch: 'feature-x',
      subdir: '',
      head: head(),
      deleted,
    },
    files,
    entries: [],
    trusted: false,
    from: 'server-1',
  }
}

test('a resume that does not start takes the changes out again: the next try finds the checkout clean', async () => {
  const m = moveIn()
  const p = await pack(m, { 'notes/a.md': 'note\n' }, ['README.md'])
  startOk = false
  const r = await m.commit(p)
  expect(r).toMatchObject({ ok: false, error: 'launch' })
  expect(git(co, 'status', '--porcelain')).toBe('')
  startOk = true
  const again = await m.commit(p)
  expect(again.ok).toBe(true)
  expect(readFileSync(join(co, 'notes', 'a.md'), 'utf8')).toBe('note\n')
  expect(existsSync(join(co, 'README.md'))).toBe(false)
})

test('what came of a commit is told by the id of its move, one under way waited for; one that never came is not started any more (#1529)', async () => {
  let go = (): void => {}
  const held = new Promise<void>(done => (go = done))
  const m = moveIn({
    start: async (body, session) => {
      await held
      started.push({ body: body as Record<string, unknown>, session })
      return startOk ? { ok: true, id: 'L1' } : { ok: false, field: 'launch', error: 'herdr did not answer' }
    },
    look: async () => [],
    launch: () => ({ state: 'starting' }) as LaunchView,
  })
  const p = await pack(m, {})
  const committed = m.commit(p, 'move-1')
  const asked = m.outcome('move-1', S)
  expect(await Promise.race([asked, Bun.sleep(50).then(() => 'waits')])).toBe('waits')
  go()
  expect(await committed).toMatchObject({ ok: true, launch: 'L1' })
  expect(await asked).toMatchObject({ ok: true, started: true, launch: 'L1', cwd: co })
  expect(await m.check(p)).toMatchObject({ ok: true, ids: true })
  // An id names a file: one that is no plain name is refused.
  expect(await m.commit(p, '../move-1')).toMatchObject({ ok: false, error: 'pack' })
  expect((await m.outcome('../move-1', S)).ok).toBe(false)
  expect(started.length).toBe(1)

  const left = () => writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
  left()
  startOk = false
  expect(await m.commit(p, 'move-2')).toMatchObject({ ok: false, error: 'launch' })
  expect(await m.outcome('move-2', S)).toMatchObject({ ok: true, started: false })
  startOk = true
  started.length = 0
  expect(await m.outcome('move-3', S)).toMatchObject({ ok: true, started: false })
  expect(await m.commit(p, 'move-3')).toEqual({ ok: false, error: 'launch', why: 'this move was called off' })
  expect(started).toEqual([])
  // A master of the version before gives no id.
  expect((await m.commit(p)).ok).toBe(true)
})

test('what came of a commit is known by its id over a restart, whatever the session does since: closed here, or a card asleep from before (#1529)', async () => {
  const item = { key: S, session: S, name: 'Atlas', agent: 'claude', cwd: co } as Item
  const asleep = { ...item, sleeping: true } as Item
  const m = moveIn({ launch: () => ({ state: 'done' }) as LaunchView })
  const p = await pack(m, {})
  expect((await m.commit(p, 'move-1')).ok).toBe(true)
  const restarted = (items: Item[] | null) => moveIn({ look: async () => items })
  // It ran here and was closed since: woken at its source, the old conversation would go on beside this one.
  expect(await restarted([]).outcome('move-1', S)).toMatchObject({ ok: true, started: true, cwd: co, launch: '' })
  // The commit never came: a card that a move before left here asleep is no start.
  expect(await restarted([asleep]).outcome('move-2', S)).toMatchObject({ ok: true, started: false })

  // Stopped right at the start: only the session up here tells.
  writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
  const cut = moveIn({ start: () => new Promise(() => {}) })
  void cut.commit(await pack(cut, {}), 'move-3')
  await until(() => existsSync(join(stateDir(), 'moves-in', 'move-3.json')))
  for (const items of [null, [], [asleep], [{ ...item, launchOnly: true } as Item]])
    expect((await restarted(items).outcome('move-3', S)).ok).toBe(false)
  setEnv({ BOARD_TEST_PACE: '0.01' })
  const back = restarted([item])
  await until(async () => (await back.outcome('move-3', S)).ok)
  expect(await back.outcome('move-3', S)).toMatchObject({ ok: true, started: true, cwd: co, launch: '' })
})

test('how the start of a move ended is known by its id once its launch is forgotten, over a restart too; one not seen to its end is not said to run (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.01' })
  const launches = new Map<string, LaunchView>()
  const show = (id: string, state: string) => launches.set(id, { state } as LaunchView)
  let n = 0
  const m = moveIn({
    start: async () => {
      show(`L${++n}`, 'starting')
      return { ok: true, id: `L${n}` }
    },
    launch: id => launches.get(id),
    look: async () => [],
  })
  const recorded = (move: string): string => readFileSync(join(stateDir(), 'moves-in', `${move}.json`), 'utf8')
  for (const [move, launch, end, said] of [
    ['move-1', 'L1', 'done', { ok: true, started: true, cwd: co, launch: '' }],
    ['move-2', 'L2', 'failed', { ok: true, started: false, why: 'its resume failed there' }],
  ] as const) {
    writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
    expect(await m.commit(await pack(m, {}), move)).toMatchObject({ ok: true, launch })
    // On its way: a master before this waits for the launch it is given.
    expect(await m.outcome(move, S)).toMatchObject({ ok: true, started: true, launch })
    expect((await moveIn({ look: async () => [] }).outcome(move, S)).ok).toBe(false)
    show(launch, end)
    await until(() => !recorded(move).includes('"starting"'))
    launches.clear()
    for (const board of [m, moveIn({ look: async () => [] })]) expect(await board.outcome(move, S)).toMatchObject(said)
  }
})

test('a launch that failed says nothing while Claude is in its pane: it may wait at a dialog, or still load (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.01' })
  const up = { key: S, session: S, name: 'Atlas', agent: 'claude', pane: 'wP:p9', cwd: co } as Item
  const nameless = { ...up, key: 'pane-wP:p9', session: null } as Item
  let items: Item[] | null = []
  let launch: Partial<LaunchView> | undefined
  const m = moveIn({ look: async () => items, launch: () => launch as LaunchView | undefined })
  let n = 0
  const start = async (l: Partial<LaunchView>, seen: Item[] | null): Promise<string> => {
    writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
    launch = l
    items = seen
    expect((await m.commit(await pack(m, {}), `move-${++n}`)).ok).toBe(true)
    await Bun.sleep(200)
    return `move-${n}`
  }
  const failed = async (move: string): Promise<boolean> => {
    const r = await m.outcome(move, S)
    return r.ok && !r.started
  }
  for (const kind of ['dialog', 'timeout'] as const) {
    const at = { state: 'failed', kind, pane: 'wP:p9' } as const
    const move = await start(at, [nameless])
    expect(await m.outcome(move, S)).toMatchObject({ ok: true, started: true, launch: 'L1' })
    // Also once the launch is not shown any more.
    launch = undefined
    await Bun.sleep(200)
    expect((await m.outcome(move, S)).ok).toBe(false)
    items = [up]
    await until(async () => (await m.outcome(move, S)).ok)
    items = []
    expect(await m.outcome(move, S)).toMatchObject({ ok: true, started: true, launch: '', cwd: co })

    // The pane gone, empty, another session's by now, or none ever there: it did not come up.
    const other = { ...up, key: 'other', session: '7c9e6679-7425-40de-944b-e07fc1f90ae7' } as Item
    for (const seen of [[], [other]]) {
      const gone = await start(at, seen)
      await until(() => failed(gone))
    }
    const none = await start({ state: 'failed', kind }, [{ ...nameless, cwd: home }])
    await until(() => failed(none))
  }
  // The board cannot read its sessions: it does not say that it failed before it can.
  const move = await start({ state: 'failed', kind: 'other' }, null)
  expect(await m.outcome(move, S)).toMatchObject({ ok: true, started: true, launch: 'L1' })
  items = []
  await until(() => failed(move))
})

test('a start that its owner closed or waved off here ends too: up if its session is, else not, and not by a tab that is just closing (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.02' })
  const up = { key: S, session: S, name: 'Atlas', agent: 'claude', pane: 'wP:p9', cwd: co } as Item
  let looks: (Item[] | null)[] = []
  let shown = true
  const m = moveIn({
    look: async () => (looks.length > 1 ? looks.shift() : looks[0]) ?? null,
    launch: () => (shown ? { state: 'starting', pane: 'wP:p9' } : null),
  })
  let n = 0
  for (const [seen, started] of [
    [[[up], []], false],
    [[null, [up], null, []], false],
    [[[], [up]], true],
  ] as const) {
    writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
    shown = true
    const move = `move-${++n}`
    expect((await m.commit(await pack(m, {}), move)).ok).toBe(true)
    looks = [...seen] as (Item[] | null)[]
    shown = false
    await until(async () => (await m.outcome(move, S)).ok)
    expect(await m.outcome(move, S)).toMatchObject({ ok: true, started })
  }
})

test('a start that a board before did not see to its end is watched again: up is kept, and failed only said once its time is over (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.01' })
  const up = { key: S, session: S, name: 'Atlas', agent: 'claude', pane: 'wP:p9', cwd: co } as Item
  /** A commit whose board stops while the start is on its way in `pane`. */
  const cut = async (move: string, pane: string | null): Promise<void> => {
    writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
    let stopped = false
    const m = moveIn({
      launch: () => {
        if (stopped) throw new Error('stopped')
        return { state: 'starting', pane }
      },
    })
    expect((await m.commit(await pack(m, {}), move)).ok).toBe(true)
    stopped = true
    await Bun.sleep(50)
  }
  const started = async (
    items: Item[] | null,
  ): Promise<{ says: (move: string) => Promise<unknown>; items: Item[] | null }> => {
    const board = { items, says: async (_: string): Promise<unknown> => null }
    const m = moveIn({ look: async () => board.items })
    for (const s of openStarts()) await m.outcome(s.move, s.session)
    board.says = async move => {
      const r = await m.outcome(move, S)
      return r.ok ? r.started : 'not known'
    }
    return board
  }
  await cut('move-1', 'wP:p9')
  expect(openStarts()).toEqual([{ move: 'move-1', session: S }])
  const first = await started([up])
  await until(() => !openStarts().length)
  first.items = [] // closed here before its master asked
  expect([await first.says('move-1'), await (await started([])).says('move-1')]).toEqual([true, true])

  await cut('move-2', 'wP:p9')
  const at = { ...up, key: 'pane-wP:p9', session: null } as Item
  setEnv({ BOARD_DIALOG_WAIT_MS: '600' })
  const second = await started([])
  await Bun.sleep(300)
  expect(await second.says('move-2')).toBe('not known')
  await until(async () => (await second.says('move-2')) === false)
  expect(openStarts()).toEqual([])

  // Its pane is known to this board too: Claude still in it is no failed start.
  await cut('move-3', 'wP:p9')
  setEnv({ BOARD_DIALOG_WAIT_MS: '1' })
  const third = await started([at])
  await Bun.sleep(300)
  expect(await third.says('move-3')).toBe('not known')
  third.items = null
  await Bun.sleep(300)
  expect(await third.says('move-3')).toBe('not known')
  third.items = []
  await until(async () => (await third.says('move-3')) === false)

  // Up while no board looked, and put to sleep since; one asleep from before the move says nothing.
  await cut('move-4', 'wP:p9')
  const asleep = (activity: number): Item => ({ ...up, sleeping: true, activity }) as Item
  const fourth = await started([asleep(Date.now() + 60_000)])
  await until(async () => (await fourth.says('move-4')) === true)
  await cut('move-5', 'wP:p9')
  const fifth = await started([asleep(1)])
  await until(async () => (await fifth.says('move-5')) === false)
})

test('a start whose pane is not known says nothing while a Claude with no session yet is in its folder (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.01', BOARD_DIALOG_WAIT_MS: '1' })
  const up = { key: S, session: S, name: 'Atlas', agent: 'claude', pane: 'wP:p9', cwd: co } as Item
  const nameless = { ...up, key: 'pane-wP:p9', session: null, cwd: `${co}/` } as Item
  let items: Item[] = []
  const look = async () => items
  const says = async (m: MoveIn, move: string): Promise<unknown> => {
    const r = await m.outcome(move, S)
    return r.ok ? r.started : 'not known'
  }
  // [how the start is lost to the board that asks]
  let n = 0
  for (const lost of ['waved off', 'restarted'] as const)
    for (const [then, started] of [
      [[up], true],
      [[], false],
      [[{ ...up, key: 'other', session: '7c9e6679-7425-40de-944b-e07fc1f90ae7' } as Item], false],
      [[{ ...nameless, cwd: home } as Item], false],
    ] as const) {
      writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
      const move = `move-${++n}`
      items = [nameless]
      let shown = true
      // The launcher names its pane only when it ends: a restart in the middle of it leaves no launch either.
      const first = moveIn(
        lost === 'restarted'
          ? { start: () => new Promise<never>(() => {}) }
          : { look, launch: () => (shown ? { state: 'starting', pane: null } : null) },
      )
      const committed = first.commit(await pack(first, {}), move)
      if (lost === 'waved off') expect((await committed).ok).toBe(true)
      else await until(() => openStarts().some(s => s.move === move))
      shown = false
      const m = lost === 'restarted' ? moveIn({ look }) : first
      await says(m, move)
      await Bun.sleep(300)
      expect({ lost, move, says: await says(m, move) }).toEqual({ lost, move, says: 'not known' })
      items = [...then]
      await until(async () => (await says(m, move)) !== 'not known')
      expect({ lost, move, says: await says(m, move) }).toEqual({ lost, move, says: started })
    }
})

test('a session that came up and was closed here before a board looked did run here: it wrote into its conversation (#1582)', async () => {
  setEnv({ BOARD_TEST_PACE: '0.01', BOARD_DIALOG_WAIT_MS: '1' })
  const conversation = transcriptPath(join(home, '.claude'), co, S)
  for (const [move, line] of [
    ['move-1', ''],
    ['move-2', `${JSON.stringify({ type: 'user', sessionId: S })}\n`],
  ] as const) {
    writeCard(S, { moved: { to: 'server-1', cwd: co, at: 1 } })
    const first = moveIn({ start: () => new Promise<never>(() => {}) })
    void first.commit(await pack(first, {}), move)
    await until(() => openStarts().some(s => s.move === move))
    if (line) appendFileSync(conversation, line)
    const m = moveIn({ look: async () => [] })
    await until(async () => (await m.outcome(move, S)).ok)
    expect(await m.outcome(move, S)).toMatchObject({ ok: true, started: !!line, ...(line && { cwd: co, launch: '' }) })
  }
})

test('a reminder cancelled at the source is taken out again, and only from this session (#1582)', async () => {
  const m = moveIn()
  const entries = ['aaa111', 'bbb222'].map(id => ({ id, text: `look at ${id}`, next: 1000 }))
  const p = { ...(await pack(m, {})), entries }
  expect((await m.commit(p, 'move-1')).ok).toBe(true)
  expect(m.settle(p, 'move-1')).toEqual({ ok: true, entries: 2 })
  const other = addEntry({ key: 'other', text: 'mine', next: 1000 })
  const left = { ...p, entries: entries.slice(1) }
  for (let i = 0; i < 2; i++) expect(m.settle(left, 'move-1', ['aaa111', other.id, '../x'])).toMatchObject({ ok: true })
  expect(
    listEntries()
      .map(e => e.id)
      .sort(),
  ).toEqual(['bbb222', other.id].sort())
})

test('the reminders of a move are put in once, however often it is asked and over a restart: one that fired here since does not come back (#1541)', async () => {
  const logs: string[] = []
  const m = moveIn({ log: text => logs.push(text), launch: () => ({ state: 'done' }) as LaunchView })
  const entries = ['aaa111', 'bbb222'].map(id => ({ id, text: `look at ${id}`, next: 1000 }))
  const p = { ...(await pack(m, {})), entries }
  expect(await m.check(p)).toMatchObject({ ok: true, once: true, ends: true })
  expect((await m.commit(p, 'move-1')).ok).toBe(true)
  // One cannot be written here now: it is said, and only that one goes in the next time.
  const blocked = join(stateDir(), 'schedule', 'bbb222.json')
  mkdirSync(join(blocked, 'x'), { recursive: true })
  expect(m.settle(p, 'move-1')).toMatchObject({ ok: false })
  expect(listEntries().map(e => [e.id, e.key])).toEqual([['aaa111', S]])
  removeEntry('aaa111') // it fired
  rmSync(blocked, { recursive: true })
  expect(moveIn().settle(p, 'move-1')).toEqual({ ok: true, entries: 2 })
  expect(listEntries().map(e => e.id)).toEqual(['bbb222'])
  removeEntry('bbb222')
  expect(moveIn().settle(p, 'move-1')).toEqual({ ok: true, entries: 2 })
  expect(listEntries()).toEqual([])
  // What came of the commit is still told.
  expect(await moveIn().outcome('move-1', S)).toMatchObject({ ok: true, started: true, launch: '' })
  // A master of the version before gives no id: put in each time it asks, as before.
  expect(m.settle(p)).toEqual({ ok: true, entries: 2 })
  expect(listEntries().length).toBe(2)
  expect(m.settle(p, '../move-1')).toMatchObject({ ok: false, error: 'pack' })
})

test('a file that became a folder: the deletion goes first', async () => {
  const m = moveIn()
  const p = await pack(m, { 'foo/bar': 'inside\n' }, ['foo'])
  expect((await m.commit(p)).ok).toBe(true)
  expect(readFileSync(join(co, 'foo', 'bar'), 'utf8')).toBe('inside\n')
})

test('check() changes nothing in the checkout, even when the remote moved on; the commit fast-forwards', async () => {
  const m = moveIn()
  // Another clone pushes a commit: the checkout here is behind.
  const other = join(home, 'other')
  git(home, 'clone', '--quiet', '-b', 'feature-x', bare, other)
  writeFileSync(join(other, 'web.ts'), 'x\n')
  git(other, 'add', '.')
  git(other, 'commit', '--quiet', '-m', 'more')
  git(other, 'push', '--quiet')
  const before = head()
  const p = await pack(m, {})
  p.folder.head = git(other, 'rev-parse', 'HEAD')
  const c = await m.check(p)
  expect(c.ok).toBe(true)
  expect(head()).toBe(before)
  expect((await m.commit(p)).ok).toBe(true)
  expect(head()).toBe(p.folder.head)
})

test("a file of the checkout's own that git does not show is never written over", async () => {
  const m = moveIn()
  writeFileSync(join(co, '.env'), 'TOKEN=mine\n')
  const p = await pack(m, { '.env': 'TOKEN=theirs\n' })
  const r = await m.commit(p)
  expect(r).toMatchObject({ ok: false, error: 'repo' })
  expect(readFileSync(join(co, '.env'), 'utf8')).toBe('TOKEN=mine\n')
  expect(started).toEqual([])
})

const S2 = '11111111-2222-4333-8444-555566667777'
const REMOTE_URL = 'https://example.test/anna/atlas.git'
const REMOTE_ADDR = 'example.test/anna/atlas'

function setupExampleRemote(): { seed: string; bareRepo: string; mainHead: string; featureHead: string } {
  const seed = join(home, 'seed')
  mkdirSync(join(seed, 'src'), { recursive: true })
  git(seed, 'init', '--quiet', '-b', 'main')
  writeFileSync(join(seed, 'README.md'), 'atlas\n')
  writeFileSync(join(seed, 'src', 'index.ts'), 'export {}\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '--quiet', '-m', 'main-commit')
  const bareRepo = join(home, 'example-atlas.git')
  git(home, 'clone', '--quiet', '--bare', seed, bareRepo)
  git(seed, 'remote', 'add', 'origin', bareRepo)
  const mainHead = git(seed, 'rev-parse', 'HEAD')
  git(seed, 'checkout', '--quiet', '-b', 'feature-x')
  writeFileSync(join(seed, 'feature.txt'), 'feat\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '--quiet', '-m', 'feature-commit')
  git(seed, 'push', '--quiet', '-u', 'origin', 'feature-x')
  const featureHead = git(seed, 'rev-parse', 'HEAD')
  setEnv({
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${bareRepo.replace(/\\/g, '/')}.insteadOf`,
    GIT_CONFIG_VALUE_0: REMOTE_URL,
  })
  return { seed, bareRepo, mainHead, featureHead }
}

async function laptopPack(
  m: MoveIn,
  o: {
    session?: string
    url?: string
    address?: string
    branch?: string
    subdir?: string
    head: string
    changes?: Record<string, string>
    identity?: { name: string; email: string }
  },
): Promise<MovePack> {
  const session = o.session ?? S2
  const t = await put(m, `${JSON.stringify({ cwd: '/laptop/atlas', sessionId: session })}\n`)
  const files: MovePack['files'] = [{ kind: 'transcript', path: '', size: 10, sha256: t, mode: 0o644 }]
  for (const [path, text] of Object.entries(o.changes ?? {}))
    files.push({ kind: 'change', path, size: text.length, sha256: await put(m, text), mode: 0o644 })
  return {
    v: 1,
    session,
    name: 'Laptop Atlas',
    category: 'atlas',
    profile: 'default',
    workspace: 'Atlas',
    cwd: '/laptop/atlas',
    folder: {
      url: o.url ?? REMOTE_URL,
      address: o.address ?? REMOTE_ADDR,
      branch: o.branch ?? 'main',
      subdir: o.subdir ?? '',
      head: o.head,
      deleted: [],
      ...(o.identity && { identity: o.identity }),
    },
    files,
    entries: [],
    trusted: false,
    from: 'laptop',
  }
}

test('laptop-born session moves to master: check previews without cloning, commit clones under nodes.workRoot (or ~/work) and resumes', async () => {
  const { featureHead, mainHead } = setupExampleRemote()
  const workRoot = join(home, 'master-work')
  const m = moveIn({
    repo: defaultMoveRepo(),
    nodes: () => nodesConfig({ workRoot }),
    known: () => [],
  })
  const managed = join(workRoot, 'example.test', 'anna', 'atlas')
  const p = await laptopPack(m, { branch: 'feature-x', head: featureHead, changes: { 'notes/b.md': 'from-laptop\n' } })

  // check() reports where it would clone without touching disk.
  const checked = await m.check(p)
  expect(checked).toMatchObject({ ok: true, cwd: managed })
  expect(existsSync(managed)).toBe(false)

  // commit() clones under nodes.workRoot, makes the branch worktree, applies changes and resumes.
  const committed = await m.commit(p)
  const expectedWt = worktreePath(managed, 'feature-x')
  expect(committed.ok).toBe(true)
  if (!committed.ok) throw new Error(committed.why)
  expect(realpathSync(committed.cwd)).toBe(realpathSync(expectedWt))
  expect(readFileSync(join(expectedWt, 'notes', 'b.md'), 'utf8')).toBe('from-laptop\n')
  expect(started).toHaveLength(1)
  expect(started[0]?.session).toBe(S2)
  expect(realpathSync(String(started[0]?.body.cwd))).toBe(realpathSync(expectedWt))

  // Without nodes.workRoot, default is ~/work.
  const S3 = '22222222-3333-4444-8555-666677778888'
  const mDefault = moveIn({
    repo: defaultMoveRepo(),
    nodes: () => nodesConfig({}),
    known: () => [],
  })
  const pDefault = await laptopPack(mDefault, { session: S3, branch: 'main', head: mainHead })
  const resDefault = await mDefault.commit(pDefault)
  const defaultRoot = join(homedir(), 'work', 'example.test', 'anna', 'atlas')
  expect(resDefault.ok).toBe(true)
  if (!resDefault.ok) throw new Error(resDefault.why)
  expect(realpathSync(resDefault.cwd)).toBe(realpathSync(defaultRoot))
})

test('laptop-born session uses existing checkout on master (nodes.repos wins over known) and falls back when moved.cwd is gone', async () => {
  const { mainHead } = setupExampleRemote()
  const workRoot = join(home, 'master-work')
  const own1 = join(home, 'Projects', 'atlas')
  const own2 = join(home, 'Projects', 'atlas-alt')
  mkdirSync(join(home, 'Projects'), { recursive: true })
  git(home, 'clone', '--quiet', REMOTE_URL, own1)
  git(home, 'clone', '--quiet', REMOTE_URL, own2)
  const managed = join(workRoot, 'example.test', 'anna', 'atlas')

  // Found via known() (subfolder leads to main checkout): no clone under workRoot.
  const mKnown = moveIn({
    repo: defaultMoveRepo(),
    nodes: () => nodesConfig({ workRoot }),
    known: () => ['/no/such/path', join(own1, 'src')],
  })
  const p1 = await laptopPack(mKnown, { branch: 'main', subdir: 'src', head: mainHead })
  const r1 = await mKnown.commit(p1)
  expect(r1.ok).toBe(true)
  if (!r1.ok) throw new Error(r1.why)
  expect(realpathSync(r1.cwd)).toBe(realpathSync(join(own1, 'src')))
  expect(existsSync(managed)).toBe(false)

  // nodes.repos wins over known(), matching address case-insensitively.
  const S3 = '33333333-4444-4555-8666-777788889999'
  const mRepos = moveIn({
    repo: defaultMoveRepo(),
    nodes: () => nodesConfig({ workRoot, repos: { 'Example.test/anna/atlas': own2 } }),
    known: () => [own1],
  })
  const p2 = await laptopPack(mRepos, { session: S3, branch: 'main', head: mainHead })
  const r2 = await mRepos.commit(p2)
  expect(r2.ok).toBe(true)
  if (!r2.ok) throw new Error(r2.why)
  expect(realpathSync(r2.cwd)).toBe(realpathSync(own2))
  expect(existsSync(managed)).toBe(false)

  // Session whose card.moved.cwd was deleted falls back to known checkout instead of refusing.
  const S4 = '44444444-5555-4666-8777-888899990000'
  writeCard(S4, { moved: { to: 'server-1', cwd: join(home, 'deleted-old-checkout'), at: 1 } })
  const p3 = await laptopPack(mKnown, { session: S4, branch: 'main', head: mainHead })
  const r3 = await mKnown.commit(p3)
  expect(r3.ok).toBe(true)
  if (!r3.ok) throw new Error(r3.why)
  expect(realpathSync(r3.cwd)).toBe(realpathSync(own1))
})

test('session that left master still returns to card.moved.cwd, even with nodes.repos; bad moved checkout still refuses', async () => {
  const other = join(home, 'Projects', 'other-atlas')
  mkdirSync(join(home, 'Projects'), { recursive: true })
  git(home, 'clone', '--quiet', bare, other)
  const m = moveIn({
    nodes: () =>
      nodesConfig({
        workRoot: join(home, 'master-work'),
        repos: { 'github.com/anna/atlas': other },
      }),
    known: () => [other],
  })
  const p = await pack(m, {})
  // card.moved.cwd still exists on disk, but belongs to another repository -> refused (checked before commit clears card.moved).
  const mWrong = moveIn({
    repo: {
      ...defaultMoveRepo(),
      checkout: async d => (existsSync(d) ? { root: co, address: 'github.com/anna/other' } : null),
    },
    nodes: () => nodesConfig({ workRoot: join(home, 'master-work') }),
    known: () => [other],
  })
  const refused = await mWrong.check(p)
  expect(refused).toMatchObject({
    ok: false,
    error: 'repo',
    why: `${co} is no longer a checkout of github.com/anna/atlas`,
  })

  const r = await m.commit(p)
  expect(r.ok).toBe(true)
  if (!r.ok) throw new Error(r.why)
  expect(r.cwd).toBe(co)
})

test('laptop-born session is refused when address cannot be cloned', async () => {
  const missingBare = join(home, 'missing-remote.git')
  const missingUrl = 'https://example.test/anna/missing.git'
  setEnv({
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${missingBare.replace(/\\/g, '/')}.insteadOf`,
    GIT_CONFIG_VALUE_0: missingUrl,
  })
  const m = moveIn({
    repo: defaultMoveRepo(),
    nodes: () => nodesConfig({ workRoot: join(home, 'master-work') }),
    known: () => [],
  })
  const p = await laptopPack(m, {
    url: missingUrl,
    address: 'example.test/anna/missing',
    branch: 'main',
    head: 'a'.repeat(40),
  })
  const r = await m.commit(p)
  expect(r.ok).toBe(false)
  if (r.ok) throw new Error('expected refusal')
  expect(r.error).toBe('repo')
  expect(r.why).toMatch(/^cloning example\.test\/anna\/missing failed:/)
  expect(started).toEqual([])
})

test('node move-in uses known checkout (including spaces in folder names), makes worktree for other branch, and leaves own git identity untouched', async () => {
  const { mainHead, featureHead } = setupExampleRemote()
  const own = join(home, 'Work', 'BSD', 'Life Remembered')
  mkdirSync(join(home, 'Work', 'BSD'), { recursive: true })
  git(home, 'clone', '--quiet', REMOTE_URL, own)
  const nodeWork = join(home, 'node-work')
  const managed = join(nodeWork, 'example.test', 'anna', 'atlas')
  const m = moveIn({
    node: () => ({ id: 'laptop', port: 12430, workRoot: nodeWork, listen: 'loopback', tls: false, relay: null }),
    known: () => ['/no/such/path', join(own, 'src')],
    repo: defaultMoveRepo(),
    platform: 'linux',
  })
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}')

  const p1 = await laptopPack(m, {
    branch: 'main',
    subdir: 'src',
    head: mainHead,
    changes: { 'notes/from server.md': 'ok\n' },
    identity: { name: 'Server Author', email: 'server@example.test' },
  })
  const c1 = await m.check(p1)
  expect(c1.ok).toBe(true)
  if (!c1.ok) throw new Error(c1.why)
  expect(realpathSync(c1.cwd)).toBe(realpathSync(join(own, 'src')))
  expect(existsSync(managed)).toBe(false)

  const r1 = await m.commit(p1)
  expect(r1.ok).toBe(true)
  if (!r1.ok) throw new Error(r1.why)
  expect(realpathSync(r1.cwd)).toBe(realpathSync(join(own, 'src')))
  expect(readFileSync(join(own, 'notes', 'from server.md'), 'utf8')).toBe('ok\n')
  expect(existsSync(managed)).toBe(false)
  const emailCheck = Bun.spawnSync(['git', 'config', '--local', '--get', 'user.email'], { cwd: own })
  expect(emailCheck.exitCode).not.toBe(0)

  // A session on another branch gets a sibling worktree beside the known checkout.
  const S3 = '55555555-6666-4777-8888-999900001111'
  const p2 = await laptopPack(m, { session: S3, branch: 'feature-x', head: featureHead })
  const r2 = await m.commit(p2)
  const expectedWt = worktreePath(own, 'feature-x')
  expect(r2.ok).toBe(true)
  if (!r2.ok) throw new Error(r2.why)
  expect(realpathSync(r2.cwd)).toBe(realpathSync(expectedWt))
  expect(existsSync(managed)).toBe(false)
})

test('node move-in prefers node.repos over known (case-insensitive address) and falls back to node.workRoot ignoring master nodes config', async () => {
  const { mainHead } = setupExampleRemote()
  const own1 = join(home, 'Work', 'Client One')
  const own2 = join(home, 'Work', 'Client Two')
  mkdirSync(join(home, 'Work'), { recursive: true })
  git(home, 'clone', '--quiet', REMOTE_URL, own1)
  git(home, 'clone', '--quiet', REMOTE_URL, own2)
  const nodeWork = join(home, 'node-work')
  const managed = join(nodeWork, 'example.test', 'anna', 'atlas')

  const mRepos = moveIn({
    node: () => ({
      id: 'laptop',
      port: 12430,
      workRoot: nodeWork,
      listen: 'loopback',
      tls: false,
      relay: null,
      repos: { 'Example.test/ANNA/atlas': own2 },
    }),
    known: () => [own1],
    repo: defaultMoveRepo(),
    platform: 'linux',
  })
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}')
  const p1 = await laptopPack(mRepos, { branch: 'main', head: mainHead })
  const c1 = await mRepos.check(p1)
  expect(c1.ok).toBe(true)
  if (!c1.ok) throw new Error(c1.why)
  expect(realpathSync(c1.cwd)).toBe(realpathSync(own2))
  const r1 = await mRepos.commit(p1)
  expect(r1.ok).toBe(true)
  if (!r1.ok) throw new Error(r1.why)
  expect(realpathSync(r1.cwd)).toBe(realpathSync(own2))
  expect(existsSync(managed)).toBe(false)

  // Without node.repos or known match, node ignores master's nodes config and clones under node.workRoot.
  const S3 = '66666666-7777-4888-8999-000011112222'
  const mFallback = moveIn({
    node: () => ({ id: 'laptop', port: 12430, workRoot: nodeWork, listen: 'loopback', tls: false, relay: null }),
    nodes: () => nodesConfig({ workRoot: join(home, 'master-work'), repos: { [REMOTE_ADDR]: own1 } }),
    known: () => [],
    repo: defaultMoveRepo(),
    platform: 'linux',
  })
  const p2 = await laptopPack(mFallback, {
    session: S3,
    branch: 'main',
    head: mainHead,
    identity: { name: 'Server Author', email: 'server@example.test' },
  })
  const r2 = await mFallback.commit(p2)
  expect(r2.ok).toBe(true)
  if (!r2.ok) throw new Error(r2.why)
  expect(realpathSync(r2.cwd)).toBe(realpathSync(managed))
  expect(git(managed, 'config', '--local', '--get', 'user.email')).toBe('server@example.test')
})

test('node move-in resolves Windows-style paths with spaces from node.repos and known folders (including .claude.json)', async () => {
  const stateFile = join(home, '.claude-win.json')
  writeFileSync(
    stateFile,
    JSON.stringify({
      projects: {
        'C:/Work/BSD/Life Remembered': {},
        'ssh:ops@212.132.106.55:/srv/git/x': {},
      },
    }),
  )
  expect(claudeProjects(stateFile, 'win32')).toEqual(['C:/Work/BSD/Life Remembered'])

  const winDirs = new Set([
    'C:/Work/BSD/Life Remembered',
    'C:\\Work\\BSD\\Life Remembered',
    'C:\\Work\\BSD\\Life Remembered\\sub dir',
    'C:\\Work\\BSD\\Preferred Client',
  ])
  const winHead = 'b'.repeat(40)
  const stubRepo = {
    ...defaultMoveRepo(),
    origin: async (dir: string) =>
      dir === 'C:/Work/BSD/Life Remembered' || dir === 'C:\\Work\\BSD\\Preferred Client'
        ? {
            root: dir === 'C:/Work/BSD/Life Remembered' ? 'C:\\Work\\BSD\\Life Remembered' : dir,
            origin: '212.132.106.55/srv/git/centium-liferemembered',
          }
        : null,
    fetch: async () => ({ ok: true as const }),
    state: async (_dir: string, ref: string) => ({
      ok: true as const,
      state: { branch: 'main', head: winHead, clean: true, ref, target: winHead },
    }),
    worktreeWith: async () => null,
    isAncestor: async () => true,
  }

  let reposMap: Record<string, string> | undefined
  let knownList = claudeProjects(stateFile, 'win32')
  const m = moveIn({
    node: () => ({
      id: 'laptop',
      port: 12430,
      workRoot: '~',
      listen: 'loopback',
      tls: false,
      relay: null,
      ...(reposMap && { repos: reposMap }),
    }),
    known: () => knownList,
    repo: stubRepo,
    home: 'C:\\Users\\Roman',
    platform: 'win32',
    exists: f => f.endsWith('.credentials.json'),
    isDir: dir => winDirs.has(dir),
  })

  const pMain = await laptopPack(m, {
    url: 'ops@212.132.106.55:/srv/git/centium-liferemembered.git',
    address: '212.132.106.55/srv/git/centium-liferemembered',
    branch: 'main',
    subdir: 'sub dir',
    head: winHead,
  })
  expect(await m.check(pMain)).toMatchObject({ ok: true, cwd: 'C:\\Work\\BSD\\Life Remembered\\sub dir' })

  const pBranch = await laptopPack(m, {
    url: 'ops@212.132.106.55:/srv/git/centium-liferemembered.git',
    address: '212.132.106.55/srv/git/centium-liferemembered',
    branch: 'feature/x',
    head: winHead,
  })
  expect(await m.check(pBranch)).toMatchObject({ ok: true, cwd: 'C:\\Work\\BSD\\Life Remembered-feature-x' })

  reposMap = { '212.132.106.55/srv/git/centium-liferemembered': 'C:\\Work\\BSD\\Preferred Client' }
  const pRepo = await laptopPack(m, {
    url: 'ops@212.132.106.55:/srv/git/centium-liferemembered.git',
    address: '212.132.106.55/srv/git/centium-liferemembered',
    branch: 'main',
    head: winHead,
  })
  expect(await m.check(pRepo)).toMatchObject({ ok: true, cwd: 'C:\\Work\\BSD\\Preferred Client' })

  reposMap = undefined
  knownList = []
  expect(await m.check(pRepo)).toMatchObject({
    ok: true,
    cwd: 'C:\\Users\\Roman\\212.132.106.55\\srv\\git\\centium-liferemembered',
  })
})

test('#1145 move-in rechecks the target checkout before fetch, writes or resume', async () => {
  const worktreeRoot = join(home, 'worktrees')
  mkdirSync(worktreeRoot)
  const profile = join(home, '.claude')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, '.credentials.json'), '{}')
  const address = 'github.com/anna/atlas'
  const node = {
    id: 'target',
    port: 12430,
    listen: 'loopback' as const,
    tls: false,
    relay: null,
    folders: 'strict' as const,
    workRoot: join(home, 'shared'),
    worktreeRoot,
    repos: { [address]: co },
  }
  const real = defaultMoveRepo()
  let writes = 0
  let origin = 'github.com/another/atlas'
  const m = moveIn({
    node: () => node,
    exists: path => path.includes('.credentials.json') || existsSync(path),
    repo: {
      ...real,
      origin: async () => ({ root: co, origin }),
      fetch: async dir => {
        writes++
        return real.fetch(dir)
      },
      clone: async () => {
        throw new Error('strict move must not clone')
      },
      addWorktree: async () => {
        throw new Error('the existing branch already has a checkout')
      },
    },
  })
  const p = await pack(m, {})
  expect(await m.check(p)).toMatchObject({ ok: false, why: expect.stringContaining('Check its Git origin') })
  expect(await m.commit(p)).toMatchObject({ ok: false, error: 'repo' })
  expect(writes).toBe(0)
  expect(started).toEqual([])

  origin = address
  const allowed = await m.check(p)
  expect(allowed).toMatchObject({ ok: true, cwd: realpathSync(co) })
  expect(writes).toBe(1)
  // The check is not an authorization receipt: the next call checks the current origin again.
  origin = 'github.com/other/atlas'
  expect(await m.commit(p)).toMatchObject({ ok: false, error: 'repo' })
  expect(writes).toBe(1)
  expect(started).toEqual([])
})

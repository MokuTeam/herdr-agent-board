// The source's half of a move to another device (#616, services/move-out.ts): which folder it packs
// a session from. A session moved to this board before has the source device's folder in its
// transcript's first lines (#621); the folder it runs in here, whose project folder holds the
// transcript, is the one that travels.
import { beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getArchived, updateArchived } from '../../src/adapters/archive-store.ts'
import { readCard } from '../../src/adapters/cards.ts'
import { addEntry, listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { createMoveRecord, dropMoveRecord, type MoveRecord } from '../../src/adapters/switch-records.ts'
import {
  askWakeToForget,
  peekWakeForget,
  saveWakeSessions,
  wakeForgetFile,
  wakeSessionsFile,
} from '../../src/adapters/wake-files.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { t } from '../../src/core/lang.ts'
import { heldMove } from '../../src/core/move-device.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { Item } from '../../src/core/types.ts'
import { focus, send, wake } from '../../src/services/actions.ts'
import { askArchive, closeDue } from '../../src/services/archive.ts'
import { collect } from '../../src/services/board.ts'
import { type Deps, defaultDeps } from '../../src/services/deps.ts'
import { createMoveOut } from '../../src/services/move-out.ts'
import { awayRefusal, moveSays, ownerWakes } from '../../src/services/switch-held.ts'
import { isolatedHome } from '../support/env.ts'
import { enterSandbox, root, sandbox } from '../support/sandbox.ts'
import { boardOnPath } from '../support/sleeper-fixtures.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
let home = ''
beforeEach(() => {
  home = isolatedHome()
})

test.each([
  ['in it', []],
  ['in a subfolder of it (#1448)', ['web', 'src']],
])(
  "a session moved here before packs the folder it runs in here, not the one its transcript's first lines name: now %s",
  async (_, sub) => {
    const dir = join(home, '.claude')
    const here = join(home, 'work', 'example.com', 'anna', 'atlas-feature-x')
    const there = join(home, 'laptop', 'atlas')
    for (const d of [join(here, ...sub), there]) mkdirSync(d, { recursive: true })
    const project = join(dir, 'projects', projectFolderName(here))
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd: there, sessionId: S })}\n`)
    const asked: string[] = []
    const out = createMoveOut({
      deps: {
        profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }),
      } as unknown as Deps,
      items: () =>
        [
          {
            key: S,
            session: S,
            name: 'Atlas',
            agent: 'claude',
            cwd: join(here, ...sub),
            sleeping: true,
            profile: 'default',
            category: 'atlas',
          },
        ] as unknown as Item[],
      log: () => {},
      git: {
        checkout: async cwd => {
          asked.push(cwd)
          return {
            root: cwd,
            remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
            clean: true,
            headPushed: true,
          }
        },
        info: async cwd => ({ root: cwd, branch: 'feature-x' }),
        identity: async () => null,
        changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
      },
    })
    const r = await out.pack(S, 'server-1')
    if (!r.ok) throw new Error(r.why)
    expect(r.pack.cwd).toBe(here)
    expect(asked).toEqual([here])
    // A session that never moved: its transcript's folder is the one it runs in, as before.
    const fresh = join(home, 'fresh')
    mkdirSync(fresh, { recursive: true })
    const project2 = join(dir, 'projects', projectFolderName(fresh))
    mkdirSync(project2, { recursive: true })
    const S2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
    writeFileSync(join(project2, `${S2}.jsonl`), `${JSON.stringify({ type: 'user', cwd: fresh, sessionId: S2 })}\n`)
    const out2 = createMoveOut({
      deps: {
        profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }),
      } as unknown as Deps,
      items: () =>
        [
          {
            key: S2,
            session: S2,
            name: 'Ben',
            agent: 'claude',
            cwd: '',
            sleeping: true,
            profile: 'default',
            category: 'atlas',
          },
        ] as unknown as Item[],
      log: () => {},
      git: {
        checkout: async cwd => ({
          root: cwd,
          remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
          clean: true,
          headPushed: true,
        }),
        info: async cwd => ({ root: cwd, branch: 'main' }),
        identity: async () => null,
        changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
      },
    })
    const r2 = await out2.pack(S2, 'laptop')
    expect(r2.ok && r2.pack.cwd).toBe(fresh)
  },
)

test('a session in a folder reached through a symlink packs with its place in the checkout, whose root git gives as the real path (#1124)', async () => {
  const dir = join(home, '.claude')
  const real = join(home, 'disk', 'atlas')
  mkdirSync(join(real, 'web'), { recursive: true })
  const link = join(home, 'atlas')
  symlinkSync(real, link, 'junction') // a junction on win32, a plain link elsewhere
  const cwd = join(link, 'web')
  const project = join(dir, 'projects', projectFolderName(cwd))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd, sessionId: S })}\n`)
  const out = createMoveOut({
    deps: { profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }) } as unknown as Deps,
    items: () =>
      [
        {
          key: S,
          session: S,
          name: 'Atlas',
          agent: 'claude',
          cwd,
          sleeping: true,
          profile: 'default',
          category: 'atlas',
        },
      ] as unknown as Item[],
    log: () => {},
    git: {
      checkout: async () => ({
        root: realpathSync(real),
        remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
        clean: true,
        headPushed: true,
      }),
      info: async () => ({ root: realpathSync(real), branch: 'main' }),
      identity: async () => null,
      changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
    },
  })
  const r = await out.pack(S, 'laptop')
  if (!r.ok) throw new Error(r.why)
  expect(r.pack.folder.subdir).toBe('web')
})

test('a session a move to the other agent holds (#1169): not packed for another device, a dry run either, its folder not looked at; packed once that move ended', async () => {
  const dir = join(home, '.claude')
  const cwd = join(home, 'work', 'Проект x 50%')
  mkdirSync(cwd, { recursive: true })
  const project = join(dir, 'projects', projectFolderName(cwd))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd, sessionId: S })}\n`)
  const asked: string[] = []
  const out = createMoveOut({
    deps: { profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }) } as unknown as Deps,
    items: () =>
      [
        {
          key: S,
          session: S,
          name: 'Atlas',
          agent: 'claude',
          cwd,
          sleeping: true,
          profile: 'default',
          category: 'atlas',
        },
      ] as unknown as Item[],
    log: () => {},
    git: {
      checkout: async at => {
        asked.push(at)
        return {
          root: at,
          remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
          clean: true,
          headPushed: true,
        }
      },
      info: async at => ({ root: at, branch: 'main' }),
      identity: async () => null,
      changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
    },
  })
  const rec: MoveRecord = {
    v: 2,
    pid: process.pid,
    at: Date.now(),
    phase: 'written',
    key: S,
    name: 'Atlas',
    pane: '',
    cwd,
    label: null,
    log: `claude-${S}`,
    source: { agent: 'claude', session: S },
    target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
    slept: { hold: S },
  }
  createMoveRecord(rec)
  const moving = { ok: false, kind: 'busy', why: t('switch.moving', { name: 'Atlas' }) } as const
  expect(await out.pack(S, 'server-1')).toEqual(moving)
  expect(await out.pack(S, 'server-1', true)).toEqual(moving)
  dropMoveRecord(S)
  // Kept as it is: why, and the way out.
  createMoveRecord({ ...rec, pid: 0, ended: Date.now(), kept: { why: 'switch.err.commitStuck', at: 1, detail: 'x' } })
  const kept = await out.pack(S, 'server-1')
  expect(kept.ok ? '' : kept.why).toContain(`board switch ${S} --give-up`)
  expect(asked).toEqual([])
  dropMoveRecord(S)
  expect((await out.pack(S, 'server-1')).ok).toBe(true)
  expect(asked).toEqual([cwd])
})

/** The half of a board where S is awake and idle in its pane; `seen`: what was asked of wake. */
async function awakeSession() {
  const box = await sandbox()
  enterSandbox(box)
  const dir = join(box.env.HOME as string, '.claude')
  const cwd = join(box.dir, 'Проект x 50%')
  mkdirSync(cwd, { recursive: true })
  const project = join(dir, 'projects', projectFolderName(cwd))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd, sessionId: S })}\n`)
  const rule = '─'.repeat(40)
  box.state({
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: S } } } },
    'agent read': { text: `${rule}\n❯ \n${rule}\n  ? for shortcuts` },
    'pane get': { result: { pane: { pane_id: 'w1:p1', terminal_id: 'term-1' } } },
  })
  const seen: string[] = []
  /** What happens while it goes to sleep, how its wake goes, and when the board looks again. */
  const on = {
    sleep: (): void => {},
    wake: async (): Promise<boolean> => true,
    look: (): void => {},
    asleep: false,
    /** The board has not read its sessions yet. */
    stale: false,
    /** The board shows it. */
    listed: true,
  }
  const own = { id: 'default', dir, title: 'Default', hidden: false }
  const deps = {
    cfg: {},
    profiles: () => ({ list: [own], inherited: own }),
    homes: { forDir: () => ({ liveSessions: () => new Map() }) },
    wake: {
      sleep: async () => {
        seen.push(`sleep, on its way: ${out.holds(S)}`)
        on.sleep()
        on.asleep = true
        return { ok: true }
      },
      wake: async () => {
        seen.push('wake')
        const ok = await on.wake()
        if (ok) on.asleep = false
        return { ok }
      },
      forget: () => {},
    },
  } as unknown as Deps
  const parts: Parameters<typeof createMoveOut>[0] = {
    deps,
    items: () =>
      [
        {
          key: S,
          session: S,
          name: 'Atlas',
          agent: 'claude',
          cwd,
          pane: 'w1:p1',
          status: 'idle',
          profile: 'default',
          category: 'atlas',
          ...(on.asleep && { status: 'sleeping', sleeping: true }),
        },
      ].filter(() => on.listed) as unknown as Item[],
    log: () => {},
    git: {
      checkout: async at => ({
        root: at,
        remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
        clean: true,
        headPushed: true,
      }),
      info: async at => ({ root: at, branch: 'main' }),
      identity: async () => null,
      changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
    },
    refresh: async () => on.look(),
    stale: () => on.stale,
  }
  const out = createMoveOut(parts)
  /** The same board started again. */
  const restarted = () => createMoveOut(parts)
  return { out, seen, cwd, on, restarted, box }
}

test('a move to the other agent begun while the session goes to sleep (#1169): not packed, woken again; one move at a time, and the card on its way from before the sleep until it is called off', async () => {
  const { out, seen, cwd, on } = await awakeSession()
  on.sleep = () => {
    createMoveRecord({
      v: 1,
      pid: process.pid,
      at: Date.now(),
      phase: 'checked',
      key: S,
      name: 'Atlas',
      pane: 'w1:p1',
      cwd,
      label: null,
      log: `claude-${S}`,
      source: { agent: 'claude', session: S },
      target: { agent: 'agy', session: '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0' },
    })
  }
  expect(await out.pack(S, 'server-1')).toEqual({ ok: false, kind: 'busy', why: t('switch.moving', { name: 'Atlas' }) })
  expect(seen).toEqual(['sleep, on its way: true', 'wake'])
  expect([out.holds(S), out.file(S, 0)]).toEqual([false, null])

  dropMoveRecord(S)
  on.sleep = () => {}
  seen.length = 0
  const busy = { ok: false, kind: 'busy', why: 'a move of it is on its way already' } as const
  const first = out.pack(S, 'server-1')
  expect(await out.pack(S, 'server-2')).toEqual(busy)
  expect((await first).ok).toBe(true)
  expect([out.holds(S), out.holds('other')]).toEqual([true, false])
  expect(await out.pack(S, 'server-2')).toEqual(busy)
  expect(await out.abort(S)).toEqual({ ok: true, woken: true })
  expect(seen).toEqual(['sleep, on its way: true', 'wake'])
  // A list shown before a move puts no session on its way.
  expect((await out.pack(S, 'server-1', true)).ok).toBe(true)
  expect(out.holds(S)).toBe(false)
})

test('a move called off by its id (#1482): awake again and free to move, its pack made, still being made or asked for later; no other move', async () => {
  const { out, seen, on } = await awakeSession()
  const off = { ok: false, kind: 'busy', why: 'this move was called off' } as const
  const slept = ['sleep, on its way: true', 'wake']
  // Its pack is made: the answer was lost on the way.
  expect((await out.pack(S, 'server-1', false, 'move-1')).ok).toBe(true)
  // Another move, one that was refused because of this one: this one stays.
  expect(await out.callOff('move-2')).toEqual({ ok: true, woken: false })
  expect([out.holds(S), seen]).toEqual([true, slept.slice(0, 1)])
  expect(await out.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect([out.holds(S), seen]).toEqual([false, slept])
  // The request of the other one comes only now: refused before the session is put to sleep.
  expect(await out.pack(S, 'server-1', false, 'move-2')).toEqual(off)
  expect(seen).toEqual(slept)

  // Still being made: no pack to call off yet, so it goes once it would be there.
  seen.length = 0
  on.sleep = () => void out.callOff('move-3')
  expect(await out.pack(S, 'server-1', false, 'move-3')).toEqual(off)
  expect([out.holds(S), out.file(S, 0), seen]).toEqual([false, null, slept])
  on.sleep = () => {}
  expect((await out.pack(S, 'server-1', false, 'move-4')).ok).toBe(true)
  // A master of the version before gives no id, and calls off by the session.
  await out.abort(S)
  expect((await out.pack(S, 'server-1')).ok).toBe(true)
})

test('a session called off is on its way until it is awake and the board has seen it: a move asked meanwhile would take it for asleep (#1482)', async () => {
  const { out, on } = await awakeSession()
  const busy = { ok: false, kind: 'busy', why: 'a move of it is on its way already' } as const
  for (const end of [() => out.callOff('move-1'), () => out.abort(S)]) {
    expect((await out.pack(S, 'server-1', false, 'move-1')).ok).toBe(true)
    let up = (_: boolean): void => {}
    on.wake = () => new Promise(done => (up = done))
    const looks: boolean[] = []
    on.look = () => looks.push(out.holds(S))
    const ended = end()
    await Bun.sleep(20)
    // One look before it: a session that is up is not woken again.
    expect([await out.pack(S, 'server-2', false, 'move-2'), looks]).toEqual([busy, [true]])
    up(true)
    expect(await ended).toEqual({ ok: true, woken: true })
    expect([looks, out.holds(S)]).toEqual([[true, true], false])
  }
})

test('a wake that was due and failed is not called off yet: asked again by the id, it is tried again (#1482)', async () => {
  const { out, seen, on } = await awakeSession()
  on.wake = async () => false
  expect((await out.pack(S, 'server-1', false, 'move-1')).ok).toBe(true)
  expect(await out.callOff('move-1')).toEqual({ ok: false, woken: false })
  expect(out.holds(S)).toBe(true)
  on.wake = async () => true
  expect(await out.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect([out.holds(S), seen.filter(s => s === 'wake').length]).toEqual([false, 2])

  // Still being made when it is called off: no wake was tried yet, and it is not over until it is awake again.
  on.wake = async () => false
  const said: unknown[] = []
  on.sleep = () => void out.callOff('move-2').then(r => said.push(r))
  expect((await out.pack(S, 'server-1', false, 'move-2')).ok).toBe(false)
  expect([said, out.holds(S)]).toEqual([[{ ok: false, woken: false, lost: true }], true])
  on.sleep = () => {}
  on.wake = async () => true
  expect(await out.callOff('move-2')).toEqual({ ok: true, woken: true })

  // By the session, as a master of the version before asks: once, so nothing stays held for it.
  on.wake = async () => false
  expect((await out.pack(S, 'server-1')).ok).toBe(true)
  expect(await out.abort(S)).toEqual({ ok: true, woken: false })
  expect(out.holds(S)).toBe(false)
})

test('a session its owner had up since the pack and put to sleep again is left asleep by the call-off (#1482)', async () => {
  const { out, seen } = await awakeSession()
  const slept = (at: number): void =>
    saveWakeSessions({ 'w1:p1': { session: S, name: 'Atlas', seen_at: at, slept_at: at } })
  for (const [after, woken] of [
    [-60_000, true],
    [60_000, false],
  ] as const) {
    seen.length = 0
    expect((await out.pack(S, 'server-1', false, `move${after}`)).ok).toBe(true)
    slept(Date.now() + after)
    expect(await out.callOff(`move${after}`)).toEqual({ ok: true, woken })
    expect([out.holds(S), seen.includes('wake')]).toEqual([false, woken])
  }
})

test('a board that restarted since the pack still wakes the session it had put to sleep for the move (#1482)', async () => {
  const { out, seen, restarted } = await awakeSession()
  expect((await out.pack(S, 'server-1', false, 'move-1')).ok).toBe(true)
  const now = restarted()
  expect(await now.callOff('move-2')).toEqual({ ok: true, woken: false })
  expect(await now.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect(seen.filter(s => s === 'wake').length).toBe(1)
  // Once: the next one asked for it has nothing to wake.
  expect(await restarted().callOff('move-1')).toEqual({ ok: true, woken: false })
  // Nor after a move that ended well.
  expect((await out.abort(S)).ok).toBe(true)
  expect((await out.pack(S, 'server-1', false, 'move-3')).ok).toBe(true)
  expect((await out.finish(S, 'server-1')).ok).toBe(true)
  expect(await restarted().callOff('move-3')).toEqual({ ok: true, woken: false })
})

test('the mark of a move from before a restart wakes nothing while another move has the session, nor once that one is done (#1482)', async () => {
  const { out, seen, on, restarted } = await awakeSession()
  expect((await out.pack(S, 'server-1', false, 'move-1')).ok).toBe(true)
  on.asleep = true
  const now = restarted()
  expect(await now.pack(S, 'server-2', false, 'move-2')).toMatchObject({ ok: true, wasAwake: false })
  expect(await now.callOff('move-1')).toEqual({ ok: false, woken: false, lost: true })
  expect((await now.finish(S, 'server-2')).ok).toBe(true)
  expect(await now.callOff('move-1')).toEqual({ ok: true, woken: false })
  expect(seen).not.toContain('wake')
})

test('a session is held from its pack on, on disk: no reminder, message or wake of the board brings it up until its move ends, but its owner, once the card says why (#1529)', async () => {
  const { out, seen, restarted } = await awakeSession()
  expect((await out.pack(S, 'laptop', false, 'move-1', 'server-1')).ok).toBe(true)
  const asleep = { key: S, session: S, name: 'Atlas', agent: 'claude', sleeping: true } as Item
  const none = {} as Deps
  const held = { ok: false, busy: true, asleep: true, error: expect.stringContaining('may run there already') }
  for (const exactSid of [false, true]) expect(await wake(none, asleep, { exactSid })).toMatchObject(held)
  expect(await send(none, asleep, 'hi')).toMatchObject(held)
  expect(await focus(none, asleep)).toMatchObject(held)
  expect(heldMove(readCard(S))).toMatchObject({ to: 'server-1', unsure: false })
  // A big one may be on its way for hours; past that its master is gone.
  expect(heldMove(readCard(S), Date.now() + 4 * 3600_000)).toMatchObject({ unsure: false })
  expect(heldMove(readCard(S), Date.now() + 6 * 3600_000)).toMatchObject({ unsure: true })
  // On its way still: not even its owner's word, who has read nothing of it yet.
  ownerWakes(S)
  expect(awayRefusal(asleep)).not.toBeNull()

  const now = restarted()
  expect(now.holds(S)).toBe(true)
  await now.hold(S, 'move-0', 'server-1')
  expect(heldMove(readCard(S))).toMatchObject({ unsure: false })
  await now.hold(S, 'move-1', 'server-1')
  expect(heldMove(readCard(S))).toMatchObject({ to: 'server-1', unsure: true })
  expect(await now.pack(S, 'laptop', false, 'move-2', 'server-2')).toMatchObject({ ok: false, kind: 'busy' })
  expect(await now.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect([now.holds(S), readCard(S)?.leaving, seen.filter(s => s === 'wake').length]).toEqual([false, undefined, 1])

  // Its owner wakes it: the word of a master that comes later says nothing on its card any more.
  expect((await now.pack(S, 'laptop', false, 'move-3', 'server-1')).ok).toBe(true)
  await now.hold(S, 'move-3', 'server-1')
  ownerWakes(S)
  expect(awayRefusal(asleep)).toBeNull()
  await now.hold(S, 'move-3', 'server-1')
  expect(awayRefusal(asleep)).toBeNull()
})

test('a session a move holds is not archived, nor one that was put in the archive as its move began: its reminders are not cancelled (#1582)', async () => {
  const { out } = await awakeSession()
  const entry = addEntry({ key: S, text: 'check the map', next: Date.now() + 86_400_000, name: 'Atlas', by: 'agent' })
  const now = Date.now()
  const record = {
    ...{ key: S, session: S, name: 'Atlas', autoName: '', category: 'atlas', cwd: '', workspace: '', workspaceId: '' },
    ...{ pane: '', tab: '', note: '', title: '', sleeping: true, activity: 0, archivedAt: now, closeAt: now, held: [] },
  }
  updateArchived(S, () => ({ ...record, by: 'user', state: 'closing' }))
  const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
  if (!made.ok) throw new Error(made.why)
  const deps = { cfg: {} } as Deps
  expect(await closeDue(deps)).toEqual({ closed: 0, kept: 1 })
  expect(getArchived(S)).toBeNull()
  const asleep = { key: S, session: S, name: 'Atlas', agent: 'claude', sleeping: true } as Item
  for (const explicit of [false, true])
    expect(await askArchive(deps, asleep, { explicit })).toEqual({ ok: false, why: 'archive.why.leaving' })
  expect(listEntries()).toMatchObject([{ id: entry.id, key: S }])
  const done = await out.finish(S, 'server-1', made.pack)
  expect([done.ok, (done as { cancelled?: string[] }).cancelled ?? []]).toEqual([true, []])
})

test('one that slept before its move is held too, and let go asleep; one that cannot be packed at once (#1529)', async () => {
  const { out, seen, cwd, on, restarted } = await awakeSession()
  on.asleep = true
  expect(await out.pack(S, 'laptop', false, 'move-1', 'server-1')).toMatchObject({ ok: true, wasAwake: false })
  expect(out.holds(S)).toBe(true)
  expect(heldMove(readCard(S))).toMatchObject({ to: 'server-1' })
  expect(await restarted().callOff('move-1')).toEqual({ ok: true, woken: false })
  expect([seen, readCard(S)?.leaving]).toEqual([[], undefined])
  // A look first (--dry-run) marks nothing, nor does a move of a master before #1529 hold.
  expect((await restarted().pack(S, 'laptop', true, undefined, 'server-1')).ok).toBe(true)
  expect((await restarted().pack(S, 'laptop', false, 'move-2')).ok).toBe(true)
  expect(heldMove(readCard(S))).toBeNull()
  // A file of its conversation cannot be read: not packed, and nothing holds it.
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const side = join(process.env.HOME as string, '.claude', 'projects', projectFolderName(cwd), S)
  mkdirSync(side, { recursive: true })
  writeFileSync(join(side, 'secret.txt'), 'x', { mode: 0 })
  const made = await restarted()
    .pack(S, 'laptop', false, 'move-3', 'server-1')
    .catch(() => null)
  expect([made?.ok ?? false, heldMove(readCard(S))]).toEqual([false, null])
})

test('a session that was up here since its pack is not marked moved, nor woken once more; its reminders stay (#1529)', async () => {
  const { out, seen, on, restarted } = await awakeSession()
  const mine = addEntry({ key: S, text: 'check the map', next: Date.now() + 86_400_000, name: 'Atlas', by: 'agent' })
  const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
  if (!made.ok) throw new Error(made.why)
  // Resumed by hand, say.
  on.asleep = false
  const why = 'it was woken here meanwhile, so its card here stays'
  expect(await out.finish(S, 'server-1')).toEqual({ ok: false, why, up: true })
  expect([readCard(S)?.moved, heldMove(readCard(S)), out.holds(S)]).toEqual([undefined, null, false])
  // That answer lost, and the session asleep again by the time it is asked once more.
  on.asleep = true
  await Bun.sleep(5)
  const later = Date.now()
  saveWakeSessions({ 'w1:p1': { session: S, name: 'Atlas', seen_at: later, slept_at: later } })
  await Bun.sleep(5)
  for (const board of [out, restarted()])
    expect(await board.finish(S, 'server-1', made.pack)).toEqual({ ok: false, why, up: true })
  expect(readCard(S)?.moved).toBeUndefined()
  expect(listEntries().map(e => e.id)).toEqual([mine.id])
  saveWakeSessions({})
  on.asleep = false
  expect((await out.pack(S, 'laptop', false, 'move-2', 'server-1')).ok).toBe(true)
  on.asleep = false
  expect(await out.callOff('move-2')).toEqual({ ok: true, woken: false })
  expect(seen).not.toContain('wake')
})

test('woken by its owner while the target said nothing, and asleep again: what was done here is not hidden as moved, also by a board that restarted since (#1529)', async () => {
  const { out, on, restarted } = await awakeSession()
  const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
  if (!made.ok) throw new Error(made.why)
  await out.hold(S, 'move-1', 'server-1')
  ownerWakes(S)
  expect(heldMove(readCard(S))).toBeNull()
  await Bun.sleep(5)
  const later = Date.now()
  saveWakeSessions({ 'w1:p1': { session: S, name: 'Atlas', seen_at: later, slept_at: later } })
  await Bun.sleep(5)
  on.asleep = true
  const now = restarted()
  expect(await now.finish(S, 'server-1')).toMatchObject({ ok: false, gone: true })
  expect(await now.finish(S, 'server-1', made.pack)).toMatchObject({ ok: false, why: expect.stringContaining('woken') })
  expect(readCard(S)?.moved).toBeUndefined()
})

test('called off, nothing holds a session any more that the board does not show now (#1529)', async () => {
  const { out, seen, on, restarted } = await awakeSession()
  expect((await out.pack(S, 'laptop', false, 'move-1', 'server-1')).ok).toBe(true)
  on.listed = false
  const now = restarted()
  expect(await now.callOff('move-2')).toEqual({ ok: true, woken: false })
  expect(heldMove(readCard(S))).toMatchObject({ to: 'server-1' })
  expect(await now.callOff('move-1')).toEqual({ ok: true, woken: false })
  expect([readCard(S)?.leaving, seen.includes('wake')]).toEqual([undefined, false])
})

test('called off, a session its owner had up since the pack is not woken once more, and the call-off is over: resumed in another pane, or done and its pane closed (#1482)', async () => {
  const asleepIn = { session: S, name: 'Atlas' }
  const cases = {
    'resumed in another pane, the board behind': (at: number) => ({
      'w1:p1': { ...asleepIn, seen_at: at - 5000, slept_at: at - 1000 },
      'w1:p2': { ...asleepIn, seen_at: at + 1000 },
    }),
    'done, its pane closed': (at: number) => ({ 'w1:p1': { ...asleepIn, seen_at: at + 1000 } }),
  }
  for (const [name, entries] of Object.entries(cases))
    for (const again of [false, true]) {
      const { out, seen, on, restarted } = await awakeSession()
      expect((await out.pack(S, 'laptop', false, 'move-1', 'server-1')).ok).toBe(true)
      const at = heldMove(readCard(S))?.at ?? 0
      saveWakeSessions(entries(at))
      // Asked once more by the hour, it would hold the updates of both boards.
      on.wake = async () => false
      const r = await (again ? restarted() : out).callOff('move-1')
      expect([name, again, r, seen.includes('wake')]).toEqual([name, again, { ok: true, woken: false }, false])
      expect(readCard(S)?.leaving).toBeUndefined()
    }
  // One that ran in another pane before the move is woken as any.
  const { out, seen } = await awakeSession()
  expect((await out.pack(S, 'laptop', false, 'move-1', 'server-1')).ok).toBe(true)
  const at = heldMove(readCard(S))?.at ?? 0
  saveWakeSessions({
    'w1:p1': { ...asleepIn, seen_at: at - 5000, slept_at: at - 1000 },
    'w1:p3': { ...asleepIn, seen_at: at - 60_000 },
  })
  expect(await out.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect(seen).toContain('wake')
})

test('a session that could not be woken again once its move was off says so on its card until it is up: called off, or not packed after all (#1541)', async () => {
  for (const how of ['called off', 'not packed']) {
    const { out, on, box } = await awakeSession()
    on.wake = async () => false
    if (how === 'not packed')
      on.sleep = () => rmSync(join(box.env.HOME as string, '.claude', 'projects'), { recursive: true })
    const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
    expect(made.ok).toBe(how === 'called off')
    if (made.ok) expect(await out.callOff('move-1')).toEqual({ ok: false, woken: false })

    const base = defaultDeps({ ...DEFAULT_CONFIG, wakeUrl: null })
    const sleeper = { session: S, name: 'Atlas', pane: '', cwd: box.dir, slept_at: new Date().toISOString() }
    const shown = async (asleep: boolean) => {
      const pane = {
        pane_id: 'w1:p1',
        agent: 'claude',
        agent_session: { value: S },
        agent_status: 'working',
        cwd: box.dir,
      }
      box.state({
        'api snapshot': { result: { snapshot: { panes: asleep ? [] : [pane], tabs: [], workspaces: [] } } },
      })
      const wake = { ...base.wake, sleepers: async () => (asleep ? [sleeper] : []) }
      return (await collect({ ...base, wake })).find(i => i.key === S)
    }
    expect(await shown(true)).toMatchObject({ sleeping: true, column: 'ext', wait: t('node.move.unwoken') })
    // Held by nothing: its owner wakes it as any, and once it was up the card says it no more, asleep again too.
    expect(awayRefusal({ key: S, name: 'Atlas' })).toBeNull()
    expect((await shown(false))?.wait).toBe('')
    expect((await shown(true))?.wait).toBe('')
  }
  // A try that wakes it ends that too.
  const { out, on } = await awakeSession()
  on.wake = async () => false
  expect((await out.pack(S, 'laptop', false, 'move-1', 'server-1')).ok).toBe(true)
  await out.callOff('move-1')
  expect(moveSays(readCard(S) ?? {})).toMatchObject({ wait: t('node.move.unwoken') })
  on.wake = async () => true
  expect(await out.callOff('move-1')).toEqual({ ok: true, woken: true })
  expect(readCard(S)?.leaving).toBeUndefined()
})

test('a board that has not read its sessions yet gives no last word on a move: asked again, it does (#1529)', async () => {
  const { out, on, seen, restarted } = await awakeSession()
  const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
  if (!made.ok) throw new Error(made.why)
  const now = restarted()
  on.stale = true
  const unread = { ok: false, why: 'its board has not read its sessions yet', lost: true } as const
  expect(await now.finish(S, 'server-1')).toEqual(unread)
  expect(await now.finish(S, 'server-1', made.pack)).toEqual(unread)
  expect(await now.callOff('move-1')).toEqual({ ok: false, woken: false, lost: true })
  expect([seen.includes('wake'), !!awayRefusal({ key: S, name: 'Atlas' })]).toEqual([false, true])
  on.stale = false
  expect(await now.callOff('move-1')).toEqual({ ok: true, woken: true })
  // A master before #1529 asks once and names no target: its move is finished as before.
  expect((await now.pack(S, 'laptop', false, 'move-2')).ok).toBe(true)
  on.stale = true
  expect((await now.finish(S, 'server-1')).ok).toBe(true)
  expect(readCard(S)).toMatchObject({ moved: { to: 'server-1' } })
})

test("finish() on a board that restarted since goes by the master's copy of the pack, and asked twice it is done once (#1529)", async () => {
  const { out, cwd, on, restarted } = await awakeSession()
  const mine = addEntry({ key: S, text: 'check the map', next: Date.now() + 86_400_000, name: 'Atlas', by: 'agent' })
  const made = await out.pack(S, 'laptop', false, 'move-1')
  if (!made.ok) throw new Error(made.why)
  on.asleep = true
  const later = addEntry({ key: S, text: 'set since', next: Date.now() + 86_400_000, name: 'Atlas', by: 'agent' })
  const now = restarted()
  expect(await now.finish(S, 'server-1')).toEqual({ ok: false, why: 'no move of it is on its way here', gone: true })
  expect(await now.finish(S, 'server-1', { ...made.pack, v: 2 })).toMatchObject({ ok: false })
  const pack = { ...made.pack, folder: { ...made.pack.folder, deleted: ['old.md'] } }
  expect(await now.finish(S, 'server-1', pack)).toMatchObject({ ok: true })
  expect(readCard(S)).toMatchObject({ moved: { to: 'server-1', cwd, changes: { 'old.md': null } } })
  expect(listEntries().map(e => e.id)).toEqual([later.id])
  expect(mine.id).not.toBe(later.id)
  expect(await now.finish(S, 'server-1')).toEqual({ ok: true, notes: [] })
  expect((await now.finish(S, 'server-2')).ok).toBe(false)
})

test('finish() says which of the reminders that went were cancelled here since the pack, asked again and by a board that restarted too (#1582)', async () => {
  for (const restart of [false, true]) {
    const { out, on, restarted } = await awakeSession()
    const [gone, mine] = ['check the map', 'look at the log'].map(text =>
      addEntry({ key: S, text, next: Date.now() + 86_400_000, name: 'Atlas', by: 'agent' }),
    )
    const made = await out.pack(S, 'laptop', false, 'move-1', 'server-1')
    if (!made.ok) throw new Error(made.why)
    on.asleep = true
    removeEntry(gone?.id)
    const board = restart ? restarted() : out
    expect([made.pack.entries.length, mine?.id === gone?.id]).toEqual([2, false])
    // Its answer lost, it says the same again.
    for (let i = 0; i < 2; i++)
      expect(await board.finish(S, 'server-1', made.pack)).toMatchObject({ ok: true, cancelled: [gone?.id] })
    expect(listEntries()).toEqual([])
  }
})

test('finish() has wake forget the session it keeps here (#681), and leaves the file alone where wake keeps none; one that cannot be written down is said', async () => {
  const dir = join(home, '.claude')
  const cwd = join(home, 'work', 'Проект x 50%')
  const project = join(dir, 'projects', projectFolderName(cwd))
  for (const d of [cwd, project]) mkdirSync(d, { recursive: true })
  writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd, sessionId: S })}\n`)
  const item = { key: S, session: S, name: 'Atlas', agent: 'claude', cwd, sleeping: true, profile: 'default' }
  const move = async () => {
    const out = createMoveOut({
      deps: {
        profiles: () => ({ list: [{ id: 'default', dir, title: 'Default', hidden: false }] }),
        wake: { forget: () => {} },
      } as unknown as Deps,
      items: () => [item] as unknown as Item[],
      log: () => {},
      git: {
        checkout: async at => ({
          root: at,
          remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
          clean: true,
          headPushed: true,
        }),
        info: async at => ({ root: at, branch: 'main' }),
        identity: async () => null,
        changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
      },
    })
    const packed = await out.pack(S, 'laptop')
    if (!packed.ok) throw new Error(packed.why)
    return out.finish(S, 'server-2')
  }
  // Wake is not used here, or the separate plugin does the waking: no file of it appears.
  expect(await move()).toEqual({ ok: true, notes: [] })
  expect(existsSync(wakeForgetFile())).toBe(false)

  const slept = Date.now() - 60_000
  saveWakeSessions({ 'w1:p1': { session: S, name: 'Atlas', cwd, seen_at: slept, slept_at: slept } }, wakeSessionsFile())
  expect(await move()).toEqual({ ok: true, notes: [] })
  expect([...peekWakeForget().keys()]).toEqual([S])
  expect(peekWakeForget().get(S)).toBeGreaterThan(slept)

  // A folder in its place: the move is done all the same, and says what wake still keeps.
  rmSync(wakeForgetFile())
  mkdirSync(wakeForgetFile())
  expect(await move()).toEqual({
    ok: true,
    notes: [expect.stringMatching(/^wake still keeps it here, do not wake it \(.+\)$/)],
  })
})

test('a wake the board does itself, its move away done while it waits for its turn (#681): nothing starts, in a new tab or in the pane it kept', async () => {
  const box = await sandbox()
  enterSandbox(box, boardOnPath(box))
  const dir = join(box.env.HOME as string, '.claude')
  const cwd = join(box.dir, 'Проект x 50%')
  mkdirSync(cwd, { recursive: true })
  const at = Date.now() - 60_000
  const asleep = { session: S, name: 'Atlas', cwd, seen_at: at, slept_at: at, profileDir: dir }
  const freed = { pane: 'w1:p5', workspace: 'w1', workspaceLabel: 'Main', topic: '', at }
  box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [{ workspace_id: 'w1' }] } } } })
  const own = { id: 'default', dir, title: 'Default', hidden: false }
  const deps = {
    cfg: { wake: { enabled: false } },
    profiles: () => ({ list: [own], inherited: own }),
    homes: { forDir: () => ({ transcriptPath: () => join(dir, `${S}.jsonl`) }) },
    startGate: {
      take: async () => {
        askWakeToForget(S, Date.now())
        return { ok: true, release: () => {} }
      },
    },
    log: () => {},
  } as unknown as Deps
  const item = { key: S, session: S, name: 'Atlas', agent: 'claude', cwd, sleeping: true, fromFile: true }
  for (const pane of [null, 'w1:p5']) {
    rmSync(wakeForgetFile(), { force: true })
    saveWakeSessions(pane ? { [pane]: asleep } : { [S]: { ...asleep, freed } })
    expect(await wake(deps, { ...item, pane, profile: 'default' } as unknown as Item)).toEqual({
      ok: false,
      error: t('err.noPane'),
    })
  }
  expect(box.calls().filter(c => c[0] !== 'api')).toEqual([])
})

async function runFinishInSandbox(
  herdrState: Record<string, unknown>,
  opts: { itemPane?: string | null; processTableRows?: string; platform?: string } = {},
) {
  const { itemPane = 'w1:p5', processTableRows, platform = 'linux' } = opts
  const box = await sandbox()
  const dir = join(box.env.HOME as string, '.claude')
  const here = join(box.dir, 'atlas')
  mkdirSync(here, { recursive: true })
  const project = join(dir, 'projects', projectFolderName(here))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${S}.jsonl`), `${JSON.stringify({ type: 'user', cwd: here, sessionId: S })}\n`)
  box.state(herdrState)
  const src = join(root, 'src').replaceAll('\\', '/')
  const script = join(box.dir, 'finish-case.ts')
  const processTableLine = processTableRows !== undefined ? `processTable: async () => ${processTableRows},` : ''
  writeFileSync(
    script,
    `
import { createMoveOut } from '${src}/services/move-out.ts'

const out = createMoveOut({
  deps: {
    profiles: () => ({ list: [{ id: 'default', dir: ${JSON.stringify(dir)}, title: 'Default', hidden: false }] }),
    wake: { forget: () => {} },
  } as never,
  items: () => [{
    key: '${S}',
    session: '${S}',
    pane: ${JSON.stringify(itemPane)},
    name: 'Atlas',
    agent: 'claude',
    cwd: ${JSON.stringify(here)},
    sleeping: true,
    profile: 'default',
    category: 'atlas',
  }] as never,
  log: () => {},
  home: ${JSON.stringify(box.env.HOME)},
  platform: ${JSON.stringify(platform)},
  ${processTableLine}
  git: {
    checkout: async cwd => ({
      root: cwd,
      remote: { name: 'origin', url: 'git@github.com:anna/atlas.git', address: 'github.com/anna/atlas' },
      clean: true,
      headPushed: true,
    }),
    info: async cwd => ({ root: cwd, branch: 'main' }),
    identity: async () => null,
    changes: async () => ({ head: 'c'.repeat(40), changes: { files: [], deleted: [], odd: [] } }),
  },
})
const packed = await out.pack('${S}', 'laptop')
if (!packed.ok) throw new Error(packed.why)
const finished = await out.finish('${S}', 'server-2')
console.log(JSON.stringify(finished))
process.exit(0)
`,
  )
  const proc = Bun.spawn([process.execPath, script], { cwd: root, env: box.env, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  expect([await proc.exited, err]).toEqual([0, ''])
  const result = JSON.parse(out.trim().split('\n').at(-1) ?? 'null') as { ok: boolean; notes: string[] }
  const card = JSON.parse(readFileSync(join(box.cards, `${S}.json`), 'utf8')) as { moved?: { to?: string } }
  return { result, calls: box.calls(), card }
}

test('finish() checks pane get and pane process-info with --pane, preserving main on linux and closing tab on win32 (#642, #888)', async () => {
  const samePane = { pane_id: 'w1:p5', terminal_id: 'term-5', label: '💤 Atlas', tab_id: 'w1:t5', workspace_id: 'w1' }
  const sidebarPane = { pane_id: 'w1:s5', tab_id: 'w1:t5', workspace_id: 'w1', label: 'Sidebar' }
  const userPane = { pane_id: 'w1:p6', tab_id: 'w1:t5', workspace_id: 'w1', label: 'user shell' }
  const procOk = { result: { process_info: { shell_pid: 101, foreground_processes: [{ pid: 101 }] } } }
  const pwshIdle = JSON.stringify([{ pid: 101, ppid: 1, bytes: 1024, name: 'pwsh' }])

  // Linux keeps exact main behavior: closes pane directly without pane list or processTable.
  const linuxIdle = await runFinishInSandbox(
    {
      'pane get': { result: { pane: samePane } },
      'pane process-info --pane w1:p5': procOk,
      'pane close': { result: null },
    },
    { platform: 'linux' },
  )
  expect(linuxIdle.result).toEqual({ ok: true, notes: ['its pane closed'] })
  expect(linuxIdle.card.moved?.to).toBe('server-2')
  expect(linuxIdle.calls).toEqual([
    ['pane', 'get', 'w1:p5'],
    ['pane', 'get', 'w1:p5'],
    ['pane', 'process-info', '--pane', 'w1:p5'],
    ['pane', 'close', 'w1:p5'],
  ])

  // win32 alone beside an expired Sidebar pane -> closes the whole tab so no empty sidebar shell stays.
  const alone = await runFinishInSandbox(
    {
      'pane get': { result: { pane: samePane } },
      'pane process-info --pane w1:p5': procOk,
      'pane list --workspace w1': { result: { panes: [samePane, sidebarPane] } },
      'tab close': { result: null },
    },
    { platform: 'win32', processTableRows: pwshIdle },
  )
  expect(alone.result).toEqual({ ok: true, notes: ['its pane closed'] })
  expect(alone.card.moved?.to).toBe('server-2')
  expect(alone.calls).toEqual([
    ['pane', 'get', 'w1:p5'],
    ['pane', 'get', 'w1:p5'],
    ['pane', 'process-info', '--pane', 'w1:p5'],
    ['pane', 'list', '--workspace', 'w1'],
    ['tab', 'close', 'w1:t5'],
  ])

  // win32 shared tab with a user shell -> closes only the sleeper's pane.
  const shared = await runFinishInSandbox(
    {
      'pane get': { result: { pane: samePane } },
      'pane process-info --pane w1:p5': procOk,
      'pane list --workspace w1': { result: { panes: [samePane, sidebarPane, userPane] } },
      'pane close': { result: null },
    },
    { platform: 'win32', processTableRows: pwshIdle },
  )
  expect(shared.result).toEqual({ ok: true, notes: ['its pane closed'] })
  expect(shared.calls).toContainEqual(['pane', 'close', 'w1:p5'])
  expect(shared.calls.some(c => c[0] === 'tab' && c[1] === 'close')).toBe(false)

  // win32 pane list failing falls back to pane close.
  const fallback = await runFinishInSandbox(
    {
      'pane get': { result: { pane: samePane } },
      'pane process-info --pane w1:p5': procOk,
      'pane list --workspace w1': { error: 'pane list failed', code: 'exec_failed' },
      'pane close': { result: null },
    },
    { platform: 'win32', processTableRows: pwshIdle },
  )
  expect(fallback.result).toEqual({ ok: true, notes: ['its pane closed'] })
  expect(fallback.calls).toContainEqual(['pane', 'close', 'w1:p5'])

  // win32 process table gate: child process under shell pid prevents close.
  const winBusy = await runFinishInSandbox(
    {
      'pane get': { result: { pane: samePane } },
      'pane process-info --pane w1:p5': procOk,
      'pane list --workspace w1': { result: { panes: [samePane, sidebarPane] } },
      'tab close': { result: null },
    },
    {
      platform: 'win32',
      processTableRows: JSON.stringify([
        { pid: 101, ppid: 1, bytes: 1024, name: 'pwsh' },
        { pid: 202, ppid: 101, bytes: 1024, name: 'node' },
      ]),
    },
  )
  expect(winBusy.result).toEqual({ ok: true, notes: [] })
  expect(winBusy.calls.some(c => c[1] === 'close')).toBe(false)

  const busy = await runFinishInSandbox({
    'pane get': { result: { pane: samePane } },
    'pane process-info --pane w1:p5': {
      result: { process_info: { shell_pid: 101, foreground_processes: [{ pid: 101 }, { pid: 202 }] } },
    },
  })
  expect(busy.result).toEqual({ ok: true, notes: [] })
  expect(busy.calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)

  const reusedTerminal = await runFinishInSandbox({
    'pane get': {
      seq: [{ result: { pane: samePane } }, { result: { pane: { ...samePane, terminal_id: 'term-9' } } }],
    },
    'pane close': { result: null },
  })
  expect(reusedTerminal.result).toEqual({ ok: true, notes: ['its pane was left (its pane changed)'] })
  expect(reusedTerminal.calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)

  const relabeled = await runFinishInSandbox({
    'pane get': {
      seq: [{ result: { pane: samePane } }, { result: { pane: { ...samePane, label: 'New work' } } }],
    },
    'pane close': { result: null },
  })
  expect(relabeled.result).toEqual({ ok: true, notes: ['its pane was left (its pane changed)'] })
  expect(relabeled.calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)

  const gone = await runFinishInSandbox({
    'pane get': { seq: [{ result: { pane: samePane } }, { error: 'pane not found', code: 'pane_not_found' }] },
  })
  expect(gone.result).toEqual({ ok: true, notes: [] })

  const otherNotFound = await runFinishInSandbox({
    'pane get': { seq: [{ result: { pane: samePane } }, { error: 'command not found', code: 'exec_failed' }] },
  })
  expect(otherNotFound.result).toEqual({
    ok: true,
    notes: ['its pane was left (herdr pane get: exec_failed: command not found)'],
  })

  const runningAgent = await runFinishInSandbox({
    'pane get': {
      result: { pane: { ...samePane, agent: 'claude' } },
    },
  })
  expect(runningAgent.result).toEqual({ ok: true, notes: ['its pane was left (an agent runs in it)'] })
  expect(runningAgent.calls.some(c => c[0] === 'pane' && c[1] === 'close')).toBe(false)
}, 30_000)

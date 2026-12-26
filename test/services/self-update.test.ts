// The board's update of itself from git (#617, services/self-update.ts), against a fake git and fake
// processes: when it fetches, merges, installs, runs the installer and restarts, and when it skips;
// the order of the steps (the dependencies before the merge, the pending record before the merge,
// the copies of settings.json before the installer); what a failure leaves behind; a node that asks
// git for nothing; and the new board finishing what the old one merged.
import { expect, test } from 'bun:test'
import { autoUpdateConfig, type SkipReason, standing, type UpdateState } from '../../src/core/self-update.ts'
import { createSelfUpdate, type GitResult, type SelfUpdateDeps } from '../../src/services/self-update.ts'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const MIN = 60_000
const HOUR = 60 * MIN

interface Repo {
  checkout: boolean
  branch: string | null
  upstream: string | null
  dirty: string
  head: string
  up: string
  ahead: number
  behind: number
  changed: string[]
  locks: string
  log: string
  fetchFails?: string
  mergeFails?: string
  diffFails?: string
  /** symbolic-ref fails with this (git itself failing, not a detached HEAD). */
  gitBroken?: string
  /** HEAD is past the merged commit (merge-base --is-ancestor). */
  descends?: boolean
}

function world(repo: Partial<Repo> = {}, over: Partial<SelfUpdateDeps> = {}) {
  const r: Repo = {
    checkout: true,
    branch: 'main',
    upstream: 'origin/main',
    dirty: '',
    head: A,
    up: B,
    ahead: 0,
    behind: 2,
    changed: ['src/core/board.ts'],
    locks: '',
    log: 'Cards keep their lane (#12)\x1f\x1e',
    ...repo,
  }
  const events: string[] = []
  const git: string[][] = []
  let clock = 1_000_000
  let state: UpdateState = {}
  const ok = (out = ''): GitResult => ({ ok: true, out, err: '' })
  const no = (err = 'fatal'): GitResult => ({ ok: false, out: '', err })
  const deps: SelfUpdateDeps = {
    async git(args) {
      git.push(args)
      const [cmd, ...rest] = args
      const joined = args.join(' ')
      if (cmd === 'symbolic-ref') return r.branch ? ok(`${r.branch}\n`) : no(r.gitBroken ?? '')
      if (joined.includes('--symbolic-full-name')) return r.upstream ? ok(`${r.upstream}\n`) : no()
      if (cmd === 'status') return ok(r.dirty)
      if (cmd === 'rev-parse') return ok(`${rest.at(-1)?.startsWith('@{u}') ? r.up : r.head}\n`)
      if (cmd === 'config') return ok('origin\n')
      if (cmd === 'fetch') {
        events.push('fetch')
        return r.fetchFails ? no(r.fetchFails) : ok()
      }
      if (cmd === 'rev-list') return ok(`${r.ahead}\t${r.behind}\n`)
      if (cmd === 'diff' && rest[0] === '--name-only') return r.diffFails ? no(r.diffFails) : ok(r.changed.join('\n'))
      if (cmd === 'merge-base') return r.descends ? ok() : no('')
      if (cmd === 'diff' && rest[0] === '--name-status') return ok(r.locks)
      if (cmd === 'log') return ok(r.log)
      if (cmd === 'checkout') {
        events.push(`checkout ${rest[0] === r.up ? 'up' : rest[0]} ${rest.slice(2).join(' ')}`)
        return ok()
      }
      if (cmd === 'merge') {
        events.push('merge')
        if (r.mergeFails) return no(r.mergeFails)
        r.head = r.up
        return ok()
      }
      throw new Error(`unexpected git ${joined}`)
    },
    isCheckout: () => r.checkout,
    node: () => false,
    config: () => true,
    canRestart: true,
    busy: () => null,
    inCall: () => false,
    inMove: () => false,
    install: async () => {
      events.push('install')
      return { ok: true, detail: '' }
    },
    pageBuilds: async () => ({ ok: true, detail: '' }),
    installer: async () => {
      events.push('installer')
      return { ok: true, detail: '' }
    },
    backupSettings: () => {
      events.push('backup')
      return ['/state/self-update/settings/x/default.json']
    },
    restart: () => events.push('restart'),
    wakeUp: async () => false,
    wakeBack: async () => true,
    load: () => structuredClone(state),
    save: s => {
      if (s.pending && !state.pending) events.push('pending')
      state = structuredClone(s)
    },
    tellBehind: ms => events.push(`told ${ms / HOUR} h`),
    log: () => {},
    now: () => clock,
    ...over,
  }
  return {
    repo: r,
    events,
    git,
    deps,
    state: () => state,
    setState: (s: UpdateState) => {
      state = s
    },
    tick: (ms: number) => {
      clock += ms
    },
  }
}

test('behind on code: fetch, the pending record, the merge, then a restart; the new board finishes it', async () => {
  const w = world()
  const r = await createSelfUpdate(w.deps).check({ byHand: true })
  expect(r).toMatchObject({
    outcome: 'updated',
    restarting: true,
    from: A,
    to: B,
    came: ['Cards keep their lane (#12)'],
  })
  expect(w.events).toEqual(['fetch', 'pending', 'merge', 'restart'])
  expect(w.state().pending).toMatchObject({ from: A, to: B, branch: 'main', installer: false, byHand: true })
  // the board restarts on the new code: a new process with the same state file
  w.tick(15_000)
  const done = await createSelfUpdate(w.deps).resume()
  expect(done).toMatchObject({ outcome: 'updated', from: A, to: B, commit: B, byHand: true })
  expect(w.state().pending).toBeUndefined()
  expect(w.state().lastUpdate?.came).toEqual(['Cards keep their lane (#12)'])
})

test('package.json and bun.lock changed: taken from upstream and installed before the merge', async () => {
  const w = world({ changed: ['package.json', 'bun.lock', 'src/a.ts'], locks: 'M\tpackage.json\nM\tbun.lock\n' })
  const r = await createSelfUpdate(w.deps).check()
  expect(r.outcome).toBe('updated')
  expect(w.events).toEqual(['fetch', 'checkout up package.json bun.lock', 'install', 'pending', 'merge', 'restart'])
})

test('bun install fails: the lock files go back, the dependencies with them, and nothing is merged', async () => {
  let installs = 0
  const w = world(
    { changed: ['bun.lock'], locks: 'M\tbun.lock' },
    {
      install: async () => {
        installs++
        return installs === 1 ? { ok: false, detail: 'error: network down' } : { ok: true, detail: '' }
      },
    },
  )
  const r = await createSelfUpdate(w.deps).check()
  expect(r).toMatchObject({ outcome: 'failed', reason: 'install', detail: 'error: network down', commit: A })
  expect(w.events).toEqual(['fetch', 'checkout up bun.lock', 'checkout HEAD bun.lock'])
  expect(installs).toBe(2)
  expect(w.repo.head).toBe(A)
  expect(w.state().pending).toBeUndefined()
})

test('a new page that does not build: nothing is merged, the board says why, and the next commit goes in (#1554)', async () => {
  const asked: string[] = []
  const logs: string[] = []
  const C = 'c'.repeat(40)
  const w = world(
    {},
    {
      pageBuilds: async commit => {
        asked.push(commit)
        return commit === B ? { ok: false, detail: 'web bundle: no win32 in node:path' } : { ok: true, detail: '' }
      },
      log: text => logs.push(text),
    },
  )
  const updates = createSelfUpdate(w.deps)
  expect(await updates.tick()).toMatchObject({
    outcome: 'failed',
    reason: 'page',
    from: A,
    to: B,
    commit: A,
    detail: 'web bundle: no win32 in node:path',
  })
  // Its packages may be the reason: installed once, and built again.
  expect(w.events).toEqual(['fetch', 'install'])
  expect(w.state().pending).toBeUndefined()
  expect(updates.restarts()).toBe(false)
  expect(logs.at(-1)).toContain('failed (page): web bundle: no win32 in node:path')
  expect(standing(autoUpdateConfig(true), w.state(), w.deps.now())).toMatchObject({
    level: 'error',
    key: 'failed.page',
  })
  // The schedule's next check, by itself, finds a commit that builds.
  w.repo.up = C
  w.tick(HOUR)
  expect(await updates.tick()).toMatchObject({ outcome: 'updated', from: A, to: C, restarting: true })
  expect(w.events).toEqual(['fetch', 'install', 'fetch', 'pending', 'merge', 'restart'])
  expect(asked).toEqual([B, B, C])
})

test('packages missing here: installed once, the page built again, and the update goes on (#1554)', async () => {
  const missing = { ok: false, detail: 'web bundle: Could not resolve: "react"' }
  const logs: string[] = []
  let there = false
  const over: Partial<SelfUpdateDeps> = {
    pageBuilds: async () => (there ? { ok: true, detail: '' } : missing),
    log: text => logs.push(text),
  }
  const w = world({}, over)
  const install = w.deps.install
  w.deps.install = () => {
    there = true
    return install()
  }
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'updated', to: B, restarting: true })
  expect(w.events).toEqual(['fetch', 'install', 'pending', 'merge', 'restart'])
  expect(logs.join('\n')).toContain('does not build (web bundle: Could not resolve: "react"): bun install')

  there = false
  const off = world({}, { ...over, install: async () => ({ ok: false, detail: 'no network' }) })
  expect(await createSelfUpdate(off.deps).check()).toMatchObject({
    outcome: 'failed',
    reason: 'page',
    commit: A,
    detail: `${missing.detail}\nbun install: no network`,
  })
  expect(off.events).toEqual(['fetch'])
})

test('the page is built on the new dependencies, which go back when it does not build; not for docs only (#1554)', async () => {
  const builds: string[] = []
  const pageBuilds = async () => {
    builds.push('page')
    return { ok: false, detail: 'broken' }
  }
  const w = world({ changed: ['bun.lock', 'src/a.ts'], locks: 'M\tbun.lock' }, { pageBuilds })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'failed', reason: 'page' })
  expect(w.events).toEqual(['fetch', 'checkout up bun.lock', 'install', 'checkout HEAD bun.lock', 'install'])
  expect(w.state().installing).toBeUndefined()
  const docs = world({ changed: ['README.md'] }, { pageBuilds })
  expect((await createSelfUpdate(docs.deps).check()).outcome).toBe('updated')
  expect(builds).toEqual(['page'])
})

test('the merge fails: the lock files go back, no pending record stays, no restart', async () => {
  const w = world({
    changed: ['package.json'],
    locks: 'M\tpackage.json',
    mergeFails: 'fatal: Not possible to fast-forward',
  })
  const r = await createSelfUpdate(w.deps).check()
  expect(r).toMatchObject({ outcome: 'failed', reason: 'merge', detail: 'fatal: Not possible to fast-forward' })
  expect(w.events).toEqual([
    'fetch',
    'checkout up package.json',
    'install',
    'pending',
    'merge',
    'checkout HEAD package.json',
    'install',
  ])
  expect(w.state().pending).toBeUndefined()
  expect(w.events).not.toContain('restart')
})

test('a lock file added or removed upstream is skipped, before anything changes', async () => {
  const w = world({ changed: ['bun.lock'], locks: 'A\tbun.lock' })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'lockfiles' })
  expect(w.events).toEqual(['fetch'])
})

test('only docs: merged and finished at once, no install, no installer, no restart', async () => {
  const w = world({ changed: ['README.md'] })
  const r = await createSelfUpdate(w.deps).check()
  expect(r).toMatchObject({ outcome: 'updated', commit: B })
  expect(r.restarting).toBeUndefined()
  expect(w.events).toEqual(['fetch', 'pending', 'merge'])
  expect(w.state().pending).toBeUndefined()
})

test('hooks or skills changed: the new board copies settings.json, then runs the installer', async () => {
  const w = world({ changed: ['src/adapters/hook-settings.ts', 'skills/herdr-agents/SKILL.md'] })
  await createSelfUpdate(w.deps).check()
  expect(w.events).toEqual(['fetch', 'pending', 'merge', 'restart'])
  await createSelfUpdate(w.deps).resume()
  expect(w.events.slice(4)).toEqual(['backup', 'installer'])
  expect(w.state().last?.outcome).toBe('updated')
})

test('the installer goes through with a part of it not done: updated, and the log names that part (#711)', async () => {
  const logs: string[] = []
  const line = 'Codex: hook trust not recorded: config.toml is not valid. Review hooks in /hooks.'
  const w = world(
    { changed: ['src/entrypoints/install.ts'] },
    { installer: async () => ({ ok: true, detail: `commands: board\n${line}\n` }), log: l => void logs.push(l) },
  )
  await createSelfUpdate(w.deps).check()
  expect(await createSelfUpdate(w.deps).resume()).toMatchObject({ outcome: 'updated' })
  expect(logs).toContain(`self-update: ${line}`)
  expect(logs.join('\n')).not.toContain('commands: board')
})

test('the installer fails on the new board: said with its words, the checkout stays on the new commit', async () => {
  const w = world(
    { changed: ['src/entrypoints/install.ts'] },
    { installer: async () => ({ ok: false, detail: 'settings.json is not valid JSON' }) },
  )
  await createSelfUpdate(w.deps).check()
  const r = await createSelfUpdate(w.deps).resume()
  expect(r).toMatchObject({
    outcome: 'failed',
    reason: 'installer',
    commit: B,
    detail: 'settings.json is not valid JSON',
  })
  expect(w.state().pending).toBeUndefined()
})

test('wake ran before and does not come back: a failure; wake that was not running is not waited for', async () => {
  const down = world({}, { wakeUp: async () => true, wakeBack: async () => false })
  await createSelfUpdate(down.deps).check()
  expect(await createSelfUpdate(down.deps).resume()).toMatchObject({ outcome: 'failed', reason: 'wake' })
  let asked = false
  const off = world(
    {},
    {
      wakeUp: async () => false,
      wakeBack: async () => {
        asked = true
        return false
      },
    },
  )
  await createSelfUpdate(off.deps).check()
  expect(await createSelfUpdate(off.deps).resume()).toMatchObject({ outcome: 'updated' })
  expect(asked).toBe(false)
})

test('the board came back on another commit than the merge left: said, not taken for an update', async () => {
  const w = world()
  await createSelfUpdate(w.deps).check()
  w.repo.head = 'c'.repeat(40)
  expect(await createSelfUpdate(w.deps).resume()).toMatchObject({ outcome: 'failed', reason: 'not-back' })
  // a board that ended between the record and the merge: still on the commit before
  const w2 = world()
  w2.setState({
    pending: { at: 0, from: A, to: B, branch: 'main', installer: false, came: [], byHand: false, wake: false },
  })
  expect(await createSelfUpdate(w2.deps).resume()).toMatchObject({ outcome: 'failed', reason: 'merge' })
})

test('skips before the fetch, each with its reason, and nothing written to the checkout', async () => {
  const cases: [Partial<Repo>, Partial<SelfUpdateDeps>, SkipReason][] = [
    [{ checkout: false }, {}, 'no-checkout'],
    [{ branch: null }, {}, 'detached'],
    [{ upstream: null }, {}, 'no-upstream'],
    [{ dirty: ' M src/a.ts\n' }, {}, 'dirty'],
    [{}, { canRestart: false }, 'restart'],
  ]
  for (const [repo, over, reason] of cases) {
    const w = world(repo, over)
    const r = await createSelfUpdate(w.deps).check()
    expect(r).toMatchObject({ outcome: 'skipped', reason })
    expect(w.events).toEqual([])
    expect(w.state().last?.reason).toBe(reason)
  }
  const dirty = world({ dirty: ' M src/a.ts\n' })
  expect((await createSelfUpdate(dirty.deps).check()).detail).toBe(' M src/a.ts')
})

test('a node asks git for nothing: it follows its master', async () => {
  const w = world({}, { node: () => true })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'node' })
  expect(w.git).toEqual([])
})

test('a failed fetch, a current branch and a diverged one: skipped, current, skipped; never merged', async () => {
  const f = world({ fetchFails: 'fatal: could not read from remote' })
  expect(await createSelfUpdate(f.deps).check()).toMatchObject({
    outcome: 'skipped',
    reason: 'fetch',
    detail: 'fatal: could not read from remote',
  })
  const c = world({ behind: 0, ahead: 1 })
  expect(await createSelfUpdate(c.deps).check()).toMatchObject({ outcome: 'current', commit: A })
  const d = world({ ahead: 1, behind: 3 })
  expect(await createSelfUpdate(d.deps).check()).toMatchObject({
    outcome: 'skipped',
    reason: 'diverged',
    detail: '1 ahead, 3 behind',
  })
  for (const w of [f, c, d]) expect(w.events).not.toContain('merge')
})

test('a launch in flight holds it, and the schedule comes back in five minutes', async () => {
  let busy: string | null = '1 session start in flight'
  const w = world({}, { busy: () => busy, config: () => ({ every: 'day', at: '04:00' }) })
  const u = createSelfUpdate(w.deps)
  expect(await u.check()).toMatchObject({ outcome: 'skipped', reason: 'busy', detail: '1 session start in flight' })
  expect(w.events).toEqual(['fetch'])
  w.tick(4 * MIN)
  expect(await u.tick()).toBeNull()
  busy = null
  w.tick(MIN)
  expect(await u.tick()).toMatchObject({ outcome: 'updated' })
})

test('a call the restart would cut holds it, by the schedule and asked, and it goes at the first look after the call (#1024)', async () => {
  for (const [ask, config] of [
    [{}, { every: 'day', at: '04:00' }],
    [{ byHand: true, by: 'asked by the page, this computer' }, undefined],
  ] as const) {
    let inCall = true
    const lines: string[] = []
    const w = world({}, { inCall: () => inCall, config: () => config, log: l => lines.push(l) })
    const u = createSelfUpdate(w.deps)
    const asked = 'by' in ask ? ` (${ask.by})` : ''
    expect(await u.check(ask)).toMatchObject({ outcome: 'skipped', reason: 'call' })
    // looked at each minute, with nothing asked of git and nothing more in the log
    for (let i = 0; i < 3; i++) {
      w.tick(MIN)
      expect(await u.tick()).toBeNull()
    }
    expect(w.events).toEqual(['fetch'])
    expect(lines).toEqual([`self-update: skipped (call)${asked}`])
    inCall = false
    expect(await u.tick()).toMatchObject({ outcome: 'updated', restarting: true, ...('by' in ask && { byHand: true }) })
    expect(lines).toContain(`self-update: main aaaaaaaa -> bbbbbbbb: 1 files${asked}`)
    expect(await u.tick()).toBeNull()
  }
})

test('a call: --force does not wait; an update with no restart, and none at all, have nothing to wait for (#1024)', async () => {
  const lines: string[] = []
  const inCall = () => true
  const forced = world({}, { inCall, log: l => lines.push(l) })
  const ask = { byHand: true, force: true, by: 'asked by the command line, server-1' }
  expect(await createSelfUpdate(forced.deps).check(ask)).toMatchObject({ outcome: 'updated' })
  expect(lines[0]).toEndWith('1 files (asked by the command line, server-1, --force)')
  const docs = world({ changed: ['README.md'] }, { inCall })
  expect(await createSelfUpdate(docs.deps).check()).toMatchObject({ outcome: 'updated' })
  expect(docs.events).not.toContain('restart')
  const current = world({ behind: 0 }, { inCall })
  expect(await createSelfUpdate(current.deps).check()).toMatchObject({ outcome: 'current' })
  // a start in flight still holds a forced one: that is not what it is for
  const busy = world({}, { inCall, busy: () => '1 session start in flight' })
  expect(await createSelfUpdate(busy.deps).check(ask)).toMatchObject({ outcome: 'skipped', reason: 'busy' })
})

test('an asked update a call held is not lost to a failed fetch, a start in flight or a restart, with the schedule off (#1024)', async () => {
  const ask = { byHand: true, by: 'asked by the command line, this computer' }
  const at = { inCall: true, busy: null as string | null }
  const over = { config: () => undefined, inCall: () => at.inCall, busy: () => at.busy }
  const w = world({ changed: ['bun.lock'], locks: 'M\tbun.lock' }, over)
  const u = createSelfUpdate(w.deps)
  expect(await u.check(ask)).toMatchObject({ reason: 'call' })
  at.inCall = false
  // the fetch fails: tried again in five minutes, not each minute
  w.repo.fetchFails = 'no network'
  expect(await u.tick()).toMatchObject({ outcome: 'skipped', reason: 'fetch' })
  w.tick(MIN)
  expect(await u.tick()).toBeNull()
  delete w.repo.fetchFails
  w.tick(4 * MIN)
  // a start begins during bun install
  const install = w.deps.install
  w.deps.install = async () => {
    at.busy = '1 session start in flight'
    return install()
  }
  expect(await u.tick()).toMatchObject({ outcome: 'skipped', reason: 'busy' })
  w.deps.install = install
  w.tick(5 * MIN)
  expect(await u.tick()).toBeNull()
  at.busy = null
  // the board restarts meanwhile
  const next = createSelfUpdate(w.deps)
  expect(await next.resume()).toBeNull()
  expect(await next.tick()).toMatchObject({ outcome: 'updated', byHand: true, restarting: true })
  expect(w.state().held).toBeUndefined()
  // one a call never held is not kept: said, and asked again by hand
  const plain = world({ fetchFails: 'no network' }, over)
  const v = createSelfUpdate(plain.deps)
  expect(await v.check(ask)).toMatchObject({ reason: 'fetch' })
  plain.tick(HOUR)
  expect(await v.tick()).toBeNull()
})

test("a session's move between devices holds it as a call does, one that began during bun install too (#1467)", async () => {
  const at = { move: true, call: false }
  const over = { inMove: () => at.move, inCall: () => at.call, config: () => undefined }
  const w = world({}, over)
  const u = createSelfUpdate(w.deps)
  expect(await u.check({ byHand: true })).toMatchObject({ outcome: 'skipped', reason: 'move' })
  expect(standing(autoUpdateConfig(undefined), w.state(), w.deps.now())).toMatchObject({ key: 'skipped.move' })
  // a call begins before the move ends: one wait
  at.call = true
  w.tick(MIN)
  expect(await u.tick()).toBeNull()
  at.move = false
  w.tick(MIN)
  expect(await u.tick()).toBeNull()
  at.call = false
  expect(await u.tick()).toMatchObject({ outcome: 'updated', byHand: true, restarting: true })
  expect(w.events).toEqual(['fetch', 'fetch', 'pending', 'merge', 'restart'])
  at.move = true
  const forced = world({}, over)
  expect(await createSelfUpdate(forced.deps).check({ byHand: true, force: true })).toMatchObject({ outcome: 'updated' })
  let looks = 0
  const late = world({ changed: ['bun.lock'], locks: 'M\tbun.lock' }, { inMove: () => ++looks > 1 })
  expect(await createSelfUpdate(late.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'move' })
  expect(late.events).toEqual(['fetch', 'checkout up bun.lock', 'install', 'checkout HEAD bun.lock', 'install'])
})

test('from the last look on the board says that it restarts, and no more when it does not (#1468)', async () => {
  const seen: string[] = []
  const run = async (repo: Partial<Repo>) => {
    seen.length = 0
    const w = world(repo)
    const say = (what: string): void => void seen.push(`${what} ${u.restarts()}`)
    const { git, inCall, install, restart } = w.deps
    w.deps.inCall = () => {
      say('look')
      return inCall()
    }
    w.deps.git = args => {
      if (args[0] === 'merge') say('merge')
      return git(args)
    }
    w.deps.restart = () => {
      say('restart')
      restart()
    }
    w.deps.install = () => {
      say('install')
      return install()
    }
    const u = createSelfUpdate(w.deps)
    await u.check()
    say('after')
    return [...seen]
  }
  expect(await run({})).toEqual(['look false', 'look false', 'merge true', 'restart true', 'after true'])
  expect(await run({ mergeFails: 'fatal' })).toEqual(['look false', 'look false', 'merge true', 'after false'])
  expect(await run({ changed: ['README.md'] })).toEqual(['merge false', 'after false'])
  // The merge failed: no restart comes, and what starts while the dependencies go back is not refused (#1479).
  const locks = { changed: ['bun.lock'], locks: 'M\tbun.lock' }
  expect(await run({ ...locks, mergeFails: 'fatal' })).toEqual([
    'look false',
    'install false',
    'look false',
    'merge true',
    'install false',
    'after false',
  ])
})

test('asked again after the merge, the board still says that it restarts (#1468)', async () => {
  const w = world()
  const u = createSelfUpdate(w.deps)
  expect(await u.check()).toMatchObject({ outcome: 'updated', restarting: true })
  const before = w.state()
  expect(await u.check({ byHand: true })).toMatchObject({ outcome: 'skipped', reason: 'running' })
  expect(await u.tick()).toBeNull()
  expect(u.restarts()).toBe(true)
  expect(w.state()).toEqual(before)
})

test('a call that began while the update was made ready, with nothing to install: not merged (#1468)', async () => {
  let looks = 0
  const w = world({}, { inCall: () => ++looks > 1 })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'call' })
  expect(w.events).toEqual(['fetch'])
})

test('calls one after another hold it: after three hours Settings warns and the owner is told once (#1024)', async () => {
  let inCall = true
  const w = world({}, { inCall: () => inCall })
  const u = createSelfUpdate(w.deps)
  const how = () => standing(autoUpdateConfig(true), w.state(), w.deps.now())
  expect(await u.check()).toMatchObject({ reason: 'call' })
  for (let min = 0; min < 179; min++) {
    w.tick(MIN)
    expect(await u.tick()).toBeNull()
  }
  expect(how()).toMatchObject({ level: 'ok', key: 'skipped.call' })
  // asked again meanwhile: the time goes on
  expect(await u.check({ byHand: true })).toMatchObject({ reason: 'call' })
  for (let min = 0; min < 90; min++) {
    w.tick(MIN)
    expect(await u.tick()).toBeNull()
  }
  expect(w.events.filter(e => e.startsWith('told'))).toEqual(['told 3 h'])
  expect(how()).toEqual({ level: 'warn', key: 'waitsLong', values: { n: 4 } })
  // a restart ended the call: the time starts again, and the owner is not told twice
  const next = createSelfUpdate(w.deps)
  await next.resume()
  expect(how()).toMatchObject({ level: 'ok' })
  inCall = false
  expect(await next.tick()).toMatchObject({ outcome: 'updated' })
  expect(w.events.filter(e => e.startsWith('told'))).toHaveLength(1)
})

test('a scheduled update a call held does not go once the updates are turned off (#1024)', async () => {
  let inCall = true
  let on = true
  const w = world({}, { inCall: () => inCall, config: () => on })
  const u = createSelfUpdate(w.deps)
  expect(await u.check()).toMatchObject({ reason: 'call' })
  inCall = false
  on = false
  expect(await u.tick()).toBeNull()
  expect(w.events).toEqual(['fetch'])
  expect(standing(autoUpdateConfig(false), w.state(), w.deps.now())).toBeNull()
})

test('the schedule: off reads nothing; a recent pending record waits; one check at a time', async () => {
  let loads = 0
  const off = world({}, { config: () => undefined })
  const load = off.deps.load
  off.deps.load = () => {
    loads++
    return load()
  }
  expect(await createSelfUpdate(off.deps).tick()).toBeNull()
  expect(loads).toBe(0)
  expect(off.git).toEqual([])

  const pend = world()
  pend.setState({
    pending: { at: 1_000_000, from: A, to: B, branch: 'main', installer: false, came: [], byHand: false, wake: false },
  })
  expect(await createSelfUpdate(pend.deps).tick()).toBeNull()
  expect(await createSelfUpdate(pend.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'running' })

  let release = () => {}
  const slow = world(
    {},
    {
      install: () =>
        new Promise(done => {
          release = () => done({ ok: true, detail: '' })
        }),
    },
  )
  slow.repo.changed = ['bun.lock']
  slow.repo.locks = 'M\tbun.lock'
  const u = createSelfUpdate(slow.deps)
  const first = u.check()
  await new Promise(r => setTimeout(r, 5))
  expect(u.running()).toBe(true)
  expect(await u.check()).toMatchObject({ outcome: 'skipped', reason: 'running' })
  release()
  expect((await first).outcome).toBe('updated')
})

test('only docs with wake running: finished at once, wake not waited for (it did not restart)', async () => {
  let waited = false
  const w = world(
    { changed: ['README.md'] },
    {
      wakeUp: async () => true,
      wakeBack: async () => {
        waited = true
        return false
      },
    },
  )
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'updated' })
  expect(waited).toBe(false)
})

test("the pending record's clock starts at the merge, not at the check: a slow install does not count", async () => {
  const w = world({ changed: ['bun.lock'], locks: 'M\tbun.lock' })
  w.deps.install = async () => {
    w.tick(5 * MIN)
    return { ok: true, detail: '' }
  }
  const r = await createSelfUpdate(w.deps).check()
  expect(w.state().pending?.at).toBe(r.at + 5 * MIN)
})

test('a board that ended mid-install: the next board puts the lock files and the dependencies back first', async () => {
  const w = world()
  w.setState({ installing: { at: 0, files: ['package.json', 'bun.lock'] } })
  expect(await createSelfUpdate(w.deps).resume()).toBeNull()
  expect(w.events).toEqual(['checkout HEAD package.json bun.lock', 'install'])
  expect(w.state().installing).toBeUndefined()
  // and a check does the same before it looks at the checkout
  const c = world({ behind: 0 })
  c.setState({ installing: { at: 0, files: ['bun.lock'] } })
  expect(await createSelfUpdate(c.deps).check()).toMatchObject({ outcome: 'current' })
  expect(c.events).toEqual(['checkout HEAD bun.lock', 'install', 'fetch'])
})

test('a step that throws between the lock files and the merge puts them back', async () => {
  const w = world({ changed: ['bun.lock'], locks: 'M\tbun.lock' })
  let installs = 0
  w.deps.install = async () => {
    installs++
    if (installs === 1) throw new Error('spawn failed')
    return { ok: true, detail: '' }
  }
  await expect(createSelfUpdate(w.deps).check()).rejects.toThrow('spawn failed')
  expect(w.events).toEqual(['fetch', 'checkout up bun.lock', 'checkout HEAD bun.lock'])
  expect(w.state().installing).toBeUndefined()
  expect(w.state().pending).toBeUndefined()
})

test('a session start that began during bun install: everything put back, tried again in five minutes', async () => {
  let calls = 0
  const w = world(
    { changed: ['bun.lock'], locks: 'M\tbun.lock' },
    { busy: () => (++calls > 1 ? '1 session start in flight' : null) },
  )
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'busy' })
  expect(w.events).toEqual(['fetch', 'checkout up bun.lock', 'install', 'checkout HEAD bun.lock', 'install'])
  expect(w.events).not.toContain('merge')
})

test('a call that began during bun install: everything put back, and it goes after the call (#1024)', async () => {
  let calls = 0
  let over = false
  const w = world({ changed: ['bun.lock'], locks: 'M\tbun.lock' }, { inCall: () => !over && ++calls > 1 })
  const u = createSelfUpdate(w.deps)
  expect(await u.check()).toMatchObject({ outcome: 'skipped', reason: 'call' })
  expect(w.events).toEqual(['fetch', 'checkout up bun.lock', 'install', 'checkout HEAD bun.lock', 'install'])
  over = true
  expect(await u.tick()).toMatchObject({ outcome: 'updated' })
})

test('a failed git diff after the fetch is skipped, never merged without its plan', async () => {
  const w = world({ diffFails: 'fatal: bad object' })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({
    outcome: 'skipped',
    reason: 'fetch',
    detail: 'fatal: bad object',
  })
  expect(w.events).toEqual(['fetch'])
})

test('git failing is not taken for a detached HEAD', async () => {
  const w = world({ branch: null, gitBroken: 'fatal: detected dubious ownership' })
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({
    outcome: 'skipped',
    reason: 'no-checkout',
    detail: 'fatal: detected dubious ownership',
  })
})

test('a failed installer stays said after the next current check, which runs it again and clears it', async () => {
  let ok = false
  const w = world(
    { changed: ['src/core/install-plan.ts'] },
    { installer: async () => ({ ok, detail: ok ? '' : 'boom' }) },
  )
  await createSelfUpdate(w.deps).check()
  await createSelfUpdate(w.deps).resume()
  expect(w.state().failure).toMatchObject({ reason: 'installer' })
  w.repo.behind = 0
  // still failing: the record stays
  expect(await createSelfUpdate(w.deps).check()).toMatchObject({ outcome: 'current' })
  expect(w.state().failure).toMatchObject({ reason: 'installer' })
  ok = true
  await createSelfUpdate(w.deps).check()
  expect(w.state().failure).toBeUndefined()
})

test('HEAD past the merged commit (a pull by hand since): the board came back on it', async () => {
  const w = world()
  await createSelfUpdate(w.deps).check()
  w.repo.head = 'c'.repeat(40)
  w.repo.descends = true
  expect(await createSelfUpdate(w.deps).resume()).toMatchObject({ outcome: 'updated', commit: 'c'.repeat(40) })
})

test('archive install with no node role adopts into a checkout and updates normally', async () => {
  const w = world(
    { checkout: false, branch: null, upstream: null },
    {
      archiveCommit: () => A,
      adoptArchive: async commit => {
        expect(commit).toBe(A)
        w.events.push('adopt')
        w.repo.checkout = true
        w.repo.branch = 'main'
        w.repo.upstream = 'origin/main'
        return { ok: true }
      },
    },
  )
  const r = await createSelfUpdate(w.deps).check({ byHand: true })
  expect(r).toMatchObject({ outcome: 'updated', restarting: true, from: A, to: B })
  expect(w.events).toEqual(['adopt', 'fetch', 'pending', 'merge', 'restart'])
})

test('node with archive install skips as node; normal checkout and non-archive folder never adopt', async () => {
  let askedStamp = 0
  let adopted = 0
  const nodeW = world(
    { checkout: false, branch: null, upstream: null },
    {
      node: () => true,
      archiveCommit: () => {
        askedStamp++
        return A
      },
      adoptArchive: async () => {
        adopted++
        return { ok: true }
      },
    },
  )
  expect(await createSelfUpdate(nodeW.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'node' })
  expect(askedStamp).toBe(0)
  expect(adopted).toBe(0)
  expect(nodeW.git).toEqual([])

  const gitW = world(
    {},
    {
      archiveCommit: () => {
        askedStamp++
        return A
      },
      adoptArchive: async () => {
        adopted++
        return { ok: true }
      },
    },
  )
  expect(await createSelfUpdate(gitW.deps).check()).toMatchObject({ outcome: 'updated' })
  expect(askedStamp).toBe(0)
  expect(adopted).toBe(0)

  const plainW = world(
    { checkout: false, branch: null, upstream: null },
    {
      archiveCommit: () => null,
      adoptArchive: async () => {
        adopted++
        return { ok: true }
      },
    },
  )
  expect(await createSelfUpdate(plainW.deps).check()).toMatchObject({ outcome: 'skipped', reason: 'no-checkout' })
  expect(adopted).toBe(0)
})

test('archive install without canRestart skips as restart; adoption refusals skip with reason and detail', async () => {
  let adopted = 0
  const noRestart = world(
    { checkout: false, branch: null, upstream: null },
    {
      canRestart: false,
      archiveCommit: () => A,
      adoptArchive: async () => {
        adopted++
        return { ok: true }
      },
    },
  )
  expect(await createSelfUpdate(noRestart.deps).check()).toMatchObject({
    outcome: 'skipped',
    reason: 'restart',
    commit: A,
  })
  expect(adopted).toBe(0)
  expect(noRestart.git).toEqual([])

  for (const [reason, detail] of [
    ['archive-dirty', ' M README.md'],
    ['fetch', 'fatal: could not read from remote'],
    ['archive', 'commit aaaaaaaa from .archive-commit was not found'],
  ] as const) {
    const w = world(
      { checkout: false, branch: null, upstream: null },
      {
        archiveCommit: () => A,
        adoptArchive: async () => ({ ok: false, reason, detail }),
      },
    )
    expect(await createSelfUpdate(w.deps).check()).toMatchObject({
      outcome: 'skipped',
      reason,
      commit: A,
      detail,
    })
    expect(w.git).toEqual([])
  }
})

test('repairAgy runs on self-update completion even when installer is false or no restart was needed (#961)', async () => {
  const w1 = world(
    { changed: ['src/core/board.ts'] },
    {
      repairAgy: () => {
        w1.events.push('repairAgy')
      },
    },
  )
  await createSelfUpdate(w1.deps).check()
  const res1 = await createSelfUpdate(w1.deps).resume()
  expect(res1?.outcome).toBe('updated')
  expect(w1.events).toEqual(['fetch', 'pending', 'merge', 'restart', 'repairAgy'])

  const w2 = world(
    { changed: ['README.md'] },
    {
      repairAgy: () => {
        w2.events.push('repairAgy')
      },
    },
  )
  const res2 = await createSelfUpdate(w2.deps).check()
  expect(res2.outcome).toBe('updated')
  expect(w2.events).toEqual(['fetch', 'pending', 'merge', 'repairAgy'])
})

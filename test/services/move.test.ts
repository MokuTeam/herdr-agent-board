import { expect, onTestFinished, setDefaultTimeout, test } from 'bun:test'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { delimiter, join } from 'node:path'
import { createMoveRecord, dropMoveRecord, type MoveRecord } from '../../src/adapters/switch-records.ts'
import { t, useLanguage } from '../../src/core/lang.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { Item } from '../../src/core/types.ts'
import type { Deps } from '../../src/services/deps.ts'
import { moveAsleep } from '../../src/services/move.ts'
import { serveBoard } from '../support/board-server.ts'
import { isolatedHome } from '../support/env.ts'
import { fakeClaudeOn } from '../support/fake-claude.ts'
import { inTerminal, root, type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

// `board move` (#250): a session moved to another Claude profile keeps its conversation. The CLI and
// the scheduler run in child processes against a fake herdr; herdr-wake is a small HTTP server that
// lists the sleepers. Every folder is the sandbox's: a Default (.claude) and a Work (.claude-work)
// profile in its home.
// biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
useLanguage('en')

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const BUSY = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const TWIN = '1b2c3d4e-5f60-4718-8a9b-c0d1e2f3a4b5'
const BARE = '2c3d4e5f-6071-4829-9bac-d1e2f3a4b5c6'
const RUNS = '3d4e5f60-7182-493a-8cbd-e2f3a4b5c6d7'

/** A pane: the shell a sleeper left (status null), or Claude at work. */
type Pane = { id: string; session: string; name: string; status: string | null }

interface World {
  home: string
  claude: string
  work: string
  /** The project folder every session runs in: spaces, Cyrillic and %. */
  cwd: string
  wake: string
  /** What herdr-wake was asked, but its list of sleepers. */
  wakeCalls: string[]
}

function herdrWith(box: Sandbox, panes: Pane[], cwd: string): void {
  const state: Record<string, unknown> = {
    'api snapshot': {
      result: {
        snapshot: {
          panes: panes.map(p =>
            p.status
              ? {
                  pane_id: p.id,
                  agent: 'claude',
                  agent_session: { value: p.session },
                  agent_status: p.status,
                  cwd,
                  terminal_title_stripped: p.name,
                }
              : { pane_id: p.id, agent: null, cwd },
          ),
          tabs: [],
          workspaces: [],
        },
      },
    },
  }
  for (const p of panes)
    state[`agent get ${p.id}`] = {
      result: {
        agent: p.status ? { agent: 'claude', agent_status: p.status, agent_session: { value: p.session } } : null,
      },
    }
  box.state(state)
}

/**
 * herdr-wake listing `asleep` as sleeping, with the profile folder `dirs` names for a session
 * (as the new wake's entries have it); nothing else is asked of it here.
 */
async function fakeWake(asleep: Pane[], dirs: Record<string, string> = {}): Promise<{ url: string; calls: string[] }> {
  const calls: string[] = []
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/sleeping')
      return res.end(
        JSON.stringify(
          asleep.map(p => ({
            session: p.session,
            pane: p.id,
            name: p.name,
            slept_at: new Date().toISOString(),
            ...(dirs[p.session] && { profile: { dir: dirs[p.session] } }),
          })),
        ),
      )
    calls.push(req.url ?? '')
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls }
}

const asleep = (id: string, session: string, name: string): Pane => ({ id, session, name, status: null })

/**
 * The sandbox's home with both profiles (Work only when `work`), the board's config, a card per
 * session in Default (`old`: written before the board kept profiles, none named, wake's entry
 * naming Default's folder), and herdr and herdr-wake with these panes.
 */
async function world(box: Sandbox, panes: Pane[], { work = true, old = [] as string[] } = {}): Promise<World> {
  const home = box.env.USERPROFILE as string
  const claude = join(home, '.claude')
  const workDir = join(home, '.claude-work')
  for (const dir of work ? [claude, workDir] : [claude]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'settings.json'), '{}')
  }
  const cwd = join(box.dir, 'Проект x 50%')
  mkdirSync(cwd, { recursive: true })
  herdrWith(box, panes, cwd)
  const wake = await fakeWake(
    panes.filter(p => !p.status),
    Object.fromEntries(old.map(session => [session, claude])),
  )
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfgDir, { recursive: true })
  const profiles = work ? [{ id: 'work', title: 'Work', dir: workDir, hidden: false }] : []
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ language: 'en', port: 9, wakeUrl: wake.url, profiles }))
  mkdirSync(box.cards, { recursive: true })
  for (const p of panes)
    writeFileSync(
      join(box.cards, `${p.session}.json`),
      JSON.stringify(
        old.includes(p.session)
          ? { key: p.session, name: p.name }
          : { key: p.session, name: p.name, profile: 'default', profileDir: claude, profileWant: 'default' },
      ),
    )
  return { home, claude, work: workDir, cwd, wake: wake.url, wakeCalls: wake.calls }
}

/** A conversation in a profile: its transcript, its own folder and its file history. */
function conversation(w: World, dir: string, session: string): string {
  const project = join(dir, 'projects', projectFolderName(w.cwd))
  mkdirSync(join(project, session, 'subagents'), { recursive: true })
  writeFileSync(join(project, `${session}.jsonl`), `${JSON.stringify({ cwd: w.cwd, sessionId: session })}\n`)
  writeFileSync(join(project, session, 'subagents', 'agent-1.jsonl'), '{"type":"user"}\n')
  mkdirSync(join(dir, 'file-history', session), { recursive: true })
  writeFileSync(join(dir, 'file-history', session, 'abc@v1'), 'old text')
  return join(project, `${session}.jsonl`)
}

async function board(box: Sandbox, args: string[]): Promise<{ code: number | null; out: string }> {
  const out = await box.run('cli', { args, env: {} }).exited
  return { code: out.code, out: `${out.stdout}${out.stderr}`.trim() }
}

const card = (box: Sandbox, key: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(box.cards, `${key}.json`), 'utf8'))
const json = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8'))

test('board move: an asleep session goes to Work with its conversation and trust, and resumes there', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  const source = conversation(w, w.claude, SID)
  const key = w.cwd.replace(/\\/g, '/')
  // Default trusts only a folder above the project (as this machine's trusts C:/Work): Work gets the project's own.
  writeFileSync(
    join(w.home, '.claude.json'),
    JSON.stringify({ projects: { [box.dir]: { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } } }),
  )
  writeFileSync(join(w.work, '.claude.json'), JSON.stringify({ numStartups: 3, projects: { [key]: { lastCost: 1 } } }))

  const r = await board(box, ['move', 'Billing', '--profile', 'work'])
  expect(r).toEqual({ code: 0, out: 'ok · 1 moved to work\nBilling (p1): moved to work · folder trust copied' })
  // Copied: the transcript, its folder and its file history; the originals stay.
  const project = join(w.work, 'projects', projectFolderName(w.cwd))
  expect(readFileSync(join(project, `${SID}.jsonl`), 'utf8')).toBe(readFileSync(source, 'utf8'))
  expect(existsSync(join(project, SID, 'subagents', 'agent-1.jsonl'))).toBe(true)
  expect(readFileSync(join(w.work, 'file-history', SID, 'abc@v1'), 'utf8')).toBe('old text')
  expect(existsSync(source)).toBe(true)
  expect(existsSync(join(w.claude, 'file-history', SID, 'abc@v1'))).toBe(true)
  // The card names Work, with nothing left that would tag it "wrong profile".
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
  expect(card(box, SID)).not.toHaveProperty('profileWant')
  // Only the trust of that project, never the folder above it; the rest of Claude's file as it was.
  expect(json(join(w.work, '.claude.json'))).toEqual({
    numStartups: 3,
    projects: { [key]: { lastCost: 1, hasTrustDialogAccepted: true } },
  })
  // Nothing was put to sleep or woken for a session asleep already.
  expect(box.calls().filter(c => c[0] === 'pane')).toEqual([])

  // `board resume`, which every wake types, now runs Claude in Work.
  const bin = join(box.dir, 'bin')
  fakeClaudeOn(bin)
  const log = join(box.dir, 'claude.json')
  const proc = Bun.spawn(
    [process.execPath, ...inTerminal, join(root, 'src/entrypoints/cli.ts'), 'resume', SID, '--profile', 'default'],
    {
      cwd: w.cwd,
      env: { ...box.env, PATH: `${bin}${delimiter}${box.env.PATH}`, FAKE_CLAUDE_LOG: log },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  await proc.exited
  expect(json(log)).toMatchObject({ args: ['--resume', SID], configDir: w.work })

  // Asked again, it is in Work already.
  const again = await board(box, ['move', SID, '--profile', 'work'])
  expect(again.out).toBe('ok · 0 moved to work, 1 refused\nBilling (p1): refused, it is in the profile "work" already')
})

test('board move refuses what it cannot move, and takes a busy one once it is free with --when-free', async () => {
  const box = await sandbox()
  const busy: Pane = { id: 'p2', session: BUSY, name: 'Busy', status: 'working' }
  const w = await world(box, [
    asleep('p1', SID, 'Billing'),
    busy,
    asleep('p3', TWIN, 'Twin'),
    asleep('p4', BARE, 'Bare'),
    asleep('p5', RUNS, 'Runs'),
  ])
  conversation(w, w.claude, SID)
  // Busy has one too: the files would let it go, only its turn keeps it up.
  conversation(w, w.claude, BUSY)
  conversation(w, w.claude, TWIN)
  conversation(w, w.claude, RUNS)
  // Woken in Default meanwhile (a reminder, a message): its registry has it running.
  mkdirSync(join(w.claude, 'sessions'), { recursive: true })
  writeFileSync(
    join(w.claude, 'sessions', '99999.json'),
    JSON.stringify({ sessionId: RUNS, kind: 'interactive', pid: process.pid, status: 'idle' }),
  )
  // Work has another conversation under Twin's id: not this one.
  writeFileSync(conversation(w, w.work, TWIN), '{"type":"user","message":"something else"}\n')
  const before = readdirSync(w.work, { recursive: true }).sort()

  const r = await board(box, ['move', 'Busy', 'Twin', 'Bare', 'Runs', 'nobody', '--profile', 'work'])
  expect(r.code).toBe(0)
  expect(r.out.split('\n')).toEqual([
    'ok · 0 moved to work, 5 refused',
    `Busy (p2): refused, working; put it to sleep first (board sleep ${BUSY}), or add --when-free`,
    `Twin (p3): refused, ${w.work} has a longer or different copy of this conversation (${join(w.work, 'projects', projectFolderName(w.cwd), `${TWIN}.jsonl`)})`,
    `Bare (p4): refused, no conversation ${BARE} in ${w.claude}`,
    'Runs (p5): refused, it is running again',
    '"nobody": refused, no such session on the board',
  ])
  expect((await board(box, ['move', 'Billing', '--profile', 'nope'])).out).toBe(
    'ok · 0 moved to nope, 1 refused\n"Billing": refused, no profile "nope" (the profiles: work, default)',
  )
  // Nothing was copied, and no card changed.
  expect(readdirSync(w.work, { recursive: true }).sort()).toEqual(before)
  for (const key of [SID, BUSY, TWIN, BARE, RUNS]) expect(card(box, key)).toMatchObject({ profileDir: w.claude })

  const later = await board(box, ['move', 'Busy', '--profile', 'work', '--when-free'])
  expect(later.code).toBe(0)
  const lines = later.out.split('\n')
  expect(lines[0]).toStartWith('ok · 0 moved to work, 1 once free')
  expect(lines[1]).toMatch(
    /^Busy \(p2\): working; goes to sleep once it is free, then moves to work · cancel: board unschedule [0-9a-f]{6}$/,
  )
  const schedule = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')
  const entries = readdirSync(schedule)
    .filter(n => n.endsWith('.json'))
    .map(n => json(join(schedule, n)))
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ kind: 'sleep', key: BUSY, moveTo: 'work' })
})

/** The record of a move of `key` to the other agent, under way (`more`: kept, in another pane), as board switch writes it. */
const switching = (key: string, more: Partial<MoveRecord> = {}): MoveRecord => ({
  v: 1,
  pid: process.pid,
  at: Date.now(),
  phase: 'starting',
  key,
  name: 'Anna',
  pane: 'p1',
  cwd: '/work/Проект x 50%',
  label: null,
  log: `claude-${key}`,
  source: { agent: 'claude', session: key },
  target: { agent: 'agy', session: '4e5f6071-8293-4b4c-9d5e-f6a7b8c9d0e1' },
  ...more,
})

test('a move to the other agent holds the session or its pane (#1169): board move refuses it in the same words as its card does, nothing copied, put to sleep or scheduled; once that move ended, it moves', async () => {
  const box = await sandbox()
  const w = await world(box, [
    asleep('p1', SID, 'Billing'),
    { id: 'p2', session: BUSY, name: 'Awake', status: 'idle' },
    asleep('p3', TWIN, 'Twin'),
    asleep('p4', BARE, 'Free'),
  ])
  for (const s of [SID, BUSY, TWIN, BARE]) conversation(w, w.claude, s)
  const before = readdirSync(w.work, { recursive: true }).sort()
  const inBox = <T>(fn: () => T): T => {
    const was = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
    try {
      return fn()
    } finally {
      if (was === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = was
    }
  }
  const kept = { pid: 0, ended: Date.now(), kept: { why: 'switch.err.targetUsedKept', at: Date.now() } }
  inBox(() => {
    // A sleeper's move under way; a kept one of a card that is awake; another card's, kept in Twin's pane.
    createMoveRecord(switching(SID, { slept: { hold: 'p1' } }))
    createMoveRecord(switching(BUSY, { ...kept, name: 'Awake', pane: 'p2' }))
    createMoveRecord(switching(RUNS, { ...kept, pane: 'p3' }))
  })
  const why = (name: string, pane: string) => t('switch.err.targetUsedKept', { name, target: 'agy', pane })
  const how = (key: string) => `board switch ${key} --give-up`
  for (const more of [[], ['--when-free']]) {
    const r = await board(box, ['move', 'Billing', 'Awake', 'Twin', '--profile', 'work', ...more])
    expect(r.out.split('\n')).toEqual([
      'ok · 0 moved to work, 3 refused',
      `Billing (p1): refused, ${t('switch.moving', { name: 'Billing' })}`,
      `Awake (p2): refused, ${t('switch.kept', { why: why('Awake', 'p2'), how: how(BUSY) })}`,
      `Twin (p3): refused, ${t('switch.kept', { why: why('Anna', 'p3'), how: how(RUNS) })}`,
    ])
  }
  expect(readdirSync(w.work, { recursive: true }).sort()).toEqual(before)
  for (const key of [SID, BUSY, TWIN]) expect(card(box, key)).toMatchObject({ profileDir: w.claude })
  expect(w.wakeCalls).toEqual([])
  expect(box.calls().filter(c => c[1] === 'prompt' || c[1] === 'run')).toEqual([])
  expect(existsSync(join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule'))).toBe(false)

  // One no move holds goes beside them, and so does one whose move ended.
  inBox(() => dropMoveRecord(SID))
  const r = await board(box, ['move', 'Free', 'Billing', '--profile', 'work'])
  expect(r.out.split('\n')[0]).toBe('ok · 2 moved to work')
})

test('a move to the other agent begun once the session slept (#1169): its profile move stops before the copy', async () => {
  const dir = isolatedHome()
  const profile = (id: string) => ({ id, title: id, dir: join(dir, id), color: '', hidden: false })
  const list = [profile('default'), profile('work')]
  const cwd = join(dir, 'Проект x 50%')
  const project = join(dir, 'default', 'projects', projectFolderName(cwd))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${SID}.jsonl`), '{"type":"user"}\n')
  const deps = {
    profiles: () => ({ list }),
    homes: { forDir: () => ({ liveSessions: () => new Map() }) },
    wake: { sleepers: async () => [], forget: () => {} },
  } as unknown as Deps
  const item = {
    key: SID,
    session: SID,
    name: 'Billing',
    agent: 'claude',
    cwd,
    pane: null,
    sleeping: true,
    profile: 'default',
  } as unknown as Item
  createMoveRecord(switching(SID, { pane: '' }))
  const work = list[1] as (typeof list)[number]
  expect(await moveAsleep(deps, item, work)).toEqual({ ok: false, error: t('switch.moving', { name: 'Billing' }) })
  expect(existsSync(work.dir)).toBe(false)
  dropMoveRecord(SID)
  expect(await moveAsleep(deps, item, work, { home: dir })).toMatchObject({ ok: true })
  expect(existsSync(join(work.dir, 'projects', projectFolderName(cwd), `${SID}.jsonl`))).toBe(true)
})

test('a move cut off after the copy runs again to its end; a half-written transcript is never left', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  const source = conversation(w, w.claude, SID)
  // The first run copied the transcript, then stopped before the card (Ctrl+C, a lock that timed out).
  const project = join(w.work, 'projects', projectFolderName(w.cwd))
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, `${SID}.jsonl`), readFileSync(source))
  const r = await board(box, ['move', 'Billing', '--profile', 'work'])
  expect(r.out).toBe(
    'ok · 1 moved to work\nBilling (p1): moved to work · its conversation was there already, from a move cut off before · folder not trusted in work: Claude will ask once',
  )
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
  expect(existsSync(join(project, SID, 'subagents', 'agent-1.jsonl'))).toBe(true)
  expect(readdirSync(project).filter(n => n.endsWith('.tmp'))).toEqual([])
})

test('the scheduler moves a session once its sleep entry with moveTo finds it asleep', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  conversation(w, w.claude, SID)
  const schedule = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')
  mkdirSync(schedule, { recursive: true })
  const at = Date.now() - 1000
  writeFileSync(
    join(schedule, 'eeee01.json'),
    JSON.stringify({
      id: 'eeee01',
      key: SID,
      name: 'Billing',
      pane: 'p1',
      cwd: w.cwd,
      kind: 'sleep',
      moveTo: 'work',
      idle: true,
      by: 'agent',
      text: '',
      at,
      next: at,
      created: at,
    }),
  )
  const cfg = JSON.parse(
    readFileSync(join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json'), 'utf8'),
  )
  const proc = box.run('scheduler', {
    ...cfg,
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    scheduleTickSec: 0.2,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  const log = join(schedule, 'log.jsonl')
  await until(() => existsSync(log) && readFileSync(log, 'utf8').trim() !== '')
  const run = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0] ?? '{}')
  expect(run).toMatchObject({
    id: 'eeee01',
    kind: 'sleep',
    result: 'sent',
    why: 'moved to work: folder not trusted in work: Claude will ask once',
  })
  expect(existsSync(join(w.work, 'projects', projectFolderName(w.cwd), `${SID}.jsonl`))).toBe(true)
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
})

test('one profile shown: board move has nowhere to go, and nothing changes', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')], { work: false })
  conversation(w, w.claude, SID)
  const r = await board(box, ['move', 'Billing', '--profile', 'default'])
  expect(r.out).toBe(
    'ok · 0 moved to default, 1 refused\n"Billing": refused, a move needs two profiles shown (Settings → Profiles)',
  )
  expect(card(box, SID)).toEqual({
    key: SID,
    name: 'Billing',
    profile: 'default',
    profileDir: w.claude,
    profileWant: 'default',
  })
})

test('moving back and forth: default, work, default, work, the conversation going on in each', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  const inDefault = conversation(w, w.claude, SID)
  const project = (dir: string) => join(dir, 'projects', projectFolderName(w.cwd))
  const inWork = join(project(w.work), `${SID}.jsonl`)
  const line = (n: number) => `${JSON.stringify({ type: 'user', message: `turn ${n}` })}\n`
  const move = async (to: string) => (await board(box, ['move', 'Billing', '--profile', to])).out.split('\n')

  expect((await move('work'))[0]).toBe('ok · 1 moved to work')
  expect(readFileSync(inWork, 'utf8')).toBe(readFileSync(inDefault, 'utf8'))
  // It runs in Work: its transcript goes on, a subagent and an edit with it.
  appendFileSync(inWork, line(1))
  writeFileSync(join(project(w.work), SID, 'subagents', 'agent-2.jsonl'), '{"type":"user"}\n')
  writeFileSync(join(w.work, 'file-history', SID, 'abc@v2'), 'new text')

  // Back to Default: its older copy there is brought up to date, not refused.
  const back = await move('default')
  expect(back[0]).toBe('ok · 1 moved to default')
  expect(back[1]).toStartWith('Billing (p1): moved to default · its older copy in default brought up to date')
  expect(readFileSync(inDefault, 'utf8')).toBe(readFileSync(inWork, 'utf8'))
  expect(existsSync(join(project(w.claude), SID, 'subagents', 'agent-2.jsonl'))).toBe(true)
  expect(readFileSync(join(w.claude, 'file-history', SID, 'abc@v2'), 'utf8')).toBe('new text')
  expect(readFileSync(join(w.claude, 'file-history', SID, 'abc@v1'), 'utf8')).toBe('old text')
  expect(card(box, SID)).toMatchObject({ profile: 'default', profileDir: w.claude })

  // It goes on in Default, then to Work again.
  appendFileSync(inDefault, line(2))
  const again = await move('work')
  expect(again[1]).toStartWith('Billing (p1): moved to work · its older copy in work brought up to date')
  expect(readFileSync(inWork, 'utf8')).toBe(readFileSync(inDefault, 'utf8'))
  expect(readFileSync(inWork, 'utf8').split('\n').filter(Boolean)).toHaveLength(3)
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
  // The originals were never taken away, and no temp file is left.
  expect(existsSync(inDefault)).toBe(true)
  expect(readdirSync(project(w.claude)).filter(n => n.endsWith('.tmp'))).toEqual([])
  expect(readdirSync(project(w.work)).filter(n => n.endsWith('.tmp'))).toEqual([])
})

test('moving back to a copy that went on by itself is still refused, and nothing changes', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  const inDefault = conversation(w, w.claude, SID)
  expect((await board(box, ['move', 'Billing', '--profile', 'work'])).code).toBe(0)
  const inWork = join(w.work, 'projects', projectFolderName(w.cwd), `${SID}.jsonl`)
  appendFileSync(inWork, '{"type":"user","message":"in work"}\n')
  // Default's copy was resumed by hand meanwhile: no longer the start of Work's.
  appendFileSync(inDefault, '{"type":"user","message":"in default"}\n')
  const before = { work: readFileSync(inWork, 'utf8'), default: readFileSync(inDefault, 'utf8') }

  const r = await board(box, ['move', 'Billing', '--profile', 'default'])
  expect(r.out).toBe(
    `ok · 0 moved to default, 1 refused\nBilling (p1): refused, ${w.claude} has a longer or different copy of this conversation (${inDefault})`,
  )
  expect({ work: readFileSync(inWork, 'utf8'), default: readFileSync(inDefault, 'utf8') }).toEqual(before)
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
})

test('a card from before profiles moves from the folder its wake entry names', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing'), asleep('p2', TWIN, 'Twin')], { old: [SID, TWIN] })
  conversation(w, w.claude, SID)
  conversation(w, w.claude, TWIN)
  // Twin's wake entry names no folder either: not known, as before.
  const wake = await fakeWake([asleep('p1', SID, 'Billing'), asleep('p2', TWIN, 'Twin')], { [SID]: w.claude })
  const cfgFile = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(readFileSync(cfgFile, 'utf8')), wakeUrl: wake.url }))

  const r = await board(box, ['move', 'Billing', 'Twin', '--profile', 'work'])
  expect(r.out.split('\n')).toEqual([
    'ok · 1 moved to work, 1 refused',
    'Billing (p1): moved to work · folder not trusted in work: Claude will ask once',
    'Twin (p2): refused, its profile is not known',
  ])
  expect(existsSync(join(w.work, 'projects', projectFolderName(w.cwd), `${SID}.jsonl`))).toBe(true)
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
  expect(card(box, TWIN)).toEqual({ key: TWIN, name: 'Twin' })
})

test('POST /api/move moves as board move does, and only for this page', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  conversation(w, w.claude, SID)
  const cfg = JSON.parse(
    readFileSync(join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json'), 'utf8'),
  )
  const { port: _port, ...rest } = cfg
  const { url } = await serveBoard(box, rest)
  // Fresh herdr data first: a move goes through herdr.
  for (let tries = 0; ((await (await fetch(`${url}/api/board`)).json()) as { stale: boolean }).stale; tries++) {
    if (tries > 200) throw new Error('the board did not refresh')
    await Bun.sleep(25)
  }
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/api/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', ...headers },
      body: JSON.stringify(body),
    }).then(async res => [res.status, await res.json()])

  // Another site's page, or one without the board's header, moves nothing.
  expect(await post({ targets: [SID], profile: 'work' }, { origin: 'https://example.com' })).toEqual([
    403,
    { error: 'origin' },
  ])
  expect(await post({ targets: [SID], profile: 'work' }, { 'x-board': '0' })).toEqual([403, { error: 'header' }])
  expect((await post({ targets: [], profile: 'work' }))[0]).toBe(400)
  expect(card(box, SID)).toMatchObject({ profile: 'default', profileDir: w.claude })

  const [status, body] = await post({ targets: [SID], profile: 'work' })
  expect(status).toBe(200)
  expect(body).toMatchObject({ ok: true, results: [{ target: SID, result: 'moved', key: SID, name: 'Billing' }] })
  expect(card(box, SID)).toMatchObject({ profile: 'work', profileDir: w.work })
  expect(existsSync(join(w.work, 'projects', projectFolderName(w.cwd), `${SID}.jsonl`))).toBe(true)
})

test('a session running in the target profile is not moved there: its copy there is being written', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  conversation(w, w.claude, SID)
  expect((await board(box, ['move', 'Billing', '--profile', 'work'])).code).toBe(0)
  expect((await board(box, ['move', 'Billing', '--profile', 'default'])).code).toBe(0)
  // Resumed by hand in Work meanwhile: its registry there has it running, and its copy there is
  // still the start of this one, so only that it runs keeps the move from replacing it.
  mkdirSync(join(w.work, 'sessions'), { recursive: true })
  writeFileSync(
    join(w.work, 'sessions', '99999.json'),
    JSON.stringify({ sessionId: SID, kind: 'interactive', pid: process.pid, status: 'idle' }),
  )
  const inWork = join(w.work, 'projects', projectFolderName(w.cwd), `${SID}.jsonl`)
  const before = readFileSync(inWork, 'utf8')

  const r = await board(box, ['move', 'Billing', '--profile', 'work'])
  expect(r.out).toBe('ok · 0 moved to work, 1 refused\nBilling (p1): refused, it is running in work')
  expect(readFileSync(inWork, 'utf8')).toBe(before)
  expect(card(box, SID)).toMatchObject({ profile: 'default', profileDir: w.claude })
})

test('a move the files refuse is refused before a running session is put to sleep', async () => {
  const box = await sandbox()
  const w = await world(box, [
    { id: 'p1', session: SID, name: 'Billing', status: 'idle' },
    { id: 'p2', session: BARE, name: 'Bare', status: 'idle' },
  ])
  conversation(w, w.claude, SID)
  // Work has a copy of Billing that went on by itself; Bare has no conversation at all.
  const inWork = conversation(w, w.work, SID)
  appendFileSync(inWork, '{"type":"user","message":"in work"}\n')

  const r = await board(box, ['move', 'Billing', 'Bare', '--profile', 'work'])
  expect(r.out.split('\n')).toEqual([
    'ok · 0 moved to work, 2 refused',
    `Billing (p1): refused, ${w.work} has a longer or different copy of this conversation (${inWork})`,
    `Bare (p2): refused, no conversation ${BARE} in ${w.claude}`,
  ])
  // Neither was put to sleep: herdr-wake was asked for nothing.
  expect(w.wakeCalls).toEqual([])
  for (const key of [SID, BARE]) expect(card(box, key)).toMatchObject({ profileDir: w.claude })
})

test('the trust that goes along is of the project folder, for a session in a subfolder and moved here from another computer (#1448)', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  const source = conversation(w, w.claude, SID)
  writeFileSync(source, `${JSON.stringify({ cwd: box.dir, sessionId: SID })}\n`)
  const web = join(w.cwd, 'web')
  mkdirSync(web)
  herdrWith(box, [asleep('p1', SID, 'Billing')], web)
  const trusted = { projects: { [w.cwd.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }
  writeFileSync(join(w.home, '.claude.json'), JSON.stringify(trusted))
  writeFileSync(join(w.work, '.claude.json'), '{}')

  const r = await board(box, ['move', 'Billing', '--profile', 'work'])
  expect(r).toEqual({ code: 0, out: 'ok · 1 moved to work\nBilling (p1): moved to work · folder trust copied' })
  expect(json(join(w.work, '.claude.json')).projects).toEqual({ [w.cwd]: { hasTrustDialogAccepted: true } })
})

test('board move --profile default carries exact folder trust even when ~/.claude.json trusts a parent folder, and supports --json (#994)', async () => {
  const box = await sandbox()
  const w = await world(box, [asleep('p1', SID, 'Billing')])
  // Put Billing in Work first.
  conversation(w, w.work, SID)
  writeFileSync(
    join(box.cards, `${SID}.json`),
    JSON.stringify({ key: SID, name: 'Billing', profile: 'work', profileDir: w.work }),
  )
  // Work trusts the project folder; Default (~/.claude.json) only trusts the parent box.dir.
  writeFileSync(
    join(w.work, '.claude.json'),
    JSON.stringify({ projects: { [w.cwd.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }),
  )
  writeFileSync(
    join(w.home, '.claude.json'),
    JSON.stringify({ projects: { [box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }),
  )
  // Simulate missing pane cwd so moveAsleep resolves cwd from the copied transcript.
  herdrWith(box, [asleep('p1', SID, 'Billing')], '')

  const r = await board(box, ['move', 'Billing', '--profile', 'default', '--json'])
  expect(r.code).toBe(0)
  const parsed = JSON.parse(r.out)
  expect(parsed).toMatchObject({
    ok: true,
    results: [{ target: 'Billing', result: 'moved', key: SID, notes: ['folder trust copied'] }],
  })
  const defaultState = json(join(w.home, '.claude.json'))
  expect(defaultState.projects).toMatchObject({
    [box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
    [w.cwd]: { hasTrustDialogAccepted: true },
  })
})

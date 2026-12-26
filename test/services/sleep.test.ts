import { onTestFinished, setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { heldEntries } from '../../src/core/archive.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { useLanguage } from '../../src/core/lang.ts'
import { type ScheduleEntry, targetOf } from '../../src/core/schedule-rules.ts'
import type { Item } from '../../src/core/types.ts'
import { entryText } from '../../web/src/models/schedule.ts'
import { unusedPort } from '../support/board-server.ts'
import { limitScreen } from '../support/limit-screen.ts'
import { reservedContinuation } from '../support/reserved-continuation.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

// `board sleep` (and POST /api/sleep): several sessions put to sleep in one go through herdr-wake,
// each one answering how it went; with --when-free the busy ones get a schedule entry of kind
// 'sleep' that the scheduler carries out once they are free. The CLI, the scheduler and the board
// run in child processes against a fake herdr with several panes; herdr-wake is a small HTTP
// server here that turns a pane it puts to sleep into a shell, as the real one does.
// biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
useLanguage('en')
const dirOf = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')

type Stored = Record<string, unknown> & { text: string; next: number }
const read = (box: Sandbox, id: string): Stored | null =>
  existsSync(join(dirOf(box), `${id}.json`)) ? JSON.parse(readFileSync(join(dirOf(box), `${id}.json`), 'utf8')) : null
const stored = (box: Sandbox): Stored[] =>
  existsSync(dirOf(box))
    ? readdirSync(dirOf(box))
        .filter(n => /^[0-9a-f]{6}\.json$/.test(n))
        .map(n => JSON.parse(readFileSync(join(dirOf(box), n), 'utf8')))
    : []
const runs = (box: Sandbox): Record<string, unknown>[] =>
  existsSync(join(dirOf(box), 'log.jsonl'))
    ? readFileSync(join(dirOf(box), 'log.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(l => JSON.parse(l))
    : []
const prompts = (box: Sandbox): string[] =>
  box
    .calls()
    .filter(a => a[1] === 'prompt')
    .map(a => a[3] as string)

/** Claude's input box as `herdr agent read --ansi` shows it; a suggestion is drawn dim. */
const RULE = '─'.repeat(40)
const screen = (typed = '', dim = ''): string =>
  ['● done', RULE, `❯ ${typed}${dim ? `\x1b[2m${dim}\x1b[0m` : ''}`, RULE, '  ⏵⏵ bypass permissions on'].join('\n')

/**
 * A pane: Claude session `session` named `name` in herdr's status, or (status null) the shell left after it exited;
 * `agent` another agent, whose session herdr does not name when `session` is empty.
 */
type Pane = {
  id: string
  session: string
  name: string
  status: string | null
  typed?: string
  agent?: string
  atLimit?: true
}

/** herdr with these panes, each answering `agent get` and `agent read` for itself. */
function herdrWith(box: Sandbox, panes: Pane[]): void {
  const state: Record<string, unknown> = {
    'api snapshot': {
      result: {
        snapshot: {
          panes: panes.map(p =>
            p.status
              ? {
                  pane_id: p.id,
                  agent: p.agent ?? 'claude',
                  ...(p.session && { agent_session: { value: p.session } }),
                  agent_status: p.status,
                  cwd: box.dir,
                  terminal_title_stripped: p.name,
                }
              : { pane_id: p.id, agent: null, cwd: box.dir },
          ),
          tabs: [],
          workspaces: [],
        },
      },
    },
    'agent prompt': { result: {} },
    ...Object.fromEntries(
      panes.map(p => [
        `pane get ${p.id}`,
        {
          result: { pane: { pane_id: p.id, agent: p.agent ?? 'claude', agent_session: { value: p.session } } },
        },
      ]),
    ),
  }
  for (const p of panes) {
    state[`agent get ${p.id}`] = {
      result: {
        agent: p.status
          ? {
              agent: p.agent ?? 'claude',
              agent_status: p.status,
              ...(p.session && { agent_session: { value: p.session } }),
            }
          : null,
      },
    }
    state[`agent read ${p.id}`] = { text: p.atLimit ? limitScreen() : screen(p.typed ?? '', 'try: run the tests') }
  }
  box.state(state)
}

/** Claude's own registry entry for a session: `shell` while a background command runs. */
function registry(box: Sandbox, session: string, status: string, event?: number): void {
  const dir = join(box.env.HOME as string, '.claude', 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${session}.json`),
    JSON.stringify({
      sessionId: session,
      kind: 'interactive',
      pid: process.pid,
      status,
      ...(event && { waitingFor: 'dialog open', statusUpdatedAt: event }),
    }),
  )
}

type WakeAnswer = { ok: boolean; error?: string }

/**
 * herdr-wake over `panes` (kept up to date as it puts them to sleep): /sleep turns the pane into a
 * shell and lists it under /sleeping; `asleep` lists sessions asleep from the start. `sleep`
 * answers instead, when given. `targets` are what /sleep was asked for, in order.
 */
async function fakeWake(
  box: Sandbox,
  panes: Pane[],
  { asleep = [], sleep }: { asleep?: Pane[]; sleep?: () => WakeAnswer } = {},
): Promise<{ url: string; targets: () => string[]; calls: () => string[] }> {
  const sleeping = [...asleep]
  const targets: string[] = []
  const calls: string[] = []
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('content-type', 'application/json')
    if (req.url === '/sleeping')
      return res.end(
        JSON.stringify(
          sleeping.map(p => ({ session: p.session, pane: p.id, name: p.name, slept_at: new Date().toISOString() })),
        ),
      )
    if (req.url === '/status') return res.end('{}')
    calls.push(req.url ?? '')
    if (req.url === '/sleep') {
      const target = String(JSON.parse(body || '{}').target)
      targets.push(target)
      const r = sleep ? sleep() : { ok: true }
      const pane = panes.find(p => p.id === target)
      if (r.ok && pane) {
        pane.status = null
        sleeping.push(pane)
        herdrWith(box, panes)
      }
      return res.end(JSON.stringify(r))
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    targets: () => [...targets],
    calls: () => [...calls],
  }
}

/** The sandbox's board config; port 9 answers nothing, so the CLI never reaches the live board. */
function config(box: Sandbox, extra: Record<string, unknown> = {}): void {
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', port: 9, ...extra }))
}

async function agentCli(box: Sandbox, args: string[], env: Record<string, string> = {}) {
  const out = await box.run('cli', { args, env }).exited
  return { code: out.code, out: `${out.stdout}${out.stderr}`.trim() }
}

async function scheduler(box: Sandbox, cfg: Record<string, unknown> = {}) {
  const proc = box.run('scheduler', {
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    scheduleTickSec: 0.2,
    ...cfg,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  return proc
}

/** A sleep entry for `pane`'s session, due now, as `board sleep --when-free` leaves it. */
function put(box: Sandbox, id: string, pane: Pane): void {
  mkdirSync(dirOf(box), { recursive: true })
  writeFileSync(
    join(dirOf(box), `${id}.json`),
    JSON.stringify({
      id,
      key: pane.session,
      name: pane.name,
      pane: pane.id,
      cwd: '',
      kind: 'sleep',
      idle: true,
      by: 'agent',
      text: '',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
      created: Date.now(),
    }),
  )
}

const pane = (id: string, name: string, status: string | null, typed?: string): Pane => ({
  id,
  session: `s-${id}`,
  name,
  status,
  ...(typed && { typed }),
})

test('board sleep puts every free one to sleep at once and says for each one that stays up why', async () => {
  const box = await sandbox()
  const panes = [
    pane('p1', 'One', 'idle'),
    pane('p2', 'Two', 'working'),
    pane('p4', 'Four', 'idle', 'half a thought'),
    pane('p5', 'Five', 'idle'),
    pane('p6', 'Six', 'blocked'),
    pane('p7', 'Twin', 'idle'),
    pane('p8', 'Twin', 'idle'),
    pane('p9', 'Nine', 'done'),
  ]
  const three = pane('p3', 'Three', null)
  herdrWith(box, [...panes, three])
  registry(box, 's-p5', 'shell')
  const wake = await fakeWake(box, panes, { asleep: [three] })
  config(box, { wakeUrl: wake.url })
  // One by its name and again by its session id, another by its pane.
  const r = await agentCli(box, [
    'sleep',
    'One',
    'p2',
    'three',
    'Four',
    'Five',
    'Six',
    'Twin',
    'nobody',
    'Nine',
    's-p1',
  ])
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.out.split('\n'), [
    'ok · 2 put to sleep, 1 asleep already, 6 kept up · with --when-free the busy ones go to sleep once they are free',
    'One (p1): asleep',
    'Two (p2): kept up, working',
    'Three (p3): asleep already',
    'Four (p4): kept up, unsent text in its input box',
    'Five (p5): kept up, background tasks run',
    'Six (p6): kept up, a dialog waits for an answer',
    '"Twin": fits several sessions (Twin in p7, Twin in p8); give its session id or pane',
    '"nobody": no such session on the board',
    'Nine (p9): asleep',
    'One (p1): asleep',
  ])
  // Once each, only the free ones; nothing scheduled.
  assert.deepEqual(wake.targets().sort(), ['p1', 'p9'])
  assert.deepEqual(stored(box), [])
  assert.deepEqual(prompts(box), [])

  // herdr-wake refusing says so; without it nothing is tried.
  const refusing = await sandbox()
  const lone = [pane('p1', 'One', 'idle')]
  herdrWith(refusing, lone)
  const no = await fakeWake(refusing, lone, { sleep: () => ({ ok: false, error: 'One did not go to sleep' }) })
  config(refusing, { wakeUrl: no.url })
  const kept = await agentCli(refusing, ['sleep', 'One'])
  assert.match(kept.out, /^ok · 0 put to sleep, 1 kept up\nOne \(p1\): kept up, herdr-wake refused: Could not put One/)
  config(refusing, { wakeUrl: 'http://127.0.0.1:9' })
  const down = await agentCli(refusing, ['sleep', 'One'])
  assert.equal(down.code, 1)
  assert.match(
    down.out,
    /needs herdr-wake, which does not answer at http:\/\/127\.0\.0\.1:9 .+; nothing was put to sleep/,
  )
  assert.match((await agentCli(refusing, ['sleep'])).out, /^board: usage: board sleep <id\|name\|pane>/)
  assert.deepEqual(no.targets(), ['p1'])
})

/** One (p1) waits for its usage limit; Two (p2) is the session that asks. */
async function atLimit() {
  const box = await sandbox()
  const one: Pane = { ...pane('p1', 'One', 'idle'), atLimit: true }
  const panes = [one, pane('p2', 'Two', 'working')]
  herdrWith(box, panes)
  const wake = await fakeWake(box, panes)
  config(box, { wakeUrl: wake.url })
  return { box, wake, one, asSession: { HERDR_PANE_ID: 'p2' } }
}

test("another session's sleep leaves one that waits for its usage limit; the user's puts it to sleep", async () => {
  const { box, wake, asSession } = await atLimit()
  const held = await agentCli(box, ['sleep', 'One'], asSession)
  assert.match(held.out, /One \(p1\): kept up, waits for its usage limit/)
  assert.deepEqual(wake.targets(), [])
  const own = await agentCli(box, ['sleep', 'One'])
  assert.match(own.out, /One \(p1\): asleep/)
  assert.deepEqual(wake.targets(), ['p1'])
})

test("a sleep another session queued waits for the usage limit; the user's queued one does not", async () => {
  const { box, wake, asSession } = await atLimit()
  const asked = await agentCli(box, ['sleep', '--when-free', 'One'], asSession)
  assert.match(asked.out, /waits for its usage limit; goes to sleep once it is free/)
  await scheduler(box, { wakeUrl: wake.url })
  await until(() => stored(box)[0]?.why === 'limit')
  assert.deepEqual(wake.targets(), [])

  const user = await atLimit()
  put(user.box, 'abab01', user.one)
  await scheduler(user.box, { wakeUrl: user.wake.url })
  await until(() => user.wake.targets().length === 1)
})

test("another session's archive leaves one that waits for its usage limit; the user's takes it", async () => {
  const { box, asSession } = await atLimit()
  const held = await agentCli(box, ['archive', '--session', 'One'], asSession)
  assert.match(held.out, /One stays on the board: it waits for its usage limit/)
  const own = await agentCli(box, ['archive', '--session', 'One'])
  assert.doesNotMatch(own.out, /usage limit/)
})

test('explicit board sleep cancels Teach auto mode with one Esc', async () => {
  const box = await sandbox()
  const one = pane('p1', 'One', 'idle')
  const panes = [one, pane('p2', 'Neighbor', 'idle')]
  herdrWith(box, panes)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const teach = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
  // biome-ignore lint/suspicious/noThenProperty: fake herdr's response after Esc
  state['agent read p1'] = { text: teach, until: ['agent send-keys'], then: { text: screen() } }
  state['agent send-keys'] = { result: null }
  box.state(state)
  const wake = await fakeWake(box, panes)
  config(box, { wakeUrl: wake.url })

  const r = await agentCli(box, ['sleep', 'One'])
  assert.match(r.out, /One \(p1\): asleep/)
  assert.deepEqual(wake.targets(), ['p1'])
  assert.deepEqual(
    box.calls().filter(a => a[1] === 'send-keys'),
    [['agent', 'send-keys', 'p1', 'esc']],
  )
})

for (const draft of ['', 'unsent after Escape']) {
  test(`the card sleep action ${draft ? 'keeps a draft revealed after Escape' : 'cancels a blocked Claude dialog'}`, async () => {
    const box = await sandbox()
    const one = pane('p1', 'One', 'blocked')
    herdrWith(box, [one])
    const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
    const teach = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
    // biome-ignore lint/suspicious/noThenProperty: fake herdr's response after Esc
    state['agent read p1'] = { text: teach, until: ['agent send-keys'], then: { text: screen(draft) } }
    state['agent send-keys'] = { result: null }
    state['agent get p1'].until = ['agent send-keys']
    // biome-ignore lint/suspicious/noThenProperty: fake herdr's response after Esc
    state['agent get p1'].then = {
      result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: one.session } } },
    }
    box.state(state)
    const wake = await fakeWake(box, [one])
    const port = await unusedPort()
    box.run('server', {
      port,
      language: 'en',
      categories: [{ id: 'other', title: 'Other', color: 'gray' }],
      refreshSec: 3600,
      scheduleTickSec: 3600,
      wakeUrl: wake.url,
    })
    const url = `http://127.0.0.1:${port}`
    await until(async () => {
      try {
        const board = (await (await fetch(`${url}/api/board`)).json()) as { stale?: boolean; items?: Item[] }
        return !board.stale && !!board.items?.some(item => item.session === one.session)
      } catch {
        return false
      }
    })
    const r = await fetch(`${url}/api/session/${one.session}/sleep`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: '{}',
    })
    assert.equal(r.status, draft ? 409 : 200, await r.text())
    assert.deepEqual(wake.targets(), draft ? [] : ['p1'])
    assert.deepEqual(
      box.calls().filter(a => a[1] === 'send-keys'),
      [['agent', 'send-keys', 'p1', 'esc']],
    )
  })
}

test.each(['board sleep', 'board sleep --when-free', 'the card', 'a sleep of its own'] as const)(
  "%s and a thread's --continue that is ready: one asked for by somebody else is not woken again (#1397)",
  async how => {
    const box = await sandbox()
    const one = { ...pane('p1', 'One', 'idle'), session: 'cccccccc-1111-4111-8111-111111111111' }
    herdrWith(box, [one])
    const wake = await fakeWake(box, [one])
    const phase = reservedContinuation(box, one.session)
    const own = how === 'a sleep of its own'
    const cfg = { wakeUrl: wake.url, threads: { cases: true } }
    const card = (): Record<string, unknown> => {
      const path = join(dirOf(box), '..', 'cards', `${one.session}.json`)
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
    }
    if (how === 'the card') {
      const port = await unusedPort()
      box.run('server', {
        port,
        language: 'en',
        categories: [{ id: 'other', title: 'Other', color: 'gray' }],
        refreshSec: 3600,
        scheduleTickSec: 3600,
        ...cfg,
      })
      const url = `http://127.0.0.1:${port}`
      await until(async () => {
        const board = await fetch(`${url}/api/board`)
          .then(r => r.json() as Promise<{ stale?: boolean; items?: Item[] }>)
          .catch(() => null)
        return !!board && !board.stale && !!board.items?.some(i => i.session === one.session)
      })
      const r = await fetch(`${url}/api/session/${one.session}/sleep`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: '{}',
      })
      assert.equal(r.status, 200, await r.text())
    } else if (how === 'board sleep --when-free') {
      // Its sleep and the continuation are due in the same look: the session sleeps first, or its entry holds it.
      put(box, 'aaaaa1', one)
      await scheduler(box, cfg)
      await until(() => wake.targets().length === 1)
    } else {
      config(box, cfg)
      const env = { CLAUDE_CODE_SESSION_ID: one.session, HERDR_PANE_ID: 'p1' }
      const r = await agentCli(box, ['sleep', own ? '--self' : 'One'], own ? env : {})
      assert.match(r.out, /One \(p1\): asleep/)
    }
    assert.deepEqual(wake.targets(), ['p1'])
    // Its own does not hold what is ready: the scheduler wakes it for that, as before.
    if (own) return assert.deepEqual([phase(), card().putToSleep], ['pending', undefined])
    // The next look at the schedule: it is not woken, and nothing is typed.
    if (how !== 'board sleep --when-free') await scheduler(box, cfg)
    await until(() => phase() === 'cancelled' && !stored(box).length)
    assert.deepEqual(wake.calls(), ['/sleep'])
    assert.deepEqual(prompts(box), [])
  },
)

test('scheduled sleep still waits at Teach auto mode without typing', async () => {
  const box = await sandbox()
  const one = pane('p1', 'One', 'idle')
  herdrWith(box, [one])
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const teach = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
  state['agent read p1'] = { text: teach }
  box.state(state)
  const wake = await fakeWake(box, [one])
  put(box, 'eeee03', one)
  await scheduler(box, { wakeUrl: wake.url })
  await until(() => read(box, 'eeee03')?.why === 'dialog')
  assert.deepEqual(wake.targets(), [])
  assert.deepEqual(
    box.calls().filter(a => a[1] === 'send-keys'),
    [],
  )
})

test('board sleep --when-free: the free ones now, the busy ones once they are free; asked again it keeps one entry', async () => {
  const box = await sandbox()
  const panes = [pane('p1', 'One', 'idle'), pane('p2', 'Two', 'working'), pane('p3', 'Lead', 'working')]
  herdrWith(box, panes)
  const wake = await fakeWake(box, panes)
  config(box, { wakeUrl: wake.url })
  const lead = { CLAUDE_CODE_SESSION_ID: 's-p3', HERDR_PANE_ID: 'p3' }
  const r = await agentCli(box, ['sleep', 'One', 'Two', 'nobody', '--when-free'], lead)
  assert.equal(r.code, 0, r.out)
  const [e] = stored(box)
  assert.ok(e)
  assert.deepEqual(
    [e.kind, e.idle, e.by, e.key, e.pane, e.text, e.from, e.self],
    ['sleep', true, 'agent', 's-p2', 'p2', '', { key: 's-p3', name: 'Lead' }, undefined],
  )
  const lines = r.out.split('\n')
  assert.match(lines[0] ?? '', /^ok · 1 put to sleep, 1 once free, 1 kept up · note: no board with the scheduler/)
  assert.deepEqual(lines.slice(1), [
    'One (p1): asleep',
    `Two (p2): working; goes to sleep once it is free · cancel: board unschedule ${e.id}`,
    '"nobody": no such session on the board',
  ])
  assert.deepEqual(wake.targets(), ['p1'])

  const again = await agentCli(box, ['sleep', 'Two', '--when-free'], lead)
  assert.match(
    again.out,
    new RegExp(
      `Two \\(p2\\): working; goes to sleep once it is free \\(asked before\\) · cancel: board unschedule ${e.id}`,
    ),
  )
  assert.equal(stored(box).length, 1)
  const list = await agentCli(box, ['schedule', '--all'])
  assert.match(list.out, new RegExp(`^${e.id} · sleep, asked .+ · once the session is free · Two$`))
})

test('board sleep --self: the session running it, once its turn is over, found as board doing finds it (#130)', async () => {
  const box = await sandbox()
  const panes = [
    pane('p1', 'One', 'idle'),
    pane('p2', 'Two', 'working'),
    pane('p3', 'Lead', 'working'),
    { id: 'p4', session: '', name: 'Pi', status: 'idle', agent: 'pi' },
  ]
  herdrWith(box, panes)
  const wake = await fakeWake(box, panes)
  config(box, { wakeUrl: wake.url })
  // Without --when-free the others are as before (--session's one among them): the free one now, the
  // busy one kept up; itself once it is free, named by a target too but one line, an entry of its own
  // that names no other session as its setter.
  const r = await agentCli(box, ['sleep', 'Two', 'Lead', '--self', '--session', 'One'], {
    CLAUDE_CODE_SESSION_ID: 's-p3',
    HERDR_PANE_ID: 'p3',
  })
  assert.equal(r.code, 0, r.out)
  const [e] = stored(box)
  assert.ok(e)
  assert.deepEqual(
    [e.kind, e.idle, e.by, e.key, e.pane, e.text, e.from, e.self],
    ['sleep', true, 'agent', 's-p3', 'p3', '', undefined, true],
  )
  const lines = r.out.split('\n')
  assert.match(
    lines[0] ?? '',
    /^ok · 1 put to sleep, 1 once free, 1 kept up · with --when-free the busy ones go to sleep once they are free · note: no board with the scheduler/,
  )
  assert.deepEqual(lines.slice(1), [
    'Two (p2): kept up, working',
    'One (p1): asleep',
    `Lead (p3): working; goes to sleep once it is free · cancel: board unschedule ${e.id}`,
  ])
  assert.deepEqual(wake.targets(), ['p1'])

  // From a pane whose session herdr names (no CLAUDE_CODE_SESSION_ID), itself by name too: asked
  // again, one entry, one line, no word about --when-free.
  const again = await agentCli(box, ['sleep', 'Lead', '--self'], { HERDR_PANE_ID: 'p3' })
  assert.equal(again.code, 0, again.out)
  assert.deepEqual(again.out.split('\n').slice(1), [
    `Lead (p3): working; goes to sleep once it is free (asked before) · cancel: board unschedule ${e.id}`,
  ])
  assert.match(again.out, /^ok · 0 put to sleep, 1 once free · note: /)
  assert.equal(stored(box).length, 1)
  assert.equal(stored(box)[0]?.self, true)
  // Another session asks for it too: the one entry is no longer its own (#1397).
  const other = await agentCli(box, ['sleep', 'Lead', '--when-free'], {
    CLAUDE_CODE_SESSION_ID: 's-p2',
    HERDR_PANE_ID: 'p2',
  })
  assert.match(other.out, /goes to sleep once it is free \(asked before\)/)
  assert.deepEqual(
    stored(box).map(x => [x.id, x.self]),
    [[e.id, undefined]],
  )

  // A pane whose agent herdr names no session for (a pane-<id> key): not a Claude session, as when named.
  const pi = await agentCli(box, ['sleep', '--self'], { HERDR_PANE_ID: 'p4' })
  assert.equal(pi.code, 0, pi.out)
  assert.deepEqual(pi.out.split('\n'), [
    'ok · 0 put to sleep, 1 kept up',
    'Pi (p4): kept up, not a Claude session, and herdr-wake puts only those to sleep',
  ])

  // A session id the board does not know: refused, the others named with it left alone too.
  const stranger = await agentCli(box, ['sleep', 'Two', '--self', '--when-free'], { CLAUDE_CODE_SESSION_ID: 's-x' })
  assert.equal(stranger.code, 1)
  assert.match(stranger.out, /board sleep --self: this session \(s-x\) is not on the board; nothing was put to sleep/)
  assert.equal(stored(box).length, 1)

  // Outside a session there is none to put to sleep, and nothing is.
  const none = await agentCli(box, ['sleep', '--self'])
  assert.equal(none.code, 1)
  assert.match(
    none.out,
    /board sleep --self is for the session running it, and this is none: .+; nothing was put to sleep/,
  )
  assert.deepEqual(wake.targets(), ['p1'])
  assert.equal(stored(box).length, 1)
  // The word is sleep's only: in another command's text it stays.
  const doing = await agentCli(box, ['doing', 'try', '--self'], { CLAUDE_CODE_SESSION_ID: 's-p3' })
  assert.match(doing.out, /doing: try --self$/)
})

test('the scheduler puts a busy one to sleep once it is free, and nothing more: no wake, nothing typed', async () => {
  const box = await sandbox()
  const two = pane('p2', 'Two', 'working')
  herdrWith(box, [two])
  const wake = await fakeWake(box, [two])
  put(box, 'cccc01', two)
  await scheduler(box, { wakeUrl: wake.url })
  await until(() => read(box, 'cccc01')?.why === 'busy')
  // Its turn is over, but the user started typing.
  two.status = 'idle'
  two.typed = 'half a thought'
  herdrWith(box, [two])
  await until(() => read(box, 'cccc01')?.why === 'draft')
  assert.deepEqual(wake.calls(), [])
  two.typed = ''
  herdrWith(box, [two])
  await until(() => runs(box).length === 1)
  assert.deepEqual(wake.calls(), ['/sleep'])
  assert.equal(read(box, 'cccc01'), null)
  const [run] = runs(box)
  assert.deepEqual([run?.result, run?.kind, run?.key], ['sent', 'sleep', 's-p2'])
  assert.deepEqual(prompts(box), [])
})

test('a sleep herdr-wake keeps refusing is given up after three tries, in the log only', async () => {
  const box = await sandbox()
  const one = pane('p1', 'One', 'idle')
  herdrWith(box, [one])
  const wake = await fakeWake(box, [one], { sleep: () => ({ ok: false, error: 'One did not go to sleep' }) })
  put(box, 'dddd01', one)
  await scheduler(box, { wakeUrl: wake.url })
  await until(() => runs(box).length === 1)
  assert.deepEqual(wake.calls(), ['/sleep', '/sleep', '/sleep'])
  assert.equal(read(box, 'dddd01'), null)
  const [run] = runs(box)
  assert.deepEqual([run?.result, run?.kind], ['failed', 'sleep'])
  assert.match(String(run?.why), /^Could not put One to sleep: it stayed up/)
  assert.deepEqual(prompts(box), [])
})

test('POST /api/sleep does the same for agents that speak to the board', async () => {
  const box = await sandbox()
  const panes = [pane('p1', 'One', 'idle'), pane('p2', 'Two', 'working'), pane('p3', 'Teach', 'blocked')]
  herdrWith(box, panes)
  const wake = await fakeWake(box, panes)
  const port = await unusedPort()
  box.run('server', {
    port,
    language: 'en',
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    refreshSec: 3600,
    scheduleTickSec: 3600,
    wakeUrl: wake.url,
  })
  const url = `http://127.0.0.1:${port}`
  // Actions through herdr wait for the board's first refresh.
  for (const deadline = Date.now() + 8000; ; await new Promise(resolve => setTimeout(resolve, 100))) {
    try {
      const b = (await (await fetch(`${url}/api/board`)).json()) as { stale?: boolean; items?: unknown[] }
      if (!b.stale && b.items?.length) break
    } catch {}
    if (Date.now() > deadline) throw new Error('the board did not come up')
  }
  const post = (body: unknown, headers: Record<string, string> = { 'x-board': '1' }, path = '/api/sleep') =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  assert.equal((await post({ targets: ['One'] }, {})).status, 403)
  assert.equal((await post({ targets: [] })).status, 400)
  const r = await post({ targets: ['One', 'Two', 'nobody'], whenFree: true })
  const body = (await r.json()) as { ok: boolean; results: Record<string, unknown>[] }
  assert.equal(r.status, 200, JSON.stringify(body))
  const id = String(stored(box)[0]?.id)
  assert.deepEqual(body.results, [
    { target: 'One', key: 's-p1', name: 'One', pane: 'p1', result: 'asleep' },
    { target: 'Two', key: 's-p2', name: 'Two', pane: 'p2', result: 'scheduled', why: 'busy', id, again: false },
    { target: 'nobody', result: 'kept', why: 'unknown' },
  ])
  assert.deepEqual(wake.targets(), ['p1'])
  // A sleep always waits until the session is free.
  assert.equal((await post({ op: 'mode', id, idle: false }, undefined, '/api/schedule')).status, 400)
  assert.equal(read(box, id)?.idle, true)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const teach = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
  // biome-ignore lint/suspicious/noThenProperty: fake herdr's response after Esc
  state['agent read p3'] = { text: teach, until: ['agent send-keys'], then: { text: screen() } }
  state['agent send-keys'] = { result: null }
  state['agent get p3'].until = ['agent send-keys']
  // biome-ignore lint/suspicious/noThenProperty: fake herdr's response after Esc
  state['agent get p3'].then = {
    result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: 's-p3' } } },
  }
  box.state(state)
  const implicit = await (await post({ targets: ['Teach'] })).json()
  assert.equal(implicit.results[0].result, 'kept')
  assert.deepEqual(
    box.calls().filter(a => a[1] === 'send-keys'),
    [],
  )
  const explicit = await (await post({ targets: ['Teach'], explicit: true })).json()
  assert.equal(explicit.results[0].result, 'asleep')
  assert.deepEqual(
    box.calls().filter(a => a[1] === 'send-keys'),
    [['agent', 'send-keys', 'p3', 'esc']],
  )
})

test('a sleep is for its own session only, does not wait in the archive with it, and reads as one on the page', () => {
  const t = translator('en')
  const entry: ScheduleEntry = { id: 'eeee01', key: 's1', kind: 'sleep', next: 0, text: '', pane: 'p1', cwd: '/w' }
  // The session after /clear in that pane, in the same profile: a reminder follows it there, a sleep does not.
  const next = { key: 's2', session: 's2', pane: 'p1', cwd: '/w' } as Item
  const { kind, ...reminder } = entry
  assert.equal(targetOf(reminder, [next], () => 'default').item?.key, 's2')
  assert.deepEqual(
    targetOf(entry, [next], () => 'default'),
    {},
  )
  assert.deepEqual(
    heldEntries([entry, { ...reminder, id: 'eeee02' }], 's1').map(e => e.id),
    ['eeee02'],
  )
  assert.equal(entryText(entry, t), 'Put to sleep once free')
})

// Case files (#488): board sleep --self adds the nudge board wait and board done add, for a case
// the session holds with no state yet; with case files off its line is what it was.
test('board sleep --self: the nudge for a case it holds with no state; with case files off, the line as it was', async () => {
  const box = await sandbox()
  const panes = [pane('p3', 'Lead', 'working')]
  herdrWith(box, panes)
  const wake = await fakeWake(box, panes)
  config(box, { wakeUrl: wake.url, threads: { cases: true } })
  const made = await agentCli(box, ['thread', 'new', '--lane', 'atlas', '--ref', 'ABC-12', '--to', 's-p3', 'Import'])
  assert.match(made.out, /^ok · atlas-1 · doing/)
  const lead = { CLAUDE_CODE_SESSION_ID: 's-p3', HERDR_PANE_ID: 'p3' }
  const r = await agentCli(box, ['sleep', '--self'], lead)
  assert.equal(r.code, 0, r.out)
  const [first] = r.out.split('\n')
  assert.match(
    first ?? '',
    / · atlas-1: no state yet: board thread post atlas-1 --state "<where it stands, what next, what it waits on>"$/,
  )
  config(box, { wakeUrl: wake.url, threads: true })
  const plain = await agentCli(box, ['sleep', '--self'], lead)
  assert.equal(plain.code, 0, plain.out)
  assert.equal(plain.out.split('\n')[0], (first ?? '').replace(/ · atlas-1: no state yet: .*$/, ''))
})

const nativeTeach = `\x1b[1mTeach auto mode about your environment?\x1b[0m

Claude Code reads this project, your recent Claude sessions, and optionally your shell history and other
repositories. Claude analyzes this data and customizes auto mode to make better decisions.

  How you use Claude here     Mixed
❯ Also scan shell history     on
  Also scan your other repos  off

  Continue

\x1b[3m↑/↓ to navigate · Space to toggle · Esc to cancel\x1b[0m`

test('Board automatically cancels Teach once on a local done Claude pane', async () => {
  const box = await sandbox()
  const panes = [pane('p1', 'One', 'done'), pane('p2', 'Neighbor', 'working')]
  herdrWith(box, panes)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  for (const p of [
    state['api snapshot'].result.snapshot.panes[0],
    state['pane get p1'].result.pane,
    state['agent get p1'].result.agent,
  ]) {
    p.terminal_id = 'term1'
    p.agent_status = 'done'
  }
  registry(box, 's-p1', 'waiting', 101)
  state['agent read p1'] = {
    text: `${Array.from({ length: 29 }, (_, i) => `output ${i}`).join('\n')}\n${nativeTeach}`,
  }
  state['agent send-keys'] = { result: null }
  box.state(state)
  const wake = await fakeWake(box, panes)
  const snapshots = () => box.calls().filter(a => a[1] === 'snapshot').length
  const keys = () => box.calls().filter(a => a[1] === 'send-keys')
  const port = await unusedPort()
  box.run('server', {
    port,
    language: 'en',
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    refreshSec: 1,
    wakeUrl: wake.url,
  })
  await until(() => keys().length === 1)
  const first = snapshots()
  await until(() => snapshots() >= first + 3)
  assert.deepEqual(keys(), [['agent', 'send-keys', 'p1', 'esc']])
  assert.equal(box.calls().filter(a => a[1] === 'read' && a[2] === 'p1').length, 5)
  const board = (await (await fetch(`http://127.0.0.1:${port}/api/board`)).json()) as { items: Item[] }
  assert.equal(board.items.find(i => i.pane === 'p1')?.question, 'Teach auto mode about your environment?')
  const live = state['api snapshot'].result.snapshot.panes[0]
  live.agent_status = 'idle'
  state['pane get p1'].result.pane.agent_status = 'idle'
  state['agent get p1'].result.agent.agent_status = 'idle'
  box.state(state)
  const before = snapshots()
  await until(() => snapshots() >= before + 2)
  assert.equal(keys().length, 1)
  const root = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const file = join(root, readdirSync(root).find(f => f.startsWith('teach-') && f.endsWith('.json')) ?? 'missing')
  const attempt = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(attempt.event, 101)
  registry(box, 's-p1', 'waiting', 102)
  await until(() => snapshots() >= before + 4)
  assert.equal(keys().length, 1)
  writeFileSync(file, JSON.stringify({ ...attempt, at: Date.now() - 190000 }))
  live.agent_status = 'working'
  state['agent read p1'].text = screen()
  box.state(state)
  await until(() => snapshots() >= before + 6)
  registry(box, 's-p1', 'waiting', 103)
  live.agent_status = 'idle'
  state['agent read p1'].text = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
  box.state(state)
  await until(() => keys().length === 2)
  assert.deepEqual(keys(), Array(2).fill(['agent', 'send-keys', 'p1', 'esc']))
  assert.deepEqual(wake.targets(), [])
})

test('automatic Teach refuses ambiguous, busy, quoted and stale panes', async () => {
  const box = await sandbox()
  const cases = [
    'quote',
    'styledQuote',
    'styledDraft',
    'styledHistory',
    'plainTitle',
    'plainFooter',
    'lateSid',
    'lateTerminal',
    'draft',
    'history',
    'sid',
    'terminal',
    'working',
    'other',
    'missing',
    'codex',
    'busy',
    'duplicate',
    'duplicate2',
  ]
  const panes = cases.map(id => pane(id, id, 'blocked'))
  herdrWith(box, panes)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  const teach = readFileSync(new URL('../support/screens/teach-auto-mode.txt', import.meta.url), 'utf8')
  for (const p of state['api snapshot'].result.snapshot.panes) {
    const id = p.pane_id
    const live = state[`pane get ${id}`].result.pane
    const agent = state[`agent get ${id}`].result.agent
    live.agent_status = 'blocked'
    if (id !== 'missing') p.terminal_id = live.terminal_id = agent.terminal_id = `term-${id}`
    if (id === 'lateSid' || id === 'lateTerminal') {
      const key = id === 'lateSid' ? 'agent get lateSid' : 'pane get lateTerminal'
      const original = state[key]
      const changed = structuredClone(original)
      if (id === 'lateSid') changed.result.agent.agent_session.value = 'changed'
      else changed.result.pane.terminal_id = 'replacement'
      state[key] = { seq: [original, original, changed] }
    }
    if (id === 'sid') agent.agent_session.value = 'changed'
    if (id === 'terminal') live.terminal_id = 'changed'
    if (id === 'working') agent.agent_status = 'working'
    if (id === 'codex') p.agent = 'codex'
    if (id === 'duplicate2') p.agent_session.value = 's-duplicate'
    registry(box, p.agent_session.value, id === 'busy' ? 'busy' : 'waiting', 101)
    state[`agent read ${id}`].text =
      id === 'quote'
        ? `Example:\n${teach}`
        : id === 'draft'
          ? `${screen('unfinished')}\n${teach}`
          : id === 'history'
            ? teach + screen()
            : id === 'other'
              ? teach.replace('Continue', 'Approve')
              : teach
    const read = state[`agent read ${id}`]
    if (id === 'styledQuote') read.text = `> quoted example\n${nativeTeach}`
    if (id === 'styledDraft') read.text = `${screen('unfinished')}\noutput\n${nativeTeach}`
    if (id === 'styledHistory') read.text = nativeTeach + screen()
    if (id === 'plainTitle') read.text = `output\n${nativeTeach.replace('\x1b[1m', '')}`
    if (id === 'plainFooter') read.text = `output\n${nativeTeach.replace('\x1b[3m', '')}`
  }
  box.state(state)
  const wake = await fakeWake(box, panes)
  box.run('server', {
    port: await unusedPort(),
    language: 'en',
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    refreshSec: 1,
    wakeUrl: wake.url,
  })
  await until(() => box.calls().filter(a => a[1] === 'snapshot').length >= 3)
  for (const id of ['lateSid', 'lateTerminal']) {
    const calls = box.calls().filter(a => a[2] === id)
    assert.equal(calls.filter(a => a[1] === 'read').length, 4)
    assert.equal(calls.filter(a => a[0] === 'pane' && a[1] === 'get').length, 3)
    assert.equal(calls.at(-1)?.[1], 'get')
  }
  assert.ok(box.calls().some(a => a[1] === 'read' && a[2] === 'quote'))
  // None of these is read for Teach. A blocked Codex is only looked at for its own update question (#1342).
  const update = 'agent read codex --source visible --ansi'
  assert.deepEqual(
    box
      .calls()
      .filter(a => a[1] === 'read' && ['busy', 'missing', 'codex', 'duplicate', 'duplicate2'].includes(a[2] ?? ''))
      .filter(a => a.join(' ') !== update),
    [],
  )
  assert.deepEqual(
    box.calls().filter(a => a[1] === 'send-keys'),
    [],
  )
})

test('autoCancelTeach false leaves even a native dialog event unread', async () => {
  const box = await sandbox()
  const panes = [pane('p1', 'One', 'idle')]
  herdrWith(box, panes)
  registry(box, 's-p1', 'waiting', 101)
  const state = JSON.parse(readFileSync(box.env.FAKE_HERDR_STATE as string, 'utf8'))
  state['api snapshot'].result.snapshot.panes[0].terminal_id = 'term1'
  box.state(state)
  const wake = await fakeWake(box, panes)
  box.run('server', {
    port: await unusedPort(),
    language: 'en',
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    autoCancelTeach: false,
    refreshSec: 1,
    wakeUrl: wake.url,
  })
  await until(() => box.calls().filter(a => a[1] === 'snapshot').length >= 2)
  assert.ok(!box.calls().some(a => a[1] === 'read' || a[1] === 'send-keys'))
})

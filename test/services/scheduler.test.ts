import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import type { NewEntry } from '../../src/adapters/schedule-store.ts'
import { getThread } from '../../src/adapters/work-thread-store.ts'
import { messageEntry, targetsOf } from '../../src/core/agent-send.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { clockIn, localZone } from '../../src/core/time.ts'
import { type Party, type ThreadHead, type ThreadsConfig, threadsConfig } from '../../src/core/work-threads.ts'
import { newThread, postEntry } from '../../src/services/work-threads.ts'
import { limitScreen } from '../support/limit-screen.ts'
import { reservedContinuation } from '../support/reserved-continuation.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'

setDefaultTimeout(15_000)

// The scheduler runs in a child process against a fake herdr: entries are files in the sandbox's
// schedule folder, the session's prompt is a logged `herdr agent prompt` call.
const HOUR = 3600e3
const dirOf = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/schedule')

type Stored = Record<string, unknown> & { why?: string; pendingSince?: number; claim?: unknown; next: number }

function put(box: Sandbox, entry: Record<string, unknown>): void {
  mkdirSync(dirOf(box), { recursive: true })
  writeFileSync(
    join(dirOf(box), `${entry.id}.json`),
    JSON.stringify({ key: 's1', name: 'Test', created: Date.now(), ...entry }),
  )
}
const read = (box: Sandbox, id: string): Stored | null =>
  existsSync(join(dirOf(box), `${id}.json`)) ? JSON.parse(readFileSync(join(dirOf(box), `${id}.json`), 'utf8')) : null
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
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
/** The start of the current minute: an entry due then is not late (that takes two minutes). */
const thisMinute = (): number => Math.floor(Date.now() / 60_000) * 60_000

/** Claude's input box as `herdr agent read --ansi` shows it; a suggestion is drawn dim. */
const RULE = '─'.repeat(40)
const screen = (typed = '', dim = ''): string =>
  ['● done', RULE, `❯ ${typed}${dim ? `\x1b[2m${dim}\x1b[0m` : ''}`, RULE, '  ⏵⏵ bypass permissions on'].join('\n')

/** herdr with one Claude session s1 in pane p1. */
function herdrWith(box: Sandbox, status: string, extra: Record<string, unknown> = {}): void {
  const snapshot = {
    panes: [{ pane_id: 'p1', agent: 'claude', agent_session: { value: 's1' }, agent_status: status, cwd: box.dir }],
    tabs: [],
    workspaces: [],
  }
  box.state({
    'api snapshot': { result: { snapshot } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: 's1' } } } },
    'agent read': { text: screen('', 'try: run the tests') },
    'agent prompt': { result: {} },
    ...extra,
  })
}

async function scheduler(box: Sandbox, cfg: Record<string, unknown> = {}) {
  const proc = box.run('scheduler', {
    categories: [{ id: 'other', title: 'Other', color: 'gray' }],
    wakeUrl: null,
    scheduleTickSec: 0.2,
    ...cfg,
  })
  await until(() => proc.messages.some(m => (m as { ready?: boolean }).ready))
  return proc
}

/** Two idle sessions s1 (pane p1) and another (pane p2). */
function twoSessions(box: Sandbox, other: string): void {
  const snapshot = {
    panes: ['s1', other].map((s, i) => ({
      pane_id: `p${i + 1}`,
      agent: 'claude',
      agent_session: { value: s },
      agent_status: 'idle',
    })),
    tabs: [],
    workspaces: [],
  }
  box.state({
    'api snapshot': { result: { snapshot } },
    'agent get p1': { result: { agent: { agent_status: 'idle', agent_session: { value: 's1' } } } },
    'agent get p2': { result: { agent: { agent_status: 'idle', agent_session: { value: other } } } },
    'agent read': { text: screen() },
    'agent prompt': { result: {} },
  })
}

describe('startScheduler', () => {
  test('#1747 holds a blocked recipient past expiry without forwarding or mutating text', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const next = Date.now() - 1000
    put(box, { id: 'aaaaa1', text: 'private', at: next, next, waited: HOUR, laneRoute: { lane: 'other' } })
    await scheduler(box, { codexOnly: {}, scheduleWaitMin: 1 })
    await until(() => read(box, 'aaaaa1')?.why?.includes('Codex') === true)
    expect(read(box, 'aaaaa1')).toMatchObject({ key: 's1', text: 'private', next })
    expect(prompts(box)).toEqual([])
    expect(runs(box)).toEqual([])
  })

  test('a due reminder goes into an idle session, then it is gone and logged', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    put(box, { id: 'aaaaa1', text: 'check the CI run', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box)
    await until(() => prompts(box).length === 1 && runs(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] check the CI run'])
    assert.equal(read(box, 'aaaaa1'), null)
    assert.equal(runs(box)[0]?.result, 'sent')
  })

  test('a message or a reminder written right after a look at the schedule goes at the next one (#1450)', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    // As every program of the board writes an entry: a file beside it, renamed over it.
    const replace = (entry: Record<string, unknown>): void => {
      put(box, { ...entry, id: 'write' })
      const text = JSON.stringify({ ...JSON.parse(readFileSync(join(dirOf(box), 'write.json'), 'utf8')), id: entry.id })
      writeFileSync(join(dirOf(box), 'write.tmp'), text)
      rmSync(join(dirOf(box), 'write.json'))
      renameSync(join(dirOf(box), 'write.tmp'), join(dirOf(box), `${entry.id}.json`))
    }
    const later = Date.now() + HOUR
    replace({ id: 'aaaab0', text: 'moved up', at: later, next: later })
    await scheduler(box)
    for (let i = 1; i <= 3; i++) {
      await sleep(250) // a look that finds nothing due
      const from = { key: 's2', name: 'Sender' }
      replace({ id: `aaaab${i}`, text: `message ${i}`, from, at: Date.now(), next: Date.now() })
      await until(() => prompts(box).length === i, 5000)
      assert.match(prompts(box)[i - 1] ?? '', new RegExp(`message ${i}$`))
    }
    replace({ id: 'aaaab0', text: 'moved up', at: Date.now(), next: Date.now() })
    await until(() => prompts(box).length === 4, 5000)
    assert.equal(prompts(box)[3], '[board reminder] moved up')
  })

  test.each(['', 'half a sentence'])(
    'a local Claude Code continuation is typed once, into an empty box only (typed: "%s")',
    async typed => {
      const box = await sandbox()
      const sid = 'cccccccc-1111-4111-8111-111111111111'
      const agent = { agent: 'claude', agent_status: 'idle', agent_session: { value: sid } }
      herdrWith(box, 'idle', {
        'api snapshot': {
          result: { snapshot: { panes: [{ pane_id: 'p1', ...agent, cwd: box.dir }], tabs: [], workspaces: [] } },
        },
        'agent get': { result: { agent } },
        'agent read': { text: screen(typed) },
      })
      reservedContinuation(box, sid)
      await scheduler(box, { threads: { cases: true } })
      if (typed) {
        await until(() => box.calls().some(a => a[0] === 'agent' && a[1] === 'read'))
        await sleep(1000)
        expect(prompts(box)).toHaveLength(0)
      } else {
        await until(() => prompts(box).length === 1)
        await sleep(1000)
        expect(prompts(box)).toHaveLength(1)
        expect(prompts(box)[0]).toStartWith('[board reminder; thread continuation] ')
      }
    },
  )

  test.each(['its background task runs', 'it ended with a question', 'somebody else is to put it to sleep'] as const)(
    'a Claude Code continuation is held while %s, and goes once that is over (#1397)',
    async held => {
      const box = await sandbox()
      const sid = 'cccccccc-1111-4111-8111-111111111111'
      const asleep = held === 'somebody else is to put it to sleep'
      const task = held === 'its background task runs'
      const agent = { agent: 'claude', agent_status: 'idle', agent_session: { value: sid } }
      herdrWith(box, 'idle', {
        'api snapshot': {
          result: { snapshot: { panes: [{ pane_id: 'p1', ...agent, cwd: box.dir }], tabs: [], workspaces: [] } },
        },
        'agent get': { result: { agent } },
      })
      const claude = join(box.env.HOME as string, '.claude')
      const registry = (status: string): void =>
        writeFileSync(
          join(claude, 'sessions', `${sid}.json`),
          JSON.stringify({ sessionId: sid, kind: 'interactive', pid: process.pid, status }),
        )
      mkdirSync(join(claude, 'sessions'), { recursive: true })
      registry(task ? 'shell' : 'idle')
      const question = 'Nine are checked. Should I send the old ones too?'
      const project = join(claude, 'projects', projectFolderName(box.dir))
      mkdirSync(project, { recursive: true })
      const line = (type: 'user' | 'assistant', content: unknown): string =>
        JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content } })
      writeFileSync(
        join(project, `${sid}.jsonl`),
        `${line('user', 'Send 100')}\n${line('assistant', [{ type: 'text', text: held.includes('question') ? question : 'The build runs.' }])}\n`,
      )
      const phase = reservedContinuation(box, sid)
      // The sleep itself is tried again later, as after a refusal of herdr-wake.
      const lead = { by: 'agent', from: { key: 's-lead', name: 'Lead' }, at: Date.now(), next: Date.now() + HOUR }
      if (asleep) put(box, { id: 'aaaaa1', key: sid, kind: 'sleep', idle: true, text: '', ...lead })
      const entry = (): Stored | undefined =>
        readdirSync(dirOf(box))
          .filter(f => /^[0-9a-f]{6}\.json$/.test(f))
          .map(f => read(box, f.slice(0, 6)))
          .find((e): e is Stored => e?.kind === 'thread-continuation')
      await scheduler(box, { threads: { cases: true } })
      await until(() => entry()?.why === (asleep ? 'sleep' : task ? 'tasks' : 'question'))
      await sleep(600)
      expect(prompts(box)).toHaveLength(0)
      expect(phase()).toBe('queued')
      // The sleep is taken back; the task ends without a turn of its own; the owner takes the question off on the card.
      if (asleep) rmSync(join(dirOf(box), 'aaaaa1.json'))
      else if (task) registry('idle')
      else {
        const cards = join(dirOf(box), '..', 'cards')
        mkdirSync(cards, { recursive: true })
        writeFileSync(join(cards, `${sid}.json`), JSON.stringify({ dismissed: question }))
      }
      await until(() => prompts(box).length === 1)
      expect(prompts(box)[0]).toStartWith('[board reminder; thread continuation] ')
    },
  )

  test('continuation recovery failure leaves an ordinary reminder deliverable', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    put(box, { id: 'aaaaa7', text: 'ordinary reminder', next: Date.now() - 1000 })
    const db = openDb({ path: join(dirOf(box), '..', 'board.db') })
    assert.ok(db)
    db.db.exec('DROP TABLE thread_continuations')
    db.close()
    await scheduler(box, { threads: true })
    await until(() => prompts(box).length === 1 && runs(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] ordinary reminder'])
    assert.equal(runs(box)[0]?.result, 'sent')
  })

  test('after the board was off: a one-off says how late, a cron entry runs once for all it missed', async () => {
    const box = await sandbox()
    const top = new Date()
    top.setMinutes(0, 0, 0)
    put(box, { id: 'bbbbb1', text: 'late one', at: Date.now() - 3 * HOUR, next: Date.now() - 3 * HOUR })
    put(box, { id: 'bbbbb2', key: 's2', text: 'hourly', cron: '0 * * * *', next: top.getTime() - 3 * HOUR })
    twoSessions(box, 's2')
    await scheduler(box)
    await until(() => prompts(box).length === 2 && runs(box).length === 2)
    const [late] = prompts(box).filter(p => p.endsWith('late one'))
    expect(late).toMatch(/^\[board reminder; 3 h late, due .+\] late one$/)
    const [hourly] = prompts(box).filter(p => p.endsWith('hourly'))
    expect(hourly).toMatch(/^\[board schedule bbbbb2: 0 \* \* \* \*; 4 runs since .+, sent once\] hourly$/)
    const cron = read(box, 'bbbbb2')
    assert.ok(cron && cron.next > Date.now())
    assert.equal(cron.runs, 1)
    assert.equal(cron.claim, undefined)
  })

  test("#806 a cron entry's next run is on the owner's clock (time.zone); without one, on this computer's", async () => {
    const other = localZone() === 'Pacific/Kiritimati' ? 'Asia/Yerevan' : 'Pacific/Kiritimati'
    const zoned = await sandbox()
    herdrWith(zoned, 'idle')
    put(zoned, { id: 'dddd01', text: 'monitor', cron: '57 7 * * *', next: thisMinute() })
    await scheduler(zoned, { time: { zone: other } })
    await until(() => runs(zoned).length === 1)
    const z = read(zoned, 'dddd01')
    assert.ok(z && z.next > Date.now())
    assert.deepEqual(clockIn(z.next, other), [7, 57, 0])

    const plain = await sandbox()
    herdrWith(plain, 'idle')
    put(plain, { id: 'dddd02', text: 'monitor', cron: '57 7 * * *', next: thisMinute() })
    await scheduler(plain)
    await until(() => runs(plain).length === 1)
    const p = read(plain, 'dddd02')
    assert.ok(p && p.next > Date.now())
    assert.deepEqual([new Date(p.next).getHours(), new Date(p.next).getMinutes()], [7, 57])
  })

  test('on time, a working session gets it queued into its turn; a dialog and a draft still hold it', async () => {
    const box = await sandbox()
    herdrWith(box, 'working')
    put(box, { id: 'cdcd01', text: 'mid-turn', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box)
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] mid-turn'])

    const dialog = await sandbox()
    herdrWith(dialog, 'blocked')
    put(dialog, { id: 'cdcd02', text: 'not into a dialog', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(dialog)
    await until(() => read(dialog, 'cdcd02')?.why === 'dialog')

    const draft = await sandbox()
    herdrWith(draft, 'working', { 'agent read': { text: screen('the user types') } })
    put(draft, { id: 'cdcd03', text: 'not over a draft', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(draft)
    await until(() => read(draft, 'cdcd03')?.why === 'draft')
    await sleep(400)
    assert.deepEqual([...prompts(dialog), ...prompts(draft)], [])
  })

  test('#1677 a message from another session goes into the running turn as a plain reminder does', async () => {
    const box = await sandbox()
    herdrWith(box, 'working')
    const [target] = targetsOf([{ key: 's1', name: 'Test', agent: 'claude', status: 'working', pane: 'p1' }])
    assert.ok(target)
    const said = messageEntry(target, 'the build is red', { key: 'pane-m', name: 'atlas' }, Date.now())
    put(box, { id: 'cdcd04', ...said })
    await scheduler(box)
    await until(() => prompts(box).length === 1)
    assert.match(prompts(box)[0] ?? '', /^\[board reminder from atlas; answer with board send .*\] the build is red$/)
  })

  test("a Codex session: a reminder is not typed over a draft in its composer; Claude's screen read stays Claude's", async () => {
    const sid = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const codexHerdr = (box: Sandbox, status: string, text: string): void => {
      const snapshot = {
        panes: [{ pane_id: 'p1', agent: 'codex', agent_session: { value: sid }, agent_status: status, cwd: box.dir }],
        tabs: [],
        workspaces: [],
      }
      box.state({
        'api snapshot': { result: { snapshot } },
        'agent get': { result: { agent: { agent: 'codex', agent_status: status, agent_session: { value: sid } } } },
        'agent read': { text },
        'agent prompt': { result: {} },
      })
    }
    const free = await sandbox()
    codexHerdr(free, 'idle', '\x1b[1m›\x1b[22m \x1b[2mAsk Codex to do anything\x1b[0m\n \x1b[2m? for shortcuts\x1b[0m')
    put(free, {
      id: 'cdcd11',
      key: sid,
      text: 'into the empty composer',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    await scheduler(free)
    await until(() => String(read(free, 'cdcd11')?.why).includes('journal'))
    assert.deepEqual(prompts(free), [])

    const draft = await sandbox()
    codexHerdr(draft, 'working', '\x1b[1m›\x1b[22m the user types\n \x1b[2m? for shortcuts\x1b[0m')
    put(draft, { id: 'cdcd12', key: sid, text: 'not over a draft', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(draft)
    await until(() => read(draft, 'cdcd12')?.why === 'draft')
    await sleep(400)
    assert.deepEqual(prompts(draft), [])
  })

  test('a Codex pane resumed with `codex resume <id>` that shows a startup dialog, idle to herdr: the entry waits (#1367)', async () => {
    const sid = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const box = await sandbox()
    const pane = { pane_id: 'p1', terminal_id: 'term1', agent: 'codex', agent_status: 'idle', cwd: box.dir }
    const argv = ['codex', 'resume', sid]
    box.state({
      'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
      'agent get': { result: { agent: pane } },
      'pane process-info': {
        result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv }] } },
      },
      'agent read': { text: '› 1. Yes, continue\n  2. No, quit\n\n  Press enter to continue' },
      'agent prompt': { result: {} },
    })
    put(box, { id: 'cdcd13', key: sid, text: 'not into a dialog', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box)
    await until(() => read(box, 'cdcd13')?.why === 'dialog')
    await sleep(400)
    assert.deepEqual(prompts(box), [])
  })

  test.each(['echo', 'no echo', 'pane changed', 'preflight retry'] as const)(
    'Codex RPC success with %s',
    async outcome => {
      const box = await sandbox()
      const sid = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
      const home = join(box.dir, 'codex')
      const folder = join(home, 'sessions', '2026', '11', '27')
      const rollout = join(folder, `rollout-2026-11-27T09-00-00-${sid}.jsonl`)
      const prompt = '[board reminder] Verify 100% — доставка'
      const echo = JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      })
      mkdirSync(folder, { recursive: true })
      writeFileSync(
        rollout,
        `${JSON.stringify({ type: 'session_meta', payload: { id: sid, cwd: box.dir } })}\n${echo}\n`,
      )
      const pane = {
        pane_id: 'p1',
        terminal_id: 'term_original',
        agent: 'codex',
        agent_status: 'idle',
        agent_session: { value: sid },
        cwd: box.dir,
      }
      const state = (terminal = pane.terminal_id, liveSid = sid) =>
        box.state({
          'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
          'pane get': { result: { pane: { ...pane, terminal_id: terminal, agent_session: { value: liveSid } } } },
          'agent get': { result: { agent: pane } },
          'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
          'agent prompt': { result: {} },
        })
      if (outcome === 'preflight retry') state(pane.terminal_id, '00000000-0000-0000-0000-000000000000')
      else state()
      put(box, { id: 'c0de01', key: sid, text: 'Verify 100% — доставка', next: Date.now() - 1000 })
      const proc = box.run(
        'scheduler',
        { scheduleTickSec: 0.15, wakeUrl: null },
        { CODEX_HOME: home, BOARD_CODEX_DELIVERY_MS: '550' },
      )
      if (outcome === 'preflight retry') {
        await until(() => String(read(box, 'c0de01')?.why).includes('another session'))
        expect(prompts(box)).toEqual([])
        state()
      }
      await until(() => prompts(box).length === 1)
      if (outcome === 'pane changed') state('term_replacement')
      if (outcome !== 'no echo') appendFileSync(rollout, `${echo}\n`)
      if (outcome === 'echo' || outcome === 'preflight retry') {
        await until(() => runs(box).some(run => run.result === 'sent'))
        expect(read(box, 'c0de01')).toBeNull()
      } else {
        await until(() => read(box, 'c0de01')?.why === 'delivery-unknown')
        await sleep(800)
        expect(read(box, 'c0de01')).not.toBeNull()
        expect(runs(box)).toEqual([])
      }
      expect(prompts(box)).toEqual([prompt])
      proc.kill()
      await proc.exited
      if (outcome === 'no echo') {
        const restarted = box.run('scheduler', { scheduleTickSec: 0.15, wakeUrl: null }, { CODEX_HOME: home })
        await until(() => restarted.messages.some(m => (m as { ready?: boolean }).ready))
        await sleep(500)
        expect(prompts(box)).toEqual([prompt])
      }
    },
  )

  test.each(['echo', 'no echo'] as const)(
    'a message to a Codex with no session id yet is its first prompt, seen in the rollout it opens (%s, #1342)',
    async outcome => {
      const box = await sandbox()
      const sid = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5c'
      const home = join(box.dir, 'codex')
      const folder = join(home, 'sessions', '2026', '12', '18')
      const prompt = '[board reminder] Verify 100% (доставка)'
      const state = (session?: string) => {
        const pane = {
          pane_id: 'p1',
          terminal_id: 'term_1',
          agent: 'codex',
          agent_status: session ? 'working' : 'idle',
          cwd: box.dir,
          ...(session && { agent_session: { value: session } }),
        }
        box.state({
          'api snapshot': { result: { snapshot: { panes: [pane], tabs: [], workspaces: [] } } },
          'pane get': { result: { pane } },
          'pane process-info': {
            result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex'] }] } },
          },
          'agent get': { result: { agent: pane } },
          'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m\n\n  GPT-6.1-Sol low · /work/Acme · Helper' },
          'agent prompt': { result: {} },
        })
      }
      state()
      put(box, {
        id: 'c0de02',
        key: 'pane-p1',
        pane: 'p1',
        codexRun: '11@term_1',
        text: 'Verify 100% (доставка)',
        next: Date.now() - 1000,
      })
      box.run(
        'scheduler',
        { scheduleTickSec: 0.15, wakeUrl: null },
        { CODEX_HOME: home, BOARD_CODEX_DELIVERY_MS: outcome === 'echo' ? '10000' : '1500' },
      )
      await until(() => prompts(box).length === 1)
      // Its hook names the session with this prompt, and the rollout begins with it.
      mkdirSync(folder, { recursive: true })
      const said = outcome === 'echo' ? prompt : 'something the user typed first'
      const lines = [
        { type: 'session_meta', payload: { id: sid, cwd: box.dir } },
        {
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: said }] },
        },
      ]
      writeFileSync(
        join(folder, `rollout-2026-12-18T09-00-00-${sid}.jsonl`),
        lines.map(l => `${JSON.stringify(l)}\n`).join(''),
      )
      state(sid)
      if (outcome === 'echo') {
        await until(() => runs(box).some(run => run.result === 'sent'))
        expect(read(box, 'c0de02')).toBeNull()
      } else {
        await until(() => read(box, 'c0de02')?.why === 'delivery-unknown' && !runs(box).length)
        await sleep(2500)
        expect(read(box, 'c0de02')?.why).toBe('delivery-unknown')
      }
      expect(prompts(box)).toEqual([prompt])
    },
  )

  describe('a delivery to Codex that was not seen in time (#1151)', () => {
    const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5d'
    /** A Codex session with a rollout of its own; `said` writes a user message into it, `at` null without its time. */
    async function codexBox() {
      const box = await sandbox()
      const home = join(box.dir, 'codex')
      const folder = join(home, 'sessions', '2026', '12', '20')
      const rollout = join(folder, `rollout-2026-12-20T09-00-00-${SID}.jsonl`)
      mkdirSync(folder, { recursive: true })
      writeFileSync(rollout, `${JSON.stringify({ type: 'session_meta', payload: { id: SID, cwd: box.dir } })}\n`)
      const state = (status: string, typed = '\x1b[2mAsk Codex to do anything\x1b[0m', onBoard = true): void => {
        const pane = {
          pane_id: 'p1',
          terminal_id: 'term_1',
          agent: 'codex',
          agent_status: status,
          agent_session: { value: SID },
          cwd: box.dir,
        }
        box.state({
          'api snapshot': { result: { snapshot: { panes: onBoard ? [pane] : [], tabs: [], workspaces: [] } } },
          'pane get': { result: { pane } },
          'agent get': { result: { agent: pane } },
          'agent read': { text: `› ${typed}` },
          'agent prompt': { result: {} },
        })
      }
      state('idle')
      const said = (text: string, at: number | null = Date.now()): void =>
        appendFileSync(
          rollout,
          `${JSON.stringify({
            ...(at !== null && { timestamp: new Date(at).toISOString() }),
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
          })}\n`,
        )
      const start = (env: Record<string, string> = {}, cfg: Record<string, unknown> = {}) =>
        box.run(
          'scheduler',
          { scheduleTickSec: 0.15, wakeUrl: null, ...cfg },
          { CODEX_HOME: home, BOARD_CODEX_DELIVERY_MS: '300', ...env },
        )
      return { box, state, said, start }
    }
    /** What is due, but for the entry `id`: the lines the board wrote to a sender. */
    const lines = (box: Sandbox, key: string): Stored[] =>
      readdirSync(dirOf(box))
        .filter(f => /^[\da-f]+\.json$/.test(f))
        .map(f => JSON.parse(readFileSync(join(dirOf(box), f), 'utf8')))
        .filter(e => e.key === key)

    test('found later in its rollout, over a restart of the board too, it is sent; an equal text of another time is no proof', async () => {
      const { box, said, start } = await codexBox()
      const text = '[board reminder] Verify 100% (доставка)'
      said(text, Date.now() - 60_000)
      put(box, { id: 'c0de11', key: SID, text: 'Verify 100% (доставка)', next: Date.now() - 1000 })
      const proc = start()
      await until(() => prompts(box).length === 1)
      await until(() => read(box, 'c0de11')?.why === 'delivery-unknown')
      await sleep(900)
      expect(read(box, 'c0de11')?.why).toBe('delivery-unknown')
      proc.kill()
      await proc.exited
      said(text)
      // What the board that is gone had on its way is left alone for five minutes.
      put(box, { ...read(box, 'c0de11'), id: 'c0de11', claim: { pid: 1, at: Date.now() - 6 * 60_000 } })
      start()
      await until(() => runs(box).length > 0)
      expect(runs(box).map(r => r.result)).toEqual(['sent'])
      expect(read(box, 'c0de11')).toBeNull()
      expect(prompts(box)).toEqual([text])
    })

    test('not found, it ends once the session is done with its turn: its sender is told once, nothing is typed again', async () => {
      const { box, state, start } = await codexBox()
      const from = { key: 'sender-1', name: 'Lead' }
      put(box, { id: 'c0de12', key: SID, name: 'Helper', text: 'Run it', by: 'agent', from, next: Date.now() - 1000 })
      start({ BOARD_CODEX_SETTLE_MS: '1500' })
      await until(() => prompts(box).length === 1)
      state('working')
      await sleep(2300)
      expect(read(box, 'c0de12')?.why).toBe('delivery-unknown')
      expect(lines(box, 'sender-1')).toEqual([])
      state('idle')
      await until(() => read(box, 'c0de12') === null)
      await until(() => lines(box, 'sender-1').length > 0)
      await sleep(600)
      expect(runs(box).map(r => r.result)).toEqual(['delivery-unknown'])
      const told = lines(box, 'sender-1')
      expect(told).toHaveLength(1)
      expect(told[0]).toMatchObject({ alert: true, noWake: true, idle: true })
      expect(String(told[0]?.text)).toContain('could not confirm that your message to Helper arrived')
      expect(String(told[0]?.text)).toContain('Run it')
      expect(prompts(box)).toHaveLength(1)
    })

    test('a session that stays at work is waited for as long as an entry is tried', async () => {
      const { box, state, start } = await codexBox()
      put(box, { id: 'c0de13', key: SID, text: 'Run it', next: Date.now() - 1000 })
      start({ BOARD_CODEX_SETTLE_MS: '500' }, { scheduleWaitMin: 0.05 })
      await until(() => prompts(box).length === 1)
      state('working')
      await sleep(1500)
      expect(read(box, 'c0de13')?.why).toBe('delivery-unknown')
      await until(() => read(box, 'c0de13') === null)
      expect(runs(box).map(r => r.result)).toEqual(['delivery-unknown'])
    })

    test('a repeating one goes on to its next time', async () => {
      const { box, start } = await codexBox()
      put(box, { id: 'c0de14', key: SID, text: 'Look again', cron: '0 9 1 1 *', next: Date.now() - 1000 })
      start({ BOARD_CODEX_SETTLE_MS: '600' })
      await until(() => read(box, 'c0de14')?.missed === 1)
      const e = read(box, 'c0de14')
      expect(e?.next).toBeGreaterThan(Date.now())
      expect(e).not.toHaveProperty('codexTyped')
      expect(e).not.toHaveProperty('why')
      expect(prompts(box)).toHaveLength(1)
    })

    test.each([
      ['equal', 'Go on'],
      ['equal but for a line break (#1786)', 'Go\non'],
    ])('two messages, %s: one seen is no proof of the other', async (_what, first) => {
      const { box, said, start } = await codexBox()
      put(box, { id: 'c0de15', key: SID, text: first, next: Date.now() - 1000 })
      start({ BOARD_CODEX_SETTLE_MS: '2500', BOARD_CODEX_DELIVERY_MS: '500' })
      await until(() => prompts(box).length === 1)
      await until(() => read(box, 'c0de15')?.why === 'delivery-unknown')
      await sleep(700)
      put(box, { id: 'c0de16', key: SID, text: 'Go on', next: Date.now() - 1000 })
      await until(() => prompts(box).length === 2)
      said('[board reminder] Go on')
      await until(() => runs(box).length === 2)
      expect(runs(box).map(r => [r.id, r.result])).toEqual([
        ['c0de16', 'sent'],
        ['c0de15', 'delivery-unknown'],
      ])
      expect(prompts(box)).toHaveLength(2)
    })

    test('an equal message that a draft turned away was not typed: the first is still looked for', async () => {
      const { box, state, said, start } = await codexBox()
      put(box, { id: 'c0de19', key: SID, text: 'Go on', next: Date.now() - 1000 })
      start({ BOARD_CODEX_SETTLE_MS: '6000' })
      await until(() => prompts(box).length === 1)
      await until(() => read(box, 'c0de19')?.why === 'delivery-unknown')
      state('idle', 'half a line of mine')
      await sleep(500)
      put(box, { id: 'c0de1a', key: SID, text: 'Go on', next: Date.now() - 1000 })
      await until(() => read(box, 'c0de1a')?.why === 'draft')
      said('[board reminder] Go on')
      await until(() => runs(box).length === 1)
      expect(runs(box).map(r => [r.id, r.result])).toEqual([['c0de19', 'sent']])
      expect(prompts(box)).toHaveLength(1)
    })

    test('an equal message whose result nobody wrote may have gone in: what shows after it is no proof of the first', async () => {
      const { box, said, start } = await codexBox()
      const held = { key: SID, text: 'Go on', why: 'delivery-unknown', next: Date.now() - 9000 }
      put(box, { ...held, id: 'c0de1b', pendingSince: Date.now() - 9000 })
      put(box, { ...held, id: 'c0de1c', pendingSince: Date.now() - 3000 })
      said('[board reminder] Go on')
      start({ BOARD_CODEX_SETTLE_MS: '1500' })
      await until(() => runs(box).length === 2)
      expect(Object.fromEntries(runs(box).map(r => [r.id, r.result]))).toEqual({
        c0de1b: 'delivery-unknown',
        c0de1c: 'sent',
      })
    })

    test('a tick asks herdr for the sessions once, however many deliveries it looks for', async () => {
      const { box, start } = await codexBox()
      const held = { key: 'pane-p9', why: 'delivery-unknown', next: Date.now() - 1000, pendingSince: Date.now() - 1000 }
      for (const id of ['c0de21', 'c0de22', 'c0de23']) put(box, { ...held, id, text: id })
      start({}, { scheduleTickSec: 30 })
      const asked = (): number => box.calls().filter(c => c[0] === 'api' && c[1] === 'snapshot').length
      await until(() => asked() > 0)
      await sleep(1000)
      expect(asked()).toBe(1)
    })

    test.each([true, false])(
      'one an older version left held is looked for too (its session on the board: %p)',
      async onBoard => {
        const { box, state, said, start } = await codexBox()
        if (!onBoard) state('idle', undefined, false)
        const held = { key: SID, why: 'delivery-unknown', next: Date.now() - 2000, pendingSince: Date.now() - 2000 }
        put(box, { ...held, id: 'c0de17', text: 'Arrived' })
        put(box, { ...held, id: 'c0de18', text: 'Lost' })
        said('[board reminder] Arrived')
        start({ BOARD_CODEX_SETTLE_MS: '2500' })
        await until(() => runs(box).length === 2)
        expect(runs(box).map(r => [r.id, r.result])).toEqual([
          ['c0de17', 'sent'],
          ['c0de18', 'delivery-unknown'],
        ])
        expect(prompts(box)).toEqual([])
      },
    )
  })

  test('a wait for the usage limit is not counted toward scheduleWaitMin; it goes once the limit line is gone', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle', { 'agent read': { text: limitScreen() } })
    put(box, { id: 'ccccc7', text: 'after the reset', at: Date.now() - 1000, next: Date.now() - 1000 })
    // 0.6 s of tries would give it up.
    await scheduler(box, { scheduleWaitMin: 0.01 })
    await until(() => read(box, 'ccccc7')?.why === 'limit')
    await sleep(1500)
    assert.equal(read(box, 'ccccc7')?.why, 'limit')
    assert.deepEqual([prompts(box), runs(box)], [[], []])
    herdrWith(box, 'idle')
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] after the reset'])
  })

  test('--idle: a working session gets it once it is free; one that stays busy has it logged as missed', async () => {
    const box = await sandbox()
    herdrWith(box, 'working')
    put(box, { id: 'ccccc1', idle: true, text: 'when free', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box, { scheduleWaitMin: 1 })
    await until(() => read(box, 'ccccc1')?.pendingSince)
    await sleep(600)
    assert.deepEqual(prompts(box), [])
    assert.equal(read(box, 'ccccc1')?.why, 'busy')
    herdrWith(box, 'idle')
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] when free'])

    const busy = await sandbox()
    herdrWith(busy, 'blocked')
    put(busy, { id: 'ccccc2', idle: true, text: 'never free', at: Date.now() - 1000, next: Date.now() - 1000 })
    put(busy, { id: 'ccccc3', key: 's1', text: 'cron never free', cron: '* * * * *', next: Date.now() - 1000 })
    await scheduler(busy, { scheduleWaitMin: 0.01 })
    await until(() => runs(busy).length >= 2, 8000)
    assert.deepEqual(prompts(busy), [])
    assert.ok(runs(busy).every(r => r.result === 'missed' && r.why === 'dialog'))
    assert.equal(read(busy, 'ccccc2'), null)
    const cron = read(busy, 'ccccc3')
    assert.ok(cron)
    assert.equal(cron.missed, 1)
    assert.ok(cron.next > Date.now() - 1000)
    assert.equal(cron.pendingSince, undefined)
  })

  test('a verdict left to a session that stays in a dialog (#1189): its notice is missed, and the owner is asked', async () => {
    const box = await sandbox()
    herdrWith(box, 'blocked')
    mkdirSync(dirOf(box), { recursive: true })
    const path = join(dirOf(box), '..', 'board.db')
    const db = openDb({ path })
    assert.ok(db)
    const lead = { kind: 'session', key: 's1', name: 'lead' } as const
    const ben = { kind: 'session', key: 's2', name: 'ben' } as const
    const schedule = {
      list: () => [],
      add: (e: NewEntry) => {
        put(box, { id: e.verdictOf ? 'ddddd1' : 'ddddd2', ...e })
        return { id: 'ddddd1', created: 0, ...e }
      },
      takeBack: () => false,
    }
    const threads = { verify: { model: 'opus' } }
    const by = (actor: Party) => ({
      db,
      cfg: threadsConfig(threads) as ThreadsConfig,
      actor,
      now: Date.now(),
      schedule,
    })
    const { head } = newThread(by(lead), { lane: 'atlas', title: 'Map the prices', verify: true })
    const live = () => getThread(db, head.id) as ThreadHead
    postEntry(by(ben), live(), { status: 'done', summary: 'all of them' })
    postEntry(by({ kind: 'session', key: 's3', name: 'verify-atlas-1' }), live(), {
      text: 'no access to the orders',
      status: 'waiting',
      waitingOn: 'lead: no access to the orders',
      set: { verdict: 'unsure' },
      notify: [lead],
    })
    expect(read(box, 'ddddd1')).toMatchObject({ key: 's1', verdictOf: head.id })
    await scheduler(box, { scheduleWaitMin: 0.01, threads })
    await until(() => live().status === 'owner', 8000)
    expect(live().waitingOn).toBe('the verifier could not check: no access to the orders')
    expect(runs(box).find(r => r.id === 'ddddd1')).toMatchObject({ result: 'missed', why: 'dialog' })
    expect(prompts(box)).toEqual([])
    db.close()
  })

  test('reminders due for one session in one minute go as one prompt, a line each (#306)', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    // Due in this minute, so none of them is late (that takes two minutes); one in the minute
    // before goes on its own.
    const at = (ms: number) => {
      const t = thisMinute() + ms
      return { at: t, next: t, created: t }
    }
    put(box, { id: 'abab01', text: 'check the CI run', ...at(0) })
    put(box, { id: 'abab02', text: 'ping anna about 50% of the sheet', ...at(1) })
    put(box, { id: 'abab03', text: 'проверить отчёт', from: { key: 's9', name: 'ben atlas' }, ...at(2) })
    put(box, { id: 'abab04', text: 'the minute before', ...at(-60_000) })
    await scheduler(box)
    await until(() => runs(box).length === 4, 12_000)
    await sleep(400)
    const [before, joined] = prompts(box)
    expect(before).toMatch(/^\[board reminder(; .+)?\] the minute before$/)
    assert.equal(
      joined,
      [
        '[board reminder] check the CI run',
        '[board reminder] ping anna about 50% of the sheet',
        '[board reminder from ben atlas] проверить отчёт',
      ].join('\n'),
    )
    assert.equal(prompts(box).length, 2)
    assert.ok(runs(box).every(r => r.result === 'sent'))
    assert.deepEqual(
      runs(box)
        .map(r => r.id)
        .sort(),
      ['abab01', 'abab02', 'abab03', 'abab04'],
    )
    for (const id of ['abab01', 'abab02', 'abab03', 'abab04']) assert.equal(read(box, id), null)

    // Two in one minute: one prompt.
    const two = await sandbox()
    herdrWith(two, 'idle')
    put(two, { id: 'acac01', text: 'first', ...at(0) })
    put(two, { id: 'acac02', text: 'second', ...at(1) })
    await scheduler(two)
    await until(() => runs(two).length === 2, 12_000)
    await sleep(400)
    assert.deepEqual(prompts(two), ['[board reminder] first\n[board reminder] second'])
  })

  test('cron entries, --idle ones beside plain ones and another session go on their own (#306)', async () => {
    const box = await sandbox()
    twoSessions(box, 's2')
    const minute = thisMinute()
    const at = { next: minute, created: minute }
    put(box, { id: 'adad01', text: 'plain', at: minute, ...at })
    put(box, { id: 'adad02', text: 'hourly', cron: '* * * * *', ...at })
    put(box, { id: 'adad03', text: 'when free', idle: true, at: minute, ...at })
    put(box, { id: 'adad04', key: 's2', name: 'Other', text: 'for the other one', at: minute, ...at })
    await scheduler(box)
    await until(() => prompts(box).length === 4 && runs(box).length === 4, 12_000)
    await sleep(400)
    const got = prompts(box)
    assert.equal(got.length, 4)
    assert.ok(got.every(p => !p.includes('\n')))
    assert.ok(got.includes('[board reminder] plain'))
    assert.ok(got.includes('[board reminder] when free'))
    assert.ok(got.includes('[board reminder] for the other one'))
    assert.ok(got.some(p => /^\[board schedule adad02: \* \* \* \* \*.*\] hourly$/.test(p)))
  })

  test('reminders held by a dialog stay together and go as one prompt once it is gone (#306)', async () => {
    const box = await sandbox()
    herdrWith(box, 'blocked')
    const now = Date.now() - 1000
    put(box, { id: 'aeae01', text: 'one', at: now, next: now, created: now })
    await scheduler(box)
    await until(() => read(box, 'aeae01')?.why === 'dialog')
    // One more comes due while the first waits.
    put(box, { id: 'aeae02', text: 'two', at: now, next: now, created: now + 1 })
    await until(() => read(box, 'aeae02')?.why === 'dialog')
    await sleep(400)
    herdrWith(box, 'idle')
    await until(() => runs(box).length === 2, 12_000)
    await sleep(400)
    assert.deepEqual(prompts(box), ['[board reminder] one\n[board reminder] two'])
  })

  test('a restart, a sleep, a call report and a retry-safe report never join a reminder (#306)', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const minute = thisMinute()
    const at = (n: number) => ({ at: minute, next: minute, created: minute + n })
    put(box, { id: 'afaf01', text: 'plain', ...at(0) })
    put(box, { id: 'afaf02', kind: 'call', text: '# Call with cleo\nShip it.', ...at(1) })
    put(box, { id: 'afaf03', kind: 'restart', text: 'after the restart', ...at(2) })
    put(box, { id: 'afaf04', kind: 'sleep', text: '', ...at(3) })
    put(box, {
      id: 'afaf05',
      text: 'a report',
      receipt: { key: 's1', session: 's1', reportId: 'r1', hash: 'h' },
      ...at(4),
    })
    await scheduler(box)
    await until(() => prompts(box).length >= 2 && !read(box, 'afaf01') && !read(box, 'afaf02'), 12_000)
    await sleep(600)
    assert.equal(prompts(box)[0], '[board reminder] plain')
    assert.ok(prompts(box).every(p => !p.includes('[board reminder] plain\n')))
    assert.ok(prompts(box).some(p => p.startsWith('[mokupilot call report]\n# Call with cleo')))
  })

  test('a sleeping session is woken once for reminders due together; a no-wake one waits (#306)', async () => {
    const box = await sandbox()
    box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
    let wakes = 0
    const wake = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/sleeping') {
        return res.end(
          JSON.stringify(
            wakes ? [] : [{ session: 's1', pane: 'p1', name: 'Sleepy', slept_at: new Date().toISOString() }],
          ),
        )
      }
      wakes++
      herdrWith(box, 'idle')
      res.end('{"ok":true}')
    })
    await new Promise<void>(resolve => wake.listen(0, '127.0.0.1', resolve))
    try {
      const minute = thisMinute()
      const at = (n: number) => ({ at: minute, next: minute, created: minute + n })
      put(box, { id: 'a9a901', text: 'wake up', ...at(0) })
      put(box, { id: 'a9a902', text: 'and this', ...at(1) })
      put(box, {
        id: 'a9a903',
        text: 'atlas-12 done',
        from: { key: 'threads', name: 'threads' },
        noWake: true,
        ...at(2),
      })
      await scheduler(box, { wakeUrl: `http://127.0.0.1:${(wake.address() as AddressInfo).port}` })
      await until(() => prompts(box).length === 2, 12_000)
      await sleep(400)
      assert.equal(wakes, 1)
      assert.deepEqual(prompts(box), [
        '[board reminder] wake up\n[board reminder] and this',
        '[board reminder from threads] atlas-12 done',
      ])
    } finally {
      await new Promise(resolve => wake.close(resolve))
    }
  })

  test('long reminders due together go in more than one prompt, none over the cap (#306)', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const minute = thisMinute()
    const long = (c: string) => c.repeat(2000)
    for (const [i, c] of ['a', 'b', 'c', 'd', 'e'].entries())
      put(box, { id: `a7a70${i}`, text: long(c), at: minute, next: minute, created: minute + i })
    await scheduler(box)
    await until(() => runs(box).length === 5, 12_000)
    await sleep(400)
    // 8000 characters of text at most: three of them, then the other two.
    assert.deepEqual(
      prompts(box).map(p => p.split('\n').length),
      [3, 2],
    )
  })

  test('a pi session gets each reminder in a prompt of its own, as before (#306)', async () => {
    const box = await sandbox()
    const snapshot = {
      panes: [{ pane_id: 'p1', agent: 'pi', agent_status: 'idle', cwd: box.dir }],
      tabs: [],
      workspaces: [],
    }
    box.state({
      'api snapshot': { result: { snapshot } },
      'agent get': { result: { agent: { agent: 'pi', agent_status: 'idle' } } },
      'agent read': { text: screen() },
      'agent prompt': { result: {} },
    })
    const minute = thisMinute()
    put(box, { id: 'a8a801', key: 'pane-p1', name: 'pi one', text: 'first', at: minute, next: minute, created: minute })
    put(box, {
      id: 'a8a802',
      key: 'pane-p1',
      name: 'pi one',
      text: 'second',
      at: minute,
      next: minute,
      created: minute + 1,
    })
    await scheduler(box)
    await until(() => runs(box).length === 2, 12_000)
    await sleep(400)
    assert.deepEqual(prompts(box), ['[board reminder] first', '[board reminder] second'])
  })

  test('text the user left in the input box holds the reminder back until it is gone', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle', { 'agent read': { text: screen('half a thought') } })
    put(box, { id: 'ddddd2', text: 'not over your draft', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box)
    await until(() => read(box, 'ddddd2')?.why === 'draft')
    assert.deepEqual(prompts(box), [])
    herdrWith(box, 'idle')
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] not over your draft'])
  })

  test('after /clear the reminder goes to the new session in the same pane and folder', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    // Set by session s0, which /clear replaced with s1 in pane p1.
    put(box, {
      id: 'ddddd3',
      key: 's0',
      pane: 'p1',
      cwd: box.dir,
      text: 'still yours',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    put(box, {
      id: 'ddddd4',
      key: 's8',
      pane: 'p1',
      cwd: join(box.dir, 'elsewhere'),
      text: 'another folder',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    await scheduler(box)
    await until(() => prompts(box).length === 1 && runs(box).length === 1)
    // The receiver hears it was set before /clear, so it can judge whether it still applies.
    assert.deepEqual(prompts(box), ['[board reminder; set by Test before /clear] still yours'])
    assert.equal(runs(box)[0]?.key, 's1')
    await until(() => read(box, 'ddddd4')?.why === 'gone')
  })

  test('a reminder set in a work session never goes to a default session now in its pane and folder', async () => {
    const box = await sandbox()
    const home = join(box.dir, 'home')
    for (const name of ['.claude', '.claude-work']) {
      mkdirSync(join(home, name), { recursive: true })
      writeFileSync(join(home, name, 'settings.json'), '{}')
    }
    herdrWith(box, 'idle')
    // s0 ran in work and is gone (exited); s1, started with `cld` in its pane and folder, reports the default folder.
    mkdirSync(box.cards, { recursive: true })
    const card = (key: string, dir: string) =>
      writeFileSync(join(box.cards, `${key}.json`), JSON.stringify({ key, profileDir: dir }))
    card('s0', join(home, '.claude-work'))
    card('s1', join(home, '.claude'))
    const past = Date.now() - 1000
    put(box, {
      id: 'dddd05',
      key: 's0',
      name: 'work one',
      pane: 'p1',
      cwd: box.dir,
      text: 'for work',
      at: past,
      next: past,
    })
    await scheduler(box, {
      profiles: [
        { id: 'default', title: 'Private', dir: join(home, '.claude'), color: 'indigo', hidden: false },
        { id: 'work', title: 'Work', dir: join(home, '.claude-work'), color: 'teal', hidden: false },
      ],
    })
    const why =
      'The session now in its pane runs in profile Private, not in Work, where this was set, so it does not go there; if it is for that session, set it there again'
    await until(() => read(box, 'dddd05')?.why === why)
    const first = read(box, 'dddd05')?.tried
    // Tried again on a later tick, and held again: still for s0, nothing typed.
    await until(() => {
      const e = read(box, 'dddd05')
      return e?.tried !== first && e?.why === why
    })
    expect(read(box, 'dddd05')).toMatchObject({ key: 's0', pendingSince: expect.any(Number) })
    assert.deepEqual(prompts(box), [])
    assert.deepEqual(runs(box), [])
    // The session in its pane runs in work after all (its hooks say so): the reminder follows it there.
    card('s1', join(home, '.claude-work'))
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder; set by work one before /clear] for work'])
  })

  test('a reminder set for another session says who set it', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const past = Date.now() - 1000
    put(box, {
      id: 'abab01',
      text: 'review my PR',
      at: past,
      next: past,
      from: { key: 's7', name: 'lead-session' },
    })
    await scheduler(box)
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder from lead-session] review my PR'])
    // Set by s7 for s0, which /clear turned into s1: both are said.
    put(box, {
      id: 'abab02',
      key: 's0',
      name: 'old',
      pane: 'p1',
      cwd: box.dir,
      text: 'cron',
      cron: '0 * * * *',
      next: past,
      from: { key: 's7', name: 'lead-session' },
    })
    await until(() => prompts(box).length === 2)
    assert.equal(
      prompts(box)[1],
      '[board schedule abab02 from lead-session: 0 * * * *; set for old before /clear] cron',
    )
    // Its own reminder has no "from", also after /clear.
    put(box, {
      id: 'abab03',
      key: 's0',
      name: 'old',
      pane: 'p1',
      cwd: box.dir,
      text: 'mine',
      at: past,
      next: past,
      from: { key: 's0', name: 'old' },
    })
    await until(() => prompts(box).length === 3)
    assert.equal(prompts(box)[2], '[board reminder; set by old before /clear] mine')
  })

  test('a cron entry whose session stays gone is dropped after three runs in a row', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const past = Date.now() - 1000
    put(box, { id: 'acac01', key: 's-gone', text: 'orphan', cron: '0 * * * *', next: past, gone: 2, missed: 2 })
    put(box, { id: 'acac02', key: 's-gone2', text: 'first miss', cron: '0 * * * *', next: past })
    await scheduler(box, { scheduleWaitMin: 0.01 })
    await until(() => runs(box).length === 2, 8000)
    assert.equal(read(box, 'acac01'), null)
    const dropped = runs(box).find(r => r.id === 'acac01')
    assert.equal(dropped?.result, 'dropped')
    assert.equal(dropped?.n, 3)
    const kept = read(box, 'acac02')
    assert.equal(kept?.gone, 1)
    assert.equal(kept?.missed, 1)
    assert.equal(runs(box).find(r => r.id === 'acac02')?.result, 'missed')
    assert.deepEqual(prompts(box), [])
  })

  test('a sleeping session is woken through herdr-wake before it gets the text', async () => {
    const box = await sandbox()
    box.state({ 'api snapshot': { result: { snapshot: { panes: [], tabs: [], workspaces: [] } } } })
    let wakes = 0
    const wake = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/sleeping') {
        return res.end(
          JSON.stringify(
            wakes ? [] : [{ session: 's1', pane: 'p1', name: 'Sleepy', slept_at: new Date().toISOString() }],
          ),
        )
      }
      assert.equal(req.url, '/wake')
      wakes++
      herdrWith(box, 'idle')
      res.end('{"ok":true}')
    })
    await new Promise<void>(resolve => wake.listen(0, '127.0.0.1', resolve))
    try {
      put(box, { id: 'ddddd1', text: 'wake up', at: Date.now() - 1000, next: Date.now() - 1000 })
      await scheduler(box, { wakeUrl: `http://127.0.0.1:${(wake.address() as AddressInfo).port}` })
      await until(() => prompts(box).length === 1)
      assert.equal(wakes, 1)
      assert.deepEqual(prompts(box), ['[board reminder] wake up'])
    } finally {
      await new Promise(resolve => wake.close(resolve))
    }
  })

  test('a reminder that would wake a work session started outside the board is held with the reason', async () => {
    const box = await sandbox()
    const home = join(box.dir, 'home')
    for (const name of ['.claude', '.claude-work']) {
      mkdirSync(join(home, name), { recursive: true })
      writeFileSync(join(home, name, 'settings.json'), '{}')
    }
    // The sleeper's card: its hooks reported the work folder. Its pane is a plain terminal now.
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(join(box.cards, 's1.json'), JSON.stringify({ key: 's1', profileDir: join(home, '.claude-work') }))
    const panes = [{ pane_id: 'p1', terminal_id: 'term-1' }]
    box.state({ 'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } } })
    let wakes = 0
    const wake = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/sleeping')
        return res.end(
          JSON.stringify([{ session: 's1', pane: 'p1', name: 'Sleepy', slept_at: new Date().toISOString() }]),
        )
      wakes++
      res.end('{"ok":true}')
    })
    await new Promise<void>(resolve => wake.listen(0, '127.0.0.1', resolve))
    try {
      put(box, { id: 'dddd02', text: 'wake up', at: Date.now() - 1000, next: Date.now() - 1000 })
      await scheduler(box, {
        wakeUrl: `http://127.0.0.1:${(wake.address() as AddressInfo).port}`,
        profiles: [
          { id: 'default', title: 'Default', dir: join(home, '.claude'), color: 'indigo', hidden: false },
          { id: 'work', title: 'Work', dir: join(home, '.claude-work'), color: 'teal', hidden: false },
        ],
      })
      const why =
        'Started outside the board in profile Work, so waking could resume it in the wrong account; wake it in herdr where you started it'
      await until(() => read(box, 'dddd02')?.why === why)
      const first = read(box, 'dddd02')?.tried
      // Tried again on a later tick, and held again.
      await until(() => {
        const e = read(box, 'dddd02')
        return e?.tried !== first && e?.why === why
      })
      const held = read(box, 'dddd02')
      assert.ok(held)
      assert.equal(typeof held.pendingSince, 'number')
      assert.equal(wakes, 0)
      assert.deepEqual(prompts(box), [])
      assert.deepEqual(runs(box), [])
    } finally {
      await new Promise(resolve => wake.close(resolve))
    }
  })

  test('a run another board claimed is left alone until its claim runs out', async () => {
    const box = await sandbox()
    put(box, {
      id: 'eeeee1',
      text: 'claimed',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
      claim: { pid: process.pid, at: Date.now() },
    })
    put(box, {
      id: 'eeeee2',
      key: 's9',
      text: 'stale claim',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
      claim: { pid: process.pid, at: Date.now() - 600_000 },
    })
    twoSessions(box, 's9')
    await scheduler(box)
    await until(() => prompts(box).length === 1)
    await sleep(800)
    assert.deepEqual(prompts(box), ['[board reminder] stale claim'])
    assert.ok(read(box, 'eeeee1'))
  })

  test('an entry cancelled while its run is on the way stays cancelled', async () => {
    const box = await sandbox()
    const gate = join(box.dir, 'prompt-gate')
    herdrWith(box, 'idle', { 'agent prompt': { result: {}, waitFor: gate } })
    put(box, { id: 'fffff1', text: 'every minute', cron: '* * * * *', next: Date.now() - 1000 })
    await scheduler(box)
    await until(() => prompts(box).length === 1)
    // `board unschedule`, as an agent runs it; no board answers on port 9.
    const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
    mkdirSync(config, { recursive: true })
    writeFileSync(join(config, 'config.json'), JSON.stringify({ language: 'en', port: 9 }))
    const out = await box.run('cli', { args: ['unschedule', 'fffff1'], env: {} }).exited
    expect(`${out.stdout}${out.stderr}`).toMatch(/removed fffff1/)
    writeFileSync(gate, '')
    await until(() => runs(box).length === 1)
    await sleep(300)
    assert.equal(read(box, 'fffff1'), null)
  })

  test('#1183 idle entry reaches a working Claude card once lastStopAt > lastPromptAt; real working, blocked, and non-Claude still hold', async () => {
    const box = await sandbox()
    mkdirSync(box.cards, { recursive: true })
    const cardPath = join(box.cards, 's1.json')
    writeFileSync(cardPath, JSON.stringify({ key: 's1', lastPromptAt: 2000, lastStopAt: 1000 }))
    herdrWith(box, 'working')
    put(box, { id: 'f11830', idle: true, text: 'when stop newer', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box, { scheduleWaitMin: 1 })
    await until(() => read(box, 'f11830')?.pendingSince)
    await sleep(600)
    assert.deepEqual(prompts(box), [])
    assert.equal(read(box, 'f11830')?.why, 'busy')

    writeFileSync(cardPath, JSON.stringify({ key: 's1', lastPromptAt: 2000, lastStopAt: 3000 }))
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] when stop newer'])

    // Blocked Claude session with lastStopAt > lastPromptAt still holds on dialog.
    const blocked = await sandbox()
    mkdirSync(blocked.cards, { recursive: true })
    writeFileSync(join(blocked.cards, 's1.json'), JSON.stringify({ key: 's1', lastPromptAt: 2000, lastStopAt: 3000 }))
    herdrWith(blocked, 'blocked')
    put(blocked, { id: 'f11831', idle: true, text: 'dialog waits', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(blocked, { scheduleWaitMin: 1 })
    await until(() => read(blocked, 'f11831')?.pendingSince)
    await sleep(400)
    assert.deepEqual(prompts(blocked), [])
    assert.equal(read(blocked, 'f11831')?.why, 'dialog')

    // Non-Claude (codex) working session still holds even if card has lastStopAt > lastPromptAt.
    const codex = await sandbox()
    mkdirSync(codex.cards, { recursive: true })
    writeFileSync(join(codex.cards, 'c1.json'), JSON.stringify({ key: 'c1', lastPromptAt: 2000, lastStopAt: 3000 }))
    codex.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [
              {
                pane_id: 'p1',
                agent: 'codex',
                agent_session: { value: 'c1' },
                agent_status: 'working',
                cwd: codex.dir,
              },
            ],
            tabs: [],
            workspaces: [],
          },
        },
      },
      'agent get': { result: { agent: { agent: 'codex', agent_status: 'working', agent_session: { value: 'c1' } } } },
      'agent prompt': { result: {} },
    })
    put(codex, {
      id: 'f11832',
      key: 'c1',
      idle: true,
      text: 'codex waits',
      at: Date.now() - 1000,
      next: Date.now() - 1000,
    })
    await scheduler(codex, { scheduleWaitMin: 1 })
    await until(() => read(codex, 'f11832')?.pendingSince)
    await sleep(400)
    assert.deepEqual(prompts(codex), [])
    assert.equal(read(codex, 'f11832')?.why, 'busy')
  })
})

test('a call report waits for a working session, then goes in as information; the log keeps its title', async () => {
  const box = await sandbox()
  herdrWith(box, 'working')
  const text = '# Release 2.4 call\n\n- Decided: ship on Monday'
  put(box, { id: 'dddd01', kind: 'call', idle: true, text, at: Date.now() - 1000, next: Date.now() - 1000 })
  await scheduler(box)
  await until(() => read(box, 'dddd01')?.pendingSince)
  assert.deepEqual(prompts(box), [])
  herdrWith(box, 'idle')
  await until(() => prompts(box).length === 1 && runs(box).length === 1)
  const [prompt = ''] = prompts(box)
  assert.ok(prompt.startsWith(`[mokupilot call report]\n${text}\n\nThis is for your information`), prompt)
  assert.deepEqual([runs(box)[0]?.result, runs(box)[0]?.kind, runs(box)[0]?.text], ['sent', 'call', 'Release 2.4 call'])
  assert.equal(read(box, 'dddd01'), null)
})

describe('quiet window', () => {
  const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16)
  const around = (): Record<string, string> => ({
    start: hhmm(Date.now() - HOUR),
    end: hhmm(Date.now() + HOUR),
    timeZone: 'UTC',
  })

  test('a reminder due inside the quiet window waits, not sent and not counted as waiting; it goes once the window is gone', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    put(box, { id: 'eeeee1', text: 'not at night', at: Date.now() - 1000, next: Date.now() - 1000 })
    const proc = await scheduler(box, { quietWindow: around() })
    await sleep(1500)
    assert.deepEqual(prompts(box), [])
    assert.deepEqual(runs(box), [])
    const held = read(box, 'eeeee1')
    assert.ok(held)
    assert.equal(held?.why, undefined)
    assert.equal(held?.pendingSince, undefined)
    assert.ok(
      proc.messages.some(m => /quiet window .* due runs held until it ends/.test(String((m as { log?: string }).log))),
    )
    // The owner turns the window off in Settings: the held reminder goes on the next tick.
    proc.send({ cfg: { quietWindow: null } })
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] not at night'])
  })

  test('outside the quiet window a due reminder goes as usual', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    put(box, { id: 'eeeee2', text: 'by day', at: Date.now() - 1000, next: Date.now() - 1000 })
    await scheduler(box, {
      quietWindow: { start: hhmm(Date.now() + HOUR), end: hhmm(Date.now() + 2 * HOUR), timeZone: 'UTC' },
    })
    await until(() => prompts(box).length === 1)
    assert.deepEqual(prompts(box), ['[board reminder] by day'])
  })

  test('a window with a bad zone is ignored with a line in the log, and the reminder goes', async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    put(box, { id: 'eeeee3', text: 'bad zone', at: Date.now() - 1000, next: Date.now() - 1000 })
    const proc = await scheduler(box, { quietWindow: { ...around(), timeZone: 'Mars/Olympus' } })
    await until(() => prompts(box).length === 1)
    assert.ok(
      proc.messages.some(
        m => (m as { log?: string }).log === 'schedule: quietWindow ignored: unknown time zone Mars/Olympus',
      ),
    )
  })
})

describe('category delivery', () => {
  for (const scenario of ['gone', 'offline', 'uncertain', 'waiting']) {
    test(`category delivery: ${scenario}`, async () => {
      const box = await sandbox()
      twoSessions(box, 's2')
      const now = Date.now()
      const key = scenario === 'gone' ? 'missing' : '@desk:remote'
      const laneRoute = {
        lane: 'other',
        ...(scenario === 'gone' && { missingSince: now - 60001 }),
        since: scenario === 'waiting' ? now : now - 610000,
        attempted: scenario === 'uncertain',
      }
      put(box, {
        id: 'aaaeb1',
        key,
        text: 'category prompt',
        from: { key: 's1', name: 'Author' },
        next: now,
        at: now,
        laneRoute,
      })
      await scheduler(box, {
        categories: [
          {
            id: 'other',
            title: 'Other',
            color: 'gray',
            laneMaster: { master: key, backup: 's2', by: 'owner', at: now },
          },
        ],
      })
      if (scenario === 'waiting') {
        await until(() => !!read(box, 'aaaeb1')?.tried)
        expect(prompts(box)).toEqual([])
        expect(read(box, 'aaaeb1')).toMatchObject({ key, laneRoute: { since: now } })
        expect(read(box, 'aaaeb1')?.why).toBeUndefined()
        return
      }
      await until(
        () =>
          !read(box, 'aaaeb1') &&
          prompts(box).some(p => p.includes(scenario === 'uncertain' ? 'unconfirmed' : 'Delivered to backup')),
      )
      const deliveries = box.calls().filter(a => a[1] === 'prompt' && a[3]?.includes('category prompt'))
      expect(deliveries.map(a => a[2])).toEqual(scenario === 'uncertain' ? [] : ['p2'])
    })
  }
})

for (const backup of [undefined, 's1']) {
  test(`review: a snapshot gap leaves the message for the master (backup ${backup})`, async () => {
    const box = await sandbox()
    herdrWith(box, 'idle')
    const now = Date.now()
    put(box, {
      id: 'abc171',
      key: 's2',
      text: 'gap',
      from: { key: 'author', name: 'Author' },
      next: now,
      laneRoute: { lane: 'other' },
    })
    await scheduler(box, { categories: [{ id: 'other', color: 'blue', laneMaster: { master: 's2', backup } }] })
    await until(() => read(box, 'abc171')?.why === 'gone' || read(box, 'abc171')?.key !== 's2')
    expect(read(box, 'abc171')).toMatchObject({ key: 's2', why: 'gone' })
    twoSessions(box, 's2')
    await until(() => prompts(box).length > 0)
    expect(
      box
        .calls()
        .filter(c => c[1] === 'prompt')
        .map(c => c[2]),
    ).toEqual(['p2'])
  })
}

test('a pending lane delivery follows its address after a visual move', async () => {
  const { categoriesEdited } = await import('../../src/adapters/config-file.ts')
  const box = await sandbox()
  twoSessions(box, 's2')
  put(box, {
    id: 'abc172',
    key: 's2',
    text: 'visual delivery',
    from: { key: 'author', name: 'Author' },
    next: Date.now(),
    laneRoute: { lane: 'oak/leaf' },
  })
  const cfg = {
    subLanes: true,
    categories: [
      {
        id: 'oak',
        group: 'Before',
        color: 'blue',
        paths: [],
        laneMaster: { master: 's2', backup: 's1', at: 1, by: 'owner' },
        subLanes: [{ id: 'leaf' }],
      },
    ],
  }
  expect(categoriesEdited(cfg, { op: 'move', id: 'oak', group: 'After', before: null }).ok).toBe(true)
  await scheduler(box, cfg)
  await until(() => !read(box, 'abc172') && prompts(box).some(p => p.includes('visual delivery')))
  expect(
    box
      .calls()
      .filter(c => c[1] === 'prompt' && c[3]?.includes('visual delivery'))
      .map(c => c[2]),
  ).toEqual(['p2'])
})

// `board thread …` (#379, entrypoints/thread-cli.ts) as an agent runs it, in this process: the
// board's database and schedule in a temp state folder, no board running. Each write prints one
// line; the watchers' events are schedule entries (services/work-threads.ts), which the scheduler
// test against the fake herdr sends (test/services/thread-events.test.ts).
import { expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeCard } from '../../src/adapters/cards.ts'
import { openDb } from '../../src/adapters/db.ts'
import { configDir, stateDir } from '../../src/adapters/paths.ts'
import { addEntry, askSleep, listEntries, removeEntry } from '../../src/adapters/schedule-store.ts'
import { appendEntry, findThread, threadsRev } from '../../src/adapters/work-thread-store.ts'
import { DEFAULT_CONFIG } from '../../src/core/categories.ts'
import { CLOSED_THREAD_NEWS, CLOSED_THREAD_STOP } from '../../src/core/notices.ts'
import { MAX_PER_SESSION, promptOf, type ScheduleEntry } from '../../src/core/schedule-rules.ts'
import { EVENT_FROM, NOTIFY_BY, type Party } from '../../src/core/work-threads.ts'
import { parseArgs, type ThreadCmdContext, threadCmd } from '../../src/entrypoints/thread-cli.ts'
import { veiledEntry } from '../../src/services/closed-veil.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import {
  CONTINUATION_KIND,
  CONTINUATION_NOTICE,
  continuationPrompt,
  continuationReady,
  recoverContinuations,
  retireContinuation,
} from '../../src/services/thread-continuation.ts'
import { beginThreadTurn, stopThreadTurn } from '../../src/services/thread-stop.ts'
import { heardSince, type NotifyTarget, postEntry } from '../../src/services/work-threads.ts'
import { isolatedHome } from '../support/env.ts'
import { root, sandbox } from '../support/sandbox.ts'

const NOW = Date.parse('2026-11-12T14:00:00Z')
const master: Party = { kind: 'session', key: '11111111-1111-4111-8111-111111111111', name: 'master' }
const mapper: Party = { kind: 'session', key: 'pane-wP:p2', name: 'atlas-mapper' }
const sessions: Record<string, Party> = { master, 'atlas-mapper': mapper }

function setUp(o: { threads?: unknown } = { threads: true }) {
  const dir = isolatedHome()
  const asks: { key: string; q: string }[] = []
  const run = async (actor: Party, args: string[], over: Partial<ThreadCmdContext> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await threadCmd(args, {
      cfg: { ...('threads' in o && { threads: o.threads }), port: 12422 },
      actor,
      lane: 'atlas',
      findSession: async w => sessions[w] ?? null,
      sessionAgent: async key => (key === worker.key ? 'codex' : null),
      setAsk: q => asks.push({ key: actor.kind === 'session' ? actor.key : 'owner', q }),
      out: l => out.push(l),
      err: l => err.push(l),
      now: NOW,
      ...over,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const json = async (actor: Party, args: string[], over: Partial<ThreadCmdContext> = {}) =>
    JSON.parse((await run(actor, [...args, '--json'], over)).out)
  return { dir, run, json, asks }
}

const events = (key: string): ScheduleEntry[] => listEntries().filter(e => e.key === key && e.by === 'threads')
/** The scheduler sent it: its entry goes. */
const deliver = (key: string): void => {
  for (const e of events(key)) removeEntry(e.id)
}

test("threads on: link --base says so and that a day's watches carry over (#472)", async () => {
  const { run, json } = setUp()
  assert.deepEqual(await run(master, ['link', '--base']), {
    code: 0,
    out: 'http://127.0.0.1:12422/ · threads on',
    err: '',
  })
  assert.deepEqual(await json(master, ['link', '--base']), {
    ok: true,
    url: 'http://127.0.0.1:12422/',
    threads: true,
    agents: true,
    day_watches: true,
  })
})

test('threads off: every command says so and fails; link --base answers, saying they are off', async () => {
  const { run, json } = setUp({})
  const r = await run(master, ['new', 'Import mapping'])
  assert.equal(r.code, 1)
  assert.equal(r.err, 'threads are off')
  assert.deepEqual(await json(master, ['list']), { ok: false, error: 'off', message: 'threads are off' })
  assert.deepEqual(await run(master, ['link', '--base']), {
    code: 0,
    out: 'http://127.0.0.1:12422/ · threads off',
    err: '',
  })
  assert.deepEqual(await json(master, ['link', '--base']), {
    ok: true,
    url: 'http://127.0.0.1:12422/',
    threads: false,
    agents: false,
    day_watches: true,
  })
  // Nothing was made: no database, no schedule.
  assert.equal(existsSync(join(stateDir(), 'board.db')), false)
  assert.equal(existsSync(join(stateDir(), 'schedule')), false)
})

test('a new thread keeps its text as its first note, written with it (#1755)', async () => {
  const { run, json } = setUp()
  const text = '--two header rows\nПроверь 50% строк в C:\\out dir\\a.csv'
  assert.deepEqual(await run(master, ['new', '--to', 'atlas-mapper', '--text', text, 'Map the 2019 price columns']), {
    code: 0,
    out: 'ok · atlas-1 · doing · atlas-mapper',
    err: '',
  })
  const { entries } = (await json(mapper, ['show', 'atlas-1'])) as { entries: { type: string; text?: string }[] }
  assert.deepEqual(entries.map(e => [e.type, e.text ?? '']).at(-1), ['note', text])
  assert.equal(entries.length, 2)
  // Too long: refused, and no thread is made without it.
  const long = await run(master, ['new', '--text', 'x'.repeat(4001), 'Too long'])
  assert.equal(long.code, 1)
  assert.match(long.err, /more than 4000 characters/)
  assert.equal((await json(master, ['list', '--all'])).threads.length, 1)
  // Without a text it is one entry, as before.
  await run(master, ['new', 'Plain'])
  assert.equal((await json(master, ['show', 'atlas-2'])).entries.length, 1)
})

test("the worked example (3.7): the master hears one line of the worker's result, the report stays on the board", async () => {
  const { dir, run } = setUp()
  assert.deepEqual(await run(master, ['new', '--lane', 'atlas', 'Import mapping for the order feed']), {
    code: 0,
    out: 'ok · atlas-1 · next',
    err: '',
  })
  assert.equal(
    (await run(master, ['new', '--parent', 'atlas-1', '--to', 'atlas-mapper', 'Map the 2019 price columns'])).out,
    'ok · atlas-2 · doing · atlas-mapper',
  )
  // The master's own changes are not news to it; the assignee hears it is its work (#1314), and has read that.
  const [handed, ...others] = listEntries()
  assert.deepEqual(others, [])
  assert.equal(handed?.key, mapper.kind === 'session' ? mapper.key : '')
  deliver('pane-wP:p2')
  const report = join(dir, 'out', 'mapping-report.md')
  mkdirSync(join(dir, 'out'))
  writeFileSync(report, `# Mapping\n${'row ok\n'.repeat(1200)}`)
  const posted = await run(mapper, [
    'post',
    'atlas-2',
    '--status',
    'done',
    '--summary',
    '217 rows mapped, 3 flagged in the report',
    '--file',
    report,
  ])
  assert.equal(posted.out, 'ok · atlas-2 · done · 1 file')
  const [event, ...more] = listEntries()
  assert.deepEqual(more, [])
  assert.ok(event)
  assert.equal(event.key, master.kind === 'session' ? master.key : '')
  assert.equal(event.by, 'threads')
  assert.deepEqual(event.from, { key: 'threads', name: 'threads' })
  assert.equal(event.noWake, true)
  assert.equal(event.next, NOW)
  assert.equal(
    promptOf(event, NOW),
    '[board reminder from threads] atlas-2 done: 217 rows mapped, 3 flagged in the report. More: board thread changes',
  )
  // The report went to the board's state folder, not into anyone's context.
  const shown = (await run(master, ['show', 'atlas-2'])).out
  const path = shown.match(/file mapping-report\.md \(\d+ KB\) (\S+)/)?.[1]
  assert.ok(path, shown)
  assert.ok(path.startsWith(join(stateDir(), 'thread-files')))
  assert.equal(readFileSync(path, 'utf8'), readFileSync(report, 'utf8'))
  // The parent says its last sub-thread closed; the master reads it with changes.
  const changes = (await run(master, ['changes'])).out.split('\n')
  assert.deepEqual(changes, [
    'atlas-2 · done · atlas-mapper · Map the 2019 price columns · 217 rows mapped, 3 flagged in the report · +1',
    'atlas-1 · next · Import mapping for the order feed · +1',
  ])
  // Read: the pending event says nothing more, and goes.
  assert.deepEqual(events(master.kind === 'session' ? master.key : ''), [])
})

test('a session never hears of its own change; a watcher hears of the others, once', async () => {
  const { run } = setUp()
  await run(master, ['new', 'Map the 2019 price columns'])
  await run(mapper, ['watch', 'atlas-1', '--what', 'all'])
  await run(mapper, ['post', 'atlas-1', 'started on the price columns'])
  assert.deepEqual(events(mapper.kind === 'session' ? mapper.key : ''), [])
  assert.deepEqual(listEntries(), [], 'a plain note is not a status change: the master hears nothing')
  await run(master, ['post', 'atlas-1', 'the 2019 sheet is in the shared folder'])
  const [e] = events(mapper.kind === 'session' ? mapper.key : '')
  assert.equal(e?.text, 'atlas-1 +1. More: board thread changes')
})

test('ten changes before the event goes out are one line; the next one waits out the gap', async () => {
  const { run } = setUp({ threads: { events: { gapSec: 60 } } })
  const key = master.kind === 'session' ? master.key : ''
  for (let i = 1; i <= 10; i++) await run(master, ['new', `Part ${i}`])
  for (let i = 1; i <= 10; i++)
    await run(mapper, ['post', `atlas-${i}`, '--status', 'done', '--summary', `part ${i} done`])
  const [one, ...more] = events(key)
  assert.deepEqual(more, [])
  assert.equal(
    one?.text,
    'atlas-1 done: part 1 done · atlas-2 done: part 2 done · atlas-3 done: part 3 done · and 7 more. More: board thread changes',
  )
  assert.equal(one?.next, NOW, 'the first after a quiet spell is due at once')
  deliver(key)
  await run(mapper, ['post', 'atlas-1', '--status', 'doing', '--summary', 'reopened: two rows were off'], {
    now: NOW + 5000,
  })
  const [later] = events(key)
  assert.equal(later?.next, NOW + 60_000, 'no sooner than the gap after the last one')
  assert.equal(later?.text, 'atlas-1 doing: reopened: two rows were off. More: board thread changes')
})

test('ask: the thread waits on the owner with the question, the card asks; a session done there is only proposed', async () => {
  const { run, asks } = setUp()
  await run(master, ['new', '--to', 'atlas-mapper', 'Pick the price list'])
  assert.equal((await run(mapper, ['ask', '1', 'Which price list wins, 2019 or 2020?'])).out, 'ok · atlas-1 · owner')
  assert.deepEqual(asks, [{ key: 'pane-wP:p2', q: 'Which price list wins, 2019 or 2020?' }])
  const [e] = events(master.kind === 'session' ? master.key : '')
  assert.equal(e?.text, 'atlas-1 needs the owner: Which price list wins, 2019 or 2020?. More: board thread changes')
  assert.equal(
    (await run(mapper, ['done', 'atlas-1', 'the 2019 list, as in the contract'])).out,
    'ok · atlas-1 · owner · proposed done, the owner confirms',
  )
  assert.match(
    (await run(master, ['list'])).out,
    /^atlas-1 · owner, proposed done · atlas-mapper · Pick the price list/,
  )
})

test('keys: a bare number in the lane, an id prefix, the whole key; refusals say why', async () => {
  const { json, run } = setUp()
  const made = await json(master, ['new', 'Import mapping'])
  assert.equal(made.ok, true)
  const id: string = made.thread.id
  assert.equal((await json(master, ['show', '1'])).thread.key, 'atlas-1')
  assert.equal((await json(master, ['show', id.slice(0, 8)])).thread.key, 'atlas-1')
  assert.equal((await json(master, ['show', 'ATLAS-1'])).thread.key, 'atlas-1')
  assert.equal((await json(master, ['show', 'atlas-9'])).error, 'not_found')
  assert.equal((await json(master, ['show', '2'], { lane: null })).error, 'no_lane')
  assert.equal((await json(master, ['new', 'x'], { lane: null })).error, 'no_lane')
  assert.equal((await json(master, ['post', 'atlas-1'])).error, 'empty')
  assert.equal((await json(master, ['post', 'atlas-1', '--status', 'finished'])).error, 'usage')
  assert.equal((await json(master, ['new', 'x'.repeat(81)])).error, 'title_long')
  assert.equal((await json(master, ['post', 'atlas-1', '--summary', 'y'.repeat(161)])).error, 'summary_long')
  // share is a request for the owner (#394): it is taken, and nothing goes anywhere from here
  assert.equal((await json(master, ['share', 'atlas-1', 'ben'])).ok, true)
  const r = await run(master, ['frobnicate'])
  assert.equal(r.code, 1)
  assert.match(r.err, /^no command "board thread frobnicate"\nboard thread new/)
})

test('sub-threads: one level, the last one closing tells the parent; a parent with no child left open says so', async () => {
  const { json, run } = setUp()
  await run(master, ['new', 'Import mapping'])
  await run(master, ['new', '--parent', 'atlas-1', 'Prices'])
  await run(master, ['new', '--parent', 'atlas-1', 'Taxes'])
  assert.equal((await json(master, ['new', '--parent', 'atlas-2', 'Deeper'])).error, 'nested')
  await run(mapper, ['done', 'atlas-2', 'prices mapped'])
  const key = master.kind === 'session' ? master.key : ''
  assert.equal(events(key)[0]?.text, 'atlas-2 done: prices mapped. More: board thread changes')
  await run(mapper, ['post', 'atlas-3', '--status', 'dropped', '--summary', 'taxes come from the ERP'])
  assert.equal(
    events(key)[0]?.text,
    'atlas-2 done: prices mapped · atlas-3 dropped: taxes come from the ERP. More: board thread changes',
  )
  const parent = await json(master, ['show', 'atlas-1'])
  assert.deepEqual(
    parent.entries.map((e: { type: string; text: string }) => [e.type, e.text]),
    [
      ['system', ''],
      ['system', 'all 2 sub-threads closed'],
    ],
  )
  assert.equal((await run(master, ['show', 'atlas-1'])).out.split('\n')[1]?.includes('1 of 2 sub-threads done'), true)
})

test('watches: --wake leaves the flag off, --idle waits for a free session, unwatch stops it', async () => {
  const { run } = setUp()
  await run(master, ['new', 'Import mapping'])
  const watcher: Party = { kind: 'session', key: 'cleo-1', name: 'cleo' }
  assert.equal(
    (await run(watcher, ['watch', '--lane', 'atlas', '--wake', '--idle'])).out,
    'ok · lane atlas · watched: status · when free · wakes you',
  )
  await run(mapper, ['done', 'atlas-1', 'mapped'])
  const [e] = events('cleo-1')
  assert.equal(e?.noWake, undefined)
  assert.equal(e?.idle, true)
  assert.equal(e?.name, 'cleo')
  assert.equal((await run(watcher, ['unwatch', '--lane', 'atlas'])).out, 'ok · lane atlas · not watched')
  deliver('cleo-1')
  await run(mapper, ['post', 'atlas-1', '--status', 'doing'])
  assert.deepEqual(events('cleo-1'), [])
  assert.equal((await run({ kind: 'owner' }, ['watch', 'atlas-1'])).err, 'run it from a session, or pass --session')
})

test('changes --peek leaves the cursor and the pending event; changes moves both', async () => {
  const { run } = setUp()
  const key = master.kind === 'session' ? master.key : ''
  await run(master, ['new', 'Import mapping'])
  assert.equal((await run(master, ['changes'])).out, 'nothing new since you last asked')
  await run(mapper, ['done', 'atlas-1', 'mapped'])
  const line = 'atlas-1 · done · Import mapping · mapped · +1'
  assert.equal((await run(master, ['changes', '--peek'])).out, line)
  assert.equal(events(key).length, 1)
  assert.equal((await run(master, ['changes'])).out, line)
  assert.equal(events(key).length, 0)
  assert.equal((await run(master, ['changes'])).out, 'nothing new since you last asked')
})

test('list: open ones of the lane, 20 at most then a count; --mine, --done, --all', async () => {
  const { run } = setUp()
  for (let i = 1; i <= 23; i++) await run(mapper, ['new', `Part ${i}`])
  await run(master, ['new', '--lane', 'other', 'Elsewhere'])
  const lines = (await run(master, ['list'])).out.split('\n')
  assert.equal(lines.length, 21)
  assert.equal(lines.at(-1), 'and 3 more (--all)')
  expect(lines.every(l => !l.includes('Elsewhere'))).toBe(true)
  assert.equal((await run(master, ['list', '--all'])).out.split('\n').length, 24)
  assert.equal((await run(master, ['list', '--mine'])).out, 'other-1 · next · Elsewhere')
  await run(master, ['done', 'other-1'])
  assert.equal((await run(master, ['list', '--mine'])).out, 'no open threads')
  assert.equal((await run(master, ['list', '--mine', '--done'])).out, 'other-1 · done · Elsewhere')
})

test('files: copied whole, five at most, 5 MB each; a missing one refuses the post and leaves no entry', async () => {
  const { dir, json } = setUp()
  await json(master, ['new', 'Import mapping'])
  const f = join(dir, 'a b.md')
  writeFileSync(f, 'report')
  assert.equal((await json(mapper, ['post', 'atlas-1', '--file', join(dir, 'missing.md')])).error, 'file')
  assert.equal((await json(mapper, ['post', 'atlas-1', ...Array(6).fill(['--file', f]).flat()])).error, 'files')
  const big = join(dir, 'big.bin')
  writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1))
  assert.equal((await json(mapper, ['post', 'atlas-1', '--file', big])).error, 'file_big')
  const shown = await json(master, ['show', 'atlas-1'])
  assert.equal(shown.entries.length, 1, 'only the creation entry')
  const ok = await json(mapper, ['post', 'atlas-1', '--file', f, '--file', f, '--link', 'https://example.org/ticket/7'])
  assert.equal(ok.entry.files.length, 2)
  assert.equal(new Set(ok.entry.files.map((x: { ref: string }) => x.ref)).size, 2)
  assert.deepEqual(ok.entry.links, [{ url: 'https://example.org/ticket/7' }])
  assert.equal((await json(mapper, ['post', 'atlas-1', '--link', 'javascript:alert(1)'])).error, 'link')
})

test('agents off: a session cannot write, the owner can; reads still work', async () => {
  const { json } = setUp({ threads: { agents: false } })
  assert.equal((await json(master, ['new', 'Import mapping'])).error, 'agents_off')
  assert.equal((await json({ kind: 'owner' }, ['new', 'Import mapping'])).thread.key, 'atlas-1')
  assert.equal((await json(master, ['show', 'atlas-1'])).thread.title, 'Import mapping')
})

test('every write is in the journal; watches and cursors are not', async () => {
  const { run } = setUp()
  await run(master, ['new', 'Import mapping'])
  await run(mapper, ['watch', 'atlas-1'])
  await run(mapper, ['post', 'atlas-1', 'a note'])
  await run(master, ['changes'])
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    const rows = db.db.query("SELECT op, ref, by FROM journal WHERE store = 'threads' ORDER BY seq").all() as {
      op: string
      by: string
    }[]
    assert.deepEqual(
      rows.map(r => [r.op, JSON.parse(r.by).name]),
      [
        ['new', 'master'],
        ['post', 'atlas-mapper'],
      ],
    )
  } finally {
    db.close()
  }
})

test('a watch hears only what came after it began, also for a session that watched before', async () => {
  const { run } = setUp()
  const key = master.kind === 'session' ? master.key : ''
  await run(master, ['new', 'Import mapping'])
  await run(mapper, ['new', 'Prices'])
  await run(mapper, ['new', 'Taxes'])
  await run(mapper, ['done', 'atlas-2', 'old news'])
  await run(mapper, ['done', 'atlas-3', 'old news too'])
  await run(master, ['watch', '--lane', 'atlas'])
  await run(mapper, ['new', 'Rates'])
  await run(mapper, ['done', 'atlas-4', 'fresh'])
  assert.deepEqual(
    events(key).map(e => e.text),
    ['atlas-4 done: fresh. More: board thread changes'],
  )
  // Watching again later starts again from then.
  await run(master, ['unwatch', '--lane', 'atlas'])
  await run(mapper, ['done', 'atlas-1', 'more old news'])
  await run(master, ['watch', '--lane', 'atlas'])
  for (const e of events(key)) removeEntry(e.id)
  await run(mapper, ['post', 'atlas-4', '--status', 'doing', '--summary', 'reopened'], { now: NOW + 120_000 })
  assert.deepEqual(
    events(key).map(e => e.text),
    ['atlas-4 doing: reopened. More: board thread changes'],
  )
})

test('watch --idle on a lane holds the line for a free session, also over the creator’s own watch; --mine hears what is yours', async () => {
  const { run } = setUp()
  const key = master.kind === 'session' ? master.key : ''
  await run(master, ['new', 'Import mapping'])
  await run(master, ['watch', '--lane', 'atlas', '--idle'])
  await run(mapper, ['done', 'atlas-1', 'mapped'])
  assert.equal(events(key)[0]?.idle, true)
  const cleo: Party = { kind: 'session', key: 'cleo-1', name: 'cleo' }
  await run(cleo, ['watch', '--mine'])
  await run(master, ['new', '--to', 'cleo', 'Check the totals'], { findSession: async () => cleo })
  deliver('cleo-1')
  await run(mapper, ['post', 'atlas-2', '--status', 'waiting', '--waiting', 'the ERP export'])
  assert.equal(events('cleo-1')[0]?.text, 'atlas-2 waiting: the ERP export. More: board thread changes')
})

test('a pending event the scheduler claimed meanwhile goes as it is; the new one follows it, from where it ended', async () => {
  const { run } = setUp()
  const key = master.kind === 'session' ? master.key : ''
  await run(master, ['new', 'Prices'])
  await run(master, ['new', 'Taxes'])
  await run(mapper, ['done', 'atlas-1', 'prices mapped'])
  const [first] = events(key)
  assert.ok(first)
  // The scheduler claims it, as it does before typing it in.
  const file = join(stateDir(), 'schedule', `${first.id}.json`)
  writeFileSync(file, JSON.stringify({ ...first, claim: { pid: 1, at: Date.now() } }))
  await run(mapper, ['done', 'atlas-2', 'taxes mapped'], { now: NOW + 1000 })
  const all = events(key).sort((a, b) => a.next - b.next)
  assert.deepEqual(
    all.map(e => [e.text, e.next]),
    [
      ['atlas-1 done: prices mapped. More: board thread changes', NOW],
      ['atlas-2 done: taxes mapped. More: board thread changes', NOW + 60_000],
    ],
  )
})

test('two commands writing at once leave one pending event for a watcher', async () => {
  const { run } = setUp()
  const key = master.kind === 'session' ? master.key : ''
  for (let i = 1; i <= 6; i++) await run(master, ['new', `Part ${i}`])
  const cfg = join(process.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfg, { recursive: true })
  writeFileSync(
    join(cfg, 'config.json'),
    JSON.stringify({ language: 'en', port: 9, wakeUrl: 'http://127.0.0.1:9/', threads: true }),
  )
  const cli = join(import.meta.dir, '..', '..', 'src', 'entrypoints', 'cli.ts')
  const procs = Array.from({ length: 6 }, (_, i) =>
    Bun.spawn([process.execPath, cli, 'thread', 'done', `atlas-${i + 1}`, `part ${i + 1} mapped`], {
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: `worker-${i + 1}`, HERDR_PANE_ID: '' },
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )
  const outs = await Promise.all(
    procs.map(async p => `${await new Response(p.stdout).text()}${await new Response(p.stderr).text()}`),
  )
  for (const [i, o] of outs.entries()) assert.equal(o.trim(), `ok · atlas-${i + 1} · done`)
  const pending = events(key)
  assert.equal(pending.length, 1, JSON.stringify(pending.map(e => e.text)))
  expect(pending[0]?.text).toMatch(/· and 3 more\. More: board thread changes$/)
})

test('flags: one a command does not take is refused; done keeps its file; text after -- may start with --', async () => {
  const { dir, json, run } = setUp()
  await run(master, ['new', 'Import mapping'])
  const typo = await run(mapper, ['post', 'atlas-1', '--stauts', 'done'])
  assert.equal(typo.code, 1)
  assert.match(typo.err, /^board thread post does not take --stauts/)
  assert.equal((await json(mapper, ['done', 'atlas-1', '--status', 'doing'])).error, 'usage')
  const report = join(dir, 'report.md')
  writeFileSync(report, 'the report')
  const done = await json(mapper, ['done', 'atlas-1', 'mapped', '--file', report])
  assert.equal(done.thread.summary, 'mapped')
  assert.equal(done.entry.files.length, 1)
  const note = JSON.parse((await run(mapper, ['post', 'atlas-1', '--json', '--', '--- result ---', '--json'])).out)
  assert.equal(note.entry.text, '--- result --- --json')
  assert.equal((await json(mapper, ['post', 'atlas-1', '--reply', 'zzz', 'x'])).error, 'no_entry')
  assert.equal((await json(mapper, ['post', 'atlas-1', '--status', 'doing', '--waiting', 'CI'])).error, 'waiting')
})

test('changes past a screen: the newest 20, nothing marked read; --all lists them and marks them', async () => {
  const { run } = setUp()
  for (let i = 1; i <= 23; i++) await run(master, ['new', `Part ${i}`])
  for (let i = 1; i <= 23; i++) await run(mapper, ['done', `atlas-${i}`, `part ${i}`])
  const first = (await run(master, ['changes'])).out.split('\n')
  assert.equal(first.length, 21)
  assert.equal(first.at(-1), 'and 3 more: board thread changes --all lists them all; none is marked read until then')
  assert.equal((await run(master, ['changes', '--all'])).out.split('\n').length, 23)
  assert.equal((await run(master, ['changes'])).out, 'nothing new since you last asked')
})

test("a lane id in another case than the categories' is the same lane", async () => {
  const { run } = setUp()
  assert.equal((await run(master, ['new', 'Import mapping'], { lane: 'ATLAS' })).out, 'ok · atlas-1 · next')
  assert.equal(
    (await run(master, ['show', '1'], { lane: 'Atlas' })).out.split('\n')[0],
    'atlas-1 · next · Import mapping',
  )
})

test("a shared thread (#394): the owner's entry from the command waits for the page; a session's goes to the board", async () => {
  const { run, json } = setUp()
  await run(master, ['new', 'Import mapping'])
  const { withThreadsDb } = await import('../../src/services/work-threads.ts')
  const { shareThread } = await import('../../src/services/work-share.ts')
  const { findThread } = await import('../../src/adapters/work-thread-store.ts')
  withThreadsDb(true, db => {
    if (!db) throw new Error('no db')
    const h = findThread(db, 'atlas-1', null)
    shareThread({ db, cfg: { agents: true, gapSec: 60, share: true }, actor: { kind: 'owner' }, now: NOW, me: '' }, h, {
      kind: 'peer',
      peer: `B${'b'.repeat(42)}`,
      topic: `B${'b'.repeat(42)}/${h.id}`,
    })
  })
  const asked: string[] = []
  const sendOut = async (_t: string, entry: string) => {
    asked.push(entry)
    return { out: 'sent' }
  }
  const owner = await run({ kind: 'owner' }, ['post', 'atlas-1', 'from a plain terminal'], { sendOut })
  expect(owner.out).toContain("held for the owner: the owner's own: send it from the board's page")
  expect(asked).toEqual([])
  const agent = await json(master, ['post', 'atlas-1', '--status', 'doing', 'on it'], { sendOut })
  expect(agent.out).toBe('sent')
  expect(asked).toEqual([agent.entry.id])
  const quiet = await json(master, ['post', 'atlas-1', '--private', 'notes'], { sendOut })
  expect(quiet.out).toBeUndefined()
  expect(asked).toHaveLength(1)
})

test('#693 owner post schedules immediate wake delivery to assignee (or creator when unassigned); agent post routes as before', async () => {
  const { run } = setUp()
  const owner: Party = { kind: 'owner' }
  const anna: Party = { kind: 'session', key: 'anna-1', name: 'anna' }
  const ben: Party = { kind: 'session', key: '@server-1:ben-1', name: 'ben' }
  await run(anna, ['new', 'Unassigned thread'])
  await run(master, ['new', '--to', 'ben', 'Assigned to node'], { findSession: async () => ben })
  // Even if the assignee unwatched the thread, an owner post still reaches and wakes it.
  await run(ben, ['unwatch', 'atlas-2'])

  // Owner post on unassigned thread reaches creator immediately without noWake.
  await run(owner, ['post', 'atlas-1', 'please check rows'])
  const [e1] = events('anna-1')
  expect(e1).toMatchObject({
    key: 'anna-1',
    next: NOW,
    text: 'atlas-1 (owner): please check rows. More: board thread changes',
  })
  expect(e1?.noWake).toBeUndefined()
  expect(e1?.idle).toBeUndefined()
  expect(e1?.ownerPosts).toMatchObject([
    { thread: e1?.ownerPosts?.[0]?.thread ?? '', key: 'atlas-1', target: { key: 'anna-1', name: 'anna' } },
  ])
  expect(typeof e1?.ownerPosts?.[0]?.seq).toBe('number')

  // Owner post on assigned thread reaches node assignee immediately without noWake.
  await run(owner, ['post', 'atlas-2', 'recheck column B'])
  const [e2] = events('@server-1:ben-1')
  expect(e2).toMatchObject({
    key: '@server-1:ben-1',
    next: NOW,
    text: 'atlas-2 (owner): recheck column B. More: board thread changes',
  })
  expect(e2?.noWake).toBeUndefined()
  expect(e2?.ownerPosts?.[0]?.key).toBe('atlas-2')

  // Owner post on owner-created thread with no assignee schedules nothing.
  await run(owner, ['new', 'Owner only'])
  await run(owner, ['post', 'atlas-3', 'self note'])
  expect(listEntries().filter(e => e.text.includes('atlas-3'))).toEqual([])

  // Agent post routes as before: creator hears status change with noWake, poster gets no echo, no ownerPosts.
  deliver('anna-1')
  await run(mapper, ['post', 'atlas-1', '--status', 'doing', 'agent working'])
  const [e3] = events('anna-1')
  expect(e3?.noWake).toBe(true)
  expect(e3?.ownerPosts).toBeUndefined()
  expect(events(mapper.kind === 'session' ? mapper.key : '')).toEqual([])

  // Unwatched assignee with no prior cursor still sees only the owner post on `board thread changes`, not prior entries.
  const cleo: Party = { kind: 'session', key: 'cleo-no-cursor', name: 'cleo' }
  await run(master, ['new', 'Before cleo'])
  await run(master, ['new', '--to', 'cleo', 'Cleo task'], { findSession: async () => cleo })
  await run(cleo, ['unwatch', 'atlas-5'])
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    db.write('test', tx => tx.db.query('DELETE FROM thread_cursor WHERE session = ?').run('cleo-no-cursor'))
  } finally {
    db.close()
  }
  await run(owner, ['post', 'atlas-5', 'wake cleo'])
  const cleoChanges = (await run(cleo, ['changes'])).out.split('\n')
  expect(cleoChanges).toEqual(['atlas-5 · doing · cleo · Cleo task · +1'])

  // Status-only owner post (no text, files or links) does NOT wake a sleeper or bypass gapSec.
  const dan: Party = { kind: 'session', key: 'dan-1', name: 'dan' }
  await run(master, ['new', '--to', 'dan', 'Status only task'], { findSession: async () => dan })
  deliver('dan-1')
  await run(dan, ['unwatch', 'atlas-6'])
  await run(owner, ['post', 'atlas-6', '--status', 'dropped'])
  expect(events('dan-1')).toEqual([])

  // Even when watching (`--what status`), status-only owner post keeps noWake and respects gapSec.
  await run(dan, ['new', 'Watched status only'])
  deliver('dan-1')
  const { openDb: openThreadDb } = await import('../../src/adapters/db.ts')
  const { threadByKey: byKey } = await import('../../src/adapters/work-thread-store.ts')
  const { postEntry } = await import('../../src/services/work-threads.ts')
  await run(owner, ['post', 'atlas-7', '--status', 'dropped'])
  expect(events('dan-1')[0]?.noWake).toBe(true)
  expect(events('dan-1')[0]?.ownerPosts).toBeUndefined()
  deliver('dan-1')

  // Board-written post authored by owner without directOwner (e.g. internal verify/share note) does NOT wake.
  const d = openThreadDb({ create: false })
  assert.ok(d)
  try {
    const h = byKey(d, 'atlas-6')
    if (!h) throw new Error('missing atlas-6')
    const cfg = { agents: true, gapSec: 60, share: true }
    postEntry({ db: d, cfg, actor: owner, now: NOW }, h, { type: 'note', text: 'internal note', noDirect: true })
    expect(events('dan-1')).toEqual([])
  } finally {
    d.close()
  }

  // Long owner post (> 300 chars) keeps full text (up to MAX_TEXT), not clipped to 160 chars.
  const longText = `Please check every row: ${'x'.repeat(320)} END_MARKER`
  await run(owner, ['post', 'atlas-1', longText])
  const [longEvt] = events('anna-1')
  expect(longEvt?.text).toContain('END_MARKER')
  expect((longEvt?.text ?? '').length).toBeGreaterThan(320)
})

test('threads follow the assignee unless the lane was set explicitly (#903)', async () => {
  const { json } = setUp()
  const owner: Party = { kind: 'owner' }
  const worker: Party = { kind: 'session', key: 'worker-1', name: 'Worker' }
  const backup: Party = { kind: 'session', key: 'backup-1', name: 'Backup' }
  const unknown: Party = { kind: 'session', key: 'unknown-1', name: 'Unknown' }
  const lanes: Record<string, string | null> = {
    'worker-1': 'agent-board',
    'backup-1': 'acme',
    'unknown-1': null,
  }
  const byName: Record<string, Party> = { worker, backup, unknown, master }
  const opts = {
    lane: 'personal',
    findSession: async (w: string) => byName[w] ?? null,
    sessionLane: async (k: string) => lanes[k] ?? null,
  }

  // 1. new --to <session> (no --lane) uses the assignee's lane, and works even when creator has lane: null.
  const created = await json(master, ['new', '--to', 'worker', 'Fix lanes'], opts)
  expect(created.thread.lane).toBe('agent-board')
  expect(created.thread.key).toBe('agent-board-1')
  expect(created.entry.set.laneDefault).toBeUndefined()

  const byOwner = await json(owner, ['new', '--to', 'worker', 'Owner task'], { ...opts, lane: null })
  expect(byOwner.thread.lane).toBe('agent-board')
  expect(byOwner.thread.key).toBe('agent-board-2')

  // 2. new --lane <explicit> --to <session> keeps the explicit lane.
  const explicitNew = await json(master, ['new', '--lane', 'personal', '--to', 'worker', 'Keep personal'], opts)
  expect(explicitNew.thread.lane).toBe('personal')
  expect(explicitNew.thread.key).toBe('personal-1')

  // 3. Default-lane thread moves on set --assignee <session>.
  const defThread = await json(master, ['new', 'Created in personal first'], opts)
  expect(defThread.thread.lane).toBe('personal')
  expect(defThread.thread.key).toBe('personal-2')
  expect(defThread.entry.set.laneDefault).toBe(true)

  const moved = await json(master, ['set', 'personal-2', '--assignee', 'worker'], opts)
  expect(moved.thread.lane).toBe('agent-board')
  expect(moved.thread.key).toBe('personal-2')

  // 4. Explicit-lane thread does NOT move on set --assignee <session>.
  const stayed = await json(master, ['set', 'personal-1', '--assignee', 'backup'], opts)
  expect(stayed.thread.lane).toBe('personal')

  // 5. Default thread pinned with set --lane (even to the same lane) does NOT move on later set --assignee.
  const pinnedBase = await json(master, ['new', 'Pinned later'], opts)
  expect(pinnedBase.thread.key).toBe('personal-3')
  await json(master, ['set', 'personal-3', '--lane', 'personal'], opts)
  const afterPin = await json(master, ['set', 'personal-3', '--assignee', 'worker'], opts)
  expect(afterPin.thread.lane).toBe('personal')

  // 6. set --assignee <session> --lane <explicit> uses the explicit lane.
  const explicitSet = await json(master, ['new', 'Both flags'], opts)
  const both = await json(master, ['set', explicitSet.thread.key, '--assignee', 'worker', '--lane', 'beta'], opts)
  expect(both.thread.lane).toBe('beta')

  // 7. set --assignee none keeps the lane unchanged.
  const cleared = await json(master, ['set', 'personal-2', '--assignee', 'none'], opts)
  expect(cleared.thread.lane).toBe('agent-board')

  // 8. new --to when sessionLane is null falls back to creator's lane and stays default so later set moves it.
  const fallback = await json(master, ['new', '--to', 'unknown', 'Unknown lane first'], opts)
  expect(fallback.thread.lane).toBe('personal')
  expect(fallback.entry.set.laneDefault).toBe(true)
  const laterMoved = await json(master, ['set', fallback.thread.key, '--assignee', 'worker'], opts)
  expect(laterMoved.thread.lane).toBe('agent-board')

  // 9. Pre-existing thread created without laneDefault (e.g. direct createThread without flag) is untouched.
  const db = openDb({ create: false })
  assert.ok(db)
  let legacyKey = ''
  try {
    const { createThread } = await import('../../src/adapters/work-thread-store.ts')
    legacyKey = db.write('test', tx =>
      createThread(tx, { lane: 'personal', title: 'Legacy thread', status: 'next', author: master, at: NOW }),
    ).head.key
  } finally {
    db.close()
  }
  const legacyAfter = await json(master, ['set', legacyKey, '--assignee', 'worker'], opts)
  expect(legacyAfter.thread.lane).toBe('personal')
})

const worker = { kind: 'session', key: '22222222-2222-4222-8222-222222222222', name: 'worker' } as const satisfies Party

test.each([
  ['missing report', [], true],
  ['Codex missing report', [], true],
  ['pi bridge missing report', [], true],
  ['agy missing report', [], true],
  ['agy API failure', [], true],
  ['agy token limit', [], true],
  ['old report', [], true],
  ['done', ['--status', 'done'], false],
  ['waiting', ['--waiting', 'CI'], false],
  ['report', ['--state', 'Checked the input'], false],
  ['foreign report', ['--summary', 'Master checked the input'], true],
  ['foreign assignment', [], false],
  ['card wait', [], false],
  ['card ask', [], false],
  ['reminder', [], false],
  ['turn-resume reminder', [], false],
  ['queued sleep', [], true],
  ['self assignment', [], false],
  ['active verify', [], false],
  ['held verify', [], false],
  ['API failure', [], true],
] as const)('thread Stop · %s', async (scenario, post, expected) => {
  const harness =
    scenario === 'Codex missing report'
      ? 'codex'
      : scenario === 'pi bridge missing report'
        ? 'pi'
        : scenario.startsWith('agy ')
          ? 'agy'
          : null
  const assignee = harness === 'pi' ? mapper : worker
  const box = harness ? await sandbox() : null
  box?.state({ 'agent get w1:p2': { result: { agent: { agent: harness, agent_session: { value: assignee.key } } } } })
  const { dir, run, json } = setUp({ threads: { cases: true } })
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ threads: { cases: true } }))
  const made = await run(
    scenario === 'self assignment' ? worker : master,
    ['new', '--to', scenario === 'foreign assignment' ? 'atlas-mapper' : 'worker', 'Map prices'],
    {
      findSession: async name => (name === 'worker' ? assignee : (sessions[name] ?? null)),
    },
  )
  expect(made.code).toBe(0)
  async function hook(event: string) {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(
          root,
          harness === 'codex' || harness === 'agy' ? `src/entrypoints/${harness}-hook.ts` : 'src/entrypoints/hook.ts',
        ),
      ],
      {
        env: {
          ...process.env,
          HERDR_PANE_ID: 'w1:p2',
          PI_CODING_AGENT: harness === 'pi' ? '1' : '',
          CODEX_THREAD_ID: worker.key,
          // Its own, never that of an Antigravity session these tests run in (#1194).
          ANTIGRAVITY_CONVERSATION_ID: harness === 'agy' ? worker.key : '',
          ...(box && {
            HERDR_BIN_PATH: box.env.HERDR_BIN_PATH,
            FAKE_HERDR_STATE: box.env.FAKE_HERDR_STATE,
            FAKE_HERDR_LOG: box.env.FAKE_HERDR_LOG,
          }),
        },
        stdin: new TextEncoder().encode(
          JSON.stringify(
            harness === 'agy'
              ? {
                  hookEventName: event === 'UserPromptSubmit' ? 'PreInvocation' : 'Stop',
                  conversationId: worker.key,
                  cwd: dir,
                  invocationNum: 1,
                  ...(event !== 'UserPromptSubmit' && {
                    terminationReason:
                      scenario === 'agy API failure'
                        ? 'ERROR'
                        : scenario === 'agy token limit'
                          ? 'MAX_TOKEN_BUDGET_EXCEEDED'
                          : 'NO_TOOL_CALL',
                    fullyIdle: true,
                  }),
                }
              : {
                  hook_event_name: event,
                  session_id: worker.key,
                  cwd: dir,
                  prompt: 'Continue',
                  ...(event === 'StopFailure' && { error: 'server_error' }),
                },
          ),
        ),
        stdout: 'ignore',
        stderr: 'inherit',
      },
    )
    expect(await proc.exited).toBe(0)
  }
  if (scenario === 'old report')
    expect((await run(worker, ['post', 'atlas-1', '--summary', 'Started earlier'])).code).toBe(0)
  await hook('UserPromptSubmit')
  if (post.length)
    expect((await run(scenario === 'foreign report' ? master : worker, ['post', 'atlas-1', ...post])).code).toBe(0)
  if (scenario === 'card wait') writeCard(worker.key, { wait: 'CI' })
  if (scenario === 'card ask') writeCard(worker.key, { ask: 'Approve?' })
  const reminder =
    scenario === 'reminder' || scenario === 'turn-resume reminder'
      ? addEntry({
          key: worker.key,
          ...(scenario === 'turn-resume reminder' && { kind: 'turn-resume' }),
          text: 'Check CI',
          next: Date.now() + 60_000,
        })
      : null
  // `board sleep --self` as the last step of a turn queues it before Stop runs.
  if (scenario === 'queued sleep') askSleep({ key: worker.key, name: worker.name, by: 'agent' })
  if (scenario === 'active verify' || scenario === 'held verify') {
    const db = openDb({ create: false })
    assert.ok(db)
    try {
      const head = findThread(db, 'atlas-1', 'atlas')
      assert.ok(head)
      db.write('verifier', tx =>
        appendEntry(tx, head.id, {
          at: NOW,
          author: master,
          type: 'system',
          set: {
            status: 'done',
            hold: true,
            ...(scenario === 'active verify' && {
              verifier: { key: mapper.key, name: mapper.name, at: NOW, until: NOW + 60_000 },
            }),
          },
        }),
      )
    } finally {
      db.close()
    }
  }
  const before = await json(master, ['show', 'atlas-1'])
  const reminders = () => listEntries().filter(e => e.by === 'thread-stop')
  const stop = scenario === 'API failure' ? 'StopFailure' : 'Stop'
  await Promise.all([hook(stop), hook(stop)])
  expect(reminders()).toHaveLength(expected ? 1 : 0)
  expect(await json(master, ['show', 'atlas-1'])).toEqual(before)
  const verify = scenario === 'active verify' || scenario === 'held verify'
  if (scenario === 'card wait' || scenario === 'card ask' || reminder || verify) {
    writeCard(worker.key, { wait: '', ask: '' })
    if (reminder) removeEntry(reminder.id)
    if (verify) expect((await run(master, ['post', 'atlas-1', '--status', 'doing'])).code).toBe(0)
    await hook('UserPromptSubmit')
    await hook('Stop')
    expect(reminders()).toHaveLength(1)
  }
  if (expected) {
    const [entry] = reminders()
    assert.ok(entry)
    expect(entry.key).toBe(master.key)
    expect(promptOf(entry, entry.next)).toStartWith('[board reminder from threads] atlas-1 still doing')
    removeEntry(entry.id)
    await hook('Stop')
    expect(reminders()).toHaveLength(0)
    await hook('UserPromptSubmit')
    await hook('Stop')
    expect(reminders()).toHaveLength(0)
    expect((await run(assignee, ['post', 'atlas-1', '--summary', 'Made progress'])).code).toBe(0)
    await hook('UserPromptSubmit')
    await hook('Stop')
    expect(reminders()).toHaveLength(1)
  }
})

test('thread Stop · begin leaves turn state alone without an exact doing assignment', async () => {
  const { run } = setUp()
  const turns = join(stateDir(), 'thread-turns')
  expect((await run(master, ['new', '--lane', 'atlas', 'Unassigned work'])).code).toBe(0)
  beginThreadTurn(worker.key)
  expect(existsSync(turns)).toBe(false)
})

test('thread Stop · stop leaves turn state alone after the only doing thread closes', async () => {
  const { run } = setUp()
  const turns = join(stateDir(), 'thread-turns')
  const assign = { findSession: async () => worker }
  expect((await run(master, ['new', '--to', 'worker', 'Assigned work'], assign)).code).toBe(0)
  beginThreadTurn(worker.key)
  const [file] = readdirSync(turns)
  assert.ok(file)
  const snapshot = readFileSync(join(turns, file), 'utf8')
  expect((await run(master, ['post', 'atlas-1', '--status', 'done'])).code).toBe(0)
  expect(stopThreadTurn(worker.key)).toBe(false)
  expect(readFileSync(join(turns, file), 'utf8')).toBe(snapshot)
})

test('thread Stop · a later eligible turn prunes closed thread marks and keeps open ones', async () => {
  const { run, json } = setUp()
  const assign = { findSession: async () => worker }
  for (const title of ['Will close', 'Still open'])
    expect((await run(master, ['new', '--to', 'worker', title], assign)).code).toBe(0)
  beginThreadTurn(worker.key, 1000)
  expect(stopThreadTurn(worker.key)).toBe(true)
  const turns = join(stateDir(), 'thread-turns')
  const [file] = readdirSync(turns)
  assert.ok(file)
  const state = () => JSON.parse(readFileSync(join(turns, file), 'utf8'))
  expect(state().sent).toHaveLength(2)
  expect((await run(master, ['post', 'atlas-1', '--status', 'done'])).code).toBe(0)
  const open = await json(master, ['show', 'atlas-2'])
  beginThreadTurn(worker.key, 2000)
  expect(state().sent).toEqual([open.thread.id])
})

test.each([
  ['fresh checkpoint', 'queued'],
  ['native receipt after interrupted dispatch', 'queued'],
  ['opt-out', undefined],
  ['off by default', undefined],
  ['wrong writer', undefined],
  ['wrong assignee', undefined],
  ['old checkpoint', undefined],
  ['closed', undefined],
  ['owner stop', undefined],
  ['wait', undefined],
  ['ask', undefined],
  ['pending reminder', undefined],
  ['queued sleep', 'queued'],
  ['new native turn supersedes a pending checkpoint', undefined],
] as const)('local continuation · %s', async (scenario, expected) => {
  const { run } = setUp({ threads: { cases: true } })
  expect(
    (
      await run(master, ['new', '--to', 'worker', 'Check the synthetic queue'], {
        findSession: async () => worker,
      })
    ).code,
  ).toBe(0)
  expect((await run(worker, ['set', 'atlas-1', '--continue', 'on'])).err).toContain('only its creator or the owner')
  if (scenario !== 'off by default') {
    expect((await run(master, ['set', 'atlas-1', '--continue', 'on'])).code).toBe(0)
  }
  if (scenario === 'opt-out')
    expect((await run({ kind: 'owner' }, ['set', 'atlas-1', '--continue', 'off'])).code).toBe(0)
  if (scenario === 'old checkpoint') expect((await run(worker, ['post', 'atlas-1', '--state', 'SYN-010'])).code).toBe(0)
  beginThreadTurn(worker.key, Date.now(), 'human input')
  if (scenario !== 'old checkpoint') {
    const post = [
      'post',
      'atlas-1',
      '--state',
      scenario === 'owner stop' ? 'OWNER_STOP\nSYN-010' : 'SYN-010',
      ...(scenario === 'closed' ? ['--status', 'done'] : []),
    ]
    expect((await run(scenario === 'wrong writer' ? master : worker, post)).code).toBe(0)
  }
  if (scenario === 'wait') writeCard(worker.key, { wait: 'CI' })
  if (scenario === 'ask') writeCard(worker.key, { ask: 'Approve?' })
  if (scenario === 'pending reminder') addEntry({ key: worker.key, text: 'backup', next: Date.now() + 60_000 })
  if (scenario === 'queued sleep') askSleep({ key: worker.key, name: worker.name, by: 'agent' })
  const target = scenario === 'wrong assignee' ? master : worker
  stopThreadTurn(target.key, Date.now(), true)
  stopThreadTurn(target.key, Date.now(), true)
  if (scenario === 'new native turn supersedes a pending checkpoint')
    beginThreadTurn(worker.key, Date.now() + 1, 'another native user input')
  const rollout = join(stateDir(), 'codex-rollout.jsonl')
  const deps = defaultDeps(DEFAULT_CONFIG)
  deps.codex = {
    ...deps.codex,
    transcriptPath: session => (session === worker.key && existsSync(rollout) ? rollout : null),
  }
  const entries = listEntries()
  recoverContinuations(deps, entries, Date.now())
  recoverContinuations(deps, listEntries(), Date.now())
  const continuation = listEntries().filter(e => e.kind === CONTINUATION_KIND)
  expect(continuation).toHaveLength(expected ? 1 : 0)
  if (!expected) {
    if (scenario === 'old checkpoint')
      expect(listEntries().filter(e => e.key === master.key && e.by === 'thread-stop')).toHaveLength(1)
    return
  }
  const [entry] = continuation
  assert.ok(entry)
  expect(entry.key).toBe(worker.key)
  expect(entry.idle).toBe(true)
  expect(entry.from).toEqual({ key: master.key, name: master.name })
  expect(continuationReady(entry, listEntries(), continuationPrompt(entry))).toBe(true)
  expect(continuationReady(entry, listEntries(), continuationPrompt(entry))).toBe(false)
  expect(retireContinuation(entry)).toBe(true)
  expect(listEntries().some(e => e.id === entry.id)).toBe(true)
  const accepted = scenario === 'native receipt after interrupted dispatch'
  if (accepted)
    writeFileSync(
      rollout,
      `${[
        { type: 'session_meta', payload: { id: worker.key } },
        { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'task_started' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: continuationPrompt(entry) }],
          },
        },
      ]
        .map(row => JSON.stringify(row))
        .join('\n')}\n`,
    )
  recoverContinuations(deps, listEntries(), Date.now() + 31_000)
  recoverContinuations(deps, listEntries(), Date.now() + 32_000)
  expect(retireContinuation(entry)).toBe(true)
  expect(listEntries().some(e => e.id === entry.id)).toBe(false)
  const thread = await run(master, ['show', 'atlas-1'])
  expect(thread.out.match(/no native start/g) ?? []).toHaveLength(accepted ? 0 : 1)
  expect(listEntries().filter(e => e.key === master.key && e.text.includes('no native start'))).toHaveLength(
    accepted ? 0 : 1,
  )
})

test.each([
  ['device', `@desktop:${worker.key}`],
  ['SID', '@laptop:aaaaaaaa-1111-4111-8111-111111111111'],
] as const)('paired continuation · changing %s clears opt-in', async (_changed, key) => {
  const { run } = setUp({ threads: true })
  const paired = { ...worker, key: `@laptop:${worker.key}` }
  const replacement = { ...worker, key }
  const opts = {
    cfg: { threads: true, nodes: {} },
    findSession: async (name: string) => (name === 'replacement' ? replacement : paired),
    sessionAgent: async () => 'codex',
  }
  expect((await run(master, ['new', '--continue', '--to', 'worker', 'Partial scan'], opts)).code).toBe(0)
  expect((await run(master, ['new', '--to', 'replacement', 'Plain thread'], opts)).code).toBe(0)
  const checked: string[] = []
  recoverContinuations(defaultDeps(DEFAULT_CONFIG), listEntries(), Date.now(), key => {
    checked.push(key)
    return false
  })
  expect(checked).toEqual([paired.key])
  expect((await run(master, ['set', 'atlas-1', '--assignee', 'replacement'], opts)).code).toBe(0)
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    expect(findThread(db, 'atlas-1', 'atlas')).toMatchObject({ assignee: replacement, continueLocal: false })
  } finally {
    db.close()
  }
  expect((await run(replacement, ['post', 'atlas-1', '--state', 'checkpoint'])).err).toContain('does not take --state')
})

test('paired Antigravity needs its own explicit opt-in and loses it on reassignment', async () => {
  const { run } = setUp({ threads: true })
  const paired = { ...worker, key: `@laptop:${worker.key}` }
  const opts = {
    cfg: { threads: true, nodes: {} },
    findSession: async (name: string) => (name === 'local' ? worker : paired),
    sessionAgent: async () => 'agy',
  }
  expect((await run(master, ['new', '--continue', '--to', 'local', 'Local'], opts)).code).not.toBe(0)
  expect((await run(master, ['new', '--to', 'worker', 'Partial scan'], opts)).code).toBe(0)
  expect((await run(master, ['set', 'atlas-1', '--continue', 'on'], opts)).code).toBe(0)
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    expect(findThread(db, 'atlas-1', 'atlas')).toMatchObject({ assignee: paired, continueLocal: 'agy' })
    expect((await run(master, ['set', 'atlas-1', '--assignee', 'local'], opts)).code).toBe(0)
    expect(findThread(db, 'atlas-1', 'atlas')).toMatchObject({ assignee: worker, continueLocal: false })
  } finally {
    db.close()
  }
})

test('cases off with nodes configured preserves local --state usage error', async () => {
  const { run } = setUp({ threads: true })
  const opts = { cfg: { threads: true, nodes: {} } }
  expect((await run(master, ['new', 'Plain thread'], opts)).code).toBe(0)
  expect((await run(master, ['post', 'atlas-1', '--state', 'checkpoint'], opts)).err).toContain('does not take --state')
})

test.each([false, true])('paired continuation · late receipt cannot restart the chain, swept=%s', async swept => {
  const { run } = setUp({ threads: true })
  const paired = { ...worker, key: `@laptop:${worker.key}` }
  const opts = {
    cfg: { threads: true, nodes: {} },
    findSession: async () => paired,
    sessionAgent: async () => 'codex',
  }
  const made = await run(master, ['new', '--continue', '--to', 'worker', 'Partial scan'], opts)
  expect(made.code, made.err).toBe(0)
  beginThreadTurn(paired.key, Date.now(), undefined, 'codex:human')
  expect((await run(paired, ['post', 'atlas-1', '--state', 'checkpoint 1'])).code).toBe(0)
  expect(stopThreadTurn(paired.key, Date.now(), true)).toBe(true)
  const deps = defaultDeps(DEFAULT_CONFIG)
  recoverContinuations(deps, listEntries(), Date.now())
  const [entry] = listEntries().filter(e => e.kind === CONTINUATION_KIND)
  assert.ok(entry)
  const prompt = continuationPrompt(entry)
  expect(continuationReady(entry, listEntries(), prompt)).toBe(true)
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    db.db.query('UPDATE thread_continuations SET reserved_at = ?').run(Date.now() - 31_000)
    const expire = () => {
      recoverContinuations(deps, listEntries(), Date.now())
      expect(retireContinuation(entry)).toBe(true)
      recoverContinuations(deps, listEntries(), Date.now())
    }
    if (swept) expire()
    const marker = `codex:${createHash('sha256').update(prompt).digest('hex')}`
    beginThreadTurn(paired.key, Date.now() + 1, undefined, marker)
    expect((await run(paired, ['post', 'atlas-1', '--state', 'checkpoint 2'])).code).toBe(0)
    if (!swept) expire()
    expect(stopThreadTurn(paired.key, Date.now() + 1, true)).toBe(false)
    recoverContinuations(deps, listEntries(), Date.now())
    expect(db.db.query('SELECT phase, depth FROM thread_continuations').all()).toEqual([{ phase: 'missed', depth: 1 }])
    expect((await run(master, ['show', 'atlas-1'])).out.match(/no native start/g)).toHaveLength(1)
  } finally {
    db.close()
  }
})

test('local continuation · native chain uses exact receipt independently of creator name and caps once', async () => {
  const { run } = setUp({ threads: { cases: true } })
  const creator: Party = { ...master, name: 'Owner ]\nwith a new line' }
  assert.equal(
    (
      await run(creator, ['new', '--continue', '--to', 'worker', 'Chain'], {
        findSession: async () => worker,
      })
    ).code,
    0,
  )
  beginThreadTurn(worker.key, Date.now(), 'human brief')
  const post = (n: number) => run(worker, ['post', 'atlas-1', '--state', `checkpoint ${n}`])
  expect((await post(0)).code).toBe(0)
  stopThreadTurn(worker.key, Date.now(), true)

  const deps = defaultDeps(DEFAULT_CONFIG)
  let last: ScheduleEntry | undefined
  for (let hop = 1; hop <= 20; hop++) {
    // All state is rediscovered from disk just as it is after a scheduler restart.
    recoverContinuations(deps, listEntries(), Date.now())
    if (last) expect(retireContinuation(last)).toBe(true)
    const entries = listEntries().filter(e => e.kind === CONTINUATION_KIND)
    expect(entries).toHaveLength(1)
    const [entry] = entries
    assert.ok(entry)
    const prompt = continuationPrompt(entry)
    expect(prompt).not.toContain('\n')
    expect(continuationReady(entry, listEntries(), prompt)).toBe(true)
    beginThreadTurn(worker.key, Date.now(), prompt)
    expect((await post(hop)).code).toBe(0)
    expect(stopThreadTurn(worker.key, Date.now(), true)).toBe(true)
    expect(stopThreadTurn(worker.key, Date.now(), true)).toBe(false)
    last = entry
  }
  assert.ok(last)
  recoverContinuations(deps, listEntries(), Date.now())
  expect(retireContinuation(last)).toBe(true)
  recoverContinuations(deps, listEntries(), Date.now())
  expect(listEntries().filter(e => e.kind === CONTINUATION_KIND)).toHaveLength(0)
  expect(
    listEntries().filter(e => e.key === creator.key && e.text.includes('20 consecutive continuations')),
  ).toHaveLength(1)
  expect((await run(master, ['show', 'atlas-1'])).out.match(/20 consecutive continuations/g)).toHaveLength(1)
  beginThreadTurn(worker.key, Date.now(), 'owner explicitly resumes')
  expect((await post(21)).code).toBe(0)
  expect(stopThreadTurn(worker.key, Date.now(), true)).toBe(true)
  recoverContinuations(deps, listEntries(), Date.now())
  expect(listEntries().filter(e => e.kind === CONTINUATION_KIND)).toHaveLength(1)
})

test('local continuation · queue promotion does not hide a prior reservation from a fresh native input', async () => {
  const { run } = setUp({ threads: { cases: true } })
  expect(
    (
      await run(master, ['new', '--continue', '--to', 'worker', 'A staged continuation'], {
        findSession: async () => worker,
      })
    ).code,
  ).toBe(0)
  beginThreadTurn(worker.key, Date.now(), 'human brief')
  expect((await run(worker, ['post', 'atlas-1', '--state', 'cursor'])).code).toBe(0)
  expect(stopThreadTurn(worker.key, Date.now(), true)).toBe(true)
  const db = openDb({ create: false })
  assert.ok(db)
  const at = Date.now() - 10_000
  db.db.query('UPDATE thread_continuations SET created_at = ?').run(at - 1)
  recoverContinuations(defaultDeps(DEFAULT_CONFIG), listEntries(), Date.now())
  const [entry] = listEntries().filter(e => e.kind === CONTINUATION_KIND)
  assert.ok(entry)
  expect(db.db.query('SELECT created_at, reserved_at FROM thread_continuations').get()).toEqual({
    created_at: at - 1,
    reserved_at: null,
  })
  beginThreadTurn(worker.key, at, 'another native user input')
  expect(retireContinuation(entry)).toBe(true)
  expect(listEntries().some(e => e.id === entry.id)).toBe(false)
  db.close()
})

test('thread Stop · ordinary #1039 report and native prompt without pending work survive a SQLite writer', async () => {
  const { run } = setUp({ threads: { cases: true } })
  expect(
    (
      await run(master, ['new', '--to', 'worker', 'Normal thread'], {
        findSession: async () => worker,
      })
    ).code,
  ).toBe(0)
  const db = openDb({ create: false })
  assert.ok(db)
  db.db.exec('BEGIN IMMEDIATE')
  try {
    beginThreadTurn(worker.key, Date.now(), 'human brief')
    expect(stopThreadTurn(worker.key)).toBe(true)
    expect(listEntries().filter(e => e.key === master.key && e.by === 'thread-stop')).toHaveLength(1)
  } finally {
    db.db.exec('ROLLBACK')
    db.close()
  }
})

test('#1192 --notify delivers a plain note immediately with waking, records on entry, avoids digest double-hearing, and uses idle for non-Claude', async () => {
  const anna: Party = { kind: 'session', key: '33333333-3333-4333-8333-333333333333', name: 'anna' }
  const ben: Party = { kind: 'session', key: '44444444-4444-4444-8444-444444444444', name: 'ben' }
  const gemini: Party = { kind: 'session', key: '66666666-6666-4666-8666-666666666666', name: 'gemini' }
  const { run, json } = setUp({ threads: { agents: true, events: { gapSec: 60 } } })
  const find = async (w: string) =>
    w === 'anna' || w === anna.key
      ? anna
      : w === 'ben' || w === ben.key
        ? ben
        : w === 'gemini' || w === gemini.key
          ? gemini
          : w === 'master'
            ? master
            : w === 'atlas-mapper'
              ? mapper
              : null
  const findNotify = async (w: string): Promise<NotifyTarget | null> => {
    const p = await find(w)
    if (p?.kind !== 'session') return null
    return { key: p.key, name: p.name, agent: p.key === gemini.key ? 'agy' : 'claude' }
  }

  await run(master, ['new', 'Notify test'], { findSession: find })
  // Both anna and ben watch all entries on atlas-1.
  await run(anna, ['watch', 'atlas-1', '--what', 'all'], { findSession: find })
  await run(ben, ['watch', 'atlas-1', '--what', 'all'], { findSession: find })

  // Mapper posts a plain note notifying only anna (repeated --notify anna deduplicates).
  const posted = await run(
    mapper,
    ['post', 'atlas-1', '--notify', 'anna', '--notify', 'anna', 'ready, please set up the test profile'],
    { findSession: find, findNotify },
  )
  assert.deepEqual(posted, { code: 0, out: 'ok · atlas-1 · next · notified: anna', err: '' })

  // anna (claude) receives an immediate, waking, mid-turn delivery outside the digest.
  const annaDirect = listEntries().filter(e => e.key === anna.key && e.by === NOTIFY_BY)
  assert.equal(annaDirect.length, 1)
  assert.equal(annaDirect[0]?.noWake, undefined)
  assert.equal(annaDirect[0]?.idle, undefined)
  assert.equal(annaDirect[0]?.next, NOW)
  assert.deepEqual(annaDirect[0]?.from, { key: 'threads', name: 'threads' })
  assert.equal(
    promptOf(annaDirect[0] as ScheduleEntry, NOW),
    '[board reminder from threads] atlas-mapper in atlas-1 #2: ready, please set up the test profile (reply: board thread post atlas-1 ...; full: board thread show atlas-1 --since 1)',
  )

  // anna does NOT get a digest entry for #2, while un-notified watcher ben STILL gets a digest entry.
  assert.deepEqual(events(anna.key), [])
  assert.equal(events(ben.key).length, 1)
  assert.equal(events(ben.key)[0]?.text, 'atlas-1 +1. More: board thread changes')

  // Later un-notified entry still reaches anna in her digest.
  await run(mapper, ['post', 'atlas-1', 'second note without notify'], { findSession: find, now: NOW + 1000 })
  assert.equal(events(anna.key).length, 1)
  assert.equal(events(anna.key)[0]?.text, 'atlas-1 +1. More: board thread changes')

  // Recorded on the entry in show and JSON.
  const shown = (await run(master, ['show', 'atlas-1'])).out
  expect(shown).toContain('notified: anna')
  const shownJson = await json(master, ['show', 'atlas-1'])
  expect(shownJson.entries[1]?.notified).toEqual([anna])

  // Targets that take no message in their turn (agy, pi, or unknown agent) get idle: true, as does a Codex day; Codex does not. All noWake: undefined.
  for (const [agent, day] of [['agy'], ['pi'], ['codex'], ['codex', true], [null]] as const) {
    const res = await run(
      mapper,
      ['post', 'atlas-1', '--notify', 'gemini', `ping ${day ? 'day' : (agent ?? 'unknown')}`],
      {
        findSession: find,
        findNotify: async w =>
          w === 'gemini' ? { key: gemini.key, name: gemini.name, agent, ...(day && { day }) } : findNotify(w),
        now: NOW + 1500,
      },
    )
    assert.equal(res.code, 0)
  }
  const gemDirect = listEntries().filter(e => e.key === gemini.key && e.by === NOTIFY_BY)
  assert.equal(gemDirect.length, 5)
  assert.equal(
    gemDirect.every(e => e.idle === (e.text.includes('ping codex') ? undefined : true) && e.noWake === undefined),
    true,
  )

  // done and new also support --notify.
  const doneRes = await run(mapper, ['done', 'atlas-1', '--notify', 'ben', 'all set'], {
    findSession: find,
    findNotify,
    now: NOW + 2000,
  })
  assert.deepEqual(doneRes, { code: 0, out: 'ok · atlas-1 · done · notified: ben', err: '' })
  const newRes = await run(master, ['new', '--notify', 'anna', '--notify', 'ben', 'Follow-up thread'], {
    findSession: find,
    findNotify,
    now: NOW + 3000,
  })
  assert.deepEqual(newRes, { code: 0, out: 'ok · atlas-2 · next · notified: anna, ben', err: '' })
  expect(
    listEntries().some(e => e.key === ben.key && e.by === NOTIFY_BY && e.text.includes('atlas-1 #9: done: all set')),
  ).toBe(true)
  expect(
    listEntries().some(
      e => e.key === anna.key && e.by === NOTIFY_BY && e.text.includes('atlas-2 #1: created (next): Follow-up thread'),
    ),
  ).toBe(true)
  // The one told at once reads the thread's text there too (#1755).
  await run(master, ['new', '--notify', 'anna', '--text', 'Sandbox only', 'Map the prices'], {
    findSession: find,
    findNotify,
    now: NOW + 4000,
  })
  expect(
    listEntries().some(
      e => e.key === anna.key && e.text.includes('atlas-3 #1: created (next): Map the prices · Sandbox only'),
    ),
  ).toBe(true)
  // Help mentions --notify.
  expect((await run(master, ['--help'])).out).toContain('--notify')
})

test('#1192 --notify errors: unknown, ambiguous, self, hub peer (public and private); node session resolves', async () => {
  const anna: Party = { kind: 'session', key: '33333333-3333-4333-8333-333333333333', name: 'anna' }
  const nodePeer: Party = {
    kind: 'session',
    key: '@server-2:55555555-5555-4555-8555-555555555555',
    name: 'worker-remote',
  }
  const { run, json } = setUp()
  const find = async (w: string) => {
    if (w === 'anna') return anna
    if (w === 'atlas-mapper') return mapper
    if (w === 'ambig') throw new Error('"ambig" fits more than one session: give its name with its ref')
    if (w === 'worker-remote' || w === nodePeer.key) return nodePeer
    return null
  }
  const findNotify = async (w: string): Promise<NotifyTarget | null> => {
    const p = await find(w)
    if (p?.kind !== 'session') return null
    return { key: p.key, name: p.name, agent: 'claude' }
  }
  await run(master, ['new', 'Validation'], { findSession: find })
  const beforeEntries = (await json(master, ['show', 'atlas-1'])).entries.length

  // Unknown session: nothing written, error names it.
  const unknown = await run(mapper, ['post', 'atlas-1', '--notify', 'anna', '--notify', 'ghost', 'should fail'], {
    findSession: find,
    findNotify,
  })
  assert.equal(unknown.code, 1)
  expect(unknown.err).toContain('ghost')
  assert.equal((await json(master, ['show', 'atlas-1'])).entries.length, beforeEntries)
  assert.deepEqual(listEntries(), [])

  // Ambiguous session: nothing written.
  const ambig = await run(mapper, ['post', 'atlas-1', '--notify', 'ambig', 'should fail'], {
    findSession: find,
    findNotify,
  })
  assert.equal(ambig.code, 1)
  expect(ambig.err).toContain('ambig')
  assert.equal((await json(master, ['show', 'atlas-1'])).entries.length, beforeEntries)

  // Self-notify refused on post and new with nothing written.
  const selfPost = await run(mapper, ['post', 'atlas-1', '--notify', 'atlas-mapper', 'self'], {
    findSession: find,
    findNotify,
  })
  assert.equal(selfPost.code, 1)
  expect(selfPost.err).toContain('cannot notify this session itself')
  assert.equal((await json(master, ['show', 'atlas-1'])).entries.length, beforeEntries)
  const selfNew = await run(mapper, ['new', '--notify', 'atlas-mapper', 'Self thread'], {
    findSession: find,
    findNotify,
  })
  assert.equal(selfNew.code, 1)
  expect(selfNew.err).toContain('cannot notify this session itself')

  // Public and private entries refuse hub peers with a clear peer error (not "no session").
  const pubPeer = await run(mapper, ['post', 'atlas-1', '--notify', 'atlas@dmitrii', 'public note'], {
    findSession: find,
    findNotify,
  })
  assert.equal(pubPeer.code, 1)
  expect(pubPeer.err).toContain('hub peer')
  expect(pubPeer.err).not.toContain('no session')
  const privAt = await run(mapper, ['post', 'atlas-1', '--private', '--notify', 'atlas@dmitrii', 'secret'], {
    findSession: find,
    findNotify,
  })
  assert.equal(privAt.code, 1)
  expect(privAt.err).toContain('private entry may notify only sessions of this board')
  assert.equal((await json(master, ['show', 'atlas-1'])).entries.length, beforeEntries)

  const privLocal = await run(mapper, ['post', 'atlas-1', '--private', '--notify', 'anna', 'local private note'], {
    findSession: find,
    findNotify,
  })
  assert.equal(privLocal.code, 0)

  // Node session receives waking schedule entry under its @device:key.
  const remote = await run(mapper, ['post', 'atlas-1', '--notify', 'worker-remote', 'ping node'], {
    findSession: find,
    findNotify,
  })
  assert.equal(remote.code, 0)
  const [remoteSched] = listEntries().filter(e => e.key === nodePeer.key && e.by === NOTIFY_BY)
  assert.ok(remoteSched)
  assert.equal(remoteSched.noWake, undefined)

  // Direct owner post to assignee with --notify on same assignee does not double-deliver.
  await run(master, ['new', '--to', 'anna', 'Owner direct'], { findSession: find })
  const countBefore = listEntries().filter(e => e.key === anna.key).length
  await run({ kind: 'owner' }, ['post', 'atlas-2', '--notify', 'anna', 'owner note'], {
    findSession: find,
    findNotify,
  })
  const annaEntriesAfter = listEntries().filter(e => e.key === anna.key)
  assert.equal(annaEntriesAfter.length, countBefore + 1)
  assert.equal(annaEntriesAfter.at(-1)?.by, NOTIFY_BY)
})

test('#1192 schedule.add failure only records delivered targets, keeps failed in digest, prints not delivered, exits 1, does not inflate untold', async () => {
  const anna: Party = { kind: 'session', key: '33333333-3333-4333-8333-333333333333', name: 'anna' }
  const ben: Party = { kind: 'session', key: '44444444-4444-4444-8444-444444444444', name: 'ben' }
  const carl: Party = { kind: 'session', key: '77777777-7777-4777-8777-777777777777', name: 'carl' }
  const { run, json } = setUp({ threads: { agents: true, events: { gapSec: 60 } } })
  const find = async (w: string) =>
    w === 'anna'
      ? anna
      : w === 'ben'
        ? ben
        : w === 'carl'
          ? carl
          : w === 'master'
            ? master
            : w === 'atlas-mapper'
              ? mapper
              : null
  const findNotify = async (w: string): Promise<NotifyTarget | null> => {
    const p = await find(w)
    return p?.kind === 'session' ? { key: p.key, name: p.name, agent: 'claude' } : null
  }

  await run(master, ['new', 'Cap failure test'], { findSession: find })

  // Non-watcher carl is at the MAX_PER_SESSION (30) cap: notify fails for carl, succeeds for anna.
  for (let i = 0; i < MAX_PER_SESSION; i++) {
    addEntry({ key: carl.key, name: 'carl', text: `rem ${i}`, at: NOW, next: NOW, by: 'agent' })
  }
  const partial = await run(mapper, ['post', 'atlas-1', '--notify', 'anna', '--notify', 'carl', 'partial notify'], {
    findSession: find,
    findNotify,
  })
  assert.equal(partial.code, 1)
  assert.equal(partial.out, 'ok · atlas-1 · next · notified: anna')
  assert.equal(partial.err, 'not delivered to carl')
  const afterPartial = await json(master, ['show', 'atlas-1'])
  expect(afterPartial.entries.at(-1)?.notified).toEqual([anna])

  // Watcher ben has 29 agent entries + 1 pending threads digest (= 30 cap). Direct notify fails,
  // but tellWatchers replaces ben's pending digest so ben STILL sees the entry in his digest!
  await run(ben, ['watch', 'atlas-1', '--what', 'all'], { findSession: find })
  await run(mapper, ['post', 'atlas-1', 'warm up watcher'], { findSession: find, now: NOW + 500 })
  assert.equal(events(ben.key).length, 1)
  for (let i = 0; i < MAX_PER_SESSION - 1; i++) {
    addEntry({ key: ben.key, name: 'ben', text: `fill ${i}`, at: NOW, next: NOW, by: 'agent' })
  }
  const failWatcher = await run(mapper, ['post', 'atlas-1', '--notify', 'ben', 'must stay in ben digest'], {
    findSession: find,
    findNotify,
    now: NOW + 1000,
  })
  assert.equal(failWatcher.code, 1)
  assert.equal(failWatcher.out, 'ok · atlas-1 · next')
  assert.equal(failWatcher.err, 'not delivered to ben')
  const shownAfter = await json(master, ['show', 'atlas-1'])
  expect(shownAfter.entries.at(-1)?.notified).toBeUndefined()
  const benDigest = events(ben.key)
  assert.equal(benDigest.length, 1)
  assert.equal(benDigest[0]?.text, 'atlas-1 +2. More: board thread changes')

  // JSON output reports partial delivery failure and exit 1 while keeping the entry.
  const jsonFail = await run(mapper, ['new', '--notify', 'carl', '--json', 'New cap thread'], {
    findSession: find,
    findNotify,
    now: NOW + 2000,
  })
  assert.equal(jsonFail.code, 1)
  const parsed = JSON.parse(jsonFail.out)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error, 'notify_failed')
  assert.equal(parsed.message, 'not delivered to carl')
  assert.deepEqual(parsed.notDelivered, [{ kind: 'session', key: carl.key, name: 'carl' }])
  assert.equal(parsed.untold, 0)
  assert.equal(parsed.entry.notified, undefined)
})

test('#1192 heardSince skips entry notified under resolvedSession (@device:key) for bare watcher key', async () => {
  const bareSid = '88888888-8888-4888-8888-888888888888'
  const resolved = `@server-2:${bareSid}`
  const { run } = setUp({ threads: { agents: true, events: { gapSec: 60 } } })
  await run({ kind: 'session', key: bareSid, name: 'node-worker' }, ['new', 'Node watch key'])
  const db = openDb({ create: false })
  assert.ok(db)
  try {
    const head = findThread(db, 'atlas-1', null)
    const revBefore = threadsRev(db)
    const written = postEntry(
      {
        db,
        cfg: { agents: true, gapSec: 60, share: false },
        actor: mapper,
        now: NOW + 1000,
        resolveKey: k => (k === bareSid ? resolved : k),
      },
      head,
      {
        text: 'ping via resolved node key',
        notify: [{ key: resolved, name: 'node-worker', agent: 'claude' }],
      },
    )
    expect(written.entry.notified).toEqual([{ kind: 'session', key: resolved, name: 'node-worker' }])
    expect(events(bareSid)).toEqual([])
    expect(events(resolved)).toEqual([])
    const heard = heardSince(db, bareSid, revBefore, threadsRev(db), false, undefined, resolved)
    expect(heard.items).toEqual([])
  } finally {
    db.close()
  }
})

test('--lane lane/sub is its lane while sub-lanes are on (#1251): threads stay per lane; off, as typed', () => {
  for (const sub of ['new', 'set', 'list', 'import'])
    expect(parseArgs(sub, ['--lane', 'atlas/ui'], false, { subLanes: true }).one('--lane')).toBe('atlas')
  expect(parseArgs('watch', ['--lane', 'atlas/ui', '--what', 'all'], false, { subLanes: true }).one('--lane')).toBe(
    'atlas',
  )
  expect(parseArgs('list', ['--lane', 'atlas/ui']).one('--lane')).toBe('atlas/ui')
  // A title's slash stays.
  expect(parseArgs('new', ['--lane', 'atlas', 'a/b'], false, { subLanes: true }).words).toEqual(['a/b'])
})

const CLAUDE_WORKER = { findSession: async () => worker, sessionAgent: async () => 'claude' }

/** A local Claude Code assignee with --continue on, its turns run through the real hook. */
async function claudeThread() {
  const { dir, run, json } = setUp({ threads: { cases: true } })
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(join(configDir(), 'config.json'), JSON.stringify({ threads: { cases: true } }))
  expect((await run(master, ['new', '--to', 'worker', '--continue', 'Send 100'], CLAUDE_WORKER)).code).toBe(0)
  const hook = async (event: 'UserPromptSubmit' | 'Stop', prompt = 'Scan', source?: string) => {
    const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/hook.ts')], {
      env: { ...process.env, HERDR_PANE_ID: 'w1:p2', PI_CODING_AGENT: '' },
      stdin: new TextEncoder().encode(
        JSON.stringify({ hook_event_name: event, session_id: worker.key, cwd: dir, prompt, source }),
      ),
      stdout: 'ignore',
      stderr: 'inherit',
    })
    expect(await proc.exited).toBe(0)
  }
  const checkpoint = async (text: string) =>
    expect((await run(worker, ['post', 'atlas-1', '--state', text])).code).toBe(0)
  const row = () => {
    const db = openDb({ create: false })
    assert.ok(db)
    try {
      return db.db.query('SELECT phase, depth, agent FROM thread_continuations').get() as {
        phase: string
        depth: number
        agent: string
      } | null
    } finally {
      db.close()
    }
  }
  const deps = defaultDeps(DEFAULT_CONFIG)
  const queued = () => {
    recoverContinuations(deps, listEntries(), Date.now())
    return listEntries().filter(e => e.kind === CONTINUATION_KIND)
  }
  /** What the scheduler does with the queued one: the prompt it types, its entry removed once sent. */
  const deliver = () => {
    const [entry, ...more] = queued()
    assert.ok(entry)
    expect(more).toHaveLength(0)
    const prompt = continuationPrompt(entry)
    expect(continuationReady(entry, listEntries(), prompt)).toBe(true)
    removeEntry(entry.id)
    return prompt
  }
  return { run, json, hook, checkpoint, row, queued, deliver }
}

test('Claude Code continuation: one per checkpoint, its prompt is the receipt, the chain counts on', async () => {
  const { run, json, hook, checkpoint, row, queued, deliver } = await claudeThread()
  expect((await json(master, ['show', 'atlas-1'])).thread.continueLocal).toBe('claude')

  await hook('UserPromptSubmit')
  await checkpoint('9 checked, 0 sent')
  await hook('Stop')
  await hook('Stop')
  expect(queued()).toHaveLength(1)
  expect(row()).toEqual({ phase: 'queued', depth: 1, agent: 'claude' })

  await hook('UserPromptSubmit', deliver())
  expect(row()).toEqual({ phase: 'started', depth: 1, agent: 'claude' })
  // A turn that saves nothing new gets no next one.
  await hook('Stop')
  expect(queued()).toHaveLength(0)

  // A background task reports back in a turn of its own: the count goes on.
  await hook('UserPromptSubmit', '<task-notification>\n<status>completed</status>\n</task-notification>')
  await checkpoint('18 checked, 2 sent')
  await hook('Stop')
  expect(row()).toEqual({ phase: 'pending', depth: 2, agent: 'claude' })
  // Input before it goes out disarms it.
  await hook('UserPromptSubmit', 'stop for a moment')
  expect(row()?.phase).toBe('cancelled')
  expect(queued()).toHaveLength(0)

  // The creator writes in the thread: the count starts over.
  expect((await run(master, ['post', 'atlas-1', '--summary', 'Looked, go on'])).code).toBe(0)
  await checkpoint('27 checked, 3 sent')
  await hook('Stop')
  expect(row()).toEqual({ phase: 'pending', depth: 1, agent: 'claude' })
})

const TASK_ENDED = '<task-notification>\n<status>completed</status>\n</task-notification>'
const POLLED = '<event kind="repl-eval" at="2026-12-24T10:00:00.000Z" eval="1">\n<result>green</result>\n</event>'
const NEWS = '[board reminder from threads] atlas-1 doing: Looked, go on. More: board thread changes'

const closedThreadLine = (by: string, late = 0) =>
  promptOf(
    veiledEntry(
      { id: 'abc123', key: worker.key, by, next: NOW - late, from: EVENT_FROM, text: 'not for display' },
      { key: worker.key, device: 'test', closed: true },
    ),
    NOW,
  )

// The turns a session gets without anybody typing, while its continuation is held for a background task (#1397).
test.each([
  ['a background task ends', TASK_ENDED, undefined],
  ['a Monitor reports', '<task-notification>\n<event>build green</event>\n</task-notification>', undefined],
  ["Code Mode's output", POLLED, 'poll_event'],
  ["Code Mode's output without its source", POLLED, undefined],
  ['thread news', NEWS, undefined],
  ['closed thread stop', closedThreadLine('thread-stop'), undefined],
  ['closed thread news', closedThreadLine('threads'), undefined],
  ['late closed thread stop', closedThreadLine('thread-stop', 300_000), undefined],
  ['both closed thread notices', `${closedThreadLine('threads')}\n${closedThreadLine('thread-stop')}`, undefined],
  ['two tasks and thread news in one prompt', `${TASK_ENDED}\n${TASK_ENDED}\n${NEWS}`, undefined],
] as const)(
  'Claude Code continuation held: %s, exactly one goes out in the end (#1397)',
  async (_what, prompt, source) => {
    const { hook, checkpoint, row, queued, deliver } = await claudeThread()
    await hook('UserPromptSubmit')
    await checkpoint('9 checked, the build runs')
    await hook('Stop')
    const [held] = queued()
    assert.ok(held)

    // Its turn saves nothing new: the held one stays, and the creator hears of the turn as of any other.
    await hook('UserPromptSubmit', prompt, source)
    expect(row()?.phase).toBe('queued')
    await hook('Stop')
    expect(row()).toEqual({ phase: 'queued', depth: 1, agent: 'claude' })
    expect(queued().map(e => e.id)).toEqual([held.id])
    expect(listEntries().filter(e => e.key === master.key && e.by === 'thread-stop')).toHaveLength(1)

    // The next one's checkpoint takes its place, whether or not the scheduler has looked in between. The limit
    // counts only what was typed.
    await hook('UserPromptSubmit', prompt, source)
    await checkpoint('the build is green')
    await hook('Stop')
    expect(row()).toEqual({ phase: 'pending', depth: 1, agent: 'claude' })
    await hook('UserPromptSubmit', prompt, source)
    await checkpoint('the build is green, 10 checked')
    await hook('Stop')
    expect(row()).toEqual({ phase: 'pending', depth: 1, agent: 'claude' })
    expect(retireContinuation(held)).toBe(true)
    await hook('UserPromptSubmit', deliver())
    expect(row()).toEqual({ phase: 'started', depth: 1, agent: 'claude' })
    expect(queued()).toHaveLength(0)
  },
)

test.each([
  ['the owner', 'stop for a moment'],
  ['another session', '[board reminder from Lead; answer with board send "Lead" "<your answer>"] stop for a moment'],
  ['another session, in one prompt with thread news', `${NEWS}\n[board reminder from Lead] stop for a moment`],
  ['the owner, by a reminder', '[board reminder] stop for a moment'],
  ['a session quoting the neutral text', `[board reminder from Lead] ${CLOSED_THREAD_STOP}`],
  [
    'a session with an anonymous reply address',
    `[board reminder from the board (S-00abc); answer] ${CLOSED_THREAD_NEWS}`,
  ],
  [
    'a session setting its own reminder',
    promptOf({ id: 'abc123', key: worker.key, by: 'agent', text: CLOSED_THREAD_STOP, next: NOW }, NOW),
  ],
  [
    'a session named like the thread sender',
    promptOf(
      {
        id: 'abc123',
        key: worker.key,
        by: 'agent',
        from: { key: mapper.key, name: EVENT_FROM.name },
        text: CLOSED_THREAD_NEWS,
        next: NOW,
      },
      NOW,
    ),
  ],
  ['the owner after closed news', `${closedThreadLine('threads')}\nstop for a moment`],
  ['the owner changing a neutral line', `${closedThreadLine('thread-stop')} stop for a moment`],
  ['the owner, after a task notification', `${TASK_ENDED}\nstop for a moment`],
  ['the owner, between two', `${TASK_ENDED}\nstop for a moment\n${TASK_ENDED}`],
  ["the owner, after Code Mode's output", '<event kind="repl-eval" nonce="ab12">green</event>\nstop for a moment'],
  ['the owner, under a quoted line of the threads', `${NEWS}\nstop for a moment`],
  ['the owner, an image alone', ''],
] as const)('Claude Code continuation held: what %s sends disarms it (#1397)', async (_who, prompt) => {
  const { hook, checkpoint, row, queued } = await claudeThread()
  await hook('UserPromptSubmit')
  await checkpoint('9 checked, the build runs')
  await hook('Stop')
  const [held] = queued()
  assert.ok(held)
  await hook('UserPromptSubmit', prompt)
  expect(row()?.phase).toBe('cancelled')
  await hook('Stop')
  expect(retireContinuation(held)).toBe(true)
  expect(queued()).toHaveLength(0)
})

test('Claude Code continuation held: a line of the threads on its way leaves it, one of another session does not (#1397)', async () => {
  const { hook, checkpoint, queued } = await claudeThread()
  await hook('UserPromptSubmit')
  await checkpoint('9 checked, the build runs')
  await hook('Stop')
  const [held] = queued()
  assert.ok(held)
  const line = { key: worker.key, next: Date.now(), idle: true }
  addEntry({ ...line, text: 'atlas-2 done: Counted', by: 'threads', from: { ...EVENT_FROM } })
  expect(continuationReady(held, listEntries())).toBe(true)
  addEntry({ ...line, text: 'stop for a moment', from: { key: master.key, name: master.name } })
  expect(continuationReady(held, listEntries())).toBe(false)
})

test.each([
  ['the creator', master],
  ['the owner', { kind: 'owner' } as const],
])(
  'Claude Code continuation held: a word of %s in its thread disarms it, one in another thread does not (#1397)',
  async (_who, by) => {
    const { run, hook, checkpoint, row, queued } = await claudeThread()
    expect((await run(master, ['new', '--to', 'worker', 'Count 50'], CLAUDE_WORKER)).code).toBe(0)
    /** Its turn on the board's line about that word, which the scheduler has typed. */
    const hears = async (thread: string) => {
      for (const e of listEntries()) if (e.key === worker.key && e.by === 'threads') removeEntry(e.id)
      await hook('UserPromptSubmit', `[board reminder from threads] ${thread} +1. More: board thread changes`)
      await hook('Stop')
    }
    await hook('UserPromptSubmit')
    await checkpoint('9 checked, the build runs')
    await hook('Stop')
    const [held] = queued()
    assert.ok(held)
    expect((await run(by, ['post', 'atlas-2', 'Stop, do not continue'])).code).toBe(0)
    await hears('atlas-2')
    expect(continuationReady(held, listEntries())).toBe(true)

    expect((await run(by, ['post', 'atlas-1', 'Stop, do not continue'])).code).toBe(0)
    await hears('atlas-1')
    expect(continuationReady(held, listEntries())).toBe(false)
    expect(row()?.phase).toBe('cancelled')
    expect(retireContinuation(held)).toBe(true)
    expect(queued()).toHaveLength(0)

    // Its next checkpoint was saved with that heard, and counts from 1.
    await hook('UserPromptSubmit')
    await checkpoint('stopped, 9 checked')
    await hook('Stop')
    expect(queued()).toHaveLength(1)
    expect(row()).toEqual({ phase: 'queued', depth: 1, agent: 'claude' })
  },
)

test("Claude Code continuation held: another thread's checkpoint takes its place, one goes out in the end (#1397)", async () => {
  const { run, hook, checkpoint, queued, deliver } = await claudeThread()
  expect((await run(master, ['new', '--to', 'worker', '--continue', 'Count 50'], CLAUDE_WORKER)).code).toBe(0)
  const save = async (thread: string, text: string) =>
    expect((await run(worker, ['post', thread, '--state', text])).code).toBe(0)
  const phases = () => {
    const db = openDb({ create: false })
    assert.ok(db)
    try {
      const rows = db.db
        .query('SELECT key, phase, depth FROM thread_continuations c JOIN threads t ON t.id = c.thread ORDER BY key')
        .all() as { key: string; phase: string; depth: number }[]
      return rows.map(r => `${r.key} ${r.phase} ${r.depth}`)
    } finally {
      db.close()
    }
  }
  await hook('UserPromptSubmit')
  await checkpoint('9 checked, the build runs')
  await hook('Stop')
  const [first] = queued()
  assert.ok(first)
  await hook('UserPromptSubmit', TASK_ENDED)
  await save('atlas-2', '5 counted')
  await hook('Stop')
  expect(phases()).toEqual(['atlas-1 cancelled 1', 'atlas-2 pending 1'])
  // The first one's entry is still there when the scheduler looks.
  const [, second] = queued()
  assert.ok(second)
  expect(continuationReady(second, listEntries())).toBe(true)
  expect(continuationReady(first, listEntries())).toBe(false)
  expect(retireContinuation(first)).toBe(true)

  // Both saved in one turn, and somebody wrote in the older one's thread since: the newest checkpoint's goes.
  await hook('UserPromptSubmit', TASK_ENDED)
  await checkpoint('the build is green')
  await save('atlas-2', '9 counted')
  await hook('Stop')
  expect(phases()).toEqual(['atlas-1 cancelled 1', 'atlas-2 pending 1'])
  expect(retireContinuation(second)).toBe(true)
  await hook('UserPromptSubmit', TASK_ENDED)
  await save('atlas-2', '12 counted')
  await checkpoint('the build is green, 10 checked')
  expect((await run(master, ['post', 'atlas-2', 'Looked'])).code).toBe(0)
  await hook('Stop')
  expect(phases()).toEqual(['atlas-1 pending 1', 'atlas-2 cancelled 1'])
  const prompt = deliver()
  expect(prompt).toContain('atlas-1 checkpoint')
  await hook('UserPromptSubmit', prompt)
  expect(phases()).toEqual(['atlas-1 started 1', 'atlas-2 cancelled 1'])
  expect(queued()).toHaveLength(0)
})

test("Code Mode's output within a turn keeps its checkpoint, and is no turn of a thread without --continue (#1397)", async () => {
  const { run, hook, checkpoint, row } = await claudeThread()
  await hook('UserPromptSubmit')
  await checkpoint('9 checked')
  await hook('UserPromptSubmit', POLLED, 'poll_event')
  await hook('Stop')
  expect(row()).toEqual({ phase: 'pending', depth: 1, agent: 'claude' })

  expect((await run(master, ['set', 'atlas-1', '--continue', 'off'])).code).toBe(0)
  await hook('UserPromptSubmit', POLLED, 'poll_event')
  await hook('Stop')
  expect(listEntries().filter(e => e.by === 'thread-stop')).toHaveLength(0)
})

test('Claude Code continuation stops at 20 in a row, with one line in the thread', async () => {
  const { run, json, hook, checkpoint, row, queued, deliver } = await claudeThread()
  await hook('UserPromptSubmit')
  for (let pass = 1; pass <= 20; pass++) {
    await checkpoint(`pass ${pass}`)
    await hook('Stop')
    await hook('UserPromptSubmit', deliver())
  }
  expect(row()).toEqual({ phase: 'started', depth: 20, agent: 'claude' })
  const notices = async () =>
    (await json(master, ['show', 'atlas-1', '--last', '100'])).entries.filter((e: { text: string }) =>
      e.text.includes('20 consecutive continuations'),
    ).length
  const told = () => listEntries().filter(e => e.kind === CONTINUATION_NOTICE)
  // Its own turns go on (a background task reports back): the limit is said once, not at each checkpoint (#1397).
  for (let pass = 21; pass <= 23; pass++) {
    await checkpoint(`pass ${pass}`)
    await hook('Stop')
    expect(row()?.phase).toBe('cancelled')
    expect(queued()).toHaveLength(0)
    expect(await notices()).toBe(1)
    // The creator's line went out after the first one.
    expect(told()).toHaveLength(pass === 21 ? 1 : 0)
    for (const e of told()) removeEntry(e.id)
    await hook('UserPromptSubmit')
  }

  // Somebody writes in the thread: a new count, whose limit is said again.
  expect((await run(master, ['post', 'atlas-1', '--summary', 'Looked, go on'])).code).toBe(0)
  await checkpoint('pass 24')
  await hook('Stop')
  expect(row()).toEqual({ phase: 'pending', depth: 1, agent: 'claude' })
  const db = openDb({ create: false })
  assert.ok(db)
  db.db.exec("UPDATE thread_continuations SET depth = 20, phase = 'started', prompt = 'typed'")
  db.close()
  await hook('UserPromptSubmit')
  await checkpoint('pass 25')
  await hook('Stop')
  expect(await notices()).toBe(2)
}, 60_000)

test.each(['owner stop', 'ask', 'off', 'off after reserving', 'codex turn'] as const)(
  'Claude Code continuation is not typed: %s',
  async scenario => {
    const { run, hook, checkpoint, queued } = await claudeThread()
    if (scenario === 'off') expect((await run(master, ['set', 'atlas-1', '--continue', 'off'])).code).toBe(0)
    await hook('UserPromptSubmit')
    await checkpoint(scenario === 'owner stop' ? 'OWNER_STOP\n9 checked' : '9 checked')
    if (scenario === 'ask') writeCard(worker.key, { ask: 'Approve?' })
    if (scenario === 'codex turn') stopThreadTurn(worker.key, Date.now(), true)
    else await hook('Stop')
    if (scenario === 'off after reserving') {
      const [entry] = queued()
      assert.ok(entry)
      expect((await run({ kind: 'owner' }, ['set', 'atlas-1', '--continue', 'off'])).code).toBe(0)
      expect(continuationReady(entry, listEntries(), continuationPrompt(entry))).toBe(false)
      removeEntry(entry.id)
    }
    expect(queued()).toHaveLength(0)
  },
)

test('#1775 only actionable entries queue turns for an opted-in creator, including direct + watch', async () => {
  assert.ok(master.kind === 'session')
  const { run } = setUp({ threads: { actionOnly: [master.key] } })
  const post = async (...args: string[]) => {
    const result = await run(mapper, ['post', 'atlas-1', ...args])
    assert.equal(result.code, 0, result.err)
    if (args.includes('receipt')) assert.match(result.out, /board only: master/)
    return listEntries().filter(e => e.key === master.key).length
  }
  await run(master, ['new', 'Task'])
  await run(master, ['watch', 'atlas-1', '--what', 'all', '--wake'])
  assert.equal(await post('progress'), 0)
  assert.equal(await post('--notify', 'master', 'receipt'), 0)
  assert.equal(await post('--status', 'doing', 'progress'), 0)
  assert.equal(await post('--notify', 'master', '--action', 'decision'), 1)
  assert.equal(await post('--status', 'waiting', '--waiting', 'review', '--notify', 'master', 'blocked'), 2)
  assert.equal(await post('--status', 'done', '--notify', 'master', '--notify', 'master', 'result'), 3)
  assert.equal(await post('--notify', 'master', 'receipt'), 3)
})

test('#1775 the creator gets the result once, other watchers only read it on the board', async () => {
  assert.ok(master.kind === 'session' && mapper.kind === 'session')
  const { run } = setUp({ threads: { actionOnly: [master.key, mapper.key] } })
  await run(master, ['new', 'Task'])
  await run(mapper, ['watch', 'atlas-1', '--what', 'all', '--wake'])
  const owner: Party = { kind: 'owner' }
  assert.equal((await run(owner, ['post', 'atlas-1', '--status', 'doing'])).code, 0)
  assert.equal(events(master.key).length, 0)
  assert.equal(events(mapper.key).length, 0)
  assert.equal((await run(owner, ['done', 'atlas-1'])).code, 0)
  assert.equal(events(master.key).length, 1)
  assert.equal(events(mapper.key).length, 0)
})

test('#1775 an assignment and a direct owner note still reach the selected holder', async () => {
  assert.ok(mapper.kind === 'session')
  const { run } = setUp({ threads: { actionOnly: [mapper.key] } })
  await run(master, ['new', '--to', 'atlas-mapper', 'Task'])
  assert.equal(events(mapper.key).length, 1)
  deliver(mapper.key)
  await run(master, ['post', 'atlas-1', 'routine'])
  assert.equal(events(mapper.key).length, 0)
  await run({ kind: 'owner' }, ['post', 'atlas-1', 'please act'])
  assert.equal(events(mapper.key).length, 1)
  assert.equal(events(mapper.key)[0]?.noWake, undefined)
})

// The top block of a case (herdr-7) as an agent runs it: `board thread pin`, `unpin`, `pins`,
// `set --folder`, the six-pin limit, a slot replaced in place, the brief and show with the pins
// and the folders, a pinned file's time from the disk, nothing of it with case files off, and
// nothing of it on the wire of a shared thread.
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { entriesOf, findThread, getThread } from '../../src/adapters/work-thread-store.ts'
import type { SessionLive } from '../../src/core/work-cases.ts'
import { type Party, threadsConfig } from '../../src/core/work-threads.ts'
import { type ThreadCmdContext, threadCmd } from '../../src/entrypoints/thread-cli.ts'
import { isolatedHome } from '../support/env.ts'

const NOW = Date.parse('2026-12-21T14:00:00Z')
const anna: Party = { kind: 'session', key: '0f8fad5b-d9cb-469f-a165-70867728950e', name: 'anna' }
const ben: Party = { kind: 'session', key: 'pane-wA:p3', name: 'ben' }
const sessions: Record<string, Party> = { anna, ben }

function setUp(threads: unknown = { cases: true }, over: Partial<ThreadCmdContext> = {}) {
  isolatedHome()
  const run = async (actor: Party, args: string[], more: Partial<ThreadCmdContext> = {}) => {
    const out: string[] = []
    const err: string[] = []
    const code = await threadCmd(args, {
      cfg: { threads, port: 12422 },
      actor,
      lane: 'atlas',
      findSession: async w => sessions[w] ?? null,
      out: l => out.push(l),
      err: l => err.push(l),
      now: NOW,
      ...over,
      ...more,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const json = async (actor: Party, args: string[], more: Partial<ThreadCmdContext> = {}) =>
    JSON.parse((await run(actor, [...args, '--json'], more)).out)
  return { run, json }
}

const JIRA = 'https://acme.atlassian.net/browse/EA-22002'
const GDOC = 'https://docs.google.com/document/d/abc/edit'

test('pin: a new slot is added in order, the same slot is replaced in place, unpin removes it', async () => {
  const { run, json } = setUp()
  await run(anna, ['new', 'EA-22002 order feed'])
  const first = await run(anna, ['pin', 'atlas-1', 'Jira EA-22002', JIRA])
  assert.equal(first.code, 0, first.err)
  assert.match(first.out, /pinned jira · 1\/5/)
  await run(anna, ['pin', 'atlas-1', 'Case doc v1', GDOC, '--slot', 'doc', '--note', 'the plan'])
  await run(anna, ['pin', 'atlas-1', 'Prices', '/work/prices.xlsx'])
  let pins = (await json(anna, ['pins', 'atlas-1'])).pins as {
    id: string
    title: string
    kind: string
    note?: string
  }[]
  assert.deepEqual(
    pins.map(p => [p.id, p.kind]),
    [
      ['jira', 'jira'],
      ['doc', 'gdoc'],
      ['xlsx', 'xlsx'],
    ],
  )
  assert.equal(pins[1]?.note, 'the plan')

  // The same slot again: replaced where it stood, no new place; no second entry in the feed shown for it.
  const again = await run(anna, [
    'pin',
    'atlas-1',
    'Case doc v2',
    'https://docs.google.com/document/d/def/edit',
    '--slot',
    'doc',
  ])
  assert.match(again.out, /replaced doc · 3\/5/)
  pins = (await json(anna, ['pins', 'atlas-1'])).pins
  assert.deepEqual(
    pins.map(p => [p.id, p.title]),
    [
      ['jira', 'Jira EA-22002'],
      ['doc', 'Case doc v2'],
      ['xlsx', 'Prices'],
    ],
  )
  const gone = await run(anna, ['unpin', 'atlas-1', 'jira'])
  assert.match(gone.out, /unpinned jira · 2\/5/)
  assert.deepEqual(
    ((await json(anna, ['pins', 'atlas-1'])).pins as { id: string }[]).map(p => p.id),
    ['doc', 'xlsx'],
  )
  const none = await run(anna, ['unpin', 'atlas-1', 'jira'])
  assert.equal(none.code, 1)
  assert.match(none.err, /no pin "jira": doc, xlsx/)
})

test('pin: a sixth is refused with the slots in use, replacing one still works; limits and bad input', async () => {
  const { run } = setUp()
  await run(anna, ['new', 'Case'])
  for (const n of [1, 2, 3, 4, 5])
    assert.equal((await run(anna, ['pin', 'atlas-1', `Doc ${n}`, `https://x.example/${n}`, '--slot', `s${n}`])).code, 0)
  const sixth = await run(anna, ['pin', 'atlas-1', 'Doc 6', 'https://x.example/6', '--slot', 's6'])
  assert.equal(sixth.code, 1)
  assert.match(sixth.err, /5 pins already \(s1, s2, s3, s4, s5\)/)
  assert.equal((await run(anna, ['pin', 'atlas-1', 'Doc 3 v2', 'https://x.example/3b', '--slot', 's3'])).code, 0)

  const bad = async (args: string[], why: RegExp) => {
    const r = await run(anna, ['pin', 'atlas-1', ...args])
    assert.equal(r.code, 1, args.join(' '))
    assert.match(r.err, why)
  }
  await bad(['', 'https://x.example/'], /needs a title/)
  await bad(['T', 'ftp://x.example/f'], /http\(s\) link, a thread key or an absolute path/)
  await bad(['T', 'javascript:alert(1)', '--slot', 's1'], /http\(s\) link/)
  await bad(['T', 'https://x.example/', '--slot', '__proto__'], /the slot is lower case/)
  await bad(['T', 'https://x.example/', '--slot', 's1', '--kind', 'weird'], /the kind is one of/)
  await bad(['T'.repeat(81), 'https://x.example/', '--slot', 's1'], /the title has 81 characters; 80 at most/)
  await bad(['T', 'https://x.example/', '--slot', 's1', '--note', 'n'.repeat(201)], /the note has 201 characters/)
  // A text that starts with -- goes after --, and Cyrillic and spaces are kept.
  const ru = await run(anna, ['pin', 'atlas-1', 'Таблица цен 100%', 'https://x.example/ц', '--slot', 's1'])
  assert.equal(ru.code, 0, ru.err)
  const flag = await run(anna, ['pin', 'atlas-1', '--bogus', 'T', 'https://x.example/'])
  assert.match(flag.err, /does not take --bogus/)
})

test('pin: a slot named like an object key is an ordinary slot, a thread key and a relative path are accepted as targets', async () => {
  const { run, json } = setUp()
  await run(anna, ['new', 'Case'])
  await run(anna, ['new', 'Other'])
  assert.equal((await run(anna, ['pin', 'atlas-1', 'Constructor', 'atlas-2', '--slot', 'constructor'])).code, 0)
  const dir = mkdtempSync(join(tmpdir(), 'pins-'))
  try {
    const rel = await run(anna, ['pin', 'atlas-1', 'Local', 'notes.docx'], {})
    assert.equal(rel.code, 0, rel.err)
    const pins = (await json(anna, ['pins', 'atlas-1'])).pins as { id: string; target: string; kind: string }[]
    assert.deepEqual(
      pins.map(p => [p.id, p.kind]),
      [
        ['constructor', 'thread'],
        ['docx', 'docx'],
      ],
    )
    assert.ok(pins[1]?.target.startsWith('/'), 'a relative path is stored absolute')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no slot given: two different documents of one kind do not replace each other, the same one does', async () => {
  const { run, json } = setUp()
  await run(anna, ['new', 'Case'])
  await run(anna, ['pin', 'atlas-1', 'Jira A', 'https://acme.atlassian.net/browse/EA-1'])
  await run(anna, ['pin', 'atlas-1', 'Jira B', 'https://acme.atlassian.net/browse/EA-2'])
  await run(anna, ['pin', 'atlas-1', 'Jira B renamed', 'https://acme.atlassian.net/browse/EA-2'])
  await run(anna, ['pin', 'atlas-1', 'Таблица', 'https://example.com/t'])
  const pins = (await json(anna, ['pins', 'atlas-1'])).pins as { id: string; title: string }[]
  assert.deepEqual(
    pins.map(p => [p.id, p.title]),
    [
      ['jira', 'Jira A'],
      ['jira-2', 'Jira B renamed'],
      ['link', 'Таблица'],
    ],
  )
})

test('the limit holds inside the write: a head read before another session pinned cannot take the last slot', async () => {
  const { run } = setUp()
  await run(anna, ['new', 'Case'])
  for (const n of [1, 2, 3, 4])
    await run(anna, ['pin', 'atlas-1', `D${n}`, `https://x.example/${n}`, '--slot', `s${n}`])
  const { pinThread } = await import('../../src/services/work-threads.ts')
  const db = openDb()
  assert.ok(db)
  try {
    const stale = findThread(db, 'atlas-1', null, true)
    const ctx = { db, cfg: threadsConfig({ cases: true }) as never, actor: anna, now: NOW }
    pinThread(ctx as never, stale, { slot: 's5', title: 'D5', target: 'https://x.example/5' })
    assert.throws(
      () => pinThread(ctx as never, stale, { slot: 's6', title: 'D6', target: 'https://x.example/6' }),
      /5 pins already/,
    )
    assert.equal(getThread(db, stale.id)?.pins?.length, 5)
  } finally {
    db.close()
  }
})

test('case files off: no pin, unpin, pins, --folder; and no pins in what a thread that has them shows', async () => {
  for (const threads of [true, { cases: false }, { agents: true }]) {
    const { run } = setUp(threads)
    await run(anna, ['new', 'Case'])
    for (const sub of [
      ['pin', 'atlas-1', 'T', JIRA],
      ['unpin', 'atlas-1', 'x'],
      ['pins', 'atlas-1'],
    ]) {
      const r = await run(anna, sub)
      assert.equal(r.code, 1)
      assert.match(r.err, /^no command "board thread (pin|unpin|pins)"/)
    }
    assert.match((await run(anna, ['set', 'atlas-1', '--folder', '/work'])).err, /does not take --folder/)
  }
})

test('the brief and show carry the folders and the pins, local files with their time from the disk, a missing file marked', async () => {
  const { run, json } = setUp()
  const dir = mkdtempSync(join(tmpdir(), 'pins-'))
  const file = join(dir, 'prices.xlsx')
  writeFileSync(file, 'x')
  utimesSync(file, new Date('2026-12-20T10:00:00Z'), new Date('2026-12-20T10:00:00Z'))
  const live: ThreadCmdContext['cases'] = {
    live: async keys => new Map<string, SessionLive>(keys.map(k => [k, { state: 'up', cwd: dir }])),
  }
  try {
    await run(anna, ['new', 'Case'])
    await run(anna, ['pin', 'atlas-1', 'Prices', file, '--slot', 'xlsx'])
    await run(anna, ['pin', 'atlas-1', 'Gone', join(dir, 'gone.docx'), '--slot', 'old'])
    await run(anna, ['pin', 'atlas-1', 'Jira', JIRA])
    const brief = (await run(anna, ['brief', 'atlas-1'], { cases: live })).out
    assert.match(brief, new RegExp(`Folder:\\n- ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    const at = brief.indexOf('Pinned:')
    assert.ok(at > 0 && at < brief.indexOf('Last entries'), 'the pins come before the feed')
    assert.match(brief, /- xlsx: Prices · .*prices\.xlsx · \(xlsx\) · set .* · file changed /)
    assert.match(brief, /- old: Gone · .*gone\.docx · \(docx\) · set .* · MISSING on disk/)
    assert.match(brief, /- jira: Jira · https:\/\/acme\.atlassian\.net\/browse\/EA-22002 · \(jira\)/)
    assert.match(brief, /Keep the thread's pinned artifacts current: .*board thread pin atlas-1 .* --slot/)
    assert.ok(brief.indexOf('Keep the thread') < brief.indexOf('State'), 'the rule is in the top block')

    // The file changes on disk: the next read shows the new time, no pin written.
    const before = (await json(anna, ['pins', 'atlas-1'], { cases: live })).pins.find(
      (p: { id: string }) => p.id === 'xlsx',
    )
    utimesSync(file, new Date('2026-12-21T09:00:00Z'), new Date('2026-12-21T09:00:00Z'))
    const after = (await json(anna, ['pins', 'atlas-1'], { cases: live })).pins.find(
      (p: { id: string }) => p.id === 'xlsx',
    )
    assert.equal(after.mtime - before.mtime, 23 * 3600 * 1000)
    assert.equal(after.at, before.at)

    const shown = (await run(anna, ['show', 'atlas-1'], { cases: live })).out
    assert.match(shown, /^folder: /m)
    assert.match(shown, /^Pinned:\n {2}xlsx: Prices/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('set --folder gives the folder of the case before its sessions’, none clears it; a thread with only pins is a case', async () => {
  const { run, json } = setUp()
  const live: ThreadCmdContext['cases'] = {
    live: async keys => new Map<string, SessionLive>(keys.map(k => [k, { state: 'up', cwd: '/work/anna' }])),
  }
  await run(anna, ['new', 'Case'])
  assert.equal((await run(anna, ['set', 'atlas-1', '--folder', 'relative/dir'])).code, 0)
  let r = await json(anna, ['pins', 'atlas-1'], { cases: live })
  assert.equal(r.folders.length, 2)
  assert.equal(r.folders[0].given, true)
  assert.ok(r.folders[0].path.startsWith('/'))
  assert.equal(r.folders[1].path, '/work/anna')
  assert.equal(r.folders[1].name, 'anna')
  assert.equal((await run(anna, ['set', 'atlas-1', '--folder', 'none'])).code, 0)
  r = await json(anna, ['pins', 'atlas-1'], { cases: live })
  assert.deepEqual(
    r.folders.map((f: { path: string }) => f.path),
    ['/work/anna'],
  )
  // The same folder given and read from a session is one chip.
  await run(anna, ['set', 'atlas-1', '--folder', '/work/anna'])
  assert.equal((await json(anna, ['pins', 'atlas-1'], { cases: live })).folders.length, 1)
})

test('what stays on this board: a pin entry is private, and the head folds pins from the entries (a refold agrees with the row)', async () => {
  const { run } = setUp()
  await run(anna, ['new', 'Case'])
  await run(ben, ['pin', 'atlas-1', 'Jira', JIRA])
  await run(ben, ['pin', 'atlas-1', 'Doc', GDOC, '--slot', 'doc'])
  await run(ben, ['unpin', 'atlas-1', 'jira'])
  const db = openDb()
  assert.ok(db)
  try {
    const head = findThread(db, 'atlas-1', null, true)
    assert.deepEqual(
      head.pins?.map(p => p.id),
      ['doc'],
    )
    assert.deepEqual(head.pins?.[0]?.by, ben)
    const entries = entriesOf(db, head.id).filter(e => e.set?.pin || e.set?.unpin)
    assert.equal(entries.length, 3)
    assert.ok(
      entries.every(e => e.private === true),
      'a pin entry stays on this board',
    )
    assert.deepEqual(getThread(db, head.id)?.pins, head.pins)
  } finally {
    db.close()
  }
})

test('the folder of a case on a node is said with its device and is not looked at here', async () => {
  const { json, run } = setUp()
  const live: ThreadCmdContext['cases'] = {
    live: async keys =>
      new Map<string, SessionLive>(keys.map(k => [k, { state: 'up', cwd: '/srv/work', device: 'server-1' }])),
  }
  await run(anna, ['new', 'Case'])
  const r = await json(anna, ['pins', 'atlas-1'], { cases: live })
  assert.deepEqual(r.folders, [{ path: '/srv/work', name: 'work', device: 'server-1' }])
  void mkdirSync
})

test("on the master: a node's session cannot pin or set a path (it would be read on this disk), a link or a thread key is fine; --folder takes no link from anyone", async () => {
  const { run } = setUp()
  const node: Party = { kind: 'session', key: '@laptop:pane-wB:p1', name: 'nodey' }
  await run(anna, ['new', 'EA-22002 order feed'])
  await run(anna, ['new', 'Second'])
  for (const args of [
    ['pin', 'atlas-1', 'Prices', './spec.docx'],
    ['pin', 'atlas-1', 'Prices', '/srv/work/prices.xlsx'],
    ['set', 'atlas-1', '--folder', '/srv/work'],
    ['set', 'atlas-1', '--folder', 'work'],
  ]) {
    const r = await run(node, args)
    assert.equal(r.code, 1, args.join(' '))
    assert.match(r.err, /not visible to the board/)
  }
  assert.equal((await run(node, ['pin', 'atlas-1', 'Jira', JIRA])).code, 0)
  assert.equal((await run(node, ['pin', 'atlas-1', 'Sub', 'atlas-2'])).code, 0)
  assert.equal((await run(node, ['set', 'atlas-1', '--folder', 'none'])).code, 0)
  // the master's own session keeps its paths
  assert.equal((await run(anna, ['pin', 'atlas-1', 'Spec', './spec.docx'])).code, 0)
  assert.equal((await run(anna, ['set', 'atlas-1', '--folder', '/work/anna'])).code, 0)
  // a link is no folder: not turned into <cwd>/https:/...
  for (const who of [anna, node]) {
    const r = await run(who, ['set', 'atlas-1', '--folder', 'https://example.com/x'])
    assert.equal(r.code, 1)
    assert.match(r.err, /not a link/)
  }
})

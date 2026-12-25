// What the board's reads leave in agy's folder (#1130): nothing. Every reader of agy's databases against
// conversations as agy leaves them: closed, at work in another process, stopped at it. Every database
// here is made in a temp folder.
import { Database } from 'bun:sqlite'
import { expect, onTestFinished, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  newAgyIds,
  readAgyFingerprint,
  readAgyStepRows,
  readAgyWorkspace,
  removeAgyConversation,
} from '../../src/adapters/agy-conversation.ts'
import { cloneAgyConversation } from '../../src/adapters/agy-fork.ts'
import { createAgyHome } from '../../src/adapters/agy-home.ts'
import { AGY_SCHEMA, AGY_USER_VERSION, trajectoryMetadataBlob } from '../../src/core/agy-conversation.ts'
import { encodeParentReference } from '../../src/core/agy-fork.ts'
import { encodeStep, plannerStep, STEP, STEP_COLUMNS, STEP_STATUS, userInputStep } from '../../src/core/agy-steps.ts'
import { encodeFields, messageField, stringField, varintField } from '../../src/core/protobuf.ts'

const ID = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
const PARENT = '909adb87-3850-4c02-acf4-dc87166db197'
const COPY = '29ac1884-8d2a-4f4e-9f0c-dfbeaf303222'
const AT = Date.UTC(2026, 11, 11, 10, 0)
const PROMPT = 'Check the invoices ✅'
const digest = createHash('sha256').update(PROMPT).digest('hex')

const addStep = (db: Database, row: ReturnType<typeof encodeStep>): void =>
  void db
    .query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`)
    .run(...STEP_COLUMNS.map(c => row[c]))

/** An agy home with one conversation, a fork with a prompt, an answer and a task that runs, closed as agy closes it. */
function agyHome(): { root: string; file: string; summaries: string } {
  const root = mkdtempSync(join(tmpdir(), 'agy дом 100% #1-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'conversations'))
  const file = join(root, 'conversations', `${ID}.db`)
  const ids = { ...newAgyIds(), cascade: ID }
  const db = new Database(file)
  db.run('PRAGMA journal_mode = WAL')
  for (const sql of AGY_SCHEMA) db.run(sql)
  db.run(`PRAGMA user_version = ${AGY_USER_VERSION}`)
  db.run('INSERT INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)', [ids.trajectory, ID])
  db.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
    trajectoryMetadataBlob({ cascade: ID, workspaceUri: pathToFileURL(root).href, createdAt: AT, id: ids.execution }),
  )
  db.query('INSERT INTO parent_references (idx, data) VALUES (0, ?)').run(
    encodeParentReference({ sourceTrajectoryId: ids.trajectory, sourceCascadeId: PARENT, stepCount: 1 }),
  )
  addStep(db, encodeStep(userInputStep(0, AT, ids, PROMPT)))
  addStep(db, encodeStep(plannerStep(1, AT + 1000, ids, 'All paid.', [])))
  addStep(db, { ...encodeStep(plannerStep(2, AT + 2000, ids, '', [])), step_type: 132, status: STEP_STATUS.RUNNING })
  db.close()

  const summaries = join(root, 'conversation_summaries.db')
  const s = new Database(summaries)
  s.run('PRAGMA journal_mode = WAL')
  s.run(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, preview text,
    step_count integer, last_modified_time datetime, workspace_uris text, status text, agent_name text,
    parent_conversation_id text, killed numeric)`)
  s.query("INSERT INTO conversation_summaries VALUES (?, 'Invoices', '', 3, '', '[]', '', '', '', 0)").run(ID)
  s.close()

  const logs = join(root, 'brain', ID, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  const started = { step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: new Date(AT).toISOString() }
  writeFileSync(
    join(logs, 'transcript.jsonl'),
    `${JSON.stringify({ ...started, content: `Tool is running as a background task with task id: ${ID}/task-2` })}\n`,
  )
  return { root, file, summaries }
}

/** Every file under the agy home, with what it holds. */
const holds = (root: string): Record<string, string> =>
  Object.fromEntries(
    (readdirSync(root, { recursive: true }) as string[])
      .filter(p => statSync(join(root, p)).isFile())
      .sort()
      .map(p => [
        p.replaceAll(sep, '/'),
        createHash('sha256')
          .update(readFileSync(join(root, p)))
          .digest('hex'),
      ]),
  )

/** Each reader, asked anew (nothing cached), and what it says of the conversation above. */
const READERS: [string, (h: { root: string; file: string }) => unknown, unknown][] = [
  ['userInputAt', h => createAgyHome(h.root).userInputAt(ID, digest), AT],
  ['turnOutcome', h => createAgyHome(h.root).turnOutcome(ID, 1), { kind: 'success' }],
  ['turnOutcome of the picker', h => createAgyHome(h.root).turnOutcome(ID, 1, 'picker'), undefined],
  ['forkParent', h => createAgyHome(h.root).forkParent(ID), PARENT],
  ['hasRunningBgTask', h => createAgyHome(h.root).hasRunningBgTask(ID), true],
  ['sessionTitle', h => createAgyHome(h.root).sessionTitle(ID), 'Invoices'],
  ['readAgyStepRows', h => readAgyStepRows(h.file, 1).map(r => r.idx), [1, 2]],
  ['readAgyFingerprint', h => readAgyFingerprint(h.file).userVersion, AGY_USER_VERSION],
  ['readAgyWorkspace', h => readAgyWorkspace(h.file), ''],
  [
    'removeAgyConversation, refused',
    h =>
      removeAgyConversation(h.root, {
        ok: true,
        id: ID,
        dbPath: h.file,
        brainDir: join(h.root, 'brain', ID),
        steps: 2,
      }).ok,
    false,
  ],
]
const wanted = (name: string, want: unknown, root: string): unknown => (name === 'readAgyWorkspace' ? root : want)

test('a read of a conversation agy has closed leaves its folder as it was, whoever reads', () => {
  for (const [name, read, want] of READERS) {
    const h = agyHome()
    const before = holds(h.root)
    expect(Object.keys(before).filter(p => /-(wal|shm)$/.test(p))).toEqual([])
    expect({ name, got: read(h) }).toEqual({ name, got: wanted(name, want, h.root) })
    expect({ name, holds: holds(h.root) }).toEqual({ name, holds: before })
  }
})

test('a fork of it adds the new conversation and nothing else', () => {
  const h = agyHome()
  const before = holds(h.root)
  expect(cloneAgyConversation(ID, { root: h.root, newSessionId: COPY })).toMatchObject({ ok: true, id: COPY })
  const { [`conversations/${COPY}.db`]: added, ...rest } = holds(h.root)
  expect(added).toBeString()
  expect(rest).toEqual(before)
  expect(readAgyStepRows(join(h.root, 'conversations', `${COPY}.db`))).toEqual(readAgyStepRows(h.file))
})

test('the empty files an earlier version left are read past and stay: they may be of an agy that has just opened it', () => {
  for (const [name, read, want] of READERS) {
    const h = agyHome()
    for (const file of [h.file, h.summaries]) {
      writeFileSync(`${file}-wal`, '')
      writeFileSync(`${file}-shm`, new Uint8Array(32768))
    }
    const before = holds(h.root)
    expect({ name, got: read(h) }).toEqual({ name, got: wanted(name, want, h.root) })
    expect({ name, holds: holds(h.root) }).toEqual({ name, holds: before })
  }
})

/** agy at work: a process that has the databases open, with a third answer and a title still in their logs. */
async function agyAtWork(h: { file: string; summaries: string }): Promise<{ stop(signal?: 'SIGKILL'): Promise<void> }> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../support/agy-writer.ts'), h.file, h.summaries], {
    stdin: 'pipe',
    stdout: 'pipe',
  })
  onTestFinished(() => proc.kill('SIGKILL'))
  const { value } = await proc.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toBe('open\n')
  return {
    async stop(signal) {
      if (signal) proc.kill(signal)
      else proc.stdin.end()
      await proc.exited
    },
  }
}
const newest = (h: { root: string; file: string }) => ({
  steps: readAgyStepRows(h.file).map(r => r.idx),
  title: createAgyHome(h.root).sessionTitle(ID),
})
const WRITTEN = { steps: [0, 1, 2, 3], title: 'Invoices, paid' }

test('a conversation agy is writing is read with what is only in its log yet, and agy closes it as ever', async () => {
  const h = agyHome()
  const agy = await agyAtWork(h)
  const before = holds(h.root)
  expect(Object.keys(before)).toContain(`conversations/${ID}.db-wal`)
  expect(newest(h)).toEqual(WRITTEN)
  expect(holds(h.root)).toEqual(before)
  await agy.stop()
  // The last to close takes the log and the -shm away, as nobody else has the database open.
  expect(readdirSync(join(h.root, 'conversations'))).toEqual([`${ID}.db`])
  expect(newest(h)).toEqual(WRITTEN)
})

test('a conversation agy was stopped at is read with its log, with the -shm and without: nothing is made or changed', async () => {
  const h = agyHome()
  await (await agyAtWork(h)).stop('SIGKILL')
  for (const shm of [true, false]) {
    if (!shm) for (const file of [h.file, h.summaries]) rmSync(`${file}-shm`)
    const before = holds(h.root)
    expect(newest(h)).toEqual(WRITTEN)
    expect(holds(h.root)).toEqual(before)
    expect(existsSync(`${h.file}-shm`)).toBe(shm)
  }
})

/** agy at work in this process, and what the card asks of its conversation at each refresh, at the time of `clock`. */
function cardOf(h: { root: string; file: string }) {
  const agy = new Database(h.file)
  onTestFinished(() => agy.close())
  agy.run('PRAGMA wal_autocheckpoint = 0')
  let now = AT
  const home = createAgyHome(h.root, () => now)
  return {
    agy,
    home,
    later: (ms: number) => {
      now += ms
    },
    card: () => ({
      tasks: home.transcriptInfo(ID)?.bgTasks?.length ?? 0,
      quota: home.turnOutcome(ID, 1, 'picker')?.kind,
      parent: home.forkParent(ID),
    }),
  }
}
const task = (db: Database, status: number) => db.run('UPDATE steps SET status = ? WHERE idx = 2', [status])
const quotaError = (db: Database, idx: number) =>
  db.run('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)', [
    idx,
    STEP.ERROR_MESSAGE,
    STEP_STATUS.DONE,
    encodeFields([
      varintField(1, STEP.ERROR_MESSAGE),
      varintField(4, STEP_STATUS.DONE),
      messageField(24, [
        stringField(
          3,
          'ResourceExhausted: Individual quota reached. Please upgrade your subscription to increase your limits.',
        ),
        varintField(6, 1),
      ]),
    ]),
  ])

test('a big conversation at work is copied for its card once in ten seconds, for all the card asks; an action reads it as it is', () => {
  const h = agyHome()
  const { agy, home, later, card } = cardOf(h)
  const first = { tasks: 1, quota: undefined, parent: PARENT }
  agy.run('INSERT INTO battle_mode_infos (idx, data) VALUES (0, zeroblob(5000000))')
  expect(card()).toEqual(first)
  task(agy, STEP_STATUS.DONE)
  later(9_999)
  expect(card()).toEqual(first)
  later(1)
  expect(card()).toEqual({ ...first, tasks: 0 })
  quotaError(agy, 3)
  task(agy, STEP_STATUS.RUNNING)
  expect(card()).toEqual({ ...first, tasks: 0 })
  expect(home.hasRunningBgTask(ID)).toBe(true)
  expect(card()).toEqual({ ...first, quota: 'quota' })
})

test('a small one is read at every change for the picker', () => {
  const { agy, home } = cardOf(agyHome())
  expect(home.turnOutcome(ID, 1, 'picker')).toBeUndefined()
  quotaError(agy, 3)
  expect(home.turnOutcome(ID, 1, 'picker')?.kind).toBe('quota')
})

/** What agy adds to its transcript. */
const say = (h: { root: string }, ...lines: Record<string, unknown>[]) =>
  appendFileSync(
    join(h.root, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl'),
    lines.map(l => `${JSON.stringify(l)}\n`).join(''),
  )
const started = (idx: number) => ({
  step_index: idx,
  type: 'GENERIC',
  status: 'RUNNING',
  created_at: new Date(AT + idx).toISOString(),
  content: `Tool is running as a background task with task id: ${ID}/task-${idx}`,
})
const ended = (idx: number) => ({
  step_index: idx + 1000,
  type: 'SYSTEM_MESSAGE',
  source: 'SYSTEM',
  content: `<SYSTEM_MESSAGE>\nTask id "${ID}/task-${idx}" finished with result:\nok\n</SYSTEM_MESSAGE>`,
})

test('while a task runs the database is asked once in ten seconds, whatever its size; a new task and an end show at once (#717)', () => {
  const h = agyHome()
  const { agy, home, later } = cardOf(h)
  const tasks = () => home.transcriptInfo(ID)?.bgTasks?.map(t => t.stepIndex) ?? []
  const status = (idx: number, to: number) => agy.run('UPDATE steps SET status = ? WHERE idx = ?', [to, idx])
  expect(tasks()).toEqual([2])
  // The end is in the database only.
  status(2, STEP_STATUS.DONE)
  later(9_999)
  expect(tasks()).toEqual([2])
  later(1)
  expect(tasks()).toEqual([])

  agy.run('INSERT INTO steps (idx, step_type, status) VALUES (3, 132, 2), (4, 132, 2)')
  say(h, started(3), started(4))
  expect(tasks()).toEqual([3, 4])
  say(h, ended(3))
  expect(tasks()).toEqual([4])
})

test('a task at rest is not asked about again, one that waits is; an action asks about each (#717)', () => {
  const h = agyHome()
  const { agy, home, later } = cardOf(h)
  const tasks = () => {
    later(10_000)
    return home.transcriptInfo(ID)?.bgTasks?.length ?? 0
  }
  const WAITING = 9
  expect(tasks()).toBe(1)
  task(agy, WAITING)
  expect(tasks()).toBe(0)
  task(agy, STEP_STATUS.RUNNING)
  expect(tasks()).toBe(1)
  task(agy, STEP_STATUS.DONE)
  expect(tasks()).toBe(0)
  // agy never does this: it shows that the card does not read for a task it saw at rest.
  task(agy, STEP_STATUS.RUNNING)
  expect(tasks()).toBe(0)
  expect(home.hasRunningBgTask(ID)).toBe(true)
})

test('the last prompt and answer stay on the card through a long turn, without reading back to them (#717)', () => {
  const h = agyHome()
  const { home } = cardOf(h)
  const user = (idx: number, text: string) => ({
    step_index: idx,
    type: 'USER_INPUT',
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
  })
  const call = (idx: number) => ({
    step_index: idx,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'view_file', args: { AbsolutePath: `"/work/${idx}.ts"` } }],
  })
  const result = (idx: number) => ({ step_index: idx, type: 'GENERIC', status: 'DONE', content: 'w'.repeat(1900) })
  const work = (from: number, n: number) => Array.from({ length: n }, (_, i) => (i % 2 ? result : call)(from + i))
  say(
    h,
    user(10, 'Read them all'),
    { step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'I start.\n\nShall I fix them too?' },
    ...work(12, 1000),
  )
  const shown = () => {
    const info = home.transcriptInfo(ID)
    return [info?.prompt, info?.lastText, info?.question, info?.replied, info?.tool?.detail]
  }
  const start = ['Read them all', 'I start.\n\nShall I fix them too?', 'Shall I fix them too?', false]
  expect(shown()).toEqual([...start, '1010.ts'])

  const parse = spyOn(JSON, 'parse')
  onTestFinished(() => parse.mockRestore())
  say(h, ...work(1012, 2))
  expect(shown()).toEqual([...start, '1012.ts'])
  // The last 256 KB are some 250 lines, 500 parses with the arguments in them; all 1000 lines are 2000.
  expect(parse.mock.calls.length).toBeLessThan(700)
  say(h, user(1014, 'Yes, fix them'))
  expect(shown()).toEqual(['Yes, fix them', ...start.slice(1, 3), true, '1012.ts'])
})

test('a task that started long before the end of a transcript is found, a daemon as one, and the start is read once (#717)', () => {
  const h = agyHome()
  const { agy, home } = cardOf(h)
  const file = join(h.root, 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl')
  const command = (more: Record<string, string>) => ({
    name: 'run_command',
    args: { CommandLine: '"node server.js"', ...more },
  })
  const answer = (idx: number) => ({
    step_index: idx,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'w'.repeat(990),
  })
  const calls = [command({ IsDaemon: 'true' }), command({ toolSummary: '"Load test"' })]
  rmSync(file)
  say(
    h,
    { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nServe it\n</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: calls },
    started(2),
    started(3),
    ...Array.from({ length: 3000 }, (_, i) => answer(i + 4)),
    { step_index: 3004, type: 'USER_INPUT', content: '<USER_REQUEST>\nAnd now?\n</USER_REQUEST>' },
    answer(3005),
  )
  agy.run('INSERT INTO steps (idx, step_type, status) VALUES (3, 132, 2), (3005, 15, 3)')
  const shown = () => {
    const info = home.transcriptInfo(ID)
    return [info?.bgTasks?.map(t => t.detail), info?.daemonBgTasks?.map(t => t.stepIndex), info?.prompt]
  }
  const parse = spyOn(JSON, 'parse')
  onTestFinished(() => parse.mockRestore())
  expect(shown()).toEqual([['Load test'], [2], 'And now?'])
  expect(home.hasRunningBgTask(ID)).toBe(true)

  // From here on a change costs the last 256 KB, some 250 lines of these; main read 2 MB of them.
  parse.mockClear()
  say(h, answer(3006))
  expect(shown()).toEqual([['Load test'], [2], 'And now?'])
  expect(parse.mock.calls.length).toBeLessThan(300)
  // More than that at once: all of it is read.
  say(h, started(3007), ...Array.from({ length: 600 }, (_, i) => answer(i + 3008)), ended(3))
  agy.run('INSERT INTO steps (idx, step_type, status) VALUES (3007, 132, 2)')
  const info = home.transcriptInfo(ID)
  expect([info?.bgTasks, info?.daemonBgTasks].map(list => list?.map(t => t.stepIndex))).toEqual([[3007], [2]])
})

test('the parent of a fork is read once; a conversation without one is not copied to ask again, and asked when agy closed it', () => {
  const fork = cardOf(agyHome())
  expect(fork.home.forkParent(ID)).toBe(PARENT)
  fork.agy.run('DELETE FROM parent_references')
  expect(fork.home.forkParent(ID)).toBe(PARENT)

  const { agy, home } = cardOf(agyHome())
  const { data } = agy.query('SELECT data FROM parent_references').get() as { data: Uint8Array }
  agy.run('DELETE FROM parent_references')
  expect(home.forkParent(ID)).toBeNull()
  agy.run('INSERT INTO parent_references (idx, data) VALUES (0, ?)', [data])
  expect(home.forkParent(ID)).toBeNull()
  void agy.query('PRAGMA wal_checkpoint(TRUNCATE)').all()
  expect(home.forkParent(ID)).toBe(PARENT)
})

test('a read that fails leaves the card the tasks it had', () => {
  const h = agyHome()
  const { agy, card } = cardOf(h)
  const first = card()
  expect(first.tasks).toBe(1)
  task(agy, STEP_STATUS.DONE)
  writeFileSync(`${h.file}-journal`, 'pages')
  expect(card()).toEqual(first)
  rmSync(`${h.file}-journal`)
  expect(card().tasks).toBe(0)
})

// The hook's side of decisions (#487): a prompt that clears a card's ask closes its open decision,
// as the owner's answer only for the owner's own words. What anybody else sends (a board reminder, a
// Team notice, a restart's note, a task notification, Code Mode's background result, another session's
// or a teammate's message; short, or long and between paste tags, #1754) leaves the ask and the decision
// open. A slash command (the board's own /compact) clears the ask, and the decision is recorded as
// withdrawn, never as the owner's.
import { expect, setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDecision } from '../../src/adapters/decision-store.ts'
import type { AskSpec } from '../../src/core/decisions.ts'
import { askDecision, withDecisionsDb } from '../../src/services/decisions.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'
import { notification } from '../support/task-notification.ts'

setDefaultTimeout(20_000)

const SID = '11111111-2222-4333-8444-555555555555'
const spec: AskSpec = { question: 'Merge now?', options: ['yes', 'no'], recommend: 1, defaultMs: 3_600_000 }

/** A long pasted text as Claude Code hands it to the hook. */
const paste = (text: string): string => `<pasted_content id="3cf7">\n${text}\n</pasted_content id="3cf7">`
/** How a message another session sent with `board send` starts. */
const FROM_BEN = '[board reminder from Ben; from laptop, answer: board send "Ben [1a2b3c4d]" "<your answer>"]'

/** `fn` with this process pointed at the sandbox's config and state folders. */
function inBox<T>(box: Sandbox, fn: () => T): T {
  const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  process.env.APPDATA = box.env.APPDATA
  process.env.LOCALAPPDATA = box.env.LOCALAPPDATA
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const cardOf = (box: Sandbox): Record<string, unknown> | null =>
  existsSync(join(box.cards, `${SID}.json`)) ? JSON.parse(readFileSync(join(box.cards, `${SID}.json`), 'utf8')) : null

async function setUp(): Promise<{ box: Sandbox; id: string }> {
  const box = await sandbox()
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', decisions: true }))
  const id = inBox(
    box,
    () =>
      withDecisionsDb(db =>
        askDecision(db, { key: SID, name: 'anna', spec, ask: spec.question, now: Date.now() - 60_000 }),
      ).id,
  )
  // Briefed already, so the prompt's output is only what the card says.
  const card = cardOf(box) as Record<string, unknown>
  writeFileSync(join(box.cards, `${SID}.json`), JSON.stringify({ ...card, briefV: 99, briefedAt: 1 }))
  return { box, id }
}

async function prompt(box: Sandbox, text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const proc = Bun.spawn([process.execPath, join(root, 'src', 'entrypoints', 'hook.ts')], {
    cwd: root,
    env: { ...box.env, HERDR_PANE_ID: 'p1' },
    stdin: new TextEncoder().encode(
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: box.dir, prompt: text, ...extra }),
    ),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  assert.equal(await proc.exited, 0, stderr)
  assert.equal(stderr, '')
  return stdout
}

const rowOf = (box: Sandbox, id: string) => inBox(box, () => withDecisionsDb(db => getDecision(db, id)))

test("the owner's own prompt: the ask and the decision go, recorded as the owner's answer", async () => {
  const { box, id } = await setUp()
  expect(await prompt(box, 'no, wait for the review\nthanks')).toBe('')
  expect(cardOf(box)?.ask).toBeUndefined()
  expect(cardOf(box)?.decision).toBeUndefined()
  expect(rowOf(box, id)).toMatchObject({ answer: 'no, wait for the review', answeredBy: 'owner', via: 'prompt' })
  // This computer's own decision: closed here, nothing noted for a master (#784).
  expect(cardOf(box)?.decisionAnswer).toBeUndefined()
})

for (const [what, text, extra] of [
  ['a board reminder', '[board reminder] check CI', {}],
  ['a Team notice', '[board reminder from team] cleo posted in atlas-2', {}],
  ["a restart's note the board types", '[board reminder; restarted at 10:00] go on with the review', {}],
  ['a task notification', notification('Background command "x" completed (exit code 0)'), {}],
  [
    "Code Mode's background result (#424)",
    '<event kind="repl-eval" at="2026-11-21T10:00:00Z">ok</event>',
    { source: 'poll_event' },
  ],
  [
    'a Code Mode envelope without poll_event (#445)',
    '<event kind="repl-eval" at="2026-11-21T10:00:00.5Z">yes</event>',
    {},
  ],
  [
    "another session's message",
    '<cross-session-message from="x" from-name="ben">yes, merge</cross-session-message>',
    {},
  ],
  ["a teammate's message", '<teammate-message teammate_id="t1">merge it</teammate-message>', {}],
  ["an agent's message", '<agent-message from="cleo">merge it</agent-message>', {}],
  ["another session's long message, between paste tags", paste(`${FROM_BEN} yes, merge it\nand rebase`), {}],
  ["another session's long message with an image", `[Image #1]\n\n${paste(`${FROM_BEN} yes, merge it`)}`, {}],
  ["a call's results, between paste tags", paste('[mokupilot call report]\n# Тест 50% yes'), {}],
] as const) {
  test(`${what}: the ask and the decision stay open`, async () => {
    const { box, id } = await setUp()
    await prompt(box, text, extra)
    expect(cardOf(box)?.ask).toBe('Merge now?')
    expect((cardOf(box)?.decision as { id?: string } | undefined)?.id).toBe(id)
    expect(rowOf(box, id)?.answeredAt).toBeNull()
  })
}

test("the board's own /compact: the ask goes, the decision is withdrawn, never the owner's", async () => {
  const { box, id } = await setUp()
  await prompt(box, '/compact keep the plan for #487')
  expect(cardOf(box)?.ask).toBeUndefined()
  expect(cardOf(box)?.decision).toBeUndefined()
  expect(rowOf(box, id)).toMatchObject({ answer: null, answeredBy: 'withdrawn', via: 'cleared' })
})

test("the owner's own long answer, between paste tags: it closes the question, kept without the tag (#1754)", async () => {
  const { box, id } = await setUp()
  await prompt(box, paste('no, wait for the review\nthanks'))
  expect(cardOf(box)?.ask).toBeUndefined()
  expect(rowOf(box, id)).toMatchObject({ answer: 'no, wait for the review', answeredBy: 'owner', via: 'prompt' })
})

test("a node's card (#781): the decision its master holds leaves with the ask; this computer's database is not made for it", async () => {
  const box = await sandbox()
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ language: 'en', node: { id: 'server-1', port: 12430, workRoot: '/tmp' } }),
  )
  mkdirSync(box.cards, { recursive: true })
  const decision = { id: 'd1', options: ['yes', 'no'], recommend: 1, master: true }
  writeFileSync(
    join(box.cards, `${SID}.json`),
    JSON.stringify({ key: SID, ask: 'Merge now?', askSince: Date.now() - 60_000, decision, briefV: 99, briefedAt: 1 }),
  )
  await prompt(box, 'yes')
  expect(cardOf(box)?.ask).toBeUndefined()
  expect(cardOf(box)?.decision).toBeUndefined()
  expect(existsSync(join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/board.db'))).toBe(false)
})

/** A node's card carrying the decision its master holds (#781), in a sandbox with `node`. */
async function nodeCard(): Promise<Sandbox> {
  const box = await sandbox()
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ language: 'en', node: { id: 'server-1', port: 12430, workRoot: '/tmp' } }),
  )
  mkdirSync(box.cards, { recursive: true })
  const decision = { id: 'd1', options: ['yes', 'no'], recommend: 1, master: true }
  writeFileSync(
    join(box.cards, `${SID}.json`),
    JSON.stringify({ key: SID, ask: 'Merge now?', askSince: Date.now() - 60_000, decision, briefV: 99, briefedAt: 1 }),
  )
  return box
}

test("a node's card (#784): the owner's words to the question its master holds are noted for the master", async () => {
  const box = await nodeCard()
  const before = Date.now()
  await prompt(box, 'after the review, please\nthanks')
  const card = cardOf(box)
  expect(card?.ask).toBeUndefined()
  expect(card?.decision).toBeUndefined()
  expect(card?.decisionAnswer).toMatchObject({ id: 'd1', answer: 'after the review, please' })
  expect((card?.decisionAnswer as { at: number } | undefined)?.at ?? 0).toBeGreaterThanOrEqual(before)
  expect(existsSync(join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/board.db'))).toBe(false)
})

test("a node's card (#784): a slash command clears it as before, nothing noted", async () => {
  const box = await nodeCard()
  await prompt(box, '/compact')
  expect(cardOf(box)?.ask).toBeUndefined()
  expect(cardOf(box)?.decisionAnswer).toBeUndefined()
})

test("a node's card (#784): what the board or another session sends leaves the ask and its decision, nothing noted", async () => {
  for (const text of [
    '[board reminder] check CI',
    paste(`${FROM_BEN} yes, merge it`),
    '<cross-session-message from="cleo">merge it</cross-session-message>',
  ]) {
    const box = await nodeCard()
    await prompt(box, text)
    expect(cardOf(box)?.ask).toBe('Merge now?')
    expect(cardOf(box)?.decision).toMatchObject({ id: 'd1', master: true })
    expect(cardOf(box)?.decisionAnswer).toBeUndefined()
  }
})

// An owner service's answer (#1402) on a node's card: the line names the question it answers.
for (const [what, named, cleared] of [
  ['another question', 'deadbeef', false],
  ['this question', '', true],
] as const) {
  test(`1: a service's answer to ${what} ${cleared ? 'closes it' : 'leaves it open'}, and is not the owner's words`, async () => {
    const { box, id } = await setUp()
    const card = cardOf(box) as { decision: Record<string, unknown> }
    const held = { ...card, decision: { ...card.decision, master: true } }
    writeFileSync(join(box.cards, `${SID}.json`), JSON.stringify(held))
    await prompt(box, `[board reminder: owner service] answer to question ${named || id}: yes`)
    expect(cardOf(box)?.ask).toBe(cleared ? undefined : 'Merge now?')
    expect(cardOf(box)?.decision === undefined).toBe(cleared)
    // Nothing for the master to read as typed by the owner.
    expect(cardOf(box)?.decisionAnswer).toBeUndefined()
  })
}

for (const [what, line] of [
  ['a session named decisions', '[board reminder from decisions] answer to question {id}: yes'],
  ['an empty id', '[board reminder: owner service] answer to question ,: yes'],
  ['an empty id from decisions', '[board reminder from decisions] answer to question ,: yes'],
] as const) {
  for (const held of [true, false]) {
    test(`2: the answer line from ${what} leaves a ${held ? 'node' : 'local'} question open`, async () => {
      const { box, id } = await setUp()
      const card = cardOf(box) as { decision: Record<string, unknown> }
      // A plain ask too: no decision to name it by.
      for (const decision of [{ ...card.decision, ...(held && { master: true }) }, undefined]) {
        writeFileSync(join(box.cards, `${SID}.json`), JSON.stringify({ ...card, decision }))
        await prompt(box, line.replace('{id}', id))
        expect(cardOf(box)?.ask).toBe('Merge now?')
      }
      expect(rowOf(box, id)?.answeredAt).toBeNull()
    })
  }
}

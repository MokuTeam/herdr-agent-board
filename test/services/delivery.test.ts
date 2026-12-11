// #311: a prompt the board typed is only "sent" when its session took it. Three reminders to an
// orchestrator whose pane held an open dialog went nowhere while `herdr agent prompt` answered ok.
// The one helper send() types through waits a dialog out, types, and reads the session's own record
// for the text; what the record never shows comes back reported, with the session and the words.
import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HerdrAgent } from '../../src/adapters/herdr.ts'
import type { Item } from '../../src/core/types.ts'
import type { ActionResult } from '../../src/services/actions.ts'
import { boardIo, type DeliveryIo, deliverPrompt, lineSaid, promptWords } from '../../src/services/delivery.ts'
import { pushEnvRestore } from '../support/env.ts'
import { sandbox } from '../support/sandbox.ts'

const item = {
  key: 's1',
  name: 'Test',
  pane: 'pane1',
  session: 's1',
  agent: 'claude',
  cwd: '/',
  transcript: '',
} as unknown as Item

/** The refusal an ActionResult carries when a send did not land: these tests read what is told. */
function refusal(r: ActionResult): Extract<ActionResult, { ok: false }> {
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r)}`)
  return r
}

/** A pane and a record the test drives by hand: what the screen shows, what the record holds. */
function fake(o: {
  screens?: (string | null)[]
  status?: string | null
  /** Proof per typing: true when the record shows the text, false when it does not, null: no record. */
  said?: (boolean | null)[] | null
  waitMs?: { dialog?: number; delivery?: number }
}): { io: DeliveryIo; prompts: string[]; reads: number } {
  const screens = o.screens ?? []
  const said = o.said ?? []
  const prompts: string[] = []
  let reads = 0
  return {
    prompts,
    get reads() {
      return reads
    },
    io: {
      agent: async () => ({
        kind: 'claude',
        status: (o.status ?? 'idle') as HerdrAgent['status'],
        session: 's1',
        name: 'Test',
      }),
      // Each look at the pane shows the next screen of the list, and keeps showing the last one.
      screen: async () => {
        const at = reads
        reads++
        return screens.length ? (screens[Math.min(at, screens.length - 1)] ?? null) : null
      },
      prompt: async (_pane, text) => void prompts.push(text),
      // A record the test drives starts at byte 100; an unreadable one has no bytes at all.
      mark: async () => (said.length ? 100 : -1),
      // One answer per typing: what the record says about the prompt just sent. Asking it twice
      // inside one proof (the polling) gives the same answer, as a record that did not grow does.
      said: async () => (said.length ? (said[Math.min(prompts.length - 1, said.length - 1)] ?? null) : null),
      waitMs: { dialog: o.waitMs?.dialog ?? 0, delivery: o.waitMs?.delivery ?? 0 },
      pause: async () => {},
    },
  }
}

// The pane's screen, as Claude Code really draws it: a rule over the input box, the ❯ line, a rule
// under it, the footer. A single '❯ …' line is what input-box.ts calls an incomplete capture (a
// dialog), so a fixture like that would make every test below 'about a dialog' by accident.
const RULE = '─'.repeat(40)
const boxScreen = (text = ''): string => [RULE, `❯ ${text}`, RULE, '  ⏵⏵ bypass permissions on'].join('\n')
const BOX = boxScreen()
const DIALOG = `${boxScreen()}\nWhat should I do?\n❯ 1. yes\n  2. no\n\nEnter to select · Esc to cancel`

test('a prompt the session recorded is delivered, and nothing is looked for twice', async () => {
  const t = fake({ said: [true] })
  const r = await deliverPrompt(t.io, item, 'pane1', 'check the build', 'claude')
  expect(r).toEqual({ ok: true })
  expect(t.prompts).toEqual(['check the build'])
})

test('a prompt the record never shows comes back reported, by session and by its first words', async () => {
  const undoPace = process.env.BOARD_TEST_PACE
  process.env.BOARD_TEST_PACE = '0.01'
  pushEnvRestore(() => {
    if (undoPace === undefined) delete process.env.BOARD_TEST_PACE
    else process.env.BOARD_TEST_PACE = undoPace
  })
  const t = fake({ said: [false], waitMs: { delivery: 60 } })
  const r = await deliverPrompt(t.io, item, 'pane1', 'please rebuild the board and ping me, thanks', 'claude')
  expect(r.ok).toBe(false)
  const f = refusal(r)
  expect(f.undelivered).toBe(true)
  expect(f.error).toBe('Not delivered to Test: “please rebuild the board and ping…” never showed in its record')
})

test('a dialog over the box is waited out, and the prompt goes in once it is free', async () => {
  const t = fake({ screens: [BOX, BOX], said: [true], waitMs: { dialog: 500 } })
  const r = await deliverPrompt(t.io, item, 'pane1', 'hello', 'claude', { look: { box: 'dialog' } })
  expect(r).toEqual({ ok: true })
  expect(t.prompts).toEqual(['hello'])
  expect(t.reads).toBeGreaterThan(0)
})

test('a dialog that never closes is refused, and nothing is typed into it', async () => {
  const t = fake({ screens: [], said: [true], waitMs: { dialog: 40 } })
  const r = await deliverPrompt(t.io, item, 'pane1', 'hello', 'claude', { look: { box: 'dialog' } })
  expect(r).toEqual({ ok: false, busy: true, dialog: true, error: 'Test waits for a decision in the terminal' })
  expect(t.prompts).toEqual([])
})

test('a prompt swallowed by a dialog that closes meanwhile is typed a second time, and lands', async () => {
  // The caller saw the box free; the dialog came up between the look and the typing and ate the text.
  const t = fake({ screens: [DIALOG, BOX, BOX], said: [false, true], waitMs: { dialog: 500, delivery: 40 } })
  const r = await deliverPrompt(t.io, item, 'pane1', 'hello', 'claude')
  expect(r).toEqual({ ok: true })
  expect(t.prompts).toEqual(['hello', 'hello'])
})

test('a dialog that holds the pane to the end is reported as swallowed, and left for the sender to retry', async () => {
  const t = fake({ screens: [DIALOG], status: 'blocked', said: [false], waitMs: { dialog: 40, delivery: 40 } })
  const r = await deliverPrompt(t.io, item, 'pane1', 'hello there friend', 'claude')
  expect(r.ok).toBe(false)
  const f = refusal(r)
  expect(f.undelivered).toBe(true)
  expect(f.busy).toBe(true)
  expect(f.dialog).toBe(true)
  expect(f.error).toBe(
    'Not delivered to Test: a dialog holds its pane, and “hello there friend” never showed in its record',
  )
  // typed once: the wait ran out with the dialog still there, so it was not sent again.
  expect(t.prompts).toEqual(['hello there friend'])
})

test('a session whose record the board cannot read is typed into and reported as sent, as before', async () => {
  const t = fake({ said: null })
  const r = await deliverPrompt(t.io, item, 'pane1', 'hello', 'claude')
  expect(r).toEqual({ ok: true })
  expect(t.prompts).toEqual(['hello'])
})

test('a leading dash is typed with the space that keeps it out of herdr’s option parsing', async () => {
  const t = fake({ said: [true] })
  await deliverPrompt(t.io, item, 'pane1', '-rm nothing', 'claude')
  expect(t.prompts).toEqual([' -rm nothing'])
})

test('the record line that says the user typed it', () => {
  const claude = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'check the build' }] },
  })
  expect(lineSaid(claude, 'claude', 'check the build')).toBe(true)
  expect(lineSaid(claude, 'claude', 'check the tests')).toBe(false)
  // A prompt sent while the session worked stands as a command queued into its turn.
  const queued = JSON.stringify({
    type: 'attachment',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'check the build' },
  })
  expect(lineSaid(queued, 'claude', 'check the build')).toBe(true)
  // pi writes its user message as a message line; an assistant line credits nobody.
  const pi = JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } })
  expect(lineSaid(pi, 'pi', 'hi')).toBe(true)
  const assistant = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'hi' } })
  expect(lineSaid(assistant, 'claude', 'hi')).toBe(false)
  expect(lineSaid('not json at all', 'claude', 'hi')).toBe(false)
})

test('a report names a prompt by its first words, collapsed and cut', () => {
  expect(promptWords('please\n  rebuild\n the board today')).toBe('please rebuild the board today')
  expect(promptWords('one two three four five six seven eight')).toBe('one two three four five six…')
})

// The senders of the board, through send() and the fake herdr: what the fake types into the pane
// really reaches the transcript the test wrote, and what it does not is told back.
const transcript = (dir: string, lines: unknown[]) => {
  const file = join(dir, 'session.jsonl')
  writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
  return file
}
const userLine = (text: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
const fast = { BOARD_DELIVERY_MS: '400', BOARD_DIALOG_WAIT_MS: '200', BOARD_TEST_PACE: '0.01' }

test('send(): a prompt the session wrote into its record is delivered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-delivery-'))
  const file = transcript(dir, [userLine('an older message')])
  const box = await sandbox()
  box.state({
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: 's1' } } } },
    'agent read': { text: BOX },
    'agent prompt': {
      result: {},
      append: {
        path: file,
        line: '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"{json}"}]}}',
      },
    },
  })
  const out = await box.run('send', { item: { ...item, transcript: file }, cfg: {}, text: 'check the build' }, fast)
    .exited
  expect(out.code).toBe(0)
  expect(JSON.parse(out.stdout)).toEqual({ ok: true })
  expect(readFileSync(file, 'utf8')).toContain('check the build')
})

test('send(): a prompt the record never shows is reported to the sender, not lost', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-delivery-'))
  const file = transcript(dir, [userLine('an older message')])
  const box = await sandbox()
  box.state({
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: 's1' } } } },
    'agent read': { text: BOX },
    // herdr took the keys, and the dialog behind them kept them: nothing reaches the record.
    'agent prompt': { result: {} },
  })
  const out = await box.run('send', { item: { ...item, transcript: file }, cfg: {}, text: 'check the build' }, fast)
    .exited
  expect(out.code).toBe(0)
  const r = JSON.parse(out.stdout)
  expect(r.ok).toBe(false)
  expect(r.undelivered).toBe(true)
  expect(r.error).toBe('Not delivered to Test: “check the build” never showed in its record')
  expect(box.calls().filter(args => args[1] === 'prompt').length).toBe(1)
})

test('send(): the board’s io reads the record the test wrote, and no more', async () => {
  // No pane here: only the board's own reading of a record file, which is what the senders prove a
  // send against. The card names its record, so nothing of the real HOME is looked at.
  const deps = await import('../../src/services/deps.ts').then(m => m.defaultDeps({} as never))
  const dir = mkdtempSync(join(tmpdir(), 'board-delivery-'))
  // What stood in the record BEFORE the send is not proof of it: the same words may have been typed
  // a week ago, so the mark is taken first and only what the file grows by afterwards is read.
  const file = transcript(dir, [userLine('an older message')])
  const io = boardIo(deps)
  const card = { ...item, transcript: file }
  const mark = await io.mark(card, 'claude')
  expect(mark).toBeGreaterThan(0)
  expect(await io.said(card, 'claude', 'an older message', mark)).toBe(false)
  const grew = (text: string): void => {
    appendFileSync(file, `${JSON.stringify(userLine(text))}\n`)
  }
  grew('check the build')
  expect(await io.said(card, 'claude', 'check the build', mark)).toBe(true)
  expect(await io.said(card, 'claude', 'something else', mark)).toBe(false)
  // A session with no record at all has nothing to prove a send in.
  expect(await io.mark({ ...item, transcript: join(dir, 'gone.jsonl') } as never, 'claude')).toBe(-1)
})

import { expect, test } from 'bun:test'
import { sandbox } from '../support/sandbox.ts'

// A message that names a picture goes in with its Enter in one paste. In #1327 such a message stayed
// typed in the input box, its path shown as an "[Image #N]" mark, with no Enter. The board looks at
// the input box after it typed such a message, and presses Enter again only on its own text.

const rule = '─'.repeat(40)
const prompt = (text = ''): string => [rule, `❯ ${text}`, rule, '  ? for shortcuts'].join('\n')
const PNG = '/home/me/uploads/2026-12-17/113401-screenshot-153400.png'
const text = `look at this\n\nFile:\n${PNG}`
// The same message as Claude Code shows it once the path is a mark.
const typed = prompt('[Image #5]look at this\n\n  File:')
const agent = (kind = 'claude') => ({
  result: { agent: { agent: kind, agent_status: 'done', agent_session: { value: 'expected' } } },
})
const item = { pane: 'pane1', session: 'expected', agent: 'claude', name: 'Test' }
const PACE = { BOARD_TEST_PACE: '0.02' }

const keys = (calls: string[][]): string[][] => calls.filter(a => a[1] === 'send-keys')
const prompts = (calls: string[][]): string[][] => calls.filter(a => a[1] === 'prompt')
const reads = (calls: string[][]): number => calls.filter(a => a[1] === 'read').length

async function run(screens: string[], over: { item?: object; text?: string; keys?: Record<string, unknown> } = {}) {
  const box = await sandbox()
  box.state({
    'agent get': agent(),
    // The first read is the one before typing; the last screen stays.
    'agent read': { seq: screens.map(s => ({ text: s })) },
    'agent prompt': { result: {} },
    'agent send-keys': over.keys ?? { result: {} },
  })
  const out = await box.run(
    'send',
    {
      item: { ...item, ...over.item },
      cfg: { language: 'en' },
      text: over.text ?? text,
      opts: { look: true, logs: true },
    },
    PACE,
  ).exited
  expect(out.code).toBe(0)
  return { box, result: JSON.parse(out.stdout), log: out.stderr.trim().split('\n').filter(Boolean) }
}

test('the box empty right after: sent, no Enter pressed', async () => {
  const { box, result, log } = await run([prompt(), prompt()])
  expect(result).toEqual({ ok: true })
  expect(prompts(box.calls())).toHaveLength(1)
  expect(keys(box.calls())).toEqual([])
  expect(log).toEqual([])
})

test('its own text, and nothing else, still in the box on two reads and a third: Enter again, once, and it goes', async () => {
  const { box, result, log } = await run([prompt(), typed, typed, typed, prompt()])
  expect(result).toEqual({ ok: true })
  expect(prompts(box.calls())).toHaveLength(1)
  expect(keys(box.calls())).toEqual([['agent', 'send-keys', 'pane1', 'enter']])
  expect(log).toEqual([
    'message Test: its text stayed in the input box, Enter pressed again (1)',
    'message Test: sent after Enter again (1)',
  ])
})

test('a single read of it is not enough to press anything', async () => {
  const { box, result } = await run([prompt(), typed, prompt()])
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([])
})

test('the Enter that was lost lands while the board looks again: nothing is pressed', async () => {
  const { box, result, log } = await run([prompt(), typed, typed, prompt()])
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([])
  expect(log).toEqual([])
})

test('an Enter that does not take is pressed twice at most, then the message is called unsent and never typed again', async () => {
  const { box, result, log } = await run([prompt(), typed])
  expect(result).toMatchObject({ ok: false, unsent: true, deliveryUnknown: true })
  expect(result.error).toContain('Enter did not send it')
  expect(prompts(box.calls())).toHaveLength(1)
  expect(keys(box.calls())).toHaveLength(2)
  expect(log.at(-1)).toBe('message Test: typed but not sent, the input box still holds all of it after 2 Enter again')
})

test('no Enter in the last read: it would go unchecked', async () => {
  const { box, result, log } = await run([prompt(), ...Array(6).fill(prompt('my own thought')), typed, typed])
  expect(result).toMatchObject({ ok: false, unsent: true })
  expect(keys(box.calls())).toEqual([])
  expect(log).toEqual(['message Test: typed but not sent, the input box still holds all of it after 0 Enter again'])
})

test('an Enter again that cannot be pressed leaves the message unsent, not sent', async () => {
  const { result, log } = await run([prompt(), typed], { keys: { error: 'pane is busy' } })
  expect(result).toMatchObject({ ok: false, unsent: true, deliveryUnknown: true })
  expect(log).toHaveLength(1)
  expect(log[0]).toContain('typed but not sent, Enter again failed')
})

test('only a part of it in the box: waited for, never completed by the board, and called unsent at the end', async () => {
  const { box, result, log } = await run([prompt(), prompt('[Image #5]')])
  expect(result).toMatchObject({ ok: false, unsent: true })
  expect(keys(box.calls())).toEqual([])
  expect(log).toEqual(['message Test: typed but not sent, the input box still holds part of it after 0 Enter again'])
})

test("the user's own text in the box, with or without the message in it, is left alone", async () => {
  const mine = await run([prompt('half a thought of my own'), prompt('half a thought of my own')])
  expect(mine.result).toEqual({ ok: true })
  expect(keys(mine.box.calls())).toEqual([])
  const both = await run([prompt(), prompt('my note [Image #5]look at this\n\n  File:')])
  expect(both.result).toEqual({ ok: true })
  expect(keys(both.box.calls())).toEqual([])
})

test('other paths in the message do not hide it from the board', async () => {
  const words = `fix src/app.ts and/or lib/x.ts now\n\nFile:\n${PNG}`
  const shown = prompt('[Image #5]fix src/app.ts and/or lib/x.ts now\n\n  File:')
  const { box, result } = await run([prompt(), shown, shown, shown, prompt()], { text: words })
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toHaveLength(1)
})

test('a dialog over the box is waited out, nothing is pressed into it', async () => {
  const dialog = 'Teach auto mode?\n   ❯ Continue\n   Esc to cancel'
  const { box, result } = await run([prompt(), dialog])
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([])
})

test('a screen that cannot be read after typing: as before, sent', async () => {
  const box = await sandbox()
  box.state({
    'agent get': agent(),
    'agent read': { seq: [{ text: prompt() }, { error: 'capture unavailable' }] },
    'agent prompt': { result: {} },
    'agent send-keys': { result: {} },
  })
  const out = await box.run('send', { item, cfg: { language: 'en' }, text, opts: { look: true } }, PACE).exited
  expect(JSON.parse(out.stdout)).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([])
})

test('a message with no picture is typed as it was: one read before, none after', async () => {
  const { box, result } = await run([prompt(), typed], { text: 'only words, and a /path/to/file.txt' })
  expect(result).toEqual({ ok: true })
  expect(reads(box.calls())).toBe(1)
  expect(keys(box.calls())).toEqual([])
})

test('another agent with a picture in its message: the calls it had before', async () => {
  const box = await sandbox()
  box.state({
    'agent get': agent('pi'),
    'agent read': { error: 'This agent does not use a Claude input box' },
    'agent prompt': { result: {} },
    'agent send-keys': { result: {} },
  })
  const out = await box.run(
    'send',
    { item: { ...item, agent: 'pi' }, cfg: { language: 'en' }, text, opts: { look: true } },
    PACE,
  ).exited
  expect(JSON.parse(out.stdout)).toEqual({ ok: true })
  expect(box.calls().map(a => a.slice(0, 2).join(' '))).toEqual(['agent get', 'agent prompt'])
})

test('an empty box on the first look is not the end: the picture mark may still come, and then the lost Enter is pressed', async () => {
  const { box, result, log } = await run([prompt(), prompt(), typed, typed, typed, prompt()])
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([['agent', 'send-keys', 'pane1', 'enter']])
  expect(log).toEqual([
    'message Test: its text stayed in the input box, Enter pressed again (1)',
    'message Test: sent after Enter again (1)',
  ])
})

test('text of the user was in the box before the message: nothing is looked at after it, nothing pressed', async () => {
  const mine = prompt('my own thought')
  const both = prompt('my own thought [Image #5]look at this\n\n  File:')
  const { box, result, log } = await run([mine, both, both, both, both])
  expect(result).toEqual({ ok: true })
  expect(reads(box.calls())).toBe(1)
  expect(keys(box.calls())).toEqual([])
  expect(log).toEqual([])
})

test("a screenshot of the user's own in the box with the message: more pictures than it names, left alone", async () => {
  const two = prompt('[Image #4][Image #5]look at this\n\n  File:')
  const { box, result } = await run([prompt(), two, two, two, two])
  expect(result).toEqual({ ok: true })
  expect(keys(box.calls())).toEqual([])
})

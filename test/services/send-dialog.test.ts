import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { limitScreen } from '../support/limit-screen.ts'
import { sandbox } from '../support/sandbox.ts'

const screen = (name: string): string =>
  readFileSync(new URL(`../support/screens/${name}.txt`, import.meta.url), 'utf8')
const rule = '─'.repeat(40)
const prompt = (text = ''): string => [rule, `❯ ${text}`, rule, '  ? for shortcuts'].join('\n')
const agent = (status = 'done', session = 'expected') => ({
  result: { agent: { agent: 'claude', agent_status: status, agent_session: { value: session } } },
})
const item = { pane: 'pane1', session: 'expected', agent: 'claude', name: 'Test' }

for (const status of ['done', 'idle', 'working']) {
  test(`manual send refuses Teach auto mode even when herdr says ${status}`, async () => {
    const box = await sandbox()
    box.state({
      'agent get': agent(status),
      'agent read': { text: screen('teach-auto-mode') },
      'agent prompt': { result: {} },
    })
    const out = await box.run('send', { item, cfg: { language: 'en' }, text: 'keep this message' }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
    expect(box.calls().some(args => args[1] === 'prompt' || args[0] === 'pane')).toBe(false)
  })
}

for (const [name, text] of [
  ['question form', screen('question-single')],
  ['permission', screen('permission-bash')],
  ['Switch model? with Yes selected', screen('switch-model')],
  ['unknown screen', 'Unrecognized interactive screen\nPress Enter to continue'],
  ['empty capture', ''],
  ['truncated input', `${rule}\n❯ `],
  ['unknown menu with a prompt-like cursor', `${rule}\n❯ Continue\n  Cancel`],
  ['old prompt above Teach auto mode', `${prompt()}\n${screen('teach-auto-mode')}`],
  ['old prompt above a dialog without a cursor', `${prompt()}\nDialog\nEnter to continue · Esc to cancel`],
] as const) {
  test(`manual send fails closed on ${name}`, async () => {
    const box = await sandbox()
    box.state({ 'agent get': agent(), 'agent read': { text }, 'agent prompt': { result: {} } })
    const out = await box.run('send', { item, cfg: {}, text: 'must not be typed' }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
    expect(box.calls().some(args => args[1] === 'prompt' || args[0] === 'pane')).toBe(false)
  })
}

for (const guard of [{ draft: true }, { holdAtLimit: true }]) {
  test(`what is not the user's own waits while Claude waits for its usage limit (${Object.keys(guard)})`, async () => {
    const box = await sandbox()
    box.state({ 'agent get': agent(), 'agent read': { text: limitScreen() }, 'agent prompt': { result: {} } })
    const out = await box.run('send', { item, cfg: {}, text: 'a reminder', opts: guard }).exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, limit: true })
    expect(box.calls().some(args => args[1] === 'prompt')).toBe(false)
  })
}

test("the user's own message goes in over the wait for a usage limit", async () => {
  const box = await sandbox()
  box.state({ 'agent get': agent(), 'agent read': { text: limitScreen() }, 'agent prompt': { result: {} } })
  const out = await box.run('send', { item, cfg: {}, text: 'go on' }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: true })
  expect(box.calls().filter(args => args[1] === 'prompt')).toHaveLength(1)
})

test('a failed screen read refuses without typing', async () => {
  const box = await sandbox()
  box.state({ 'agent get': agent(), 'agent read': { error: 'capture unavailable' }, 'agent prompt': { result: {} } })
  const out = await box.run('send', { item, cfg: { language: 'en' }, text: 'keep me' }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false })
  expect(JSON.parse(out.stdout).error).toContain('capture unavailable')
  expect(box.calls().some(args => args[1] === 'prompt')).toBe(false)
})

test('missing agent kind cannot bypass the screen guard for a known Claude card', async () => {
  const box = await sandbox()
  box.state({
    'agent get': { result: { agent: { agent_status: 'done', agent_session: { value: 'expected' } } } },
    'agent read': { text: screen('teach-auto-mode') },
    'agent prompt': { result: {} },
  })
  const out = await box.run('send', { item, cfg: {}, text: 'keep me' }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
  expect(box.calls().some(args => args[1] === 'prompt')).toBe(false)
})

for (const text of ['', '\x1b[2mTry running the tests\x1b[0m', 'already typed']) {
  test(`an ordinary prompt accepts one manual send (input=${JSON.stringify(text)})`, async () => {
    const box = await sandbox()
    box.state({
      'agent get': agent('working'),
      'agent read': { text: prompt(text) },
      'agent prompt': { result: {} },
    })
    const out = await box.run('send', { item, cfg: {}, text: '-hello' }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual({ ok: true })
    expect(box.calls().filter(args => args[1] === 'read')).toEqual([
      ['agent', 'read', 'pane1', '--source', 'visible', '--ansi'],
    ])
    expect(box.calls().filter(args => args[1] === 'prompt')).toEqual([['agent', 'prompt', 'pane1', ' -hello']])
  })
}

for (const next of [
  agent('idle', 'replacement'),
  agent('blocked'),
  { result: { agent: { agent: 'pi', agent_status: 'idle', agent_session: { value: 'expected' } } } },
]) {
  test(`a change while reading the screen refuses before typing (${JSON.stringify(next)})`, async () => {
    const box = await sandbox()
    box.state({
      'agent get': { seq: [agent(), next] },
      'agent read': { text: prompt() },
      'agent prompt': { result: {} },
    })
    const out = await box.run('send', { item, cfg: {}, text: 'must stay here' }).exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false })
    expect(box.calls().some(args => args[1] === 'prompt')).toBe(false)
  })
}

for (const [kind, session] of [
  ['pi', 'C:\\Team Work\\сессия 100%.jsonl'],
  ['custom', 'session-2'],
] as const) {
  test(`a ${kind} session keeps the original send calls without a Claude screen check`, async () => {
    const box = await sandbox()
    box.state({
      'agent get': { result: { agent: { agent: kind, agent_status: 'idle', agent_session: { value: session } } } },
      'agent read': { error: 'This agent does not use a Claude input box' },
      'agent prompt': { result: {} },
    })
    const out = await box.run('send', { item: { ...item, agent: kind, session }, cfg: {}, text: '-hello' }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual({ ok: true })
    expect(box.calls()).toEqual([
      ['agent', 'get', 'pane1'],
      ['agent', 'prompt', 'pane1', ' -hello'],
    ])
  })
}

// #164: herdr says blocked, the screen shows no dialog. Only the page's messages look (look, anyway).
const piItem = { pane: 'pane1', session: 'C:\\Team Work\\сессия 100%.jsonl', agent: 'pi', name: 'Test' }
const piAgent = (status = 'blocked') => ({
  result: { agent: { agent: 'pi', agent_status: status, agent_session: { value: piItem.session } } },
})
/** pi's input box holding `text`, no dialog in its place. */
const piTyped = (text: string): string => screen('pi-idle').replace(/(─+\n)\n(─+\nclaude)/, `$1 ${text}\n$2`)
const typing = (calls: string[][]) =>
  calls.filter(args => args[1] === 'prompt' || args[0] === 'pane' || args[1] === 'send-keys')

for (const [name, it, agentReply, text] of [
  ['pi', piItem, piAgent(), screen('pi-idle')],
  ['Claude', item, agent('blocked'), prompt()],
] as const) {
  test(`a page message to a ${name} session herdr calls blocked, with no dialog on screen, says so (#164)`, async () => {
    const box = await sandbox()
    box.state({ 'agent get': agentReply, 'agent read': { text }, 'agent prompt': { result: {} } })
    const out = await box.run('send', { item: it, cfg: { language: 'en' }, text: 'hello', opts: { look: true } }).exited
    expect(JSON.parse(out.stdout)).toEqual({
      ok: false,
      busy: true,
      dialog: true,
      code: 'stale',
      error: 'herdr says Test waits for a decision, but its screen shows no dialog',
    })
    expect(typing(box.calls())).toEqual([])
  })
}

for (const [name, it, agentReply, text] of [
  ['pi menu', piItem, piAgent(), screen('pi-select')],
  ['pi screen half drawn', piItem, piAgent(), screen('pi-select').split('\n').slice(0, 60).join('\n')],
  ['Claude permission', item, agent('blocked'), screen('permission-bash')],
  ['Claude Switch model?', item, agent('blocked'), screen('switch-model')],
  ['Claude unknown screen', item, agent('blocked'), 'Unrecognized interactive screen\nPress Enter to continue'],
  [
    'custom agent',
    { ...item, agent: 'custom' },
    { result: { agent: { agent: 'custom', agent_status: 'blocked', agent_session: { value: 'expected' } } } },
    prompt(),
  ],
] as const) {
  for (const anyway of [false, true]) {
    test(`a dialog the board sees or cannot read stays one, ${anyway ? 'sent anyway' : 'looked at'} (${name}, #164)`, async () => {
      const box = await sandbox()
      box.state({ 'agent get': agentReply, 'agent read': { text }, 'agent prompt': { result: {} } })
      const opts = { look: true, anyway }
      const out = await box.run('send', { item: it, cfg: { language: 'en' }, text: 'hello', opts }).exited
      expect(JSON.parse(out.stdout)).toEqual({
        ok: false,
        busy: true,
        dialog: true,
        error: 'Test waits for a decision in the terminal',
      })
      expect(typing(box.calls())).toEqual([])
    })
  }
}

test('the scheduler and every other caller keep the plain refusal, with no screen read (#164)', async () => {
  for (const [it, agentReply] of [
    [piItem, piAgent()],
    [item, agent('blocked')],
  ] as const) {
    const box = await sandbox()
    box.state({ 'agent get': agentReply, 'agent read': { text: screen('pi-idle') }, 'agent prompt': { result: {} } })
    const out = await box.run('send', { item: it, cfg: { language: 'en' }, text: 'hello' }).exited
    expect(JSON.parse(out.stdout)).toEqual({
      ok: false,
      busy: true,
      dialog: true,
      error: 'Test waits for a decision in the terminal',
    })
    expect(box.calls()).toEqual([['agent', 'get', 'pane1']])
  }
}, 30_000)

test('send anyway types into the input box and presses Enter once the box shows the text (#164)', async () => {
  const box = await sandbox()
  box.state({
    'agent get': piAgent(),
    'agent read': {
      seq: [{ text: screen('pi-idle') }, { text: screen('pi-idle') }, { text: piTyped('-hello  there') }],
    },
    'pane send-text': { result: {} },
    'agent send-keys': { result: {} },
    'agent prompt': { error: 'agent_blocked' },
  })
  const opts = { look: true, anyway: true }
  const out = await box.run('send', { item: piItem, cfg: { language: 'en' }, text: '-hello  there', opts }).exited
  expect(JSON.parse(out.stdout)).toEqual({ ok: true })
  expect(typing(box.calls())).toEqual([
    ['pane', 'send-text', 'pane1', ' -hello  there'],
    ['agent', 'send-keys', 'pane1', 'enter'],
  ])
  // Claude's input box the same way.
  const claude = await sandbox()
  claude.state({
    'agent get': agent('blocked'),
    'agent read': { seq: [{ text: prompt() }, { text: prompt() }, { text: prompt('hello') }] },
    'pane send-text': { result: {} },
    'agent send-keys': { result: {} },
  })
  const c = await claude.run('send', { item, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(c.stdout)).toEqual({ ok: true })
  expect(typing(claude.calls())).toEqual([
    ['pane', 'send-text', 'pane1', 'hello'],
    ['agent', 'send-keys', 'pane1', 'enter'],
  ])
}, 30_000)

test('send anyway: not over text in the box, and no Enter when the box never shows the text (#164)', async () => {
  // Text in the box: the user's own, or a frame the board does not know. A dialog all the same.
  for (const anyway of [false, true]) {
    const box = await sandbox()
    box.state({ 'agent get': piAgent(), 'agent read': { text: piTyped('half a thought') } })
    const opts = { look: true, anyway }
    const out = await box.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
    expect(JSON.parse(out.stdout)).toEqual({
      ok: false,
      busy: true,
      dialog: true,
      error: 'Test waits for a decision in the terminal',
    })
    expect(typing(box.calls())).toEqual([])
  }
  // A dialog that comes up between the look and the typing gets nothing.
  const late = await sandbox()
  late.state({
    'agent get': piAgent(),
    'agent read': { seq: [{ text: screen('pi-idle') }, { text: screen('pi-select') }] },
    'pane send-text': { result: {} },
  })
  const opts = { look: true, anyway: true }
  const l1 = await late.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(l1.stdout)).toMatchObject({ ok: false, dialog: true })
  expect(typing(late.calls())).toEqual([])
  const lost = await sandbox()
  lost.state({
    'agent get': piAgent(),
    'agent read': { seq: [{ text: screen('pi-idle') }, { text: screen('pi-idle') }, { text: screen('pi-select') }] },
    'pane send-text': { result: {} },
    'agent send-keys': { result: {} },
  })
  const l = await lost.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(l.stdout)).toEqual({
    ok: false,
    error:
      'The message is typed into Test, but its screen did not show it in the input box, so it was not sent. Check it in herdr',
  })
  expect(typing(lost.calls())).toEqual([['pane', 'send-text', 'pane1', 'hello']])
}, 30_000)

test('a message of several lines (or with files) is told there is no dialog, but not offered Send anyway (#164)', async () => {
  for (const anyway of [false, true]) {
    const box = await sandbox()
    box.state({ 'agent get': piAgent(), 'agent read': { text: screen('pi-idle') }, 'pane send-text': { result: {} } })
    const opts = { look: true, anyway }
    const text = 'look at this\n\nFiles:\nC:\\Team Work\\shot 100%.png'
    const out = await box.run('send', { item: piItem, cfg: { language: 'en' }, text, opts }).exited
    expect(JSON.parse(out.stdout)).toEqual({
      ok: false,
      busy: true,
      dialog: true,
      error: 'herdr says Test waits for a decision, but its screen shows no dialog',
    })
    expect(typing(box.calls())).toEqual([])
  }
}, 30_000)

test('looking at the screen: a failed read is the plain refusal; herdr no longer blocked sends as usual (#164)', async () => {
  const failed = await sandbox()
  failed.state({ 'agent get': piAgent(), 'agent read': { error: 'capture unavailable' } })
  const f = await failed.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts: { look: true } })
    .exited
  expect(JSON.parse(f.stdout)).toEqual({
    ok: false,
    busy: true,
    dialog: true,
    error: 'Test waits for a decision in the terminal',
  })
  const freed = await sandbox()
  freed.state({
    'agent get': { seq: [piAgent(), piAgent('idle')] },
    'agent read': { text: screen('pi-idle') },
    'agent prompt': { result: {} },
    'pane send-text': { result: {} },
  })
  const opts = { look: true, anyway: true }
  const r = await freed.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(r.stdout)).toEqual({ ok: true })
  expect(typing(freed.calls())).toEqual([['agent', 'prompt', 'pane1', 'hello']])
  // Another session in the pane by then: nothing typed.
  const moved = await sandbox()
  moved.state({
    'agent get': {
      seq: [
        piAgent(),
        { result: { agent: { agent: 'pi', agent_status: 'blocked', agent_session: { value: 'other' } } } },
      ],
    },
    'agent read': { text: screen('pi-idle') },
    'pane send-text': { result: {} },
  })
  const m = await moved.run('send', { item: piItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(m.stdout)).toMatchObject({
    ok: false,
    error: 'Test: another session is in that pane now, refresh the board',
  })
  expect(typing(moved.calls())).toEqual([])
}, 30_000)

// #1367: a Codex pane resumed with `codex resume <id>` has its session from its command line, before herdr
// names it and while a startup dialog may still be up in a pane herdr calls idle.
const codexId = '01a15a8a-bd97-7701-a7f7-401e4bec3149'
const codexItem = { pane: 'pane1', session: codexId, agent: 'codex', name: 'Test' }
/** Codex's folder trust question, written by hand: there is no capture of a real one here. */
const codexTrust = [
  '> You are in /home/user/Проект 100%',
  '',
  '  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk.',
  '',
  '› 1. Yes, continue',
  '  2. No, quit',
  '',
  '  Press enter to continue',
].join('\n')
const codexModel = [
  '  Switch to GPT-6.2 Sol to continue working in Codex.',
  '',
  '  › Switch to GPT-6.2 Sol (recommended)',
  '    Keep current model for now',
  '',
  '  Enter to confirm · Esc to cancel',
].join('\n')
/** Codex's composer over its status line, which has no words of a composer's in it. */
const codexComposer = (draft = ''): string =>
  `\x1b[1m›\x1b[22m ${draft || '\x1b[2mAsk Codex to do anything\x1b[0m'}\n\n  GPT-6.1-Sol low · /work/Acme · Acme invoices · Helper\n  ← for agents`
/** What was typed: the calls that only read are left out. */
const typed = (box: { calls(): string[][] }): string[][] =>
  box.calls().filter(args => !['get', 'read', 'process-info'].includes(args[1] ?? ''))
const codexResumed = (text: string) => ({
  'agent get': { result: { agent: { agent: 'codex', agent_status: 'idle', terminal_id: 'term1' } } },
  'pane process-info --pane pane1': {
    result: {
      process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex', 'resume', codexId] }] },
    },
  },
  'agent read': { text },
  'agent prompt': { result: {} },
})

for (const [name, text] of [
  ['folder trust', codexTrust],
  ['model', codexModel],
  ['update', screen('codex-update')],
  // #1370: a short pane cuts the key hint off.
  ['clipped folder trust', codexTrust.split('\n').slice(0, -2).join('\n')],
] as const) {
  for (const [from, opts] of [
    ['the page', { look: true }],
    ['the page, sent anyway', { look: true, anyway: true }],
    ['a thread or a decision', {}],
    ['board send or a reminder', { draft: true, verifyDelivery: true }],
  ] as const) {
    test(`a resumed Codex in its ${name} question that herdr calls idle: nothing typed from ${from} (#1367)`, async () => {
      const box = await sandbox()
      box.state(codexResumed(text))
      const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
      expect(JSON.parse(out.stdout)).toMatchObject({
        ok: false,
        busy: true,
        dialog: true,
        error: 'Test waits for a decision in the terminal',
      })
      expect(typed(box)).toEqual([])
    })
  }
}

// #1622: Codex's "open in another app" screen takes single keys, f makes a fork: no message may go in there.
const codexLocked = [
  '› rename the invoices',
  '',
  '  🔒  This conversation is open in another app                                                             r to retry',
  '      Close it there and press R to continue here.',
  '',
  '   r retry   f fork   ←/esc command center   ^c/q exit   ^t transcript',
].join('\n')
const codexUp = (agent_status: string) => ({
  agent: 'codex',
  pane_id: 'pane1',
  agent_status,
  terminal_id: 'term1',
  agent_session: { value: codexId },
})

for (const status of ['idle', 'blocked'])
  for (const [from, opts] of [
    ['the page', { look: true }],
    ['a thread or a decision', {}],
    ['board send or a reminder', { draft: true }],
  ] as const) {
    test(`a Codex on its lock screen that herdr calls ${status} gets no message from ${from} while the session is held, only the key r (#1622)`, async () => {
      const box = await sandbox()
      box.state({
        ...codexResumed(codexLocked),
        'agent get': { result: { agent: codexUp(status) } },
        'pane get': { result: { pane: codexUp(status) } },
        'pane read': { text: codexLocked },
        'pane send-keys': { result: {} },
      })
      const out = await box.run(
        'send',
        { item: codexItem, cfg: { language: 'en' }, text: 'fix the parser', opts },
        { BOARD_TEST_PACE: '0.02' },
      ).exited
      expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
      expect(JSON.parse(out.stdout).error).toContain('this conversation is open in another app')
      expect(typed(box)).toEqual([['pane', 'send-keys', 'pane1', 'r']])
      // A scheduled one waits for nothing after the key: it is marked as typed until this answer.
      if ('draft' in opts) expect(box.calls().at(-1)).toEqual(['pane', 'send-keys', 'pane1', 'r'])
    }, 30_000)

    if ('draft' in opts) continue
    test(`a message from ${from} goes in once r brought that Codex back, herdr called it ${status} (#1622)`, async () => {
      const box = await sandbox()
      box.state({
        ...codexResumed(codexComposer()),
        'agent read': { seq: [{ text: codexLocked }, { text: codexComposer() }] },
        'agent get': { seq: [{ result: { agent: codexUp(status) } }, { result: { agent: codexUp('idle') } }] },
        'pane get': { result: { pane: codexUp('idle') } },
        'pane read': { seq: [{ text: codexLocked }, { text: codexComposer() }] },
        'pane send-keys': { result: {} },
      })
      const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'fix the parser', opts })
        .exited
      expect(JSON.parse(out.stdout)).toEqual({ ok: true })
      expect(typed(box)).toEqual([
        ['pane', 'send-keys', 'pane1', 'r'],
        ['agent', 'prompt', 'pane1', 'fix the parser'],
      ])
    }, 30_000)
  }

const LOCK = { text: codexLocked }
const COMPOSER = { text: codexComposer() }
const R = ['pane', 'send-keys', 'pane1', 'r']
for (const [name, agentRead, paneRead, keys] of [
  ['the reads after r fail', LOCK, { seq: [LOCK, { error: 'capture unavailable' }] }, [R]],
  ['the reads after r are empty', LOCK, { seq: [LOCK, { text: '' }] }, [R]],
  ['it is back on that screen', LOCK, { seq: [LOCK, COMPOSER] }, [R]],
  ['its screen cannot be seen at the end', { seq: [LOCK, { text: '\n' }] }, { seq: [LOCK, COMPOSER] }, [R]],
  ['the screen has no key hints', LOCK, { text: codexLocked.split('\n').slice(0, -1).join('\n') }, []],
] as const) {
  test(`no message goes into a Codex on its lock screen when ${name} (#1622)`, async () => {
    const box = await sandbox()
    box.state({
      ...codexResumed(''),
      'agent read': agentRead,
      'agent get': { result: { agent: codexUp('idle') } },
      'pane get': { result: { pane: codexUp('idle') } },
      'pane read': paneRead,
      'pane send-keys': { result: {} },
    })
    const out = await box.run(
      'send',
      { item: codexItem, cfg: { language: 'en' }, text: 'fix the parser', opts: { look: true } },
      { BOARD_TEST_PACE: '0.02' },
    ).exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
    expect(typed(box)).toEqual([...keys])
  }, 30_000)
}

test('a message goes in without r when another one brought that Codex back meanwhile (#1622)', async () => {
  const box = await sandbox()
  box.state({
    ...codexResumed(''),
    'agent read': { seq: [LOCK, COMPOSER] },
    'agent get': { result: { agent: codexUp('idle') } },
    'pane read': COMPOSER,
  })
  const out = await box.run('send', {
    item: codexItem,
    cfg: { language: 'en' },
    text: 'fix the parser',
    opts: { look: true },
  }).exited
  expect(JSON.parse(out.stdout)).toEqual({ ok: true })
  expect(typed(box)).toEqual([['agent', 'prompt', 'pane1', 'fix the parser']])
})

test('a message from the page waits for that Codex 5 seconds in all, whatever a wake may take (#1622)', async () => {
  const box = await sandbox()
  box.state({
    ...codexResumed(codexLocked),
    'agent get': { result: { agent: codexUp('idle') } },
    // Off the lock screen, and never free for herdr.
    'pane get': { result: { pane: codexUp('working') } },
    'pane read': { seq: [LOCK, COMPOSER] },
    'pane send-keys': { result: {} },
  })
  const cfg = { language: 'en', wake: { wakeTimeoutSec: 60 } }
  const from = Date.now()
  const out = await box.run('send', { item: codexItem, cfg, text: 'fix the parser', opts: { look: true } }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
  expect(Date.now() - from).toBeLessThan(15_000)
  expect(typed(box)).toEqual([R])
}, 30_000)

test('a check that types nothing presses no key on that screen either (#1622)', async () => {
  const box = await sandbox()
  box.state({ ...codexResumed(codexLocked), 'pane read': { text: codexLocked } })
  const opts = { probe: true }
  const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
  expect(typed(box)).toEqual([])
})

test('a Codex message from the page goes in after one screen read, over a draft too, as before (#1367)', async () => {
  for (const draft of ['', 'half a thought', '1. fix the parser']) {
    const box = await sandbox()
    box.state(codexResumed(codexComposer(draft)))
    const opts = { look: true }
    const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: '-hello', opts }).exited
    expect(JSON.parse(out.stdout)).toEqual({ ok: true })
    expect(box.calls()).toEqual([
      ['agent', 'get', 'pane1'],
      ['pane', 'process-info', '--pane', 'pane1'],
      ['agent', 'read', 'pane1', '--source', 'visible', '--ansi'],
      ['agent', 'get', 'pane1'],
      ['agent', 'prompt', 'pane1', ' -hello'],
    ])
  }
}, 30_000)

test('a scheduled message still waits behind a Codex draft that reads like an option (#1367)', async () => {
  const box = await sandbox()
  box.state(codexResumed(codexComposer('1. fix the parser')))
  const opts = { draft: true, verifyDelivery: true }
  const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true })
  expect(typed(box)).toEqual([])
})

for (const [name, next, refusal] of [
  [
    'an approval opens',
    { agent: 'codex', agent_status: 'blocked', terminal_id: 'term1' },
    { busy: true, dialog: true, error: 'Test waits for a decision in the terminal' },
  ],
  [
    'another session takes the pane',
    { agent: 'codex', agent_status: 'idle', agent_session: { value: '01a15a8a-bd97-7701-a7f7-401e4bec3150' } },
    { error: 'Test: another session is in that pane now, refresh the board' },
  ],
  [
    'another agent takes the pane',
    { agent: 'pi', agent_status: 'idle', agent_session: { value: codexId } },
    { error: 'Test: another session is in that pane now, refresh the board' },
  ],
] as const) {
  test(`${name} while the Codex screen is read: nothing typed (#1367)`, async () => {
    const box = await sandbox()
    const up = codexResumed(codexComposer())
    box.state({ ...up, 'agent get': { seq: [up['agent get'], { result: { agent: next } }] } })
    const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'hello', opts: { look: true } })
      .exited
    expect(JSON.parse(out.stdout)).toEqual({ ok: false, ...refusal })
    expect(typed(box)).toEqual([])
  })
}

for (const command of ['ls -la', '']) {
  test(`a scheduled message waits behind Codex's shell mode, ${command ? 'a command typed' : 'nothing typed yet'} (#1769)`, async () => {
    const box = await sandbox()
    box.state(codexResumed(`• Done.\n\n\x1b[1;31m!\x1b[0m ${command}\n\n  GPT-6.1-Sol low · /work/Acme\n  Shell mode`))
    const out = await box.run('send', {
      item: codexItem,
      cfg: { language: 'en' },
      text: 'hello',
      opts: { draft: true },
    }).exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, draft: true })
    expect(typed(box)).toEqual([])
  })
}

test('a Codex screen that cannot be read refuses without typing (#1367)', async () => {
  const box = await sandbox()
  box.state({ ...codexResumed(''), 'agent read': { error: 'capture unavailable' } })
  const out = await box.run('send', { item: codexItem, cfg: { language: 'en' }, text: 'hello', opts: { look: true } })
    .exited
  expect(JSON.parse(out.stdout).error).toContain('capture unavailable')
  expect(typed(box)).toEqual([])
})

// #1342: a Codex that has had no prompt has no session id, and no rollout, until its first one.
const freshItem = { pane: 'pane1', session: null, key: 'pane-pane1', agent: 'codex', name: 'Test' }
const freshCodex = (text: string, agent_status = 'idle') => {
  const pane = { pane_id: 'pane1', agent: 'codex', agent_status, terminal_id: 'term1' }
  return {
    'agent get': { result: { agent: pane } },
    'pane get': { result: { pane } },
    'pane process-info': {
      result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex'] }] } },
    },
    'agent read': { text },
    'agent prompt': { result: {} },
  }
}
const SCHEDULED = { draft: true, verifyDelivery: true, codexRun: '11@term1' }

for (const [name, text, status, refusal] of [
  ['its update question', screen('codex-update'), 'idle', { busy: true, dialog: true }],
  ['its update question, blocked for herdr', screen('codex-update'), 'blocked', { busy: true, dialog: true }],
  ['a draft in its input box', codexComposer('half a thought'), 'idle', { busy: true, draft: true }],
  ['hooks still running', `• Running 1 SessionStart hook\n\n${codexComposer()}`, 'idle', { busy: true }],
  ['no input box yet', 'Loading', 'idle', { busy: true }],
  ['a turn under way', codexComposer(), 'working', { busy: true }],
] as const) {
  test(`a scheduled message to a Codex with no session id yet waits behind ${name} (#1342)`, async () => {
    const box = await sandbox()
    box.state(freshCodex(text, status))
    const out = await box.run('send', { item: freshItem, cfg: { language: 'en' }, text: 'hello', opts: SCHEDULED })
      .exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, ...refusal })
    expect(typed(box)).toEqual([])
  })
}

test('a permission taken back during the reads before Codex types: nothing typed (#1647)', async () => {
  const box = await sandbox()
  box.state(freshCodex(codexComposer()))
  const opts = { ...SCHEDULED, allows: 1 }
  const out = await box.run('send', { item: freshItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
  expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, closed: true })
  expect(typed(box)).toEqual([])
})

for (const [name, codexRun, refusal] of [
  ['of the same terminal, started again', '21@term1', { replaced: true }],
  ['of another terminal', '11@term0', { replaced: true }],
  ['it does not name', undefined, { error: 'Waiting for the Codex conversation journal' }],
] as const) {
  test(`a scheduled message never goes into a Codex with no session id ${name} (#1342)`, async () => {
    const box = await sandbox()
    box.state(freshCodex(codexComposer()))
    const opts = { ...SCHEDULED, codexRun }
    const out = await box.run('send', { item: freshItem, cfg: { language: 'en' }, text: 'hello', opts }).exited
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, ...refusal })
    expect(typed(box)).toEqual([])
  })
}

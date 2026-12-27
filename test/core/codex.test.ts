import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  codexInputReady,
  codexLockKeys,
  codexOpenElsewhere,
  codexRunOf,
  codexSaidBetween,
  isCodexItem,
  isCodexSession,
  parseCodexConversation,
  parseCodexTail,
  resumedCodexSession,
  sameCodexRun,
} from '../../src/core/codex.ts'

const row = (type: string, payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: '2026-10-20T08:00:00Z', type, payload })
const message = (role: string, text: string, extra = {}) =>
  row('response_item', { type: 'message', role, content: [{ type: 'input_text', text }], ...extra })
const call = (id: string, name = 'exec_command') =>
  row('response_item', { type: 'function_call', call_id: id, name, arguments: '{"cmd":"bun test"}' })
const result = (id: string) => row('response_item', { type: 'function_call_output', call_id: id, output: 'ok' })

test('only Codex panes and UUID session ids select Codex records', () => {
  expect(isCodexItem({ agent: 'codex' })).toBe(true)
  for (const agent of ['claude', 'pi', 'agy', undefined]) expect(isCodexItem({ agent })).toBe(false)
  expect(isCodexSession('01a15a8a-bd97-7701-a7f7-401e4bec3147')).toBe(true)
  for (const id of ['pane-123', '../s', '/s/rollout.jsonl', 's1', '']) expect(isCodexSession(id)).toBe(false)
})

test('card reads prompt, answer, tool completion and input usage without double counting cached input', () => {
  const lines = [
    message('user', 'fix\nthe build'),
    message('assistant', 'Looking.'),
    call('t1'),
    result('t1'),
    message('assistant', 'Fixed it. Shall I push?', { phase: 'final_answer' }),
    row('event_msg', {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 1800, output_tokens: 100 } },
    }),
  ]
  expect(parseCodexTail(lines)).toMatchObject({
    prompt: 'fix the build',
    lastText: 'Fixed it. Shall I push?',
    question: 'Fixed it. Shall I push?',
    replied: false,
    tool: { id: 't1', name: 'exec_command', detail: 'bun test', pending: false },
    context: 2000,
  })
  expect(parseCodexTail([...lines, message('user', 'yes')])).toMatchObject({ prompt: 'yes', replied: true })
  expect(parseCodexTail([...lines, call('t2')]).tool).toMatchObject({ id: 't2', pending: true })
  // Recaps are Claude Code's (#321): a Codex card has none.
  expect('recap' in parseCodexTail(lines)).toBe(false)
})

test('thread uses response items once, leaves out reasoning, system context and event copies', () => {
  const lines = [
    row('session_meta', { id: 's1', base_instructions: { text: 'private' } }),
    message('system', 'secret system prompt'),
    message('developer', 'secret developer prompt'),
    message('user', '# AGENTS.md instructions for C:\\Work\\Проект %\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>'),
    message('user', '<environment_context>cwd</environment_context>'),
    message('user', 'also injected', {
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions'] },
    }),
    message('user', 'fix it'),
    row('event_msg', { type: 'user_message', message: 'fix it' }),
    row('event_msg', {
      type: 'item_completed',
      item: { type: 'UserMessage', content: [{ type: 'text', text: 'fix it' }] },
    }),
    row('response_item', { type: 'reasoning', summary: [{ text: 'private thought' }], encrypted_content: 'secret' }),
    message('assistant', 'also private', { channel: 'analysis' }),
    message('assistant', 'Looking.', { phase: 'commentary' }),
    call('t1'),
    result('t1'),
    message('assistant', 'Done.'),
    row('event_msg', { type: 'agent_message', message: 'Done.' }),
    '{"unfinished',
  ]
  expect(
    parseCodexConversation(lines).map(t => [t.role, t.role === 'tool' ? t.detail : 'text' in t ? t.text : '']),
  ).toEqual([
    ['user', 'fix it'],
    ['assistant', 'Looking.'],
    ['tool', 'bun test'],
    ['assistant', 'Done.'],
  ])
  expect(parseCodexConversation(lines, 2).map(t => t.role)).toEqual(['tool', 'assistant'])
  expect(parseCodexConversation(lines)[2]).toMatchObject({ done: true })
})

test('custom tools and notices: output is completion, and a board reminder does not answer a question', () => {
  const lines = [
    message('user', 'fix it'),
    row('response_item', {
      type: 'custom_tool_call',
      call_id: 'c1',
      name: 'apply_patch',
      input: '*** Begin Patch\nmore',
    }),
    row('response_item', { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }),
    message('assistant', 'Shall I push?'),
    message('user', '[board reminder] check the build'),
  ]
  expect(parseCodexTail(lines)).toMatchObject({ prompt: 'fix it', replied: false, tool: { pending: false } })
  expect(parseCodexConversation(lines).at(-1)?.role).toBe('notice')
  expect(parseCodexConversation(lines)[1]).toMatchObject({ detail: '*** Begin Patch', done: true })
})

test('what Codex tells the user with a tool during a turn is a message, not a tool call (#1672)', () => {
  const tool = (id: string, name: string, input: unknown) =>
    row('response_item', { type: 'function_call', call_id: id, name, arguments: JSON.stringify(input) })
  const text = `The limit is **32**, my mistake.\n\n${'I raise it now. '.repeat(30)}\n\nShall I rebuild?`
  const lines = [
    message('user', 'why does it stop?'),
    call('t1'),
    result('t1'),
    tool('m1', 'send_message_to_user_async', { message: text }),
    result('m1'),
    tool('t2', 'send_message', { message: 'for another agent' }),
  ]
  expect(parseCodexConversation(lines).map(t => ('text' in t ? `${t.role}: ${t.text}` : t.role))).toEqual([
    'user: why does it stop?',
    'tool',
    `assistant: ${text}`,
    'tool',
  ])
  expect(parseCodexConversation(lines, 40, true).map(t => t.role)).toEqual(['user', 'assistant'])
  expect(parseCodexTail(lines)).toMatchObject({ lastText: text, question: 'Shall I rebuild?', replied: false })
  // The card's current tool stays the last real one.
  expect(parseCodexTail(lines.slice(0, 5)).tool).toMatchObject({ id: 't1', pending: false })

  const asked = tool('q1', 'request_user_input_async', {
    questions: [{ title: 'Which build?', options: ['Debug', 'Release'] }, { title: 'Any deadline?' }],
  })
  expect(parseCodexConversation([asked])).toMatchObject([
    { role: 'assistant', text: 'Which build?\n- Debug\n- Release\n\nAny deadline?' },
  ])

  // Nothing to show: the call stays a call.
  for (const [name, input] of [
    ['send_message_to_user_async', {}],
    ['send_message_to_user_async', { message: ' ' }],
    ['request_user_input_async', { questions: 'x' }],
    ['request_user_input_async', { questions: [{}, null] }],
  ] as const)
    expect(parseCodexConversation([tool('e1', name, input)]).map(t => t.role)).toEqual(['tool'])
})

test('unknown message metadata and context combined with a user prompt preserve the prompt', () => {
  const lines = [
    message('user', '<environment_context>cwd</environment_context>\nfix it', {
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['unknown'] },
    }),
  ]
  expect(parseCodexTail(lines).prompt).toBe('fix it')
})

test('recorded injected user-role envelopes do not replace the prompt or answer an open question', () => {
  // Codex 0.142.2, 0.142.5, 0.144.6 and 0.153.4 envelopes; bodies and paths shortened.
  const injected = readFileSync(new URL('../fixtures/codex-injected.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
  expect(injected).toHaveLength(5)
  for (const line of injected) {
    const lines = [message('user', 'fix the build'), message('assistant', 'Shall I push?'), line]
    expect(parseCodexTail(lines)).toMatchObject({ prompt: 'fix the build', question: 'Shall I push?', replied: false })
    expect(parseCodexConversation(lines).map(t => t.role)).toEqual(['user', 'assistant'])
  }
})

test('explicit user.text and mixed classifications preserve real prompts; empty kinds behave like absent kinds', () => {
  for (const kinds of [[], ['user.text'], ['plugins.recommendations', 'user.text'], ['unknown']]) {
    const raw = message('user', 'real request', {
      internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
    })
    expect(parseCodexTail([raw]).prompt).toBe('real request')
  }
  for (const kinds of [['user.text'], ['plugins.recommendations', 'user.text']]) {
    const raw = message('user', '<skill>user supplied content</skill> real request', {
      internal_chat_message_metadata_passthrough: { content_item_kinds: kinds },
    })
    expect(parseCodexConversation([raw])[0]).toMatchObject({
      role: 'user',
      text: '<skill>user supplied content</skill> real request',
    })
  }
})

test('the sheet has every message whole; the card keeps its short preview (#174)', () => {
  const prompt = `${'please read this '.repeat(300)}end`
  const answer = `${'here is what I found '.repeat(300)}end`
  const lines = [message('user', prompt), message('assistant', answer)]
  expect(parseCodexConversation(lines).map(t => ('text' in t ? t.text : t.role))).toEqual([prompt, answer])
  expect(parseCodexTail(lines).lastText).toBe(`${answer.slice(0, 699)}…`)
})

test('the card’s model and effort are the last turn’s, from its turn_context (#426); none before a turn', () => {
  const turn = (model: string, effort?: string, mode?: string) =>
    row('turn_context', {
      model,
      ...(effort && { effort }),
      ...(mode && { collaboration_mode: { mode: 'default', settings: { model, reasoning_effort: mode } } }),
    })
  const first = [turn('gpt-6.1-sol', 'low'), message('user', 'fix it'), message('assistant', 'Done.')]
  expect(parseCodexTail(first)).toMatchObject({ model: 'gpt-6.1-sol', effort: 'low' })
  // /model between turns: the newer turn wins.
  expect(parseCodexTail([...first, turn('gpt-6-luna', 'high'), message('user', 'again')])).toMatchObject({
    model: 'gpt-6-luna',
    effort: 'high',
  })
  // An older Codex wrote the effort only in its collaboration mode.
  expect(parseCodexTail([turn('gpt-5.6-sol', undefined, 'medium')])).toMatchObject({ effort: 'medium' })
  const none = parseCodexTail([message('user', 'fix it')])
  expect('model' in none || 'effort' in none).toBe(false)
})

test('the session a codex command line resumes: only `codex resume <id>`, nothing else', () => {
  const id = '01a1ea39-cccb-70e0-a8f8-aff0a74459c6'
  expect(resumedCodexSession(['codex', 'resume', id, '--no-daemon', '-m', 'gpt-6.1-sol'])).toBe(id)
  expect(resumedCodexSession(['/opt/bin/codex', '-c', 'x=1', 'resume', '--no-daemon', id.toUpperCase()])).toBe(id)
  expect(resumedCodexSession(['C:\\Tools\\codex.exe', 'resume', id])).toBe(id)
  expect(resumedCodexSession(['C:\\Tools\\Codex.EXE', 'resume', id])).toBe(id)
  expect(resumedCodexSession(['C:\\nvm4w\\nodejs\\codex.cmd', '--no-daemon', 'resume', id])).toBe(id)
  // Windows npm shim wrapped by cmd.exe as herdr pane process-info reports it
  expect(
    resumedCodexSession(['C:\\WINDOWS\\system32\\cmd.exe', '/c', 'codex', '--no-daemon', 'resume', id.toUpperCase()]),
  ).toBe(id)
  expect(
    resumedCodexSession(['cmd.exe', '/d', '/s', '/c', `"C:\\nvm4w\\nodejs\\codex.cmd" --no-daemon resume ${id}`]),
  ).toBe(id)
  expect(
    resumedCodexSession([
      'C:\\nvm4w\\nodejs\\node.exe',
      'C:\\nvm4w\\nodejs\\node_modules\\@openai\\codex\\bin\\codex.js',
      '--no-daemon',
      'resume',
      id,
    ]),
  ).toBe(id)
  expect(resumedCodexSession(['node', '/usr/local/bin/codex', 'resume', id])).toBe(id)
  expect(resumedCodexSession(['pwsh.exe', '-NoProfile', '-File', 'C:\\nvm4w\\nodejs\\codex.ps1', 'resume', id])).toBe(
    id,
  )
  expect(
    resumedCodexSession([
      'C:\\Users\\Kiba0\\AppData\\Local\\bun\\bun.exe',
      'C:\\Work\\Personal\\herdr\\agent-board\\src\\entrypoints\\cli.ts',
      'resume',
      '--codex',
      id,
    ]),
  ).toBe(id)
  expect(resumedCodexSession(['board.cmd', 'resume', '--codex', id])).toBe(id)
  expect(resumedCodexSession([`C:\\WINDOWS\\system32\\cmd.exe /c codex --no-daemon resume ${id}`])).toBe(id)
  for (const argv of [
    ['codex'],
    ['codex', '--no-daemon'],
    ['codex', 'resume'],
    ['codex', 'resume', '--last'],
    ['codex', 'resume', '--last', id],
    ['codex', 'resume', id, '--last'],
    ['codex', 'resume', 'my-session', id],
    ['codex', 'resume', 'не id'],
    ['codex', 'exec', 'resume', id],
    ['codex', 'fork', id],
    ['codex', id],
    ['claude', 'resume', id],
    ['claude', '--resume', id],
    ['cmd.exe', '/c', 'echo', 'codex', 'resume', id],
    ['cmd.exe', '/c', 'start', 'codex', 'resume', id],
    ['cmd.exe', '/c', 'claude', 'resume', id],
    ['cmd.exe', '/c', `echo hi && codex resume ${id}`],
    ['pwsh.exe', '-Command', `codex resume ${id}`],
    ['pwsh.exe', '-NoProfile', '-c', `codex resume ${id}`],
    ['node', '-e', `codex resume ${id}`],
    ['node', '-pe', `codex resume ${id}`],
    ['node', '-ep', `codex resume ${id}`],
    ['board', 'resume', id],
    ['board', 'resume', '--agy', id],
    [],
  ])
    expect(resumedCodexSession(argv)).toBeNull()
})

test('codexOpenElsewhere detects the Codex lock screen without false-matching Ready history', () => {
  const lockPlain = [
    '  🔒  This conversation is open in another app                                                             r to retry',
    '      Close it there and press R to continue here.',
    '',
    '   r retry   f fork   ←/esc command center   ctrl+c/q exit   ctrl+t transcript',
  ].join('\n')
  const lockAnsi = [
    '  \x1b[33m🔒\x1b[0m  \x1b[1mThis conversation is open in another app\x1b[0m   \x1b[2mr to retry\x1b[0m',
    '      Close it there and press R to continue here.',
    '   r retry   f fork   ←/esc command center   ctrl+c/q exit   ctrl+t transcript',
  ].join('\n')
  const lockWrapped = [
    '  🔒  This conversation is open',
    '      in another app',
    '      Close it there and press R to',
    '      continue here.',
  ].join('\n')
  const partialLockOnly = [
    '  🔒  This conversation is open in another app',
    '   r retry   f fork   ctrl+c/q exit',
  ].join('\n')
  const readyWithHistory = [
    '• Found: "This conversation is open in another app" / "Close it there and press R to continue here."',
    '',
    '› Ask Codex to do anything',
    '',
    '  GPT-6.3-Astra high · C:\\Work\\Personal\\MokuPilot-wt-crows · Ready · weekly 96% left',
    '  ← for agents · ? for shortcuts',
  ].join('\n')

  expect(codexOpenElsewhere(lockPlain)).toBe(true)
  expect(codexOpenElsewhere(lockAnsi)).toBe(true)
  expect(codexOpenElsewhere(lockWrapped)).toBe(true)
  expect(codexOpenElsewhere(partialLockOnly)).toBe(false)
  expect(codexOpenElsewhere(readyWithHistory)).toBe(false)
  expect(codexOpenElsewhere('› Ask Codex to do anything\n  GPT-6.3-Astra · Ready · ? for shortcuts')).toBe(false)
})

test('codexLockKeys: r may be pressed only on the lock screen with its own hints at the bottom (#1622)', () => {
  const lock = [
    '› rename the invoices',
    '',
    '  🔒  This conversation is open in another app                                      r to retry',
    '      Close it there and press R to continue here.',
    '',
  ]
  const hints = '   r retry   f fork   ←/esc command center   ^c/q exit   ^t transcript'
  expect(codexLockKeys([...lock, hints].join('\n'))).toBe(true)
  expect(
    codexLockKeys([...lock, '   \x1b[1mr\x1b[0m retry   f', '   fork   ←/esc command', '   center'].join('\n')),
  ).toBe(true)
  const narrow = [
    '  🔒  This conversation is',
    '  open in another app',
    '  r to retry',
    '      Close it there and',
    '      press R to continue',
    '      here.',
    '',
    '   r retry   f fork   ←/esc',
    '  command center   ^c/q exit',
    '  ^t transcript',
  ]
  expect(codexLockKeys(['  Worked for <1s • 23:19', '', ...narrow].join('\n'))).toBe(true)
  // The hints cut off, or a draft that quotes the screen over Codex's status line.
  expect(codexLockKeys(lock.join('\n'))).toBe(false)
  const status = ['', '  GPT-6.1-Sol low · /work/Acme · Helper']
  const quote = [
    '› The wake stops at this screen:',
    '  This conversation is open in another app',
    '  Close it there and press R to continue here.',
  ]
  const more = ['  Can you look why it stays', '  there when the session is', '  free again?']
  for (const draft of [
    [...quote, ...more, ...status],
    [...quote, `  ${hints.trim()}`, ...more, ...status],
    [quote[0] ?? '', ...more, ...quote.slice(1), `  ${hints.trim()}`, ...status],
  ])
    expect(codexLockKeys(draft.join('\n'))).toBe(false)
})

test('codexInputReady: the update question is no input box, though its hint reads like the status line (#1342)', () => {
  const asks = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
  expect(codexInputReady(asks)).toBe(false)
  expect(codexInputReady(asks.replace('› 1.', '  1.').replace('  2. Skip\n', '› 2. Skip\n'))).toBe(false)
  expect(codexInputReady('› Ask Codex to do anything\n\n  GPT-6.1-Sol low · /work/Acme · Helper')).toBe(true)
})

test('a message is in a rollout by its text and when it was written (#1151)', () => {
  const at = (s: number) => Date.parse('2026-10-20T08:00:00Z') + s * 1000
  const line = (s: number, role: string, text: string) =>
    message(role, text).replace('2026-10-20T08:00:00Z', new Date(at(s)).toISOString())
  const said = (lines: string[], from: number, until = Infinity) =>
    codexSaidBetween(lines, text => text === 'go on', at(from), until === Infinity ? until : at(until))
  const lines = [line(0, 'user', 'go on'), line(10, 'assistant', 'go on'), line(20, 'user', 'go on'), 'half a li']
  expect(said(lines, 15)).toBe(true)
  // An equal text from before, or from the time the same was sent again.
  expect(said(lines, 5, 20)).toBe(false)
  expect(said(lines, 21)).toBe(false)
  // Not back to that time yet: there may be more before these lines.
  expect(said([line(10, 'assistant', 'go on')], 5)).toBeUndefined()
  // A line without its time proves nothing.
  expect(said([line(0, 'user', 'x'), message('user', 'go on').replace(/"timestamp":"[^"]*",/, '')], 5)).toBe(false)
})

test('which Codex runs in a pane: its processes and terminal, however it was started (#1342)', () => {
  const run = (...args: string[][]) =>
    codexRunOf(
      'term_1',
      args.map((a, i) => ({ pid: 11 + i, args: a })),
    )
  expect(run(['codex', '-c', 'check_for_update_on_startup=false'])).toBe('11@term_1')
  expect(run(['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js'], ['/opt/codex/codex'])).toBe('11,12@term_1')
  expect(run(['C:\\Windows\\System32\\cmd.exe', '/d', '/c', 'codex', '--yolo'])).toBe('11@term_1')
  // A herdr that gives a command line, not its arguments.
  expect(run(['"C:\\Program Files\\Codex\\codex.exe" --yolo'])).toBe('11@term_1')
  expect(run(['bash'], ['codex'])).toBe('12@term_1')
  expect(run(['bash'])).toBeUndefined()
  expect(run()).toBeUndefined()
  expect(codexRunOf(undefined, [{ pid: 11, args: ['codex'] }])).toBeUndefined()

  expect(sameCodexRun('11,12@term_1', '12,11@term_1')).toBe(true)
  expect(sameCodexRun('11,12@term_1', '12@term_1')).toBe(true)
  // Started again in the same shell; the same number in another terminal; nothing to go by.
  expect(sameCodexRun('11,12@term_1', '21,22@term_1')).toBe(false)
  expect(sameCodexRun('11@term_1', '11@term_2')).toBe(false)
  expect(sameCodexRun('1@term_1', '11@term_1')).toBe(false)
  expect(sameCodexRun('', '')).toBe(false)
  expect(sameCodexRun('@term_1', '@term_1')).toBe(false)
})

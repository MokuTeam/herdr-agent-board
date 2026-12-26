// Claude Code's session files and the session log (#1115, core/session-log-claude.ts): the importer
// on synthetic records of every kind it meets, the renderer's file as Claude Code checks it, and a
// round trip through both, also after Claude Code went on in the rendered file and compacted it.
import { describe, expect, test } from 'bun:test'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import {
  blobName,
  ChangedWhileReadError,
  eventId,
  eventLine,
  type ImportResult,
  isSessionEvent,
  mendedBy,
  modelView,
  type Part,
  RewoundError,
  readEventLines,
  type SessionEvent,
} from '../../src/core/session-log.ts'
import { agyViewSize, renderAgy } from '../../src/core/session-log-agy.ts'
import {
  CLAUDE,
  type ClaudeLines,
  claudeToolId,
  INPUT_KEY,
  importClaude,
  LOG_KEY,
  LOG_LINE,
  renderClaude,
} from '../../src/core/session-log-claude.ts'

type Rec = Record<string, unknown>
const SID = 'sess-1'
let tick = 0
const at = () => new Date(Date.UTC(2026, 11, 4, 10, 0, tick++)).toISOString()
const base = (uuid: string, parentUuid: string | null, extra: Rec): Rec => ({
  parentUuid,
  isSidechain: false,
  userType: 'external',
  cwd: '/w',
  sessionId: SID,
  uuid,
  timestamp: at(),
  ...extra,
})
const user = (uuid: string, parent: string | null, content: unknown, extra: Rec = {}) =>
  base(uuid, parent, { type: 'user', message: { role: 'user', content }, ...extra })
const asst = (uuid: string, parent: string | null, id: string, content: unknown[], extra: Rec = {}) =>
  base(uuid, parent, {
    type: 'assistant',
    message: { id, type: 'message', role: 'assistant', model: 'claude-x', content },
    ...extra,
  })
const att = (uuid: string, parent: string | null, attachment: Rec) =>
  base(uuid, parent, { type: 'attachment', attachment })
const sys = (uuid: string, parent: string | null, subtype: string, extra: Rec = {}) =>
  base(uuid, parent, { type: 'system', subtype, ...extra })
const text = (t: string) => ({ type: 'text', text: t })
const use = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input })
const result = (id: string, content: unknown, extra: Rec = {}) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
  ...extra,
})
const PNG = new Uint8Array([137, 80, 78, 71, 9, 9])
const png = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: Buffer.from(PNG).toString('base64') },
}
const id = (ref: string, n = 0) => eventId({ provider: CLAUDE, session: SID, ref }, n)
const lines = (records: Rec[]) => records.map(r => JSON.stringify(r))
const kinds = (events: SessionEvent[]) => events.map(e => `${e.kind} ${e.id}`)

// One session with every kind of record the importer meets.
const SESSION = [
  JSON.stringify({ type: 'custom-title', title: 'x', sessionId: SID }),
  JSON.stringify({ type: 'api-request-blob', hash: 'h', message: { role: 'user', content: 'not read' } }),
  user('u1', null, 'Fix the bug, 50% of it'),
  asst('a1', 'u1', 'm1', [{ type: 'thinking', thinking: 'hmm', signature: 's' }]),
  asst('a2', 'a1', 'm1', [text('Looking.')]),
  asst('a3', 'a2', 'm1', [use('toolu_1', 'Read', { file_path: 'C:\\Work\\a b.ts' })]),
  user('r1', 'a3', [result('toolu_1', 'line one')], { toolUseResult: { big: 'copy' } }),
  // The same message goes on after a result: one assistant event with both calls.
  asst('a4', 'r1', 'm1', [use('toolu_2', 'Bash', { command: 'ls' })]),
  user('r2', 'a4', [result('toolu_2', [text('out'), png], { is_error: true })]),
  att('x1', 'r2', { type: 'hook_success', content: 'ok' }),
  att('x2', 'x1', { type: 'brand_new_kind', anything: 1 }),
  asst('v1', 'x2', 'repl-1', [use('repl_1', 'Read')], { isVirtual: true }),
  user('v2', 'v1', [result('repl_1', 'inner')], { isVirtual: true }),
  att('q1', 'v2', {
    type: 'queued_command',
    prompt: 'Also check the tests',
    commandMode: 'prompt',
    origin: { kind: 'human' },
  }),
  att('q2', 'q1', {
    type: 'queued_command',
    prompt: '<task-notification>done</task-notification>',
    commandMode: 'task-notification',
    origin: { kind: 'task-notification' },
  }),
  user('n1', 'q2', [text('Skill body')], { isMeta: true, sourceToolUseID: 'toolu_0' }),
  sys('c1', 'n1', 'local_command', { content: '<command-name>/rename</command-name>', isMeta: true }),
  asst('a5', 'c1', 'm2', [text('Running a script.'), use('toolu_3', 'REPL', { code: '1' })]),
  user('r3', 'a5', [result('toolu_3', '(dispatched #1)')]),
  att('p1', 'r3', {
    type: 'poll_events',
    envelopes: ['<event kind="repl-eval">one</event>', 'two'],
    kinds: ['repl-eval'],
  }),
  att('p2', 'p1', { type: 'poll_events', deliveredVia: 'poll_tool', pollCall: 'toolu_x', envelopes: [] }),
  asst('e1', 'p2', 'm3', [text('API Error')], { isApiErrorMessage: true }),
  asst('a6', 'e1', 'm4', [use('toolu_4', 'Poll')]),
  user('r4', 'a6', [result('toolu_4', 'events')]),
  // Delivered into the model's own Poll call: not a call of the harness.
  att('p3', 'r4', { type: 'poll_events', envelopes: ['three'], kinds: ['repl-eval'] }),
  sys('t1', 'p3', 'turn_duration', { durationMs: 5 }),
  base('w1', 't1', { type: 'mystery', payload: 1 }),
  asst('s1', 'a5', 'side', [text('a helper')], { isSidechain: true }),
  'not json {',
  user('u2', 'w1', [text('And the docs'), png]),
]

describe('import', () => {
  const r = importClaude(
    SESSION.map(l => (typeof l === 'string' ? l : JSON.stringify(l))),
    { session: SID },
  )

  test('the main chain as the model saw it', () => {
    expect(kinds(r.events)).toEqual([
      `user ${id('u1')}`,
      `assistant ${id('a1')}`,
      `tool_result ${id('r1')}`,
      `tool_result ${id('r2')}`,
      `user ${id('q1')}`,
      `note ${id('q2')}`,
      `note ${id('n1')}`,
      `note ${id('c1')}`,
      `assistant ${id('a5')}`,
      `tool_result ${id('r3')}`,
      `assistant ${id('p1')}`,
      `tool_result ${id('p1', 1)}`,
      `assistant ${id('a6')}`,
      `tool_result ${id('r4')}`,
      `user ${id('u2')}`,
    ])
    const [u1, a1, r1, r2, q1, q2, n1, c1, , , poll, pollResult] = r.events
    expect(u1).toMatchObject({
      origin: { provider: 'claude', session: SID, ref: 'u1' },
      parts: [text('Fix the bug, 50% of it')],
    })
    // Joined by message.id, thinking dropped, at the place of the first record.
    expect(a1).toMatchObject({
      model: 'claude-x',
      text: 'Looking.',
      calls: [
        { id: 'toolu_1', name: 'Read', input: { file_path: 'C:\\Work\\a b.ts' } },
        { id: 'toolu_2', name: 'Bash', input: { command: 'ls' } },
      ],
    })
    expect(r1).toMatchObject({ call: 'toolu_1', parts: [text('line one')] })
    expect(r2).toMatchObject({
      call: 'toolu_2',
      error: true,
      parts: [text('out'), { type: 'image', mime: 'image/png', blob: blobName(PNG) }],
    })
    expect(r.blobs.get(blobName(PNG))).toEqual(PNG)
    expect(q1).toMatchObject({ parts: [text('Also check the tests')] })
    expect(q2).toMatchObject({
      text: '<task-notification>done</task-notification>',
      source: 'queued:task-notification',
    })
    expect(n1).toMatchObject({ text: 'Skill body', source: 'skill' })
    expect(c1).toMatchObject({ text: '<command-name>/rename</command-name>', source: 'command' })
    // The harness' Poll: a call named after the first record of the message it follows, and its result.
    expect(poll).toMatchObject({ text: '', calls: [{ id: 'poll_a5', name: 'Poll', input: {} }] })
    expect(pollResult).toMatchObject({ call: 'poll_a5', parts: [text('<event kind="repl-eval">one</event>\ntwo')] })
    expect(r.upTo).toBe('u2')
  })

  test('what was left out is counted by kind; nothing throws', () => {
    expect(r.left).toEqual({
      thinking: 1,
      virtual: 2,
      'attachment:hook_success': 1,
      'attachment:brand_new_kind': 1,
      'attachment:poll_events:poll_tool': 1,
      'attachment:poll_events:model Poll': 1,
      'assistant:api error': 1,
      'system:turn_duration': 1,
      mystery: 1,
      sidechain: 1,
      'unreadable line': 1,
    })
  })

  test('an import after a watermark returns only what came after it', () => {
    const later = importClaude(
      SESSION.map(l => (typeof l === 'string' ? l : JSON.stringify(l))),
      { session: SID, after: 'r4' },
    )
    expect(kinds(later.events)).toEqual([`user ${id('u2')}`])
    // Counted again: what follows the watermark on the chain, and the lines after it in the file.
    expect(later.left).toEqual({
      'attachment:poll_events:model Poll': 1,
      'system:turn_duration': 1,
      mystery: 1,
      sidechain: 1,
      'unreadable line': 1,
    })
    expect(importClaude(lines([user('u1', null, 'a')]), { session: SID, after: 'u1' })).toMatchObject({
      events: [],
      upTo: 'u1',
    })
  })

  test('a PDF and a tool a search loaded leave a line in their place, and are counted (#1174)', () => {
    const pdf = (title?: string) => ({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
      ...(title && { title }),
    })
    const r = importClaude(
      lines([
        user('d0', null, [text('read it'), pdf('plan.pdf')]),
        asst('d1', 'd0', 'md', [use('toolu_d', 'Read'), use('toolu_s', 'ToolSearch')]),
        user('d2', 'd1', [
          result('toolu_d', [text('PDF file read'), pdf()]),
          result('toolu_s', [
            { type: 'tool_reference', tool_name: 'WebFetch' },
            { type: 'tool_reference', tool_name: 'mcp__x__y' },
          ]),
        ]),
        // Some versions gave the PDF in a record of its own.
        user('d3', 'd2', [pdf()], { isMeta: true }),
      ]),
      { session: SID },
    )
    const none = text('[Document not carried over: application/pdf]')
    expect(r.events.flatMap(e => ('parts' in e ? [e.parts] : []))).toEqual([
      [text('read it'), text('[Document not carried over: plan.pdf]')],
      [text('PDF file read'), none],
      [text('[Tool definition not carried over: WebFetch]'), text('[Tool definition not carried over: mcp__x__y]')],
    ] as never)
    expect(r.events.at(-1)).toMatchObject({ kind: 'note', text: none.text })
    expect(r.left).toEqual({
      'user:document': 1,
      'tool_result:document': 1,
      'tool_result:tool_reference': 2,
      'meta:document': 1,
    })
  })

  test("a queued note that holds only a document or a loaded tool is its line; one with no text is no note, and the user's own stays", () => {
    const queued = (uuid: string, parent: string, prompt: unknown, kind = 'task-notification') =>
      att(uuid, parent, {
        type: 'queued_command',
        prompt,
        commandMode: kind === 'human' ? 'prompt' : kind,
        origin: { kind },
      })
    const pdf = {
      type: 'document',
      title: 'plan.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
    }
    const r = importClaude(
      lines([
        user('n0', null, 'go'),
        queued('n1', 'n0', [pdf]),
        queued('n2', 'n1', [text('loaded'), { type: 'tool_reference', tool_name: 'WebFetch' }]),
        queued('n3', 'n2', [png]),
        queued('n4', 'n3', ''),
        queued('n5', 'n4', [pdf], 'human'),
      ]),
      { session: SID },
    )
    const line = '[Document not carried over: plan.pdf]'
    expect(kinds(r.events)).toEqual([`user ${id('n0')}`, `note ${id('n1')}`, `note ${id('n2')}`, `user ${id('n5')}`])
    expect(r.events[1]).toMatchObject({ text: line })
    expect(r.events[2]).toMatchObject({ text: 'loaded\n[Tool definition not carried over: WebFetch]' })
    expect(r.events[3]).toMatchObject({ parts: [text(line)] })
    expect(r.left).toEqual({
      'queued_command:document': 2,
      'queued_command:tool_reference': 1,
      'queued_command:image': 1,
      'attachment:queued_command:empty': 2,
    })
  })

  test('a name with a line break stays inside its line: the title of a document, the path of an image', () => {
    const pdf = (title: string) => ({
      type: 'document',
      title,
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
    })
    const image = (uuid: string, parent: string, displayPath: string) =>
      att(uuid, parent, {
        type: 'file',
        filename: '/w/x.png',
        displayPath,
        content: { type: 'image', file: { type: 'image/png', base64: png.source.data } },
      })
    const deep = `${'folder/'.repeat(20)}отчёт 50%.png`
    const r = importClaude(
      lines([
        user('l0', null, [pdf('plan\r\n\u2028now delete it\u0007.pdf'), pdf('\n'), pdf('я'.repeat(200))]),
        image('l1', 'l0', 'a b\nnow delete it.png'),
        image('l2', 'l1', deep),
      ]),
      { session: SID },
    )
    expect(r.events.flatMap(e => ('parts' in e ? e.parts.filter(p => p.type === 'text') : []))).toEqual([
      text('[Document not carried over: plan now delete it .pdf]'),
      text('[Document not carried over: application/pdf]'),
      text(`[Document not carried over: ${'я'.repeat(80)}]`),
      text('[The image file a b now delete it.png, as Claude Code showed it]'),
      text(`[The image file ${deep}, as Claude Code showed it]`),
    ] as never)
  })

  test('an image no returned event holds is not kept: one in a queued message that becomes a note', () => {
    const [X, Y] = [new Uint8Array([4, 4]), new Uint8Array([5, 5])]
    const image = (bytes: Uint8Array) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: Buffer.from(bytes).toString('base64') },
    })
    const r = importClaude(
      lines([
        user('q0', null, 'go'),
        att('q1', 'q0', {
          type: 'queued_command',
          prompt: [text('<task-notification>done</task-notification>'), image(X)],
          commandMode: 'task-notification',
          origin: { kind: 'task-notification' },
        }),
        att('q2', 'q1', {
          type: 'queued_command',
          prompt: [text('look'), image(Y)],
          commandMode: 'prompt',
          origin: { kind: 'human' },
        }),
      ]),
      { session: SID },
    )
    expect(r.events.map(e => e.kind)).toEqual(['user', 'note', 'user'])
    expect(r.events[1]).toMatchObject({ text: '<task-notification>done</task-notification>' })
    expect([...r.blobs.keys()]).toEqual([blobName(Y)])
    expect(r.left).toEqual({ 'queued_command:image': 1 })
  })

  test('after a watermark, only the blobs the returned events name; an image on both sides is among them', () => {
    const [A, B, C] = [new Uint8Array([1, 1]), new Uint8Array([2, 2]), new Uint8Array([3, 3])]
    const image = (bytes: Uint8Array) => ({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: Buffer.from(bytes).toString('base64') },
    })
    const records = lines([
      user('i1', null, [text('before'), image(A), image(B)]),
      asst('i2', 'i1', 'mi', [use('toolu_i', 'Read')]),
      user('i3', 'i2', [result('toolu_i', [text('after'), image(B), image(C)])]),
    ])
    const later = importClaude(records, { session: SID, after: 'i2' })
    expect([...later.blobs.keys()].sort()).toEqual([blobName(B), blobName(C)].sort())
    expect(later.blobs.get(blobName(B))).toEqual(B)
    expect(importClaude(records, { session: SID }).blobs.size).toBe(3)
    expect(importClaude(records, { session: SID, after: 'i3' }).blobs.size).toBe(0)
  })

  test('a tool_use without an input gives a call with an empty one, which reads back from its line', () => {
    const r = importClaude(
      lines([user('u1', null, 'go'), asst('a1', 'u1', 'm1', [{ type: 'tool_use', id: 't1', name: 'X' }])]),
      {
        session: SID,
      },
    )
    const call = r.events[1]
    expect(call).toMatchObject({ kind: 'assistant', calls: [{ id: 't1', name: 'X', input: {} }] })
    expect(isSessionEvent(call)).toBe(true)
    expect(readEventLines(eventLine(call as SessionEvent))).toEqual({ events: [call as SessionEvent], bad: 0 })
    expect(r.left).toEqual({ 'assistant:tool_use without an input': 1 })
  })

  test('a watermark no longer on the chain (the history was rewound) is refused', () => {
    const records = lines([user('u1', null, 'a'), asst('a1', 'u1', 'm1', [text('b')]), user('u2', 'u1', 'edited')])
    expect(() => importClaude(records, { session: SID, after: 'a1' })).toThrow(RewoundError)
    expect(importClaude(records, { session: SID }).events.map(e => e.origin.ref)).toEqual(['u1', 'u2'])
    expect(importClaude('', { session: SID })).toEqual({ events: [], blobs: new Map(), upTo: null, left: {} })
  })
})

describe('a compaction', () => {
  const records = [
    user('c1', null, 'first task'),
    asst('c2', 'c1', 'm10', [text('Done first.')]),
    user('c3', 'c2', 'second'),
    asst('c4', 'c3', 'm11', [text('Working on second.')]),
    sys('b1', null, 'compact_boundary', {
      logicalParentUuid: 'c4',
      compactMetadata: {
        preservedSegment: { headUuid: 'c3', anchorUuid: 's1', tailUuid: 'c4' },
        preservedMessages: { anchorUuid: 's1', uuids: ['c3', 'c4'] },
      },
    }),
    user('s1', 'b1', 'This session is being continued. Summary.', { isCompactSummary: true }),
    {
      ...att('f1', 's1', { type: 'file', filename: 'a.ts', content: {} }),
      rendered: [{ content: 'Read a.ts' }, { content: '1 const a = 1' }],
    },
    user('c5', 'f1', 'third'),
  ]

  test('the history before it stays; the summary covers up to the records kept verbatim', () => {
    const r = importClaude(lines(records), { session: SID })
    expect(kinds(r.events)).toEqual([
      `user ${id('c1')}`,
      `assistant ${id('c2')}`,
      `user ${id('c3')}`,
      `assistant ${id('c4')}`,
      `summary ${id('s1')}`,
      `note ${id('f1')}`,
      `user ${id('c5')}`,
    ])
    expect(r.events[4]).toMatchObject({ text: 'This session is being continued. Summary.', upTo: id('c2') })
    // The file Claude Code read again after it, as the model got it.
    expect(r.events[5]).toMatchObject({ text: 'Read a.ts\n1 const a = 1', source: 'file' })
    expect(modelView(r.events).map(e => e.origin.ref)).toEqual(['s1', 'c3', 'c4', 'f1', 'c5'])
    expect(r.left).toEqual({ 'system:compact_boundary': 1 })
  })

  test('an image file it read again after it is an image that says whose it is; one without its bytes is counted (#1174)', () => {
    const shown = (uuid: string, parent: string, file: Rec) =>
      att(uuid, parent, {
        type: 'file',
        filename: '/w/chart.png',
        displayPath: 'chart.png',
        content: { type: 'image', file },
      })
    const r = importClaude(
      lines([
        user('i1', null, 'go on'),
        shown('i2', 'i1', { type: 'image/png', base64: png.source.data, originalSize: 6 }),
        shown('i3', 'i2', { type: 'image/png' }),
      ]),
      { session: SID },
    )
    expect(kinds(r.events)).toEqual([`user ${id('i1')}`, `user ${id('i2')}`])
    expect(r.events[1]).toMatchObject({
      parts: [
        { type: 'text', text: '[The image file chart.png, as Claude Code showed it]' },
        { type: 'image', mime: 'image/png', blob: blobName(PNG) },
      ],
    })
    expect(r.blobs.get(blobName(PNG))).toEqual(PNG)
    expect(r.left).toEqual({ 'attachment:file:not rendered': 1 })
  })

  test('the summary never covers up to an event the import leaves out, such as a message of thinking only', () => {
    const r = importClaude(
      lines([
        user('t1', null, 'one'),
        asst('t2', 't1', 'm1', [text('answer one')]),
        user('t3', 't2', 'two'),
        asst('t4', 't3', 'm2', [{ type: 'thinking', thinking: 'x', signature: 's' }]),
        user('t5', 't4', 'kept: three'),
        asst('t6', 't5', 'm3', [text('kept: answer three')]),
        sys('tb', null, 'compact_boundary', {
          logicalParentUuid: 't6',
          compactMetadata: { preservedMessages: { uuids: ['t5', 't6'] } },
        }),
        user('ts', 'tb', 'summary', { isCompactSummary: true }),
        user('t7', 'ts', 'four'),
      ]),
      { session: SID },
    )
    expect(r.events.find(e => e.kind === 'summary')).toMatchObject({ upTo: id('t3') })
    expect(modelView(r.events).map(e => e.origin.ref)).toEqual(['ts', 't5', 't6', 't7'])
  })

  test('without records kept verbatim it covers everything before the boundary', () => {
    const plain = records.map(r => (r.uuid === 'b1' ? { ...r, compactMetadata: { trigger: 'manual' } } : r))
    const r = importClaude(lines(plain), { session: SID })
    expect(r.events.find(e => e.kind === 'summary')).toMatchObject({ upTo: id('c4') })
  })

  test('an import after a watermark before it names an upTo it did not return', () => {
    const r = importClaude(lines(records), { session: SID, after: 'c4' })
    expect(kinds(r.events)).toEqual([`summary ${id('s1')}`, `note ${id('f1')}`, `user ${id('c5')}`])
    expect(r.events[0]).toMatchObject({ upTo: id('c2') })
  })
})

describe('what a compaction kept ahead of its summary (#1502)', () => {
  const REMINDER =
    '<system-reminder>\nThis conversation was compacted. What follows is what was said before.\n</system-reminder>'
  const GAP = '<system-reminder>\nPart of the conversation is left out here.\n</system-reminder>'
  const SUMMARY = 'This session is being continued. Summary.'
  const boundary = (version: string) =>
    sys('b1', null, 'compact_boundary', {
      version,
      logicalParentUuid: 'k4',
      compactMetadata: { preservedMessages: { uuids: ['k4'] } },
    })
  const told = [
    user('k1', null, 'first task, 50%'),
    asst('k2', 'k1', 'm1', [text('A long closing reply of the first turn.')]),
    user('k3', 'k2', 'second task'),
    asst('k4', 'k3', 'm2', [text('On the second.')]),
  ]
  const since = [
    user('s1', 'b1', SUMMARY, { isCompactSummary: true }),
    asst('k5', 's1', 'm3', [text('Going on.')]),
    user('k6', 'k5', 'third task'),
  ]
  // The messages by hash, as the file records them, and the requests that name them.
  const MESSAGES: Record<string, Rec> = {
    h0: {
      role: 'user',
      content: [text('<system-reminder>\nProject rules.\n</system-reminder>'), text(REMINDER), text('first task, 50%')],
    },
    h1: { role: 'system', content: [] },
    h2: { role: 'assistant', content: [text('A long [cut] turn.')] },
    h3: { role: 'user', content: [text(GAP), text('and quickly')] },
    h4: { role: 'assistant', content: [use('toolu_9', 'REPL', { code: 'cut' })] },
    h5: { role: 'user', content: [result('toolu_9', '[Result not shown]')] },
    h6: { role: 'assistant', content: [text('Done.')] },
    h7: { role: 'user', content: [text('second task'), text(SUMMARY)] },
    h8: { role: 'assistant', content: [text('On the second.')] },
    old: { role: 'user', content: 'first task, 50%' },
    side: { role: 'user', content: [text(REMINDER), text('a helper'), text(SUMMARY)] },
  }
  const blobs = Object.entries(MESSAGES).map(([hash, message]) =>
    JSON.stringify({ type: 'api-request-blob', hash, message }),
  )
  const request = (id: string, base: string | null, keep: number, tail: string[], extra: Rec = {}) =>
    JSON.stringify({ type: 'api-request', id, base, keep, tail, querySource: 'repl_main_thread', ...extra })
  const requests = [
    request('q2', null, 0, ['side'], { agentId: 'a1' }),
    request('q3', null, 0, ['side'], { querySource: 'compact' }),
    request('q4', 'q1', 1, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8']),
    request('q5', 'q4', 9, ['old']),
  ]
  const file = (version = '2.1.354', o: { blobs?: string[]; requests?: string[] } = {}): string[] => [
    ...lines(told),
    request('q0', null, 0, ['old']),
    request('q1', null, 0, ['h0', 'old']),
    ...lines([boundary(version), since[0] as Rec]),
    ...(o.requests ?? requests),
    ...(o.blobs ?? blobs),
    ...lines(since.slice(1)),
  ]
  const read = (l: string[], after: string | null = null) => importClaude(l, { session: SID, after })

  test('the view starts with it, in its order, as the first request after the compaction holds it', () => {
    const r = read(file())
    const view = modelView(r.events)
    expect(view.map(e => [e.id, e.kind])).toEqual([
      [id('s1', 1), 'user'],
      [id('s1', 2), 'assistant'],
      [id('s1', 3), 'user'],
      [id('s1', 4), 'assistant'],
      [id('s1', 5), 'tool_result'],
      [id('s1', 6), 'assistant'],
      [id('s1', 7), 'user'],
      [id('s1'), 'summary'],
      [id('k4'), 'assistant'],
      [id('k5'), 'assistant'],
      [id('k6'), 'user'],
    ])
    // The project's rules are the target's own to give; the reminder that says what this is goes along.
    expect(view[0]).toMatchObject({ parts: [text(REMINDER), text('first task, 50%')] })
    expect(view[1]).toMatchObject({ text: 'A long [cut] turn.' })
    expect(view[2]).toMatchObject({ parts: [text(GAP), text('and quickly')] })
    expect(view[3]).toMatchObject({ calls: [{ id: 'toolu_9', name: 'REPL', input: { code: 'cut' } }] })
    expect(view[4]).toMatchObject({ call: 'toolu_9', parts: [text('[Result not shown]')] })
    expect(view[6]).toMatchObject({ parts: [text('second task')] })
    expect(r.left).toEqual({ 'system:compact_boundary': 1 })
    expect(r.events.every(isSessionEvent)).toBe(true)
    // The events of the log are the ones there were: nothing twice, nothing gone.
    expect(r.events.map(e => e.id)).toEqual(['k1', 'k2', 'k3', 'k4', 's1', 'k5', 'k6'].map(ref => id(ref)))
  })

  test('both targets get it ahead of the summary, the call with its result, and agy counts it', () => {
    const { events } = read(file())
    const agy = renderAgy(events, { ...newAgyIds(), blob: () => undefined })
    const said = agy.transcript.map(l => String(JSON.parse(l).content ?? 'a call'))
    expect(said).toHaveLength(11)
    expect(said[0]).toContain(`${REMINDER}\nfirst task, 50%`)
    expect(said[4]).toBe('[Result not shown]')
    expect(said[7]).toContain(SUMMARY)
    expect(agy.left).toEqual({})
    const plain = events.map(e => (e.kind === 'summary' ? { ...e, before: [] } : e))
    const none = () => undefined
    expect(agyViewSize(events, none).bytes).toBeGreaterThan(agyViewSize(plain, none).bytes + 7 * 90)

    const claude = renderClaude(events, OPTS)
    const written = claude.lines.slice(1).map(l => JSON.parse(l))
    expect(written.map(w => w.type)).toEqual(
      'user assistant user assistant user assistant user user assistant assistant user'.split(' '),
    )
    expect(written.findIndex(w => w.isCompactSummary)).toBe(7)
    expect(written[4].message.content).toEqual([result('toolu_9', '[Result not shown]')])
    // What it holds is in records of its own, once.
    expect(claude.lines.join('\n').split('A long [cut] turn.')).toHaveLength(2)
    expect(claude.left).toEqual({})
  })

  test('a file that does not hold that request is counted; an older version, or a request that shows nothing, is not', () => {
    const counted = { 'system:compact_boundary': 1, kept_before_summary: 1 }
    const cases: [string, string[], Record<string, number>][] = [
      ['no request since', file('2.1.354', { requests: [] }), counted],
      ['a message missing', file('2.1.354', { blobs: blobs.filter(b => !b.includes('"h2"')) }), counted],
      ['a request it is built on missing', file('2.1.354', { requests: [request('q4', 'gone', 1, ['h7'])] }), counted],
      ['no request since, an older version', file('2.1.336', { requests: [] }), { 'system:compact_boundary': 1 }],
      [
        'nothing shown',
        file('2.1.354', {
          requests: [request('q4', null, 0, ['plain'])],
          blobs: [
            JSON.stringify({
              type: 'api-request-blob',
              hash: 'plain',
              message: { role: 'user', content: [text('rules'), text(SUMMARY)] },
            }),
          ],
        }),
        { 'system:compact_boundary': 1 },
      ],
    ]
    for (const [name, l, left] of cases) {
      const r = read(l)
      expect([name, r.left]).toEqual([name, left])
      expect([name, modelView(r.events).map(e => e.origin.ref)]).toEqual([name, ['s1', 'k4', 'k5', 'k6']])
    }
    // A message missing after the summary is no matter.
    expect(read(file('2.1.354', { blobs: blobs.filter(b => !b.includes('"h8"')) })).left).toEqual({
      'system:compact_boundary': 1,
    })
  })

  test('a reminder that only quotes the words is not the start of it, in any version', () => {
    const rules = text(
      `<system-reminder>\nProject rules. Claude Code says "This conversation was compacted." then.\n</system-reminder>`,
    )
    const blob = (hash: string, content: Rec[]) =>
      JSON.stringify({ type: 'api-request-blob', hash, message: { role: 'user', content } })
    for (const version of ['2.1.300', '2.1.354']) {
      const quoted = [blob('w0', [rules, text('more rules'), text(SUMMARY)])]
      const r = read(file(version, { requests: [request('q4', null, 0, ['w0'])], blobs: quoted }))
      expect(modelView(r.events).map(e => e.origin.ref)).toEqual(['s1', 'k4', 'k5', 'k6'])
      expect(r.left).toEqual({ 'system:compact_boundary': 1 })
    }
    const both = [blob('w0', [rules, text(REMINDER), text('first task, 50%'), text(SUMMARY)])]
    const r = read(file('2.1.354', { requests: [request('q4', null, 0, ['w0'])], blobs: both }))
    expect(modelView(r.events)[0]).toMatchObject({ parts: [text(REMINDER), text('first task, 50%')] })
  })

  test('a summary an earlier import gave without it is looked at again: found, given by itself; not there, counted', () => {
    const seen = file('2.1.354', { requests: [] })
    const first = read(seen)
    const bare = id('s1')
    const again = (l: string[]) => importClaude(l, { session: SID, after: 'k6', bare })
    expect(again(seen)).toEqual({ events: [], blobs: new Map(), upTo: 'k6', left: { kept_before_summary: 1 } })
    const r = again(file())
    expect([r.events, r.left]).toEqual([[], {}])
    const whole = read(file()).events
    expect(first.events.map(e => (e.id === bare ? mendedBy(e, r.mended as SessionEvent) : e))).toEqual(whole)
    // Not asked for, or covered by a compaction since: as before.
    expect(read(file(), 'k6')).not.toHaveProperty('mended')
    const next = [
      ...file(),
      ...lines([
        { ...boundary('2.1.336'), uuid: 'b2', logicalParentUuid: 'k6', compactMetadata: {} },
        user('s2', 'b2', 'Summary two.', { isCompactSummary: true }),
      ]),
    ]
    expect(again(next)).not.toHaveProperty('mended')
  })

  test('a log written before this, moved again: nothing twice, nothing gone; a compaction since gives its own', () => {
    // The board before it left out what stood ahead of the summary; the log keeps its events as they are.
    const log = read(file().filter(l => !l.startsWith('{"type":"api-request'))).events
    const more = [...file(), ...lines([asst('k7', 'k6', 'm4', [text('Third done.')])])]
    const next = read(more, 'k6')
    expect(kinds(next.events)).toEqual([`assistant ${id('k7')}`])
    expect(next.left).toEqual({})
    expect(modelView([...log, ...next.events]).map(e => e.origin.ref)).toEqual(['s1', 'k4', 'k5', 'k6', 'k7'])

    const again = [
      ...more,
      ...lines([
        { ...boundary('2.1.354'), uuid: 'b2', logicalParentUuid: 'k7', compactMetadata: {} },
        user('s2', 'b2', 'Summary two.', { isCompactSummary: true }),
      ]),
      request('q9', null, 0, ['n0']),
      JSON.stringify({
        type: 'api-request-blob',
        hash: 'n0',
        message: { role: 'user', content: [text(REMINDER), text('third task'), text('Summary two.')] },
      }),
    ]
    const last = read(again, 'k7')
    expect(modelView([...log, ...next.events, ...last.events]).map(e => e.id)).toEqual([id('s2', 1), id('s2')])
  })
})

describe('tool ids', () => {
  test('kept when Claude accepts them, else rewritten the same way every time, never two into one', () => {
    expect(claudeToolId('toolu_01AbC-9')).toBe('toolu_01AbC-9')
    const a = claudeToolId('agy:step/12.0')
    expect(a).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(a.startsWith('agy_step_12_0_')).toBe(true)
    expect(claudeToolId('agy:step/12.0')).toBe(a)
    expect(claudeToolId('agy/step:12.0')).not.toBe(a)
    expect(claudeToolId('x'.repeat(65))).toMatch(/^x{40}_[0-9a-f]{16}$/)
    expect(claudeToolId('')).toMatch(/^_[0-9a-f]{16}$/)
  })
})

// A log as another provider left it, then this session's own events.
const AGY = 'conv-9'
const agy = (ref: string, n = 0) => eventId({ provider: 'agy', session: AGY, ref }, n)
const o = (ref: string) => ({ provider: 'agy', session: AGY, ref })
const T = '2026-12-04T09:00:00.000Z'
const LOG: SessionEvent[] = [
  { id: agy('0'), at: T, origin: o('0'), kind: 'user', parts: [text('An old question') as never] },
  { id: agy('1'), at: T, origin: o('1'), kind: 'summary', text: 'What happened so far.', upTo: agy('0') },
  {
    id: agy('2'),
    at: T,
    origin: o('2'),
    kind: 'user',
    parts: [
      { type: 'text', text: 'Look at this' },
      { type: 'image', mime: 'image/png', blob: blobName(PNG) },
    ],
  },
  {
    id: agy('3'),
    at: T,
    origin: o('3'),
    kind: 'assistant',
    model: 'gemini-x',
    text: 'Reading both.',
    calls: [
      { id: 'agy:3/0', name: 'read_file', input: { path: '/w/a.ts' } },
      { id: 'agy:3/1', name: 'run_command', input: { command: 'ls' } },
    ],
  },
  {
    id: agy('4'),
    at: T,
    origin: o('4'),
    kind: 'tool_result',
    call: 'agy:3/0',
    parts: [
      { type: 'text', text: 'file' },
      { type: 'image', mime: 'image/png', blob: blobName(PNG) },
    ],
  },
  { id: agy('5'), at: T, origin: o('5'), kind: 'tool_result', call: 'agy:3/1', parts: [], error: true },
  { id: agy('6'), at: T, origin: o('6'), kind: 'note', text: 'A hook said so.', source: 'agy:hook' },
  {
    id: agy('7'),
    at: T,
    origin: o('7'),
    kind: 'assistant',
    text: '',
    calls: [{ id: 'agy:7/0', name: 'search', input: { q: 'x' } }],
  },
]
const OPTS = {
  log: 'log-1',
  session: '11111111-2222-4333-8444-555555555555',
  cwd: '/w',
  now: '2026-12-04T11:00:00.000Z',
  blob: (sha: string) => (sha === blobName(PNG) ? PNG : null),
}

describe('render', () => {
  const out = renderClaude(LOG, OPTS)
  const records = out.lines.slice(1).map(l => JSON.parse(l) as Rec)

  test('a first line of our own names the log; records chained by parentUuid, each marked with its events', () => {
    expect(JSON.parse(out.lines[0] ?? '{}')).toMatchObject({ type: LOG_LINE, log: 'log-1', sessionId: OPTS.session })
    expect(records.map(r => r.type)).toEqual(['user', 'user', 'assistant', 'user', 'user', 'assistant', 'user'])
    records.forEach((r, i) => {
      expect(r.parentUuid).toBe(i ? (records[i - 1]?.uuid as string) : null)
      expect(r.sessionId).toBe(OPTS.session)
      expect(r.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    })
    expect(new Set(records.map(r => r.uuid)).size).toBe(records.length)
    expect(records.map(r => (r[LOG_KEY] as { events: { id: string }[] }).events.map(e => e.id))).toEqual([
      [agy('1')],
      [agy('2')],
      [agy('3')],
      [agy('4'), agy('5')],
      [agy('6')],
      [agy('7')],
      [],
    ])
    expect(out.upTo).toBe(records[records.length - 1]?.uuid as string)
    // The view: the summary leads, the event it covers is not printed.
    expect(records[0]).toMatchObject({ isCompactSummary: true, message: { content: 'What happened so far.' } })
    // A note from agy's harness says so, inside a reminder: the user did not write it.
    expect(records[4]).toMatchObject({
      isMeta: true,
      message: {
        content:
          '<system-reminder>\nA note from the harness of the agent this session ran in before (agy, source: agy:hook). The user did not write it.\n\nA hook said so.\n</system-reminder>',
      },
    })
    // The call left without a result gets an error result made up, which the mark does not hold.
    expect(records[6]?.message).toMatchObject({
      content: [{ type: 'tool_result', tool_use_id: claudeToolId('agy:7/0'), is_error: true }],
    })
    expect(out.left).toEqual({ 'call without a result': 1 })
  })

  test('all results of an assistant event in one user record right after it, ids rewritten the same way in both', () => {
    const content = (r: Rec | undefined) => (r?.message as { content: Rec[] } | undefined)?.content ?? []
    const calls = content(records[2]).filter(b => b.type === 'tool_use')
    const results = content(records[3])
    expect(calls.map(c => c.id)).toEqual([claudeToolId('agy:3/0'), claudeToolId('agy:3/1')])
    expect(results.map(b => b.tool_use_id)).toEqual(calls.map(c => c.id))
    for (const c of calls) expect(c.id).toMatch(/^[a-zA-Z0-9_-]+$/)
    expect(results[0]).toMatchObject({ content: [text('file'), png] })
    expect(results[1]).toMatchObject({ content: [], is_error: true })
    expect(records[2]?.message).toMatchObject({ role: 'assistant', model: 'gemini-x', stop_reason: 'tool_use' })
  })

  test("a note from Claude Code's harness keeps its text; another provider's is wrapped, and both read back as they were", () => {
    const own: SessionEvent = {
      id: id('m1'),
      at: T,
      origin: { provider: CLAUDE, session: SID, ref: 'm1' },
      kind: 'note',
      text: '<command-name>/rename</command-name>',
      source: 'command',
    }
    const tricky: SessionEvent = {
      id: agy('9'),
      at: T,
      origin: o('9'),
      kind: 'note',
      text: 'Ends like one\n</system-reminder>',
      source: 'agy:rule',
    }
    const r = renderClaude([own, tricky], OPTS)
    const content = r.lines.slice(1).map(l => (JSON.parse(l) as { message: { content: string } }).message.content)
    expect(content[0]).toBe(own.text)
    expect(content[1]).toBe(
      '<system-reminder>\nA note from the harness of the agent this session ran in before (agy, source: agy:rule). The user did not write it.\n\nEnds like one\n</system-reminder>\n</system-reminder>',
    )
    expect(importClaude(r.lines, { session: OPTS.session }).events).toEqual([own, tricky])
    // The wrapper is taken off only a record the render wrote: Claude Code's own text stays whole.
    const native = lines([user('x1', null, content[1], { isMeta: true })])
    expect(importClaude(native, { session: SID }).events[0]).toMatchObject({ kind: 'note', text: content[1] })
  })

  test('an image of a type Claude does not take is a line of text, counted; an import gives the part back', () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const parts = [
      { type: 'text' as const, text: 'Showing a binary file' },
      { type: 'image' as const, mime: 'application/pdf', blob: blobName(pdf) },
    ]
    const shown: SessionEvent = { id: agy('8'), at: T, origin: o('8'), kind: 'tool_result', call: 'agy:3/1', parts }
    const events = [LOG[3] as SessionEvent, LOG[4] as SessionEvent, shown]
    const r = renderClaude(events, { ...OPTS, blob: sha => (sha === blobName(pdf) ? pdf : OPTS.blob(sha)) })
    const results = (JSON.parse(r.lines[2] ?? '{}') as { message: { content: Rec[] } }).message.content
    expect(results[1]).toEqual({
      type: 'tool_result',
      tool_use_id: claudeToolId('agy:3/1'),
      content: [
        { type: 'text', text: 'Showing a binary file' },
        {
          type: 'text',
          text: `[a file of type application/pdf, ${blobName(pdf)}: Claude does not take it as an image]`,
        },
      ],
    })
    // The png of the other result is still an image.
    expect(results[0]).toMatchObject({ content: [text('file'), png] })
    expect(r.left).toEqual({ 'image of a type Claude does not take': 1 })
    expect(importClaude(r.lines, { session: OPTS.session }).events).toEqual(events)
  })

  test('a part not printed as it was keeps the parts in the mark, whatever part comes after it', () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46])
    const P = { type: 'image' as const, mime: 'application/pdf', blob: blobName(pdf) }
    const I = { type: 'image' as const, mime: 'image/png', blob: blobName(PNG) }
    const gone = { type: 'image' as const, mime: 'image/png', blob: blobName(new Uint8Array([7])) }
    const asText = (t: string) => ({ type: 'text', text: t })
    const PDF = asText(`[a file of type application/pdf, ${P.blob}: Claude does not take it as an image]`)
    const GONE = asText(`[image image/png ${gone.blob}: its bytes are missing]`)
    const cases: [Part[], Rec[], Record<string, number>][] = [
      [[P, I], [PDF, png], { 'image of a type Claude does not take': 1 }],
      [[I, P], [png, PDF], { 'image of a type Claude does not take': 1 }],
      [[gone, I], [GONE, png], { 'image without its bytes': 1 }],
    ]
    for (const [parts, written, left] of cases) {
      const shown: SessionEvent = { id: agy('8'), at: T, origin: o('8'), kind: 'tool_result', call: 'agy:3/0', parts }
      const events = [LOG[3] as SessionEvent, shown, LOG[5] as SessionEvent]
      const r = renderClaude(events, { ...OPTS, blob: sha => (sha === P.blob ? pdf : OPTS.blob(sha)) })
      const results = (JSON.parse(r.lines[2] ?? '{}') as { message: { content: Rec[] } }).message.content
      expect(results[0]).toEqual({ type: 'tool_result', tool_use_id: claudeToolId('agy:3/0'), content: written })
      expect(r.left).toEqual(left)
      expect(importClaude(r.lines, { session: OPTS.session }).events).toEqual(events)
    }
  })

  test('a call input that is not an object is written as one, counted; an import gives the original back', () => {
    const inputs: unknown[] = [null, ['a.pdf'], 'ls', 3, { path: '/w/a.ts' }]
    const call: SessionEvent = {
      id: agy('9'),
      at: T,
      origin: o('9'),
      kind: 'assistant',
      text: '',
      calls: inputs.map((input, k) => ({ id: `agy:9/${k}`, name: 'tool', input })),
    }
    const r = renderClaude([call], OPTS)
    const uses = (JSON.parse(r.lines[1] ?? '{}') as { message: { content: Rec[] } }).message.content
    expect(uses.map(b => b.input)).toEqual([
      {},
      { [INPUT_KEY]: ['a.pdf'] },
      { [INPUT_KEY]: 'ls' },
      { [INPUT_KEY]: 3 },
      { path: '/w/a.ts' },
    ])
    expect(r.left).toEqual({ 'call input not an object': 4, 'call without a result': 5 })
    expect(importClaude(r.lines, { session: OPTS.session }).events).toEqual([call])
  })

  test('the same events and options give the same lines', () => {
    expect(renderClaude(LOG, OPTS).lines).toEqual(out.lines)
    expect(renderClaude(LOG, { ...OPTS, session: 'other' }).lines).not.toEqual(out.lines)
  })

  test('a result whose call is not before it, and an image without its bytes, are printed as text and counted', () => {
    const orphan: SessionEvent = {
      id: agy('8'),
      at: T,
      origin: o('8'),
      kind: 'tool_result',
      call: 'gone',
      parts: [text('late') as never],
    }
    const r = renderClaude([LOG[2] as SessionEvent, orphan], { ...OPTS, blob: () => null })
    expect(r.left).toEqual({ 'image without its bytes': 1, 'tool_result without its call': 1 })
    const last = JSON.parse(r.lines[2] ?? '{}') as { message: { content: Rec[] } }
    expect(last.message.content.map(b => b.type)).toEqual(['text', 'text'])
    // Read back, it is the result it was.
    expect(importClaude(r.lines, { session: OPTS.session }).events[1]).toEqual(orphan)
  })
})

describe('round trip', () => {
  const out = renderClaude(LOG, OPTS)

  test('importing what the renderer wrote gives the view back: ids, kinds, text, calls, results, images', () => {
    const back = importClaude(out.lines, { session: OPTS.session })
    expect(back.events).toEqual(modelView(LOG))
    expect(back.blobs.get(blobName(PNG))).toEqual(PNG)
    expect(back.left).toEqual({})
    expect(back.upTo).toBe(out.upTo)
  })

  // Claude Code resumed the rendered file and went on; then it compacted, keeping a rendered record verbatim.
  const W = out.upTo as string
  const rendered = out.lines.slice(1).map(l => JSON.parse(l) as Rec)
  const fourth = rendered[3]?.uuid as string // the results of the parallel calls
  const resumed = lines([
    { type: 'derived-from', via: 'resume' },
    user('k1', W, 'Next question'),
    asst('k2', 'k1', 'mk', [text('Checking.'), use('toolu_9', 'Read', { file_path: '/w/b.ts' })]),
    user('k3', 'k2', [result('toolu_9', 'b')]),
  ])

  test('an import after the render returns only what Claude Code added', () => {
    const r = importClaude([...out.lines, ...resumed], { session: OPTS.session, after: W })
    const S = OPTS.session
    expect(r.events.map(e => e.id)).toEqual([`claude:${S}:k1`, `claude:${S}:k2`, `claude:${S}:k3`])
    expect(r.upTo).toBe('k3')
    expect(r.left).toEqual({})
    // A result of its own for a rendered call (it has no cause to write one) names the original call.
    const own = lines([user('k0', W, [result(claudeToolId('agy:3/0'), 'again')])])
    expect(importClaude([...out.lines, ...own], { session: OPTS.session, after: W }).events[0]).toMatchObject({
      kind: 'tool_result',
      call: 'agy:3/0',
    })
    // Without the watermark the rendered events come back under their own ids: a store adds them once.
    const all = importClaude([...out.lines, ...resumed], { session: OPTS.session })
    expect(all.events.slice(0, modelView(LOG).length)).toEqual(modelView(LOG))
  })

  test('a compaction after the render: the summary covers up to the rendered event before the records kept', () => {
    const compacted = [
      ...resumed,
      ...lines([
        sys('kb', null, 'compact_boundary', {
          logicalParentUuid: 'k3',
          compactMetadata: {
            preservedMessages: {
              anchorUuid: 'ks',
              uuids: [fourth, rendered[4]?.uuid, rendered[5]?.uuid, rendered[6]?.uuid, 'k1', 'k2', 'k3'],
            },
          },
        }),
        user('ks', 'kb', 'Summary of it all.', { isCompactSummary: true }),
        user('k4', 'ks', 'After the compaction'),
      ]),
    ]
    const r = importClaude([...out.lines, ...compacted], { session: OPTS.session, after: 'k3' })
    const S = OPTS.session
    expect(r.events.map(e => e.id)).toEqual([`claude:${S}:ks`, `claude:${S}:k4`])
    expect(r.events[0]).toMatchObject({ kind: 'summary', upTo: agy('3') })
    // The whole log, in order: the view is the summary, the kept events, and what followed.
    const log = [
      ...LOG,
      ...importClaude([...out.lines, ...resumed], { session: OPTS.session, after: W }).events,
      ...r.events,
    ]
    expect(modelView(log).map(e => e.id)).toEqual([
      `claude:${S}:ks`,
      agy('4'),
      agy('5'),
      agy('6'),
      agy('7'),
      `claude:${S}:k1`,
      `claude:${S}:k2`,
      `claude:${S}:k3`,
      `claude:${S}:k4`,
    ])
  })
})

// The source read twice (a function, a string, an array: an index first, then only the lines of
// the chain's records that give events) or once (a generator, its records held), #1120.
describe('the source', () => {
  const run = (source: ClaudeLines, after: string | null = null): ImportResult | { error: string } => {
    try {
      return importClaude(source, { session: SID, after })
    } catch (e) {
      return { error: (e as Error).name }
    }
  }
  const uuidsOf = (ls: readonly string[]): string[] =>
    ls.flatMap(l => {
      try {
        const u = (JSON.parse(l) as Rec).uuid
        return typeof u === 'string' ? [u] : []
      } catch {
        return []
      }
    })

  // The chain out of the order of the file, a branch left by a rewind, a uuid written twice.
  const TWISTED = lines([
    user('o1', null, 'one'),
    asst('o3', 'o2', 'mo2', [text('three')]),
    asst('o2', 'o1', 'mo1', [text('two')]),
    user('o4', 'o3', 'a branch left behind'),
    user('o5', 'o3', 'written first'),
    user('o5', 'o3', 'written again'),
  ])
  // A message that goes on after the watermark (b2), a harness Poll after it, a record without a
  // time of its own, helpers before and after the watermark.
  const SPLIT = lines([
    user('b1', null, 'go'),
    asst('h0', 'b1', 'side0', [text('a helper')], { isSidechain: true }),
    asst('b2', 'b1', 'mb', [text('Starting.')]),
    asst('h1', 'b2', 'side1', [text('a helper')], { isSidechain: true }),
    asst('b3', 'b2', 'mb', [use('toolu_r', 'REPL', { code: '1' })]),
    user('b4', 'b3', [result('toolu_r', '(dispatched #1)')]),
    att('b5', 'b4', { type: 'poll_events', envelopes: ['done'] }),
    { ...user('b6', 'b5', 'no time of its own'), timestamp: undefined },
    asst('h2', 'b6', 'side2', [text('a helper')], { isSidechain: true }),
  ])
  // The same, the message before the watermark having called Poll itself.
  const POLLED = SPLIT.map(l =>
    l.includes('"uuid":"b2"') ? JSON.stringify(asst('b2', 'b1', 'mb', [use('toolu_p', 'Poll')])) : l,
  )
  // A compaction whose boundary is the watermark and whose summary comes after it.
  const COMPACTED = lines([
    user('c1', null, 'first task'),
    asst('c2', 'c1', 'm10', [text('Done first.')]),
    user('c3', 'c2', 'second'),
    asst('c4', 'c3', 'm11', [text('Working on second.')]),
    sys('cb', null, 'compact_boundary', {
      logicalParentUuid: 'c4',
      compactMetadata: { preservedMessages: { uuids: ['c3', 'c4'] } },
    }),
    user('cs', 'cb', 'Summary.', { isCompactSummary: true }),
    user('c5', 'cs', 'third'),
  ])
  // A rendered file Claude Code went on in, answering a call whose id the render rewrote.
  const out = renderClaude(LOG, OPTS)
  const RESUMED = [
    ...out.lines,
    ...lines([
      user('k1', out.upTo, 'Next question'),
      user('k2', 'k1', [result(claudeToolId('agy:3/0'), 'again')]),
      user('k3', 'k2', [text('and a picture'), png]),
    ]),
  ]
  const ALL = SESSION.map(l => (typeof l === 'string' ? l : JSON.stringify(l)))

  test('a string, an array, a function (of lines or of text) and a generator of the same lines give the same, at every watermark', () => {
    for (const ls of [ALL, TWISTED, SPLIT, POLLED, COMPACTED, RESUMED]) {
      for (const after of [null, ...uuidsOf(ls), 'gone']) {
        const want = run(ls, after)
        expect(run(ls.join('\n'), after)).toEqual(want)
        expect(run(() => ls, after)).toEqual(want)
        // A function that gives the file's text: its lines, not its characters.
        expect(run(() => ls.join('\n'), after)).toEqual(want)
        expect(
          run(
            (function* () {
              yield* ls
            })(),
            after,
          ),
        ).toEqual(want)
      }
    }
  })

  test('the chain in its order whatever the order of its lines; of a uuid written twice the last', () => {
    const r = importClaude(TWISTED, { session: SID })
    expect(kinds(r.events)).toEqual([
      `user ${id('o1')}`,
      `assistant ${id('o2')}`,
      `assistant ${id('o3')}`,
      `user ${id('o5')}`,
    ])
    expect(r.events[3]).toMatchObject({ parts: [text('written again')] })
    expect(r.left).toEqual({})
  })

  test('after a watermark inside a message: the rest joins it, counted; a Poll after it is named after its first record', () => {
    const r = importClaude(SPLIT, { session: SID, after: 'b2' })
    expect(kinds(r.events)).toEqual([
      `tool_result ${id('b4')}`,
      `assistant ${id('b5')}`,
      `tool_result ${id('b5', 1)}`,
      `user ${id('b6')}`,
    ])
    expect(r.events[1]).toMatchObject({ calls: [{ id: 'poll_b2', name: 'Poll', input: {} }] })
    // A record without a time has the time of the record before it.
    const b5 = JSON.parse(SPLIT[6] ?? '{}') as Rec
    expect(r.events[3]?.at).toBe(b5.timestamp as string)
    // Only the helper's records after the watermark's line are counted.
    expect(r.left).toEqual({ 'assistant:joined to an event before the watermark': 1, sidechain: 2 })
    // The message before the watermark called Poll itself: the harness' Poll went into that call.
    const polled = importClaude(POLLED, { session: SID, after: 'b2' })
    expect(kinds(polled.events)).toEqual([`tool_result ${id('b4')}`, `user ${id('b6')}`])
    expect(polled.left).toEqual({
      'assistant:joined to an event before the watermark': 1,
      'attachment:poll_events:model Poll': 1,
      sidechain: 2,
    })
  })

  test("a compaction's boundary before the watermark, its summary after it", () => {
    const r = importClaude(COMPACTED, { session: SID, after: 'cb' })
    expect(kinds(r.events)).toEqual([`summary ${id('cs')}`, `user ${id('c5')}`])
    expect(r.events[0]).toMatchObject({ upTo: id('c2') })
    expect(r.left).toEqual({})
  })

  test('a function is read twice; lines added after the first read, or a last line finished, are not read', () => {
    const head = SPLIT.slice(0, 5)
    const half = (SPLIT[5] ?? '').slice(0, 30)
    let reads = 0
    const grown = () =>
      reads++ ? [...head, ...SPLIT.slice(5), ...lines([user('b7', 'b6', 'later')])] : [...head, half]
    const r = importClaude(grown, { session: SID, after: 'b2' })
    expect(reads).toBe(2)
    expect(r).toEqual(importClaude([...head, half], { session: SID, after: 'b2' }))
    expect(r.upTo).toBe('b3')
    expect(r.left).toMatchObject({ 'unreadable line': 1 })
  })

  test('a second read that does not give the lines of the first is refused: a file rewritten or cut, an iterator given twice', () => {
    let reads = 0
    const rewritten = () => (reads++ ? SPLIT.map(l => l.replace('"uuid":"b3"', '"uuid":"x3"')) : SPLIT)
    expect(() => importClaude(rewritten, { session: SID })).toThrow(ChangedWhileReadError)
    const lines = SPLIT[Symbol.iterator]()
    expect(() => importClaude(() => lines, { session: SID })).toThrow(
      'did not give the lines of the first (at b1): the file was rewritten or cut, or the source did not give its lines anew',
    )
    let cuts = 0
    const cut = () => (cuts++ ? SPLIT.slice(0, 4) : SPLIT)
    expect(() => importClaude(cut, { session: SID })).toThrow(ChangedWhileReadError)
    // A generator is read once: nothing to compare, nothing refused.
    expect(
      importClaude(
        (function* () {
          yield* SPLIT
        })(),
        { session: SID },
      ).upTo,
    ).toBe('b6')
  })
})

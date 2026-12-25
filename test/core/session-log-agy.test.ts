// agy's side of the session log (#1108, #1116, core/session-log-agy.ts): the importer reads steps into
// events, the renderer writes the model's view as steps and transcript.jsonl lines; what one writes
// the other reads back. Every conversation here is synthetic.
import { describe, expect, test } from 'bun:test'
import { parseAgyConversation, parseAgyTail } from '../../src/core/agy.ts'
import { unknownLeft } from '../../src/core/agy-conversation.ts'
import { type AgyStepRow, encodeStep, STEP, stepWatermark, userInputStep } from '../../src/core/agy-steps.ts'
import {
  bytesField,
  decodeFields,
  encodeFields,
  type Field,
  messageField as msg,
  varintField as num,
  stringField as str,
  textOf,
} from '../../src/core/protobuf.ts'
import {
  blobName,
  isSessionEvent,
  modelView,
  type Origin,
  RewoundError,
  type SessionEvent,
} from '../../src/core/session-log.ts'
import {
  AGY_TOOL_SHOWN,
  AGY_VIEW_LIMIT,
  agyImageCost,
  agyViewSize,
  importAgy,
  renderAgy,
  SUMMARY_PREFIX,
  utf8Bytes,
} from '../../src/core/session-log-agy.ts'
import {
  bmpHeader,
  gifHeader,
  jpegHeader,
  pngHeader,
  VP8X_ALPHA,
  VP8X_ANIMATION,
  webpExtended,
  webpLossless,
  webpLossy,
} from '../support/image-headers.ts'

const SRC = 'f7d3c2a1-0000-4000-8000-00000000000a'
const NEW = '0b1e2d3c-0000-4000-8000-00000000000b'
const ids = {
  cascade: NEW,
  trajectory: '1a2b3c4d-0000-4000-8000-00000000000c',
  execution: '9f8e7d6c-0000-4000-8000-00000000000d',
}
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7])
const PNG_BLOB = blobName(PNG)
/** The note that stands where an image was that is not carried. */
const lost = (name: string, why: string, words: string) => ({
  type: 'text' as const,
  text: `[Image not carried over: ${name}, ${words}]`,
  lost: { name, why },
})
/** Two 32x32 one-colour PNGs. */
const MAGENTA = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAMUlEQVR4nGP4z/CfpggERy0YDaLRVDSaD0aLitHSdLQ+GK0yR1sVo+2i0aYjw1DIBwBg7vhqjM6aRwAAAABJRU5ErkJggg==',
    'base64',
  ),
)
const TEAL = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAMElEQVR4nGNgaGigLRq1YDSIRlPRaD4YLSpGS9PR+mC0yhxtVYy2i0abjg1DJB8AAHfRAD0VMkv4AAAAAElFTkSuQmCC',
    'base64',
  ),
)
const blobs = new Map([[PNG_BLOB, PNG]])
const opts = { ...ids, blob: (name: string) => blobs.get(name) }

const at = (s: number) => new Date(Date.parse('2026-12-04T10:00:00.000Z') + s * 1000).toISOString()
const claude = (ref: string): Origin => ({ provider: 'claude', session: SRC, ref })
const base = (ref: string, s: number) => ({ id: `claude:${SRC}:${ref}`, at: at(s), origin: claude(ref) })

/** A Claude session's log: a summary, a user's message, a foreign call and its result, a result with an image, an answer, a note. */
const log: SessionEvent[] = [
  { ...base('u0', 0), kind: 'user', parts: [{ type: 'text', text: 'before the summary' }] },
  { ...base('s1', 1), kind: 'summary', text: 'We looked at notes.txt.', upTo: `claude:${SRC}:u0` },
  {
    ...base('u1', 2),
    kind: 'user',
    parts: [
      { type: 'text', text: 'Read notes.txt and chip.png, Привет 50%' },
      { type: 'image', mime: 'image/png', blob: PNG_BLOB },
    ],
  },
  {
    ...base('a1', 3),
    kind: 'assistant',
    model: 'claude-opus-5-5',
    text: 'Reading both.',
    calls: [{ id: 'toolu_01AbC', name: 'Bash', input: { command: 'cat "a b.txt"', timeout: 5 } }],
  },
  { ...base('r1', 4), kind: 'tool_result', call: 'toolu_01AbC', parts: [{ type: 'text', text: 'passphrase: OPAL-7' }] },
  {
    ...base('a2', 5),
    kind: 'assistant',
    model: 'claude-opus-5-5',
    text: '',
    calls: [{ id: 'toolu_02XyZ', name: 'Read', input: { file_path: 'C:\\Work\\chip.png' } }],
  },
  {
    ...base('r2', 6),
    kind: 'tool_result',
    call: 'toolu_02XyZ',
    parts: [
      { type: 'text', text: 'chip.png' },
      { type: 'image', mime: 'image/png', blob: PNG_BLOB },
    ],
  },
  { ...base('a3', 7), kind: 'assistant', model: 'claude-opus-5-5', text: 'OPAL-7, and the chip is green.', calls: [] },
  { ...base('n1', 8), kind: 'note', text: 'Skill body: always answer briefly.', source: 'skill' },
]

/** An event without what the native side does not keep: its id and origin (the record changed), the model, a summary's upTo. */
const content = (e: SessionEvent) => {
  const { id: _id, origin: _origin, ...rest } = e
  if (rest.kind === 'assistant') delete rest.model
  if (rest.kind === 'summary') delete rest.upTo
  return rest
}

/** A step as agy writes its own, after the ones the board wrote. */
function agyRow(idx: number, type: number, status: number, body: Field[], meta: Field[] = []): AgyStepRow {
  const m = encodeFields([
    msg(1, [num(1, 1796400000 + idx), num(2, 5e8)]),
    num(3, type === STEP.USER_INPUT ? 4 : 2),
    ...meta,
  ])
  return {
    idx,
    step_type: type,
    status,
    has_subtrajectory: 0,
    metadata: m,
    error_details: null,
    permissions: null,
    task_details: null,
    render_info: null,
    step_payload: encodeFields([num(1, type), num(4, status), bytesField(5, m), ...body]),
    step_format: 0,
  }
}
const agyCall = [str(1, 'call_42'), str(2, 'run_command'), str(3, '{"CommandLine":"ls"}')]

const bytesOf = (s: string): number => new TextEncoder().encode(s).length
/** A blob reader for a view with no images. */
const none = (): undefined => undefined

describe('what a move hands agy, as agy counts it', () => {
  test("the view's UTF-8 bytes, 90 for each event and its images; what the summary covers is not counted", () => {
    // The summary and the note as the renderer writes them.
    const written = (e: SessionEvent): string => JSON.parse(renderAgy([e], opts).transcript[0] ?? '{}').content
    const note = log.at(-1) as SessionEvent
    const text = [
      SUMMARY_PREFIX,
      'We looked at notes.txt.',
      'Read notes.txt and chip.png, Привет 50%',
      'Reading both.',
      'Bash',
      JSON.stringify({ command: 'cat "a b.txt"', timeout: 5 }),
      'passphrase: OPAL-7',
      'Read',
      JSON.stringify({ file_path: 'C:\\Work\\chip.png' }),
      'chip.png',
      'OPAL-7, and the chip is green.',
      written(note),
    ]
    expect(written(note)).toContain('Skill body: always answer briefly.')
    // The summary and the 7 events after it; the user's message before it is out of the view. The
    // chip is in the view twice, in the user's message and in the tool result; its 11 bytes hold no
    // header to read, so each counts as 2000 x 2000.
    expect(agyViewSize(log, opts.blob)).toEqual({ bytes: bytesOf(text.join('')) + 8 * 90 + 2 * 16_000, toolsCut: 0 })
    expect(agyViewSize(log.slice(1), opts.blob)).toEqual(agyViewSize(log, opts.blob))
    // Without the summary, every event is in the view.
    const plain = log.filter(e => e.kind !== 'summary')
    expect(agyViewSize(plain, opts.blob).bytes).toBe(
      agyViewSize(log, opts.blob).bytes -
        bytesOf(`${SUMMARY_PREFIX}We looked at notes.txt.`) +
        bytesOf('before the summary'),
    )
    expect(AGY_VIEW_LIMIT).toBe(1_400_000)
  })

  test('a note and a summary count as the renderer writes them: the note in its system wrapper, the summary after its prefix', () => {
    const shown = (e: SessionEvent): string => JSON.parse(renderAgy([e], opts).transcript[0] ?? '{}').content
    const note: SessionEvent = { ...base('n2', 9), kind: 'note', text: 'n'.repeat(100), source: 'skill' }
    expect(agyViewSize([note], none)).toEqual({ bytes: bytesOf(shown(note)) + 90, toolsCut: 0 })
    expect(bytesOf(shown(note))).toBeGreaterThan(100)
    // A summary is written as a user's message, its prefix first.
    const summary: SessionEvent = { ...base('s2', 9), kind: 'summary', text: 's'.repeat(100) }
    expect(shown(summary)).toContain(`${SUMMARY_PREFIX}${'s'.repeat(100)}`)
    expect(agyViewSize([summary], none)).toEqual({ bytes: bytesOf(SUMMARY_PREFIX) + 100 + 90, toolsCut: 0 })
  })

  test('UTF-8 bytes are counted as an encoder writes them, without its copy', () => {
    const mixed = [
      'plain ASCII',
      'Привет, мир',
      '中文字符',
      'a 🙂 b',
      'lone \ud800 high',
      'lone \udc00 low',
      'end \ud83d',
      '',
    ]
    for (const s of [...mixed, mixed.join('')]) expect(utf8Bytes(s)).toBe(new TextEncoder().encode(s).length)
    // 1, 2, 3 and 4 bytes, and 3 for a lone surrogate.
    expect(['a', 'я', '中', '🙂', '\ud800'].map(utf8Bytes)).toEqual([1, 2, 3, 4, 3])
  })

  test('Cyrillic text counts its bytes, not its characters: agy budgets bytes', () => {
    const said: SessionEvent = { ...base('u9', 9), kind: 'user', parts: [{ type: 'text', text: 'Привет, мир' }] }
    // Nine letters of two bytes each, a comma and a space.
    expect(agyViewSize([said], none)).toEqual({ bytes: 9 * 2 + 2 + 90, toolsCut: 0 })
  })

  test("a tool result counts as agy shows it, its first 48 KiB and the notice, and is counted cut; a user's or an assistant's text is not cut", () => {
    const result = (ref: string, text: string): SessionEvent => ({
      ...base(ref, 9),
      kind: 'tool_result',
      call: 'toolu_01AbC',
      parts: [{ type: 'text', text }],
    })
    // 24,576 letters of two bytes: 49,152 bytes, as much as agy shows of one result.
    const atCap = 'я'.repeat(24_576)
    expect(AGY_TOOL_SHOWN).toBe(49_152)
    expect(agyViewSize([result('r8', atCap)], none)).toEqual({ bytes: 49_152 + 90, toolsCut: 0 })
    expect(agyViewSize([result('r8', `${atCap}a`)], none)).toEqual({ bytes: 49_182 + 90, toolsCut: 1 })
    expect(agyViewSize([result('r8', 'x'.repeat(100_000)), result('r9', 'y')], none)).toEqual({
      bytes: 49_182 + 90 + 1 + 90,
      toolsCut: 1,
    })
    const long = 'x'.repeat(100_000)
    const talk: SessionEvent[] = [
      { ...base('u8', 8), kind: 'user', parts: [{ type: 'text', text: long }] },
      { ...base('a8', 9), kind: 'assistant', text: long, calls: [] },
    ]
    expect(agyViewSize(talk, none)).toEqual({ bytes: 2 * (100_000 + 90), toolsCut: 0 })
  })

  test('an image costs its pixels / 250, at least 3,400, by the size in its header', () => {
    expect(agyImageCost(pngHeader(1, 1))).toBe(3_400)
    expect(agyImageCost(pngHeader(500, 500))).toBe(3_400)
    expect(agyImageCost(pngHeader(1000, 1000))).toBe(4_000)
    expect(agyImageCost(pngHeader(2000, 1000))).toBe(8_000)
    expect(agyImageCost(jpegHeader(2000, 1000))).toBe(8_000)
    expect(agyImageCost(jpegHeader(3000, 3000, 0xc2))).toBe(36_000)
  })

  test('a GIF and a WebP cost their pixels as a PNG does, an animated one those of its canvas', () => {
    expect(agyImageCost(gifHeader(2000, 1000))).toBe(8_000)
    // An animated one's frames, the first smaller than its canvas.
    const frames: [number, number][] = [
      [100, 100],
      [3000, 2000],
    ]
    expect(agyImageCost(gifHeader(3000, 2000, frames))).toBe(24_000)
    expect(agyImageCost(gifHeader(100, 100))).toBe(3_400)
    expect(agyImageCost(webpLossy(2000, 1000))).toBe(8_000)
    expect(agyImageCost(webpLossless(1000, 1000))).toBe(4_000)
    expect(agyImageCost(webpExtended(1000, 1000, VP8X_ALPHA))).toBe(4_000)
    expect(agyImageCost(webpExtended(3000, 2000, VP8X_ALPHA | VP8X_ANIMATION, frames))).toBe(24_000)
  })

  test('an image of the view whose blob is not there is named, the first one, for the move to refuse', () => {
    const shots = new Map([['wide', pngHeader(2000, 1000)]])
    const image = (name: string) => ({ type: 'image' as const, mime: 'image/png', blob: name })
    const view: SessionEvent[] = [
      { ...base('u7', 7), kind: 'user', parts: [image('wide')] },
      { ...base('r7', 8), kind: 'tool_result', call: 'toolu_01AbC', parts: [image('gone-1'), image('gone-2')] },
    ]
    expect(agyViewSize(view, name => shots.get(name))).toMatchObject({ missing: 'gone-1' })
    expect(agyViewSize(view.slice(0, 1), name => shots.get(name))).not.toHaveProperty('missing')
  })

  test('an image whose size cannot be read counts as 2000 x 2000: another format, a cut header, no blob', () => {
    expect(agyImageCost(bmpHeader(800, 600))).toBe(16_000)
    expect(agyImageCost(webpLossy(3000, 3000).subarray(0, 29))).toBe(16_000)
    expect(agyImageCost(pngHeader(3000, 3000).subarray(0, 20))).toBe(16_000)
    // A PNG that claims a side past what any image has: not a 17-digit cost.
    expect(agyImageCost(pngHeader(2 ** 32 - 1, 2 ** 32 - 1))).toBe(16_000)
    expect(agyImageCost(undefined)).toBe(16_000)
  })

  test("a view's images count on top of its text, a user's as a tool result's, and a tool result's past its cut", () => {
    const shots = new Map([
      ['wide', pngHeader(2000, 1000)],
      ['big', jpegHeader(3000, 3000)],
      ['small', pngHeader(100, 100)],
      ['bmp', bmpHeader(800, 600)],
    ])
    const blob = (name: string) => shots.get(name)
    const image = (name: string) => ({ type: 'image' as const, mime: 'image/png', blob: name })
    const view: SessionEvent[] = [
      { ...base('u7', 7), kind: 'user', parts: [{ type: 'text', text: 'look' }, image('small')] },
      {
        ...base('r7', 8),
        kind: 'tool_result',
        call: 'toolu_01AbC',
        parts: [{ type: 'text', text: 'shot' }, image('wide')],
      },
      {
        ...base('r8', 9),
        kind: 'tool_result',
        call: 'toolu_01AbC',
        parts: [{ type: 'text', text: 'x'.repeat(60_000) }, image('big')],
      },
      { ...base('u9', 10), kind: 'user', parts: [image('bmp')] },
    ]
    expect(agyViewSize(view, blob)).toEqual({
      bytes: 4 + 90 + 3_400 + (4 + 90 + 8_000) + (49_182 + 90 + 36_000) + (90 + 16_000),
      toolsCut: 1,
    })
  })
})

describe('render, then import', () => {
  const out = renderAgy(log, opts)

  test('the model view is written, one step per event, and reads back as the same events', () => {
    expect(out.rows.map(r => r.step_type)).toEqual([14, 14, 15, 132, 15, 132, 15, 101])
    expect(out.left).toEqual({})
    const back = importAgy(NEW, out.rows, null)
    expect(back.left).toEqual({})
    expect(back.events.map(content)).toEqual(log.slice(1).map(content))
    expect(back.events.map(e => e.id)).toEqual(out.rows.map(r => `agy:${NEW}:${r.idx}`))
    expect(back.blobs).toEqual(blobs)
    expect(back.upTo).toBe(out.upTo)
    expect(out.upTo).toBe(stepWatermark(out.rows[7] as AgyStepRow))
  })

  test('the same events and options give the same bytes', () => {
    const again = renderAgy(log, opts)
    expect(again.rows).toEqual(out.rows)
    expect(again.transcript).toEqual(out.transcript)
  })

  test("a foreign tool's name, id and input are written as they are", () => {
    const back = importAgy(NEW, out.rows, null)
    const a1 = back.events[2]
    expect(a1?.kind === 'assistant' && a1.calls).toEqual([
      { id: 'toolu_01AbC', name: 'Bash', input: { command: 'cat "a b.txt"', timeout: 5 } },
    ])
  })

  test("times are the events' own, kept in order", () => {
    const late = renderAgy(
      [...log.slice(0, 3), { ...base('u9', 1), kind: 'user', parts: [{ type: 'text', text: 'late' }] } as SessionEvent],
      opts,
    )
    const back = importAgy(NEW, late.rows, null)
    expect(back.events.map(e => e.at)).toEqual([at(1), at(2), new Date(Date.parse(at(2)) + 1).toISOString()])
  })

  test('the transcript.jsonl lines read through the card parser as the conversation', () => {
    const lines = out.transcript
    expect(lines).toHaveLength(8)
    expect(JSON.parse(lines[0] as string)).toEqual({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-04T10:00:01Z',
      content: `<USER_REQUEST>\n${SUMMARY_PREFIX}We looked at notes.txt.\n</USER_REQUEST>`,
    })
    expect(JSON.parse(lines[2] as string)).toMatchObject({
      type: 'PLANNER_RESPONSE',
      model: 'claude-opus-5-5',
      content: 'Reading both.',
      tool_calls: [{ name: 'Bash', args: { command: 'cat "a b.txt"', timeout: 5 } }],
    })
    expect(JSON.parse(lines[7] as string)).toMatchObject({ source: 'SYSTEM', type: 'SYSTEM_MESSAGE' })
    const tail = parseAgyTail(lines)
    expect(tail.prompt).toBe('Read notes.txt and chip.png, Привет 50%')
    expect(tail.lastText).toBe('OPAL-7, and the chip is green.')
    expect(tail.model).toBe('claude-opus-5-5')
    expect(tail.tool?.pending).toBe(false)
    const turns = parseAgyConversation(lines)
    expect(turns.map(t => t.role)).toEqual(['user', 'user', 'assistant', 'tool', 'tool', 'assistant'])
  })

  test('an import after the watermark returns only what agy added after the steps the board wrote', () => {
    const n = out.rows.length
    const continued = [
      ...out.rows,
      agyRow(n, STEP.USER_INPUT, 3, [msg(19, [str(2, 'And now list the folder.')])]),
      agyRow(n + 1, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(3, 'thinking'), msg(7, agyCall), num(12, 2)])]),
      agyRow(n + 2, STEP.GENERIC, 3, [msg(140, [msg(2, [str(1, 'a.txt')])])], [msg(4, agyCall)]),
    ]
    const delta = importAgy(NEW, continued, out.upTo)
    expect(delta.events.map(e => [e.kind, e.origin.ref])).toEqual([
      ['user', String(n)],
      ['assistant', String(n + 1)],
      ['tool_result', String(n + 2)],
    ])
    expect(delta.left).toEqual({ thinking: 1 })
    expect(delta.upTo).toBe(stepWatermark(continued[n + 2] as AgyStepRow))
    // Nothing new: the same watermark back, no events.
    expect(importAgy(NEW, continued, delta.upTo)).toEqual({ events: [], blobs: new Map(), upTo: delta.upTo, left: {} })
  })

  test('a watermark whose step is gone or changed is a RewoundError, one that is not a watermark an error', () => {
    const mark = out.upTo as string
    expect(() => importAgy(NEW, out.rows.slice(0, 5), mark)).toThrow(RewoundError)
    const edited = [...out.rows.slice(0, 7), encodeStep(userInputStep(7, 0, ids, 'another step at the same index'))]
    expect(() => importAgy(NEW, edited, mark)).toThrow(/no longer holds/)
    const cleared = [...out.rows.slice(0, 7), { ...(out.rows[7] as AgyStepRow), status: 5 }]
    expect(() => importAgy(NEW, cleared, mark)).toThrow(RewoundError)
    expect(() => importAgy(NEW, out.rows, 'toolu_1')).toThrow(/not an agy watermark/)
  })
})

describe('import what agy wrote', () => {
  test('each step type and status as the model was given it; the rest counted', () => {
    const rows = [
      agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Fix the test.')])]),
      agyRow(1, STEP.SYSTEM_MESSAGE, 3, [msg(114, [str(1, 'hook output'), str(3, 'hook_json_SessionStart')])]),
      agyRow(2, STEP.PLANNER_RESPONSE, 7, [msg(20, [str(1, 'a failed attempt')])]),
      agyRow(3, STEP.ERROR_MESSAGE, 3, [msg(24, [msg(3, [str(2, 'discarded')])])]),
      agyRow(4, STEP.PLANNER_RESPONSE, 3, [
        msg(20, [msg(7, [...agyCall, msg(7, [str(2, 'sig')])]), num(12, 2), msg(14, [str(2, 'sig')])]),
      ]),
      agyRow(
        5,
        STEP.GENERIC,
        7,
        [msg(31, [str(2, 'exit status 1')]), msg(140, [msg(2, [str(1, '')])])],
        [msg(4, agyCall)],
      ),
      agyRow(6, STEP.SYSTEM_MESSAGE, 3, [msg(114, [str(1, 'Task t-1 finished'), str(3, 'task_notification')])]),
      agyRow(7, STEP.SYSTEM_MESSAGE, 3, [msg(114, [str(1, 'Be efficient.'), str(3, 'work_efficiently_reminder')])]),
      agyRow(8, STEP.CHECKPOINT, 3, [msg(30, [str(5, '<summary>Fixed half.</summary>'), num(12, 7)])]),
      agyRow(
        9,
        STEP.GENERIC,
        3,
        [
          msg(140, [
            msg(2, [
              str(1, 'Showing binary file of type image/png'),
              msg(4, [str(1, 'image/png'), bytesField(2, PNG)]),
            ]),
          ]),
        ],
        [msg(4, agyCall)],
      ),
      agyRow(10, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(3, 'only thinking'), num(12, 2)])]),
      agyRow(11, STEP.GENERIC, 2, [msg(140, [msg(2, [str(1, 'still running')])])], [msg(4, agyCall)]),
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events.map(e => [e.origin.ref, e.kind])).toEqual([
      ['0', 'user'],
      ['4', 'assistant'],
      ['5', 'tool_result'],
      ['6', 'note'],
      ['8', 'summary'],
      ['9', 'tool_result'],
    ])
    expect(res.events[2]).toMatchObject({
      call: 'call_42',
      parts: [{ type: 'text', text: 'exit status 1' }],
      error: true,
    })
    expect(res.events[3]).toMatchObject({ text: 'Task t-1 finished', source: 'task_notification' })
    expect(res.events[4]).toMatchObject({ text: '<summary>Fixed half.</summary>' })
    expect(res.events[4]).not.toHaveProperty('upTo')
    expect(res.events[5]).toMatchObject({
      parts: [
        { type: 'text', text: 'Showing binary file of type image/png' },
        { type: 'image', mime: 'image/png', blob: PNG_BLOB },
      ],
    })
    expect(res.events[0]?.at).toBe(new Date(1796400000 * 1000 + 500).toISOString())
    expect(res.left).toEqual({
      'system_message:hook_json_SessionStart': 1,
      'step_status:15:7': 1,
      error_message: 1,
      thought_signature: 2,
      'system_message:work_efficiently_reminder': 1,
      thinking: 1,
      empty_response: 1,
      'unsettled_step:132:2': 1,
    })
    expect(res.upTo).toBe(stepWatermark(rows[10] as AgyStepRow))
  })

  test('an error agy showed its model is a note in its words; one it told only the user is counted (#1174)', () => {
    const rows = [
      agyRow(0, STEP.PLANNER_RESPONSE, 7, [msg(20, [str(1, 'cut short')])]),
      agyRow(1, STEP.ERROR_MESSAGE, 3, [
        msg(24, [msg(3, [str(2, 'the call had no name'), str(6, 'stack')]), num(4, 1)]),
      ]),
      agyRow(2, STEP.ERROR_MESSAGE, 3, [msg(24, [msg(3, [str(2, 'quota'), num(7, 429)]), num(5, 1), num(6, 1)])]),
      agyRow(3, STEP.ERROR_MESSAGE, 3, [msg(24, [msg(3, [str(6, 'no short text')]), num(4, 1)])]),
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events.map(e => [e.origin.ref, e.kind])).toEqual([['1', 'note']])
    expect(res.events[0]).toMatchObject({ text: 'Error: the call had no name', source: 'error_message' })
    expect(res.left).toEqual({ 'step_status:15:7': 1, error_message: 2 })
    // Written to agy and read back, it is the same note.
    const again = importAgy(NEW, renderAgy(res.events, opts).rows, null)
    expect(again.events.map(content)).toEqual(res.events.map(content))
  })

  test("a call taken to the background gives the notice agy's model saw, not the output the task ended with (#1174)", () => {
    const task = (idx: number, status: number, fields: Field[], output: string, ...more: Field[]) =>
      agyRow(
        idx,
        STEP.GENERIC,
        status,
        [msg(140, [msg(2, [str(1, output)])]), msg(148, fields), ...more],
        [msg(4, agyCall)],
      )
    const [name, path] = [str(1, 'c-1/task-4'), str(2, '/a/brain/c-1/tasks/task-4.log')]
    const rows = [
      task(0, 3, [name, path, str(3, 'line 1'), str(4, 'ls')], 'line 1\nline 2\nexit 0'),
      task(1, 3, [name, path], ''),
      // Canceled later: the model still got the notice, and no error.
      task(2, 6, [name, path], '', msg(31, [str(2, 'canceled')])),
      // A shape the board has not seen: the output, as for any other call.
      task(3, 3, [str(4, 'ls')], 'exit 0'),
    ]
    const res = importAgy(SRC, rows, null)
    const notice =
      'Tool is running as a background task with task id: c-1/task-4\nTask logs are available at: /a/brain/c-1/tasks/task-4.log'
    const results = res.events.map(e => (e.kind === 'tool_result' ? [e.parts, e.error] : e.kind))
    expect(results).toEqual([
      [[{ type: 'text', text: `${notice}\nLog output:\nline 1` }], undefined],
      [[{ type: 'text', text: notice }], undefined],
      [[{ type: 'text', text: notice }], undefined],
      [[{ type: 'text', text: 'exit 0' }], undefined],
    ])
    expect(res.left).toEqual({ background_task_output: 2 })
    expect(unknownLeft(res.left)).toEqual([])
  })

  test('a step not settled is counted and not read; the steps after it are, the watermark on the last settled one', () => {
    const user = agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Run the build.')])])
    const cut = agyRow(1, STEP.PLANNER_RESPONSE, 2, [msg(20, [str(1, 'was cut off')])])
    const again = agyRow(2, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Again, after a restart.')])])
    const answer = agyRow(3, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(1, 'Built.'), num(12, 2)])])
    const res = importAgy(SRC, [user, cut, again, answer], null)
    expect(res.events.map(e => [e.kind, e.origin.ref])).toEqual([
      ['user', '0'],
      ['user', '2'],
      ['assistant', '3'],
    ])
    expect(res.left).toEqual({ 'unsettled_step:15:2': 1 })
    expect(res.upTo).toBe(stepWatermark(answer))
  })

  test('a last step still running is read once it settles, without a rewind', () => {
    const user = agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Run the build.')])])
    const call = agyRow(1, STEP.PLANNER_RESPONSE, 3, [msg(20, [msg(7, agyCall), num(12, 2)])])
    const result = (status: number, out: string) =>
      agyRow(2, STEP.GENERIC, status, [msg(140, [msg(2, [str(1, out)])])], [msg(4, agyCall)])
    const first = importAgy(SRC, [user, call, result(2, '')], null)
    expect(first.events.map(e => e.kind)).toEqual(['user', 'assistant'])
    expect(first.left).toEqual({ 'unsettled_step:132:2': 1 })
    expect(first.upTo).toBe(stepWatermark(call))
    const next = importAgy(SRC, [user, call, result(3, 'ok')], first.upTo)
    expect(next.events.map(e => [e.kind, e.origin.ref])).toEqual([['tool_result', '2']])
    expect(next.left).toEqual({})
  })

  test("a user input's items and bytes that are neither its text nor a mention of a path in it are counted", () => {
    const text = 'Look at @/w/a b.txt and this.'
    const mention = (uri: string) => msg(3, [msg(2, [msg(27, [msg(1, [str(1, uri)])])])])
    const rows = [
      agyRow(0, STEP.USER_INPUT, 3, [
        msg(19, [
          str(2, text),
          msg(3, [str(1, text)]),
          mention('file:///w/a%20b.txt'),
          mention('file:///w/other.txt'),
          msg(3, [msg(2, [str(1, 'image/png'), bytesField(2, PNG)])]),
          msg(3, [str(1, 'a text the message does not have')]),
          msg(3, [str(5, 'not a message')]),
          bytesField(4, new Uint8Array()),
          bytesField(4, PNG),
        ]),
      ]),
      agyRow(1, STEP.USER_INPUT, 3, [msg(19, [msg(3, [msg(2, [str(1, 'image/png'), bytesField(2, PNG)])])])]),
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events).toMatchObject([{ kind: 'user', parts: [{ type: 'text', text }] }])
    expect(res.left).toEqual({
      'user_item:mention': 1,
      'user_item:other': 3,
      'user_item:text': 1,
      'user_bytes:19.4': 1,
      empty_user_input: 1,
    })
  })

  test('a result without its call, a call without an id and an image without a type are counted, not given to the store', () => {
    const noId = [str(2, 'run_command'), str(3, '{}')]
    const rows = [
      agyRow(0, STEP.GENERIC, 3, [msg(140, [msg(2, [str(1, 'background output')])])]),
      agyRow(1, STEP.PLANNER_RESPONSE, 3, [msg(20, [msg(7, noId), num(12, 2)])]),
      agyRow(2, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(1, 'Two calls.'), msg(7, noId), msg(7, agyCall), num(12, 2)])]),
      agyRow(3, STEP.GENERIC, 3, [msg(140, [msg(2, [str(1, 'ls'), msg(4, [bytesField(2, PNG)])])])], [msg(4, noId)]),
      agyRow(
        4,
        STEP.GENERIC,
        3,
        [msg(140, [msg(2, [str(1, 'a.txt'), msg(4, [bytesField(2, PNG)])])])],
        [msg(4, agyCall)],
      ),
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events.every(isSessionEvent)).toBe(true)
    expect(res.events.map(e => [e.kind, e.origin.ref])).toEqual([
      ['assistant', '2'],
      ['tool_result', '4'],
    ])
    expect(res.events[0]).toMatchObject({ calls: [{ id: 'call_42' }] })
    expect(res.events[1]).toMatchObject({ parts: [{ type: 'text', text: 'a.txt' }] })
    expect(res.blobs.size).toBe(0)
    expect(res.left).toEqual({ tool_result_without_call: 2, call_without_id: 2, media_without_mime: 1 })
  })

  test("a user's own message that starts like a carried summary is the user's, past the first step", () => {
    const rows = [
      agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Task one.')])]),
      agyRow(1, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(1, 'Done one.')])]),
      agyRow(2, STEP.USER_INPUT, 3, [msg(19, [str(2, `${SUMMARY_PREFIX}pasted from an old chat`)])]),
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events.map(e => e.kind)).toEqual(['user', 'assistant', 'user'])
    expect(res.events[2]).toMatchObject({ parts: [{ type: 'text', text: `${SUMMARY_PREFIX}pasted from an old chat` }] })
    expect(modelView(res.events)).toHaveLength(3)
    // Where the renderer puts one, the first step, it is the summary.
    const first = importAgy(
      SRC,
      [agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, `${SUMMARY_PREFIX}Earlier work.`)])])],
      null,
    )
    expect(first.events).toMatchObject([{ kind: 'summary', text: 'Earlier work.' }])
  })

  test("a step's time out of the range of a date is counted and the time before it kept; before 1970 is read as it is", () => {
    const at = (idx: number, seconds: bigint) => {
      const m = encodeFields([msg(1, [num(1, seconds), num(2, 0)]), num(3, 4)])
      const step_payload = encodeFields([num(1, STEP.USER_INPUT), num(4, 3), bytesField(5, m), msg(19, [str(2, 'hi')])])
      return { ...agyRow(idx, STEP.USER_INPUT, 3, []), metadata: m, step_payload }
    }
    const res = importAgy(SRC, [at(0, -1n), at(1, 2n ** 62n), at(2, 1796400000n), at(3, -(2n ** 63n))], null)
    expect(res.events.map(e => e.at)).toEqual([
      '1969-12-31T23:59:59.000Z',
      '1969-12-31T23:59:59.000Z',
      new Date(1796400000 * 1000).toISOString(),
      new Date(1796400000 * 1000).toISOString(),
    ])
    expect(res.left).toEqual({ bad_timestamp: 2 })
  })

  test("a user input's images are image parts after its text, their bytes in the blobs", () => {
    const image = (bytes: Uint8Array, n: number) =>
      msg(9, [
        str(1, 'image/png'),
        str(5, `/r/brain/${SRC}/.user_uploaded/uploaded_media_${n}.png`),
        bytesField(2, bytes),
      ])
    const rows = [
      agyRow(0, STEP.USER_INPUT, 3, [
        msg(19, [
          str(2, 'What colour?'),
          msg(3, [str(1, 'What colour?')]),
          bytesField(4, new Uint8Array()),
          image(MAGENTA, 1),
        ]),
      ]),
      agyRow(1, STEP.PLANNER_RESPONSE, 3, [msg(20, [str(1, 'Magenta.')])]),
      agyRow(2, STEP.USER_INPUT, 3, [msg(19, [str(2, 'And these two?'), image(TEAL, 2), image(MAGENTA, 3)])]),
      agyRow(3, STEP.USER_INPUT, 3, [msg(19, [image(TEAL, 4)])]),
      agyRow(4, STEP.USER_INPUT, 3, [
        msg(19, [str(2, 'Broken.'), msg(9, [bytesField(2, TEAL)]), msg(9, [str(1, 'image/png')])]),
      ]),
    ]
    const res = importAgy(SRC, rows, null)
    const img = (bytes: Uint8Array) => ({ type: 'image' as const, mime: 'image/png', blob: blobName(bytes) })
    expect(res.events.map(e => (e.kind === 'user' ? e.parts : e.kind))).toEqual([
      [{ type: 'text', text: 'What colour?' }, img(MAGENTA)],
      'assistant',
      [{ type: 'text', text: 'And these two?' }, img(TEAL), img(MAGENTA)],
      [img(TEAL)],
      [{ type: 'text', text: 'Broken.' }, lost('image', 'noFile', 'agy kept neither the image nor a file of it')],
    ])
    expect(res.events.every(isSessionEvent)).toBe(true)
    expect(res.blobs).toEqual(
      new Map([
        [blobName(MAGENTA), MAGENTA],
        [blobName(TEAL), TEAL],
      ]),
    )
    expect(res.left).toEqual({ media_without_mime: 1 })
    // Nothing in it is unknown to the gate any more.
    expect(unknownLeft(res.left)).toEqual([])
  })

  /** A tool result with a text and `media`, each the fields of a 140.2.4. */
  const shown = (idx: number, text: string, ...media: Field[][]) =>
    agyRow(idx, STEP.GENERIC, 3, [msg(140, [msg(2, [str(1, text), ...media.map(m => msg(4, m))])])], [msg(4, agyCall)])

  test('media without bytes and without a file: a note in its place, also when only its source is named (25)', () => {
    const source = str(25, 'file:///work/a%20b/plan.png')
    const rows = [
      shown(0, 'two pictures', [str(1, 'image/png')], [str(1, 'image/png'), bytesField(2, new Uint8Array()), source]),
    ]
    const asked: string[] = []
    const res = importAgy(SRC, rows, null, file => {
      asked.push(file.uri)
      return 'gone'
    })
    const why = 'agy kept neither the image nor a file of it'
    expect(res.events).toMatchObject([
      {
        kind: 'tool_result',
        call: 'call_42',
        parts: [{ type: 'text', text: 'two pictures' }, lost('image', 'noFile', why), lost('plan.png', 'noFile', why)],
      },
    ])
    expect(res.events.every(isSessionEvent)).toBe(true)
    // The source may have changed since, and lies anywhere: it is not read in the image's stead.
    expect(asked).toEqual([])
    expect(res.blobs.size).toBe(0)
    expect(res.left).toEqual({})
  })

  test('images kept in files are read, the newest first, each into its own place; one that cannot be is a note there (#1475)', () => {
    const kept = (n: number, ...more: Field[]) => [str(1, 'image/jpeg'), str(5, `/r/brain/x/m_${n}`), ...more]
    const rows = [
      agyRow(0, STEP.USER_INPUT, 3, [msg(19, [str(2, 'Look.'), msg(9, kept(1)), msg(9, kept(2, str(9, 'old.png')))])]),
      shown(1, 'three', kept(3), [str(1, 'image/png'), bytesField(2, PNG)], kept(4)),
      agyRow(2, STEP.USER_INPUT, 3, [msg(19, [msg(9, kept(2, str(9, 'only.png')))])]),
    ]
    const asked: string[] = []
    const res = importAgy(SRC, rows, null, ({ uri }) => {
      asked.push(uri.slice(-1))
      return uri.endsWith('2') ? 'gone' : { mime: 'image/png', bytes: uri.endsWith('3') ? TEAL : MAGENTA }
    })
    expect(asked).toEqual(['2', '4', '3', '2', '1'])
    const img = (bytes: Uint8Array) => ({ type: 'image' as const, mime: 'image/png', blob: blobName(bytes) })
    expect(res.events.map(e => ('parts' in e ? e.parts : e.kind))).toEqual([
      // The type is the file's own, not the step's.
      [{ type: 'text', text: 'Look.' }, img(MAGENTA), lost('old.png', 'gone', 'its file is gone')],
      [{ type: 'text', text: 'three' }, img(TEAL), img(PNG), img(MAGENTA)],
      [lost('only.png', 'gone', 'its file is gone')],
    ])
    expect([...res.blobs.keys()].sort()).toEqual([blobName(PNG), blobName(TEAL), blobName(MAGENTA)].sort())
    expect(res.left).toEqual({})
    expect(unknownLeft(res.left)).toEqual([])
  })

  test('an unknown step type, an unknown field and a step that cannot be read are counted, never thrown', () => {
    const broken = { ...agyRow(2, STEP.USER_INPUT, 3, []), step_payload: new Uint8Array([0x0a, 0x09, 1]) }
    const rows = [
      agyRow(0, 999, 3, [msg(500, [str(1, 'something new')])]),
      agyRow(1, STEP.USER_INPUT, 3, [msg(19, [str(2, 'hi'), str(77, 'new field')]), num(300, 1)]),
      broken,
    ]
    const res = importAgy(SRC, rows, null)
    expect(res.events.map(e => e.kind)).toEqual(['user'])
    expect(res.left).toEqual({
      'unknown_step:999': 1,
      'unknown_field:14:19.77': 1,
      'unknown_field:14:300': 1,
      unreadable_step: 1,
    })
    expect(res.upTo).toBe(stepWatermark(broken))
  })

  test('an empty conversation has no watermark', () => {
    expect(importAgy(SRC, [], null)).toEqual({ events: [], blobs: new Map(), upTo: null, left: {} })
  })
})

describe("a user's images", () => {
  const userBlobs = new Map([
    [blobName(MAGENTA), MAGENTA],
    [blobName(TEAL), TEAL],
  ])
  const uopts = { ...ids, blob: (name: string) => userBlobs.get(name) }
  const img = (bytes: Uint8Array) => ({ type: 'image' as const, mime: 'image/png', blob: blobName(bytes) })
  const bodyOf = (row: AgyStepRow) =>
    decodeFields(
      (decodeFields(row.step_payload as Uint8Array).find(f => f.n === 19)?.value as Uint8Array) ?? new Uint8Array(),
    )

  test('are written as 19.9 {mime, bytes} after the text, and read back as the same events and blobs', () => {
    const events: SessionEvent[] = [
      { ...base('u1', 1), kind: 'user', parts: [{ type: 'text', text: 'What colour is it?' }, img(MAGENTA)] },
      { ...base('a1', 2), kind: 'assistant', text: 'Magenta.', calls: [] },
      { ...base('u2', 3), kind: 'user', parts: [img(TEAL)] },
    ]
    const out = renderAgy(events, uopts)
    expect(out.left).toEqual({})
    expect(out.rows.map(r => r.step_type)).toEqual([14, 15, 14])
    expect(bodyOf(out.rows[0] as AgyStepRow).map(f => f.n)).toEqual([2, 3, 9])
    const image = bodyOf(out.rows[0] as AgyStepRow).find(f => f.n === 9)?.value as Uint8Array
    expect(decodeFields(image).map(f => [f.n, f.n === 1 ? textOf(f) : (f.value as Uint8Array).length])).toEqual([
      [1, 'image/png'],
      [2, MAGENTA.length],
    ])
    const back = importAgy(NEW, out.rows, null)
    expect(back.left).toEqual({})
    expect(back.events.map(content)).toEqual(events.map(content))
    expect(back.blobs).toEqual(userBlobs)
    expect(renderAgy(events, uopts).rows).toEqual(out.rows)
  })

  test('parts that interleave text and images: the texts joined in order, the images after, an image moved counted', () => {
    const events: SessionEvent[] = [
      {
        ...base('u1', 1),
        kind: 'user',
        parts: [img(MAGENTA), { type: 'text', text: 'this one' }, img(TEAL), { type: 'text', text: 'and this' }],
      },
      {
        ...base('u2', 2),
        kind: 'user',
        parts: [{ type: 'text', text: 'last' }, img(TEAL), { type: 'text', text: '' }],
      },
    ]
    const out = renderAgy(events, uopts)
    expect(out.left).toEqual({ user_image_before_text: 2 })
    const back = importAgy(NEW, out.rows, null)
    expect(back.events.map(e => e.kind === 'user' && e.parts)).toEqual([
      [{ type: 'text', text: 'this one\nand this' }, img(MAGENTA), img(TEAL)],
      [{ type: 'text', text: 'last\n' }, img(TEAL)],
    ])
  })

  test('an image whose blob is missing throws, naming it', () => {
    const events: SessionEvent[] = [
      { ...base('u1', 1), kind: 'user', parts: [{ type: 'text', text: 'hi' }, img(TEAL)] },
    ]
    expect(() => renderAgy(events, opts)).toThrow(
      `the image ${blobName(TEAL)} of claude:${SRC}:u1 is not in the log's blobs`,
    )
  })
})

describe('what the renderer cannot write is counted', () => {
  test('a result without its call, an empty answer, an error flag; a missing blob throws', () => {
    const events: SessionEvent[] = [
      { ...base('r0', 3), kind: 'tool_result', call: 'toolu_gone', parts: [{ type: 'text', text: 'orphan' }] },
      { ...base('a1', 4), kind: 'assistant', text: '', calls: [] },
      { ...base('a2', 5), kind: 'assistant', text: '', calls: [{ id: 'toolu_1', name: 'Bash', input: null }] },
      { ...base('r1', 6), kind: 'tool_result', call: 'toolu_1', parts: [], error: true },
    ]
    const out = renderAgy(events, opts)
    expect(out.rows.map(r => r.step_type)).toEqual([15, 132])
    expect(out.left).toEqual({ orphan_result: 1, empty_assistant: 1, error_flag: 1 })
    const back = importAgy(NEW, out.rows, null)
    expect(back.events[0]).toMatchObject({ calls: [{ id: 'toolu_1', name: 'Bash', input: {} }] })
    expect(back.events[1]).toMatchObject({ call: 'toolu_1', parts: [] })
    const missing = { ...opts, blob: () => undefined }
    expect(() => renderAgy(log, missing)).toThrow(/is not in the log's blobs/)
    // The tool result's image alone, without the user's image before it.
    const toolImageOnly = log.filter(e => e.kind !== 'user')
    expect(() => renderAgy(toolImageOnly, missing)).toThrow(
      `the image ${PNG_BLOB} of claude:${SRC}:r2 is not in the log's blobs`,
    )
    expect(renderAgy([], opts)).toEqual({ rows: [], transcript: [], upTo: null, left: {} })
  })
})

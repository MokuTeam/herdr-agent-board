// The steps of an agy conversation (#1116, core/agy-steps.ts): a row read into its fields and written
// back byte for byte, what a step says, and the steps the board writes. The native-shaped steps here
// are built from the field map read from agy 1.5.24's databases; no real conversation is in them.
import { describe, expect, test } from 'bun:test'
import {
  type AgyStepRow,
  decodeStep,
  encodeStep,
  KNOWN_STEP_TYPES,
  plannerStep,
  readStep,
  STEP,
  stepWatermark,
  systemMessageStep,
  toolResultStep,
  userInputStep,
  watermarkIdx,
} from '../../src/core/agy-steps.ts'
import {
  bytesField,
  decodeFields,
  encodeFields,
  type Field,
  messageField as msg,
  varintField as num,
  stringField as str,
} from '../../src/core/protobuf.ts'

const CASCADE = '5bcbdec0-0000-4000-8000-000000000001'
const TRAJ = 'eccf061e-0000-4000-8000-000000000002'
const EXEC = 'c0bab960-0000-4000-8000-000000000003'
const ids = { cascade: CASCADE, trajectory: TRAJ, execution: EXEC }
const AT = Date.parse('2026-12-04T10:00:00.250Z')
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
/** step_payload of userInputStep(3, AT, ids, 'Run cat notes.txt, Привет 50%') as 567f044b wrote it, before images. */
const TEXT_STEP_567F044B =
  '080e20032aa9010a0b08a09ecad8061080e59a771804420c08a09ecad8061080e9c9d601622463306261623936302d303030302d343030302d383030302d303030303030303030303033a2014e0a2465636366303631652d303030302d343030302d383030302d3030303030303030303030321003222435626362646563302d303030302d343030302d383030302d303030303030303030303031d201120a100803120c08a09ecad8061080e9c9d6019a014c122352756e20636174206e6f7465732e7478742c20d09fd180d0b8d0b2d0b5d182203530251a250a2352756e20636174206e6f7465732e7478742c20d09fd180d0b8d0b2d0b5d18220353025'
const SIG = new Uint8Array(40).map((_, i) => (i * 37) & 255)

const ts = (n: number, s: number, nanos: number): Field => msg(n, [num(1, s), num(2, nanos)])

/** A row as agy writes it: metadata in its column and again as field 5 of the payload, the body after it. */
function nativeRow(
  idx: number,
  type: number,
  status: number,
  meta: Field[],
  body: Field[],
  extra: Partial<AgyStepRow> = {},
): AgyStepRow {
  const m = encodeFields(meta)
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
    ...extra,
  }
}

const nativeMeta = (idx: number, source: number, more: Field[] = []): Field[] => [
  ts(1, 1796388786, 735804571),
  num(3, source),
  ...more,
  ts(6, 1796388788, 168723942),
  ts(8, 1796388788, 526282213),
  msg(9, [num(1, 1527), num(2, 10656), str(7, 'req-1'), msg(8, [str(1, 'sessionID'), str(2, '-804')])]),
  num(11, 1527),
  str(12, EXEC),
  msg(20, [str(1, TRAJ), ...(idx ? [num(2, idx)] : []), str(4, CASCADE)]),
  msg(26, [msg(1, [num(1, 8), ts(2, 1796388788, 168757725)]), msg(1, [num(1, 3), ts(2, 1796388788, 526293485)])]),
  ts(32, 1796388788, 526282213),
  str(35, 'req-1'),
]

const call = [
  str(1, 'call_1107'),
  str(2, 'run_command'),
  str(3, '{"CommandLine":"cat notes.txt","WaitMsBeforeAsync":5000}'),
]

/** One native-shaped step of each kind agy writes, with a field the codec does not know in the last. */
const native: AgyStepRow[] = [
  nativeRow(0, STEP.USER_INPUT, 3, nativeMeta(0, 4), [
    msg(19, [
      str(2, 'Run cat notes.txt, Привет 50%'),
      msg(3, [str(1, 'Run cat notes.txt, Привет 50%')]),
      bytesField(4, new Uint8Array()),
      msg(12, [msg(1, [num(1, 1527)]), msg(3, [num(17, 1)]), str(12, 'file:///work/a b')]),
      msg(18, [msg(3, [msg(1, [num(1, 0), num(3, 1), num(5, 2)])])]),
    ]),
  ]),
  // A response: labels (158) written before the body, thinking, a call with its thought signature.
  nativeRow(1, STEP.PLANNER_RESPONSE, 3, nativeMeta(1, 2), [
    msg(158, [msg(113, [msg(1, [msg(1, [str(1, 'label'), num(3, 2)])])])]),
    msg(20, [
      str(3, 'thinking about it'),
      str(6, 'req-1'),
      msg(7, [...call, msg(7, [msg(2, [bytesField(1, SIG)])])]),
      msg(11, [num(1, 3), num(2, 4)]),
      num(12, 2),
      str(15, 'req-1'),
    ]),
  ]),
  // A tool result: the call again in the metadata, arguments, output, render info, an inline image, a typed payload.
  nativeRow(2, STEP.GENERIC, 3, nativeMeta(2, 2, [msg(4, call)]), [
    msg(140, [
      msg(1, [str(1, 'CommandLine'), str(2, 'cat notes.txt')]),
      msg(1, [str(1, 'WaitMsBeforeAsync'), str(2, '5000')]),
      msg(2, [
        str(1, 'Command exited with code 0.\n\nCommand output:\npassphrase: OPAL-7\r\n'),
        msg(3, [str(5, 'Ran'), str(6, 'terminal')]),
        msg(4, [str(1, 'image/png'), bytesField(2, PNG)]),
        msg(6, [str(1, 'type.googleapis.com/exa.cortex.core.tools.RunCommand'), msg(2, [str(5, 'bash')])]),
        str(7, 'file:///work/steps/2/output.txt'),
      ]),
    ]),
  ]),
  nativeRow(3, STEP.PLANNER_RESPONSE, 3, nativeMeta(3, 2), [
    msg(20, [
      str(1, 'The passphrase is OPAL-7.'),
      str(6, 'req-2'),
      str(8, 'The passphrase is OPAL-7.'),
      num(12, 2),
      msg(14, [msg(2, [bytesField(1, SIG)])]),
      str(15, 'req-2'),
    ]),
  ]),
  nativeRow(4, STEP.SYSTEM_MESSAGE, 3, nativeMeta(4, 5), [
    msg(114, [
      str(1, '[Message] content=[task] Task id "t-1" finished'),
      msg(2, [str(1, 'System Message'), num(4, 1)]),
      str(3, 'task_notification'),
    ]),
  ]),
  nativeRow(5, STEP.CHECKPOINT, 3, nativeMeta(5, 5), [
    msg(30, [
      str(5, '<summary>We read notes.txt.</summary>'),
      num(12, 4),
      num(24, 1),
      num(27, 1),
      str(28, 'x'),
      str(29, 'y'),
    ]),
  ]),
  nativeRow(6, STEP.ERROR_MESSAGE, 3, nativeMeta(6, 5), [msg(24, [msg(3, [str(2, 'A response was discarded')])])]),
  nativeRow(
    7,
    STEP.GENERIC,
    7,
    nativeMeta(7, 2, [msg(4, call)]),
    [msg(31, [str(2, 'exit 1'), str(3, 'exit 1')]), msg(140, [msg(2, [str(1, '')])])],
    {
      error_details: encodeFields([str(2, 'exit 1'), str(3, 'exit 1')]),
      task_details: new Uint8Array([1, 2, 3]),
    },
  ),
  // Fields agy may add one day: a body field, a call field, a payload field and a wire type the codec has not seen.
  nativeRow(8, STEP.PLANNER_RESPONSE, 3, nativeMeta(8, 2), [
    num(200, 1),
    msg(20, [str(1, 'ok'), msg(7, [...call, num(9, 1)]), str(99, 'new'), num(1, 5)]),
  ]),
]

describe('decode and encode', () => {
  test('a native step read and written back is the same bytes, fields the codec does not know included', () => {
    for (const row of native) expect(encodeStep(decodeStep(row))).toEqual(row)
  })

  test('the six types agy writes are the ones the codec knows', () => {
    expect(KNOWN_STEP_TYPES).toEqual([14, 15, 17, 23, 101, 132])
  })
})

describe('readStep', () => {
  const views = native.map(r => readStep(decodeStep(r)))

  test('what each type says, thinking and signatures only counted', () => {
    expect(views.map(v => v.content)).toEqual([
      { kind: 'user', text: 'Run cat notes.txt, Привет 50%', left: [], media: [] },
      {
        kind: 'planner',
        text: '',
        calls: [
          { id: 'call_1107', name: 'run_command', args: '{"CommandLine":"cat notes.txt","WaitMsBeforeAsync":5000}' },
        ],
        thinking: true,
        signatures: 1,
      },
      {
        kind: 'tool',
        call: {
          id: 'call_1107',
          name: 'run_command',
          args: '{"CommandLine":"cat notes.txt","WaitMsBeforeAsync":5000}',
        },
        output: 'Command exited with code 0.\n\nCommand output:\npassphrase: OPAL-7\r\n',
        media: [{ mime: 'image/png', bytes: PNG }],
        error: '',
      },
      { kind: 'planner', text: 'The passphrase is OPAL-7.', calls: [], thinking: false, signatures: 1 },
      { kind: 'system', text: '[Message] content=[task] Task id "t-1" finished', source: 'task_notification' },
      { kind: 'checkpoint', text: '<summary>We read notes.txt.</summary>' },
      { kind: 'error' },
      {
        kind: 'tool',
        call: {
          id: 'call_1107',
          name: 'run_command',
          args: '{"CommandLine":"cat notes.txt","WaitMsBeforeAsync":5000}',
        },
        output: '',
        media: [],
        error: 'exit 1',
      },
      {
        kind: 'planner',
        text: 'ok',
        calls: [
          { id: 'call_1107', name: 'run_command', args: '{"CommandLine":"cat notes.txt","WaitMsBeforeAsync":5000}' },
        ],
        thinking: false,
        signatures: 0,
      },
    ])
    expect(views[0]?.at).toBe(1796388786735)
  })

  test("a user input's images (19.9: mime, path, bytes) are known and read; the board writes them without the path", () => {
    const upload = `/home/u/.gemini/antigravity-cli/brain/${CASCADE}/.user_uploaded/uploaded_media_1796388786000.png`
    const row = nativeRow(0, STEP.USER_INPUT, 3, nativeMeta(0, 4), [
      msg(19, [
        str(2, 'What colour is it?'),
        msg(3, [str(1, 'What colour is it?')]),
        bytesField(4, new Uint8Array()),
        msg(9, [str(1, 'image/png'), str(5, upload), bytesField(2, PNG)]),
        msg(12, [msg(1, [num(1, 1)])]),
        msg(18, [msg(3, [msg(1, [num(1, 1), num(3, 2), num(5, 3)])])]),
      ]),
    ])
    expect(encodeStep(decodeStep(row))).toEqual(row)
    const view = readStep(decodeStep(row))
    expect(view.unknown).toEqual([])
    expect(view.content).toEqual({
      kind: 'user',
      text: 'What colour is it?',
      left: [],
      media: [{ mime: 'image/png', bytes: PNG }],
    })

    const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9])
    const media = [
      { mime: 'image/png', bytes: PNG },
      { mime: 'image/jpeg', bytes: JPG },
    ]
    const written = userInputStep(0, AT, ids, 'Two of them.', media)
    const body = decodeFields((written.payload?.find(f => f.n === 19)?.value as Uint8Array) ?? new Uint8Array())
    expect(body.map(f => f.n)).toEqual([2, 3, 9, 9])
    expect(body.filter(f => f.n === 9).map(f => decodeFields(f.value as Uint8Array).map(x => x.n))).toEqual([
      [1, 2],
      [1, 2],
    ])
    const back = readStep(decodeStep(encodeStep(written)))
    expect(back.content).toEqual({ kind: 'user', text: 'Two of them.', left: [], media })
    expect(back.unknown).toEqual([])
    // Only images: no text and no items, as agy writes its own.
    const only = userInputStep(0, AT, ids, '', [{ mime: 'image/png', bytes: PNG }])
    const onlyBody = decodeFields((only.payload?.find(f => f.n === 19)?.value as Uint8Array) ?? new Uint8Array())
    expect(onlyBody.map(f => f.n)).toEqual([9])
    expect(readStep(decodeStep(encodeStep(only))).content).toEqual({
      kind: 'user',
      text: '',
      left: [],
      media: [{ mime: 'image/png', bytes: PNG }],
    })
    // Without images the step is what it was.
    expect(encodeStep(userInputStep(0, AT, ids, 'hi', []))).toEqual(encodeStep(userInputStep(0, AT, ids, 'hi')))
    const textOnly = encodeStep(userInputStep(3, AT, ids, 'Run cat notes.txt, Привет 50%'))
    expect(Buffer.from(textOnly.step_payload as Uint8Array).toString('hex')).toBe(TEXT_STEP_567F044B)
  })

  test('an image agy scaled carries 19.9.23 {2: byte length, 3: width, 4: height}: known, read back, not unknown', () => {
    const row = nativeRow(0, STEP.USER_INPUT, 3, nativeMeta(0, 4), [
      msg(19, [
        bytesField(4, new Uint8Array()),
        msg(9, [
          str(1, 'image/png'),
          str(5, `/home/u/.gemini/antigravity-cli/brain/${CASCADE}/.user_uploaded/uploaded_media_1796388786000.png`),
          bytesField(2, PNG),
          msg(23, [num(2, 79249), num(3, 2000), num(4, 2000)]),
        ]),
        msg(12, [msg(1, [num(1, 1)])]),
      ]),
    ])
    expect(encodeStep(decodeStep(row))).toEqual(row)
    const view = readStep(decodeStep(row))
    expect(view.unknown).toEqual([])
    expect(view.content).toEqual({ kind: 'user', text: '', left: [], media: [{ mime: 'image/png', bytes: PNG }] })
  })

  test('an image a tool read from a file names it (140.2.4.9, 25), and one only in a file says where (5, 16): all known (#1339, #1475)', () => {
    const viewed = (more: Field[], bytes: Uint8Array) =>
      nativeRow(2, STEP.GENERIC, 3, nativeMeta(2, 2, [msg(4, call)]), [
        msg(140, [
          msg(2, [
            str(1, 'Showing binary file of type image/png'),
            msg(4, [
              str(1, 'image/png'),
              ...more,
              msg(23, [num(2, PNG.length), num(3, 640), num(4, 480)]),
              str(25, 'file:///work/a%20b/plan.png'),
              bytesField(2, bytes),
            ]),
          ]),
        ]),
      ])
    const inline = viewed([str(9, 'plan.png')], PNG)
    expect(encodeStep(decodeStep(inline))).toEqual(inline)
    const view = readStep(decodeStep(inline))
    expect(view.unknown).toEqual([])
    expect(view.content).toMatchObject({ kind: 'tool', media: [{ mime: 'image/png', bytes: PNG }] })

    // agy 1.6.4: the image is not in the step, which says where agy keeps it, how long it is and what it was.
    const byPath = viewed([str(5, '/home/u/media/m_1.png'), str(9, 'plan.png'), num(16, 3)], new Uint8Array())
    expect(encodeStep(decodeStep(byPath))).toEqual(byPath)
    const kept = readStep(decodeStep(byPath))
    expect(kept.unknown).toEqual([])
    const file = { uri: '/home/u/media/m_1.png', name: 'plan.png', size: PNG.length }
    expect(kept.content).toMatchObject({ media: [{ mime: 'image/png', bytes: new Uint8Array(), file }] })
    // The wire type the codec has not seen is still named.
    const odd = viewed([str(5, '/home/u/media/m_1.png'), str(16, 'high')], new Uint8Array())
    expect(readStep(decodeStep(odd)).unknown).toEqual(['132:140.2.4.16/w2'])
  })

  test("a user's image without bytes says the same (19.9.5, 9, 16, 25), and what to call it is one short line", () => {
    const media = (...fields: Field[]) => {
      const row = nativeRow(0, STEP.USER_INPUT, 3, nativeMeta(0, 4), [
        msg(19, [msg(9, [str(1, 'image/png'), ...fields])]),
      ])
      const { content, unknown } = readStep(decodeStep(row))
      expect(unknown).toEqual([])
      return content.kind === 'user' ? content.media[0]?.file : null
    }
    expect(media(str(5, 'file:///b/up%201.png'), num(16, 2), msg(23, [num(2, 9), num(3, 4), num(4, 5)]))).toEqual({
      uri: 'file:///b/up%201.png',
      name: 'up 1.png',
      size: 9,
    })
    expect(media(str(5, '/b/m.png'), str(25, 'file:///work/%D1%81%D1%85%D0%B5%D0%BC%D0%B0%2050%25.png'))?.name).toBe(
      'схема 50%.png',
    )
    expect(media(str(5, 'C:\\b\\shot.png'))?.name).toBe('shot.png')
    expect(media(str(9, 'a\u001b[31m\nb\u202ec.png'))).toEqual({ uri: '', name: 'a [31m b c.png', size: null })
    expect(media(str(9, 'x'.repeat(300)))?.name).toHaveLength(80)
    expect(media()).toEqual({ uri: '', name: 'image', size: null })
  })

  test('fields outside the known map are named, the known ones are not', () => {
    expect(views.slice(0, 8).flatMap(v => v.unknown)).toEqual([])
    expect(views[8]?.unknown).toEqual(['15:200', '15:20.7.9', '15:20.99', '15:20.1/w0'])
  })

  test('an unknown step type reads as unknown, without throwing', () => {
    const row = nativeRow(9, 999, 3, nativeMeta(9, 2), [msg(500, [str(1, 'x')])])
    expect(readStep(decodeStep(row)).content).toEqual({ kind: 'unknown' })
  })
})

describe('the steps the board writes', () => {
  test('each has the layout of the steps proved on agy 1.5.24, and reads back as what was written', () => {
    const calls = [{ id: 'toolu_01AbC', name: 'Bash', args: '{"command":"cat notes.txt","timeout":5}' }]
    const steps = [
      userInputStep(0, AT, ids, 'hello'),
      plannerStep(1, AT + 1000, ids, 'Reading.', calls),
      toolResultStep(2, AT + 2000, ids, calls[0] as (typeof calls)[0], 'passphrase: OPAL-7', [
        { mime: 'image/png', bytes: PNG },
      ]),
      toolResultStep(3, AT + 3000, ids, calls[0] as (typeof calls)[0], '', [{ mime: 'image/png', bytes: PNG }]),
      systemMessageStep(4, AT + 4000, ids, 'Task t-1 finished', 'task_notification'),
    ]
    const rows = steps.map(encodeStep)
    for (const row of rows) {
      expect(row.metadata).not.toBeNull()
      expect(encodeStep(decodeStep(row))).toEqual(row)
      const body: Record<number, number> = { 14: 19, 15: 20, 132: 140, 101: 114 }
      expect(decodeFields(row.step_payload as Uint8Array).map(f => f.n)).toEqual([1, 4, 5, body[row.step_type] ?? 0])
    }
    const views = rows.map(r => readStep(decodeStep(r)))
    expect(views.map(v => [v.idx, v.type, v.status, v.at, v.unknown])).toEqual([
      [0, 14, 3, AT, []],
      [1, 15, 3, AT + 1000, []],
      [2, 132, 3, AT + 2000, []],
      [3, 132, 3, AT + 3000, []],
      [4, 101, 3, AT + 4000, []],
    ])
    expect(views[1]?.content).toEqual({ kind: 'planner', text: 'Reading.', calls, thinking: false, signatures: 0 })
    expect(views[3]?.content).toMatchObject({
      output: 'Showing binary file of type image/png',
      media: [{ mime: 'image/png', bytes: PNG }],
    })

    // The prototype's layout, field by field: metadata 1, 3, (4), 8, 12, 20 {1, 2, 4}, 26 {1 {1: 3, 2}}.
    const meta = decodeFields(rows[2]?.metadata as Uint8Array)
    expect(meta.map(f => f.n)).toEqual([1, 3, 4, 8, 12, 20, 26])
    const body = decodeFields(decodeFields(rows[2]?.step_payload as Uint8Array)[3]?.value as Uint8Array)
    expect(body.map(f => f.n)).toEqual([1, 1, 2])
    const planner = decodeFields(decodeFields(rows[1]?.step_payload as Uint8Array)[3]?.value as Uint8Array)
    expect(planner.map(f => f.n)).toEqual([1, 7, 8, 12])
  })
})

describe('watermarks', () => {
  test('the step index and a hash of what the step says, the same for the same step whatever its metadata', () => {
    const row = native[3] as AgyStepRow
    const mark = stepWatermark(row)
    expect(mark).toMatch(/^3:[0-9a-f]{16}$/)
    expect(watermarkIdx(mark)).toBe(3)
    expect(watermarkIdx('3:xyz')).toBeNull()
    const other = nativeRow(
      3,
      STEP.PLANNER_RESPONSE,
      3,
      nativeMeta(3, 2, [num(40, 1)]),
      decodeFields(row.step_payload as Uint8Array).slice(3),
    )
    expect(stepWatermark(other)).toBe(mark)
    const changed = nativeRow(3, STEP.PLANNER_RESPONSE, 3, nativeMeta(3, 2), [msg(20, [str(1, 'Something else.')])])
    expect(stepWatermark(changed)).not.toBe(mark)
    const cleared = { ...row, status: 5 }
    expect(stepWatermark(cleared)).not.toBe(mark)
  })
})

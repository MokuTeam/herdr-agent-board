// The steps of an agy conversation (#1108, #1116): a row of the `steps` table of
// `<agy root>/conversations/<id>.db` read into its protobuf fields and written back byte for byte, what
// a step says (readStep), and the steps the board writes (userInputStep and the others). agy publishes
// no schema. The field numbers come from agy 1.5.24 and 1.6.0 databases. The codec reports fields
// outside the known shapes so a move cannot silently drop them.
import { createHash } from 'node:crypto'
import {
  bytesField,
  bytesOf,
  decodeFields,
  encodeFields,
  type Field,
  fieldOf,
  fieldsOf,
  messageField,
  messageOf,
  stringField,
  stringOf,
  textOf,
  tryDecodeFields,
  varintField,
} from './protobuf.ts'

/** The step types agy writes (`step_type`, also field 1 of the payload). */
export const STEP = {
  USER_INPUT: 14,
  PLANNER_RESPONSE: 15,
  ERROR_MESSAGE: 17,
  CHECKPOINT: 23,
  SYSTEM_MESSAGE: 101,
  GENERIC: 132,
} as const

/** Step statuses (`status`, also field 4 of the payload): 2 while it runs, 3 done, 6 canceled, 7 failed. */
export const STEP_STATUS = { RUNNING: 2, DONE: 3, CANCELED: 6, ERROR: 7 } as const

/** A row of the `steps` table as bun:sqlite reads it. */
export interface AgyStepRow {
  idx: number
  step_type: number
  status: number
  has_subtrajectory: number
  metadata: Uint8Array | null
  error_details: Uint8Array | null
  permissions: Uint8Array | null
  task_details: Uint8Array | null
  render_info: Uint8Array | null
  step_payload: Uint8Array | null
  step_format: number
}

/** The columns of `steps`, in the table's order. */
export const STEP_COLUMNS = [
  'idx',
  'step_type',
  'status',
  'has_subtrajectory',
  'metadata',
  'error_details',
  'permissions',
  'task_details',
  'render_info',
  'step_payload',
  'step_format',
] as const satisfies readonly (keyof AgyStepRow)[]

/**
 * A step read into its protobuf fields: the payload (type 1, status 4, the metadata again 5, then the
 * body), the metadata column, and the columns the codec keeps as they are. encodeStep gives the row back.
 */
export interface AgyStep {
  idx: number
  type: number
  status: number
  payload: Field[] | null
  meta: Field[] | null
  rest: Pick<
    AgyStepRow,
    'has_subtrajectory' | 'error_details' | 'permissions' | 'task_details' | 'render_info' | 'step_format'
  >
}

/** A row read into its fields. Throws a WireError when the payload or the metadata is not protobuf. */
export function decodeStep(row: AgyStepRow): AgyStep {
  return {
    idx: row.idx,
    type: row.step_type,
    status: row.status,
    payload: row.step_payload ? decodeFields(row.step_payload) : null,
    meta: row.metadata ? decodeFields(row.metadata) : null,
    rest: {
      has_subtrajectory: row.has_subtrajectory,
      error_details: row.error_details,
      permissions: row.permissions,
      task_details: row.task_details,
      render_info: row.render_info,
      step_format: row.step_format,
    },
  }
}

/** The row of a step: for a step decodeStep read, the same bytes. */
export function encodeStep(step: AgyStep): AgyStepRow {
  return {
    idx: step.idx,
    step_type: step.type,
    status: step.status,
    has_subtrajectory: step.rest.has_subtrajectory,
    metadata: step.meta ? encodeFields(step.meta) : null,
    error_details: step.rest.error_details,
    permissions: step.rest.permissions,
    task_details: step.rest.task_details,
    render_info: step.rest.render_info,
    step_payload: step.payload ? encodeFields(step.payload) : null,
    step_format: step.rest.step_format,
  }
}

/** A tool call as agy keeps it: its id, the tool's name and the arguments as JSON text. */
export interface AgyCall {
  id: string
  name: string
  args: string
}

/** An image (or other media) of a tool result or a user's message: its bytes, or none and the file agy keeps it in. */
export interface AgyMedia {
  mime: string
  bytes: Uint8Array
  /** Only without bytes. */
  file?: AgyMediaFile
}

/** What a step says of media it holds no bytes of (#1475). It is a stored conversation's word: data, not to be trusted. */
export interface AgyMediaFile {
  /** The file agy keeps it in, a path or a file URL; '' when the step names none. */
  uri: string
  /** What to call it, on one short line. */
  name: string
  /** The file's length in bytes, when the step says it. */
  size: number | null
}

/**
 * What a step says. Thinking and thought signatures are only counted. `notice`: what the model was given
 * in place of the output of a call that went to the background. `shown`: what it was given of an error,
 * absent when agy told only the user.
 */
export type AgyContent =
  | { kind: 'user'; text: string; left: string[]; media: AgyMedia[] }
  | { kind: 'planner'; text: string; calls: AgyCall[]; thinking: boolean; signatures: number }
  | { kind: 'tool'; call: AgyCall; output: string; media: AgyMedia[]; error: string; notice?: string }
  | { kind: 'system'; text: string; source: string }
  | { kind: 'checkpoint'; text: string }
  | { kind: 'error'; shown?: string }
  | { kind: 'unknown' }

/** A step read: when it was made (ms, null without a timestamp), what it says, and the fields the codec does not know. */
export interface AgyStepView {
  idx: number
  type: number
  status: number
  at: number | null
  content: AgyContent
  /** A path per field outside KNOWN: '<type>:<field>.<field>', with '/w<wire>' when the field has another wire type. */
  unknown: string[]
}

/** A known field: a varint ('v'), bytes or text ('b'), or a message whose own fields are known too. */
type Known = { readonly [n: number]: 'v' | 'b' | Known }

const CALL: Known = { 1: 'b', 2: 'b', 3: 'b', 7: 'b' }
/** Field number of the body of each step type, and the body's fields. */
const BODY: Readonly<Record<number, readonly [number, Known]>> = {
  [STEP.USER_INPUT]: [
    19,
    {
      2: 'b',
      3: 'b',
      4: 'b',
      // The same message as a tool result's 140.2.4, below.
      9: { 1: 'b', 2: 'b', 5: 'b', 9: 'b', 16: 'v', 23: { 2: 'v', 3: 'v', 4: 'v' }, 25: 'b' },
      12: 'b',
      13: 'b',
      18: 'b',
      19: 'b', // 1.6.0 input UUID. The prompt and its items are still in 2 and 3.
    },
  ],
  [STEP.PLANNER_RESPONSE]: [20, { 1: 'b', 3: 'b', 6: 'b', 7: CALL, 8: 'b', 11: 'b', 12: 'v', 14: 'b', 15: 'b' }],
  // 1.6.0 adds a varint (6) to the error. The diagnostic is still in 3. 4 is 1 when the model was told (shownOf).
  [STEP.ERROR_MESSAGE]: [24, { 3: 'b', 4: 'v', 5: 'v', 6: 'v' }],
  [STEP.CHECKPOINT]: [
    30,
    { 1: 'v', 5: 'b', 11: 'v', 12: 'v', 20: 'b', 21: 'b', 24: 'v', 26: 'b', 27: 'v', 28: 'b', 29: 'b', 30: 'b' },
  ],
  [STEP.SYSTEM_MESSAGE]: [114, { 1: 'b', 2: 'b', 3: 'b', 4: 'b' }],
  // An image a tool read from a file (140.2.4) says which: display_name (9), the file's name, and source_uri
  // (25), its file URL, as agy 1.6.4's own schema calls them. The path is in the call's arguments too, so a
  // move loses nothing with them. The image is in 2, or 2 is empty and it is in the file uri (5) names, a
  // copy of agy's own (#1475, mediaOf). media_resolution (16) is how closely agy's model was to look at it.
  [STEP.GENERIC]: [
    140,
    {
      1: { 1: 'b', 2: 'b' },
      2: { 1: 'b', 3: 'b', 4: { 1: 'b', 2: 'b', 5: 'b', 9: 'b', 16: 'v', 23: 'b', 25: 'b' }, 6: 'b', 7: 'b' },
    },
  ],
}
/** Payload fields besides type, status, metadata and the body: an error (31), background task details (147, 148), a response's labels (158). */
const EXTRA: Readonly<Record<number, Known>> = {
  [STEP.PLANNER_RESPONSE]: { 31: 'b', 158: 'b' },
  [STEP.GENERIC]: { 31: 'b', 147: 'b', 148: 'b' },
}

/** Step types with known body shapes from agy 1.5.24 and 1.6.0. */
export const KNOWN_STEP_TYPES: readonly number[] = Object.keys(BODY)
  .map(Number)
  .sort((a, b) => a - b)

function checkFields(fields: readonly Field[], known: Known, path: string, out: string[]): void {
  for (const f of fields) {
    const k = known[f.n]
    const at = `${path}.${f.n}`
    if (k === undefined) out.push(at)
    else if ((k === 'v') !== (f.wire === 0) || (k !== 'v' && f.wire !== 2)) out.push(`${at}/w${f.wire}`)
    else if (typeof k === 'object' && f.wire === 2) checkFields(decodeFields(f.value), k, at, out)
  }
}

/** A varint field as the signed 64-bit integer protobuf's int64 is. */
const int64Of = (fields: readonly Field[], n: number): number | undefined => {
  const f = fieldOf(fields, n)
  return f?.wire === 0 ? Number(BigInt.asIntN(64, f.value)) : undefined
}

/** Milliseconds of a protobuf Timestamp {1: seconds, 2: nanos}; it may lie outside what a Date holds. */
function msOf(ts: readonly Field[] | undefined): number | null {
  const s = ts ? int64Of(ts, 1) : undefined
  return s === undefined ? null : s * 1000 + Math.floor((int64Of(ts ?? [], 2) ?? 0) / 1e6)
}

/** Media: {1: mime, 2: bytes}, or without bytes {5: the file agy keeps it in, 9 and 25: what it was read from, 23.2: its length}. */
function mediaOf(f: Field): AgyMedia {
  const m = decodeFields(f.value as Uint8Array)
  const mime = stringOf(m, 1)
  const bytes = bytesOf(m, 2) ?? new Uint8Array()
  if (bytes.length) return { mime, bytes }
  const uri = stringOf(m, 5)
  const name = fileName(stringOf(m, 9) || stringOf(m, 25) || uri)
  return { mime, bytes, file: { uri, name, size: int64Of(subOf(m, 23) ?? [], 2) ?? null } }
}

/** The last part of a path or a file URL as one short line, without control or invisible characters. */
function fileName(from: string): string {
  let name = from.split(/[\\/]/).pop() ?? ''
  if (from.startsWith('file:'))
    try {
      name = decodeURIComponent(name)
    } catch {}
  const line = name.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim()
  return [...line].slice(0, 80).join('') || 'image'
}

const callOf = (fields: readonly Field[]): AgyCall => ({
  id: stringOf(fields, 1),
  name: stringOf(fields, 2),
  args: stringOf(fields, 3),
})

const subOf = (fields: readonly Field[] | null, n: number): Field[] | null => {
  const f = fields ? fieldOf(fields, n) : undefined
  return f?.wire === 2 ? tryDecodeFields(f.value) : null
}

/**
 * What a user input's item (19.3) holds beyond the text the importer carries: null for its text (or a
 * part of it) and for a mention of a path the text already names (2.27.1.1, a file URI); otherwise
 * 'user_item:text', 'user_item:mention' or 'user_item:other' (an image agy keeps in 19.9, not here).
 */
function userItemLeft(bytes: Uint8Array, text: string): string | null {
  const item = tryDecodeFields(bytes)
  if (item?.length === 1 && item[0]?.n === 1 && item[0].wire === 2)
    return text.includes(textOf(item[0])) ? null : 'user_item:text'
  const ref = stringOf(subOf(subOf(subOf(item, 2), 27), 1) ?? [], 1)
  if (!ref) return 'user_item:other'
  let path = ref
  if (ref.startsWith('file://'))
    try {
      path = decodeURIComponent(ref.slice('file://'.length))
    } catch {}
  return text.includes(ref) || text.includes(path) ? null : 'user_item:mention'
}

/** The provider diagnostic carried by a native ERROR_MESSAGE. */
export function agyStepError(step: AgyStep): string {
  return step.type === STEP.ERROR_MESSAGE ? stringOf(messageOf(step.payload ?? [], 24) ?? [], 3) : ''
}

/** Whether the error carries the varint at 24.6 seen in agy 1.6.0, regardless of the cause. */
export function hasAgy16Error(step: AgyStep): boolean {
  return step.type === STEP.ERROR_MESSAGE && fieldOf(messageOf(step.payload ?? [], 24) ?? [], 6)?.wire === 0
}

/** What `step` says. Throws a WireError when a field the codec reads as a message is not one. */
export function readStep(step: AgyStep): AgyStepView {
  const payload = step.payload ?? []
  const meta = step.meta ?? messageOf(payload, 5) ?? []
  const base = { idx: step.idx, type: step.type, status: step.status, at: msOf(messageOf(meta, 1)) }
  const shape = BODY[step.type]
  if (!shape) return { ...base, content: { kind: 'unknown' }, unknown: [] }
  const [bodyN, bodyKnown] = shape
  const unknown: string[] = []
  checkFields(payload, { 1: 'v', 4: 'v', 5: 'b', [bodyN]: bodyKnown, ...EXTRA[step.type] }, String(step.type), unknown)
  const metaCall = messageOf(meta, 4)
  if (metaCall) checkFields(metaCall, CALL, `${step.type}:meta.4`, unknown)
  const body = messageOf(payload, bodyN) ?? []
  const fixed = unknown.map(p => p.replace(/^(\d+)\./, '$1:'))
  return { ...base, content: contentOf(step, body, meta, payload), unknown: fixed }
}

/**
 * What agy gave its model of a call it took to the background, from 148 {1: the task's id, 2: the path of its
 * log, 3: the log so far}; undefined for any other call. The step's output is how the task ended, which the
 * model hears in a system message of its own, if at all. Checked against agy's own requests (#1174): 1178 of
 * 1178 such results begin so. Most go on with agy's advice for that moment ("YOU MUST TAKE ONE OF THE
 * FOLLOWING TWO ACTIONS"); the step does not say which, and it is agy's own, so it is left out.
 */
function noticeOf(payload: readonly Field[]): string | undefined {
  const task = subOf(payload, 148) ?? []
  const [id, path, log] = [stringOf(task, 1), stringOf(task, 2), stringOf(task, 3)]
  if (!id || !path) return undefined
  const lines = [`Tool is running as a background task with task id: ${id}`, `Task logs are available at: ${path}`]
  return [...lines, ...(log ? ['Log output:', log] : [])].join('\n')
}

/**
 * What agy gave its model of an error: its short text (24.3.2), when 24.4 says the model was told. In agy's
 * own requests (#1174) the 16 errors with it are there, and none of the 46 without it.
 */
function shownOf(body: readonly Field[]): string | undefined {
  const text = int64Of(body, 4) ? stringOf(subOf(body, 3) ?? [], 2) : ''
  return text ? `Error: ${text}` : undefined
}

function contentOf(step: AgyStep, body: Field[], meta: Field[], payload: Field[]): AgyContent {
  switch (step.type) {
    case STEP.USER_INPUT: {
      const text = stringOf(body, 2)
      const left: string[] = []
      for (const f of body) {
        if (f.n === 3 && f.wire === 2) {
          const item = userItemLeft(f.value, text)
          if (item) left.push(item)
        } else if (f.n === 4 && f.wire === 2 && f.value.length) left.push('user_bytes:19.4')
      }
      // An image: 19.9 {1: mime, 5: where agy saved a copy, 2: the bytes, and 23 {2: byte length, 3: width,
      // 4: height} when agy scaled it to 2000 pixels a side}; mime and bytes are what its model is given.
      return { kind: 'user', text, left, media: fieldsOf(body, 9).map(mediaOf) }
    }
    case STEP.PLANNER_RESPONSE: {
      const calls = fieldsOf(body, 7).map(f => decodeFields(f.value as Uint8Array))
      const signatures = calls.filter(c => fieldOf(c, 7)).length + (fieldOf(body, 14) ? 1 : 0)
      return {
        kind: 'planner',
        text: stringOf(body, 1),
        calls: calls.map(callOf),
        thinking: (bytesOf(body, 3)?.length ?? 0) > 0,
        signatures,
      }
    }
    case STEP.GENERIC: {
      const result = messageOf(body, 2) ?? []
      const error = messageOf(payload, 31)
      const notice = noticeOf(payload)
      return {
        kind: 'tool',
        call: callOf(messageOf(meta, 4) ?? []),
        output: stringOf(result, 1),
        media: fieldsOf(result, 4).map(mediaOf),
        error: error ? stringOf(error, 2) : '',
        ...(notice !== undefined && { notice }),
      }
    }
    case STEP.SYSTEM_MESSAGE:
      return { kind: 'system', text: stringOf(body, 1), source: stringOf(body, 3) }
    case STEP.CHECKPOINT:
      return { kind: 'checkpoint', text: stringOf(body, 5) }
    default: {
      const shown = shownOf(body)
      return { kind: 'error', ...(shown !== undefined && { shown }) }
    }
  }
}

/**
 * A watermark of a step: '<idx>:<hash>', the hash over the step's payload without its metadata (the
 * type, the status and what it says), so that a step changed or replaced under the watermark is seen.
 */
export function stepWatermark(row: AgyStepRow): string {
  const payload = row.step_payload ?? new Uint8Array()
  let bytes = payload
  try {
    bytes = encodeFields(decodeFields(payload).filter(f => f.n !== 5))
  } catch {}
  const hash = createHash('sha256').update(String(row.step_type)).update(':').update(String(row.status)).update(':')
  return `${row.idx}:${hash.update(bytes).digest('hex').slice(0, 16)}`
}

/** The step index of a watermark, or null when it is not one. */
export function watermarkIdx(watermark: string): number | null {
  const m = /^(\d+):[0-9a-f]{16}$/.exec(watermark)
  return m ? Number(m[1]) : null
}

/** The ids every step the board writes carries: the conversation (agy's cascade), its trajectory and the run that wrote it. */
export interface StepIds {
  cascade: string
  trajectory: string
  execution: string
}

/** Who made a step (metadata field 3). */
const SOURCE = { MODEL: 2, USER: 4, SYSTEM: 5 } as const

/** A protobuf Timestamp {1: seconds, 2: nanos} of `ms`, both written as the prototype agy resumed wrote them. */
export const timestampField = (n: number, ms: number): Field =>
  messageField(n, [varintField(1, Math.floor(ms / 1000)), varintField(2, (ms % 1000) * 1e6)])
const ts = timestampField

/** The metadata of a step the board writes: created at, source, the extra fields, finished 200 ms later, the ids, one status change to done. */
function metaOf(idx: number, at: number, source: number, ids: StepIds, extra: Field[] = []): Field[] {
  return [
    ts(1, at),
    varintField(3, source),
    ...extra,
    ts(8, at + 200),
    stringField(12, ids.execution),
    messageField(20, [stringField(1, ids.trajectory), varintField(2, idx), stringField(4, ids.cascade)]),
    messageField(26, [messageField(1, [varintField(1, STEP_STATUS.DONE), ts(2, at + 200)])]),
  ]
}

function built(idx: number, type: number, meta: Field[], body: Field): AgyStep {
  return {
    idx,
    type,
    status: STEP_STATUS.DONE,
    payload: [varintField(1, type), varintField(4, STEP_STATUS.DONE), bytesField(5, encodeFields(meta)), body],
    meta,
    rest: {
      has_subtrajectory: 0,
      error_details: null,
      permissions: null,
      task_details: null,
      render_info: null,
      step_format: 0,
    },
  }
}

const callFields = (c: AgyCall): Field[] => [stringField(1, c.id), stringField(2, c.name), stringField(3, c.args)]

/** Media inline, as {1: mime, 2: bytes}: agy's own adds where it saved a copy (5), which its model does not need. */
const mediaField = (n: number, m: AgyMedia): Field => messageField(n, [stringField(1, m.mime), bytesField(2, m.bytes)])

/**
 * A user's message (USER_INPUT): the text, the text again as the message's one item, and its images
 * (19.9). Images without a text are written as agy 1.5.24 writes its own: no text and no item.
 */
export function userInputStep(
  idx: number,
  at: number,
  ids: StepIds,
  text: string,
  media: readonly AgyMedia[] = [],
): AgyStep {
  return built(
    idx,
    STEP.USER_INPUT,
    metaOf(idx, at, SOURCE.USER, ids),
    messageField(19, [
      ...(text || !media.length ? [stringField(2, text), messageField(3, [stringField(1, text)])] : []),
      ...media.map(m => mediaField(9, m)),
    ]),
  )
}

/** The model's answer (PLANNER_RESPONSE): its text and the tool calls it made, without thinking or signatures. */
export function plannerStep(idx: number, at: number, ids: StepIds, text: string, calls: readonly AgyCall[]): AgyStep {
  const body: Field[] = []
  if (text) body.push(stringField(1, text))
  for (const c of calls) body.push(messageField(7, callFields(c)))
  if (text) body.push(stringField(8, text))
  body.push(varintField(12, 2))
  return built(idx, STEP.PLANNER_RESPONSE, metaOf(idx, at, SOURCE.MODEL, ids), messageField(20, body))
}

/** The arguments of a call as a GENERIC step lists them: each top-level key, a string as it is, any other value as JSON. */
function argFields(args: string): Field[] {
  let input: unknown
  try {
    input = JSON.parse(args)
  } catch {
    return []
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  return Object.entries(input).map(([k, v]) =>
    messageField(1, [stringField(1, k), stringField(2, typeof v === 'string' ? v : JSON.stringify(v))]),
  )
}

/**
 * The result of a tool call (GENERIC): the call again in the metadata, its arguments, the output and
 * any images inline. An output with only images says what they are, as agy's own do.
 */
export function toolResultStep(
  idx: number,
  at: number,
  ids: StepIds,
  call: AgyCall,
  output: string,
  media: readonly AgyMedia[],
): AgyStep {
  const text = output || (media[0] ? `Showing binary file of type ${media[0].mime}` : '')
  const result = [stringField(1, text), ...media.map(m => mediaField(4, m))]
  return built(
    idx,
    STEP.GENERIC,
    metaOf(idx, at, SOURCE.MODEL, ids, [messageField(4, callFields(call))]),
    messageField(140, [...argFields(call.args), messageField(2, result)]),
  )
}

/** A note the harness gave the model (SYSTEM_MESSAGE): its text and where it came from. */
export function systemMessageStep(idx: number, at: number, ids: StepIds, text: string, source: string): AgyStep {
  return built(
    idx,
    STEP.SYSTEM_MESSAGE,
    metaOf(idx, at, SOURCE.SYSTEM, ids),
    messageField(114, [stringField(1, text), stringField(3, source)]),
  )
}

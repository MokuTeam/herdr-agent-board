// agy's side of the session log (#1108, #1116): the importer reads the steps of an agy conversation
// into events, the renderer writes the model's view of a log as the steps of a new conversation and
// the lines of its brain/<id>/.system_generated/logs/transcript.jsonl, which agy does not write for
// steps it did not run. Pure: the database and the files live with adapters/agy-conversation.ts.
//
// What reaches the model was read from gen_metadata, where agy keeps each request it sent: a user
// input with its images inline (#1120: mime and bytes are enough for agy's model to see one again), a
// response with its calls, each tool result with its images inline, and a checkpoint (agy's
// compaction: its summary replaces every step before it). System messages reach the model as well,
// wrapped as "<SYSTEM_MESSAGE>" text: the ones that carry work (a subagent's message, a background
// task's notice) become notes, the harness's own (hook output, reminders, plan mode) are left out
// and counted, as the target's harness gives its own. An error message is a note when agy showed it its
// model, else left out and counted; a call taken to the background gives the notice its model saw, and the
// task's output, which it did not see there, is counted (#1174).
import {
  type AgyCall,
  type AgyMedia,
  type AgyMediaFile,
  type AgyStep,
  type AgyStepRow,
  decodeStep,
  encodeStep,
  plannerStep,
  readStep,
  STEP_STATUS,
  type StepIds,
  stepWatermark,
  systemMessageStep,
  toolResultStep,
  userInputStep,
  watermarkIdx,
} from './agy-steps.ts'
import { translator } from './i18n/translator.ts'
import { imageSize } from './image-size.ts'
import {
  blobName,
  eventId,
  type ImportResult,
  leave,
  modelView,
  type Origin,
  type Part,
  RewoundError,
  type SessionEvent,
} from './session-log.ts'

export const AGY_PROVIDER = 'agy'

/** How a summary is written to agy: a user's message that says what it is (agy's own checkpoint step is not written). */
export const SUMMARY_PREFIX = '[Summary of the earlier conversation, carried over]\n'

/**
 * How much of a conversation agy shows its model, in agyViewSize's UTF-8 bytes. Measured on agy
 * 1.5.24 with its Gemini models (#1120): it shows about the last 1.49 MB of a conversation's steps,
 * each step counting the UTF-8 bytes of its text and about 86 more, a tool result as agy shows it
 * (AGY_TOOL_SHOWN), and leaves whole steps before that out without a word; its own checkpoint on a
 * later turn covers only what the model saw. The same turns in Russian (about 1.8 bytes a character)
 * kept 72 of 167 in view where the English ones kept 125: the budget is in bytes. Three shapes of
 * history gave that same budget, and this measure on English text checked it: 1,392,323 shown whole
 * (117 turns of 117), 1,475,648 whole, 1,511,358 without its first two turns of 127. This limit
 * keeps a margin under it.
 */
export const AGY_VIEW_LIMIT = 1_400_000

/** What each event counts on top of its text: the about 86 bytes a step counted (#1120), rounded up. */
const AGY_EVENT_COST = 90

/**
 * How much of one tool result agy shows its model (#1120, agy 1.5.24): its first 48 KiB, then a
 * notice "<truncated N bytes>"; the history's budget counts the result as shown, not whole (of 40
 * turns with a 100k result each, 29 were in view). A user's or an assistant's text is not cut.
 */
export const AGY_TOOL_SHOWN = 49_152

/** What agy's notice after a tool result it cut counts, about. */
const AGY_TOOL_NOTICE = 30

/**
 * What an image costs agy's budget (#1120, measured on agy 1.5.24 with its Gemini models, asking
 * the model which turns it saw of synthetic conversations of 100 to 250 turns with one image a
 * turn): its pixels, not its file's bytes, width x height / AGY_IMAGE_PIXELS and at least
 * AGY_IMAGE_MIN. Measured: 100x100 (a 3.5 KB and a 30 KB file) and 500x500, 3.3k to 3.4k each;
 * 1000x1000, 3.9k to 4.0k; 2000x1000, 7.9k to 8.1k; 2000x2000, 15.9k to 16.4k; 3000x3000, written
 * unscaled as the board writes it, 35.2k to 36.6k. The same for an image in a user's message and in
 * a tool result, on top of a tool result's text (AGY_TOOL_SHOWN is about text only). In 45 real
 * Claude Code views: 50 images in 10 views, all in tool results, 31 PNG and 19 JPEG, the largest
 * side 1920; by this rule the heaviest view carries 49k of images. The other formats Claude Code's
 * logs can hold count the same (agy 1.5.25, gemini-4-hydrogen-low, 2000x1000 and 2000x2000 a turn,
 * 174 and 90 turns in view as for PNG): JPEG, GIF and WebP (lossy, lossless, extended with alpha),
 * an animated GIF or WebP by its canvas, not by its frames. Its model sees each of them, in a tool
 * result and in a user's message.
 */
const AGY_IMAGE_MIN = 3_400
const AGY_IMAGE_PIXELS = 250

/**
 * The pixels an image counts when its size cannot be read: a header cut short or broken, a format
 * other than the four core/image-size.ts reads (a blob that is not there is counted so too, and
 * agyViewSize names it: a move refuses it). shortcut: 2000 x 2000, so such an image larger than 2000
 * a side is undercounted; Claude Code's logs hold no other format, an agy conversation's media may:
 * read its header if one turns up in a log.
 */
const AGY_IMAGE_UNREAD = 2000 * 2000

/** What one image costs agy's budget, by the size in its header (core/image-size.ts). */
export function agyImageCost(bytes: Uint8Array | undefined): number {
  const size = bytes ? imageSize(bytes) : null
  const pixels = size ? size.width * size.height : AGY_IMAGE_UNREAD
  return Math.max(AGY_IMAGE_MIN, Math.ceil(pixels / AGY_IMAGE_PIXELS))
}

/**
 * The UTF-8 bytes of `s`, as an encoder writes it, counted over its code units without a copy: 1,
 * 2 or 3 for a unit, 4 for a surrogate pair, 3 for a lone surrogate (written as U+FFFD).
 */
export function utf8Bytes(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

/**
 * What a move hands agy of a log, as agy counts it (AGY_VIEW_LIMIT): over the model's view, the
 * UTF-8 bytes of each event's text as the renderer writes it (a user's and a tool result's text
 * parts, an assistant's text with its calls' names and inputs as JSON, a summary after its
 * SUMMARY_PREFIX, a note in its system wrapper), a tool result's at most AGY_TOOL_SHOWN and its
 * notice, each image by its pixels (agyImageCost, its bytes from `blob` as renderAgy takes them),
 * and AGY_EVENT_COST each. It also counts what the renderer does not write, which errs to the
 * refusing side: a tool result without its call, an empty assistant event, a user's image (a
 * user's message of images only is not written at all). `toolsCut`: how many tool results in the
 * view agy shows cut. `missing`: the first image of the view whose bytes `blob` does not give,
 * which the renderer cannot write.
 */
export function agyViewSize(
  events: readonly SessionEvent[],
  blob: AgyRenderOptions['blob'],
): { bytes: number; toolsCut: number; missing?: string } {
  let n = 0
  let toolsCut = 0
  let missing: string | undefined
  for (const e of modelView(events)) {
    n += AGY_EVENT_COST
    if (e.kind === 'user' || e.kind === 'tool_result') {
      let text = 0
      for (const p of e.parts)
        if (p.type === 'text') text += utf8Bytes(p.text)
        else {
          const bytes = blob(p.blob)
          if (!bytes) missing ??= p.blob
          n += agyImageCost(bytes)
        }
      if (e.kind === 'tool_result' && text > AGY_TOOL_SHOWN) {
        text = AGY_TOOL_SHOWN + AGY_TOOL_NOTICE
        toolsCut++
      }
      n += text
    } else if (e.kind === 'assistant') {
      n += utf8Bytes(e.text)
      for (const c of e.calls) n += utf8Bytes(c.name) + utf8Bytes(JSON.stringify(c.input) ?? '')
    } else if (e.kind === 'summary') n += utf8Bytes(SUMMARY_PREFIX) + utf8Bytes(e.text)
    else n += NOTE_WRAP_BYTES + utf8Bytes(e.text)
  }
  return { bytes: n, toolsCut, ...(missing !== undefined && { missing }) }
}

/** System message sources that are the harness's own context: dropped and counted. Any other source is a note. */
const HARNESS_SOURCE = /^(|hook_.*|plan_mode_.*|work_efficiently_reminder)$/

/** The source a note gets in agy when it has none. */
const NOTE_SOURCE = 'note'

const SYSTEM_WRAP =
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n'

/** A note as agy shows it its model, and as the renderer writes it in the transcript. */
const noteContent = (text: string): string => `${SYSTEM_WRAP}<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>`

/** What a note's wrapper counts in agyViewSize, besides its text. */
const NOTE_WRAP_BYTES = utf8Bytes(noteContent(''))

const iso = (ms: number): string => new Date(ms).toISOString()

/** The furthest a Date reaches from 1970, in ms: a step's time beyond it is counted and the time before it kept. */
const MAX_DATE_MS = 8.64e15

/**
 * Why an image agy keeps in a file is not carried (switch.image.*): the file is gone, of another size
 * than the step says, no image, over a limit alone or with the others, not agy's own plain file, not
 * readable, or not named at all.
 */
export type LostImageWhy = 'gone' | 'size' | 'notImage' | 'large' | 'total' | 'place' | 'unread' | 'noFile'

/** Gives the image of a file a step names, its type by its own bytes, or why it cannot be carried (adapters/agy-images.ts). */
export type ReadAgyImage = (file: AgyMediaFile) => { mime: string; bytes: Uint8Array } | LostImageWhy

const en = translator('en')

/** What stands in the conversation where an image was that is not carried. */
const lostImage = (name: string, why: LostImageWhy): Part => ({
  type: 'text',
  text: `[Image not carried over: ${name}, ${en(`switch.image.${why}`)}]`,
  lost: { name, why },
})

/** The statuses agy 1.5.24 leaves steps in at rest (done, 5, canceled, error, 8); 2 is running, any other is taken as not settled. */
const SETTLED: ReadonlySet<number> = new Set([STEP_STATUS.DONE, 5, STEP_STATUS.CANCELED, STEP_STATUS.ERROR, 8])

/**
 * The events of an agy conversation's steps after `since` (a watermark this module gave), with the
 * images they name and counts of what was left out. Throws RewoundError when the step `since` names
 * is gone or changed. An unknown step type, a field the codec does not know or a step that cannot be
 * read is counted ('unknown_step:<type>', 'unknown_field:<path>', 'unreadable_step'), never thrown:
 * the gate is what refuses them. A step not settled (a response being written, a call under way) is
 * not read and is counted ('unsettled_step:<type>:<status>'); the steps after it are read, and `upTo`
 * names the last settled step, so a step that settles later is not taken for a rewind. The board moves
 * a session only while agy is idle with no background task running, so a step not settled then is
 * one agy died in. An image agy keeps in a file (#1475) comes from `image`, the newest first, so that
 * what a limit leaves out is the oldest; one that cannot be carried is a text in its place that says so
 * (Part.lost), never a refusal: its file will not come back, and the session could never move again.
 */
export function importAgy(
  session: string,
  rows: readonly AgyStepRow[],
  since: string | null,
  image: ReadAgyImage = () => 'unread',
): ImportResult {
  const ordered = [...rows].sort((a, b) => a.idx - b.idx)
  let start = 0
  if (since !== null) {
    const idx = watermarkIdx(since)
    if (idx === null) throw new Error(`not an agy watermark: ${since}`)
    const at = ordered.findIndex(r => r.idx === idx)
    const row = ordered[at]
    if (!row || stepWatermark(row) !== since) throw new RewoundError(since)
    start = at + 1
  }
  const events: SessionEvent[] = []
  const blobs = new Map<string, Uint8Array>()
  const left: Record<string, number> = {}
  const imagePart = (mime: string, bytes: Uint8Array): Part => {
    const blob = blobName(bytes)
    blobs.set(blob, bytes)
    return { type: 'image', mime, blob }
  }
  /** The images kept in files, each with its place in its event's parts: read once the steps are. */
  const files: { parts: Part[]; at: number; file: AgyMediaFile }[] = []
  /** Adds the images of a step to its parts; inline media without a mime type is counted. */
  const addImages = (parts: Part[], media: readonly AgyMedia[]): void => {
    for (const m of media) {
      if (m.file) {
        files.push({ parts, at: parts.length, file: m.file })
        parts.push(lostImage(m.file.name, 'noFile'))
      } else if (!m.mime) leave(left, 'media_without_mime')
      else parts.push(imagePart(m.mime, m.bytes))
    }
  }
  let lastAt = 0
  let last: AgyStepRow | undefined
  for (const row of ordered.slice(start)) {
    if (!SETTLED.has(row.status)) {
      // shortcut: a step that settles after a later step was read stays out of every later import of
      // this conversation (counted here once); a move happens only while agy is idle, when it is a dead step.
      leave(left, `unsettled_step:${row.step_type}:${row.status}`)
      continue
    }
    last = row
    let view: ReturnType<typeof readStep>
    try {
      view = readStep(decodeStep(row))
    } catch {
      leave(left, 'unreadable_step')
      continue
    }
    for (const path of view.unknown) leave(left, `unknown_field:${path}`)
    if (view.at !== null) {
      if (Math.abs(view.at) <= MAX_DATE_MS) lastAt = view.at
      else leave(left, 'bad_timestamp')
    }
    const origin: Origin = { provider: AGY_PROVIDER, session, ref: String(row.idx) }
    const base = { id: eventId(origin), at: iso(lastAt), origin }
    const c = view.content
    const done = row.status === STEP_STATUS.DONE
    const skip = () => leave(left, `step_status:${row.step_type}:${row.status}`)
    switch (c.kind) {
      case 'user': {
        if (!done) {
          skip()
          break
        }
        for (const item of c.left) leave(left, item)
        // A carried summary is the first step, where renderAgy writes it; later the prefix is the user's own text.
        if (row.idx === 0 && !c.media.length && c.text.startsWith(SUMMARY_PREFIX)) {
          events.push({ ...base, kind: 'summary', text: c.text.slice(SUMMARY_PREFIX.length) })
          break
        }
        const parts: Part[] = c.text ? [{ type: 'text', text: c.text }] : []
        addImages(parts, c.media)
        if (parts.length) events.push({ ...base, kind: 'user', parts })
        else leave(left, 'empty_user_input')
        break
      }
      case 'planner': {
        if (!done && row.status !== STEP_STATUS.CANCELED) {
          skip()
          break
        }
        if (c.thinking) leave(left, 'thinking')
        if (c.signatures) leave(left, 'thought_signature', c.signatures)
        // The store takes a call only with an id, a result only with its call's id.
        const calls = c.calls.filter(k => k.id)
        if (calls.length < c.calls.length) leave(left, 'call_without_id', c.calls.length - calls.length)
        if (c.text || calls.length)
          events.push({
            ...base,
            kind: 'assistant',
            text: c.text,
            calls: calls.map(k => ({ id: k.id, name: k.name, input: inputOf(k.args) })),
          })
        else if (!c.calls.length) leave(left, 'empty_response')
        break
      }
      case 'tool': {
        if (!done && row.status !== STEP_STATUS.CANCELED && row.status !== STEP_STATUS.ERROR) {
          skip()
          break
        }
        if (!c.call.id) {
          leave(left, 'tool_result_without_call')
          break
        }
        if (c.notice !== undefined) {
          if (c.output || c.error || c.media.length) leave(left, 'background_task_output')
          events.push({ ...base, kind: 'tool_result', call: c.call.id, parts: [{ type: 'text', text: c.notice }] })
          break
        }
        const parts: Part[] = []
        // A failed call's error text is what the model was given when there is no output (all 43 such steps checked).
        const text = c.error && !c.output.includes(c.error) ? [c.output, c.error].filter(Boolean).join('\n') : c.output
        if (text) parts.push({ type: 'text', text })
        addImages(parts, c.media)
        events.push({ ...base, kind: 'tool_result', call: c.call.id, parts, ...(!done && { error: true }) })
        break
      }
      case 'system':
        if (!done) skip()
        else if (HARNESS_SOURCE.test(c.source)) leave(left, `system_message:${c.source || '(none)'}`)
        else events.push({ ...base, kind: 'note', text: c.text, source: c.source })
        break
      case 'checkpoint':
        if (done) events.push({ ...base, kind: 'summary', text: c.text })
        else skip()
        break
      case 'error':
        if (done && c.shown) events.push({ ...base, kind: 'note', text: c.shown, source: 'error_message' })
        else leave(left, 'error_message')
        break
      case 'unknown':
        leave(left, `unknown_step:${row.step_type}`)
        break
    }
  }
  for (const { parts, at, file } of files.reverse()) {
    if (!file.uri) continue
    const got = image(file)
    parts[at] = typeof got === 'string' ? lostImage(file.name, got) : imagePart(got.mime, got.bytes)
  }
  return { events, blobs, upTo: last ? stepWatermark(last) : since, left }
}

/** A call's input from agy's JSON text: the parsed value, the text itself when it is not JSON, {} when empty. */
function inputOf(args: string): unknown {
  if (!args) return {}
  try {
    return JSON.parse(args)
  } catch {
    return args
  }
}

export interface AgyRenderOptions extends StepIds {
  /** The bytes of a blob an image names. */
  blob: (name: string) => Uint8Array | undefined
}

/** A conversation to write: its step rows, the lines of its transcript.jsonl, the watermark of its last step, and what could not be written. */
export interface AgyRender {
  rows: AgyStepRow[]
  transcript: string[]
  upTo: string | null
  left: Record<string, number>
}

const textOfParts = (parts: readonly Part[]): string =>
  parts
    .filter(p => p.type === 'text')
    .map(p => p.text)
    .join('\n')

const createdAt = (ms: number): string => iso(ms).replace(/\.\d+Z$/, 'Z')

/**
 * The model's view of `events` as the steps of a new agy conversation (ids in `opts`), one step per
 * event, with its transcript.jsonl lines. A tool call keeps its name, id and input; thinking is not
 * there to write. Times are the events' own, kept in order. A user's message is written as agy keeps
 * one: a text with its images after it (19.9, mime and bytes inline, what agy's model is given), so the
 * text parts are joined in order and the images follow; an image a text came after has moved, and is
 * counted ('user_image_before_text'). An image is written as it is, while agy scales its own to 2000
 * pixels a side, so a larger image from another agent goes in unscaled. Left out and counted: a tool
 * result whose call is not in the view
 * ('orphan_result'), an assistant event with neither text nor calls ('empty_assistant'), the error flag
 * of a tool result ('error_flag'). Throws when an image's blob is missing. The same events and options
 * give the same bytes.
 */
export function renderAgy(events: readonly SessionEvent[], opts: AgyRenderOptions): AgyRender {
  const steps: AgyStep[] = []
  const transcript: string[] = []
  const left: Record<string, number> = {}
  const calls = new Map<string, AgyCall>()
  /** The images of an event's parts, inline, in order; a blob not in the log throws. */
  const mediaOfParts = (ev: { id: string; parts: readonly Part[] }): AgyMedia[] => {
    const media: AgyMedia[] = []
    for (const p of ev.parts) {
      if (p.type !== 'image') continue
      const bytes = opts.blob(p.blob)
      if (!bytes) throw new Error(`the image ${p.blob} of ${ev.id} is not in the log's blobs`)
      media.push({ mime: p.mime, bytes })
    }
    return media
  }
  let prev = Number.NEGATIVE_INFINITY
  const put = (step: AgyStep, at: number, source: string, type: string, rest: Record<string, unknown>) => {
    steps.push(step)
    transcript.push(
      JSON.stringify({ step_index: step.idx, source, type, status: 'DONE', created_at: createdAt(at), ...rest }),
    )
  }
  for (const ev of modelView(events)) {
    const idx = steps.length
    const t = Date.parse(ev.at)
    const next = Number.isFinite(prev) ? prev + 1 : 0
    const at = Number.isFinite(t) ? Math.max(t, next) : next
    switch (ev.kind) {
      case 'user': {
        const text = textOfParts(ev.parts)
        const media = mediaOfParts(ev)
        if (!text && !media.length) continue
        // agy keeps one text and the images after it: an image a text followed has moved.
        const moved = ev.parts.filter(
          (p, i) => p.type === 'image' && ev.parts.slice(i + 1).some(q => q.type === 'text' && q.text),
        ).length
        if (moved) leave(left, 'user_image_before_text', moved)
        put(userInputStep(idx, at, opts, text, media), at, 'USER_EXPLICIT', 'USER_INPUT', userContent(text))
        break
      }
      case 'summary': {
        const text = SUMMARY_PREFIX + ev.text
        put(userInputStep(idx, at, opts, text), at, 'USER_EXPLICIT', 'USER_INPUT', userContent(text))
        break
      }
      case 'assistant': {
        if (!ev.text && !ev.calls.length) {
          leave(left, 'empty_assistant')
          continue
        }
        const agyCalls = ev.calls.map(k => ({ id: k.id, name: k.name, args: JSON.stringify(k.input ?? {}) }))
        for (const k of agyCalls) calls.set(k.id, k)
        put(plannerStep(idx, at, opts, ev.text, agyCalls), at, 'MODEL', 'PLANNER_RESPONSE', {
          ...(ev.model && { model: ev.model }),
          ...(ev.text && { content: ev.text }),
          ...(ev.calls.length && { tool_calls: ev.calls.map(k => ({ name: k.name, args: k.input ?? {} })) }),
        })
        break
      }
      case 'tool_result': {
        const call = calls.get(ev.call)
        if (!call) {
          leave(left, 'orphan_result')
          continue
        }
        if (ev.error) leave(left, 'error_flag')
        const output = textOfParts(ev.parts)
        put(toolResultStep(idx, at, opts, call, output, mediaOfParts(ev)), at, 'MODEL', 'GENERIC', { content: output })
        break
      }
      case 'note':
        put(systemMessageStep(idx, at, opts, ev.text, ev.source || NOTE_SOURCE), at, 'SYSTEM', 'SYSTEM_MESSAGE', {
          content: noteContent(ev.text),
        })
        break
    }
    prev = at
  }
  const rows = steps.map(encodeStep)
  const last = rows[rows.length - 1]
  return { rows, transcript, upTo: last ? stepWatermark(last) : null, left }
}

const userContent = (text: string): Record<string, unknown> => ({ content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })

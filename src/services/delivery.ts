// Whether a prompt the board typed really reached its session (#311).
//
// Three reminders sent to a session whose pane held an open dialog went nowhere, and every sender
// was told they had gone out: `herdr agent prompt` answers ok as soon as the terminal took the
// keys, whatever the program behind them made of them. So a sender does not stop at that answer.
// It looks at the pane before typing — a dialog over the input box is waited out and the prompt
// repeated, never typed into — and at the session's own record after typing, where the user's
// message stands as soon as the session takes it. A record that never showed the text brings the
// prompt back reported as not delivered, named by its session and by its first words.
//
// One helper, deliverPrompt below, and every board sender goes through it: the page's message,
// `board send`, the scheduler's reminders and `board send --now` all type inside send() of
// services/actions.ts. A Codex reminder keeps its stronger journal receipt (services/codex-delivery.ts).

import { open, stat } from 'node:fs/promises'
import { agentGet, type HerdrAgent, herdr, herdrText } from '../adapters/herdr.ts'
import { knobMs, pause } from '../adapters/pacing.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { CODEX_AGENT, codexUserEcho } from '../core/codex.ts'
import { agyDraft } from '../core/dialogs/agy-dialogs.ts'
import { codexDraft } from '../core/dialogs/codex-input.ts'
import { inputDraft } from '../core/dialogs/input-box.ts'
import { piDraft } from '../core/dialogs/pi-dialogs.ts'
import { t } from '../core/lang.ts'
import { isPiSessionFile, PI_AGENT } from '../core/pi.ts'
import { userText } from '../core/transcript.ts'
import type { Item } from '../core/types.ts'
import type { ActionResult } from './actions.ts'
import type { Deps } from './deps.ts'

/** How long an open dialog is waited out before the prompt is refused (BOARD_DIALOG_WAIT_MS). */
const DIALOG_MS = 5_000
/** How long the record is read for the text after typing (BOARD_DELIVERY_MS): the 20 s asked for. */
const DELIVERY_MS = 20_000
/** How often either wait looks again. */
const POLL_MS = 250
/** How far back a session's record is read: the prompt stands at its end, nothing older is wanted. */
const TAIL_BYTES = 256 * 1024

/** An open dialog is waited out this long before the prompt is refused; a test sets the knob. */
export function dialogWaitMs(): number {
  return knobMs('BOARD_DIALOG_WAIT_MS', DIALOG_MS)
}

/** The text is looked for in the record this long; BOARD_DELIVERY_MS=0 leaves a send unconfirmed. */
export function deliveryWaitMs(): number {
  return process.env.BOARD_DELIVERY_MS === '0' ? 0 : knobMs('BOARD_DELIVERY_MS', DELIVERY_MS)
}

/** What sits where the text would go: an empty input box, one holding the user's own text, a dialog. */
export type BoxState = 'box' | 'draft' | 'dialog' | 'unknown'

const boxOf: Record<string, (screen: unknown) => string | null> = {
  claude: inputDraft,
  [PI_AGENT]: piDraft,
  [AGY_AGENT]: agyDraft,
  [CODEX_AGENT]: codexDraft,
}

/**
 * What the pane's screen shows where the text would go. A screen of a kind the board cannot read,
 * or none at all, is `unknown`: the caller types into it as it did before and claims nothing.
 */
export function boxState(screen: unknown, kind: string | null): BoxState {
  const read = kind ? boxOf[kind] : undefined
  if (!read || screen === null || screen === undefined) return 'unknown'
  const draft = read(screen)
  if (draft === null) return 'dialog'
  return draft === '' ? 'box' : 'draft'
}

/** The first words of a prompt, as the report about it names it. */
export function promptWords(text: string, words = 6): string {
  const list = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
  return list.length <= words ? list.join(' ') : `${list.slice(0, words).join(' ')}…`
}

/**
 * Whether a line of a session's record is its user typing this text. Whitespace is collapsed, and a
 * line carrying the text at either end counts: a session sets its own notes around what it is sent,
 * and a terminal wraps what it shows.
 */
export function lineSaid(line: string, kind: string | null, text: string): boolean {
  if (!line.trim()) return false
  if (kind === CODEX_AGENT) return codexUserEcho(line, text)
  const said = saidText(line)
  if (!said) return false
  const flat = (value: string): string => value.replace(/\s+/g, ' ').trim()
  const want = flat(text)
  const got = flat(said)
  return !!want && (got === want || got.startsWith(want) || got.endsWith(want))
}

/** What a Claude or pi record line credits its user with typing; '' when it credits nobody. */
function saidText(line: string): string {
  let record: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(line)
    record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return ''
  }
  if (!record) return ''
  const message = asRecord(record.message)
  const queued = asRecord(record.attachment)
  // A prompt sent while Claude worked stands in its record as a command queued into the running turn.
  if (queued?.type === 'queued_command') return userText(queued.prompt, [])
  if (record.type !== 'user' && message?.role !== 'user') return ''
  return userText(message?.content ?? record.content, [])
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/** Whether the board reads a session's record back, so a prompt sent into it can be proved there. */
export function confirmable(kind: string | null, agent?: string): boolean {
  const name = kind ?? agent ?? null
  return name === 'claude' || name === PI_AGENT || name === CODEX_AGENT
}

/** The record a session writes for itself, as its board card has it; null when the board reads none. */
export function recordFile(deps: Deps, item: Item, kind: string | null): string | null {
  const session = item.session ?? null
  if (kind === PI_AGENT || isPiSessionFile(session))
    return isPiSessionFile(session) ? session : (item.transcript ?? null)
  if (kind === CODEX_AGENT || item.agent === CODEX_AGENT) return deps.codex.transcriptPath(session)
  if (kind === AGY_AGENT || item.agent === AGY_AGENT) return deps.agy.transcriptPath(session)
  if (item.transcript) return item.transcript
  if (!session) return null
  return deps.claude.transcriptPath(session, item.cwd) ?? null
}

/** How far the record had grown; -1 when there is none, or it cannot be read. */
async function sizeOf(file: string | null): Promise<number> {
  if (!file) return -1
  try {
    const info = await stat(file)
    return info.isFile() ? info.size : -1
  } catch {
    return -1
  }
}

/**
 * What the record holds from `from` bytes on: only whole lines of it, since a prompt is proved line
 * by line. A record that shrank (a new file under the same name) is read from its own tail instead.
 */
async function tailFrom(file: string, from: number): Promise<string | null> {
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    const start = info.size < from ? 0 : Math.max(from, Math.max(0, info.size - TAIL_BYTES))
    const handle = await open(file, 'r')
    try {
      // A record written line by line ends each line with \n: the byte before tells us whether
      // `start` falls on a line's first one or inside a line whose head we cannot read.
      const boundary = Buffer.alloc(1)
      if (start > 0) await handle.read(boundary, 0, 1, start - 1)
      const buffer = Buffer.alloc(info.size - start)
      await handle.read(buffer, 0, buffer.length, start)
      let content = buffer.toString('utf8')
      if (start > 0 && boundary[0] !== 0x0a) {
        const cut = content.indexOf('\n')
        content = cut < 0 ? '' : content.slice(cut + 1)
      }
      return content
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** What the sender looks at around the typing; a test brings its own pane and its own record. */
export interface DeliveryIo {
  /** herdr's agent in the pane; null when herdr does not answer. */
  agent(pane: string): Promise<HerdrAgent | null>
  /** the pane's screen with its colours; null when herdr cannot give it. */
  screen(pane: string): Promise<string | null>
  /** types the text into the pane as one prompt. */
  prompt(pane: string, text: string): Promise<void>
  /** how far the session's own record had grown, for a send that can be proved in it; -1: it cannot. */
  mark(item: Item, kind: string | null): Promise<number>
  /** whether the record shows the text in what it grew by since `from`; null: nothing to read. */
  said(item: Item, kind: string | null, text: string, from: number): Promise<boolean | null>
  /** how long a dialog is waited out, and how long the typed text is looked for. */
  waitMs: { dialog: number; delivery: number }
  /** the wait between looks. */
  pause(ms: number): Promise<void>
}

/** What the pane showed before the typing: the box, and the screen it was read from. */
export interface PaneLook {
  box: BoxState
  screen?: string | null
  agent?: HerdrAgent | null
}

/** The io of the board itself: herdr for the pane, the session's own file for its record. */
export const boardIo = (deps: Deps): DeliveryIo => ({
  agent: pane => agentGet(pane).catch(() => null),
  screen: pane => herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 10_000).catch(() => null),
  prompt: (pane, text) => herdr(['agent', 'prompt', pane, /^-/.test(text) ? ` ${text}` : text]),
  mark: async (item, kind) => (confirmable(kind, item.agent) ? sizeOf(recordFile(deps, item, kind)) : -1),
  said: async (item, kind, text, from) => {
    if (!confirmable(kind, item.agent)) return null
    const file = recordFile(deps, item, kind)
    if (!file || from < 0) return null
    const tail = await tailFrom(file, from)
    if (tail === null) return null
    return tail.split('\n').some(line => lineSaid(line, kind, text))
  },
  waitMs: { dialog: dialogWaitMs(), delivery: deliveryWaitMs() },
  pause,
})

/**
 * The board's one delivery of a prompt into a live session (#311). The text is typed, and the
 * session's own record is read for it: what the record never shows comes back reported as not
 * delivered, never kept quiet. A dialog that stood over the input box, seen before the typing or
 * found by the proof missing it, is waited out and the prompt is typed again once.
 *
 * `look` is what the caller saw in the pane just now (send() reads a Claude screen anyway to refuse
 * a dialog, and a pi one to refuse a draft), so one send never reads the same screen twice.
 * `draft` asks that a box holding the user's own unsent text be refused too, as a scheduled
 * reminder does. A session whose record the board cannot read is typed into and reported as sent:
 * the board says nothing about what it cannot see.
 */
export async function deliverPrompt(
  io: DeliveryIo,
  item: Item,
  pane: string,
  text: string,
  kind: string | null,
  { look = { box: 'unknown' }, draft = false }: { look?: PaneLook; draft?: boolean } = {},
): Promise<ActionResult> {
  const name = item.name
  const typed = /^-/.test(text) ? ` ${text}` : text
  // A box holding the user's own half-written text is not pressed Enter to by a scheduled send.
  if (look.box === 'draft' && draft) return { ok: false, busy: true, draft: true, error: t('err.draft', { name }) }
  // 1. A dialog the caller saw over the box: the prompt waits for the box, it is never typed into it.
  if (look.box === 'dialog' && !(await closedBox(io, pane, kind, item.session)))
    return { ok: false, busy: true, dialog: true, error: t('err.blocked', { name }) }

  // 2. Typed. Only what the session writes after this moment of its record proves the send: the same
  // words may stand in it from an earlier day, and a repeating reminder sends them again each time.
  const from = await io.mark(item, kind)
  await io.prompt(pane, typed)

  // 3. Proved in the session's own record.
  if ((await proved(io, item, kind, text, from)) !== false) return { ok: true }

  // 4. Not there, and a dialog has the pane: it ate the text. Wait it out, and send it once more.
  if (await openDialog(io, pane, kind, item.session)) {
    if (await closedBox(io, pane, kind, item.session)) {
      await io.prompt(pane, typed)
      if ((await proved(io, item, kind, text, from)) !== false) return { ok: true }
    }
    return {
      ok: false,
      busy: true,
      dialog: true,
      undelivered: true,
      error: t('err.notDeliveredDialog', { name, words: promptWords(text) }),
    }
  }
  return { ok: false, undelivered: true, error: t('err.notDelivered', { name, words: promptWords(text) }) }
}

/** Whether the text the session was sent stands in its record: false only when it was proved missing. */
async function proved(
  io: DeliveryIo,
  item: Item,
  kind: string | null,
  text: string,
  from: number,
): Promise<boolean | null> {
  if (!io.waitMs.delivery || from < 0) return null
  const stop = Date.now() + io.waitMs.delivery
  for (;;) {
    const said = await io.said(item, kind, text, from)
    if (said === null || said) return said
    if (Date.now() >= stop) return false
    await io.pause(POLL_MS)
  }
}

/** A dialog over the pane's input box, as it stands right now (herdr's own word counts with it). */
async function openDialog(io: DeliveryIo, pane: string, kind: string | null, session: string | null): Promise<boolean> {
  const agent = await io.agent(pane)
  // A pane that moved to another session has nothing to wait for here; herdr names a session late
  // after a wake, so only the name it did give counts against it.
  if (agent?.session && session && agent.session !== session) return false
  return boxState(await io.screen(pane), kind) === 'dialog'
}

/**
 * A dialog over the input box is waited out this long (`BOARD_DIALOG_WAIT_MS`), the pane read again
 * each turn: true when it closed and the box stands free, false while the dialog holds it, or when
 * the session left the pane meanwhile.
 */
async function closedBox(io: DeliveryIo, pane: string, kind: string | null, session: string | null): Promise<boolean> {
  const until = Date.now() + io.waitMs.dialog
  for (;;) {
    const agent = await io.agent(pane)
    // Another session in the pane: the prompt has nowhere the board owns to go.
    if (agent?.session && session && agent.session !== session) return false
    if (agent?.status !== 'blocked' && boxState(await io.screen(pane), kind) === 'box') return true
    if (Date.now() >= until) return false
    await io.pause(POLL_MS)
  }
}

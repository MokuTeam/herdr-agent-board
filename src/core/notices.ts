// Turns that reach a session as a prompt but were not typed by a person: Claude Code's
// <task-notification> when a background command, agent, monitor or workflow reports back, and
// the board's own reminders and MokuPilot call results (core/schedule-rules.ts promptOf). The
// detail view shows them as a line of their own, and they never count as the user answering.

import { fromFirstWords } from './paste.ts'

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

// Claude Code escapes <, > and & inside the tags; &amp; last, so "&amp;lt;" stays "&lt;".
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" }
const unescapeTags = (s: string): string =>
  s.replace(/&(lt|gt|quot|apos|#39);/g, (m, e: string) => ENTITIES[e] ?? m).replace(/&amp;/g, '&')

function tag(text: string, name: string): string {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)
  return m ? unescapeTags((m[1] ?? '').trim()) : ''
}

export type TaskKind = 'command' | 'agent' | 'monitor' | 'workflow' | 'mcp' | 'task'

// What reported back, by its summary.
const KINDS: [TaskKind, RegExp][] = [
  ['command', /^Background (?:shell )?command\b/],
  ['agent', /^(?:Background )?agents?\b|^\d+ background agents\b|\bbackground agent "/i],
  ['monitor', /^Monitor\b/],
  ['workflow', /^(?:Dynamic )?workflow\b/i],
  ['mcp', /^MCP task\b/],
]

// How a summary usually ends after the task's name; anything else is worth showing (a reason, a limit).
const PLAIN_END =
  /^(?:finished|completed(?: \(exit code -?\d+\))?|failed(?: with exit code -?\d+)?|stream ended|was stopped)\.?$/

/** A background task reporting back (see taskNotice). */
export interface TaskNotice {
  kind: TaskKind
  /** completed | failed | killed | stopped | event (a monitor's new lines) */
  status: string
  /** The task's own description, as quoted in the summary ('' when it has none). */
  name: string
  /** A command's exit code, or null. */
  exit: number | null
  summary: string
  /** What the summary says beyond the usual ending: why it failed, a turn limit. */
  note: string
  /** An agent's final report or a monitor's event lines, whole (the thread's budget counts them, #187). */
  detail: string
  /** The task's output file. */
  file: string
  /** The task's id: a monitor or a resumed agent reports again under the same one. */
  id: string
}

/** A reminder the board typed in (see reminderNotice). */
export interface ReminderNotice {
  kind: 'reminder' | 'schedule'
  status: 'event'
  /** The reminder's text. */
  name: string
  /** The session that set it, '' for the session itself. */
  from: string
  cron: string
  note: string
}

/** A MokuPilot call's results, call-start, or call-end notice the board typed in (see callNotice). */
export interface CallNotice {
  kind: 'call'
  start?: true
  end?: true
  status: 'event'
  /** The report's, meeting's, or end notice's title (its first line). */
  name: string
  note: string
  /** The report or call notice body, without the closing note. */
  detail: string
}

/**
 * A compaction in the conversation (#378): its compact_boundary line, with Claude Code's own counts
 * before and after it.
 */
export interface CompactNotice {
  kind: 'compact'
  status: 'event'
  name: ''
  note: ''
  detail: ''
  /** manual (a /compact) or auto (Claude Code's own); '' when not said. */
  trigger: string
  pre: number | null
  post: number | null
}

export type Notice = TaskNotice | ReminderNotice | CallNotice | CompactNotice

/** A board reminder, not a background task. */
export const isReminder = (n: Notice): n is ReminderNotice => n.kind === 'reminder' || n.kind === 'schedule'

/** A MokuPilot call's results. */
export const isCall = (n: Notice): n is CallNotice => n.kind === 'call'

/** A compaction (#378). */
export const isCompact = (n: Notice): n is CompactNotice => n.kind === 'compact'

/** A background task reporting back: neither the board's reminder, a call's results nor a compaction. */
export const isTask = (n: Notice): n is TaskNotice => !isReminder(n) && !isCall(n) && !isCompact(n)

/** A compact_boundary line's notice (#378), or null for any other line or a subagent's own. */
export function compactNotice(o: Record<string, unknown> | null | undefined): CompactNotice | null {
  if (o?.type !== 'system' || o.subtype !== 'compact_boundary' || o.isSidechain) return null
  const meta =
    typeof o.compactMetadata === 'object' && o.compactMetadata ? (o.compactMetadata as Record<string, unknown>) : {}
  const count = (v: unknown): number | null => (typeof v === 'number' && v > 0 ? v : null)
  const trigger = typeof meta.trigger === 'string' ? meta.trigger.slice(0, 20) : ''
  return {
    kind: 'compact',
    status: 'event',
    name: '',
    note: '',
    detail: '',
    trigger,
    pre: count(meta.preTokens),
    post: count(meta.postTokens),
  }
}

/**
 * A task notification as { kind, status, name, exit, summary, note, detail, file, id }, or null
 * when the text is not one or says nothing.
 *   kind     command | agent | monitor | workflow | mcp | task
 *   status   completed | failed | killed | stopped | event (a monitor's new lines)
 *   name     the task's own description, as quoted in the summary ('' when it has none)
 *   exit     a command's exit code, or null
 *   note     what the summary says beyond the usual ending: why it failed, a turn limit
 *   detail   an agent's final report or a monitor's event lines, whole
 *   file     the task's output file
 *   id       the task's id: a monitor or a resumed agent reports again under the same one
 */
export function taskNotice(text: unknown): TaskNotice | null {
  const t = String(text ?? '').trim()
  if (!t.startsWith('<task-notification>')) return null
  const summary = tag(t, 'summary')
  if (!summary) return null // nothing to show
  const kind = KINDS.find(([, re]) => re.test(summary))?.[0] ?? 'task'
  const event = tag(t, 'event')
  const status = tag(t, 'status') || (event ? 'event' : 'completed')
  let name = ''
  let rest = ''
  if (kind === 'mcp') {
    const m = /\(([^)]+)\)\s*(.*)$/.exec(summary)
    if (m) [name, rest] = [m[1] ?? '', m[2] ?? '']
  } else if (!/^\d+ background agents\b/i.test(summary)) {
    // From the first quote to the last: a name can hold quotes of its own.
    const m = /^[^"]*"(.*)"([^"]*)$/.exec(summary)
    if (m) [name, rest] = [m[1] ?? '', m[2] ?? '']
  }
  rest = rest.trim().replace(/^failed:\s*/, '')
  const exit = /exit code (-?\d+)/.exec(summary)
  return {
    kind,
    status,
    name: clip(name, 200),
    exit: exit ? Number(exit[1]) : null,
    summary: clip(summary, 300),
    note: name && rest && !PLAIN_END.test(rest) ? clip(rest, 300) : '',
    detail: tag(t, 'result') || event,
    file: tag(t, 'output-file'),
    id: tag(t, 'task-id'),
  }
}

/**
 * A reminder the board typed in (core/schedule-rules.ts promptOf), "[board reminder from X; notes]
 * text" or "[board schedule <id> from X: <cron>; notes] text", as
 * { kind: 'reminder' | 'schedule', status: 'event', name: text, from, cron, note }. Null for
 * anything else.
 */
export function reminderNotice(text: unknown): ReminderNotice | null {
  // A session name may hold brackets of its own: one level of them is fine.
  const m = /^\[board (reminder|schedule)\b((?:[^[\]]|\[[^\]]*\])*)\]\s*([\s\S]*)$/.exec(String(text ?? '').trim())
  if (!m) return null
  const kind = m[1] === 'schedule' ? 'schedule' : 'reminder'
  const [head = '', ...notes] = (m[2] ?? '').split(';')
  let rest = head
  let cron = ''
  if (kind === 'schedule') {
    rest = rest.replace(/^\s*[^\s:]+/, '') // the entry's id
    // The cron is the last five fields; a name may hold ": " too.
    const c = /:\s*((?:\S+\s+){4}\S+)\s*$/.exec(rest)
    if (c) [cron, rest] = [c[1] ?? '', rest.slice(0, c.index)]
  }
  return {
    kind,
    status: 'event',
    name: clip((m[3] ?? '').trim(), 1000),
    from: /^\s*from (.+)$/.exec(rest)?.[1]?.trim() ?? '',
    cron,
    note: clip(notes.join(';').trim(), 300),
  }
}

/** A MokuPilot call's results by their title: the report's first line, without markdown's marks. */
export const callTitle = (report: unknown): string =>
  (
    String(report ?? '')
      .split('\n')
      .find(l => l.trim()) ?? ''
  )
    .replace(/^[#>*\s-]+/, '')
    .replace(/[*_`]+/g, '')
    .trim()

/**
 * What follows a MokuPilot call's results in the session's prompt (core/schedule-rules.ts
 * promptOf): they are for the agent's information, not an order. In English, like the tags: the
 * agent reads it.
 */
export const CALL_NOTE =
  'This is for your information: the results of a MokuPilot call the user held with a fork of this session. Take the decisions into account; do not start work on them unless the user asks.'
/**
 * What follows a MokuPilot call-start notice in the session's prompt (core/schedule-rules.ts
 * promptOf): informational only, results arrive after the call via board call-report.
 */
export const CALL_START_NOTE =
  'This is for your information: the owner took a fork of this session into a MokuPilot call. Call results will arrive here after the call via board call-report. Do not start new work on this note unless the user asks.'
/**
 * A MokuPilot call's results, call-start, or call-end notice the board typed in (`board call-report` /
 * `board call-start` / `board call-end`, core/schedule-rules.ts promptOf),
 * "[mokupilot call report|start|end; notes]\n<body>\n\n<note>",
 * as { kind: 'call', start?, end?, status: 'event', name: the first line's title, note, detail }.
 * Null for anything else.
 */
export function callNotice(text: unknown): CallNotice | null {
  const m = /^\[mokupilot call (report|start|end)\b((?:[^[\]]|\[[^\]]*\])*)\]\s*([\s\S]*)$/.exec(
    String(text ?? '').trim(),
  )
  if (!m) return null
  const tag = m[1]
  const isStart = tag === 'start'
  const isEnd = tag === 'end'
  let body = (m[3] ?? '').trim()
  if (isStart && body.endsWith(CALL_START_NOTE)) body = body.slice(0, -CALL_START_NOTE.length).trim()
  else if (!isStart && !isEnd && body.endsWith(CALL_NOTE)) body = body.slice(0, -CALL_NOTE.length).trim()
  const title = callTitle(body)
  return {
    kind: 'call',
    ...(isStart && { start: true as const }),
    ...(isEnd && { end: true as const }),
    status: 'event',
    name: clip(title, 200),
    note: clip((m[2] ?? '').replace(/^\s*;/, '').trim(), 300),
    // Whole (#187): the thread's budget counts it with the rest (core/transcript.ts fitThread).
    detail: body,
  }
}

/** A prompt the board typed in: a reminder or a call's results. */
export const boardNotice = (text: unknown): ReminderNotice | CallNotice | null =>
  reminderNotice(text) ?? callNotice(text)

const EVENT_OPEN = /^\s*<event\s([^>]*)>/
const EVENT_NONCE = /(?:^|\s)nonce="[^"]*"/
const EVENT_KIND = /(?:^|\s)kind="[^"]+"/
const EVENT_AT = /(?:^|\s)at="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z"/
const EVENT_CLOSE = /<\/event>\s*$/

/**
 * Code Mode's delivery of a background result (#424): Claude Code queues it as an
 * `<event kind="…" at="…">…</event>` envelope and hands it to Claude as a tool result, never as
 * the user's line. Any kind: repl-eval, repl-status, whatever comes next. Up to
 * Claude Code 2.1.328 the queued copy carried a `nonce`; since 2.1.329 only the delivery to
 * Claude does (#445), so without one the tag must have Code Mode's shape (a kind and an ISO
 * `at`) and the text must end with `</event>`. A typed line that only mentions `<event` stays
 * the user's.
 */
export function codeModeEvent(text: unknown): boolean {
  const s = String(text ?? '')
  const open = EVENT_OPEN.exec(s)
  if (!open) return false
  const attrs = open[1] ?? ''
  return EVENT_NONCE.test(attrs) || (EVENT_KIND.test(attrs) && EVENT_AT.test(attrs) && EVENT_CLOSE.test(s))
}

/** The tag a thread event is typed with, from the scheduler's `from`: `[board reminder from threads]`. */
export const EVENT_FROM = { key: 'threads', name: 'threads' } as const
export const CLOSED_THREAD_STOP = 'A thread is still in progress. No report this turn.'
export const CLOSED_THREAD_NEWS = 'Threads of yours changed. More: board thread changes'

const TASK_BLOCK = /<task-notification>[\s\S]*?<\/task-notification>/g
const EVENT_BLOCK = /<event\s[^>]*>[\s\S]*?<\/event>/g

/**
 * A prompt nobody typed (#1397): nothing in it but a background task or a Monitor reporting back, Code Mode's delivery,
 * and the board's own lines on threads. Anything beside them may be somebody's words, so in doubt it was typed: also
 * the further lines of a post that a line on a thread quotes.
 */
export function nobodyTyped(prompt: string): boolean {
  const text = prompt.trim()
  const rest = (codeModeEvent(text) ? text.replace(EVENT_BLOCK, '') : text).replace(TASK_BLOCK, '')
  const lines = rest.split('\n').filter(l => l.trim())
  return (
    !!text &&
    lines.every(line => {
      const notice = reminderNotice(line)
      if (notice?.from === EVENT_FROM.name) return true
      // A late reminder can carry a time note in the header. Never trust a signed copy.
      return (
        notice?.kind === 'reminder' &&
        !notice.from &&
        (line.startsWith('[board reminder] ') || line.startsWith('[board reminder; ')) &&
        (notice.name === CLOSED_THREAD_STOP || notice.name === CLOSED_THREAD_NEWS)
      )
    })
  )
}

/**
 * True for a prompt the user did not type: a task notification, a board reminder or a call's results, also a
 * long one that Claude Code put between paste tags or one with an image before it (#1754).
 */
export const isNotice = (text: unknown): boolean => {
  const said = fromFirstWords(text)
  return !!(taskNotice(said) || boardNotice(said))
}

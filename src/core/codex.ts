// Codex rollouts contain response items and event copies of those same messages. Read the
// response items only; system instructions, reasoning and tool outputs stay out of the thread.
import { codexUpdateDialog } from './dialogs/codex-input.ts'
import { stripAnsi } from './dialogs/input-box.ts'
import { type LostAccess, parseLostAccess } from './lost-access.ts'
import { boardNotice } from './notices.ts'
import type { Naming } from './pi.ts'
import {
  type ConversationTurn,
  cleanPrompt,
  fitThread,
  type ToolTurn,
  toolLabel,
  trailingQuestion,
} from './transcript.ts'
import type { ToolCall, TranscriptInfo } from './types.ts'

export const CODEX_AGENT = 'codex'
export const CONTINUATION_HEADER = '[board reminder; thread continuation]'
/** A node's thread-turn marker for a Claude Code turn started by a continuation: its prompt's digest. */
export const CLAUDE_THREAD_TURN = /^claude:(?:[a-f0-9]{64}|event)$/
/** A node's Claude Code turn that Code Mode's background output began (#1397). A master that does not know it refuses it. */
export const CLAUDE_EVENT_TURN = 'claude:event'
export const CODEX_THREAD_TURN = /^codex(?::[a-f0-9]{64})?$/
export const isCodexItem = (item: { agent?: string | undefined }): boolean => item.agent === CODEX_AGENT
export const isCodexSession = (id: string): boolean => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)

export interface CodexSessionMeta {
  id: string
  cwd: string
  subagent: boolean
}

/** Parse a Codex rollout's `session_meta` line; null for any other record or invalid id. */
export function parseCodexMeta(line: string): CodexSessionMeta | null {
  const entry = parse(line)
  const item = rec(entry?.payload)
  if (entry?.type !== 'session_meta' || !item) return null
  const id = str(item.id).trim()
  if (!isCodexSession(id)) return null
  const source = rec(item.source)
  const subagent =
    (!!source && 'subagent' in source) || (typeof item.source === 'string' && item.source.toLowerCase() === 'subagent')
  return { id, cwd: str(item.cwd), subagent }
}

const CHAIN_OPS = new Set(['&&', '||', '|', ';', '&'])
const hasChainOp = (args: readonly string[]): boolean => args.some(a => CHAIN_OPS.has(a))
const stripOuterQuotes = (s: string): string => s.replace(/^"+|"+$/g, '')
const baseOf = (arg: string): string => stripOuterQuotes(arg).split(/[\\/]/).pop() ?? ''

/**
 * Split a command line string into argv tokens, stripping one outer quote pair when the whole
 * line is quoted (e.g. `cmd /c "..."` or `""C:\..." ..."`).
 */
function tokenizeCommandLine(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('"') && s.endsWith('"') && (s.startsWith('""') || !s.slice(1, -1).includes('"')))
    s = s.slice(1, -1).trim()
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let inTok = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i] as string
    if (quote === '"') {
      if (ch === '\\' && s[i + 1] === '"') {
        cur += '"'
        i++
      } else if (ch === '"') {
        quote = null
      } else {
        cur += ch
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null
      else cur += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      inTok = true
    } else if (/\s/.test(ch)) {
      if (inTok) {
        out.push(cur)
        cur = ''
        inTok = false
      }
    } else {
      cur += ch
      inTok = true
    }
  }
  if (inTok) out.push(cur)
  return out
}

const CODEX_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--enable',
  '--disable',
  '--remote',
  '--remote-auth-token-env',
  '--env',
  '-i',
  '--image',
  '-m',
  '--model',
  '--local-provider',
  '-p',
  '--profile',
  '-s',
  '--sandbox',
  '-C',
  '--cd',
  '--add-dir',
  '-a',
  '--ask-for-approval',
])

function extractCodexResume(argv: readonly string[]): string | null {
  if (hasChainOp(argv)) return null
  let i = 1
  for (; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (arg === '--') return null
    if (!arg.startsWith('-')) break
    if (!arg.includes('=') && CODEX_VALUE_FLAGS.has(arg)) i++
  }
  if (argv[i] !== 'resume') return null
  let candidate: string | undefined
  for (let j = i + 1; j < argv.length; j++) {
    const arg = argv[j] ?? ''
    if (arg === '--last') return null
    if (arg === '--') {
      candidate ??= argv[j + 1]
      break
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && CODEX_VALUE_FLAGS.has(arg)) j++
      continue
    }
    candidate ??= arg
  }
  return candidate && isCodexSession(candidate) ? candidate.toLowerCase() : null
}

function extractBoardCodexResume(args: readonly string[]): string | null {
  if (hasChainOp(args) || args[0] !== 'resume' || !args.includes('--codex')) return null
  const id = args.slice(1).find(isCodexSession)
  return id && isCodexSession(id) ? id.toLowerCase() : null
}

const RUNTIME_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check'])
const PWSH_STOP_FLAGS = new Set(['-command', '-c', '-encodedcommand', '-e', '-enc'])
const PWSH_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-config',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
])

/**
 * The session id in a `codex resume <id>` command line (argv, program first), including common
 * shell/wrapper forms (`cmd.exe /c codex ...`, `node ... codex.js ...`, `pwsh -File codex.ps1 ...`,
 * `board resume --codex <id>`, `bun ... cli.ts resume --codex <id>`, and `cmdline`-only answers);
 * null for any other command, `resume` with no id (the picker, `--last`) included.
 */
export function resumedCodexSession(argv: readonly string[], depth = 0): string | null {
  if (depth > 4 || argv.length === 0) return null
  if (argv.length === 1 && /\s/.test(argv[0] ?? '')) {
    const parts = tokenizeCommandLine(argv[0] ?? '')
    return parts.length > 1 ? resumedCodexSession(parts, depth + 1) : null
  }
  const program = baseOf(argv[0] ?? '')
  if (/^codex(?:\.(?:exe|cmd|bat|ps1))?$/i.test(program)) return extractCodexResume(argv)
  if (/^cmd(?:\.exe)?$/i.test(program)) {
    let idx = -1
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i] ?? ''
      if (!arg.startsWith('/')) return null
      if (/^\/[ck]$/i.test(arg)) {
        idx = i
        break
      }
    }
    if (idx < 0) return null
    const rest = argv.slice(idx + 1)
    if (rest.length === 0) return null
    if (rest.length === 1) {
      const parts = tokenizeCommandLine(rest[0] ?? '')
      if (!parts.length || hasChainOp(parts)) return null
      return resumedCodexSession(parts, depth + 1)
    }
    return hasChainOp(rest) ? null : resumedCodexSession(rest, depth + 1)
  }
  if (/^env$/i.test(program)) {
    let i = 1
    while (i < argv.length && ((argv[i] ?? '').startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[i] ?? ''))) i++
    return i < argv.length ? resumedCodexSession(argv.slice(i), depth + 1) : null
  }
  if (/^(?:node|bun|deno)(?:\.exe)?$/i.test(program)) {
    let i = 1
    while (i < argv.length && (argv[i] ?? '').startsWith('-')) {
      const flag = (argv[i] ?? '').split('=')[0]?.toLowerCase() ?? ''
      if (RUNTIME_EVAL_FLAGS.has(flag) || /^-[a-z]*[ecp][a-z]*$/i.test(flag)) return null
      i++
    }
    const script = argv[i]
    if (!script) return null
    if (/^codex(?:\.(?:js|mjs|cjs))?$/i.test(baseOf(script))) return extractCodexResume(argv.slice(i))
    if (
      /^bun(?:\.exe)?$/i.test(program) &&
      stripOuterQuotes(script).replace(/\\/g, '/').endsWith('/entrypoints/cli.ts')
    )
      return extractBoardCodexResume(argv.slice(i + 1))
    return null
  }
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(program)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = (argv[i] ?? '').toLowerCase()
      if (PWSH_STOP_FLAGS.has(arg)) return null
      if (arg === '-file' || arg === '-f') {
        const script = argv[i + 1]
        return script && /^codex(?:\.(?:exe|cmd|bat|ps1))?$/i.test(baseOf(script))
          ? extractCodexResume(argv.slice(i + 1))
          : null
      }
      if (PWSH_VALUE_FLAGS.has(arg)) {
        i++
        continue
      }
      if (!arg.startsWith('-')) return null
    }
    return null
  }
  if (/^board(?:\.(?:exe|cmd|bat|ps1))?$/i.test(program)) return extractBoardCodexResume(argv.slice(1))
  return null
}

const CODEX_PROGRAM = /^codex(?:\.(?:exe|cmd|bat|ps1|js|mjs|cjs))?$/i

/**
 * Which Codex runs in a pane, as `<pid>,<pid>@<terminal>`: the foreground processes that are Codex or start it
 * (`node codex.js`, `cmd.exe /c codex`) and the pane's terminal; undefined while either is not known. A Codex
 * that has had no prompt has no session id to know it by, and its pane can hold another one later (#1342).
 */
export function codexRunOf(
  terminal: string | undefined,
  foreground: readonly { pid: number; args: readonly string[] }[],
): string | undefined {
  const pids = foreground
    .filter(({ args }) =>
      (args.length === 1 ? tokenizeCommandLine(args[0] ?? '') : args).some(a => CODEX_PROGRAM.test(baseOf(a))),
    )
    .map(p => p.pid)
  return terminal && pids.length ? `${pids.join(',')}@${terminal}` : undefined
}

/** Whether two codexRunOf are of one Codex: the same terminal and a process in common (a helper of its own comes and goes). */
export function sameCodexRun(a: string, b: string): boolean {
  const [x, y] = [a, b].map(run => ({
    pids: run.slice(0, Math.max(0, run.indexOf('@'))).split(','),
    terminal: run.slice(run.indexOf('@') + 1),
  })) as [{ pids: string[]; terminal: string }, { pids: string[]; terminal: string }]
  return x.terminal === y.terminal && x.pids.some(pid => !!pid && y.pids.includes(pid))
}

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const firstLine = (s: string): string =>
  s
    .split('\n')
    .find(l => l.trim())
    ?.trim() ?? ''

function parse(line: string): Rec | null {
  try {
    return rec(JSON.parse(line))
  } catch {
    return null
  }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map(rec)
    .filter(b => b?.type === 'input_text' || b?.type === 'output_text' || b?.type === 'text')
    .map(b => str(b?.text))
    .join('\n')
    .trim()
}

function userText(item: Rec): string {
  const metadata = rec(item.internal_chat_message_metadata_passthrough)
  const kinds = metadata?.content_item_kinds
  const classified = Array.isArray(kinds) && kinds.length > 0
  if (classified && !kinds.some(k => k === 'user.text' || k === 'unknown')) return ''
  const text = textOf(item.content)
  if (
    !classified &&
    /^<(?:skill|turn_aborted|subagent_notification|recommended_plugins|codex_internal_context)(?:\s|>)/.test(text)
  )
    return ''
  return text
    .replace(/^# AGENTS\.md instructions for [^\n]*\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>\s*/g, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .trim()
}

/** What the user said in a rollout record, null for any other record. */
function userSaid(record: Rec | null): string | null {
  const item = rec(record?.payload)
  return record?.type === 'response_item' && item?.type === 'message' && item.role === 'user' ? userText(item) : null
}

/** A message without its spaces and line breaks: on Windows some breaks are lost on the way into Codex (#1786). */
export const codexWords = (text: string): string => text.replace(/\s+/g, '')

/** Whether this rollout record is the user message submitted to Codex. */
export function codexUserEcho(line: string, text: string): boolean {
  const said = userSaid(parse(line))
  return said !== null && codexWords(said) === codexWords(text)
}

/**
 * Whether these last `lines` of a rollout have a user message that `is` the one looked for, written at `from`
 * or later and before `until` (each record says when it was written); undefined when they hold none and do not
 * reach back to `from`.
 */
export function codexSaidBetween(
  lines: readonly string[],
  is: (text: string) => boolean,
  from: number,
  until: number,
): boolean | undefined {
  for (const line of lines.toReversed()) {
    const record = parse(line)
    const at = Date.parse(str(record?.timestamp))
    if (Number.isNaN(at)) continue
    if (at < from) return false
    const said = at < until ? userSaid(record) : null
    if (said !== null && is(said)) return true
  }
  return undefined
}

function toolInput(item: Rec): Rec | null {
  return parse(str(item.arguments))
}

function toolDetail(item: Rec): string {
  const input = toolInput(item)
  for (const key of ['cmd', 'command', 'description', 'query', 'path', 'file_path', 'url', 'message']) {
    const value = str(input?.[key])
    if (value.trim()) return clip(firstLine(value), 160)
  }
  return clip(firstLine(str(item.input)), 160)
}

/**
 * What Codex tells the user with a tool of its own while the turn goes on (#1672): a message, or questions with
 * their options. '' for any other call.
 */
function toldByTool(item: Rec): string {
  const input = toolInput(item)
  if (item.name === 'send_message_to_user_async') return str(input?.message).trim()
  const questions = item.name === 'request_user_input_async' ? input?.questions : null
  if (!Array.isArray(questions)) return ''
  return questions
    .map(rec)
    .map(q => {
      const options = Array.isArray(q?.options) ? q.options.map(str).filter(o => o.trim()) : []
      return [str(q?.title).trim(), ...options.map(o => `- ${o.trim()}`)].filter(Boolean).join('\n')
    })
    .filter(Boolean)
    .join('\n\n')
}

interface Rollout {
  conversation: ConversationTurn[]
  tool: ToolCall | null
  context?: number
  /** The model and effort of the last turn (its turn_context), what the card shows. */
  model?: string
  effort?: string
  lostAccess?: LostAccess
}

function codexErrorCode(info: unknown): string {
  if (typeof info === 'string') return info
  const r = rec(info)
  if (!r) return ''
  for (const k of Object.keys(r)) {
    const low = k.toLowerCase()
    if (
      low === 'usage_limit_exceeded' ||
      low === 'usagelimitexceeded' ||
      low === 'rate_limit_exceeded' ||
      low === 'ratelimitexceeded' ||
      low === 'unauthorized' ||
      low === 'authentication_failed'
    ) {
      return low
    }
  }
  if (typeof r.type === 'string' && r.type) return r.type
  if (r.http_status_code === 401 || r.http_status_code === 429) return String(r.http_status_code)
  return ''
}

function codexErrorText(item: Rec): string {
  const base = str(item.message) || str(item.error) || str(item.reason)
  const info = rec(item.codex_error_info)
  if (!info) return base
  const extra = JSON.stringify(info)
  return base ? `${base}\n${extra}` : extra
}

function readRollout(lines: readonly string[]): Rollout {
  const conversation: ConversationTurn[] = []
  const calls = new Map<string, ToolTurn>()
  let tool: ToolCall | null = null
  let context: number | undefined
  let model: string | undefined
  let effort: string | undefined
  let lostAccess: LostAccess | undefined
  for (const line of lines) {
    const entry = parse(line)
    const item = rec(entry?.payload)
    if (!entry || !item) continue
    if (entry.type === 'turn_context') {
      model = str(item.model) || model
      effort = str(item.effort) || str(rec(rec(item.collaboration_mode)?.settings)?.reasoning_effort) || effort
      continue
    }
    if (entry.type === 'event_msg') {
      if (item.type === 'token_count') {
        const usage = rec(rec(item.info)?.last_token_usage)
        if (typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens)) context = usage.input_tokens
      } else if (item.type === 'error' || item.type === 'turn_aborted') {
        const code = codexErrorCode(item.codex_error_info) || str(item.reason)
        const text = codexErrorText(item)
        const hit = parseLostAccess(text, { errorCode: code, at: Date.parse(str(entry.timestamp)) || 0 })
        if (hit) lostAccess = hit
      }
      continue
    }
    if (entry.type !== 'response_item') continue
    const at = Date.parse(str(entry.timestamp)) || 0
    if (item.type === 'message') {
      const role = item.role
      if (role !== 'user' && role !== 'assistant') continue
      // Some providers put private analysis in message items, rather than reasoning items.
      if (role === 'assistant' && item.channel === 'analysis') continue
      const text = role === 'user' ? userText(item) : textOf(item.content)
      if (!text) continue
      if (role === 'assistant') lostAccess = undefined
      const notice = role === 'user' ? boardNotice(text) : null
      conversation.push(notice ? { role: 'notice', ...notice, at } : { role, text, at })
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      lostAccess = undefined
      const told = toldByTool(item)
      if (told) {
        conversation.push({ role: 'assistant', text: told, at })
        continue
      }
      const id = str(item.call_id)
      const name = str(item.name)
      const detail = toolDetail(item)
      const turn: ToolTurn = { role: 'tool', label: toolLabel(name), detail, path: '', done: false, at }
      calls.set(id, turn)
      conversation.push(turn)
      tool = { id, name, label: turn.label, detail, pending: true }
    } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const id = str(item.call_id)
      const call = calls.get(id)
      if (call) call.done = true
      if (tool?.id === id) tool.pending = false
    }
  }
  return {
    conversation,
    tool,
    ...(context !== undefined && { context }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(lostAccess && { lostAccess }),
  }
}

/** The last prompt, answer, question, tool and request size for a Codex card. */
export function parseCodexTail(lines: readonly string[]): TranscriptInfo {
  const { conversation, tool, context, model, effort, lostAccess } = readRollout(lines)
  let prompt = ''
  let lastText = ''
  let question = ''
  let replied = false
  for (let i = conversation.length - 1; i >= 0; i--) {
    const turn = conversation[i]
    if (turn?.role === 'user') {
      if (!prompt) prompt = cleanPrompt(turn.text)
      if (!lastText) replied = true
    } else if (turn?.role === 'assistant' && !lastText) {
      lastText = clip(turn.text, 700)
      question = trailingQuestion(turn.text)
    }
    if (prompt && lastText) break
  }
  return {
    title: '',
    prompt,
    lastText,
    question,
    replied,
    tool,
    ...(context !== undefined && { context }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(lostAccess && { lostAccess }),
  }
}

/**
 * The last turns of a rollout, without its duplicate events or internal context; messages whole,
 * within the thread's budget (fitThread).
 */
export function parseCodexConversation(lines: readonly string[], limit = 40, textOnly = false): ConversationTurn[] {
  const conv = readRollout(lines).conversation
  const kept = textOnly ? conv.filter(t => t.role === 'user' || t.role === 'assistant') : conv
  return fitThread(kept.slice(-limit))
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Codex's /rename runs without a turn and prints nothing: the name shows at the end of the status
 * line under the input (`GPT-6.1-Sol low · <folder> · <name>`), cut with … when it is long.
 */
export const CODEX_NAMING: Naming = {
  title: 'Codex',
  command: name => `/rename ${name}`,
  done: /(?!)/,
  // The first 40 characters: a long name is cut in the status line.
  doneFor: name => new RegExp(`·\\s*${escapeRe(name.trim().slice(0, 40)).replace(/\s+/g, '\\s+')}`),
}

/** Codex's input field is on screen: its `›` line, and the status line under it. */
export function codexInputReady(shown: string): boolean {
  if (codexHooksReview(shown)) return false
  // Its "enter continue · esc skip" reads like the status line (#1342).
  if (codexUpdateDialog(shown)) return false
  // A hook still running (SessionStart) holds the first input back.
  if (/(?:running|starting)\s+[^\n]*\bhooks?\b/i.test(shown)) return false
  return /^\s*›/m.test(shown) && /^\s*\S.*·.*$/m.test(shown.split(/^\s*›/m).pop() ?? '')
}

/** The screen Codex stops at when hooks wait for the user to trust them: "N hooks need review …". */
export const codexHooksReview = (shown: string): boolean => /\bhooks?\s+needs?\s+review\b/i.test(shown)

/** The screen Codex shows when another app/pane holds the conversation lock. */
export function codexOpenElsewhere(screen: string): boolean {
  const lines = stripAnsi(screen)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (!lines.length) return false
  // Ten: the lock screen takes nine lines in a pane 30 columns wide.
  const tail = lines.slice(-10)
  const footer = lines.slice(-4)
  if (footer.some(l => /\b(?:esc(?:ape)? to interrupt|\? for shortcuts|context left)\b/i.test(l))) return false
  if (codexInputReady(lines.slice(-6).join('\n'))) return false
  const text = tail.join(' ').replace(/\s+/g, ' ')
  return (
    /this conversation is open in another app/i.test(text) && /close it there and press r to continue here/i.test(text)
  )
}

/**
 * That screen with its own key hints at the very bottom, where `r` may be pressed (#1622). A draft that quotes the
 * screen has Codex's status line under it, with a `·` in it. Joined: a narrow pane wraps the hints.
 */
export const codexLockKeys = (screen: string): boolean =>
  codexOpenElsewhere(screen) && /\br retry f fork\b[^·]*$/i.test(stripAnsi(screen).replace(/\s+/g, ' '))

/**
 * Where a sent prompt is: `typed` (in the input field, Enter not taken), `sent` (in the
 * conversation, the field empty again) or `missing` (dropped, nowhere on screen).
 */
export function codexPromptAt(shown: string, text: string): 'typed' | 'sent' | 'missing' {
  const squeeze = (s: string): string => s.replace(/\s+/g, '')
  const head = squeeze(text.split('\n')[0] ?? '').slice(0, 30)
  const inputs = shown.split('\n').filter(l => /^\s*›/.test(l))
  const last = squeeze((inputs.at(-1) ?? '').replace(/^\s*›/, ''))
  if (/^\[?Pasted/i.test(last) || (head && last.startsWith(head))) return 'typed'
  if (/esc to interrupt|Worked for/.test(shown) || (head && squeeze(shown).includes(head))) return 'sent'
  return 'missing'
}

// Antigravity CLI (`agy`) input box, read from an ANSI capture of its pane (`herdr agent read
// --ansi` or `herdr pane read --source visible --ansi`): the `>` line between two horizontal rules
// (`───`). Antigravity draws ordinary placeholders dim (SGR 2) and mode hints in a different
// foreground colour. Gated strictly to panes herdr reports as `agy`; never called for Claude, pi or Codex.
import { stripAnsi } from './input-box.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escape sequences
const ESCAPES = /\x1b\[([0-9;?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b./g
const RULE = /^\s*─{8,}/
const DIALOG_FOOTER = /\b(?:enter to (?:continue|confirm|select|submit)|esc(?:ape)? to close)\b|↑↓|↑\/↓/i
const FOOTER_TASK_RE = /(?:^|·)\s*(\d+)\s+(?:background\s+)?task\(s\)(?:\s*(?:·|$)|\s{2,})/i
const unspaced = (text: string): string => text.replace(/\s+/g, '')
const SURVEY = unspaced("How's the CLI experience so far? Help us improve: [1] Good [2] Fine [3] Bad [0] Skip")
// The end of a terminal's answer to a mode query (DECRPM, `ESC[?2026;2$y`), one or several of them (#1781).
const REPLY_TAIL = /^(?:\[?\??\d{0,4};[0-4]\$y)+$/
const STATUS_BAR = /\?\s+for shortcuts\b/i
const MODE_PLACEHOLDERS = new Set([
  'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
  'Plan mode: research & plan only (shift+tab to cycle)',
  'Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)',
])

/** Keep non-dim text, remembering whether any of it beyond the prompt uses the default foreground. */
function inputLine(line: string): { text: string; hasDefault: boolean } {
  let dim = false
  let coloured = false
  let reverse = false
  let hasDefault = false
  let text = ''
  let last = 0
  function append(part: string) {
    if (dim) return
    text += part
    // The cursor can draw the first character of a mode hint in reverse video.
    if (!coloured && !reverse && /[^\s>]/.test(part)) hasDefault = true
  }
  for (const m of line.matchAll(ESCAPES)) {
    append(line.slice(last, m.index))
    last = m.index + m[0].length
    if (m[2] !== 'm') continue
    const codes = m[1] === '' || m[1] === undefined ? [0] : m[1].split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]
      if (c === 38 || c === 48 || c === 58) {
        if (c === 38) coloured = true
        i += codes[i + 1] === 2 ? 4 : 2
      } else if (c === 0) {
        dim = false
        coloured = false
        reverse = false
      } else if (c === 39) coloured = false
      else if (c !== undefined && ((c >= 30 && c <= 37) || (c >= 90 && c <= 97))) coloured = true
      else if (c === 22) dim = false
      else if (c === 2) dim = true
      else if (c === 7) reverse = true
      else if (c === 27) reverse = false
    }
  }
  append(line.slice(last))
  return { text, hasDefault }
}

const isStatusBar = (line: string): boolean =>
  STATUS_BAR.test(line) && !/^\s*[❯→>]/.test(line) && !DIALOG_FOOTER.test(line)

/** The first line of the survey that ends on line `end`, however a narrow pane wraps it (#1779); -1 when none does. */
function surveyStart(plain: readonly string[], end: number): number {
  let seen = ''
  for (let i = end; i >= 0; i--) {
    const line = unspaced(plain[i] ?? '')
    seen = line + seen
    if (!line || !SURVEY.endsWith(seen)) return -1
    if (seen === SURVEY) return i
  }
  return -1
}

function findInputBox(
  lines: readonly string[],
  plain: readonly string[],
  maxLine: number,
): { start: number; end: number; draft: string } | null {
  for (let i = Math.min(maxLine, lines.length - 1); i > 0; i--) {
    if (!(plain[i] ?? '').trimStart().startsWith('>')) continue
    if (!RULE.test(plain[i - 1] ?? '')) continue
    const parts: string[] = []
    let hasDefault = false
    let end = i
    for (; end <= maxLine && !(end > i && RULE.test(plain[end] ?? '')); end++) {
      const line = inputLine(lines[end] ?? '')
      parts.push(line.text)
      hasDefault ||= line.hasDefault
    }
    if (end > maxLine) return null
    parts[0] = (parts[0] ?? '').replace(/^\s*>\s?/, '')
    const draft = parts.join('\n').trim()
    const hint = !hasDefault && MODE_PLACEHOLDERS.has(draft.replace(/\s+/g, ' '))
    return { start: i, end, draft: hint ? '' : draft }
  }
  return null
}

/** What the current input box holds and whether the feedback survey is under it; null with no such box, or a dialog. */
function currentBox(ansiScreen: unknown): { draft: string; survey: boolean } | null {
  const lines = String(ansiScreen ?? '').split(/\r?\n/)
  const plain = lines.map(stripAnsi)
  const box = findInputBox(lines, plain, lines.length - 1)
  if (!box) return null
  const footerPlain = plain.slice(box.end + 1)
  const footer = footerPlain.join('\n')
  if (/^\s*[❯→]/m.test(footer) || DIALOG_FOOTER.test(footer)) return null
  return { draft: box.draft, survey: footerPlain.some((_, i) => surveyStart(footerPlain, i) >= 0) }
}

/**
 * What the user has typed into Antigravity CLI's input box: '' when empty or showing only a placeholder,
 * typed text otherwise, or null when no complete current input box is visible (a dialog,
 * picker, or incomplete capture).
 */
export function agyDraft(ansiScreen: unknown): string | null {
  const box = currentBox(ansiScreen)
  return box && !box.survey ? box.draft : null
}

/**
 * Whether the input box holds the end of a terminal's answer and nothing else (#1781): `26;2$y`, which
 * nobody typed. Seen after a wake on Windows. Also with the feedback survey under the box.
 */
export const agyReplyTail = (ansiScreen: unknown): boolean => REPLY_TAIL.test(currentBox(ansiScreen)?.draft ?? '')

/**
 * Whether Antigravity CLI's HaTS feedback survey ("How's the CLI experience so far? Help us
 * improve: / [1] Good  [2] Fine  [3] Bad  [0] Skip") is the active prompt at the bottom of the
 * pane and any visible input box immediately above it is empty.
 */
export function agyFeedbackSurvey(ansiScreen: unknown): boolean {
  const lines = String(ansiScreen ?? '').split(/\r?\n/)
  const plain = lines.map(stripAnsi)
  const skipBlanks = (idx: number): number => {
    while (idx >= 0 && (plain[idx] ?? '').trim() === '') idx--
    return idx
  }
  let end = skipBlanks(plain.length - 1)
  if (end >= 0 && isStatusBar(plain[end] ?? '')) end = skipBlanks(end - 1)
  if (end >= 0 && RULE.test(plain[end] ?? '')) end = skipBlanks(end - 1)
  const qIdx = surveyStart(plain, end)
  if (qIdx < 0) return false
  const box = findInputBox(lines, plain, qIdx - 1)
  if (box) {
    const gap = plain.slice(box.end + 1, qIdx)
    if (gap.every(l => l.trim() === '' || RULE.test(l) || isStatusBar(l))) return box.draft === ''
  }
  return true
}

/**
 * Number of running background tasks shown on Antigravity CLI's unambiguous status-bar line
 * immediately below a complete `───` -> `>` -> `───` input box (e.g. `1 task(s)`), 0 when the
 * status line shows none, or null when no complete input box is visible or a dialog is open.
 */
export function agyFooterTasks(ansiScreen: unknown): number | null {
  const plain = String(ansiScreen ?? '')
    .split(/\r?\n/)
    .map(stripAnsi)
  let end = -1
  for (let i = plain.length - 1; i > 0; i--) {
    if (!plain[i]?.trimStart().startsWith('>')) continue
    if (!RULE.test(plain[i - 1] ?? '')) continue
    let k = i
    while (k < plain.length && !(k > i && RULE.test(plain[k] ?? ''))) k++
    if (k < plain.length) {
      end = k
      break
    }
  }
  if (end < 0) return null
  const footerLines = plain.slice(end + 1)
  const footer = footerLines.join('\n')
  if (/^\s*[❯→]/m.test(footer) || DIALOG_FOOTER.test(footer)) return null
  const statusLine = footerLines.find(l => l.trim().length > 0) ?? ''
  const match = FOOTER_TASK_RE.exec(statusLine)
  return match ? Number(match[1]) : 0
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI SGR
const QUOTA_COLOUR = /^(?:\x1b\[0m)?\x1b\[(?:31|38;5;1)m\s*⚠/
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI SGR
const ERROR_COLOUR = /^(?:\x1b\[0m)?\x1b\[(?:90|38;5;8)m\s*Error ID:/
const QUOTA_COPY = 'Individual quota reached. Please upgrade your subscription to increase your limits.'
const QUOTA_DURATION = / Resets in (?:(\d{1,5})h)?(?:(\d{1,2})m)?(\d{1,2})s\.?/
const QUOTA_LINE = new RegExp(`^⚠ ${QUOTA_COPY.replaceAll('.', '\\.')}(?:${QUOTA_DURATION.source})?$`)

export function agyQuotaReset(detail: string): number | null {
  const offset = detail.indexOf(QUOTA_COPY)
  if (offset < 0) return null
  const match = QUOTA_DURATION.exec(detail.slice(offset + QUOTA_COPY.length))
  if (match?.index !== 0) return null
  const [, hours, minutes, seconds] = match
  return Number(minutes ?? 0) < 60 && Number(seconds) < 60
    ? (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds)) * 1000
    : null
}

const ERROR_ID = /^\s*Error ID: ([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}(?:-\d+)?)\s*$/i

/** AGY 1.5 uses a red provider warning and a gray Error ID outside the composer. */
export function agyQuotaScreen(ansi: string): {
  ids: string[]
  bottom: { id: string; resetMs: number | null } | null
} {
  const lines = ansi.split(/\r?\n/)
  const plain = lines.map(stripAnsi)
  const box = findInputBox(lines, plain, lines.length - 1)
  const ids: string[] = []
  let bottom: { id: string; resetMs: number | null } | null = null
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!QUOTA_COLOUR.test(lines[i] ?? '') || !ERROR_COLOUR.test(lines[i + 1] ?? '')) continue
    const quota = (plain[i] ?? '').trim()
    const id = ERROR_ID.exec(plain[i + 1] ?? '')?.[1]?.toLowerCase()
    if (!QUOTA_LINE.test(quota) || !id) continue
    ids.push(id)
    if (
      box?.draft !== '' ||
      i + 2 > box.start - 1 ||
      !plain.slice(i + 2, box.start - 1).every(row => !row.trim()) ||
      agyDraft(ansi) !== ''
    )
      continue
    bottom = { id, resetMs: agyQuotaReset(quota) }
  }
  return { ids, bottom }
}

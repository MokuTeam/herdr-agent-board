// Claude Code's dialogs in a terminal, read from a pane's screen (`herdr agent read --source
// visible`), and the keys that answer them. Pure functions; services/answer.ts reads and types.
//
// The question dialog (AskUserQuestion), as Claude Code 2.1 draws and drives it:
// - One question: a header line (" ☐ Color"), the question (from 2.1.303 with "│ " before each of
//   its lines), numbered options with their
//   descriptions indented under them, then "N+1. Type something." for an own answer. The cursor
//   (❯) starts on option 1.
// - Several questions, or one multiSelect question: a tab bar
//   ("←  ☒ Size  ☐ Toppings  ✔ Submit  →", ☒ answered), one question at a time, and at the end a
//   "Review your answers" screen that lists every answer above "1. Submit answers" and
//   "2. Cancel" (from 2.1.322 a question there that takes more than one line has "│ " before
//   each of them). Left and right arrows move between the tabs.
// - A dialog taller than the pane: Claude Code (2.1.323 draws in the alternate screen) keeps its
//   bottom in view wherever the cursor is, and herdr reads nothing above the screen while the
//   session waits. The top (the rule and the tab bar, on a shorter pane the question and the first
//   options too) is then off the screen: a cut dialog. It is answered only while all of its
//   question shows, as nothing else on the screen tells it from another question.
// - Single select: a digit picks that option and moves on at once (a lone question is submitted).
//   On the own-answer row a digit does the same with the text it holds, so that row is reached
//   with the arrow keys instead: there it takes text (the footer offers "ctrl+g to edit"), up
//   leaves it, ctrl+u clears it, Enter takes it.
// - Options with a preview (a mockup beside the list, no own-answer row): a digit only moves the
//   cursor; Enter picks.
// - multiSelect: options show "[ ]" or "[✔]" and a digit toggles one without moving the cursor.
//   Text typed on the own-answer row ticks it. A "Next" row ("Submit" for a lone question) under
//   the options goes on with Enter.
// A permission prompt: a title ("Bash command", "Create file"), what the tool will do between
// dashed rules, "Do you want to ...?" and numbered options; a digit picks one at once.
//
// The same dialogs as Claude Code 2.1.354 draws and drives them (sessions started before an update
// go on drawing the older ones):
// - A head line, "Ask · Color" for a lone question and "Ask  Size ✔   Toppings   When   Submit" for
//   several (✔ answered), then the question ("│ " before each line of a long one), its options and
//   "N. Type something else", all two spaces in. No "Chat about this". The footer is in lower case,
//   ends with "esc to cancel", and a narrow pane drops parts of it.
// - Keys are as above but for these. On "Next" ("Submit") a digit does nothing, and neither there
//   nor on the own-answer row does left change the tab. Ctrl+u clears one line of the screen, not
//   the whole field. Text left in the own answer goes along with a picked option, as a note. A lone
//   multiSelect question is submitted by its "Submit" row, with no review.
// - The review lists the answers under the questions' headers ("Size:  Large"), a multiSelect's in
//   the order they were ticked, one with a comma in quotes. An answered option or own answer has
//   " ✔" after the first line of its text.
// - No previews: the tool refuses a question that has them, and Claude asks again without.
// - In a short pane the options fold around the cursor ("↓ 3 more", "+2 more options"), and what is
//   still too tall loses its top: "↑ 4 more lines" above the footer counts it. A permission
//   prompt loses its top the same way. Its footer is "tab to amend · ... · esc to cancel".
// - Under the footer a session with a name has one more line, a rule that carries it.
// - A permission prompt may warn about the command under its second dashed rule, and in an
//   unattended session counts down there to the moment Claude Code refuses it by itself.
// pi's menu and text input are read in pi-dialogs.ts, and only for panes that run pi.

import { createHash } from 'node:crypto'
import { CODEX_AGENT } from '../codex.ts'
import { PI_AGENT } from '../pi.ts'
import { NAMED_RULE, stripAnsi } from './input-box.ts'
import { type InputDialog, type PiDialog, parsePiDialog, type SelectDialog } from './pi-dialogs.ts'
import { type FormQuestion, LIMITS, questionsOf } from './question-form.ts'

export { LIMITS, questionsOf }

/** A row of a dialog. text has the wrapped lines under the first; checked is null outside multiSelect. */
export interface DialogOption {
  n: number
  label: string
  text: string
  checked: boolean | null
  cursor: boolean
  /** The row's text starts with a space of its own (one typed before a leading dash). */
  spaced?: boolean
  /** The option as drawn (its lines, without the cursor), for the fingerprint. */
  raw?: string[]
  /** Above the screen's edge in a cut dialog, or folded away in a short pane: nothing of it is read. */
  hidden?: boolean
}
export interface Tab {
  header: string
  answered: boolean
}
export interface QuestionDialog {
  kind: 'question'
  tabs: Tab[]
  question: string
  options: DialogOption[]
  next: { label: string; cursor: boolean } | null
  cursor: number | 'next' | null
  editing: boolean
  preview: boolean
  /**
   * The top is off the screen: `question` is what shows of it ('' for nothing), the options above
   * the first row shown are `hidden`, and the cursor is null while it stands on one of them.
   */
  cut: boolean
  /** Drawn, and driven, as by Claude Code 2.1.354. */
  ask?: true
}
export interface ReviewDialog {
  kind: 'review'
  tabs: Tab[]
  answers: { question: string; answer: string }[]
  /** From Claude Code 2.1.354, instead of `answers`: the list as drawn, each answer under its question's header. */
  listed?: string
  /** The top of the list may be off the screen. */
  cut?: boolean
  options: DialogOption[]
  cursor: number | null
}
export interface PermissionDialog {
  kind: 'permission'
  title: string
  body: string[]
  prompt: string
  /**
   * The top is off the screen, the title with it: `body` is what shows of the text, and `options`
   * holds only the refusal, as nothing on the screen tells the command from another one that ends alike.
   */
  cut?: true
  options: DialogOption[]
  cursor: number | null
  fingerprint: string
}
export type Dialog = QuestionDialog | ReviewDialog | PermissionDialog | PiDialog
export type { InputDialog, SelectDialog }

/** What a user picked for one question: option numbers (from 1) and an own answer. */
export interface AnswerPick {
  choose: number[]
  other: string
}

/** What the page gets of a dialog. */
export type PublicDialog =
  | {
      kind: 'permission'
      title: string
      body: string[]
      more: number
      cut?: true
      prompt: string
      options: { n: number; label: string }[]
      fingerprint: string
    }
  | { kind: 'review' }
  | { kind: 'question'; question: string }
  | {
      kind: 'select'
      title: string
      body: string[]
      more: number
      cut: boolean
      options: { n: number; label: string }[]
      fingerprint: string
    }
  | { kind: 'input'; title: string; body: string[]; more: number; cut: boolean; value: string; fingerprint: string }

const RULE = /^\s*─{8,}\s*$/
const DASHED = /^\s*╌{8,}\s*$/
const TABS = /^\s*(?:←\s+)?[☐☒]\s/
// An option row: "❯ " or two spaces, the number, a checkbox for multiSelect, the text.
const OPTION = /^(❯| ) (\d+)\. (?:\[( |✔)\] )?(.*)$/
const NEXT = /^(❯| )\s{3,}(Next|Submit)\s*$/
const BOX = /\s{2,}[┌│└].*$/
// Claude Code 2.1.303 draws a bar before every line of a question; earlier versions none.
const QUESTION_BAR = /^│ ?/
const PLACEHOLDER = /^Type something(?: else|\.)?$/
export const OTHER_LIMIT = 1000

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
/** Text as it reads on a screen: no markdown marks, one space between words. */
export const norm = (s: unknown): string =>
  String(s ?? '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * Text to compare with what the screen shows, without any whitespace. The terminal wraps long
 * lines at a space or, for a long path, in the middle of it, and nothing on the screen tells the
 * two apart (a line broken at a space can fill the whole width too). Read without spaces, a
 * wrapped label is the label either way.
 */
const flat = (s: unknown): string => norm(s).replace(/\s+/g, '')
/** The text of a row and the line wrapped under it, as one, for reading and for flat(). */
const wrapJoin = (text: string, line: string): string => norm(`${text} ${line}`)

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const UNSAFE_CHARS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g

/**
 * An own answer as the terminal's one-line field takes it: no control characters (C0, C1), no
 * bidirectional overrides that make it read otherwise than it is, one space between words.
 */
export const cleanOther = (text: unknown): string =>
  clip(
    String(text ?? '')
      .replace(UNSAFE_CHARS, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    OTHER_LIMIT,
  )

/**
 * The answers the user picked, checked against the questions: per question { choose: [option
 * numbers, from 1], other: '' }. `answers` is one { options: [labels], other } per question.
 * Returns { picks } or { error } (a dictionary key).
 */
export function resolveAnswers(
  questions: FormQuestion[],
  answers: unknown,
): { picks: AnswerPick[] } | { error: string } {
  if (!Array.isArray(questions) || !Array.isArray(answers) || answers.length !== questions.length)
    return { error: 'err.qa.invalid' }
  const picks: AnswerPick[] = []
  for (const [i, q] of questions.entries()) {
    const a: { options?: unknown; other?: unknown } = answers[i] ?? {}
    const labels: string[] = Array.isArray(a.options) ? a.options.map(String) : []
    const choose: number[] = []
    for (const label of labels) {
      const n = q.options.findIndex(o => o.label === label) + 1
      if (!n || choose.includes(n)) return { error: 'err.qa.invalid' }
      choose.push(n)
    }
    choose.sort((x, y) => x - y)
    const other = cleanOther(a.other)
    if (other && q.preview) return { error: 'err.qa.invalid' } // no own-answer row beside previews
    if (q.multiSelect ? !choose.length && !other : choose.length + (other ? 1 : 0) !== 1)
      return { error: 'err.qa.invalid' }
    picks.push({ choose, other })
  }
  return { picks }
}

/** The answer as the terminal's review screen and the transcript write it. */
export function answerText(question: FormQuestion, pick: AnswerPick): string {
  return [...pick.choose.map(n => question.options[n - 1]?.label ?? ''), ...(pick.other ? [pick.other] : [])].join(', ')
}

/**
 * What the screen shows, or null when it shows no dialog the board knows:
 *   { kind: 'question', tabs, question, options, next, cursor, editing, preview, cut }
 *   { kind: 'review', tabs, answers: [{ question, answer }], options, cursor }
 *   { kind: 'permission', title, body, prompt, options, cursor, fingerprint }
 * options: [{ n, label, text, checked, cursor }]; text has the wrapped lines under the first;
 * checked is null outside multiSelect. cursor: the option number, 'next', or null. cut: the
 * question dialog's top is off the screen (cutQuestion, askDialog).
 * `agent`: what herdr says the pane runs. A pi pane is read for pi's dialogs only
 * (pi-dialogs.ts: 'select' and 'input'); every other one for Claude Code's.
 */
export function parseDialog(screen: unknown, agent?: string | null): Dialog | null {
  const lines = stripAnsi(String(screen ?? ''))
    .replace(/\r/g, '')
    .split('\n')
    .map(l => l.trimEnd())
  if (agent === PI_AGENT) return parsePiDialog(lines)
  if (agent === CODEX_AGENT) return codexPermission(lines)
  const low = lowEnd(lines, PERM_FOOTER)
  return askDialog(lines) ?? (low && permissionDialog(lines, low)) ?? questionDialog(lines) ?? permissionDialog(lines)
}

function questionDialog(lines: string[]): QuestionDialog | ReviewDialog | null {
  let bar = -1
  for (let i = lines.length - 1; i > 0; i--) {
    if (TABS.test(lines[i] ?? '') && RULE.test(lines[i - 1] ?? '')) {
      bar = i
      break
    }
  }
  if (bar < 0) return cutQuestion(lines)
  const tabs = tabsOf(lines[bar] ?? '')
  let i = bar + 1
  while (i < lines.length && !(lines[i] ?? '').trim()) i++
  if (lines[i]?.trim() === 'Review your answers') return review(lines, i + 1, tabs)
  const text: string[] = []
  for (; i < lines.length && (lines[i] ?? '').trim() && !OPTION.test(lines[i] ?? ''); i++) text.push(lines[i] ?? '')
  if (!text.length) return null
  const block = optionBlock(lines, i)
  if (!block.options.length) return null
  return {
    kind: 'question',
    tabs,
    question: questionText(text),
    options: block.options,
    next: block.next,
    cursor: cursorOf(block),
    editing: editing(lines, block.end),
    preview: block.preview,
    cut: false,
  }
}

const tabsOf = (line: string): Tab[] =>
  [...line.matchAll(/([☐☒])\s(.+?)(?=\s{2,}|\s*[✔→]|$)/g)].map(m => ({
    header: (m[2] ?? '').trim(),
    answered: m[1] === '☒',
  }))

/** The question's lines as one text. The bar goes only when every line has it: then it is Claude Code's, not the question's own. */
function questionText(text: string[]): string {
  const barred = text.every(l => QUESTION_BAR.test(l))
  return norm((barred ? text.map(l => l.replace(QUESTION_BAR, '')) : text).join(' '))
}

const cursorOf = (block: { options: DialogOption[]; next: { cursor: boolean } | null }): number | 'next' | null =>
  block.next?.cursor ? 'next' : (block.options.find(o => o.cursor)?.n ?? null)

/** The footer below the options offers "ctrl+g to edit": the cursor is on the own-answer row. A narrow pane wraps the footer. */
const editing = (lines: string[], from: number): boolean => /ctrl\+g to edit/.test(norm(lines.slice(from).join(' ')))

// The footer's first line, and "Chat about this" under the rule (numbered unless beside previews).
const FOOTER = /^\s*Enter to select\b/
const CHAT = /^(?:❯| ) (?:\d+\. )?Chat about this$/

/**
 * The bottom of a question dialog whose top is off the screen. What shows must end the way that
 * dialog ends (option rows, the own-answer row, a rule, "Chat about this", the footer) and hold
 * nothing above the first option row but the end of the question, or the end of the option
 * before it. Not read cut: a dialog with previews, and the review.
 */
function cutQuestion(lines: string[]): QuestionDialog | null {
  let last = lines.length - 1
  while (last >= 0 && !(lines[last] ?? '').trim()) last--
  if (!/Esc to cancel/.test(lines[last] ?? '')) return null
  let foot = last
  while (foot > 0 && !FOOTER.test(lines[foot] ?? '') && (lines[foot - 1] ?? '').trim()) foot--
  if (!FOOTER.test(lines[foot] ?? '')) return null
  let chat = foot - 1
  while (chat >= 0 && !(lines[chat] ?? '').trim()) chat--
  const rule = chat - 1
  if (!CHAT.test(lines[chat] ?? '') || !RULE.test(lines[rule] ?? '')) return null
  const top = lines.findIndex(l => OPTION.test(l))
  if (top < 0 || top > rule) return null
  const first = Number(OPTION.exec(lines[top] ?? '')?.[2])
  const block = optionBlock(lines.slice(0, rule), top, first)
  if (block.preview || !block.options.length || block.end !== rule) return null
  const above = lines.slice(0, top).filter(l => l.trim())
  const hidden: DialogOption[] = []
  for (let n = 1; n < first; n++) hidden.push({ n, label: '', text: '', checked: null, cursor: false, hidden: true })
  // Above option 1: the question, under its tab bar when that still shows. Above a later one:
  // the end of the option before it, indented as its description is.
  const bar = first === 1 ? above.findIndex(l => TABS.test(l)) : -1
  const question = first === 1 ? above.slice(bar + 1) : []
  if (first === 1 ? question.some(l => /^\s{3,}/.test(l)) : !above.every(l => /^\s{3,}\S/.test(l))) return null
  return {
    kind: 'question',
    tabs: bar >= 0 ? tabsOf(above[bar] ?? '') : [],
    question: question.length ? questionText(question) : '',
    options: [...hidden, ...block.options],
    next: block.next,
    cursor: cursorOf(block),
    editing: editing(lines, block.end),
    preview: false,
    cut: true,
  }
}

// Claude Code 2.1.354's question dialog. Its rule is the only line that starts at the edge.
const ASK_RULE = /^─{8,}/
const ASK_HEAD = /^ {2}Ask(?: · | {2})/
// An option row: the cursor, or an arrow on the last row shown before folded ones.
const ASK_ROW = /^ {2}([❯↑↓ ]) (\d+)\. (?:\[( |✔)\] )?(.*)$/
const ASK_NEXT = /^ {2}(❯| ) {4}(Next|Submit)$/
// What a short pane leaves out: options in their place, options and lines above the footer.
const ASK_FOLD = /^ {4}([↑↓]) (\d+) more$/
const ASK_FOLDED = /(?:^ {2}| · )\+(\d+) more options?\b/
const ASK_ABOVE = /^ ↑ (\d+) more lines?\b/
const ASK_FOOTER = /^(?:(?:↑\/↓|←\/→|enter|space|\w+\+\S+) to [^·]+ · )*esc to cancel$/
const PERM_FOOTER = /^(?:(?:tab|\w+\+\S+(?: \S+)?(?: twice)?) to [^·]+ · )*esc to cancel$/
/** A key's hint at the right end of the title's line, beside "from the general-purpose agent". */
const TITLE_HINT = /\s{2,}ctrl\+x r to report unwanted prompt$/

/** The end of a 2.1.354 dialog: the line its footer starts on, and what it says is left out above that. */
interface LowEnd {
  end: number
  /** Lines of the dialog above the screen: 1 is its rule alone. */
  above: number
  /** Options folded away. */
  folded: number
}

/** Where a dialog that ends the screen with `footer` (which a narrow pane wraps) ends, or null. The session's name may be under it. */
function lowEnd(lines: string[], footer: RegExp): LowEnd | null {
  let last = lines.findLastIndex(l => l.trim())
  if (NAMED_RULE.test(lines[last] ?? '')) last--
  while (last >= 0 && !(lines[last] ?? '').trim()) last--
  let end = -1
  for (let i = last, text = ''; i >= 0 && last - i < 5 && (lines[i] ?? '').trim(); i--) {
    text = wrapJoin(lines[i] ?? '', text)
    if (footer.test(text)) end = i
  }
  if (end < 0) return null
  let above = 0
  let folded = 0
  for (; end > 0; end--) {
    const a = ASK_ABOVE.exec(lines[end - 1] ?? '')
    const f = ASK_FOLDED.exec(lines[end - 1] ?? '')
    if (!a && !f) break
    above ||= Number(a?.[1] ?? 0)
    folded ||= Number(f?.[1] ?? 0)
  }
  return { end, above, folded }
}

const hiddenRow = (n: number): DialogOption => ({ n, label: '', text: '', checked: null, cursor: false, hidden: true })

/** The question dialog or its review as Claude Code 2.1.354 draws them, at the end of the screen. */
function askDialog(lines: string[]): QuestionDialog | ReviewDialog | null {
  const low = lowEnd(lines, ASK_FOOTER)
  if (!low) return null
  let top = low.end
  while (top > 0 && !ASK_RULE.test(lines[top - 1] ?? '')) top--
  const cut = !ASK_HEAD.test(lines[top] ?? '')
  // Without its rule a dialog starts at the top of the screen, and says what is above.
  if (top === 0 ? !low.above : cut) return null
  let i = top
  const head: string[] = []
  if (!cut) for (; i < low.end && (lines[i] ?? '').trim(); i++) head.push((lines[i] ?? '').trim())
  let row = i
  while (row < low.end && !ASK_ROW.test(lines[row] ?? '')) row++
  const from = Number(ASK_ROW.exec(row < low.end ? (lines[row] ?? '') : '')?.[2])
  if (!from) return null
  const text = lines
    .slice(i, row)
    .filter(l => l.trim() && !ASK_FOLD.test(l))
    .map(l => l.replace(/^ {2}/, ''))
  const options = Array.from({ length: from - 1 }, (_, j) => hiddenRow(j + 1))
  let next: QuestionDialog['next'] = null
  let below = low.folded - options.length
  for (const line of lines.slice(row, low.end)) {
    const m = ASK_ROW.exec(line)
    const nx = ASK_NEXT.exec(line)
    const fold = ASK_FOLD.exec(line)
    const last = options.at(-1)
    if (m) {
      if (Number(m[2]) !== options.length + 1) return null
      // shortcut: an option whose own label ends in " ✔" is not matched and is left to the terminal,
      // until one turns up.
      const rest = m[3] === undefined ? (m[4] ?? '').replace(/\s+✔$/, '') : (m[4] ?? '')
      options.push({
        n: options.length + 1,
        label: rest.trim(),
        text: norm(rest),
        spaced: /^\s/.test(rest),
        checked: m[3] === undefined ? null : m[3] === '✔',
        cursor: m[1] === '❯',
      })
    } else if (nx) next = { label: nx[2] ?? '', cursor: nx[1] === '❯' }
    else if (fold) below = Number(fold[2])
    else if (last && line.trim()) last.text = wrapJoin(last.text, line)
  }
  for (; below > 0; below--) options.push(hiddenRow(options.length + 1))
  const tabs = askTabs(head)
  // Two rows at most (a very short pane has no room for "Cancel"): a question has its own-answer row too.
  if (options.length < 3 && options[0]?.text === 'Submit answers' && (options[1]?.text ?? 'Cancel') === 'Cancel')
    return {
      kind: 'review',
      tabs,
      answers: [],
      listed: norm(text.join(' ')),
      cut,
      options,
      cursor: options.find(o => o.cursor)?.n ?? null,
    }
  if (!cut && !text.length) return null
  return {
    kind: 'question',
    tabs,
    question: text.length ? questionText(text) : '',
    options,
    next,
    cursor: cursorOf({ options, next }),
    editing: !!options.at(-1)?.cursor,
    preview: false,
    cut,
    ask: true,
  }
}

/** The tabs of the head line, which a narrow pane wraps between them. */
function askTabs(head: string[]): Tab[] {
  const bar = head.join('   ')
  if (/^Ask · /.test(bar)) return [{ header: bar.slice('Ask · '.length), answered: false }]
  return bar
    .split(/\s{2,}/)
    .slice(1, -1)
    .map(tab => ({ header: tab.replace(/ ✔$/, ''), answered: / ✔$/.test(tab) }))
}

/** Numbered rows from `start` (the first numbered `first`), each with the lines indented under it, until a rule or the footer. */
function optionBlock(
  lines: string[],
  start: number,
  first = 1,
): { options: DialogOption[]; next: { label: string; cursor: boolean } | null; preview: boolean; end: number } {
  const options: DialogOption[] = []
  let next: { label: string; cursor: boolean } | null = null
  let preview = false
  let i = start
  for (; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (RULE.test(line) || /Esc to cancel/.test(line) || /^\s*Ready to submit/.test(line)) break
    const m = OPTION.exec(line)
    if (m && Number(m[2]) === first + options.length) {
      const rest = m[4] ?? ''
      if (BOX.test(rest)) preview = true
      const label = rest.replace(BOX, '').trim()
      // spaced: the row's text starts with a space of its own (one typed before a leading dash).
      options.push({
        n: Number(m[2]),
        label,
        text: norm(label),
        spaced: /^\s/.test(rest),
        checked: m[3] === undefined ? null : m[3] === '✔',
        cursor: m[1] === '❯',
      })
      continue
    }
    const nx = NEXT.exec(line)
    if (nx && options.length) {
      next = { label: nx[2] ?? '', cursor: nx[1] === '❯' }
      continue
    }
    // Under an option: its description or the rest of a long label. Beside previews: the mockup.
    const last = options.at(-1)
    if (last && line.trim() && !preview && !next && /^\s{3,}/.test(line)) {
      last.text = wrapJoin(last.text, line)
    }
  }
  return { options, next, preview, end: i }
}

function review(lines: string[], start: number, tabs: Tab[]): ReviewDialog | null {
  const answers: { question: string; answer: string | null }[] = []
  // A question drawn with a bar before its dot has it before every line it wraps to as well.
  let barred = false
  let i = start
  for (; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (/^\s*Ready to submit/.test(line) || OPTION.test(line)) break
    const q = /^\s*(│\s+)?●\s+(.*)$/.exec(line)
    const a = /^\s*→\s+(.*)$/.exec(line)
    const last = answers.at(-1)
    if (q) {
      barred = !!q[1]
      answers.push({ question: (q[2] ?? '').trim(), answer: null })
    } else if (a && last) last.answer = (a[1] ?? '').trim()
    else if (line.trim() && last) {
      if (last.answer === null) last.question = wrapJoin(last.question, barred ? line.replace(/^\s*│ ?/, '') : line)
      else last.answer = wrapJoin(last.answer, line)
    }
  }
  while (i < lines.length && !OPTION.test(lines[i] ?? '')) i++
  const { options } = optionBlock(lines, i)
  if (!options.length) return null
  return {
    kind: 'review',
    tabs,
    answers: answers.map(a => ({ question: norm(a.question), answer: norm(a.answer ?? '') })),
    options,
    cursor: options.find(o => o.cursor)?.n ?? null,
  }
}

const CODEX_PERMISSION_TITLE = 'Would you like to run the following command?'

function codexPermission(lines: string[]): PermissionDialog | null {
  const title = lines.findLastIndex(line => line.trim() === CODEX_PERMISSION_TITLE)
  const footer = lines.findLastIndex(line => /^\s*Press enter to confirm or esc to cancel\s*$/i.test(line))
  if (title < 0 || footer <= title) return null

  const rows = lines.slice(title + 1, footer).filter(line => line.trim())
  const first = rows.findIndex(line => /^\s*(?:›\s+)?1\. Yes, proceed \(y\)$/.test(line))
  if (first < 2) return null
  const body = rows.slice(0, first)
  if (!/^\s*Environment: .+/.test(body[0] ?? '') || !body.some(line => /^\s*\$ .+/.test(line))) return null
  const choices = rows.slice(first)
  const reject = /^\s*(›\s+)?([23])\. No, and tell Codex what to do differently \(esc\)$/.exec(choices.at(-1) ?? '')
  if (!reject || Number(reject[2]) !== choices.length) return null
  if (choices.length === 3 && !/^\s*(?:›\s+)?2\. Yes, and don't ask again.+\(p\)$/.test(choices[1] ?? '')) return null
  // Require the entire command and the choices to fit in the card.
  if (body.length > BODY_LINES || body.some(line => line.length > LINE)) return null
  // "Yes" alone, so the sheet draws it as a one-time yes, not as "don't ask again" (permissionTone).
  const options = [
    {
      n: 1,
      label: 'Yes',
      text: 'Yes, proceed (y)',
      checked: null,
      cursor: /^\s*›/.test(choices[0] ?? ''),
    },
    { n: Number(reject[2]), label: 'No, cancel (esc)', text: 'No, cancel (esc)', checked: null, cursor: !!reject[1] },
  ]
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([CODEX_AGENT, body, choices.map(line => line.replace(/^\s*(?:›\s+)?/, ''))]))
    .digest('hex')
    .slice(0, 24)
  return {
    kind: 'permission',
    title: 'Codex',
    body,
    prompt: CODEX_PERMISSION_TITLE,
    options,
    cursor: options.find(option => option.cursor)?.n ?? null,
    fingerprint,
  }
}

const PERM_OPTION = /^\s{0,3}(?:(❯)\s+)?(\d+)\.\s+(.*)$/

// Only a time may change in it: anything else there would hide a part of the prompt from its fingerprint.
const BLOCK_NOTICE =
  /^⚠ Claude Code will automatically block this request in \d+:\d\d, to avoid holding up an unattended session$/

/** A prompt's text without the notice at its end that counts down, and that may come up only later. */
function untimed(body: string[]): string[] {
  const at = body.findLastIndex(l => /^\s*⚠ /.test(l))
  if (at < 0 || !BLOCK_NOTICE.test(norm(body.slice(at).join(' ')))) return body
  return body.slice(0, body.slice(0, at).findLastIndex(l => l.trim()) + 1)
}

/** The permission prompt; `low`: one that ends as Claude Code 2.1.354 draws it. */
function permissionDialog(lines: string[], low?: LowEnd): PermissionDialog | null {
  let foot = low?.end ?? -1
  for (let i = lines.length - 1; !low && i >= 0; i--) {
    if (/^\s*Esc to cancel/.test(lines[i] ?? '')) {
      foot = i
      break
    }
  }
  if (foot < 0) return null
  // The options are the numbered rows right above the footer; the prompt is the line above them.
  let first = -1
  for (let i = foot - 1; i >= 0 && foot - i < 40; i--) {
    const m = PERM_OPTION.exec(lines[i] ?? '')
    if (m && m[2] === '1') {
      first = i
      break
    }
  }
  if (first < 1) return null
  // raw: the option as drawn (its lines, without the cursor), for the fingerprint. text: for
  // reading, its lines as the terminal broke them: a path broken in the middle shows as it is
  // rather than with a space that is not in it.
  const options: DialogOption[] = []
  for (let i = first; i < foot; i++) {
    const line = lines[i] ?? ''
    // An arrow for the cursor: a pane too short for the options, not all of them are here.
    if (low && /^ [↑↓] \d+\. /.test(line)) return null
    const m = PERM_OPTION.exec(line)
    const o = options.at(-1)
    if (m && Number(m[2]) === options.length + 1) {
      const text = m[3] ?? ''
      options.push({
        n: options.length + 1,
        label: text.trim(),
        text: text.trim(),
        raw: [text],
        checked: null,
        cursor: !!m[1],
      })
    } else if (o && line.trim()) {
      o.raw?.push(line)
      o.text += `\n${line.trim()}`
    }
  }
  let p = first - 1
  while (p > 0 && !(lines[p] ?? '').trim()) p--
  const prompt = (lines[p] ?? '').trim()
  if (options.length < 2 || !prompt.endsWith('?') || !options.some(o => o.cursor)) return null
  const rule = low ? ASK_RULE : RULE
  let top = p - 1
  while (top > 0 && !rule.test(lines[top] ?? '') && p - top < 120) top--
  const ruled = rule.test(lines[top] ?? '')
  // Off the screen with its rule: the title too, unless the rule was all there was above.
  if (low && !ruled && !low.above) return null
  const cut = !!low && !ruled && low.above > 1
  const rest = lines.slice(ruled ? top + 1 : Math.max(top, 0), p).filter(l => !DASHED.test(l))
  while (rest.length && !(rest[0] ?? '').trim()) rest.shift()
  const title = cut ? '' : (rest.shift() ?? '').trim().replace(TITLE_HINT, '')
  const body = rest.filter(l => !/^\s*Tip:/.test(l))
  while (body.length && !(body.at(-1) ?? '').trim()) body.pop()
  // Nothing on the screen but the choices and the countdown: that is for the terminal.
  if (cut && !untimed(body).length) return null
  // The dialog's own one-space margin off, the tool's indentation kept.
  const shown = body.every(l => !l.trim() || l.startsWith(' ')) ? body.map(l => l.slice(1)) : body
  // Everything as drawn, every character and space: `rm -rf build_*` and `rm -rf build` must
  // not pass for the same prompt. Only where the cursor stands and a countdown are left out. Of a
  // cut one, how many lines are above the screen as well.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([title, untimed(shown), prompt, options.map(o => o.raw), ...(cut ? [low.above] : [])]))
    .digest('hex')
    .slice(0, 24)
  return {
    kind: 'permission',
    title,
    body: shown,
    prompt,
    ...(cut && { cut }),
    // Every answer goes by these: what is not here cannot be picked, on the page or past it.
    options: cut ? options.filter(o => /^No\b/.test(o.text)) : options,
    cursor: options.find(o => o.cursor)?.n ?? null,
    fingerprint,
  }
}

const BODY_LINES = 80
const LINE = 600

/**
 * The dialog for the page: what it needs to show it and answer it. A permission prompt's text,
 * and pi's, comes as drawn; what does not fit is cut with a mark ("…", `more` lines) and never
 * silently, and the fingerprint is always of the whole.
 */
export function publicDialog(d: Dialog | null | undefined): PublicDialog | null {
  if (!d) return null
  if (d.kind === 'permission') {
    return {
      kind: d.kind,
      title: clip(d.title, LINE),
      body: d.body.slice(0, BODY_LINES).map(l => clip(l, LINE)),
      more: Math.max(0, d.body.length - BODY_LINES),
      ...(d.cut && { cut: d.cut }),
      prompt: clip(d.prompt, LINE),
      options: d.options.map(o => ({ n: o.n, label: clip(o.text, LINE) })),
      fingerprint: d.fingerprint,
    }
  }
  if (d.kind === 'select' || d.kind === 'input') {
    const text = {
      title: clip(d.title, LINE),
      body: d.body.slice(0, BODY_LINES).map(l => clip(l, LINE)),
      more: Math.max(0, d.body.length - BODY_LINES),
      cut: d.cut,
      fingerprint: d.fingerprint,
    }
    return d.kind === 'select'
      ? { kind: d.kind, ...text, options: d.options.map(o => ({ n: o.n, label: clip(o.text, LINE) })) }
      : { kind: d.kind, ...text, value: clip(d.value, LINE) }
  }
  if (d.kind === 'review') return { kind: d.kind }
  return { kind: d.kind, question: clip(d.question, LIMITS.question) }
}

/**
 * The screen shows question `q` of the dialog: its text and its options in order. A cut dialog is
 * held to the same: all of the question must show, so one cut into its question or its options
 * is never taken for it (tooTall says why). Options folded away under a question that shows whole
 * are only counted.
 */
export function onQuestion(d: Dialog | null | undefined, q: FormQuestion): d is QuestionDialog {
  if (d?.kind !== 'question' || flat(d.question) !== flat(q.question)) return false
  if (d.options.length !== q.options.length + (q.preview ? 0 : 1)) return false
  return q.options.every((o, j) => d.options[j]?.hidden || flat(d.options[j]?.text).startsWith(flat(o.label)))
}

/**
 * A cut dialog that may well be question `q`, though too little of it shows to tell it from
 * another one with the same options: what shows of the question ends it, and the options on the
 * screen are its options. It only says why nothing was pressed; keys go in by onQuestion alone.
 */
export function tooTall(d: Dialog | null | undefined, q: FormQuestion): boolean {
  if (d?.kind !== 'question' || !d.cut || q.preview) return false
  if (d.options.length !== q.options.length + 1 || !flat(q.question).endsWith(flat(d.question))) return false
  const fits = q.options.every((o, j) => d.options[j]?.hidden || flat(d.options[j]?.text).startsWith(flat(o.label)))
  return fits && !onQuestion(d, q)
}

/** Which of `questions` the screen shows: its index, questions.length for the review, -1 for neither. */
export function screenIndex(d: Dialog | null | undefined, questions: FormQuestion[]): number {
  if (d?.kind === 'review') return questions.length
  return questions.findIndex(q => onQuestion(d, q))
}

/** The own answer the screen's last row holds ('' for the placeholder). */
export function typedOther(d: Dialog | null | undefined): string {
  const row = d && 'options' in d ? d.options.at(-1) : undefined
  if (!row) return ''
  return PLACEHOLDER.test(row.text) ? '' : row.text
}

/** Text on the screen is the text wanted (read flat). A long own answer may be cut short with an ellipsis; the start must agree. */
export function sameText(shown: unknown, wanted: unknown): boolean {
  const a = flat(shown)
  const b = flat(wanted)
  if (a === b) return true
  const cut = a.replace(/…$/, '')
  return a.endsWith('…') && cut.length >= 20 && b.startsWith(cut)
}

/** The review screen lists exactly these answers. */
export function reviewMatches(d: Dialog | null | undefined, questions: FormQuestion[], picks: AnswerPick[]): boolean {
  if (d?.kind !== 'review') return false
  if (d.listed !== undefined) return listsAnswers(d.listed, questions, picks)
  if (d.answers.length !== questions.length) return false
  return questions.every((q, i) => {
    const shown = d.answers[i]
    const pick = picks[i]
    return !!shown && !!pick && flat(shown.question) === flat(q.question) && sameText(shown.answer, answerText(q, pick))
  })
}

/**
 * 2.1.354's review holds these answers and nothing else: under each question's header what was
 * picked for it, in any order. Read flat and without quotes, as an answer with a comma is quoted.
 */
function listsAnswers(listed: string, questions: FormQuestion[], picks: AnswerPick[]): boolean {
  const bare = (s: string): string => flat(s).replace(/["\\]/g, '')
  // What is left of `text` after these answers, for each order they fit in.
  const after = (text: string, answers: string[]): string[] =>
    answers.length
      ? answers.flatMap((a, i) => {
          if (!text.startsWith(a)) return []
          const others = answers.filter((_, j) => j !== i)
          const left = text.slice(a.length)
          return !others.length ? [left] : left.startsWith(',') ? after(left.slice(1), others) : []
        })
      : [text]
  let left = [bare(listed)]
  for (const [i, q] of questions.entries()) {
    const pick = picks[i]
    const head = bare(`${q.header}:`)
    const answers = [
      ...(pick?.choose ?? []).map(n => q.options[n - 1]?.label ?? ''),
      ...(pick?.other ? [pick.other] : []),
    ]
    left = left.filter(s => s.startsWith(head)).flatMap(s => after(s.slice(head.length), answers.map(bare)))
  }
  return left.includes('')
}

/** The arrow keys from one row to another (the "Next" row counts as the one after the last option). */
export function arrows(from: number, to: number): ('up' | 'down')[] {
  const n = to - from
  return Array(Math.abs(n)).fill(n > 0 ? 'down' : 'up')
}

/** Row number of the cursor, with "Next" after the options. */
export const cursorRow = (d: Pick<QuestionDialog, 'cursor' | 'options'>): number | null =>
  d.cursor === 'next' ? d.options.length + 1 : d.cursor

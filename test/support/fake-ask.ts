// Claude Code 2.1.354's question dialog (the ask-* files in screens/ were read from it): FakeDialog
// with what that version draws and does otherwise. Traps included: text left in the own answer goes
// along with a picked option, a digit on "Next" does nothing, ctrl+u clears one line of a wrapped
// text and leaves the tick of an empty one, a lone multiSelect is submitted with no review, options
// fold in a short pane.
import { type DialogOptions, FakeDialog, type Question } from './fake-dialog.ts'

const RULE = '─'.repeat(60)
/** How many characters of an own answer a line of the pane holds. */
const FIELD = 40
const mark = (on: boolean): string => (on ? ' ✔' : '')

/** fold: how many option rows the pane has room for. */
export type AskOptions = Pick<DialogOptions, 'lag'> & { fold?: number }

export class FakeAsk extends FakeDialog {
  fold: number

  constructor(questions: Question[], { lag = 0, fold = 99 }: AskOptions = {}) {
    super(questions, { lag })
    this.fold = fold
    this.shown = this.render()
  }

  override get tabbed() {
    return this.total > 1
  }

  override advance() {
    const { q, s } = this
    const text = (n: number): string => (n <= q.options.length ? this.label(q, n) : s.other)
    if (q.multiSelect) s.answer = [...s.checked].map(n => (text(n).includes(',') ? `"${text(n)}"` : text(n))).join(', ')
    else s.answer = text(s.cursor) + (s.cursor <= q.options.length && s.other ? ` Note: ${s.other}` : '')
    if (!this.tabbed) return this.submit()
    this.tab++
  }

  override key(k: string) {
    if (this.tab === this.total) return super.key(k)
    const { q, s } = this
    const own = q.options.length + 1
    const onNext = s.cursor === own + 1
    if (onNext && /^[1-9]$/.test(k)) return
    if (onNext && k === 'left') {
      s.cursor = own
      return
    }
    if (k === 'up' && s.cursor === 1) {
      s.cursor = this.rows()
      return
    }
    if (k === 'ctrl+u' && this.editing()) {
      s.caret = null
      const held = s.other
      s.other = s.other.slice(0, Math.floor(Math.max(0, s.other.length - 1) / FIELD) * FIELD)
      if (held && !s.other) s.checked.delete(own)
      return
    }
    super.key(k)
  }

  override draw(): string[] {
    if (this.submitted) return super.draw()
    const answered = this.state.map(s => s.answer !== null)
    const head = this.tabbed
      ? `  Ask  ${this.questions.map((q, i) => q.header + mark(!!answered[i])).join('   ')}   Submit`
      : `  Ask · ${this.questions[0]?.header}`
    const out = ['❯ an earlier prompt that mentions 1. Red', '', '● Sure.', '', RULE, head, '']
    if (this.tab === this.total) {
      const wide = Math.max(...this.questions.map(q => q.header.length)) + 3
      for (const [i, q] of this.questions.entries())
        out.push(`  ${`${q.header}:`.padEnd(wide)}${this.state[i]?.answer ?? 'Not answered'}`)
      return [...out, '', '  ❯ 1. Submit answers', '    2. Cancel', '', '  enter to select · esc to cancel']
    }
    const { q, s } = this
    const own = q.options.length + 1
    const pad = ' '.repeat(q.multiSelect ? 11 : 7)
    out.push(`  ${q.question}`)
    // The rows shown: as many as fit, the cursor's among them.
    const last = Math.min(own, Math.max(s.cursor, this.fold))
    const first = Math.max(1, last - this.fold + 1)
    for (let n = first; n <= last; n++) {
      const edge = n === first && first > 1 ? '↑' : n === last && last < own ? '↓' : ' '
      const box = q.multiSelect ? `[${s.checked.has(n) ? '✔' : ' '}] ` : ''
      const text = n < own ? this.label(q, n) : s.other || 'Type something else'
      const lines = n < own ? [text] : (text.match(new RegExp(`.{1,${FIELD}}`, 'g')) ?? [])
      const picked = !q.multiSelect && s.answer !== null && s.answer === text
      out.push(`  ${s.cursor === n ? '❯' : edge} ${n}. ${box}${lines[0]}${mark(picked)}`)
      for (const l of lines.slice(1)) out.push(pad + l)
      const about = q.options[n - 1]?.description
      if (about) out.push(pad + about)
    }
    if (q.multiSelect) out.push(`  ${s.cursor === own + 1 ? '❯' : ' '}    ${this.tabbed ? 'Next' : 'Submit'}`)
    out.push(first > 1 || last < own ? `  +${own - (last - first + 1)} more options` : '')
    return [
      ...out,
      `  ${this.editing() ? 'enter to submit · ctrl+g to edit in Vim' : 'enter to select'} · esc to cancel`,
    ]
  }
}

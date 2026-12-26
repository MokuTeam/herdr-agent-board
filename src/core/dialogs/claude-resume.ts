// Claude Code's question on `--resume` of a long or large session (#1226), read from a plain
// capture of its pane: resume from a summary (it compacts the conversation first), the full
// session, or never be asked again. Recognised by its exact lines at the very bottom of the screen,
// so a conversation that quotes them above its input box is not taken for it.
import { stripAnsi } from './input-box.ts'

const WARNING = 'Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.'
const OPTIONS = ['Resume from summary (instant, recommended)', 'Resume full session as-is', "Don't ask again"]
// In lower case since Claude Code 2.1.354 (#1385).
const FOOTER = /^enter to confirm · esc to cancel$/i
const OPTION = /^(❯\s*)?([123])\.\s+(.+)$/
// The spinner's line while the summary is made.
const COMPACTING = /^\s*[^\p{L}\p{N}\s]\s+Compacting conversation…/mu

/** The option the cursor is on in the question (1 summary, 2 full, 3 don't ask), or null: not the question. */
export function resumeQuestion(screen: unknown): number | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  if (!FOOTER.test(lines.pop() ?? '')) return null
  const options = lines.splice(OPTION.exec(lines.at(-1) ?? '')?.[2] === '3' ? -3 : -2)
  let cursor = 0
  for (const [i, line] of options.entries()) {
    const m = OPTION.exec(line)
    if (m?.[2] !== String(i + 1) || m[3] !== OPTIONS[i] || (m[1] && cursor)) return null
    if (m[1]) cursor = i + 1
  }
  // A narrow pane wraps the warning over a few lines.
  const above = lines.slice(-4).join(' ').replace(/\s+/g, ' ')
  return options.length >= 2 && cursor && above.endsWith(WARNING) ? cursor : null
}

/** Whether Claude is compacting the conversation, as it does after "Resume from summary". */
export const compacting = (screen: unknown): boolean => COMPACTING.test(stripAnsi(String(screen ?? '')))

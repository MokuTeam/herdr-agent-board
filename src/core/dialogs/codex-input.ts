// Codex's composer, read from an ANSI capture of its pane (herdr agent read --ansi): a line that
// starts with "›" (bold) and the text after it. The placeholder ("Ask Codex to do anything") is
// drawn dim (SGR 2), so only text that is not dim is something the user typed; checked with codex
// 0.169 on its start screen and with text typed into it. Unlike Claude's box it has no rules around it.
import { HOW_TO_ANSWER as ANSWER_KEYS, choiceDialog, nonDimText, stripAnsi } from './input-box.ts'

// "› 1. Yes, proceed": the same mark in front of the highlighted option of a dialog.
const OPTION = /^\d+\.\s/
const HOW_TO_ANSWER =
  /\b(?:enter to (?:confirm|select|continue|submit)|esc(?:ape)? to (?:cancel|close|start without it))\b/i
const CODEX_CHOICE = /^\s*›\s*\S/
// What stands under a picker of Codex 0.178 and later, with no "to" in it: "enter continue · esc skip" (the
// update question, the folder trust), "enter/esc confirm · ⌃c quit" (a model that goes away).
const PICKER_KEYS = /\benter(?:\/esc)? (?:continue|confirm)\b/i
const COMPOSER_FOOTER = /\b(?:esc(?:ape)? to interrupt|\? for shortcuts|context left)\b/i

/**
 * Whether a Codex pane shows a startup/model/trust chooser dialog rather than its normal composer:
 * a numbered option (`› 1. ...`), or a non-dim choice marked `›` with a confirmation footer
 * ("Enter to confirm · Esc to cancel", etc.) among the last three non-empty lines and no normal
 * composer/working footer ("esc to interrupt", "? for shortcuts", "context left").
 */
export function codexChoiceDialog(ansiScreen: unknown): boolean {
  const rawLines = String(ansiScreen ?? '').split(/\r?\n/)
  const lines = rawLines.map(stripAnsi).filter(l => l.trim())
  if (lines.slice(-4).some(l => COMPOSER_FOOTER.test(l))) return false
  const lastChoiceRaw = [...rawLines].reverse().find(l => CODEX_CHOICE.test(stripAnsi(l)))
  if (!lastChoiceRaw) return false
  const choiceText = nonDimText(lastChoiceRaw)
    .replace(/^\s*›\s?/, '')
    .trim()
  if (!choiceText) return false
  if (OPTION.test(choiceText)) return true
  const how = lines.findIndex((l, i) => i >= lines.length - 3 && HOW_TO_ANSWER.test(l))
  return how > 0 && lines.slice(0, how).some(l => CODEX_CHOICE.test(l))
}

/**
 * Whether a Codex pane shows a dialog and not a draft that reads like an option ("1. fix the parser",
 * #1367): under the last line marked `›`, among the screen's last three non-empty lines, stands which key
 * answers it ("Press enter to continue"), or nothing but its numbered options. The composer has its
 * status line there. codexChoiceDialog also takes a numbered line over anything else: it is for whoever
 * waits and looks again.
 */
export function codexKeyedDialog(ansiScreen: unknown): boolean {
  const raw = String(ansiScreen ?? '')
    .split(/\r?\n/)
    .filter(l => stripAnsi(l).trim())
  const lines = raw.map(l => stripAnsi(l).trim())
  if (lines.slice(-4).some(l => COMPOSER_FOOTER.test(l))) return false
  const choice = lines.findLastIndex(l => CODEX_CHOICE.test(l))
  const marked = nonDimText(raw[choice] ?? '')
    .replace(/^\s*›\s?/, '')
    .trim()
  if (!marked) return false
  // A short pane cuts the hint off (#1370): the screen ends with an option then, a draft with the status line.
  if (OPTION.test(marked) && OPTION.test((lines.at(-1) ?? '').replace(/^›\s*/, ''))) return true
  // Joined: a narrow pane wraps the hint.
  const how = lines.slice(Math.max(choice + 1, lines.length - 3)).join(' ')
  return ANSWER_KEYS.test(how) || PICKER_KEYS.test(how)
}

/** Codex's question whether to update (#1342), as a card names it. */
export const CODEX_UPDATE_DIALOG = 'Codex update question (Esc skips it)'

/**
 * Whether a Codex pane stops at that question: "Update available · 0.178.0 → 0.179.0" over "Update now",
 * "Skip" and "Skip until next version" (codex-rs/tui/src/update_prompt.rs), one of them highlighted. Enter
 * takes "Update now" unless the user moved the mark, so nothing may be typed there.
 */
export function codexUpdateDialog(screen: unknown): boolean {
  const lines = stripAnsi(String(screen ?? '')).split(/\r?\n/)
  const choice = lines.findLastIndex(l => CODEX_CHOICE.test(l))
  return (
    /^\s*›\s*\d\.\s+(?:Update now\b|Skip\b)/.test(lines[choice] ?? '') &&
    lines.slice(0, choice).some(l => /^\s*Update available\b/.test(l))
  )
}

/**
 * Codex's startup question about new or changed hooks (codex-rs/tui/src/startup_hooks_review.rs, the same in
 * 0.178 and 0.180): how many it counts and which of its three options is marked. Null for anything else: a
 * screen not drawn whole, one that takes no key ("Trusting hooks...") or says that trusting them failed.
 */
export function codexHooksMenu(screen: unknown): { count: number; marked: 1 | 2 | 3 } | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  // Joined: a narrow pane wraps its lines.
  const menu = lines.slice(lines.lastIndexOf('Hooks need review')).join(' ')
  const m =
    /^Hooks need review (\d+) hooks? (?:is|are) new or changed\. Hooks can run outside the sandbox after you trust them\. (› )?1\. Review hooks (› )?2\. Trust all and continue (› )?3\. Continue without trusting \(hooks won't run\) enter confirm · esc skip$/.exec(
      menu,
    )
  const marks = m?.slice(2).flatMap((mark, i) => (mark ? [i + 1] : [])) ?? []
  return m && marks.length === 1 ? { count: Number(m[1]), marked: marks[0] as 1 | 2 | 3 } : null
}

/** Whether a Codex pane is past its startup dialogs: it shows the composer, empty or with a draft. */
export function codexComposerUp(ansiScreen: unknown): boolean {
  const lines = stripAnsi(String(ansiScreen ?? '')).split(/\r?\n/)
  return lines.some(l => l.trimStart().startsWith('›')) && !codexKeyedDialog(ansiScreen)
}

/**
 * What the user has typed into Codex's composer: '' when it is empty or shows only the dim
 * placeholder, null when the screen has no composer (nothing with "›" in front, or a dialog's
 * highlighted option). A draft over several lines gives its first line: that is enough to know one is there.
 */
export function codexDraft(ansiScreen: unknown): string | null {
  if (codexChoiceDialog(ansiScreen)) return null
  const lines = String(ansiScreen ?? '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (
      !stripAnsi(lines[i] ?? '')
        .trimStart()
        .startsWith('›')
    )
      continue
    const text = nonDimText(lines[i] ?? '')
      .replace(/^\s*›\s?/, '')
      .trim()
    return OPTION.test(text) ? null : text
  }
  return null
}

/**
 * Fixed, safe label for a confirmed Claude or Codex startup choice dialog on screen, or null when
 * no startup choice dialog is shown (`matched`: whether one is). Never returns arbitrary terminal
 * lines or secrets.
 */
export function startupDialogTitle(
  ansiScreen: unknown,
  agent: 'claude' | 'codex',
  matched = agent === 'claude' ? choiceDialog(ansiScreen) : codexChoiceDialog(ansiScreen),
): string | null {
  if (!matched) return null
  const plain = stripAnsi(String(ansiScreen ?? ''))
  if (agent === 'claude') {
    if (/\bCode Mode\b/i.test(plain)) return 'Claude Code Mode dialog'
    if (/trust this repository\b/i.test(plain)) return 'Claude repository trust dialog'
    if (/trust this folder/i.test(plain)) return 'Claude folder trust dialog'
    if (/Resuming the full session uses a lot/i.test(plain)) return 'Claude resume session dialog'
    return 'Claude startup dialog'
  }
  if (codexUpdateDialog(ansiScreen)) return CODEX_UPDATE_DIALOG
  if (codexHooksMenu(ansiScreen)) return 'Codex hooks review'
  if (/retires on|Switch to |Select a model|Choose a model/i.test(plain)) return 'Codex model selection dialog'
  if (/trust this (?:folder|directory|workspace)|Yes, proceed/i.test(plain)) return 'Codex folder trust dialog'
  return 'Codex startup dialog'
}

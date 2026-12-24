// Claude Code asks to trust a folder or its repository. Both the path and the cursor position
// come from the screen, including on older nodes that still show "Accessing workspace:". So do
// Antigravity and Codex, each with a parser of its own.
import { homedir } from 'node:os'
import { isAbsolutePath } from '../launch/names.ts'
import { underFolder } from '../own-files.ts'
import type { TrustTarget } from '../types.ts'
import { stripAnsi } from './input-box.ts'

export type TrustAnswer = 'yes' | 'no'
export interface TrustDialog {
  folder: string
  scope?: TrustTarget['scope']
  openedFrom?: string
  options: TrustAnswer[]
  selected: TrustAnswer | null
}

const OPTION = /^\s*(❯\s*)?(?:\d+\.\s*)?(.*\S)\s*$/
const TRUST_HEAD = /^\s*(?:Accessing workspace:|Trust this (folder|repository)\?)$/i

/**
 * The trust dialog at the bottom of `screen` (plain or ANSI), including its scope on 2.1.354, or
 * null when the screen does not end in one. options: ['no', 'yes'] in their order on screen;
 * selected: which one the ❯ is on, or null. The folder is the one the dialog names, its lines
 * (Claude wraps a long path) joined.
 */
export function trustDialog(screen: unknown): TrustDialog | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split(/\r?\n/)
    .map(l => l.replace(/\s+$/, ''))
  const head = lines.findLastIndex(l => TRUST_HEAD.test(l))
  if (head < 0) return null
  const scope = TRUST_HEAD.exec(lines[head] ?? '')?.[1]?.toLowerCase()
  const rest = lines.slice(head + 1)
  const question = scope ? /^\s*Files here can run code\b/i : /quick safety check|do you trust|trust the files/i
  const ask = rest.findIndex(l => question.test(l))
  if (ask <= 0) return null
  let folder = ''
  let openedFrom: string | undefined
  // Claude adds bars to the entire block only when it wraps, including "Opened from".
  const path = rest
    .slice(0, ask)
    .map(l => l.trim())
    .filter(Boolean)
  const barred = scope && path[0]?.startsWith('│')
  for (const row of path) {
    if (scope && row.startsWith('│') !== barred) return null
    const line = barred ? row.slice(1).trim() : row
    if (scope && /^Opened from(?:\s|$)/.test(line)) {
      if (scope !== 'repository' || openedFrom !== undefined) return null
      openedFrom = line.slice('Opened from'.length).trim()
    } else if (openedFrom !== undefined) openedFrom += line
    else folder += line
  }
  if (!folder || (scope && !isAbsolutePath(folder))) return null
  if (openedFrom !== undefined && !isAbsolutePath(openedFrom)) return null
  const options: TrustAnswer[] = []
  let selected: TrustAnswer | null = null
  let last = -1
  rest.slice(ask + 1).forEach((line, i) => {
    const m = OPTION.exec(line)
    const text = m?.[2]
    if (!m || text === undefined) return
    const which: TrustAnswer | null = /^yes\b.*\b(trust|proceed)\b/i.test(text)
      ? 'yes'
      : /^no\b.*\bexit\b/i.test(text)
        ? 'no'
        : null
    if (!which) return
    if (scope && which === 'yes' && text.toLowerCase() !== `yes, i trust this ${scope}`) return
    options.push(which)
    last = ask + 1 + i
    if (m[1]) selected = which
  })
  if (!options.includes('yes') || !options.includes('no')) return null
  // Only the dialog Claude shows now: under its options nothing but its own footer.
  const below = rest.slice(last + 1).filter(l => l.trim())
  if (below.length > 2 || below.some(l => !/enter to confirm|esc to cancel|to select/i.test(l))) return null
  if (scope === 'folder' || scope === 'repository')
    return { folder, scope, ...(openedFrom && { openedFrom }), options, selected }
  return { folder, options, selected }
}

const AGY_OPTION = /^\s*([>❯]\s*)?(?:\d+\.\s*)?(.*\S)\s*$/
const AGY_FOOTER = /↑\/↓\s*navigate|enter\s+(?:to\s+)?confirm|esc\s+to\s+cancel/i
const AGY_NOT_STATUS = /[─╭╮╰╯❯]|^\s*>/

/**
 * Antigravity CLI's (`agy`) folder-trust dialog at the bottom of `screen` (plain or ANSI):
 * "Accessing workspace:", the folder path (possibly wrapped), "Do you trust the contents of this
 * project?", "> Yes, I trust this folder" / "No, exit", and its "↑/↓ Navigate · enter Confirm"
 * footer (optionally followed by the model status line). Returns null when the screen does not
 * end in one. Gated to `agy` panes so Claude's parser stays unchanged.
 */
export function agyTrustDialog(screen: unknown): TrustDialog | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split(/\r?\n/)
    .map(l => l.replace(/\s+$/, ''))
  const head = lines.findLastIndex(l => /^\s*Accessing workspace:\s*$/i.test(l))
  if (head < 0) return null
  const rest = lines.slice(head + 1)
  const ask = rest.findIndex(l => /do you trust the contents of this project|do you trust|trust the files/i.test(l))
  if (ask <= 0) return null
  const folder = rest
    .slice(0, ask)
    .map(l => l.trim())
    .join('')
  const options: TrustAnswer[] = []
  let selected: TrustAnswer | null = null
  let last = -1
  rest.slice(ask + 1).forEach((line, i) => {
    const m = AGY_OPTION.exec(line)
    const text = m?.[2]
    if (!m || text === undefined) return
    const which: TrustAnswer | null = /^yes\b.*\b(trust|proceed)\b/i.test(text)
      ? 'yes'
      : /^no\b.*\bexit\b/i.test(text)
        ? 'no'
        : null
    if (!which) return
    options.push(which)
    last = ask + 1 + i
    if (m[1]) selected = which
  })
  if (!options.includes('yes') || !options.includes('no')) return null
  const below = rest.slice(last + 1).filter(l => l.trim())
  if (below.length > 2) return null
  if (below.length >= 1 && !AGY_FOOTER.test(below[0] ?? '')) return null
  if (below.length === 2 && AGY_NOT_STATUS.test(below[1] ?? '')) return null
  return { folder, options, selected }
}

// Codex's folder question, word for word as codex 0.169 to 0.180 draws it (codex-rs/tui/src/onboarding/trust_directory.rs).
const CODEX_ASK =
  'Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. ' +
  'Folder settings can run code automatically, even without a model request. ' +
  'Continue only if you trust these files. Your trust decision will be saved.'
const CODEX_REPOSITORY = 'Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:'
const CODEX_OPTION = /^(›\s*)?([12])\. (.+)$/
const CODEX_FOOTER = /^enter continue · esc (?:quit|back)(?: · (?:⌃|\^|ctrl\+)c quit)?$/

/**
 * Codex's folder question at the bottom of `screen` (plain or ANSI): "Folder access", the session's
 * folder, for one inside a Git project the repository root the answer covers (a linked worktree names
 * its main checkout there), the question, "1. Trust and continue" and "2. Quit" or "2. Back to Agent
 * Command Center". A repository question gives its root as `folder` and the session's folder as
 * `openedFrom`. Null for anything that differs: other words, a path cut in the middle ("…"), the
 * restricted folder's choices, an error under the options, Enter that also creates a Windows sandbox.
 */
export function codexTrustDialog(screen: unknown): TrustDialog | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  const head = lines.lastIndexOf('Folder access')
  if (head < 0) return null
  const rest = lines.slice(head + 1)
  const ask = rest.findIndex(l => l.startsWith('Trust this folder?'))
  const first = rest.findIndex((l, i) => i > ask && CODEX_OPTION.test(l))
  if (ask <= 0 || first < 0 || rest.slice(ask, first).join(' ') !== CODEX_ASK) return null
  const [yes, no] = rest.slice(first, first + 2).map(l => CODEX_OPTION.exec(l))
  if (yes?.[2] !== '1' || yes[3] !== 'Trust and continue') return null
  if (no?.[2] !== '2' || !/^(?:Quit|Back to Agent Command Center)$/.test(no[3] ?? '')) return null
  if (!CODEX_FOOTER.test(rest.slice(first + 2).join(' '))) return null
  const options: TrustAnswer[] = ['yes', 'no']
  const selected = yes[1] ? (no[1] ? null : 'yes') : no[1] ? 'no' : null
  const path = (from: number, to: number): string | null => {
    const shown = rest.slice(from, to).join('')
    return isAbsolutePath(shown) && !shown.includes('…') ? shown : null
  }
  const note = rest.findIndex((l, i) => i < ask && l.startsWith('Note: '))
  if (note < 0) {
    const folder = path(0, ask)
    return folder ? { folder, scope: 'folder', options, selected } : null
  }
  let end = note + 1
  while (end < ask && rest.slice(note, end).join(' ').length < CODEX_REPOSITORY.length) end++
  if (rest.slice(note, end).join(' ') !== CODEX_REPOSITORY) return null
  const openedFrom = path(0, note)
  const folder = path(end, ask)
  return openedFrom && folder ? { folder, scope: 'repository', openedFrom, options, selected } : null
}

// Claude may wrap where a space was and show the home folder as ~.
const unwrapped = (path: unknown, home: string): string =>
  String(path ?? '')
    .replace(/^~(?=$|[\\/])/, () => home)
    .replace(/\s+/g, '')

/** Whether the folder a dialog names is `cwd`, slashes one way and case folded. */
export function sameFolder(onScreen: unknown, cwd: unknown, home: string): boolean {
  const norm = (p: unknown): string =>
    unwrapped(p, home)
      .replace(/[\\/]+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase()
  return !!onScreen && norm(onScreen) === norm(cwd)
}

/** Only an explicit repository question can cover a start in a subfolder. */
export function trustFor(screen: unknown, agent: string, cwd: string, home = homedir()): TrustDialog | null {
  const dialog =
    agent === 'agy' ? agyTrustDialog(screen) : agent === 'codex' ? codexTrustDialog(screen) : trustDialog(screen)
  if (!dialog) return null
  if (dialog.scope && agent !== 'claude' && agent !== 'codex') return null
  if (dialog.scope !== 'repository') return sameFolder(dialog.folder, cwd, home) ? dialog : null
  // A linked worktree may be outside the main checkout. Its own path takes precedence.
  if (dialog.openedFrom) return sameFolder(dialog.openedFrom, cwd, home) ? dialog : null
  const platform = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(cwd) ? 'win32' : process.platform
  return underFolder(unwrapped(cwd, home), unwrapped(dialog.folder, home), platform) ? dialog : null
}

/** The key that moves the cursor one step toward "Yes", '' when it is there, null when unknown. */
export function keyTowardYes(
  dialog: Pick<TrustDialog, 'options' | 'selected'> | null | undefined,
): 'up' | 'down' | '' | null {
  if (!dialog?.selected) return null
  const at = dialog.options.indexOf(dialog.selected)
  const yes = dialog.options.indexOf('yes')
  return at === yes ? '' : at < yes ? 'down' : 'up'
}

export interface ImportsDialog {
  imports: string[]
  options: TrustAnswer[]
  selected: TrustAnswer | null
}

/**
 * Claude Code's "Allow external CLAUDE.md file imports?" dialog at the bottom of `screen`:
 * { imports, options, selected } (options ['no', 'yes'] in their order on screen), or null.
 * imports: the files it lists, as shown.
 */
export function importsDialog(screen: unknown): ImportsDialog | null {
  const lines = stripAnsi(String(screen ?? ''))
    .split(/\r?\n/)
    .map(l => l.replace(/\s+$/, ''))
  const head = lines.findLastIndex(l => /allow external CLAUDE\.md file imports\?/i.test(l))
  if (head < 0) return null
  const rest = lines.slice(head + 1)
  const list = rest.findIndex(l => /^\s*External imports:\s*$/i.test(l))
  if (list < 0) return null
  const imports: string[] = []
  for (const l of rest.slice(list + 1)) {
    if (!l.trim()) break
    imports.push(l.trim())
  }
  const options: TrustAnswer[] = []
  let selected: TrustAnswer | null = null
  let last = -1
  rest.forEach((line, i) => {
    const m = OPTION.exec(line)
    const text = m?.[2]
    if (!m || text === undefined) return
    const which: TrustAnswer | null = /^yes\b.*\ballow external imports\b/i.test(text)
      ? 'yes'
      : /^no\b.*\bdisable external imports\b/i.test(text)
        ? 'no'
        : null
    if (!which) return
    options.push(which)
    last = i
    if (m[1]) selected = which
  })
  if (!imports.length || !options.includes('yes') || !options.includes('no')) return null
  const below = rest.slice(last + 1).filter(l => l.trim())
  if (below.length > 2 || below.some(l => !/enter to confirm|esc to cancel|to select/i.test(l))) return null
  return { imports, options, selected }
}

/** Whether every import a dialog lists lies in one of `dirs` (the user's own Claude folders). */
export function ownImports(
  dialog: ImportsDialog | null | undefined,
  dirs: readonly string[],
  home: string = homedir(),
): boolean {
  const norm = (p: unknown): string =>
    String(p ?? '')
      .replace(/^~(?=$|[\\/])/, home)
      .replace(/[\\/]+/g, '/')
      .replace(/\/$/, '')
      .toLowerCase()
  const roots = dirs.map(d => `${norm(d)}/`)
  return (
    !!dialog?.imports.length &&
    dialog.imports.every(f => !norm(f).includes('/../') && roots.some(r => norm(f).startsWith(r)))
  )
}

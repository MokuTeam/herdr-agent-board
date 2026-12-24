// Claude Code's folder-trust dialog as herdr reads it from a pane (`agent read --ansi`), laid out
// as Claude draws it: the folder wrapped at the pane's width, the ❯ on the picked answer.
export type TrustOptions = { selected?: 'no' | 'yes' | null; width?: number; ansi?: boolean }

export function trustScreen(folder: string, { selected = 'no', width = 48, ansi = true }: TrustOptions = {}): string {
  const b = (s: string) => (ansi ? `\x1b[0m\x1b[1m${s}\x1b[0m` : s)
  const pick = (which: 'no' | 'yes') => (selected === which ? (ansi ? '\x1b[0m\x1b[38;2;177;185;249m❯ ' : '❯ ') : '  ')
  const lines = (folder.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).map(s => ` ${b(s)}`)
  return [
    `PS ${folder}> claude`,
    `${ansi ? '\x1b[0m\x1b[38;2;255;193;7m' : ''}${'─'.repeat(80)}${ansi ? '\x1b[0m' : ''}`,
    ` ${b('Accessing workspace:')}`,
    ...lines,
    ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known',
    " open source project, or work from your team). If not, take a moment to review what's in this folder",
    ' first.',
    " Claude Code'll be able to read, edit, and execute files here.",
    ' Security guide',
    ` ${pick('no')}No, exit`,
    ` ${pick('yes')}Yes, I trust this folder`,
    ' Enter to confirm · Esc to cancel',
  ].join('\r\n')
}

// Claude Code 2.1.354 (#1352). Short paths have no bar.
export function claudeTrustScreen(
  scope: 'folder' | 'repository',
  path = '/home/user/projects/a-rather-long-folder-name-that-wraps/\nrepo',
  selected: 'no' | 'yes' = 'no',
  openedFrom?: string,
): string {
  const bar = path.includes('\n') || openedFrom?.includes('\n') ? ' │ ' : ' '
  const block = openedFrom === undefined ? path : `${path}\nOpened from ${openedFrom}`
  return `${'─'.repeat(bar === ' ' ? 60 : 58)}
 Trust this ${scope}?

${bar}${block.replaceAll('\n', `\n${bar}`)}

 Files here can run code without asking. Learn more

 ${selected === 'no' ? '❯' : ' '} No, exit
 ${selected === 'yes' ? '❯' : ' '} Yes, I trust this ${scope}

 enter to confirm · esc to cancel`
}

export const narrowWorktree = ` Trust this repository?

 │ /home/user/work/proj
 │ Opened from /home/user/w
 │ ork/wt/one

 Files here can run code without
 asking.
 Learn more

 ❯ No, exit
   Yes, I trust this repository

 enter to confirm · esc to cancel`

// Claude Code's "Allow external CLAUDE.md file imports?" dialog as herdr reads it from a pane.
export type ImportsOptions = { files?: string[]; selected?: 'no' | 'yes' | null }

export function importsScreen({
  files = ['/Users/me/.claude/PROTOCOL.md', '/Users/me/.claude/RTK.md'],
  selected = 'no',
}: ImportsOptions = {}): string {
  const pick = (which: 'no' | 'yes') => (selected === which ? '❯' : ' ')
  return [
    ' me@Mac ~/Documents/x  claude',
    '────────────',
    '  Allow external CLAUDE.md file imports?',
    '',
    "  This project's CLAUDE.md or .claude/rules imports files outside the current working directory.",
    '',
    '  External imports:',
    ...files.map(f => `    ${f}`),
    '',
    '  Important: Only use Claude Code with files you trust.',
    '',
    `  ${pick('no')} No, disable external imports`,
    `  ${pick('yes')} Yes, allow external imports`,
    '',
    '  Enter to confirm · Esc to cancel',
  ].join('\r\n')
}

export type CodexTrustOptions = {
  /** The repository root the answer covers, for a folder inside one. */
  root?: string
  selected?: 'yes' | 'no' | null
  back?: boolean
  width?: number
  ansi?: boolean
}

/**
 * Codex's folder question as codex 0.169 to 0.180 draws it (codex-rs/tui/src/onboarding, its own
 * snapshots): words wrapped at `width`, a long path broken there, "›" on the picked answer.
 */
export function codexTrustScreen(
  folder: string,
  { root, selected = 'yes', back = false, width = 66, ansi = true }: CodexTrustOptions = {},
): string {
  const wrap = (text: string): string[] => {
    const out = ['']
    for (const word of text.split(' ')) {
      const line = out.at(-1) ?? ''
      if (!line) out[out.length - 1] = word
      else if (line.length + 1 + word.length <= width) out[out.length - 1] = `${line} ${word}`
      else out.push(word)
    }
    return out.flatMap(l => l.match(new RegExp(`.{1,${width}}`, 'g')) ?? ['']).map(l => `  ${l}`)
  }
  const dim = (lines: string[]): string[] => (ansi ? lines.map(l => `\x1b[2m${l}\x1b[0m`) : lines)
  const pick = (which: 'yes' | 'no', text: string): string =>
    selected === which ? (ansi ? `\x1b[1m\x1b[36m› ${text}\x1b[0m` : `› ${text}`) : `  ${text}`
  return [
    '',
    ansi ? '  \x1b[1mFolder access\x1b[0m' : '  Folder access',
    ...dim(wrap(folder)),
    '',
    ...(root
      ? [
          ...wrap('Note: You’re in a subdirectory of a Git project. Trusting will apply to the repository root:'),
          ...dim(wrap(root)),
          '',
        ]
      : []),
    ...wrap(
      'Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.',
    ),
    '',
    pick('yes', '1. Trust and continue'),
    pick('no', back ? '2. Back to Agent Command Center' : '2. Quit'),
    '',
    `  enter continue · esc ${back ? 'back · ^c quit' : 'quit'}`,
  ].join('\r\n')
}

// Antigravity CLI's (`agy`) folder-trust dialog as herdr reads it from a pane (#648):
// "Yes, I trust this folder" listed first and preselected with `>`, followed by its footer and model bar.
export type AgyTrustOptions = { selected?: 'yes' | 'no' | null; width?: number; ansi?: boolean; status?: string | null }

export function agyTrustScreen(
  folder: string,
  { selected = 'yes', width = 60, ansi = true, status = 'Gemini 4 Neon · high' }: AgyTrustOptions = {},
): string {
  const b = (s: string) => (ansi ? `\x1b[1m${s}\x1b[0m` : s)
  const pick = (which: 'yes' | 'no') => (selected === which ? (ansi ? '\x1b[36m> \x1b[0m' : '> ') : '  ')
  const lines = (folder.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).map(s => b(s))
  return [
    'Accessing workspace:',
    '',
    ...lines,
    '',
    'Do you trust the contents of this project?',
    '',
    'Antigravity CLI requires permission to read, edit, and execute files here.',
    '',
    `${pick('yes')}Yes, I trust this folder`,
    `${pick('no')}No, exit`,
    '',
    '  ↑/↓ Navigate · enter Confirm',
    ...(status ? [`                              ${status}`] : []),
  ].join('\r\n')
}

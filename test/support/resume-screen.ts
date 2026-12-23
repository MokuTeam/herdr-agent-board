// Claude Code 2.1.337's question on `--resume` of a large session, as `herdr pane read` captures it
// (#1226), and the screen while it makes the summary.
export const resumeScreen = (cursor: 1 | 2 | 3 = 1): string => {
  const options = ['Resume from summary (instant, recommended)', 'Resume full session as-is', "Don't ask again"]
  return [
    '',
    '  This session is 13h 29m old and 362.8k tokens.',
    '  Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.',
    ...options.map((label, i) => `  ${cursor === i + 1 ? '❯' : ' '} ${i + 1}. ${label}`),
    '  Enter to confirm · Esc to cancel',
    '',
  ].join('\n')
}

/** The same question as 2.1.354 draws it (#1385): blank lines between its parts, the footer in lower case. */
export const resumeScreen354 = (cursor: 1 | 2 | 3 = 1): string =>
  resumeScreen(cursor)
    .replace('tokens.\n', 'tokens.\n\n')
    .replace('uses less.\n', 'uses less.\n\n')
    .replace('  Enter to confirm · Esc to cancel', '\n  enter to confirm · esc to cancel')

export const COMPACTING_SCREEN = [
  '● Resumed.',
  '',
  '✻ Compacting conversation… (42s · ↑ 1.2k tokens)',
  '  ▰▰▰▱▱ 40%',
].join('\n')

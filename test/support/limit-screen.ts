// Claude Code's input box while it waits for the usage limit to reset (core/dialogs/input-box.ts).
export const limitScreen = (typed = ''): string => {
  const rule = '─'.repeat(60)
  return [
    rule,
    `❯ ${typed}`,
    rule,
    '  ⚠ Usage limit reached · limit resets 1:50pm · clau.de/wrap-up',
    '    Continuing automatically at 1:50pm · esc to cancel · /usage-credits to continue now',
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\n')
}

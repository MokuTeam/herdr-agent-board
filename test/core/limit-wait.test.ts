import { expect, test } from 'bun:test'
import { choiceDialog, inputDraft, limitWait } from '../../src/core/dialogs/input-box.ts'

// Claude Code 2.1.358 while it waits for the usage limit to reset, from the text of its screen; the
// colours are the ones it draws its rules and footer with.
const ESC = '\x1b'
const grey = (s: string): string => `${ESC}[0m${ESC}[38;2;136;136;136m${s}${ESC}[0m`
const WAIT = '    Continuing automatically at 1:50pm · esc to cancel · /usage-credits to continue now'
const screen = (text: string, waiting: string[] = [WAIT], width = 94): string =>
  [
    '✻ Churned for 2m 6s · done 10:02',
    '',
    grey(`${'─'.repeat(width - 8)} demo ─`),
    `❯ ${text}`,
    grey('─'.repeat(width)),
    grey('  ⚠ Usage limit reached · limit resets 1:50pm · clau.de/wrap-up'),
    ...waiting.map(grey),
    grey('  ctx 19% · 5h 99% · 7d 19%'),
    grey('  ⏵⏵ auto mode on (shift+tab to cycle)'),
  ].join('\n')

test('the input box over the wait for a usage limit takes text, and the wait is told', () => {
  expect(inputDraft(screen(''))).toBe('')
  expect(limitWait(screen(''))).toBe(true)
  expect(choiceDialog(screen(''))).toBe(false)
  expect(inputDraft(screen('half a line'))).toBe('half a line')
  expect(limitWait(screen('half a line'))).toBe(true)
})

test('the line is the same wrapped in a narrow pane, and in its other forms', () => {
  const narrow = [
    '    Continuing automatically at 1:50pm · esc to',
    '    cancel · /usage-credits to continue',
    '    now',
  ]
  for (const lines of [
    narrow,
    ['    Continuing automatically shortly · esc to cancel'],
    ['    Continuing automatically when the limit resets · esc to cancel'],
    ['    Continuing automatically at Dec 30, 9am · esc to cancel · /usage-credits to continue now'],
  ]) {
    expect(inputDraft(screen('', lines, 48))).toBe('')
    expect(limitWait(screen('', lines, 48))).toBe(true)
  }
})

test('anything else under the box about Esc or Enter is still a dialog', () => {
  for (const lines of [
    [WAIT, '  Enter to confirm · Esc to cancel'],
    ['    Something else · esc to cancel'],
    [`${WAIT} · esc to close`],
  ]) {
    expect(inputDraft(screen('', lines))).toBeNull()
    expect(limitWait(screen('', lines))).toBe(false)
  }
  // Quoted above the box, it is no wait.
  const quoted = [WAIT, grey('─'.repeat(40)), '❯ ', grey('─'.repeat(40)), '  ⏵⏵ auto mode on'].join('\n')
  expect(limitWait(quoted)).toBe(false)
  expect(inputDraft(quoted)).toBe('')
})

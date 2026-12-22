import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { codexChoiceDialog, codexComposerUp, codexDraft, codexKeyedDialog } from '../../src/core/dialogs/codex-input.ts'

// Codex 0.169's composer in an `herdr agent read --ansi` capture: a bold "›", the placeholder dim.
const footer = '\x1b[22m \x1b[2mGPT-6.1-Sol default · ~/work\x1b[0m\n \x1b[2m? for shortcuts\x1b[0m'
const screen = (line: string): string => `  To get started, describe a task\n\n${line}\n${footer}`

test('the dim placeholder is no draft, typed text is', () => {
  expect(codexDraft(screen('\x1b[1m›\x1b[22m \x1b[2mAsk Codex to do anything\x1b[0m'))).toBe('')
  expect(codexDraft(screen('\x1b[1m›\x1b[22m hello draft'))).toBe('hello draft')
  expect(codexDraft(screen('\x1b[1m›\x1b[22m '))).toBe('')
  expect(codexDraft(screen('› Привет, 100% мир'))).toBe('Привет, 100% мир')
})

test('the last composer on the screen counts; one above a newer line does not hide it', () => {
  expect(codexDraft(`› old text\n${screen('› new')}`)).toBe('new')
  expect(codexDraft(`${screen('› typed')}\r\nmore output`)).toBe('typed')
})

test('no composer, or the highlighted option of a dialog, is null', () => {
  expect(codexDraft('')).toBeNull()
  expect(codexDraft(undefined)).toBeNull()
  expect(codexDraft('Working (3s • esc to interrupt)')).toBeNull()
  expect(codexDraft('  Allow command?\n› 1. Yes, proceed (y)\n  2. No (esc)')).toBeNull()
})

test('#1252: codexChoiceDialog rejects real negative Codex screens (dim composer, draft, esc to interrupt, post-turn hint)', () => {
  // Empty dim composer
  expect(codexChoiceDialog('› \x1b[2mAsk Codex to do anything\x1b[0m\n  ? for shortcuts · 100% context left')).toBe(
    false,
  )
  // Typed user draft
  expect(codexChoiceDialog('› fix the bug in board.ts\n  ? for shortcuts · 95% context left')).toBe(false)
  // Working screen with esc to interrupt
  expect(codexChoiceDialog('› Working on tests...\n  esc to interrupt')).toBe(false)
  // Post-turn hint mentioning Enter to confirm in conversation text above composer
  expect(
    codexChoiceDialog(
      '• Done. Enter to confirm was mentioned in docs.\n\n› \x1b[2mAsk Codex to do anything\x1b[0m\n  ? for shortcuts · 91% context left',
    ),
  ).toBe(false)
})

test('codexKeyedDialog: a dialog says which key answers it, a draft that reads like an option does not (#1367)', () => {
  const permission = readFileSync(new URL('../support/screens/codex-permission-3.txt', import.meta.url), 'utf8')
  for (const dialog of [
    permission,
    '› 1. Yes, continue\n  2. No, quit\n\n  Press enter to continue',
    '  › Switch to GPT-6.2 Sol (recommended)\n    Keep current model for now\n\n  Enter to confirm · Esc to cancel',
    // A narrow pane wraps the hint.
    '› 1. Yes, continue\n  2. No, quit\n\n  Press enter\n  to continue',
    // A short pane cuts the hint off (#1370), whichever option is highlighted.
    '  Do you trust the contents of this directory?\n\n› 1. Yes, continue\n  2. No, quit\n\n',
    '  Do you trust the contents of this directory?\n\n  1. Yes, continue\n\x1b[36m› 2. No, quit\x1b[0m',
    '  Do you trust the contents of this directory?\n\n› 1. Yes, continue',
  ]) {
    expect(codexKeyedDialog(dialog)).toBe(true)
    expect(codexComposerUp(dialog)).toBe(false)
  }

  // Codex's status line as the footer: nothing in it says that a composer is there.
  const status = '\n\n  GPT-6.1-Sol low · /work/Acme · Acme invoices · Helper\n  ← for agents'
  expect(codexChoiceDialog(`› 1. fix the parser${status}`)).toBe(true)
  for (const composer of [
    `› 1. fix the parser${status}`,
    `› 1. fix the parser\n  2. run the tests${status}`,
    `› an earlier message\n\n• It says "Press enter to continue".\n\n› 1. fix the parser${status}`,
    `› an earlier message\n\n• Press enter to continue.\n\n› \x1b[2mAsk Codex to do anything\x1b[0m${status}`,
    `› an earlier message\n\n• Two things:\n  1. the parser\n  2. the tests\n\n› \x1b[2mAsk Codex to do anything\x1b[0m${status}`,
    screen('› 1. fix the parser'),
  ]) {
    expect(codexKeyedDialog(composer)).toBe(false)
    expect(codexComposerUp(composer)).toBe(true)
  }
  // Nothing drawn yet: neither.
  for (const blank of ['', null, '$ codex resume 01a15a8a-bd97-7701-a7f7-401e4bec3149\n']) {
    expect(codexKeyedDialog(blank)).toBe(false)
    expect(codexComposerUp(blank)).toBe(false)
  }
})

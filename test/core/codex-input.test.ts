import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  CODEX_UPDATE_DIALOG,
  codexChoiceDialog,
  codexComposerUp,
  codexDraft,
  codexHooksMenu,
  codexKeyedDialog,
  codexUpdateDialog,
  startupDialogTitle,
} from '../../src/core/dialogs/codex-input.ts'
import { hooksQuestion } from '../support/codex-hooks.ts'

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

// The pickers as Codex 0.178 draws them (its own snapshots in codex-rs/tui/src/snapshots): no "to" in the hint.
const UPDATE = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
const UPDATE_NARROW =
  '  Update available · 0.0.0\n  → 9.9.9\n  Release notes:\n  https://github.com/opena\n  i/codex/releases/latest\n↑\n› 3. Skip until next version\n\n  enter continue · esc\n  skip\n'

test('the update question is a dialog with a name of its own, whichever answer is highlighted (#1342)', () => {
  for (const shown of [
    UPDATE,
    UPDATE.replaceAll('\n', '\r\n'),
    UPDATE.replace('› 1.', '  1.').replace('  2. Skip\n', '\x1b[36m› 2. Skip\x1b[0m\n'),
    UPDATE_NARROW,
  ]) {
    expect(codexUpdateDialog(shown)).toBe(true)
    expect(codexKeyedDialog(shown)).toBe(true)
    expect(codexComposerUp(shown)).toBe(false)
    expect(codexDraft(shown)).toBeNull()
    expect(startupDialogTitle(shown, 'codex')).toBe(CODEX_UPDATE_DIALOG)
  }
})

test('the other pickers with that hint are dialogs, and not the update question (#1342)', () => {
  for (const shown of [
    '› 1. Trust and continue\n  2. Quit\n\n  enter continue · esc quit',
    '› 1. Try new model\n  2. Use existing model\n\n  enter/esc confirm · ⌃c quit',
    '› 1. Use session directory (/work/Acme)\n  2. Use current directory (/work)\n\n  enter continue · esc use session · ⌃c quit',
  ]) {
    expect(codexKeyedDialog(shown)).toBe(true)
    expect(codexUpdateDialog(shown)).toBe(false)
  }
  // Codex's notice of a new version stays in the conversation once the question is skipped.
  const after =
    '  Update available · 0.178.0 → 0.179.0\n\n› 1. Update now the docs\n\n  GPT-6.1-Sol low · /work/Acme · Helper'
  for (const composer of [
    after.replace('1. Update now the docs', 'Skip the tests'),
    after.replace('  Update', '• Update'),
  ]) {
    expect(codexUpdateDialog(composer)).toBe(false)
    expect(codexKeyedDialog(composer)).toBe(false)
  }
})

test("Codex's startup question about hooks: its count and mark, only from a screen that takes the key (#1565)", () => {
  expect(codexHooksMenu(hooksQuestion(3))).toEqual({ count: 3, marked: 1 })
  expect(codexHooksMenu(`$ codex\r\n${hooksQuestion(1, 2).replaceAll('\n', '\r\n')}\r\n\r\n`)).toEqual({
    count: 1,
    marked: 2,
  })
  expect(startupDialogTitle(hooksQuestion(3), 'codex')).toBe('Codex hooks review')
  // Codex's own snapshot, 40 columns wide.
  const narrow = hooksQuestion(2, 3)
    .replace('sandbox after', 'sandbox\n  after')
    .replace("(hooks won't", "(hooks\n     won't")
  expect(codexHooksMenu(narrow)).toEqual({ count: 2, marked: 3 })
  for (const other of [
    '',
    // While it writes the trust, and when that failed.
    hooksQuestion(2)
      .replace('them.\n', 'them.\n  Trusting hooks...\n')
      .replace(/[123]\. /g, '   ')
      .replace(/\n.*confirm.*/, ''),
    hooksQuestion(2).replace('them.\n', 'them.\n  Failed to trust hooks: config/batchWrite failed\n'),
    // Not drawn whole, no mark or two, other keys, an option more.
    hooksQuestion(2).split('\n').slice(0, -1).join('\n'),
    hooksQuestion(2, 0),
    hooksQuestion(2).replace('  2. Trust', '› 2. Trust'),
    hooksQuestion(2).replace('enter confirm', 'alt-y confirm'),
    hooksQuestion(2).replace('\n\n  enter', '\n  4. Remove them\n\n  enter'),
    // The list its first option opens, and a conversation that quotes the question.
    '  2 hooks need review before they can run\n  t trust all · enter review · esc close',
    `${hooksQuestion(3)}\n\n› Ask Codex to do anything\n  GPT-6.1-Sol default · ~/work`,
  ])
    expect(codexHooksMenu(other)).toBeNull()
})

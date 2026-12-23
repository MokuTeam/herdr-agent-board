// Claude's large-session resume question (src/core/dialogs/claude-resume.ts, #1226): recognised by
// its exact lines at the bottom of a captured screen, and nothing that only looks like it.
import { expect, test } from 'bun:test'
import { compacting, resumeQuestion } from '../../src/core/dialogs/claude-resume.ts'
import { COMPACTING_SCREEN, resumeScreen, resumeScreen354 } from '../support/resume-screen.ts'

const QUESTION = resumeScreen()

test('the captured question, with the cursor on each option, with and without escapes and CRLF', () => {
  for (const cursor of [1, 2, 3] as const) expect(resumeQuestion(resumeScreen(cursor))).toBe(cursor)
  expect(resumeQuestion(QUESTION.replaceAll('\n', '\r\n'))).toBe(1)
  expect(resumeQuestion(QUESTION.replace('❯ 1.', '\x1b[38;2;177;185;249m❯ 1.\x1b[0m'))).toBe(1)
  // A narrow pane wraps the warning; the third option may be missing.
  expect(resumeQuestion(QUESTION.replace('. Resuming from a summary', '.\n  Resuming from a summary'))).toBe(1)
  expect(resumeQuestion(QUESTION.replace(/\n +3\. [^\n]+/, ''))).toBe(1)
})

test('the question as Claude Code 2.1.354 draws it', () => {
  expect(resumeScreen354()).toContain("Don't ask again\n\n  enter to confirm · esc to cancel")
  for (const cursor of [1, 2, 3] as const) expect(resumeQuestion(resumeScreen354(cursor))).toBe(cursor)
})

test('lookalikes are not the question', () => {
  const no = [
    '',
    // Quoted in a conversation, the input box under it.
    `${QUESTION}\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ⏵⏵ bypass permissions on`,
    QUESTION.replace('uses a lot of your usage limits', 'takes longer'),
    QUESTION.replace('Resume full session as-is', 'Resume the full session'),
    QUESTION.replace(/\n +2\. [^\n]+/, ''),
    QUESTION.replace('❯ ', '  '),
    QUESTION.replace('Enter to confirm · Esc to cancel', 'Enter to select · Esc to cancel'),
    'Do you want to proceed?\n❯ 1. Yes\n  2. No\n  Enter to confirm · Esc to cancel',
    ' ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel',
  ]
  for (const screen of no) expect(resumeQuestion(screen)).toBeNull()
})

test('the compaction is the spinner line, not words about it', () => {
  expect(compacting(COMPACTING_SCREEN)).toBe(true)
  expect(compacting('· Compacting conversation…')).toBe(true)
  expect(compacting('● The wake waits while "Compacting conversation…" runs.')).toBe(false)
  expect(compacting('✻ Conversation compacted (ctrl+o for history)')).toBe(false)
})

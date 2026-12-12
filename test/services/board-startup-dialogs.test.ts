// Reproduction and regression tests for #1252: Claude Code Mode and Codex startup/model dialogs
// appearing during wake/launch before herdr knows the native session ID.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { codexChoiceDialog, codexDraft, startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import { promptScreen } from '../../src/core/dialogs/input-box.ts'
import { rememberSeen } from '../../src/core/wake/sessions.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SLEPT = Date.UTC(2026, 11, 12, 6, 5)
const configDir = (box: { env: Record<string, string | undefined> }): string =>
  join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')

const CLAUDE_CODE_MODE_SCREEN = [
  'mayk05@MacBook-M5-Pro--Mayk05 cv % board resume 8d4840d2-7ad2-422e-81a9-30db68c02ae3 --profile default',
  '',
  '───────────────────────────────────────────────────────────────────────────────────────────────',
  '  Code Mode (experimental)',
  '',
  '  In Code Mode, Claude works by writing and running JavaScript that calls its tools, instead',
  '  of calling them one at a time.',
  '',
  '  ❯ No, start without it',
  '    Yes, turn on Code Mode',
  '',
  '  Tell us how it goes with /feedback',
  '',
  '  Enter to confirm · Esc to start without it',
].join('\n')

const CODEX_MODEL_MIGRATION_SCREEN = [
  '  GPT-5.6 Sol retires on December 23, 2026.',
  '  Switch to GPT-6.2 Sol to continue working in Codex.',
  '',
  '  › Switch to GPT-6.2 Sol (recommended)',
  '    Keep current model for now',
  '',
  '  Enter to confirm · Esc to cancel',
].join('\n')

test('#1252: Claude Code Mode screen is a choice dialog with safe title', () => {
  expect(promptScreen(CLAUDE_CODE_MODE_SCREEN)).toEqual({ kind: 'dialog' })
  expect(startupDialogTitle(CLAUDE_CODE_MODE_SCREEN, 'claude')).toBe('Code Mode (experimental)')
})

test('#1252: waking Claude pane blocked on Code Mode before native SID keeps saved card reachable in Needs you', async () => {
  const box = await sandbox()
  const sid = '8d4840d2-7ad2-422e-81a9-30db68c02ae3'
  const wake = await fakeWake({
    sleeping: [
      {
        name: 'CV-master',
        pane: 'w4:pC2',
        session: sid,
        workspace: 'Work',
        slept_at: new Date(SLEPT).toISOString(),
      },
    ],
  })
  mkdirSync(configDir(box), { recursive: true })
  writeFileSync(join(configDir(box), 'config.json'), JSON.stringify({ language: 'en', wake: false, wakeUrl: wake.url }))
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w4', label: 'Work' }],
          tabs: [{ tab_id: 'w4:tBZ', workspace_id: 'w4', label: 'CV-master · Claude' }],
          panes: [
            {
              pane_id: 'w4:pC2',
              tab_id: 'w4:tBZ',
              workspace_id: 'w4',
              agent: 'claude',
              agent_session: null,
              agent_status: 'idle',
              cwd: box.dir,
            },
          ],
        },
      },
    },
    'agent read w4:pC2 --source visible --ansi': CLAUDE_CODE_MODE_SCREEN,
  })

  const out = await box.run('cli', { args: ['list'], env: { HERDR_WAKE_URL: wake.url } }).exited
  expect(out.code).toBe(0)
  const lines = out.stdout.trim().split('\n')
  // Saved card stays reachable by its name/SID (never replaced by orphan w4:pC2) and surfaces Needs you.
  expect(lines.some(l => l.includes('CV-master'))).toBe(true)
  expect(lines.some(l => l.startsWith('w4:pC2 '))).toBe(false)
})

test('#1252: Codex unnumbered model migration chooser is recognized and not misread as a user draft', () => {
  expect(codexChoiceDialog(CODEX_MODEL_MIGRATION_SCREEN)).toBe(true)
  expect(codexDraft(CODEX_MODEL_MIGRATION_SCREEN)).toBeNull()
  expect(startupDialogTitle(CODEX_MODEL_MIGRATION_SCREEN, 'codex')).toBe('GPT-5.6 Sol retires on December 23, 2026.')
})

test('#1252: wake rememberSeen does not mark waking pane without SID as exited', () => {
  const sid = '8d4840d2-7ad2-422e-81a9-30db68c02ae3'
  const prev = {
    'w4:pC2': {
      session: sid,
      name: 'CV-master',
      cwd: '/tmp/cv',
      seen_at: SLEPT - 60_000,
      slept_at: SLEPT,
    },
  }
  const r = rememberSeen(
    {
      takenAt: SLEPT + 30_000,
      workspaces: [],
      panes: [
        {
          pane_id: 'w4:pC2',
          agent: 'claude',
          agent_session: null,
          agent_status: 'idle',
          cwd: '/tmp/cv',
        },
      ],
    },
    prev,
    new Map(),
    SLEPT + 30_000,
  )
  expect(r.exited).toEqual([])
  expect(r.sessions['w4:pC2']?.session).toBe(sid)
  expect(r.sessions['w4:pC2']?.exited).toBeUndefined()
})

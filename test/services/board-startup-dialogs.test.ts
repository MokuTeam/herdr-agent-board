// Reproduction and regression tests for #1252: Claude Code Mode and Codex startup/model dialogs
// appearing during wake/launch before herdr knows the native session ID.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { saveWakeSessions } from '../../src/adapters/wake-files.ts'
import { codexChoiceDialog, codexDraft, startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import { promptScreen } from '../../src/core/dialogs/input-box.ts'
import { rememberSeen } from '../../src/core/wake/sessions.ts'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SLEPT = Date.UTC(2026, 11, 12, 6, 5)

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
  '  SECRET_TOKEN=should-never-appear-on-card',
  '  GPT-5.6 Sol retires on December 23, 2026.',
  '  Switch to GPT-6.2 Sol to continue working in Codex.',
  '',
  '  › Switch to GPT-6.2 Sol (recommended)',
  '    Keep current model for now',
  '',
  '  Enter to confirm · Esc to cancel',
].join('\n')

async function boardItems(box: Sandbox, cfg: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const { url } = await serveBoard(box, cfg)
  for (let tries = 0; ; tries++) {
    const board = (await (await fetch(`${url}/api/board`)).json()) as {
      stale: boolean
      items: Record<string, unknown>[]
    }
    if (!board.stale) return board.items
    if (tries > 200) throw new Error('the board did not refresh')
    await Bun.sleep(25)
  }
}

test('#1252: fixed safe dialog labels never leak arbitrary terminal lines', () => {
  expect(promptScreen(CLAUDE_CODE_MODE_SCREEN)).toEqual({ kind: 'dialog' })
  expect(startupDialogTitle(CLAUDE_CODE_MODE_SCREEN, 'claude')).toBe('Claude Code Mode dialog')

  expect(codexChoiceDialog(CODEX_MODEL_MIGRATION_SCREEN)).toBe(true)
  expect(codexDraft(CODEX_MODEL_MIGRATION_SCREEN)).toBeNull()
  const codexLabel = startupDialogTitle(CODEX_MODEL_MIGRATION_SCREEN, 'codex')
  expect(codexLabel).toBe('Codex model selection dialog')
  expect(codexLabel).not.toContain('SECRET_TOKEN')
})

test('#1252: waking Claude pane blocked on Code Mode before SID keeps saved card in Needs you with fixed label', async () => {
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
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w4', label: 'Work' }],
          tabs: [
            { tab_id: 'w4:tBZ', workspace_id: 'w4', label: 'CV-master · Claude' },
            { tab_id: 'w4:tX1', workspace_id: 'w4', label: 'Codex launch' },
          ],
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
            {
              pane_id: 'w4:pX1',
              tab_id: 'w4:tX1',
              workspace_id: 'w4',
              agent: 'codex',
              agent_session: null,
              agent_status: 'blocked',
              cwd: box.dir,
            },
          ],
        },
      },
    },
    'agent read w4:pC2': { text: CLAUDE_CODE_MODE_SCREEN },
    'agent read w4:pX1': { text: CODEX_MODEL_MIGRATION_SCREEN },
  })

  const items = await boardItems(box, { language: 'en', wake: false, wakeUrl: wake.url })
  const claudeCard = items.find(i => i.key === sid)
  expect(claudeCard).toMatchObject({
    key: sid,
    name: 'CV-master',
    pane: 'w4:pC2',
    status: 'blocked',
    column: 'me',
    attention: 'decision',
    question: 'Claude Code Mode dialog',
  })
  expect(items.find(i => i.key === 'pane-w4:pC2')).toBeUndefined()

  // Ordinary launch without SID that is already blocked also gets its fixed safe dialog label.
  const codexCard = items.find(i => i.key === 'pane-w4:pX1')
  expect(codexCard).toMatchObject({
    pane: 'w4:pX1',
    status: 'blocked',
    column: 'me',
    attention: 'decision',
    question: 'Codex model selection dialog',
  })
})

test('#1252: wake rememberSeen keeps wake-sessions.json + .good intact and does not mark waking pane exited', () => {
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
  expect(r.changed).toBe(false)
  expect(r.sessions['w4:pC2']?.session).toBe(sid)
  expect(r.sessions['w4:pC2']?.exited).toBeUndefined()

  // Verify saveWakeSessions keeps .good backup intact on repeated save.
  const dir = join('/tmp', `board-1252-wake-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'wake-sessions.json')
  writeFileSync(file, JSON.stringify(prev))
  saveWakeSessions(r.sessions, file)
  expect(existsSync(`${file}.good`)).toBe(true)
  expect(JSON.parse(readFileSync(`${file}.good`, 'utf8'))['w4:pC2'].session).toBe(sid)
})

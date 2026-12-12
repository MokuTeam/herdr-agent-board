// Reproduction and regression tests for #1252: Claude Code Mode and Codex startup/model dialogs
// appearing during wake/launch before herdr knows the native session ID.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { codexChoiceDialog, codexDraft, startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import { promptScreen } from '../../src/core/dialogs/input-box.ts'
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

test('#1252: collect hot path is blocked-only, keeps saved waking SID, caches by terminal_id, and invalidates on terminal change', async () => {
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
  const makeSnap = (terminalX1: string) => ({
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
            terminal_id: 'term_c2_1',
            agent: 'claude',
            agent_session: null,
            agent_status: 'idle',
            cwd: box.dir,
          },
          {
            pane_id: 'w4:pX1',
            tab_id: 'w4:tX1',
            workspace_id: 'w4',
            terminal_id: terminalX1,
            agent: 'codex',
            agent_session: null,
            agent_status: 'blocked',
            cwd: box.dir,
          },
        ],
      },
    },
  })

  box.state({
    'api snapshot': makeSnap('term_x1_1'),
    'agent read w4:pC2': { text: CLAUDE_CODE_MODE_SCREEN },
    'agent read w4:pX1': { text: CODEX_MODEL_MIGRATION_SCREEN },
  })

  const items = await boardItems(box, { language: 'en', wake: false, wakeUrl: wake.url })
  // Waking idle pane keeps its saved SID/card/name with ZERO agent read calls in collect.
  expect(items.find(i => i.key === sid)).toMatchObject({
    key: sid,
    name: 'CV-master',
    pane: 'w4:pC2',
  })
  expect(items.find(i => i.key === 'pane-w4:pC2')).toBeUndefined()
  const reads1 = box.calls().filter(c => c[0] === 'agent' && c[1] === 'read')
  expect(reads1.some(c => c[2] === 'w4:pC2')).toBe(false)
  expect(reads1.filter(c => c[2] === 'w4:pX1').length).toBe(1)

  // Blocked pane without SID gets its fixed safe dialog label in Needs you.
  expect(items.find(i => i.key === 'pane-w4:pX1')).toMatchObject({
    pane: 'w4:pX1',
    status: 'blocked',
    column: 'me',
    attention: 'decision',
    question: 'Codex model selection dialog',
  })

  // Terminal change invalidates the cache and triggers a fresh read.
  box.state({
    'api snapshot': makeSnap('term_x1_2'),
    'agent read w4:pX1': { text: '  › 1. Yes, proceed\n  Enter to confirm' },
  })
  const items2 = await boardItems(box, { language: 'en', wake: false, wakeUrl: wake.url })
  expect(items2.find(i => i.key === 'pane-w4:pX1')).toMatchObject({
    question: 'Codex folder trust dialog',
  })
})

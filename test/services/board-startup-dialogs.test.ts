// Reproduction and regression tests for #1252: Claude Code Mode and Codex startup/model dialogs
// appearing during wake/launch before herdr knows the native session ID.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { codexChoiceDialog, codexDraft, startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import { promptScreen } from '../../src/core/dialogs/input-box.ts'
import { probeWakingDialogBg, pruneStartupDialogCache } from '../../src/services/board.ts'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { sandbox } from '../support/sandbox.ts'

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

async function fetchBoard(url: string): Promise<Record<string, unknown>[]> {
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

test('#1252: non-blocking waking bg probe respects 1 in-flight per pane, global cap, and discards stale results on SID/terminal/vanish', async () => {
  const sid = '8d4840d2-7ad2-422e-81a9-30db68c02ae3'
  const resolvers: Array<(s: string) => void> = []
  let calls = 0
  const deferredRead = () => {
    calls++
    return new Promise<string>(resolve => {
      resolvers.push(resolve)
    })
  }

  // First collect returns '' immediately while read is still in-flight; second call does not spawn a duplicate read.
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_1', sid, 1000, deferredRead)).toBe('')
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_1', sid, 1100, deferredRead)).toBe('')
  expect(calls).toBe(1)

  // Once the background read resolves, the next collect returns the fixed safe label without a new read.
  resolvers[0]?.(CLAUDE_CODE_MODE_SCREEN)
  await Bun.sleep(10)
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_1', sid, 1200, deferredRead)).toBe('Claude Code Mode dialog')
  expect(calls).toBe(1)

  // Native SID arrival clears the cached label immediately.
  pruneStartupDialogCache(
    [{ pane_id: 'w4:pC2', terminal_id: 'term_1', agent: 'claude', agent_session: { value: sid } }],
    new Map([['w4:pC2', { session: sid, agent: 'claude' }]]),
  )
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_1', sid, 1300, deferredRead)).toBe('')
  expect(calls).toBe(2)

  // Empty terminal_id must not trigger a manual-resume background probe.
  let emptyTermCalls = 0
  expect(probeWakingDialogBg('w4:pEMPTY', 'claude', '', sid, 1500, async () => `${++emptyTermCalls}`)).toBe('')
  expect(emptyTermCalls).toBe(0)

  // Terminal change while in-flight invalidates the probe without freeing the slot early;
  // late resolution is discarded and does not resurrect the label.
  pruneStartupDialogCache(
    [{ pane_id: 'w4:pC2', terminal_id: 'term_2', agent: 'claude', agent_session: null }],
    new Map([['w4:pC2', { session: sid, agent: 'claude' }]]),
  )
  // Still in-flight for w4:pC2: no duplicate read starts before settlement.
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_2', sid, 1400, deferredRead)).toBe('')
  expect(calls).toBe(2)
  resolvers[1]?.(CLAUDE_CODE_MODE_SCREEN)
  await Bun.sleep(10)
  // Invalidated result was NOT published.
  expect(probeWakingDialogBg('w4:pC2', 'claude', 'term_2', sid, 1450, deferredRead)).toBe('')
  expect(calls).toBe(3)
  resolvers[2]?.('')
  await Bun.sleep(10)

  // Global cap (4): 4 hanging probes + prune + 4 new calls with new terminal_id must stay at 4 (never 8)
  // until the original 4 settle; invalidated results are discarded on settlement and slots are then freed.
  let capCalls = 0
  const capResolvers: Array<(s: string) => void> = []
  const deferredCap = () => {
    capCalls++
    return new Promise<string>(resolve => {
      capResolvers.push(resolve)
    })
  }
  for (let i = 1; i <= 4; i++) probeWakingDialogBg(`w4:pCAP${i}`, 'claude', `t${i}`, sid, 2000, deferredCap)
  expect(capCalls).toBe(4)
  pruneStartupDialogCache([], new Map())
  for (let i = 1; i <= 4; i++) probeWakingDialogBg(`w4:pCAP${i}`, 'claude', `t${i}_new`, sid, 2100, deferredCap)
  expect(capCalls).toBe(4)
  // Settle the 4 invalidated reads: slots free, none of their results are published.
  for (const r of capResolvers) r(CLAUDE_CODE_MODE_SCREEN)
  await Bun.sleep(10)
  expect(probeWakingDialogBg('w4:pCAP1', 'claude', 't1_new', sid, 2200, deferredCap)).toBe('')
  expect(capCalls).toBe(5)
  capResolvers[4]?.('')
  await Bun.sleep(10)
})

test('#1252: serveBoard keeps saved waking SID without waiting, labels blocked pane, and makes 0 calls for ordinary idle pane', async () => {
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
            { tab_id: 'w4:tID', workspace_id: 'w4', label: 'Ordinary idle' },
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
              terminal_id: 'term_x1_1',
              agent: 'codex',
              agent_session: null,
              agent_status: 'blocked',
              cwd: box.dir,
            },
            {
              pane_id: 'w4:pIDLE',
              tab_id: 'w4:tID',
              workspace_id: 'w4',
              terminal_id: 'term_idle_1',
              agent: 'claude',
              agent_session: null,
              agent_status: 'idle',
              cwd: box.dir,
            },
          ],
        },
      },
    },
    'agent read w4:pC2': { text: CLAUDE_CODE_MODE_SCREEN },
    'agent read w4:pX1': { text: CODEX_MODEL_MIGRATION_SCREEN },
    'agent read w4:pIDLE': { text: CLAUDE_CODE_MODE_SCREEN },
  })

  const srv = await serveBoard(box, { language: 'en', wake: false, wakeUrl: wake.url })
  const items = await fetchBoard(srv.url)
  expect(items.find(i => i.key === sid)).toMatchObject({
    key: sid,
    name: 'CV-master',
    pane: 'w4:pC2',
  })
  expect(items.find(i => i.key === 'pane-w4:pC2')).toBeUndefined()
  expect(items.find(i => i.key === 'pane-w4:pX1')).toMatchObject({
    pane: 'w4:pX1',
    status: 'blocked',
    column: 'me',
    attention: 'decision',
    question: 'Codex model selection dialog',
  })
  // Ordinary idle pane (not waking) gets ZERO agent read calls.
  expect(box.calls().some(c => c[0] === 'agent' && c[1] === 'read' && c[2] === 'w4:pIDLE')).toBe(false)
})

// Reproduction and regression tests for #1252: Claude Code Mode and Codex startup/model dialogs
// appearing during wake/launch before herdr knows the native session ID.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { codexChoiceDialog, codexDraft, startupDialogTitle } from '../../src/core/dialogs/codex-input.ts'
import { promptScreen } from '../../src/core/dialogs/input-box.ts'
import { probeWakingDialogBg, pruneStartupDialogCache, resumedCodexDialog } from '../../src/services/board.ts'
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

// #1370: a Codex pane resumed with `codex resume <id>` has its session from its command line, for its whole
// life, before its startup dialog is answered too.
const RESUMED = '01a15a8a-bd97-7701-a7f7-401e4bec3149'
const CODEX_TRUST_SCREEN = [
  '> You are in /home/user/Проект 100%',
  '',
  '  Do you trust the contents of this directory? Working with untrusted contents comes with higher risk.',
  '',
  '› 1. Yes, continue',
  '  2. No, quit',
  '',
  '  Press enter to continue',
].join('\n')
const codexComposer = (draft = ''): string =>
  `› ${draft || '\x1b[2mAsk Codex to do anything\x1b[0m'}\n\n  GPT-6.1-Sol low · /work/Acme · Helper\n  ← for agents`

/** Looks at one resumed pane as the board does, each time past what the cache holds; `reads` counts its screen reads. */
function resumedPane(pane: string, screen: () => string | Promise<string>) {
  let at = Date.now()
  const it = {
    reads: 0,
    async look(status: 'idle' | 'working' | 'blocked' = 'idle', opts: { terminal?: string; look?: boolean } = {}) {
      at += 11_000
      const ask = (now: number) =>
        resumedCodexDialog(pane, opts.terminal ?? 'term_1', RESUMED, status, now, opts.look ?? true, async () => {
          it.reads++
          return screen()
        })
      ask(at)
      await Bun.sleep(1)
      return ask(Date.now())
    },
  }
  return it
}

test('#1370: an ordinary resumed Codex costs two screen reads, however long it runs, with a draft like an option too', async () => {
  for (const [i, draft] of ['', 'half a thought', '1. fix the parser'].entries()) {
    const p = resumedPane(`w4:pONE${i}`, () => codexComposer(draft))
    for (let n = 0; n < 20; n++) expect(await p.look(n % 5 === 4 ? 'working' : 'idle')).toBe('')
    expect(p.reads).toBe(2)
  }
})

test('#1370: a resumed Codex says its startup dialogs while they are up, and none once they are answered', async () => {
  let screen = ''
  const p = resumedPane('w4:pDLG', () => screen)
  expect(await p.look()).toBe('')
  screen = CODEX_TRUST_SCREEN
  expect(await p.look()).toBe('Codex startup dialog')
  expect(await p.look('blocked')).toBe('Codex startup dialog')
  screen = CODEX_MODEL_MIGRATION_SCREEN
  expect(await p.look()).toBe('Codex model selection dialog')
  // Its hint cut off by a short pane.
  screen = CODEX_TRUST_SCREEN.split('\n').slice(0, -2).join('\n')
  expect(await p.look()).toBe('Codex startup dialog')
  screen = codexComposer()
  for (let n = 0; n < 4; n++) expect(await p.look()).toBe('')
  expect(p.reads).toBe(7)
})

test('#1370: a composer an earlier Codex left on the screen does not hide the dialog that comes up after it', async () => {
  let screen = codexComposer()
  const p = resumedPane('w4:pOLD', () => screen)
  expect(await p.look()).toBe('')
  screen = CODEX_TRUST_SCREEN
  expect(await p.look()).toBe('Codex startup dialog')
  // Once between two dialogs, or before a blank screen, it does not end the reads either.
  screen = codexComposer()
  expect(await p.look()).toBe('')
  screen = ''
  expect(await p.look()).toBe('')
  screen = codexComposer()
  expect(await p.look()).toBe('')
  screen = CODEX_MODEL_MIGRATION_SCREEN
  expect(await p.look()).toBe('Codex model selection dialog')
  screen = codexComposer()
  for (let n = 0; n < 4; n++) expect(await p.look()).toBe('')
  expect(p.reads).toBe(8)
})

test('#1342: past its start a resumed Codex is read only while herdr calls it blocked, and only its update question is named', async () => {
  const UPDATE = 'Codex update question (Esc skips it)'
  let screen = codexComposer()
  const p = resumedPane('w4:pLATE', () => screen)
  for (let n = 0; n < 4; n++) expect(await p.look()).toBe('')
  expect(p.reads).toBe(2)
  screen = readFileSync(new URL('../support/screens/codex-update.txt', import.meta.url), 'utf8')
  expect(await p.look()).toBe('')
  expect(p.reads).toBe(2)
  expect(await p.look('blocked')).toBe(UPDATE)
  expect(await p.look('blocked')).toBe(UPDATE)
  // Skipped: gone at once, with no read, and not back with the next approval.
  screen = CODEX_TRUST_SCREEN
  expect(await p.look()).toBe('')
  expect(p.reads).toBe(4)
  expect(await p.look('blocked')).toBe('')
  screen = codexComposer()
  for (const status of ['blocked', 'idle', 'working', 'idle'] as const) expect(await p.look(status)).toBe('')
  expect(p.reads).toBe(6)
})

test('#1370: a turn answers the dialog at once, with no read', async () => {
  let screen = CODEX_TRUST_SCREEN
  const p = resumedPane('w4:pTURN', () => screen)
  expect(await p.look()).toBe('Codex startup dialog')
  screen = codexComposer()
  expect(await p.look('working')).toBe('')
  expect(p.reads).toBe(1)
  expect(await p.look()).toBe('')
  expect(p.reads).toBe(2)
})

test('#1370: a screen that shows neither, or cannot be read, is given up on after six reads', async () => {
  const blank = resumedPane('w4:pBLANK', () => 'Loading')
  const failing = resumedPane('w4:pFAIL', () => Promise.reject(new Error('capture unavailable')))
  for (let n = 0; n < 12; n++) {
    expect(await blank.look()).toBe('')
    expect(await failing.look()).toBe('')
  }
  expect([blank.reads, failing.reads]).toEqual([6, 6])
})

test('#1370: a resumed Codex is never waited for, and never read by who collects once', async () => {
  const once = resumedPane('w4:pONCE', () => CODEX_TRUST_SCREEN)
  expect(await once.look('idle', { look: false })).toBe('')
  expect(once.reads).toBe(0)
  // What the board's own reads found is said to such a one too.
  expect(await once.look()).toBe('Codex startup dialog')
  expect(await once.look('idle', { look: false })).toBe('Codex startup dialog')
  expect(once.reads).toBe(1)

  // No terminal to tell one Codex in the pane from the next: not read.
  expect(await once.look('idle', { terminal: '' })).toBe('')
  expect(once.reads).toBe(1)

  let answer = (_: string): void => {}
  const slow = resumedPane('w4:pSLOW', () => new Promise(resolve => (answer = resolve)))
  expect(await slow.look()).toBe('')
  expect(await slow.look()).toBe('')
  expect(slow.reads).toBe(1)
  answer(CODEX_TRUST_SCREEN)
  await Bun.sleep(1)
  expect(await slow.look('idle', { look: false })).toBe('Codex startup dialog')
})

test('#1370: the id from the command line keeps what was read; its own from herdr, another id, another terminal or no Codex drops it', async () => {
  const resumed = { value: RESUMED, source: 'board:codex-resume' }
  const pane = { pane_id: 'w4:pKEEP', terminal_id: 'term_1', agent: 'codex', agent_session: resumed }
  const p = resumedPane('w4:pKEEP', () => codexComposer())
  await p.look()
  pruneStartupDialogCache([pane], new Map())
  await p.look()
  pruneStartupDialogCache([pane], new Map())
  await p.look()
  let reads = 2
  expect(p.reads).toBe(reads)
  for (const panes of [
    [{ ...pane, agent_session: { value: RESUMED, source: 'herdr:codex' } }],
    [{ ...pane, agent_session: { ...resumed, value: '01a15a8a-bd97-7701-a7f7-401e4bec3150' } }],
    [{ ...pane, terminal_id: 'term_2' }],
    [{ pane_id: 'w4:pKEEP', terminal_id: 'term_1' }],
    [],
  ]) {
    pruneStartupDialogCache(panes, new Map())
    for (let n = 0; n < 3; n++) await p.look()
    reads += 2
    expect(p.reads).toBe(reads)
  }
})

test('#1370: asleep and woken in the same terminal, a resumed Codex is read again', async () => {
  let screen = codexComposer()
  const p = resumedPane('w4:pWAKE', () => screen)
  const codex = {
    pane_id: 'w4:pWAKE',
    terminal_id: 'term_1',
    agent: 'codex',
    agent_session: { value: RESUMED, source: 'board:codex-resume' },
  }
  const asleep = new Map([['w4:pWAKE', { session: RESUMED, agent: 'codex' }]])
  for (let n = 0; n < 2; n++) expect(await p.look()).toBe('')
  // Sleep listed while its Codex still runs: nothing to read again yet.
  pruneStartupDialogCache([codex], asleep)
  expect(await p.look()).toBe('')
  expect(p.reads).toBe(2)
  // Its shell is what the pane holds now, under the composer it left.
  pruneStartupDialogCache([{ pane_id: 'w4:pWAKE', terminal_id: 'term_1' }], asleep)
  pruneStartupDialogCache([codex], asleep)
  expect(await p.look()).toBe('')
  screen = CODEX_TRUST_SCREEN
  expect(await p.look()).toBe('Codex startup dialog')
  expect(p.reads).toBe(4)
})

/** The board's own server: a screen may be read again at its next refresh, not only after 10 s. */
const LOOK_AGAIN = { BOARD_STARTUP_DIALOG_MS: '100' }

test('#1370: the card of a Codex woken in its own pane shows the dialog that is up there', async () => {
  const box = await sandbox()
  const wake = await fakeWake()
  const state = (agent: string | null, screen: string) =>
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            workspaces: [],
            tabs: [],
            panes: [
              { pane_id: 'p1', terminal_id: 'term_p1', ...(agent && { agent, agent_status: 'idle' }), cwd: box.dir },
            ],
          },
        },
      },
      'pane process-info --pane p1': {
        result: {
          process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex', 'resume', RESUMED] }] },
        },
      },
      'agent read p1': { text: screen },
    })
  state('codex', codexComposer())
  const srv = await serveBoard(box, { language: 'en', wake: false, wakeUrl: wake.url, refreshSec: 1 }, LOOK_AGAIN)
  const cardIs = async (what: string, is: (card: Record<string, unknown> | undefined) => boolean) => {
    for (let tries = 0; !is((await fetchBoard(srv.url)).find(i => i.key === RESUMED)); tries++) {
      if (tries > 300) throw new Error(`the card is not ${what}`)
      await Bun.sleep(25)
    }
  }
  const reads = () => box.calls().filter(c => c[0] === 'agent' && c[1] === 'read').length
  await cardIs('idle', c => c?.status === 'idle')
  for (let tries = 0; reads() < 2 && tries < 300; tries++) await Bun.sleep(25)

  // Wake lists it before its Codex exits, and until it sees it up again.
  wake.sleeping = [
    { name: 'Helper', pane: 'p1', session: RESUMED, agent: 'codex', slept_at: new Date(SLEPT).toISOString() },
  ]
  const asked = () => wake.requests().filter(r => r.path === '/sleeping').length
  const before = asked()
  for (let tries = 0; asked() < before + 2 && tries < 300; tries++) await Bun.sleep(25)
  expect(reads()).toBe(2)
  state(null, '$ ')
  await cardIs('asleep', c => c?.sleeping === true)
  state('codex', CODEX_TRUST_SCREEN)
  await cardIs('blocked', c => c?.status === 'blocked' && c.question === 'Codex startup dialog')
})

test('#1370: the card of a resumed Codex shows the dialog and drops it, under its own session; an ordinary one is read twice', async () => {
  const box = await sandbox()
  const ORDINARY = '01a15a8a-bd97-7701-a7f7-401e4bec3151'
  const resumedBy = (id: string) => ({
    result: { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex', 'resume', id] }] } },
  })
  const pane = (pane_id: string, agent_status: string) => ({
    pane_id,
    terminal_id: `term_${pane_id}`,
    agent: 'codex',
    agent_status,
    cwd: box.dir,
  })
  const state = (status: string) =>
    box.state({
      'api snapshot': {
        result: { snapshot: { workspaces: [], tabs: [], panes: [pane('p1', status), pane('p2', 'idle')] } },
      },
      'pane process-info --pane p1': resumedBy(RESUMED),
      'pane process-info --pane p2': resumedBy(ORDINARY),
      'agent read p1': { text: status === 'idle' ? CODEX_TRUST_SCREEN : codexComposer() },
      'agent read p2': { text: codexComposer('1. fix the parser') },
    })
  state('idle')
  const srv = await serveBoard(box, { language: 'en', wake: false, refreshSec: 1 }, LOOK_AGAIN)
  const card = async (session: string) => (await fetchBoard(srv.url)).find(i => i.key === session)
  const cardIs = async (status: string) => {
    for (let tries = 0; (await card(RESUMED))?.status !== status; tries++) {
      if (tries > 200) throw new Error(`the card is not ${status}`)
      await Bun.sleep(25)
    }
  }
  await cardIs('blocked')
  expect(await card(RESUMED)).toMatchObject({
    session: RESUMED,
    pane: 'p1',
    column: 'me',
    attention: 'decision',
    question: 'Codex startup dialog',
  })
  state('working')
  await cardIs('working')
  expect((await card(RESUMED))?.question).toBeFalsy()
  expect(await card(ORDINARY)).toMatchObject({ session: ORDINARY, pane: 'p2', status: 'idle' })
  const calls = (...words: string[]) => box.calls().filter(c => words.every((w, i) => c[i] === w)).length
  const refreshes = calls('api', 'snapshot')
  for (let tries = 0; calls('api', 'snapshot') < refreshes + 3 && tries < 300; tries++) await Bun.sleep(25)
  expect(calls('agent', 'read', 'p2')).toBe(2)
})

test('#1342: the update question is named on the card of a Codex with no session yet, resumed by its id, or named by herdr; an approval is not taken for it', async () => {
  const box = await sandbox()
  const NAMED = '01a15a8a-bd97-7701-a7f7-401e4bec3152'
  const APPROVAL = '01a15a8a-bd97-7701-a7f7-401e4bec3153'
  const shown = (name: string) => ({
    text: readFileSync(new URL(`../support/screens/${name}.txt`, import.meta.url), 'utf8'),
  })
  const pane = (pane_id: string, agent_status: string, value?: string) => ({
    pane_id,
    terminal_id: `term_${pane_id}`,
    agent: 'codex',
    agent_status,
    cwd: box.dir,
    ...(value && { agent_session: { value } }),
  })
  const state = (named: string, screen: { text: string }) =>
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            workspaces: [],
            tabs: [],
            panes: [
              pane('p1', 'blocked'),
              pane('p2', 'idle'),
              pane('p3', named, NAMED),
              pane('p4', 'blocked', APPROVAL),
            ],
          },
        },
      },
      'pane process-info --pane p2': {
        result: {
          process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ['codex', 'resume', RESUMED] }] },
        },
      },
      'agent read p1': shown('codex-update'),
      'agent read p2': shown('codex-update'),
      'agent read p3': screen,
      'agent read p4': shown('codex-permission-3'),
    })
  state('blocked', shown('codex-update'))
  const srv = await serveBoard(box, { language: 'en', wake: false, refreshSec: 1 }, LOOK_AGAIN)
  const card = async (key: string) => (await fetchBoard(srv.url)).find(i => i.key === key)
  const asks = async (key: string, question: string) => {
    for (let tries = 0; ((await card(key))?.question || '') !== question; tries++) {
      if (tries > 300) throw new Error(`${key} asks "${(await card(key))?.question}", not "${question}"`)
      await Bun.sleep(25)
    }
  }
  for (const key of ['pane-p1', RESUMED, NAMED]) {
    await asks(key, 'Codex update question (Esc skips it)')
    expect(await card(key)).toMatchObject({ status: 'blocked', column: 'me', attention: 'decision' })
  }
  expect(box.calls().some(c => c[1] === 'read' && c[2] === 'p4')).toBe(true)
  expect((await card(APPROVAL))?.question).toBeFalsy()
  // Skipped in the terminal: the card drops it, and an idle Codex herdr names is not read.
  state('idle', { text: codexComposer() })
  await asks(NAMED, '')
  // Nothing was ever typed into any of them.
  expect(box.calls().filter(c => ['prompt', 'send-keys', 'send-text', 'run'].includes(c[1] ?? ''))).toEqual([])
})

// Resume-large handling in launchRunner's untilReady (#1295): continuous-idle fallback without
// stalling for DIALOG_WAIT_MS, and late resume question drawn after empty idle polls.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resumeScreen } from '../support/resume-screen.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'

function seedTranscript(box: Sandbox, dir: string): void {
  const projects = join(box.env.HOME as string, '.claude', 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projects, { recursive: true })
  const line = { type: 'user', cwd: dir, sessionId: SID, message: { role: 'user', content: 'hi' } }
  writeFileSync(join(projects, `${SID}.jsonl`), `${JSON.stringify({ ...line, timestamp: new Date().toISOString() })}\n`)
}

const wakeLogOf = (box: Sandbox): string => {
  const file = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'wake.log')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

async function runResumeLaunch(box: Sandbox, dir: string, extraEnv: Record<string, string> = {}) {
  const code = `
    import { launchRunner, newLaunch } from ${JSON.stringify(join(root, 'src', 'services', 'launch', 'run.ts'))}
    const deps = { cfg: { wake: { resumeLarge: 'summary' } }, log: () => {} } as any
    const runner = launchRunner({ deps, step: () => {} })
    const l = newLaunch({
      name: 'BigRun',
      label: 'BigRun',
      cwd: ${JSON.stringify(dir)},
      category: 'personal',
      workspaceId: 'wA',
      workspaceLabel: 'Main',
      newWorkspace: false,
      profile: 'default',
      profileArgs: [],
      configDir: null,
      agent: 'claude',
      message: '',
      worktree: null,
    }, [], ${JSON.stringify(SID)})
    await runner.run(l)
  `
  const proc = Bun.spawn([process.execPath, '-e', code], {
    cwd: root,
    env: { ...box.env, BOARD_TEST_PACE: '0.02', ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

test('launchRunner untilReady falls back after RESUME_IDLE_WAIT_MS on continuous idle without an input box (#1295)', async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'proj')
  mkdirSync(dir, { recursive: true })
  seedTranscript(box, dir)
  const blockedPane = { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'blocked' }
  box.state({
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, { result: { pane: blockedPane } }] },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } } } },
    'pane read': { text: '' },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
  })
  const started = Date.now()
  const r = await runResumeLaunch(box, dir, { BOARD_RESUME_IDLE_WAIT_MS: '150' })
  expect(r.code, r.stderr).toBe(0)
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(box.calls().filter(c => c[0] === 'pane' && c[1] === 'read').length).toBeGreaterThanOrEqual(5)
  expect(box.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text')).toEqual([])
}, 30_000)

test('launchRunner untilReady answers a late resume question drawn after empty idle polls (#1295)', async () => {
  const box = await sandbox()
  const dir = join(box.dir, 'proj')
  mkdirSync(dir, { recursive: true })
  seedTranscript(box, dir)
  const blockedPane = { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'blocked' }
  const atAgent = (agent_status: string) => ({
    result: { agent: { agent: 'claude', agent_status, agent_session: { value: SID } } },
  })
  box.state({
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'pane run': { result: null },
    'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, { result: { pane: blockedPane } }] },
    'agent get': { seq: [atAgent('idle'), atAgent('idle'), atAgent('idle'), atAgent('working'), atAgent('idle')] },
    'pane read': {
      seq: [
        { text: '' },
        { text: '' },
        { text: '' },
        { text: '' },
        { text: '' },
        { text: '' },
        { text: resumeScreen(1) },
      ],
      until: ['pane send-keys'],
      // biome-ignore lint/suspicious/noThenProperty: fake herdr's screen after Enter
      then: { text: '' },
    },
    'pane send-keys': { result: null },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
  })
  const r = await runResumeLaunch(box, dir)
  expect(r.code, r.stderr).toBe(0)
  expect(box.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text')).toEqual([
    ['pane', 'send-keys', 'wA:p9', 'enter'],
  ])
  expect(wakeLogOf(box)).toMatch(/answered the large-session resume question in BigRun \(wA:p9\): summary/)
}, 30_000)

test('launchRunner untilReady reads a screen herdr could not show again, and says so when it never could (#1433)', async () => {
  const blockedPane = { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'blocked' }
  const failed = { error: 'timed out', code: 'timeout' }
  const box60 = `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}`
  const start = async (read: unknown, extraEnv: Record<string, string> = {}) => {
    const box = await sandbox()
    const dir = join(box.dir, 'proj')
    mkdirSync(dir, { recursive: true })
    seedTranscript(box, dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, { result: { pane: blockedPane } }] },
      'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } } } },
      'pane read': read,
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
    })
    const r = await runResumeLaunch(box, dir, extraEnv)
    return { ...r, typed: box.calls().filter(c => c[1] === 'send-keys' || c[1] === 'send-text' || c[1] === 'prompt') }
  }
  // Not the trust dialog in the launcher's reads; then two that fail, then the input box.
  const again = await start({
    seq: [{ text: '' }, { text: '' }, { text: '' }, { text: '' }, failed, failed, { text: box60 }],
  })
  expect(again.code, again.stderr).toBe(0)
  expect(again.typed).toEqual([])
  const never = await start(
    { seq: [{ text: '' }, { text: '' }, { text: '' }, { text: '' }, failed] },
    {
      BOARD_DIALOG_WAIT_MS: '400',
      BOARD_RESUME_IDLE_WAIT_MS: '100',
    },
  )
  expect(never.code).not.toBe(0)
  expect(never.stderr).toContain('herdr could not show the session’s screen')
  expect(never.typed).toEqual([])
}, 30_000)

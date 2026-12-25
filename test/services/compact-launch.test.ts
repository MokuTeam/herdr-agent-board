// Auto-compact (#1052): CLAUDE_CODE_AUTO_COMPACT_WINDOW is passed on Claude launches and
// resumes, and nothing ever types /compact.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { projectFolderName } from '../../src/core/resume.ts'
import { profileEnv } from '../../src/services/launch/launcher.ts'
import { serveBoard, sharedSandbox } from '../support/board-server.ts'
import { fakeClaudeOn } from '../support/fake-claude.ts'
import { inTerminal, root, type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

const CLI = join(root, 'src', 'entrypoints', 'cli.ts')
const SPAWN = join(root, 'src', 'entrypoints', 'spawn-agent.ts')
const SID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const READY = { result: { pane: { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'claude', agent_status: 'idle' } } }
// A resumed Claude is ready once its input box is on the screen (#1295).
const EMPTY_INPUT = `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}`
const STATE = {
  'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
  'tab rename': { result: null },
  'pane run': { result: null },
  'pane get': { seq: [{ result: { pane: { pane_id: 'wA:p9', agent: null } } }, READY] },
  'agent list': { result: { agents: [{ pane_id: 'wA:p9' }] } },
  'agent rename': { result: null },
  'agent prompt': { result: null },
  'pane read': { text: `Session renamed to: Test\n${EMPTY_INPUT}` },
  'pane send-keys': { result: null },
}

const PACED = { BOARD_TEST_PACE: '0.02' }

function boardConfig(box: Sandbox, cfg: unknown): void {
  const dir = join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg))
}

function seedCard(box: Sandbox, key: string, fields: Record<string, unknown>): void {
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${key}.json`), JSON.stringify({ key, ...fields }))
}

function seedTranscript(box: Sandbox, cwd: string, session: string): void {
  const dir = join(box.env.HOME as string, '.claude', 'projects', projectFolderName(cwd))
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, `${session}.jsonl`),
    `${JSON.stringify({ type: 'user', message: { content: 'hi' }, timestamp: new Date(0).toISOString() })}\n`,
  )
}

async function runSpawn(box: Sandbox, args: string[]) {
  const proc = Bun.spawn([process.execPath, SPAWN, ...args], {
    cwd: root,
    env: { ...box.env, ...PACED },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

function tabCreateCalls(box: Sandbox): string[][] {
  return box.calls().filter(c => c[0] === 'tab' && c[1] === 'create')
}

describe('CLAUDE_CODE_AUTO_COMPACT_WINDOW at launch and resume', () => {
  test('profileEnv sets CLAUDE_CODE_AUTO_COMPACT_WINDOW only for Claude with a token window', () => {
    expect(profileEnv({ configDir: null, nodeEnv: null, agent: 'claude', compactWindow: 300_000 })).toEqual({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000',
    })
    expect(
      profileEnv({ configDir: '/tmp/.claude-work', nodeEnv: { FOO: '1' }, agent: 'claude', compactWindow: 400_000 }),
    ).toEqual({
      FOO: '1',
      CLAUDE_CONFIG_DIR: '/tmp/.claude-work',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
    })
    expect(profileEnv({ configDir: null, nodeEnv: null, agent: 'pi', compactWindow: 300_000 })).toBeUndefined()
    expect(profileEnv({ configDir: null, nodeEnv: null, agent: 'codex', compactWindow: 300_000 })).toBeUndefined()
    expect(profileEnv({ configDir: null, nodeEnv: null, agent: 'claude', compactWindow: null })).toBeUndefined()
  })

  test('spawn-agent passes CLAUDE_CODE_AUTO_COMPACT_WINDOW from card (300k) or default (400k), never for never/unset/pi', async () => {
    const setup = async (cfg: Record<string, unknown>, card?: Record<string, unknown>) => {
      const box = await sandbox()
      box.state(STATE)
      const cwd = join(box.dir, 'proj')
      mkdirSync(cwd, { recursive: true })
      mkdirSync(join(box.env.HOME as string, '.claude'), { recursive: true })
      boardConfig(box, { language: 'en', ...cfg })
      seedTranscript(box, cwd, SID)
      if (card) seedCard(box, SID, card)
      return { box, cwd }
    }

    // Card limit 300k overrides default 400k on resume.
    {
      const { box, cwd } = await setup({ compact: { at: '400k' } }, { compactAt: '300k' })
      const r = await runSpawn(box, ['--name', 'Card', '--cwd', cwd, '--workspace', 'wA', '--resume', SID])
      expect(r.code).toBe(0)
      expect(tabCreateCalls(box)[0]).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000')
    }

    // No card limit: default 400k applies on new launch.
    {
      const { box, cwd } = await setup({ compact: { at: '400k' } })
      const r = await runSpawn(box, ['--name', 'Default', '--cwd', cwd, '--workspace', 'wA', '--brief', 'go'])
      expect(r.code).toBe(0)
      expect(tabCreateCalls(box)[0]).toContain('CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000')
    }

    // Card never overrides default 400k: env is not passed.
    {
      const { box, cwd } = await setup({ compact: { at: '400k' } }, { compactAt: 'never' })
      const r = await runSpawn(box, ['--name', 'Never', '--cwd', cwd, '--workspace', 'wA', '--resume', SID])
      expect(r.code).toBe(0)
      const args = tabCreateCalls(box)[0] ?? []
      expect(args.some(a => a.includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))).toBe(false)
    }

    // Neither card nor default: env is not passed.
    {
      const { box, cwd } = await setup({})
      const r = await runSpawn(box, ['--name', 'Plain', '--cwd', cwd, '--workspace', 'wA', '--brief', 'go'])
      expect(r.code).toBe(0)
      const args = tabCreateCalls(box)[0] ?? []
      expect(args.some(a => a.includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))).toBe(false)
    }

    // Non-Claude agent (--agent pi): env is not passed even with default 400k.
    {
      const box = await sandbox()
      box.state({
        ...STATE,
        'pane get': {
          seq: [
            { result: { pane: { pane_id: 'wA:p9', agent: null } } },
            { result: { pane: { pane_id: 'wA:p9', tab_id: 'wA:t9', agent: 'pi', agent_status: 'idle' } } },
          ],
        },
      })
      const cwd = join(box.dir, 'proj-pi')
      mkdirSync(cwd, { recursive: true })
      mkdirSync(join(box.env.HOME as string, '.claude'), { recursive: true })
      boardConfig(box, { language: 'en', compact: { at: '400k' } })
      const r = await runSpawn(box, [
        '--name',
        'Pi',
        '--cwd',
        cwd,
        '--workspace',
        'wA',
        '--agent',
        'pi',
        '--brief',
        'go',
      ])
      expect(r.code).toBe(0)
      const args = tabCreateCalls(box)[0] ?? []
      expect(args.some(a => a.includes('CLAUDE_CODE_AUTO_COMPACT_WINDOW'))).toBe(false)
    }
  })

  const shared = sharedSandbox()
  test('the running board server never types /compact even when context exceeds compactAt', async () => {
    const box = await shared()
    const cwd = join(box.dir, 'proj-server')
    mkdirSync(cwd, { recursive: true })
    seedTranscript(box, cwd, SID)
    seedCard(box, SID, { compactAt: '300k' })
    const contexts = join(box.dir, 'state', 'herdr', 'plugins', 'agent-board', 'context')
    mkdirSync(contexts, { recursive: true })
    writeFileSync(join(contexts, `${SID}.json`), JSON.stringify({ at: Date.now(), tokens: 900_000, size: 1_000_000 }))
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [{ pane_id: 'p1', agent: 'claude', agent_status: 'idle', cwd, agent_session: { value: SID } }],
            tabs: [],
            workspaces: [],
          },
        },
      },
    })
    const { url, proc } = await serveBoard(box, { language: 'en', compact: { at: '300k' } })
    try {
      const deadline = Date.now() + 5000
      while (((await (await fetch(`${url}/api/board`)).json()) as { stale: boolean }).stale) {
        if (Date.now() > deadline) throw new Error('not fresh')
        await Bun.sleep(10)
      }
      await Bun.sleep(300)
      const prompts = box.calls().filter(c => c[0] === 'agent' && c[1] === 'prompt')
      expect(prompts).toEqual([])
    } finally {
      proc.kill()
      await proc.exited
    }
  })

  test('board resume drops stale CLAUDE_CODE_AUTO_COMPACT_WINDOW after never or clear', async () => {
    const resumeFromStalePane = async (cfg: Record<string, unknown>, card: Record<string, unknown>) => {
      const box = await sandbox()
      const cwd = join(box.dir, 'proj-resume')
      const bin = join(box.dir, 'bin')
      const log = join(box.dir, 'claude.json')
      mkdirSync(cwd, { recursive: true })
      mkdirSync(join(box.env.HOME as string, '.claude'), { recursive: true })
      boardConfig(box, { language: 'en', ...cfg })
      seedTranscript(box, cwd, SID)
      seedCard(box, SID, card)
      fakeClaudeOn(bin)
      const proc = Bun.spawn([process.execPath, ...inTerminal, CLI, 'resume', SID], {
        cwd,
        env: {
          ...box.env,
          PATH: `${bin}${delimiter}${box.env.PATH}`,
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000',
          CLAUDE_CODE_SESSION_ID: '',
          FAKE_CLAUDE_LOG: log,
          FAKE_CLAUDE_SHOW: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited])
      expect([code, stderr]).toEqual([0, ''])
      return JSON.parse(readFileSync(log, 'utf8')) as { env: Record<string, string | null> }
    }

    // After compact --at never, board resume drops the pane's stale 300000 even with default 400k.
    const neverLog = await resumeFromStalePane({ compact: { at: '400k' } }, { compactAt: 'never' })
    expect(neverLog.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeNull()

    // After compact --clear (compactAt: '') with no default, board resume drops the pane's stale 300000.
    const clearedLog = await resumeFromStalePane({}, { compactAt: '' })
    expect(clearedLog.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeNull()

    // With a new limit (500k), board resume updates CLAUDE_CODE_AUTO_COMPACT_WINDOW to 500000.
    const updatedLog = await resumeFromStalePane({ compact: { at: '400k' } }, { compactAt: '500k' })
    expect(updatedLog.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('500000')
  })
})

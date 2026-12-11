import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SPAWN = join(root, 'src', 'entrypoints', 'spawn-agent.ts')
const PACED = { BOARD_TEST_PACE: '0.02' }

const DISPLAY_NAME = 'TRIPIO · Алиса готов в оверлее Кухни'
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const START_ID = '22222222-3333-4444-8555-666666666666'
const AGY_ID = '33333333-4444-4555-8666-777777777777'
const CODEX_ID = '44444444-5555-4666-8777-888888888888'

async function runSpawn(box: Sandbox, args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, SPAWN, ...args], {
    cwd: root,
    env: { ...box.env, ...PACED, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

const cardOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

describe('spawn-agent card.name persistence (#1248)', () => {
  test('Claude fresh spawn persists human-readable --name on card even when /rename fails and herdr slug is technical', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'claude',
                agent_status: 'idle',
                agent_session: { value: CLAUDE_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      // Simulate native /rename failing / never confirming.
      'agent prompt': { error: { code: 'agent_prompt_stalled', message: 'stalled' } },
      'pane read': { text: '> \n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--session-id',
      CLAUDE_ID,
    ])
    expect(r.code, r.stderr).toBe(0)
    // Herdr slug is distinct from the human-readable display name.
    expect(r.stdout.trim()).toContain(`name=${DISPLAY_NAME}`)
    expect(r.stdout.trim()).not.toContain(`agent=${DISPLAY_NAME}`)
    // Card persists the exact human-readable name with Cyrillic, spaces, and punctuation.
    const card = cardOf(box, CLAUDE_ID)
    expect(card).toMatchObject({ name: DISPLAY_NAME })
    // Board display formula (board.ts: card.name || autoName) shows DISPLAY_NAME instead of tripio-60.
    const autoName = 'tripio-60'
    const displayed = (typeof card?.name === 'string' && card.name) || autoName
    expect(displayed).toBe(DISPLAY_NAME)
  })

  test('Claude fresh spawn without --session-id persists --name onto the reported session card', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'claude',
                agent_status: 'idle',
                agent_session: { value: CLAUDE_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { error: { code: 'agent_prompt_stalled', message: 'stalled' } },
      'pane read': { text: '> \n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, ['--name', DISPLAY_NAME, '--cwd', dir, '--workspace', 'wA'])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, CLAUDE_ID)).toMatchObject({ name: DISPLAY_NAME })
  })

  test('Antigravity fresh spawn persists --name onto conversation card even when /rename does not confirm and drops stray startup card', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      // Native /rename does not confirm.
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'agy',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--session-id',
      START_ID,
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, AGY_ID)).toMatchObject({ name: DISPLAY_NAME })
    expect(cardOf(box, START_ID)).toBeNull()
  })

  test('Codex fresh spawn persists --name onto late SID after brief', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'idle',
                agent_session: null,
              },
            },
          },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'working',
                agent_session: null,
              },
            },
          },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'working',
                agent_session: { value: CODEX_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': {
        seq: [
          { text: '› \ngpt-5 · ready\n' },
          { text: `› \ngpt-5 · ${DISPLAY_NAME}\n` },
          { text: `› \ngpt-5 · ${DISPLAY_NAME}\n` },
        ],
      },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'codex',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--brief',
      'Check status',
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, CODEX_ID)).toMatchObject({ name: DISPLAY_NAME })
    expect(cardOf(box, 'pane-wA:p9')).toBeNull()
  })

  test('Resume without a new name keeps existing card.name untouched', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(join(box.cards, `${AGY_ID}.json`), JSON.stringify({ key: AGY_ID, name: 'Сохранённое имя' }))
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'agy',
      '--resume',
      AGY_ID,
      '--name',
      'Ignored Resume Name',
      '--cwd',
      dir,
      '--workspace',
      'wA',
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, AGY_ID)).toMatchObject({ name: 'Сохранённое имя' })
  })
})

// `board resume --agy <id>` (#631): what wake types into a sleeping Antigravity session's pane.
// Runs `agy` with the interactive flags kept from wake-agy.json (or `launch.agy` fallback),
// `--conversation <id>`, in the session's project folder (spaces, Cyrillic, %). Asks herdr nothing.
// A conversation `board switch` has just written (#1117) has no summaries row yet: it starts in the
// folder its own database names.

import { Database } from 'bun:sqlite'
import { expect, setDefaultTimeout, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AGY_SCHEMA, trajectoryMetadataBlob } from '../../src/core/agy-conversation.ts'
import { inTerminal, root, type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(20_000)

const ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
const WINDOWS = process.platform === 'win32'
const PROJECT = 'Проект x 50%'

function fakeAgyOn(bin: string): void {
  mkdirSync(bin, { recursive: true })
  const script = join(bin, 'fake-agy.ts')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
const log = process.env.FAKE_AGY_LOG
if (log) writeFileSync(log, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))
process.exit(Number(process.env.FAKE_AGY_EXIT ?? 0))
`,
  )
  if (WINDOWS) {
    writeFileSync(join(bin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  } else {
    const file = join(bin, 'agy')
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(file, 0o755)
  }
}

interface Set {
  bin: string
  log: string
  agyRoot: string
  project: string
}

/**
 * `row: false` leaves the conversation out of conversation_summaries.db, as agy does until it opens
 * one; `workspace` writes its database (agy's schema) naming that folder, as `board switch` writes it.
 */
function setUp(
  box: Sandbox,
  o: { config?: Record<string, unknown>; dbOnly?: boolean; row?: boolean; workspace?: string } = {},
): Set {
  const home = box.env.USERPROFILE as string
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({ language: 'en', port: 9, ...o.config }))
  const project = join(home, PROJECT)
  mkdirSync(project, { recursive: true })
  const agyRoot = join(box.dir, 'agy-root')
  if (o.workspace) {
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
    const conv = new Database(join(agyRoot, 'conversations', `${ID}.db`))
    for (const sql of AGY_SCHEMA) conv.exec(sql)
    conv.query("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      trajectoryMetadataBlob({
        cascade: ID,
        workspaceUri: pathToFileURL(o.workspace).href,
        createdAt: 1,
        id: '7f7f7f7f-0000-4000-8000-000000000001',
      }),
    )
    conv.close(false)
  } else if (o.dbOnly) {
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
    writeFileSync(join(agyRoot, 'conversations', `${ID}.db`), '')
  } else {
    const logs = join(agyRoot, 'brain', ID, '.system_generated', 'logs')
    mkdirSync(logs, { recursive: true })
    writeFileSync(join(logs, 'transcript.jsonl'), '{"type":"USER_INPUT","content":"hi"}\n')
  }
  const db = new Database(join(agyRoot, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT,
    agent_name TEXT, parent_conversation_id TEXT, killed INTEGER
  )`)
  if (o.row !== false)
    db.query(
      `INSERT INTO conversation_summaries VALUES (?, 'Gemini Dev', 'hi', 1, '2026-11-23T15:00:00Z', ?, 'CASCADE_RUN_STATUS_IDLE', '', '', 0)`,
    ).run(ID, JSON.stringify([`file://${project.replace(/\\/g, '/')}`]))
  db.close()

  const bin = join(box.dir, 'bin')
  fakeAgyOn(bin)
  return { bin, log: join(box.dir, 'agy.json'), agyRoot, project }
}

function sleeper(box: Sandbox, s: Set, fields: Record<string, unknown>): void {
  const state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
  mkdirSync(state, { recursive: true })
  const entry = { session: ID, name: 'Gemini Dev', pane: 'w5:p9', cwd: s.project, argv: [], slept_at: 1, ...fields }
  writeFileSync(join(state, 'wake-agy.json'), JSON.stringify({ [ID]: entry }))
}

async function resumeAgy(
  box: Sandbox,
  args: string[],
  s: Set,
): Promise<{ code: number; out: string; agy: { args: string[]; cwd: string } | null }> {
  const proc = Bun.spawn([process.execPath, ...inTerminal, join(root, 'src/entrypoints/cli.ts'), 'resume', ...args], {
    cwd: box.dir,
    env: {
      ...box.env,
      PATH: `${s.bin}${delimiter}${box.env.PATH}`,
      ANTIGRAVITY_APP_DATA_DIR: s.agyRoot,
      FAKE_AGY_LOG: s.log,
      FAKE_AGY_EXIT: '7',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const agy = existsSync(s.log) ? JSON.parse(readFileSync(s.log, 'utf8')) : null
  return { code, out: `${stdout}${stderr}`.trim(), agy }
}

test('board resume --agy: keeps interactive flags from wake-agy.json, runs in sleeper cwd, exits with agy code, asks herdr nothing', async () => {
  const box = await sandbox()
  const s = setUp(box)
  sleeper(box, s, {
    argv: [
      'agy',
      '--dangerously-skip-permissions',
      '--mode',
      'auto',
      '--conversation',
      '00000000-0000-0000-0000-000000000000',
      'old prompt',
    ],
  })
  const r = await resumeAgy(box, ['--agy', ID], s)
  expect(r.code).toBe(7)
  expect(r.agy).toEqual({
    args: ['--dangerously-skip-permissions', '--mode', 'auto', '--conversation', ID],
    cwd: s.project,
  })
  expect(box.calls()).toEqual([])
})

test('board resume --agy: falls back to launch.agy and conversation_summaries.db cwd, and accepts DB-only conversations', async () => {
  const box = await sandbox()
  const s = setUp(box, {
    config: { launch: { agy: ['agy', '--dangerously-skip-permissions'] } },
    dbOnly: true,
  })
  const r = await resumeAgy(box, ['--agy', ID.toUpperCase()], s)
  expect(r.code).toBe(7)
  expect(r.agy).toEqual({
    args: ['--dangerously-skip-permissions', '--conversation', ID.toUpperCase()],
    cwd: s.project,
  })
})

test('board resume --agy: comes back on the model it was on, unless that is the default or another is asked for (#1792)', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const dir = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board', 'agy-models')
  mkdirSync(dir, { recursive: true })
  const on = (model: unknown) => writeFileSync(join(dir, `${ID}.json`), JSON.stringify(model))
  const args = async (...more: string[]) => (await resumeAgy(box, ['--agy', ID, ...more], s)).agy?.args

  sleeper(box, s, { argv: ['agy', '--mode', 'auto'] })
  expect(await args()).toEqual(['--mode', 'auto', '--conversation', ID])
  on({ model: 'claude-sonnet-5-5-medium', group: '3p', own: true })
  expect(await args()).toEqual(['--mode', 'auto', '--model', 'claude-sonnet-5-5-medium', '--conversation', ID])
  expect(await args('--model', 'other-1')).toEqual(['--mode', 'auto', '--model', 'other-1', '--conversation', ID])
  on({ model: 'gemini-pro-orchestrator-neon', group: 'gemini' })
  expect(await args()).toEqual(['--mode', 'auto', '--conversation', ID])
  sleeper(box, s, { argv: ['agy', '--model', 'gemini-4-neon-high'] })
  expect(await args()).toEqual(['--model', 'gemini-pro-orchestrator-neon', '--conversation', ID])
  on('broken')
  expect(await args()).toEqual(['--model', 'gemini-4-neon-high', '--conversation', ID])
})

test('board resume --agy: missing conversation or invalid id is refused without running agy', async () => {
  const box = await sandbox()
  const s = setUp(box)
  const none = await resumeAgy(box, ['--agy', '00000000-0000-0000-0000-000000000000'], s)
  expect(none.code).toBe(1)
  expect(none.out).toMatch(/no Antigravity conversation/)
  expect(none.agy).toBeNull()

  const bad = await resumeAgy(box, ['--agy', 'a;b'], s)
  expect(bad.code).toBe(1)
  expect(bad.out).toMatch(/not an Antigravity conversation id/)
  expect(bad.agy).toBeNull()
})

test('board resume --agy: a conversation with no summaries row starts in the folder its own database names (#1117)', async () => {
  const box = await sandbox()
  const workspace = join(box.env.USERPROFILE as string, 'Другой проект 50%')
  mkdirSync(workspace, { recursive: true })
  const s = setUp(box, { row: false, workspace })
  const r = await resumeAgy(box, ['--agy', ID, '--model', 'gemini-3.1-pro'], s)
  expect(r.code).toBe(7)
  expect(r.agy).toEqual({ args: ['--model', 'gemini-3.1-pro', '--conversation', ID], cwd: workspace })
  expect(box.calls()).toEqual([])
})

test('board resume --agy: a summaries row or a sleeper still decides the folder over the database (#1117)', async () => {
  const box = await sandbox()
  const elsewhere = join(box.env.USERPROFILE as string, 'elsewhere')
  mkdirSync(elsewhere, { recursive: true })
  const s = setUp(box, { workspace: elsewhere })
  expect((await resumeAgy(box, ['--agy', ID], s)).agy?.cwd).toBe(s.project)

  const box2 = await sandbox()
  const elsewhere2 = join(box2.env.USERPROFILE as string, 'elsewhere')
  mkdirSync(elsewhere2, { recursive: true })
  const s2 = setUp(box2, { row: false, workspace: elsewhere2 })
  sleeper(box2, s2, {})
  expect((await resumeAgy(box2, ['--agy', ID], s2)).agy?.cwd).toBe(s2.project)
})

test('board resume --agy: no row and a database that names no folder runs agy where it was typed, as before', async () => {
  const box = await sandbox()
  const s = setUp(box, { row: false, dbOnly: true })
  const r = await resumeAgy(box, ['--agy', ID], s)
  expect(r.code).toBe(7)
  expect(r.agy?.cwd).toBe(box.dir)
})

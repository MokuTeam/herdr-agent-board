import { Database } from 'bun:sqlite'
import { describe, expect, onTestFinished, test } from 'bun:test'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { AgyForkSupport } from '../../src/adapters/agy-fork.ts'
import { createAgyHome } from '../../src/adapters/agy-home.ts'
import { type ClaudeHome, createClaudeHome } from '../../src/adapters/claude-home.ts'
import { CODE_MODE_SETTINGS, NO_HOOKS_SETTINGS } from '../../src/core/pilot-call.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { createNodePilotCall } from '../../src/services/node/pilot-call.ts'
import { createNodePilotCalls } from '../../src/services/nodes/pilot-call.ts'

const SID = '11111111-2222-3333-4444-555555555555'

function makeEnv(): {
  root: string
  homeDir: string
  claudeDir: string
  writeTranscript: (folderKeyCwd: string, lines: Record<string, unknown>[]) => string
} {
  const root = mkdtempSync(join(tmpdir(), 'node-pilot-call-unit-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, 'home')
  const claudeDir = join(homeDir, '.claude')
  mkdirSync(join(claudeDir, 'projects'), { recursive: true })
  const writeTranscript = (folderKeyCwd: string, lines: Record<string, unknown>[]) => {
    const dir = join(claudeDir, 'projects', projectFolderName(folderKeyCwd))
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${SID}.jsonl`)
    writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    return file
  }
  return { root, homeDir, claudeDir, writeTranscript }
}

function makeItem(cwd: string): Item {
  return {
    key: SID,
    session: SID,
    pane: 'p1',
    workspace: 'Personal',
    cwd,
    status: 'idle',
    name: 'Atlas',
    autoName: 'Atlas',
    category: 'personal',
    categorySet: true,
    column: 'idle',
    attention: '',
    agent: 'claude',
    profile: 'default',
  }
}

describe('createNodePilotCall session cwd resolution (#657)', () => {
  test('resolves moved session cwd via card cwd and transcript last cwd, ignoring foreign laptop cwd', async () => {
    const { root, homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(root, 'atlas work')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [
      { type: 'user', cwd: 'C:\\Work\\atlas', sessionId: SID, message: { role: 'user', content: 'from laptop' } },
      { type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'on node' } },
    ])

    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    let itemsList: Item[] = [makeItem(nodeDir)]
    const spawns: { file: string; args: string[]; cwd: string | undefined }[] = []

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: {
        forDir: (): Pick<ClaudeHome, 'transcriptPath'> => home,
        liveSessions: () => new Map(),
      },
      items: () => itemsList,
      log: () => {},
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      spawn: (file, args, opts: SpawnOptions) => {
        spawns.push({ file, args, cwd: typeof opts.cwd === 'string' ? opts.cwd : undefined })
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        })
        return child as unknown as ChildProcess
      },
    })

    // 1. Moved session with card cwd and given cwd on node: succeeds with nodeDir.
    const check1 = await call.check({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '' })
    expect(check1).toEqual({ status: 200, body: { ok: true, cwd: nodeDir, profile: 'default' } })

    // 2. Moved session with no card item and empty given cwd: falls back to transcript's last cwd.
    itemsList = []
    const check2 = await call.check({ session: SID, cwd: '', profile: 'default', profileFolder: '' })
    expect(check2).toEqual({ status: 200, body: { ok: true, cwd: nodeDir, profile: 'default' } })

    // 3. start() spawns claude in nodeDir even when given cwd is a foreign Windows path.
    itemsList = [makeItem(nodeDir)]
    const started = await call.start({
      session: SID,
      cwd: 'C:\\Work\\atlas',
      profile: 'default',
      profileFolder: '',
      fork: true,
    })
    expect(started.status).toBe(200)
    expect((started.body as { ok: boolean; cwd: string }).cwd).toBe(nodeDir)
    expect(spawns.at(-1)?.cwd).toBe(nodeDir)
    call.closeAll()
  })

  test('resolves moved session before any new turn on node using card cwd when transcript only has foreign cwd', async () => {
    const { root, homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(root, 'проект 100%atlas')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [
      { type: 'user', cwd: 'C:\\Work\\atlas', sessionId: SID, message: { role: 'user', content: 'from laptop' } },
    ])

    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: () => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: () => {},
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
    })

    const res = await call.check({ session: SID, cwd: '', profile: 'default', profileFolder: '' })
    expect(res).toEqual({ status: 200, body: { ok: true, cwd: nodeDir, profile: 'default' } })
  })

  test('falls back to first transcript cwd when later cwd is gone, handles special chars, and returns no-cwd if none exist', async () => {
    const { root, homeDir, claudeDir, writeTranscript } = makeEnv()
    const firstDir = join(root, 'anna проект 100%')
    mkdirSync(firstDir, { recursive: true })
    writeTranscript(firstDir, [
      { type: 'user', cwd: firstDir, sessionId: SID },
      { type: 'user', cwd: join(root, 'gone-folder'), sessionId: SID },
    ])

    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: () => home, liveSessions: () => new Map() },
      items: () => [],
      log: () => {},
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
    })

    const fallback = await call.check({ session: SID, cwd: '', profile: 'default', profileFolder: '' })
    expect(fallback).toEqual({ status: 200, body: { ok: true, cwd: firstDir, profile: 'default' } })

    rmSync(firstDir, { recursive: true, force: true })
    const missing = await call.check({ session: SID, cwd: '', profile: 'default', profileFolder: '' })
    expect(missing).toEqual({
      status: 409,
      body: { ok: false, code: 'no-cwd', error: 'session folder not found on node' },
    })
  })
})

function settingsOf(args: readonly string[] | undefined): string | undefined {
  if (!args) return undefined
  const idx = args.indexOf('--settings')
  return idx >= 0 ? args[idx + 1] : undefined
}

async function readSse(res: Response): Promise<{ name: string; data: string }[]> {
  const text = await res.text()
  const out: { name: string; data: string }[] = []
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue
    let name = 'message'
    const dataLines: string[] = []
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) name = line.slice(6).trim()
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length > 0) out.push({ name, data: dataLines.join('\n') })
  }
  return out
}

describe('createNodePilotCall Code Mode detection and failure reporting (#683)', () => {
  test('passes CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 for Code Mode transcripts without touching the file, and keeps plain transcripts on NO_HOOKS_SETTINGS', async () => {
    const { root, homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(root, 'anna проект 100%')
    mkdirSync(nodeDir, { recursive: true })
    // Profile settings.json enables Code Mode, yet plain transcripts must still get NO_HOOKS_SETTINGS.
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' } }),
    )

    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    const spawns: { args: string[] }[] = []

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: (): Pick<ClaudeHome, 'transcriptPath'> => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: () => {},
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      spawn: (_file, args) => {
        spawns.push({ args })
        return Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        }) as unknown as ChildProcess
      },
    })

    // 1. Code Mode marker after a >300 KiB payload (spans chunk boundaries) -> CODE_MODE_SETTINGS; file unchanged.
    const bigText = 'x'.repeat(300 * 1024)
    const transcriptFile = writeTranscript(nodeDir, [
      { type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: bigText } },
      { type: 'repl-mode', replMode: true, sessionId: SID },
    ])
    const beforeBytes = readFileSync(transcriptFile)

    const resCodeMode = await call.start({
      session: SID,
      cwd: nodeDir,
      profile: 'default',
      profileFolder: '',
      fork: true,
    })
    expect(resCodeMode.status).toBe(200)
    expect(settingsOf(spawns.at(-1)?.args)).toBe(CODE_MODE_SETTINGS)
    expect(readFileSync(transcriptFile)).toEqual(beforeBytes)

    // 2. Plain transcript mentioning "repl-mode" in text -> exact NO_HOOKS_SETTINGS (even though profile enables Code Mode).
    writeTranscript(nodeDir, [
      {
        type: 'user',
        cwd: nodeDir,
        sessionId: SID,
        message: { role: 'user', content: 'Discuss {"type":"repl-mode","replMode":true}' },
      },
    ])
    const resQuoted = await call.start({
      session: SID,
      cwd: nodeDir,
      profile: 'default',
      profileFolder: '',
      fork: true,
    })
    expect(resQuoted.status).toBe(200)
    expect(settingsOf(spawns.at(-1)?.args)).toBe(NO_HOOKS_SETTINGS)

    // 3. Transcript with replMode: false only -> exact NO_HOOKS_SETTINGS.
    writeTranscript(nodeDir, [
      { type: 'repl-mode', replMode: false, sessionId: SID },
      { type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'hi' } },
    ])
    const resFalse = await call.start({
      session: SID,
      cwd: nodeDir,
      profile: 'default',
      profileFolder: '',
      fork: true,
    })
    expect(resFalse.status).toBe(200)
    expect(settingsOf(spawns.at(-1)?.args)).toBe(NO_HOOKS_SETTINGS)

    // 4. Missing transcript on fork:false falls back to profile settings.json.
    rmSync(transcriptFile)
    const resMissingCm = await call.start({
      session: SID,
      cwd: nodeDir,
      profile: 'default',
      profileFolder: '',
      fork: false,
    })
    expect(resMissingCm.status).toBe(200)
    expect(settingsOf(spawns.at(-1)?.args)).toBe(CODE_MODE_SETTINGS)

    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({}))
    const resMissingPlain = await call.start({
      session: SID,
      cwd: nodeDir,
      profile: 'default',
      profileFolder: '',
      fork: false,
    })
    expect(resMissingPlain.status).toBe(200)
    expect(settingsOf(spawns.at(-1)?.args)).toBe(NO_HOOKS_SETTINGS)

    call.closeAll()
  })

  test('surfaces stdout result errors, plain stdout without newline, and signal names when stderr is empty', async () => {
    const { root, homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(root, 'proj')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [{ type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'hi' } }])

    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    const children: {
      child: EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }
    }[] = []
    const logs: string[] = []

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: (): Pick<ClaudeHome, 'transcriptPath'> => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: text => logs.push(text),
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        })
        children.push({ child })
        return child as unknown as ChildProcess
      },
    })

    // 1. JSON result error on stdout with empty stderr -> exit.stderr + 409 stdin include the reason.
    const r1 = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    expect(r1.status).toBe(200)
    const id1 = (r1.body as { id: string }).id
    const c1 = children[0]?.child
    if (!c1) throw new Error('missing child 0')
    c1.stdout.write(
      `${JSON.stringify({ type: 'result', is_error: true, errors: ['Failed to resume session: Code Mode off'] })}\n`,
    )
    c1.emit('close', 1, null)

    const events1 = await readSse(call.events(id1, new Request('http://127.0.0.1/events')))
    const exit1 = JSON.parse(events1.find(e => e.name === 'exit')?.data ?? '{}') as { code: number; stderr: string }
    expect(exit1.code).toBe(1)
    expect(exit1.stderr).toContain('Failed to resume session: Code Mode off')

    const stdin1 = call.stdin(id1, { line: '{"type":"user"}' })
    expect(stdin1.status).toBe(409)
    expect((stdin1.body as { error: string }).error).toContain('Failed to resume session: Code Mode off')
    expect(logs.some(l => l.includes('Failed to resume session: Code Mode off'))).toBe(true)

    // 2. Plain stdout without trailing newline before close -> flushed into exit.stderr.
    const r2 = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    const id2 = (r2.body as { id: string }).id
    const c2 = children[1]?.child
    if (!c2) throw new Error('missing child 1')
    c2.stdout.write('unterminated plain failure')
    c2.emit('close', 1, null)
    const events2 = await readSse(call.events(id2, new Request('http://127.0.0.1/events')))
    const exit2 = JSON.parse(events2.find(e => e.name === 'exit')?.data ?? '{}') as { code: number; stderr: string }
    expect(exit2.stderr).toContain('unterminated plain failure')

    // 3. Terminated by signal with empty stdout/stderr -> signal name reported.
    const r3 = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    const id3 = (r3.body as { id: string }).id
    const c3 = children[2]?.child
    if (!c3) throw new Error('missing child 2')
    c3.emit('close', null, 'SIGKILL')
    const events3 = await readSse(call.events(id3, new Request('http://127.0.0.1/events')))
    const exit3 = JSON.parse(events3.find(e => e.name === 'exit')?.data ?? '{}') as {
      code: number | null
      stderr: string
    }
    expect(exit3.code).toBeNull()
    expect(exit3.stderr).toContain('SIGKILL')

    call.closeAll()
  })
})

describe('createNodePilotCall Antigravity CLI (harness: agy)', () => {
  function seedAgyEnv() {
    const root = mkdtempSync(join(tmpdir(), 'node-pilot-agy-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const homeDir = join(root, 'home')
    const agyRoot = join(homeDir, '.gemini', 'antigravity-cli')
    const convDir = join(agyRoot, 'conversations')
    const projDir = join(root, 'proj')
    mkdirSync(convDir, { recursive: true })
    mkdirSync(projDir, { recursive: true })
    const dbPath = join(convDir, `${SID}.db`)
    const db = new Database(dbPath)
    db.exec(`
      CREATE TABLE trajectory_meta (id INTEGER PRIMARY KEY, trajectory_id TEXT, cascade_id TEXT);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    db.query('INSERT INTO trajectory_meta (id, trajectory_id, cascade_id) VALUES (1, ?, ?)').run(
      'aaaaaaaa-1111-2222-3333-444444444444',
      SID,
    )
    db.query('INSERT INTO steps (idx, data) VALUES (0, ?)').run(Buffer.from('first-turn'))
    db.close(false)
    return { root, homeDir, agyRoot, dbPath, projDir }
  }

  function makeAgyItem(cwd: string): Item {
    return {
      key: SID,
      session: SID,
      pane: 'p1',
      workspace: 'Personal',
      cwd,
      status: 'idle',
      name: 'Agy Atlas',
      autoName: 'Agy Atlas',
      category: 'personal',
      categorySet: true,
      column: 'idle',
      attention: '',
      agent: 'agy',
      profile: null,
    }
  }

  test('check validates agy >= 1.5.18, DB, and cwd, and refuses missing/old agy or missing DB', async () => {
    const { homeDir, agyRoot, projDir } = seedAgyEnv()
    const agyHome = createAgyHome(agyRoot)
    const profiles = profileSet([], join(homeDir, '.claude'))
    let support: () => AgyForkSupport = () => ({
      ok: true,
      version: '1.5.19',
      executable: '/usr/local/bin/agy',
      program: ['agy'],
    })

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: () => createClaudeHome(join(homeDir, '.claude')), liveSessions: () => new Map() },
      items: () => [makeAgyItem(projDir)],
      log: () => {},
      agy: agyHome,
      agyForkSupport: () => support(),
      home: homeDir,
      platform: 'linux',
      env: {},
    })

    expect(await call.check({ session: SID, cwd: projDir, harness: 'agy' })).toEqual({
      status: 200,
      body: { ok: true, cwd: projDir, profile: '', harness: 'agy' },
    })

    const missingDb = '22222222-3333-4444-5555-666666666666'
    expect(await call.check({ session: missingDb, cwd: projDir, harness: 'agy' })).toMatchObject({
      status: 404,
      body: { ok: false, code: 'no-session' },
    })

    support = () => ({ ok: false, reason: 'old', version: '1.5.17' })
    expect(await call.check({ session: SID, cwd: projDir, harness: 'agy' })).toMatchObject({
      status: 409,
      body: { ok: false, code: 'agy-no-fork' },
    })

    support = () => ({ ok: false, reason: 'missing' })
    expect(await call.check({ session: SID, cwd: projDir, harness: 'agy' })).toMatchObject({
      status: 409,
      body: { ok: false, code: 'no-agy' },
    })
    call.closeAll()
  })

  test('start with harness=agy clones the DB on fork, spawns headless agy stream-json, and leaves source untouched', async () => {
    const { homeDir, agyRoot, dbPath, projDir } = seedAgyEnv()
    const srcBytesBefore = readFileSync(dbPath)
    const agyHome = createAgyHome(agyRoot)
    const profiles = profileSet([], join(homeDir, '.claude'))
    const spawns: { file: string; args: string[]; opts: SpawnOptions; child: PassThrough & EventEmitter }[] = []
    const logs: string[] = []

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: () => createClaudeHome(join(homeDir, '.claude')), liveSessions: () => new Map() },
      items: () => [makeAgyItem(projDir)],
      log: line => logs.push(line),
      agy: agyHome,
      agyForkSupport: () => ({
        ok: true,
        version: '1.5.19',
        executable: '/usr/local/bin/agy',
        program: ['agy', '--extra'],
      }),
      home: homeDir,
      platform: 'linux',
      env: { PATH: '/usr/bin', HERDR_PANE_ID: 'w1:p1', ANTIGRAVITY_CONVERSATION_ID: SID },
      spawn: (file, args, opts) => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        })
        spawns.push({ file, args, opts, child: child as unknown as PassThrough & EventEmitter })
        return child as unknown as ChildProcess
      },
    })

    const started = await call.start({
      session: SID,
      cwd: projDir,
      harness: 'agy',
      fork: true,
      model: 'gemini-4-neon-high',
      effort: 'high',
      mcp: { name: 'prompter', tools: ['mcp__prompter__get_state'] },
    })
    expect(started.status).toBe(200)
    const runId = (started.body as { id: string }).id
    const sp = spawns[0]
    expect(sp).toBeDefined()
    expect(sp?.file).toBe('/usr/local/bin/agy')
    const convIdx = sp?.args.indexOf('--conversation') ?? -1
    expect(convIdx).toBeGreaterThan(-1)
    const clonedId = sp?.args[convIdx + 1] ?? ''
    expect(clonedId).not.toBe(SID)
    expect(sp?.args).toEqual([
      '--extra',
      '--print=',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'high',
      '--mode',
      'accept-edits',
      '--conversation',
      clonedId,
    ])
    expect(sp?.opts.env?.HERDR_PANE_ID).toBeUndefined()
    expect(sp?.opts.env?.ANTIGRAVITY_CONVERSATION_ID).toBeUndefined()
    expect(existsSync(join(agyRoot, 'conversations', `${clonedId}.db`))).toBe(true)
    expect(agyHome.forkParent(clonedId)).toBe(SID)
    expect(readFileSync(dbPath).equals(srcBytesBefore)).toBe(true)
    expect(logs.some(l => l.includes('--mcp-config'))).toBe(true)

    const rawChild = sp?.child as unknown as {
      stdout: PassThrough
      emit: (ev: string, ...args: unknown[]) => boolean
    }
    rawChild.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: clonedId })}\n`)
    rawChild.stdout.write(
      `${JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'bad call turn' } })}\n`,
    )
    rawChild.emit('close', 1, null)

    const sseRes = call.events(runId, new Request('http://127.0.0.1/events'))
    const text = await sseRes.text()
    expect(text).toContain(clonedId)
    expect(text).toContain('bad call turn')

    call.closeAll()
  })

  test('activeRuns() and isRunLive() drop to 0/false on exit before retention expiry (#1024)', async () => {
    const { homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(homeDir, 'proj')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [{ type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'hi' } }])
    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )
    const children: EventEmitter[] = []
    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: () => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: () => {},
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      exitedRetentionMs: 60_000,
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true,
        })
        children.push(child)
        return child as unknown as ChildProcess
      },
    })
    expect(call.activeRuns()).toBe(0)
    const started = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    const runId = (started.body as { id: string }).id
    expect([call.activeRuns(), call.isRunLive(runId)]).toEqual([1, true])
    children[0]?.emit('close', 0, null)
    expect([call.activeRuns(), call.isRunLive(runId)]).toEqual([0, false])
    call.closeAll()
  })
})

describe('createNodePilotCalls active call tracking (#1024)', () => {
  test('hasActiveCall and activeMasterCalls track live runs rather than idle open grants', async () => {
    const root = mkdtempSync(join(tmpdir(), 'node-pilot-calls-active-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const liveLocal = new Set<string>()
    let seq = 0
    const localCall = {
      check: async () => ({ status: 200, body: { ok: true, cwd: '/master/proj', profile: 'default' } }),
      start: async () => {
        const id = `localRun000${++seq}`
        liveLocal.add(id)
        return { status: 200, body: { ok: true, id } }
      },
      events: () => new Response('', { status: 404 }),
      stdin: () => ({ status: 200, body: { ok: true } }),
      mcpReply: () => ({ status: 200, body: { ok: true } }),
      close: () => ({ status: 200, body: { ok: true } }),
      uploadFiles: () => ({ status: 200, body: { ok: true, paths: {} } }),
      deliverReport: async () => ({ status: 200, body: { ok: true } }),
      deliverCallStart: async () => ({ status: 200, body: { ok: true } }),
      deliverCallEnd: async () => ({ status: 200, body: { ok: true } }),
      activeRuns: () => liveLocal.size,
      isRunLive: (id: string) => liveLocal.has(id),
      closeAll: () => {},
    }
    let clock = 1_000_000
    let sseChunks: string[] = []
    const fakeLink = {
      id: 'server-1',
      state: () => ({ state: 'online' as const, since: 0, heardAt: null }),
      view: () => ({ id: 'server-1', status: null }),
      payload: () => null,
      onState: () => () => {},
      fetch: async (path: string) => {
        if (path === '/api/node/pilot-call/check')
          return Response.json({ ok: true, cwd: '/srv/work', profile: 'default' })
        if (path === '/api/node/pilot-call/start') return Response.json({ ok: true, id: `remoteRun000${++seq}` })
        if (path.endsWith('/events')) {
          const body = sseChunks.join('')
          return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return Response.json({ ok: true })
      },
    }
    const masterSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const calls = createNodePilotCalls({
      cfg: {
        nodes: {
          id: 'master',
          devices: {
            laptop: { link: { kind: 'direct', url: 'http://127.0.0.1:12431' } },
            'server-1': { link: { kind: 'direct', url: 'http://127.0.0.1:12432' } },
          },
        },
      } as Config,
      links: { link: id => (id === 'server-1' ? (fakeLink as never) : null), onChange: () => () => {} },
      port: () => 12422,
      log: () => {},
      stateDir: root,
      localPilotCall: localCall,
      ownItems: () => [{ ...makeItem('/master/proj'), key: masterSid, session: masterSid }],
      remoteItems: () => [{ ...makeItem('/srv/work'), key: `@server-1:${SID}`, device: 'server-1' }],
      masterId: () => 'master',
      remoteIdleMs: 5 * 60_000,
      now: () => clock,
    })
    onTestFinished(() => calls.close())

    // Open local grant without a run: not live. Start run -> live; exit -> clears without end(grant).
    const gLocOpen = await calls.openForNode('laptop', { session: masterSid })
    const gLoc = calls.authorizeForNode('laptop', (gLocOpen.body as { grantId: string }).grantId)
    if (!gLoc) throw new Error('expected local grant')
    expect([calls.hasActiveCall('laptop'), calls.activeMasterCalls()]).toEqual([false, 0])
    const locId = ((await (await calls.startRun(gLoc, { fork: true })).json()) as { id: string }).id
    expect([calls.hasActiveCall('laptop'), calls.activeMasterCalls()]).toEqual([true, 1])
    liveLocal.delete(locId)
    expect([calls.hasActiveCall('laptop'), calls.activeMasterCalls()]).toEqual([false, 0])

    // Open remote grant without a run -> not live; startRun -> live on both; event: exit clears immediately.
    const gRemOpen = await calls.openForNode('laptop', { session: SID })
    const gRem = calls.authorizeForNode('laptop', (gRemOpen.body as { grantId: string }).grantId)
    if (!gRem) throw new Error('expected remote grant')
    expect([calls.hasActiveCall('laptop'), calls.hasActiveCall('server-1'), calls.activeMasterCalls()]).toEqual([
      false,
      false,
      0,
    ])
    const r1 = ((await (await calls.startRun(gRem, { fork: true })).json()) as { id: string }).id
    expect([calls.hasActiveCall('laptop'), calls.hasActiveCall('server-1'), calls.activeMasterCalls()]).toEqual([
      true,
      true,
      1,
    ])
    sseChunks = ['event: exit\ndata: {"code":0}\n\n']
    await (await calls.events(gRem, r1, new Request('http://master/events'))).text()
    expect([calls.hasActiveCall('laptop'), calls.hasActiveCall('server-1'), calls.activeMasterCalls()]).toEqual([
      false,
      false,
      0,
    ])

    // Disconnect without exit stays live within remoteIdleMs and expires past it; runPost('close') clears immediately.
    const r2 = ((await (await calls.startRun(gRem, { fork: true })).json()) as { id: string }).id
    sseChunks = ['event: line\ndata: {"line":"hi"}\n\n']
    await (await calls.events(gRem, r2, new Request('http://master/events'))).text()
    clock += 4 * 60_000
    expect(calls.hasActiveCall('server-1')).toBe(true)
    clock += 2 * 60_000
    expect([calls.hasActiveCall('laptop'), calls.hasActiveCall('server-1'), calls.activeMasterCalls()]).toEqual([
      false,
      false,
      0,
    ])
    const r3 = ((await (await calls.startRun(gRem, { fork: true })).json()) as { id: string }).id
    expect(calls.hasActiveCall('server-1')).toBe(true)
    await calls.runPost(gRem, r3, 'close', '{}')
    expect([calls.hasActiveCall('laptop'), calls.hasActiveCall('server-1'), calls.activeMasterCalls()]).toEqual([
      false,
      false,
      0,
    ])
  })
})

describe('createNodePilotCall idle close window (#1025)', () => {
  test('survives 2 min without an events client, lets a new events client continue, and closes after 5 min idle', async () => {
    const prevPace = process.env.BOARD_TEST_PACE
    const prevIdle = process.env.BOARD_PILOT_CALL_IDLE_MS
    onTestFinished(() => {
      if (prevPace === undefined) delete process.env.BOARD_TEST_PACE
      else process.env.BOARD_TEST_PACE = prevPace
      if (prevIdle === undefined) delete process.env.BOARD_PILOT_CALL_IDLE_MS
      else process.env.BOARD_PILOT_CALL_IDLE_MS = prevIdle
    })
    // Pace 0.005 turns 60 s into 300 ms, 2 min into 600 ms, and 5 min into 1500 ms.
    process.env.BOARD_TEST_PACE = '0.005'
    delete process.env.BOARD_PILOT_CALL_IDLE_MS

    const { homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(homeDir, 'proj')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [{ type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'hi' } }])
    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )

    const kills: string[] = []
    const logs: string[] = []
    let fakeChild: (EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }) | null = null

    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: (): Pick<ClaudeHome, 'transcriptPath'> => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: line => logs.push(line),
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: (sig?: NodeJS.Signals) => {
            const s = sig ?? 'SIGTERM'
            kills.push(s)
            if (s === 'SIGKILL') child.emit('close', null, 'SIGKILL')
            return true
          },
        })
        fakeChild = child
        return child as unknown as ChildProcess
      },
    })
    onTestFinished(() => call.closeAll())

    const started = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    expect(started.status).toBe(200)
    const runId = (started.body as { id: string }).id
    if (!fakeChild) throw new Error('missing spawned child')
    const child = fakeChild as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough }

    // Client 1 attaches, reads initial comment, then disconnects.
    const ac1 = new AbortController()
    const res1 = call.events(runId, new Request('http://127.0.0.1/events', { signal: ac1.signal }))
    if (!res1.body) throw new Error('missing events body 1')
    const reader1 = res1.body.getReader()
    await reader1.read()
    ac1.abort()
    await reader1.cancel().catch(() => {})

    // Wait 2 simulated minutes (600 ms > old 60 s default, < new 5 min default).
    await new Promise(r => setTimeout(r, 600))
    expect(kills).toEqual([])

    // Emit stdout while disconnected (buffered into backlog), then reattach client 2.
    const msgDuring = JSON.stringify({ type: 'assistant', text: 'during-disconnect' })
    child.stdout.write(`${msgDuring}\n`)

    const ac2 = new AbortController()
    const res2 = call.events(runId, new Request('http://127.0.0.1/events', { signal: ac2.signal }))
    if (!res2.body) throw new Error('missing events body 2')
    const reader2 = res2.body.getReader()
    const decoder = new TextDecoder()
    let seen = ''
    const waitForText = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 1000
      while (!seen.includes(needle) && Date.now() < deadline) {
        const next = await reader2.read()
        if (next.done) break
        seen += decoder.decode(next.value, { stream: true })
      }
      expect(seen).toContain(needle)
    }

    await waitForText('during-disconnect')

    const msgAfter = JSON.stringify({ type: 'assistant', text: 'after-reattach' })
    child.stdout.write(`${msgAfter}\n`)
    await waitForText('after-reattach')
    expect(call.stdin(runId, { line: '{"type":"user"}' }).status).toBe(200)

    // Stay attached past the original 5 min mark (total > 1600 ms) to verify events() cleared the idle timer.
    await new Promise(r => setTimeout(r, 1000))
    expect(kills).toEqual([])

    // Now disconnect client 2 and verify the run closes after the 5 min idle window (~1500 ms).
    ac2.abort()
    await reader2.cancel().catch(() => {})
    const closeDeadline = Date.now() + 2500
    while (kills.length === 0 && Date.now() < closeDeadline) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(kills).toContain('SIGKILL')
    expect(logs.some(l => l.includes('client disconnected too long, closing'))).toBe(true)
  }, 10_000)

  test('BOARD_PILOT_CALL_IDLE_MS knob still overrides the default idle close timeout', async () => {
    const prevPace = process.env.BOARD_TEST_PACE
    const prevIdle = process.env.BOARD_PILOT_CALL_IDLE_MS
    onTestFinished(() => {
      if (prevPace === undefined) delete process.env.BOARD_TEST_PACE
      else process.env.BOARD_TEST_PACE = prevPace
      if (prevIdle === undefined) delete process.env.BOARD_PILOT_CALL_IDLE_MS
      else process.env.BOARD_PILOT_CALL_IDLE_MS = prevIdle
    })
    process.env.BOARD_TEST_PACE = '1'
    process.env.BOARD_PILOT_CALL_IDLE_MS = '60'

    const { homeDir, claudeDir, writeTranscript } = makeEnv()
    const nodeDir = join(homeDir, 'proj')
    mkdirSync(nodeDir, { recursive: true })
    writeTranscript(nodeDir, [{ type: 'user', cwd: nodeDir, sessionId: SID, message: { role: 'user', content: 'hi' } }])
    const home = createClaudeHome(claudeDir)
    const profiles = profileSet(
      [{ id: 'default', title: 'Default', dir: claudeDir, color: 'indigo', hidden: false }],
      claudeDir,
    )

    const kills: string[] = []
    const logs: string[] = []
    const call = createNodePilotCall({
      profiles: () => profiles,
      homes: { forDir: (): Pick<ClaudeHome, 'transcriptPath'> => home, liveSessions: () => new Map() },
      items: () => [makeItem(nodeDir)],
      log: line => logs.push(line),
      claudeBin: () => '/usr/bin/claude',
      home: homeDir,
      platform: 'linux',
      env: {},
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: (sig?: NodeJS.Signals) => {
            const s = sig ?? 'SIGTERM'
            kills.push(s)
            if (s === 'SIGKILL') child.emit('close', null, 'SIGKILL')
            return true
          },
        })
        return child as unknown as ChildProcess
      },
    })
    onTestFinished(() => call.closeAll())

    const started = await call.start({ session: SID, cwd: nodeDir, profile: 'default', profileFolder: '', fork: true })
    expect(started.status).toBe(200)

    const deadline = Date.now() + 500
    while (kills.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 15))
    }
    expect(kills).toContain('SIGKILL')
    expect(logs.some(l => l.includes('no client connected in time, closing'))).toBe(true)
  })
})

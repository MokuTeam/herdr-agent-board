// Moving a live session to the other agent in its pane (#1117, services/session-switch.ts), against
// the in-memory fake herdr, a fake Claude registry, synthetic Claude Code session files and agy
// conversations written in a temp agy home, and a fake `agy` for agy's own clean. The card follows
// through the web board's commit (commitSwitch) in this process. Nothing here runs claude or agy.

import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { newAgyIds, readAgyStepRows, writeAgyConversation } from '../../src/adapters/agy-conversation.ts'
import { readCard, writeCard } from '../../src/adapters/cards.ts'
import { paneHeld } from '../../src/adapters/pane-guard.ts'
import { processStamp } from '../../src/adapters/port-owner.ts'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { addEntry, listEntries } from '../../src/adapters/schedule-store.ts'
import {
  appendSessionLog,
  readSessionHead,
  readSessionLog,
  sessionLogDir,
  updateSessionHead,
} from '../../src/adapters/session-log-store.ts'
import { claudeSessionFile, linesOf } from '../../src/adapters/session-switch-files.ts'
import {
  createMoveRecord,
  dropMoveRecord,
  listMoveRecords,
  type MoveRecord,
  readMoveRecord,
  saveMoveRecord,
  switchesDir,
  wantOfMove,
} from '../../src/adapters/switch-records.ts'
import {
  peekWakeForget,
  saveAgySleepers,
  saveWakeSessions,
  wakeForgetFile,
  wakeSessionsFile,
} from '../../src/adapters/wake-files.ts'
import { type AgyStepRow, decodeStep, encodeStep, STEP, STEP_STATUS, userInputStep } from '../../src/core/agy-steps.ts'
import { chainOf } from '../../src/core/card-chain.ts'
import { t } from '../../src/core/lang.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { bytesField, type Field, messageField, messageOf, stringField, varintField } from '../../src/core/protobuf.ts'
import { markKey, type SessionEvent } from '../../src/core/session-log.ts'
import { agyViewSize, importAgy, renderAgy } from '../../src/core/session-log-agy.ts'
import { importClaude } from '../../src/core/session-log-claude.ts'
import { movesOnBoard } from '../../src/core/session-switch.ts'
import { TURN_RESUME_KIND } from '../../src/core/turn-resume.ts'
import { wakeConfig } from '../../src/core/wake/config.ts'
import type { BoardWake } from '../../src/integrations/wake.ts'
import {
  commitRecorded,
  commitSwitch,
  giveUpMove,
  moveRuns,
  moveView,
  recoverSwitches,
  type SwitchItem,
  type SwitchPorts,
  scheduleFollows,
  switchSession,
  wakeForSwitch,
  whichMove,
} from '../../src/services/session-switch.ts'
import { keptReason } from '../../src/services/switch-held.ts'
import type { AgyOps } from '../../src/services/wake/agy.ts'
import { createWakeEngine } from '../../src/services/wake/engine.ts'
import { exitBookkeeping, resumeBookkeeping } from '../support/claude-bookkeeping.ts'
import { isolatedHome } from '../support/env.ts'
import { type FakePane, type FakeWakeHerdr, fakeWakeHerdr } from '../support/fake-wake-herdr.ts'
import { pngHeader } from '../support/image-headers.ts'
import { claudeTrustScreen, trustScreen } from '../support/trust-screen.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const AGY = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
/** A Claude session of the owner's own, started by hand. */
const OTHER_SID = '11111111-2222-4333-8444-555555555555'
/** A project folder with spaces, Cyrillic and %. */
const PROJECT = process.platform === 'win32' ? 'C:\\Work\\Проект x 50%' : '/work/Проект x 50%'
const NAME = 'Счёт 50%'
const LABEL = 'Счёт · main'
/** A shell's window title, what herdr shows of a pane whose agent sets none. */
const SHELL_TITLE = 'user@host: ~/work/Проект x 50%'

// Claude Code's and agy's input boxes as `herdr agent read --ansi` captures them, nothing typed.
const RULE = `\x1b[38;2;136;136;136m${'─'.repeat(60)}\x1b[0m`
const CLAUDE_BOX = ['● done', '', RULE, `❯ \x1b[2mTry "fix the tests"\x1b[0m`, RULE, '  ⏵⏵ bypass permissions on'].join(
  '\n',
)
const AGY_RULE = '─'.repeat(40)
const AGY_BOX = ['● Done.', '', AGY_RULE, '> ', AGY_RULE, '? for shortcuts   Gemini 4 Neon · high'].join('\n')

const env: Record<string, string | undefined> = {}
beforeAll(() => {
  for (const k of ['BOARD_TEST_PACE', 'BOARD_SWITCH_READY_MS', 'BOARD_SWITCH_STOP_MS']) env[k] = process.env[k]
  process.env.BOARD_TEST_PACE = '0.02'
})
afterAll(() => {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

type Rec = Record<string, unknown>
let tick = 0
const at = (): string => new Date(Date.UTC(2026, 11, 4, 10, 0, tick++)).toISOString()
const rec = (uuid: string, parentUuid: string | null, extra: Rec): string =>
  JSON.stringify({
    parentUuid,
    isSidechain: false,
    userType: 'external',
    cwd: PROJECT,
    sessionId: SID,
    uuid,
    timestamp: at(),
    ...extra,
  })
const user = (uuid: string, parent: string | null, content: unknown): string =>
  rec(uuid, parent, { type: 'user', message: { role: 'user', content } })
const asst = (uuid: string, parent: string | null, id: string, text: string, model = 'claude-x'): string =>
  rec(uuid, parent, {
    type: 'assistant',
    message: { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }] },
  })
/** A short Claude Code session: two turns, Cyrillic and % in them. */
const CLAUDE_LINES = [
  user('u1', null, 'Посчитай 50% от счёта'),
  asst('a1', 'u1', 'm1', 'Половина: 120.'),
  user('u2', 'a1', 'And in euros?'),
  asst('a2', 'u2', 'm2', 'About 110 €.'),
]

/** Events as an agy conversation of the user's own would give them. */
const agyEvents = (session: string): SessionEvent[] => {
  const base = (ref: string, s: number) => ({
    id: `agy:${session}:${ref}`,
    at: new Date(Date.UTC(2026, 11, 4, 9, 0, s)).toISOString(),
    origin: { provider: 'agy', session, ref },
  })
  return [
    { ...base('0', 0), kind: 'user', parts: [{ type: 'text', text: 'Привет, agy' }] },
    { ...base('1', 1), kind: 'assistant', text: 'Hello. 50% done.', calls: [] },
  ]
}

interface World {
  dir: string
  claudeDir: string
  agyRoot: string
  agyLog: string
  pane: FakePane
  io: FakeWakeHerdr
  live: Set<string>
  wakeCalls: string[]
  wake: BoardWake
  logs: string[]
  ports: SwitchPorts
  item(): SwitchItem
  /** Whether a line typed into the pane starts its agent. */
  starts: boolean
  /** What `board resume` would read of the move's record as the last target started (#1178). */
  pinned?: string | undefined
}

/**
 * A temp home with the default Claude profile, an agy home holding a conversation of agy's own
 * (what the gate's fingerprint is read from), a fake `agy` that removes a conversation's database
 * as agy's clean does, the pane w1:p1 running `from` on `session` idle, its card, and the board's
 * wake as a fake that answers every hold.
 */
function world(from: 'claude' | 'agy', session: string): World {
  const dir = isolatedHome()
  const claudeDir = join(dir, 'home', '.claude')
  mkdirSync(claudeDir, { recursive: true })
  const agyRoot = join(dir, 'agy')
  const own = newAgyIds()
  const seeded = writeAgyConversation(
    agyRoot,
    own,
    renderAgy(agyEvents(own.cascade), { ...own, blob: () => undefined }),
    {
      cwd: PROJECT,
    },
  )
  if (!seeded.ok) throw new Error(seeded.error)
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const agyLog = join(dir, 'agy-args.json')
  const script = join(bin, 'fake-agy.ts')
  writeFileSync(
    script,
    [
      "const fs = require('node:fs'); const path = require('node:path')",
      `fs.appendFileSync(${JSON.stringify(agyLog)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      'const id = process.argv.at(-1)',
      `for (const ext of ['.db', '.db-wal', '.db-shm']) fs.rmSync(path.join(${JSON.stringify(join(agyRoot, 'conversations'))}, id + ext), { force: true })`,
    ].join('\n'),
  )
  const agyProgram = join(bin, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  if (process.platform === 'win32') writeFileSync(agyProgram, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  else {
    writeFileSync(agyProgram, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
    chmodSync(agyProgram, 0o755)
  }

  const pane: FakePane = {
    pane_id: 'w1:p1',
    tab_id: 't1',
    workspace_id: 'w1',
    cwd: PROJECT,
    agent: from,
    agent_status: 'idle',
    agent_session: { value: session },
    label: LABEL,
  }
  const io = fakeWakeHerdr({
    panes: [pane],
    workspaces: [{ workspace_id: 'w1', label: 'Main' }],
    inputBoxes: { 'w1:p1': from === 'agy' ? AGY_BOX : CLAUDE_BOX },
  })
  io.busy.add('w1:p1')
  const live = new Set<string>(from === 'claude' ? [session] : [])
  const w = { starts: true } as World
  // The agent leaves on /exit; a line typed starts the session it names.
  io.on(
    a => a[0] === 'agent' && a[1] === 'prompt' && a[2] === 'w1:p1' && a[3] === '/exit',
    () => {
      const was = pane.agent_session?.value
      pane.agent = null
      pane.agent_session = null
      delete pane.agent_status
      io.busy.delete('w1:p1')
      if (was) live.delete(was)
    },
  )
  io.on(
    a => a[0] === 'pane' && a[1] === 'run' && a[2] === 'w1:p1',
    a => {
      const m = /^board resume (--agy )?(\S+)/.exec(a[3] ?? '')
      if (!m || !w.starts) return
      w.pinned = wantOfMove(m[2] as string)?.modelWant
      const agent = m[1] ? 'agy' : 'claude'
      pane.agent = agent
      pane.agent_status = 'idle'
      pane.agent_session = { value: m[2] as string }
      io.inputBoxes['w1:p1'] = agent === 'agy' ? AGY_BOX : CLAUDE_BOX
      io.busy.add('w1:p1')
      if (agent === 'claude') live.add(m[2] as string)
    },
  )
  const wakeCalls: string[] = []
  const boardWake = {
    mode: 'new',
    holdLevel: async () => 2,
    hold: async (p: string, s: string, release?: boolean, renew?: boolean) => {
      wakeCalls.push(`${release ? 'release' : renew ? 'renew' : 'hold'} ${p} ${s}`)
      return { ok: true, ...(release && { released: true }) }
    },
    moved: async (p: string, s: string) => {
      wakeCalls.push(`moved ${p} ${s}`)
      return { ok: true }
    },
  } as unknown as BoardWake
  const logs: string[] = []
  const agyOps = {
    herdr: io,
    agyProcess: async () => (pane.agent === 'agy' ? { pid: 4001, argv: ['agy'] } : null),
    hasConversation: (id: string) => existsSync(join(agyRoot, 'conversations', `${id}.db`)),
    hasRunningHelpers: () => false,
    reportSession: async () => {},
    sessionTitle: () => '',
    newTab: async () => {
      throw new Error('no new tab in this test')
    },
    newWorkspace: async () => {
      throw new Error('no new workspace in this test')
    },
  } as unknown as AgyOps
  const ports: SwitchPorts = {
    reading: {},
    io,
    agyRoot,
    agyProgram: [agyProgram],
    commit: async m => commitSwitch({}, m),
    log: line => {
      logs.push(line)
    },
    now: Date.now,
    agyOps,
    readCard,
    claudeHome: () => ({
      liveSessions: () => new Map([...live].map(s => [s, { sessionId: s, kind: 'interactive', pid: 4001 }])),
      transcriptPath: () => null,
    }),
    profiles: () => [{ id: 'default', title: 'Default', dir: claudeDir, color: '', hidden: false }],
    claudeProgram: () => ['claude'],
    ready: async () => ({ ok: true }),
    schedule: () => listEntries(),
    leaving: async () => false,
    program: () => true,
    boardOnPath: () => true,
    agyVersion: () => '1.5.24',
    wakeFor: async () => ({ wake: boardWake }),
  }
  writeCard(session, { name: NAME })
  return Object.assign(w, {
    dir,
    claudeDir,
    agyRoot,
    agyLog,
    pane,
    io,
    live,
    wakeCalls,
    wake: boardWake,
    logs,
    ports,
    item: (): SwitchItem => {
      const s = pane.agent_session?.value ?? session
      return {
        key: s,
        agent: pane.agent ?? from,
        status: 'idle',
        pane: 'w1:p1',
        session: s,
        cwd: PROJECT,
        name: NAME,
        ...(pane.agent === 'claude' && { profile: 'default' }),
      }
    },
  })
}

/** A Claude Code session file of SID in the default profile. */
const claudeSource = (w: World, lines = CLAUDE_LINES): string => {
  const file = claudeSessionFile(w.claudeDir, PROJECT, SID)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, `${lines.join('\n')}\n`)
  return file
}
/** An agy conversation of AGY, as agy's own. */
const agySource = (w: World): void => {
  const ids = { ...newAgyIds(), cascade: AGY }
  const r = writeAgyConversation(w.agyRoot, ids, renderAgy(agyEvents(AGY), { ...ids, blob: () => undefined }), {
    cwd: PROJECT,
  })
  if (!r.ok) throw new Error(r.error)
}
/** The answer's line of the model the target starts on (#1178): `model`, or the target's default. */
const startsOn = (target: string, model?: string): string =>
  t('switch.startsOn', { model: model ?? t('switch.modelDefault', { target }) })
const runs = (w: World): string[] => w.io.calls.filter(c => c[0] === 'pane' && c[1] === 'run').map(c => c[3] ?? '')
/** One more step in an agy conversation, as agy adds when it takes a turn: the last one again, one further. */
function addStep(dbPath: string): void {
  const db = new Database(dbPath)
  const cols = (db.query('PRAGMA table_info(steps)').all() as { name: string }[]).map(c => c.name)
  const picked = cols.map(c => (c === 'idx' ? 'idx + 1' : c)).join(', ')
  db.run(`INSERT INTO steps (${cols.join(', ')}) SELECT ${picked} FROM steps WHERE idx = (SELECT MAX(idx) FROM steps)`)
  db.close()
}
/** The pane at its shell again: no agent named there. */
const leave = (w: World): void => {
  w.pane.agent = null
  w.pane.agent_session = null
  delete w.pane.agent_status
}

describe('a move that goes through', () => {
  test('Claude to agy and back: the card, the log and wake follow; the pane keeps its label', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const agyId = out.session
    expect(out.from).toBe(SID)
    expect(runs(w)).toEqual([`board resume --agy ${agyId}`])
    expect(w.pane.label).toBe(LABEL)
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `moved w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
    // The card is under the new session, names its log, and its chain has both.
    expect(readCard(SID)).toBeNull()
    const card = readCard(agyId)
    expect(card?.sessionLog).toBe(`claude-${SID}`)
    expect(chainOf(card)?.map(l => `${l.provider} ${l.session}`)).toEqual([`claude ${SID}`, `agy ${agyId}`])
    // The log holds the conversation; its head is the agy session, with both marks.
    const log = `claude-${SID}`
    expect(readSessionLog(log).events.map(e => e.kind)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const head = readSessionHead(log)
    expect(head?.head).toEqual({ provider: 'agy', session: agyId })
    expect(Object.keys(head?.marks ?? {}).sort()).toEqual([`agy:${agyId}`, `claude:${SID}`])
    // The conversation agy opens holds the same turns.
    expect(readAgyStepRows(join(w.agyRoot, 'conversations', `${agyId}.db`)).length).toBe(4)

    // And back to Claude: read from the mark on, written in the default profile.
    const back = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!back.ok) throw new Error(back.error)
    expect(runs(w).at(-1)).toBe(`board resume ${back.session} --profile default`)
    const file = claudeSessionFile(w.claudeDir, PROJECT, back.session)
    expect([...linesOf(file)].length).toBeGreaterThan(4)
    const card2 = readCard(back.session)
    expect(card2?.sessionLog).toBe(log)
    expect(chainOf(card2)?.map(l => l.provider)).toEqual(['claude', 'agy', 'claude'])
    expect(readSessionHead(log)?.head).toEqual({ provider: 'claude', session: back.session })
    expect(readSessionLog(log).events).toHaveLength(4)
  })

  test('the source file is read with the reader the command gives: its collector between lines, never on its own', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    let collected = 0
    w.ports.reading = { collect: () => void collected++, every: 1 }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out.ok).toBe(true)
    // Two reads of the file before the source left and two after, one chunk each.
    expect(collected).toBe(4)
  })

  test('the session file changed between the two reads of one import: refused, nothing touched, try again', async () => {
    const w = world('claude', SID)
    const file = claudeSource(w)
    let calls = 0
    // The first read's first chunk holds the whole file; it is cut before the second read opens it.
    w.ports.reading = {
      collect: () => {
        if (!calls++) writeFileSync(file, `${CLAUDE_LINES[0]}\n`)
      },
      every: 1,
    }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({ ok: false, error: t('switch.err.changedWhileRead', { name: NAME }) })
    expect(runs(w)).toEqual([])
    expect(w.wakeCalls).toEqual([])
    expect(listMoveRecords()).toEqual([])
    expect(readCard(SID)?.name).toBe(NAME)
  })

  /** A blob reader for a view with no images. */
  const none = (): undefined => undefined

  /** Whether a move's outcome says agy may not show its model the start (switch.cut, whatever its numbers). */
  const cutSaid = (text: string): boolean => text.includes(t('switch.cut', { size: 0, limit: 0 }).split(':')[0] ?? '')

  test('to agy, longer than agy shows its model: refused before anything is typed, held or kept, unless --allow-cut', async () => {
    const size = agyViewSize(importClaude(CLAUDE_LINES, { session: SID }).events, none).bytes
    const log = `claude-${SID}`
    // One character above the limit: refused, nothing typed, held, recorded or read into the log.
    const w = world('claude', SID)
    claudeSource(w)
    w.ports.agyViewLimit = size - 1
    const ask = (allowCut?: boolean) =>
      switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {}, allowCut })
    expect(await ask()).toEqual({
      ok: false,
      error: t('switch.err.agyCut', { name: NAME, size, limit: size - 1 }),
      allowCut: true,
    })
    expect(runs(w)).toEqual([])
    expect(w.wakeCalls).toEqual([])
    expect(listMoveRecords()).toEqual([])
    expect(readSessionLog(log).events).toEqual([])
    expect(readSessionHead(log)).toBeNull()
    expect(readCard(SID)?.name).toBe(NAME)
    // Moved anyway: it goes, and says agy may not show its model the start.
    const out = await ask(true)
    if (!out.ok) throw new Error(out.error)
    expect(out.text.split('\n').at(-1)).toBe(t('switch.cut', { size, limit: size - 1 }))
    expect(cutSaid(out.text)).toBe(true)
    expect(runs(w)).toEqual([`board resume --agy ${out.session}`])
  })

  test('to agy, as long as agy shows its model: not refused, nothing said of a cut', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    w.ports.agyViewLimit = agyViewSize(importClaude(CLAUDE_LINES, { session: SID }).events, none).bytes
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(cutSaid(out.text)).toBe(false)
  })

  test('to agy, under the limit in characters but over it in bytes (Cyrillic): refused, as agy counts bytes', async () => {
    const events = importClaude(CLAUDE_LINES, { session: SID }).events
    // The same view counted in characters (user and assistant text only here).
    const textOf = (e: SessionEvent): string =>
      e.kind === 'user'
        ? e.parts.map(p => (p.type === 'text' ? p.text : '')).join('')
        : e.kind === 'assistant'
          ? e.text
          : ''
    const chars = events.reduce((n, e) => n + 90 + textOf(e).length, 0)
    const size = agyViewSize(events, none).bytes
    expect(size).toBeGreaterThan(chars)
    const w = world('claude', SID)
    claudeSource(w)
    w.ports.agyViewLimit = chars
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.agyCut', { name: NAME, size, limit: chars }),
      allowCut: true,
    })
    expect(runs(w)).toEqual([])
  })

  test('to agy, under the limit by its text, over it with its images: refused, as agy counts an image by its pixels', async () => {
    const shot = pngHeader(2000, 1000)
    const lines = [
      ...CLAUDE_LINES,
      rec('a3', 'a2', {
        type: 'assistant',
        message: {
          id: 'm3',
          type: 'message',
          role: 'assistant',
          model: 'claude-x',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'shot.png' } }],
        },
      }),
      user('u3', 'a3', [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            { type: 'text', text: 'shot.png' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: Buffer.from(shot).toString('base64') },
            },
          ],
        },
      ]),
      asst('a4', 'u3', 'm4', 'A wide shot.'),
    ]
    const events = importClaude(lines, { session: SID }).events
    const textOnly = events.map(e =>
      e.kind === 'tool_result' ? { ...e, parts: e.parts.filter(p => p.type === 'text') } : e,
    )
    const text = agyViewSize(textOnly, none).bytes
    const w = world('claude', SID)
    claudeSource(w, lines)
    w.ports.agyViewLimit = text
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    // The image in the result, 2000 x 1000 pixels / 250, read from the source before the log keeps it.
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.agyCut', { name: NAME, size: text + 8_000, limit: text }),
      allowCut: true,
    })
    expect(runs(w)).toEqual([])
  })

  test('to agy, an image of the view the log does not hold: refused before anything is typed, held or kept, --allow-cut or not', async () => {
    const lines = [
      ...CLAUDE_LINES,
      rec('a3', 'a2', {
        type: 'assistant',
        message: {
          id: 'm3',
          type: 'message',
          role: 'assistant',
          model: 'claude-x',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'shot.png' } }],
        },
      }),
      user('u3', 'a3', [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: Buffer.from(pngHeader(640, 480)).toString('base64'),
              },
            },
          ],
        },
      ]),
      asst('a4', 'u3', 'm4', 'A small shot.'),
    ]
    const w = world('claude', SID)
    claudeSource(w, lines)
    // An earlier read kept the conversation in the log, and the image's file is gone from it since.
    const log = `claude-${SID}`
    const got = importClaude(lines, { session: SID })
    appendSessionLog(log, got.events)
    updateSessionHead(log, () => ({
      head: { provider: 'claude', session: SID },
      marks: { [markKey('claude', SID)]: got.upTo ?? '' },
    }))
    const image = [...got.blobs.keys()][0] ?? ''
    expect(image).not.toBe('')
    for (const allowCut of [undefined, true])
      expect(
        await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {}, allowCut }),
      ).toEqual({ ok: false, error: t('switch.err.imageMissing', { name: NAME, image }) })
    expect(runs(w)).toEqual([])
    expect(w.wakeCalls).toEqual([])
    expect(listMoveRecords()).toEqual([])
    expect(readCard(SID)?.name).toBe(NAME)
  })

  test('to agy with a tool result over 48 KiB: moved, never refused for it, and the outcome says how many agy shows cut', async () => {
    const lines = [
      ...CLAUDE_LINES,
      rec('a3', 'a2', {
        type: 'assistant',
        message: {
          id: 'm3',
          type: 'message',
          role: 'assistant',
          model: 'claude-x',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cat big.log' } }],
        },
      }),
      user('u3', 'a3', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x'.repeat(60_000) }]),
      asst('a4', 'u3', 'm4', 'Read it.'),
    ]
    expect(agyViewSize(importClaude(lines, { session: SID }).events, none).toolsCut).toBe(1)
    const w = world('claude', SID)
    claudeSource(w, lines)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(out.text.split('\n').at(-1)).toBe(t('switch.toolsCut', { count: 1 }))
    expect(cutSaid(out.text)).toBe(false)
    expect(runs(w)).toEqual([`board resume --agy ${out.session}`])
  })

  test('to Claude Code: not measured, however far past what agy shows (Claude Code compacts it itself)', async () => {
    const w = world('agy', AGY)
    agySource(w)
    w.ports.agyViewLimit = 1
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(agyViewSize(readSessionLog(`agy-${AGY}`).events, none).bytes).toBeGreaterThan(1)
    expect(cutSaid(out.text)).toBe(false)
  })

  test('agy 1.6.0 to Claude keeps the user input across fields 14:19.19 and 17:24.6', async () => {
    const w = world('agy', AGY)
    w.ports.agyVersion = () => '1.6.0'
    const ids = { ...newAgyIds(), cascade: AGY }
    const render = renderAgy(agyEvents(AGY), { ...ids, blob: () => undefined })
    const user = userInputStep(2, Date.now(), ids, 'Continue the fixture')
    const body = messageOf(user.payload ?? [], 19) ?? []
    user.payload?.splice(-1, 1, messageField(19, [...body, stringField(19, OTHER_SID)]))
    const error = {
      ...user,
      idx: 3,
      type: STEP.ERROR_MESSAGE,
      payload: [
        varintField(1, STEP.ERROR_MESSAGE),
        varintField(4, STEP_STATUS.DONE),
        messageField(24, [stringField(3, 'Synthetic error'), varintField(5, 1), varintField(6, 1)]),
      ],
    }
    render.rows.push(encodeStep(user), encodeStep(error))
    const written = writeAgyConversation(w.agyRoot, ids, render, { cwd: PROJECT })
    if (!written.ok) throw new Error(written.error)
    for (const row of readAgyStepRows(written.dbPath, 2)) expect(encodeStep(decodeStep(row))).toEqual(row)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const target = readFileSync(claudeSessionFile(w.claudeDir, PROJECT, out.session), 'utf8')
    expect(target).toContain('Continue the fixture')
    expect(target).not.toContain('Synthetic error')
  })

  /**
   * An agy conversation of AGY whose tool looked at `images`, each the fields of its 140.2.4 after the type,
   * with no bytes in the step, as agy 1.6.4 writes one; and the files of those that have one.
   */
  const imagesSource = (w: World, images: { fields: Field[]; file?: string; bytes?: Uint8Array }[]): void => {
    const ids = { ...newAgyIds(), cascade: AGY }
    const base = (ref: number) => ({
      id: `agy:${AGY}:${ref}`,
      at: new Date(Date.UTC(2026, 11, 4, 9, 1, ref)).toISOString(),
      origin: { provider: 'agy', session: AGY, ref: String(ref) },
    })
    const render = renderAgy(
      [
        ...agyEvents(AGY),
        {
          ...base(2),
          kind: 'assistant',
          text: '',
          calls: images.map((_, i) => ({ id: `call_${i}`, name: 'read_file', input: { n: i } })),
        },
        ...images.map((_, i) => ({
          ...base(3 + i),
          kind: 'tool_result' as const,
          call: `call_${i}`,
          parts: [{ type: 'text' as const, text: `picture ${i}` }],
        })),
      ],
      { ...ids, blob: () => undefined },
    )
    images.forEach(({ fields }, i) => {
      const step = decodeStep(render.rows[3 + i] as AgyStepRow)
      const media = messageField(4, [stringField(1, 'image/png'), bytesField(2, new Uint8Array()), ...fields])
      const result = [...(messageOf(messageOf(step.payload ?? [], 140) ?? [], 2) ?? []), media]
      step.payload?.splice(-1, 1, messageField(140, [messageField(2, result)]))
      render.rows[3 + i] = encodeStep(step)
    })
    const written = writeAgyConversation(w.agyRoot, ids, render, { cwd: PROJECT })
    if (!written.ok) throw new Error(written.error)
    for (const { file, bytes } of images)
      if (file && bytes) {
        mkdirSync(join(file, '..'), { recursive: true })
        writeFileSync(file, bytes)
      }
  }
  /** An image of its own size for agy's brain folder: its file, its bytes and the fields that name it. */
  const keptImage = (w: World, name: string, width: number): { bytes: Uint8Array; file: string; fields: Field[] } => {
    const bytes = pngHeader(width, 480)
    const file = join(w.agyRoot, 'brain', AGY, '.tempmediaStorage', `media_${width}.png`)
    const said = [varintField(2, bytes.length), varintField(3, width), varintField(4, 480)]
    return {
      bytes,
      file,
      fields: [stringField(5, file), stringField(9, name), varintField(16, 3), messageField(23, said)],
    }
  }
  const claudeText = (w: World, session: string): string =>
    readFileSync(claudeSessionFile(w.claudeDir, PROJECT, session), 'utf8')

  test('agy to Claude, images kept in files: carried from there; one that is gone is named, with a note in its place (#1475)', async () => {
    const w = world('agy', AGY)
    const [plan, old] = [keptImage(w, 'план 50%.png', 640), keptImage(w, 'old.png', 641)]
    imagesSource(w, [plan, { fields: old.fields }, { fields: [stringField(25, 'file:///work/source.png')] }])
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const item = (name: string, step: number, why: string) =>
      t('switch.imageLost', { name, step, why: t(`switch.image.${why}`) })
    const list = [item('old.png', 4, 'gone'), item('source.png', 5, 'noFile')].join('; ')
    expect(out.text.split('\n')).toContain(t('switch.imagesLost', { count: 2, list }))
    expect(out.left).toEqual({})
    const written = claudeText(w, out.session)
    expect(written).toContain(Buffer.from(plan.bytes).toString('base64'))
    expect(written).not.toContain(Buffer.from(old.bytes).toString('base64'))
    expect(written).toContain('[Image not carried over: old.png, its file is gone]')
    expect(written).toContain('[Image not carried over: source.png, agy kept neither the image nor a file of it]')
  })

  test('a move names what its target gets another way: a background task of agy, a PDF and a loaded tool of Claude Code (#1174)', async () => {
    const w = world('agy', AGY)
    imagesSource(w, [{ fields: [] }])
    const dbPath = join(w.agyRoot, 'conversations', `${AGY}.db`)
    const step = decodeStep(readAgyStepRows(dbPath).at(-1) as AgyStepRow)
    const task = [stringField(1, 't-1'), stringField(2, '/logs/t-1.log'), stringField(3, 'started')]
    const { step_payload } = encodeStep({ ...step, payload: [...(step.payload ?? []), messageField(148, task)] })
    const db = new Database(dbPath)
    db.query('UPDATE steps SET step_payload = ? WHERE idx = ?').run(step_payload, step.idx)
    db.close()
    const back = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!back.ok) throw new Error(back.error)
    expect(back.text).toContain('background_task_output 1')
    expect(claudeText(w, back.session)).toContain('Tool is running as a background task with task id: t-1')
    expect(claudeText(w, back.session)).not.toContain('picture 0')

    const c = world('claude', SID)
    const call = { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'plan.pdf' } }
    const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }
    const content = [pdf, { type: 'tool_reference', tool_name: 'WebFetch' }]
    claudeSource(c, [
      ...CLAUDE_LINES,
      rec('a3', 'a2', {
        type: 'assistant',
        message: { id: 'm3', type: 'message', role: 'assistant', model: 'claude-x', content: [call] },
      }),
      user('u3', 'a3', [{ type: 'tool_result', tool_use_id: 'toolu_1', content }]),
    ])
    const out = await switchSession(c.ports, { item: c.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(out.text).toContain('tool_result:document 1, tool_result:tool_reference 1')
    const steps = JSON.stringify(
      importAgy(out.session, readAgyStepRows(join(c.agyRoot, 'conversations', `${out.session}.db`)), null).events,
    )
    expect(steps).toContain('[Document not carried over: application/pdf]')
    expect(steps).toContain('[Tool definition not carried over: WebFetch]')
  })

  test('Claude Code to agy right after a compaction: the answer says what stood ahead of the summary did not go; once the file holds it, it goes (#1502)', async () => {
    const REMINDER = '<system-reminder>\nThis conversation was compacted.\n</system-reminder>'
    const compacted = [
      ...CLAUDE_LINES,
      rec('b1', null, { type: 'system', subtype: 'compact_boundary', version: '2.1.354', logicalParentUuid: 'a2' }),
      rec('s1', 'b1', { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'What we did.' } }),
    ]
    const content = [REMINDER, 'Посчитай 50% от счёта', 'What we did.'].map(text => ({ type: 'text', text }))
    const asked = [
      JSON.stringify({ type: 'api-request-blob', hash: 'h1', message: { role: 'user', content } }),
      JSON.stringify({ type: 'api-request', id: 'q1', tail: ['h1'], querySource: 'repl_main_thread' }),
      asst('a3', 's1', 'm3', 'Going on.'),
    ]
    const moved = async (lines: string[]) => {
      const w = world('claude', SID)
      claudeSource(w, lines)
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      if (!out.ok) throw new Error(out.error)
      const rows = readAgyStepRows(join(w.agyRoot, 'conversations', `${out.session}.db`))
      return { text: out.text, steps: JSON.stringify(importAgy(out.session, rows, null).events) }
    }
    const now = await moved(compacted)
    expect(now.text).toContain('kept_before_summary 1')
    expect(now.steps).not.toContain('Посчитай')
    const later = await moved([...compacted, ...asked])
    expect(later.text).not.toContain('kept_before_summary')
    expect(later.steps.indexOf('Посчитай')).toBeGreaterThan(0)
    expect(later.steps.indexOf('Посчитай')).toBeLessThan(later.steps.indexOf('What we did.'))
  })

  test('a move after one that was undone looks again for what stood ahead of the summary: not there, named again; there now, carried, and in the log of a board from before too (#1502)', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      const compacted = [
        ...CLAUDE_LINES,
        rec('b1', null, { type: 'system', subtype: 'compact_boundary', version: '2.1.354', logicalParentUuid: 'a2' }),
        rec('s1', 'b1', { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'What we did.' } }),
      ]
      const reminder = '<system-reminder>\nThis conversation was compacted.\n</system-reminder>'
      const content = [reminder, 'Посчитай 50% от счёта', 'What we did.'].map(text => ({ type: 'text', text }))
      const asked = [
        JSON.stringify({ type: 'api-request-blob', hash: 'h1', message: { role: 'user', content } }),
        JSON.stringify({ type: 'api-request', id: 'q1', tail: ['h1'], querySource: 'repl_main_thread' }),
        asst('a3', 's1', 'm3', 'Going on.'),
      ]
      const go = (starts: boolean, ports: Partial<SwitchPorts> = {}) => {
        w.starts = starts
        Object.assign(w.pane, { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } })
        w.io.busy.add('w1:p1')
        return switchSession(
          { ...w.ports, ...ports },
          { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} },
        )
      }
      const log = `claude-${SID}`
      const summary = () => readSessionLog(log).events.filter(e => e.kind === 'summary')
      claudeSource(w, compacted)
      expect((await go(false)).ok).toBe(false)
      expect(summary()).toHaveLength(1)
      expect(summary()[0]).not.toHaveProperty('before')
      const ids = readSessionLog(log).events.map(e => e.id)
      const events = join(sessionLogDir(log), 'events.jsonl')
      const [bare, head] = [readFileSync(events, 'utf8'), readFileSync(join(sessionLogDir(log), 'head.json'), 'utf8')]

      // The source went on, and the file holds its first request: undone again, and the log has it from now on.
      claudeSource(w, [...compacted, ...asked])
      const size = (l: SessionEvent[]) => agyViewSize(l, () => undefined).bytes
      expect((await go(false)).ok).toBe(false)
      const mended = readSessionLog(log)
      expect(mended.bad).toBe(0)
      expect(mended.events.map(e => e.id)).toEqual([...ids, `claude:${SID}:a3`])
      expect(summary()[0]).toMatchObject({
        before: [
          {
            kind: 'user',
            parts: [
              { type: 'text', text: reminder },
              { type: 'text', text: 'Посчитай 50% от счёта' },
            ],
          },
        ],
      })

      // The log as a board from before left it. What is found counts for the limit of agy's view before anything is kept.
      const putBack = () => {
        writeFileSync(events, bare)
        writeFileSync(join(sessionLogDir(log), 'head.json'), head)
      }
      putBack()
      const cut = await go(true, { agyViewLimit: size(mended.events) - 1 })
      expect(cut.ok ? null : cut.allowCut).toBe(true)
      expect(readFileSync(events, 'utf8')).toBe(bare)
      const out = await go(true, { agyViewLimit: size(mended.events) })
      if (!out.ok) throw new Error(out.error)
      expect(out.text).not.toContain('kept_before_summary')
      expect(readSessionLog(log).events).toEqual(mended.events)
      const rows = readAgyStepRows(join(w.agyRoot, 'conversations', `${out.session}.db`))
      const steps = JSON.stringify(importAgy(out.session, rows, null).events)
      expect(steps.split('Посчитай')).toHaveLength(2)
      expect(steps.indexOf('Посчитай')).toBeLessThan(steps.indexOf('What we did.'))
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('a move after one that was undone, the file still without what stood ahead of the summary: the answer names it again, once (#1502)', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w, [
        ...CLAUDE_LINES,
        rec('b1', null, { type: 'system', subtype: 'compact_boundary', version: '2.1.354', logicalParentUuid: 'a2' }),
        rec('s1', 'b1', { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'What we did.' } }),
      ])
      const go = () => switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      w.starts = false
      expect((await go()).ok).toBe(false)
      w.starts = true
      Object.assign(w.pane, { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } })
      w.io.busy.add('w1:p1')
      const out = await go()
      if (!out.ok) throw new Error(out.error)
      expect(out.left.kept_before_summary).toBe(1)
      expect(out.text).toContain('kept_before_summary 1')
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('every image carried: nothing said of images; many lost: ten named and how many more', async () => {
    const w = world('agy', AGY)
    imagesSource(w, [keptImage(w, 'a.png', 640)])
    const all = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!all.ok) throw new Error(all.error)
    expect(all.text).not.toContain('a.png')

    const many = world('agy', AGY)
    imagesSource(
      many,
      Array.from({ length: 12 }, (_, i) => ({
        fields: [stringField(5, join(many.agyRoot, 'brain', AGY, `lost-${i}.png`))],
      })),
    )
    const out = await switchSession(many.ports, {
      item: many.item(),
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(out.text).toContain('lost-9.png')
    expect(out.text).not.toContain('lost-10.png')
    expect(out.text).toContain(t('switch.imagesMore', { n: 2 }))
  })

  test('a file a step names outside the brain folder is not read: its bytes are in neither the log nor the target', async () => {
    const w = world('agy', AGY)
    const secret = join(w.dir, 'photo.png')
    writeFileSync(secret, pngHeader(1234, 777))
    imagesSource(w, [{ fields: [stringField(5, secret)] }])
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(out.text).toContain(t('switch.image.place'))
    expect(claudeText(w, out.session)).not.toContain(Buffer.from(pngHeader(1234, 777)).toString('base64'))
    const blobs = join(sessionLogDir(`agy-${AGY}`), 'blobs')
    expect(existsSync(blobs) ? readdirSync(blobs) : []).toEqual([])
  })

  test('a move after one that was undone reads the lost images again: one readable now is carried, one still gone is named, no step is in the log twice (#1491)', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('agy', AGY)
      const [kept, locked] = [keptImage(w, 'kept.png', 640), keptImage(w, 'locked.png', 641)]
      const [away, old] = [keptImage(w, 'away.png', 642), keptImage(w, 'old.png', 643)]
      imagesSource(w, [kept, locked, { fields: away.fields }, { fields: old.fields }])
      // Windows and root read it all the same: carried by the first move there, and in the target either way.
      chmodSync(locked.file, 0)
      const go = () => switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
      w.starts = false
      expect((await go()).ok).toBe(false)
      const log = `agy-${AGY}`
      const readTo = markKey('agy', AGY)
      const [first, mark] = [readSessionLog(log), readSessionHead(log)?.marks[readTo]]

      chmodSync(locked.file, 0o600)
      writeFileSync(away.file, away.bytes)
      // In the log since the first move: its file is not needed again.
      rmSync(kept.file)
      w.starts = true
      Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: AGY } })
      w.io.busy.add('w1:p1')
      const out = await go()
      if (!out.ok) throw new Error(out.error)
      const list = t('switch.imageLost', { name: 'old.png', step: 6, why: t('switch.image.gone') })
      expect(out.text.split('\n')).toContain(t('switch.imagesLost', { count: 1, list }))
      const written = claudeText(w, out.session)
      for (const { bytes } of [kept, locked, away]) expect(written).toContain(Buffer.from(bytes).toString('base64'))
      expect(written.split('[Image not carried over: ')).toHaveLength(2)
      const second = readSessionLog(log)
      expect(second.bad).toBe(0)
      expect(second.events.map(e => e.id)).toEqual(first.events.map(e => e.id))
      expect(readSessionHead(log)?.marks[readTo]).toBe(mark as string)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('a move kept as it is names the lost images too: the target slow, the commit refused, a throw once its line was typed (#1491)', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const kept = async (setUp: (w: World) => void) => {
        const w = world('agy', AGY)
        imagesSource(w, [{ fields: keptImage(w, 'old.png', 641).fields }])
        setUp(w)
        return switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
      }
      const list = t('switch.imageLost', { name: 'old.png', step: 3, why: t('switch.image.gone') })
      const answer = (error: string) => ({
        ok: false as const,
        kept: true as const,
        error: `${error}\n${t('switch.imagesLost', { count: 1, list })}`,
      })
      const params = { name: NAME, target: 'Claude Code (default)', pane: 'w1:p1', why: 'x' }
      const slow = await kept(w => {
        w.starts = false
        w.io.on(
          a => a[0] === 'pane' && a[1] === 'run',
          () => {
            w.io.busy.add('w1:p1')
          },
        )
      })
      expect(slow).toEqual(answer(t('switch.err.slowKept', params)))
      const refused = await kept(w => {
        w.ports.commit = async () => ({ ok: false, error: 'x' })
      })
      expect(refused).toEqual(answer(t('switch.err.commit', params)))
      const thrown = await kept(w => {
        w.io.run = async () => {
          throw new Error('herdr is away')
        }
      })
      expect(thrown).toEqual(answer('herdr is away'))
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('agy quota menu in the live pane explains how to retry the switch', async () => {
    const w = world('agy', AGY)
    w.ports.ready = async () => ({ ok: false, why: 'dialog' })
    const item: SwitchItem = {
      ...w.item(),
      lostAccess: { kind: 'limit', source: 'agy-quota', agyPicker: true, at: 1, resetsAt: 2 },
    }
    const out = await switchSession(w.ports, { item, to: { agent: 'claude' }, trust: false, caller: {} })
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/Esc.*board sleep/) })
    expect(runs(w)).toEqual([])
  })

  test("agy to Claude: a conversation of agy's own, its log started from it", async () => {
    const w = world('agy', AGY)
    agySource(w)
    const out = await switchSession(w.ports, {
      item: w.item(),
      to: { agent: 'claude' },
      trust: false,
      caller: { by: SID },
    })
    if (!out.ok) throw new Error(out.error)
    expect(runs(w)).toEqual([`board resume ${out.session} --profile default`])
    expect(readCard(out.session)?.sessionLog).toBe(`agy-${AGY}`)
    expect(readSessionHead(`agy-${AGY}`)?.head).toEqual({ provider: 'claude', session: out.session })
    expect(existsSync(claudeSessionFile(w.claudeDir, PROJECT, out.session))).toBe(true)
  })

  test('agy to Claude with --model: typed as asked, named in the answer, kept on the new card as what was asked for', async () => {
    for (const model of ['claude-opus-5-5', 'opus']) {
      const w = world('agy', AGY)
      agySource(w)
      const out = await switchSession(w.ports, {
        item: w.item(),
        to: { agent: 'claude' },
        model,
        trust: false,
        caller: {},
      })
      if (!out.ok) throw new Error(out.error)
      expect(runs(w)).toEqual([`board resume ${out.session} --profile default --model ${model}`])
      expect(out.text.split('\n')[1]).toBe(startsOn('Claude Code', model))
      expect(readCard(out.session)?.modelWant).toBe(model)
    }
  })

  test('to agy: the answer names the model asked for, or its default; the card keeps the one asked for (#1178, #1179)', async () => {
    for (const model of ['gemini-4-carbon-low', undefined]) {
      const w = world('claude', SID)
      claudeSource(w)
      writeCard(SID, { modelWant: 'haiku' })
      const out = await switchSession(w.ports, {
        item: w.item(),
        to: { agent: 'agy' },
        model,
        trust: false,
        caller: {},
      })
      if (!out.ok) throw new Error(out.error)
      expect(runs(w)).toEqual([`board resume --agy ${out.session}${model ? ` --model ${model}` : ''}`])
      expect(out.text.split('\n')[1]).toBe(startsOn('agy', model))
      expect(readCard(out.session)?.modelWant).toBe(model)
    }
  })

  describe('back in Claude Code with no --model (#1178)', () => {
    interface Way {
      settings?: Record<string, unknown>
      program?: string[]
      args?: string[]
      want?: string
      model?: string
      /** Its first question is longer than what counts as fitting any window. */
      long?: boolean
      /** agy takes no turn. */
      idle?: boolean
    }
    /** A session whose Claude Code turns ran on `models`, moved to agy, which takes a turn, and back. */
    const back = async (models: string[], o: Way = {}) => {
      const w = world('claude', SID)
      const lines = models.flatMap((m, i) => [
        user(`u${i}`, i ? `a${i - 1}` : null, o.long && !i ? 'Вопрос 50% '.repeat(12_000) : `Вопрос ${i}, 50%`),
        asst(`a${i}`, `u${i}`, `m${i}`, `Ответ ${i}`, m),
      ])
      claudeSource(w, lines)
      if (o.settings) writeFileSync(join(w.claudeDir, 'settings.json'), JSON.stringify(o.settings))
      if (o.program) w.ports.claudeProgram = () => o.program ?? []
      const { args } = o
      const profiles = w.ports.profiles()
      if (args) w.ports.profiles = () => profiles.map(x => ({ ...x, args }))
      if (o.want) writeCard(SID, { modelWant: o.want })
      const there = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      if (!there.ok) throw new Error(there.error)
      if (!o.idle) addStep(join(w.agyRoot, 'conversations', `${there.session}.db`))
      const out = await switchSession(w.ports, {
        item: w.item(),
        to: { agent: 'claude' },
        model: o.model,
        trust: false,
        caller: {},
      })
      if (!out.ok) throw new Error(out.error)
      const typed = runs(w).at(-1)?.replace(`board resume ${out.session} --profile default`, '').trim()
      const [, said, next] = out.text.split('\n')
      const [start = ''] = t('switch.notBack', { last: '\n' }).split('\n')
      return {
        typed,
        said,
        want: readCard(out.session)?.modelWant,
        ...(next?.startsWith(start) && { notBack: next }),
        ...(w.pinned !== readCard(out.session)?.modelWant && { pinned: w.pinned }),
      }
    }
    /** The answer when nothing is typed: the profile's default, with the profile's own setting when it has one. */
    const byDefault = (own?: string): string => {
      const words = t('switch.modelDefault', { target: 'Claude Code (default)' })
      return startsOn('', own ? `${own}, ${words}` : words)
    }

    test('another family than the profile starts: its alias typed and named; the last Claude Code turn decides', async () => {
      const haiku = { typed: '--model haiku', said: startsOn('Claude Code', 'haiku'), want: undefined }
      expect(await back(['claude-haiku-5-5'])).toEqual(haiku)
      expect(await back(['claude-opus-5-5', 'claude-haiku-5-5'], { settings: { model: 'opus[1m]' } })).toEqual(haiku)
      // A line Claude Code made up itself ran on no model.
      expect(await back(['claude-haiku-5-5-20261001', '<synthetic>'], { settings: { model: 'opus' } })).toEqual(haiku)
    })

    test('the family the profile starts anyway: nothing typed, so its own setting stays ([1m] too), and it is named', async () => {
      const stays = async (models: string[], own: string, o: Way) =>
        expect(await back(models, o)).toEqual({ typed: '', said: byDefault(own), want: undefined })
      await stays(['claude-haiku-5-5', 'claude-opus-5-5'], 'opus[1m]', { settings: { model: 'opus[1m]' } })
      await stays(['claude-haiku-5-5'], 'haiku', {
        settings: { model: 'opus' },
        program: ['claude', '--model', 'haiku'],
      })
      await stays(['claude-sonnet-5-5'], 'sonnet', { program: ['claude', '--model=opus'], args: ['--model', 'sonnet'] })
    })

    test('what its start asked for comes back to the card; a full name is what it starts on', async () => {
      expect(await back(['claude-haiku-5-5'], { settings: { model: 'opus' }, want: 'haiku' })).toEqual({
        typed: '--model haiku',
        said: startsOn('Claude Code', 'haiku'),
        want: 'haiku',
      })
      const pin = 'claude-opus-5-5'
      expect(await back(['claude-haiku-5-5'], { settings: { model: 'opus' }, want: pin })).toEqual({
        typed: `--model ${pin}`,
        said: startsOn('Claude Code', pin),
        want: pin,
      })
      // [1m] does not go through the pane's shell: `board resume` reads it from the move's record.
      for (const model of ['sonnet', 'opus[1m]'])
        expect(await back(['claude-opus-5-5'], { settings: { model }, want: `${pin}[1m]`, long: true })).toEqual({
          typed: '',
          said: startsOn('Claude Code', `${pin}[1m]`),
          want: `${pin}[1m]`,
        })
    })

    test('a long conversation agy went on with, and a [1m] profile: its default stays, the last model is named and not kept on the card', async () => {
      const long = { settings: { model: 'opus[1m]' }, long: true }
      const stays = (last: string) => ({
        typed: '',
        said: byDefault('opus[1m]'),
        want: undefined,
        notBack: t('switch.notBack', { last }),
      })
      expect(await back(['claude-haiku-5-5'], long)).toEqual(stays('haiku'))
      expect(await back(['claude-haiku-5-5'], { ...long, want: 'haiku' })).toEqual(stays('haiku'))
      expect(await back(['claude-haiku-4-5'], { ...long, want: 'claude-haiku-4-5' })).toEqual(stays('claude-haiku-4-5'))
      // No larger window to lose, or the very conversation that model had: it goes back.
      const haiku = { typed: '--model haiku', said: startsOn('Claude Code', 'haiku'), want: undefined }
      expect(await back(['claude-haiku-5-5'], { ...long, settings: { model: 'opus' } })).toEqual(haiku)
      expect(await back(['claude-haiku-5-5'], { ...long, idle: true })).toEqual(haiku)
    })

    test('a line Claude Code made up after the turns in agy is no answer of the model (#1430): the long conversation still does not go back to it', async () => {
      const w = world('claude', SID)
      claudeSource(w, [
        user('u0', null, 'Вопрос 50% '.repeat(12_000)),
        asst('a0', 'u0', 'm0', 'Ответ', 'claude-haiku-5-5'),
      ])
      writeFileSync(join(w.claudeDir, 'settings.json'), JSON.stringify({ model: 'opus[1m]' }))
      const go = async (agent: 'agy' | 'claude') => {
        const out = await switchSession(w.ports, { item: w.item(), to: { agent }, trust: false, caller: {} })
        if (!out.ok) throw new Error(out.error)
        return out
      }
      const kept = t('switch.notBack', { last: 'haiku' })
      addStep(join(w.agyRoot, 'conversations', `${(await go('agy')).session}.db`))
      const there = await go('claude')
      expect(there.text).toContain(kept)
      const file = claudeSessionFile(w.claudeDir, PROJECT, there.session)
      const last = [...linesOf(file)].map(l => JSON.parse(l)).findLast(l => typeof l.uuid === 'string')?.uuid
      appendFileSync(file, `${asst('made-up', last, 'm9', 'No response requested.', '<synthetic>')}\n`)
      await go('agy')
      const back = await go('claude')
      expect(runs(w).at(-1)).toBe(`board resume ${back.session} --profile default`)
      expect(back.text).toContain(kept)
    })

    test("no Claude model known of it (another provider's): the profile's default, as before, and said; --model wins over all", async () => {
      expect(await back(['claude-haiku-5-5', 'glm-5'])).toEqual({ typed: '', said: byDefault(), want: undefined })
      expect(await back(['glm-5'], { settings: { model: 'glm-5' } })).toEqual({
        typed: '',
        said: byDefault('glm-5'),
        want: undefined,
      })
      expect(await back(['claude-haiku-5-5'], { want: 'haiku', model: 'sonnet' })).toEqual({
        typed: '--model sonnet',
        said: startsOn('Claude Code', 'sonnet'),
        want: 'sonnet',
      })
    })
  })

  test("agy to Claude: the card's name goes along as Claude Code's own records of it, at the file's end; a card without a name gets none", async () => {
    const w = world('agy', AGY)
    agySource(w)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const written = [...linesOf(claudeSessionFile(w.claudeDir, PROJECT, out.session))].map(l => JSON.parse(l))
    expect(written.slice(-2)).toEqual([
      { type: 'custom-title', customTitle: NAME, sessionId: out.session },
      { type: 'agent-name', agentName: NAME, sessionId: out.session },
    ])
    // No part of the conversation: no uuid, and the lines before them are the conversation's own.
    expect(written.filter(r => r.type === 'custom-title' || r.type === 'agent-name')).toHaveLength(2)
    expect(written.at(-3)?.uuid).toBeString()

    // A card the board has no name for: Claude Code names the session itself, as before.
    const bare = world('agy', AGY)
    agySource(bare)
    const moved = await switchSession(bare.ports, {
      item: { ...bare.item(), name: '' },
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!moved.ok) throw new Error(moved.error)
    const plain = [...linesOf(claudeSessionFile(bare.claudeDir, PROJECT, moved.session))].map(l => JSON.parse(l))
    expect(plain.filter(r => r.type === 'custom-title' || r.type === 'agent-name')).toEqual([])
    expect(plain.at(-1)?.uuid).toBeString()
  })

  test('what did not travel as it was is in the report, by kind and count', async () => {
    const w = world('claude', SID)
    claudeSource(w, [
      ...CLAUDE_LINES,
      user('u3', 'a2', [
        { type: 'text', text: 'One more' },
        { type: 'mystery', data: 'x' },
      ]),
      asst('a3', 'u3', 'm3', 'Done.'),
    ])
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const kind = Object.keys(out.left).find(k => k.endsWith(':mystery'))
    expect(kind).toBeDefined()
    expect(out.text.split('\n').at(-1)).toBe(
      t('switch.left', {
        list: Object.entries(out.left)
          .map(([k, n]) => `${k} ${n}`)
          .join(', '),
      }),
    )
    expect(out.text).toContain(`${kind} 1`)
  })

  test('commitSwitch asked again after it went through answers ok, and changes nothing', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    const before = readCard(out.session)
    const again = commitSwitch(
      {},
      {
        from: SID,
        to: out.session,
        source: { provider: 'claude', profile: 'default' },
        target: { provider: 'agy' },
        at: Date.now(),
        log: `claude-${SID}`,
      },
    )
    expect(again).toEqual({ ok: true })
    expect(readCard(out.session)).toEqual(before)
  })
})

/** The bytes of a file, as a hash. */
const hashOf = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')
/** A turn the owner and Claude took in session `session`'s file, after its last line. */
function claudeTurn(file: string, session: string, q: string, a: string): void {
  // As Claude Code links a turn: to the last record of the conversation, past its own lines without
  // a uuid (the name records a move writes are among them).
  const last =
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(l => (JSON.parse(l) as { uuid?: string }).uuid)
      .filter(Boolean)
      .at(-1) ?? null
  const u = `q-${tick}`
  const line = (uuid: string, parent: string | null, extra: Rec) => rec(uuid, parent, { ...extra, sessionId: session })
  appendFileSync(
    file,
    `${line(u, last, { type: 'user', message: { role: 'user', content: q } })}\n${line(`a-${tick}`, u, {
      type: 'assistant',
      message: {
        id: `m-${tick}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-x',
        content: [{ type: 'text', text: a }],
      },
    })}\n`,
  )
}
const texts = (log: string): string[] =>
  readSessionLog(log).events.map(e => {
    const x = e as { text?: string; parts?: { text?: string }[] }
    return x.text ?? x.parts?.map(p => p.text ?? '').join('') ?? ''
  })

describe("what #1117's Done when asks", () => {
  test("the source's own files are left as they were, byte for byte, both ways", async () => {
    const w = world('claude', SID)
    const file = claudeSource(w)
    const was = hashOf(file)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(hashOf(file)).toBe(was)

    const a = world('agy', AGY)
    agySource(a)
    const db = join(a.agyRoot, 'conversations', `${AGY}.db`)
    const dbWas = hashOf(db)
    const back = await switchSession(a.ports, { item: a.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!back.ok) throw new Error(back.error)
    expect(hashOf(db)).toBe(dbWas)
  })

  test('a turn taken after the first read and before the exit reaches the target', async () => {
    const w = world('claude', SID)
    const file = claudeSource(w)
    // The board's wake holds the session between the two: the owner's prompt lands there.
    const hold = w.wake.hold.bind(w.wake)
    w.wake.hold = async (...a: Parameters<BoardWake['hold']>) => {
      claudeTurn(file, SID, 'One more, typed late', 'Late answer.')
      return hold(...a)
    }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(texts(`claude-${SID}`).slice(-2)).toEqual(['One more, typed late', 'Late answer.'])
    expect(readAgyStepRows(join(w.agyRoot, 'conversations', `${out.session}.db`)).length).toBe(6)
  })

  test('a round trip with turns on each side: Claude, agy, Claude, agy; nothing lost, nothing twice', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const log = `claude-${SID}`
    const m1 = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!m1.ok) throw new Error(m1.error)
    // agy takes a turn: two steps more.
    const db1 = join(w.agyRoot, 'conversations', `${m1.session}.db`)
    addStep(db1)
    addStep(db1)
    const m2 = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    if (!m2.ok) throw new Error(m2.error)
    expect(readSessionLog(log).events).toHaveLength(6)
    // Claude takes one in the file written for it.
    claudeTurn(claudeSessionFile(w.claudeDir, PROJECT, m2.session), m2.session, 'Back in Claude', 'Still here.')
    const m3 = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!m3.ok) throw new Error(m3.error)
    const events = readSessionLog(log).events
    expect(events).toHaveLength(8)
    expect(new Set(events.map(e => e.id)).size).toBe(8)
    expect(texts(log).slice(-2)).toEqual(['Back in Claude', 'Still here.'])
    expect(readAgyStepRows(join(w.agyRoot, 'conversations', `${m3.session}.db`)).length).toBe(8)
    expect(chainOf(readCard(m3.session))?.map(l => l.provider)).toEqual(['claude', 'agy', 'claude', 'agy'])
    expect(readSessionHead(log)?.head).toEqual({ provider: 'agy', session: m3.session })
  })
})

describe('--trust', () => {
  /** agy to Claude, stopped at a trust dialog that follows the keys sent. */
  async function trusted(folder: string, scope?: 'repository' | 'folder', trust = true, openedFrom?: string) {
    const screen = (selected: 'no' | 'yes') =>
      scope ? claudeTrustScreen(scope, folder, selected, openedFrom) : trustScreen(folder, { selected })
    const w = world('agy', AGY)
    agySource(w)
    w.starts = false
    let id = ''
    w.io.on(
      a => a[0] === 'pane' && a[1] === 'run',
      a => {
        const m = /^board resume (\S+) --profile/.exec(a[3] ?? '')
        if (!m) return
        id = m[1] as string
        Object.assign(w.pane, { agent: 'claude', agent_status: 'blocked', agent_session: { value: id } })
        w.io.screens['w1:p1'] = screen('no')
      },
    )
    w.io.on(
      a => a[1] === 'send-keys' && a[3] === 'down',
      () => {
        w.io.screens['w1:p1'] = screen('yes')
      },
    )
    w.io.on(
      a => a[1] === 'send-keys' && a[3] === 'enter' && !!w.io.screens['w1:p1'],
      () => {
        w.io.screens['w1:p1'] = ''
        w.pane.agent_status = 'idle'
        w.io.inputBoxes['w1:p1'] = CLAUDE_BOX
        w.io.busy.add('w1:p1')
      },
    )
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust, caller: {} })
    const pressed = w.io.calls.filter(c => c[1] === 'send-keys' && (c[3] === 'down' || c[3] === 'enter'))
    return { out, pressed, id }
  }

  test('only --trust answers a repository above the switch folder (#1352)', async () => {
    process.env.BOARD_SWITCH_READY_MS = '400'
    try {
      const root = join(PROJECT, '..')
      const repo = await trusted(root, 'repository')
      expect(repo.out).toMatchObject({ ok: true, session: repo.id })
      expect(repo.pressed.map(c => c[3])).toEqual(['down', 'enter'])
      const worktree = await trusted(join(root, 'main'), 'repository', true, PROJECT)
      expect(worktree.out).toMatchObject({ ok: true, session: worktree.id })
      expect(worktree.pressed.map(c => c[3])).toEqual(['down', 'enter'])
      expect((await trusted(root, 'repository', true, join(root, 'other'))).pressed).toEqual([])
      expect((await trusted(root, 'repository', false)).pressed).toEqual([])
      expect((await trusted(root, 'folder')).pressed).toEqual([])
      expect((await trusted(join(root, 'other'), 'repository')).pressed).toEqual([])
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test("answers the trust dialog of the move's own folder, and leaves one of another folder alone", async () => {
    process.env.BOARD_SWITCH_READY_MS = '400'
    try {
      const own = await trusted(PROJECT)
      expect(own.out).toMatchObject({ ok: true, session: own.id })
      expect(own.pressed.map(c => c[3])).toEqual(['down', 'enter'])

      const other = await trusted(join(PROJECT, '..', 'другая папка'))
      expect(other.pressed).toEqual([])
      // As without --trust: Claude waits in the pane at its dialog, the move stays open.
      expect(other.out).toEqual({
        ok: false,
        kept: true,
        error: t('switch.err.notReadyKept', { name: NAME, target: 'Claude Code (default)', pane: 'w1:p1' }),
      })
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })
})

describe('refused, with nothing changed', () => {
  const nothingChanged = (w: World): void => {
    expect(w.io.calls.filter(c => c[1] === 'prompt' || c[1] === 'run')).toEqual([])
    expect(readCard(SID)?.name).toBe(NAME)
    expect(listMoveRecords()).toEqual([])
    expect(w.wakeCalls.filter(c => c.startsWith('hold'))).toEqual([])
  }

  test('the separate herdr-wake plugin, or wake on but not running', async () => {
    const plugin = { kind: 'old', url: null, on: false, held: false } as const
    expect(await wakeForSwitch(plugin, null, async () => true)).toEqual({ refuse: 'switch.err.plugin' })
    expect(await wakeForSwitch(plugin, null, async () => false)).toEqual({ wake: null })
    expect(await wakeForSwitch({ ...plugin, held: true, on: true }, null, async () => false)).toEqual({
      refuse: 'switch.err.plugin',
    })
    expect(await wakeForSwitch({ ...plugin, on: true }, null, async () => false)).toEqual({
      refuse: 'switch.err.wakeDown',
    })
    const w = world('claude', SID)
    claudeSource(w)
    w.ports.wakeFor = async () => ({ refuse: 'switch.err.plugin' })
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({ ok: false, error: t('switch.err.plugin', { name: NAME }) })
    nothingChanged(w)
  })

  test('a turn-resume, restart or sleep waiting in the schedule, named', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const entry = addEntry({ key: SID, text: 'go on', kind: TURN_RESUME_KIND, next: Date.now() + 60_000 })
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.scheduled', { name: NAME, kind: TURN_RESUME_KIND, id: entry.id }),
    })
    nothingChanged(w)
  })

  test('the history rewound to before the point the log read last', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    mkdirSync(sessionLogDir(`claude-${SID}`), { recursive: true })
    writeFileSync(
      join(sessionLogDir(`claude-${SID}`), 'head.json'),
      JSON.stringify({ head: { provider: 'claude', session: SID }, marks: { [`claude:${SID}`]: 'gone-uuid' } }),
    )
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({ ok: false, error: t('switch.err.rewound', { name: NAME }) })
    nothingChanged(w)
  })

  test('a head that cannot be read, or one that lost the mark of a session the board wrote', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const log = `claude-${SID}`
    mkdirSync(sessionLogDir(log), { recursive: true })
    writeFileSync(join(sessionLogDir(log), 'head.json'), '{"head": ')
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out.ok).toBe(false)
    expect(out.ok ? '' : out.error).toStartWith(t('switch.err.head', { name: NAME, log, why: '' }).slice(0, 20))
    nothingChanged(w)

    // Moved to agy, then the head loses the agy session's mark: agy's file has no marks of its own.
    writeFileSync(
      join(sessionLogDir(log), 'head.json'),
      JSON.stringify({ head: { provider: 'claude', session: SID }, marks: {} }),
    )
    const moved = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!moved.ok) throw new Error(moved.error)
    const head = JSON.parse(readFileSync(join(sessionLogDir(log), 'head.json'), 'utf8'))
    delete head.marks[`agy:${moved.session}`]
    writeFileSync(join(sessionLogDir(log), 'head.json'), JSON.stringify(head))
    const calls = w.io.calls.length
    const back = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    expect(back).toEqual({ ok: false, error: t('switch.err.lostMark', { name: NAME, log, session: moved.session }) })
    expect(w.io.calls.slice(calls).filter(c => c[1] === 'prompt' || c[1] === 'run')).toEqual([])
    expect(readCard(moved.session)?.sessionLog).toBe(log)
  })

  test('an agy step still running (a background task): named, nothing touched', async () => {
    const w = world('agy', AGY)
    agySource(w)
    const db = new Database(join(w.agyRoot, 'conversations', `${AGY}.db`))
    db.run('UPDATE steps SET status = 2 WHERE idx = (SELECT MAX(idx) FROM steps)')
    db.close()
    const last = readAgyStepRows(join(w.agyRoot, 'conversations', `${AGY}.db`)).at(-1)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.agyRunning', {
        name: NAME,
        agent: 'agy',
        step: last?.idx ?? -1,
        type: last?.step_type ?? -1,
      }),
    })
    expect(w.io.calls.filter(c => c[1] === 'prompt' || c[1] === 'run')).toEqual([])
    expect(listMoveRecords()).toEqual([])
    expect(readCard(AGY)?.name).toBe(NAME)
  })

  test('a move of the card cut short and not undone yet', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    createMoveRecord(stale(w, 'checked'))
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({ ok: false, error: t('switch.err.unfinished', { name: NAME }) })
  })
})

/** A record of a move of SID to agy whose process is gone. */
function stale(w: World, phase: MoveRecord['phase'], more: Partial<MoveRecord> = {}): MoveRecord {
  const ids = { ...newAgyIds(), cascade: AGY }
  return {
    v: 1,
    pid: 0,
    at: Date.now(),
    phase,
    key: SID,
    name: NAME,
    pane: 'w1:p1',
    cwd: PROJECT,
    label: LABEL,
    log: `claude-${SID}`,
    source: { agent: 'claude', session: SID, profile: 'default', dir: w.claudeDir },
    target: { agent: 'agy', session: AGY, ids },
    ...more,
  }
}

describe('a move that fails once the source left: undone', () => {
  test("agy does not come up: its files go (agy's own clean, then the brain folder), Claude is started again", async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      w.starts = false
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      expect(out.ok).toBe(false)
      const typed = runs(w)
      expect(typed).toHaveLength(2)
      const agyId = /--agy (\S+)/.exec(typed[0] ?? '')?.[1] ?? ''
      expect(typed[1]).toBe(`board resume ${SID} --profile default`)
      expect(out.ok ? '' : out.error).toBe(t('switch.err.notReady', { name: NAME, target: 'agy', pane: 'w1:p1' }))
      // Failed once it touched the source (#1119): marked so, which a refusal before it never is.
      expect(out.ok ? undefined : out.begun).toBe(true)
      expect(JSON.parse(readFileSync(w.agyLog, 'utf8'))).toEqual(['conversations', 'clean', '--yes', agyId])
      expect(existsSync(join(w.agyRoot, 'conversations', `${agyId}.db`))).toBe(false)
      expect(existsSync(join(w.agyRoot, 'brain', agyId))).toBe(false)
      expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `release w1:p1 ${SID}`])
      expect(readCard(SID)?.name).toBe(NAME)
      expect(listMoveRecords()).toEqual([])
      expect(w.pane.label).toBe(LABEL)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('Claude does not come up: the file written for it goes, agy is started again', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('agy', AGY)
      agySource(w)
      w.starts = false
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
      expect(out.ok).toBe(false)
      const typed = runs(w)
      const id = /^board resume (\S+)/.exec(typed[0] ?? '')?.[1] ?? ''
      expect(typed[1]).toBe(`board resume --agy ${AGY}`)
      expect(existsSync(claudeSessionFile(w.claudeDir, PROJECT, id))).toBe(false)
      expect(readCard(AGY)?.name).toBe(NAME)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test("Claude came up and left with no turn taken, its file holding only Claude Code's bookkeeping: undone, the file goes; a turn after it: kept", async () => {
    process.env.BOARD_SWITCH_READY_MS = '600'
    try {
      const seen: unknown[] = []
      for (const turn of [false, true]) {
        const w = world('agy', AGY)
        agySource(w)
        w.starts = false
        let file = ''
        w.io.on(
          a => a[0] === 'pane' && a[1] === 'run',
          a => {
            const id = /^board resume (?!--agy)(\S+)/.exec(a[3] ?? '')?.[1]
            if (!id) return
            file = claudeSessionFile(w.claudeDir, PROJECT, id)
            // What Claude Code 2.1.330 adds to a session it resumes and leaves with /exit, no prompt typed.
            appendFileSync(file, `${[...resumeBookkeeping(id), ...exitBookkeeping(id)].join('\n')}\n`)
            if (turn) claudeTurn(file, id, 'one more question', 'one more answer')
            Object.assign(w.pane, { agent: 'claude', agent_status: 'working', agent_session: { value: id } })
            setTimeout(() => leave(w), 150)
          },
        )
        const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
        seen.push([out.ok ? '' : out.error, existsSync(file), runs(w).length, listMoveRecords().length])
      }
      const params = { name: NAME, target: 'Claude Code (default)', pane: 'w1:p1' }
      expect(seen).toEqual([
        // Undone: the file written for Claude goes, agy is started again.
        [t('switch.err.notReady', params), false, 2, 0],
        [t('switch.err.targetUsedKept', params), true, 1, 1],
      ])
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('agy came up on a turn the owner typed, then left before the wait ended: kept, nothing removed', async () => {
    process.env.BOARD_SWITCH_READY_MS = '600'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      w.starts = false
      let db = ''
      w.io.on(
        a => a[0] === 'pane' && a[1] === 'run',
        a => {
          const m = /^board resume --agy (\S+)/.exec(a[3] ?? '')
          if (!m) return
          db = join(w.agyRoot, 'conversations', `${m[1]}.db`)
          // Working from the first look (never idle while the move looks), a turn taken, then gone.
          Object.assign(w.pane, { agent: 'agy', agent_status: 'working', agent_session: { value: m[1] } })
          addStep(db)
          setTimeout(() => leave(w), 150)
        },
      )
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      expect(out).toEqual({
        ok: false,
        kept: true,
        error: t('switch.err.targetUsedKept', { name: NAME, target: 'agy', pane: 'w1:p1' }),
      })
      expect(existsSync(db)).toBe(true)
      expect(existsSync(w.agyLog)).toBe(false)
      expect(runs(w)).toHaveLength(1)
      expect(readMoveRecord(SID)?.phase).toBe('starting')
      expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`])
      expect(readCard(SID)?.name).toBe(NAME)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('agy only slow (something runs in front of the shell, herdr names no agent): kept, nothing removed', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      w.starts = false
      w.io.on(
        a => a[0] === 'pane' && a[1] === 'run',
        () => {
          w.io.busy.add('w1:p1')
        },
      )
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      expect(out).toEqual({
        ok: false,
        kept: true,
        error: t('switch.err.slowKept', { name: NAME, target: 'agy', pane: 'w1:p1' }),
      })
      const rec = readMoveRecord(SID)
      expect(rec?.phase).toBe('starting')
      expect(rec?.written?.agy?.ok && existsSync(rec.written.agy.dbPath)).toBe(true)
      expect(runs(w)).toHaveLength(1)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('the target runs, but not on its session: the move stays open and is not undone', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      w.io.on(
        a => a[1] === 'run',
        () => {
          w.pane.agent = 'agy'
          w.pane.agent_status = 'idle'
          w.pane.agent_session = { value: '11111111-2222-4333-8444-555555555555' }
        },
      )
      w.starts = false
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
      expect(out).toMatchObject({ ok: false, kept: true })
      expect(readMoveRecord(SID)?.phase).toBe('starting')
      expect(readCard(SID)?.name).toBe(NAME)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })
})

describe('a move cut short: the web board finishes or undoes it from what is there', () => {
  /** SID's move to agy cut short with agy's conversation written, its log read. */
  async function cutShort(w: World, phase: MoveRecord['phase'], more: Partial<MoveRecord> = {}): Promise<MoveRecord> {
    const r = stale(w, phase, more)
    const rendered = renderAgy(agyEvents(SID), {
      ...(r.target.ids as NonNullable<MoveRecord['target']['ids']>),
      blob: () => undefined,
    })
    const written = writeAgyConversation(
      w.agyRoot,
      r.target.ids as NonNullable<MoveRecord['target']['ids']>,
      rendered,
      { cwd: PROJECT },
    )
    const full = { ...r, written: { agy: written, upTo: rendered.upTo } }
    createMoveRecord(full)
    return full
  }
  const recover = (w: World) => recoverSwitches({ ...w.ports, wake: null })
  /** As the web board looks: with its wake, and agy's process and herdr's report. */
  const look = (w: World) => recoverSwitches({ ...w.ports, wake: w.wake, agyOps: w.ports.agyOps })

  test('a move to Claude kept while it was slow, then Claude Code left adding only its bookkeeping: the web board undoes it, the file goes', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('agy', AGY)
      agySource(w)
      w.starts = false
      let file = ''
      w.io.on(
        a => a[0] === 'pane' && a[1] === 'run',
        a => {
          const id = /^board resume (?!--agy)(\S+)/.exec(a[3] ?? '')?.[1]
          if (!id) return
          file = claudeSessionFile(w.claudeDir, PROJECT, id)
          appendFileSync(file, `${resumeBookkeeping(id).join('\n')}\n`)
          // Something in front of the shell, herdr names no agent: slow.
          w.io.busy.add('w1:p1')
        },
      )
      const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'claude' }, trust: false, caller: {} })
      expect(out).toEqual({
        ok: false,
        kept: true,
        error: t('switch.err.slowKept', { name: NAME, target: 'Claude Code (default)', pane: 'w1:p1' }),
      })
      // Claude Code left with /exit, adding the rest of its bookkeeping; the pane is at its shell's prompt.
      const rec = readMoveRecord(AGY) as MoveRecord
      appendFileSync(file, `${exitBookkeeping(rec.target.session).join('\n')}\n`)
      w.io.busy.delete('w1:p1')
      // The process that ran the move is gone (it was this one).
      saveMoveRecord({ ...rec, pid: 0 })
      const r = await recover(w)
      expect(r.settled).toBe(1)
      expect(existsSync(file)).toBe(false)
      expect(listMoveRecords()).toEqual([])
      expect(runs(w).at(-1)).toBe(`board resume --agy ${AGY}`)
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test("an idle agy herdr names no session for: told the target's as the move does, finished, and wake hears it", async () => {
    const w = world('claude', SID)
    await cutShort(w, 'starting', { typedAt: Date.now() - 10_000 })
    Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: null })
    const told: string[] = []
    w.ports.agyOps.agyProcess = async () => ({ pid: 4001, argv: ['agy', '--conversation', AGY] })
    w.ports.agyOps.reportSession = async (pane, session) => {
      told.push(`${pane} ${session}`)
      w.pane.agent_session = { value: session }
    }
    const out = await look(w)
    expect(told).toEqual([`w1:p1 ${AGY}`])
    expect(out).toMatchObject({
      lines: [t('switch.recover.committed', { name: NAME, target: 'agy', pane: 'w1:p1' })],
      settled: 1,
    })
    expect(readCard(AGY)?.sessionLog).toBe(`claude-${SID}`)
    expect(w.wakeCalls).toEqual([`moved w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('an idle agy whose process cannot be read, or whose command line names no conversation: not told, kept as it is', async () => {
    for (const read of [
      async () => {
        throw new Error('process-info failed')
      },
      async () => null,
      async () => ({ pid: 4001, argv: ['agy'] }),
    ]) {
      const w = world('claude', SID)
      await cutShort(w, 'starting', { typedAt: Date.now() - 10_000 })
      Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: null })
      const told: string[] = []
      w.ports.agyOps.agyProcess = read as AgyOps['agyProcess']
      w.ports.agyOps.reportSession = async (pane, session) => void told.push(`${pane} ${session}`)
      const out = await look(w)
      expect(told).toEqual([])
      expect(out.lines).toEqual([t('switch.recover.unsure', { name: NAME, target: 'agy', pane: 'w1:p1' })])
      expect(readCard(AGY)).toBeNull()
      const { dropMoveRecord } = await import('../../src/adapters/switch-records.ts')
      dropMoveRecord(SID)
    }
  })

  test('an idle agy whose command line names another conversation: not told, kept as it is', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'starting', { typedAt: Date.now() - 10_000 })
    Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: null })
    const told: string[] = []
    w.ports.agyOps.agyProcess = async () => ({ pid: 4001, argv: ['agy', '--conversation', SID] })
    w.ports.agyOps.reportSession = async (pane, session) => void told.push(`${pane} ${session}`)
    const out = await look(w)
    expect(told).toEqual([])
    expect(out.lines).toEqual([t('switch.recover.unsure', { name: NAME, target: 'agy', pane: 'w1:p1' })])
    expect(readMoveRecord(SID)?.kept?.why).toBe('switch.recover.unsure')
    expect(w.wakeCalls).toEqual([])
  })

  test('settled either way, wake hears it: let go of on an undo, moved on a finish', async () => {
    const undone = world('claude', SID)
    await cutShort(undone, 'asleep')
    leave(undone)
    undone.io.busy.delete('w1:p1')
    expect((await look(undone)).settled).toBe(1)
    expect(undone.wakeCalls).toEqual([`release w1:p1 ${SID}`])

    const finished = world('claude', SID)
    await cutShort(finished, 'written')
    Object.assign(finished.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: AGY } })
    expect((await look(finished)).settled).toBe(1)
    expect(finished.wakeCalls).toEqual([`moved w1:p1 ${SID}`])
  })

  test('a move kept as it is is said once, not at every look; its record keeps why', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'starting', { typedAt: Date.now() - 600_000 })
    Object.assign(w.pane, { agent: 'claude', agent_status: 'idle', agent_session: { value: OTHER_SID } })
    const first = await look(w)
    const second = await look(w)
    const line = t('switch.recover.paneTaken', { name: NAME, target: 'agy', pane: 'w1:p1' })
    expect([first.lines, second.lines, first.settled, second.settled]).toEqual([[line], [line], 0, 0])
    expect(w.logs.filter(l => l === line)).toHaveLength(1)
    expect(readMoveRecord(SID)?.kept?.why).toBe('switch.recover.paneTaken')
    expect(w.wakeCalls).toEqual([])
  })

  test('a commit the card refuses for good: stuck, said with the way out, not tried again, given up by one command', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    const commit = w.ports.commit
    let commits = 0
    w.ports.commit = async m => {
      commits++
      // The new key took a card of its own meanwhile.
      writeCard(m.to, {
        name: 'own',
        chain: [
          { provider: 'claude', session: OTHER_SID },
          { provider: 'agy', session: m.to },
        ],
      })
      return commit(m)
    }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    const rec = readMoveRecord(SID) as MoveRecord
    expect(rec.kept?.why).toBe('switch.err.commitStuck')
    expect(rec.kept?.detail).toMatch(/holds something of its own already \(card\)$/)
    const params = { name: NAME, target: 'agy', pane: 'w1:p1', key: SID, why: rec.kept?.detail ?? '' }
    const stuck = t('switch.err.commitStuck', params)
    const wayOut = t('switch.giveUp.how', { how: `board switch ${SID} --give-up` })
    expect(out).toEqual({ ok: false, kept: true, error: `${stuck}. ${wayOut}` })
    expect(wayOut).toContain(`board switch ${SID} --give-up`)
    // The move ended it so, though its process (this one) still runs: no look takes it for one under way.
    expect(rec.ended).toBeDefined()
    const giveUp = () => giveUpMove({ ...w.ports, wake: w.wake }, SID)

    // Looked at again and again, the commit is not tried again behind the owner's back.
    expect((await look(w)).settled).toBe(0)
    expect((await look(w)).settled).toBe(0)
    expect(commits).toBe(1)
    // A new switch names why, and the way out.
    const card = { ...w.item(), key: SID, session: SID, agent: 'claude', sleeping: true }
    const again = await switchSession(w.ports, { item: card, to: { agent: 'agy' }, trust: false, caller: {} })
    expect(again).toEqual({
      ok: false,
      error: t('switch.err.kept', { why: stuck, how: `board switch ${SID} --give-up` }),
    })

    // A reminder set for the card meanwhile waits for it in the schedule.
    addEntry({ key: SID, name: NAME, text: 'check the CI run', next: Date.now() + 60_000 })
    // Given up: everything stays where it is, wake lets go of the pane, the pane gets its label back;
    // the line says where each side runs, how the source starts again and what waits for it.
    const wakeBefore = w.wakeCalls.length
    const source = `Claude Code (default) ${SID}`
    expect(await giveUp()).toEqual({
      ok: true,
      lines: [
        [
          t('switch.gaveUp', { ...params, source, log: `claude-${SID}` }),
          t('switch.gaveUp.sourceOff', { source, resume: `board resume ${SID} --profile default` }),
          t('switch.gaveUp.targetIn', { ...params, session: rec.target.session }),
          t('switch.gaveUp.waiting', { ...params, count: 1, minutes: 240 }),
          t('switch.gaveUp.wake', params),
        ].join('. '),
      ],
    })
    expect(listMoveRecords()).toEqual([])
    expect(readCard(SID)?.sessionLog).toBe(`claude-${SID}`)
    expect(readCard(rec.target.session)?.name).toBe('own')
    expect(readSessionHead(`claude-${SID}`)?.head).toEqual({ provider: 'claude', session: SID })
    expect(w.wakeCalls.slice(wakeBefore)).toEqual([`release w1:p1 ${SID}`])
    expect(w.pane.label).toBe(LABEL)
    expect(commits).toBe(1)
    // Nothing left to give up.
    expect(await giveUp()).toEqual({ ok: true, lines: [t('switch.giveUp.none', { key: SID })] })
  })

  test('given up by its record: the session ids, the pane or the name find it, whatever the board shows', async () => {
    for (const word of ['@', 'w1:p1', NAME.toUpperCase(), 'target']) {
      const w = world('claude', SID)
      const rec = await cutShort(w, 'starting', { kept: { why: 'switch.recover.targetUsed', at: Date.now() } })
      // The target runs in the pane; the card that moved is on no board.
      Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: rec.target.session } })
      const by = word === '@' ? SID : word === 'target' ? rec.target.session : word
      const out = await giveUpMove({ ...w.ports, wake: w.wake }, by)
      const said = t('switch.gaveUp', { name: NAME, source: `Claude Code (default) ${SID}`, log: rec.log })
      expect([by, out.ok, out.lines.at(-1)?.startsWith(said)]).toEqual([by, true, true])
      expect(listMoveRecords()).toEqual([])
    }
  })

  test('given up after the card went with the target already (its answer lost): finished, not given up', async () => {
    const w = world('claude', SID)
    const rec = await cutShort(w, 'committing', { kept: { why: 'switch.err.commit', at: Date.now(), detail: 'x' } })
    Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: rec.target.session } })
    writeCard(SID, { name: NAME })
    expect(commitRecorded({}, SID, rec.target.session, Date.now())).toEqual({ ok: true })
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    expect(out).toEqual({
      ok: true,
      lines: [t('switch.recover.committed', { name: NAME, target: 'agy', pane: 'w1:p1' })],
    })
    expect(readCard(rec.target.session)?.name).toBe(NAME)
    expect(readSessionHead(rec.log)?.head).toEqual({ provider: 'agy', session: rec.target.session })
    expect(w.wakeCalls).toEqual([`moved w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('given up while a look can still settle it: the look settles it, nothing is given up', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'written')
    Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: AGY } })
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    expect(out).toEqual({
      ok: true,
      lines: [t('switch.recover.committed', { name: NAME, target: 'agy', pane: 'w1:p1' })],
    })
    expect(readCard(AGY)?.sessionLog).toBe(`claude-${SID}`)
  })

  test('the target runs in the pane though the record says written: finished forward', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'written')
    Object.assign(w.pane, { agent: 'agy', agent_status: 'idle', agent_session: { value: AGY } })
    const out = await recover(w)
    expect(out.lines).toEqual([t('switch.recover.committed', { name: NAME, target: 'agy', pane: 'w1:p1' })])
    expect(readCard(SID)).toBeNull()
    expect(readCard(AGY)?.sessionLog).toBe(`claude-${SID}`)
    expect(listMoveRecords()).toEqual([])
  })

  test('a shell in the pane after the source left: the files go, the source is started again', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'asleep')
    Object.assign(w.pane, { agent: null, agent_session: null })
    w.io.busy.delete('w1:p1')
    const out = await recover(w)
    expect(out.lines[0]).toStartWith(t('switch.recover.rolledBack', { name: NAME, woken: '' }))
    expect(runs(w)).toEqual([`board resume ${SID} --profile default`])
    expect(existsSync(join(w.agyRoot, 'conversations', `${AGY}.db`))).toBe(false)
    expect(readCard(SID)?.name).toBe(NAME)
    expect(listMoveRecords()).toEqual([])
  })

  test('the owner resumed the source in another pane meanwhile: the files go, it is not started a second time', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'asleep')
    Object.assign(w.pane, { agent: null, agent_session: null })
    w.io.busy.delete('w1:p1')
    w.io.panes.push({ pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', agent_session: { value: SID } })
    const out = await recover(w)
    expect(out.lines).toEqual([
      `${t('switch.recover.rolledBack', { name: NAME, woken: '' })}. ${t('switch.undone', { list: `${NAME} was not started again: it runs in pane w1:p2 already` })}`,
    ])
    expect(runs(w)).toEqual([])
    expect(existsSync(join(w.agyRoot, 'conversations', `${AGY}.db`))).toBe(false)
    expect(listMoveRecords()).toEqual([])
  })

  test('its line typed long ago and something still runs in front of the shell: nothing removed until a shell shows', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'starting', { typedAt: Date.now() - 600_000 })
    leave(w)
    const out = await recover(w)
    expect(out.lines).toEqual([t('switch.recover.slow', { name: NAME, target: 'agy', pane: 'w1:p1' })])
    expect(existsSync(join(w.agyRoot, 'conversations', `${AGY}.db`))).toBe(true)
    expect(readMoveRecord(SID)?.phase).toBe('starting')
    expect(runs(w)).toEqual([])
    // At the shell's prompt: undone.
    w.io.busy.delete('w1:p1')
    const later = await recover(w)
    expect(later.lines[0]).toStartWith(t('switch.recover.rolledBack', { name: NAME, woken: '' }))
    expect(existsSync(join(w.agyRoot, 'conversations', `${AGY}.db`))).toBe(false)
    expect(listMoveRecords()).toEqual([])
  })

  test('a target still starting: not yet, looked at again; a move whose process runs: left alone', async () => {
    const w = world('claude', SID)
    await cutShort(w, 'starting', { typedAt: Date.now() })
    Object.assign(w.pane, { agent: null, agent_session: null })
    w.io.busy.delete('w1:p1')
    const out = await recover(w)
    expect(out.lines).toEqual([t('switch.recover.notYet', { name: NAME, target: 'agy', pane: 'w1:p1' })])
    expect(out.again).toBeGreaterThan(0)
    expect(readMoveRecord(SID)?.phase).toBe('starting')
    expect(runs(w)).toEqual([])

    // A process that runs and started when the record says: under way (the look above stamped it
    // ended, which a move under way never is).
    const { ended: _ended, ...looked } = readMoveRecord(SID) as MoveRecord
    const own = await processStamp(process.pid)
    const alive = { ...looked, pid: process.pid, ...(own && { started: own }) }
    const { dropMoveRecord } = await import('../../src/adapters/switch-records.ts')
    dropMoveRecord(SID)
    createMoveRecord(alive)
    expect(await recover(w)).toEqual({ lines: [], again: null, settled: 0 })
  })
})

describe('a pid or a pane id given out again (herdr and the system reuse them)', () => {
  const look = (w: World) => recoverSwitches({ ...w.ports, wake: w.wake, agyOps: w.ports.agyOps })
  const params = { name: NAME, target: 'agy', pane: 'w1:p1' }
  function cutShort(w: World, phase: MoveRecord['phase'], more: Partial<MoveRecord> = {}): MoveRecord {
    const r = stale(w, phase, more)
    const ids = r.target.ids as NonNullable<MoveRecord['target']['ids']>
    const rendered = renderAgy(agyEvents(SID), { ...ids, blob: () => undefined })
    const full = {
      ...r,
      written: { agy: writeAgyConversation(w.agyRoot, ids, rendered, { cwd: PROJECT }), upTo: rendered.upTo },
    }
    createMoveRecord(full)
    return full
  }

  test('a record whose pid another process took since: looked at and given up, never taken for a move under way again', async () => {
    const w = world('claude', SID)
    // This process runs under the record's pid, but the system's stamp of it is another than the
    // move's (the system's answer is the test's own here: the tests on Windows have no PowerShell).
    const stampOf = async (pid: number) => (pid === process.pid ? 'a later start' : null)
    cutShort(w, 'asleep', { pid: process.pid, started: "the move's start", terminal: 'term-1' })
    Object.assign(w.pane, { terminal_id: 'term-1', agent_session: { value: OTHER_SID } })
    const out = await recoverSwitches({ ...w.ports, wake: w.wake, agyOps: w.ports.agyOps, stampOf })
    expect(out.lines).toEqual([t('switch.recover.paneTaken', params)])
    const rec = readMoveRecord(SID) as MoveRecord
    expect(rec.ended).toBeDefined()
    // A look found it without its process: even a stamp that matches does not make it one under way.
    saveMoveRecord({ ...rec, started: 'a later start' })
    const gave = await giveUpMove({ ...w.ports, wake: w.wake, stampOf }, SID)
    expect(gave.ok).toBe(true)
    expect(listMoveRecords()).toEqual([])
  })

  test('the move stamps its own process as the system says it: a look whose answer comes after a stall still finds it running', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    let mid: MoveRecord | null = null
    w.io.on(
      a => a[0] === 'agent' && a[1] === 'prompt' && a[3] === '/exit',
      () => {
        mid = readMoveRecord(SID)
      },
    )
    const moved = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!moved.ok) throw new Error(moved.error)
    const rec = mid as MoveRecord | null
    if (!rec) throw new Error('no record while the source left')
    expect(rec.pid).toBe(process.pid)
    expect(rec.started).toBe((await processStamp(process.pid)) ?? undefined)
    // The event loop stalls while the system answers: no clock is read, so the answer holds.
    const look = moveRuns(rec)
    const until = Date.now() + 3_500
    while (Date.now() < until) {}
    expect(await look).toBe(true)
  })

  test('a move where the system does not say when its process started: its record holds no stamp', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    let mid: MoveRecord | null = null
    w.io.on(
      a => a[0] === 'agent' && a[1] === 'prompt' && a[3] === '/exit',
      () => {
        mid = readMoveRecord(SID)
      },
    )
    const moved = await switchSession(
      { ...w.ports, stampOf: async () => null },
      { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} },
    )
    if (!moved.ok) throw new Error(moved.error)
    const rec = mid as MoveRecord | null
    expect(rec?.pid).toBe(process.pid)
    expect(rec && 'started' in rec).toBe(false)
  })

  // Windows: the tests point PowerShell at a missing program (test/support/env.ts), so the system
  // says nothing of a process there; test/adapters/port-owner.test.ts asks the real one.
  test.skipIf(process.platform === 'win32')(
    "another process under the record's pid: the system's stamp of it is not the record's, so it is not the move",
    async () => {
      const w = world('claude', SID)
      const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)'])
      try {
        const its = await processStamp(child.pid)
        if (its === null) throw new Error('the system says nothing of the child')
        const rec = stale(w, 'asleep', { pid: child.pid, started: its })
        expect(await moveRuns(rec)).toBe(true)
        expect(await moveRuns({ ...rec, started: 'another start' })).toBe(false)
      } finally {
        child.kill()
        await child.exited
      }
    },
  )

  test('a record with no stamp, an old numeric one, or a pid the system says nothing of now: the pid alone', async () => {
    const w = world('claude', SID)
    const child = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(60_000)'])
    const rec = stale(w, 'asleep', { pid: child.pid })
    try {
      expect(await moveRuns(rec)).toBe(true)
      // A record of the round before held when its process started in ms.
      expect(await moveRuns({ ...rec, started: 1_700_000_000_000 as unknown as string })).toBe(true)
      expect(await moveRuns({ ...rec, started: 'another start' }, async () => null)).toBe(true)
      const fails = async (): Promise<string | null> => {
        throw new Error('no ps')
      }
      expect(await moveRuns({ ...rec, started: 'another start' }, fails)).toBe(true)
    } finally {
      child.kill()
      await child.exited
    }
    expect(await moveRuns(rec)).toBe(false)
  })

  test('kept with its pane taken, then the pane id holds a new terminal at a shell: nothing typed there, undone, the way back said', async () => {
    const w = world('claude', SID)
    const rec = cutShort(w, 'asleep', { terminal: 'term-A' })
    Object.assign(w.pane, { terminal_id: 'term-A', agent_session: { value: OTHER_SID } })
    expect((await look(w)).lines).toEqual([t('switch.recover.paneTaken', params)])
    // The owner closes that pane; herdr gives its id to a new pane in another folder, at a shell.
    Object.assign(w.pane, {
      terminal_id: 'term-B',
      cwd: '/elsewhere',
      label: 'other',
      agent: null,
      agent_session: null,
    })
    delete w.pane.agent_status
    w.io.busy.delete('w1:p1')
    const out = await look(w)
    expect(runs(w)).toEqual([])
    expect(out.lines).toEqual([
      `${t('switch.recover.rolledBack', { ...params, woken: '' })}. ${t('switch.recover.resume', { name: NAME, resume: `board resume ${SID} --profile default` })}`,
    ])
    expect(w.pane.label).toBe('other')
    expect(existsSync(join(w.agyRoot, 'conversations', `${rec.target.session}.db`))).toBe(false)
    expect(listMoveRecords()).toEqual([])
  })

  test("give-up never picks one of several: a word for more than one move is refused with each one's command; a pane counts while it shows the move's terminal", async () => {
    const w = world('claude', SID)
    const A = '11111111-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const B = '22222222-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
    const one = (key: string, name: string, more: Partial<MoveRecord> = {}): MoveRecord => ({
      ...stale(w, 'asleep', {
        key,
        name,
        ended: Date.now(),
        kept: { why: 'switch.recover.paneTaken', at: Date.now() },
        ...more,
      }),
      source: { agent: 'claude', session: key, profile: 'default' },
      target: { agent: 'agy', session: newAgyIds().cascade },
    })
    const c = { ...w.ports, wake: w.wake }
    // Two kept moves whose names differ in case only, on one pane: herdr shows the newer one's terminal.
    createMoveRecord(one(A, 'worker', { terminal: 'term-old' }))
    createMoveRecord(one(B, 'Worker', { terminal: 'term-new' }))
    Object.assign(w.pane, { terminal_id: 'term-new', agent_session: { value: OTHER_SID } })
    const which = await giveUpMove(c, 'worker')
    expect(which).toEqual({ ok: false, lines: [whichMove('worker', listMoveRecords())] })
    expect(which.lines[0]).toContain(`worker: board switch ${A} --give-up`)
    expect(which.lines[0]).toContain(`Worker: board switch ${B} --give-up`)
    expect(listMoveRecords()).toHaveLength(2)
    // By the pane: only the move whose terminal it shows.
    expect((await giveUpMove(c, 'w1:p1')).ok).toBe(true)
    expect(readMoveRecord(B)).toBeNull()
    expect(await giveUpMove(c, 'w1:p1')).toEqual({ ok: true, lines: [t('switch.giveUp.none', { key: 'w1:p1' })] })
    expect(readMoveRecord(A)).not.toBeNull()
    // The name names one move now.
    expect((await giveUpMove(c, 'WORKER')).ok).toBe(true)
    expect(listMoveRecords()).toEqual([])

    // Two moves on one pane that hold no terminal: both count, so neither is taken; the key takes one.
    // One of them on a node a master claimed: its command is the master's.
    createMoveRecord(one(A, 'first'))
    createMoveRecord(one(B, 'second', { giveUpAt: { key: `@server-1:${B}`, master: 'Office' } }))
    const both = await giveUpMove(c, 'w1:p1')
    expect(both).toEqual({ ok: false, lines: [whichMove('w1:p1', listMoveRecords())] })
    expect(both.lines[0]).toContain(`first: board switch ${A} --give-up`)
    expect(both.lines[0]).toContain(
      `second: ${t('switch.giveUp.onMaster', { cmd: `board switch @server-1:${B} --give-up`, master: 'Office' })}`,
    )
    expect((await giveUpMove(c, A)).ok).toBe(true)
    expect(listMoveRecords().map(r => r.key)).toEqual([B])
  })

  test('give-up by pane while herdr does not answer: the move is found, as the pane guard holds the pane; another terminal there is not it', async () => {
    const w = world('claude', SID)
    createMoveRecord(
      stale(w, 'asleep', {
        terminal: 'term-1',
        ended: Date.now(),
        kept: { why: 'switch.recover.paneTaken', at: Date.now() },
      }),
    )
    const c = { ...w.ports, wake: w.wake }
    // herdr names another terminal in the pane: not this move.
    w.pane.terminal_id = 'term-2'
    expect(await giveUpMove(c, 'w1:p1')).toEqual({ ok: true, lines: [t('switch.giveUp.none', { key: 'w1:p1' })] })
    expect(readMoveRecord(SID)).not.toBeNull()
    // herdr does not answer: the pane still names the move.
    const silent = {
      ...w.io,
      pane: async (): Promise<never> => {
        throw new Error('herdr is starting')
      },
    }
    expect((await giveUpMove({ ...c, io: silent }, 'w1:p1')).ok).toBe(true)
    expect(readMoveRecord(SID)).toBeNull()
  })

  test("a move whose pane another card's move holds: refused with that move's reason and way out", async () => {
    const w = world('claude', SID)
    claudeSource(w)
    w.pane.terminal_id = 'term-1'
    // The running target of a move kept as it is: the card that moved stays with its source.
    const kept = {
      ...stale(w, 'committing', { key: OTHER_SID, name: 'Other', terminal: 'term-1', ended: Date.now() }),
      source: { agent: 'claude' as const, session: OTHER_SID, profile: 'default' },
      kept: { why: 'switch.err.commitStuck', at: Date.now(), detail: 'x' },
    }
    createMoveRecord(kept)
    const ask = () => switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    const why = t('switch.err.commitStuck', { name: 'Other', target: 'agy', pane: 'w1:p1', key: OTHER_SID, why: 'x' })
    expect(await ask()).toEqual({
      ok: false,
      error: t('switch.err.kept', { why, how: `board switch ${OTHER_SID} --give-up` }),
    })
    // Under way, its process running: refused as moving.
    const { dropMoveRecord } = await import('../../src/adapters/switch-records.ts')
    dropMoveRecord(OTHER_SID)
    const { kept: _k, ended: _e, ...going } = kept
    const own = await processStamp(process.pid)
    createMoveRecord({ ...going, pid: process.pid, ...(own && { started: own }) })
    expect(await ask()).toEqual({ ok: false, error: t('switch.err.moving', { name: 'Other', agent: 'claude' }) })
    // herdr gave the pane's id to another terminal: that move no longer holds it.
    dropMoveRecord(OTHER_SID)
    createMoveRecord({ ...kept, terminal: 'term-0' })
    const moved = await ask()
    if (!moved.ok) throw new Error(moved.error)
    expect(runs(w)).toEqual([`board resume --agy ${moved.session}`])
    expect(readMoveRecord(SID)).toBeNull()
  })
})

describe('the web board takes the card along (POST /api/switch/commit)', () => {
  test('only for the move a record names, once its target runs; from the record, never from the asker', async () => {
    const w = world('claude', SID)
    writeCard(SID, { name: NAME, note: 'kept' })
    expect(commitRecorded({}, SID, AGY, Date.now())).toMatchObject({ ok: false })
    createMoveRecord(stale(w, 'starting'))
    // Its target has not been seen running yet.
    expect(commitRecorded({}, SID, AGY, Date.now())).toMatchObject({ ok: false })
    expect(readCard(SID)?.name).toBe(NAME)
    const { saveMoveRecord } = await import('../../src/adapters/switch-records.ts')
    saveMoveRecord({ ...(readMoveRecord(SID) as MoveRecord), phase: 'committing' })
    // Another target than the record's.
    expect(commitRecorded({}, SID, '11111111-2222-4333-8444-555555555555', Date.now())).toMatchObject({ ok: false })
    expect(commitRecorded({}, SID, AGY, Date.now())).toEqual({ ok: true })
    expect(readCard(SID)).toBeNull()
    const card = readCard(AGY)
    expect([card?.name, card?.note, card?.sessionLog]).toEqual([NAME, 'kept', `claude-${SID}`])
    expect(chainOf(card)?.map(l => `${l.provider} ${l.session}`)).toEqual([`claude ${SID}`, `agy ${AGY}`])
    // Asked again (the command stopped after the board answered): ok, nothing changes.
    expect(commitRecorded({}, SID, AGY, Date.now())).toEqual({ ok: true })
    expect(readCard(AGY)).toEqual(card)
  })
})

test('a move begun before an update, its record without what was asked for (#1178): a full Claude name its line had is what the card keeps', async () => {
  const to = '22222222-2222-4333-8444-555555555555'
  const kept = async (target: Partial<MoveRecord['target']>) => {
    const w = world('agy', AGY)
    writeCard(AGY, { name: NAME })
    const source = { agent: 'agy', session: AGY } as const
    createMoveRecord(
      stale(w, 'committing', {
        key: AGY,
        source,
        target: { agent: 'claude', session: to, profile: 'default', dir: w.claudeDir, ...target },
      }),
    )
    expect(commitRecorded({}, AGY, to, Date.now())).toEqual({ ok: true })
    return readCard(to)?.modelWant
  }
  expect(await kept({ model: 'claude-opus-5-5' })).toBe('claude-opus-5-5')
  expect(await kept({ model: 'haiku' })).toBeUndefined()
  expect(await kept({})).toBeUndefined()
  expect(await kept({ model: 'haiku', want: 'claude-haiku-4-5' })).toBe('claude-haiku-4-5')
})

describe("a node's session moved: the master's schedule follows it", () => {
  test('entries and watches of the old key go to the new one; others stay', async () => {
    isolatedHome()
    const from = `@server-1:${SID}`
    const to = `@server-1:${AGY}`
    const mine = addEntry({ key: from, text: 'check the CI run', next: Date.now() + 60_000 })
    const other = addEntry({ key: '@server-1:other', text: 'not this one', next: Date.now() + 60_000 })
    expect(scheduleFollows(from, to)).toBe(1)
    const byId = new Map(listEntries().map(e => [e.id, e.key]))
    expect([byId.get(mine.id), byId.get(other.id)]).toEqual([to, '@server-1:other'])
    expect(scheduleFollows(from, to)).toBe(0)
  })
})

describe('a record that does not read (#1162)', () => {
  /** The record of SID's move, cut short mid-write as a write in place would leave it. */
  const broken = (w: World): void => {
    expect(createMoveRecord(stale(w, 'checked'))).toBe(true)
    const dir = switchesDir()
    writeFileSync(join(dir, readdirSync(dir)[0] as string), '{"v":1,"pid":0,"key":"0f3c')
  }

  test("give-up by the card's key removes it and says that nothing else was touched", async () => {
    const w = world('claude', SID)
    broken(w)
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    expect(out).toEqual({ ok: true, lines: [t('switch.gaveUp.unreadable', { key: SID })] })
    expect(out.lines[0]).toContain(SID)
    expect(existsSync(switchesDir())).toBe(false)
    expect(w.io.calls.filter(c => c[1] === 'prompt' || c[1] === 'run' || c[1] === 'rename')).toEqual([])
    expect(w.wakeCalls).toEqual([])
    // Gone: nothing to give up any more.
    expect(await giveUpMove({ ...w.ports, wake: w.wake }, SID)).toEqual({
      ok: true,
      lines: [t('switch.giveUp.none', { key: SID })],
    })
  })

  test('a new move of the card is refused with the way out, and nothing is touched', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    broken(w)
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.unreadable', { name: NAME, how: `board switch ${SID} --give-up` }),
    })
    expect(w.io.calls.filter(c => c[1] === 'prompt' || c[1] === 'run')).toEqual([])
    expect(w.wakeCalls.filter(c => c.startsWith('hold'))).toEqual([])
    // Given up, the card moves.
    expect((await giveUpMove({ ...w.ports, wake: w.wake }, SID)).ok).toBe(true)
    expect(readMoveRecord(SID)).toBeNull()
  })

  test("the web board's look removes a temporary file a crash left, and the folder with it", async () => {
    const w = world('claude', SID)
    const dir = switchesDir()
    mkdirSync(dir, { recursive: true })
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    writeFileSync(join(dir, `${'a'.repeat(32)}.json.${gone}.tmp`), '{"v":1')
    expect(await recoverSwitches({ ...w.ports, wake: null })).toEqual({ lines: [], again: null, settled: 0 })
    expect(existsSync(dir)).toBe(false)
  })
})

describe('a sleeper moved without waking it (#1129)', () => {
  const SLEPT = Date.now() - 3_600_000
  const DOZE = `💤 ${NAME}`
  const TAB = 'Счёт 50% · tab'

  /** The session in the pane asleep there, as wake leaves one: a shell labelled 💤, wake's record of it. */
  function sleepsIn(w: World, from: 'claude' | 'agy', session: string): void {
    leave(w)
    w.io.busy.delete('w1:p1')
    w.live.delete(session)
    w.pane.label = DOZE
    w.pane.terminal_id = 'term-1'
    if (from === 'claude')
      saveWakeSessions({
        'w1:p1': { session, name: NAME, cwd: PROJECT, seen_at: SLEPT, slept_at: SLEPT, profileDir: w.claudeDir },
      })
    else
      saveAgySleepers({
        [session]: { session, name: NAME, pane: 'w1:p1', workspace: 'w1', cwd: PROJECT, argv: [], slept_at: SLEPT },
      })
  }

  /** The session asleep with its pane closed by wake (#204): wake keeps it by its session id. */
  function sleepsFreed(w: World, from: 'claude' | 'agy', session: string): void {
    w.io.panes.splice(0)
    w.live.delete(session)
    const freed = { pane: 'w1:p1', workspace: 'w1', workspaceLabel: 'Main', tabLabel: TAB, topic: '', at: SLEPT }
    if (from === 'claude')
      saveWakeSessions({
        [session]: {
          session,
          name: NAME,
          cwd: PROJECT,
          seen_at: SLEPT,
          slept_at: SLEPT,
          profileDir: w.claudeDir,
          freed,
        },
      })
    else
      saveAgySleepers({
        [session]: {
          session,
          name: NAME,
          pane: 'w1:p1',
          workspace: 'w1',
          cwd: PROJECT,
          argv: [],
          slept_at: SLEPT,
          freed,
        },
      })
  }

  /** The card of a sleeper as the board shows it: asleep, in its pane or in none. */
  const sleeper = (from: 'claude' | 'agy', session: string, pane: string | null): SwitchItem => ({
    key: session,
    agent: from,
    status: 'sleeping',
    sleeping: true,
    pane,
    session,
    cwd: PROJECT,
    name: NAME,
    ...(from === 'claude' && { profile: 'default' }),
  })

  /** A line typed into the pane starts the session it names, as in the world's own pane. */
  const startsIn = (w: World, pane: FakePane, line: string | undefined): void => {
    const m = /^board resume (--agy )?(\S+)/.exec(line ?? '')
    if (!m || !w.starts) return
    const agent = m[1] ? 'agy' : 'claude'
    Object.assign(pane, { agent, agent_status: 'idle', agent_session: { value: m[2] } })
    w.io.inputBoxes[pane.pane_id] = agent === 'agy' ? AGY_BOX : CLAUDE_BOX
    w.io.busy.add(pane.pane_id)
    if (agent === 'claude') w.live.add(m[2] as string)
  }

  /** herdr's new tabs, as wake opens them: a shell in the workspace, its folder there. What was opened. */
  function opensTabs(w: World): string[] {
    const opened: string[] = []
    const open = (workspace: string, label: string): string => {
      const n = opened.length + 7
      const pane: FakePane = {
        pane_id: `${workspace}:p${n}`,
        tab_id: `t${n}`,
        workspace_id: workspace,
        cwd: PROJECT,
        terminal_id: `term-${n}`,
      }
      w.io.panes.push(pane)
      w.io.tabs.push({ tab_id: `t${n}`, workspace_id: workspace, label })
      w.io.on(
        a => a[0] === 'pane' && a[1] === 'run' && a[2] === pane.pane_id,
        a => startsIn(w, pane, a[3]),
      )
      opened.push(`${pane.pane_id} ${label}`)
      return pane.pane_id
    }
    Object.assign(w.ports.agyOps, {
      newTab: async (workspace: string, _cwd: string, label: string) => open(workspace, label),
      agyProcess: async (id: string) =>
        w.io.panes.find(p => p.pane_id === id)?.agent === 'agy' ? { pid: 4001, argv: ['agy'] } : null,
      exists: () => true,
      home: w.dir,
    })
    return opened
  }

  /**
   * A Claude sleeper in its own pane moved to agy, done but for wake, which keeps refusing to forget
   * the old session (`refuse` off: it forgets; `why`: what it answers). The calls to wake the move
   * made, then none.
   */
  async function doneButWake(w: World) {
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    const wake = { refuse: true, why: 'wake is busy', calls: [] as string[] }
    const moved = w.wake.moved
    w.wake.moved = async (pane, from) => {
      if (!wake.refuse) return moved(pane, from)
      w.wakeCalls.push(`moved ${pane} ${from}`)
      return { ok: false, error: wake.why }
    }
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, 'w1:p1'),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    wake.calls = [...w.wakeCalls]
    w.wakeCalls.length = 0
    return { session: out.session, text: out.text, wake }
  }

  /** What was typed into a pane, or pressed there. */
  const typedIn = (w: World, pane: string): string[][] =>
    w.io.calls.filter(
      c => c[2] === pane && (c[1] === 'run' || c[1] === 'send-text' || c[1] === 'send-keys' || c[1] === 'prompt'),
    )

  test('Claude asleep in its own pane, to agy: nothing asked to leave, the target typed there, wake forgets it, its 💤 label goes', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, 'w1:p1'),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(w.io.calls.filter(c => c[1] === 'prompt')).toEqual([])
    expect(runs(w)).toEqual([`board resume --agy ${out.session}`])
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `moved w1:p1 ${SID}`])
    expect(w.pane.label).toBeUndefined()
    expect(w.pane.agent_session?.value).toBe(out.session)
    expect(readCard(SID)).toBeNull()
    expect(chainOf(readCard(out.session))?.map(l => `${l.provider} ${l.session}`)).toEqual([
      `claude ${SID}`,
      `agy ${out.session}`,
    ])
    expect(readSessionHead(`claude-${SID}`)?.head).toEqual({ provider: 'agy', session: out.session })
    expect(listMoveRecords()).toEqual([])
  })

  test("a session named by its tab, moved to agy, put to sleep there by wake and moved back to Claude Code: Claude Code gets that name, not the shell's title (#1180)", async () => {
    // A Claude Code session named as spawn-agent --name names one: its tab's label, no name on its card.
    const w = world('claude', SID)
    claudeSource(w)
    writeCard(SID, { name: '' })
    w.io.tabs.push({ tab_id: 't1', workspace_id: 'w1', label: NAME })
    w.pane.terminal_title_stripped = SHELL_TITLE
    const there = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!there.ok) throw new Error(there.error)
    expect(readCard(there.session)?.name).toBeUndefined()

    // Idle in agy, put to sleep by wake: the engine itself, over the same herdr and agy, its files
    // where the move reads them.
    const clock = { at: Date.now() }
    const engine = createWakeEngine({
      herdr: w.io,
      homes: createProfileHomes(),
      profiles: () => profileSet([], w.claudeDir),
      settings: () => wakeConfig({ enabled: true, closePanes: false }),
      sessionsFile: wakeSessionsFile(),
      agy: w.ports.agyOps,
      boardOnPath: () => true,
      scheduled: async () => false,
      log: () => {},
      now: () => clock.at,
      sleep: async ms => {
        clock.at += ms
      },
    })
    expect(await engine.sleep(there.session)).toEqual({ ok: true, pane: 'w1:p1', name: NAME })
    expect(w.pane.label).toBe(DOZE)
    const asleep = (await engine.sleepingAll()).find(s => s.session === there.session)
    expect(asleep).toMatchObject({ agent: 'agy', pane: 'w1:p1', name: NAME })

    // Its card asleep has no name of its own, so the board shows it by wake's (services/board.ts).
    const back = await switchSession(w.ports, {
      item: { ...sleeper('agy', there.session, asleep?.pane || null), name: asleep?.name ?? '' },
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!back.ok) throw new Error(back.error)
    const written = [...linesOf(claudeSessionFile(w.claudeDir, PROJECT, back.session))].map(l => JSON.parse(l))
    expect(written.slice(-2)).toEqual([
      { type: 'custom-title', customTitle: NAME, sessionId: back.session },
      { type: 'agent-name', agentName: NAME, sessionId: back.session },
    ])
  })

  test('agy asleep in its own pane, to Claude: the same', async () => {
    const w = world('agy', AGY)
    agySource(w)
    sleepsIn(w, 'agy', AGY)
    const out = await switchSession(w.ports, {
      item: sleeper('agy', AGY, 'w1:p1'),
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(w.io.calls.filter(c => c[1] === 'prompt')).toEqual([])
    expect(runs(w)).toEqual([`board resume ${out.session} --profile default`])
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${AGY}`, `moved w1:p1 ${AGY}`])
    expect(w.pane.label).toBeUndefined()
    expect(chainOf(readCard(out.session))?.map(l => l.provider)).toEqual(['agy', 'claude'])
  })

  test('Claude whose pane wake closed, to agy: a new tab where it was, as wake opens one; held and forgotten by its session id', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsFreed(w, 'claude', SID)
    const opened = opensTabs(w)
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, null),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(opened).toEqual([`w1:p7 ${TAB}`])
    // The line as it is in a tab just opened, its shell maybe still starting: nothing pressed first.
    expect(typedIn(w, 'w1:p7')).toEqual([['pane', 'run', 'w1:p7', `board resume --agy ${out.session}`]])
    expect(w.wakeCalls).toEqual([`hold ${SID} ${SID}`, `moved ${SID} ${SID}`])
    expect(out.text).toBe(
      `${t('switch.ok', { name: NAME, target: 'agy', pane: 'w1:p7', session: out.session })}\n${startsOn('agy')}`,
    )
    expect(readCard(SID)).toBeNull()
    expect(readCard(out.session)?.sessionLog).toBe(`claude-${SID}`)
    expect(listMoveRecords()).toEqual([])
  })

  test('agy whose pane wake closed, to Claude: the same, in its workspace', async () => {
    const w = world('agy', AGY)
    agySource(w)
    sleepsFreed(w, 'agy', AGY)
    const opened = opensTabs(w)
    const out = await switchSession(w.ports, {
      item: sleeper('agy', AGY, null),
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(opened).toEqual([`w1:p7 ${TAB}`])
    expect(runs(w)).toEqual([`board resume ${out.session} --profile default`])
    expect(w.wakeCalls).toEqual([`hold ${AGY} ${AGY}`, `moved ${AGY} ${AGY}`])
  })

  test('the target does not come up in its own pane: its files go, the wake line is typed back and not run, the 💤 label stays', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      sleepsIn(w, 'claude', SID)
      w.starts = false
      const out = await switchSession(w.ports, {
        item: sleeper('claude', SID, 'w1:p1'),
        to: { agent: 'agy' },
        trust: false,
        caller: {},
      })
      // Begun (#1119): it typed the target's start and wrote its files, undone since.
      expect(out).toEqual({
        ok: false,
        begun: true,
        error: t('switch.err.notReadyAsleep', { name: NAME, target: 'agy', pane: 'w1:p1' }),
      })
      const agyId = /--agy (\S+)/.exec(runs(w)[0] ?? '')?.[1] ?? ''
      expect(runs(w)).toEqual([`board resume --agy ${agyId}`])
      expect(w.io.calls.filter(c => c[1] === 'send-text')).toEqual([
        ['pane', 'send-text', 'w1:p1', `board resume ${SID} --profile default`],
      ])
      expect(existsSync(join(w.agyRoot, 'conversations', `${agyId}.db`))).toBe(false)
      expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `release w1:p1 ${SID}`])
      expect(w.pane.label).toBe(DOZE)
      expect(readCard(SID)?.name).toBe(NAME)
      expect(listMoveRecords()).toEqual([])
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('the target does not come up in the tab opened for it: its files go, the tab is closed, nothing else typed', async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      sleepsFreed(w, 'claude', SID)
      opensTabs(w)
      w.starts = false
      const out = await switchSession(w.ports, {
        item: sleeper('claude', SID, null),
        to: { agent: 'agy' },
        trust: false,
        caller: {},
      })
      // Begun (#1119): it opened a tab and wrote the target's files, undone since.
      expect(out).toEqual({
        ok: false,
        begun: true,
        error: t('switch.err.notReadyAsleep', { name: NAME, target: 'agy', pane: 'w1:p7' }),
      })
      expect(w.io.calls.filter(c => c[0] === 'tab' && c[1] === 'close')).toEqual([['tab', 'close', 't7']])
      expect(w.io.panes).toEqual([])
      expect(w.io.calls.filter(c => c[1] === 'send-text')).toEqual([])
      expect(w.wakeCalls).toEqual([`hold ${SID} ${SID}`, `release ${SID} ${SID}`])
      expect(listMoveRecords()).toEqual([])
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test('refused with nothing changed: wake off, no record of it in wake, its folder gone, woken as the move began', async () => {
    const nothing = (w: World): void => {
      expect(w.io.calls.filter(c => ['run', 'send-text', 'send-keys', 'prompt'].includes(c[1] ?? ''))).toEqual([])
      expect(readCard(SID)?.name).toBe(NAME)
      expect(listMoveRecords()).toEqual([])
    }
    const off = world('claude', SID)
    claudeSource(off)
    sleepsIn(off, 'claude', SID)
    off.ports.wakeFor = async () => ({ wake: null })
    const item = sleeper('claude', SID, 'w1:p1')
    expect(await switchSession(off.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })).toEqual({
      ok: false,
      error: t('switch.err.asleep', { name: NAME }),
    })
    nothing(off)

    const forgotten = world('claude', SID)
    claudeSource(forgotten)
    sleepsIn(forgotten, 'claude', SID)
    saveWakeSessions({})
    expect(await switchSession(forgotten.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })).toEqual({
      ok: false,
      error: t('switch.err.woke', { name: NAME }),
    })
    expect(forgotten.wakeCalls).toEqual([])
    nothing(forgotten)

    const gone = world('claude', SID)
    claudeSource(gone)
    sleepsFreed(gone, 'claude', SID)
    opensTabs(gone)
    Object.assign(gone.ports.agyOps, { exists: () => false })
    const freed = sleeper('claude', SID, null)
    expect(await switchSession(gone.ports, { item: freed, to: { agent: 'agy' }, trust: false, caller: {} })).toEqual({
      ok: false,
      error: t('switch.err.folderGone', { name: NAME, cwd: PROJECT }),
    })
    expect(gone.io.tabs).toEqual([])
    nothing(gone)

    // Woken in another pane while the move began: wake's hold taken, then let go of.
    const woke = world('claude', SID)
    claudeSource(woke)
    sleepsIn(woke, 'claude', SID)
    const hold = woke.wake.hold
    woke.wake.hold = async (pane, session, release) => {
      if (!release)
        woke.io.panes.push({ pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', agent_session: { value: SID } })
      return hold(pane, session, release)
    }
    expect(await switchSession(woke.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })).toEqual({
      ok: false,
      error: t('switch.err.woke', { name: NAME }),
    })
    expect(woke.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `release w1:p1 ${SID}`])
    nothing(woke)
  })

  test('on its way to another device (#1169): asked once the record is there, refused with nothing changed; gone there since the board was read, and a web board that does not answer, too', async () => {
    const item = sleeper('claude', SID, 'w1:p1')
    const ways: [string, string, (w: World) => boolean | null][] = [
      ['on its way', 'switch.err.leaving', () => true],
      ['no answer', 'switch.err.webDown', () => null],
      [
        'just finished',
        'switch.err.leaving',
        () => {
          writeCard(SID, { moved: { to: 'server-1', cwd: PROJECT, at: Date.now() } })
          return false
        },
      ],
    ]
    for (const [what, error, answer] of ways) {
      const w = world('claude', SID)
      claudeSource(w)
      sleepsIn(w, 'claude', SID)
      const recorded: (string | undefined)[] = []
      w.ports.leaving = async key => {
        recorded.push(readMoveRecord(key)?.phase)
        return answer(w)
      }
      const out = await switchSession(w.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })
      expect([what, out]).toEqual([what, { ok: false, error: t(error, { name: NAME }) }])
      expect(recorded).toEqual(['checked'])
      expect([w.wakeCalls, typedIn(w, 'w1:p1'), listMoveRecords(), w.pane.label]).toEqual([[], [], [], DOZE])
    }
    // A session that runs here again after a move there and back by hand: its old mark holds nothing.
    const w = world('claude', SID)
    claudeSource(w)
    writeCard(SID, { moved: { to: 'server-1', cwd: PROJECT, at: 1 } })
    expect((await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })).ok).toBe(
      true,
    )
  })

  test('its own pane runs something else now: refused once held, wake let go of, nothing typed', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    Object.assign(w.pane, { agent: 'codex', agent_status: 'idle' })
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, 'w1:p1'),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    expect(out).toEqual({ ok: false, error: t('switch.err.paneTaken', { name: NAME, pane: 'w1:p1' }) })
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `release w1:p1 ${SID}`])
    expect(typedIn(w, 'w1:p1')).toEqual([])
    expect(w.pane.label).toBe(DOZE)
    expect(listMoveRecords()).toEqual([])
  })

  test("its pane's shell moved to another folder (a cd typed there): the move takes the folder wake recorded for it", async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    w.pane.cwd = '/elsewhere'
    const folders: string[] = []
    const hold = w.wake.hold
    w.wake.hold = async (pane, session, release) => {
      if (!release) folders.push(readMoveRecord(SID)?.cwd ?? '')
      return hold(pane, session, release)
    }
    const out = await switchSession(w.ports, {
      item: { ...sleeper('claude', SID, 'w1:p1'), cwd: '/elsewhere' },
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(folders).toEqual([PROJECT])
  })

  test('wake does not forget the old session at once: asked again, and the move ends as any', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    const moved = w.wake.moved
    let refusals = 1
    w.wake.moved = async (pane, from) => {
      if (refusals-- <= 0) return moved(pane, from)
      w.wakeCalls.push(`moved ${pane} ${from}`)
      return { ok: false, error: 'wake is busy' }
    }
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, 'w1:p1'),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!out.ok) throw new Error(out.error)
    expect(out.text).toBe(
      `${t('switch.ok', { name: NAME, target: 'agy', pane: 'w1:p1', session: out.session })}\n${startsOn('agy')}`,
    )
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `moved w1:p1 ${SID}`, `moved w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('wake keeps refusing to forget the old session: the move is done and says so; its record stays, holding no pane, and wake holds the old session by its id; each look asks once, says it again only when the answer changes, and says when wake forgets', async () => {
    const w = world('claude', SID)
    const { session, text, wake } = await doneButWake(w)
    const unforgotten = t('switch.wakeUnforgotten', { name: NAME, target: 'agy', why: 'wake is busy' })
    const ok = t('switch.ok', { name: NAME, target: 'agy', pane: 'w1:p1', session })
    expect(text).toBe(`${ok}\n${startsOn('agy')}\n${unforgotten}`)
    // Asked three times; then the pane's hold let go of, and the old session held by its id.
    const asked = `moved w1:p1 ${SID}`
    expect(wake.calls).toEqual([`hold w1:p1 ${SID}`, asked, asked, asked, `release w1:p1 ${SID}`, `hold ${SID} ${SID}`])
    // The card is the target's, and so is the pane: nothing the board types there waits for the record.
    expect(readCard(SID)).toBeNull()
    expect(readCard(session)?.sessionLog).toBe(`claude-${SID}`)
    expect(w.pane.label).toBeUndefined()
    const rec = readMoveRecord(SID) as MoveRecord
    expect([rec.phase, rec.pane, rec.terminal, rec.slept?.hold, rec.kept?.why]).toEqual([
      'committing',
      '',
      undefined,
      SID,
      'switch.wakeUnforgotten',
    ])
    expect(await paneHeld('w1:p1')).toBeNull()
    const said = (words: string) => w.logs.filter(l => l.includes(words)).length
    expect(said('wake is busy')).toBe(1)

    // Each look asks once and has wake hold the old session again; the same answer is not said again.
    w.wakeCalls.length = 0
    const look = () => recoverSwitches({ ...w.ports, wake: w.wake })
    expect(await look()).toMatchObject({ lines: [unforgotten], settled: 0 })
    expect(await look()).toMatchObject({ lines: [unforgotten], settled: 0 })
    const once = [`moved ${SID} ${SID}`, `renew ${SID} ${SID}`]
    expect(w.wakeCalls).toEqual([...once, ...once])
    expect(said('wake is busy')).toBe(1)
    wake.why = 'wake did not answer /moved in time'
    await look()
    await look()
    expect(said('did not answer /moved')).toBe(1)
    expect(runs(w)).toEqual([`board resume --agy ${session}`])

    // Wake forgets it at last: said so, and the record goes.
    wake.refuse = false
    w.wakeCalls.length = 0
    expect(await look()).toMatchObject({
      lines: [t('switch.recover.forgot', { name: NAME, target: 'agy' })],
      settled: 1,
    })
    expect(w.wakeCalls).toEqual([`moved ${SID} ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('the folder wake recorded, for a sleeper whose pane wake closed and for an agy sleeper too', async () => {
    const folders = (w: World, key: string): string[] => {
      const seen: string[] = []
      const hold = w.wake.hold
      w.wake.hold = async (pane, session, release, renew) => {
        if (!release) seen.push(readMoveRecord(key)?.cwd ?? '')
        return hold(pane, session, release, renew)
      }
      return seen
    }
    const freed = world('claude', SID)
    claudeSource(freed)
    sleepsFreed(freed, 'claude', SID)
    opensTabs(freed)
    const one = folders(freed, SID)
    const a = await switchSession(freed.ports, {
      item: { ...sleeper('claude', SID, null), cwd: '/elsewhere' },
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    if (!a.ok) throw new Error(a.error)
    expect(one).toEqual([PROJECT])

    const agy = world('agy', AGY)
    agySource(agy)
    sleepsIn(agy, 'agy', AGY)
    const two = folders(agy, AGY)
    const b = await switchSession(agy.ports, {
      item: { ...sleeper('agy', AGY, 'w1:p1'), cwd: '/elsewhere' },
      to: { agent: 'claude' },
      trust: false,
      caller: {},
    })
    if (!b.ok) throw new Error(b.error)
    expect(two).toEqual([PROJECT])
  })

  test('given up while it waits for wake: asked once more; wake forgets, and the move is finished', async () => {
    const w = world('claude', SID)
    const { session, wake } = await doneButWake(w)
    wake.refuse = false
    w.wakeCalls.length = 0
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    expect(out).toEqual({ ok: true, lines: [t('switch.recover.forgot', { name: NAME, target: 'agy' })] })
    expect(w.wakeCalls).toEqual([`moved ${SID} ${SID}`])
    expect(listMoveRecords()).toEqual([])
    expect(readCard(session)?.name).toBe(NAME)
  })

  test("given up while wake keeps refusing, or with wake off: the record goes at the owner's word, the old session written down for wake to forget (#1172), said by name and id; a look with wake off keeps it", async () => {
    const w = world('claude', SID)
    await doneButWake(w)
    w.wakeCalls.length = 0
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    const said = t('switch.gaveUp.willForget', { name: NAME, target: 'agy', session: SID, why: 'wake is busy' })
    expect(said).toContain(NAME)
    expect(said).toContain(SID)
    expect(out).toEqual({ ok: true, lines: [said] })
    // The hold stays until wake forgets it.
    expect(w.wakeCalls).toEqual([`moved ${SID} ${SID}`])
    expect(w.logs).toContain(said)
    expect(listMoveRecords()).toEqual([])
    expect([...peekWakeForget().keys()]).toEqual([SID])
    // The wake started next has it no more, by its id, name or pane.
    leave(w)
    w.io.busy.clear()
    const engine = createWakeEngine({
      herdr: w.io,
      homes: createProfileHomes(),
      profiles: () => profileSet([], w.claudeDir),
      settings: () => wakeConfig({ enabled: true }),
      sessionsFile: wakeSessionsFile(),
      boardOnPath: () => true,
      scheduled: async () => false,
      log: () => {},
    })
    for (const word of [SID, NAME])
      expect(await engine.wake(word)).toEqual({ ok: false, error: `no session named ${word} in herdr` })
    expect((await engine.wakePane('w1:p1')).ok).toBe(false)
    expect(existsSync(wakeForgetFile())).toBe(false)

    const off = world('claude', SID)
    await doneButWake(off)
    const offNow = t('switch.wakeIsOff')
    expect(await recoverSwitches({ ...off.ports, wake: null })).toMatchObject({
      lines: [t('switch.wakeUnforgotten', { name: NAME, target: 'agy', why: offNow })],
      settled: 0,
    })
    expect(readMoveRecord(SID)?.kept?.detail).toBe(offNow)
    const gone = await giveUpMove({ ...off.ports, wake: null }, SID)
    expect(gone).toEqual({
      ok: true,
      lines: [t('switch.gaveUp.willForget', { name: NAME, target: 'agy', session: SID, why: offNow })],
    })
    expect(listMoveRecords()).toEqual([])
    expect([...peekWakeForget().keys()]).toEqual([SID])
  })

  test('given up where the old session cannot be written down for wake: its hold let go of, saying wake still keeps it and it must not be woken', async () => {
    const w = world('claude', SID)
    await doneButWake(w)
    w.wakeCalls.length = 0
    mkdirSync(join(wakeForgetFile(), 'a folder in its place'), { recursive: true })
    expect(await giveUpMove({ ...w.ports, wake: w.wake }, SID)).toEqual({
      ok: true,
      lines: [t('switch.gaveUp.unforgotten', { name: NAME, target: 'agy', session: SID, why: 'wake is busy' })],
    })
    expect(w.wakeCalls).toEqual([`moved ${SID} ${SID}`, `release ${SID} ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('a wake that does not say it can hold a sleeper, or does not answer: the move is refused with nothing changed; a session that runs moves without asking (#1181)', async () => {
    for (const [level, why] of [
      [1, 'switch.err.wakeOldAsleep'],
      [null, 'switch.err.wakeDown'],
    ] as const) {
      const w = world('claude', SID)
      claudeSource(w)
      sleepsIn(w, 'claude', SID)
      w.wake.holdLevel = async () => level
      const out = await switchSession(w.ports, {
        item: sleeper('claude', SID, 'w1:p1'),
        to: { agent: 'agy' },
        trust: false,
        caller: {},
      })
      expect(out).toEqual({ ok: false, error: t(why, { name: NAME }) })
      expect([w.wakeCalls, runs(w), listMoveRecords(), w.pane.label]).toEqual([[], [], [], DOZE])
      expect(readSessionHead(`claude-${SID}`)).toBeNull()
    }
    const w = world('claude', SID)
    claudeSource(w)
    w.wake.holdLevel = async () => {
      throw new Error('asked of a session that runs')
    }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    expect(out.ok).toBe(true)
  })

  test("a sleeper's record is of a version an older board does not read (#1181); a running session's stays 1", async () => {
    const seen: unknown[] = []
    for (const state of ['asleep', 'runs'] as const) {
      const w = world('claude', SID)
      claudeSource(w)
      if (state === 'asleep') sleepsIn(w, 'claude', SID)
      const hold = w.wake.hold
      w.wake.hold = async (pane, session, release, renew) => {
        const rec = readMoveRecord(SID)
        seen.push([state, rec?.v, !!rec?.slept])
        return hold(pane, session, release, renew)
      }
      const item = state === 'asleep' ? sleeper('claude', SID, 'w1:p1') : w.item()
      const out = await switchSession(w.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })
      if (!out.ok) throw new Error(out.error)
    }
    expect(seen).toEqual([
      ['asleep', 2, true],
      ['runs', 1, false],
    ])
  })

  test("the pane's hold is let go of only once the record names the old session's id: a look renewing it right then lets go of the pane too (#1181)", async () => {
    const w = world('claude', SID)
    const hold = w.wake.hold
    const named: unknown[] = []
    w.wake.hold = async (pane, session, release, renew) => {
      if (release) named.push([pane, readMoveRecord(SID)?.slept?.hold, readMoveRecord(SID)?.pane])
      return hold(pane, session, release, renew)
    }
    await doneButWake(w)
    expect(named).toEqual([['w1:p1', SID, '']])
  })

  test('the card that moved meanwhile: it carries the mark under its new key, saying why, its pane held by nothing; a move of it is refused, with that line', async () => {
    const w = world('claude', SID)
    const { session } = await doneButWake(w)
    const rec = readMoveRecord(SID) as MoveRecord
    // The board: no card drawn from the record, the mark on the card under the target's id.
    const view = moveView(rec) as NonNullable<ReturnType<typeof moveView>>
    const shown = movesOnBoard([view], [{ key: session, session, pane: 'w1:p1' }], new Set([SID]), () => null)
    expect(shown.draw).toEqual([])
    expect(shown.hide).toEqual(new Set())
    expect([...shown.marks.keys()]).toEqual([session])
    expect(shown.marks.get(session)?.waitsForWake).toBe(true)
    // One that holds the pane yet (the move's own process before it ends): held as before.
    const own = movesOnBoard(
      [{ ...view, pane: 'w1:p1' }],
      [{ key: session, session, pane: 'w1:p1' }],
      new Set([SID]),
      () => null,
    )
    expect(own.marks.get(session)).not.toHaveProperty('waitsForWake')
    expect(shown.marks.get(session)?.kept).toEqual({
      why: t('switch.wakeUnforgotten', { name: NAME, target: 'agy', why: 'wake is busy' }),
      how: `board switch ${SID} --give-up`,
    })
    // What the board types into the pane meets no move (the page's guard reads the same two).
    expect(readMoveRecord(session)).toBeNull()
    expect(await paneHeld('w1:p1')).toBeNull()
    const item: SwitchItem = {
      key: session,
      agent: 'agy',
      status: 'idle',
      pane: 'w1:p1',
      session,
      cwd: PROJECT,
      name: NAME,
    }
    w.wakeCalls.length = 0
    const out = await switchSession(w.ports, { item, to: { agent: 'claude' }, trust: false, caller: {} })
    expect(out).toEqual({
      ok: false,
      error: t('switch.err.kept', { why: keptReason(rec) as string, how: `board switch ${SID} --give-up` }),
    })
    expect(w.wakeCalls).toEqual([])
    expect(readMoveRecord(session)).toBeNull()
    expect(runs(w)).toEqual([`board resume --agy ${session}`])
  })

  test('a look renames no pane for a record that waits for wake: it holds none, whatever herdr answers for an empty id', async () => {
    const w = world('claude', SID)
    await doneButWake(w)
    w.io.panes.push({ pane_id: '', tab_id: 't1', workspace_id: 'w1', cwd: PROJECT })
    const before = w.io.calls.length
    await recoverSwitches({ ...w.ports, wake: w.wake })
    expect(w.io.calls.slice(before).filter(c => c[1] === 'rename')).toEqual([])
  })

  test("a sleeper's move under way is held again by a look, past its checks and before its end; a pane herdr gave out again is let go of", async () => {
    const w = world('claude', SID)
    sleepsIn(w, 'claude', SID)
    const stampOf = async () => "the move's start"
    const under = (phase: MoveRecord['phase']): MoveRecord =>
      stale(w, phase, {
        pid: process.pid,
        started: "the move's start",
        terminal: 'term-1',
        label: DOZE,
        slept: { hold: 'w1:p1' },
      })
    const cases: [MoveRecord['phase'], string[]][] = [
      ['checked', []],
      ['asleep', [`renew w1:p1 ${SID}`]],
      ['starting', [`renew w1:p1 ${SID}`]],
      ['committing', []],
    ]
    for (const [phase, calls] of cases) {
      createMoveRecord(under(phase))
      w.wakeCalls.length = 0
      const out = await recoverSwitches({ ...w.ports, wake: w.wake, stampOf })
      expect([phase, out.lines, w.wakeCalls]).toEqual([phase, [], calls])
      dropMoveRecord(SID)
    }
    createMoveRecord(under('starting'))
    w.pane.terminal_id = 'term-2'
    w.wakeCalls.length = 0
    await recoverSwitches({ ...w.ports, wake: w.wake, stampOf })
    expect(w.wakeCalls).toEqual([`release w1:p1 ${SID}`])
    expect(readMoveRecord(SID)?.phase).toBe('starting')
  })

  test("a look's renewal reads the move again: none once it reached its end, ended or went; one whose record went meanwhile is let go of", async () => {
    const w = world('claude', SID)
    sleepsIn(w, 'claude', SID)
    const under = (): MoveRecord =>
      stale(w, 'starting', {
        pid: process.pid,
        started: "the move's start",
        terminal: 'term-1',
        label: DOZE,
        slept: { hold: 'w1:p1' },
      })
    // What the move does between the look's list and its renewal (its stamp is read in between).
    const meanwhile: [string, () => void, string[]][] = [
      ['committing', () => saveMoveRecord({ ...under(), phase: 'committing' }), []],
      ['ended', () => saveMoveRecord({ ...under(), ended: Date.now() }), []],
      ['gone', () => dropMoveRecord(SID), []],
    ]
    for (const [what, act, calls] of meanwhile) {
      createMoveRecord(under())
      w.wakeCalls.length = 0
      const stampOf = async () => {
        act()
        return "the move's start"
      }
      await recoverSwitches({ ...w.ports, wake: w.wake, stampOf })
      expect([what, w.wakeCalls]).toEqual([what, calls])
      dropMoveRecord(SID)
    }
    // Its undo drops the record while the renewal is on its way: what was renewed is let go of.
    createMoveRecord(under())
    const hold = w.wake.hold
    w.wake.hold = async (pane, session, release, renew) => {
      if (renew) dropMoveRecord(SID)
      return hold(pane, session, release, renew)
    }
    w.wakeCalls.length = 0
    await recoverSwitches({ ...w.ports, wake: w.wake, stampOf: async () => "the move's start" })
    expect(w.wakeCalls).toEqual([`renew w1:p1 ${SID}`, `release w1:p1 ${SID}`])
  })

  test("the undo drops the record before it lets go of wake's hold", async () => {
    process.env.BOARD_SWITCH_READY_MS = '300'
    try {
      const w = world('claude', SID)
      claudeSource(w)
      sleepsIn(w, 'claude', SID)
      w.starts = false
      const seen: string[] = []
      const hold = w.wake.hold
      w.wake.hold = async (pane, session, release, renew) => {
        if (release) seen.push(readMoveRecord(SID) ? 'record there' : 'record gone')
        return hold(pane, session, release, renew)
      }
      const out = await switchSession(w.ports, {
        item: sleeper('claude', SID, 'w1:p1'),
        to: { agent: 'agy' },
        trust: false,
        caller: {},
      })
      expect(out.ok).toBe(false)
      expect(seen).toEqual(['record gone'])
    } finally {
      delete process.env.BOARD_SWITCH_READY_MS
    }
  })

  test("the pane's hold wake does not let go of as the old session is held by its id: said, in one line", async () => {
    const w = world('claude', SID)
    const hold = w.wake.hold
    w.wake.hold = async (pane, session, release, renew) => {
      if (release && pane === 'w1:p1') return { ok: false, error: 'wake did not answer /hold in time', timeout: true }
      return hold(pane, session, release, renew)
    }
    await doneButWake(w)
    expect(w.logs.filter(l => l.includes("wake's hold on w1:p1 not let go of"))).toEqual([
      `switch ${NAME}: wake's hold on w1:p1 not let go of: wake did not answer /hold in time`,
    ])
    expect(readMoveRecord(SID)?.slept?.hold).toBe(SID)
  })

  test("a failure before anything was written, opened or typed: a sleeper's is not begun; a session that runs, begun as before", async () => {
    const tries: ['asleep' | 'runs', 'refuse' | 'throw'][] = [
      ['asleep', 'refuse'],
      ['asleep', 'throw'],
      ['runs', 'refuse'],
      ['runs', 'throw'],
    ]
    for (const [state, how] of tries) {
      const w = world('claude', SID)
      const file = claudeSource(w)
      if (state === 'asleep') sleepsIn(w, 'claude', SID)
      // The third chunk read is the second read's, once the source is out of its pane or held asleep.
      let calls = 0
      w.ports.reading = {
        collect: () => {
          if (++calls !== 3) return
          if (how === 'throw') throw new Error('the disk went away')
          writeFileSync(file, `${CLAUDE_LINES[0]}\n`)
        },
        every: 1,
      }
      const item = state === 'asleep' ? sleeper('claude', SID, 'w1:p1') : w.item()
      const out = await switchSession(w.ports, { item, to: { agent: 'agy' }, trust: false, caller: {} })
      expect([state, how, out.ok, out.ok ? null : (out.begun ?? false)]).toEqual([state, how, false, state === 'runs'])
      expect(listMoveRecords()).toEqual([])
      // A sleeper: nothing typed, its pane as wake left it.
      if (state === 'asleep') expect([runs(w), w.pane.label]).toEqual([[], DOZE])
    }
  })

  test('a move of a session that runs asks wake to forget it once, as before, and ends whatever wake answers', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    w.wake.moved = async (pane, from) => {
      w.wakeCalls.push(`moved ${pane} ${from}`)
      return { ok: false, error: 'wake is busy' }
    }
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(out.text.split('\n')).not.toContain(
      t('switch.wakeUnforgotten', { name: NAME, target: 'agy', why: 'wake is busy' }),
    )
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `moved w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('a move of a session that runs reads nothing of wake: a stale sleeper record of it changes nothing', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    saveWakeSessions({
      [SID]: {
        session: SID,
        name: NAME,
        cwd: PROJECT,
        seen_at: SLEPT,
        slept_at: SLEPT,
        freed: { pane: 'w1:p9', topic: '', at: SLEPT },
      },
    })
    const out = await switchSession(w.ports, { item: w.item(), to: { agent: 'agy' }, trust: false, caller: {} })
    if (!out.ok) throw new Error(out.error)
    expect(w.io.calls.filter(c => c[1] === 'prompt').map(c => c[3])).toEqual(['/exit'])
    expect(w.wakeCalls).toEqual([`hold w1:p1 ${SID}`, `moved w1:p1 ${SID}`])
    expect(w.pane.label).toBe(LABEL)
  })

  test('cut short before its tab was opened: the files go, wake lets go of its session id, it sleeps on', async () => {
    const w = world('claude', SID)
    sleepsFreed(w, 'claude', SID)
    const rec = stale(w, 'written', { pane: '', label: null, slept: { hold: SID } })
    const ids = rec.target.ids as NonNullable<MoveRecord['target']['ids']>
    const written = writeAgyConversation(w.agyRoot, ids, renderAgy(agyEvents(SID), { ...ids, blob: () => undefined }), {
      cwd: PROJECT,
    })
    createMoveRecord({ ...rec, written: { agy: written, upTo: null } })
    const out = await recoverSwitches({ ...w.ports, wake: w.wake })
    expect(out.lines).toEqual([
      `${t('switch.recover.rolledBack', { name: NAME, woken: '' })}. ${t('switch.recover.asleep', { name: NAME })}`,
    ])
    expect(out.settled).toBe(1)
    expect(existsSync(join(w.agyRoot, 'conversations', `${AGY}.db`))).toBe(false)
    expect(w.wakeCalls).toEqual([`release ${SID} ${SID}`])
    expect(w.io.calls.filter(c => c[0] === 'pane' && c[1] !== 'get')).toEqual([])
    expect(listMoveRecords()).toEqual([])
  })

  test('cut short in its own pane before its line was typed: the files go, nothing typed there, its 💤 label stays', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsIn(w, 'claude', SID)
    createMoveRecord(stale(w, 'written', { label: DOZE, terminal: 'term-1', slept: { hold: 'w1:p1' } }))
    const out = await recoverSwitches({ ...w.ports, wake: w.wake })
    expect(out.settled).toBe(1)
    expect(out.lines[0]).toEndWith(t('switch.recover.asleep', { name: NAME }))
    expect(typedIn(w, 'w1:p1')).toEqual([])
    expect(w.pane.label).toBe(DOZE)
    expect(w.wakeCalls).toEqual([`release w1:p1 ${SID}`])
    expect(listMoveRecords()).toEqual([])
  })

  test('cut short after its line was typed in the tab opened for it, nothing up there: the tab is closed, nothing started', async () => {
    const w = world('claude', SID)
    sleepsFreed(w, 'claude', SID)
    opensTabs(w)
    const pane = await w.ports.agyOps.newTab('w1', PROJECT, TAB)
    const rec = stale(w, 'starting', {
      pane,
      label: null,
      terminal: 'term-7',
      slept: { hold: SID, opened: true },
      typedAt: Date.now() - 600_000,
    })
    createMoveRecord(rec)
    const out = await recoverSwitches({ ...w.ports, wake: w.wake })
    expect(out.settled).toBe(1)
    expect(out.lines[0]).toEndWith(t('switch.recover.asleep', { name: NAME }))
    expect(w.io.calls.filter(c => c[0] === 'tab' && c[1] === 'close')).toEqual([['tab', 'close', 't7']])
    expect(runs(w)).toEqual([])
    expect(w.wakeCalls).toEqual([`release ${SID} ${SID}`])
  })

  test('cut short after its tab was opened and before its line was typed: the tab is closed while it shows its shell; one that runs something is left, and said (#1181)', async () => {
    for (const busy of [false, true]) {
      const w = world('claude', SID)
      sleepsFreed(w, 'claude', SID)
      opensTabs(w)
      const pane = await w.ports.agyOps.newTab('w1', PROJECT, TAB)
      if (busy) w.io.busy.add(pane)
      createMoveRecord(
        stale(w, 'written', { pane, label: null, terminal: 'term-7', slept: { hold: SID, opened: true } }),
      )
      const out = await recoverSwitches({ ...w.ports, wake: w.wake })
      expect(out.settled).toBe(1)
      expect(w.io.calls.filter(c => c[0] === 'tab' && c[1] === 'close')).toEqual(busy ? [] : [['tab', 'close', 't7']])
      expect(w.logs.includes(`switch ${NAME}: ${t('switch.undone.tabLeft', { name: NAME, pane })}`)).toBe(busy)
      expect(typedIn(w, pane)).toEqual([])
      expect(listMoveRecords()).toEqual([])
    }
  })

  test('its tab opened, and the move fails before it types there: a shell still starting is waited for, then the tab is closed (#1181)', async () => {
    const w = world('claude', SID)
    claudeSource(w)
    sleepsFreed(w, 'claude', SID)
    const opened = opensTabs(w)
    // The shell starts as the tab opens, and shows its prompt at the third look at it.
    const newTab = w.ports.agyOps.newTab
    w.ports.agyOps.newTab = async (workspace, cwd, label) => {
      const pane = await newTab(workspace, cwd, label)
      w.io.busy.add(pane)
      return pane
    }
    const processInfo = w.io.processInfo
    let looks = 0
    w.io.processInfo = async pane => {
      if (++looks === 3) w.io.busy.delete(pane)
      return processInfo(pane)
    }
    let reads = 0
    w.ports.now = () => {
      // The clock is read right before the line is typed, once the tab is there.
      if (opened.length && !reads++) throw new Error('the disk went away')
      return Date.now()
    }
    const out = await switchSession(w.ports, {
      item: sleeper('claude', SID, null),
      to: { agent: 'agy' },
      trust: false,
      caller: {},
    })
    expect(out.ok ? '' : out.error).toBe('the disk went away')
    expect(opened).toHaveLength(1)
    expect(runs(w)).toEqual([])
    expect(w.io.calls.filter(c => c[0] === 'tab' && c[1] === 'close')).toEqual([['tab', 'close', 't7']])
    expect(listMoveRecords()).toEqual([])
  })

  test('given up while its target runs in the tab opened for it: wake lets go of its session id, no 💤 over the target', async () => {
    const w = world('claude', SID)
    sleepsFreed(w, 'claude', SID)
    opensTabs(w)
    const pane = await w.ports.agyOps.newTab('w1', PROJECT, TAB)
    Object.assign(w.io.panes.find(p => p.pane_id === pane) as FakePane, {
      agent: 'agy',
      agent_status: 'idle',
      agent_session: { value: AGY },
    })
    w.io.busy.add(pane)
    createMoveRecord(
      stale(w, 'starting', {
        pane,
        label: `💤 ${NAME}`,
        terminal: 'term-7',
        slept: { hold: SID, opened: true },
        typedAt: Date.now() - 600_000,
        kept: { why: 'switch.err.targetUsedKept', at: Date.now() },
      }),
    )
    const out = await giveUpMove({ ...w.ports, wake: w.wake }, SID)
    expect(out.ok).toBe(true)
    expect(out.lines.at(-1)).toEndWith(t('switch.gaveUp.wakeSession', { session: SID }))
    expect(w.wakeCalls).toEqual([`release ${SID} ${SID}`])
    expect(w.io.panes.find(p => p.pane_id === pane)?.label).toBeUndefined()
    expect(listMoveRecords()).toEqual([])
  })
})

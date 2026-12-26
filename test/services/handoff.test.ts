// Unit tests for handoffSession (#1287): passes trust: true to launches.start and cancels/dismisses on timeout.
import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeConfig } from '../../src/core/categories.ts'
import { mergeProfiles, profileSet } from '../../src/core/profiles.ts'
import type { Item } from '../../src/core/types.ts'
import type { Deps } from '../../src/services/deps.ts'
import { type HandoffApp, handoffSession } from '../../src/services/handoff.ts'
import type { LaunchState, StartOptions } from '../../src/services/launch/launches.ts'
import { enterSandbox, sandbox } from '../support/sandbox.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'

async function makeFixture(env: Record<string, string> = {}) {
  const box = await sandbox()
  box.state({
    'workspace list': { result: { workspaces: [{ workspace_id: 'wP', label: 'Personal' }] } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: S } } } },
  })
  enterSandbox(box, { BOARD_TEST_PACE: '0.02', ...env })
  const dir = join(box.dir, 'proj')
  mkdirSync(dir, { recursive: true })
  const home = box.env.HOME ?? ''
  const own = join(home, '.claude')
  mkdirSync(own, { recursive: true })
  const cfg = normalizeConfig({
    categories: [{ id: 'personal', title: 'Personal', color: 'blue' }],
    wakeUrl: null,
    language: 'en',
  })
  const profiles = profileSet(mergeProfiles([], [], home).list, own)
  const deps = {
    cfg,
    claude: { root: own },
    profiles: () => profiles,
    homes: {
      forDir: () => ({
        liveSessions: () => new Map(),
        transcriptPath: () => null,
        sessionThread: () => ({ conversation: [] }),
      }),
    },
    agy: {
      transcriptPath: () => null,
      sessionThread: () => ({ conversation: [] }),
      sessionCwd: () => dir,
    },
    codex: {
      transcriptPath: () => null,
      sessionThread: () => ({ conversation: [] }),
      cwdOf: async () => dir,
    },
    pi: { sessionThread: () => ({ conversation: [] }) },
    log: () => {},
  } as unknown as Deps

  const item: Item = {
    key: S,
    session: S,
    name: 'Source card',
    autoName: 'Source card',
    category: 'personal',
    categorySet: true,
    cwd: dir,
    workspace: 'Personal',
    pane: 'wP:p1',
    agent: 'claude',
    status: 'idle',
    column: 'idle',
    attention: '',
    sleeping: false,
    activity: Date.now(),
    prompt: 'Fix #1287',
    lastText: 'Ready for handoff',
  }
  return { box, deps, item, dir }
}

test('handoffSession passes trust: true and localOnly: true to launches.start for agy and claude (#1287)', async () => {
  const { deps, item } = await makeFixture()
  const started: { body: unknown; options: StartOptions | undefined }[] = []

  for (const to of ['agy', 'claude'] as const) {
    const app: HandoffApp = {
      items: () => [item],
      launches: {
        async start(body, _items, options) {
          started.push({ body, options })
          return { ok: true, id: `launch-${to}` }
        },
        list: () => [],
        state: (): LaunchState => ({ state: 'done', error: '', sessionId: `sess-${to}`, pane: 'wP:p9', key: null }),
        dismiss: () => ({ ok: true }),
      },
    }
    const res = await handoffSession(deps, app, item, { to, name: `Next ${to}` })
    expect(res.ok).toBe(true)
  }

  expect(started).toHaveLength(2)
  expect(started[0]?.options).toEqual({ localOnly: true, trust: true })
  expect(started[1]?.options).toEqual({ localOnly: true, trust: true })
})

test('handoffSession dismisses a launch without cancel when the wait times out (#1287)', async () => {
  const { deps, item } = await makeFixture({ BOARD_HANDOFF_WAIT_MS: '80' })
  const dismissed: string[] = []
  const handoffs = new Set<string>()
  const app: HandoffApp = {
    handoffs,
    items: () => [item],
    launches: {
      async start() {
        return { ok: true, id: 'launch-stuck' }
      },
      list: () => [],
      state: (): LaunchState => ({ state: 'trust', error: '', sessionId: null, pane: 'wP:p9', key: null }),
      dismiss: id => {
        // Under way until its launch is off the board (#1499).
        expect([...handoffs]).toEqual([id])
        dismissed.push(id)
        return { ok: true }
      },
    },
  }

  const res = await handoffSession(deps, app, item, { to: 'agy', name: 'Stuck Agy' })
  expect(res).toMatchObject({ ok: false, why: 'handoff.err.timeout' })
  expect(dismissed).toEqual(['launch-stuck'])
  expect(handoffs.size).toBe(0)
})

test('handoffSession cancels and closes tab via cancel() when the wait times out (#1287)', async () => {
  const { deps, item } = await makeFixture({ BOARD_HANDOFF_WAIT_MS: '80' })
  const cancelled: string[] = []
  const dismissed: string[] = []
  const app: HandoffApp = {
    items: () => [item],
    launches: {
      async start() {
        return { ok: true, id: 'launch-cancel' }
      },
      list: () => [],
      state: (): LaunchState => ({ state: 'waiting', error: '', sessionId: null, pane: 'wP:p9', key: null }),
      dismiss: id => {
        dismissed.push(id)
        return { ok: true }
      },
      cancel: async id => {
        cancelled.push(id)
        return { ok: true }
      },
    },
  }

  const res = await handoffSession(deps, app, item, { to: 'agy', name: 'Cancel Agy' })
  expect(res).toMatchObject({ ok: false, why: 'handoff.err.timeout' })
  expect(cancelled).toEqual(['launch-cancel'])
  expect(dismissed).toEqual([])
})

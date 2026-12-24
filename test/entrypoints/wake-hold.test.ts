// POST /hold and /moved (#1117, `board switch`): the board's client (src/integrations/wake.ts)
// against the wake process (src/entrypoints/wake.ts) on a sandbox's fake herdr, and against a wake
// started before these paths existed, which the board must tell apart to refuse a move.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
import { t } from '../../src/core/lang.ts'
import { createBoardWake } from '../../src/integrations/wake.ts'
import { unusedPort } from '../support/board-server.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { runningSession, SID, SID2 } from '../support/wake-fixtures.ts'
import { startWakeProcess, wakeSandbox } from '../support/wake-process.ts'

setDefaultTimeout(30_000)

/** A project folder with spaces, Cyrillic and %. */
const PROJECT = process.platform === 'win32' ? 'C:\\Work\\Проект x 50%' : '/work/Проект x 50%'
const OLD = 'wake started before board switch existed: restart it (Settings → Sleep and wake)'

/** The fake herdr's `api snapshot`: a Claude session idle in w1:p1, workspace "Main". */
function claudeIn(box: Sandbox): void {
  runningSession(join(box.env.HOME as string, '.claude'), { id: SID, name: 'Billing', cwd: PROJECT })
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Main' }],
          tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
          panes: [
            {
              pane_id: 'w1:p1',
              tab_id: 't1',
              workspace_id: 'w1',
              cwd: PROJECT,
              agent: 'claude',
              agent_status: 'idle',
              agent_session: { value: SID },
            },
          ],
        },
      },
    },
  })
}

test('the board holds a pane through wake, lets go of it, and has wake forget the old session', async () => {
  const box = await wakeSandbox()
  claudeIn(box)
  const port = await unusedPort()
  const wake = await startWakeProcess(box, { port })
  const board = createBoardWake({ url: wake.url, sessionsFile: join(box.dir, 'none.json') })

  expect(await board.hold('w1:p1', SID)).toEqual({ ok: true })
  expect(await board.hold('w1:p1', SID2)).toEqual({ ok: false, error: `w1:p1 is held for ${SID}` })
  // Wake leaves the held pane alone, as the board's own sleep asks it.
  const sleep = await fetch(`${wake.url}/sleep`, { method: 'POST', body: JSON.stringify({ target: 'w1:p1' }) })
  expect(await sleep.json()).toEqual({ ok: false, error: 'it is being moved to another agent: try again in a minute' })
  expect(await board.hold('w1:p1', SID, true)).toEqual({ ok: true, released: true })
  expect(await board.hold('w1:p1', SID, true)).toEqual({ ok: true, released: false })
  expect(await board.hold('w1:p1', SID2)).toEqual({ ok: true })
  expect(await board.moved('w1:p1', SID2)).toEqual({ ok: true })
  expect(await board.hold('w1:p1', SID)).toEqual({ ok: true })
  expect(await board.hold('', SID)).toEqual({ ok: false, error: 'a hold names a pane and a session' })
  // What this wake can hold (#1181), and a renewal of a session it keeps no more, refused.
  expect(await board.holdLevel()).toBe(2)
  expect(await board.hold('w1:p9', SID2, false, true)).toEqual({
    ok: false,
    error: `wake keeps ${SID2} no more: its hold is not renewed`,
  })
})

/** A wake on port 9 whose /alive answers as the board's wake does when `alive`, and whose other paths answer `other`; what it was asked. */
function fakeWake(alive: boolean, other: (path: string, body: string, init?: RequestInit) => Promise<Response>) {
  const asked: string[] = []
  const wake = createBoardWake({
    url: 'http://127.0.0.1:9',
    sessionsFile: 'none.json',
    fetch: (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/alive') return alive ? Response.json({ pid: 1 }) : new Response(null, { status: 404 })
      asked.push(`${path} ${String(init?.body)}`)
      return other(path, String(init?.body), init)
    }) as typeof fetch,
  })
  return { wake, asked }
}

test('a wake started before board switch: old, with what to do; the plugin on the port or nothing: not asked', async () => {
  const older = fakeWake(true, async () => new Response(null, { status: 404 }))
  expect(await older.wake.hold('w1:p1', SID)).toEqual({ ok: false, error: OLD, old: true })
  expect(await older.wake.moved('w1:p1', SID)).toEqual({ ok: false, error: OLD, old: true })
  expect(older.asked).toEqual([`/hold {"pane":"w1:p1","session":"${SID}"}`, `/moved {"pane":"w1:p1","from":"${SID}"}`])
  // Its /alive says nothing of holds: a running session's at most (#1181).
  expect(await older.wake.holdLevel()).toBe(1)

  // The separate plugin's router on the port has no /alive: no restart of wake is asked for.
  const plugin = fakeWake(false, async () => new Response(null, { status: 404 }))
  const noAnswer = t('err.wakeNoAnswer', { port: '9' })
  expect(await plugin.wake.hold('w1:p1', SID)).toEqual({ ok: false, error: noAnswer })
  expect(await plugin.wake.moved('w1:p1', SID)).toEqual({ ok: false, error: noAnswer })
  expect(plugin.asked).toEqual([])
  expect(await plugin.wake.holdLevel()).toBeNull()

  const down = createBoardWake({
    url: 'http://127.0.0.1:9',
    sessionsFile: 'none.json',
    fetch: (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9')
    }) as unknown as typeof fetch,
  })
  expect(await down.hold('w1:p1', SID)).toEqual({ ok: false, error: noAnswer })
})

test('a hold wake did not answer in time may have been taken: told apart, and let go of', async () => {
  const before = process.env.BOARD_WAKE_ANSWER_MS
  process.env.BOARD_WAKE_ANSWER_MS = '50'
  try {
    const slow = fakeWake(true, (_path, body, init) =>
      body.includes('release')
        ? Promise.resolve(Response.json({ ok: true, released: true }))
        : new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
    )
    expect(await slow.wake.hold('w1:p1', SID)).toEqual({
      ok: false,
      error: 'wake did not answer /hold in time',
      timeout: true,
    })
    expect(slow.asked).toEqual([
      `/hold {"pane":"w1:p1","session":"${SID}"}`,
      `/hold {"pane":"w1:p1","session":"${SID}","release":true}`,
    ])
    // A renewal of the hold a move has (#1129): not let go of, as the hold before it stands.
    slow.asked.length = 0
    expect(await slow.wake.hold('w1:p1', SID, false, true)).toEqual({
      ok: false,
      error: 'wake did not answer /hold in time',
      timeout: true,
    })
    expect(slow.asked).toEqual([`/hold {"pane":"w1:p1","session":"${SID}","renew":true}`])
  } finally {
    if (before === undefined) delete process.env.BOARD_WAKE_ANSWER_MS
    else process.env.BOARD_WAKE_ANSWER_MS = before
  }
})

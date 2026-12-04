// POST /hold and /moved (#1117, `board switch`): the board's client (src/integrations/wake.ts)
// against the wake process (src/entrypoints/wake.ts) on a sandbox's fake herdr, and against a wake
// started before these paths existed, which the board must tell apart to refuse a move.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { join } from 'node:path'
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
  expect(await board.hold('w1:p1', SID, true)).toEqual({ ok: true })
  expect(await board.hold('w1:p1', SID2)).toEqual({ ok: true })
  expect(await board.moved('w1:p1', SID2)).toEqual({ ok: true })
  expect(await board.hold('w1:p1', SID)).toEqual({ ok: true })
  expect(await board.hold('', SID)).toEqual({ ok: false, error: 'a hold names a pane and a session' })
})

test('a wake started before board switch: old, with what to do; one that does not answer: why', async () => {
  const asked: string[] = []
  const older = createBoardWake({
    url: 'http://127.0.0.1:9',
    sessionsFile: 'none.json',
    fetch: (async (url: string, init?: RequestInit) => {
      asked.push(`${url} ${String(init?.body)}`)
      return new Response(null, { status: 404 })
    }) as typeof fetch,
  })
  expect(await older.hold('w1:p1', SID)).toEqual({ ok: false, error: OLD, old: true })
  expect(await older.moved('w1:p1', SID)).toEqual({ ok: false, error: OLD, old: true })
  expect(asked).toEqual([
    `http://127.0.0.1:9/hold {"pane":"w1:p1","session":"${SID}"}`,
    `http://127.0.0.1:9/moved {"pane":"w1:p1","from":"${SID}"}`,
  ])

  const down = createBoardWake({
    url: 'http://127.0.0.1:9',
    sessionsFile: 'none.json',
    fetch: (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9')
    }) as unknown as typeof fetch,
  })
  expect(await down.hold('w1:p1', SID)).toEqual({ ok: false, error: 'connect ECONNREFUSED 127.0.0.1:9' })
})

// #310: a workspace herdr linked to a worktree (`launch.linkedWorkspaces`) stands in the repository's
// main checkout, while the session in it works in `<repo>-wt/<ticket>`. The board reads herdr's
// worktree of each workspace into its cards, so a MokuPilot call from such a card starts in the
// worktree instead of the checkout, where the call agent would not see the session's files.
import { expect, setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Item } from '../../src/core/types.ts'
import { type CallChild, type CallOptions, startCall } from '../../src/services/mokupilot.ts'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const SESSION = '0b3f8c2e-5d1a-4c6b-9e7f-1a2b3c4d5e6f'
const OTHER = '7a2b4c6d-0000-4000-8000-000000000002'

const put = (file: string): void => {
  mkdirSync(file, { recursive: true })
}

/** herdr's view: a linked worktree's workspace, its pane in the repository's main checkout. */
function herdrState(box: Sandbox, main: string, tree: string): void {
  const pane = (id: string, session: string, workspace: string, cwd: string) => ({
    pane_id: id,
    tab_id: `${workspace}:t1`,
    workspace_id: workspace,
    agent: 'claude',
    agent_session: { value: session },
    agent_status: 'idle',
    cwd,
    terminal_title_stripped: 'Invoices',
  })
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [
            {
              workspace_id: 'w1',
              label: 'case-14404',
              // What `herdr worktree open --cwd <main> --path <tree>` says of the workspace (#317).
              worktree: {
                is_linked_worktree: true,
                repo_root: main,
                repo_name: 'repo',
                checkout_path: tree,
              },
            },
            // A plain workspace of another repository: herdr says no worktree of it.
            { workspace_id: 'w2', label: 'Notes' },
          ],
          tabs: [
            { tab_id: 'w1:t1', workspace_id: 'w1' },
            { tab_id: 'w2:t1', workspace_id: 'w2' },
          ],
          panes: [pane('w1:p1', SESSION, 'w1', main), pane('w2:p1', OTHER, 'w2', join(box.dir, 'notes'))],
        },
      },
    },
  })
}

async function items(box: Sandbox): Promise<Record<string, unknown>[]> {
  const wake = await fakeWake({ sleeping: [] })
  const { url } = await serveBoard(box, { language: 'en', wakeUrl: wake.url })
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

test("a card of a linked workspace carries herdr's worktree, and its call starts there", async () => {
  const box = await sandbox()
  const main = join(box.dir, 'repo')
  const tree = join(box.dir, 'repo-wt', 'case-14404')
  put(main)
  put(tree)
  put(join(box.dir, 'notes'))
  herdrState(box, main, tree)
  const itemsOf = await items(box)
  const card = itemsOf.find(i => i.key === SESSION)
  assert.ok(card, 'the session has a card')
  // herdr's pane folder is the checkout; the worktree comes along beside it, not in its place.
  expect({ cwd: card.cwd, worktreeCwd: card.worktreeCwd }).toEqual({ cwd: main, worktreeCwd: tree })
  const plain = itemsOf.find(i => i.key === OTHER)
  assert.ok(plain && plain.worktreeCwd === undefined, 'a plain workspace has no worktree on its card')

  // The call of that card: MokuPilot starts in the worktree, and a setup without one is untouched.
  const started: { args: string[]; cwd: string | undefined }[] = []
  const run = (file: string, args: string[], opts: Parameters<NonNullable<CallOptions['run']>>[2]) => {
    assert.equal(file, process.execPath)
    started.push({ args, cwd: typeof opts.cwd === 'string' ? opts.cwd : undefined })
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('spawn'))
    return Object.assign(child, { unref() {} }) as unknown as CallChild
  }
  const call = await startCall(
    { mokupilot: { command: [process.execPath] } },
    { ...(card as Item), transcript: null },
    { platform: 'linux', env: { PATH: '', HOME: box.env.HOME as string }, run },
  )
  assert.equal(call.ok, true)
  expect(started.at(-1)).toEqual({ args: ['call', '--claude-session', SESSION, '--cwd', tree], cwd: tree })

  const plainCall = await startCall(
    { mokupilot: { command: [process.execPath] } },
    { ...(plain as Item), transcript: null },
    { platform: 'linux', env: { PATH: '', HOME: box.env.HOME as string }, run },
  )
  assert.equal(plainCall.ok, true)
  expect(started.at(-1)).toEqual({
    args: ['call', '--claude-session', OTHER, '--cwd', join(box.dir, 'notes')],
    cwd: join(box.dir, 'notes'),
  })
})

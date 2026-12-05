// A card that followed its session to another id (#1118): the board lists the card once, under its
// new key with its chain, and leaves the sessions it was before out of the sleepers, unless one has
// a card of its own again (woken by hand: a fork of the card's past).
import { setDefaultTimeout, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

setDefaultTimeout(30_000)

const stateDir = (box: Sandbox): string => join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
const configDir = (box: Sandbox): string => join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board')

function card(box: Sandbox, key: string, body: Record<string, unknown>): void {
  mkdirSync(join(stateDir(box), 'cards'), { recursive: true })
  writeFileSync(
    join(stateDir(box), 'cards', `${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`),
    JSON.stringify({ key, ...body }),
  )
}

/** herdr's view: one pane, running the moved session under its new id. */
function herdrState(box: Sandbox): void {
  const snapshot = {
    workspaces: [{ workspace_id: 'w1', label: 'Work stuff' }],
    tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
    panes: [
      {
        pane_id: 'w1:p1',
        tab_id: 't1',
        workspace_id: 'w1',
        agent: 'claude',
        agent_session: { value: 's-new' },
        agent_status: 'idle',
        cwd: box.dir,
        terminal_title_stripped: 'Moved',
      },
    ],
  }
  box.state({ 'api snapshot': { result: { snapshot } } })
}

const CHAIN = [
  { provider: 'claude', profile: 'work', session: 's-old', to: 5, card: { profile: 'work' }, askingId: 'toolu_1' },
  { provider: 'claude', profile: 'home', session: 's-new', from: 5, prior: { card: { key: 's-new' } } },
]

async function boardItems(box: Sandbox): Promise<Record<string, unknown>[]> {
  const old = await fakeWake({
    sleeping: [
      { name: 'Before the move', pane: 'w1:p8', session: 's-old', workspace: 'Old', slept_at: '2026-10-21T08:00:00Z' },
      { name: 'Someone else', pane: 'w1:p9', session: 's-other', workspace: 'Old', slept_at: '2026-10-21T08:00:00Z' },
    ],
  })
  const cfg = { language: 'en', wakeUrl: old.url, wake: false }
  mkdirSync(configDir(box), { recursive: true })
  writeFileSync(join(configDir(box), 'config.json'), JSON.stringify(cfg))
  const { url } = await serveBoard(box, cfg)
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

test('the card that moved is listed once with its chain; the session it was before is not a sleeper of its own', async () => {
  const box = await sandbox()
  herdrState(box)
  card(box, 's-new', { name: 'Moved card', chain: CHAIN })
  const items = await boardItems(box)
  assert.deepEqual(items.map(i => i.key).sort(), ['s-new', 's-other'])
  assert.deepEqual(items.find(i => i.key === 's-new')?.chain, [
    { provider: 'claude', profile: 'work', session: 's-old', to: 5 },
    { provider: 'claude', profile: 'home', session: 's-new', from: 5 },
  ])
  assert.equal(items.find(i => i.key === 's-other')?.chain, undefined)
})

test('an earlier session woken by hand has a card of its own, and is listed again', async () => {
  const box = await sandbox()
  herdrState(box)
  card(box, 's-new', { name: 'Moved card', chain: CHAIN })
  card(box, 's-old', { name: 'Woken by hand' })
  const items = await boardItems(box)
  assert.deepEqual(items.map(i => i.key).sort(), ['s-new', 's-old', 's-other'])
  assert.equal(items.find(i => i.key === 's-old')?.chain, undefined)
})

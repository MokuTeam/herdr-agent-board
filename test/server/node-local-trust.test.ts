// A start made on a node itself that stops at Claude's folder-trust dialog (#805): its card has the
// buttons of a start the board made, and on the master they are answered on the node.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { Item, LaunchView } from '../../src/core/types.ts'
import { type FakePane, nodeBoard, nodePair, showPanes } from '../support/node-pair.ts'
import { type Sandbox, until } from '../support/sandbox.ts'
import { trustScreen } from '../support/trust-screen.ts'

const SID = '5d0c6a1e-1111-4222-8333-444455556666'
const pane = (box: Sandbox, id: string, tab: string, more: FakePane = {}): FakePane => ({
  pane_id: id,
  tab_id: tab,
  terminal_id: `term-${id}`,
  agent: 'claude',
  agent_status: 'blocked',
  cwd: box.dir,
  terminal_title_stripped: 'claude',
  ...more,
})
const asking = (box: Sandbox): FakePane[] => [
  pane(box, 'p1', 't1'),
  pane(box, 'p2', 't2'),
  // The user's shell beside it.
  pane(box, 'p3', 't2', { agent: null, agent_status: null }),
  pane(box, 'p4', 't4'),
]
const herdrWith = (box: Sandbox, panes: FakePane[]): void =>
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent read': { text: trustScreen(box.dir) },
    'pane read': { text: trustScreen(box.dir, { selected: 'yes' }) },
    'pane send-keys': { result: null },
    'pane close': { result: null },
    'tab close': { result: null },
    ...Object.fromEntries(panes.map(p => [`pane get ${p.pane_id}`, { result: { pane: p } }])),
  })
/** The card spawn-agent leaves on its pane when a start on a node stops at that dialog. */
const leaveName = (box: Sandbox, id: string, terminal: string, more: Record<string, unknown> = {}): void =>
  writeCardFile(box, `pane-${id}`, { spawnName: 'Atlas worker', spawnTerminal: terminal, ...more })
const writeCardFile = (box: Sandbox, key: string, card: Record<string, unknown>): void => {
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${key}.json`), JSON.stringify({ key, updatedAt: 1, ...card }))
}
const typed = (box: Sandbox): string[] =>
  box
    .calls()
    .map(c => c.join(' '))
    .filter(c => /^(?:pane (?:send-keys|close)|tab close)/.test(c))

test('a session started on a node that asks to trust its folder: its name, Trust and Close on the master, answered there', async () => {
  const name = (box: Sandbox): string => join(box.cards, 'pane-p1.json')
  const pair = await nodePair({
    panes: (_id, box) => asking(box),
    nodeSetup: (_id, box) => {
      // As spawn-agent on the node leaves it when it stops at that dialog.
      leaveName(box, 'p1', 'term-p1')
    },
    masterPanes: box => [pane(box, 'p1', 't1')],
    masterSetup: box => herdrWith(box, [pane(box, 'p1', 't1')]),
  })
  const [node] = pair.nodes
  if (!node) throw new Error('no node')
  herdrWith(node.box, asking(node.box))
  const board = async () => (await (await fetch(`${pair.master.url}/api/board`)).json()) as BoardPayload
  const cardOf = async (id: string, ok: (i: Item | undefined) => boolean): Promise<Item> => {
    const end = Date.now() + 10_000
    for (;;) {
      const item = (await board()).items.find(i => i.device === 'server-1' && i.key.endsWith(id))
      if (ok(item)) return item as Item
      if (Date.now() > end) throw new Error(`${id}: ${JSON.stringify(item)}`)
      await Bun.sleep(30)
    }
  }
  const held = async (id: string): Promise<LaunchView> =>
    (await cardOf(`pane-${id}`, i => !!i?.launch)).launch as LaunchView
  const post = async (id: string, what: string): Promise<{ ok?: boolean; error?: string }> => {
    const res = await fetch(`${pair.master.url}/api/launch/${encodeURIComponent(id)}/${what}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1', origin: pair.master.url },
      body: '{}',
    })
    return (await res.json()) as { ok?: boolean; error?: string }
  }

  const first = await held('p1')
  expect(first).toMatchObject({
    state: 'trust',
    step: 'trust',
    trustTarget: { scope: 'folder', folder: node.box.dir },
    // by this the master knows it for no start of the node's, which would hold its update (nodes/update.ts)
    workspaceId: null,
  })
  expect((await cardOf('pane-p1', () => true)).name).toBe('Atlas worker')
  // In the list too, where the page finds what a button is about.
  const shown = await board()
  expect(shown.launches.find(l => l.id === first.id)?.device).toBe('server-1')
  // The pane of a board that is no node says what it did: asked in its terminal, no launch of it.
  const own = shown.items.find(i => !i.device)
  expect(own).toMatchObject({ key: 'pane-p1', question: 'Claude folder trust dialog' })
  expect(own?.launch ?? null).toBeNull()
  expect(shown.launches.filter(l => !l.device)).toEqual([])
  expect(typed(node.box)).toEqual([])

  expect(await post(first.id, 'trust')).toEqual({ ok: true })
  expect(typed(node.box)).toEqual(['pane send-keys p1 enter'])
  // The Enter did not take, the dialog is still there: after a while its buttons are back, and work.
  const there = async () => (await (await fetch(`${node.url}/api/board`)).json()) as BoardPayload
  const stepThere = async () =>
    ((await there()).items.find(i => i.key === 'pane-p1')?.launch as LaunchView | undefined)?.step
  await until(async () => (await stepThere()) === 'trust', 5000)
  expect(await post(first.id, 'trust')).toEqual({ ok: true })
  // The tab goes when the session is alone in it; beside a pane of the user's only its own pane goes.
  expect(await post((await held('p2')).id, 'close')).toEqual({ ok: true })
  expect(await post((await held('p4')).id, 'close')).toEqual({ ok: true })
  expect(typed(node.box).slice(1)).toEqual(['pane send-keys p1 enter', 'pane close p2', 'tab close t4'])
  expect(typed(pair.master.box)).toEqual([])

  // Up, under an id of its own: a card like any other, by the name asked for, and nothing left under the pane's key.
  herdrWith(node.box, [pane(node.box, 'p1', 't1', { agent_status: 'idle', agent_session: { value: SID } })])
  expect((await cardOf(SID, i => i?.name === 'Atlas worker')).launch ?? null).toBeNull()
  expect((await board()).launches).toEqual([])
  expect(existsSync(name(node.box))).toBe(false)
  expect((await post(first.id, 'trust')).ok).toBe(false)
}, 40_000)

test('the name asked for goes to that session only: not over a name it has, not to another session in the pane', async () => {
  const sid = (n: number): string => `5d0c6a1e-0000-4222-8333-00000000000${n}`
  const up = (box: Sandbox, n: number, more: FakePane = {}): FakePane =>
    pane(box, `p${n}`, `t${n}`, { agent_status: 'idle', agent_session: { value: sid(n) }, ...more })
  const node = await nodeBoard(
    'server-1',
    undefined,
    box => [
      // Answered while the board was down.
      up(box, 1),
      // Named by the user since.
      up(box, 2),
      // herdr gave the pane's id out again.
      up(box, 3, { terminal_id: 'term-new' }),
      // Claude ended at the dialog: the shell is left.
      pane(box, 'p4', 't4', { agent: null, agent_status: null }),
      // Answered, and no id yet.
      pane(box, 'p5', 't5', { agent_status: 'working' }),
      // A Codex this board started, prompted after a restart: what its launch left goes too (#1506).
      up(box, 6, { agent: 'codex' }),
    ],
    () => ({ refreshSec: 1 }),
    box => {
      for (const id of ['p1', 'p2', 'p3', 'p4', 'p5']) leaveName(box, id, `term-${id}`)
      writeCardFile(box, sid(2), { name: 'Mine' })
      writeCardFile(box, 'pane-p6', {
        category: 'other',
        spawnName: 'Codex job',
        spawnTerminal: 'term-p6',
        spawnAgent: 'codex',
      })
    },
  )
  const names = async (): Promise<Record<string, string>> => {
    const board = (await (await fetch(`${node.url}/api/board`)).json()) as BoardPayload
    return Object.fromEntries(board.items.map(i => [i.key, i.name]))
  }
  const left = (): string[] =>
    readdirSync(node.box.cards)
      .filter(n => n.startsWith('pane-'))
      .sort()
  await until(async () => (await names())[sid(1)] === 'Atlas worker', 10_000)
  expect(await names()).toEqual({
    [sid(1)]: 'Atlas worker',
    [sid(2)]: 'Mine',
    [sid(3)]: 'claude',
    'pane-p5': 'Atlas worker',
    [sid(6)]: 'Codex job',
  })
  expect(left()).toEqual(['pane-p5.json'])
  // The next Claude in the pane of the one that ended is another session.
  showPanes(node.box, [up(node.box, 4), up(node.box, 5)])
  await until(async () => (await names())[sid(5)] === 'Atlas worker', 10_000)
  expect((await names())[sid(4)]).toBe('claude')
  expect(left()).toEqual([])
}, 40_000)

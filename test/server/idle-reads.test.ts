// What a refresh of the web board reads while nobody writes (#1450): not every card, archive record and
// reminder there is, again. And what somebody did write, or herdr says, is on the board at the next one.
import { expect, test } from 'bun:test'
import { updateArchived } from '../../src/adapters/archive-store.ts'
import { writeCard } from '../../src/adapters/cards.ts'
import { addEntry, removeEntry } from '../../src/adapters/schedule-store.ts'
import type { ArchiveRecord } from '../../src/core/archive.ts'
import { serveBoard } from '../support/board-server.ts'
import { enterSandbox, type Sandbox, sandbox, until } from '../support/sandbox.ts'

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const HERE = 30
const GONE = 200

const herdrSays = (box: Sandbox, status: (n: number) => string): void =>
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          panes: Array.from({ length: HERE }, (_, n) => ({
            pane_id: `w1:p${n}`,
            terminal_id: `t${n}`,
            agent: 'claude',
            agent_session: { value: id(n) },
            agent_status: status(n),
          })),
          tabs: [],
          workspaces: [],
        },
      },
    },
  })

/** A board with HERE idle sessions, GONE cards of ones that are gone, half of them in the archive, and reminders. */
async function idleBoard() {
  const box = await sandbox()
  enterSandbox(box)
  herdrSays(box, () => 'idle')
  for (let n = 0; n < HERE + GONE; n++) writeCard(id(n), { doing: 'before', category: 'other' })
  for (let n = HERE; n < HERE + GONE / 2; n++)
    updateArchived(
      id(n),
      () => ({ key: id(n), session: id(n), state: 'archived', archivedAt: n, held: [] }) as unknown as ArchiveRecord,
    )
  for (let n = 0; n < 20; n++) addEntry({ key: id(n), text: 'later', next: Date.now() + 1e8 })
  const { url, proc } = await serveBoard(box, { decisions: true, threads: true }, { TEST_COUNT_PARSES: '1' })
  /** One refresh; how many JSON texts the board has parsed since it started. */
  const refresh = async (): Promise<number> => {
    const from = proc.messages.length
    proc.send('refresh')
    const done = () => proc.messages.slice(from).find(m => (m as { refreshed?: boolean }).refreshed)
    await until(() => !!done(), 10_000)
    return (done() as { parsed: number }).parsed
  }
  const board = async () =>
    (await (await fetch(`${url}/api/board`)).json()) as {
      items: { key: string; doing: string; status: string }[]
      schedules: { id: string; text: string }[]
      lastSuccessfulRefreshAt: number
    }
  const item = async (n: number) => (await board()).items.find(i => i.key === id(n))
  return { box, refresh, board, item }
}

test('a refresh of an idle board parses fewer files than it has sessions', async () => {
  const { refresh, board } = await idleBoard()
  await Bun.sleep(200) // the files' times are past what a disk's clock can blur
  await refresh()
  const from = await refresh()
  let to = from
  for (let i = 0; i < 10; i++) to = await refresh()
  expect((to - from) / 10).toBeLessThan(HERE)
  const shown = await board()
  expect(shown.items).toHaveLength(HERE)
  // Nothing on the board changed, and it still says when it was last looked at.
  expect(Date.now() - shown.lastSuccessfulRefreshAt).toBeLessThan(5000)
}, 60_000)

test('a card, a reminder and a status changed since the last refresh are on the board after the next', async () => {
  const { box, refresh, board, item } = await idleBoard()
  await refresh()
  expect(await item(3)).toMatchObject({ doing: 'before', status: 'idle' })
  for (let i = 0; i < 5; i++) {
    writeCard(id(3), { doing: `step ${i}` })
    const e = addEntry({ key: id(4), text: `ping ${i}`, next: Date.now() + 1e8 })
    herdrSays(box, n => (n === 5 && i % 2 === 0 ? 'working' : 'idle'))
    await refresh()
    expect((await item(3))?.doing).toBe(`step ${i}`)
    expect((await item(5))?.status).toBe(i % 2 === 0 ? 'working' : 'idle')
    expect((await board()).schedules.filter(s => s.text.startsWith('ping')).map(s => s.id)).toEqual([e.id])
    removeEntry(e.id)
  }
  // Nobody asks for a refresh here: the folder's watcher does.
  writeCard(id(3), { doing: 'on its own' })
  await until(async () => (await item(3))?.doing === 'on its own', 10_000)
}, 60_000)

// A node's thread turn told while the node's board restarts on an update (#1398): kept by the hook,
// handed over by the board that starts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callBoard, type NodeCall } from '../../src/entrypoints/node-call.ts'
import { threadTurn } from '../../src/entrypoints/thread-turn-hook.ts'
import { sendKeptTurns } from '../../src/services/node/kept-turns.ts'

let dir = ''
let was: string | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kept-turns-'))
  was = process.env.LOCALAPPDATA
  process.env.LOCALAPPDATA = dir
})
afterEach(() => {
  if (was === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = was
  rmSync(dir, { recursive: true, force: true })
})

/** A port nothing listens on: the board is down. */
function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = s.port as number
  s.stop(true)
  return port
}

const node = (port: number) => ({ node: { id: 'server-1', port: 12423 }, port })

/** The node's board as it takes calls. */
function board(): { port: number; got: NodeCall[]; stop(): void } {
  const got: NodeCall[] = []
  const s = Bun.serve({
    port: 0,
    fetch: async req => {
      got.push((await req.json()) as NodeCall)
      return Response.json({ state: 'kept', id: 'x' })
    },
  })
  return { port: s.port as number, got, stop: () => s.stop(true) }
}

async function handOver(now?: number): Promise<NodeCall[]> {
  const b = board()
  await sendKeptTurns(callBoard(b.port), now)
  b.stop()
  return b.got
}

describe("a node's turn while its board is down", () => {
  test('is kept and handed over, oldest first, the newest of each per session, once', async () => {
    const down = node(freePort())
    await threadTurn(down, 's-1', 'start', 'p1', 1000)
    await threadTurn(down, 's-1', 'stop', 'p1', 2000)
    await threadTurn(down, 's-2', 'stop', 'p2', 1500)
    await threadTurn(down, 's-1', 'stop', 'p1', 3000)
    const got = await handOver(4000)
    expect(got.map(c => [c.session, c.argv[1], c.argv[2]])).toEqual([
      ['s-1', 'start', '1000'],
      ['s-2', 'stop', '1500'],
      ['s-1', 'stop', '3000'],
    ])
    expect(await handOver(4000)).toEqual([])
  })

  test('stays when the board is still down, and goes unsent after a day', async () => {
    await threadTurn(node(freePort()), 's-1', 'stop', 'p1', 1000)
    await sendKeptTurns(callBoard(freePort()), 2000)
    expect(await handOver(2000)).toHaveLength(1)
    await threadTurn(node(freePort()), 's-1', 'stop', 'p1', 1000)
    expect(await handOver(1000 + 25 * 60 * 60_000)).toEqual([])
    expect(await handOver(2000)).toEqual([])
  })

  test('a board that takes it keeps nothing', async () => {
    const b = board()
    await threadTurn(node(b.port), 's-1', 'stop', 'p1', 1000)
    b.stop()
    expect(b.got).toHaveLength(1)
    expect(await handOver(2000)).toEqual([])
  })
})

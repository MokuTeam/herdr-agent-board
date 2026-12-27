// #1687 A real node link and both HTTP MCP runners. Only fixture inbox files, no Team connection.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { forwardNodeCall } from '../../src/entrypoints/node-call.ts'
import { boardConfig, tool } from '../support/mcp-client.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000001`
const latest = '最後 · 100% C:\\two words\\файл'

async function setup(size = 120, topic?: string) {
  const team = { hub: 'ws://127.0.0.1:1', name: 'Board fixture' }
  const peer = 'B'.repeat(43)
  const scope = topic ? peer : 'team'
  const key = `${scope}/${topic ?? 'general'}`
  const pair = await nodePair({
    masterCfg: { team },
    masterSetup(box) {
      const dir = stateFolder(box)
      mkdirSync(dir, { recursive: true })
      const put = (name: string, data: object) =>
        writeFileSync(join(dir, `team-${name}.json`), JSON.stringify({ v: 1, ...data }))
      put('threads', { threads: { [key]: { scope, id: topic ?? 'general', lastAt: 12345 } } })
      if (topic) {
        const draft = { id: id(500), to: peer, thread: { id: topic }, text: 'waiting', createdAt: 900 }
        put('drafts', { drafts: { [draft.id]: draft } })
      }
      put('reads', { since: 10, threads: {} })
      const block = `${'б'.repeat(145)}\n`.repeat(22)
      const messages = Array.from({ length: size }, (_, i) => ({
        id: id(i),
        thread: key,
        from: peer,
        receivedAt: 1000 - i,
        ts: new Date(1000 + i).toISOString(),
        text: i === size - 1 ? latest : `line ${i}\n${block}`,
      }))
      put('inbox', { peers: { [peer]: messages } })
    },
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  boardConfig(node.box, node.url, { node: { id: node.id, port: node.doorPort, workRoot: node.box.dir } })
  boardConfig(pair.master.box, pair.master.url, { team })
  const run = async (board: typeof pair.master, ...args: string[]) => {
    const r = await board.box.run('cli', {
      args,
      env: { CLAUDE_CODE_SESSION_ID: 's-server-1' },
    }).exited
    expect(r.code, r.stderr).toBe(0)
    return r.stdout
  }
  const cli = (board: typeof pair.master, ...args: string[]) =>
    run(board, 'team', 'thread', topic ? key : 'team', ...args)
  return { node, master: pair.master, cli, run }
}

test('#1687 --last keeps the newest message before an older waiting draft and more reopens the topic', async () => {
  const { node, master, cli, run } = await setup(2, id(300))
  const tail = JSON.parse(await cli(node, '--last', '1', '--json'))
  expect(tail.lines.map((l: { text: string }) => l.text)).toEqual([latest, 'waiting'])
  expect(tail.omitted).toBe(1)
  const inbox = JSON.parse(await run(node, 'team', 'inbox', '--json'))
  const ref = inbox.threads[0].ref
  expect(ref).toBe('00000300')
  expect(tail.more).toBe(`board team thread --json ${ref}`)
  const full = JSON.parse(await run(master, ...tail.more.split(' ').slice(1)))
  expect(full.key).toBe(tail.key)
  expect(full.lines.map((l: { dir: string }) => l.dir)).toEqual(['in', 'in', 'draft'])
  expect(full.lines.slice(1)).toEqual(tail.lines)
  const mcp = await tool(node.url, 'team', { op: 'thread', thread: ref, last: 1, json: true }, { 'x-board-pane': 'p1' })
  expect(mcp.error, mcp.text).toBe(false)
  expect(JSON.parse(mcp.text)).toEqual(tail)
  const text = await cli(node, '--last', '1')
  expect(text.split('\n')[0]).toContain(`board team thread ${ref})`)
  expect(text).toContain(latest)
  expect(text.indexOf('waiting')).toBeGreaterThan(text.indexOf(latest))
}, 30000)

test('#1687 a short thread on a node prints exactly as on the main board', async () => {
  const { node, master, cli } = await setup(2)
  for (const flags of [[], ['--json']]) {
    const full = await cli(master, ...flags)
    expect(await cli(node, ...flags)).toBe(full)
    expect(full).toContain('最後 · 100%')
  }
}, 30000)

test('#1687 node keeps whole messages and valid JSON, terminal on the main board stays whole', async () => {
  const { node, master, cli } = await setup()
  const full = await cli(master)
  expect(full.includes('line 0\n') && full.includes(latest)).toBe(true)
  const terminal = await cli(master, '--json')
  expect(terminal.trim().split('\n').length).toBe(1)
  const all = JSON.parse(terminal)
  expect(all.lines).toHaveLength(120)
  const json = await cli(node, '--json')
  expect(JSON.parse(json)).toEqual(all)
  expect(json.split('\n').length).toBeGreaterThan(119)
  const view = await cli(node, '--read')
  expect(view.includes(latest)).toBe(true)
  expect(view.split('\n')[0]).toContain('board team thread team')
  expect(view.includes('not marked read')).toBe(true)
  const sliced = JSON.parse(await cli(node, '--last', '1', '--since', '00000117', '--read', '--json'))
  expect(sliced.lines.map((l: { id: string }) => l.id)).toEqual([id(118), id(119)])
  expect(sliced).toMatchObject({ read: true, omitted: 118, unreadOmitted: 118 })
  expect((await cli(node, '--last', '1')).includes('line 118')).toBe(false)
  expect((await cli(node, '--read')).trimEnd().endsWith('(marked read)')).toBe(true)
}, 30000)

test('#1687 MCP on the main board and the node stays within the runner limit', async () => {
  const { node, master } = await setup()
  for (const board of [master, node]) {
    const read = (args: object) =>
      tool(board.url, 'team', { op: 'thread', thread: 'team', ...args }, { 'x-board-pane': 'p1' })
    const text = await read({})
    expect(text.error, text.text.slice(0, 200)).toBe(false)
    expect(text.text.includes(latest)).toBe(true)
    const data = JSON.parse((await read({ json: true, read: true })).text)
    expect(data.read).toBe(false)
    expect(data.unreadOmitted).toBe(data.omitted)
    expect(data.notRead).toContain('unread')
    expect(data.lines.at(-1).text).toBe(latest)
    expect(data.omitted + data.lines.length).toBe(120)
    expect(data.more).toContain('board team thread --json team')
    expect(JSON.parse((await read({ json: true, last: 1 })).text).lines).toHaveLength(1)
    expect((await read({ since: 'deadbeef' })).error).toBe(true)
  }
}, 30000)

test('#1687 new node explains an older board refusing --last', async () => {
  const err: string[] = []
  const code = await forwardNodeCall({
    cmd: 'team',
    argv: ['thread', 'team', '--last', '1'],
    session: 'pane-p1',
    port: 0,
    err: s => err.push(s),
    call: async () => ({
      state: 'answered',
      code: 1,
      out: [],
      err: ['usage: board team post ... | board team thread <thread> [--json] [--read] | board team drafts'],
    }),
  })
  expect(code).toBe(1)
  expect(err.join(' ')).toMatch(/--last.*update/i)
})

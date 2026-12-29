// A closed profile's session on a paired computer (#1642), end to end: the main board and a node as
// two web boards, the card taken over through nodePart, the schedule typing into the node, and the
// session's own hook and `board send` there.
import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLOSED_THREAD_STOP } from '../../src/core/notices.ts'
import { promptOf } from '../../src/core/schedule-rules.ts'
import { EVENT_FROM } from '../../src/core/work-threads.ts'
import { nodePair } from '../support/node-pair.ts'
import { registerClaude, root, type Sandbox, until } from '../support/sandbox.ts'
import { card, twoProfiles } from '../support/sleeper-fixtures.ts'
import { stateFolder } from '../support/tunnel-board.ts'

setDefaultTimeout(60_000)

const CLOSED = '3e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b'
const PLAIN = '4f5a6b7c-8d9e-4f0a-9b1c-2d3e4f5a6b7c'
const SENDER = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e'
const MARK = 'zq7mark'

const pane = (id: string, session: string, name: string, cwd: string) => ({
  pane_id: id,
  agent: 'claude',
  agent_session: { value: session },
  agent_status: 'idle',
  terminal_title_stripped: name,
  cwd,
})

/** The herdr of a computer whose pane takes a typed prompt. */
function herdr(box: Sandbox, panes: ReturnType<typeof pane>[], at: number): void {
  const one = panes[at] as ReturnType<typeof pane>
  box.state({
    'api snapshot': { result: { snapshot: { panes, tabs: [], workspaces: [] } } },
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: one.agent_session } } },
    'agent read': { text: `${'─'.repeat(40)}\n❯ \n${'─'.repeat(40)}\n  ? for shortcuts` },
    'agent prompt': { result: {} },
  })
}

const typed = (box: Sandbox): string[] =>
  box
    .calls()
    .filter(c => c[0] === 'agent' && c[1] === 'prompt')
    .map(c => c[3] as string)

function schedule(box: Sandbox, key: string): void {
  const dir = join(stateFolder(box), 'schedule')
  mkdirSync(dir, { recursive: true })
  const id = Math.random().toString(16).slice(2, 8).padEnd(6, '0')
  const now = Date.now()
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      key,
      text: 'please look',
      next: now - 1000,
      at: now - 1000,
      created: now,
      by: 'agent',
      from: { key: SENDER, name: `${MARK}name` },
      replyBy: 'board',
      replyTo: `${MARK}name`,
    }),
  )
}

test('#1642 a closed session of a node is written to and answers by the address; its neighbour is as ever', async () => {
  let work = ''
  let own = ''
  let list: object[] = []
  const pair = await nodePair({
    nodeSetup: (_id, box) => {
      const p = twoProfiles(box)
      work = p.work
      own = p.own
      list = p.list.map(x => ({ ...x, ...(x.id === 'work' && { closed: true }) }))
      mkdirSync(box.cards, { recursive: true })
      writeFileSync(join(box.cards, `${CLOSED}.json`), JSON.stringify({ key: CLOSED, profileDir: work }))
      // The neighbour's card says no profile: its transcript in the open one does.
      writeFileSync(join(box.cards, `${PLAIN}.json`), JSON.stringify({ key: PLAIN }))
      mkdirSync(join(own, 'projects', 'p'), { recursive: true })
      writeFileSync(join(own, 'projects', 'p', `${PLAIN}.jsonl`), '')
    },
    nodeCfg: () => ({ profiles: list }),
    panes: (_id, box) => [pane('p1', CLOSED, 'Mine', box.dir), pane('p2', PLAIN, 'Plain', box.dir)],
    masterPanes: box => [pane('m1', SENDER, `${MARK}name`, box.dir)],
    masterCfg: { scheduleTickSec: 0.2 },
  })
  const [node] = pair.nodes
  if (!node) throw new Error('no node')
  const mine = `@server-1:${CLOSED}`
  await pair.waitDevice('server-1', d => d.link?.state === 'online' && d.payloadAt !== null, 15_000)
  // The card as the main board has it: taken over through nodePart, closed with it.
  await until(async () => {
    const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      items: { key: string; closed?: boolean }[]
    }
    return b.items.some(i => i.key === mine && i.closed === true)
  }, 15_000)
  const panes = [pane('p1', CLOSED, 'Mine', node.box.dir), pane('p2', PLAIN, 'Plain', node.box.dir)]

  herdr(node.box, panes, 0)
  schedule(pair.master.box, mine)
  await until(() => typed(node.box).length === 1, 20_000)
  const line = typed(node.box)[0] as string
  expect(line).toContain('please look')
  expect(line).not.toContain(MARK)
  const address = line.match(/reply-[0-9a-f]{16}/)?.[0] as string
  expect(address).toBeDefined()

  const run = async (file: string, args: string[], dir: string, session: string, input?: object) => {
    const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints', file), ...args], {
      cwd: node.box.dir,
      env: {
        ...node.box.env,
        ...pair.env,
        CLAUDE_CONFIG_DIR: dir,
        CLAUDE_CODE_SESSION_ID: session,
        HERDR_ENV: '1',
        HERDR_PANE_ID: 'p1',
      },
      stdin: input ? new Blob([JSON.stringify(input)]) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    return { code: await proc.exited, text: `${out}${err}` }
  }
  // The node's own config.json, which its hook and command read.
  const config = join(node.box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, 'config.json'),
    JSON.stringify({
      language: 'en',
      wakeUrl: null,
      port: Number(new URL(node.url).port),
      node: { id: 'server-1', port: node.doorPort },
      profiles: list,
    }),
  )
  registerClaude(work, CLOSED)
  const start = { hook_event_name: 'SessionStart', session_id: CLOSED, cwd: node.box.dir, source: 'startup' }
  const brief = await run('hook.ts', [], work, CLOSED, start)
  expect(brief.text).toContain("This session's profile is closed")
  expect(brief.text).not.toContain(MARK)
  const answer = await run('cli.ts', ['send', address, 'done'], work, CLOSED)
  expect(answer.code, answer.text).toBe(0)
  expect(answer.text).not.toContain(MARK)
  await until(
    () => typed(pair.master.box).some(t => t.includes('done')) || scheduledFor(pair.master.box, SENDER),
    20_000,
  )

  // The ordinary session beside it: the line with its sender's name, as without any of this.
  herdr(node.box, panes, 1)
  schedule(pair.master.box, `@server-1:${PLAIN}`)
  await until(() => typed(node.box).length === 2, 20_000)
  expect(typed(node.box)[1]).toContain(`${MARK}name`)
  expect(typed(node.box)[1]).not.toContain('reply-')
})

/** Something for `key` waits in, or went out of, a board's schedule. */
function scheduledFor(box: Sandbox, key: string): boolean {
  const dir = join(stateFolder(box), 'schedule')
  return readdirSync(dir).some(f => readFileSync(join(dir, f), 'utf8').includes(key))
}

test('#1715 a closed node receives fresh and previously refused thread-stop notices once each', async () => {
  let profiles: object[] = []
  const panes = (box: Sandbox) => [pane('p1', CLOSED, 'Mine', box.dir)]
  const pair = await nodePair({
    nodeSetup: (_id, box) => {
      const p = twoProfiles(box)
      profiles = p.list.map(x => ({ ...x, closed: x.dir === p.work }))
      card(box, p.work, CLOSED)
    },
    nodeCfg: () => ({ profiles }),
    panes: (_id, box) => panes(box),
    masterPanes: () => [],
    masterCfg: { scheduleTickSec: 0.2 },
  })
  const [node] = pair.nodes
  if (!node) throw new Error('no node')
  const key = `@${node.id}:${CLOSED}`
  await until(async () => {
    const board = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
      items: { key: string; closed?: boolean }[]
    }
    return board.items.some(i => i.key === key && i.closed)
  }, 15_000)
  herdr(node.box, panes(node.box), 0)
  const dir = join(stateFolder(pair.master.box), 'schedule')
  mkdirSync(dir, { recursive: true })
  const text = 'sprout-7 still doing, no report this turn.'
  const next = Date.now() - 2000
  const send = async (requestId: string, text: string) => {
    const result = await fetch(`${node.url}/api/session/${CLOSED}/message`, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ session: CLOSED, requestId, text }),
    })
    return (await result.json()) as { code: string; error: string }
  }
  // An old master signed this run with the board's actual thread sender. The node still refuses it.
  const refusal = await send(`abc001-${next}`, `[board reminder from threads] ${text}`)
  expect(refusal.code).toBe('closed')
  // A session with the board sender's display name cannot send the same words through the node.
  const copy = promptOf(
    {
      id: 'abc003',
      key,
      next,
      by: 'agent',
      from: { key: SENDER, name: EVENT_FROM.name },
      text: CLOSED_THREAD_STOP,
    },
    next,
  )
  expect((await send('abc003', copy)).code).toBe('closed')
  expect(typed(node.box)).toEqual([])
  const notice = '[board reminder] A thread is still in progress. No report this turn.'
  for (const id of ['abc001', 'abc002']) {
    const file = join(dir, `${id}.json`)
    const prior = id === 'abc001' ? { pendingSince: next, tried: next, waited: 1000, why: refusal.error } : {}
    writeFileSync(
      file,
      JSON.stringify({
        id,
        key,
        at: next,
        next,
        created: next,
        idle: true,
        noWake: true,
        by: 'thread-stop',
        from: EVENT_FROM,
        text,
        ...prior,
      }),
    )
    const requests = () =>
      node.proxy.received
        .filter(r => r.request.endsWith('/message'))
        .map(r => JSON.parse(r.body))
        .filter(r => r.requestId === `${id}-${next}`)
    await until(() => requests().length, 15000)
    expect(requests()[0].text).toBe(notice)
    await until(() => !existsSync(file), 15000)
  }
  expect(typed(node.box)).toEqual([notice, notice])
})

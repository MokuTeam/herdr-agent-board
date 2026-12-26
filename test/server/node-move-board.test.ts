// A session moved to another device and back (#616, `board move --device`): a master and its node as
// sandbox boards (test/support/node-pair.ts), each with its fake herdr, and a real git remote reached
// over a fake ssh (a script that runs git's own upload-pack against a bare repository of the test),
// so the checkout's address is the plain `example.com/anna/atlas` a node names its clone by. The
// session sleeps on the master in a clean pushed checkout of branch feature-x. `board move` takes it
// to server-1: the node clones the repository, makes a worktree for the branch, takes the
// conversation (transcript, side folder, file history) into its profile under the new folder and
// resumes it there; its reminder goes with it; the master's card is marked moved and leaves the
// board. Then POST /api/move takes it back: the master's own checkout is fetched and the session
// resumed in it, the node's card marked moved in turn. A checkout with changes is refused first,
// with the reason, and nothing is put to sleep, copied or started.
import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { addOwnerService, setAnswerGrant } from '../../src/adapters/owner-services.ts'
import { addEntry, listEntries } from '../../src/adapters/schedule-store.ts'
import { noteAnswer, noteAsk, serviceAnswer } from '../../src/adapters/service-answers.ts'
import { DECISIONS_FROM } from '../../src/core/decisions.ts'
import type { Item } from '../../src/core/types.ts'
import { serveBoard } from '../support/board-server.ts'
import { nodePair, type Pair } from '../support/node-pair.ts'
import type { Sandbox } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const S = '0f8fad5b-d9cb-469f-a165-70867728950e'
const URL_ = 'ssh://git@example.com/anna/atlas.git'
const scratch = mkdtempSync(join(tmpdir(), 'board-move-git-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** git's ssh for every board and for this test: the command git asks the remote to run, run here on the bare repositories. */
const SSH = join(scratch, 'fake-ssh.sh')
writeFileSync(
  SSH,
  [
    '#!/bin/sh',
    'for last; do :; done',
    `cmd=$(printf '%s' "$last" | sed "s#'/#'$FAKE_GIT_ROOT/#")`,
    'exec sh -c "$cmd"',
    '',
  ].join('\n'),
)
/** The boards' PATH: Bun as the sandbox has it, and git, sh and sed for the clone over the fake ssh. */
const PATH = [
  ...new Set([process.execPath, ...['git', 'sh', 'sed'].map(p => Bun.which(p) as string)].map(p => dirname(p))),
].join(delimiter)
const GIT_ENV = {
  PATH,
  GIT_SSH_COMMAND: `sh '${SSH.replace(/\\/g, '/')}'`,
  FAKE_GIT_ROOT: join(scratch, 'remote').replace(/\\/g, '/'),
  GIT_AUTHOR_NAME: 'Anna',
  GIT_AUTHOR_EMAIL: 'anna@example.com',
  GIT_COMMITTER_NAME: 'Anna',
  GIT_COMMITTER_EMAIL: 'anna@example.com',
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd, env: { ...process.env, ...GIT_ENV } })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

// The remote: anna/atlas with main and feature-x, which has a web/ folder.
const bare = join(scratch, 'remote', 'anna', 'atlas.git')
mkdirSync(bare, { recursive: true })
git(bare, 'init', '--bare', '--quiet', '-b', 'main')
const seed = join(scratch, 'seed')
mkdirSync(join(seed, 'web'), { recursive: true })
git(seed, 'init', '--quiet', '-b', 'main')
writeFileSync(join(seed, 'README.md'), 'atlas\n')
writeFileSync(join(seed, '.gitignore'), 'node_modules/\n')
git(seed, 'add', '.')
git(seed, 'commit', '--quiet', '-m', 'first')
git(seed, 'checkout', '--quiet', '-b', 'feature-x')
writeFileSync(join(seed, 'web', 'index.ts'), 'export {}\n')
git(seed, 'add', '.')
git(seed, 'commit', '--quiet', '-m', 'web')
git(seed, 'remote', 'add', 'origin', URL_)
git(seed, 'push', '--quiet', 'origin', 'main', 'feature-x')

const home = (box: Sandbox): string => box.env.HOME as string
const projectDir = (box: Sandbox, cwd: string): string =>
  join(home(box), '.claude', 'projects', cwd.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-'))
const configPath = (box: Sandbox): string =>
  join(box.env.APPDATA as string, 'herdr', 'plugins', 'config', 'agent-board', 'config.json')
const entryFile = (box: Sandbox, id: string): string => join(stateFolder(box), 'schedule', `${id}.json`)
const cardOf = (box: Sandbox): Record<string, unknown> => JSON.parse(readFileSync(join(box.cards, `${S}.json`), 'utf8'))
const calls = (box: Sandbox): string[] => box.calls().map(a => a.join(' '))

/** A fake herdr-wake that lists S asleep, its pane closed, while `asleep()` says so; `wakes`: what a board asked it to wake. */
async function fakeWake(
  cwd: () => string,
  asleep: () => boolean,
): Promise<{ url: string; wakes: string[]; close(): void }> {
  const wakes: string[] = []
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'POST' && req.url?.startsWith('/wake')) wakes.push(req.url)
    const s = {
      session: S,
      pane: '',
      name: 'Atlas',
      workspace: 'Personal',
      cwd: cwd(),
      slept_at: new Date().toISOString(),
    }
    res.end(JSON.stringify(req.url?.startsWith('/sleeping') ? (asleep() ? [s] : []) : {}))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, wakes, close: () => server.close() }
}

/**
 * herdr ready to resume `session` in a new tab of workspace wP "Personal", where Claude comes up idle in wP:p9;
 * `tabs` false: it makes no tab. `up` false: Claude is not up in it yet.
 */
function resumable(box: Sandbox, cwd: string, session = S, tabs = true, up = true): void {
  const fresh = {
    pane_id: 'wP:p9',
    tab_id: 'wP:t9',
    workspace_id: 'wP',
    agent: 'claude',
    agent_session: { value: session },
    agent_status: 'idle',
    cwd,
  }
  const shell = { pane_id: 'wP:p9', tab_id: 'wP:t9', workspace_id: 'wP', terminal_id: 'term-9', cwd }
  const workspaces = [{ workspace_id: 'wP', label: 'Personal' }]
  box.state({
    'api snapshot': { result: { snapshot: { panes: [shell], tabs: [], workspaces } } },
    'workspace list': { result: { workspaces } },
    ...(tabs && {
      'tab create': { result: { tab: { tab_id: 'wP:t9' }, root_pane: { pane_id: 'wP:p9', terminal_id: 'term-9' } } },
    }),
    'pane run': { result: null },
    'pane get': {
      seq: [{ result: { pane: { ...fresh, agent: null } } }, ...(up ? [{ result: { pane: fresh } }] : [])],
    },
    'pane list': { result: { panes: [shell] } },
    // Claude's empty input box: a resume that herdr calls idle waits for it (#1295).
    'pane read': { text: `${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}` },
    'agent list': { result: { agents: [] } },
    'agent rename': { result: null },
    'agent get': { result: { agent: null } },
  })
}

/** `ok` comes true within 10 s, `poke` (a refresh asked of a board) before each look. */
async function waitFor(ok: () => Promise<boolean>, poke: () => void): Promise<void> {
  for (const end = Date.now() + 10_000; ; ) {
    poke()
    if (await ok()) return
    if (Date.now() > end) throw new Error('never came to that')
    await Bun.sleep(100)
  }
}

const post = async (url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const res = await fetch(`${url}/api/move`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}
const items = async (url: string): Promise<Item[]> =>
  ((await (await fetch(`${url}/api/board`)).json()) as { items: Item[] }).items

/**
 * The pair ready for a move: its nodes linked, S read by the master. A board says `ready` once it listens,
 * and refuses a move (409) until its first look at herdr is done, which a busy machine ends after the link is up.
 */
async function readyToMove(pair: Pair): Promise<void> {
  for (const n of pair.nodes) await pair.waitDevice(n.id, d => d.link?.state === 'online', 10_000)
  await waitFor(
    async () => (await items(pair.master.url)).some(i => i.key === S && i.sleeping),
    () => {},
  )
}

/** A move whose master is stopped under it. One that is answered is not under way: said at once, not waited for. */
const moveCutOff = (url: string): Promise<void> =>
  post(url, { targets: [S], device: 'server-1' }).then(
    r => {
      throw new Error(`the move is not under way: ${JSON.stringify(r.body)}`)
    },
    () => {},
  )

/** Whether the board has noted that a move's reminder went in there: right after its file, and it stays once that fired. */
const tookReminder = (box: Sandbox): boolean => {
  const dir = join(stateFolder(box), 'moves-in')
  return existsSync(dir) && readdirSync(dir).some(f => readFileSync(join(dir, f), 'utf8').includes('"abc123"'))
}

/** The master's checkout of feature-x, S's conversation run in it, its card, and a reminder. */
function masterSession(box: Sandbox): string {
  const cwd = join(box.dir, 'atlas')
  git(box.dir, 'clone', '--quiet', URL_, cwd)
  git(cwd, 'checkout', '--quiet', 'feature-x')
  // It runs in web/ of the checkout: the folder below travels with it.
  const projects = projectDir(box, join(cwd, 'web'))
  mkdirSync(join(projects, S, 'subagents'), { recursive: true })
  const line = {
    type: 'user',
    cwd: join(cwd, 'web'),
    sessionId: S,
    message: { role: 'user', content: 'build the map' },
  }
  writeFileSync(join(projects, `${S}.jsonl`), `${JSON.stringify(line)}\n`)
  writeFileSync(join(projects, S, 'subagents', 'agent-1.jsonl'), '{"sub":1}\n')
  mkdirSync(join(home(box), '.claude', 'file-history', S), { recursive: true })
  writeFileSync(join(home(box), '.claude', 'file-history', S, 'f1@v1'), 'old text\n')
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${S}.json`), JSON.stringify({ key: S, name: 'Atlas', category: 'other' }))
  const entry = {
    id: 'abc123',
    key: S,
    text: 'check the map',
    next: Date.now() + 86_400_000,
    name: 'Atlas',
    by: 'agent',
  }
  mkdirSync(dirname(entryFile(box, 'abc123')), { recursive: true })
  writeFileSync(entryFile(box, 'abc123'), JSON.stringify(entry))
  return cwd
}

async function pairWithSession(
  o: {
    nodeEnv?: (id: string) => Record<string, string>
    masterCfg?: Record<string, unknown>
    startWaitMs?: number
  } = {},
): Promise<{
  pair: Pair
  cwd: string
  /** What each board asked its herdr-wake to wake. */
  masterWakes: string[]
  nodeWakes: string[]
  nodeAsleep: (on: boolean) => void
  close(): void
}> {
  let masterCwd = ''
  let nodeCwd = ''
  let onNode = false
  const masterWake = await fakeWake(
    () => join(masterCwd, 'web'),
    () => true,
  )
  const nodeWake = await fakeWake(
    () => nodeCwd,
    () => onNode,
  )
  const pair = await nodePair({
    env: GIT_ENV,
    masterSetup: box => {
      masterCwd = masterSession(box)
    },
    masterCfg: { wakeUrl: masterWake.url, ...o.masterCfg },
    masterPanes: () => [],
    nodeCfg: () => ({ wakeUrl: nodeWake.url }),
    ...(o.nodeEnv && { nodeEnv: o.nodeEnv }),
    nodeSetup: (_id, box) => {
      mkdirSync(join(home(box), '.claude'), { recursive: true })
      writeFileSync(join(home(box), '.claude', '.credentials.json'), '{}')
    },
    masterEnv: { BOARD_MOVE_START_WAIT_MS: String(o.startWaitMs ?? 20_000) },
  })
  nodeCwd = join(pair.nodes[0]?.box.dir ?? '', 'example.com', 'anna', 'atlas-feature-x', 'web')
  await readyToMove(pair)
  return {
    pair,
    cwd: masterCwd,
    masterWakes: masterWake.wakes,
    nodeWakes: nodeWake.wakes,
    nodeAsleep: on => {
      onNode = on
    },
    close: () => {
      masterWake.close()
      nodeWake.close()
    },
  }
}

test('board move --device takes a sleeping session in a clean pushed checkout to the node, and POST /api/move brings it back', async () => {
  const { pair, cwd, nodeAsleep, close } = await pairWithSession()
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const sub = join(cwd, 'web')
    const nodeWorktree = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    resumable(node.box, join(nodeWorktree, 'web'))
    // config.json on the master's disk: `board move` reads its port there.
    mkdirSync(dirname(configPath(pair.master.box)), { recursive: true })
    writeFileSync(
      configPath(pair.master.box),
      JSON.stringify({ ...pair.masterConfig, port: Number(new URL(pair.master.url).port) }),
    )
    expect((await items(pair.master.url)).find(i => i.key === S)?.sleeping).toBe(true)

    const cli = await pair.master.box.run('cli', { args: ['move', S, '--device', 'server-1'], env: {} }).exited
    expect(cli.stdout).toContain('ok · 1 moved to server-1')
    expect(cli.stdout).toContain(`Atlas: moved to server-1 (@server-1:${S})`)
    expect(cli.stdout).toContain('1 schedule entry moved')

    // On the node: the clone, a worktree on feature-x, the conversation under the new folder, resumed there.
    expect(git(nodeWorktree, 'symbolic-ref', '--short', 'HEAD')).toBe('feature-x')
    const nodeProjects = projectDir(node.box, join(nodeWorktree, 'web'))
    expect(readFileSync(join(nodeProjects, `${S}.jsonl`), 'utf8')).toContain('build the map')
    expect(readFileSync(join(nodeProjects, S, 'subagents', 'agent-1.jsonl'), 'utf8')).toBe('{"sub":1}\n')
    expect(readFileSync(join(home(node.box), '.claude', 'file-history', S, 'f1@v1'), 'utf8')).toBe('old text\n')
    expect(calls(node.box)).toContain(
      `tab create --workspace wP --cwd ${join(nodeWorktree, 'web')} --label Atlas --no-focus`,
    )
    expect(calls(node.box).some(c => c.startsWith('pane run wP:p9') && c.endsWith(`--resume ${S}`))).toBe(true)
    // Its reminder went with it; the master's card is marked and leaves the board.
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(false)
    expect(JSON.parse(readFileSync(entryFile(node.box, 'abc123'), 'utf8'))).toMatchObject({
      key: S,
      text: 'check the map',
    })
    expect(cardOf(pair.master.box).moved).toMatchObject({ to: 'server-1', cwd: sub })
    expect(cardOf(node.box)).toMatchObject({ name: 'Atlas', category: 'other' })
    await waitFor(
      async () => !(await items(pair.master.url)).some(i => i.key === S),
      () => pair.master.proc.send('refresh'),
    )

    // Back: asleep on the node, it comes to the master's own checkout.
    nodeAsleep(true)
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
      () => node.proc.send('refresh'),
    )
    resumable(pair.master.box, sub)
    // The answer to its pack is lost on the way: refused, and called off there, so it can be moved again (#1482).
    // So is a move whose file did not come, with a call-off that the node did not hear at first (#1523).
    for (const cut of ['/api/node/move/out', `/api/node/move/out/${S}/file/`]) {
      let calls = 0
      let calledOff = false
      node.proxy.intercept = async (_method, path, forward) => {
        const off = path === '/api/node/move/out/abort'
        if (!off && (cut.endsWith('/') ? !path.startsWith(cut) : path !== cut)) return null
        if (off && ++calls === 1) return new Response('', { status: 502 })
        const answer = await forward()
        if (off) calledOff = true
        return off ? answer : new Response('', { status: 502 })
      }
      const lost = await post(pair.master.url, { targets: [`@server-1:${S}`], device: 'local' })
      expect((lost.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'refused' })
      await waitFor(
        async () => calledOff,
        () => {},
      )
      node.proxy.intercept = null
      // The master drops the move once it has read the answer.
      await Bun.sleep(200)
    }
    const back = await post(pair.master.url, { targets: [`@server-1:${S}`], device: 'local' })
    expect(back.status).toBe(200)
    const r = (back.body.results as Record<string, unknown>[])[0]
    expect(r).toMatchObject({ result: 'moved', newKey: S, from: 'server-1', to: 'local' })
    expect(calls(pair.master.box).some(c => c.startsWith('pane run wP:p9') && c.endsWith(`--resume ${S}`))).toBe(true)
    expect(cardOf(pair.master.box).moved).toBeUndefined()
    expect(cardOf(node.box).moved).toMatchObject({ to: 'laptop' })
    expect(existsSync(entryFile(node.box, 'abc123'))).toBe(false)
    expect(JSON.parse(readFileSync(entryFile(pair.master.box, 'abc123'), 'utf8'))).toMatchObject({ key: S })
  } finally {
    close()
  }
}, 90_000)

test('a master that stops while the files go frees its session once it is back: held till then, the next reminder wakes it (#1529)', async () => {
  const { pair, masterWakes, close } = await pairWithSession({ masterCfg: { scheduleTickSec: 0.2 } })
  let answer = (): void => {}
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const answered = new Promise<void>(done => (answer = done))
    let copying = false
    node.proxy.intercept = async (_method, path) => {
      if (!path.includes('/move/in/blob/')) return null
      copying = true
      await answered
      return new Response('', { status: 502 })
    }
    const cut = moveCutOff(pair.master.url)
    await waitFor(
      async () => copying,
      () => {},
    )
    const reminder = JSON.parse(readFileSync(entryFile(pair.master.box, 'abc123'), 'utf8'))
    writeFileSync(entryFile(pair.master.box, 'abc123'), JSON.stringify({ ...reminder, next: Date.now() - 1000 }))
    await Bun.sleep(1000)
    expect(masterWakes).toEqual([])
    // It waits as for a session asleep, and says so.
    expect(JSON.parse(readFileSync(entryFile(pair.master.box, 'abc123'), 'utf8'))).toMatchObject({ why: 'asleep' })
    pair.master.proc.kill()
    await Promise.all([pair.master.proc.exited, cut])
    await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    await waitFor(
      async () => masterWakes.length > 0,
      () => {},
    )
    expect(cardOf(pair.master.box).leaving).toBeUndefined()
  } finally {
    answer()
    await close()
  }
}, 60_000)

test('a master that stops with the commit under way keeps its session asleep from the start: a reminder due after the restart does not wake it (#1529)', async () => {
  const { pair, cwd, masterWakes, close } = await pairWithSession({ masterCfg: { scheduleTickSec: 0.2 } })
  let answer = (): void => {}
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'))
    resumable(pair.master.box, join(cwd, 'web'))
    const resumes = (box: Sandbox): number => calls(box).filter(c => c.includes(`--resume ${S}`)).length
    // The node starts the session; the master stops before it hears that, and what came of it takes its time.
    const answered = new Promise<void>(done => (answer = done))
    node.proxy.intercept = async (_method, path, forward) => {
      if (!/\/move\/in\/(commit|outcome)$/.test(path)) return null
      const r = await forward()
      await answered
      return r
    }
    const cut = moveCutOff(pair.master.url)
    await waitFor(
      async () => resumes(node.box) === 1,
      () => {},
    )
    pair.master.proc.kill()
    await Promise.all([pair.master.proc.exited, cut])
    const reminder = JSON.parse(readFileSync(entryFile(pair.master.box, 'abc123'), 'utf8'))
    writeFileSync(entryFile(pair.master.box, 'abc123'), JSON.stringify({ ...reminder, next: Date.now() - 1000 }))

    const back = await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    await Bun.sleep(3000)
    expect(masterWakes).toEqual([])
    expect([resumes(pair.master.box), existsSync(entryFile(pair.master.box, 'abc123'))]).toEqual([0, true])
    await waitFor(
      async () => (await items(back.url)).some(i => i.key === S && i.column === 'ext'),
      () => back.proc.send('refresh'),
    )
    answer()
    await waitFor(
      async () => !!cardOf(pair.master.box).moved,
      () => {},
    )
    expect([resumes(node.box), resumes(pair.master.box), masterWakes]).toEqual([1, 0, []])
    // The source is finished first, then the reminder goes there.
    await waitFor(
      async () => tookReminder(node.box),
      () => {},
    )
  } finally {
    answer()
    await close()
  }
}, 60_000)

test('a commit whose answer is lost never runs the session on both boards: asleep on the master, its card saying why, until the node tells, also after a restart of the master (#1529)', async () => {
  // Whoever waits here waits 0.6 s at most, if its wait counts.
  const { pair, cwd, nodeAsleep, masterWakes, nodeWakes, close } = await pairWithSession({
    masterCfg: { scheduleTickSec: 0.2, scheduleWaitMin: 0.01 },
  })
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'))
    resumable(pair.master.box, join(cwd, 'web'))
    const resumes = (box: Sandbox): number => calls(box).filter(c => c.includes(`--resume ${S}`)).length
    // The node takes the commit and starts the session; neither that nor what came of it is heard.
    let deaf = true
    node.proxy.intercept = async (_method, path, forward) => {
      if (!deaf || !/\/move\/in\/(commit|outcome)$/.test(path)) return null
      await forward()
      return new Response('', { status: 502 })
    }
    const lost = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((lost.body.results as Record<string, unknown>[])[0]).toMatchObject({
      result: 'refused',
      why: expect.stringContaining('it may run there, so it stays asleep on local until server-1 says'),
    })
    await waitFor(
      async () => resumes(node.box) === 1,
      () => {},
    )
    const here = (await items(pair.master.url)).find(i => i.key === S)
    expect(here).toMatchObject({ sleeping: true, column: 'ext', wait: expect.stringContaining('Look at server-1') })

    // Nothing but its owner wakes it here: a reminder that is due waits, a message is refused.
    const reminder = JSON.parse(readFileSync(entryFile(pair.master.box, 'abc123'), 'utf8'))
    writeFileSync(entryFile(pair.master.box, 'abc123'), JSON.stringify({ ...reminder, next: Date.now() - 1000 }))
    const said = await fetch(`${pair.master.url}/api/session/${S}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: 'hi', session: S, requestId: 'r1' }),
    })
    expect(await said.json()).toMatchObject({
      ok: false,
      error: expect.stringContaining('may run there already'),
    })
    await Bun.sleep(1500)
    expect(masterWakes).toEqual([])
    expect([resumes(pair.master.box), existsSync(entryFile(pair.master.box, 'abc123'))]).toEqual([0, true])

    pair.master.proc.kill()
    await pair.master.proc.exited
    const back = await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    await waitFor(
      async () => (await items(back.url)).some(i => i.key === S && i.column === 'ext'),
      () => back.proc.send('refresh'),
    )
    deaf = false
    await waitFor(
      async () => !!cardOf(pair.master.box).moved,
      () => {},
    )
    expect(cardOf(pair.master.box)).toMatchObject({ moved: { to: 'server-1', cwd: join(cwd, 'web') } })
    // Its reminder goes right after the card's mark is written.
    await waitFor(
      async () => tookReminder(node.box) && !existsSync(entryFile(pair.master.box, 'abc123')),
      () => {},
    )
    expect([resumes(node.box), resumes(pair.master.box)]).toEqual([1, 0])

    // Back again, and the node's answer to the last step is lost: it is asked until it is heard.
    nodeAsleep(true)
    await waitFor(
      async () => (await items(back.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
      () => node.proc.send('refresh'),
    )
    let finishes = 0
    let held = (): void => {}
    const first = new Promise<void>(done => (held = done))
    node.proxy.intercept = async (_method, path, forward) => {
      if (!path.endsWith('/finish') || ++finishes > 2) return null
      if (finishes === 1) await first
      if (finishes === 2) await forward()
      return new Response('', { status: 502 })
    }
    const returned = post(back.url, { targets: [`@server-1:${S}`], device: 'local' })
    await waitFor(
      async () => finishes === 1,
      () => {},
    )
    // It runs on the master now and sleeps on the node: a reminder this board holds for it there waits, however long.
    const due = { ...reminder, id: 'def456', key: `@server-1:${S}`, text: 'look at it', next: Date.now() - 1000 }
    writeFileSync(entryFile(pair.master.box, 'def456'), JSON.stringify(due))
    await Bun.sleep(2000)
    expect(JSON.parse(readFileSync(entryFile(pair.master.box, 'def456'), 'utf8'))).toMatchObject({ why: 'asleep' })
    held()
    const home = await returned
    const r = (home.body.results as Record<string, unknown>[])[0]
    expect(r).toMatchObject({
      result: 'moved',
      notes: expect.arrayContaining([expect.stringContaining('do not wake it there')]),
    })
    await waitFor(
      async () => finishes > 2,
      () => {},
    )
    expect(cardOf(node.box).moved).toMatchObject({ to: 'laptop' })
    await Bun.sleep(1000)
    expect([finishes, nodeWakes]).toEqual([3, []])
  } finally {
    close()
  }
}, 90_000)

test('a session whose start failed on the node goes on here, however long the node is not heard, also over a restart of the master (#1582)', async () => {
  const { pair, close } = await pairWithSession({ startWaitMs: 300 })
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'), S, false)
    // The node takes the commit, and nothing of how the start goes is heard.
    let deaf = true
    let asked = 0
    node.proxy.intercept = async (_method, path) => {
      if (!/\/move\/in\/(launch\/.*|outcome)$/.test(path)) return null
      asked++
      return deaf ? new Response('', { status: 502 }) : null
    }
    const moved = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((moved.body.results as Record<string, unknown>[])[0]).toMatchObject({
      result: 'refused',
      why: expect.stringContaining('its start on server-1 has not come up yet: it may run there'),
    })
    pair.master.proc.kill()
    await pair.master.proc.exited
    const before = asked
    await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    await waitFor(
      async () => asked > before + 2,
      () => {},
    )
    expect(cardOf(pair.master.box)).toMatchObject({ leaving: { to: 'server-1' } })
    expect([cardOf(pair.master.box).moved, existsSync(entryFile(pair.master.box, 'abc123'))]).toEqual([undefined, true])
    deaf = false
    const records = join(stateFolder(pair.master.box), 'open-moves')
    await waitFor(
      async () => !readdirSync(records).length,
      () => {},
    )
    expect([cardOf(pair.master.box).moved, cardOf(pair.master.box).leaving]).toEqual([undefined, undefined])
    expect([existsSync(entryFile(pair.master.box, 'abc123')), existsSync(entryFile(node.box, 'abc123'))]).toEqual([
      true,
      false,
    ])
  } finally {
    close()
  }
}, 60_000)

test('while its start waits on the node the source card is not archived, and a start waved off there is seen to its end all the same: its reminder goes there (#1582)', async () => {
  const { pair, close } = await pairWithSession({ startWaitMs: 300 })
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const there = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web')
    resumable(node.box, there, S, true, false)
    const moved = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((moved.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'refused' })
    const ask = (url: string, body: unknown): Promise<Response> =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify(body),
      })
    const archived = await ask(`${pair.master.url}/api/archive`, { op: 'archive', keys: [S] })
    expect(await archived.json()).toMatchObject({ ok: false, failed: [{ key: S, why: 'archive.why.leaving' }] })
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(true)
    // The page knows it too: no Archive on its card, and a tidy-up leaves it.
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === S && i.movingTo === 'server-1'),
      () => pair.master.proc.send('refresh'),
    )

    const shown = (await (await fetch(`${node.url}/api/board`)).json()) as { launches: { id: string }[] }
    expect(shown.launches.length).toBe(1)
    expect((await ask(`${node.url}/api/launch/${shown.launches[0]?.id}/dismiss`, {})).status).toBe(200)
    await Bun.sleep(500)
    expect(cardOf(pair.master.box).moved).toBeUndefined()
    resumable(node.box, there)
    await waitFor(
      async () => !!cardOf(pair.master.box).moved && tookReminder(node.box),
      () => {},
    )
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(false)
  } finally {
    close()
  }
}, 60_000)

test("a session's reminder that the node did not take, or did not say so, is asked for until it has: gone from the master at once, it fires on the node only and once, also over a restart of the master (#1541)", async () => {
  const { pair, masterWakes, close } = await pairWithSession({ masterCfg: { scheduleTickSec: 0.2 } })
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'))
    const [here, there] = [entryFile(pair.master.box, 'abc123'), entryFile(node.box, 'abc123')]
    let mode: 'cut' | 'deaf' | 'open' = 'cut'
    let asked = 0
    node.proxy.intercept = async (_method, path, forward) => {
      if (!path.endsWith('/move/in/settle')) return null
      asked++
      if (mode === 'open') return null
      if (mode === 'deaf') await forward()
      return new Response('', { status: 502 })
    }
    const moved = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((moved.body.results as Record<string, unknown>[])[0]).toMatchObject({
      result: 'moved',
      notes: expect.arrayContaining([expect.stringContaining('have not arrived on server-1 yet')]),
    })
    // The session is gone from the master, and its reminder with it: it is only in the move's record.
    expect(cardOf(pair.master.box).moved).toMatchObject({ to: 'server-1' })
    expect([existsSync(here), existsSync(there)]).toEqual([false, false])
    const records = join(stateFolder(pair.master.box), 'open-moves')
    const kept = readdirSync(records).map(f => JSON.parse(readFileSync(join(records, f), 'utf8')))
    expect(kept).toMatchObject([{ state: 'finish', finished: true, pack: { entries: [{ id: 'abc123' }] } }])

    pair.master.proc.kill()
    await pair.master.proc.exited
    mode = 'deaf'
    await serveBoard(pair.master.box, pair.masterConfig, pair.env)
    await waitFor(
      async () => tookReminder(node.box),
      () => {},
    )
    // It fires there while the master still does not know that it arrived.
    rmSync(there, { force: true })
    const before = asked
    await waitFor(
      async () => asked > before + 1,
      () => {},
    )
    mode = 'open'
    await waitFor(
      async () => !readdirSync(records).length,
      () => {},
    )
    await Bun.sleep(500)
    expect([existsSync(there), existsSync(here), masterWakes]).toEqual([false, false, []])

    // One it has by now that was cancelled at the source is taken out again (#1582).
    writeFileSync(there, JSON.stringify({ id: 'abc123', key: S, text: 'check the map', next: Date.now() + 86_400_000 }))
    const { pack, move } = kept[0] as { pack: Record<string, unknown>; move: string }
    const settled = await fetch(`http://127.0.0.1:${node.proxy.port}/api/node/move/in/settle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${node.token}`, 'x-board': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ pack: { ...pack, entries: [] }, move, cancelled: ['abc123'] }),
    })
    expect([await settled.json(), existsSync(there)]).toMatchObject([{ ok: true }, false])
  } finally {
    await close()
  }
}, 60_000)

test('while a session is on its way to a device, the board tells board switch so (#1169); not before, and not once that move ended', async () => {
  const { pair, close } = await pairWithSession()
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'))
    // What board switch asks once its record is there, before it touches the session.
    const leaving = async (): Promise<unknown> => {
      const res = await fetch(`${pair.master.url}/api/switch/recover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ key: S }),
      })
      return ((await res.json()) as { leaving?: boolean }).leaving
    }
    expect(await leaving()).toBeUndefined()
    let over = false
    const moving = post(pair.master.url, { targets: [S], device: 'server-1' }).finally(() => {
      over = true
    })
    const said: unknown[] = []
    while (!over) {
      said.push(await leaving())
      await Bun.sleep(10)
    }
    expect((await moving).status).toBe(200)
    expect(said).toContain(true)
    expect(await leaving()).toBeUndefined()
  } finally {
    close()
  }
}, 60_000)

test('a branch not pushed is refused with the reason: nothing put to sleep, copied or started', async () => {
  const { pair, cwd, close } = await pairWithSession()
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    git(cwd, 'commit', '--quiet', '--allow-empty', '-m', 'local only')
    const r = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect(r.status).toBe(200)
    expect((r.body.results as Record<string, unknown>[])[0]).toMatchObject({
      result: 'refused',
      why: 'its branch feature-x is not pushed: push it first',
    })
    expect(node.proxy.requests.some(p => p.includes('/api/node/move/'))).toBe(false)
    expect(existsSync(join(node.box.dir, 'example.com'))).toBe(false)
    expect(cardOf(pair.master.box).moved).toBeUndefined()
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(true)
    // A device the master does not have, and this computer for a session already here.
    const none = await post(pair.master.url, { targets: [S], device: 'server-9' })
    expect((none.body.results as Record<string, unknown>[])[0]?.why).toContain('no device server-9')
    // A board without devices (the node's own) takes no move to a device, whatever is asked.
    const fromNode = await post(node.url, { targets: [S], device: 'local' })
    expect([fromNode.status, fromNode.body.error]).toEqual([
      409,
      'a move to another device is made from the master: this board has no devices',
    ])
    const here = await post(pair.master.url, { targets: [S], device: 'local' })
    expect((here.body.results as Record<string, unknown>[])[0]?.why).toBe('it is on laptop already')
  } finally {
    close()
  }
}, 60_000)

test('uncommitted changes are listed first, go with the session, and come back; ignored files never travel', async () => {
  const { pair, cwd, nodeAsleep, close } = await pairWithSession()
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const sub = join(cwd, 'web')
    // Changed, untracked, deleted; and an ignored folder that must stay here.
    writeFileSync(join(cwd, 'README.md'), 'atlas, changed\n')
    mkdirSync(join(cwd, 'notes'), { recursive: true })
    writeFileSync(join(cwd, 'notes', 'todo.md'), 'draw the map\n')
    rmSync(join(cwd, '.gitignore'))
    writeFileSync(join(cwd, '.gitignore'), 'node_modules/\n')
    git(cwd, 'rm', '--quiet', '--cached', 'web/index.ts')
    rmSync(join(cwd, 'web', 'index.ts'))
    mkdirSync(join(cwd, 'node_modules', 'left'), { recursive: true })
    writeFileSync(join(cwd, 'node_modules', 'left', 'index.js'), 'big\n')
    mkdirSync(dirname(configPath(pair.master.box)), { recursive: true })
    writeFileSync(
      configPath(pair.master.box),
      JSON.stringify({ ...pair.masterConfig, port: Number(new URL(pair.master.url).port) }),
    )

    const dry = await pair.master.box.run('cli', { args: ['move', S, '--device', 'server-1', '--dry-run'], env: {} })
      .exited
    expect(dry.stdout).toContain('with 3 uncommitted change(s):')
    expect(dry.stdout).toContain('README.md (1 KB)')
    expect(dry.stdout).toContain('notes/todo.md (1 KB)')
    expect(dry.stdout).toContain('web/index.ts (deleted)')
    expect(dry.stdout).not.toContain('node_modules')
    // Nothing moved, and nothing was made on the node: the card and the reminder are where they were.
    expect(existsSync(join(node.box.dir, 'example.com'))).toBe(false)
    expect(cardOf(pair.master.box).moved).toBeUndefined()
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(true)

    const nodeWorktree = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    resumable(node.box, join(nodeWorktree, 'web'))
    const go = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((go.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved' })
    expect(readFileSync(join(nodeWorktree, 'README.md'), 'utf8')).toBe('atlas, changed\n')
    expect(readFileSync(join(nodeWorktree, 'notes', 'todo.md'), 'utf8')).toBe('draw the map\n')
    expect(existsSync(join(nodeWorktree, 'web', 'index.ts'))).toBe(false)
    expect(existsSync(join(nodeWorktree, 'node_modules'))).toBe(false)
    // The changes stay here too, and the card remembers them.
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('atlas, changed\n')
    expect(Object.keys((cardOf(pair.master.box).moved as { changes: object }).changes).sort()).toEqual([
      'README.md',
      'notes/todo.md',
      'web/index.ts',
    ])

    // The session works on there: it writes the note further.
    writeFileSync(join(nodeWorktree, 'notes', 'todo.md'), 'draw the map\nname the hills\n')
    nodeAsleep(true)
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
      () => node.proc.send('refresh'),
    )
    resumable(pair.master.box, sub)
    // Changed here meanwhile: that edit is this checkout's own, so the move back is refused.
    writeFileSync(join(cwd, 'README.md'), 'atlas, edited here\n')
    const refused = await post(pair.master.url, { targets: [`@server-1:${S}`], device: 'local' })
    expect((refused.body.results as Record<string, unknown>[])[0]?.why).toBe(
      `${cwd} has changes of its own (README.md)`,
    )
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('atlas, edited here\n')
    // As it was when the session left: the move back takes those changes as its own.
    writeFileSync(join(cwd, 'README.md'), 'atlas, changed\n')
    const back = await post(pair.master.url, { targets: [`@server-1:${S}`], device: 'local' })
    expect((back.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved', newKey: S })
    expect(readFileSync(join(cwd, 'notes', 'todo.md'), 'utf8')).toBe('draw the map\nname the hills\n')
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('atlas, changed\n')
    expect(existsSync(join(cwd, 'web', 'index.ts'))).toBe(false)
    expect(existsSync(join(cwd, 'node_modules', 'left', 'index.js'))).toBe(true)
  } finally {
    close()
  }
}, 90_000)

test('the session commits and pushes there: the move back takes the commit, and the changes it left here go', async () => {
  const { pair, cwd, nodeAsleep, close } = await pairWithSession()
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    const sub = join(cwd, 'web')
    writeFileSync(join(cwd, 'README.md'), 'atlas, changed\n')
    writeFileSync(join(cwd, 'notes.md'), 'a note\n')
    const nodeWorktree = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    resumable(node.box, join(nodeWorktree, 'web'))
    const go = await post(pair.master.url, { targets: [S], device: 'server-1' })
    expect((go.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved' })
    // There, the session commits what it brought and pushes it.
    git(nodeWorktree, 'add', '-A')
    git(nodeWorktree, 'commit', '--quiet', '-m', 'the changes, committed')
    git(nodeWorktree, 'push', '--quiet', 'origin', 'feature-x')
    nodeAsleep(true)
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
      () => node.proc.send('refresh'),
    )
    resumable(pair.master.box, sub)
    const back = await post(pair.master.url, { targets: [`@server-1:${S}`], device: 'local' })
    expect((back.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved', newKey: S })
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(git(nodeWorktree, 'rev-parse', 'HEAD'))
    expect(git(cwd, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(cwd, 'notes.md'), 'utf8')).toBe('a note\n')
  } finally {
    close()
  }
}, 90_000)

test('board move --device from a node waits past default relay headMs and recovers on lost relay answer (#990)', async () => {
  // 1. Long move past default relay head timeout (50 ms) succeeds from the node CLI.
  {
    const { pair, cwd, nodeAsleep, close } = await pairWithSession({
      nodeEnv: () => ({ BOARD_RELAY_HEAD_MS: '50' }),
    })
    try {
      const node = pair.nodes[0]
      if (!node) throw new Error('no node')
      const sub = join(cwd, 'web')
      const nodeWorktree = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x')
      resumable(node.box, join(nodeWorktree, 'web'))
      const go = await post(pair.master.url, { targets: [S], device: 'server-1' })
      expect((go.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved' })

      nodeAsleep(true)
      await waitFor(
        async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
        () => node.proc.send('refresh'),
      )
      resumable(pair.master.box, sub)
      mkdirSync(dirname(configPath(node.box)), { recursive: true })
      writeFileSync(
        configPath(node.box),
        JSON.stringify({
          language: 'en',
          port: Number(new URL(node.url).port),
          node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
        }),
      )

      const cli = await node.box.run('cli', { args: ['move', S, '--device', 'laptop'], env: {} }).exited
      expect(cli.code).toBe(0)
      expect(cli.stdout).toContain('ok · 1 moved to laptop')
      expect(cli.stdout).toContain('Atlas: moved to laptop')
    } finally {
      close()
    }
  }

  // 2. When a move exceeds moveHeadMs (504 master-relay-unknown), the node CLI checks master slices and reports moved.
  {
    const { pair, cwd, nodeAsleep, close } = await pairWithSession({
      nodeEnv: () => ({ BOARD_RELAY_MOVE_HEAD_MS: '80' }),
    })
    try {
      const node = pair.nodes[0]
      if (!node) throw new Error('no node')
      const sub = join(cwd, 'web')
      const nodeWorktree = join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x')
      resumable(node.box, join(nodeWorktree, 'web'))
      const go = await post(pair.master.url, { targets: [S], device: 'server-1' })
      expect((go.body.results as Record<string, unknown>[])[0]).toMatchObject({ result: 'moved' })

      nodeAsleep(true)
      await waitFor(
        async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
        () => node.proc.send('refresh'),
      )
      resumable(pair.master.box, sub)
      node.proxy.intercept = async (method, path) => {
        if (method === 'POST' && path === `/api/node/move/out/${S}/finish`) {
          pair.master.box.state({
            'api snapshot': {
              result: {
                snapshot: {
                  panes: [
                    {
                      pane_id: 'wP:p9',
                      tab_id: 'wP:t9',
                      workspace_id: 'wP',
                      agent: 'claude',
                      agent_session: { value: S },
                      agent_status: 'idle',
                      cwd: sub,
                    },
                  ],
                  tabs: [],
                  workspaces: [{ workspace_id: 'wP', label: 'Personal' }],
                },
              },
            },
          })
        }
        return null
      }
      mkdirSync(dirname(configPath(node.box)), { recursive: true })
      writeFileSync(
        configPath(node.box),
        JSON.stringify({
          language: 'en',
          port: Number(new URL(node.url).port),
          node: { id: node.id, port: node.doorPort, workRoot: node.box.dir },
        }),
      )

      const cli = await node.box.run('cli', { args: ['move', S, '--device', 'laptop'], env: {} }).exited
      expect(cli.code).toBe(0)
      expect(cli.stdout).toContain('ok · 1 moved to laptop')
      expect(cli.stdout).toContain(`Atlas: moved to laptop (@laptop:${S}) · relay answer lost; verified on laptop`)
    } finally {
      close()
    }
  }
}, 120_000)

test('board move --profile and --device from a node resolve sessions on master and another node, and profile moves carry folder trust (#994)', async () => {
  const S_MASTER = '10000000-0000-4000-8000-000000000001'
  const S_NODE1 = '20000000-0000-4000-8000-000000000002'
  const S_NODE2 = '30000000-0000-4000-8000-000000000003'
  const makeWake = async (entry: () => { session: string; name: string; cwd: string; dir: string } | null) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      const e = entry()
      if (req.url?.startsWith('/sleeping')) {
        res.end(
          JSON.stringify(
            e
              ? [
                  {
                    session: e.session,
                    pane: '',
                    name: e.name,
                    cwd: e.cwd,
                    slept_at: new Date().toISOString(),
                    workspace: 'Personal',
                    profile: { dir: e.dir },
                  },
                ]
              : [],
          ),
        )
        return
      }
      res.end('{}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
  }

  let masterCwd = ''
  let node1Cwd = ''
  let node2Cwd = ''
  let masterDir = ''
  let node1Dir = ''
  let node2Dir = ''
  let masterMovedOut = false
  const masterWake = await makeWake(() =>
    masterMovedOut ? null : { session: S_MASTER, name: 'MasterAtlas', cwd: join(masterCwd, 'web'), dir: masterDir },
  )
  const node1Wake = await makeWake(() => ({ session: S_NODE1, name: 'Node1Ben', cwd: node1Cwd, dir: node1Dir }))
  const node2Wake = await makeWake(() => ({ session: S_NODE2, name: 'Node2Cleo', cwd: node2Cwd, dir: node2Dir }))

  const seedSession = (box: Sandbox, dir: string, session: string, cwd: string, name: string, trustParent = false) => {
    const proj = join(dir, 'projects', cwd.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(proj, { recursive: true })
    writeFileSync(join(proj, `${session}.jsonl`), `${JSON.stringify({ type: 'user', cwd, sessionId: session })}\n`)
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(
      join(box.cards, `${session}.json`),
      JSON.stringify({ key: session, name, category: 'other', profile: 'default', profileDir: dir }),
    )
    const claudeDir = join(home(box), '.claude')
    const workDir = join(home(box), '.claude-work')
    mkdirSync(claudeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    writeFileSync(join(claudeDir, 'settings.json'), '{}')
    writeFileSync(join(workDir, 'settings.json'), '{}')
    writeFileSync(join(workDir, '.credentials.json'), '{}')
    // Source (~/.claude.json) trusts cwd; target (work/.claude.json) trusts only parent box.dir.
    writeFileSync(
      join(home(box), '.claude.json'),
      JSON.stringify({ projects: { [cwd.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }),
    )
    writeFileSync(
      join(workDir, '.claude.json'),
      JSON.stringify({
        projects: trustParent ? { [box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } : {},
      }),
    )
  }

  let pair: Pair | null = null
  try {
    pair = await nodePair({
      count: 2,
      env: GIT_ENV,
      masterPanes: () => [],
      panes: () => [],
      masterSetup: box => {
        masterDir = join(home(box), '.claude')
        masterCwd = join(box.dir, 'atlas')
        git(box.dir, 'clone', '--quiet', URL_, masterCwd)
        git(masterCwd, 'checkout', '--quiet', 'feature-x')
        seedSession(box, masterDir, S_MASTER, join(masterCwd, 'web'), 'MasterAtlas', true)
      },
      nodeSetup: (id, box) => {
        const dir = join(home(box), '.claude')
        const cwd = join(box.dir, `proj-${id}`)
        mkdirSync(cwd, { recursive: true })
        if (id === 'server-1') {
          node1Dir = dir
          node1Cwd = cwd
          seedSession(box, dir, S_NODE1, cwd, 'Node1Ben', true)
        } else {
          node2Dir = dir
          node2Cwd = cwd
          seedSession(box, dir, S_NODE2, cwd, 'Node2Cleo', true)
        }
      },
      masterCfg: {
        wakeUrl: masterWake.url,
        profiles: [{ id: 'work', title: 'Work', dir: '~/.claude-work', hidden: false }],
      },
      nodeCfg: (id, box) => ({
        wakeUrl: id === 'server-1' ? node1Wake.url : node2Wake.url,
        profiles: [{ id: 'work', title: 'Work', dir: join(home(box), '.claude-work'), hidden: false }],
      }),
      masterEnv: { BOARD_MOVE_START_WAIT_MS: '20000' },
    })
    const master = pair.master
    const n1 = pair.nodes[0]
    const n2 = pair.nodes[1]
    if (!n1 || !n2) throw new Error('expected 2 nodes')
    await pair.waitDevice('server-1', d => d.link?.state === 'online', 10_000)
    await pair.waitDevice('server-2', d => d.link?.state === 'online', 10_000)
    await waitFor(
      async () => {
        const res = await fetch(`${n1.url}/api/board`)
        const b = (await res.json()) as { stale?: boolean; relayedDevices?: { master?: string } }
        return !b.stale && b.relayedDevices?.master === 'laptop'
      },
      () => n1.proc.send('refresh'),
    )
    await waitFor(
      async () => {
        const res = await fetch(`${n2.url}/api/board`)
        const b = (await res.json()) as { stale?: boolean }
        return !b.stale
      },
      () => n2.proc.send('refresh'),
    )
    await waitFor(
      async () => {
        const res = await fetch(`${master.url}/api/board`)
        const b = (await res.json()) as { stale?: boolean; items: Item[] }
        return !b.stale && b.items.some(i => i.key === S_MASTER) && b.items.some(i => i.key === `@server-2:${S_NODE2}`)
      },
      () => master.proc.send('refresh'),
    )

    // Write node1 config.json for CLI runs on server-1.
    mkdirSync(dirname(configPath(n1.box)), { recursive: true })
    writeFileSync(
      configPath(n1.box),
      JSON.stringify({
        language: 'en',
        wakeUrl: node1Wake.url,
        port: Number(new URL(n1.url).port),
        profiles: [{ id: 'work', title: 'Work', dir: join(home(n1.box), '.claude-work'), hidden: false }],
        node: { id: 'server-1', port: n1.doorPort, workRoot: n1.box.dir },
      }),
    )

    // 1. Local session on server-1 moves locally with trust carried even when target trusts parent folder.
    const localMove = await n1.box.run('cli', { args: ['move', 'Node1Ben', '--profile', 'work'], env: {} }).exited
    expect(localMove.code).toBe(0)
    expect(localMove.stdout).toContain('Node1Ben: moved to work · folder trust copied')
    expect(JSON.parse(readFileSync(join(home(n1.box), '.claude-work', '.claude.json'), 'utf8')).projects).toMatchObject(
      {
        [n1.box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
        [node1Cwd]: { hasTrustDialogAccepted: true },
      },
    )

    // 2. Foreign session on master moved to work from server-1 via master relay.
    const masterMove = await n1.box.run('cli', { args: ['move', 'MasterAtlas', '--profile', 'work'], env: {} }).exited
    expect(masterMove.code).toBe(0)
    expect(masterMove.stdout).toContain('MasterAtlas: moved to work · folder trust copied')
    const masterWorkDir = join(home(pair.master.box), '.claude-work')
    expect(JSON.parse(readFileSync(join(masterWorkDir, '.claude.json'), 'utf8')).projects).toMatchObject({
      [pair.master.box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
      [join(masterCwd, 'web')]: { hasTrustDialogAccepted: true },
    })
    masterDir = masterWorkDir

    // 3. Foreign session on server-2 moved to work from server-1 via master relay + nodeProxy.
    const node2Move = await n1.box.run('cli', { args: ['move', 'Node2Cleo', '--profile', 'work'], env: {} }).exited
    expect(node2Move.code).toBe(0)
    expect(node2Move.stdout).toContain('Node2Cleo: moved to work · folder trust copied')
    expect(JSON.parse(readFileSync(join(home(n2.box), '.claude-work', '.claude.json'), 'utf8')).projects).toMatchObject(
      {
        [n2.box.dir.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true },
        [node2Cwd]: { hasTrustDialogAccepted: true },
      },
    )

    // 4. Master session moved to server-2 via --device from server-1 (sessionless).
    await waitFor(
      async () => {
        const res = await fetch(`${master.url}/api/board`)
        const b = (await res.json()) as { items: Item[] }
        return b.items.some(i => i.key === S_MASTER && i.profile === 'work')
      },
      () => master.proc.send('refresh'),
    )
    const n2Worktree = join(n2.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    resumable(n2.box, join(n2Worktree, 'web'), S_MASTER)
    const devMove = await n1.box.run('cli', { args: ['move', 'MasterAtlas', '--device', 'server-2'], env: {} }).exited
    masterMovedOut = true
    expect(devMove.code).toBe(0)
    expect(devMove.stdout).toContain(`MasterAtlas: moved to server-2 (@server-2:${S_MASTER})`)
  } finally {
    masterWake.close()
    node1Wake.close()
    node2Wake.close()
  }
}, 120_000)

test('device move re-keys master-held schedule entries and watches across master-to-node, node-to-node, and node-to-master (#996)', async () => {
  const S_OTHER = '40000000-0000-4000-8000-000000000004'
  const watchFile = (box: Sandbox, id: string): string => join(stateFolder(box), 'schedule', 'watches', `${id}.json`)
  const readJsonFile = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8'))
  const writeJsonFile = (path: string, data: unknown): void => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data))
  }

  let where: 'master' | 'server-1' | 'server-2' = 'master'
  let masterCwd = ''
  let node1Web = ''
  let node2Web = ''
  const makeSimpleWake = async (owner: 'master' | 'server-1' | 'server-2', cwd: () => string) => {
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      const entry = {
        session: S,
        pane: '',
        name: 'Atlas',
        workspace: 'Personal',
        cwd: cwd(),
        slept_at: new Date().toISOString(),
      }
      res.end(JSON.stringify(req.url?.startsWith('/sleeping') && where === owner ? [entry] : []))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
  }

  const masterWake = await makeSimpleWake('master', () => join(masterCwd, 'web'))
  const node1Wake = await makeSimpleWake('server-1', () => node1Web)
  const node2Wake = await makeSimpleWake('server-2', () => node2Web)

  try {
    const pair = await nodePair({
      count: 2,
      env: GIT_ENV,
      masterPanes: () => [],
      panes: () => [],
      masterSetup: box => {
        masterCwd = masterSession(box)
        const future = Date.now() + 86_400_000
        writeJsonFile(entryFile(box, 'dec123'), {
          id: 'dec123',
          key: S,
          name: 'Atlas',
          pane: 'w1:p1',
          cwd: join(masterCwd, 'web'),
          text: 'decide',
          next: future,
          decision: 'd1',
        })
        writeJsonFile(entryFile(box, 'b10001'), {
          id: 'b10001',
          key: S,
          name: 'Atlas',
          text: '',
          next: future,
          kind: 'restart',
        })
        writeJsonFile(entryFile(box, 'b20002'), {
          id: 'b20002',
          key: S_OTHER,
          name: 'Other',
          text: 'other session',
          next: future,
        })
        writeJsonFile(watchFile(box, 'c10001'), {
          id: 'c10001',
          kind: 'watch',
          key: S,
          name: 'Atlas',
          pane: 'w1:p1',
          cwd: join(masterCwd, 'web'),
          text: 'wait ci',
          next: future,
          probe: { cmd: 'true', everyMs: 60_000, timeoutMs: 5000 },
        })
      },
      nodeSetup: (_id, box) => {
        mkdirSync(join(home(box), '.claude'), { recursive: true })
        writeFileSync(join(home(box), '.claude', '.credentials.json'), '{}')
      },
      masterCfg: { wakeUrl: masterWake.url },
      nodeCfg: id => ({ wakeUrl: id === 'server-1' ? node1Wake.url : node2Wake.url }),
      masterEnv: { BOARD_MOVE_START_WAIT_MS: '20000' },
    })

    const n1 = pair.nodes[0]
    const n2 = pair.nodes[1]
    if (!n1 || !n2) throw new Error('expected 2 nodes')
    const n1Worktree = join(n1.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    const n2Worktree = join(n2.box.dir, 'example.com', 'anna', 'atlas-feature-x')
    node1Web = join(n1Worktree, 'web')
    node2Web = join(n2Worktree, 'web')

    await readyToMove(pair)

    mkdirSync(dirname(configPath(pair.master.box)), { recursive: true })
    writeFileSync(
      configPath(pair.master.box),
      JSON.stringify({ ...pair.masterConfig, port: Number(new URL(pair.master.url).port) }),
    )

    // 1. Master -> Node (server-1)
    resumable(n1.box, node1Web)
    const dry1 = await pair.master.box.run('cli', { args: ['move', S, '--device', 'server-1', '--dry-run'], env: {} })
      .exited
    expect(dry1.code).toBe(0)
    expect(dry1.stdout).toContain('2 schedule entries, 1 watch')
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(true)
    expect(readJsonFile(entryFile(pair.master.box, 'dec123')).key).toBe(S)

    const go1 = await pair.master.box.run('cli', { args: ['move', S, '--device', 'server-1'], env: {} }).exited
    expect(go1.code).toBe(0)
    expect(go1.stdout).toContain('2 schedule entries moved')
    expect(go1.stdout).toContain('1 watch moved')
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(false)
    expect(readJsonFile(entryFile(n1.box, 'abc123'))).toMatchObject({ key: S, text: 'check the map' })
    const decAfter1 = readJsonFile(entryFile(pair.master.box, 'dec123'))
    expect(decAfter1.key).toBe(`@server-1:${S}`)
    expect(decAfter1.pane).toBeUndefined()
    expect(decAfter1.cwd).toBeUndefined()
    const wchAfter1 = readJsonFile(watchFile(pair.master.box, 'c10001'))
    expect(wchAfter1.key).toBe(`@server-1:${S}`)
    expect(wchAfter1.pane).toBeUndefined()
    expect(readJsonFile(entryFile(pair.master.box, 'b10001')).key).toBe(S)
    expect(readJsonFile(entryFile(pair.master.box, 'b20002')).key).toBe(S_OTHER)

    // 2. Node -> Node (server-1 -> server-2), including a master-held entry and a duplicate of the node's abc123
    where = 'server-1'
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === `@server-1:${S}` && i.sleeping),
      () => n1.proc.send('refresh'),
    )
    const future = Date.now() + 86_400_000
    writeJsonFile(entryFile(pair.master.box, 'd10001'), {
      id: 'd10001',
      key: `@server-1:${S}`,
      name: 'Atlas',
      pane: 'wP:p9',
      cwd: node1Web,
      why: 'node-offline',
      text: 'held on master',
      next: future,
    })
    writeJsonFile(entryFile(pair.master.box, 'abc123'), {
      id: 'abc123',
      key: `@server-1:${S}`,
      name: 'Atlas',
      text: 'check the map',
      next: future,
    })

    resumable(n2.box, node2Web)
    const dry2 = await pair.master.box.run('cli', {
      args: ['move', `@server-1:${S}`, '--device', 'server-2', '--dry-run'],
      env: {},
    }).exited
    expect(dry2.code).toBe(0)
    expect(dry2.stdout).toContain('3 schedule entries, 1 watch')

    const go2 = await pair.master.box.run('cli', {
      args: ['move', `@server-1:${S}`, '--device', 'server-2'],
      env: {},
    }).exited
    expect(go2.code).toBe(0)
    expect(go2.stdout).toContain('3 schedule entries moved')
    expect(go2.stdout).toContain('1 watch moved')
    expect(existsSync(entryFile(n1.box, 'abc123'))).toBe(false)
    expect(readJsonFile(entryFile(n2.box, 'abc123'))).toMatchObject({ key: S, text: 'check the map' })
    expect(existsSync(entryFile(pair.master.box, 'abc123'))).toBe(false)
    const mhdAfter2 = readJsonFile(entryFile(pair.master.box, 'd10001'))
    expect(mhdAfter2.key).toBe(`@server-2:${S}`)
    expect(mhdAfter2.pane).toBeUndefined()
    expect(mhdAfter2.cwd).toBeUndefined()
    expect(mhdAfter2.why).toBeUndefined()
    expect(readJsonFile(entryFile(pair.master.box, 'dec123')).key).toBe(`@server-2:${S}`)
    expect(readJsonFile(watchFile(pair.master.box, 'c10001')).key).toBe(`@server-2:${S}`)
    expect(readJsonFile(entryFile(pair.master.box, 'b10001')).key).toBe(S)
    expect(readJsonFile(entryFile(pair.master.box, 'b20002')).key).toBe(S_OTHER)

    // 3. Node -> Master (server-2 -> local)
    where = 'server-2'
    await waitFor(
      async () => (await items(pair.master.url)).some(i => i.key === `@server-2:${S}` && i.sleeping),
      () => n2.proc.send('refresh'),
    )
    const masterSub = join(masterCwd, 'web')
    resumable(pair.master.box, masterSub)
    const dry3 = await pair.master.box.run('cli', {
      args: ['move', `@server-2:${S}`, '--device', 'local', '--dry-run'],
      env: {},
    }).exited
    expect(dry3.code).toBe(0)
    expect(dry3.stdout).toContain('3 schedule entries, 1 watch')

    const go3 = await pair.master.box.run('cli', {
      args: ['move', `@server-2:${S}`, '--device', 'local'],
      env: {},
    }).exited
    expect(go3.code).toBe(0)
    expect(go3.stdout).toContain('3 schedule entries moved')
    expect(go3.stdout).toContain('1 watch moved')
    expect(existsSync(entryFile(n2.box, 'abc123'))).toBe(false)
    expect(readJsonFile(entryFile(pair.master.box, 'abc123'))).toMatchObject({ key: S, text: 'check the map' })
    expect(readJsonFile(entryFile(pair.master.box, 'dec123'))).toMatchObject({ key: S, decision: 'd1' })
    expect(readJsonFile(entryFile(pair.master.box, 'd10001'))).toMatchObject({ key: S, text: 'held on master' })
    expect(readJsonFile(watchFile(pair.master.box, 'c10001'))).toMatchObject({ key: S, cwd: masterSub })
    expect(readJsonFile(entryFile(pair.master.box, 'b10001')).key).toBe(S)
    expect(readJsonFile(entryFile(pair.master.box, 'b20002')).key).toBe(S_OTHER)
    const masterEntryFiles = readdirSync(join(stateFolder(pair.master.box), 'schedule'))
      .filter(f => f.endsWith('.json'))
      .sort()
    expect(masterEntryFiles).toEqual(['abc123.json', 'b10001.json', 'b20002.json', 'd10001.json', 'dec123.json'])
  } finally {
    masterWake.close()
    node1Wake.close()
    node2Wake.close()
  }
}, 120_000)

test('board move --device leaves a waiting confirmation behind: never typed there, recorded as not delivered (#1647)', async () => {
  const { pair, close } = await pairWithSession({ masterCfg: { scheduleTickSec: 0.2 } })
  const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA }
  const box = pair.master.box
  const atMaster = <T>(fn: () => T): T => {
    Object.assign(process.env, { APPDATA: box.env.APPDATA, LOCALAPPDATA: box.env.LOCALAPPDATA })
    try {
      return fn()
    } finally {
      Object.assign(process.env, saved)
    }
  }
  try {
    const node = pair.nodes[0]
    if (!node) throw new Error('no node')
    resumable(node.box, join(node.box.dir, 'example.com', 'anna', 'atlas-feature-x', 'web'))
    mkdirSync(dirname(configPath(box)), { recursive: true })
    writeFileSync(
      configPath(box),
      JSON.stringify({ ...pair.masterConfig, port: Number(new URL(pair.master.url).port) }),
    )
    // A confirmation taken and waiting for the session, as services/service-answers.ts leaves it.
    atMaster(() => {
      const added = addOwnerService('Trip')
      if (!added.ok) throw new Error(added.error)
      const key = added.service.key
      setAnswerGrant(key, true)
      setAnswerGrant(key, true, Date.now(), true)
      noteAsk(['q1'], 'confirm', Date.now())
      const line = 'answer to question q1: Delete'
      const from = { ...DECISIONS_FROM }
      const next = Date.now() + 3_600_000
      const entry = { key: S, name: 'Atlas', text: line, at: Date.now(), next, from, asked: ['q1'], by: 'decisions' }
      const queued = addEntry(entry, { overCap: true }).id
      const confirmed = { session: S, result: '' }
      noteAnswer('q1', { service: key, hash: 'h', at: Date.now(), queued, confirm: confirmed })
    })
    writeFileSync(join(box.cards, `${S}.json`), JSON.stringify({ ...cardOf(box), confirming: ['q1'] }))

    const cli = await box.run('cli', { args: ['move', S, '--device', 'server-1'], env: {} }).exited
    expect(cli.stdout).toContain('ok · 1 moved to server-1')
    const there = join(stateFolder(node.box), 'schedule')
    for (const f of readdirSync(there)) expect(readFileSync(join(there, f), 'utf8')).not.toContain('q1')
    await waitFor(
      async () => atMaster(() => serviceAnswer('q1')?.lost === true && !listEntries().some(e => e.asked)),
      () => {},
    )
  } finally {
    close()
  }
}, 90_000)

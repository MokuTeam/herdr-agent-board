import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import {
  card,
  herdrAwake,
  projectDir,
  SID,
  scheduleDir,
  stateDir,
  transcript,
  twoProfiles,
} from '../support/sleeper-fixtures.ts'

async function fixture(closed = true) {
  const box = await sandbox()
  const { work, list } = twoProfiles(box)
  const cwd = projectDir(box)
  const other = join(box.dir, 'after cd')
  mkdirSync(other)
  transcript(work, cwd)
  card(box, work)
  herdrAwake(box, other)
  const profiles = list.map(p => ({ ...p, closed: closed && p.id === 'work' }))
  const { url } = await serveBoard(box, { profiles, scheduleTickSec: 0.3 })
  await until(async () => {
    const { items } = (await (await fetch(`${url}/api/board`)).json()) as { items: { key: string; closed?: boolean }[] }
    return items.some(i => i.key === SID && !!i.closed === closed)
  })
  const incoming = join(cwd, '.board-incoming')
  const dir = join(stateDir(box), 'uploads', new Date().toISOString().slice(0, 10))
  mkdirSync(dir, { recursive: true })
  const name = 'снимок 100%.png'
  const file = join(dir, name)
  writeFileSync(file, 'image')
  writeFileSync(join(dir, 'other.png'), 'other')
  const send = (files = [file]) =>
    fetch(`${url}/api/session/${SID}/message`, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ session: SID, text: 'look', files, requestId: 'first' }),
    })
  const prompts = () =>
    box
      .calls()
      .filter(a => a[1] === 'prompt')
      .map(a => a[3])
  return { incoming, other, send, prompts, name, file, cwd, box, url, profiles }
}

test('#1693 only the attached screenshot reaches the launch folder, once per request', async () => {
  const { incoming, other, send, prompts, name, cwd } = await fixture()
  expect((await send()).status).toBe(200)
  expect((await send()).status).toBe(200)
  expect(prompts()).toEqual([`look\n\nFile:\n${join(incoming, name)}`])
  expect(readdirSync(incoming).sort()).toEqual(['.gitignore', name])
  expect(readFileSync(join(incoming, name), 'utf8')).toBe('image')
  expect(readFileSync(join(incoming, '.gitignore'), 'utf8').trim()).toBe('*')
  expect(existsSync(join(cwd, '.gitignore'))).toBe(false)
  expect(readdirSync(other)).toEqual([])
})

test('#1693 without a closed profile the original path goes through, even without a writable destination', async () => {
  const { incoming, send, prompts, file } = await fixture(false)
  utimesSync(file, 1, 1)
  const before = statSync(file).atimeMs
  expect((await send()).status).toBe(200)
  expect(prompts()).toEqual([`look\n\nFile:\n${file}`])
  expect(existsSync(incoming)).toBe(false)
  expect(statSync(file).atimeMs).toBe(before)
})

test('#1693 a taken name is left alone', async () => {
  const { incoming, send, prompts, name } = await fixture()
  mkdirSync(incoming)
  writeFileSync(join(incoming, name), 'old')
  expect((await send()).status).toBe(200)
  const copy = prompts()[0]?.split('\n').at(-1) ?? ''
  expect(copy.startsWith(incoming)).toBe(true)
  expect(readFileSync(copy, 'utf8')).toBe('image')
  expect(readFileSync(join(incoming, name), 'utf8')).toBe('old')
})

for (const link of ['folder', 'file', 'ignore', 'unwritable']) {
  test.skipIf(process.platform === 'win32' && (link === 'file' || link === 'ignore'))(
    `#1693 refuses ${link} before prompting`,
    async () => {
      const { incoming, other, send, prompts, name } = await fixture()
      if (link === 'folder') symlinkSync(other, incoming, 'junction')
      else if (link === 'unwritable') writeFileSync(incoming, 'occupied')
      else {
        mkdirSync(incoming)
        symlinkSync(join(other, 'outside'), join(incoming, link === 'file' ? name : '.gitignore'))
      }
      const response = await send()
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ ok: false, code: 'file' })
      expect(prompts()).toEqual([])
      expect(readdirSync(other)).toEqual([])
    },
  )
}

test('#1693 board send --file uses a snapshot and resolves it at delivery', async () => {
  const { box, incoming, other, prompts, url, profiles } = await fixture()
  const file = join(other, 'ещё 100%.png')
  writeFileSync(file, 'queued image')
  const dir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ language: 'en', profiles, port: Number(new URL(url).port) }))
  const result = await box.run('cli', {
    args: ['send', '--session', 'aaaaaaaa-1111-4111-8111-111111111111', SID, 'see', '--file', file],
  }).exited
  expect(result.code, result.stderr).toBe(0)
  writeFileSync(file, 'changed')
  await until(() => prompts().length > 0, 12000)
  const path = prompts()[0]?.split('\n').at(-1) ?? ''
  expect(path.startsWith(incoming)).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('queued image')
  const urgent = await box.run('cli', {
    args: ['send', '--now', '--session', 'aaaaaaaa-1111-4111-8111-111111111111', SID, 'now', '--file', file],
  }).exited
  expect(urgent.code, urgent.stderr).toBe(0)
  const notified = prompts()[1]?.split('\n').at(-1) ?? ''
  expect(notified.startsWith(incoming)).toBe(true)
  expect(readFileSync(notified, 'utf8')).toBe('changed')
}, 20000)

async function nodeFixture() {
  const { nodePair } = await import('../support/node-pair.ts')
  const { master, nodes } = await nodePair({
    masterCfg: { threads: true, scheduleTickSec: 0.3 },
    masterPanes: () => [],
    panes: (_, box) => [
      { pane_id: 'p1', agent: 'claude', agent_session: { value: SID }, agent_status: 'idle', cwd: projectDir(box) },
    ],
    nodeCfg: (_, box) => {
      const { work, list } = twoProfiles(box)
      card(box, work)
      transcript(work, projectDir(box))
      return { profiles: list.map(p => ({ ...p, closed: p.id === 'work' })) }
    },
  })
  const node = nodes[0]
  if (!node) throw new Error('missing node')
  herdrAwake(node.box, projectDir(node.box))
  const key = `@${node.id}:${SID}`
  await until(async () => {
    const board = (await (await fetch(`${master.url}/api/board`)).json()) as {
      items: { key: string; closed?: boolean }[]
    }
    return board.items.some(i => i.key === key && i.closed)
  }, 10000)
  const dir = join(master.box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ language: 'en', threads: true, port: Number(new URL(master.url).port) }),
  )
  return { master, node, key }
}

test('#1693 the destination node resolves the queued attachment in its own project', async () => {
  const { master, node, key } = await nodeFixture()
  const file = join(master.box.dir, 'shot.png')
  writeFileSync(file, 'remote')
  const result = await master.box.run('cli', {
    args: ['send', '--session', 'aaaaaaaa-1111-4111-8111-111111111111', key, 'see', '--file', file],
  }).exited
  expect(result.code, result.stderr).toBe(0)
  const prompt = () => node.box.calls().find(a => a[1] === 'prompt')?.[3]
  await until(prompt, 15000)
  const path = prompt()?.split('\n').at(-1) ?? ''
  expect(path.startsWith(join(projectDir(node.box), '.board-incoming'))).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('remote')

  const { callBoard } = await import('../../src/entrypoints/node-call.ts')
  const call = callBoard(Number(new URL(node.url).port), 10000)
  const thread = async (...argv: string[]) => {
    const reply = await call({ cmd: 'thread', argv, session: SID, lane: 'other', files: [], closed: true })
    if (reply?.state !== 'answered' || reply.code) throw new Error(JSON.stringify(reply))
    return reply.out.join('\n')
  }
  const made = JSON.parse(await thread('new', 'photo', '--json'))
  const post = await master.box.run('cli', { args: ['thread', 'post', made.key, '--file', file] }).exited
  expect(post.code, post.stderr).toBe(0)
  const show = async () => JSON.parse(await thread('show', made.key, '--json')).entries.at(-1).files[0].path as string
  const copy = await show()
  expect(copy.startsWith(join(projectDir(node.box), '.board-incoming'))).toBe(true)
  expect(readFileSync(copy, 'utf8')).toBe('remote')
  expect(await show()).toBe(copy)
  // A node predating project copies returns only the inaccessible upload path.
  node.proxy.intercept = async (_, path) =>
    path === '/api/upload' ? Response.json({ ok: true, path: '/uploads/hidden.png' }) : null
  expect(await show()).toBe('attachment unavailable')
}, 30000)

// Two due entries in the same minute, a real scheduler and a sender that stays
// off the board so its notices can be counted in the queue.
async function brokenCopy(queue: Sandbox, target: Sandbox, key: string) {
  const incoming = join(projectDir(target), '.board-incoming')
  writeFileSync(incoming, 'occupied')
  const dir = scheduleDir(queue)
  const uploads = join(stateDir(queue), 'uploads')
  mkdirSync(uploads, { recursive: true })
  const shot = join(uploads, 'photo.png')
  writeFileSync(shot, 'image')
  const from = { key: 'aaaaaaaa-1111-4111-8111-111111111111', name: 'Sender' }
  const next = Math.floor(Date.now() / 60000) * 60000 - 1000
  const save = (id: string, text: string, created: number, attachments?: string[]) =>
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({ id, created, next, key, text, attachments, from, by: 'agent', replyBy: 'board' }),
    )
  save('abcd01', 'with photo', next, [shot])
  save('abcd02', 'plain message', next + 1)
  const prompts = () =>
    target
      .calls()
      .filter(c => c[1] === 'prompt')
      .map(c => c[3])
  const rejected = () => JSON.parse(readFileSync(join(dir, 'abcd01.json'), 'utf8'))
  await until(() => !!rejected().tried, 10000)
  const first = rejected().tried
  await until(() => rejected().tried > first, 10000)
  expect(prompts()).toHaveLength(1)
  expect(prompts()[0]).toContain('plain message')
  expect(prompts()[0]).not.toContain('with photo')
  const notices = () =>
    readdirSync(dir)
      .filter(f => /^[a-f0-9]{6}\.json$/.test(f))
      .map(f => JSON.parse(readFileSync(join(dir, f), 'utf8')))
      .filter(e => e.key === from.key)
  expect(notices()).toHaveLength(1)
  expect(notices()[0].text).toContain('attachment')
  expect(notices()[0].text).not.toContain(shot)
  unlinkSync(incoming)
  await until(() => prompts().length === 2, 10000)
  expect(prompts()[1]).toContain('with photo')
  expect(prompts()[1]).toContain(incoming)
  expect(notices()).toHaveLength(1)
}

test('#1693 a failed copy lets plain messages through and notifies the sender once locally', async () => {
  const { box } = await fixture()
  await brokenCopy(box, box, SID)
}, 30000)

test('#1693 a failed copy lets plain messages through and notifies the sender once on a node', async () => {
  const { master, node, key } = await nodeFixture()
  await brokenCopy(master.box, node.box, key)
}, 30000)

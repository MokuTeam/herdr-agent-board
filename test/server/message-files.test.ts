// The files a message to a session carries (#401): only files the board took in its uploads, by
// real paths. A sibling folder whose name starts the same, a path that climbs out with `..`, or a
// link out of the uploads refuses the message with a 400 and types nothing; an upload goes as before.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logged, serveBoard } from '../support/board-server.ts'
import { type Child, type Sandbox, sandbox, until } from '../support/sandbox.ts'

type Board = { items: { key?: string }[] }

describe('a message with files', () => {
  let box: Sandbox
  let proc: Child
  let base = ''
  let state = ''
  let uploads = ''
  let upload = ''
  // Today's: the board removes the older days as it starts (keepUploadsDays).
  const day = new Date().toISOString().slice(0, 10)
  const cleanups: (() => void | Promise<void>)[] = []

  beforeAll(async () => {
    box = await sandbox({ after: fn => void cleanups.push(fn) })
    box.state({
      'api snapshot': {
        result: {
          snapshot: { panes: [{ pane_id: 'p', agent: 'codex', agent_status: 'idle' }], tabs: [], workspaces: [] },
        },
      },
      'agent get': { result: { agent: { agent_status: 'idle' } } },
      'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
      'agent prompt': { result: {} },
    })
    state = join(box.env.LOCALAPPDATA as string, 'herdr', 'plugins', 'agent-board')
    uploads = join(state, 'uploads')
    mkdirSync(join(uploads, day), { recursive: true })
    upload = join(uploads, day, 'notes.txt')
    writeFileSync(upload, 'anna')
    const board = await serveBoard(box)
    base = board.url
    proc = board.proc
    for (let i = 0; i < 250; i++) {
      const board = (await (await fetch(`${base}/api/board`)).json()) as Board
      if (board.items[0]?.key === 'pane-p') return
      await new Promise(r => setTimeout(r, 20))
    }
    throw Error('No fixture board')
  })
  afterAll(async () => {
    for (const fn of cleanups) await fn()
  })

  const prompts = () => box.calls().filter(a => a[1] === 'prompt')
  async function send(files: string[]): Promise<{ status: number; body: Record<string, unknown> }> {
    const r = await fetch(`${base}/api/session/pane-p/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: 'hi', session: null, files }),
    })
    return { status: r.status, body: (await r.json()) as Record<string, unknown> }
  }
  async function refused(files: string[]): Promise<void> {
    const before = prompts().length
    const r = await send(files)
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ ok: false, code: 'file' })
    expect(prompts().length).toBe(before)
  }
  async function typed(files: string[]): Promise<void> {
    const before = prompts().length
    const r = await send(files)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(prompts().slice(before)).toEqual([
      ['agent', 'prompt', 'p', `hi\n\n${files.length === 1 ? 'File' : 'Files'}:\n${files.join('\n')}`],
    ])
  }

  test('an upload goes as its path, as before, a name with spaces, another alphabet and % too', async () => {
    await typed([upload])
    const odd = join(uploads, day, 'заметки 100% ben.png')
    writeFileSync(odd, 'ben')
    await typed([upload, odd])
  })

  test('a message typed in is logged with its size and none of its words (#1327)', async () => {
    const r = await send([])
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    await until(() => logged(proc, ': typed in (2 characters, 0 files)'))
    // The words ('hi') are not in the log, only how long they were.
    expect(proc.messages.some(m => /message [^:]*: typed in \(2 characters, 0 files\)/.test(JSON.stringify(m)))).toBe(
      true,
    )
    expect(proc.messages.some(m => JSON.stringify(m).includes('typed in hi'))).toBe(false)
  })

  test('a send that fails is logged by a fixed word, never by the error that names the words (#1327)', async () => {
    box.state({
      'api snapshot': {
        result: {
          snapshot: { panes: [{ pane_id: 'p', agent: 'codex', agent_status: 'idle' }], tabs: [], workspaces: [] },
        },
      },
      'agent get': { result: { agent: { agent_status: 'idle' } } },
      'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
      'agent prompt': { error: 'Command failed: herdr agent prompt p secret-words-here' },
    })
    const r = await fetch(`${base}/api/session/pane-p/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: JSON.stringify({ text: 'secret-words-here', session: null, files: [] }),
    })
    expect(r.status).toBeGreaterThanOrEqual(400)
    await until(() => logged(proc, ': not typed ('))
    expect(proc.messages.some(m => JSON.stringify(m).includes('secret-words-here'))).toBe(false)
    box.state({
      'api snapshot': {
        result: {
          snapshot: { panes: [{ pane_id: 'p', agent: 'codex', agent_status: 'idle' }], tabs: [], workspaces: [] },
        },
      },
      'agent get': { result: { agent: { agent_status: 'idle' } } },
      'agent read': { text: '› \x1b[2mAsk Codex to do anything\x1b[0m' },
      'agent prompt': { result: {} },
    })
  })

  test('a sibling folder whose name starts like the uploads is refused, and so is the whole message', async () => {
    const other = join(`${uploads}-other`, 'x.txt')
    mkdirSync(join(`${uploads}-other`), { recursive: true })
    writeFileSync(other, 'ben')
    await refused([other])
    await refused([upload, other])
  })

  test('a path that climbs out of the uploads with .. is refused', async () => {
    writeFileSync(join(state, 'secret.txt'), 'cleo')
    await refused([join(uploads, '..', 'secret.txt')])
    await refused([`${uploads}/../secret.txt`])
  })

  test('a junction or link inside the uploads that points out of them is refused', async () => {
    const outside = join(box.dir, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'atlas.txt'), 'atlas')
    symlinkSync(outside, join(uploads, 'out'), 'junction')
    await refused([join(uploads, 'out', 'atlas.txt')])
  })

  test('the uploads folder itself, a file not there, or a relative path is refused', async () => {
    await refused([uploads])
    await refused([join(uploads, day, 'missing.txt')])
    await refused(['relative/notes.txt'])
  })

  test.if(process.platform === 'win32')(
    'on Windows: another case and forward slashes still name the upload',
    async () => {
      await typed([upload.toUpperCase()])
      await typed([upload.replaceAll('\\', '/')])
    },
  )

  test.if(process.platform === 'win32')('on Windows: a UNC path is refused', async () => {
    await refused([`\\\\localhost\\${upload.replace(':', '$')}`])
  })
})

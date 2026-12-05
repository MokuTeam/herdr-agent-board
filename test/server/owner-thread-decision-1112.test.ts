import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'

const CREATOR = '11111111-2222-4333-8444-555555555555'
const WORKER = '22222222-2222-4333-8444-555555555555'
const ACTION = 'Open the synthetic checklist and confirm step one'
const LINK = 'https://example.invalid/synthetic-checklist'
const WAIT = 'Waiting for synthetic CI'
const OWNER_WAIT = 'Waiting for the owner to read aloud'

async function cli(box: Sandbox, args: string[], session = CREATOR): Promise<string> {
  const result = await box.run('cli', {
    args: ['--session', session, ...args],
    env: { CLAUDE_CODE_SESSION_ID: session },
  }).exited
  if (result.code !== 0) throw new Error(result.stderr || result.stdout)
  return result.stdout.trim()
}

type Decision = { id: string; key: string; question: string }
type BoardItem = { key: string; column: string; wait: string; question: string }

async function fixture(assigned: boolean, explicitAsk = false, external = false, startup = false, mover = CREATOR) {
  const box = await sandbox()
  const cfgDir = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
  const cfg = { language: 'en', threads: true, decisions: true, wake: false, wakeUrl: 'http://127.0.0.1:1' }
  mkdirSync(cfgDir, { recursive: true })
  const configPath = join(cfgDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ ...cfg, port: 9, decisions: !startup }))
  box.state({
    'api snapshot': {
      result: {
        snapshot: {
          workspaces: [{ workspace_id: 'w1', label: 'Synthetic sessions' }],
          tabs: [{ tab_id: 't1', workspace_id: 'w1' }],
          panes: [CREATOR, WORKER].map((session, index) => ({
            pane_id: `w1:p${index + 1}`,
            tab_id: 't1',
            workspace_id: 'w1',
            agent: 'claude',
            agent_session: { value: session },
            agent_status: 'idle',
            cwd: box.dir,
            terminal_title_stripped: index ? 'Synthetic Worker' : 'Synthetic Creator',
          })),
        },
      },
    },
  })
  const created = JSON.parse(
    await cli(box, [
      'thread',
      'new',
      '--lane',
      'other',
      'Owner decision fixture',
      ...(assigned ? ['--to', WORKER] : []),
      '--json',
    ]),
  )
  const key = created.thread.key as string
  const responsible = assigned ? WORKER : mover
  await cli(
    box,
    [
      'thread',
      'post',
      key,
      '--status',
      external ? 'waiting' : 'owner',
      '--summary',
      external ? WAIT : ACTION,
      '--link',
      LINK,
    ],
    mover,
  )
  await cli(box, ['wait', external ? WAIT : OWNER_WAIT], responsible)
  if (explicitAsk)
    await cli(box, ['thread', 'ask', key, ACTION, '--option', 'Confirm', '--option', 'Decline'], responsible)
  if (startup) writeFileSync(configPath, JSON.stringify({ ...cfg, port: 9 }))
  const head = JSON.parse(await cli(box, ['thread', 'show', key, '--json']))
  const decisions = (JSON.parse(await cli(box, ['decisions', '--json'])) as { items: Decision[] }).items
  const { url, proc } = await serveBoard(box, cfg)
  let board: { stale: boolean; items: BoardItem[]; decisions: { items: Decision[] } }
  for (let tries = 0; ; tries++) {
    board = await (await fetch(`${url}/api/board`)).json()
    if (!board.stale) break
    if (tries > 200) throw new Error('board snapshot stayed stale')
    await Bun.sleep(25)
  }
  return {
    box,
    cfg,
    proc,
    key,
    head,
    decisions,
    webDecisions: board.decisions.items,
    card: board.items.find(item => item.key === responsible),
    responsible,
  }
}

test('owner status keeps the recorded action and link on the thread', async () => {
  const x = await fixture(true)
  expect(x.head.thread).toMatchObject({ status: 'owner', summary: ACTION })
  expect(x.head.entries).toEqual(expect.arrayContaining([expect.objectContaining({ links: [{ url: LINK }] })]))
})

for (const assigned of [true, false]) {
  const role = assigned ? 'assignee' : 'creator when unassigned'
  test(`#1112: ${role} gets one decision with the action`, async () => {
    const x = await fixture(assigned)
    const row = expect.objectContaining({ key: x.responsible, question: expect.stringContaining(ACTION) })
    expect({ cli: x.decisions, web: x.webDecisions }).toEqual({ cli: [row], web: [row] })
  })
  test(`#1112: ${role} sees the action and thread link in the owner column`, async () => {
    const x = await fixture(assigned)
    expect({
      column: x.card?.column,
      question: x.card?.question,
      linked: (JSON.stringify(x.card) ?? '').includes(`#thread=${x.key}`) && x.card?.question.includes(LINK),
    }).toEqual({
      column: 'me',
      question: expect.stringContaining(ACTION),
      linked: true,
    })
  })
}

test('#1112 guard: thread ask stays one decision', async () => {
  const x = await fixture(true, true)
  const existing = expect.objectContaining({ key: x.responsible, question: ACTION, options: ['Confirm', 'Decline'] })
  expect({ cli: x.decisions, web: x.webDecisions }).toEqual({ cli: [existing], web: [existing] })
  await cli(x.box, ['thread', 'post', x.key, '--status', 'owner', '--summary', 'A different status note'])
  expect(JSON.parse(await cli(x.box, ['decisions', '--json'])).items).toEqual([
    expect.objectContaining({ id: x.decisions[0]?.id, question: ACTION, options: ['Confirm', 'Decline'] }),
  ])
  expect(x.card).toMatchObject({ column: 'me', question: ACTION })
})

test('#1112 guard: genuine external wait stays external', async () => {
  const x = await fixture(true, false, true)
  expect(x.decisions).toEqual([])
  expect(x.webDecisions).toEqual([])
  expect(x.card).toMatchObject({ column: 'ext', wait: WAIT })
})

test('owner action updates the same stored decision, then exiting owner settles it', async () => {
  const x = await fixture(true)
  const [first] = x.decisions
  expect(first?.id).toBeTruthy()
  const changed = 'Confirm the revised synthetic checklist'
  for (let i = 0; i < 2; i++) {
    await cli(x.box, ['thread', 'post', x.key, '--status', 'owner', '--summary', changed, '--link', LINK])
    const reply = JSON.parse(await cli(x.box, ['decisions', '--json'])) as { items: Decision[] }
    expect(reply.items).toEqual([
      expect.objectContaining({ id: first?.id, question: expect.stringContaining(changed) }),
    ])
  }
  await cli(x.box, ['thread', 'post', x.key, '--status', 'waiting', '--waiting', WAIT])
  expect(JSON.parse(await cli(x.box, ['decisions', '--json'])).items).toEqual([])
  expect(JSON.parse(await cli(x.box, ['decisions', '--done', '--json'])).done).toEqual([
    expect.objectContaining({ id: first?.id }),
  ])
})

test('startup reconciles a legacy owner entry once across server restarts', async () => {
  const x = await fixture(true, false, false, true)
  expect(x.decisions).toEqual([])
  const [first] = x.webDecisions
  expect(first).toMatchObject({ key: WORKER, question: expect.stringContaining(ACTION) })
  expect(first?.id).toBeTruthy()
  x.proc.kill()
  await x.proc.exited
  await serveBoard(x.box, x.cfg)
  const reply = JSON.parse(await cli(x.box, ['decisions', '--json'])) as { items: Decision[] }
  expect(reply.items).toEqual([expect.objectContaining({ id: first?.id })])
  const dir = join(x.box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board')
  const db = new Database(join(dir, 'board.db'), { readonly: true })
  try {
    expect(db.query('SELECT id FROM decisions').all()).toEqual([{ id: first?.id }])
  } finally {
    db.close()
  }
})

test('without an assignee the owner decision belongs to the status mover, even when someone else created it', async () => {
  const x = await fixture(false, false, false, false, WORKER)
  expect(x.decisions).toEqual([expect.objectContaining({ key: WORKER, question: expect.stringContaining(ACTION) })])
  expect(x.card?.column).toBe('me')
})

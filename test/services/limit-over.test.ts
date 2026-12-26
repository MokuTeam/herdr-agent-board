import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { limitScreen } from '../support/limit-screen.ts'
import { type Sandbox, sandbox } from '../support/sandbox.ts'
import { runningSession, SID, SID2 } from '../support/wake-fixtures.ts'

// A limit that reset early leaves Claude's wait on the screen. Another session of the same profile and
// model, answered for a turn begun after the last refusal, says the account takes work again.

const CWD = '/work/project'
const SID3 = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
const item = { pane: 'pane1', session: SID, agent: 'claude', name: 'Held', cwd: CWD }
/** Times, in minutes after the held session was refused. */
const START = Date.now() - 3_600_000
const at = (min: number): number => START + min * 60_000

const said = (min: number, model: string, text: string, more: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(at(min)).toISOString(),
    message: { role: 'assistant', model, content: [{ type: 'text', text }] },
    ...more,
  })
const answer = (min: number, model = 'claude-opus-4-8', more = {}): string => said(min, model, 'Done.', more)
const refusal = (min: number): string =>
  said(min, '<synthetic>', "You've hit your session limit · resets 1:50pm", {
    isApiErrorMessage: true,
    error: 'rate_limit',
  })

interface Other {
  lines: string[]
  asked: number
  id?: string
  /** Another profile's folder. */
  profile?: string
}

async function send(others: Other[]): Promise<{ ok: boolean; limit?: boolean; typed: number }> {
  const box = await sandbox()
  const home = box.env.HOME as string
  const claude = join(home, '.claude')
  runningSession(claude, { id: SID, name: 'Held', cwd: CWD, lines: [answer(-5), refusal(0)] })
  for (const o of others) {
    const id = o.id ?? SID2
    runningSession(o.profile ? join(home, o.profile) : claude, { id, name: 'Other', cwd: CWD, lines: o.lines })
    card(box, id, at(o.asked))
  }
  box.state({
    'agent get': { result: { agent: { agent: 'claude', agent_status: 'idle', agent_session: { value: SID } } } },
    'agent read': { text: limitScreen() },
    'agent prompt': { result: {} },
  })
  const out = await box.run('send', { item, cfg: {}, text: 'a reminder', opts: { draft: true } }).exited
  return { ...JSON.parse(out.stdout), typed: box.calls().filter(a => a[1] === 'prompt').length }
}

function card(box: Sandbox, session: string, lastPromptAt: number): void {
  const dir = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/cards')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${session}.json`), JSON.stringify({ lastPromptAt }))
}

test('what waits for the limit goes in once another session of the same model has been answered since', async () => {
  expect(await send([{ lines: [answer(11)], asked: 10 }])).toMatchObject({ ok: true, typed: 1 })
})

test.each<[string, Other[]]>([
  ['nobody else runs', []],
  ['the reply is another model’s', [{ lines: [answer(11, 'claude-sonnet-5-6')], asked: 10 }]],
  ['the turn began before the refusal', [{ lines: [answer(11)], asked: -1 }]],
  ['no reply came for that turn yet', [{ lines: [answer(-2)], asked: 10 }]],
  [
    'the reply is a subagent’s',
    [{ lines: [answer(-2), answer(11, 'claude-opus-4-8', { isSidechain: true })], asked: 10 }],
  ],
  [
    'the only newer line is a <synthetic> one',
    [{ lines: [answer(-2), said(11, '<synthetic>', 'No response requested.')], asked: 10 }],
  ],
  ['it was refused itself since', [{ lines: [answer(11), refusal(20)], asked: 19 }]],
  [
    'a session on another model was refused since',
    [
      { lines: [answer(11)], asked: 10 },
      { id: SID3, lines: [answer(-2, 'claude-sonnet-5-6'), refusal(20)], asked: 19 },
    ],
  ],
  [
    'a session with no model yet was refused since',
    [
      { lines: [answer(11)], asked: 10 },
      { id: SID3, lines: [refusal(20)], asked: 19 },
    ],
  ],
  ['it runs in another profile', [{ lines: [answer(11)], asked: 10, profile: '.claude-work' }]],
])('it goes on waiting when %s', async (_, others) => {
  expect(await send(others)).toMatchObject({ ok: false, limit: true, typed: 0 })
})

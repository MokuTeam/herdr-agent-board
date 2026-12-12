import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agyQuotaScreen } from '../../src/core/dialogs/agy-dialogs.ts'
import { lostAccessLine } from '../../src/core/lost-access.ts'
import type { Card, Item } from '../../src/core/types.ts'
import { serveBoard } from '../support/board-server.ts'
import { root, sandbox, until } from '../support/sandbox.ts'

const sid = 'a0a00000-0000-4000-8000-000000000001'
const other = 'a0a00000-0000-4000-8000-000000000002'
const color = (n: number, text: string) => `\x1b[0m\x1b[38;5;${n}m${text}\x1b[0m`
const warning =
  '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 70h10m2s.'
const first = 'a0a00000-0000-4000-8000-000000000003-1'
const second = 'a0a00000-0000-4000-8000-000000000004-2'
const third = 'a0a00000-0000-4000-8000-000000000005-3'
const banner = (id: string, style = 1) => [color(style, warning), color(8, `Error ID: ${id}`), ''].join('\n')
const rule = color(8, '─'.repeat(119))
const composer = [rule, color(12, '>'), rule, color(8, '? for shortcuts')].join('\n')

test('only the lower native warning and Error ID outside a blank composer count', () => {
  expect(agyQuotaScreen([banner(first), banner(second), composer].join('\n'))).toEqual({
    ids: [first, second],
    bottom: { id: second, resetMs: (70 * 3600 + 10 * 60 + 2) * 1000 },
  })
  expect(agyQuotaScreen([banner(first).replace('70h10m2s', '9m2s'), composer].join('\n')).bottom?.resetMs).toBe(542_000)
  expect(
    agyQuotaScreen([banner(first).replace(' Resets in 70h10m2s.', ''), composer].join('\n')).bottom?.resetMs,
  ).toBeNull()
  for (const screen of [
    [banner(first, 4), composer].join('\n'),
    [warning, `Error ID: ${first}`, composer].join('\n'),
    [banner(first), 'more markdown', composer].join('\n'),
    [banner(first), rule, color(12, `> ${warning}`), rule].join('\n'),
  ]) {
    expect(agyQuotaScreen(screen).bottom).toBeNull()
  }
})

test('old and new native viewport banners across exact AGY start, delivery, restart and successful Stop', async () => {
  const box = await sandbox()
  mkdirSync(box.cards, { recursive: true })
  const cardFile = join(box.cards, `${sid}.json`)
  writeFileSync(cardFile, JSON.stringify({ key: sid, wait: 'Older wait' }))
  const card = (): Card => JSON.parse(readFileSync(cardFile, 'utf8'))
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ language: 'en', port: 9 }))
  function state(text: string, seq: number, status = 'done', session = sid, terminal = 'term-fixture') {
    const pane = {
      pane_id: 'p-fixture',
      tab_id: 't-fixture',
      workspace_id: 'w-fixture',
      agent: 'agy',
      agent_status: status,
      terminal_id: terminal,
      cwd: box.dir,
      agent_session: { kind: 'id', agent: 'agy', source: 'herdr:agy', value: session },
      state_change_seq: seq,
      ...(status === 'done' && { completion_seq: seq }),
      revision: 23,
    }
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [pane],
            agents: [pane],
            tabs: [],
            workspaces: [{ workspace_id: pane.workspace_id, label: 'Fixture' }],
          },
        },
      },
      'agent get p-fixture': { result: { agent: pane } },
      'pane read p-fixture': { text },
      'agent read p-fixture': { text },
      'notification show': { result: null },
    })
  }
  async function hook(event: string, payload: Record<string, unknown>, paired = false) {
    if (paired) {
      const flags = join(dirname(box.cards), 'node', 'master-flags.json')
      mkdirSync(dirname(flags), { recursive: true })
      writeFileSync(flags, JSON.stringify({ at: Date.now(), master: 'main', on: ['threads'] }))
      writeFileSync(config, JSON.stringify({ language: 'en', port: 9, node: { id: 'fx', port: 9, workRoot: box.dir } }))
    }
    const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/agy-hook.ts')], {
      env: { ...box.env, HERDR_ENV: '1', HERDR_PANE_ID: 'p-fixture', ANTIGRAVITY_CONVERSATION_ID: sid },
      stdin: new TextEncoder().encode(
        JSON.stringify({
          hookEventName: event,
          conversationId: sid,
          rootConversationId: sid,
          cwd: box.dir,
          lastUserInput: 'fixture',
          ...payload,
        }),
      ),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(await proc.exited).toBe(0)
    expect(await new Response(proc.stderr).text()).toBe('')
  }
  function board() {
    return serveBoard(
      box,
      { launch: { agy: 'agy' }, refreshSec: 1 },
      {
        ANTIGRAVITY_APP_DATA_DIR: join(box.dir, 'agy-fixture'),
        BOARD_TEST_PACE: '0.02',
      },
    )
  }
  const old = [banner(first), composer].join('\n')
  const failed = [banner(first), banner(second), composer].join('\n')
  state(old, 2194)
  await hook('PreInvocation', { invocationNum: 0, initialNumSteps: 4 })
  expect(card().agyTurnSteps).toBe(4)
  state(failed, 2260, 'working')
  await hook('Stop', {
    terminationReason: 'ERROR',
    error: 'generating: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 70h10m2s.',
  })
  state(failed, 2261)
  let server = await board()
  const items = async (): Promise<Item[]> => (await (await fetch(`${server.url}/api/board`)).json()).items
  const published = async () => (await items()).find(item => item.key === sid)
  await until(() => card().agyQuotaTurn?.event)
  const event = card().agyQuotaTurn?.event
  expect(event?.resetsAt).toBe((event?.at ?? 0) + (70 * 3600 + 10 * 60 + 2) * 1000)
  await until(async () => (await published())?.attention === 'access')
  expect(await published()).toMatchObject({ column: 'me', wait: 'Older wait', lostAccess: event })
  const translator = Object.assign((key: string) => key, { lang: 'en' as const })
  if (!event?.resetsAt) throw new Error('expected a persisted reset')
  expect(lostAccessLine(event, null, translator, event.resetsAt + 1)).toBe('access.agyQuotaPassed')

  const schedule = join(dirname(box.cards), 'schedule')
  mkdirSync(schedule, { recursive: true })
  const due = Date.now() - 3_000
  writeFileSync(
    join(schedule, 'e2e125.json'),
    JSON.stringify({ id: 'e2e125', key: sid, at: due, next: due, text: 'fixture reminder', by: 'user' }),
  )
  const log = join(schedule, 'log.jsonl')
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('fixture reminder'))
  const runs = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(line => line.includes('fixture reminder'))
      .map(line => JSON.parse(line))
  expect(runs()).toMatchObject([{ result: 'failed', why: 'Antigravity individual quota reached' }])
  expect(box.calls().some(call => /^(?:prompt|send-keys)$/.test(call[1] ?? ''))).toBe(false)

  server.proc.kill()
  await server.proc.exited
  server = await board()
  await until(async () => (await published())?.attention === 'access')
  expect((await published())?.lostAccess).toEqual(event)
  expect(runs()).toHaveLength(1)

  state(failed, 2261, 'done', other)
  await until(async () => (await items()).some(item => item.key === other))
  expect((await items()).find(item => item.key === other)?.lostAccess).toBeUndefined()
  state(failed, 2261, 'done', sid, 'replacement')
  await until(async () => !!(await published()) && !(await published())?.lostAccess)
  state(failed, 2261)
  await hook('PreInvocation', { invocationNum: 0, initialNumSteps: 7 }, true)
  expect(card().agyTurnSteps).toBe(7)
  state([banner(third), composer].join('\n'), 2270, 'working')
  await hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '' })
  state(failed, 2271)
  await until(async () => !!(await published()) && !(await published())?.lostAccess)
  expect(card().agyQuotaTurn).toBeUndefined()
  expect((await published())?.column).toBe('ext')
}, 18_000)

import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { newAgyIds } from '../../src/adapters/agy-conversation.ts'
import { createAgyHome } from '../../src/adapters/agy-home.ts'
import { AGY_SCHEMA } from '../../src/core/agy-conversation.ts'
import {
  type AgyStep,
  encodeStep,
  plannerStep,
  STEP,
  STEP_COLUMNS,
  STEP_STATUS,
  systemMessageStep,
  userInputStep,
} from '../../src/core/agy-steps.ts'
import { agyQuotaScreen } from '../../src/core/dialogs/agy-dialogs.ts'
import { lostAccessLine } from '../../src/core/lost-access.ts'
import { encodeFields, messageField, stringField, varintField } from '../../src/core/protobuf.ts'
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
const picker = [
  "⚠ You've reached your Google AI Ultra quota limit. Resets tomorrow at 10:00 PM.",
  'Upgrade your plan:',
  'https://antigravity.google/g1-upgrade?utm_campaign=argon_cli_limit',
  `Error ID: ${second}`,
  'Antigravity CLI quota limit reached',
  'Quota limit reached (Google AI Ultra)',
  '❯ Upgrade your plan',
  'Add AI credits',
  'Switch model',
  'Not now',
].join('\n')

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

test('a picker needs both field 24.6 and the provider quota diagnostic in the last error', async () => {
  const box = await sandbox()
  const root = join(box.dir, 'agy-fixture')
  mkdirSync(join(root, 'conversations'), { recursive: true })
  using db = new Database(join(root, 'conversations', `${sid}.db`))
  for (const sql of AGY_SCHEMA) db.run(sql)
  db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [sid])
  const home = createAgyHome(root)
  const quota = `ResourceExhausted: ${warning.slice(2)}`
  const cases = [
    ['503 No capacity', true],
    ['400 Agent execution terminated', true],
    ['ResourceExhausted: No capacity', true],
    [warning.slice(2), true],
    [quota, false],
    [quota, true],
  ] as const
  for (const [idx, [text, field6]] of cases.entries()) {
    const payload = encodeFields([
      varintField(1, STEP.ERROR_MESSAGE),
      varintField(4, STEP_STATUS.DONE),
      messageField(24, [stringField(3, text), ...(field6 ? [varintField(6, 1)] : [])]),
    ])
    db.query('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
      idx,
      STEP.ERROR_MESSAGE,
      STEP_STATUS.DONE,
      payload,
    )
    const outcome = home.turnOutcome(sid, idx, 'picker')
    if (text === quota && field6) expect(outcome?.kind).toBe('quota')
    else expect(outcome).toBeUndefined()
  }
})

test('the picker probe follows the quota step when the screen turn lags or its boundary read failed', async () => {
  const box = await sandbox()
  mkdirSync(box.cards, { recursive: true })
  const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
  mkdirSync(dirname(config), { recursive: true })
  writeFileSync(config, JSON.stringify({ language: 'en', port: 9 }))
  const agyRoot = join(box.dir, 'agy-fixture')
  mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
  const id = (n: number) => `a0a00000-0000-4000-8000-00000000010${n}`
  const lagging = id(1)
  const unread = id(2)
  const oldBanner = id(3)
  const reopened = id(4)
  const left = id(5)
  const stranger = id(6)
  const at = Date.now()
  const oldEvent = { kind: 'limit', source: 'agy-quota', at: 1, resetsAt: null } as const
  const cardFile = (session: string) => join(box.cards, `${session}.json`)
  const card = (session: string): Card => JSON.parse(readFileSync(cardFile(session), 'utf8'))
  /** A card as a board before #1338 left it: the step is on the new turn, the screen turn on the one before. */
  function lag(session: string, name: string, event?: typeof oldEvent, step = 2) {
    const turn = {
      step: 0,
      pane: `p-${name}`,
      terminal: `term-${name}`,
      sequence: 1,
      before: [],
      ...(event && { event }),
    }
    writeFileSync(cardFile(session), JSON.stringify({ key: session, agyQuotaStep: step, agyQuotaTurn: turn }))
  }
  function stop(session: string, native16: boolean) {
    using db = new Database(join(agyRoot, 'conversations', `${session}.db`))
    for (const sql of AGY_SCHEMA) db.run(sql)
    db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [session])
    const ids = { ...newAgyIds(), cascade: session }
    const failed = {
      ...plannerStep(2, at, ids, '', []),
      type: STEP.ERROR_MESSAGE,
      payload: [
        varintField(1, STEP.ERROR_MESSAGE),
        varintField(4, STEP_STATUS.DONE),
        messageField(24, [
          stringField(3, `ResourceExhausted: ${warning.slice(2)}`),
          ...(native16 ? [varintField(6, 1)] : []),
        ]),
      ],
    }
    for (const step of [userInputStep(1, at, ids, 'fixture'), failed]) {
      const row = encodeStep(step)
      db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`).run(
        ...STEP_COLUMNS.map(col => row[col]),
      )
    }
  }
  const pane = (name: string, session: string, seq: number, status = 'working', terminal = `term-${name}`) => ({
    pane_id: `p-${name}`,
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
  })
  // No screen can be read in this test, at the turn's start or later.
  const state = (panes: ReturnType<typeof pane>[]) =>
    box.state({
      'api snapshot': {
        result: {
          snapshot: { panes, agents: panes, tabs: [], workspaces: [{ workspace_id: 'w-fixture', label: 'Fixture' }] },
        },
      },
      ...Object.fromEntries(
        panes.flatMap(p => [
          [`agent get ${p.pane_id}`, { result: { agent: p } }],
          [`pane read ${p.pane_id}`, { error: 'no screen' }],
        ]),
      ),
      'notification show': { result: null },
    })
  const reads = () => box.calls().filter(c => c[0] === 'pane' && c[1] === 'read' && c.includes('--ansi')).length

  state([pane('unread', unread, 5), pane('banner', oldBanner, 5)])
  lag(oldBanner, 'banner', oldEvent, 0)
  for (const [session, name] of [
    [unread, 'unread'],
    [oldBanner, 'banner'],
  ] as const) {
    const hook = Bun.spawn([process.execPath, join(root, 'src/entrypoints/agy-hook.ts')], {
      env: {
        ...box.env,
        ANTIGRAVITY_APP_DATA_DIR: agyRoot,
        HERDR_ENV: '1',
        HERDR_PANE_ID: `p-${name}`,
        ANTIGRAVITY_CONVERSATION_ID: session,
      },
      stdin: new TextEncoder().encode(
        JSON.stringify({
          hookEventName: 'PreInvocation',
          conversationId: session,
          rootConversationId: session,
          cwd: box.dir,
          lastUserInput: 'fixture',
          invocationNum: 0,
          initialNumSteps: 2,
        }),
      ),
      stdout: 'ignore',
      stderr: 'ignore',
    })
    expect(await hook.exited).toBe(0)
    expect(card(session).agyQuotaStep).toBe(2)
  }
  const boundaryReads = reads()
  expect(boundaryReads).toBe(2)

  lag(lagging, 'lagging', oldEvent)
  lag(reopened, 'reopened')
  lag(left, 'left')
  for (const session of [lagging, unread, reopened, left, stranger]) stop(session, true)
  stop(oldBanner, false)
  state([
    pane('lagging', lagging, 9),
    pane('unread', unread, 9),
    pane('banner', oldBanner, 9, 'done'),
    pane('reopened', reopened, 9, 'working', 'term-replacement'),
    pane('left', stranger, 9),
  ])
  const untouched = [reopened, left].map(card)
  const server = await serveBoard(
    box,
    { launch: { agy: 'agy' }, refreshSec: 1 },
    { ANTIGRAVITY_APP_DATA_DIR: agyRoot, BOARD_TEST_PACE: '0.02' },
  )
  const items = async (): Promise<Item[]> => (await (await fetch(`${server.url}/api/board`)).json()).items
  const access = async (session: string) => (await items()).find(item => item.key === session)?.lostAccess
  const event = {
    kind: 'limit',
    source: 'agy-quota',
    agyPicker: true,
    at,
    resetsAt: at + (70 * 3600 + 10 * 60 + 2) * 1000,
  } as const
  for (const session of [lagging, unread]) {
    await until(async () => (await access(session))?.agyPicker)
    expect(await access(session)).toEqual(event)
    expect(card(session).agyQuotaTurn).toMatchObject({ eventStep: 2, event })
  }
  await Bun.sleep(1250)
  // The banner check of 1.5 has no boundary to compare with: the earlier turn's stop stays as it was.
  expect(await access(oldBanner)).toEqual(oldEvent)
  expect(card(oldBanner).agyQuotaTurn?.checked).toBeUndefined()
  // The conversation in another terminal, and the pane with another conversation in it.
  for (const session of [reopened, stranger]) {
    expect((await items()).some(item => item.key === session)).toBe(true)
    expect(await access(session)).toBeUndefined()
  }
  expect([reopened, left].map(card)).toEqual(untouched)
  expect(existsSync(cardFile(stranger))).toBe(false)
  expect(reads()).toBe(boundaryReads)
})

for (const version of ['screen only', '1.5.30', '1.6.0'])
  test(
    `native quota (${version}) across delivery and recovery`,
    async () => {
      const nativeTime = version !== 'screen only'
      const menu = version === '1.6.0'
      const box = await sandbox()
      mkdirSync(box.cards, { recursive: true })
      const cardFile = join(box.cards, `${sid}.json`)
      writeFileSync(cardFile, JSON.stringify({ key: sid, wait: 'Older wait' }))
      const card = (): Card => JSON.parse(readFileSync(cardFile, 'utf8'))
      const config = join(box.env.APPDATA as string, 'herdr/plugins/config/agent-board/config.json')
      mkdirSync(dirname(config), { recursive: true })
      writeFileSync(config, JSON.stringify({ language: 'en', port: 9 }))
      const agyRoot = join(box.dir, 'agy-fixture')
      const conversations = join(agyRoot, 'conversations')
      mkdirSync(conversations, { recursive: true })
      using db = new Database(join(conversations, `${sid}.db`))
      for (const sql of AGY_SCHEMA) db.run(sql)
      db.run('INSERT INTO trajectory_meta (cascade_id) VALUES (?)', [sid])
      const ids = { ...newAgyIds(), cascade: sid }
      function put(step: AgyStep) {
        const row = encodeStep(step)
        db.query(`INSERT INTO steps (${STEP_COLUMNS.join(', ')}) VALUES (${STEP_COLUMNS.map(() => '?')})`).run(
          ...STEP_COLUMNS.map(col => row[col]),
        )
      }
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
          ...((status === 'done' || status === 'idle') && { completion_seq: seq }),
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
          'agent prompt p-fixture': { result: {} },
          'notification show': { result: null },
        })
      }
      async function hook(event: string, payload: Record<string, unknown>, paired = false) {
        if (paired) {
          const flags = join(dirname(box.cards), 'node', 'master-flags.json')
          mkdirSync(dirname(flags), { recursive: true })
          writeFileSync(flags, JSON.stringify({ at: Date.now(), master: 'main', on: ['threads'] }))
          writeFileSync(
            config,
            JSON.stringify({ language: 'en', port: 9, node: { id: 'fx', port: 9, workRoot: box.dir } }),
          )
        }
        const proc = Bun.spawn([process.execPath, join(root, 'src/entrypoints/agy-hook.ts')], {
          env: {
            ...box.env,
            ANTIGRAVITY_APP_DATA_DIR: agyRoot,
            HERDR_ENV: '1',
            HERDR_PANE_ID: 'p-fixture',
            ANTIGRAVITY_CONVERSATION_ID: sid,
          },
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
          { launch: { agy: 'agy' }, refreshSec: 1, scheduleTickSec: 0.2 },
          {
            ANTIGRAVITY_APP_DATA_DIR: agyRoot,
            BOARD_TEST_PACE: '0.02',
          },
        )
      }
      const old = [banner(first), composer].join('\n')
      const failed = menu ? picker : [banner(first), banner(second), composer].join('\n')
      const start = menu ? 2 : 4
      put(userInputStep(start - 1, Date.now(), ids, 'fixture'))
      state(old, 2194)
      await hook('PreInvocation', { invocationNum: 0, initialNumSteps: start })
      expect(card().agyTurnSteps).toBe(start)
      const reads = () => box.calls().filter(c => c[0] === 'pane' && c[1] === 'read' && c.includes('--ansi')).length
      const boundaryReads = reads()
      state(failed, 2260, 'working')
      let server = await board()
      await Bun.sleep(1250)
      expect(reads()).toBe(boundaryReads)
      expect(card().agyQuotaTurn?.event).toBeUndefined()
      const at = Date.now()
      if (menu) {
        put(systemMessageStep(2, at, ids, 'fixture', 'hook'))
        put(systemMessageStep(3, at, ids, 'fixture', 'hook'))
      }
      if (nativeTime) {
        const failedStep = plannerStep(4, at, ids, '', [])
        put({
          ...failedStep,
          type: STEP.ERROR_MESSAGE,
          payload: [
            varintField(1, STEP.ERROR_MESSAGE),
            varintField(4, STEP_STATUS.DONE),
            messageField(24, [
              stringField(3, `ResourceExhausted: ${warning.slice(2)}`),
              ...(menu ? [varintField(5, 1), varintField(6, 1)] : []),
            ]),
          ],
        })
      }
      // The 1.6.0 picker can hold the pane in working with no Stop and no completion sequence.
      if (!menu) {
        await hook('Stop', { terminationReason: 'ERROR', error: '' })
        state(failed, 2265, nativeTime ? 'done' : 'idle')
      }
      const items = async (): Promise<Item[]> => (await (await fetch(`${server.url}/api/board`)).json()).items
      const published = async () => (await items()).find(item => item.key === sid)
      await until(() => card().agyQuotaTurn?.event)
      const event = card().agyQuotaTurn?.event
      expect(event?.resetsAt).toBe(nativeTime ? at + (70 * 3600 + 10 * 60 + 2) * 1000 : null)
      expect(event?.source).toBe('agy-quota')
      expect(event?.agyPicker).toBe(menu ? true : undefined)
      expect(reads()).toBe(boundaryReads + (menu ? 0 : 1))
      await until(async () => (await published())?.attention === 'access')
      expect(await published()).toMatchObject({ column: 'me', wait: 'Older wait', lostAccess: event })
      await hook('Stop', { terminationReason: 'ERROR', error: '' })
      expect(card().agyQuotaTurn?.event).toEqual(event)
      const translator = Object.assign((key: string) => key, { lang: 'en' as const })
      if (!event) throw new Error('expected a persisted event')
      if (event.resetsAt)
        expect(lostAccessLine(event, null, translator, event.resetsAt + 1)).toBe('access.agyQuotaPassed')
      expect(box.calls().some(call => call[0] === 'notification' && call[1] === 'show')).toBe(false)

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
      if (menu) {
        // Restart after the reset, with the warning still on the card and the picker dismissed.
        const saved = card()
        if (!saved.agyQuotaTurn) throw new Error('expected a persisted turn')
        event.resetsAt = Date.now() - 1000
        saved.agyQuotaTurn.event = event
        writeFileSync(cardFile, JSON.stringify(saved))
        state(composer, 2265)
      }
      server = await board()
      await until(async () => (await published())?.attention === 'access')
      expect((await published())?.lostAccess).toEqual(event)
      expect(runs()).toHaveLength(1)
      expect(reads()).toBe(boundaryReads + (menu ? 0 : 1))
      if (menu) {
        const at = Date.now() - 500
        writeFileSync(
          join(schedule, 'e2e126.json'),
          JSON.stringify({ id: 'e2e126', key: sid, at, next: at, text: 'after reset', by: 'user' }),
        )
        await until(() => box.calls().some(c => c[1] === 'prompt' && c[3]?.includes('after reset')))
        expect((await published())?.lostAccess).toEqual(event)
      }

      state(failed, 2261, 'done', other)
      await until(async () => (await items()).some(item => item.key === other))
      expect((await items()).find(item => item.key === other)?.lostAccess).toBeUndefined()
      state(failed, 2261, 'done', sid, 'replacement')
      await until(async () => !!(await published()) && !(await published())?.lostAccess)
      put(userInputStep(6, Date.now(), ids, 'fixture'))
      if (menu) expect(createAgyHome(agyRoot).turnOutcome(sid, start, 'picker')).toBeUndefined()
      state(failed, 2261)
      await hook('PreInvocation', { invocationNum: 0, initialNumSteps: 7 }, true)
      expect(card().agyTurnSteps).toBe(7)
      expect(card().agyQuotaTurn?.event).toEqual(event)
      await hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '' })
      await hook('Stop', { terminationReason: 'ERROR', error: '' })
      await until(async () => (await published())?.column === 'me')
      const nextBoundary = reads()
      state(nativeTime ? color(8, '   ') : '', 2271)
      await until(() => reads() === nextBoundary + 1)
      if (nativeTime) {
        await until(() => card().agyQuotaTurn?.retryScreen === true)
        server.proc.kill()
        await server.proc.exited
        state([banner(third), composer].join('\n'), 2271)
        server = await board()
      }
      await until(() => reads() === nextBoundary + 2)
      if (nativeTime) {
        await until(() => card().agyQuotaTurn?.event?.at !== event.at)
        expect(card().agyQuotaTurn?.event?.source).toBe('agy-quota')
      } else {
        state([banner(third), composer].join('\n'), 2271)
        await Bun.sleep(1250)
        expect(card().agyQuotaTurn?.event).toEqual(event)
      }
      server.proc.kill()
      await server.proc.exited
      server = await board()
      await until(async () => !!(await published()))
      await Bun.sleep(1250)
      expect(reads()).toBe(nextBoundary + 2)
      expect((await published())?.lostAccess?.source).toBe('agy-quota')
      state(composer, 2271)
      await hook('PreInvocation', { invocationNum: 0, initialNumSteps: 10 })
      const lastBoundary = reads()
      state(composer, 2290)
      await until(() => reads() === lastBoundary + 1)
      await until(() => card().agyQuotaTurn?.checked === 2290)
      await Bun.sleep(200)
      state(failed, 2290)
      await Bun.sleep(1250)
      expect(reads()).toBe(lastBoundary + 1)
      expect(card().agyQuotaTurn?.event?.source).toBe('agy-quota')
      state(composer, 2290)
      put(userInputStep(12, Date.now(), ids, 'fixture'))
      await hook('PreInvocation', { invocationNum: 0, initialNumSteps: 13 })
      put(plannerStep(13, Date.now(), ids, 'Fixture success', []))
      state(composer, 2291, 'working')
      await hook('Stop', { terminationReason: 'NO_TOOL_CALL', error: '' })
      expect(card().agyQuotaTurn?.event?.source).toBe('agy-quota')
      state(composer, 2292)
      await until(async () => (await published())?.column === 'ext')
      expect(card().agyQuotaTurn?.event).toBeUndefined()
    },
    { timeout: 25_000 },
  )

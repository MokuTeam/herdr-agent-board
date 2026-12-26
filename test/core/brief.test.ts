import { expect, test } from 'bun:test'
import assert from 'node:assert/strict'
import { BRIEF_VERSION, brief, calendarBrief, decisionsBrief, herdrLine, waitReminder } from '../../src/core/brief.ts'
import { t, useLanguage } from '../../src/core/lang.ts'
import type { Config } from '../../src/core/types.ts'
import { oldCode, oldFunction } from '../web/support/old-app.ts'

// The board's texts follow the system language by default: the tests pin English.
// biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
useLanguage('en')

const cfg = {
  categories: [
    { id: 'acme', title: 'Acme', color: 'blue', paths: ['C:\\Clients'] },
    { id: 'beta', title: 'Beta', color: 'blue', paths: ['C:\\Beta'] },
    { id: 'globex', title: 'Globex', color: 'blue', paths: ['C:\\Clients\\Globex'] },
    { id: 'personal', title: 'Personal', color: 'blue', paths: ['C:\\Home'] },
    { id: 'other', title: 'Other', color: 'gray', paths: [] },
  ],
} as unknown as Config

test('brief names the guessed lane and the known ids; reminder quotes the wait', () => {
  const text = brief(cfg, null, 'C:\\Clients\\Globex')
  assert.match(text, /Now: globex \(guessed/)
  assert.match(text, /acme \(Acme\), beta \(Beta\)/)
  assert.match(text, /Card texts in English/)
  assert.match(brief(cfg, { category: 'beta', wait: 'CI' }, 'C:\\X'), /Now: beta\..*Card now: waiting "CI"/s)
  assert.match(brief(cfg, null, 'C:\\X'), /not set, set it now/)
  assert.match(waitReminder({ wait: 'client reply' }), /"client reply"/)
})

test('brief: a session in herdr hears its pane and the skill; one outside herdr hears nothing of it', () => {
  const inside = brief(cfg, null, 'C:\\X', {
    HERDR_ENV: '1',
    HERDR_PANE_ID: 'w1:p3',
    HERDR_TAB_ID: 'w1:t2',
    HERDR_WORKSPACE_ID: 'w1',
  })
  assert.match(inside, /runs in herdr, in pane w1:p3 \(tab w1:t2, workspace w1\)\..*herdr-agents skill/)
  assert.match(
    inside,
    /restarting itself \(a dropped MCP server, changed settings, hooks or skills\), a pane for a server or a login: see the herdr-agents skill\./,
  )
  assert.equal(
    inside.split('\n').at(-1),
    inside.split('\n').find(l => l.includes('herdr-agents')),
  )
  const outside = brief(cfg, null, 'C:\\X', {})
  assert.doesNotMatch(outside, /herdr-agents|runs in herdr/)
  // A pane id alone (a variable left over from a parent shell) is not herdr.
  assert.doesNotMatch(brief(cfg, null, 'C:\\X', { HERDR_PANE_ID: 'w1:p3' }), /runs in herdr/)
})

test('the line about herdr is upstream’s at #51, word for word', () => {
  const theirs = oldFunction(oldCode('src/brief.mjs', ['herdrLine'], {}, '513e441'), 'herdrLine')
  for (const env of [
    { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3', HERDR_TAB_ID: 'w1:t2', HERDR_WORKSPACE_ID: 'w1' },
    { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' },
    { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3', HERDR_WORKSPACE_ID: 'w1' },
    { HERDR_PANE_ID: 'w1:p3' },
    {},
  ])
    assert.equal(herdrLine(env), theirs(env), JSON.stringify(env))
})

test('the board switches language in place: the brief follows', () => {
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: a language setter, not a React hook
    useLanguage('ru')
    assert.match(brief(cfg, null, 'C:\\X'), /Card texts in Russian/)
    assert.equal(t('lane.other'), 'Прочее')
  } finally {
    useLanguage('en')
  }
})

test('the brief tells agents about the schedule', () => {
  const text = brief(
    { categories: [{ id: 'other', title: 'Other', color: 'gray', paths: [] }] } as unknown as Config,
    null,
    'C:\\X',
    {},
  )
  assert.match(text, /board remind <when> "<text>"/)
  assert.match(text, /board every "<cron, 5 fields>"/)
  assert.match(text, /CronCreate or ScheduleWakeup/)
  // #51 told sessions in herdr they can restart themselves: every running one hears it again.
  assert.ok(BRIEF_VERSION >= 5)
})

test('brief: `board secret` only where config.json has sinks, for Claude; without any, the brief is as it was (#273)', () => {
  const none = brief(cfg, null, 'C:X', {})
  assert.equal(brief(cfg, null, 'C:X', {}, 'Claude', null, null, []), none)
  assert.doesNotMatch(none, /board secret/)
  const some = brief(cfg, null, 'C:X', {}, 'Claude', null, null, ['wss', 'vault'])
  assert.match(some, /board secret request --title .*Sinks: wss, vault/)
  assert.equal(some.split('\n').length, none.split('\n').length + 1)
  assert.doesNotMatch(brief(cfg, null, 'C:X', {}, 'Codex', null, null, ['wss']), /board secret/)
})

test('brief: the board’s own store as the one sink says how to ask for a variable and read it; beside other sinks, one line more', () => {
  const none = brief(cfg, null, 'C:X', {})
  const store = brief(cfg, null, 'C:X', {}, 'Claude', null, null, ['store'], false, null, false, null, {}, ['store'])
  assert.match(
    store,
    /board secret request --title "<what for>" --field <NAME>\[:shown\]\.\.\. \[--global \| --profile <id>\]/,
  )
  assert.match(store, /board secret get <NAME> prints it for this session/)
  assert.doesNotMatch(store, /--sink/)
  assert.equal(store.split('\n').length, none.split('\n').length + 1)
  // with sinks of the owner's, their line as it was, the store named at its end
  const plain = brief(cfg, null, 'C:X', {}, 'Claude', null, null, ['wss', 'vault'])
  const mixed = brief(cfg, null, 'C:X', {}, 'Claude', null, null, ['wss', 'vault'], false, null, false, null, {}, [
    'vault',
  ])
  assert.match(mixed, /Sinks: wss, vault \(board secret sinks says what each takes\)\. vault: the board's own store/)
  assert.equal(mixed.replace(/ vault: the board's own store[^\n]*/, ''), plain)
  // the MCP-first brief (#911) says the store's line the same way
  const mcp = brief(cfg, null, 'C:X', {}, 'Claude', null, null, ['store'], false, null, false, null, { mcp: true }, [
    'store',
  ])
  assert.match(mcp, /board secret get <NAME> prints it for this session/)
  assert.doesNotMatch(mcp, /--sink/)
})

test('the calendar (#328): agents hear of board cal only while it is on; off, the brief is as it was', () => {
  const cfg = { categories: [{ id: 'alpha', title: 'Alpha', color: 'blue', paths: [] }] }
  const off = brief(cfg, null, 'C:X', {}, 'Claude', null, null, [])
  assert.equal(brief(cfg, null, 'C:X', {}, 'Claude', null, null, [], false), off)
  assert.doesNotMatch(off, /board cal/)
  const on = brief(cfg, null, 'C:X', {}, 'Claude', null, null, [], true)
  assert.match(on, /- board cal list \[--day <d> \| --from <t> --to <t>\] \[--json\]: the owner's schedule/)
  assert.match(on, /only when the owner asked for that event: --source <id> --asked/)
  assert.doesNotMatch(brief(cfg, null, 'C:X', {}, 'Codex', null, null, [], true), /board cal/)
})

test('MCP-first brief (#911): names MCP tools first, fallback once, and stays no longer than command brief', () => {
  const env = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' }
  const threads = { agents: true, gapSec: 60, share: true, cases: true as const }
  const presence = { state: 'call' as const, since: 1000, by: 'auto' as const }
  for (const agent of ['Claude', 'Codex', 'Antigravity'] as const) {
    const cmd = brief(
      cfg,
      null,
      'C:\\Clients\\Globex',
      env,
      agent,
      presence,
      { agents: true },
      ['vault'],
      true,
      threads,
      true,
      {
        defaults: true,
      },
    )
    const mcp = brief(
      cfg,
      null,
      'C:\\Clients\\Globex',
      env,
      agent,
      presence,
      { agents: true },
      ['vault'],
      true,
      threads,
      true,
      { defaults: true },
      { mcp: true, team: true, ...(agent === 'Claude' ? {} : { session: 'sid-1' }) },
    )
    assert.ok(mcp.length <= cmd.length + 180, `${agent}: mcp=${mcp.length} cmd=${cmd.length}`)
    assert.match(mcp, /Use the `agent-board` MCP server's tools/)
    assert.match(mcp, /- card: op `cat`.*`doing`.*`ask`.*`wait`.*`done`/)
    assert.match(mcp, /- schedule: op `remind`.*`every`.*`list`.*`unschedule`/)
    assert.match(mcp, /- agents: op `list`.*`send`/)
    assert.match(mcp, /- spawn: start another session/)
    assert.match(mcp, /- threads \/ thread:/)
    assert.match(mcp, /- team: op `roster`, `inbox`, `thread`.*`post`.*`reply`.*`react`, `wait`, `agents`/)
    assert.match(mcp, /- Fallback: if the MCP server is unavailable/)
    if (agent === 'Claude') {
      assert.match(mcp, /- cal: read the owner's schedule/)
      assert.match(mcp, /CronCreate and ScheduleWakeup reminders disappear when the Claude session sleeps or restarts/)
      assert.match(mcp, /board secret request/)
      assert.match(mcp, /board todo add/)
      assert.match(mcp, /card op ask/)
      assert.doesNotMatch(mcp, /board --session/)
    } else if (agent === 'Antigravity') {
      assert.match(mcp, /- cal: read the owner's schedule/)
      assert.match(mcp, /board --session sid-1 <command>/)
      assert.doesNotMatch(mcp, /CronCreate/)
    } else {
      assert.doesNotMatch(mcp, /- cal:/)
      assert.match(mcp, /board --session sid-1 <command>/)
      assert.doesNotMatch(mcp, /CronCreate/)
    }
    // Base brief without optional sections is strictly shorter than the command brief.
    const cmdBase = brief(cfg, null, 'C:\\X', env, agent)
    const mcpBase = brief(cfg, null, 'C:\\X', env, agent, null, null, [], false, null, false, null, { mcp: true })
    assert.ok(mcpBase.length <= cmdBase.length, `${agent} base: mcp=${mcpBase.length} cmd=${cmdBase.length}`)
  }
  // team and cal are gated: off when false/omitted.
  const noTeamCal = brief(cfg, null, 'C:\\X', env, 'Claude', null, null, [], false, null, false, null, { mcp: true })
  assert.doesNotMatch(noTeamCal, /- team:/)
  assert.doesNotMatch(noTeamCal, /- cal:/)
  assert.match(calendarBrief(true), /board cal add/)
  assert.match(decisionsBrief({ defaults: true }, true), /`card` op `ask`/)
  assert.match(waitReminder({ wait: 'CI' }, true), /card op doing \/ done \/ wait/)
  assert.match(waitReminder({ wait: 'CI' }, false), /board doing \/ done \/ wait/)
})

test('only explicitly configured native executors get Workdesk guidance in both brief modes', () => {
  const env = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' }
  const configured = { ...cfg, workdesk: { workerBriefSessions: ['worker-id'] } }
  for (const agent of ['Claude', 'Codex'] as const) {
    for (const mcp of [true, false]) {
      const say = (session: string, settings = configured) =>
        brief(settings, null, 'C:\\Work 50%', env, agent, null, null, [], false, null, false, null, {
          mcp,
          workdeskSession: session,
        })
      const worker = say('worker-id')
      const other = say('another-id')
      assert.match(worker, /report_task with status "waiting" and 2–4 options/)
      assert.match(worker, /Notify the Orchestrator/)
      assert.match(worker, /Workdesk rule 10/)
      assert.doesNotMatch(worker, /short question|^- board ask/m)
      assert.doesNotMatch(other, /Workdesk rule|report_task/)
      assert.match(other, mcp ? /ask.*short question/ : /board ask/)
      assert.match(other, /then end your turn/)
      if (agent === 'Claude') {
        assert.match(
          worker,
          /CronCreate and ScheduleWakeup reminders disappear when the Claude session sleeps or restarts/,
        )
        assert.match(
          other,
          /CronCreate and ScheduleWakeup reminders disappear when the Claude session sleeps or restarts/,
        )
      }
    }
  }
})

test("brief with sub-lanes on (#1251): its sub-lane with its lane, and each lane's; off, as before", () => {
  const subs = {
    categories: [
      {
        id: 'acme',
        title: 'Acme',
        color: 'blue',
        paths: ['C:\\Clients'],
        subLanes: [{ id: 'ui', paths: ['C:\\Clients\\Web'] }],
      },
      { id: 'other', title: 'Other', color: 'gray', paths: [] },
    ],
  } as unknown as Config
  const on = { ...subs, subLanes: true } as unknown as Config
  assert.match(
    brief(on, { category: 'acme', subLane: 'ui' }, 'C:\\X'),
    /Now: acme\/ui\. Known: acme \(Acme; acme\/ui\), other \(Other\)\./,
  )
  assert.match(brief(on, null, 'C:\\Clients\\Web\\x'), /Now: acme\/ui \(guessed from the folder/)
  // A sub-lane goes only with the card's own lane.
  assert.match(brief(on, { subLane: 'ui' }, 'C:\\Clients'), /Now: acme \(guessed/)
  // Off: nothing of them.
  assert.match(
    brief(subs, { category: 'acme', subLane: 'ui' }, 'C:\\X'),
    /Now: acme\. Known: acme \(Acme\), other \(Other\)\./,
  )
  assert.match(brief(subs, null, 'C:\\Clients\\Web\\x'), /Now: acme \(guessed from the folder/)
})

test('an owner service with the answer grant: one line on --service-ok and what never to mark (#1402)', () => {
  const cfg = { categories: [] }
  const said = (services: boolean | 'confirm') =>
    brief(cfg, null, '/x', {}, 'Claude', null, null, [], false, null, false, null, { services })
  expect(said(false)).not.toContain('--service-ok')
  expect(
    said(true)
      .split('\n')
      .filter(l => l.includes('--service-ok')),
  ).toHaveLength(1)
  expect(said(true)).toContain('never mark money, logins and access, deletion, releases or messages to other people')
  expect(said('confirm')).toContain('never money, logins and access, deletion, releases or messages to other people')
  // Confirmations are spoken of only once some service may bring them (#1647).
  expect(said(true)).not.toContain('--service-confirm')
  expect(said('confirm')).toContain('--service-confirm (service_confirm) with --option: one release, login or access')
  expect(said('confirm')).toContain('Never mark a question asking for a password, key or secret')
})

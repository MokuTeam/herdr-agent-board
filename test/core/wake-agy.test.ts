// Pure tests for Antigravity CLI (`agy`) sleep, wake and input box parsing (#631):
// `agyDraft`, `agyWakeLine`, `parseAgyResume`, `agyResumeArgv`, `asAgySleepers`,
// `agySleeperPane`, `agySleepingOf`, `agyWoken`, `findAgySleeper`, and `agyProcessOf`.
import { describe, expect, test } from 'bun:test'
import { agyProcessOf } from '../../src/adapters/agy-processes.ts'
import { agyDraft, agyFeedbackSurvey, agyQuotaScreen, agyReplyTail } from '../../src/core/dialogs/agy-dialogs.ts'
import { inputDraft } from '../../src/core/dialogs/input-box.ts'
import {
  type AgySleeper,
  type AgySnapshot,
  agyReportArgs,
  agyResumeArgv,
  agySleeperPane,
  agySleepingOf,
  agySleepLabel,
  agyWakeLine,
  agyWoken,
  asAgySleepers,
  findAgySleeper,
  isAgyProgram,
  parseAgyResume,
} from '../../src/core/wake/agy.ts'

const ID = '509dfc37-b58e-4851-9988-a8c7befe9f0d'
const ID2 = '18fb0773-7c19-4e3d-8e9b-ceadaef29211'
const RULE = '─'.repeat(50)

describe('agyReportArgs (#1525)', () => {
  const at = 1_760_000_000_123
  const seqOn = (platform: string): string | undefined => agyReportArgs('w1:p2', ID, null, at, platform)[8]

  test("the seq is in the unit herdr's own agy hook counts in: nanoseconds in its sh, milliseconds in its PowerShell", () => {
    expect(seqOn('linux')).toBe('1760000000123000000')
    expect(seqOn('darwin')).toBe('1760000000123000000')
    expect(seqOn('win32')).toBe('1760000000123')
  })

  test("herdr takes the hook's next report after the board's, on each platform", () => {
    // herdr drops a report whose seq is not greater than the last one's. The hook's, a millisecond later.
    const next = { linux: 1_760_000_000_124_000_000n, darwin: 1_760_000_000_124_000_000n, win32: 1_760_000_000_124n }
    for (const [platform, hook] of Object.entries(next)) expect(hook).toBeGreaterThan(BigInt(seqOn(platform) ?? 0))
  })

  test('the rest as before: the source, the agent, the conversation, and its transcript when there is one', () => {
    const args = [
      'pane',
      'report-agent-session',
      'w1:p2',
      '--source',
      'herdr:antigravity_cli',
      '--agent',
      'agy',
      '--seq',
    ]
    expect(agyReportArgs('w1:p2', ID, null, at, 'linux')).toEqual([
      ...args,
      '1760000000123000000',
      '--agent-session-id',
      ID,
    ])
    expect(agyReportArgs('w1:p2', ID, '/home/me/a b.jsonl', at, 'linux').slice(9)).toEqual([
      '--agent-session-id',
      ID,
      '--agent-session-path',
      '/home/me/a b.jsonl',
    ])
  })
})

describe('agyDraft', () => {
  const auto = 'Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
  const box = (text: string) => [RULE, `\x1b[38;5;12m>\x1b[0m ${text}`, RULE].join('\n')

  test.each([
    auto,
    'Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    'Plan mode: research & plan only (shift+tab to cycle)',
    'Best-of-N mode: parallel arms, /model to pick models (shift+tab to cycle)',
  ])('only ignores the coloured mode placeholder: %s', hint => {
    expect(agyDraft(box(`\x1b[38;5;8m${hint}\x1b[0m`))).toBe('')
    expect(agyDraft(box(`\x1b[90m${hint}\x1b[39m`))).toBe('')
    expect(agyDraft(box(hint))).toBe(hint)
  })

  test.each(['38;2;128;128;128', '97', '0;90'])('recognises a mode hint in SGR %s', colour => {
    expect(agyDraft(box(`\x1b[${colour}m${auto}\x1b[0m`))).toBe('')
  })

  test.each([27, 0])('distinguishes a hint from a typed copy after a reverse cursor and SGR %i', reset => {
    const cursor = `\x1b[7mA\x1b[${reset}m`
    expect(agyDraft(box(`${cursor}\x1b[38;5;8m${auto.slice(1)}\x1b[0m`))).toBe('')
    expect(agyDraft(box(cursor + auto.slice(1)))).toBe(auto)
  })

  test('keeps typed words, mixed colours and unrelated grey text', () => {
    expect(agyDraft(box(`${auto} please`))).toBe(`${auto} please`)
    expect(agyDraft(box(`explain ${auto}`))).toBe(`explain ${auto}`)
    expect(agyDraft(box(`\x1b[90m${auto.replace('mode:', 'mode:\x1b[39m')}`))).toBe(auto)
    expect(agyDraft(box(`\x1b[48;5;8m${auto}`))).toBe(auto)
    expect(agyDraft(box('\x1b[90mcheck the PR'))).toBe('check the PR')
    expect(agyDraft(box(`\x1b[90m${auto}\x1b[0m\n  draft`))).toBe(`${auto}\n  draft`)
  })

  test('a wrapped mode hint leaves the quota warning at the bottom, a typed copy does not', () => {
    const id = 'a0a00000-0000-4000-8000-000000000003-1'
    const banner = `\x1b[31m⚠ Individual quota reached. Please upgrade your subscription to increase your limits.\n\x1b[90mError ID: ${id}\n`
    const wrapped = auto.replace(' (shift', '\x1b[0m\n  \x1b[90m(shift')
    expect(agyQuotaScreen(banner + box(`\x1b[90m${wrapped}`)).bottom?.id).toBe(id)
    expect(agyQuotaScreen(banner + box(auto)).bottom).toBeNull()
  })

  test('reads empty box, dim placeholder, and user-typed text without affecting Claude inputDraft', () => {
    const empty = [
      '● Done.',
      `\x1b[38;5;8m${RULE}\x1b[0m`,
      '\x1b[38;5;12m>\x1b[0m',
      `\x1b[38;5;8m${RULE}\x1b[0m`,
      '? for shortcuts                                 Gemini 4 Neon · high',
    ].join('\n')
    expect(agyDraft(empty)).toBe('')
    // Claude's inputDraft looks for ❯, never taking an agy box for Claude's.
    expect(inputDraft(empty)).toBeNull()

    const dimPlaceholder = [RULE, '> \x1b[2mAsk anything...\x1b[0m', RULE, 'Gemini 4 Neon'].join('\n')
    expect(agyDraft(dimPlaceholder)).toBe('')

    const typed = [RULE, '> check the PR', '  second line', RULE, 'Gemini 4 Neon'].join('\n')
    expect(agyDraft(typed)).toBe('check the PR\n  second line')
  })

  test('returns null for dialogs, pickers, or incomplete captures', () => {
    const picker = [RULE, '> ', RULE, '❯ Option 1', 'Enter to select · ↑/↓ to navigate'].join('\n')
    expect(agyDraft(picker)).toBeNull()

    const surveyFooter = [
      RULE,
      '> ',
      RULE,
      " How's the CLI experience so far? Help us improve:",
      ' [1] Good  [2] Fine  [3] Bad  [0] Skip',
    ].join('\n')
    expect(agyDraft(surveyFooter)).toBeNull()

    const cut = [RULE, '> hello'].join('\n')
    expect(agyDraft(cut)).toBeNull()

    expect(agyDraft('plain shell output $ ')).toBeNull()
  })
})

describe('agyReplyTail (#1781, #1793)', () => {
  const box = (draft: string, ...under: string[]) => [RULE, `> ${draft}`, RULE, ...under, '? for shortcuts'].join('\n')

  const SIZES = ['0;119t', '8;40;119t', '[8;40;119t', '12;40R', '?64;1;2c', '>0;276;0c', '26;2$y0;119t']
  test.each(['26;2$y', '[?2026;2$y', '?2026;0$y', '6;1$y', ';2$y', '26;2$y[?2027;0$y', ...SIZES])(
    'nobody typed %p',
    draft => {
      expect(agyReplyTail(box(draft))).toBe(true)
      // The board's other readers still see text there until it is cleared.
      expect(agyDraft(box(draft))).toBe(draft)
    },
  )

  const PLAIN = ['5t', '12c', 't', ';', '0;119', '0;119 t', '10;30 tomorrow', '1;2;3', 'see 0;119t', '0;119tt']
  test.each(['', '$y', '2$y', '26;2', 'why 26;2$y', '26;2$y?', '26;7$y', '26;2$y\n  and more', '123456;2$y', ...PLAIN])(
    '%p is left to its owner',
    draft => expect(agyReplyTail(box(draft))).toBe(false),
  )

  test('seen with the survey under it, not under a dialog or without a box', () => {
    const survey = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip']
    expect(agyReplyTail(box('26;2$y', ...survey))).toBe(true)
    expect(agyReplyTail(box('26;2$y', '❯ Allow once', 'Enter to confirm'))).toBe(false)
    expect(agyReplyTail('26;2$y')).toBe(false)
  })
})

describe('agyFeedbackSurvey', () => {
  const SURVEY = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip']

  test('detects the exact HaTS survey fixture at the bottom of an agy pane', () => {
    expect(agyFeedbackSurvey(SURVEY.join('\n'))).toBe(true)

    const ansiSurvey = [
      '● Done.',
      `\x1b[38;5;8m${RULE}\x1b[0m`,
      '\x1b[38;5;12m>\x1b[0m \x1b[2mAsk anything...\x1b[0m',
      `\x1b[38;5;8m${RULE}\x1b[0m`,
      `\x1b[1m${SURVEY[0]}\x1b[0m`,
      `\x1b[38;5;14m${SURVEY[1]}\x1b[0m`,
      `\x1b[38;5;8m${RULE}\x1b[0m`,
      '? for shortcuts                                 Gemini 4 Neon · high',
      '',
    ].join('\n')
    expect(agyFeedbackSurvey(ansiSurvey)).toBe(true)

    const bareWithRules = ['● Done.', RULE, ...SURVEY, RULE].join('\n')
    expect(agyFeedbackSurvey(bareWithRules)).toBe(true)
  })

  test.each([
    ['its options', [SURVEY[0], ' [1] Good  [2] Fine', ' [3] Bad  [0] Skip']],
    ['its question', [" How's the CLI experience so far? Help", ' us improve:', SURVEY[1]]],
    [
      'a word',
      [" How's the CLI exper", 'ience so far? Help us improve:', ' [1] Good  [2] Fi', 'ne  [3] Bad  [0] Skip'],
    ],
  ])('a narrow pane that wraps %s hides neither the survey nor that the box is not free (#1779)', (_, lines) => {
    const screen = [RULE, '> ', RULE, ...lines, '? for shortcuts'].join('\n')
    expect(agyFeedbackSurvey(screen)).toBe(true)
    expect(agyDraft(screen)).toBeNull()
  })

  test('does not match when the user has typed text in the input box, or on real model questions and dialogs', () => {
    const withDraft = [RULE, '> check the PR', RULE, ...SURVEY, '? for shortcuts   Gemini 4 Neon'].join('\n')
    expect(agyFeedbackSurvey(withDraft)).toBe(false)

    const lineBetween = [RULE, '> my words', RULE, 'esc again to clear', ...SURVEY].join('\n')
    expect(agyFeedbackSurvey(lineBetween)).toBe(false)

    const modelQuestion = ['Which approach do you prefer?', ' [1] Option A  [2] Option B  [3] Option C  [0] Skip'].join(
      '\n',
    )
    expect(agyFeedbackSurvey(modelQuestion)).toBe(false)

    const numberedList = ['1. Yes, apply the patch', '2. No, keep it as is'].join('\n')
    expect(agyFeedbackSurvey(numberedList)).toBe(false)

    const permissionDialog = [
      'Yes, allow tool call',
      '❯ Allow once',
      '  Deny',
      'Enter to confirm · ↑/↓ to navigate',
    ].join('\n')
    expect(agyFeedbackSurvey(permissionDialog)).toBe(false)

    const quotedInScrollback = [
      ...SURVEY,
      '● Continuing with the next task.',
      RULE,
      '> ',
      RULE,
      '? for shortcuts   Gemini 4 Neon',
    ].join('\n')
    expect(agyFeedbackSurvey(quotedInScrollback)).toBe(false)
    // An empty line inside, or a line more at its end, and it is somebody's text.
    expect(agyFeedbackSurvey([SURVEY[0], '', SURVEY[1]].join('\n'))).toBe(false)
    expect(agyFeedbackSurvey([...SURVEY, 'they asked'].join('\n'))).toBe(false)
    expect(agyFeedbackSurvey(`I saw ${SURVEY[0]}\n${SURVEY[1]}`)).toBe(false)

    expect(agyFeedbackSurvey([RULE, '> ', RULE, '? for shortcuts'].join('\n'))).toBe(false)
  })
})

describe('agyWakeLine and parseAgyResume', () => {
  test('accepts UUIDs and rejects paths, pane keys, and shell metacharacters', () => {
    expect(agyWakeLine(ID)).toBe(`board resume --agy ${ID}`)
    expect(agyWakeLine('pane-w1:p1')).toBeNull()
    expect(agyWakeLine('/tmp/session.jsonl')).toBeNull()
    expect(agyWakeLine(`${ID};rm -rf /`)).toBeNull()

    expect(parseAgyResume(['--agy', ID])).toBe(ID)
    expect(parseAgyResume([ID.toUpperCase(), '--agy'])).toBe(ID.toUpperCase())
    expect(() => parseAgyResume(['--agy'])).toThrow(/which Antigravity session/)
    expect(() => parseAgyResume(['--agy', 'not-a-uuid'])).toThrow(/not an Antigravity conversation id/)
  })
})

describe('agyResumeArgv and isAgyProgram', () => {
  test('recognises agy binary names across platforms', () => {
    expect(isAgyProgram('agy')).toBe(true)
    expect(isAgyProgram('/usr/local/bin/agy')).toBe(true)
    expect(isAgyProgram('C:\\Users\\dev\\AppData\\Local\\agy.exe')).toBe(true)
    expect(isAgyProgram('agy.cmd')).toBe(true)
    expect(isAgyProgram('claude')).toBe(false)
    expect(isAgyProgram('pi')).toBe(false)
  })

  test('keeps interactive flags, drops session/print flags, and falls back to launch.agy', () => {
    const kept = agyResumeArgv(
      [
        '/usr/local/bin/agy',
        '--dangerously-skip-permissions',
        '--conversation',
        ID2,
        '--mode',
        'auto',
        '--model=gemini-4-neon-high',
        '--add-dir',
        '/work/Проект 50%',
        '-c',
        '--print',
        '--output-format',
        'json',
        'initial prompt text',
        '--',
        'ignored tail',
      ],
      ID,
    )
    expect(kept).toEqual({
      argv: [
        '/usr/local/bin/agy',
        '--dangerously-skip-permissions',
        '--mode',
        'auto',
        '--model=gemini-4-neon-high',
        '--add-dir',
        '/work/Проект 50%',
        '--conversation',
        ID,
      ],
    })

    // Empty argv falls back to launch.agy.
    expect(agyResumeArgv([], ID, ['agy', '--dangerously-skip-permissions'])).toEqual({
      argv: ['agy', '--dangerously-skip-permissions', '--conversation', ID],
    })

    // Unknown --flag=value is kept; unknown --flag without = is refused.
    expect(agyResumeArgv(['agy', '--custom=1'], ID)).toEqual({
      argv: ['agy', '--custom=1', '--conversation', ID],
    })
    expect(agyResumeArgv(['agy', '--unknown-flag', 'val'], ID)).toEqual({
      error: 'its command line has an option wake cannot read: --unknown-flag',
    })
  })
})

describe('asAgySleepers, panes, sleepingOf, woken, findAgySleeper', () => {
  const sleeper: AgySleeper = {
    session: ID,
    name: 'Gemini Dev',
    pane: 'w5:p9',
    workspace: 'w5',
    workspaceLabel: 'Server',
    cwd: '/work/Проект x 50%',
    argv: ['agy', '--dangerously-skip-permissions'],
    slept_at: Date.UTC(2026, 10, 23, 15, 0, 0),
  }

  test('validates sleepers, drops broken entries, and preserves unknown fields', () => {
    expect(asAgySleepers('nope')).toBeNull()
    expect(
      asAgySleepers({
        [ID]: { ...sleeper, extraField: 42 },
        badKey: { ...sleeper, session: 'badKey' },
        [ID2]: { ...sleeper, session: ID2, argv: [123] },
      }),
    ).toEqual({ [ID]: { ...sleeper, extraField: 42 } })
  })

  test('matches sleeper pane by 💤 label or cwd, lists sleepingOf, detects woken, and finds by id/pane/name', () => {
    const snap: AgySnapshot = {
      workspaces: [{ workspace_id: 'w5', label: 'Live Server' }],
      panes: [{ pane_id: 'w5:p9', workspace_id: 'w5', cwd: '/work/Проект x 50%', label: agySleepLabel(sleeper) }],
    }
    expect(agySleeperPane(snap, sleeper)?.pane_id).toBe('w5:p9')
    expect(agySleepingOf(snap, { [ID]: sleeper })).toEqual([
      {
        name: 'Gemini Dev',
        pane: 'w5:p9',
        session: ID,
        workspace: 'Live Server',
        slept_at: '2026-11-23T15:00:00.000Z',
        exited: false,
        agent: 'agy',
        cwd: '/work/Проект x 50%',
      },
    ])

    // Pane replaced by an agent or gone: pane becomes '' (wakes in a new tab).
    const gone: AgySnapshot = { workspaces: [], panes: [] }
    expect(agySleeperPane(gone, sleeper)).toBeUndefined()
    expect(agySleepingOf(gone, { [ID]: sleeper })[0]?.pane).toBe('')
    expect(agySleepingOf(gone, { [ID]: sleeper })[0]?.workspace).toBe('Server')

    // Running again in any pane -> woken.
    expect(
      agyWoken(
        { panes: [{ pane_id: 'w5:p12', agent: 'agy', agent_session: { value: ID.toUpperCase() } }] },
        { [ID]: sleeper },
      ),
    ).toEqual([ID])

    // findAgySleeper matches UUID, pane, name (case-insensitive) and name with [hex] ref.
    const map = { [ID]: sleeper }
    expect(findAgySleeper(ID, map)).toEqual(sleeper)
    expect(findAgySleeper(ID.toUpperCase(), map)).toEqual(sleeper)
    expect(findAgySleeper('w5:p9', map)).toEqual(sleeper)
    expect(findAgySleeper('gemini dev [509dfc37]', map)).toEqual(sleeper)
    expect(findAgySleeper('other', map)).toBeUndefined()
  })
})

describe('agyProcessOf', () => {
  test('extracts the foreground agy process and ignores child MCP servers', () => {
    const answer = {
      process_info: {
        foreground_process_group_id: 745570,
        foreground_processes: [
          { pid: 745592, name: 'bun', argv: ['bun', 'cli.ts', 'mcp', '--agents'] },
          { pid: 745570, name: 'agy', argv: ['agy', '--dangerously-skip-permissions', '--conversation', ID] },
        ],
      },
    }
    expect(agyProcessOf(answer)).toEqual({
      pid: 745570,
      argv: ['agy', '--dangerously-skip-permissions', '--conversation', ID],
    })
    expect(
      agyProcessOf({ process_info: { foreground_processes: [{ pid: 1, name: 'claude', argv: ['claude'] }] } }),
    ).toBeNull()
  })
})

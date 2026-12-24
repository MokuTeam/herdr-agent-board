// `--model` on the resume forms (#1117): `board resume <id> [--profile <p>] --model <m>` and
// `board resume --agy <id> --model <m>`, which board switch types into a pane to start the target on
// the model asked for. Only a plain model can be typed. Claude's inferred model (#1353) goes
// straight into argv, so the shell never interprets the brackets in opus[1m].
import { describe, expect, test } from 'bun:test'
import { modelBack, parseResume, plainModel, resumePlan } from '../../src/core/resume.ts'
import {
  agyFallbackArgv,
  agyResumeArgv,
  agyWakeLine,
  parseAgyResume,
  parseAgyResumeArgs,
} from '../../src/core/wake/agy.ts'
import { wakeLine } from '../../src/core/wake/rules.ts'

const SID = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const AGY = '3d4e5f60-7182-4a3b-8c4d-e5f6a7b8c9d0'
const HOME = '/home/u'

/** Words that are not a model a pane may be given: a space, shell syntax, quotes, an option, other alphabets, nothing. */
const NOT_MODELS = ['opus 4', 'opus;rm -rf /', '$(id)', "o'pus", '"opus"', '-x', '--verbose', 'опус', 'opus%20', '']

describe('the model Claude resumes on (#1353)', () => {
  const plan = (runningModel: string | null, profileModel: unknown, modelWant = '', model?: string) =>
    resumePlan({
      session: SID,
      runningModel,
      profileModel,
      card: { modelWant, profileDir: 'C:\\Users\\Имя Фамилия 100%\\.claude-work' },
      profiles: [],
      launch: undefined,
      env: {},
      home: 'C:\\Users\\u',
      platform: 'win32',
      ...(model && { model }),
    })
  const on = (name: string) => ['claude', '--model', name, '--resume', SID]

  test('the same family takes the setting verbatim, including an explicit version or window', () => {
    const work = plan('Opus 5.5', 'opus[1m]', 'opus')
    expect(work.argv).toEqual(on('opus[1m]'))
    expect(work.env.CLAUDE_CONFIG_DIR).toBe('C:\\Users\\Имя Фамилия 100%\\.claude-work')
    expect(plan('claude-opus-5-5[1m]', 'opus').argv).toEqual(on('opus'))
    expect(plan('Claude Sonnet 5', 'claude-sonnet-5-5').argv).toEqual(on('claude-sonnet-5-5'))
    expect(wakeLine(SID, 'work', 'opus[1m]')).toBeNull()
  })

  test('the running family wins over a different setting and a start alias, keeping its own window', () => {
    expect(plan('Sonnet 5', 'opus[1m]', 'opus').argv).toEqual(on('sonnet'))
    expect(plan('Sonnet 5', 'opus').argv).toEqual(on('sonnet'))
    expect(plan('Opus 5.5 (1M context)', 'sonnet').argv).toEqual(on('opus[1m]'))
    expect(plan('claude-opus-5-5[1m]', null).argv).toEqual(on('opus[1m]'))
    expect(plan('claude-3-5-haiku-20241022', 1).argv).toEqual(on('haiku'))
    expect(plan('claude-fable-5-2', 'fable;id').argv).toEqual(on('fable'))
    expect(plan('Opus 5.5', 'other/claude-opus-5-5').argv).toEqual(on('opus'))
  })

  test('opusplan keeps both its planning and execution families', () => {
    expect(plan('Opus 5.5', 'opusplan').argv).toEqual(on('opusplan'))
    expect(plan('claude-sonnet-5-5', 'opusplan').argv).toEqual(on('opusplan'))
    expect(plan('Haiku 5', 'opusplan').argv).toEqual(on('haiku'))
  })

  test('the last --model in launch and profile args takes precedence over settings.json', () => {
    const args = (runningModel: string, launch: string[], profile: string[] = []) =>
      resumePlan({
        session: SID,
        card: null,
        profile: 'work',
        profiles: [{ id: 'work', dir: '/work', title: 'Work', color: '', hidden: false, args: profile }],
        runningModel,
        profileModel: 'opus[1m]',
        launch: { claude: ['claude', ...launch] },
        home: HOME,
        env: {},
      }).argv
    const pin = ['--model', 'claude-opus-5-5']
    expect(args('Opus 5.5', pin)).toEqual(on('claude-opus-5-5'))
    expect(args('Opus 5.5', pin, ['--model=opusplan'])).toEqual(on('opusplan'))
    expect(args('Opus 5.5', pin, ['--model=sonnet'])).toEqual(on('opus'))
    expect(args('Sonnet 5', ['--model=opus'], ['--model', 'sonnet[1m]'])).toEqual(on('sonnet[1m]'))
    expect(args('Sonnet 5', pin)).toEqual(on('sonnet'))
  })

  test('a full start name stays pinned unless switch gives an explicit model', () => {
    for (const pin of ['claude-opus-5-5', 'claude-opus-5-5[1m]', 'us.anthropic.claude-haiku-5-5-v1:0']) {
      expect(plan('Opus 5.5', 'opus', pin).argv).toEqual(on(pin))
      expect(plan(null, null, pin).argv).toEqual(on(pin))
      expect(plan('Opus 5.5', 'opus', pin, 'sonnet').argv).toEqual(on('sonnet'))
    }
  })

  test('a setting or a start alias alone cannot identify the model that ran', () => {
    const models = [null, '', 'gpt-5', 'claude-unknown', 'claude-bridge/claude-opus-5-5', 'superopus', 'opus-other']
    for (const unknown of models) {
      expect(plan(unknown, 'opus', 'sonnet').argv).toEqual(['claude', '--resume', SID])
    }
    expect(plan(null, 'opus', 'other/claude-opus-5-5').argv).toEqual(['claude', '--resume', SID])
  })
})

describe('the model a move back to Claude Code starts on (#1178)', () => {
  const back = (ran: string | undefined, profileModel?: unknown, want?: string, args: string[] = [], fits = true) =>
    modelBack({ program: ['claude', ...args], profileModel, want, ran, fits })

  test('as a wake would: the profile’s setting for its own family, else the alias of the family that ran', () => {
    expect(back('claude-opus-5-5', 'opus[1m]')).toEqual({ setting: 'opus[1m]' })
    expect(back('claude-haiku-5-5', 'opus[1m]')).toEqual({ model: 'haiku' })
    expect(back('claude-haiku-5-5')).toEqual({ model: 'haiku' })
    expect(back('claude-sonnet-5-5', 'opusplan')).toEqual({ setting: 'opusplan' })
    expect(back('claude-haiku-5-5', 'opus', undefined, ['--model', 'haiku'])).toEqual({ setting: 'haiku' })
    expect(back('us.anthropic.claude-haiku-5-5-v1:0', 'opus')).toEqual({ model: 'haiku' })
  })

  test('nothing known of it: the profile’s default, named when it is a model name', () => {
    for (const ran of [undefined, '', 'unknown', 'gpt-5', 'gemini-4-neon-high']) {
      expect(back(ran, 'opus')).toEqual({ setting: 'opus' })
      expect(back(ran, 'opus;rm -rf /')).toEqual({})
      expect(back(ran)).toEqual({})
    }
  })

  test('a full name its start asked for wins, not on the line when a line cannot carry it; an alias is no pin', () => {
    expect(back('claude-haiku-5-5', 'opus', 'claude-opus-5-5')).toEqual({ model: 'claude-opus-5-5' })
    expect(back('claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5')).toEqual({ setting: 'claude-opus-5-5' })
    for (const own of ['sonnet', 'opus', 'opus[1m]', undefined])
      for (const fits of [true, false])
        expect(back('claude-opus-5-5', own, 'claude-opus-5-5[1m]', [], fits)).toEqual({ pin: 'claude-opus-5-5[1m]' })
    expect(back('claude-opus-5-5', 'opus', 'haiku')).toEqual({ setting: 'opus' })
  })

  test('a [1m] profile is not left for a model without it unless the conversation fits: its default, and the model to pick', () => {
    const long = (ran: string, own?: string, want?: string, args?: string[]) => back(ran, own, want, args, false)
    expect(long('claude-haiku-5-5', 'opus[1m]')).toEqual({ setting: 'opus[1m]', last: 'haiku' })
    expect(long('claude-haiku-5-5', 'haiku', undefined, ['--model', 'opus[1m]'])).toEqual({
      setting: 'opus[1m]',
      last: 'haiku',
    })
    expect(long('claude-opus-5-5', 'opus[1m]', 'claude-haiku-4-5')).toEqual({
      setting: 'opus[1m]',
      last: 'claude-haiku-4-5',
    })
    // Its own family stays its own setting; a profile without [1m] has no larger window to lose.
    expect(long('claude-opus-5-5', 'opus[1m]')).toEqual({ setting: 'opus[1m]' })
    expect(long('claude-haiku-5-5', 'opus')).toEqual({ model: 'haiku' })
    expect(long('claude-haiku-5-5')).toEqual({ model: 'haiku' })
    // A [1m] of the log no line can carry and no card pins: not taken for the family without it.
    expect(back('claude-sonnet-4-6[1m]', 'opus')).toEqual({ setting: 'opus', last: 'sonnet[1m]' })
  })

  test('a model for the line always goes on it, one kept off it never could', () => {
    for (const ran of ['claude-opus-5-5', 'claude-haiku-5-5', 'Sonnet 5 (1M context)'])
      for (const want of [undefined, 'claude-opus-5-5[1m]', 'us.anthropic.claude-haiku-5-5-v1:0']) {
        const { model, pin, last } = back(ran, 'fable', want)
        const line = wakeLine(SID, 'work', model ?? pin ?? last)
        expect(line).toBe(model ? `board resume ${SID} --profile work --model ${model}` : null)
      }
  })
})

test('a plain model: letters, digits, dot, underscore, colon and dash, not a dash first', () => {
  for (const m of ['opus', 'claude-opus-4-1', 'sonnet', 'gemini-3.1-pro', 'vendor:model_v2', '4o'])
    expect(plainModel(m)).toBe(true)
  for (const m of NOT_MODELS) expect(plainModel(m)).toBe(false)
})

describe('board resume <id> --model', () => {
  test('parsed in any order beside --profile; a word that is not a plain model refused with the usage', () => {
    expect(parseResume([SID, '--model', 'opus'])).toEqual({ session: SID, model: 'opus' })
    expect(parseResume(['--model', 'opus', SID, '--profile', 'work'])).toEqual({
      session: SID,
      profile: 'work',
      model: 'opus',
    })
    expect(parseResume([SID])).toEqual({ session: SID })
    expect(() => parseResume([SID, '--model'])).toThrow(/--model needs a model name.*--model <name>/)
    for (const m of NOT_MODELS) expect(() => parseResume([SID, '--model', m])).toThrow(/--model needs a model name/)
  })

  test('Claude runs with --model before --resume, in place of one launch.args or the profile had', () => {
    const plan = (o: { model?: string; args?: string[]; profileArgs?: string[] }) =>
      resumePlan({
        session: SID,
        ...(o.model !== undefined && { model: o.model }),
        profile: 'work',
        card: null,
        profiles: [
          {
            id: 'work',
            title: 'Work',
            dir: '/home/u/.claude-work',
            color: '#888888',
            hidden: false,
            ...(o.profileArgs && { args: o.profileArgs }),
          },
        ],
        launch: { ...(o.args && { args: o.args }) },
        env: {},
        home: HOME,
        platform: 'linux',
      }).argv
    expect(plan({})).toEqual(['claude', '--resume', SID])
    expect(plan({ model: 'opus' })).toEqual(['claude', '--model', 'opus', '--resume', SID])
    expect(plan({ model: 'opus', args: ['--model', 'haiku', '--verbose'], profileArgs: ['--model=sonnet'] })).toEqual([
      'claude',
      '--verbose',
      '--model',
      'opus',
      '--resume',
      SID,
    ])
    // Without one, what launch.args and the profile say stays as it was.
    expect(plan({ args: ['--model', 'haiku'], profileArgs: ['--model=sonnet'] })).toEqual([
      'claude',
      '--model',
      'haiku',
      '--model=sonnet',
      '--resume',
      SID,
    ])
    expect(() => plan({ model: 'opus;id' })).toThrow(/not a model name/)
  })

  test('the wake line carries the model after the profile; without one it is the line it was', () => {
    expect(wakeLine(SID)).toBe(`board resume ${SID}`)
    expect(wakeLine(SID, 'work')).toBe(`board resume ${SID} --profile work`)
    expect(wakeLine(SID, 'work', 'opus')).toBe(`board resume ${SID} --profile work --model opus`)
    expect(wakeLine(SID, null, 'claude-opus-4-1')).toBe(`board resume ${SID} --model claude-opus-4-1`)
    // A profile that is not plain is left out, as before; a model that is not plain gives no line at all.
    expect(wakeLine(SID, 'Work profile', 'opus')).toBe(`board resume ${SID} --model opus`)
    for (const m of NOT_MODELS) expect(wakeLine(SID, 'work', m)).toBeNull()
    expect(wakeLine('pane-w1:p1', 'work', 'opus')).toBeNull()
  })
})

describe('board resume --agy <id> --model', () => {
  test('parsed beside --agy; the old parser still gives the id alone', () => {
    expect(parseAgyResumeArgs(['--agy', AGY])).toEqual({ session: AGY })
    expect(parseAgyResumeArgs(['--model', 'gemini-3.1-pro', '--agy', AGY])).toEqual({
      session: AGY,
      model: 'gemini-3.1-pro',
    })
    expect(parseAgyResume(['--agy', AGY, '--model', 'gemini-3.1-pro'])).toBe(AGY)
    expect(() => parseAgyResumeArgs(['--agy', AGY, '--model'])).toThrow(/--model needs a model name.*--model <name>/)
    for (const m of NOT_MODELS)
      expect(() => parseAgyResumeArgs(['--agy', AGY, '--model', m])).toThrow(/--model needs a model name/)
    expect(() => parseAgyResumeArgs(['--agy', '--model', 'opus'])).toThrow(/which Antigravity session/)
  })

  test('the wake line carries the model; without one it is the line it was', () => {
    expect(agyWakeLine(AGY)).toBe(`board resume --agy ${AGY}`)
    expect(agyWakeLine(AGY, 'gemini-3.1-pro')).toBe(`board resume --agy ${AGY} --model gemini-3.1-pro`)
    for (const m of NOT_MODELS) expect(agyWakeLine(AGY, m)).toBeNull()
  })

  test('agy runs with the model named in place of the one its command line or launch.agy had', () => {
    const argv = ['agy', '--model', 'old', '--sandbox', '--model=older', '--effort', 'high']
    expect(agyResumeArgv(argv, AGY, ['agy'], 'new')).toEqual({
      argv: ['agy', '--sandbox', '--effort', 'high', '--model', 'new', '--conversation', AGY],
    })
    expect(agyResumeArgv([], AGY, ['agy', '--model', 'old'], 'new')).toEqual({
      argv: ['agy', '--model', 'new', '--conversation', AGY],
    })
    // Without one: as before, the model it had kept.
    expect(agyResumeArgv(argv, AGY, ['agy'])).toEqual({
      argv: ['agy', '--model', 'old', '--sandbox', '--model=older', '--effort', 'high', '--conversation', AGY],
    })
    expect(agyResumeArgv(['agy', '--unknown-flag'], AGY, ['agy'], 'new')).toEqual({
      error: 'its command line has an option wake cannot read: --unknown-flag',
    })
  })

  test('a command line wake cannot read: launch.agy as it is, one --model, the named one', () => {
    const launch = ['agy', '--model', 'old', '--unknown-flag', '--model=older', '-x']
    expect(agyFallbackArgv(launch, AGY, 'new')).toEqual([
      'agy',
      '--unknown-flag',
      '-x',
      '--model',
      'new',
      '--conversation',
      AGY,
    ])
    // Without one: launch.agy as it was, as before.
    expect(agyFallbackArgv(launch, AGY)).toEqual([...launch, '--conversation', AGY])
    expect(agyFallbackArgv([], AGY, 'new')).toEqual(['agy', '--model', 'new', '--conversation', AGY])
  })
})

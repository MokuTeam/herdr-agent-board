import { expect, test } from 'bun:test'
import { brief, herdrLine } from '../../src/core/brief.ts'
import { categoryFor, normalizeConfig } from '../../src/core/categories.ts'
import {
  codexHookHashes,
  herdrCodexCommand,
  labelHerdrHook,
  planCodexHooks,
  untrustedCodexHooks,
} from '../../src/core/codex-hooks.ts'
import { languageName } from '../../src/core/lang.ts'
import { oldSource } from '../web/support/old-app.ts'

const script = 'C:\\Work\\agent-board\\папка 100%\\src\\entrypoints\\codex-hook.ts'
type HookGroup = { matcher?: string; hooks: { type: string; command: string }[] }

test('Codex install preserves herdr, other hooks and unknown fields, and is idempotent', () => {
  const herdr = { type: 'command', command: 'herdr-agent-state.ps1 session' }
  const input = {
    description: 'mine',
    hooks: {
      SessionStart: [{ matcher: 'startup|resume', hooks: [herdr] }],
      Stop: [{ hooks: [{ type: 'command', command: 'ingest.py' }] }],
    },
  }
  const before = structuredClone(input)
  const next = planCodexHooks(input, script)
  expect(input).toEqual(before)
  expect(next.description).toBe('mine')
  const hooks = next.hooks as Record<string, unknown[]>
  expect(hooks.SessionStart?.[0]).toEqual(input.hooks.SessionStart[0])
  expect(hooks.Stop).toEqual([...input.hooks.Stop, hooks.UserPromptSubmit?.[0]])
  expect(hooks.UserPromptSubmit).toHaveLength(1)
  expect(hooks.UserPromptSubmit).toMatchObject([
    {
      hooks: [
        { command: 'bun "C:/Work/agent-board/папка 100%/src/entrypoints/codex-hook.ts" --herdr-agent-board-hook' },
      ],
    },
  ])
  expect(planCodexHooks(next, script)).toEqual(next)
})

test('moved installs replace only board Codex commands, even in a shared matcher group', () => {
  const next = planCodexHooks(
    {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: 'command', command: 'bun C:/old/agent-board/src/entrypoints/codex-hook.ts' },
              { type: 'command', command: 'keep-me' },
            ],
          },
        ],
      },
    },
    script,
  )
  expect(JSON.stringify(next)).not.toContain('C:/old')
  expect(JSON.stringify(next)).toContain('keep-me')
  expect(JSON.stringify(next)).toContain('C:/Work/agent-board/папка 100%/src/entrypoints/codex-hook.ts')
})

test('marked hooks survive relocation between arbitrary checkout names and remove duplicate owned hooks', () => {
  for (const [old, current] of [
    ['/tmp/one/src/entrypoints/codex-hook.ts', '/tmp/two/src/entrypoints/codex-hook.ts'],
    ['C:\\Код 100%\\one\\src\\entrypoints\\codex-hook.ts', 'D:\\Работа 100%\\two\\src\\entrypoints\\codex-hook.ts'],
  ] as const) {
    const initial = planCodexHooks({}, old)
    const before = structuredClone(initial)
    const moved = planCodexHooks(initial, current)
    expect(initial).toEqual(before)
    expect(JSON.stringify(moved)).not.toContain(old.replace(/\\/g, '/'))
    expect(JSON.stringify(moved)).toContain(current.replace(/\\/g, '/'))
    const hooks = moved.hooks as Record<string, HookGroup[]>
    const oldHooks = initial.hooks as Record<string, HookGroup[]>
    hooks.SessionStart?.push({
      matcher: 'resume',
      hooks: [...(oldHooks.SessionStart?.[0]?.hooks ?? []), { type: 'command', command: 'keep-me' }],
    })
    const fixed = planCodexHooks(moved, current)
    const entries = (fixed.hooks as Record<string, HookGroup[]>).SessionStart ?? []
    expect(entries.flatMap(e => e.hooks).filter(h => h.command.includes('--herdr-agent-board-hook'))).toHaveLength(1)
    expect(entries).toContainEqual({ matcher: 'resume', hooks: [{ type: 'command', command: 'keep-me' }] })
    expect(planCodexHooks(fixed, current)).toEqual(fixed)
  }
})

test('hook ownership never comes from a filename, quoted reference, wrapper or marker substring alone', () => {
  const foreign = [
    'bun "/other/project/src/entrypoints/codex-hook.ts"',
    'echo "bun C:/old/agent-board/src/entrypoints/codex-hook.ts"',
    'echo "bun /old/src/entrypoints/codex-hook.ts --herdr-agent-board-hook"',
    'bun "/old/agent-board/src/entrypoints/codex-hook.ts" && keep-me',
    'bun "/old/src/entrypoints/codex-hook.ts" --herdr-agent-board-hook-other',
    'bun "/old/src/entrypoints/codex-hook.ts.backup" --herdr-agent-board-hook',
  ].map(command => ({ type: 'command', command }))
  const settings = { hooks: { SessionStart: [{ matcher: 'resume', hooks: foreign }] } }
  const next = planCodexHooks(settings, '/current/src/entrypoints/codex-hook.ts')
  expect((next.hooks as Record<string, unknown[]>).SessionStart?.[0]).toEqual(settings.hooks.SessionStart[0])
})

test("malformed hook structures are rejected without replacing someone else's configuration", () => {
  for (const settings of [null, [], 42, { hooks: [] }, { hooks: { SessionStart: 'mine' } }])
    expect(() => planCodexHooks(settings, script)).toThrow('left as it was')
})

// The one line of the brief #321 changed since, for every agent alike.
const legacyBrief = (text: string) =>
  text
    .replace(/^- For a long-running external process,.*\n/m, '')
    .replace(
      "  Claude's CronCreate and ScheduleWakeup reminders disappear when the Claude session sleeps or restarts. Board reminders survive both. Use Board reminders for anything due later than a few minutes.",
      "  More reliable than CronCreate or ScheduleWakeup: those live in this Claude process and die when the idle session is put to sleep; the board's entries survive sleep and restarts. Use it for anything due later than a few minutes.",
    )

const DOING_THEN = '- board doing "<3-8 words>": when you start a distinct task.'
const DOING_NOW =
  '- board doing "<3-8 words>": when you start a distinct task, and again when you move to its next step.'

test('the shared brief stays byte-identical for Claude and pi bridge sessions', () => {
  const source = oldSource('src/core/brief.ts', '2273df2')
    .replace(/^import .*\n/gm, '')
    .replace(/^export /gm, '')
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
  const old = new Function('categoryFor', 'languageName', `${js}\nreturn { brief, herdrLine }`)(
    categoryFor,
    languageName,
  ) as {
    brief: typeof brief
    herdrLine: typeof herdrLine
  }
  const cfg = normalizeConfig({ categories: [{ id: 'work', title: 'Работа 100%', paths: ['C:\\Work\\Имя %'] }] })
  const card = { category: 'work', doing: 'review 126', wait: 'CI', ask: 'Push?' }
  for (const env of [
    {},
    { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' },
    {
      HERDR_ENV: '1',
      HERDR_PANE_ID: 'w1:p2',
      HERDR_TAB_ID: 'w1:t1',
      HERDR_WORKSPACE_ID: 'w1',
      PI_CODING_AGENT: '1',
    },
  ]) {
    expect(herdrLine(env)).toBe(old.herdrLine(env))
    const then = old.brief(cfg, card, 'C:\\Work\\Имя %', env)
    expect(then).toContain(DOING_THEN)
    const current = brief(cfg, card, 'C:\\Work\\Имя %', env)
    const laneLine =
      '- To contact a category master use `board send --lane <id[/sub]> "<text>"`. Check assignments with `board lane-master <id[/sub]>`. Check before retrying an unconfirmed delivery.'
    expect(current).toContain(laneLine)
    const prior = current.replace(`${laneLine}\n`, '')
    expect(env.HERDR_ENV && !env.PI_CODING_AGENT ? legacyBrief(prior) : prior).toBe(then.replace(DOING_THEN, DOING_NOW))
  }
  const codex = brief(cfg, card, 'C:\\Work\\Имя %', {}, 'Codex')
  expect(codex).toContain('every Codex session')
  expect(codex).not.toContain('CronCreate')
  expect(codex).not.toContain('Claude process')
})

test('labels name the board hooks in /hooks (statusMessage); without them the entries are as before', () => {
  const herdr = { type: 'command', command: "bash '/x/herdr-agent-state.sh' session", timeout: 10 }
  const input = { hooks: { SessionStart: [{ hooks: [herdr] }] } }
  const plain = planCodexHooks(input, script)
  expect(JSON.stringify(plain)).not.toContain('statusMessage')
  const labels = { SessionStart: 'Борда: карточка сессии', UserPromptSubmit: 'Борда: обновление карточки' }
  const named = planCodexHooks(plain, script, labels)
  const hooks = named.hooks as Record<string, { hooks: { command: string; statusMessage?: string }[] }[]>
  const ours = (event: string) => hooks[event]?.flatMap(g => g.hooks).filter(h => h.command.includes('codex-hook.ts'))
  expect(ours('SessionStart')).toMatchObject([{ statusMessage: 'Борда: карточка сессии' }])
  expect(ours('UserPromptSubmit')).toMatchObject([{ statusMessage: 'Борда: обновление карточки' }])
  // herdr's entry is not the board's to name here, and a second run changes nothing.
  expect(hooks.SessionStart?.flatMap(g => g.hooks).find(h => h.command.includes('herdr-agent-state'))).toEqual(herdr)
  expect(planCodexHooks(named, script, labels)).toEqual(named)
})

test("herdr's Codex hook gets its label once; nothing to change is null", () => {
  const command = "bash '/x/herdr-agent-state.sh' session"
  const input = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command }] },
        { hooks: [{ type: 'command', command: `echo ${command}` }] },
      ],
    },
  }
  const next = labelHerdrHook(input, 'herdr: статус агента', command)
  expect(next).toMatchObject({
    hooks: {
      SessionStart: [
        { hooks: [{ statusMessage: 'herdr: статус агента' }] },
        { hooks: [{ command: `echo ${command}` }] },
      ],
    },
  })
  expect(JSON.stringify(next?.hooks).match(/statusMessage/g)).toHaveLength(1)
  expect(labelHerdrHook(next, 'herdr: статус агента', command)).toBeNull()
  expect(labelHerdrHook({ hooks: {} }, 'x', command)).toBeNull()
  expect(labelHerdrHook('nope', 'x', command)).toBeNull()
})

test("herdr's Codex hook command in its real form on each system (#1565)", () => {
  expect(herdrCodexCommand('C:\\Users\\Анна 100%\\.codex', true)).toBe(
    'powershell -NoProfile -ExecutionPolicy Bypass -File "C:\\Users\\Анна 100%\\.codex\\herdr-agent-state.ps1" session',
  )
  expect(herdrCodexCommand("/home/o'neil/.codex/", false)).toBe(
    `bash '/home/o'"'"'neil/.codex/herdr-agent-state.sh' session`,
  )
})

test('which hooks of ours still need a hash: a former one is replaced, one Codex may have counted itself stays (#1565)', () => {
  const script = 'C:/Work/agent-board/src/entrypoints/codex-hook.ts'
  const file = 'C:\\Users\\u\\.codex\\hooks.json'
  const herdr = herdrCodexCommand('C:\\Users\\u\\.codex', true)
  const theirs = { hooks: [{ type: 'command', command: 'mempalace hook', timeout: 10 }] }
  const settings = planCodexHooks({ hooks: { SessionStart: [theirs], Stop: [theirs] } }, script)
  const hooks = settings.hooks as Record<string, unknown[]>
  hooks.SessionStart?.push({ hooks: [{ type: 'command', command: herdr, timeout: 10 }] })
  const own = codexHookHashes(settings, [file], script, [herdr])
  const [board, state, prompt, stop] = [
    'session_start:1:0',
    'session_start:2:0',
    'user_prompt_submit:0:0',
    'stop:1:0',
  ].map(k => `${file}:${k}`) as [string, string, string, string]
  expect([...own.hashes.keys()].sort()).toEqual([board, state, prompt, stop].sort())
  const toml = (entries: Record<string, string>): string =>
    Object.entries(entries)
      .map(([key, hash]) => `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = "${hash}"\n`)
      .join('')
  const waiting = (entries: Record<string, string>, before?: Map<string, string>) =>
    [...untrustedCodexHooks(own, toml(entries), before).keys()].sort()
  const all = Object.fromEntries(own.hashes)
  expect(waiting({})).toEqual([board, state, prompt, stop].sort())
  expect(waiting(all)).toEqual([])
  // The command as it was before the marker, and the hash of another hook of ours that stood there.
  const unmarked = [...own.former].filter(h => !Object.values(all).includes(h))
  expect(unmarked).toHaveLength(3)
  for (const hash of [...unmarked, all[state] ?? '']) expect(waiting({ ...all, [board]: hash })).toEqual([board])
  // Any other hash stays while the hook does; an install that changed the hook replaces it.
  const codexs = { ...all, [board]: 'sha256:counted-another-way' }
  expect(waiting(codexs)).toEqual([])
  expect(waiting(codexs, own.hashes)).toEqual([])
  expect(waiting(codexs, new Map())).toEqual([board])
})

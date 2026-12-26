import { expect, onTestFinished, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cachedCodexModels, createCodexHome } from '../../src/adapters/codex-home.ts'
import { parseCodexMeta } from '../../src/core/codex.ts'

const ID = '01a15a8a-bd97-7701-a7f7-401e4bec3147'
const said = (role: string, text: string) =>
  `${JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'output_text', text }] } })}\n`
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'board-codex-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const date = join(root, 'sessions', '2026', '10', '20')
  mkdirSync(date, { recursive: true })
  return { root, file: join(date, `rollout-2026-10-20T08-00-00-${ID}.jsonl`) }
}

test('finds a rollout by session id in a custom home, caches unchanged tails and refreshes changed files', () => {
  const { root, file } = fixture()
  writeFileSync(file, said('user', 'fix it') + said('assistant', 'Done.'))
  const home = createCodexHome(root)
  const info = home.transcriptInfo(ID)
  expect(info).toMatchObject({ prompt: 'fix it', lastText: 'Done.' })
  expect(home.transcriptInfo(ID)).toBe(info)
  appendFileSync(file, said('user', 'push it'))
  expect(home.transcriptInfo(ID)).toMatchObject({ prompt: 'push it', replied: true })
  expect(home.sessionThread(ID).conversation).toHaveLength(3)
  expect(home.sessionThread(ID).queued).toEqual([])
})

test('missing and invalid ids, removed files and malformed rollouts leave an empty thread', () => {
  const { root, file } = fixture()
  writeFileSync(file, '{"unfinished')
  const home = createCodexHome(root)
  expect(home.transcriptInfo(ID)).toMatchObject({ prompt: '', lastText: '' })
  rmSync(file)
  expect(home.transcriptInfo(ID)).toBeNull()
  for (const id of [ID, '../secrets', 'pane-p1', ''])
    expect(home.sessionThread(id)).toEqual({ conversation: [], queued: [] })
  expect(createCodexHome(join(root, 'missing')).transcriptInfo(ID)).toBeNull()
})

test('widens the bounded read past a large tool result and skips a partial first line', () => {
  const { root, file } = fixture()
  const result = `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(300 << 10) } })}\n`
  writeFileSync(file, said('user', 'Привет 100%') + result + said('assistant', 'Готово.'))
  expect(createCodexHome(root).transcriptInfo(ID)).toMatchObject({ prompt: 'Привет 100%', lastText: 'Готово.' })
})

test('keeps the cached prompt when a long tool result moves its user turn beyond the card window', () => {
  const { root, file } = fixture()
  writeFileSync(file, said('user', 'fix the build') + said('assistant', 'Looking.'))
  const home = createCodexHome(root)
  expect(home.transcriptInfo(ID)?.prompt).toBe('fix the build')
  const output = `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(3 << 20) } })}\n`
  appendFileSync(file, output + said('assistant', 'Shall I push?'))
  expect(home.transcriptInfo(ID)).toMatchObject({ prompt: 'fix the build', lastText: 'Shall I push?', replied: false })
  expect(createCodexHome(root).transcriptInfo(ID)?.prompt).toBe('')
})

test('reads the rollout header folder, including Cyrillic, quotes and percent signs, with case-insensitive ids', async () => {
  const { root, file } = fixture()
  const cwd = 'C:\\Codex проект %USERNAME%\\100%'
  writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd } })}\n${said('user', 'hello')}`)
  const home = createCodexHome(root)
  expect(await home.cwdOf(ID.toUpperCase())).toBe(cwd)
  expect(await home.cwdOf('missing')).toBeNull()
})

test('the models of models_cache.json Codex lists, with the efforts each takes (#426); none when it is missing or broken', async () => {
  const { root } = fixture()
  expect(await cachedCodexModels(root)).toEqual({})
  writeFileSync(join(root, 'models_cache.json'), '{"models": [')
  expect(await cachedCodexModels(root)).toEqual({})
  const level = (effort: unknown) => ({ effort, description: '' })
  writeFileSync(
    join(root, 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6.1-sol',
          visibility: 'list',
          supported_reasoning_levels: [level('low'), level('high'), level('low')],
        },
        { slug: 'gpt-6-luna', visibility: 'list' },
        // Hidden ones, names a command line would not take, efforts that are no word: left out.
        { slug: 'gpt-internal', visibility: 'hide', supported_reasoning_levels: [level('low')] },
        { slug: 'two words', visibility: 'list' },
        {
          slug: 'gpt-6-astra',
          visibility: 'list',
          supported_reasoning_levels: [level('x"; rm'), level(3), level('max')],
        },
        'gpt-5',
      ],
    }),
  )
  expect(await cachedCodexModels(root)).toEqual({
    'gpt-6.1-sol': ['low', 'high'],
    'gpt-6-luna': [],
    'gpt-6-astra': ['max'],
  })
})

test('parseCodexMeta and sessionMeta distinguish root rollouts from subagents and handle Windows cwd', () => {
  const { root, file } = fixture()
  const cwd = 'C:\\Work\\Проект'
  writeFileSync(file, `\uFEFF${JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd, source: 'cli' } })}\r\n`)
  const childId = '01a15a8a-bd97-7701-a7f7-401e4bec3149'
  const childFile = join(root, 'sessions', '2026', '10', '20', `rollout-2026-10-20T09-00-00-${childId}.jsonl`)
  writeFileSync(
    childFile,
    `${JSON.stringify({ type: 'session_meta', payload: { id: childId, cwd, source: { subagent: { thread_spawn: { parent_thread_id: ID } } } } })}\n`,
  )
  const home = createCodexHome(root)
  expect(home.sessionMeta?.(ID)).toEqual({ id: ID, cwd, subagent: false })
  expect(home.sessionMeta?.(childId)).toEqual({ id: childId, cwd, subagent: true })

  // Growing active rollout reuses cached sessionMeta without re-reading line 1.
  writeFileSync(
    file,
    `${JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd: 'C:\\Changed', source: 'subagent' } })}\n${'{"type":"response_item"}\n'}`,
  )
  expect(home.sessionMeta?.(ID)).toEqual({ id: ID, cwd, subagent: false })

  // Initially empty rollout (`null`) re-reads once a valid header is appended.
  const lateId = '01a15a8a-bd97-7701-a7f7-401e4bec3150'
  const lateFile = join(root, 'sessions', '2026', '10', '20', `rollout-2026-10-20T09-01-00-${lateId}.jsonl`)
  writeFileSync(lateFile, '')
  const lateHome = createCodexHome(root)
  expect(lateHome.sessionMeta?.(lateId)).toBeNull()
  writeFileSync(lateFile, `${JSON.stringify({ type: 'session_meta', payload: { id: lateId, cwd, source: 'cli' } })}\n`)
  expect(lateHome.sessionMeta?.(lateId)).toEqual({ id: lateId, cwd, subagent: false })

  expect(
    parseCodexMeta(JSON.stringify({ type: 'session_meta', payload: { id: childId, source: 'subagent' } })),
  ).toEqual({
    id: childId,
    cwd: '',
    subagent: true,
  })
  expect(parseCodexMeta(JSON.stringify({ type: 'response_item', payload: {} }))).toBeNull()
})

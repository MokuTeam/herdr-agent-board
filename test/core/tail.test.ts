import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClaudeHome } from '../../src/adapters/claude-home.ts'
import { createPiHome } from '../../src/adapters/pi-home.ts'
import { parseAgyConversation } from '../../src/core/agy.ts'
import { parseCodexConversation } from '../../src/core/codex.ts'
import { parsePiConversation } from '../../src/core/pi.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { DEFAULT_TAIL_TURNS, formatTail, MAX_TAIL_TURNS, parseTailArgs } from '../../src/core/tail.ts'
import { parseConversation } from '../../src/core/transcript.ts'

describe('parseTailArgs', () => {
  test('parses target and default/explicit turn counts', () => {
    expect(parseTailArgs(['Atlas'])).toEqual({ to: 'Atlas', turns: DEFAULT_TAIL_TURNS })
    expect(parseTailArgs(['-n', '3', 'Atlas'])).toEqual({ to: 'Atlas', turns: 3 })
    expect(parseTailArgs(['Atlas', '-n', '10'])).toEqual({ to: 'Atlas', turns: 10 })
    expect(parseTailArgs(['-n4', 'Atlas', 'Work'])).toEqual({ to: 'Atlas Work', turns: 4 })
    expect(parseTailArgs(['--turns', '12', 'w1:p2'])).toEqual({ to: 'w1:p2', turns: 12 })
    expect(parseTailArgs(['--lines', '2', 'Отчёт 50%'])).toEqual({ to: 'Отчёт 50%', turns: 2 })
    expect(parseTailArgs(['-n', '5', '--', '-h'])).toEqual({ to: '-h', turns: 5 })
    expect(parseTailArgs(['--', '--session', 'ben'])).toEqual({ to: '--session ben', turns: DEFAULT_TAIL_TURNS })
  })

  test('rejects missing target, unknown flags, and out-of-range counts', () => {
    expect(parseTailArgs([])).toEqual({ error: 'usage: board tail <name|key> [-n <N>]' })
    expect(parseTailArgs(['-n', '5'])).toEqual({ error: 'usage: board tail <name|key> [-n <N>]' })
    expect(parseTailArgs(['-n'])).toEqual({ error: `-n needs a number from 1 to ${MAX_TAIL_TURNS}` })
    expect(parseTailArgs(['-n', '0', 'Atlas'])).toEqual({ error: `-n must be an integer from 1 to ${MAX_TAIL_TURNS}` })
    expect(parseTailArgs(['-n', '-1', 'Atlas'])).toEqual({ error: `-n must be an integer from 1 to ${MAX_TAIL_TURNS}` })
    expect(parseTailArgs(['-n', '61', 'Atlas'])).toEqual({ error: `-n must be an integer from 1 to ${MAX_TAIL_TURNS}` })
    expect(parseTailArgs(['-n', 'abc', 'Atlas'])).toEqual({
      error: `-n must be an integer from 1 to ${MAX_TAIL_TURNS}`,
    })
    expect(parseTailArgs(['--bogus', 'Atlas'])).toEqual({
      error: 'unknown option "--bogus"; usage: board tail <name|key> [-n <N>]',
    })
  })
})

describe('formatTail', () => {
  test('renders status header and only user/assistant turns, newest last, capped per turn', () => {
    const out = formatTail(
      {
        item: {
          name: 'Atlas',
          category: 'agent-board',
          agent: 'claude',
          status: 'working',
          doing: 'building board tail',
          wait: 'CI run',
          question: 'Merge PR?',
          result: 'ready',
        },
        conversation: [
          { role: 'user', text: 'first prompt', at: 1 },
          { role: 'tool', label: 'Bash', detail: 'SECRET_TOKEN=xyz', done: true, at: 2 },
          { role: 'assistant', text: 'first reply', at: 3 },
          { role: 'notice', kind: 'reminder', text: 'hook reminder secret', at: 4 },
          { role: 'peer', from: 'Ben', text: 'peer message', at: 5 },
          { role: 'user', text: '<system-reminder>hidden hook</system-reminder>\nsecond prompt', at: 6 },
          { role: 'assistant', text: '<SYSTEM_MESSAGE>internal</SYSTEM_MESSAGE>second reply is long', at: 7 },
        ],
      },
      { turns: 3, cap: 15, device: 'server-2' },
    )
    expect(out).not.toContain('SECRET_TOKEN')
    expect(out).not.toContain('Bash')
    expect(out).not.toContain('hook reminder')
    expect(out).not.toContain('peer message')
    expect(out).not.toContain('hidden hook')
    expect(out).not.toContain('internal')
    expect(out).not.toContain('first prompt')
    expect(out.split('\n\n')).toEqual([
      'Atlas [agent-board] · claude · node server-2 · working · doing: building board tail · waiting: CI run · asks: Merge PR? · done: ready',
      'assistant: first reply',
      'user: second prompt',
      'assistant: second reply i…',
    ])
  })

  test('marks sleeping sessions and handles empty conversations and emoji surrogate pairs', () => {
    const empty = formatTail({
      item: { autoName: 'Sleeper', category: 'personal', sleeping: true, status: 'idle' },
      conversation: [{ role: 'tool', label: 'Read', detail: 'x', done: true, at: 1 }],
    })
    expect(empty).toBe('Sleeper [personal] · asleep\n\n(no conversation turns)')

    const emoji = formatTail(
      {
        item: { key: 'k1', status: 'idle' },
        conversation: [{ role: 'assistant', text: 'hi 😀!', at: 1 }],
      },
      { cap: 5 },
    )
    expect(emoji).toBe('k1 · idle\n\nassistant: hi…')
  })
})

describe('pre-cut textOnly filtering across parsers and read windows', () => {
  test('all 4 parsers keep N user/assistant turns when followed by >60 tool calls', () => {
    const N = 6
    const T = 75

    // Claude
    const claudeLines: string[] = []
    for (let i = 1; i <= 3; i++) {
      claudeLines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: `u${i}` } }))
      claudeLines.push(
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `a${i}` }] },
        }),
      )
    }
    for (let i = 0; i < T; i++) {
      claudeLines.push(
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: 'ls' } }],
          },
        }),
      )
      claudeLines.push(
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: 'ok' }] },
        }),
      )
    }
    expect(parseConversation(claudeLines, 60).filter(t => t.role === 'user' || t.role === 'assistant')).toEqual([])
    expect(
      parseConversation(claudeLines, N, { textOnly: true }).map(t => `${t.role}:${'text' in t ? t.text : ''}`),
    ).toEqual(['user:u1', 'assistant:a1', 'user:u2', 'assistant:a2', 'user:u3', 'assistant:a3'])

    // Pi
    let piId = 0
    let parent: string | null = null
    const piEntry = (message: Record<string, unknown>) => {
      const id = `e${++piId}`
      const line = JSON.stringify({ type: 'message', id, parentId: parent, timestamp: '2026-12-02T09:00:00Z', message })
      parent = id
      return line
    }
    const piLines = [
      JSON.stringify({ type: 'session', version: 3, id: 'p1', timestamp: '2026-12-02T09:00:00Z', cwd: '/w' }),
    ]
    for (let i = 1; i <= 3; i++) {
      piLines.push(piEntry({ role: 'user', content: [{ type: 'text', text: `u${i}` }] }))
      piLines.push(piEntry({ role: 'assistant', content: [{ type: 'text', text: `a${i}` }] }))
    }
    for (let i = 0; i < T; i++) {
      piLines.push(
        piEntry({ role: 'assistant', content: [{ type: 'toolCall', id: `p${i}`, name: 'bash', arguments: {} }] }),
      )
      piLines.push(
        piEntry({ role: 'toolResult', toolCallId: `p${i}`, toolName: 'bash', content: [{ type: 'text', text: 'ok' }] }),
      )
    }
    expect(parsePiConversation(piLines, 60).filter(t => t.role === 'user' || t.role === 'assistant')).toEqual([])
    expect(parsePiConversation(piLines, N, true).map(t => `${t.role}:${'text' in t ? t.text : ''}`)).toEqual([
      'user:u1',
      'assistant:a1',
      'user:u2',
      'assistant:a2',
      'user:u3',
      'assistant:a3',
    ])

    // Agy
    const agyLines: string[] = []
    for (let i = 1; i <= 3; i++) {
      agyLines.push(JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-02T09:00:00Z', content: `u${i}` }))
      agyLines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-02T09:00:01Z', content: `a${i}` }))
    }
    agyLines.push(
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T09:00:02Z',
        tool_calls: Array.from({ length: T }, (_, i) => ({ id: `g${i}`, name: 'run_command', arguments_json: '{}' })),
      }),
    )
    expect(parseAgyConversation(agyLines, 60).filter(t => t.role === 'user' || t.role === 'assistant')).toEqual([])
    expect(parseAgyConversation(agyLines, N, true).map(t => `${t.role}:${'text' in t ? t.text : ''}`)).toEqual([
      'user:u1',
      'assistant:a1',
      'user:u2',
      'assistant:a2',
      'user:u3',
      'assistant:a3',
    ])

    // Codex
    const codexLines: string[] = []
    for (let i = 1; i <= 3; i++) {
      codexLines.push(
        JSON.stringify({
          timestamp: '2026-12-02T09:00:00Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] },
        }),
      )
      codexLines.push(
        JSON.stringify({
          timestamp: '2026-12-02T09:00:01Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }] },
        }),
      )
    }
    for (let i = 0; i < T; i++) {
      codexLines.push(
        JSON.stringify({
          timestamp: '2026-12-02T09:00:02Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: `x${i}`, name: 'exec_command', arguments: '{}' },
        }),
      )
    }
    expect(parseCodexConversation(codexLines, 60).filter(t => t.role === 'user' || t.role === 'assistant')).toEqual([])
    expect(parseCodexConversation(codexLines, N, true).map(t => `${t.role}:${'text' in t ? t.text : ''}`)).toEqual([
      'user:u1',
      'assistant:a1',
      'user:u2',
      'assistant:a2',
      'user:u3',
      'assistant:a3',
    ])
  })

  test('claude and pi adapters widen from 2 MB to 8 MB when tool results fill >2 MB after turns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tail-widen-'))
    try {
      const cwd = join(dir, 'proj')
      const sid = '11111111-1111-4111-8111-111111111111'
      const claudeDir = join(dir, 'claude')
      const projDir = join(claudeDir, 'projects', projectFolderName(cwd))
      mkdirSync(projDir, { recursive: true })
      const claudeFile = join(projDir, `${sid}.jsonl`)
      const big = 'x'.repeat(250_000)
      const claudeLines: string[] = []
      for (let i = 1; i <= 3; i++) {
        claudeLines.push(
          JSON.stringify({ type: 'user', cwd, sessionId: sid, message: { role: 'user', content: `cu${i}` } }),
        )
        claudeLines.push(
          JSON.stringify({
            type: 'assistant',
            cwd,
            sessionId: sid,
            message: { role: 'assistant', content: [{ type: 'text', text: `ca${i}` }] },
          }),
        )
      }
      for (let i = 0; i < 10; i++) {
        claudeLines.push(
          JSON.stringify({
            type: 'assistant',
            cwd,
            sessionId: sid,
            message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: {} }] },
          }),
        )
        claudeLines.push(
          JSON.stringify({
            type: 'user',
            cwd,
            sessionId: sid,
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big }] },
          }),
        )
      }
      writeFileSync(claudeFile, `${claudeLines.join('\n')}\n`)
      const claudeGot = createClaudeHome(claudeDir).sessionThread(claudeFile, 6, {}, { textOnly: true }).conversation
      expect(claudeGot.map(t => `${t.role}:${'text' in t ? t.text : ''}`)).toEqual([
        'user:cu1',
        'assistant:ca1',
        'user:cu2',
        'assistant:ca2',
        'user:cu3',
        'assistant:ca3',
      ])

      const piFile = join(dir, 'pi.jsonl')
      let piId = 0
      let parent: string | null = null
      const piEntry = (message: Record<string, unknown>) => {
        const id = `e${++piId}`
        const line = JSON.stringify({
          type: 'message',
          id,
          parentId: parent,
          timestamp: '2026-12-02T09:00:00Z',
          message,
        })
        parent = id
        return line
      }
      const piLines = [
        JSON.stringify({ type: 'session', version: 3, id: 'p1', timestamp: '2026-12-02T09:00:00Z', cwd }),
      ]
      for (let i = 1; i <= 3; i++) {
        piLines.push(piEntry({ role: 'user', content: [{ type: 'text', text: `pu${i}` }] }))
        piLines.push(piEntry({ role: 'assistant', content: [{ type: 'text', text: `pa${i}` }] }))
      }
      for (let i = 0; i < 10; i++) {
        piLines.push(
          piEntry({ role: 'assistant', content: [{ type: 'toolCall', id: `q${i}`, name: 'bash', arguments: {} }] }),
        )
        piLines.push(
          piEntry({
            role: 'toolResult',
            toolCallId: `q${i}`,
            toolName: 'bash',
            content: [{ type: 'text', text: big }],
          }),
        )
      }
      writeFileSync(piFile, `${piLines.join('\n')}\n`)
      const piGot = createPiHome().sessionThread(piFile, 6, { textOnly: true }).conversation
      expect(piGot.map(t => `${t.role}:${'text' in t ? t.text : ''}`)).toEqual([
        'user:pu1',
        'assistant:pa1',
        'user:pu2',
        'assistant:pa2',
        'user:pu3',
        'assistant:pa3',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

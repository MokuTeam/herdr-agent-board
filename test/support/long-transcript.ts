// A long session as Claude Code writes one, for reading its conversation back in pages: prompts
// and answers with runs of calls between them, calls made together whose results come after the
// last of them, a question form with its answer, a task's notice and another session's message
// each written twice (queued into the turn, then on a line of its own), a Telegram message too, a
// compaction, and lines the conversation does not show. Texts are invented, numbered by round.
import { absorbed, call, jsonl, type Line, q, result, said, ts, user } from './queue-fixtures.ts'

const answered = (s: number, id: string, question: string, answer: string): Line => ({
  ...result(s, id),
  toolUseResult: { answers: { [question]: answer } },
})

const notification = (id: string, text: string): string =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>Background command "build ${id}" completed (exit code 0)</summary>\n<result>${text}</result>\n</task-notification>`

/** A result that carries a picture of `bytes` in base64. */
export const picture = (s: number, id: string, bytes: number): Line => ({
  type: 'user',
  isSidechain: false,
  timestamp: ts(s),
  message: {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } }],
      },
    ],
  },
})

export interface LongOptions {
  /** Calls in a run between two messages. */
  calls?: number
  /** Every tenth round's last call is a screenshot of this many bytes. */
  picture?: number
}

/** Round `n` of the session, at `n` minutes: about twenty records, three messages of them. */
export function round(n: number, { calls = 8, picture: shot = 0 }: LongOptions = {}): Line[] {
  const s = n * 60
  const lines: Line[] = [
    user(s, `Prompt ${n}: what about part ${n}?`, { uuid: `u${n}`, promptId: `p${n}` }),
    { type: 'file-history-snapshot', messageId: `m${n}`, snapshot: {} },
  ]
  for (let c = 0; c < calls - 2; c++) {
    const id = `t${n}-${c}`
    lines.push(call(s + 2 + c, id, 'Bash', { command: `step ${n}.${c}`, description: `Step ${n}.${c}` }))
    lines.push(shot && n % 10 === 0 && c === calls - 3 ? picture(s + 2 + c, id, shot) : result(s + 2 + c, id))
  }
  lines.push(said(s + 20, `Looked at part ${n}, going on.`))
  // Two made together: both results after both.
  lines.push(call(s + 21, `a${n}`, 'Read', { file_path: `/srv/${n}/a.ts` }))
  lines.push(call(s + 21, `b${n}`, 'Read', { file_path: `/srv/${n}/b.ts` }))
  lines.push(result(s + 22, `a${n}`), result(s + 23, `b${n}`))
  if (n % 7 === 0) {
    const question = `Which way for part ${n}?`
    const input = { questions: [{ question, header: 'Way', options: [{ label: 'Left' }, { label: 'Right' }] }] }
    lines.push(call(s + 24, `q${n}`, 'AskUserQuestion', input), answered(s + 25, `q${n}`, question, `Left ${n}`))
  }
  if (n % 5 === 0) {
    const text = notification(`bg${n}`, `Report of round ${n}`)
    const task: Line = { origin: { kind: 'task-notification' } }
    const queued = absorbed(s + 26, text, s + 26)
    lines.push({ ...queued, attachment: { ...(queued.attachment as Line), ...task, commandMode: 'task-notification' } })
    lines.push(user(s + 27, text, task))
  }
  if (n % 6 === 0) {
    const origin = { kind: 'peer', name: 'reviewer', from: '/tmp/r.sock', msg_id: `peer-${n}`, body: `Note ${n}` }
    const queued = absorbed(s + 28, `Note ${n}`, s + 28)
    lines.push({ ...queued, attachment: { ...(queued.attachment as Line), origin } })
    lines.push(user(s + 29, `Note ${n}`, { isMeta: true, origin }))
  }
  if (n % 9 === 0) {
    const text = `<channel source="plugin:tg:telegram" message_id="${n}">From the road ${n}</channel>`
    const origin = { kind: 'channel', server: 'plugin:tg:telegram' }
    const queued = absorbed(s + 30, text, s + 30)
    lines.push({ ...queued, attachment: { ...(queued.attachment as Line), origin } })
    lines.push(user(s + 31, text, { isMeta: true, origin }))
  }
  if (n % 25 === 0)
    lines.push({
      type: 'system',
      subtype: 'compact_boundary',
      isSidechain: false,
      timestamp: ts(s + 32),
      compactMetadata: { trigger: 'auto', preTokens: 100_000 + n, postTokens: 20_000 },
    })
  lines.push({ ...said(s + 40, `a subagent's own ${n}`), isSidechain: true })
  lines.push(said(s + 45, `Part ${n} is done: **${n}**. Глава ${n} 🙂`))
  lines.push(q(s + 50, 'enqueue', `later ${n}`), q(s + 51, 'dequeue'))
  return lines
}

export const rounds = (from: number, to: number, opts: LongOptions = {}): Line[] =>
  Array.from({ length: to - from }, (_, i) => round(from + i, opts)).flat()

export const longSession = (count: number, opts: LongOptions = {}): string => jsonl(rounds(0, count, opts))

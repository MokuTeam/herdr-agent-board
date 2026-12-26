import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSpendCache, readTranscriptSpend } from '../../src/adapters/spend-reader.ts'
import { timestampField } from '../../src/core/agy-steps.ts'
import { encodeFields, messageField, stringField, varintField } from '../../src/core/protobuf.ts'
import { aggregateSpend, isSpendReport, mergeSpendReports, type SpendAgent } from '../../src/core/spend.ts'

const dirs: string[] = []
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'spend-reader-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  clearSpendCache()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const claudeRow = (id: string, input: number, output: number, ts = '2026-11-23T10:00:00Z') =>
  JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    message: {
      id,
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  })

describe('spend-reader incremental cache', () => {
  test('reads incrementally on append, waits on half-written JSON lines, and resets on truncation', async () => {
    const dir = makeDir()
    const file = join(dir, 's1.jsonl')
    writeFileSync(file, `${JSON.stringify({ type: 'ai-title', aiTitle: 'anna-fix' })}\n${claudeRow('m1', 100, 20)}\n`)

    const r1 = await readTranscriptSpend(file, 'claude', { zone: 'UTC' })
    expect(r1?.title).toBe('anna-fix')
    expect(r1?.spend.total.total).toBe(120)

    // Cache hit returns identical spend.
    const r1Again = await readTranscriptSpend(file, 'claude', { zone: 'UTC' })
    expect(r1Again?.spend.total.total).toBe(120)

    // Append a half-written line (invalid JSON without trailing newline): should keep previous total.
    const fullSecond = `${claudeRow('m2', 200, 30)}\n`
    const half = fullSecond.slice(0, 20)
    appendFileSync(file, half)
    const rHalf = await readTranscriptSpend(file, 'claude', { zone: 'UTC' })
    expect(rHalf?.spend.total.total).toBe(120)

    // Complete the second line: incremental read adds m2 without re-counting m1.
    appendFileSync(file, fullSecond.slice(20))
    const r2 = await readTranscriptSpend(file, 'claude', { zone: 'UTC' })
    expect(r2?.spend.total).toEqual({
      input: 300,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      total: 350,
      responses: 2,
    })

    // Truncate / rewrite file smaller: resets parser cleanly.
    writeFileSync(file, `${claudeRow('m3', 40, 10)}\n`)
    const rReset = await readTranscriptSpend(file, 'claude', { zone: 'UTC' })
    expect(rReset?.spend.total.total).toBe(50)
    expect(rReset?.spend.total.responses).toBe(1)
  })

  test('returns null for missing or empty files', async () => {
    const dir = makeDir()
    expect(await readTranscriptSpend(join(dir, 'nope.jsonl'), 'claude')).toBeNull()
    const empty = join(dir, 'empty.jsonl')
    writeFileSync(empty, '')
    expect(await readTranscriptSpend(empty, 'claude')).toBeNull()
  })
})

// The same two requests as each agent writes them down, every field its files have (#688). Of the 30
// output tokens 12 are thinking, of the 40 written to the cache 10 are for an hour: a part of the
// output and of the writes, never tokens of their own.
const REQUESTS = [
  { at: '2026-11-23T10:00:00.000Z', input: 40, read: 240, write: 20, hour: 5, output: 10, thinking: 4 },
  { at: '2026-11-23T10:01:00.000Z', input: 60, read: 260, write: 20, hour: 5, output: 20, thinking: 8 },
]
type Request = (typeof REQUESTS)[number]
const jsonl = (rows: unknown[]) => rows.map(r => `${JSON.stringify(r)}\n`).join('')

/** Claude Code: the input without the cache; a response is written once per streamed block. */
function claudeFile(file: string) {
  const row = (r: Request, i: number, output = r.output) => {
    const counts = {
      input_tokens: r.input,
      output_tokens: output,
      cache_read_input_tokens: r.read,
      cache_creation_input_tokens: r.write,
      cache_creation: { ephemeral_5m_input_tokens: r.write - r.hour, ephemeral_1h_input_tokens: r.hour },
    }
    const usage = {
      ...counts,
      output_tokens_details: { thinking_tokens: Math.min(r.thinking, output) },
      service_tier: 'standard',
      iterations: [{ ...counts, type: 'message' }],
      speed: 'standard',
    }
    const message = { id: `msg-${i}`, role: 'assistant', model: 'claude-opus-5-5', usage, content: [] }
    return { type: 'assistant', isSidechain: false, timestamp: r.at, requestId: `req-${i}`, message }
  }
  writeFileSync(file, jsonl(REQUESTS.flatMap((r, i) => [row(r, i, 1), row(r, i)])))
}

/** Codex: running totals, with the cache's reads and writes inside input_tokens; an event may repeat. */
function codexFile(file: string) {
  const usageOf = (rs: Request[]) => {
    const sum = (of: (r: Request) => number) => rs.reduce((n, r) => n + of(r), 0)
    return {
      input_tokens: sum(r => r.input + r.read + r.write),
      cached_input_tokens: sum(r => r.read),
      cache_write_input_tokens: sum(r => r.write),
      output_tokens: sum(r => r.output),
      reasoning_output_tokens: sum(r => r.thinking),
      total_tokens: sum(r => r.input + r.read + r.write + r.output),
    }
  }
  const events = REQUESTS.map((r, i) => {
    const info = {
      total_token_usage: usageOf(REQUESTS.slice(0, i + 1)),
      last_token_usage: usageOf([r]),
      model_context_window: 272_000,
    }
    return { timestamp: r.at, type: 'event_msg', payload: { type: 'token_count', info, rate_limits: null } }
  })
  const turn = { timestamp: REQUESTS[0]?.at, type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }
  writeFileSync(file, jsonl([turn, ...events.flatMap(e => [e, e])]))
}

/** pi: Claude's split under names of its own, with the hour's part of the writes. */
function piFile(file: string) {
  const row = (r: Request, i: number) => {
    const usage = {
      input: r.input,
      output: r.output,
      cacheRead: r.read,
      cacheWrite: r.write,
      cacheWrite1h: r.hour,
      reasoning: r.thinking,
      totalTokens: r.input + r.output + r.read + r.write,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
    const message = { role: 'assistant', content: [], provider: 'anthropic', model: 'claude-opus-5-5', usage }
    return { type: 'message', id: `e${i}`, parentId: null, timestamp: r.at, message }
  }
  writeFileSync(file, jsonl(REQUESTS.map(row)))
}

/** agy: a database; the uncached input, thinking (10) inside the output (3), no cache writes. */
function agyFile(file: string) {
  using db = new Database(file)
  db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
    CREATE TABLE parent_references(idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);`)
  REQUESTS.forEach((r, i) => {
    const usage = [
      varintField(2, r.input),
      varintField(3, r.output),
      varintField(5, r.read),
      stringField(7, `request-${i}`),
      varintField(9, r.output - r.thinking),
      varintField(10, r.thinking),
    ]
    const step = [timestampField(1, Date.parse(r.at)), messageField(9, usage), messageField(20, [varintField(3, i)])]
    db.query('INSERT INTO steps VALUES(?,15,?)').run(i, encodeFields(step))
    const model = encodeFields([messageField(1, [stringField(19, 'gemini-4-neon')])])
    db.query('INSERT INTO gen_metadata VALUES(?,?)').run(i, model)
  })
}

describe('one shape of counts for every agent (#688)', () => {
  const SAME = { input: 100, output: 30, cacheRead: 500, cacheWrite: 40, total: 670, responses: 2 }
  // agy reports no cache writes. The price is each model's own; Claude's and pi's have the hour's rate in it.
  const AGENTS: { agent: SpendAgent; make: (file: string) => void; counts: typeof SAME; usd: number }[] = [
    { agent: 'claude', make: claudeFile, counts: SAME, usd: 0.00133 },
    { agent: 'codex', make: codexFile, counts: SAME, usd: 0.00065 },
    { agent: 'pi', make: piFile, counts: SAME, usd: 0.00133 },
    { agent: 'agy', make: agyFile, counts: { ...SAME, cacheWrite: 0, total: 630 }, usd: 0.000825 },
  ]

  test.each(AGENTS)('$agent: no token twice, none in the wrong field', async ({ agent, make, counts, usd }) => {
    const file = join(makeDir(), 'session')
    make(file)
    const spend = (await readTranscriptSpend(file, agent, { zone: 'UTC' }))?.spend
    expect(spend?.total).toEqual(counts)
    expect(spend?.byDay).toEqual({ '2026-11-23': counts })
    expect(spend?.models?.map(m => m.counts)).toEqual([counts])
    expect(spend?.models?.[0]?.estimateUsd).toBeCloseTo(usd, 10)
  })

  test("the four add up, in one board's report and over nodes that have one each", async () => {
    const range = { from: '2026-11-23', to: '2026-11-23', zone: 'UTC' }
    const sessions = []
    for (const { agent, make } of AGENTS) {
      const file = join(makeDir(), 'session')
      make(file)
      const read = await readTranscriptSpend(file, agent, { zone: 'UTC' })
      if (!read) throw new Error(`no spend read for ${agent}`)
      sessions.push({ key: `s-${agent}`, name: agent, lane: 'atlas', agent, spend: read.spend })
    }
    const all = { input: 400, output: 120, cacheRead: 2000, cacheWrite: 120, total: 2640, responses: 8 }
    const parts = sessions.map(s => {
      // As a node sends it: over the wire.
      const report = JSON.parse(JSON.stringify(aggregateSpend({ ...range, sessions: [s] })))
      expect(isSpendReport(report)).toBe(true)
      return { id: s.agent, title: s.name, status: 'ok' as const, report }
    })
    const one = aggregateSpend({ ...range, sessions })
    const merged = mergeSpendReports({ ...range, lane: null, parts })
    for (const report of [one, merged]) {
      expect(report.total).toEqual(all)
      expect(report.lanes.map(l => [l.lane, l.counts])).toEqual([['atlas', all]])
      expect(report.days.map(d => [d.day, d.counts])).toEqual([['2026-11-23', all]])
      expect(report.breakdown?.total.tokens).toBe(all.total)
    }
  })
})

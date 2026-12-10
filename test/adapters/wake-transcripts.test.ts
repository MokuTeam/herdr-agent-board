// Whether a session scheduled work for itself (src/adapters/wake-transcripts.ts): its transcript
// read asynchronously, once until the file changes; one that cannot be read keeps it up.
import { afterEach, expect, test } from 'bun:test'
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LONGEST_LINE, scheduledJobs } from '../../src/adapters/wake-transcripts.ts'

const NOW = Date.parse('2026-10-21T12:00:00Z')

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'board-wake-transcripts-'))
  made.push(dir)
  return dir
}

/** A transcript line with a tool call, as Claude Code writes it. */
const toolCall = (name: string, timestamp: string): string =>
  JSON.stringify({
    type: 'assistant',
    timestamp,
    message: { content: [{ type: 'tool_use', id: 'toolu_01', name, input: {} }] },
  })

test('a CronCreate within 7 days keeps it up; read once until the file changes', async () => {
  const dir = join(folder(), 'C--Work-Проект-x-50-')
  mkdirSync(dir)
  const file = join(dir, '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b.jsonl')
  const seen = new Date('2026-10-21T10:00:00Z')
  const scheduled = `${JSON.stringify({ type: 'user', timestamp: '2026-10-20T11:59:00.000Z' })}\n${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}\n`
  writeFileSync(file, scheduled)
  utimesSync(file, seen, seen)
  expect(await scheduledJobs(file, NOW)).toBe(true)

  // The same size and time, other text: the answer is the one read before.
  const other = scheduled.replace('CronCreate', 'CronDelete')
  expect(other.length).toBe(scheduled.length)
  writeFileSync(file, other)
  utimesSync(file, seen, seen)
  expect(await scheduledJobs(file, NOW)).toBe(true)

  // Touched: read again.
  const later = new Date('2026-10-21T11:00:00Z')
  utimesSync(file, later, later)
  expect(await scheduledJobs(file, NOW)).toBe(false)

  // Grown at the same time: read again too.
  writeFileSync(file, `${other}${toolCall('ScheduleWakeup', '2026-10-21T11:30:00.000Z')}\n`)
  utimesSync(file, later, later)
  expect(await scheduledJobs(file, NOW)).toBe(true)
})

test('the week is counted at every look, not when the transcript was read', async () => {
  const file = join(folder(), 'six-days.jsonl')
  writeFileSync(file, `${toolCall('CronCreate', new Date(NOW - 6 * 86_400_000).toISOString())}\n`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
  expect(await scheduledJobs(file, NOW + 12 * 3_600_000)).toBe(true)
  // Two days on, the transcript untouched: the cron has expired, the session may sleep.
  expect(await scheduledJobs(file, NOW + 2 * 86_400_000)).toBe(false)
})

test('a schedule older than 7 days, or none, lets it sleep; no transcript is nothing scheduled', async () => {
  const file = join(folder(), 'old.jsonl')
  writeFileSync(file, `${toolCall('CronCreate', '2026-10-14T11:59:59.000Z')}\n`)
  expect(await scheduledJobs(file, NOW)).toBe(false)
  expect(await scheduledJobs(null, NOW)).toBe(false)
})

test('an unreadable path counts as scheduled', async () => {
  const dir = folder()
  expect(await scheduledJobs(join(dir, 'missing.jsonl'), NOW)).toBe(true)
  expect(await scheduledJobs(dir, NOW)).toBe(true)
})

/** A user line padded with `pad` to `bytes` bytes, its line break included. */
const userLine = (bytes: number, pad = 'x'): string => {
  const head = JSON.stringify({ type: 'user', timestamp: '2026-10-20T10:00:00.000Z', pad: '' })
  return `${head.slice(0, -2)}${pad.repeat(bytes - head.length - 1)}"}\n`
}

test('#1207: a transcript of tens of MB is read in chunks, the look holding a few MB and not the transcript', async () => {
  const dir = folder()
  const file = join(dir, 'large.jsonl')
  // About 4.5 KB a line, Cyrillic and ASCII, as a long Claude session writes them.
  const text = 'Привет, это длинный ответ ассистента с кириллицей и ASCII text mixed in. '.repeat(40)
  const line = Buffer.from(
    `${JSON.stringify({ type: 'assistant', timestamp: '2026-10-20T10:00:00.000Z', message: { content: [{ type: 'text', text }] } })}\n`,
  )
  const fd = openSync(file, 'w')
  try {
    writeSync(fd, `${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}\n`)
    // 60 MB, under one look's budget (64 MB), so the look reads it through and finds the schedule.
    for (let n = 0; n < 60 << 20; n += line.length) writeSync(fd, line)
  } finally {
    closeSync(fd)
  }
  // In a process of its own, so its peak memory is the look's alone.
  const script = join(dir, 'look.ts')
  writeFileSync(
    script,
    [
      `const { scheduledJobs } = await import(${JSON.stringify(join(import.meta.dir, '../../src/adapters/wake-transcripts.ts'))})`,
      'const before = process.resourceUsage().maxRSS',
      `const scheduled = await scheduledJobs(process.argv[2] ?? '', ${NOW})`,
      'console.log(JSON.stringify({ scheduled, before, after: process.resourceUsage().maxRSS }))',
    ].join('\n'),
  )
  const proc = Bun.spawn([process.execPath, script, file], { stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(code, err).toBe(0)
  const r = JSON.parse(out) as { scheduled: boolean; before: number; after: number }
  expect(r.scheduled).toBe(true)
  // maxRSS in KB; a platform that does not give it reads 0.
  if (!r.after) return
  // Read whole as before, a transcript held more than twice its size at the peak (#1207: 150 MB more
  // for 64 MB, 2 GB in the wake process).
  expect((r.after - r.before) / 1024).toBeLessThan(48)
}, 60_000)

test('a schedule call across the boundary of two chunks is found', async () => {
  const file = join(folder(), 'boundary.jsonl')
  // The call begins 40 bytes before the first megabyte ends and ends after it.
  writeFileSync(file, `${userLine((1 << 20) - 40)}${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}\n`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
})

test('a line appended after a look is found, read from where the look stopped', async () => {
  const file = join(folder(), 'grows.jsonl')
  const first = toolCall('CronCreate', '2026-10-20T12:00:00.000Z')
  writeFileSync(file, `${first}\n${userLine(200)}`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
  // The schedule taken back in a line before that point (the same length), a line appended: the lines
  // already read are not read again, as Claude Code only appends to a transcript.
  writeFileSync(file, `${first.replace('CronCreate', 'CronDelete')}\n${userLine(200)}${userLine(100)}`)
  expect(await scheduledJobs(file, NOW)).toBe(true)

  const other = join(folder(), 'appended.jsonl')
  writeFileSync(other, userLine(300))
  expect(await scheduledJobs(other, NOW)).toBe(false)
  appendFileSync(other, `${toolCall('ScheduleWakeup', '2026-10-21T11:00:00.000Z')}\n`)
  expect(await scheduledJobs(other, NOW)).toBe(true)
})

test('a transcript written anew, longer, its earlier bytes changed: read from its start', async () => {
  const file = join(folder(), 'anew.jsonl')
  writeFileSync(file, `${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}\n${userLine(200)}`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
  // Longer than before, other bytes where the last look stopped: the schedule that is gone is gone.
  writeFileSync(file, `${userLine(400, 'y')}${userLine(200, 'y')}`)
  expect(await scheduledJobs(file, NOW)).toBe(false)
})

test('a last line without its line break counts, and again once it has one', async () => {
  const file = join(folder(), 'unfinished.jsonl')
  writeFileSync(file, `${userLine(200)}${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
  appendFileSync(file, `\n${userLine(100)}`)
  expect(await scheduledJobs(file, NOW)).toBe(true)
})

test('a line longer than LONGEST_LINE is passed over, a schedule in it too; the lines after it are read', async () => {
  const dir = folder()
  const long = `${JSON.stringify({ type: 'user', timestamp: '2026-10-20T12:00:00.000Z', pad: 'x'.repeat(LONGEST_LINE) })}`
  const call = toolCall('CronCreate', '2026-10-20T12:00:00.000Z')
  // The schedule call inside the long line: not kept, so not counted.
  const inside = join(dir, 'inside.jsonl')
  writeFileSync(inside, `${long.slice(0, -1)},"x":${call}}\n${JSON.stringify({ type: 'user' })}\n`)
  expect(await scheduledJobs(inside, NOW)).toBe(false)
  // A schedule call after the long line: found.
  const after = join(dir, 'after.jsonl')
  writeFileSync(after, `${long}\n${call}\n`)
  expect(await scheduledJobs(after, NOW)).toBe(true)
}, 30_000)

test('a transcript longer than one look reads is read over several looks, kept up until read through', async () => {
  const dir = folder()
  const file = join(dir, 'long.jsonl')
  const filler = `${JSON.stringify({ type: 'user', timestamp: '2026-10-01T00:00:00.000Z', text: 'x'.repeat(200) })}\n`
  // An old schedule, then lines, then a line longer than one look, then a recent schedule.
  const old = `${toolCall('CronCreate', '2026-09-01T12:00:00.000Z')}\n`
  const huge = `${JSON.stringify({ type: 'user', text: 'y'.repeat(10_000) })}\n`
  writeFileSync(file, old + filler.repeat(60) + huge + filler.repeat(5))
  const looks: boolean[] = []
  for (let i = 0; i < 12; i++) looks.push(await scheduledJobs(file, NOW, { readMax: 4096 }))
  // Read through within the dozen looks: kept up until then, then the old schedule lets it sleep.
  expect(looks.slice(0, 3)).toEqual([true, true, true])
  expect(looks.at(-1)).toBe(false)
  const read = looks.indexOf(false)
  expect(read).toBeGreaterThan(3)
  expect(looks.slice(read)).toEqual(looks.slice(read).map(() => false))

  // The recent schedule appended: found from where the reading stopped.
  appendFileSync(file, `${toolCall('ScheduleWakeup', '2026-10-21T11:00:00.000Z')}\n`)
  expect(await scheduledJobs(file, NOW, { readMax: 4096 })).toBe(true)
})

/** A recent schedule's line, and a line of the same length with none in it. */
const call = `${toolCall('CronCreate', '2026-10-20T12:00:00.000Z')}\n`
const quiet = (() => {
  const bare = JSON.stringify({ type: 'user', text: '' })
  return `${JSON.stringify({ type: 'user', text: 'q'.repeat(call.length - 1 - bare.length) })}\n`
})()
const plain = `${JSON.stringify({ type: 'user', timestamp: '2026-10-20T12:00:00.000Z' })}\n`

test('a transcript that shrank is read again from its start, also while it is read over several looks', async () => {
  expect(quiet.length).toBe(call.length)
  const file = join(folder(), 'shrink.jsonl')
  writeFileSync(file, call + plain.repeat(20))
  expect(await scheduledJobs(file, NOW)).toBe(true)
  // The same file cut and written shorter, no schedule in it.
  writeFileSync(file, plain.repeat(3))
  expect(await scheduledJobs(file, NOW)).toBe(false)

  // Midway through a read over several looks.
  writeFileSync(file, call + plain.repeat(400))
  expect(await scheduledJobs(file, NOW, { readMax: 4096 })).toBe(true)
  writeFileSync(file, plain.repeat(3))
  expect(await scheduledJobs(file, NOW, { readMax: 4096 })).toBe(false)
})

test('another file in its place (rotated) is read from its start, though the bytes before the old offset match', async () => {
  const dir = folder()
  const file = join(dir, 'rot.jsonl')
  const next = join(dir, 'next.jsonl')
  writeFileSync(file, call + plain.repeat(20))
  expect(await scheduledJobs(file, NOW)).toBe(true)
  // Longer, the same bytes where the last look stopped, no schedule: only its inode tells it apart.
  writeFileSync(next, quiet + plain.repeat(30))
  renameSync(next, file)
  expect(await scheduledJobs(file, NOW)).toBe(false)

  // Midway through a read over several looks, the new file just as long.
  writeFileSync(file, call + plain.repeat(400))
  expect(await scheduledJobs(file, NOW, { readMax: 4096 })).toBe(true)
  writeFileSync(next, quiet + plain.repeat(400))
  renameSync(next, file)
  const looks: boolean[] = []
  for (let i = 0; i < 12; i++) looks.push(await scheduledJobs(file, NOW, { readMax: 4096 }))
  expect(looks.at(-1)).toBe(false)
})

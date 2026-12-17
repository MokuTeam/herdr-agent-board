// Antigravity's conversation is SQLite in WAL mode. Even a readonly SQLite connection can create
// sidecars. Use immutable reads unless there are WAL frames to include (#1130, #1152).
import { Database, constants as sqlite } from 'bun:sqlite'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { STEP } from '../core/agy-steps.ts'
import { decodeFields, messageOf, numberOf, stringOf, tryDecodeFields } from '../core/protobuf.ts'
import { dateIn, type SessionSpend, SpendAccumulator } from '../core/spend.ts'

interface AgyRequest {
  at: number
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

interface Snapshot {
  stamp: string
  wal: boolean
  checked: number
  requests: AgyRequest[] | null
  last?: { zone: string; minAt: number; spend: SessionSpend }
}

const cache = new Map<string, Snapshot>()
const reading = new Map<string, Promise<Snapshot | undefined>>()
const LIVE_REFRESH_MS = 30_000

export function clearAgySpendCache() {
  cache.clear()
}

async function stampOf(file: string) {
  const main = await fs.stat(file)
  const wal = await fs.stat(`${file}-wal`).catch(e => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  return {
    stamp: [main.ino, main.size, main.mtimeMs, wal?.ino, wal?.size, wal?.mtimeMs].join(':'),
    wal: !!wal?.size,
  }
}

function readSnapshot(file: string, immutable: boolean): AgyRequest[] {
  using db = immutable
    ? new Database(
        `${pathToFileURL(file).href}?mode=ro&immutable=1`,
        sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
      )
    : new Database(file, { readonly: true })
  const requests: AgyRequest[] = []
  // A native fork copies the parent's steps, including their counters.
  const parent = db
    .query<{ data: Uint8Array }, []>('SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1')
    .get()
  const first = parent ? numberOf(decodeFields(parent.data), 5) : 0
  if (first === undefined) return []
  const generation = db.query<{ data: Uint8Array }, [number]>('SELECT data FROM gen_metadata WHERE idx = ?')
  const steps = db.query<{ metadata: Uint8Array }, [number, number, number]>(
    'SELECT metadata FROM steps WHERE step_type IN (?, ?) AND idx >= ? AND metadata IS NOT NULL',
  )
  const seen = new Set<string>()
  for (const { metadata } of steps.iterate(STEP.PLANNER_RESPONSE, STEP.CHECKPOINT, first)) {
    try {
      // Planner metadata 9 repeats gen_metadata 1.4. Field 2 is uncached input, 5 cache
      // hits and 3 includes thinking (9 + 10). Metadata 20.3 indexes the generation, zero omitted.
      // Checkpoints share the following planner's index but have their own request id (9.7).
      const meta = decodeFields(metadata)
      const usage = messageOf(meta, 9) ?? []
      const ts = messageOf(meta, 1)
      if (!ts) continue
      const at = (numberOf(ts, 1) ?? 0) * 1000 + Math.floor((numberOf(ts, 2) ?? 0) / 1e6)
      if (!at || !Number.isFinite(new Date(at).getTime())) continue
      const ref = messageOf(meta, 20)
      const index = ref && numberOf(ref, 3)
      // The board's rendered steps also have a reference, but no generation or counters.
      if (!usage.length && index === undefined) continue
      const gen = ref && generation.get(index ?? 0)
      const details = gen ? (messageOf(tryDecodeFields(gen.data) ?? [], 1) ?? []) : []
      const sameModel = !usage.length || numberOf(usage, 1) === numberOf(details, 3)
      const model = sameModel ? stringOf(details, 19) : ''
      const input = numberOf(usage, 2) ?? 0
      const output = numberOf(usage, 3) ?? 0
      const cacheWrite = numberOf(usage, 4) ?? 0
      const cacheRead = numberOf(usage, 5) ?? 0
      if (![input, output, cacheWrite, cacheRead].every(Number.isSafeInteger)) continue
      const request = stringOf(usage, 7)
      if (request && seen.has(request)) continue
      if (request) seen.add(request)
      requests.push({ at, model, input, output, cacheRead, cacheWrite })
    } catch {
      // An unreadable protobuf step does not invalidate the other requests.
    }
  }
  return requests
}

async function copySnapshot(file: string) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'board-spend-'))
  try {
    const copy = join(dir, 'conversation.db')
    await fs.copyFile(file, copy, constants.COPYFILE_FICLONE)
    await fs.copyFile(`${file}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE)
    return readSnapshot(copy, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

async function refresh(file: string): Promise<Snapshot | undefined> {
  const prev = cache.get(file)
  try {
    const { stamp, wal } = await stampOf(file)
    if (
      prev &&
      (prev.stamp === stamp || (wal && prev.wal && prev.requests && Date.now() - prev.checked < LIVE_REFRESH_MS))
    )
      return prev
    let requests: AgyRequest[] | null = null
    try {
      requests = wal ? await copySnapshot(file) : readSnapshot(file, true)
    } catch {
      // Remember an unreadable schema until the database changes.
    }
    if ((await stampOf(file)).stamp !== stamp) {
      if (prev) prev.checked = Date.now()
      return prev
    }
    const entry = { stamp, wal, checked: Date.now(), requests }
    if (cache.size >= 2000 && !prev) cache.delete(cache.keys().next().value ?? '')
    cache.set(file, entry)
    return entry
  } catch {
    return prev
  }
}

export async function readAgySpend(file: string, zone: string, minAt: number): Promise<SessionSpend | null> {
  let pending = reading.get(file)
  if (!pending) {
    pending = refresh(file).finally(() => reading.delete(file))
    reading.set(file, pending)
  }
  const entry = await pending
  if (!entry?.requests) return null
  if (entry.last?.zone === zone && entry.last.minAt === minAt) return entry.last.spend
  const spend = new SpendAccumulator()
  for (const e of entry.requests) {
    if (e.at >= minAt) spend.add({ ...e, day: dateIn(e.at, zone) })
  }
  entry.last = { zone, minAt, spend: spend.result() }
  return entry.last.spend
}

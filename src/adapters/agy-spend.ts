// Antigravity's conversation is SQLite in WAL mode. Even a readonly SQLite connection can create
// sidecars. Open only a private snapshot, with the WAL if present, never the source (#1130, #1152).
import { Database } from 'bun:sqlite'
import { constants } from 'node:fs'
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STEP } from '../core/agy-steps.ts'
import { decodeFields, messageOf, numberOf, stringOf, tryDecodeFields } from '../core/protobuf.ts'
import { dateIn, type SessionSpend, SpendAccumulator } from '../core/spend.ts'

const cache = new Map<string, { stamp: string; spend: SessionSpend }>()

export function clearAgySpendCache() {
  cache.clear()
}

async function stampOf(file: string) {
  const main = await stat(file)
  const wal = await stat(`${file}-wal`).catch(e => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  return {
    stamp: [main.ino, main.size, main.mtimeMs, wal?.ino, wal?.size, wal?.mtimeMs].join(':'),
    wal: !!wal?.size,
  }
}

function readSnapshot(file: string, zone: string, minAt: number): SessionSpend {
  using db = new Database(file, { readonly: true })
  const spend = new SpendAccumulator()
  // A native fork copies the parent's steps, including their counters.
  const parent = db
    .query<{ data: Uint8Array }, []>('SELECT data FROM parent_references ORDER BY idx DESC LIMIT 1')
    .get()
  const first = parent ? numberOf(decodeFields(parent.data), 5) : 0
  if (first === undefined) return spend.result()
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
      const usage = messageOf(meta, 9)
      const ts = messageOf(meta, 1)
      if (!ts) continue
      const at = (numberOf(ts, 1) ?? 0) * 1000 + Math.floor((numberOf(ts, 2) ?? 0) / 1e6)
      if (!at || at < minAt || !Number.isFinite(new Date(at).getTime())) continue
      const ref = messageOf(meta, 20)
      const index = ref && numberOf(ref, 3)
      // The board's rendered steps also have a reference, but no generation or counters.
      if (!usage && index === undefined) continue
      const gen = ref && generation.get(index ?? 0)
      const details = gen ? (messageOf(tryDecodeFields(gen.data) ?? [], 1) ?? []) : []
      const sameModel = !usage || numberOf(usage, 1) === numberOf(details, 3)
      const model = sameModel ? stringOf(details, 19) : ''
      if (!usage) {
        spend.noteModel(dateIn(at, zone), model)
        continue
      }
      const input = numberOf(usage, 2) ?? 0
      const output = numberOf(usage, 3) ?? 0
      const cacheWrite = numberOf(usage, 4) ?? 0
      const cacheRead = numberOf(usage, 5) ?? 0
      if (![input, output, cacheWrite, cacheRead].every(Number.isSafeInteger)) continue
      const request = stringOf(usage, 7)
      if (request && seen.has(request)) continue
      if (request) seen.add(request)
      spend.add({ day: dateIn(at, zone), model, input, output, cacheRead, cacheWrite })
    } catch {
      // An unreadable protobuf step does not invalidate the other requests.
    }
  }
  return spend.result()
}

export async function readAgySpend(file: string, zone: string, minAt: number): Promise<SessionSpend | null> {
  const key = JSON.stringify([file, zone, minAt])
  try {
    const { stamp, wal } = await stampOf(file)
    const prev = cache.get(key)
    if (prev?.stamp === stamp) return prev.spend
    const dir = await mkdtemp(join(tmpdir(), 'board-spend-'))
    try {
      const copy = join(dir, 'conversation.db')
      await copyFile(file, copy, constants.COPYFILE_FICLONE)
      if (wal) await copyFile(`${file}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE)
      if ((await stampOf(file)).stamp !== stamp) return null
      const spend = readSnapshot(copy, zone, minAt)
      if (cache.size >= 2000) cache.delete(cache.keys().next().value ?? '')
      cache.set(key, { stamp, spend })
      return spend
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  } catch {
    return null
  }
}

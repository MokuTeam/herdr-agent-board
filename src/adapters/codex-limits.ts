import { lstatSync, realpathSync, type Stats } from 'node:fs'
import { relative } from 'node:path'
import { isCodexItem } from '../core/codex.ts'
import type { BoardCodexLimit } from '../core/payload.ts'
import type { Item } from '../core/types.ts'
import { readTail } from './claude-home.ts'
import type { CodexHome } from './codex-home.ts'
import { isRecord } from './json-store.ts'

type Quota = Pick<BoardCodexLimit, 'observedAt' | 'windows'>
const STALE_MS = 30 * 60_000
const MAX_FILE_AGE = 7 * 86_400_000
const TAIL_BYTES = 128 * 1024

export function parseCodexQuota(text: string, now: number): Quota | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line?.includes('"rate_limits"')) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row) || row.type !== 'event_msg' || !isRecord(row.payload) || row.payload.type !== 'token_count')
      continue
    const rates = row.payload.rate_limits
    if (!isRecord(rates) || (rates.limit_id != null && rates.limit_id !== 'codex')) continue
    const observedAt = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN
    if (!Number.isFinite(observedAt) || observedAt <= 0 || observedAt > now + 5000) return null
    const windows: Quota['windows'] = []
    for (const window of [rates.primary, rates.secondary]) {
      if (!isRecord(window)) continue
      const { window_minutes: minutes, used_percent: usedPercentage, resets_at: reset } = window
      if (
        (minutes !== 300 && minutes !== 10080) ||
        typeof usedPercentage !== 'number' ||
        !Number.isFinite(usedPercentage) ||
        usedPercentage < 0 ||
        usedPercentage > 100 ||
        windows.some(w => w.minutes === minutes)
      )
        continue
      const resetsAt =
        typeof reset === 'number' && reset > 0 && Number.isFinite(new Date(reset * 1000).getTime())
          ? reset * 1000
          : null
      windows.push({ minutes, usedPercentage, resetsAt })
    }
    return windows.length ? { observedAt, windows: windows.sort((a, b) => a.minutes - b.minutes) } : null
  }
  return null
}

type Profile = BoardCodexLimit['profile']
type Candidate = { file: string; st: Stats }
const canonical = (path: string): string | null => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** At most one bounded tail per confirmed local home. Discovery remains with the existing card collector. */
export function createCodexLimits(home: Pick<CodexHome, 'knownRollout' | 'quotaHomes'>, read = readTail) {
  const cache = new Map<Profile, { file: string; ino: number; size: number; mtime: number; quota: Quota | null }>()
  return (items: readonly Item[], now = Date.now()): BoardCodexLimit[] => {
    const sessions = items.filter(item => isCodexItem(item) && !item.projectMasterOffline && item.session)
    if (!sessions.length || !home.knownRollout || !home.quotaHomes) {
      cache.clear()
      return []
    }
    const roots = home.quotaHomes().map(({ profile, path }) => ({ profile, root: canonical(path) }))
    const selected = new Map<Profile, Candidate>()
    for (const item of sessions) {
      if (!item.session) continue
      const path = home.knownRollout(item.session)
      if (!path) continue
      try {
        const st = lstatSync(path)
        if (!st.isFile() || now - st.mtimeMs > MAX_FILE_AGE) continue
        const file = canonical(path)
        if (!file) continue
        const match = roots.find(
          ({ root }) =>
            root && /^sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^\\/]+\.jsonl$/.test(relative(root, file)),
        )
        if (!match) continue
        const current = selected.get(match.profile)
        if (!current || current.st.mtimeMs < st.mtimeMs || (current.st.mtimeMs === st.mtimeMs && current.file < file)) {
          selected.set(match.profile, { file, st })
        }
      } catch {} // Rollout removed or rotated since the card collector saw it.
    }
    const readings: BoardCodexLimit[] = []
    for (const profile of ['default', 'dedicated'] as const) {
      const current = selected.get(profile)
      if (!current) {
        cache.delete(profile)
        continue
      }
      const { file, st } = current
      const previous = cache.get(profile)
      let quota = previous?.quota ?? null
      if (
        previous?.file !== file ||
        previous.ino !== st.ino ||
        previous.mtime !== st.mtimeMs ||
        previous.size !== st.size
      ) {
        quota = null
        try {
          quota = parseCodexQuota(read(file, st.size, TAIL_BYTES), now)
        } catch {} // Local metadata is optional when a rollout cannot be read.
        cache.set(profile, { file, ino: st.ino, mtime: st.mtimeMs, size: st.size, quota })
      }
      if (quota) readings.push({ profile, ...quota, stale: now - quota.observedAt > STALE_MS })
    }
    return readings
  }
}

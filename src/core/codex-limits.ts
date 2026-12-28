// Codex's subscription windows (#1278) between computers (#1710): a node says its own readings in its
// status, its master checks them here and shows the freshest one of each Codex home.

/** Observed Codex subscription quota for one Codex home. */
export interface BoardCodexLimit {
  profile: 'default' | 'dedicated'
  observedAt: number
  stale: boolean
  windows: { minutes: 300 | 10080; usedPercentage: number; resetsAt: number | null }[]
}

export const CODEX_PROFILES = ['default', 'dedicated'] as const
/** A reading older than this is marked stale. */
export const CODEX_STALE_MS = 30 * 60_000
/** How far ahead of this computer's a node's clock may be. */
const AHEAD_MS = 60_000

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isDate = (v: unknown): v is number => typeof v === 'number' && v > 0 && Number.isFinite(new Date(v).getTime())

function windowsOf(raw: unknown): BoardCodexLimit['windows'] {
  if (!Array.isArray(raw)) return []
  const windows: BoardCodexLimit['windows'] = []
  for (const minutes of [300, 10080] as const) {
    const w = raw.find(row => isRecord(row) && row.minutes === minutes)
    const used = w?.usedPercentage
    if (typeof used !== 'number' || !(used >= 0 && used <= 100)) continue
    windows.push({ minutes, usedPercentage: used, resetsAt: isDate(w.resetsAt) ? w.resetsAt : null })
  }
  return windows
}

/** A node's word for its readings, checked field by field; what is not a reading is left out. */
export function codexLimitsOf(raw: unknown, now = Date.now()): BoardCodexLimit[] {
  if (!Array.isArray(raw)) return []
  const readings: BoardCodexLimit[] = []
  for (const profile of CODEX_PROFILES) {
    const row = raw.find(r => isRecord(r) && r.profile === profile)
    if (!row || !isDate(row.observedAt) || row.observedAt > now + AHEAD_MS) continue
    const windows = windowsOf(row.windows)
    if (windows.length)
      readings.push({
        profile,
        observedAt: row.observedAt,
        windows,
        stale: row.stale === true || now - row.observedAt > CODEX_STALE_MS,
      })
  }
  return readings
}

/** The freshest reading of each Codex home. A reading is taken whole: windows of two computers never mix. */
export function pickCodexLimits(
  computers: readonly (readonly BoardCodexLimit[] | undefined)[],
  now = Date.now(),
): BoardCodexLimit[] {
  const readings = computers.flatMap(list => list ?? [])
  return CODEX_PROFILES.flatMap(profile => {
    const [best] = readings.filter(r => r.profile === profile).sort((a, b) => b.observedAt - a.observedAt)
    return best ? [{ ...best, stale: best.stale || now - best.observedAt > CODEX_STALE_MS }] : []
  })
}

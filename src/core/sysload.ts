// What a node says of its machine's load (#498, docs/design/nodes 6.3), read from what each system
// gives: memory available from /proc/meminfo on Linux and `vm_stat` on macOS, and the system's own
// figure on Windows. Facts only: the master holds the thresholds. No I/O: adapters/sysload.ts reads.

const MB = 1024 * 1024

/** `MemAvailable` of /proc/meminfo, in MB; null when the text has none (a kernel before 3.14). */
export function meminfoAvailableMb(text: string): number | null {
  const m = /^MemAvailable:\s+(\d+)\s*kB\s*$/m.exec(text)
  return m ? Math.floor(Number(m[1]) / 1024) : null
}

/**
 * Free, inactive and purgeable pages of `vm_stat`, in MB, at the page size its first line gives
 * (16384 on Apple silicon, 4096 on Intel); null when a count or the size is missing.
 */
export function vmStatAvailableMb(text: string): number | null {
  const size = /page size of (\d+) bytes/.exec(text)
  const count = (name: string): number | null => {
    const m = new RegExp(`^Pages ${name}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text)
    return m ? Number(m[1]) : null
  }
  const pages = [count('free'), count('inactive'), count('purgeable')]
  if (!size || pages.some(p => p === null)) return null
  const total = pages.reduce<number>((sum, p) => sum + (p ?? 0), 0)
  return Math.floor((total * Number(size[1])) / MB)
}

/** Bytes, in whole MB; null for anything but a count of bytes. */
export function bytesToMb(bytes: number): number | null {
  return Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes / MB) : null
}

export interface CgroupMemory {
  limitMb: number
  headroomMb: number
}

function cgroupBytes(s: string | null | undefined): number | null {
  const t = typeof s === 'string' ? s.trim() : ''
  if (!/^\d+$/.test(t)) return null
  const n = Number(t)
  return Number.isSafeInteger(n) ? n : null
}

/** Cgroup v2 ancestor relative paths from /proc/self/cgroup, deepest to root. */
export function cgroupV2Ancestors(procCgroup: string): string[] {
  const line = procCgroup.split(/\r?\n/).find(l => l.startsWith('0::'))
  if (!line) return []
  const p = line.slice(3).trim()
  if (!p.startsWith('/')) return []
  const segs = p.split('/').filter(Boolean)
  if (segs.some(s => s === '.' || s === '..')) return []
  const out: string[] = []
  for (let i = segs.length; i >= 0; i--) out.push(segs.slice(0, i).join('/'))
  return out
}

/**
 * Cgroup v2 memory limit (memory.high, else memory.max) and headroom in MB; null if unlimited.
 * memory.current counts the page cache too: `inactive_file` of memory.stat is what the kernel
 * reclaims first, so it is not counted as used. Without it (unreadable), all of current is.
 */
export function parseCgroupMemory(
  high: string | null | undefined,
  max: string | null | undefined,
  current: string | null | undefined,
  stat?: string | null,
): CgroupMemory | null {
  const limit = cgroupBytes(high) ?? cgroupBytes(max)
  if (limit === null) return null
  const cur = cgroupBytes(current)
  if (cur === null) return null
  const inactive = cgroupBytes(/^inactive_file (\d+)$/m.exec(stat ?? '')?.[1]) ?? 0
  const used = Math.max(0, cur - inactive)
  return { limitMb: Math.floor(limit / MB), headroomMb: Math.max(0, Math.floor((limit - used) / MB)) }
}

/**
 * The load averages of 1, 5 and 15 minutes, rounded to two places; null on Windows, which has none
 * (Node gives zeros there).
 */
export function loadOf(platform: string, averages: readonly number[]): [number, number, number] | null {
  if (platform === 'win32' || averages.length < 3 || averages.some(a => !Number.isFinite(a))) return null
  const r = (a: number | undefined): number => Math.round((a ?? 0) * 100) / 100
  return [r(averages[0]), r(averages[1]), r(averages[2])]
}

export interface LinuxPressure {
  /** Swap currently in use (SwapTotal - SwapFree) from /proc/meminfo, in MB; null if unavailable. */
  swapUsedMb: number | null
  /** PSI memory "some avg10" percentage (0..100) from /proc/pressure/memory; null if unavailable. */
  psiMemSomeAvg10: number | null
  /** 1-minute load average from /proc/loadavg; null if unavailable. */
  load1m: number | null
}

/** Swap currently in use (`SwapTotal - SwapFree`) from /proc/meminfo, in MB; null when missing. */
export function meminfoSwapUsedMb(text: string): number | null {
  const total = /^SwapTotal:\s+(\d+)\s*kB\s*$/m.exec(text)
  const free = /^SwapFree:\s+(\d+)\s*kB\s*$/m.exec(text)
  if (!total || !free) return null
  return Math.floor(Math.max(0, Number(total[1]) - Number(free[1])) / 1024)
}

/** PSI memory `some avg10` percentage from /proc/pressure/memory; null when missing or invalid. */
export function parsePsiMemorySomeAvg10(text: string): number | null {
  const m = /^some\b[^\r\n]*\bavg10=(\d+(?:\.\d+)?)\b/m.exec(text)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null
}

/** Parse 1, 5 and 15 minute load averages from /proc/loadavg; null when missing or invalid. */
export function parseProcLoadavg(text: string): [number, number, number] | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s|$)/.exec(text)
  if (!m) return null
  return loadOf('linux', [Number(m[1]), Number(m[2]), Number(m[3])])
}

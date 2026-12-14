// The machine's load as a node reports it (#498, core/sysload.ts parses): memory available, load
// averages, cores and total memory. Linux reads /proc/meminfo, macOS runs `vm_stat`, Windows takes
// the free physical memory the system gives Node (GlobalMemoryStatusEx), so no PowerShell starts
// for a status asked every 30 s. Also the memory guard's measure (memoryReading), which the start
// gate shares (#1207).
import { readFile } from 'node:fs/promises'
import { availableParallelism, freemem, loadavg, totalmem } from 'node:os'
import { join } from 'node:path'
import { bindingMemory } from '../core/housekeeping.ts'
import {
  bytesToMb,
  type CgroupMemory,
  cgroupV2Ancestors,
  type LinuxPressure,
  loadOf,
  meminfoAvailableMb,
  meminfoSwapUsedMb,
  parseCgroupMemory,
  parseProcLoadavg,
  parsePsiMemorySomeAvg10,
  vmStatAvailableMb,
} from '../core/sysload.ts'

export type { LinuxPressure }

export interface SysLoad {
  cpus: number
  memTotalMb: number
  /** null when the system did not say. */
  memAvailableMb: number | null
  /** 1, 5 and 15 minutes; null on Windows. */
  load: [number, number, number] | null
}

async function vmStat(): Promise<string | null> {
  try {
    const proc = Bun.spawn(['vm_stat'], { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
    const timer = setTimeout(() => proc.kill(), 5000)
    const text = await new Response(proc.stdout).text()
    clearTimeout(timer)
    return (await proc.exited) === 0 ? text : null
  } catch {
    return null
  }
}

/** Memory available in MB on `platform` (this one), or null when it cannot be read. */
export async function memAvailableMb(platform: string = process.platform): Promise<number | null> {
  if (platform === 'linux') {
    const text = await readFile('/proc/meminfo', 'utf8').catch(() => null)
    return text === null ? null : meminfoAvailableMb(text)
  }
  if (platform === 'darwin') {
    const text = await vmStat()
    return text === null ? null : vmStatAvailableMb(text)
  }
  return bytesToMb(freemem())
}

export async function sysLoad(platform: string = process.platform): Promise<SysLoad> {
  return {
    cpus: availableParallelism(),
    memTotalMb: bytesToMb(totalmem()) ?? 0,
    memAvailableMb: await memAvailableMb(platform),
    load: loadOf(platform, loadavg()),
  }
}

/** Nearest ancestor cgroup v2 memory ceiling and headroom in MB on Linux; null elsewhere or if unlimited. */
export async function cgroupMemory(
  platform: string = process.platform,
  opts?: { procCgroup?: string; cgroupRoot?: string },
): Promise<CgroupMemory | null> {
  if (platform !== 'linux') return null
  const proc = await readFile(opts?.procCgroup ?? '/proc/self/cgroup', 'utf8').catch(() => null)
  if (proc === null) return null
  const root = opts?.cgroupRoot ?? '/sys/fs/cgroup'
  for (const rel of cgroupV2Ancestors(proc)) {
    const dir = rel ? join(root, rel) : root
    const [high, max] = await Promise.all([
      readFile(join(dir, 'memory.high'), 'utf8').catch(() => null),
      readFile(join(dir, 'memory.max'), 'utf8').catch(() => null),
    ])
    if (parseCgroupMemory(high, max, '0') === null) continue
    const [cur, stat] = await Promise.all([
      readFile(join(dir, 'memory.current'), 'utf8').catch(() => null),
      readFile(join(dir, 'memory.stat'), 'utf8').catch(() => null),
    ])
    return parseCgroupMemory(high, max, cur, stat)
  }
  return null
}

export interface PressureFiles {
  meminfo?: string
  psiMemory?: string
  loadavg?: string
}

/** Read Linux /proc pressure signals (swap used, PSI memory some avg10, 1m load); null outside Linux. */
export async function linuxPressure(
  platform: string = process.platform,
  opts?: PressureFiles,
): Promise<LinuxPressure | null> {
  if (platform !== 'linux') return null
  const [memText, psiText, loadText] = await Promise.all([
    readFile(opts?.meminfo ?? '/proc/meminfo', 'utf8').catch(() => null),
    readFile(opts?.psiMemory ?? '/proc/pressure/memory', 'utf8').catch(() => null),
    readFile(opts?.loadavg ?? '/proc/loadavg', 'utf8').catch(() => null),
  ])
  const swapUsedMb = memText === null ? null : meminfoSwapUsedMb(memText)
  const psiMemSomeAvg10 = psiText === null ? null : parsePsiMemorySomeAvg10(psiText)
  const load = loadText === null ? null : parseProcLoadavg(loadText)
  return {
    swapUsedMb,
    psiMemSomeAvg10,
    load1m: load ? load[0] : null,
  }
}

/**
 * Memory as the memory guard measures it (#1207): this computer's reading and the headroom that
 * binds, the host's free memory or its cgroup slice's, whichever is lower (core/housekeeping.ts
 * bindingMemory). The guard (services/housekeeping.ts) and the start gate (services/start-gate.ts)
 * both read it here, so memory is measured one way.
 */
export async function memoryReading(
  load: () => Promise<SysLoad> = () => sysLoad(),
  cgroup: () => Promise<CgroupMemory | null> = () => cgroupMemory(),
): Promise<{ hw: SysLoad; reading: ReturnType<typeof bindingMemory> }> {
  const [hw, slice] = await Promise.all([load(), cgroup()])
  return { hw, reading: bindingMemory(hw.memAvailableMb, slice) }
}

// The start gate (#1207, core/start-gate.ts) as this computer has it: config.json's `starts`, and the
// memory guard's own measure (adapters/sysload.ts memoryReading, the one the guard reads: the host's
// or its cgroup slice's headroom, whichever binds) and warn level (core/housekeeping.ts
// resolveMemoryThresholds), read only while the guard is on. With the guard off, a start or wake
// waits only for a free turn.
import { createStartGate, type StartGate } from '../adapters/start-gate.ts'
import { memoryReading } from '../adapters/sysload.ts'
import { housekeepingConfig, resolveMemoryThresholds } from '../core/housekeeping.ts'
import { localMinFreeMb } from '../core/nodes.ts'
import { startRuleOf } from '../core/start-gate.ts'
import type { Config } from '../core/types.ts'

/**
 * Memory free as the memory guard measures it, and its warn level; null while the guard is off or
 * cannot tell.
 */
export async function memoryHeadroom(cfg: Config): Promise<{ freeMb: number; warnMb: number } | null> {
  const mem = housekeepingConfig(cfg.housekeeping).memory
  if (!mem.on) return null
  const { hw, reading } = await memoryReading()
  if (reading.availableMb === null) return null
  return { freeMb: reading.availableMb, warnMb: resolveMemoryThresholds(mem, hw, localMinFreeMb(cfg.nodes)).warnMb }
}

/** The gate over the live config (read at each turn). */
export const startGateFor = (cfg: () => Config): StartGate =>
  createStartGate({ rule: () => startRuleOf(cfg().starts), headroom: () => memoryHeadroom(cfg()) })

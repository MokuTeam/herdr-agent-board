// Pure helpers for isolating the board's own Linux web and wake processes into dedicated
// systemd user scopes (#1208), apart from herdr.service where agent sessions also live.
// Zero node: imports.

export type BoardScopeRole = 'web' | 'wake'

export const BOARD_SCOPE_CPU_WEIGHT = 500
export const BOARD_SCOPE_MEMORY_LOW_MB = 128

export function scopeUnitName(role: BoardScopeRole, pid: number): string {
  return `agent-board-${role}-${pid}.scope`
}

export function alreadyInOwnScope(procCgroup: string, role: BoardScopeRole): boolean {
  return new RegExp(`agent-board-${role}-\\d+\\.scope(?:\\r?\\n|$)`).test(procCgroup)
}

export function scopeBusctlArgs(opts: {
  role: BoardScopeRole
  pid: number
  cpuWeight?: number
  memoryLowMb?: number
}): string[] | null {
  if (!Number.isInteger(opts.pid) || opts.pid <= 0) return null
  const cpuWeight = opts.cpuWeight ?? BOARD_SCOPE_CPU_WEIGHT
  const memoryLowMb = opts.memoryLowMb ?? BOARD_SCOPE_MEMORY_LOW_MB
  return [
    '--user',
    'call',
    'org.freedesktop.systemd1',
    '/org/freedesktop/systemd1',
    'org.freedesktop.systemd1.Manager',
    'StartTransientUnit',
    'ssa(sv)a(sa(sv))',
    scopeUnitName(opts.role, opts.pid),
    'fail',
    '4',
    'PIDs',
    'au',
    '1',
    String(opts.pid),
    'CPUWeight',
    't',
    String(cpuWeight),
    'MemoryLow',
    't',
    String(memoryLowMb * 1024 * 1024),
    'Description',
    's',
    `agent-board ${opts.role}`,
    '0',
  ]
}

// Move a board process (web or wake) into its own transient systemd user scope on Linux (#1208),
// so CPUWeight and MemoryLow protect only the board's own processes and not sibling agent
// sessions running under herdr.service. Best-effort: never throws or blocks startup.
import { readFile } from 'node:fs/promises'
import {
  alreadyInOwnScope,
  BOARD_SCOPE_CPU_WEIGHT,
  BOARD_SCOPE_MEMORY_LOW_MB,
  type BoardScopeRole,
  scopeBusctlArgs,
  scopeUnitName,
} from '../core/process-scope.ts'

export interface IsolateScopeResult {
  ok: boolean
  unit?: string
  skipped?: string
}

async function defaultRunBusctl(args: string[]): Promise<{ ok: boolean; stderr?: string }> {
  try {
    const proc = Bun.spawn(['busctl', ...args], {
      stdout: 'ignore',
      stderr: 'pipe',
      stdin: 'ignore',
    })
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {}
    }, 3000)
    const stderr = await new Response(proc.stderr).text().catch(() => '')
    const code = await proc.exited
    clearTimeout(timer)
    return { ok: code === 0, ...(stderr.trim() && { stderr: stderr.trim() }) }
  } catch (err) {
    return { ok: false, stderr: err instanceof Error ? err.message : String(err) }
  }
}

export async function isolateProcessScope(opts: {
  role: BoardScopeRole
  pid?: number
  platform?: string
  env?: NodeJS.ProcessEnv
  cpuWeight?: number
  memoryLowMb?: number
  procCgroup?: string
  log?: (msg: string) => void
  runBusctl?: (args: string[]) => Promise<{ ok: boolean; stderr?: string }>
}): Promise<IsolateScopeResult> {
  const platform = opts.platform ?? process.platform
  if (platform !== 'linux') return { ok: false, skipped: 'non-linux' }

  const env = opts.env ?? process.env
  if (!opts.runBusctl) {
    if (env.BOARD_NO_SCOPE === '1' || env.BOARD_TEST_PACE) {
      return { ok: false, skipped: 'disabled' }
    }
    if (!env.XDG_RUNTIME_DIR && !env.DBUS_SESSION_BUS_ADDRESS) {
      return { ok: false, skipped: 'no-user-bus' }
    }
  }

  const pid = opts.pid ?? process.pid
  if (pid === process.pid) {
    const cg = await readFile(opts.procCgroup ?? '/proc/self/cgroup', 'utf8').catch(() => '')
    if (alreadyInOwnScope(cg, opts.role)) {
      return { ok: true, skipped: 'already-in-scope' }
    }
  }

  const cpuWeight = opts.cpuWeight ?? BOARD_SCOPE_CPU_WEIGHT
  const memoryLowMb = opts.memoryLowMb ?? BOARD_SCOPE_MEMORY_LOW_MB
  const args = scopeBusctlArgs({ role: opts.role, pid, cpuWeight, memoryLowMb })
  if (!args) return { ok: false, skipped: 'invalid-pid' }

  const unit = scopeUnitName(opts.role, pid)
  const run = opts.runBusctl ?? defaultRunBusctl
  const res = await run(args).catch(err => ({ ok: false, stderr: err instanceof Error ? err.message : String(err) }))
  if (res.ok) {
    opts.log?.(`isolated ${opts.role} pid ${pid} in ${unit} (CPUWeight=${cpuWeight}, MemoryLow=${memoryLowMb}M)`)
    return { ok: true, unit }
  }
  if (opts.log && res.stderr) {
    opts.log(`scope isolation skipped for ${opts.role}: ${res.stderr}`)
  }
  return { ok: false, skipped: 'busctl-failed' }
}

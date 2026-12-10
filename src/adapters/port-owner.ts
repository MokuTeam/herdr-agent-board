// Which process listens on a port of this computer, from the system (#356): netstat and
// PowerShell's Win32_Process on Windows, lsof (or ss) and ps on macOS and Linux. Asked
// only by `board doctor` and by the board command when the board's port answered something that is
// not this install's board; core/board-port.ts reads the answer. BOARD_POWERSHELL_BIN_PATH names
// another PowerShell (tests).
import { readFileSync, readlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { win32 } from 'node:path'
import { type PortOwner, type ServerSays, type Stranger, saysRoot, strangerOf } from '../core/board-port.ts'
import { resolveProcessCwd } from './herdr.ts'
import { isRecord } from './json-store.ts'
import type { LocalFetch } from './local-key.ts'
import { boardFile } from './paths.ts'
import { run } from './process.ts'

const isPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

/** Whether anything accepts a TCP connection on 127.0.0.1:`port` (no process is asked). */
export function listening(port: number, ms = 1000): Promise<boolean> {
  return new Promise(resolve => {
    const s = connect({ host: '127.0.0.1', port })
    const done = (v: boolean) => {
      clearTimeout(timer)
      s.destroy()
      resolve(v)
    }
    const timer = setTimeout(() => done(false), ms)
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

async function getJson(port: number, path: string, fetchFn: LocalFetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1500) })
    const body: unknown = await res.json()
    return isRecord(body) && body.board === 'agent-board' ? body : null
  } catch {
    return null
  }
}

/**
 * What the server on the port says of itself: /api/hello's version and /api/process's folder.
 * `fetchFn`: adapters/local-key.ts localFetch, the board's key on its own server.
 */
export async function serverSays(port: number, fetchFn: LocalFetch = fetch): Promise<ServerSays> {
  const [hello, proc] = await Promise.all([
    getJson(port, '/api/hello', fetchFn),
    getJson(port, '/api/process', fetchFn),
  ])
  return {
    version: hello ? String(hello.version ?? '') : null,
    root: proc && typeof proc.root === 'string' ? proc.root : null,
  }
}

/** The pid board.json names: the terminal board this install ran last. */
export function savedBoardPid(): number | null {
  try {
    const v: unknown = JSON.parse(readFileSync(boardFile(), 'utf8'))
    return isRecord(v) && isPid(v.pid) ? v.pid : null
  } catch {
    return null
  }
}

/**
 * The pid that listens on `port` in `netstat -ano`'s table (TCP over IPv4 and IPv6): a line whose
 * local address ends in the port and whose foreign one is a wildcard. The state word is in the
 * system's language, so it is not read.
 */
export function listenerIn(netstat: string, port: number): number | null {
  for (const line of netstat.split(/\r?\n/)) {
    const [proto, local, foreign, ...more] = line.trim().split(/\s+/)
    if (proto !== 'TCP' || !local?.endsWith(`:${port}`) || !/^(?:0\.0\.0\.0|\[::\]):0$/.test(foreign ?? '')) continue
    const pid = Number(more.at(-1))
    if (isPid(pid)) return pid
  }
  return null
}

const WINDOWS_INFO = (pid: number): string =>
  [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`,
    'if ($p) {',
    "  $s = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
    '  [pscustomobject]@{ command = $p.CommandLine; started = $s } | ConvertTo-Json -Compress',
    '}',
  ].join('\n')

/** `[[dd-]hh:]mm:ss`, as ps prints a process's elapsed time, in ms. */
export function elapsedMs(etime: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim())
  if (!m) return null
  const [, d = '0', h = '0', min = '0', s = '0'] = m
  return (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000
}

/** A program of Windows' own, by its full path: the board command may run with a PATH that lacks System32. */
const system32 = (...parts: string[]): string =>
  win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts)

async function windowsPid(port: number): Promise<number | null> {
  const r = await run(system32('NETSTAT.EXE'), ['-ano'], { timeout: 10_000 })
  return listenerIn(r.stdout, port)
}

/** Win32_Process's command line and CreationDate (in UTC, as PowerShell writes it) of `pid`; nulls when it has none. */
async function windowsProcess(pid: number): Promise<{ command: string | null; started: string | null }> {
  const ps = process.env.BOARD_POWERSHELL_BIN_PATH || system32('WindowsPowerShell', 'v1.0', 'powershell.exe')
  const r = await run(ps, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_INFO(pid)], { timeout: 15_000 })
  try {
    const v: unknown = JSON.parse(r.stdout.trim())
    if (!isRecord(v)) throw new Error('no process')
    return {
      command: typeof v.command === 'string' ? v.command : null,
      started: typeof v.started === 'string' && v.started ? v.started : null,
    }
  } catch {
    return { command: null, started: null }
  }
}

async function windowsInfo(pid: number): Promise<Omit<PortOwner, 'pid'>> {
  const p = await windowsProcess(pid)
  const started = p.started === null ? Number.NaN : Date.parse(p.started)
  return { command: p.command, cwd: null, startedAt: Number.isFinite(started) ? started : null }
}

async function unixPid(port: number): Promise<number | null> {
  const l = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 5000 })
  const fromLsof = Number(l.stdout.trim().split(/\s+/)[0])
  if (isPid(fromLsof)) return fromLsof
  const s = await run('ss', ['-Hltnp', `sport = :${port}`], { timeout: 5000 })
  const fromSs = Number(/pid=(\d+)/.exec(s.stdout)?.[1])
  return isPid(fromSs) ? fromSs : null
}

async function unixCwd(pid: number): Promise<string | null> {
  try {
    return resolveProcessCwd(readlinkSync(`/proc/${pid}/cwd`))
  } catch {}
  const r = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 5000 })
  const line = r.stdout.split('\n').find(l => l.startsWith('n'))
  return line ? resolveProcessCwd(line.slice(1)) : null
}

async function unixInfo(pid: number): Promise<Omit<PortOwner, 'pid'>> {
  const ps = await run('ps', ['-o', 'etime=', '-o', 'command=', '-p', String(pid)], { timeout: 5000 })
  const m = /^\s*(\S+)\s+(.*)$/.exec(ps.stdout.split('\n')[0] ?? '')
  const ms = m ? elapsedMs(m[1] as string) : null
  return {
    command: m ? (m[2] as string).trim() : null,
    cwd: await unixCwd(pid),
    startedAt: ms === null ? null : Date.now() - ms,
  }
}

/**
 * The start time field (22nd, clock ticks since boot) of a line of /proc/<pid>/stat, as written; null
 * when the line has none. The command's name, in parentheses, may hold spaces and parentheses itself:
 * the fields are counted from the last `)`.
 */
export function procStartTicks(stat: string): string | null {
  const close = stat.lastIndexOf(')')
  if (close < 0) return null
  const ticks = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19]
  return ticks && /^\d+$/.test(ticks) ? ticks : null
}

/**
 * The system's own stamp of when process `pid` started, as text that is the same every time it is
 * asked for that process (#1117, a move's record: another process under the same pid since has
 * another). Linux: the start time in /proc/<pid>/stat; Windows: Win32_Process's CreationDate
 * (PowerShell, slow); elsewhere (macOS) what `ps -o lstart=` prints, asked in UTC and in C's
 * locale so that every process asking gets the same text. Compared as it is, never as a time: no
 * clock is read. Null when the system does not say: no such process, no ps.
 */
export async function processStamp(pid: number, platform = process.platform): Promise<string | null> {
  if (!isPid(pid)) return null
  if (platform === 'win32') return (await windowsProcess(pid)).started
  if (platform === 'linux') {
    try {
      return procStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'))
    } catch {
      return null
    }
  }
  const env = { ...process.env, TZ: 'UTC', LC_ALL: 'C' }
  const ps = await run('ps', ['-o', 'lstart=', '-p', String(pid)], { timeout: 5000, env })
  return ps.stdout.trim().split('\n')[0]?.trim() || null
}

/**
 * The process listening on `port` (any address), or null when none is, or the system does not say.
 * Its command line, folder and start are asked only when `known` does not already vouch for the
 * pid (board.json's): on Windows that is the slow part, PowerShell.
 */
export async function portOwner(
  port: number,
  known: (pid: number) => boolean = () => false,
  platform = process.platform,
): Promise<PortOwner | null> {
  const pid = platform === 'win32' ? await windowsPid(port) : await unixPid(port)
  if (pid === null) return null
  if (known(pid)) return { pid, command: null, cwd: null, startedAt: null }
  return { pid, ...(platform === 'win32' ? await windowsInfo(pid) : await unixInfo(pid)) }
}

/**
 * Who holds the board's port and whether it is this install's board (root: this install's folder).
 * The server is asked first: when it says this install's folder, or the pid is board.json's, the
 * system is asked only for the pid, not (on Windows, slowly) for the command line.
 */
export async function whoHoldsPort(
  port: number,
  root: string,
  fetchFn: LocalFetch = fetch,
): Promise<{ owner: PortOwner | null; says: ServerSays; why: Stranger | null }> {
  const says = await serverSays(port, fetchFn)
  const saved = savedBoardPid()
  const owner = await portOwner(port, pid => pid === saved || saysRoot(says, root, process.platform))
  return { owner, says, why: owner && strangerOf(owner, says, root, saved, process.platform) }
}

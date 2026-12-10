// Claude reports the old SID on SessionEnd(reason=clear) and the new SID on
// SessionStart(source=clear). Pair the reports only for the same Claude process,
// Herdr terminal and profile, then leave a rekey request for the local web Board.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { UUID_RE } from '../core/call-start.ts'
import { sameDir } from '../core/launch/names.ts'
import { agentGet } from './herdr.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { stateDir } from './paths.ts'
import { run } from './process.ts'

type End = { from: string; terminal: string; profile: string; caller: string; at: number }
export type ClaudeClearMove = { from: string; to: string; profile: string; at: number }

const movesDir = (): string => join(stateDir(), 'claude-clear', 'ready')
const movePath = (to: string): string => join(movesDir(), `${to}.json`)
const existsText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const isSid = (v: unknown): v is string => existsText(v) && UUID_RE.test(v)
const isEnd = (v: unknown): v is End =>
  isRecord(v) &&
  isSid(v.from) &&
  existsText(v.terminal) &&
  existsText(v.profile) &&
  existsText(v.caller) &&
  typeof v.at === 'number' &&
  Number.isFinite(v.at)
const isMove = (v: unknown): v is ClaudeClearMove =>
  isRecord(v) &&
  isSid(v.from) &&
  isSid(v.to) &&
  v.from !== v.to &&
  existsText(v.profile) &&
  typeof v.at === 'number' &&
  Number.isFinite(v.at)

export function readClearMove(to: string): ClaudeClearMove | null {
  const move = isSid(to) ? readJson(movePath(to), isMove) : null
  return move?.to === to ? move : null
}

export function clearMoves(): ClaudeClearMove[] {
  const dir = movesDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .flatMap(name => {
      const move = name.endsWith('.json') ? readClearMove(name.slice(0, -5)) : null
      return move ? [move] : []
    })
    .sort((a, b) => a.at - b.at)
}

export function finishClearMove(move: ClaudeClearMove): void {
  rmSync(movePath(move.to), { force: true })
}

const SHELLS = /^(?:sh|bash|dash|zsh|fish|ksh|cmd|powershell|pwsh)(?:\.exe)?$/i

/** A PID alone can be reused. Compare the process birth time too. Claude's command hook
 * can insert a shell between itself and Bun, so walk past those wrappers. */
async function caller(): Promise<string | null> {
  const win = process.platform === 'win32'
  const r = win
    ? await run(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToFileTimeUtc()) $($_.Name)" } }',
        ],
        { timeout: 5000 },
      )
    : await run(process.platform === 'darwin' ? '/bin/ps' : 'ps', ['-A', '-o', 'pid=,ppid=,lstart=,comm='], {
        env: { ...process.env, LC_ALL: 'C' },
        timeout: 2000,
      })
  if (r.error || r.code !== 0) return null
  const rows = new Map<number, { parent: number; birth: string; name: string }>()
  const pattern = win ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/ : /^\s*(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = pattern.exec(line)
    if (!m?.[3] || !m[4]) continue
    const name = m[4].trim().split(/[\\/]/).at(-1)?.replace(/^-/, '') ?? ''
    rows.set(Number(m[1]), { parent: Number(m[2]), birth: m[3], name })
  }
  let pid = process.ppid
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const row = rows.get(pid)
    if (!row?.name) return null
    if (!SHELLS.test(row.name)) return `${pid}:${row.birth}`
    pid = row.parent
  }
  return null
}

// shortcut: a clear interrupted for more than 30s cannot carry this proof into another run.
const clearWindow = 30_000

export async function noteClaudeClear(
  phase: 'end' | 'start',
  sid: string,
  pane: string,
  profile: string,
): Promise<void> {
  const socket = process.env.HERDR_SOCKET_PATH
  if (!socket || !isSid(sid)) return
  const at = Date.now()
  const key = createHash('sha256')
    .update(JSON.stringify([socket, pane]))
    .digest('hex')
  const dir = join(stateDir(), 'claude-clear', 'end')
  const path = join(dir, `${key}.json`)
  const pending = phase === 'start' ? readJson(path, isEnd) : null
  if (phase === 'start') {
    if (!pending || at < pending.at || at - pending.at > clearWindow) return
    const sameProfile = process.platform === 'win32' ? sameDir(profile, pending.profile) : profile === pending.profile
    if (!sameProfile) return
  }
  const [agent, instance] = await Promise.all([agentGet(pane, 2500, true), caller()])
  if (!instance || agent?.kind !== 'claude' || !agent.terminal) return
  const terminal = agent.terminal
  if (phase === 'end') {
    if (agent.session !== sid) return
    mkdirSync(dir, { recursive: true })
    updateJson(path, () => ({ from: sid, terminal, profile, caller: instance, at }), isEnd)
  } else if (
    pending &&
    pending.from !== sid &&
    (agent.session === sid || agent.session === pending.from) &&
    terminal === pending.terminal &&
    instance === pending.caller
  ) {
    updateJson(
      path,
      seen => {
        if (!seen || seen.at !== pending.at || seen.from !== pending.from || seen.caller !== pending.caller)
          return undefined
        mkdirSync(movesDir(), { recursive: true })
        const move = { from: pending.from, to: sid, profile, at }
        updateJson(movePath(sid), current => current ?? move, isMove)
        return null
      },
      isEnd,
    )
  }
}

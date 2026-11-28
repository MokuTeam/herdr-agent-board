// On a Windows node the Claude launcher can advertise --session-id to herdr while its child
// records a different session. Use the child only to read the conversation (#966).
import type { PaneProcesses } from '../core/board-pane.ts'
import { baseName, sameDir } from '../core/launch/names.ts'
import type { Item } from '../core/types.ts'
import { paneProcesses } from './herdr.ts'
import { type ProcRow, realProcSys } from './pi-processes.ts'
import type { LiveHit } from './profile-homes.ts'

export function childTranscript(
  item: Pick<Item, 'session' | 'cwd'>,
  pane: PaneProcesses,
  table: readonly ProcRow[],
  sessions: ReadonlyMap<string, LiveHit>,
): string | null {
  const launchers = pane.foreground.filter(
    ({ args }) =>
      baseName(args[0]).toLowerCase() === 'claude.exe' &&
      args.some((arg, i) => arg === '--session-id' && args[i + 1] === item.session),
  )
  const launcher = launchers[0]
  if (!launcher || launchers.length !== 1) return null

  const children = new Set(table.filter(p => p.ppid === launcher.pid).map(p => p.pid))
  const matches = [...sessions.values()].filter(
    ({ session }) => children.has(session.pid) && sameDir(session.cwd, item.cwd),
  )
  const child = matches[0]
  if (!child || matches.length !== 1) return null
  return child.home.transcriptPath(child.session.sessionId, child.session.cwd ?? '')
}

export async function windowsChildTranscript(
  item: Item,
  readSessions: () => ReadonlyMap<string, LiveHit>,
): Promise<string | null> {
  if (process.platform !== 'win32' || item.agent !== 'claude' || !item.pane || !item.session || item.alive) return null
  try {
    const sessions = readSessions()
    if (!sessions.size || sessions.has(item.session)) return null
    const pane = await paneProcesses(item.pane, 2000)
    if (!pane) return null
    return childTranscript(item, pane, await realProcSys.table(), sessions)
  } catch {
    return null
  }
}

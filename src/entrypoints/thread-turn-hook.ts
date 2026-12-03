import { nodeConfig, parseNodeKey } from '../core/nodes.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { beginThreadTurn, stopThreadTurn } from '../services/thread-stop.ts'

type Settings = { node?: unknown; threads?: unknown }

export function threadTurnsEnabled(cfg: Settings | null): boolean {
  return !!cfg && !nodeConfig(cfg.node) && !!threadsConfig(cfg.threads)
}

/** The local hook supplies its own session key. */
export async function threadTurn(
  assignee: string,
  phase: 'start' | 'stop',
  at = Date.now(),
  codex?: { prompt?: string },
): Promise<boolean> {
  if (parseNodeKey(assignee) || !at) return false
  if (phase === 'start') {
    beginThreadTurn(assignee, at, codex ? (codex.prompt ?? '') : undefined)
    return false
  }
  return stopThreadTurn(assignee, at, !!codex)
}

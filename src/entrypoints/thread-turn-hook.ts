import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { nodeConfig, parseNodeKey } from '../core/nodes.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { beginThreadTurn, hasThreadWait, stopThreadTurn } from '../services/thread-stop.ts'
import { callBoard } from './node-call.ts'

type Settings = { node?: unknown; threads?: unknown; port?: unknown }

export function threadTurnsEnabled(cfg: Settings | null): boolean {
  if (!cfg) return false
  return nodeConfig(cfg.node) ? !!nodeMasterFlags(cfg)?.on.includes('threads') : !!threadsConfig(cfg.threads)
}

/** The hook supplies its own verified session key. The node checks native identity before forwarding the card key. */
export async function threadTurn(
  cfg: Settings,
  assignee: string,
  phase: 'start' | 'stop',
  pane: string | null,
  at = Date.now(),
  codex?: { prompt?: string },
  nativeSid = assignee,
): Promise<boolean> {
  if (parseNodeKey(assignee) || !at) return false
  if (nodeConfig(cfg.node)) {
    if (!pane) return false
    await callBoard(
      cfg.port,
      2500,
    )({
      cmd: 'thread',
      argv: ['turn', phase, String(at), phase === 'stop' && hasThreadWait(assignee) ? '1' : '0', pane, nativeSid],
      session: assignee,
      lane: null,
      files: [],
    })
    return false // The schedule, if changed, is on the master.
  }
  if (phase === 'start') {
    beginThreadTurn(assignee, at, codex ? (codex.prompt ?? '') : undefined)
    return false
  }
  return stopThreadTurn(assignee, at, !!codex)
}

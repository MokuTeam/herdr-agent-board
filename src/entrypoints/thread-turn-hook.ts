import { createHash } from 'node:crypto'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { CONTINUATION_HEADER } from '../core/codex.ts'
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
  agy?: { digest: string; stepAt: number } | true,
): Promise<boolean> {
  if (parseNodeKey(assignee) || !at) return false
  if (nodeConfig(cfg.node)) {
    if (!pane) return false
    const prompt = phase === 'start' ? codex?.prompt : undefined
    const marker = prompt?.startsWith(CONTINUATION_HEADER)
      ? `codex:${createHash('sha256').update(prompt).digest('hex')}`
      : 'codex'
    await callBoard(
      cfg.port,
      2500,
    )({
      cmd: 'thread',
      argv: [
        'turn',
        phase,
        String(at),
        phase === 'stop' && hasThreadWait(assignee) ? '1' : '0',
        pane,
        nativeSid,
        ...(codex ? [marker] : agy ? [agy === true ? AGY_AGENT : `${AGY_AGENT}:${agy.digest}:${agy.stepAt}`] : []),
      ],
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

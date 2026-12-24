import { createHash } from 'node:crypto'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { CONTINUATION_HEADER } from '../core/codex.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { nodeConfig, parseNodeKey } from '../core/nodes.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { keepTurn } from '../services/node/kept-turns.ts'
import { beginThreadTurn, hasThreadWait, stopThreadTurn } from '../services/thread-stop.ts'
import { callBoard, type NodeCall } from './node-call.ts'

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
  agy?: { digest: string } | true,
  claude?: { prompt?: string },
): Promise<boolean> {
  if (parseNodeKey(assignee) || !at) return false
  if (nodeConfig(cfg.node)) {
    if (!pane) return false
    const prompt = phase === 'start' ? (codex ?? claude)?.prompt : undefined
    const digest = prompt?.startsWith(CONTINUATION_HEADER) ? createHash('sha256').update(prompt).digest('hex') : null
    // Claude Code sends a marker only for a continuation's own prompt, which only a master that
    // takes the marker types: every other turn goes as it went.
    const marker = codex
      ? digest
        ? `codex:${digest}`
        : 'codex'
      : agy
        ? agy === true
          ? AGY_AGENT
          : `${AGY_AGENT}:${agy.digest}`
        : claude && digest
          ? `claude:${digest}`
          : null
    const call: NodeCall = {
      cmd: 'thread',
      argv: [
        'turn',
        phase,
        String(at),
        phase === 'stop' && hasThreadWait(assignee) ? '1' : '0',
        pane,
        nativeSid,
        ...(marker ? [marker] : []),
      ],
      session: assignee,
      lane: null,
      files: [],
    }
    // No board to take it (an update restarts it under working sessions, #1398): kept for it.
    if (!(await callBoard(cfg.port, 2500)(call))) keepTurn(call)
    return false // The schedule, if changed, is on the master.
  }
  if (phase === 'start') {
    const native = codex ?? claude
    beginThreadTurn(assignee, at, native ? (native.prompt ?? '') : undefined)
    return false
  }
  return stopThreadTurn(assignee, at, claude ? CLAUDE_AGENT : !!codex)
}

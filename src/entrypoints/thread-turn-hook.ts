import { createHash } from 'node:crypto'
import { readCard, writeCard } from '../adapters/cards.ts'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { AGY_AGENT } from '../core/agy.ts'
import { CLAUDE_EVENT_TURN, CONTINUATION_HEADER } from '../core/codex.ts'
import { CLAUDE_AGENT } from '../core/launch/agents.ts'
import { nodeConfig, parseNodeKey } from '../core/nodes.ts'
import { codeModeEvent, reminderNotice } from '../core/notices.ts'
import { EVENT_FROM, threadsConfig } from '../core/work-threads.ts'
import { beginThreadTurn, hasThreadWait, stopThreadTurn, type Unprompted } from '../services/thread-stop.ts'
import { callBoard } from './node-call.ts'

type Settings = { node?: unknown; threads?: unknown; port?: unknown }

export function threadTurnsEnabled(cfg: Settings | null): boolean {
  if (!cfg) return false
  return nodeConfig(cfg.node) ? !!nodeMasterFlags(cfg)?.on.includes('threads') : !!threadsConfig(cfg.threads)
}

/**
 * Somebody else put the session to sleep (#1397): its card says so until a turn starts, and what `--continue` has
 * ready does not wake it (services/actions.ts continuationHeld), here or on a node, whose master asks it. The sleep
 * stands whatever comes of this.
 */
export function markPutToSleep(cfg: Settings, key: string): void {
  try {
    if (threadTurnsEnabled(cfg)) writeCard(key, { putToSleep: true })
  } catch {}
}

const TASK_BLOCK = /<task-notification>[\s\S]*?<\/task-notification>/g
const EVENT_BLOCK = /<event\s[^>]*>[\s\S]*?<\/event>/g

/**
 * A prompt nobody typed (#1397): nothing in it but a background task or a Monitor reporting back, Code Mode's delivery,
 * and the board's own lines on threads. Anything beside them may be somebody's words, so in doubt it was typed: also
 * the further lines of a post that a line on a thread quotes.
 */
function nobodyTyped(prompt: string): boolean {
  const text = prompt.trim()
  const rest = (codeModeEvent(text) ? text.replace(EVENT_BLOCK, '') : text).replace(TASK_BLOCK, '')
  const lines = rest.split('\n').filter(l => l.trim())
  return !!text && lines.every(l => reminderNotice(l)?.from === EVENT_FROM.name)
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
  /** `event`: Code Mode's background output began it, not a prompt. */
  claude?: { prompt?: string; event?: true },
): Promise<boolean> {
  if (parseNodeKey(assignee) || !at) return false
  if (phase === 'start' && readCard(assignee)?.putToSleep) writeCard(assignee, { putToSleep: '' })
  const unprompted: Unprompted | undefined =
    phase !== 'start' || !claude
      ? undefined
      : claude.event
        ? 'event'
        : nobodyTyped(claude.prompt ?? '')
          ? 'notice'
          : undefined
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
        : unprompted === 'event'
          ? CLAUDE_EVENT_TURN
          : claude && digest
            ? `claude:${digest}`
            : null
    // Of a start the same place says that nobody typed it: a master before #1397 does not read it there.
    const flag = phase === 'stop' ? hasThreadWait(assignee) : !!unprompted
    await callBoard(
      cfg.port,
      2500,
    )({
      cmd: 'thread',
      argv: ['turn', phase, String(at), flag ? '1' : '0', pane, nativeSid, ...(marker ? [marker] : [])],
      session: assignee,
      lane: null,
      files: [],
    })
    return false // The schedule, if changed, is on the master.
  }
  if (phase === 'start') {
    const native = codex ?? claude
    beginThreadTurn(assignee, at, native ? (native.prompt ?? '') : undefined, undefined, unprompted)
    return false
  }
  return stopThreadTurn(assignee, at, claude ? CLAUDE_AGENT : !!codex)
}

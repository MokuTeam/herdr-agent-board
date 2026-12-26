// Which sessions board switch can move now, and where to (#1117), as the move refuses them and as
// the card menu offers them (#1119): one rule for both. Nothing here imports node: or a module that
// does, so the web page can bundle it (core/session-switch.ts brings core/nodes.ts and
// core/resume.ts); core/session-switch.ts re-exports it.
import { AGY_AGENT, isAgyItem } from './agy.ts'
import { handoffBlock } from './handoff-block.ts'
import { DEFAULT_PROFILE } from './item-profile.ts'
import type { CLAUDE_AGENT as CLAUDE } from './launch/agents.ts'
import type { LostAccess } from './lost-access.ts'
import { TURN_RESUME_KIND } from './turn-resume.ts'

// Claude Code's id as core/launch/agents.ts names it, by its type only: that module brings core/pi.ts.
const CLAUDE_AGENT: typeof CLAUDE = 'claude'

/** The agents a session moves between: the one list a move's record, a node's chain and a card's move are checked against. */
export const SWITCH_AGENTS = [CLAUDE_AGENT, AGY_AGENT] as const
export type SwitchAgent = (typeof SWITCH_AGENTS)[number]

/** Where a session moves: agy, or Claude in a profile (none named: the service picks one). */
export interface SwitchTarget {
  agent: SwitchAgent
  profile?: string
}

/** A session as the board shows it, what the checks read. */
export interface SwitchCandidate {
  key: string
  /** What runs it (`claude`, `agy`, `pi`, `codex`…); none: Claude. */
  agent?: string | undefined
  status?: string | undefined
  lostAccess?: LostAccess | undefined
  sleeping?: boolean | undefined
  pane?: string | null | undefined
  /** Its native session id (Claude's, agy's conversation); none while herdr has not given one. */
  session?: string | null | undefined
  cwd?: string | undefined
  helpers?: { running?: number | undefined; workflows?: number | undefined } | null | undefined
  launchOnly?: boolean | undefined
  launch?: unknown
}

/** The agent a session runs in, when board switch moves it: Claude Code or agy; null for any other. */
export function switchAgentOf(it: Pick<SwitchCandidate, 'agent'>): SwitchAgent | null {
  if (isAgyItem(it)) return AGY_AGENT
  return (it.agent ?? CLAUDE_AGENT) === CLAUDE_AGENT ? CLAUDE_AGENT : null
}

/** Who asks for the move: the session that runs the command (its key), and the pane it runs in. */
export interface SwitchCaller {
  by?: string | undefined
  pane?: string | undefined
}

/** The same session, pane or key, case aside (Windows paths, ids written by hand); never two absent ones. */
export const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase()

/**
 * Why the session cannot move to `to` now, as an i18n key, or '' when it can, from what the card
 * says: another agent than Claude Code or agy, still starting, in no pane while it runs (one asleep
 * moves without waking, #1129: in its own pane, or in a new tab where wake closed it), no native
 * session id (a card keyed pane-<id>: its conversation cannot be found), the session that
 * asks (it is mid-turn running this command), already in that agent (Claude to Claude is board
 * move), then handoff's checks: no folder, mid-turn, a dialog, helpers running.
 */
export function switchBlock(it: SwitchCandidate, to: SwitchTarget, caller: SwitchCaller = {}): string {
  const from = switchAgentOf(it)
  if (!from) return 'switch.err.otherAgent'
  if (it.launchOnly || it.launch) return 'switch.err.starting'
  if (!it.pane && !it.sleeping) return 'switch.err.noPane'
  if (!it.session) return 'switch.err.noSession'
  if (same(caller.by, it.key) || same(caller.pane, it.pane)) return 'switch.err.self'
  if (from === to.agent) return from === CLAUDE_AGENT ? 'switch.err.sameClaude' : 'switch.err.sameAgy'
  return handoffBlock(it).replace(/^handoff\./, 'switch.')
}

/**
 * What waits for the end of a move of the session to the other agent (#1117, services/session-switch.ts),
 * by the names of the session route's actions (server/routes/session.ts): what types into its pane,
 * presses its keys, or ends or wakes it. The route refuses them meanwhile, saying so, and the page grays
 * them with the same words (#1119, web/src/models/switch.ts heldFor). What goes through the schedule (a
 * reminder, board send, a call's start) waits there instead, and `board send --now` (#1126), refused
 * with a `why`, falls back to it and follows the move.
 */
export const MOVING_REFUSED: ReadonlySet<string> = new Set([
  'wake',
  'sleep',
  'restart',
  'message',
  'answer',
  'permit',
  'stop',
  'sendnow',
  'urgent',
  'archive',
  'handoff',
])

/** Schedule entries that act on the session itself: a move waits until they ran or were removed. */
const PENDING_KINDS: ReadonlySet<string> = new Set([TURN_RESUME_KIND, 'restart', 'sleep'])

/** The schedule's entry that holds a move of the card back (one that acts on the session itself), or none. */
export function switchScheduled<E extends { key?: unknown; kind?: unknown }>(
  key: string,
  entries: readonly E[],
): E | undefined {
  return entries.find(e => e.key === key && PENDING_KINDS.has(String(e.kind ?? '')))
}

/**
 * The Claude profile a move to `to` starts in: the one it names, else the profile of the card's
 * last Claude session in its chain (core/card-chain.ts), else the default; none for agy.
 */
export function switchProfileOf(
  to: SwitchTarget,
  chain: readonly { provider: string; profile?: string | undefined }[] | null | undefined,
): string | undefined {
  if (to.agent !== CLAUDE_AGENT) return undefined
  return to.profile ?? (chain ?? []).filter(l => l.provider === CLAUDE_AGENT).at(-1)?.profile ?? DEFAULT_PROFILE
}

/**
 * Where a move stands, as its record keeps it: checked (the source read into the log, nothing else
 * changed), exiting (the source is asked to leave its pane), asleep (it left; the target's files
 * may be half written), written (the target's files are there), starting (the target's line was
 * typed), committing (the target is up: the card and wake follow it).
 */
export const SWITCH_PHASES = ['checked', 'exiting', 'asleep', 'written', 'starting', 'committing'] as const
export type SwitchPhase = (typeof SWITCH_PHASES)[number]

/**
 * A move of the card as the payload shows it (#1119, server/board-state.ts): under way, or cut short
 * and kept as it is until the owner gives it up.
 */
export interface ItemSwitching {
  /** The agent it moves to. */
  to: SwitchAgent
  /** Where the move stands, as its record keeps it. */
  phase: SwitchPhase
  /** When it began (ms). */
  at: number
  /**
   * Kept as it is: why, in the board's words, and the command that gives it up on this board (none
   * for a node's card the master cannot name, core/node-items.ts).
   */
  kept?: { why: string; how?: string }
  /**
   * The card moved already, and its move, kept, waits only for wake to forget the old session (#1129,
   * services/session-switch.ts): it holds no pane, so what types into the card's pane goes on, as the
   * service lets it; another move of the card waits (switch.err.kept).
   */
  waitsForWake?: true
}

/** How long a card shows how its move ended (#1119): ten minutes, by the clock of the board that serves the page. */
export const SWITCH_END_MS = 10 * 60_000
/** The most lines of a move's end a card carries (each at most core/node-items.ts LEN.text long). */
export const SWITCH_END_LINES = 8

/**
 * How the card's last move asked through the web board ended (#1119, server/routes/switch.ts), for
 * SWITCH_END_MS after: on the moved card under its new key, or on the card that did not move. The
 * page asked it, but the request may have been cut or the page reloaded meanwhile.
 */
export interface ItemSwitchEnd {
  /** Moved. */
  ok: boolean
  /** The agent it was to move to. */
  to: SwitchAgent
  /** When it ended (ms). */
  at: number
  /** The outcome's lines as the move worded them: what did not travel, or why it did not move. */
  lines: string[]
}

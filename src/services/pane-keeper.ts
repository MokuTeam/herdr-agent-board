// A pane stays its session's while that one still runs in it (#1496). When an agent resumes another
// session from its own shell (`claude --resume <id>`, with or without -p), that one's start hooks run
// with the agent's HERDR_PANE_ID, and herdr's own hook gives it the pane: herdr takes a start by
// `resume` for the pane's Claude going on in another session. The board then listed the resumed session
// there, took it off the archive and typed its reminders into the agent's input box, while the agent
// itself was gone from the board and nothing could be sent to it.
//
// Who runs is in Claude's registry (sessions/<pid>.json), which names a session only while its process
// lives. So a pane last seen with a session that still runs, in the same terminal and in no other pane,
// keeps it while herdr names one there that does not run, or runs without a terminal (-p). Every start that is meant to take a pane is
// past that at once: after /clear, a compaction or /resume the same process runs the new session; a
// wake, a herdr restart, a move or a switch comes after the old process ended.
//
// The board's own list is right from the first refresh. herdr is told GIVE_BACK_MS later, as every
// message is checked against its answer before it is typed: by then a session that really
// changed is in the registry under its new id.
import { type LiveSession, runsInTerminal } from '../adapters/claude-home.ts'
import { type HerdrPane, type HerdrSnapshot, herdrText } from '../adapters/herdr.ts'
import { pace } from '../adapters/pacing.ts'
import { giveBackArgs } from '../core/resume.ts'

const GIVE_BACK_MS = 5_000
/** When herdr is told again, should it still name the other session. */
const AGAIN_MS = 30_000

export interface PaneKeeperOptions {
  /** Tells herdr that `session` runs in `pane`. */
  giveBack?: (pane: string, session: string) => Promise<unknown>
  now?: () => number
  log?: (text: string) => void
}

/** Herdr's snapshot with each pane's own session in it, by the sessions that run (`live`, by id). */
export type PaneKeeper = (
  snap: HerdrSnapshot,
  live: ReadonlyMap<string, { readonly session: LiveSession }>,
) => HerdrSnapshot

const claudeIn = (p: HerdrPane): string => (p.agent === 'claude' && p.agent_session?.value) || ''

/**
 * shortcut: it knows a pane's session from the refreshes before, so one taken while no board ran is
 * not given back; ask herdr for the pane's processes when that happens.
 */
export function createPaneKeeper({
  giveBack = (pane, session) => herdrText(giveBackArgs(pane, session), 5_000),
  now = Date.now,
  log = () => {},
}: PaneKeeperOptions = {}): PaneKeeper {
  const kept = new Map<string, { session: string; terminal: string | undefined; tellAt: number }>()
  return (snap, live) => {
    const named = new Set(snap.panes.map(claudeIn))
    for (const id of kept.keys()) if (!snap.panes.some(p => p.pane_id === id)) kept.delete(id)
    const panes = snap.panes.map(p => {
      const session = claudeIn(p)
      if (!session) return p
      const own = kept.get(p.pane_id)
      const runs = own && own.terminal === p.terminal_id && live.has(own.session) && !named.has(own.session)
      if (runsInTerminal(live.get(session)?.session)) {
        // Both run in a terminal: a Claude started inside the pane's own one. The pane is its own again after it.
        if (runs) own.tellAt = 0
        else kept.set(p.pane_id, { session, terminal: p.terminal_id, tellAt: 0 })
        return p
      }
      if (!runs) return p
      const at = now()
      own.tellAt ||= at + GIVE_BACK_MS * pace()
      if (at >= own.tellAt) {
        own.tellAt = at + AGAIN_MS
        log(`pane ${p.pane_id}: ${own.session} still runs there, not ${session}: herdr is told`)
        giveBack(p.pane_id, own.session).catch((err: unknown) =>
          log(`pane ${p.pane_id}: herdr did not take it: ${err instanceof Error ? err.message : String(err)}`),
        )
      }
      return { ...p, agent_session: { ...p.agent_session, value: own.session } }
    })
    return { ...snap, panes }
  }
}

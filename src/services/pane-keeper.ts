// A pane stays its session's while that one still runs in it (#1496). When an agent resumes another
// session from its own shell (`claude --resume <id>`, with or without -p), that one's start hooks run
// with the agent's HERDR_PANE_ID, and herdr's own hook gives it the pane: herdr takes a start by
// `resume` for the pane's Claude going on in another session. The board then listed the resumed session
// there, took it off the archive and typed its reminders into the agent's input box, while the agent
// itself was gone from the board and nothing could be sent to it.
//
// Who runs is in Claude's registry (sessions/<pid>.json), which names a session only while its process
// lives. So a pane last seen with a session that still runs, in the same terminal and in no other pane,
// keeps it while herdr names one there that does not run, runs without a terminal (-p), or has another
// pane. Every start that is meant to take a pane is past that at once: after /clear, a compaction or
// /resume the same process runs the new session; a wake, a herdr restart, a move or a switch comes after
// the old process ended.
//
// The board's process has one keeper (services/deps.ts), which every look of it goes through (board.ts
// collect), so what types a message finds the sessions where the page shows them. herdr itself is told
// GIVE_BACK_MS later: by then a session that really changed is in the registry under its new id. Until
// it has taken that, nothing is typed into the pane (`holder`, services/actions.ts send).
import { type LiveSession, runsInTerminal } from '../adapters/claude-home.ts'
import { type HerdrPane, type HerdrSnapshot, herdrText } from '../adapters/herdr.ts'
import { pace } from '../adapters/pacing.ts'
import { giveBackArgs } from '../core/resume.ts'

const GIVE_BACK_MS = 5_000
/** When herdr is told again, should it still name the other session. */
const AGAIN_MS = 30_000

export interface PaneKeeperOptions {
  /** Tells herdr that `session` runs in `pane`, as it was `at`. */
  giveBack?: (pane: string, session: string, at: number) => Promise<unknown>
  now?: () => number
  log?: (text: string) => void
}

/** The sessions that run, by id. */
type Live = ReadonlyMap<string, { readonly session: LiveSession }>

export interface PaneKeeper {
  /** Herdr's snapshot with each pane's own session in it; `asked`: when herdr was asked for it. */
  own(snap: HerdrSnapshot, live: Live, asked?: number): HerdrSnapshot
  /** The session that still has `pane` while herdr names `session` there; null when herdr is right. */
  holder(pane: string, session: string, live: () => Live): string | null
}

const claudeIn = (p: HerdrPane): string => (p.agent === 'claude' && p.agent_session?.value) || ''

/** What a pane was last seen with; `pid`: the process that ran the session there. */
type Kept = { session: string; pid: number; terminal: string | undefined; tellAt: number }

/**
 * Whether the pane's process runs another session by now (/clear, /resume), so the pane is not the old
 * one's any more, also while that one still runs in a second terminal, an editor or a `claude -p` (#1496).
 */
const wentOn = (own: Kept, live: Live): boolean =>
  live.get(own.session)?.session.pid !== own.pid && // else a file left in another profile has its pid
  [...live.values()].some(({ session: s }) => s.pid === own.pid && s.sessionId !== own.session)

/**
 * shortcut: it knows a pane's session from the looks before, so one taken while no board ran is
 * not given back; ask herdr for the pane's processes when that happens. The same goes for the pid of a
 * session that two processes ran already when the pane was first seen, or that was started again there:
 * the registry's map names one process per session, maybe the other one.
 */
export function createPaneKeeper({
  giveBack = (pane, session, at) => herdrText(giveBackArgs(pane, session, at), 5_000),
  now = Date.now,
  log = () => {},
}: PaneKeeperOptions = {}): PaneKeeper {
  const kept = new Map<string, Kept>()
  /** The session in each pane at the last look: its own while that one runs, else the one herdr names. */
  let seen = new Map<string, string>()
  const elsewhere = (session: string, pane: string): boolean =>
    [...seen].some(([id, there]) => there === session && id !== pane)
  const ownOf = (pane: string, live: Live) => {
    const own = kept.get(pane)
    return own && live.has(own.session) && !wentOn(own, live) && !elsewhere(own.session, pane) ? own : undefined
  }
  /** A Claude started inside the pane's own one, in its terminal: in front until it ends. */
  const inFront = (pane: string, session: string, live: Live): boolean =>
    runsInTerminal(live.get(session)?.session) && !elsewhere(session, pane)

  return {
    own(snap, live, asked = now()) {
      const terminals = new Map(snap.panes.map(p => [p.pane_id, p.terminal_id]))
      for (const [id, own] of kept)
        if (!terminals.has(id) || terminals.get(id) !== own.terminal || wentOn(own, live)) kept.delete(id)
      seen = new Map()
      for (const p of snap.panes) {
        const own = kept.get(p.pane_id)?.session
        if (claudeIn(p)) seen.set(p.pane_id, own && live.has(own) ? own : claudeIn(p))
      }
      const panes = snap.panes.map(p => {
        const session = claudeIn(p)
        if (!session) return p
        const own = ownOf(p.pane_id, live)
        if (!own || own.session === session || inFront(p.pane_id, session, live)) {
          const runs = live.get(session)?.session
          if (own) own.tellAt = 0
          else if (runs && runsInTerminal(runs))
            kept.set(p.pane_id, { session, pid: runs.pid, terminal: p.terminal_id, tellAt: 0 })
          return p
        }
        const at = now()
        own.tellAt ||= at + GIVE_BACK_MS * pace()
        if (at >= own.tellAt) {
          own.tellAt = at + AGAIN_MS
          log(`pane ${p.pane_id}: ${own.session} still runs there, not ${session}: herdr is told`)
          giveBack(p.pane_id, own.session, asked).catch((err: unknown) =>
            log(`pane ${p.pane_id}: herdr did not take it: ${err instanceof Error ? err.message : String(err)}`),
          )
        }
        return { ...p, agent_session: { ...p.agent_session, value: own.session } }
      })
      return { ...snap, panes }
    },
    holder(pane, session, live) {
      if ((kept.get(pane)?.session ?? session) === session) return null
      const running = live()
      const own = ownOf(pane, running)
      return own && !inFront(pane, session, running) ? own.session : null
    },
  }
}

// The resume command of a Claude session in another profile than the default one, or of a Codex
// session, reported to herdr (core/resume.ts), so that herdr brings it back with it after a restart:
//
//   bun resume-report.ts <pane> <session id> <command>...
//
// The SessionStart hook starts it in a process of its own, so that the agent's start does not wait.
// herdr keeps a command only for the session it holds for the pane (its own hook reported it, and
// it sees the agent there), and only with a --seq newer than its own hook's: before each try it is
// asked for the pane's agent. The agent with this session: the report goes, with that moment as --seq;
// once herdr takes it, done. Claude with another session (a /clear since): no report, done.
// Another agent or no session yet, or herdr answering with an error: the next try (REPORT_DELAYS_MS).
// After the last, nothing: herdr resumes the session its own way, as before. A Claude session that does
// not run in a terminal, by its profile's registry, or that herdr names in another pane too, was resumed
// from an agent's own shell (`claude --resume <id>`, with or without -p, #1496): herdr names it in the
// agent's pane, whose own command stays.
import { createClaudeHome, runsInTerminal } from '../adapters/claude-home.ts'
import { agentGet, herdrText, snapshot } from '../adapters/herdr.ts'
import { pause } from '../adapters/pacing.ts'
import { inheritedProfileDir } from '../adapters/profiles.ts'
import { REPORT_DELAYS_MS, reportArgs, reportSeq, resumeAgentOf, SESSION_ID } from '../core/resume.ts'

const [pane = '', session = '', ...command] = process.argv.slice(2)
const kind = resumeAgentOf(command)

/** Codex keeps no registry of what runs where: for it herdr's word on the panes is all there is. */
const inTerminal = (): boolean =>
  kind === 'codex' || runsInTerminal(createClaudeHome(inheritedProfileDir()).liveSessions().get(session))

async function main(): Promise<void> {
  if (!pane || !SESSION_ID.test(session) || !command.length) return
  for (const delay of REPORT_DELAYS_MS) {
    await pause(delay)
    let held: string | null
    try {
      const agent = await agentGet(pane, 5000)
      held = agent?.kind === kind ? agent.session : null
    } catch {
      continue
    }
    // Codex's `/new`: herdr may still name the session before it, whose command it keeps until this one's.
    if (held && held !== session && kind === 'claude') return
    if (held !== session) continue
    // As of now: herdr drops the report when a session that starts from here on (/clear) is told it first (#1511).
    const seq = reportSeq(Date.now(), process.platform, kind)
    if (!inTerminal()) continue
    try {
      const { panes } = await snapshot()
      if (panes.some(p => p.pane_id !== pane && p.agent === kind && p.agent_session?.value === session)) continue
      await herdrText(reportArgs(pane, session, seq, command), 10_000)
      return
    } catch {}
  }
}

main().catch(() => {})

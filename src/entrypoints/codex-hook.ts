// Installed only in Codex's hooks.json. A pane's reported identity gates all card writes inside
// herdr; outside herdr, only a running MokuPilot Codex day session gets a card and brief.
// A SessionStart racing herdr's identity hook is briefed on its first UserPromptSubmit instead.
import { type CardPatch, readCard, writeCard } from '../adapters/cards.ts'
import { loadConfig, readConfigFile } from '../adapters/config-file.ts'
import { agentGet } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { boardMcpRegistered } from '../adapters/mcp-register.ts'
import { runningCodexDay } from '../adapters/mokupilot-day.ts'
import { serviceBriefFor } from '../adapters/owner-services.ts'
import { presenceForBrief, presenceNews } from '../adapters/presence-store.ts'
import { readStdin } from '../adapters/stdin.ts'
import { brief, briefVersionFor, waitReminder } from '../core/brief.ts'
import { CODEX_AGENT, isCodexSession } from '../core/codex.ts'
import { answeredQuestions, askEntryOf, cardDecisionOf, notFromOwner } from '../core/decisions.ts'
import { briefFlags, staleFlagsLine, withMasterFlags } from '../core/master-flags.ts'
import { teamConfig } from '../core/team.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { threadTurn, threadTurnsEnabled } from './thread-turn-hook.ts'

/**
 * At SessionStart in a pane: the reporter of `board resume --codex <id>`, which waits for herdr to hold the
 * session, unless `board` is not on PATH. Anything that goes wrong leaves the session as it was.
 */
async function reportResume(sid: string, pane: string): Promise<void> {
  try {
    const { codexResumeCommand } = await import('../core/resume.ts')
    const command = codexResumeCommand(sid, process.env)
    if (!command) return
    const { boardOnPath, startResumeReport } = await import('../adapters/resume-report.ts')
    if (boardOnPath()) startResumeReport(pane, sid, command)
  } catch {}
}

async function main(): Promise<void> {
  const input: unknown = JSON.parse((await readStdin()) || '{}')
  if (!isRecord(input)) return
  const event = input.hook_event_name
  if (event !== 'SessionStart' && event !== 'UserPromptSubmit' && event !== 'Stop') return
  const sid = input.session_id
  const pane = process.env.HERDR_PANE_ID
  if (typeof sid !== 'string' || !isCodexSession(sid)) return
  const own = process.env.CODEX_THREAD_ID
  if (own && own.toLowerCase() !== sid.toLowerCase()) return

  let key = sid
  if (pane) {
    if (event === 'SessionStart') await reportResume(sid, pane)
    const raw = event !== 'SessionStart' ? readConfigFile() : null
    const trackTurn = raw && threadTurnsEnabled(raw)
    if (event === 'Stop' && !trackTurn) return
    const agent = await agentGet(pane, 2000)
    if (agent?.kind !== CODEX_AGENT || agent.session !== sid) return
    if (event === 'Stop') {
      if (raw) await threadTurn(raw, sid, 'stop', pane, Date.now(), {}).catch(() => {})
      return
    }
    if (raw && trackTurn && event === 'UserPromptSubmit')
      await threadTurn(raw, sid, 'start', pane, Date.now(), {
        prompt: typeof input.prompt === 'string' ? input.prompt : '',
      }).catch(() => {})
  } else {
    const raw = readConfigFile()
    const day = runningCodexDay(sid, { disabled: raw?.mokupilot === false })
    if (!day) return
    key = day.session
    if (event === 'Stop') {
      writeCard(key, { lastStopAt: Date.now() })
      return
    }
  }

  const card = readCard(key)
  const patch: CardPatch = {}
  const parentClaude = process.env.CLAUDE_CODE_SESSION_ID || false
  if (card?.codexParentClaude !== parentClaude) patch.codexParentClaude = parentClaude
  if (!pane && event === 'UserPromptSubmit') patch.lastPromptAt = Date.now()
  if (
    !pane &&
    event === 'SessionStart' &&
    typeof card?.lastPromptAt === 'number' &&
    card.lastPromptAt > 0 &&
    !(typeof card.lastStopAt === 'number' && card.lastStopAt >= card.lastPromptAt)
  )
    patch.lastStopAt = Date.now()
  if (event === 'UserPromptSubmit' && (card?.pin || card?.ask)) {
    Object.assign(patch, { pin: '', pinAt: '', pinBusy: '' })
    // An owner service's answer (#1402) is a board line that clears the question it names, on a node.
    const ids = answeredQuestions(input.prompt)
    const named = ids.includes(cardDecisionOf(card.decision)?.id ?? '') || ids.includes(askEntryOf(card) ?? '')
    if (!notFromOwner(input.prompt) || named)
      Object.assign(patch, { ask: '', askSince: '', ...(named && { decision: '' }) })
  }
  // The owner wrote: a confirmation not typed yet is not for this conversation any more (#1647).
  if (event === 'UserPromptSubmit' && card?.confirming && !notFromOwner(input.prompt)) patch.confirming = ''
  const briefVersion = briefVersionFor('Codex')
  let context: string | null = null
  if (event === 'SessionStart' || Number(card?.briefV ?? 0) < briefVersion) {
    const cfg = loadConfig()
    // On a node (#775): threads and presence as its master has them; without `node` nothing is read.
    const flags = nodeMasterFlags(cfg)
    const via = briefFlags(flags)
    // Sub-lanes (#1251) as the master has them on; without `node` this is cfg itself.
    const gated = withMasterFlags(cfg, flags)
    const presence = presenceForBrief(cfg) ?? via.presence
    const cwd = typeof input.cwd === 'string' ? input.cwd : ''
    const threads = threadsConfig(cfg.threads) ?? threadsConfig(via.threads)
    const mcp = !!pane && boardMcpRegistered('codex', { rawConfig: readConfigFile() })
    if (mcp) {
      const team = teamConfig(cfg.team) !== null || via.team
      context = brief(gated, card, cwd, process.env, 'Codex', presence, null, [], false, threads, false, null, {
        mcp: true,
        team,
        session: key,
        hasLaneMaster: flags?.hasLaneMaster === true,
        services: serviceBriefFor(),
      })
    } else {
      const sendNote = pane
        ? `Use \`board --session ${key} <command>\` for the commands above, so a tool's shell targets this session even when it does not inherit the pane environment.`
        : `Send messages and list sessions with the \`board\` CLI from the shell (\`board agents\`, \`board send <name|key> "<text>"\`), not the \`agent-board\` MCP server (HTTP MCP cannot identify a Codex session outside herdr). \`CODEX_THREAD_ID\` identifies this session automatically, or pass \`board --session ${key} <command>\`.`
      context = [
        brief(gated, card, cwd, process.env, 'Codex', presence, null, [], false, threads, false, null, {
          workdeskSession: key,
          hasLaneMaster: flags?.hasLaneMaster === true,
          services: serviceBriefFor(),
        }),
        sendNote,
      ].join('\n')
    }
    // The presence a node's master last said, when it has not been heard from for a while: its age.
    const stale = presence && presence === via.presence ? staleFlagsLine(flags, Date.now()) : null
    if (stale) context = `${context}\n${stale}`
    Object.assign(patch, { briefedAt: Date.now(), briefV: briefVersion })
    if (presence) patch.presenceSeen = presence.since
    else if (card?.presenceSeen !== undefined) patch.presenceSeen = ''
  } else {
    let mcp: boolean | undefined
    const isMcp = (): boolean => (mcp ??= !!pane && boardMcpRegistered('codex', { rawConfig: readConfigFile() }))
    if (card?.wait) context = waitReminder(card, isMcp())
    const news = presenceNews(card, isMcp)
    if (news) {
      context = context ? `${context}\n${news.line}` : news.line
      patch.presenceSeen = news.seen
    }
  }
  if (Object.keys(patch).length) writeCard(key, patch)
  if (context) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }))
}

main().catch(() => {}) // Hooks must not hold a user's prompt when herdr or a card is unavailable.

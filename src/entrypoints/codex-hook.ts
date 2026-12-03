// Installed only in Codex's hooks.json. A pane's reported identity gates all card writes;
// a SessionStart racing herdr's identity hook is briefed on its first UserPromptSubmit instead.
import { type CardPatch, readCard, writeCard } from '../adapters/cards.ts'
import { loadConfig, readConfigFile } from '../adapters/config-file.ts'
import { agentGet } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { boardMcpRegistered } from '../adapters/mcp-register.ts'
import { presenceForBrief, presenceNews } from '../adapters/presence-store.ts'
import { readStdin } from '../adapters/stdin.ts'
import { brief, briefVersionFor, waitReminder } from '../core/brief.ts'
import { CODEX_AGENT, isCodexSession } from '../core/codex.ts'
import { briefFlags, staleFlagsLine } from '../core/master-flags.ts'
import { isNotice } from '../core/notices.ts'
import { teamConfig } from '../core/team.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { isContinuationPrompt } from '../services/thread-continuation.ts'
import { threadTurn, threadTurnsEnabled } from './thread-turn-hook.ts'

async function main(): Promise<void> {
  const input: unknown = JSON.parse((await readStdin()) || '{}')
  if (!isRecord(input)) return
  const event = input.hook_event_name
  if (event !== 'SessionStart' && event !== 'UserPromptSubmit' && event !== 'Stop') return
  const sid = input.session_id
  const pane = process.env.HERDR_PANE_ID
  if (!pane || typeof sid !== 'string' || !isCodexSession(sid)) return
  const own = process.env.CODEX_THREAD_ID
  if (own && own !== sid) return
  const raw = event !== 'SessionStart' ? readConfigFile() : null
  const trackTurn = raw && threadTurnsEnabled(raw)
  if (event === 'Stop' && !trackTurn) return
  const agent = await agentGet(pane, 2000)
  if (agent?.kind !== CODEX_AGENT || agent.session !== sid) return
  if (event === 'Stop') {
    if (raw) await threadTurn(sid, 'stop', Date.now(), {}).catch(() => {})
    return
  }
  if (raw && trackTurn && event === 'UserPromptSubmit')
    await threadTurn(sid, 'start', Date.now(), { continuation: isContinuationPrompt(input.prompt) }).catch(() => {})
  const card = readCard(sid)
  const patch: CardPatch = {}
  const parentClaude = process.env.CLAUDE_CODE_SESSION_ID || false
  if (card?.codexParentClaude !== parentClaude) patch.codexParentClaude = parentClaude
  if (event === 'UserPromptSubmit' && (card?.pin || card?.ask)) {
    Object.assign(patch, { pin: '', pinAt: '', pinBusy: '' })
    if (!isNotice(input.prompt)) Object.assign(patch, { ask: '', askSince: '' })
  }
  const briefVersion = briefVersionFor('Codex')
  let context: string | null = null
  if (event === 'SessionStart' || Number(card?.briefV ?? 0) < briefVersion) {
    const cfg = loadConfig()
    // On a node (#775): threads and presence as its master has them; without `node` nothing is read.
    const flags = nodeMasterFlags(cfg)
    const via = briefFlags(flags)
    const presence = presenceForBrief(cfg) ?? via.presence
    const cwd = typeof input.cwd === 'string' ? input.cwd : ''
    const threads = threadsConfig(cfg.threads) ?? threadsConfig(via.threads)
    const mcp = boardMcpRegistered('codex', { rawConfig: readConfigFile() })
    if (mcp) {
      const team = teamConfig(cfg.team) !== null || via.team
      context = brief(cfg, card, cwd, process.env, 'Codex', presence, null, [], false, threads, false, null, {
        mcp: true,
        team,
        session: sid,
      })
    } else {
      context = [
        brief(cfg, card, cwd, process.env, 'Codex', presence, null, [], false, threads, false, null, {
          workdeskSession: sid,
        }),
        `Use \`board --session ${sid} <command>\` for the commands above, so a tool's shell targets this session even when it does not inherit the pane environment.`,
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
    const isMcp = (): boolean => (mcp ??= boardMcpRegistered('codex', { rawConfig: readConfigFile() }))
    if (card?.wait) context = waitReminder(card, isMcp())
    const news = presenceNews(card, isMcp)
    if (news) {
      context = context ? `${context}\n${news.line}` : news.line
      patch.presenceSeen = news.seen
    }
  }
  if (Object.keys(patch).length) writeCard(sid, patch)
  if (context) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }))
}

main().catch(() => {}) // Hooks must not hold a user's prompt when herdr or a card is unavailable.

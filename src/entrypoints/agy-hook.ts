// Installed only in Antigravity CLI's `~/.gemini/config/hooks.json`.
// Antigravity CLI expects a JSON object on stdout on every exit path (`{}` when injecting nothing).
// A pane's reported identity gates all card writes; a SessionStart or first PreInvocation that
// races herdr's PreInvocation identity hook is still briefed while herdr reports the pane as `agy`.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { createAgyHome } from '../adapters/agy-home.ts'
import { beginAgyQuota, isAgyQuotaStop } from '../adapters/agy-quota.ts'
import { type CardPatch, readCard, updateCard, writeCard } from '../adapters/cards.ts'
import { loadConfig, readConfigFile } from '../adapters/config-file.ts'
import { agentGet } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { boardMcpRegistered } from '../adapters/mcp-register.ts'
import { serviceBriefFor } from '../adapters/owner-services.ts'
import { presenceForBrief, presenceNews } from '../adapters/presence-store.ts'
import { readStdin } from '../adapters/stdin.ts'
import { AGY_AGENT, isAgySession } from '../core/agy.ts'
import { BRIEF_VERSION, brief, waitReminder } from '../core/brief.ts'
import { calendarConfig } from '../core/calendar.ts'
import { CONTINUATION_HEADER } from '../core/codex.ts'
import { answeredQuestions, askEntryOf, cardDecisionOf, decisionsConfig } from '../core/decisions.ts'
import { briefFlags, staleFlagsLine, withMasterFlags } from '../core/master-flags.ts'
import { nodeConfig } from '../core/nodes.ts'
import { isNotice } from '../core/notices.ts'
import { secretsConfig, usableSinks } from '../core/secrets.ts'
import { teamConfig } from '../core/team.ts'
import { todosConfig, todosNews } from '../core/todos.ts'
import { watchesConfig } from '../core/watches.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { threadTurn, threadTurnsEnabled } from './thread-turn-hook.ts'

function emit(context: string | null): void {
  if (context) {
    console.log(
      JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: context } }],
      }),
    )
  } else {
    console.log('{}')
  }
}

async function main(): Promise<void> {
  const raw = await readStdin()
  const input: unknown = JSON.parse(raw || '{}')
  if (!isRecord(input)) return emit(null)
  const event = input.hookEventName
  if (event !== 'SessionStart' && event !== 'PreInvocation' && event !== 'Stop') return emit(null)
  const sid = input.conversationId
  const pane = process.env.HERDR_PANE_ID
  if (!pane || typeof sid !== 'string' || !isAgySession(sid)) return emit(null)
  const own = process.env.ANTIGRAVITY_CONVERSATION_ID
  if (own && own !== sid) return emit(null)

  const rawConfig = readConfigFile()
  const trackTurn = rawConfig && threadTurnsEnabled(rawConfig)
  const paired = !!(trackTurn && rawConfig && nodeConfig(rawConfig.node))
  if (paired && (input.parentConversationId || input.parent_conversation_id)) return emit(null)
  if (event === 'Stop' && !trackTurn && readCard(sid)?.agyQuotaStep === undefined) return emit(null)
  const agent = await agentGet(pane, 2000, true)
  if (agent?.kind !== AGY_AGENT) return emit(null)
  // If herdr already knows the pane's conversation id, only that root conversation may write its card.
  // Before herdr's PreInvocation hook reports for the first time (`agent.session === null`), allow
  // SessionStart or the very first invocation (invocationNum <= 1).
  const invNum = typeof input.invocationNum === 'number' ? input.invocationNum : 0
  if (agent.session !== null) {
    if (agent.session !== sid) return emit(null)
  } else if (event === 'PreInvocation' && invNum > 1) {
    return emit(null)
  } else if (event === 'SessionStart') {
    // herdr's own agy hook runs only on PreInvocation; report on SessionStart so woken/started
    // panes expose their conversation UUID immediately before the first prompt (#631).
    // Imported lazily so PreInvocation never loads the wake module tree.
    const transcript = typeof input.transcriptPath === 'string' && input.transcriptPath ? input.transcriptPath : null
    const { reportAgySession } = await import('../services/wake/agy.ts')
    await reportAgySession(pane, sid, transcript).catch(() => {})
  }

  const root =
    !input.parentConversationId &&
    !input.parent_conversation_id &&
    (!input.rootConversationId || input.rootConversationId === sid)
  if (event === 'Stop') {
    const quota = root && agent.session === sid && isAgyQuotaStop(createAgyHome(), sid, input.terminationReason)
    if (!quota && rawConfig && trackTurn && agent.session === sid)
      await threadTurn(rawConfig, sid, 'stop', pane, undefined, undefined, sid, paired ? true : undefined).catch(
        () => {},
      )
    return emit(null)
  }

  const card = readCard(sid)
  const patch: CardPatch = {}
  const parentClaude = process.env.CLAUDE_CODE_SESSION_ID || false
  if (card?.agyParentClaude !== parentClaude) patch.agyParentClaude = parentClaude

  // PreInvocation runs before every model call in a turn (including after tool results).
  // agy can add trajectory steps within a turn. In the paired lifecycle only invocation zero
  // can advance the stored count and start a user turn.
  const steps = typeof input.initialNumSteps === 'number' ? input.initialNumSteps : null
  if (
    event === 'PreInvocation' &&
    root &&
    agent.session === sid &&
    input.invocationNum === 0 &&
    steps !== null &&
    Number.isSafeInteger(steps) &&
    steps >= 0
  ) {
    await beginAgyQuota(pane, sid, steps, agent.terminal)
  }
  let nativeNew = false
  if (
    paired &&
    event === 'PreInvocation' &&
    input.invocationNum === 0 &&
    agent.session === sid &&
    steps !== null &&
    Number.isSafeInteger(steps)
  ) {
    updateCard(sid, saved => {
      if (steps < 0 || steps <= (saved?.agyTurnSteps ?? -1)) return
      nativeNew = true
      return { ...(saved ?? { key: sid }), agyTurnSteps: steps }
    })
  } else if (!paired && steps !== null && card?.agyTurnSteps !== steps) patch.agyTurnSteps = steps

  const isNewTurn =
    event === 'PreInvocation' &&
    (paired
      ? nativeNew
      : steps !== null
        ? card?.agyTurnSteps !== steps
        : typeof input.invocationNum !== 'number' || invNum <= 1)
  if (isNewTurn && rawConfig && trackTurn && agent.session === sid) {
    const at = Date.now()
    const prompt = input.lastUserInput
    let evidence: { digest: string } | undefined
    if (nativeNew && typeof prompt === 'string' && prompt.startsWith(CONTINUATION_HEADER)) {
      const expected = createHash('sha256').update(prompt).digest('hex')
      // Corroborate the hook against the persisted user step. The delivery UUID is part of the digest.
      if (createAgyHome().userInputAt(sid, expected) !== undefined) evidence = { digest: expected }
    }
    await threadTurn(rawConfig, sid, 'start', pane, at, undefined, sid, paired ? (evidence ?? true) : undefined).catch(
      () => {},
    )
  }
  if (isNewTurn && (card?.pin || card?.ask)) {
    Object.assign(patch, { pin: '', pinAt: '', pinBusy: '' })
    // An owner service's answer (#1402) is a board line that clears the question it names, on a node.
    const ids = answeredQuestions(input.lastUserInput)
    const named = ids.includes(cardDecisionOf(card?.decision)?.id ?? '') || ids.includes(askEntryOf(card) ?? '')
    if (!isNotice(input.lastUserInput) || named)
      Object.assign(patch, { ask: '', askSince: '', ...(named && { decision: '' }) })
  }

  // The owner wrote: a confirmation not typed yet is not for this conversation any more (#1647).
  if (isNewTurn && card?.confirming && !isNotice(input.lastUserInput)) patch.confirming = ''

  const cfg = loadConfig()
  // On a node (#775): the features its master has on; without `node` nothing is read and these are cfg's own.
  const flags = nodeMasterFlags(cfg)
  // Its briefs read sub-lanes (#1251) from it too.
  const gated = withMasterFlags(cfg, flags)
  const via = briefFlags(flags)
  const todos = todosConfig(gated.todos)
  let context: string | null = null
  if (event === 'SessionStart' || Number(card?.briefV ?? 0) < BRIEF_VERSION) {
    const presence = presenceForBrief(cfg) ?? via.presence
    const cwd =
      typeof input.cwd === 'string' && input.cwd
        ? input.cwd
        : Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === 'string'
          ? input.workspacePaths[0]
          : ''
    const sinks = cfg.secrets === undefined ? [] : usableSinks(secretsConfig(cfg.secrets, { home: homedir() }))
    const calendar = calendarConfig(cfg.calendar) !== null || via.calendar
    const threads = threadsConfig(cfg.threads) ?? threadsConfig(via.threads)
    const watches = watchesConfig(gated.watches) !== null
    const decisions = decisionsConfig(gated.decisions)
    const mcp = boardMcpRegistered('agy', { rawConfig: readConfigFile() })
    if (mcp) {
      const team = teamConfig(cfg.team) !== null || via.team
      context = brief(
        gated,
        card,
        cwd,
        process.env,
        'Antigravity',
        presence,
        todos,
        sinks,
        calendar,
        threads,
        watches,
        decisions,
        {
          mcp: true,
          team,
          session: sid,
          hasLaneMaster: flags?.hasLaneMaster === true,
          services: serviceBriefFor(),
        },
      )
    } else {
      context = [
        brief(
          gated,
          card,
          cwd,
          process.env,
          'Antigravity',
          presence,
          todos,
          sinks,
          calendar,
          threads,
          watches,
          decisions,
          { hasLaneMaster: flags?.hasLaneMaster === true, services: serviceBriefFor() },
        ),
        `Use \`board --session ${sid} <command>\` for the commands above if a tool shell does not inherit the herdr pane environment.`,
      ].join('\n')
    }
    const stale = presence && presence === via.presence ? staleFlagsLine(flags, Date.now()) : null
    if (stale) context = `${context}\n${stale}`
    Object.assign(patch, { briefedAt: Date.now(), briefV: BRIEF_VERSION })
    if (presence) patch.presenceSeen = presence.since
    else if (card?.presenceSeen !== undefined) patch.presenceSeen = ''
  } else if (isNewTurn) {
    let mcp: boolean | undefined
    const isMcp = (): boolean => (mcp ??= boardMcpRegistered('agy', { rawConfig: readConfigFile() }))
    if (card?.wait) context = waitReminder(card, isMcp())
    const news = presenceNews(card, isMcp)
    if (news) {
      context = context ? `${context}\n${news.line}` : news.line
      patch.presenceSeen = news.seen
    }
  }
  const start = event === 'SessionStart'
  if ((start || isNewTurn) && (card?.todos !== undefined || card?.todosSeen !== undefined)) {
    const tasks = todos?.agents ? todosNews(start && card ? { ...card, todosSeen: '' } : card) : null
    if (tasks) {
      if (tasks.line) context = context ? `${context}\n${tasks.line}` : tasks.line
      patch.todosSeen = tasks.seen
    }
  }

  if (Object.keys(patch).length) writeCard(sid, patch)
  emit(context)
}

main().catch(() => emit(null)) // Always emit valid JSON so hooks never break an Antigravity turn.

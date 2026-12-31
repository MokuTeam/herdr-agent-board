// Claude Code hooks (installed by the "install" action) that tell each session about the board.
//   SessionStart (new, resume, clear, compact): the full brief, since the context is fresh.
//   UserPromptSubmit: clears the card's `pin`, and its `ask` (the user answered) unless the prompt
//   is a board reminder, a MokuPilot call's results or a task notification (core/notices.ts); the brief once for sessions that were running before the
//   install; after that a one-line reminder only while the card says it waits for something, and
//   one line when the user's presence changed since the session was told (core/presence.ts; only
//   a card that heard of presence reads it, so a setup that never turned it on reads nothing).
//   Every event: the card says which Claude profile the session runs in (its CLAUDE_CONFIG_DIR,
//   unset: ~/.claude), written only when that changed.
//   UserPromptSubmit with source poll_event (Code Mode's background code reporting back, #424): not
//   the user, so nothing of the above; only the profile, as on every event, and the thread turn that
//   one begins when it comes after a Stop (#1397).
//   PreToolUse (AskUserQuestion only): the call's id and questions go on the card (card.asking),
//   for when Claude Code holds them back from the transcript (core/held-question.ts); nothing
//   else, and the call goes on as it would without the hook.
// Only sessions in a herdr pane are briefed: `claude -p` runs and other terminals are not on the board.
// A pi session that runs Claude Code through its bridge (PI_CODING_AGENT) has two cards: the
// bridge's own Claude session, which the hook is told, and pi's, which the board shows and `board`
// writes (herdr's agent_session of the pane: the session's file). The user's answer clears pi's,
// and pi's is told the profile of the folder this Claude runs in: the account of pi's turn.
// SessionStart of a session in another profile than the default one, or in the default one while
// wake's Telegram router is on and launch.claude is a launcher: herdr is told to bring it back with
// `board resume …` after a restart (core/resume.ts), by a process of its own; every other session
// is left to herdr's own `claude --resume <id>`, and nothing more is read or started for it.
// SessionStart of any Claude session, in herdr or not, once the owner set a secret on this computer
// (its store is there): the session's secrets for its Bash commands, through $CLAUDE_ENV_FILE
// (services/secret-store.ts); with no store, one look for its file and nothing else. While a secret is
// set, a session in the default profile reports `board resume <id>` too (core/resume.ts), which
// starts Claude with them, so its MCP servers have them again after herdr restarts.
// Claude Code waits for it: an empty or broken input ends it at once, silently, with exit code 0.
import '../services/held-folders.ts'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { type CardPatch, isProjectMaster, readCard, writeCard } from '../adapters/cards.ts'
import { loadConfig, readConfigFile, readProfilesConfig } from '../adapters/config-file.ts'
import { agentGet } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { nodeMasterFlags } from '../adapters/master-flags-store.ts'
import { boardMcpRegistered } from '../adapters/mcp-register.ts'
import { serviceBriefFor } from '../adapters/owner-services.ts'
import { secretStoreFile } from '../adapters/paths.ts'
import { presenceForBrief, presenceNews } from '../adapters/presence-store.ts'
import { inheritedProfileDir, loadProfiles } from '../adapters/profiles.ts'
import { readStdin } from '../adapters/stdin.ts'
import { claudeTurnStopped } from '../core/board.ts'
import { brief, briefVersionFor, waitReminder } from '../core/brief.ts'
import { calendarConfig } from '../core/calendar.ts'
import { closedBriefLine, hasClosedProfile, ownLanes } from '../core/closed-view.ts'
import {
  answeredQuestions,
  askEntryOf,
  cardDecisionOf,
  type DecisionAnswer,
  decisionAnswerFor,
  decisionsConfig,
  heldByMaster,
  notFromOwner,
} from '../core/decisions.ts'
import { heldQuestionOf } from '../core/held-question.ts'
import { briefFlags, staleFlagsLine, withMasterFlags } from '../core/master-flags.ts'
import { nodeConfig } from '../core/nodes.ts'
import { type Profile, profileReport } from '../core/profiles.ts'
import { secretsConfig, usableSinks, withDefaultStore } from '../core/secrets.ts'
import { teamConfig } from '../core/team.ts'
import { todosConfig, todosNews } from '../core/todos.ts'
import type { Config } from '../core/types.ts'
import { watchesConfig } from '../core/watches.ts'
import { threadsConfig } from '../core/work-threads.ts'
import { threadTurn, threadTurnsEnabled } from './thread-turn-hook.ts'

const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/**
 * At SessionStart: the reporter of `board resume …` for a session herdr would resume in the wrong
 * profile, or without the launcher wake's Telegram router needs, after a restart (resumeCommand),
 * unless herdr-wake reports a command of its own in that profile or `board` is not on PATH. `cfg`
 * is the config the brief was given. Anything that goes wrong leaves the session as it was.
 */
async function reportResume(
  input: Record<string, unknown>,
  sid: string,
  pane: string,
  dir: string,
  profiles: Profile[],
  cfg: Config | undefined,
  secrets: boolean,
): Promise<void> {
  try {
    const [{ resumeCommand }, { claudeProgram }, { wakeConfig }] = await Promise.all([
      import('../core/resume.ts'),
      import('../core/launch/spawn-args.ts'),
      import('../core/wake/config.ts'),
    ])
    const wake = wakeConfig(cfg?.wake)
    const command = resumeCommand({
      event: 'SessionStart',
      session: sid,
      agentId: input.agent_id,
      dir,
      home: homedir(),
      profiles,
      env: process.env,
      wakeTelegram: wake.enabled && wake.telegram === 'auto',
      launchProgram: claudeProgram(cfg?.launch?.claude, cfg?.launch?.args),
      secrets,
    })
    if (!command) return
    const { boardOnPath, herdrWakeResumesIn, startResumeReport } = await import('../adapters/resume-report.ts')
    if (herdrWakeResumesIn(dir) || !boardOnPath()) return
    startResumeReport(pane, sid, command)
  } catch {}
}

/**
 * The key the board shows this pane's session by, when the pane runs pi and that is not the hook's
 * own session. Null everywhere else: a Claude session of its own asks herdr nothing.
 */
async function boardKeyOf(pane: string, sid: string): Promise<string | null> {
  if (!process.env.PI_CODING_AGENT) return null
  try {
    const agent = await agentGet(pane, 2000)
    const key = agent?.kind === 'pi' ? agent.session : null
    return key && key !== sid ? key : null
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  const input: unknown = JSON.parse((await readStdin()) || '{}')
  if (!isRecord(input)) return
  const event = text(input.hook_event_name)
  const sid = input.session_id
  const pane = process.env.HERDR_PANE_ID
  // The owner's secrets, for a session's own start (not a subagent's), only once one was ever set;
  // `secrets`: one is set now, which herdr's resume of the session is to start Claude with.
  let secrets = false
  if (event === 'SessionStart' && typeof sid === 'string' && sid && existsSync(secretStoreFile())) {
    const [{ callerOf, sessionStartSecrets }, { anySecrets }] = await Promise.all([
      import('../services/secret-store.ts'),
      import('../adapters/secret-store.ts'),
    ])
    if (!input.agent_id) sessionStartSecrets({ ...callerOf(loadProfiles(), inheritedProfileDir(), sid), session: sid })
    secrets = anySecrets()
  }
  if (!sid || typeof sid !== 'string' || !pane) return
  const nativeClaude = process.env.HERDR_ENV === '1' && !process.env.PI_CODING_AGENT && !input.agent_id
  // A closed profile's session (#1642): its own lane, and nothing of the owner's or of others'. An
  // input that names a session other than the one this process is gets nothing done.
  const closed = hasClosedProfile(readProfilesConfig())
    ? await (await import('../services/closed-profile.ts')).closedView({
        cfg: loadConfig(),
        cwd: text(input.cwd) ?? '',
        session: sid,
      })
    : null
  if (closed?.stranger) return
  if (event === 'SessionEnd') {
    if (nativeClaude && input.reason === 'clear' && isProjectMaster(sid)) {
      const { noteClaudeClear } = await import('../adapters/claude-clear.ts')
      await noteClaudeClear('end', sid, pane, inheritedProfileDir())
    }
    return
  }
  if (event === 'SessionStart' && input.source === 'clear' && nativeClaude) {
    const { noteClaudeClear } = await import('../adapters/claude-clear.ts')
    await noteClaudeClear('start', sid, pane, inheritedProfileDir()).catch(() => {})
  }
  if (event === 'PreToolUse') {
    const asking = heldQuestionOf(input, Date.now())
    if (asking) writeCard(sid, { asking })
    return
  }
  if (event === 'Stop' || event === 'StopFailure') {
    const now = Date.now()
    if (!input.agent_id) writeCard(sid, { lastStopAt: now })
    const cfg = readConfigFile()
    if (cfg && threadTurnsEnabled(cfg)) {
      const bridgeKey = closed ? null : await boardKeyOf(pane, sid)
      const key = bridgeKey ?? (nodeConfig(cfg.node) ? process.env.CLAUDE_CODE_SESSION_ID || sid : sid)
      const claude = !bridgeKey && !process.env.PI_CODING_AGENT && !input.agent_id ? {} : undefined
      await threadTurn(cfg, key, 'stop', pane, now, undefined, bridgeKey ?? sid, undefined, claude).catch(() => {})
    }
    return
  }
  const card = readCard(sid)
  // What changes on the card, written at once. First the session's folder and its profile, where
  // the card says otherwise.
  const dir = inheritedProfileDir()
  const profiles = loadProfiles()
  const patch: CardPatch = profileReport(card, dir, profiles)
  if (event === 'UserPromptSubmit' && !input.agent_id) patch.lastPromptAt = Date.now()
  // Code Mode runs UserPromptSubmit on its background code's output too, with source poll_event
  // (#424): nobody wrote, so the ask and the pin stay, and no brief or line goes in.
  if (event === 'UserPromptSubmit' && input.source === 'poll_event') {
    if (Object.keys(patch).length) writeCard(sid, patch)
    // After a Stop it begins a turn, whose checkpoint a thread's --continue takes (#1397); within one, nothing.
    if (!process.env.PI_CODING_AGENT && !input.agent_id && claudeTurnStopped(card)) {
      const cfg = readConfigFile()
      if (cfg && threadTurnsEnabled(cfg)) {
        const key = nodeConfig(cfg.node) ? process.env.CLAUDE_CODE_SESSION_ID || sid : sid
        const event = { event: true as const }
        await threadTurn(cfg, key, 'start', pane, Date.now(), undefined, sid, undefined, event).catch(() => {})
      }
    }
    return
  }
  // The user wrote to the session: whatever it asked them is answered. A reminder from the board's
  // scheduler, another session's message or a background task reporting back is not the user, so its
  // ask stays. A column the user dragged the card to has done its job either way: the session works
  // again, which drops the pin anyway (services/board.ts pinOf).
  const fromOther = notFromOwner(input.prompt)
  // What the agent asked to be done in its browser (services/desktop.ts askBrowser): the user talks
  // as they do it ("where is that button?"), which does not answer it; handing the browser back does.
  const inBrowser = (c: typeof card): boolean => !!c?.ask && c.askBrowser !== undefined && c.askBrowser === c.askSince
  // An owner service's answer (#1402) clears the question it names, and no other: a node's card.
  const named = answeredQuestions(input.prompt)
  const clears = (c: typeof card): boolean =>
    !fromOther || named.includes(cardDecisionOf(c?.decision)?.id ?? '') || named.includes(askEntryOf(c) ?? '')
  // A card with an open decision (#487) loses it with its ask; only such a card has one.
  const answered = (c: typeof card): CardPatch | null =>
    c?.pin || (c?.ask && clears(c))
      ? {
          ...(clears(c) &&
            (fromOther || !inBrowser(c)) && {
              ask: '',
              askSince: '',
              ...(c?.decision !== undefined && { decision: '' }),
            }),
          pin: '',
          pinAt: '',
          pinBusy: '',
        }
      : null
  // A pi session's ask and wait are on pi's card; the brief stays with the Claude session it went to.
  // pi's card is told the profile too: the folder this Claude runs in is the account pi's turn
  // goes to, whichever of the bridge's providers it took.
  // A closed session has its own card alone: what a pane might name is not asked.
  const boardKey = event === 'UserPromptSubmit' && !closed ? await boardKeyOf(pane, sid) : null
  if (event === 'UserPromptSubmit') {
    const cfg = readConfigFile()
    if (cfg && threadTurnsEnabled(cfg)) {
      const bridgeKey = boardKey
      const key = bridgeKey ?? (nodeConfig(cfg.node) ? process.env.CLAUDE_CODE_SESSION_ID || sid : sid)
      const claude =
        !bridgeKey && !process.env.PI_CODING_AGENT && !input.agent_id ? { prompt: text(input.prompt) ?? '' } : undefined
      await threadTurn(cfg, key, 'start', pane, Date.now(), undefined, bridgeKey ?? sid, undefined, claude).catch(
        () => {},
      )
    }
  }
  const boardCard = boardKey ? readCard(boardKey) : card
  // Decisions (#487): the decision the ask carries is closed first, the owner's answer or withdrawn,
  // from the cards as read: the board, seeing a card without it, would take it for one left behind.
  // A node's card (#784): the owner's answer to the question its master holds, noted on the card.
  const typed = new Map<typeof card, DecisionAnswer>()
  if (event === 'UserPromptSubmit' && !fromOther) {
    for (const c of [card, boardKey ? boardCard : null]) {
      if (!c?.ask || c.decision === undefined) continue
      // A node's card (#781) carries the decision its master holds: the card loses it below, which
      // the master reads as withdrawn, or as the owner's answer noted here (#784); this computer's
      // database is not opened for it.
      if (heldByMaster(c.decision)) {
        const note = decisionAnswerFor(c.decision, input.prompt, Date.now())
        if (note) typed.set(c, note)
        continue
      }
      const { closeOnPrompt } = await import('../services/decisions.ts')
      try {
        closeOnPrompt(c, input.prompt, Date.now())
      } catch {}
    }
  }
  if (event === 'UserPromptSubmit') {
    const done = answered(card)
    if (done) Object.assign(patch, done)
    const note = typed.get(card)
    if (note) patch.decisionAnswer = note
    const piPatch: CardPatch = boardKey ? { ...profileReport(boardCard, dir, profiles), ...answered(boardCard) } : {}
    const piNote = boardKey ? typed.get(boardCard) : undefined
    if (piNote) piPatch.decisionAnswer = piNote
    // The owner wrote: a confirmation not typed yet is not for this conversation any more (#1647).
    if (!fromOther && card?.confirming) patch.confirming = ''
    if (!fromOther && boardKey && boardCard?.confirming) piPatch.confirming = ''
    if (boardKey && Object.keys(piPatch).length) writeCard(boardKey, piPatch)
  }
  const briefVersion = briefVersionFor('Claude')
  let context: string | null = null
  let cfg: Config | undefined
  const briefed = card?.briefV ?? (card?.briefedAt ? 1 : 0)
  if (event === 'SessionStart' || (event === 'UserPromptSubmit' && Number(briefed) < briefVersion)) {
    cfg = loadConfig()
    // On a node (#775): the features its master has on, which config.json there no longer has.
    // Without `node` nothing is read: `gated` is cfg and `via` says nothing.
    const flags = nodeMasterFlags(cfg)
    const gated = withMasterFlags(cfg, flags)
    const via = briefFlags(flags)
    // The user's presence (#172), only where config.json (or a node's master) turned it on.
    const presence = presenceForBrief(cfg) ?? via.presence
    // The secret sinks (#273), only where config.json has a `secrets` section or the owner ever set a
    // secret in the board's own store (the sink where config.json defines none): else the brief is as it was.
    const conf =
      cfg.secrets === undefined && !existsSync(secretStoreFile())
        ? null
        : withDefaultStore(secretsConfig(cfg.secrets, { home: homedir() }))
    const sinks = conf ? usableSinks(conf) : []
    const stores = sinks.filter(id => conf?.sinks.get(id)?.kind === 'store')
    // The calendar (#328), only while config.json turns it on: else the brief is as it was.
    const calendar = calendarConfig(cfg.calendar) !== null || via.calendar
    const mcp = boardMcpRegistered('claude', { rawConfig: readConfigFile(), profileDir: dir })
    const team = teamConfig(cfg.team) !== null || via.team
    // The lanes as cfg's, sub-lanes (#1251) as the gates read them: `gated` is cfg without `node`.
    context = brief(
      closed ? ownLanes(gated, closed.lane) : gated,
      card,
      text(input.cwd) ?? '',
      process.env,
      'Claude',
      presence,
      todosConfig(gated.todos),
      closed ? [] : sinks,
      !closed && calendar,
      // Threads (#379), only while config.json turns them on: else the brief is as it was.
      closed ? null : (threadsConfig(cfg.threads) ?? threadsConfig(via.threads)),
      // Watches (#486), only while config.json turns them on: else the brief is as it was.
      watchesConfig(gated.watches) !== null,
      // Decisions (#487), likewise.
      closed ? null : decisionsConfig(gated.decisions),
      {
        mcp,
        team: !closed && team,
        workdeskSession: sid,
        hasLaneMaster: !closed && flags?.hasLaneMaster === true,
        services: !closed && serviceBriefFor(),
      },
      closed ? [] : stores,
    )
    if (closed) context = `${context}\n${closedBriefLine}`
    // The presence a node's master last said, when it has not been heard from for a while: its age.
    const stale = presence && presence === via.presence ? staleFlagsLine(flags, Date.now()) : null
    if (stale) context = `${context}\n${stale}`
    Object.assign(patch, { briefedAt: Date.now(), briefV: briefVersion })
    if (presence) patch.presenceSeen = presence.since
    else if (card?.presenceSeen !== undefined) patch.presenceSeen = ''
  } else if (event === 'UserPromptSubmit') {
    let mcp: boolean | undefined
    const isMcp = (): boolean =>
      (mcp ??= boardMcpRegistered('claude', { rawConfig: readConfigFile(), profileDir: dir }))
    if (boardCard?.wait) context = waitReminder(boardCard, isMcp())
    // Presence changed since this session was told: one line. A card that never heard of it reads nothing.
    const news = presenceNews(card, isMcp)
    if (news) {
      context = context ? `${context}\n${news.line}` : news.line
      patch.presenceSeen = news.seen
    }
  }
  // Its open tasks changed since it was told (#319): their keys, so it closes what it sees done; on
  // a start (a resume, a compaction) again, as its context lost them. Only a card with tasks, or
  // one told of some before, reads config.json for it.
  const start = event === 'SessionStart'
  if ((start || event === 'UserPromptSubmit') && (card?.todos !== undefined || card?.todosSeen !== undefined)) {
    cfg ??= loadConfig()
    const tasks = todosConfig(withMasterFlags(cfg, nodeMasterFlags(cfg)).todos)?.agents
      ? todosNews(start && card ? { ...card, todosSeen: '' } : card)
      : null
    if (tasks) {
      if (tasks.line) context = context ? `${context}\n${tasks.line}` : tasks.line
      patch.todosSeen = tasks.seen
    }
  }
  if (Object.keys(patch).length) writeCard(sid, patch)
  if (event === 'SessionStart') await reportResume(input, sid, pane, dir, profiles, cfg, secrets)
  if (context) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }))
}

main().catch(() => {})

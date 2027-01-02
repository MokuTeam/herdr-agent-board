// The board's data: every agent pane in herdr plus the sessions wake put to sleep (Claude's, and pi's, #178), each
// merged with its card and with what Claude recorded about it in its own profile's folder, and
// sorted into a column. Sessions in the archive are left out (services/archive.ts).

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { readAgyModel } from '../adapters/agy-model.ts'
import { quotaOnPane } from '../adapters/agy-quota.ts'
import { allCards, readCard, rewriteCard, writeCard } from '../adapters/cards.ts'
import { type ClaudeHome, runsInTerminal } from '../adapters/claude-home.ts'
import { helpersOf } from '../adapters/helpers.ts'
import { commandLineSession, herdrText, paneTerminals, snapshot } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import type { LinksIndex } from '../adapters/links.ts'
import { callAgentsGate, taskBoard } from '../adapters/mokupilot-call.ts'
import { dayGate, dayPredecessors } from '../adapters/mokupilot-day.ts'
import { ownerServices } from '../adapters/owner-services.ts'
import { knobMs } from '../adapters/pacing.ts'
import { contextDir } from '../adapters/paths.ts'
import type { LiveHit } from '../adapters/profile-homes.ts'
import { peekWakeSessions } from '../adapters/wake-files.ts'
import { AGY_AGENT, agyDisplayName, agyEffortOf, agyPaneName, isAgyItem, isAgySession } from '../core/agy.ts'
import { agyQuotaOver } from '../core/agy-model.ts'
import { bgTaskFromFooter, bgTaskStuckMin, summarizeBgTasks } from '../core/bg-task.ts'
import { attentionOf, busy, claudeStatus, claudeTurnStopped, columnOf, isAgentStatus, PINS } from '../core/board.ts'
import { besideParents, type CallAgent, type CallView } from '../core/call-agent.ts'
import { CALL_WAIT_TTL_MS, cardCallWaitsOf, effectiveCardCallWait, UUID_RE } from '../core/call-start.ts'
import { chainField, chainOf, earlierSessions } from '../core/card-chain.ts'
import { categoryInfo, laneFor } from '../core/categories.ts'
import { CODEX_AGENT, isCodexItem, isCodexSession } from '../core/codex.ts'
import { compactView } from '../core/compact.ts'
import {
  askEntryOf,
  type CardDecision,
  cardDecisionOf,
  type DecisionAnswer,
  decisionAnswerOf,
  decisionsConfig,
} from '../core/decisions.ts'
import { resumeQuestion } from '../core/dialogs/claude-resume.ts'
import {
  CODEX_UPDATE_DIALOG,
  codexComposerUp,
  codexKeyedDialog,
  startupDialogTitle,
} from '../core/dialogs/codex-input.ts'
import { trustFor } from '../core/dialogs/trust.ts'
import { waitingTool } from '../core/held-question.ts'
import { type HelperSummary, summarize } from '../core/helpers.ts'
import { t } from '../core/lang.ts'
import { isLaunchSlug, sameDir } from '../core/launch/names.ts'
import { relate } from '../core/links.ts'
import { type LostAccess, lostAccessLine } from '../core/lost-access.ts'
import { modelCheck, modelsConfig } from '../core/model-check.ts'
import { MAX_DAY_FROM } from '../core/mokupilot-day.ts'
import { heldMove } from '../core/move-device.ts'
import { nodeConfig } from '../core/nodes.ts'
import { type AskGrant, askGrantOf } from '../core/owner-grants.ts'
import { ownerServiceBy } from '../core/owner-services.ts'
import { isPiItem, isPiSessionFile, PI_AGENT, piSessionId } from '../core/pi.ts'
import type { Profile } from '../core/profiles.ts'
import { DEFAULT_PROFILE, sessionProfile } from '../core/profiles.ts'
import { pendingOf, requestsOf, type SecretView, secretViews } from '../core/secrets.ts'
import { type MoveView, movesOnBoard } from '../core/session-switch.ts'
import { subId, subLanesOn } from '../core/sub-lanes.ts'
import { teamConfig } from '../core/team.ts'
import { serviceAgents } from '../core/team-services.ts'
import { numberTodos, type Todo, todosOf } from '../core/todos.ts'
import type {
  AgentStatus,
  Attention,
  Card,
  Config,
  Item,
  Pin,
  ToolCall,
  TranscriptInfo,
  TrustTarget,
} from '../core/types.ts'
import { agySleeperPane } from '../core/wake/agy.ts'
import { piSleeperPane } from '../core/wake/pi.ts'
import { asciiKey, keyFor } from '../core/wake/topics.ts'
import { scheduleZone } from '../core/when.ts'
import { archivedFiles, getArchived, hides, isArchived, settleReturned } from './archive.ts'
import { expireCallWaitsOnCard } from './call-start.ts'
import { profileOfKey } from './closed-veil.ts'
import type { Deps } from './deps.ts'
import { secretsOf } from './secrets.ts'
import { letGo, moveSays } from './switch-held.ts'

const numberOf = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)
const paneTime = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** MokuPilot's call agents (#326), read only where it is not turned off and has run here (looked up once a minute). */
const callAgentsHere = callAgentsGate()
const daySessionHere = dayGate()

/** The owner's answer a node's hook noted on the card (#784, core/decisions.ts DecisionAnswer); only a node's hook writes it. */
const decisionAnswerField = (card: Card): { decisionAnswer?: DecisionAnswer } => {
  const decisionAnswer = decisionAnswerOf(card.decisionAnswer)
  return decisionAnswer ? { decisionAnswer } : {}
}

const grantField = (card: Card): { grant?: AskGrant } => {
  const grant = card.ask && card.askGrant?.since === card.askSince ? askGrantOf(card.askGrant) : null
  return grant ? { grant } : {}
}

/** A card's open decision (#487), only while config.json turns decisions on and the card still asks. */
const decisionField = (cfg: Config, card: Card): { decision?: CardDecision } => {
  if (card.decision === undefined || !card.ask || !decisionsConfig(cfg.decisions)) return {}
  const decision = cardDecisionOf(card.decision)
  return decision ? { decision } : {}
}

/**
 * A Claude session is of a closed profile (#1642), or of none anyone can tell: its card, else where
 * Claude keeps it.
 */
function closedHere(key: string, carded: string | null | undefined, list: readonly Profile[]): boolean {
  const id = carded ?? profileOfKey(key)
  return !id || !list.some(p => p.id === id && p.closed !== true)
}

/** The panes its card says wake closed as it went to sleep (#204, services/wake/follow.ts), when it has any. */
/** A card's tasks (#202) for its item, when it has any. */
/** A secret request's line on the card (#273), the newest one's, when no `board ask` says more. */
function secretAsk(card: Card): string {
  const last = pendingOf(requestsOf(card.secrets), Date.now()).at(-1)
  return last ? t('secret.asks', { title: last.title }) : ''
}

/** The card's pending secret requests (#273), each with where it writes; absent when none. */
const secretsField = (cfg: Config, card: Card): { secrets?: SecretView[] } => {
  if (!Array.isArray(card.secrets) || !pendingOf(requestsOf(card.secrets), Date.now()).length) return {}
  try {
    // the owner's sinks (the board's own store where config.json defines none), and the calendar's own while it is on (#328)
    const views = secretViews(secretsOf(cfg), card, t)
    return views.length ? { secrets: views } : {}
  } catch {
    return {} // a card any process wrote: what cannot be read of it never stops the board
  }
}

// Numbered as the next change will write them (#319), points made before numbers too.
const todosField = (card: Card): { todos?: Todo[] } => {
  const todos = todosOf(card.todos)
  return todos.length ? { todos: numberTodos(todos, Number(card.todoSeq) || 0).list } : {}
}

/** A call agent's card (#326, core/call-agent.ts) as the page gets it: its call and its task board. */
const callView = (a: CallAgent, key: string): CallView => ({
  phase: a.phase,
  since: a.started,
  parent: a.parent && a.parent !== key ? a.parent : null,
  helpers: a.helpers,
  tasks: taskBoard(a),
})

/**
 * A call agent's words from its transcript (`since`: when it started). A fork's transcript starts
 * with a copy of its parent's conversation, old times and all: its title, and what was said or
 * recapped before `since`, are the parent's. Its prompts are what MokuPilot feeds it from the
 * call. None of those on its card. One MokuPilot went on in (`inPlace`) has only its own words:
 * its title, last prompt and last words stay; a recap from before the call is of before the call.
 */
const callWords = (info: TranscriptInfo, since: number, inPlace: boolean) => {
  const recapped = (info.recapAt ?? 0) >= since
  const spoke = inPlace || (info.lastAt ?? 0) >= since
  return {
    title: inPlace ? (info.title ?? '') : '',
    prompt: inPlace ? (info.prompt ?? '') : '',
    lastText: spoke ? (info.lastText ?? '') : '',
    lastAt: spoke ? (info.lastAt ?? null) : null,
    recap: recapped ? (info.recap ?? '') : '',
    recapAt: recapped ? (info.recapAt ?? null) : null,
  }
}

const formerPanes = (card: Card): { formerPanes?: string[] } => {
  const panes = Array.isArray(card.panes)
    ? card.panes.filter((p): p is string => typeof p === 'string' && p !== '')
    : []
  return panes.length ? { formerPanes: panes } : {}
}

/**
 * The column the user dragged the card to, or ''. It holds until the session works again (the
 * user or another session wrote to it); a card dragged during a turn (card.pinBusy) lands there
 * once that turn is over. Spent pins are taken off the card file here; a write that fails (its
 * card is locked) is tried again on the next refresh instead of failing this one.
 */
function pinOf(key: string, status: AgentStatus, card: Card): Pin | '' {
  const pin = card.pin
  if (!pin || !PINS.has(pin)) return ''
  const save = (patch: Partial<Card>): void => {
    try {
      // One set since the cards were read stays.
      if (readCard(key)?.pinAt !== card.pinAt) return
      writeCard(key, patch)
    } catch {}
  }
  if (card.pinBusy) {
    if (!busy(status)) save({ pinBusy: '' })
  } else if (busy(status)) {
    save({ pin: '', pinAt: '', pinBusy: '' })
    return ''
  }
  return pin
}

/** What the user is asked, for the card. */
function askedText(
  attention: Attention,
  card: Card,
  info: TranscriptInfo,
  tool: ToolCall | null,
  lostLine = '',
  startupDialog = '',
): string {
  if (attention === 'access') return lostLine
  if (attention === 'ask') return card.ask || secretAsk(card)
  if (attention === 'question') return info.question ?? ''
  if (attention !== 'decision') return ''
  // Codex asks it before it goes on with the conversation: a tool that conversation ended in is not what waits.
  if (!tool?.pending || startupDialog === CODEX_UPDATE_DIALOG) return startupDialog
  return tool.name === 'AskUserQuestion'
    ? (tool.detail ?? '')
    : t('note.permission', { what: `${tool.label}${tool.detail ? ` · ${tool.detail}` : ''}` })
}

/**
 * The same for a session herdr takes for a working one (claudeStatus). Its turn over, a permission it waits
 * for is a helper's; which one's, only when a single one runs. In its turn, the transcript cannot say
 * whether the last call waits or runs beside the one that does.
 */
function overlookedText(tool: ToolCall | null, own: HelperSummary | null, permission: boolean): string {
  if (!permission || tool?.pending) return t('note.decision')
  const [helper] = own?.running === 1 ? own.live : []
  return helper?.label ? t('note.helperPermission', { name: helper.label }) : t('note.helperPermission.any')
}

interface ContextFile {
  at: number | undefined
  tokens: number | undefined
  usedPercentage: number | undefined
  size: number | undefined
  model: string | undefined
  /** The effort its last run reported; null: that run had none; undefined: written before effort was kept. */
  effort: string | null | undefined
}

const STARTUP_DIALOG_CACHE_MS = 10_000
const startupDialogCacheMs = (): number => knobMs('BOARD_STARTUP_DIALOG_MS', STARTUP_DIALOG_CACHE_MS)
const MAX_WAKING_DIALOG_PROBES = 4
/**
 * When a resumed Codex pane is left alone (#1370): after its composer in two reads in a row, as the first may
 * see what an earlier Codex left on the screen, or after six in a row with no dialog, whatever they show.
 */
const COMPOSER_LOOKS = 2
const MAX_BLANK_LOOKS = 6
const startupDialogCache = new Map<
  string,
  {
    terminal: string
    session: string | null
    at: number
    title: string | null
    resume: number | null | undefined
    /** The folder or repository its trust dialog is about, read only on a node (#805). */
    trust?: TrustTarget | null
    /** A Codex pane resumed by its id: how many reads in a row showed no dialog. */
    blank?: number
    /** The same: how many in a row showed the composer. */
    composer?: number
    /** The same: it is not read again, unless herdr calls it blocked. */
    over?: boolean
  }
>()
const wakingDialogInFlight = new Map<string, { terminal: string; session: string; gen: number; invalidated: boolean }>()
let wakingDialogGen = 0

export function invalidateStartupDialog(pane: string): void {
  startupDialogCache.delete(pane)
}

async function cachedStartupDialog(
  pane: string,
  agent: 'claude' | 'codex',
  terminal: string,
  session: string | null,
  now: number,
  /** Its folder, for what its trust dialog would trust (#805); '' reads no such thing. */
  trustCwd: string,
): Promise<{ title: string | null; resume: number | null | undefined; trust?: TrustTarget | null | undefined }> {
  const hit = startupDialogCache.get(pane)
  if (hit && hit.terminal === terminal && hit.session === session && now - hit.at < startupDialogCacheMs())
    return { title: hit.title, resume: hit.resume, trust: hit.trust }
  // Do not start a duplicate read while a background probe for this pane is still in-flight.
  if (wakingDialogInFlight.has(pane)) return { title: hit?.title ?? null, resume: hit?.resume }
  const screen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 1000).catch(() => null)
  const title = screen ? startupDialogTitle(screen, agent) : null
  const resume = agent !== 'claude' ? null : screen === null ? undefined : resumeQuestion(screen)
  const asks = title && trustCwd ? trustFor(screen, agent, trustCwd) : null
  const trust = asks && { folder: asks.folder, scope: asks.scope ?? 'folder' }
  startupDialogCache.set(pane, { terminal, session, at: now, title, resume, trust })
  return { title, resume, trust }
}

/**
 * Non-blocking background startup-dialog probe for a waking Claude/Codex pane before native SID
 * (#1252). Never awaited in collect: requires a non-empty terminal_id, returns the cached fixed
 * label (if fresh and matching the exact terminal_id + saved SID), and schedules at most one
 * in-flight read per pane under a global cap. Invalidation marks the token so late results are
 * never published, while the in-flight slot is released only on actual settlement. `resumed`: for
 * resumedCodexDialog, the reads end once the composer is up.
 */
export function probeWakingDialogBg(
  pane: string,
  agent: 'claude' | 'codex',
  terminal: string,
  session: string,
  now: number,
  read: (pane: string) => Promise<string> = p => herdrText(['agent', 'read', p, '--source', 'visible', '--ansi'], 1000),
  resumed = false,
): string {
  if (!terminal) return ''
  const hit = startupDialogCache.get(pane)
  let current = ''
  let blank = 0
  let composer = 0
  let past = false
  if (hit && hit.terminal === terminal && hit.session === session) {
    current = hit.title ?? ''
    blank = hit.blank ?? 0
    composer = hit.composer ?? 0
    past = hit.over === true
    if (now - hit.at < startupDialogCacheMs()) return current
  } else if (hit) {
    startupDialogCache.delete(pane)
  }
  if (wakingDialogInFlight.has(pane) || wakingDialogInFlight.size >= MAX_WAKING_DIALOG_PROBES) return current
  const gen = ++wakingDialogGen
  const token = { terminal, session, gen, invalidated: false }
  wakingDialogInFlight.set(pane, token)
  const startRead = (): Promise<string | null> => {
    try {
      return Promise.resolve(read(pane)).catch(() => null)
    } catch {
      return Promise.resolve(null)
    }
  }
  void startRead()
    .then(screen => {
      if (token.invalidated) return
      const cur = wakingDialogInFlight.get(pane)
      if (!cur || cur !== token) return
      if (resumed) {
        // Keyed: a draft like "1. fix the parser" is no dialog.
        const shown = startupDialogTitle(screen, 'codex', codexKeyedDialog(screen))
        // Past its start only the update question is one: an approval is the transcript's to tell (#1342).
        const title = past && shown !== CODEX_UPDATE_DIALOG ? null : shown
        blank = title ? 0 : blank + 1
        composer = codexComposerUp(screen) ? composer + 1 : 0
        const over = past || composer >= COMPOSER_LOOKS || blank >= MAX_BLANK_LOOKS
        const at = Date.now()
        startupDialogCache.set(pane, { terminal, session, at, title, resume: null, blank, composer, over })
        return
      }
      const title = screen ? startupDialogTitle(screen, agent) : null
      const resume = agent !== 'claude' ? null : screen === null ? undefined : resumeQuestion(screen)
      startupDialogCache.set(pane, { terminal, session, at: Date.now(), title, resume })
    })
    .finally(() => {
      if (wakingDialogInFlight.get(pane) === token) wakingDialogInFlight.delete(pane)
    })
  return current
}

/**
 * The startup dialog in a Codex pane resumed by its id (#1370), '' for none. Its session is known from
 * its command line while the dialog is still up, and stays known that way for the pane's whole life, so
 * its screen is read in the background only until the composer is up: for an ordinary one that is two
 * reads. None while it works, which answers a dialog too. After that it is read only while herdr calls it
 * blocked, for the update question (#1342). `look`: whether to read at all, or only say what an earlier
 * read found.
 */
export function resumedCodexDialog(
  pane: string,
  terminal: string,
  session: string,
  status: AgentStatus,
  now: number,
  look: boolean,
  read?: (pane: string) => Promise<string>,
): string {
  const hit = startupDialogCache.get(pane)
  const own = hit?.terminal === terminal && hit.session === session ? hit : undefined
  const title = own?.title ?? ''
  if (own?.over && status !== 'blocked') {
    own.title = null
    return ''
  }
  if (status === 'working') {
    if (title) startupDialogCache.delete(pane)
    return ''
  }
  return look ? probeWakingDialogBg(pane, 'codex', terminal, session, now, read, true) : title
}

/**
 * Codex's update question in a pane whose session herdr names and calls blocked (#1342), '' for anything
 * else that blocks it: an approval looks the same to herdr, and the card has it from the transcript. The
 * screen is read in the background while the pane is blocked; `look` as for resumedCodexDialog.
 */
export function blockedCodexUpdate(
  pane: string,
  terminal: string,
  session: string,
  now: number,
  look: boolean,
  read?: (pane: string) => Promise<string>,
): string {
  const hit = startupDialogCache.get(pane)
  const title = look
    ? probeWakingDialogBg(pane, 'codex', terminal, session, now, read)
    : hit?.terminal === terminal && hit.session === session
      ? hit.title
      : ''
  return title === CODEX_UPDATE_DIALOG ? title : ''
}

/**
 * Invalidate cached/in-flight waking probes for panes that got a native SID, changed terminal, or
 * vanished. The id from a Codex pane's command line is no native SID: its probes stand while that Codex runs.
 * So do those of a Codex herdr names, while it is blocked (blockedCodexUpdate).
 */
export function pruneStartupDialogCache(
  panes: ReadonlyArray<{
    pane_id: string
    terminal_id?: string | undefined
    agent?: string | undefined
    agent_status?: string | undefined
    agent_session?: { value?: string | null; source?: unknown } | null
  }>,
  asleepByPane: ReadonlyMap<string, { session?: string | undefined; agent?: string | undefined }>,
): void {
  const live = new Map(panes.map(p => [p.pane_id, p]))
  const blocked = (p: (typeof panes)[number]): string | undefined =>
    (p.agent === CODEX_AGENT && p.agent_status === 'blocked' && p.agent_session?.value) || undefined
  const native = (p: (typeof panes)[number]): boolean =>
    !!p.agent_session?.value && !commandLineSession(p) && !blocked(p)
  const expected = (p: (typeof panes)[number]): string | undefined =>
    commandLineSession(p) ?? blocked(p) ?? asleepByPane.get(p.pane_id)?.session
  for (const [pane, hit] of startupDialogCache) {
    const p = live.get(pane)
    if (!p || native(p) || (p.terminal_id ?? '') !== hit.terminal) {
      startupDialogCache.delete(pane)
    } else if (hit.session && expected(p) !== hit.session) {
      startupDialogCache.delete(pane)
    } else if (hit.blank !== undefined && !commandLineSession(p)) {
      // Its Codex is gone, asleep in the same terminal too: the one a wake starts there may ask again (#1370).
      startupDialogCache.delete(pane)
    }
  }
  for (const [pane, tok] of wakingDialogInFlight) {
    const p = live.get(pane)
    if (!p || native(p) || (p.terminal_id ?? '') !== tok.terminal || expected(p) !== tok.session) {
      tok.invalidated = true
    }
  }
}

const contextCache = new Map<string, { mtimeMs: number; data: ContextFile }>() // session -> file

function asContextFile(value: unknown): ContextFile {
  const d = isRecord(value) ? value : {}
  return {
    at: numberOf(d.at),
    tokens: numberOf(d.tokens),
    usedPercentage: numberOf(d.usedPercentage),
    size: numberOf(d.size),
    model: typeof d.model === 'string' && d.model ? d.model : undefined,
    effort: typeof d.effort === 'string' && d.effort ? d.effort.slice(0, 20) : 'effort' in d ? null : undefined,
  }
}

/**
 * How full a session's context is. The status line (entrypoints/statusline.ts) says it best, percentage and
 * window size included; without it, the tokens of the last request from the transcript.
 */
interface ContextFill {
  context: number | null
  contextPct: number | null
  contextSize: number | null
  model: string | null
  effort: string | null
  /** `effort` is what Claude's status line last reported (#193): the card shows only that one. */
  effortLive?: true
  /** When `model` was reported: the status line's last run (its file's time), else its assistant line's time (server only). */
  modelAt: number | null
}

/**
 * What a session's records say, without the model of a turn it did not run (#1179): one that moved
 * from another agent (board switch) holds the source's turns, so until its own first turn its card
 * shows the model the move asked for, or none.
 */
function withoutCarriedModel(info: TranscriptInfo, card: Card): TranscriptInfo {
  const [before, head] = chainOf(card)?.slice(-2) ?? []
  if (!info.model || !head?.from || before?.provider === head.provider || (info.modelAt ?? 0) >= head.from) return info
  const { model: _model, modelAt: _at, effort: _effort, ...rest } = info
  const want = card.modelWant
  return { ...rest, ...(want && { model: want, ...(head.provider === AGY_AGENT && { effort: agyEffortOf(want) }) }) }
}

const effortCache = new Map<string, { mtimeMs: number; effort: string | null }>()

/** The effort the session's profile settings give its model now (a /effort writes it there). */
function effortFromSettings(dir: string | null, model: string | null): string | null {
  if (!dir) return null
  const file = join(dir, 'settings.json')
  const st = statSync(file, { throwIfNoEntry: false })
  if (!st) return null
  const key = `${file}|${model ?? ''}`
  const hit = effortCache.get(key)
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.effort
  let effort: string | null = null
  try {
    const d = JSON.parse(readFileSync(file, 'utf8'))
    if (isRecord(d)) {
      const settings = isRecord(d.modelSettings) ? d.modelSettings : {}
      const modelSettings = model ? settings[model] : undefined
      const perModel = isRecord(modelSettings) ? modelSettings.effortLevel : undefined
      if (typeof perModel === 'string' && perModel) effort = perModel
      else if (typeof d.effortLevel === 'string' && d.effortLevel) effort = d.effortLevel
    }
  } catch {}
  effortCache.set(key, { mtimeMs: st.mtimeMs, effort })
  return effort
}

function contextOf(session: string | null, info: TranscriptInfo, settingsDir: string | null = null): ContextFill {
  // Only where the status line did not say: every session of a profile would look at its settings.
  const effort = (): string | null => info.effort ?? effortFromSettings(settingsDir, info.model ?? null)
  const own = {
    context: info.context ?? null,
    contextPct: null,
    contextSize: null,
    model: info.model ?? null,
    modelAt: info.model ? (info.modelAt ?? null) : null,
  }
  if (!session) return { ...own, effort: effort() }
  const file = join(contextDir(), `${session.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
  const st = statSync(file, { throwIfNoEntry: false })
  if (!st) return { ...own, effort: effort() }
  let hit = contextCache.get(session)
  if (!hit || hit.mtimeMs !== st.mtimeMs) {
    try {
      hit = { mtimeMs: st.mtimeMs, data: asContextFile(JSON.parse(readFileSync(file, 'utf8'))) }
      contextCache.set(session, hit)
    } catch {
      return { ...own, effort: effort() }
    }
  }
  const d = hit.data
  // The transcript can be newer (a reply the status line has not run for yet): its tokens win then.
  const fresh = !info.activity || (d.at !== undefined && d.at >= info.activity - 5000)
  return {
    // A zero it counted is a count; no count leaves the transcript's.
    context: fresh && d.tokens != null ? d.tokens : own.context,
    contextPct: fresh ? (d.usedPercentage ?? null) : null,
    contextSize: d.size ?? null,
    model: d.model ?? own.model,
    // The status line's effort is the live one (a session-only /effort too, #193), and it runs again
    // on every change: what it said wins, none included, so a level it stopped reporting is not kept.
    // A file from before it was kept leaves the transcript's and the settings' as they were.
    effort: d.effort !== undefined ? d.effort : effort(),
    ...(typeof d.effort === 'string' && { effortLive: true as const }),
    // The status line rewrites the file on every run, before the first reply too (a model, no tokens).
    modelAt: d.model ? st.mtimeMs : own.modelAt,
  }
}

/**
 * The Claude home a session's records (transcript, title, helpers) are read from, with its
 * transcript: the folder its card reports it runs in, else the one whose registry has it running,
 * else the first of `searched` that has its transcript; null when none has.
 */
function recordsOf(
  deps: Deps,
  card: Card,
  session: string | null,
  cwd: string,
  hit: LiveHit | undefined,
  searched: readonly ClaudeHome[],
): { home: ClaudeHome | null; path: string | null } {
  // A folder named relative to wherever its session ran is no folder the board can find.
  const reported = typeof card.profileDir === 'string' && isAbsolute(card.profileDir) ? card.profileDir : ''
  const home = reported ? deps.homes.forDir(reported) : hit?.home
  if (home) return { home, path: session ? home.transcriptPath(session, cwd) : null }
  if (session)
    for (const h of searched) {
      const path = h.transcriptPath(session, cwd)
      if (path) return { home: h, path }
    }
  return { home: null, path: null }
}

/** Ignore identifiers that herdr can show in place of a title. */
function masterName(value: string | undefined, session: string | null, pane: string | null): string {
  const name = typeof value === 'string' ? value.trim() : ''
  return name === pane ||
    name === session ||
    name === session?.slice(0, 8) ||
    /^(?:pane-(?:w[\w]+:)?p[\w]+|w[\w]+:p[\w]+)$/.test(name)
    ? ''
    : name
}

/** What a pane or a sleeper tells before the card and the transcript are merged in. */
type Base = Pick<
  Item,
  | 'key'
  | 'session'
  | 'pane'
  | 'workspace'
  | 'agent'
  | 'name'
  | 'cwd'
  | 'status'
  | 'sleeping'
  | 'unnamed'
  | 'codexRun'
  | 'terminal'
  | 'trustAsk'
  | 'focused'
  | 'activity'
  | 'alive'
  | 'since'
  | 'paneStartedAt'
  | 'pipe'
  | 'fromFile'
  | 'day'
  | 'dayFrom'
  | 'service'
  | 'by'
  | 'bgTasks'
  | 'tgKey'
  | 'projectMasterOffline'
> & {
  startupDialog?: string
  /** Real native title (Claude customTitle, agy row.title without preview, pi /name): beats card.spawnName (#1248). */
  nativeName?: string
  /** Herdr agent name on the pane (for agyDisplayName manual Herdr rename detection, #1248). */
  herdrName?: string
  /** A sleeper's last wake failed because its Claude profile is logged out (#1745): since when. */
  loginSince?: number
}

export interface CollectOptions {
  /** Each session's helpers (adapters/helpers.ts), for the web board. */
  helpers?: boolean
  /** How sessions work with each other: a links index (adapters/links.ts), for the web board. */
  links?: LinksIndex | null
  /** Told every pane in herdr's snapshot with the terminal it holds (null: herdr did not say), once collected. */
  seen?: (panes: ReadonlyMap<string, string | null>) => void
  /** Called when a background agy footer probe observes a task count change (#676). */
  onBgChange?: () => void
  observed?: (
    native: Awaited<ReturnType<typeof snapshot>>,
    items: readonly Item[],
    live: ReturnType<Deps['homes']['liveSessions']>,
    startupResume?: ReadonlyMap<string, number | null>,
  ) => void
  /**
   * Whether the caller collects again and again (the web board, the board in the terminal): what a
   * resumed Codex pane's screen shows is read in the background, for its next time (#1370).
   */
  startupDialogs?: boolean
  /** Moves to the other agent under way or kept as they are (#1119), for the web board: their cards carry them. */
  moves?: readonly MoveView[] | null
  /** How herdr is asked, for the web board (adapters/herdr-socket.ts createSnapshots); its CLI without. */
  snapshot?: typeof snapshot
  /** How the cards are read, for the web board (adapters/cards.ts shownCards); every file looked at without. */
  cards?: typeof allCards
}

/**
 * All board items, newest activity first. The web board also asks for each session's helpers
 * (`helpers`: adapters/helpers.ts) and how sessions work with each other (`links`: an index), and
 * hears which panes herdr has (`seen`).
 */
export async function collect(
  deps: Deps,
  {
    helpers = false,
    links = null,
    seen: panesSeen = () => {},
    onBgChange,
    observed,
    startupDialogs = false,
    moves,
    snapshot: ask = snapshot,
    cards: readCards = allCards,
  }: CollectOptions = {},
): Promise<Item[]> {
  const { cfg } = deps
  const isNode = nodeConfig(cfg.node) !== null
  // The model rule (#429): null while config.json has none, and then nothing below reads it.
  const models = modelsConfig(cfg.models)
  const asked = Date.now()
  const [native, asleep] = await Promise.all([ask(), deps.wake.sleepers()])
  // The registries of every profile, hidden ones too (their running sessions keep their names and
  // titles), and of the folder the board's own env points to.
  const profiles = deps.profiles()
  const shownProfileCount = profiles.list.filter(p => !p.hidden).length
  const anyClosed = profiles.list.some(p => p.closed === true)
  const dirs = [profiles.inheritedDir, ...profiles.list.map(p => p.dir)]
  const searched = [...new Set(dirs.map(dir => deps.homes.forDir(dir)))]
  const live = deps.homes.liveSessions(dirs)
  const snap = deps.panes?.own(native, live, asked) ?? native
  const cards = readCards()
  const labels = new Map(snap.workspaces.map(w => [w.workspace_id, w.label]))
  const hasAgyPane = snap.panes.some(p => p.agent === AGY_AGENT)
  const now = Date.now()
  const stuckMin = bgTaskStuckMin(cfg.bgTaskStuckMin)
  const agyMeta = new Map<
    string,
    {
      session: string | null
      info: TranscriptInfo | null
      runningSubagent: boolean
      footerCount: number | null
    }
  >()
  if (hasAgyPane) {
    for (const p of snap.panes) {
      if (p.agent !== AGY_AGENT) continue
      const rawSession = p.agent_session?.value ?? null
      // If herdr's PreInvocation hook reported an agy subagent UUID, resolve back to its root conversation (#650).
      const session = rawSession ? (deps.agy.rootSession(rawSession) ?? rawSession) : null
      let info = session ? deps.agy.transcriptInfo(session) : null
      const card = session && session === rawSession ? cards.get(session) : undefined
      const turn = card?.agyQuotaTurn
      if (session && turn && turn.pane === p.pane_id && turn.terminal === p.terminal_id) {
        const step = card.agyQuotaStep ?? turn.step
        const quota = deps.agyQuota?.(turn, step, p, session, onBgChange) ?? quotaOnPane(turn, p, session)
        if (quota && !agyQuotaOver(quota, info?.answeredAt, readAgyModel(session)))
          info = { ...info, lostAccess: quota }
      }
      const runningSubagent = !!session && deps.agy.hasRunningSubagent(session)
      const st = isAgentStatus(p.agent_status) ? p.agent_status : 'unknown'
      const footerCount =
        st !== 'blocked' && st !== 'working' && !runningSubagent && !info?.bgTasks?.length && deps.agyFooter
          ? deps.agyFooter.peek(p.pane_id, p.terminal_id ?? '', now, onBgChange, info?.activity)
          : null
      agyMeta.set(p.pane_id, { session, info, runningSubagent, footerCount })
    }
  }
  const items: Item[] = []
  const seen = new Set<string>()
  // The sessions herdr calls working while they wait for the user (claudeStatus): whether for a permission.
  const overlooked = new Map<string, boolean>()
  const services = teamConfig(cfg.team) ? serviceAgents(cfg.team) : []
  const serviceLanes = new Map(services.map(s => [s.key, s.lane]))
  const archived = archivedFiles()
  const predecessors = new Set<string>()
  for (const [key, card] of cards) {
    const chain = chainOf(card)
    if (chain?.at(-1)?.session !== key) continue
    for (const link of chain.slice(0, -1)) predecessors.add(link.session)
  }
  const callWaitTtl = knobMs('BOARD_CALL_WAIT_TTL_MS', CALL_WAIT_TTL_MS)

  /**
   * Whether a Claude session herdr names in a pane does not run in it (#1496): it ended right after its
   * start hooks, or it is a `claude -p`. By its own profile's registry; false when that is none the
   * board can find (CLAUDE_CONFIG_DIR in a folder it does not know), as it may well run then.
   */
  const startedOnly = (base: Base, card: Card): boolean => {
    if (base.agent !== 'claude' || !base.pane || !base.session || base.sleeping) return false
    const hit = live.get(base.session)
    const { home } = recordsOf(deps, card, base.session, base.cwd, hit, searched)
    return !!home && !runsInTerminal(hit?.session ?? home.liveSessions().get(base.session))
  }
  // A MokuPilot call agent (#326) runs with no pane and no hook: its card is told the Claude folder
  // MokuPilot started it in, where its records are, unless its own card says one.
  const add = (
    { nativeName, herdrName, startupDialog, loginSince, ...base }: Base,
    call?: CallAgent,
    parent?: Item,
    preloadedAgy?: TranscriptInfo | null,
  ): void => {
    const rawSaved = cards.get(base.key) ?? {}
    const master = rawSaved.teamMaster === true && !predecessors.has(base.key)
    if (isArchived(archived, base.key)) {
      const record = getArchived(base.key)
      if (hides(record, base)) return
      // In another pane than the one it was archived in: it is back (Return, or resumed by hand).
      // MokuPilot going on in it for a call (#326) is no return: it shows while the call lasts.
      if (record && !call) {
        try {
          settleReturned(base, scheduleZone(cfg.time), startedOnly(base, rawSaved))
        } catch {} // its record is locked: the next refresh settles it
      }
    }
    const { card: saved, changed: callWaitExpired } = effectiveCardCallWait(rawSaved, now, callWaitTtl)
    if (callWaitExpired) {
      try {
        expireCallWaitsOnCard(base.key, now, callWaitTtl)
      } catch {} // its record is locked: the next refresh clears it
    }
    // Moved to another device (#616, services/move-out.ts): its card there is the one; this one,
    // asleep here, is left out until it comes back (a move back clears the mark) or runs here again.
    // One that stays awake carries the mark in `movedTo` (#642) so the master drops it by the mark.
    let moved = movedOf(saved)
    if (base.sleeping && moved) return
    // Asleep for a move that waits for its target's word (#1529), or that could not wake it again (#1541).
    const says = moveSays(saved)
    const pin = pinOf(base.key, base.status, saved)
    const hit = base.session ? live.get(base.session) : undefined
    // A MokuPilot day session (#331) has no hook to report its profile either: the folder whose
    // registry runs it.
    const card: Card = {
      ...saved,
      ...(base.sleeping && says),
      pin,
      ...(call && !saved.profileDir && { profileDir: call.configDir || join(homedir(), '.claude') }),
      ...(base.day && !saved.profileDir && hit && { profileDir: hit.home.root }),
    }
    // A pi session's records are its session file, its key: none of Claude's folders has them.
    const pi = !base.projectMasterOffline && isPiItem(base) ? (deps.pi.transcriptInfo(base.session) ?? {}) : null
    const codex =
      !base.projectMasterOffline && isCodexItem(base) ? (deps.codex.transcriptInfo(base.session) ?? {}) : null
    const agy =
      !base.projectMasterOffline && isAgyItem(base)
        ? preloadedAgy !== undefined
          ? (preloadedAgy ?? {})
          : (deps.agy.transcriptInfo(base.session) ?? {})
        : null
    const { home, path } =
      base.projectMasterOffline || pi || codex || agy
        ? { home: null, path: null }
        : recordsOf(deps, card, base.session, base.cwd, hit, searched)
    const info = withoutCarriedModel(agy ?? codex ?? pi ?? home?.transcriptInfo(path) ?? {}, card)
    // The name given to a pi session (/name) is what herdr and pi know it by, as a Claude's /rename.
    const rawName = pi?.name || base.name
    const autoName = master ? masterName(rawName, base.session, base.pane) : rawName
    const folder = laneFor(cfg, base.cwd)
    const guess = folder.lane
    // A Claude session's question form can be the hook's still (core/held-question.ts).
    const tool = pi || codex || agy ? (info.tool ?? null) : waitingTool(base.status, info, card.asking)
    // A fork or call starts from copied transcript history: ignore lost-access errors recorded before it began.
    const rawLost: LostAccess | undefined = loginSince
      ? { kind: 'logged_out', resetsAt: null, at: loginSince }
      : info.lostAccess
    const floorAt = call ? call.started : typeof card.forkAt === 'number' ? card.forkAt : 0
    const lostAccess = rawLost && (!floorAt || !rawLost.at || rawLost.at >= floorAt) ? rawLost : undefined
    // Latest active TodoWrite checklist (#637): Claude sessions only, ignoring copied fork/call lines.
    const rawChecklist = !pi && !codex && !agy && base.agent === 'claude' ? info.checklist : undefined
    const checklist =
      rawChecklist && (!floorAt || !rawChecklist.at || rawChecklist.at >= floorAt) ? rawChecklist : undefined
    // A call agent's last words go to the call, its questions too: only its `board ask` asks the user.
    const { lostAccess: _ignored, ...restInfo } = info
    const told: TranscriptInfo = {
      ...(call ? { ...restInfo, question: '' } : restInfo),
      ...(lostAccess && { lostAccess }),
    }
    const attention = attentionOf(base.status, card, told)
    const sp = sessionProfile(card, profiles.list)
    const profileRow = !pi && !codex && !agy && sp.profile ? profiles.list.find(p => p.id === sp.profile) : undefined
    const lostProfileTitle =
      profileRow && (shownProfileCount >= 2 || profileRow.hidden || profileRow.id !== DEFAULT_PROFILE)
        ? profileRow.title || profileRow.id
        : null
    const lostLine = loginSince
      ? t(lostProfileTitle ? 'access.wakeLoginProfile' : 'access.wakeLogin', { profile: lostProfileTitle ?? '' })
      : lostAccess
        ? lostAccessLine(lostAccess, lostProfileTitle, t)
        : ''
    const callOf = call ? callView(call, base.key) : null
    // Its own words on the board, else what its task board says it does.
    const doing = card.doing || callOf?.tasks.find(x => x.status === 'doing')?.text || ''
    const { modelAt, ...context } = contextOf(codex || agy ? null : base.session, info, home?.root ?? null) // Codex and Antigravity have no Claude status line file.
    // A call agent goes in its parent's lane, unless its own card says another.
    // A service agent (#819) is in the lane the owner gave it in the Team panel, whatever its card says.
    const serviceLane = base.service && serviceLanes.get(base.key)
    const category = serviceLane || card.category || parent?.category || guess || 'other'
    // Its sub-lane (#1251) comes with whatever gave it its lane: its card, its parent, its folder.
    const subLane =
      !subLanesOn(cfg) || serviceLane
        ? undefined
        : card.category
          ? subId(card.subLane)
          : parent?.category
            ? parent.subLane
            : guess
              ? folder.sub
              : undefined
    const priorView = card.projectMasterView?.session === base.session ? card.projectMasterView : undefined
    // A verified rekey can carry the display name to another SID, but not its harness or folder.
    const chainedName =
      master &&
      !priorView &&
      card.projectMasterView &&
      chainOf(card)?.some(link => link.session === card.projectMasterView?.session)
        ? card.projectMasterView.name
        : ''
    const observedName = isAgyItem(base)
      ? agyDisplayName({ spawnName: card.spawnName, nativeTitle: nativeName, herdrName, autoName })
      : card.spawnName
        ? pi?.name || nativeName || card.spawnName
        : autoName
    const savedName = master ? masterName(card.name, base.session, base.pane) : card.name
    const name = master
      ? savedName ||
        (base.projectMasterOffline && (autoName || chainedName)) ||
        masterName(observedName, base.session, base.pane) ||
        priorView?.name ||
        chainedName ||
        `${categoryInfo(cfg, category).title} · ${t('projectMaster.label')}`
      : savedName || observedName
    if (master && base.session && base.agent && !base.projectMasterOffline && !call && !moved) {
      const view = { session: base.session, agent: base.agent, name, cwd: base.cwd || priorView?.cwd || '' }
      if (!priorView || priorView.name !== view.name || priorView.agent !== view.agent || priorView.cwd !== view.cwd) {
        try {
          rewriteCard(base.key, current =>
            current?.teamMaster === true ? { ...current, projectMasterView: view } : undefined,
          )
        } catch {} // A locked card is observed again at the next refresh.
      }
    }
    // Its model against the rule (#429), once this start has reported one: a model read before it
    // started is the one it had before a restart or a wake.
    const fresh = !base.since || (modelAt ?? 0) >= base.since
    const modelWrong =
      models && fresh ? modelCheck({ ...base, name, category, model: context.model }, card, models) : null
    // Auto-compact (#1052): a Claude session in a pane of its own, only where it or Settings has a limit.
    const compact = base.agent === 'claude' && !base.day && !call ? compactView(card, cfg.compact) : null
    const transcriptPath = agy ? deps.agy.transcriptPath(base.session) : path
    let own: HelperSummary | null = null
    if (helpers && agy && base.session) {
      try {
        own = summarize(deps.agy.sessionHelpers(base.session))
      } catch {}
    } else if (helpers && path) {
      try {
        own = summarize(helpersOf(path, { alive: !!base.alive, since: base.since ?? null }))
      } catch {} // helpers that cannot be read leave the session's card as it was
    }
    const itemActivity = info.activity ?? base.activity ?? 0
    // Resumed locally since the move (#642): clear the stale mark so it stays a normal local card.
    if (!base.sleeping && moved && moved.at !== null && Math.max(base.since ?? 0, itemActivity) > moved.at) {
      const { at } = moved
      moved = null
      try {
        // Moved again since the cards were read: that mark stays.
        if (movedOf(readCard(base.key) ?? {})?.at === at) writeCard(base.key, { moved: '' })
      } catch {} // its record is locked: the next refresh clears it
    }
    // Its owner woke it here: nothing holds it any more. One said to be asleep still is up again.
    const held = heldMove(saved)
    if (!base.sleeping && (held ? Math.max(base.since ?? 0, itemActivity) > held.at : says && base.pane)) {
      try {
        if (heldMove(readCard(base.key))?.at === held?.at) letGo(base.key)
      } catch {} // its record is locked: the next refresh clears it
    }
    const agyParent =
      agy && base.session && typeof card.forkOf !== 'string' && !callOf?.parent
        ? deps.agy.forkParent(base.session)
        : null

    const callIds = cardCallWaitsOf(card)
      .map(w => w.callId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)

    items.push({
      ...base,
      ...(moved && { movedTo: moved.to, ...(moved.at !== null && { movedAt: moved.at }) }),
      ...(held && base.sleeping && { movingTo: held.to }),
      // A name given on the board beats the one herdr and Claude know it by; autoName is theirs.
      name,
      autoName,
      category,
      categorySet: !!card.category,
      ...(subLane && { subLane }),
      ...(master && { teamMaster: true as const, projectMaster: true as const }),
      ...(typeof card.serviceStartBy === 'string' && card.serviceStartBy && { by: card.serviceStartBy }),
      doing,
      // A card written before doingAt (#321): its last change, the latest the doing can be from.
      doingAt: card.doing ? (card.doingAt ?? card.updatedAt ?? null) : doing && call ? call.updated : null,
      wait: card.wait ?? '',
      waitSince: card.waitSince ?? null,
      ...(callIds.length && { callIds }),
      result: card.result ?? '',
      // A call agent's title and recap from before its call are its parent's, copied with the
      // conversation; its prompts are what MokuPilot feeds it from the call.
      ...(call
        ? callWords(info, call.started, call.parent === call.session)
        : {
            title: info.title ?? '',
            prompt: info.prompt ?? '',
            lastText: info.lastText ?? '',
            lastAt: info.lastAt ?? null,
            recap: info.recap ?? '',
            recapAt: info.recapAt ?? null,
          }),
      // its last words are an API error (#489, the away journal's "stopped on an error"); off the payload
      ...(info.apiError && { apiError: true as const }),
      ...(info.apiErrorAt && info.apiErrorAt >= floorAt && { apiErrorAt: info.apiErrorAt }),
      ...(lostAccess && { lostAccess }),
      ...context,
      tool,
      attention,
      question:
        attention === 'decision' && overlooked.has(base.key) && !(tool?.pending && tool.name === 'AskUserQuestion')
          ? overlookedText(tool, own, overlooked.get(base.key) === true)
          : askedText(attention, card, told, tool, lostLine, startupDialog),
      ...(isNode && attention !== 'ask' && (card.ask || base.status === 'working') && { nodeAsk: card.ask || '' }),
      askSince: attention === 'ask' ? (card.askSince ?? null) : attention === 'access' ? lostAccess?.at || null : null,
      ...(isNode && askEntryOf(card) && { askEntry: askEntryOf(card) as string }),
      activity: info.activity ?? base.activity ?? 0,
      column: columnOf(base.status, card, told),
      pin, // the column the user dragged it to, or ''
      auto: columnOf(base.status, { ...card, pin: '' }, told), // where it would be without the pin
      ...(card.favorite === true && { favorite: true }), // the user keeps it in sight
      ...(card.chain !== undefined && chainField(card)), // the native sessions it was the card of (#1118)
      ...todosField(card), // its tasks (#202), when it has any
      ...(checklist && { checklist }), // its active TodoWrite checklist (#637), Claude only
      ...(base.bgTasks && !base.sleeping && { bgTasks: base.bgTasks }), // running background tasks (#676), agy only
      ...(base.agent === 'claude' &&
        !base.sleeping &&
        !base.day &&
        !call &&
        base.status === 'working' &&
        claudeTurnStopped(card) && { promptFree: true as const }),
      ...(compact && { compact }), // its auto-compact (#378), when there is any
      ...secretsField(cfg, card), // what it asks the user to fill in (#273), when it does
      ...decisionField(cfg, card), // its open question's options and default (#487), while decisions are on
      // the grant its open question named (#1668)
      ...(attention === 'ask' && grantField(card)),
      ...(card.decisionAnswer !== undefined && decisionAnswerField(card)), // a node card's typed answer (#784)
      helpers: own, // its subagents, forks, workflow agents and teammates in short, or null
      // a fork's card says whose fork it is, and when it started; a call agent's file says it
      ...(typeof card.forkOf === 'string'
        ? { fork: { of: card.forkOf, at: Number(card.forkAt) || 0 } }
        : callOf?.parent
          ? { fork: { of: callOf.parent, at: callOf.since } }
          : agyParent && { fork: { of: agyParent, at: 0 } }),
      ...(callOf && { call: callOf }), // a MokuPilot call agent (#326): its call and its task board
      // the model its start asked for (#380), when not the profile's default
      ...(typeof card.modelWant === 'string' && card.modelWant && { modelAsked: card.modelWant }),
      ...(modelWrong && { modelWrong }), // another model than config.json's `models` expects (#429)
      transcript: transcriptPath,
      ...formerPanes(card), // panes wake closed as it went to sleep (#204), for the links
      ...sp, // its profile, as its hooks reported it
      // Said to the other computers too (#1642): their config does not close this one's profiles.
      ...(anyClosed &&
        !pi &&
        !codex &&
        !agy &&
        closedHere(base.session || base.key, sp.profile, profiles.list) && { closed: true }),
      claudeRoot: home?.root ?? null, // the folder its records were read from
    })
  }

  // MokuPilot's day session (#331), while its Claude process runs. The pane MokuPilot runs in is
  // where herdr sees it; typing there reaches MokuPilot's console, not the session, so that pane's
  // card is the day's, with no pane: its messages go to the day's inbox. A day that is `away` (#1498)
  // keeps its card, process or not, and says that it does not run; one that herdr names in a pane of
  // its own (the owner's terminal day) is that pane's session meanwhile.
  const day = daySessionHere(cfg)
  const dayReg = day?.provider === 'claude' ? live.get(day.session)?.session : undefined
  const dayProcess = day?.provider === 'claude' ? !!dayReg : day?.provider === CODEX_AGENT
  const dayActive = dayProcess || !!day?.away
  const dayNamed = day && cards.get(day.session)?.dayName
  if (day && dayReg?.name && dayReg.name !== dayNamed) {
    try {
      writeCard(day.session, { dayName: dayReg.name })
    } catch {} // its card is locked: the next refresh writes it
  }
  const sameSessionId = (a: string | null | undefined, b: string | null | undefined): boolean =>
    !!a && !!b && a.toLowerCase() === b.toLowerCase()
  const dayPane = (p: (typeof snap.panes)[number], session: string | null): boolean =>
    day?.provider === 'claude' &&
    dayProcess &&
    ((!day.away && sameSessionId(session, day.session)) || (!session && !!day.pane && p.pane_id === day.pane))
  let dayWorkspace = ''
  // A node says what its day follows on from (#1358): its master has the threads, not the day folder.
  const dayFrom = isNode && day && dayActive ? dayPredecessors(day.session)?.slice(-MAX_DAY_FROM) : null

  // Sleeping sessions indexed by pane so a waking Claude/Codex pane blocked on a startup dialog
  // before herdr knows its native SID keeps its saved card instead of spawning an orphan pane-<id> (#1252).
  const asleepByPane = new Map<string, (typeof asleep)[number]>()
  for (const s of asleep) {
    if (s.pane && s.session && !asleepByPane.has(s.pane)) asleepByPane.set(s.pane, s)
  }
  pruneStartupDialogCache(snap.panes, asleepByPane)

  // Probe startup dialogs in parallel ONLY for blocked Claude/Codex panes without native SID,
  // with a short per-pane cache keyed by terminal_id + session (#1252).
  // Waking idle panes and Codex panes resumed by their id use non-blocking background probes
  // (probeWakingDialogBg) so collect never waits.
  const dialogTitles = new Map<string, string>()
  const startupResume = new Map<string, number | null>()
  const trustAsks = new Map<string, TrustTarget & { terminal: string }>()
  const probeList: Array<{
    pane: string
    agent: 'claude' | 'codex'
    terminal: string
    session: string | null
    trustCwd: string
  }> = []
  for (const p of snap.panes) {
    if (p.agent !== 'claude' && p.agent !== CODEX_AGENT) continue
    const st: AgentStatus = isAgentStatus(p.agent_status) ? p.agent_status : 'unknown'
    const resumedId = commandLineSession(p)
    if (resumedId) {
      const title = resumedCodexDialog(p.pane_id, p.terminal_id ?? '', resumedId, st, now, startupDialogs)
      if (title) dialogTitles.set(p.pane_id, title)
    } else if (p.agent === CODEX_AGENT && st === 'blocked' && p.agent_session?.value) {
      const { value } = p.agent_session
      const title = blockedCodexUpdate(p.pane_id, p.terminal_id ?? '', value, now, startupDialogs)
      if (title) dialogTitles.set(p.pane_id, title)
    }
    if (p.agent_session?.value) continue
    const s = asleepByPane.get(p.pane_id)
    const waking = s?.session && (s.agent ?? 'claude') === p.agent ? s : undefined
    // MokuPilot's own console holds no dialog of Claude's: no look at it, here or by `observed` (#1364).
    if (dayProcess && !waking && day?.pane && p.pane_id === day.pane) {
      startupResume.set(p.pane_id, null)
      continue
    }
    if (st === 'blocked') {
      probeList.push({
        pane: p.pane_id,
        agent: p.agent,
        terminal: p.terminal_id ?? '',
        session: waking?.session ?? null,
        trustCwd: isNode && !waking && p.agent === 'claude' ? (p.cwd ?? '') : '',
      })
    } else if (waking?.session) {
      const terminal = p.terminal_id ?? ''
      const bgTitle = probeWakingDialogBg(p.pane_id, p.agent, terminal, waking.session, now)
      if (bgTitle) dialogTitles.set(p.pane_id, bgTitle)
      if (p.agent === 'claude') {
        const hit = startupDialogCache.get(p.pane_id)
        if (hit && hit.terminal === terminal && hit.session === waking.session && hit.resume !== undefined)
          startupResume.set(p.pane_id, hit.resume)
      }
    }
  }
  if (probeList.length) {
    const results = await Promise.all(
      probeList.map(x => cachedStartupDialog(x.pane, x.agent, x.terminal, x.session, now, x.trustCwd)),
    )
    for (let i = 0; i < probeList.length; i++) {
      const item = probeList[i]
      const res = results[i]
      if (item && res?.title) dialogTitles.set(item.pane, res.title)
      if (item && res?.trust) trustAsks.set(item.pane, { ...res.trust, terminal: item.terminal })
      if (item && res && item.agent === 'claude' && res.resume !== undefined) startupResume.set(item.pane, res.resume)
    }
  }

  for (const p of snap.panes) {
    if (!p.agent) continue
    const agyPane = p.agent === AGY_AGENT
    const meta = agyPane ? agyMeta.get(p.pane_id) : undefined
    const rawSession = agyPane ? (meta?.session ?? null) : (p.agent_session?.value ?? null)
    const waking =
      !rawSession && (p.agent === 'claude' || p.agent === CODEX_AGENT)
        ? (() => {
            const s = asleepByPane.get(p.pane_id)
            if (!s?.session) return undefined
            const sAgent = s.agent ?? 'claude'
            return sAgent === p.agent ? s : undefined
          })()
        : undefined
    const session = rawSession ?? waking?.session ?? null
    if (dayPane(p, session)) {
      dayWorkspace ||= labels.get(p.workspace_id ?? '') ?? ''
      continue
    }
    const key = session ?? `pane-${p.pane_id}`
    if (seen.has(key)) continue
    seen.add(key)
    const reg = session ? live.get(session)?.session : null
    let status: AgentStatus = isAgentStatus(p.agent_status) ? p.agent_status : 'unknown'
    const startupDialog = dialogTitles.get(p.pane_id) ?? ''
    if (startupDialog) status = 'blocked'
    if (p.agent === 'claude' && claudeStatus(status, reg) !== status) {
      status = 'blocked'
      overlooked.set(key, reg?.waitingFor === 'permission prompt')
    }
    if (agyPane && status !== 'blocked' && meta?.runningSubagent) status = 'working'
    const footerRemaining = meta?.footerCount ? meta.footerCount - (meta.info?.daemonBgTasks?.length ?? 0) : 0
    const bgTasks = agyPane
      ? meta?.info?.bgTasks?.length
        ? summarizeBgTasks(meta.info.bgTasks, stuckMin, now)
        : footerRemaining > 0
          ? bgTaskFromFooter(footerRemaining, null, stuckMin, now)
          : null
      : null
    if (bgTasks && status !== 'blocked') status = 'working'
    const nativeName = agyPane
      ? (session ? deps.agy.sessionNativeTitle(session) : undefined) || undefined
      : reg?.name || undefined
    const herdrName = agyPane ? snap.agents?.find(a => a.pane_id === p.pane_id)?.name || p.name || undefined : undefined
    const name = agyPane
      ? agyPaneName(snap, p, session ? deps.agy.sessionTitle(session) : undefined)
      : reg?.name || p.terminal_title_stripped || p.label || waking?.name || p.pane_id
    const tgKey = isNode && p.agent === 'claude' ? keyFor(snap, p.pane_id, p.cwd ?? reg?.cwd ?? '') : ''
    const trustAsk = trustAsks.get(p.pane_id)
    add(
      {
        key,
        session,
        pane: p.pane_id,
        workspace: labels.get(p.workspace_id ?? '') ?? '',
        agent: p.agent,
        name,
        ...(nativeName && { nativeName }),
        ...(herdrName && { herdrName }),
        cwd: p.cwd ?? reg?.cwd ?? '',
        status,
        sleeping: false,
        ...(waking && { unnamed: true as const }),
        ...(!session && p.codex_run && { codexRun: p.codex_run }),
        ...(p.terminal_id && { terminal: p.terminal_id }),
        focused: p.pane_id === snap.focused_pane_id,
        activity: numberOf(reg?.statusUpdatedAt) ?? 0,
        // Its Claude process: whether it runs, since when, and the pipe other sessions write to.
        alive: !!reg,
        since: numberOf(reg?.startedAt) ?? null,
        paneStartedAt: paneTime(p.started_at ?? p.created_at),
        pipe: typeof reg?.messagingSocketPath === 'string' ? reg.messagingSocketPath : '',
        ...(bgTasks && { bgTasks }),
        ...(tgKey && { tgKey }),
        ...(startupDialog && { startupDialog }),
        ...(trustAsk && { trustAsk }),
      },
      undefined,
      undefined,
      agyPane ? (meta?.info ?? null) : undefined,
    )
  }

  const seenDay = !!day && (seen.has(day.session) || [...seen].some(k => k.toLowerCase() === day.session.toLowerCase()))
  if (day && dayActive && !seenDay) {
    seen.add(day.session)
    if (day.provider === CODEX_AGENT) {
      const saved = cards.get(day.session)
      const working =
        typeof saved?.lastPromptAt === 'number' &&
        saved.lastPromptAt > 0 &&
        !(typeof saved.lastStopAt === 'number' && saved.lastStopAt >= saved.lastPromptAt)
      add({
        key: day.session,
        session: day.session,
        pane: null,
        workspace: dayWorkspace,
        agent: CODEX_AGENT,
        name: day.name || day.session.slice(0, 8),
        cwd: day.cwd || deps.codex.sessionMeta?.(day.session)?.cwd || '',
        status: working && !day.away ? 'working' : 'idle',
        sleeping: false,
        focused: false,
        activity: Math.max(saved?.lastPromptAt ?? 0, saved?.lastStopAt ?? 0, saved?.updatedAt ?? 0),
        alive: !day.away,
        since: null,
        pipe: '',
        day: true,
        ...(day.away && { dayAway: true as const }),
        ...(dayFrom && { dayFrom }),
      })
    } else {
      add({
        key: day.session,
        session: day.session,
        pane: null,
        workspace: dayWorkspace,
        agent: 'claude',
        name: dayReg?.name || dayNamed || (!dayReg && day.name) || day.session.slice(0, 8),
        cwd: dayReg ? (dayReg.cwd ?? '') : day.cwd,
        status: dayReg?.status === 'busy' && !day.away ? 'working' : 'idle',
        sleeping: false,
        focused: false,
        activity: numberOf(dayReg?.statusUpdatedAt) ?? 0,
        alive: !!dayReg,
        since: numberOf(dayReg?.startedAt) ?? null,
        pipe: typeof dayReg?.messagingSocketPath === 'string' ? dayReg.messagingSocketPath : '',
        day: true,
        ...(day.away && { dayAway: true as const }),
        ...(dayFrom && { dayFrom }),
      })
    }
  }

  // The owner's service agents (#819, core/team-services.ts): a card each with no pane, only while
  // the team is on. Its status is idle; nothing of herdr's, Claude's or wake's is asked for it.
  for (const s of [...services, ...ownerServices()]) {
    if (seen.has(s.key)) continue
    seen.add(s.key)
    add({
      key: s.key,
      session: null,
      pane: null,
      workspace: '',
      agent: 'service',
      name: s.name,
      cwd: '',
      status: 'idle',
      sleeping: false,
      focused: false,
      activity: 0,
      alive: false,
      since: null,
      pipe: '',
      service: true,
      ...(!('lane' in s) && { by: ownerServiceBy(s.name) }),
    })
  }

  // MokuPilot's call agents (#326): one in a pane already is marked there; a sleeper of the same
  // session is the call agent now (MokuPilot went on in it); the rest are added once the sessions
  // they are forks of are on the board.
  const calls = callAgentsHere(cfg)
  const onCall: CallAgent[] = []
  for (const a of calls) {
    if (seen.has(a.session)) continue
    seen.add(a.session)
    onCall.push(a)
  }

  const panes = new Map(snap.panes.map(p => [p.pane_id, p]))
  let wakeEntries: ReturnType<typeof peekWakeSessions> | null = null
  // A card that followed its session to another id (#1118): the sessions it was before are its
  // past, not cards, unless one has a card of its own again. No card with a chain: an empty set.
  const earlier = earlierSessions(cards)
  for (const s of asleep) {
    if (!s.session || seen.has(s.session) || earlier.has(s.session)) continue
    if (s.agent === PI_AGENT) {
      // A pi session asleep (#178), from wake's answer or its file: shown whether its pane is
      // still its own (then with it) or not (it wakes in a new tab), under its session file's key.
      if (!isPiSessionFile(s.session)) continue
      seen.add(s.session)
      const name = s.name ?? ''
      const cwd = s.cwd ?? ''
      const own = s.fromFile ? piSleeperPane(snap, { pane: s.pane ?? '', name, cwd })?.pane_id : s.pane
      const ws = own ? panes.get(own)?.workspace_id : undefined
      add({
        key: s.session,
        session: s.session,
        pane: own || null,
        workspace: (ws === undefined ? undefined : labels.get(ws)) ?? s.workspace ?? '',
        agent: PI_AGENT,
        name: name || piSessionId(s.session).slice(0, 8),
        cwd,
        status: 'sleeping',
        sleeping: true,
        focused: false,
        activity: Date.parse(s.slept_at ?? '') || 0,
        ...(s.fromFile && { fromFile: true }),
      })
      continue
    }
    if (s.agent === AGY_AGENT || s.agent === CODEX_AGENT) {
      // An Antigravity (`agy`) session asleep (#631), from wake's answer or its file: shown whether
      // its pane is still its own (then with it) or not (it wakes in a new tab).
      if (!(s.agent === CODEX_AGENT ? isCodexSession(s.session) : isAgySession(s.session))) continue
      seen.add(s.session)
      const name = s.name ?? ''
      const cwd = s.cwd ?? ''
      const own = s.fromFile ? agySleeperPane(snap, { pane: s.pane ?? '', name, cwd })?.pane_id : s.pane
      const ws = own ? panes.get(own)?.workspace_id : undefined
      const spawnName = s.agent === AGY_AGENT && cards.get(s.session)?.spawnName
      const savedTitle = spawnName && !isLaunchSlug(name, spawnName) ? name : ''
      add({
        key: s.session,
        session: s.session,
        pane: own || null,
        workspace: (ws === undefined ? undefined : labels.get(ws)) ?? s.workspace ?? '',
        agent: s.agent,
        ...(spawnName && { nativeName: deps.agy.sessionNativeTitle(s.session) || savedTitle }),
        name: name || (s.agent === AGY_AGENT ? deps.agy.sessionTitle(s.session) : undefined) || s.session.slice(0, 8),
        cwd,
        status: 'sleeping',
        sleeping: true,
        focused: false,
        activity: Date.parse(s.slept_at ?? '') || 0,
        ...(s.fromFile && { fromFile: true }),
      })
      continue
    }
    const pane = panes.get(s.pane ?? '')
    // One from wake's session file only where herdr shows its pane as a shell: not one whose pane
    // runs Claude (or another agent) again, nor one whose pane is gone, or is another by now (herdr
    // gave its id again: no 💤 label, another folder). Its workspace is herdr's.
    // One whose pane wake closed (#204) has none: it wakes in a new tab, its workspace the file's.
    if (s.fromFile && s.pane) {
      if (!pane || pane.agent) continue
      if (s.cwd && !pane.label?.startsWith('💤') && !sameDir(pane.cwd, s.cwd)) continue
    }
    seen.add(s.session)
    let tgKey = ''
    if (isNode) {
      if (s.pane && pane) tgKey = keyFor(snap, s.pane, pane.cwd ?? s.cwd ?? '')
      else {
        wakeEntries ??= peekWakeSessions()
        const freedTopic = wakeEntries[s.session]?.freed?.topic
        tgKey = freedTopic || asciiKey(s.cwd ?? '')
      }
    }
    const spawnName = cards.get(s.session)?.spawnName
    add({
      key: s.session,
      session: s.session,
      pane: s.pane || null,
      workspace: s.fromFile && s.pane ? (labels.get(pane?.workspace_id ?? '') ?? '') : (s.workspace ?? ''),
      agent: 'claude',
      name: s.name || s.session.slice(0, 8),
      ...(s.name && spawnName && !isLaunchSlug(s.name, spawnName) && { nativeName: s.name }),
      cwd: pane?.cwd ?? s.cwd ?? '',
      status: 'sleeping',
      sleeping: true,
      focused: false,
      activity: Date.parse(s.slept_at ?? '') || 0,
      ...(s.fromFile && { fromFile: true }),
      ...(s.login && { loginSince: Date.parse(s.login) || 0 }),
      ...(tgKey && { tgKey }),
    })
  }

  for (const a of onCall) {
    const parent = a.parent && a.parent !== a.session ? items.find(i => i.session === a.parent) : undefined
    // MokuPilot went on in a sleeping session: its card, by its name and in its workspace.
    const slept = asleep.find(s => s.session === a.session)
    add(
      {
        key: a.session,
        session: a.session,
        pane: null,
        workspace:
          parent?.workspace ??
          (slept ? (labels.get(panes.get(slept.pane ?? '')?.workspace_id ?? '') ?? slept.workspace ?? '') : ''),
        agent: a.harness,
        name: parent ? t('call.of', { name: parent.name }) : slept?.name || t('call.alone'),
        cwd: a.cwd || parent?.cwd || '',
        status: a.busy ? 'working' : 'idle',
        sleeping: false,
        focused: false,
        activity: a.updated,
        alive: true,
        since: a.started,
        pipe: '',
      },
      a,
      parent,
    )
  }
  for (const a of calls) {
    const it = onCall.includes(a) ? undefined : items.find(i => i.key === a.session)
    if (it) it.call = callView(a, it.key)
  }

  // Moves to the other agent (#1119, core/session-switch.ts movesOnBoard), which only the web board
  // passes: the card that moves carries its move, drawn from its record where herdr shows its
  // session nowhere, and what starts in its pane meanwhile is not a card of its own.
  if (moves?.length) {
    const shown = movesOnBoard(moves, items, earlier, pane => panes.get(pane)?.terminal_id ?? null)
    for (const m of shown.draw)
      add({
        key: m.key,
        session: m.source.session,
        // A kept move's pane is the target's, which runs there as a session of its own; a sleeper's
        // move has none until it opens one (#1129).
        pane: m.kept || !m.pane ? null : m.pane,
        workspace: labels.get(panes.get(m.pane)?.workspace_id ?? '') ?? '',
        agent: m.source.agent,
        name: m.name,
        cwd: m.cwd,
        // A session at work is never moved: what runs now is the move.
        status: 'idle',
        sleeping: false,
        focused: false,
        activity: m.at,
      })
    for (const it of items) {
      const move = shown.marks.get(it.key)
      if (move) it.switching = move
    }
    if (shown.hide.size) items.splice(0, items.length, ...items.filter(i => !shown.hide.has(i.key)))
  }

  // A role is owned by a native card on this device. A pane or wake entry can disappear
  // independently of that card. A saved-only row is visible but is not a wake record.
  const visible = new Set(items.map(item => item.key))
  for (const [session, card] of cards) {
    if (card.teamMaster !== true || visible.has(session) || predecessors.has(session) || movedOf(card)) continue
    if (isArchived(archived, session) || (!UUID_RE.test(session) && !isPiSessionFile(session))) continue
    const view = card.projectMasterView?.session === session ? card.projectMasterView : undefined
    const head = chainOf(card)?.at(-1)
    const provider = head?.session === session && head.provider !== 'unknown' ? head.provider : undefined
    const agent =
      view?.agent ||
      provider ||
      (isPiSessionFile(session)
        ? PI_AGENT
        : card.codexParentClaude !== undefined
          ? CODEX_AGENT
          : card.agyParentClaude !== undefined
            ? AGY_AGENT
            : 'unknown')
    add({
      key: session,
      session,
      pane: null,
      workspace: '',
      agent,
      name: view?.name || '',
      cwd: view?.cwd || '',
      status: 'no-pane',
      sleeping: false,
      focused: false,
      projectMasterOffline: true,
    })
  }

  // Favorites first in their columns, then the latest activity first; a call agent right after
  // the session it is a fork of.
  items.sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || (b.activity ?? 0) - (a.activity ?? 0))
  if (calls.length) items.splice(0, items.length, ...besideParents(items))
  if (links) {
    links.update(items.map(i => i.transcript))
    const rel = relate(items, it => links.events(it.transcript))
    for (const it of items) {
      const l = rel.get(it.key)
      it.links = l && (l.from || l.started.length || l.talks.length) ? l : null
    }
  }
  panesSeen(paneTerminals(snap))
  observed?.(snap, items, live, startupResume)
  return items
}

/** The card's move mark (`to` device and optional `at` timestamp), or null when unmarked (#616, #642). */
function movedOf(card: Card): { to: string; at: number | null } | null {
  const m = card.moved
  if (typeof m !== 'object' || m === null) return null
  const raw = m as { to?: unknown; at?: unknown }
  const to = typeof raw.to === 'string' && raw.to.trim() ? raw.to.trim() : ''
  if (!to) return null
  return { to, at: typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : null }
}

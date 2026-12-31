// The board as the web page sees it: the latest items, whether they are fresh, and the payload
// GET /api/board answers with and the event stream pushes.

import { existsSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { localAgyLimits } from '../adapters/agy-limits.ts'
import { readArchiveLog } from '../adapters/archive-store.ts'
import { shownCards } from '../adapters/cards.ts'
import { readUsageFile } from '../adapters/claude-home.ts'
import { codeOf } from '../adapters/closed-store.ts'
import { createCodexLimits } from '../adapters/codex-limits.ts'
import { createEdgeLog, type EdgeLog } from '../adapters/edge-log.ts'
import { FILE_TOKEN } from '../adapters/files.ts'
import { notify } from '../adapters/herdr.ts'
import { createLinks } from '../adapters/links.ts'
import { ownerServices } from '../adapters/owner-services.ts'
import { usageFileFor } from '../adapters/paths.ts'
import { forgetProfilePanes } from '../adapters/profile-panes.ts'
import { listEntries, listWatches, readLog, watchesDir } from '../adapters/schedule-store.ts'
import { commandOnPathCached } from '../adapters/setup-facts.ts'
import { readStartTickets, startGateDir } from '../adapters/start-gate.ts'
import { isAgyItem } from '../core/agy.ts'
import { type BoardAgyLimits, pickAgyLimits } from '../core/agy-limits.ts'
import { COLUMNS } from '../core/board.ts'
import {
  type BoardSlices,
  lanesWithMaster,
  type NodeSlicesView,
  slicesOf,
  withTeamMasters,
} from '../core/board-slices.ts'
import { browserViewOn } from '../core/browser-view.ts'
import { besideParents } from '../core/call-agent.ts'
import { categoryInfo, colorHex, laneRank, PALETTE, subLanesIn, validColor } from '../core/categories.ts'
import { isCodexItem } from '../core/codex.ts'
import { type BoardCodexLimit, pickCodexLimits } from '../core/codex-limits.ts'
import { compactDefaultText } from '../core/compact.ts'
import type { DecisionsPayload } from '../core/decisions.ts'
import { type DeviceMarker, isDefaultMarker } from '../core/device-marker.ts'
import { foldModeOf } from '../core/fold-mode.ts'
import { housekeepingConfig } from '../core/housekeeping.ts'
import { LANGUAGES } from '../core/i18n/translator.ts'
import { laneParents } from '../core/lane-tree.ts'
import { lang, t } from '../core/lang.ts'
import { claudeProgram, commandText } from '../core/launch/spawn-args.ts'
import type { Limits } from '../core/limits.ts'
import type { AdminEdge } from '../core/links.ts'
import { familyTitle } from '../core/model-check.ts'
import type { MokupilotStatus } from '../core/mokupilot.ts'
import { dropMovedCards } from '../core/node-items.ts'
import { LOCAL, nodeConfig, nodesConfig, parseNodeKey } from '../core/nodes.ts'
import { onServer } from '../core/on-server.ts'
import type {
  BackupPayload,
  BoardCategory,
  BoardLimits,
  BoardPayload,
  BoardProfile,
  BoardSubLane,
  CalendarPayload,
  JournalPayload,
  MasterFlagsPayload,
  NodeMasterPayload,
  ThreadsPayload,
  TimePayload,
} from '../core/payload.ts'
import { switchTargets } from '../core/payload.ts'
import type { PresenceView } from '../core/presence.ts'
import { DEFAULT_PROFILE, type Profile, profileLabel } from '../core/profiles.ts'
import { quietWindowView } from '../core/quiet-window.ts'
import type { RemoteView } from '../core/remote.ts'
import { heldByDevice, type ScheduleEntry } from '../core/schedule-rules.ts'
import type { MoveView } from '../core/session-switch.ts'
import type { SetupSummary } from '../core/setup.ts'
import { spawnLimitsOf } from '../core/spawn-limits.ts'
import type { StartWait } from '../core/start-gate.ts'
import { partsDisabled, subLanesOn } from '../core/sub-lanes.ts'
import { type ItemSwitchEnd, SWITCH_END_MS } from '../core/switch-block.ts'
import { teamConfig } from '../core/team.ts'
import { plainWords } from '../core/team-agents.ts'
import { todosConfig } from '../core/todos.ts'
import { turnResumeConfig } from '../core/turn-resume.ts'
import type { Item } from '../core/types.ts'
import type { WakeView } from '../core/wake/view.ts'
import { watchesConfig } from '../core/watches.ts'
import type { WorkdeskPayload } from '../core/workdesk.ts'
import type { DialogStatus } from '../core/workdesk-dialog.ts'
import type { BoardObservation } from '../core/workdesk-topology.ts'
import { threadTurn, threadTurnsEnabled } from '../entrypoints/thread-turn-hook.ts'
import { type CollectOptions, collect } from '../services/board.ts'
import type { BrowserViewService } from '../services/browser-view.ts'
import { heldThere } from '../services/closed-veil.ts'
import type { Deps } from '../services/deps.ts'
import type { Desktops } from '../services/desktop.ts'
import { canAgyFork, canCodexFork, canFork } from '../services/launch/fork.ts'
import type { Launches } from '../services/launch/launches.ts'
import { createLostAccessMonitor } from '../services/lost-access.ts'
import type { NodeAggregate } from '../services/nodes/aggregate.ts'
import { hooksInPlace } from '../services/profiles.ts'
import { resumeLargeObserver } from '../services/resume-dialog.ts'
import { teachObserver } from '../services/teach-dialog.ts'
import { type Terminals, terminalOn } from '../services/terminals.ts'
import type { TurnResumeService } from '../services/turn-resume.ts'

export interface BoardState {
  /** The latest payload, as JSON text. */
  payload(): string
  /** The latest payload's master-run parts, for a node's page (#780, GET /api/board-slices over the relay). */
  slices(): BoardSlices
  /** The latest payload's decisions (#487), for a node's page (#784, cut to its sessions); null while off. */
  decisions(): DecisionsPayload | null
  /** The latest payload's sessions: this computer's and, on a master, its nodes' (#904, for a node's page). */
  shownItems(): readonly Item[]
  /** The latest payload's lanes (#923, for a node's page). */
  shownCategories(): readonly BoardCategory[]
  /** The latest payload's starts and schedule entries (#1574, for a node's page). */
  shownWork(): Pick<BoardPayload, 'launches' | 'schedules'>
  items(): Item[]
  /** The Codex usage this computer's own sessions show (#1710, for a node's status). */
  codexLimits(): BoardCodexLimit[]
  observation(): BoardObservation | null
  find(key: string): Item | undefined
  /**
   * find(), and for a key with another device's prefix (core/nodes.ts nodeKey) that device's item
   * (#500): for what reaches a node through its link, never through this computer's herdr.
   */
  findAny(key: string): Item | undefined
  /** True when the data is too old for actions that go through herdr. */
  stale(): boolean
  /** Builds the payload again and pushes it to live clients when the board changed. */
  publish(): void
  /** Collects the board from herdr and the files; a call during one runs once more after it. */
  refresh(): Promise<void>
  /** The edge log's lines after number `since` (adapters/edge-log.ts). */
  edges: EdgeLog['read']
  /** Verify the edge log audit store is writable before running a remote admin mutation (#694). */
  checkAdminAudit(): boolean
  /** Record a remote admin action (#694) into the edge log. */
  recordAdmin(entry: Omit<AdminEdge, 'seq'>): void
}

interface Options {
  deps: Deps
  launches: Launches
  /** The terminal's shells (services/terminals.ts): the sessions the board opened one for. */
  terminals?: Pick<Terminals, 'keys' | 'stopAll'>
  /** Live browser tab summaries and stream lifecycle (#1185, services/browser-view.ts). */
  browserView?: Pick<BrowserViewService, 'summaryFor' | 'stopAll'>
  /** The page's version (web-bundle.ts): open pages reload when it changes. */
  version: () => string
  /** Pushes a payload to the live clients. */
  push: (payload: string) => void
  /** The setup check's summary (services/setup-check.ts). */
  setup?: () => SetupSummary | null
  /** Sleep and wake's state line at once (services/wake/control.ts current); null: none in the payload. */
  wake?: () => WakeView | null
  /** Whether MokuPilot is here for calls with a fork of a session (services/mokupilot.ts). */
  mokupilot?: () => boolean
  /** Local MokuPilot installation and running state (#956, services/mokupilot.ts). */
  mokupilotStatus?: () => MokupilotStatus
  /** The remote mode as the page shows it; null while it is off (server/remote.ts). */
  remote?: () => RemoteView | null
  /** Whether the board can ask a session a side question (services/aside.ts: /btw in its pane). */
  aside?: () => boolean
  /** The Remote access view's revision (app.ts counts its changes). */
  accessRev?: () => number
  /** The peer network's revision (services/team-hub.ts); null while `team` is not on. */
  teamRev?: () => number | null
  /** The team's unread messages (services/team-notify.ts, #355); null while `team` is not on. */
  teamUnread?: () => number | null
  /** What the owner's phone asked and waits for the passkey on this computer (#377); null while none. */
  teamWaiting?: () => number | null
  /** The Omarchy theme's stamp (adapters/omarchy.ts), on a computer with Omarchy only. */
  omarchy?: () => string | null
  /** The user's presence (services/presence.ts); null while it is not on. */
  presence?: () => PresenceView | null
  /** The agents' own browsers (services/desktop.ts), on the board's own server only: each card's `desktop`. */
  desktops?: Pick<Desktops, 'view' | 'card' | 'observe'>
  /**
   * The owner's password vault (core/vault.ts), on the board's own server with config.json's
   * `vault` only: the payload's `vault`, and each card's login fills and login saves under "needs
   * you".
   */
  vault?: { on(): boolean; card(item: Item): Partial<Item> }
  /** The backup's line (#233); null while there is no database and no target. */
  backup?: () => BackupPayload | null
  /** Time tracking's line (#233); null while it is off. */
  time?: () => TimePayload | null
  /** The calendar's line (#328); null while it is off. */
  calendar?: () => CalendarPayload | null
  /** Threads' line (#379); null while they are off. */
  threads?: () => ThreadsPayload | null
  /** Decisions' queue (#487) from the board's items; null while they are off. */
  decisions?: (items: readonly Item[]) => DecisionsPayload | null
  /** Nodes' cards with the decisions this board holds for them (#781, services/decisions.ts nodeItemsDecisions). */
  nodeDecisions?: (items: readonly Item[]) => Item[]
  workdesk?: () => WorkdeskPayload | null
  workdeskDialog?: () => DialogStatus | null
  /** How a refresh asks herdr (CollectOptions). */
  snapshot?: NonNullable<CollectOptions['snapshot']>
  observeSessions?: NonNullable<Parameters<typeof collect>[1]>['observed']
  /** The away journal (#489, services/journal.ts): fed each refresh's items; its part of the payload, null while off. */
  journal?: { observe(items: readonly Item[]): void; view(): JournalPayload | null }
  /** Sessions that left the board by themselves go to the archive (#1743, services/left-sessions.ts). */
  leftSessions?: { observe(items: readonly Item[]): Promise<void> }
  observeFailure?: () => void
  /**
   * The master's devices (#500, services/nodes/aggregate.ts): their items, launches and schedule
   * entries go into the payload beside this computer's, with the devices' row. null while `nodes`
   * is off: the payload is what it was without them. items(), find() and observation() never see them.
   */
  nodes?: () => Pick<NodeAggregate, 'part' | 'find'> | null
  /** Local Antigravity (Gemini) usage reading (#647), injectable for tests; defaults to localAgyLimits(cfg.launch). */
  agyLimits?: () => BoardAgyLimits | null | undefined
  /** Whether Claude Code is on PATH here (#1119, board switch's target), injectable for tests; asked only with an agy card here. */
  claudeOnPath?: () => boolean
  /**
   * Moves to the other agent under way or kept as they are (#1119, services/session-switch.ts
   * moveView): their cards carry them. Null while there are none: the collect is the one before.
   */
  moves?: () => readonly MoveView[] | null
  /** How the moves asked through this board ended in the last ten minutes, by card key (#1119, server/routes/switch.ts). */
  switchEnds?: () => ReadonlyMap<string, ItemSwitchEnd>
  /** Continue mid-turn Claude sessions after a restart (#633, services/turn-resume.ts). */
  turnResume?: Pick<TurnResumeService, 'observe' | 'observeFailure'>
  /** Whether a node item is allowed to set `call.parent` to another device's card (#730). */
  allowCallParent?: (device: string, parentKey: string) => boolean
  /** Master info for a node's local web board (#744); null on non-node or unpaired boards. */
  nodeMaster?: () => NodeMasterPayload | null
  /** A node's master-owned features as its master sent them (#775); null elsewhere. */
  masterFlags?: () => MasterFlagsPayload | null
  /**
   * A node's master-run parts of the payload (time, calendar, journal, presence) as its master last
   * gave them (#780); null elsewhere. They stand for the node's own, which its config.json no longer has.
   */
  masterSlices?: () => NodeSlicesView | null
  /**
   * A node's decisions as its master holds them (#784, core/node-decisions.ts withMasterDecisions):
   * its own cards' and its queue; null elsewhere, and on a node before its master gave them.
   */
  masterDecisions?: () => MasterDecisions | null
}

/** What masterDecisions gives: this board's own cards, and its queue, with the master's decisions. */
export interface MasterDecisions {
  items<T extends Pick<Item, 'key' | 'decision'>>(list: readonly T[]): T[]
  queue(own: DecisionsPayload | null): DecisionsPayload | null
}

// The colors the category editor offers (aliases left out).
const SWATCHES = Object.entries(PALETTE)
  .filter(([name]) => !['magenta', 'white'].includes(name))
  .map(([name, hex]) => ({ name, hex }))

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The sleepers whose wake waits for its turn to start (#1207, adapters/start-gate.ts), by session, with why. */
function queuedWakes(): Map<string, StartWait> {
  const out = new Map<string, StartWait>()
  for (const t of readStartTickets(startGateDir()))
    if (t.kind === 'wake' && t.since === undefined && t.session && t.wait) out.set(t.session, t.wait)
  return out
}

/**
 * A profile's Claude usage windows (claude-home.ts): from the board's own status line when Claude
 * Code runs it in the profile's sessions (usageFileFor), else from the profile's usagebar cache,
 * else null. Windows past their reset are left out: Claude starts them over. No age in it, so data
 * that does not change does not make the board go out again.
 */
function profileLimits(deps: Deps, profile: Profile): BoardLimits | null {
  const sources: [BoardLimits['source'], Limits][] = [
    ['statusline', readUsageFile(usageFileFor(profile.id)).limits],
    ['usagebar', deps.homes.forDir(profile.dir).localUsage().limits],
  ]
  for (const [source, l] of sources) {
    const windows = l.available ? (l.windows ?? []).filter(w => !w.expired) : []
    if (windows.length)
      return { source, observedAt: l.observedAt, stale: Date.now() - (l.observedAt ?? 0) > 30 * 60_000, windows }
  }
  return null
}

/** Every profile, shown and hidden, as the page shows it: `items` are the sessions on the board. */
function boardProfiles(deps: Deps, items: readonly Item[]): BoardProfile[] {
  const set = deps.profiles()
  return set.list.map(p => ({
    id: p.id,
    title: p.title,
    color: colorHex(p.color),
    colorName: p.color,
    dir: p.dir,
    hidden: p.hidden,
    inherited: p.id === set.inherited?.id,
    exists: isFolder(p.dir),
    // A hidden profile's settings.json is not read: Install leaves it alone.
    hooks: p.hidden ? null : hooksInPlace(p.dir),
    sessions: items.filter(i => i.profile === p.id).length,
    limits: profileLimits(deps, p),
    command: commandText(p.command),
    ...(p.closed === true && { closed: true }),
  }))
}

function wakeOf(wake: Options['wake']): { wake?: WakeView } {
  const view = wake?.() ?? null
  return view ? { wake: view } : {}
}

function omarchyOf(omarchy: Options['omarchy']): { omarchy?: string } {
  const stamp = omarchy?.() ?? null
  return stamp ? { omarchy: stamp } : {}
}

function presenceOf(presence: Options['presence']): { presence?: PresenceView } {
  const view = presence?.() ?? null
  return view ? { presence: view } : {}
}

function teamRevOf(teamRev: Options['teamRev']): { teamRev?: number } {
  const rev = teamRev?.() ?? null
  return rev !== null ? { teamRev: rev } : {}
}

function teamUnreadOf(teamUnread: Options['teamUnread']): { teamUnread?: number } {
  const n = teamUnread?.() ?? null
  return n !== null ? { teamUnread: n } : {}
}

function teamWaitingOf(teamWaiting: Options['teamWaiting']): { teamWaiting?: number } {
  const n = teamWaiting?.() ?? null
  return n !== null ? { teamWaiting: n } : {}
}

function timeOf(time: Options['time']): { time?: TimePayload } {
  const line = time?.() ?? null
  return line ? { time: line } : {}
}

function calendarOf(calendar: Options['calendar']): { calendar?: CalendarPayload } {
  const line = calendar?.() ?? null
  return line ? { calendar: line } : {}
}

const grantServices = (): Pick<BoardPayload, 'ownerServices'> => {
  const list = ownerServices()
  if (!list.length) return {}
  return {
    ownerServices: list.map(s => ({
      key: s.key,
      name: s.name,
      answers: s.answersSince !== undefined,
      confirms: s.confirmsSince !== undefined,
    })),
  }
}

const queueOf = (line: DecisionsPayload | null): { decisions?: DecisionsPayload } => (line ? { decisions: line } : {})

function decisionsOf(decisions: Options['decisions'], items: readonly Item[]): { decisions?: DecisionsPayload } {
  const line = decisions?.(items) ?? null
  return line ? { decisions: line } : {}
}

function threadsOf(threads: Options['threads']): { threads?: ThreadsPayload } {
  const line = threads?.() ?? null
  return line ? { threads: line } : {}
}

function journalOf(journal: Options['journal']): { journal?: JournalPayload } {
  const view = journal?.view() ?? null
  return view ? { journal: view } : {}
}

function backupOf(backup: Options['backup']): { backup?: BackupPayload } {
  const line = backup?.() ?? null
  return line ? { backup: line } : {}
}

function remoteOf(remote: Options['remote']): { remote?: RemoteView } {
  const view = remote?.() ?? null
  return view ? { remote: view } : {}
}

function nodeMasterOf(nodeMaster: Options['nodeMaster']): { nodeMaster?: NodeMasterPayload } {
  const view = nodeMaster?.() ?? null
  return view ? { nodeMaster: view } : {}
}

/**
 * Another device's card without how its move ended once its ten minutes are over by this board's
 * clock (#1171): the device drops it itself, but its copy here stays while it is offline. This
 * board's own go at each refresh (server/routes/switch.ts createSwitchEnds).
 */
function endInTime(item: Item): Item {
  if (!item.switchEnd || Date.now() - item.switchEnd.at < SWITCH_END_MS) return item
  const { switchEnd: _, ...rest } = item
  return rest
}

export function createBoardState({
  deps,
  launches,
  terminals,
  browserView,
  version,
  push,
  setup,
  wake,
  mokupilot,
  mokupilotStatus,
  remote,
  aside,
  accessRev,
  teamRev,
  teamUnread,
  teamWaiting,
  omarchy,
  presence,
  desktops,
  vault,
  backup,
  time,
  calendar,
  threads,
  decisions,
  nodeDecisions: decideNodes,
  workdesk,
  workdeskDialog,
  snapshot,
  observeSessions,
  observeFailure,
  nodes,
  journal,
  leftSessions,
  agyLimits: readAgyLimits,
  claudeOnPath = () => commandOnPathCached('claude'),
  moves,
  switchEnds,
  turnResume,
  allowCallParent,
  nodeMaster,
  masterFlags,
  masterSlices,
  masterDecisions,
}: Options): BoardState {
  const { cfg, log } = deps
  const observeTeach = teachObserver(deps)
  const observeResumeLarge = resumeLargeObserver(deps, {
    launchBusy: pane => launches.list().some(l => l.pane === pane && l.state !== 'done' && l.state !== 'failed'),
  })
  const readCodexLimits = createCodexLimits(deps.codex)
  /** Nodes' cards as this board shows their decisions (#781); as they came without the option. */
  const nodeDecisions = <T extends Item>(list: T[] | undefined): T[] | undefined =>
    list && decideNodes ? (decideNodes(list) as T[]) : list
  let items: Item[] = []
  let stale = true
  let lastSuccessfulRefreshAt: number | null = null
  let payload = ''
  // Watches turned off (#596) with watches still set: the page shows them as not checked. Null until
  // the first payload with watches off looks for the folder once, so a board that never had watches
  // (no folder) reads nothing on its refreshes.
  let offWatches: boolean | null = null

  /** The watches for the payload: all of them while on; while off, the ones left, marked `off`. */
  function watchesFor(): ScheduleEntry[] {
    if (watchesConfig(cfg.watches)) {
      offWatches = true
      return listWatches().map(({ claim, ...watch }) => watch)
    }
    if (offWatches === null) offWatches = existsSync(watchesDir())
    if (!offWatches) return []
    return listWatches().map(({ claim, ...watch }) => ({ ...watch, off: true as const }))
  }

  /** The board as clients see it, without the time of the last successful refresh. */
  function board(): Omit<BoardPayload, 'lastSuccessfulRefreshAt'> {
    // Other devices' cards (#500), only while this board is a master: a lane of theirs this board
    // does not have shows as any lane a session made up does.
    const others = nodes?.()?.part() ?? null
    const masterId = others
      ? (nodesConfig(cfg.nodes, hostname())?.id ?? others.devices.find(d => d.id === LOCAL)?.status?.id ?? '')
      : ''
    const shown = others ? dropMovedCards([...items, ...others.items], masterId) : items
    const ids = [...new Set([...cfg.categories.map(c => c.id), ...shown.map(i => i.category)])]
    const flags = masterFlags?.() ?? null
    const disabled = flags ? flags.subLanesDisabled : partsDisabled(cfg)
    const subsOn = !disabled && subLanesOn(cfg)
    const workdeskLine = workdesk?.()
    const dialogLine = workdeskDialog?.()
    const parents = new Map<string, { id: string; title: string }>()
    for (const parent of laneParents(cfg.categories, cfg.laneParents).values())
      for (const id of parent.children) parents.set(id, parent)
    const categories = ids
      .sort((a, b) => laneRank(cfg, a) - laneRank(cfg, b) || a.localeCompare(b))
      .map(id => {
        const c = categoryInfo(cfg, id)
        const parent = parents.get(id)
        const configured = cfg.categories.some(x => x.id === id)
        return {
          id,
          title: c.title,
          color: colorHex(c.color),
          colorName: c.color,
          paths: c.paths ?? [],
          configured,
          fallback: id === 'other',
          ...(parent && { group: parent.title, ...(parent.id.startsWith('parent:') && { parentId: parent.id }) }),
          ...(c.laneMaster && { laneMaster: c.laneMaster }),
          ...(c.alwaysShow === true && { alwaysShow: true }),
          // The lane's usual profile, when the config gives it one.
          ...(typeof c.profile === 'string' && c.profile !== '' ? { profile: c.profile } : {}),
          ...(plainWords(c).length > 0 && { plainWords: plainWords(c) }),
          ...(subsOn && subLanesView(cfg, id, colorHex(c.color), shown)),
        }
      })
    // What the page has no use for stays here: file paths (the Claude folder included), the Claude
    // process and its pipe.
    // Tasks (#202) only while config.json turns them on: off, the page sees none.
    const todos = todosConfig(cfg.todos)
    const bvOn = browserViewOn(cfg)
    // A sleeper whose wake waits for its turn to start (#1207): its card says why. Read only where the
    // board has the gate (its server, the TUI): a board built without one reads no folder for it.
    const queued = deps.startGate ? queuedWakes() : null
    // With a closed profile anywhere (#1642), each card carries the code that profile is told for it.
    const coded = deps.profiles().list.some(p => p.closed) || !!others?.items.some(i => i.closed)
    const mine = items.map(
      ({
        transcript,
        claudeRoot,
        alive,
        since,
        paneStartedAt: _p,
        trustAsk: _t,
        pipe,
        apiError,
        apiErrorAt,
        todos: own,
        ...rest
      }) => {
        const browser = bvOn ? browserView?.summaryFor(rest.key) : undefined
        const turn = rest.sleeping && rest.session ? queued?.get(rest.session) : undefined
        return launches.decorate({
          ...rest,
          ...(todos && own && { todos: own }),
          ...(browser && { browser }),
          ...(turn && { queued: turn }),
          ...(coded && { code: codeOf(rest.key) }),
        })
      },
    )
    // On the board's own server: the cards whose session has a browser say so, and one whose
    // browser ask stands while the agent works on is under "needs you" with it.
    if (desktops)
      for (const [i, item] of items.entries()) {
        const desktop = desktops.view(item)
        if (desktop) mine[i] = { ...mine[i], ...desktops.card(item), desktop } as (typeof mine)[number]
      }
    // A login fill the card's session asked for, or a login the owner typed in its browser to save:
    // under "needs you" with it, until the owner answers.
    if (vault)
      for (const [i, item] of items.entries()) {
        const fill = vault.card(item)
        if (fill.loginFill || fill.loginSave) mine[i] = { ...mine[i], ...fill } as (typeof mine)[number]
      }
    // A node's own cards show its questions with options as its master holds them (#784).
    const fromMaster = masterDecisions?.() ?? null
    const list = fromMaster ? fromMaster.items(mine) : mine
    // The owner's Team directory marks node cards in the master's card store.
    const teamCards = others && teamConfig(cfg.team) ? shownCards() : null
    // Another device's cards carry their tasks only while this board's config turns them on, as its own.
    const theirs = nodeDecisions(
      others?.items.map(endInTime).map(({ todos: own, ...rest }) => {
        if (teamCards) {
          if (teamCards.get(rest.key)?.teamMaster === true) rest.teamMaster = true
          else delete rest.teamMaster
        }
        const card = todos && own ? { ...rest, todos: own } : rest
        return coded ? { ...card, code: codeOf(card.key) } : card
      }),
    )
    // A call agent started for a cross-device session (#618, #700) has call.parent naming that
    // card: inherit its parent's lane/workspace/title when unset and sit right beside the parent card.
    const combined = (() => {
      if (!theirs) return list
      const localByKey = new Map(list.map(i => [i.key, i]))
      const allByKey = new Map([...list, ...theirs].map(i => [i.key, i]))
      let hasCallParent = false
      const adjust = (it: (typeof list)[number]) => {
        const parentKey = it.call?.parent
        if (!parentKey || !it.call) return it
        let parent = allByKey.get(parentKey)
        let normalizedParentKey = parentKey
        if (it.device) {
          if (parent && parent.device !== it.device) {
            if (allowCallParent?.(it.device, parentKey) !== true) {
              return { ...it, call: { ...it.call, parent: null } }
            }
          } else if (!parent) {
            const at = parseNodeKey(parentKey)
            if (at && (at.device === it.device || (masterId && at.device === masterId))) {
              const localParent = localByKey.get(at.key)
              if (localParent && allowCallParent?.(it.device, at.key) === true) {
                parent = localParent
                normalizedParentKey = at.key
              } else if (at.device !== it.device) {
                return { ...it, call: { ...it.call, parent: null } }
              }
            } else if (at && at.device !== it.device && allowCallParent?.(it.device, parentKey) !== true) {
              return { ...it, call: { ...it.call, parent: null } }
            }
          }
        }
        if (!parent) return it
        hasCallParent = true
        // Its parent's lane brings the parent's sub-lane with it (#1251).
        const { subLane: ownSub, ...rest } = it
        const subLane = it.categorySet ? ownSub : parent.subLane
        return {
          ...rest,
          ...(subLane && { subLane }),
          ...(normalizedParentKey !== parentKey && { call: { ...it.call, parent: normalizedParentKey } }),
          name: it.name === t('call.alone') ? t('call.of', { name: parent.name }) : it.name,
          category: !it.categorySet ? parent.category : it.category,
          workspace: it.workspace || parent.workspace,
        }
      }
      const merged = dropMovedCards([...list.map(adjust), ...theirs.map(adjust)], masterId)
      return hasCallParent ? besideParents(merged) : merged
    })()
    // The schedule without the scheduler's bookkeeping; the log is what was sent or missed lately.
    const schedules = listEntries().map(({ claim, tried, waited, stuckFor, stuckTold, codexTyped, ...entry }) => entry)
    // Watches (#486): while config.json turns them on; off, the ones still set, marked as not checked (#596).
    schedules.push(...watchesFor())
    // The usage the pill shows: the board's own profile's (the default one's when its env points to
    // none), as before profiles.
    const profiles = boardProfiles(deps, items)
    if (profiles.some(p => p.closed)) {
      // Computers that do not hold the closed profile themselves (#1642): an older board, or one whose
      // own config.json leaves it open.
      const master = masterFlags?.() ?? null
      const known = nodesConfig(cfg.nodes, hostname())?.devices
      for (const p of profiles) {
        if (!p.closed) continue
        const notYet = [
          ...(others?.devices ?? [])
            .filter(d => d.id !== LOCAL && !d.revoked && !heldThere(d.status, known?.[d.id]?.profiles ?? {}, p.id))
            .map(d => d.id),
          ...(master && (!master.closedRule || master.closedOpen?.includes(p.id)) ? [master.master] : []),
        ]
        if (notYet.length) p.notYet = notYet
      }
    }
    const own = profiles.find(p => p.inherited) ?? profiles.find(p => p.id === DEFAULT_PROFILE)
    // Antigravity (Gemini) usage (#647): omitted when agy is not installed locally or on any active remote node.
    const localAgy = readAgyLimits ? readAgyLimits() : localAgyLimits(cfg.launch)
    const remoteAgy = others?.devices.filter(d => d.id !== LOCAL && !d.revoked).map(d => d.status?.agyLimits) ?? []
    const agyLimits = pickAgyLimits([localAgy, ...remoteAgy])
    // Codex usage, here or on a node (#1710): the row was missing while only a node had Codex sessions.
    const remoteCodex = others?.devices.filter(d => d.id !== LOCAL && !d.revoked).map(d => d.status?.codexLimits) ?? []
    const codexLimits = pickCodexLimits([readCodexLimits(items), ...remoteCodex])
    const held = others ? heldByDevice(schedules) : null
    const {
      items: relayedItems,
      categories: relayedLanes,
      launches: relayedLaunches,
      schedules: relayedEntries,
      teamMasters,
      ...fromSlices
    } = masterSlices?.() ?? {}
    // With Team on at a node's master, its own cards show the marks the master has of them (#1579).
    const cards = teamMasters ? withTeamMasters(combined, teamMasters) : combined
    // This board's own lanes (#923): its config's and its own cards', not those only another device's
    // cards bring; its row in `devices` carries them, and a node's payload for its master.
    const ownLanes =
      others || relayedLanes?.length
        ? categories
            .filter(c => c.configured || items.some(i => i.category === c.id))
            .map(({ id, title, color }) => ({ id, title, color }))
        : []
    const mpStatus = mokupilotStatus?.()
    const localAgyFork = list.some(isAgyItem) && canAgyFork(cfg)
    // board switch's targets here (#1119): agy where its usage reading above found it installed;
    // Claude Code looked for on PATH only where an agy card could move to it.
    const switchTo = switchTargets(localAgy !== undefined, list.some(isAgyItem) && claudeOnPath(), true)
    const devices = others
      ? others.devices.map(d => {
          if (d.id === LOCAL)
            return {
              ...d,
              lanes: ownLanes,
              ...(mpStatus && { mokupilotStatus: mpStatus }),
              ...(localAgyFork && { agyFork: true }),
              ...(switchTo && { switchTo }),
            }
          const n = held?.[d.id] ?? 0
          return n > 0 ? { ...d, held: n } : d
        })
      : undefined
    return {
      // archive: what became of the latest sessions put in it (the page's toasts).
      archive: { log: readArchiveLog(8) },
      version: version(),
      lang: lang(),
      language: cfg.language ?? 'auto',
      languages: LANGUAGES,
      fsToken: FILE_TOKEN,
      stale,
      limits: own?.limits ?? null,
      ...(agyLimits !== undefined && { agyLimits }),
      ...(codexLimits.length > 0 && { codexLimits }),
      items: cards,
      // On a node its master's and the other nodes' too (#1574): one its master sent here is its own by now.
      launches: [
        ...launches.shown(),
        ...(others?.launches ?? []),
        ...(relayedLaunches ?? []).filter(l => !launches.took(l.id)),
      ],
      // A node's page draws its master's lanes, then its own the master does not have (#923).
      categories: relayedLanes?.length ? lanesWithMaster(relayedLanes, categories) : categories,
      ...(relayedLanes?.length && { ownLanes }),
      swatches: SWATCHES,
      columns: COLUMNS.map(({ id, title }) => ({ id, title })),
      // Everything the panel groups by day, in one order, the soonest first (#1596): the entries and the
      // watches of this board, on a master its nodes', on a node its master's and the other nodes' (#1574).
      schedules: [...schedules, ...(others?.schedules ?? []), ...(relayedEntries ?? [])].sort(
        (a, b) => a.next - b.next,
      ),
      scheduleLog: readLog(20),
      // terminal: whether the board offers one (config `terminal`); shells: sessions it opened one for.
      terminal: terminalOn(cfg),
      shells: terminalOn(cfg) ? (terminals?.keys() ?? []) : [],
      // browserView: whether live browser viewing is on (config `browserView`).
      browserView: bvOn,
      // mokupilot: whether a session's sheet offers a MokuPilot call with a fork of it; never on the
      // board's own server (core/on-server.ts), where a call has no PC to start on.
      mokupilot: onServer(cfg) ? false : (mokupilot?.() ?? false),
      ...(mpStatus && { mokupilotStatus: mpStatus }),
      // fork: whether the board can fork a session into a new tab with its launcher.
      fork: canFork(cfg),
      // codexFork: only on a board with a Codex session that can fork, so other boards' payload stays as it was.
      ...(list.some(isCodexItem) && canCodexFork() && { codexFork: true }),
      // agyFork: only when local or a node has an agy session and agy >= 1.5.18 is available.
      ...((localAgyFork || others?.devices.some(d => d.agyFork)) && { agyFork: true }),
      // switchTo: this computer's (#1119), absent when neither; another device's is on its row.
      ...(switchTo && { switchTo }),
      // aside: whether a session's sheet offers a side question (/btw typed into the session).
      aside: aside?.() ?? false,
      setup: setup?.() ?? null,
      // wake: only once it ships, while it is on, or while its file has sleepers (dormant otherwise).
      ...wakeOf(wake),
      profiles,
      // What a profile without a start command types: the Profiles panel's placeholder.
      claudeProgram: claudeProgram(cfg.launch?.claude, cfg.launch?.args),
      foldWaiting: foldModeOf(cfg.foldWaiting),
      // Auto-compact's default (#378), '' for off: Settings shows it checked.
      compactDefault: compactDefaultText(cfg.compact),
      // Agent starts (#815): the limits on the starts this computer's sessions make, for Settings.
      spawnLimits: spawnLimitsOf(cfg.spawnLimits),
      // The quiet window (#1096): Settings' row, off with its defaults while config.json has none.
      quietWindow: quietWindowView(cfg.quietWindow),
      // Continue after restart (#633): absent while on (default), false while off.
      ...(!turnResumeConfig(cfg.turnResume).on && { turnResume: false as const }),
      // Node housekeeping (#652, #682, #1043): absent while memory guard, tab sweep, and profile idle close are off.
      ...(() => {
        const hk = housekeepingConfig(cfg.housekeeping)
        return hk.memory.on || hk.tabs.on || hk.profiles.on
          ? {
              housekeeping: {
                memory: hk.memory.on,
                tabs: hk.tabs.on,
                ...(hk.profiles.on && { profiles: true }),
              },
            }
          : {}
      })(),
      // remote: only while the remote mode is on; a board without it sends none.
      ...remoteOf(remote),
      // presence: only while config.json turns it on (#172).
      ...presenceOf(presence),
      ...(todos && { todos }),
      // backup: only once there is a database or a backup target (#233)
      ...backupOf(backup),
      // time: only while config.json turns it on (#233)
      ...timeOf(time),
      // calendar: only while config.json turns it on (#328)
      ...calendarOf(calendar),
      // watches: only while config.json turns them on, for Settings' switch (#596)
      ...(watchesConfig(cfg.watches) && { watches: true as const }),
      ...(disabled || subsOn ? { subLanes: subsOn } : {}),
      // threads: only while config.json turns them on (#379)
      ...threadsOf(threads),
      // journal: only while config.json turns it on (#489)
      ...journalOf(journal),
      // ownerServices: only where there are any (#1668)
      ...grantServices(),
      // decisions: only while config.json turns them on (#487)
      // A node's sessions' too (#781): their questions with options are this board's.
      // On a node, the queue as its master holds it (#784).
      ...(fromMaster
        ? queueOf(fromMaster.queue(decisionsOf(decisions, items).decisions ?? null))
        : decisionsOf(decisions, others?.items.length ? [...items, ...others.items] : items)),
      ...(workdeskLine && { workdesk: workdeskLine }),
      ...(dialogLine && { workdeskDialog: dialogLine }),
      // accessRev: the panel's cue to fetch the Remote access view again (never the view itself).
      accessRev: accessRev?.() ?? 0,
      // teamRev: only while config.json turns the peer network on (#231).
      ...teamRevOf(teamRev),
      // teamUnread: likewise, the head's count of unread team messages (#355).
      ...teamUnreadOf(teamUnread),
      // teamWaiting: only while something asked from away waits for the passkey here (#377).
      ...teamWaitingOf(teamWaiting),
      // omarchy: only on a computer with Omarchy, the theme the Terminal style follows.
      ...omarchyOf(omarchy),
      // server: only on the board's own server, whose page offers nothing only a PC has.
      ...(onServer(cfg) && { server: true as const }),
      // vault: the owner's password vault there (Settings → Passwords), with config.json's `vault`
      ...(onServer(cfg) && vault?.on() && { vault: true as const }),
      // devices: only while config.json makes this board a master (#500).
      ...(devices && { devices }),
      // deviceMarker (#789): only beside devices, and only once Settings, Devices moved it off today's corner.
      ...deviceMarkerPart(devices ? nodesConfig(cfg.nodes, hostname())?.marker : undefined),
      // machine: only on a node board, so the master can match Telegram X-Herdr-Pane hints (#701).
      ...(nodeConfig(cfg.node) !== null && { machine: process.env.COMPUTERNAME || hostname() }),
      // nodeMaster: only on a pure node with at least one paired master (#744).
      ...nodeMasterOf(nodeMaster),
      // masterFlags: only on a node whose master sent its flags (#775).
      ...(flags && { masterFlags: flags }),
      // The master's time, calendar, journal and presence: only on a node whose master gave them (#780).
      ...fromSlices,
      // The other machines' sessions beside this computer's (#904): only on a node whose master gave them.
      ...(relayedItems?.length ? { items: [...cards, ...relayedItems.map(endInTime)] } : {}),
    }
  }

  // GET always answers with the latest payload. Live clients get it again only when the board
  // changed (stale included): a refresh time that moves every few seconds alone is no news.
  let sent = { rest: '', schedules: '' }
  let lastSlices: BoardSlices = {}
  let lastItems: readonly Item[] = []
  let lastCategories: readonly BoardCategory[] = []
  let lastDecisions: DecisionsPayload | null = null
  let lastWork: Pick<BoardPayload, 'launches' | 'schedules'> = { launches: [], schedules: [] }
  const schedulesText = listText()
  function publish(): void {
    // Turned off in config.json: no pane stays on show.
    if (!terminalOn(cfg)) terminals?.stopAll()
    if (!browserViewOn(cfg)) browserView?.stopAll()
    const next = board()
    lastSlices = slicesOf(next)
    lastItems = next.items
    lastCategories = next.categories
    lastDecisions = next.decisions ?? null
    lastWork = { launches: next.launches, schedules: next.schedules }
    const { schedules: list, ...others } = next
    const rest = JSON.stringify(others)
    const schedules = schedulesText(list)
    // The same with the refresh's time as its last field: made from the text, not from every card again.
    payload = `${rest.slice(0, -1)},"schedules":${schedules},"lastSuccessfulRefreshAt":${JSON.stringify(lastSuccessfulRefreshAt)}}`
    if (rest === sent.rest && schedules === sent.schedules) return
    sent = { rest, schedules }
    push(payload)
  }

  // Who started whom and who wrote to whom, read from the transcripts in the background
  // (adapters/links.ts); a read that found something new refreshes the board, and its events go
  // into the edge log after it, with the sessions the board has then (adapters/edge-log.ts).
  const edgeLog = createEdgeLog()
  const links = createLinks({ onChange: () => void refresh(), onEvents: edgeLog.add })
  function logEdges(): void {
    try {
      edgeLog.flush(items)
    } catch (err) {
      log(`edge log: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // A session whose hooks report another profile than its start asked for gets a herdr notification,
  // once in this process; its card's red tag stays. A notification that fails is logged.
  const warned = new Set<string>()
  const lostAccess = createLostAccessMonitor({
    log,
    onFailedTurn: (item, at) =>
      threadTurnsEnabled(cfg) && item.key === item.session && threadTurn(cfg, item.key, 'stop', item.pane, at),
  })
  async function warnWrongProfiles(): Promise<void> {
    const wrong = items.filter(i => i.profileWanted && !warned.has(i.key))
    if (!wrong.length) return
    try {
      const set = deps.profiles()
      await Promise.all(
        wrong.map(async item => {
          warned.add(item.key)
          const want = item.profileWanted ?? ''
          const vars = {
            name: item.name,
            want: set.list.find(p => p.id === want)?.title || want,
            got: profileLabel(item, set),
          }
          try {
            await notify(t('profile.wrongTitle', vars), t('profile.wrongBody', vars))
          } catch (err) {
            log(`wrong profile notification: ${err instanceof Error ? err.message : String(err)}`)
          }
        }),
      )
    } catch (err) {
      log(`wrong profile notification: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // A session on another model than config.json's `models` expects (#429) gets a herdr notification
  // once per start (its key and the time its Claude process started): a restart or a wake that
  // brings it back on that model says so again, a later turn does not. Only a running one: a
  // sleeper's tag says what it last ran. Without the rule no item has modelWrong, and nothing goes.
  const modelWarned = new Set<string>()
  async function warnWrongModels(): Promise<void> {
    const startOf = (i: Item): string => `${i.key}\n${i.since ?? ''}`
    const wrong = items.filter(i => i.modelWrong && i.alive && !modelWarned.has(startOf(i)))
    await Promise.all(
      wrong.map(async item => {
        modelWarned.add(startOf(item))
        const vars = {
          name: item.name,
          got: item.modelWrong?.runs ?? '',
          want: familyTitle(item.modelWrong?.want ?? ''),
        }
        try {
          await notify(t('model.wrongTitle', vars), t('model.wrongBody', vars))
        } catch (err) {
          log(`wrong model notification: ${err instanceof Error ? err.message : String(err)}`)
        }
      }),
    )
  }

  let refreshing = false
  let again = false
  // Who awaits a refresh asked for while one runs: it resolves once the run after it is done, so
  // `await refresh()` always means a collect that started after the call.
  let waiting: (() => void)[] = []
  async function refresh(): Promise<void> {
    if (refreshing) {
      again = true
      return new Promise(resolve => waiting.push(resolve))
    }
    refreshing = true
    try {
      // The panes the board opened in a profile that herdr no longer has, or gave to another
      // terminal, are forgotten; one opened while herdr was being asked is not in its answer yet.
      const asked = Date.now()
      let herdrPanes: ReadonlyMap<string, string | null> | undefined
      const seen = (panes: ReadonlyMap<string, string | null>): void => {
        herdrPanes = panes
        try {
          forgetProfilePanes(panes, asked)
        } catch (err) {
          log(`profile panes: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      // Moves under way (#1119): a look that fails costs the cards their move, never the refresh.
      let moving: readonly MoveView[] | null = null
      try {
        moving = moves?.() ?? null
      } catch (err) {
        log(`moves: ${err instanceof Error ? err.message : String(err)}`)
      }
      items = await collect(deps, {
        helpers: true,
        links,
        seen,
        startupDialogs: true,
        onBgChange: () => void refresh(),
        observed(snap, local, live, startupResume) {
          observeSessions?.(snap, local, live)
          observeTeach(snap, local, live)
          observeResumeLarge(snap, local, live, startupResume)
        },
        ...(moving && moving.length > 0 && { moves: moving }),
        ...(snapshot && { snapshot }),
        cards: shownCards,
      })
      // How a move asked here ended (#1119): on its card for ten minutes.
      const ends = switchEnds?.()
      if (ends?.size)
        items = items.map(it => {
          const end = ends.get(it.key)
          return end ? { ...it, switchEnd: end } : it
        })
      logEdges()
      launches.observe(items, herdrPanes)
      desktops?.observe(items)
      journal?.observe(items)
      void leftSessions
        ?.observe(items)
        .catch((err: unknown) => log(`sessions that left: ${err instanceof Error ? err.message : String(err)}`))
      try {
        turnResume?.observe(items)
      } catch (err) {
        log(`turn-resume: ${err instanceof Error ? err.message : String(err)}`)
      }
      stale = false
      lastSuccessfulRefreshAt = Date.now()
      publish()
      await warnWrongProfiles()
      await warnWrongModels()
      if (await lostAccess.observe(items)) publish()
    } catch (err) {
      stale = true
      observeFailure?.()
      try {
        turnResume?.observeFailure()
      } catch {}
      publish()
      log(`refresh: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      refreshing = false
    }
    if (again) {
      again = false
      const done = waiting
      waiting = []
      const release = (): void => {
        for (const resolve of done) resolve()
      }
      void refresh().then(release, release)
    }
  }

  const isStale = () =>
    stale ||
    !lastSuccessfulRefreshAt ||
    Date.now() - lastSuccessfulRefreshAt > Math.max(10000, (cfg.refreshSec ?? 2) * 3000)
  return {
    payload: () => payload,
    slices: () => lastSlices,
    shownItems: () => lastItems,
    shownCategories: () => lastCategories,
    shownWork: () => lastWork,
    decisions: () => lastDecisions,
    items: () => items,
    codexLimits: () => readCodexLimits(items),
    observation: () => (lastSuccessfulRefreshAt && !isStale() ? { items, observedAt: lastSuccessfulRefreshAt } : null),
    find: key => items.find(i => i.key === key),
    findAny: key => items.find(i => i.key === key) ?? (parseNodeKey(key) ? nodes?.()?.find(key) : undefined),
    stale: isStale,
    publish,
    refresh,
    edges: (since, limit) => edgeLog.read(since, limit),
    checkAdminAudit() {
      try {
        edgeLog.checkWritable()
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log(`edge log: audit store not writable: ${msg}`)
        void notify('Agent board: remote admin audit unavailable', msg).catch(() => {})
        return false
      }
    },
    recordAdmin(entry) {
      try {
        edgeLog.record(entry)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log(`edge log: ${msg}`)
        void notify('Agent board: remote admin audit write failed', msg).catch(() => {})
      }
    },
  }
}

/**
 * JSON.stringify for a list that seldom changes, made again only when a field of an entry did (#1463):
 * the schedule, with whole briefs in it, is most of the payload's text. A field that is an object
 * counts as changed unless it is the very same one: what is inside a stored record nobody writes
 * into (adapters/folder-records.ts).
 */
export function listText(): (list: readonly object[]) => string {
  let had: [string, unknown][][] = []
  let text = '[]'
  return list => {
    const now = list.map(entry => Object.entries(entry))
    const same = (a: [string, unknown][], b: [string, unknown][] | undefined): boolean =>
      a.length === b?.length && a.every(([key, value], i) => b[i]?.[0] === key && b[i]?.[1] === value)
    if (now.length !== had.length || !now.every((entry, i) => same(entry, had[i]))) text = JSON.stringify(list)
    had = now
    return text
  }
}

/** The payload's `deviceMarker` (#789): none while the marker is today's corner, so such a board's payload stays as it was. */
function deviceMarkerPart(marker: DeviceMarker | undefined): { deviceMarker?: DeviceMarker } {
  return marker && !isDefaultMarker(marker) ? { deviceMarker: marker } : {}
}

/**
 * A lane's sub-lanes for the page (#1251): the configured ones in their order, then those only its
 * shown cards name; nothing when it has none, so a lane without them keeps its old shape.
 */
function subLanesView(
  cfg: Parameters<typeof categoryInfo>[0],
  lane: string,
  laneHex: string,
  shown: readonly { category: string; subLane?: string }[],
): { subLanes?: BoardSubLane[] } {
  const configured = subLanesIn(categoryInfo(cfg, lane))
  const list: BoardSubLane[] = configured.map(s => ({
    id: s.id,
    ...(s.laneMaster && { laneMaster: s.laneMaster }),
    title: (typeof s.title === 'string' && s.title) || s.id,
    color: validColor(s.color) ? colorHex(String(s.color)) : laneHex,
    colorName: validColor(s.color) ? String(s.color) : '',
    paths: Array.isArray(s.paths) ? s.paths.filter((p): p is string => typeof p === 'string') : [],
    configured: true,
  }))
  const used = [...new Set(shown.filter(i => i.category === lane && i.subLane).map(i => i.subLane as string))]
  for (const id of used.sort())
    if (!list.some(s => s.id === id))
      list.push({ id, title: id, color: laneHex, colorName: '', paths: [], configured: false })
  return list.length ? { subLanes: list } : {}
}

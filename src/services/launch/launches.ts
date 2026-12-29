// The launches of this board process: new sessions started from the web board. A launch runs in
// the background (run.ts) and is reported in the board payload (`launches`), so the page shows a
// starting card at once and a clear reason when it fails. This keeps them: starting one, linking
// it to the session it started, the card's buttons (dismiss, go to it, trust, close its tab) and
// what the new-session window offers, the agents a start may pick among it (core/launch/agents.ts).
import { hostname } from 'node:os'
import { allCards, readCard, removeCard, writeCard } from '../../adapters/cards.ts'
import { cachedCodexModels } from '../../adapters/codex-home.ts'
import { herdr, paneTab, paneTabTerminal, snapshot, workspaceList } from '../../adapters/herdr.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { pace } from '../../adapters/pacing.ts'
import { findCommand } from '../../adapters/setup-facts.ts'
import { linkSpawn } from '../../adapters/spawn-ledger.ts'
import { blocked, defaultModel, scope, unavailable } from '../../core/agent-policy.ts'
import { isAgyItem } from '../../core/agy.ts'
import { CODEX_AGENT, isCodexSession } from '../../core/codex.ts'
import { t } from '../../core/lang.ts'
import {
  CLAUDE_AGENT,
  defaultAgent,
  type LaunchAgent,
  type LaunchAgentId,
  launchAgents,
} from '../../core/launch/agents.ts'
import { failureKind } from '../../core/launch/launcher-command.ts'
import { sameDir } from '../../core/launch/names.ts'
import { refusalText } from '../../core/launch/place-text.ts'
import type { NodeFolderFacts } from '../../core/launch/spawn-node.ts'
import { forkCard } from '../../core/links.ts'
import { paneOfKey } from '../../core/node-key.ts'
import { LOCAL, nodeConfig, nodesConfig } from '../../core/nodes.ts'
import { isPiItem, piSessionId } from '../../core/pi.ts'
import { DEFAULT_PROFILE, shownProfiles } from '../../core/profiles.ts'
import type { SpawnTrail } from '../../core/spawn-limits.ts'
import { subLanePatch, subLanesOn } from '../../core/sub-lanes.ts'
import type { Item, LaunchView } from '../../core/types.ts'
import { raiseTerminal } from '../../integrations/terminal-window.ts'
import type { Deps } from '../deps.ts'
import { closeOfPane } from '../wake/start.ts'
import { herdrCannotResume, LaunchError, type LauncherInfo, launcherFor, removeLeftoverMessages } from './launcher.ts'
import { projectFolders } from './project-folders.ts'
import { checkRequest, type LaunchRequest, type ParentFacts } from './request.ts'
import { type Launch, launchRunner, newLaunch } from './run.ts'

export interface LaunchOptions {
  launcher: LauncherInfo
  /** The agents a start may name (its `agent`), the default first; none when the config's launcher picks it. */
  agents: LaunchAgent[]
  codexModels?: Record<string, string[]>
  /** The one a start that names none starts as: `launch.default` when offered, else Claude Code. */
  agent: LaunchAgentId
  workspaces: { id: string; label: string | undefined }[]
  focused: string
  board: string
  recent: string[]
  folders?: 'strict'
  /** The setup's ticket conventions: linked workspaces, -wt/<ticket> paths, case- names. */
  linkedWorkspaces: boolean
  /** The launcher can start a session on a model of its own: the window offers the field. */
  takesModel: boolean
  error: string
}

export type LaunchActionResult = { ok: true } | { ok: false; error: string }
/** `session`: the session id a start the placer took will have (#505), so spawn-agent can find it on a node. */
export type StartResult =
  | { ok: true; id: string; session?: string }
  /** `again`: refused only because the board restarts in a moment (#1479); the same start goes after it. */
  | { ok: false; field: string; error: string; again?: true }

/**
 * A start the server makes, never the page: `resume`, the id of a session to bring back from the
 * archive (services/archive.ts), resumed with no first message; `fork`, the id of a session whose
 * conversation a new one starts with (services/launch/fork.ts); `parent`, the card whose profile it
 * keeps when that card is not on the board (checkRequest).
 */
export interface StartOptions {
  by?: string
  codexFork?: true
  agyFork?: true
  resume?: string | null
  fork?: string | null
  parent?: ParentFacts | null
  /**
   * A node's start from its master (#504, services/node/launch.ts): the session id the master picked,
   * which is the launch's id too, and a lane the master checked (this board may not have it yet).
   * `asked`: the id the master has the start by (#1574).
   */
  node?: { session: string; exactSession?: boolean; asked?: string } | null
  /** A person asked for it (the New session window); false for an agent's start (T9). The placer reads it. */
  byHand?: boolean
  /** The Claude session id the board chose (a verifier, #492): Claude Code under that id here, or no start. */
  sessionId?: string | null
  /** A verifier's start on a worker's node (#675): placed there with that node's own folder and profile. */
  remote?: string | null
  /**
   * spawn-agent on a node (#760, services/nodes/spawn-from.ts): the folder is that node's, as its
   * facts say, and the placer applies the rule of core/portable.ts to them. `nodeProfile`: the
   * request's profile is the node's own id, which this board does not have.
   */
  origin?: { device: string; facts: NodeFolderFacts; nodeProfile?: boolean } | null
  /**
   * spawn-agent --trust (#798) or handoff (#1287): from a node's session (spawn-from.ts), a
   * master's start for this node (services/node/launch.ts), or a handoff in the source session's
   * folder. The board answers the folder-trust dialog for the launch's folder.
   */
  trust?: boolean
  /** A session's start (#829): what its caller's limits say of it, for the ledger where it runs. */
  spawned?: SpawnTrail
  /** Keep this launch local to the current board instead of letting the node placer move it (#634). */
  localOnly?: boolean | undefined
}

/** How a launch went, for a start of the server's own that waits on it (a verifier, #492); null once it is gone. */
export interface LaunchState {
  state: Launch['state']
  error: string
  sessionId: string | null
  pane?: string | null | undefined
  key?: string | null | undefined
}

/**
 * The placer (#504, services/nodes/placer.ts), there only while config.json has `nodes`: a new
 * start goes to it between the request's check and the run, and it starts it here (runLocal), on
 * a node, or keeps it in its queue.
 */
export interface LaunchPlacer {
  /** A checked new start, already among the launches: placed now, sent to a node, or queued. */
  take(l: Launch, byHand: boolean): void
  /** A queued start is cancelled: out of the queue and its file. */
  cancel(id: string): void
  /** Whether the node a start went to shows it now (its launch or its session): its card is the node's then. */
  shown(l: Launch): boolean
  /** The board was refreshed: a session of this computer may have gone to sleep. */
  observe(items: Item[]): void
}

export interface Launches {
  /** `items`: the board now, for the lanes it has. */
  start(body: unknown, items?: Item[], options?: StartOptions): Promise<StartResult>
  /**
   * After each refresh: links launches to the sessions they started and gives those their lane. `panes`:
   * herdr's panes with the terminal each holds.
   */
  observe(items: Item[], panes?: ReadonlyMap<string, string | null>): void
  /** An item a launch started: in the chosen lane until its card says so too, and how the launch goes. */
  decorate(item: Item): Item
  dismiss(id: string): LaunchActionResult
  cancel(id: string): Promise<LaunchActionResult>
  focus(id: string): Promise<LaunchActionResult>
  trust(id: string): Promise<LaunchActionResult>
  closeTab(id: string): Promise<LaunchActionResult>
  options(): Promise<LaunchOptions>
  list(): LaunchView[]
  /** For the payload: the list, and the panes of a node that ask to trust their folder (#805). */
  shown(): LaunchView[]
  /** Whether the master's start of that id (#1574) runs or ran here, on the list or not: its card is this board's. */
  took(asked: string): boolean
  /** The placer's (#504): a start it took or read back from its queue, run here as any other. */
  runLocal(l: Launch): void
  /** The placer's (#504): a queued start read back from the queue's file after a restart, shown again. */
  adopt(l: Launch): void
  /** The placer's (#504): its launch changed; the board publishes again. */
  changed(): void
  /** A launch's state by its id, dismissed or not. */
  state(id: string): LaunchState | null
  /** A launch's state by its chosen `sessionGiven` (#675), for queued or adopted starts. */
  sessionState?(session: string): LaunchState | null
  /** Cancel a queued start of the placer's by id or `sessionGiven` (#675); false when none is queued. */
  cancelQueued?(id: string, session?: string): boolean
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const errorText = (err: unknown): string =>
  (isRecord(err) && typeof err.message === 'string' && err.message) || String(err)
const codeOf = (err: unknown): string | undefined =>
  isRecord(err) && typeof err.code === 'string' ? err.code : undefined

// A card with nothing else on it was only the launch's: the board wrote the lane and the profile
// it is meant to run in, the hooks the profile it reports.
const LANE_ONLY = [
  'serviceStartBy',
  'key',
  'spawnName',
  'spawnTerminal',
  'spawnAgent',
  'category',
  'subLane',
  'updatedAt',
  'profileWant',
  'modelWant',
  'profile',
  'profileDir',
  'forkOf',
  'forkAt',
  'parent',
]
/** How long a failed launch's card stays. */
const FAILED_MS = 30 * 60_000
/** Whether herdr no longer has the pane the board opened for a launch: gone, or another terminal's now. */
const paneClosed = (l: Launch, panes: ReadonlyMap<string, string | null>): boolean => {
  if (!l.pane) return false
  const terminal = panes.get(l.pane)
  return terminal === undefined || (!!l.terminal && !!terminal && terminal !== l.terminal)
}
const deviceOfLaunch = (l: Launch): string => l.place?.device ?? l.remote ?? LOCAL
/** Whether two launches ask for the same session: a Retry of the earlier would start the later's again. */
const sameStart = (a: Launch, b: Launch): boolean =>
  a.name === b.name &&
  sameDir(a.cwd, b.cwd) &&
  a.profile === b.profile &&
  a.agent === b.agent &&
  a.model === b.model &&
  a.effort === b.effort &&
  // A worktree made already is the folder itself (view).
  (a.worktreeMade ? '' : (a.worktree?.branch ?? '')) === (b.worktreeMade ? '' : (b.worktree?.branch ?? '')) &&
  deviceOfLaunch(a) === deviceOfLaunch(b) &&
  a.message === b.message &&
  a.resume === b.resume &&
  a.fork === b.fork
/** How long herdr may show a start's terminal with no agent before its card there goes (moveStartCards). */
const EMPTY_MS = 60_000
/** What a start's card on its pane gives the session's own card (moveStartCards). */
const START_CARD = [
  'category',
  'subLane',
  'name',
  'spawnName',
  'profileWant',
  'modelWant',
  'parent',
  'serviceStartBy',
] as const
const laneOnly = (key: string, allowName = false): boolean => {
  const card = readCard(key)
  if (!card) return true
  return Object.keys(card).every(k => LANE_ONLY.includes(k) || (allowName && k === 'name'))
}

// What a retry starts from: a worktree or a workspace this launch made already is used, not
// made again (git would refuse the branch; herdr would get a second, empty workspace).
const view = (l: Launch): LaunchView => ({
  id: l.id,
  resume: l.resume,
  fork: l.fork,
  name: l.name,
  cwd: l.cwd,
  ...(l.newFolder && { newFolder: true }),
  category: l.category,
  ...(l.subLane && { subLane: l.subLane }),
  workspace: l.workspaceLabel,
  workspaceId: l.workspaceId || null,
  state: l.state,
  step: l.step,
  ...(l.state === 'trust' && l.trustTarget && { trustTarget: l.trustTarget }),
  ...(l.state === 'waiting' && l.dialog && { dialog: l.dialog }),
  error: l.error,
  kind: l.kind,
  pane: l.pane,
  key: l.key,
  startedAt: l.startedAt,
  doneAt: l.doneAt,
  message: l.message,
  worktree: l.worktreeMade ? null : l.worktree,
  newWorkspace: l.newWorkspace && !l.workspaceId,
  profile: l.profile,
  parent: l.parent,
  ...(l.by && { by: l.by }),
  agent: l.agent,
  model: l.model,
  ...(l.asked && { asked: l.asked }),
  ...(l.place && { place: l.place }),
  ...(l.turn && { turn: l.turn }),
})

/** Whether `pi` is a command on the board's PATH (a .ps1 or .cmd on Windows too). */
export function piOnPath(): boolean {
  const found = findCommand('pi')
  return !!(found.ps ?? found.sh)
}

/** Whether `agy` is a command on the board's PATH (a .ps1 or .cmd on Windows too). */
export function agyOnPath(): boolean {
  const found = findCommand('agy')
  return !!(found.ps ?? found.sh)
}

/** Whether `codex` is a command on the board's PATH (a .ps1 or .cmd on Windows too). */
export function codexOnPath(): boolean {
  const found = findCommand('codex')
  return !!(found.ps ?? found.sh)
}

/** The launches of this board process; `onChange` publishes the board again. */
export function createLaunches({
  deps,
  onChange = () => {},
  placer = () => null,
  frozen = () => false,
  restarts = () => false,
}: {
  deps: Deps
  onChange?: () => void
  /** The placer while config.json has `nodes` (#504), else null. */
  placer?: () => LaunchPlacer | null
  /** True while a master handover freeze is active (#697). */
  frozen?: () => boolean
  /** The board restarts in a moment, at the end of its own update: a start begun now would be cut (#1479). */
  restarts?: () => boolean
}): Launches {
  const launches = new Map<string, Launch>()
  /** The master's starts this board ran, by the id it has them by (#1574): its page has them from here. */
  const taken = new Set<string>()
  /**
   * By pane: a node's sessions at Claude's folder-trust dialog that no launch of this board started
   * (spawn-agent in a session there, #805). Each is shown as a launch held at that dialog, so its card
   * on the master has a launch's buttons, answered here by the same code. None of them is a start in
   * flight: `list` leaves them out.
   */
  const asking = new Map<string, Launch>()
  /** Panes with the card of a start whose session has no id yet: its launch, null for a board's before this one (#1506). */
  const unnamed = new Map<string, Launch | null>()
  try {
    for (const [key, card] of allCards()) {
      const pane = card.spawnTerminal ? paneOfKey(card.key ?? key) : null
      if (pane) unnamed.set(pane, null)
    }
  } catch {} // A store that cannot be read: the board says so itself.
  /** Of those, the ones whose terminal herdr shows with no agent, and since when. */
  const empty = new Map<string, number>()
  const byId = (id: string): Launch | undefined => launches.get(id) ?? [...asking.values()].find(l => l.id === id)
  const closedTabs = new WeakSet<Launch>()
  /** Launches that gave a session, kept after their card as long as an earlier failed one may (#1646). */
  const gave = new Set<Launch>()
  removeLeftoverMessages()
  const changed = (): void => onChange()
  const runner = launchRunner({
    deps,
    step: (l, name) => {
      l.step = name
      // Claude has its id before it is up: known from its first turn on, when it may start others.
      if (l.sessionId && !linked.has(l)) linkCaller(l)
      changed()
    },
    // A launch waits its turn with the wakes (#1207): the board's gate, when it has one.
    ...(deps.startGate && { startGate: deps.startGate }),
  })

  async function start(
    body: unknown,
    items: Item[] = [],
    {
      resume = null,
      fork = null,
      parent = null,
      node = null,
      byHand = true,
      sessionId = null,
      remote = null,
      codexFork,
      agyFork,
      origin = null,
      trust = false,
      localOnly = false,
      by,
      spawned,
    }: StartOptions = {},
  ): Promise<StartResult> {
    if (frozen()) {
      return { ok: false, field: 'launcher', error: 'Master handover is in progress; new session starts are paused.' }
    }
    const categories = new Set([...deps.cfg.categories.map(c => c.id), ...items.map(i => i.category)])
    // Resume, fork, localOnly handoff, a node's own start from its master and a local verifier (#492)
    // are never placed: they run where they are. A node verifier (#675, `remote` set) goes through
    // the placer, pinned to its worker's node.
    const placing = resume || fork || node || localOnly || (sessionId && !remote) ? null : placer()
    if (remote && !placing) return { ok: false, field: 'pin', error: t('place.refuse.no-device', { pin: remote }) }
    if (origin && !placing)
      return { ok: false, field: 'pin', error: t('place.refuse.no-device', { pin: origin.device }) }
    // Only the board's own spawn-agent types a profile's start command: the others never read it.
    const launcher = launcherFor(deps.cfg.launch, {
      resume: !!resume,
      fork: !!fork,
      ...(codexFork && { codexFork }),
      ...(agyFork && { agyFork }),
    })
    const localNode = nodeConfig(deps.cfg.node)
    const strict = localNode?.folders === 'strict'
    if (strict && resume && (!isRecord(body) || !String(body.cwd ?? '').trim())) {
      const missing = await projectFolders(localNode).cwd(null)
      if (!missing.ok) return { ok: false, field: 'cwd', error: missing.why }
    }
    const restriction = scope(deps.cfg)
    const fresh = !resume && !fork && !sessionId && !node?.exactSession && !codexFork && !agyFork
    if (restriction && isRecord(body) && fresh) {
      const isolated = body.profile && body.profile === restriction.isolatedProfile
      const kind = body.agent || (isolated ? CLAUDE_AGENT : CODEX_AGENT)
      if (kind === CODEX_AGENT) body = { ...body, agent: kind, model: body.model || defaultModel }
    }
    const r = await checkRequest(body, {
      // A node's start runs in its master's lane, and an agent's --lane may name any lane id (#903).
      categories: node || !byHand ? null : categories,
      ...(codexFork ? { codexFork } : agyFork ? { agyFork } : { profiles: deps.profiles() }),
      items,
      strictFolders: strict && !resume && !fork,
      // Sub-lanes (#1251): a start's sub-lane is read only while they are on.
      subLanes: subLanesOn(deps.cfg) ? deps.cfg : null,
      typesCommand: launcher.kind === 'builtin',
      ...(parent && { parent }),
      // A start of the server's own (a fork, a verifier) picks no agent: Claude Code's.
      // A resume from the archive may be Claude or Antigravity (never defaulted to agy/pi).
      agents: () =>
        fork || sessionId || node?.exactSession
          ? []
          : resume
            ? launchAgents(
                deps.cfg.launch,
                () => false,
                agyOnPath,
                isRecord(body) && body.agent === CODEX_AGENT ? codexOnPath : undefined,
              )
            : launchAgents(deps.cfg.launch, piOnPath, agyOnPath, codexOnPath),
      standard: offered => (resume ? CLAUDE_AGENT : defaultAgent(deps.cfg.launch, offered)),
      pi: deps.cfg.launch?.pi,
      agy: deps.cfg.launch?.agy,
      // "Where" and a node's folder are read only while the board places (#504).
      ...(placing && { pins: true }),
      ...(placing && remote && { remote, nodeProfile: true }),
      ...(placing &&
        origin && { remote: origin.device, anyPin: true, ...(origin.nodeProfile && { nodeProfile: true }) }),
    })
    if (!r.ok) return r
    if (restriction) {
      const l = r.launch
      if (
        l.agent !== CODEX_AGENT &&
        blocked(restriction, l.agent, {
          profile: l.profile,
          category: l.category,
          closed: deps.profiles().list.some(p => p.id === l.profile && p.closed),
          device: l.remote ?? (l.pin ? ('device' in l.pin ? l.pin.device : null) : undefined),
        })
      )
        return { ok: false, field: 'agent', error: unavailable }
      if (fresh && l.agent === CODEX_AGENT && l.model === defaultModel) l.effort ??= 'low'
    }
    if (strict && !placing) {
      const policy = projectFolders(localNode)
      const checked = r.launch.newFolder ? await policy.newProject(r.launch.cwd) : await policy.cwd(r.launch.cwd)
      if (!checked.ok) return { ok: false, field: 'cwd', error: checked.why }
      r.launch.cwd = checked.path
    }
    // launch.agent whose arguments pick the session cannot resume one: refused before anything runs.
    if (
      resume &&
      r.launch.agent !== CODEX_AGENT &&
      launcher.kind === 'herdr' &&
      herdrCannotResume(deps.cfg.launch ?? {}, r.launch.profileArgs)
    )
      return { ok: false, field: 'launcher', error: t('archive.err.cannotResume') }
    if (
      fork &&
      !codexFork &&
      !agyFork &&
      launcher.kind === 'herdr' &&
      herdrCannotResume(deps.cfg.launch ?? {}, r.launch.profileArgs)
    )
      return { ok: false, field: 'launcher', error: t('fork.err.launcher') }
    // A model it cannot pass on is refused, not left out: the session would run on another one.
    // A new Codex session starts through herdr's launcher whatever the config's (run.ts).
    const starts =
      r.launch.agent === CODEX_AGENT && !codexFork ? launcherFor(deps.cfg.launch, { codex: true }) : launcher
    if (!r.launch.remote && r.launch.model && !starts.takesModel)
      return { ok: false, field: 'model', error: t('launch.err.modelLauncher') }
    // A resumed session keeps its conversation: no first message goes into it. A fork starts with
    // a copy of its source's in the source's folder: no worktree.
    const request = resume ? { ...r.launch, message: '' } : fork ? { ...r.launch, worktree: null } : r.launch
    const l = newLaunch(request, resume, fork)
    if (by) l.by = by
    if (origin) l.originFacts = origin.facts
    if (trust && !resume && !fork) l.trust = true
    if (spawned && !resume && !fork) l.spawned = spawned
    if (node) {
      l.id = node.session
      l.sessionGiven = node.session
      if (node.exactSession) l.exactSession = true
      if (node.asked) l.asked = node.asked
    }
    if (sessionId) {
      l.sessionGiven = sessionId
      l.exactSession = true
    }
    // Asked here, with no wait before the launch is in the list: from the next line on the update sees it (`busy`).
    if (restarts()) return { ok: false, field: '', error: t('launch.err.updating'), again: true }
    launches.set(l.id, l)
    if (l.asked) taken.add(l.asked)
    if (placing) placing.take(l, byHand)
    else runLocal(l)
    changed()
    return { ok: true, id: l.id, ...(placing && l.sessionGiven && { session: l.sessionGiven }) }
  }

  /** The ledger says which session a session's start became (#829), as far as the board knows it. */
  const linked = new WeakSet<Launch>()
  /** Of those, the sessions the ledger has: the first in the pane, which may hold another later. */
  const named = new WeakMap<Launch, string>()
  /** Failed ones whose pane herdr showed without an agent since. */
  const left = new WeakSet<Launch>()
  /**
   * Another agent than Claude does not go by the id the board gave: it is the one herdr shows (observe).
   * shortcut: a board that restarts before Codex has its id does not know the start then, and its chain
   * begins anew; keep the trail on the pane's card once that matters.
   */
  function linkCaller(l: Launch, shown?: string): void {
    if (!l.spawned) return
    linked.add(l)
    const session = shown ?? named.get(l) ?? (l.agent === CLAUDE_AGENT ? l.sessionId : null)
    if (session) named.set(l, session)
    if (!l.pane && !session) return
    try {
      linkSpawn(l.spawned, l.name, { ...(l.pane && { pane: l.pane }), ...(session && { session }) })
    } catch (err) {
      // As in the gate: a ledger that cannot be written never stops a start.
      deps.log(`launch ${l.name}: the limits' ledger: ${messageOf(err)}`)
    }
  }

  /** Runs a launch here: its state and failure for its card. */
  function runLocal(l: Launch): void {
    runner
      .run(l)
      .then(() => cardOnPane(l))
      .then(() => {
        linkCaller(l)
        l.state = 'done'
        l.doneAt = Date.now()
      })
      .catch((err: unknown) => {
        // Waved off, or its tab closed: nothing to show.
        if (l.dismissed || l.closed || l.abort.signal.aborted) {
          launches.delete(l.id)
          if (l.abort.signal.aborted && l.step !== 'message') {
            if (l.pane || l.rootPane) void closeLaunchTab(l).catch(() => {})
            if (!l.resume) {
              for (const key of new Set([l.sessionId, l.carded])) {
                if (key && laneOnly(key)) removeCard(key)
              }
            }
          }
          return
        }
        const prevState = l.state
        l.state = 'failed'
        l.error = errorText(err)
        l.kind = err instanceof LaunchError ? err.kind : failureKind(l.error, codeOf(err))
        const waited = l.step === 'agent' ? 'ready' : l.step
        deps.log(`launch ${l.name} [step=${waited}, state=${prevState}]: ${l.error}`)
      })
      .finally(changed)
  }

  /** "Trust and continue" on a launch's card (run.ts moves the cursor). */
  async function trust(id: string): Promise<LaunchActionResult> {
    const l = byId(id)
    if (l?.state !== 'trust') return { ok: false, error: t('launch.err.gone') }
    return runner.answerTrust(l)
  }

  async function closeLaunchTab(l: Launch): Promise<void> {
    if (closedTabs.has(l)) return
    const pane = l.pane ?? l.rootPane
    if (!pane) return
    // A pane that holds another terminal than the one the board opened is not the launch's: herdr
    // gave its id out again after it started over, and the launch's own tab is gone already.
    const { tab, terminal } = await paneTabTerminal(pane)
    const expected = pane === l.pane ? l.terminal : l.rootTerminal
    const reused = !!expected && !!terminal && terminal !== expected
    if (tab && !reused) await herdr(asking.get(pane) === l ? await closeOfAsking(pane, tab) : ['tab', 'close', tab])
    closedTabs.add(l)
  }

  /** The board did not open that tab: with anything of the user's beside the pane, only the pane goes. */
  async function closeOfAsking(pane: string, tab: string): Promise<string[]> {
    const snap = await snapshot()
    return closeOfPane(snap, snap.panes.find(p => p.pane_id === pane) ?? { pane_id: pane, tab_id: tab })
  }

  /**
   * "Close the tab": the launch's tab goes, and the launch with it (and a card nothing but the lane
   * was written to: the board's own fields, and the profile the hooks reported).
   */
  async function closeTab(id: string): Promise<LaunchActionResult> {
    const l = byId(id)
    if (!l?.pane || (l.state !== 'trust' && l.state !== 'waiting')) return { ok: false, error: t('launch.err.gone') }
    try {
      await closeLaunchTab(l)
    } catch (err) {
      return { ok: false, error: t('err.focus', { name: l.name, why: messageOf(err) }) }
    }
    l.closed = true
    // A resumed session's card is its own from before: it stays.
    if (l.sessionId && !l.resume && laneOnly(l.sessionId)) removeCard(l.sessionId)
    launches.delete(id)
    if (asking.get(l.pane) === l) l.state = 'done'
    changed()
    return { ok: true }
  }

  /**
   * Cancel a running launch (e.g. a handoff that timed out): abort its launcher and waits so it
   * never types a brief or registers a card later, and close its tab if no brief was typed yet.
   */
  async function cancel(id: string): Promise<LaunchActionResult> {
    const l = launches.get(id)
    if (!l || l.state === 'done') return { ok: false, error: t('launch.err.gone') }
    const noBrief = l.step !== 'message'
    l.dismissed = true
    l.closed = true
    l.abort.abort()
    if (l.state === 'queued') placer()?.cancel(id)
    launches.delete(id)
    if (noBrief) {
      try {
        await closeLaunchTab(l)
      } catch (err) {
        deps.log(`launch ${l.name}: cancel close tab: ${messageOf(err)}`)
      }
      if (!l.resume) {
        for (const key of new Set([l.sessionId, l.carded])) {
          if (key && laneOnly(key)) removeCard(key)
        }
      }
    }
    changed()
    return { ok: true }
  }

  /** The panes that ask to trust their folder now (`asking`), from the items' `trustAsk`, which only a node's have. */
  function observeAsking(items: Item[]): void {
    const own = (i: Item): boolean =>
      [...launches.values()].some(
        l => l.key === i.key || (l.pane ? l.pane === i.pane : l.state === 'starting' && sameDir(l.cwd, i.cwd)),
      )
    const asks = new Map(items.flatMap(i => (i.trustAsk && i.pane && !own(i) ? [[i.pane, i] as const] : [])))
    for (const [pane, l] of asking) {
      const i = asks.get(pane)
      const ask = i?.trustAsk
      if (ask && ask.terminal === (l.terminal ?? '') && ask.folder === l.trustTarget?.folder && l.state === 'trust') {
        l.name = i.name // spawn-agent writes the name a moment after the board first sees the dialog.
        continue
      }
      l.state = 'done'
      asking.delete(pane)
    }
    for (const [pane, i] of asks) {
      if (asking.has(pane) || !i.trustAsk) continue
      const { terminal, ...trustTarget } = i.trustAsk
      const request: LaunchRequest = {
        name: i.name,
        label: i.name,
        cwd: i.cwd,
        category: i.category,
        workspaceId: '',
        workspaceLabel: i.workspace ?? '',
        newWorkspace: false,
        message: '',
        worktree: null,
        profile: i.profile ?? DEFAULT_PROFILE,
        profileDir: '',
        configDir: null,
        parent: null,
        profileArgs: [],
        profileCommand: null,
        agent: CLAUDE_AGENT,
        model: null,
      }
      const held = { state: 'trust', step: 'trust', pane, terminal: terminal || null, key: i.key, trustTarget } as const
      asking.set(pane, { ...newLaunch(request), ...held })
    }
  }

  /**
   * A start is over and its session has no id the board knows: Codex has one only after its first
   * prompt, a launcher of one's own may not say it. What the session's card is to have is on the pane's
   * card by then, so it is not lost with this process or with the launch (#1506).
   */
  async function cardOnPane(l: Launch): Promise<void> {
    const key = `pane-${l.pane}`
    // A refresh wrote it already: on the session's own card, or here, with the terminal if it was known.
    const written = (): boolean =>
      !!l.carded && (paneOfKey(l.carded) === null || (l.carded === key && !!readCard(key)?.spawnTerminal))
    if (l.sessionId || !l.pane || written()) return
    try {
      const at = await paneTabTerminal(l.pane)
      l.terminal ??= at.terminal
      if (l.terminal && !written() && !l.closed) cardStart(l, key, at.agent)
    } catch {} // The next refresh writes it, as for any start.
  }

  /** The card of a launch's session under the key it has now, `agent` there: its lane, name, model and parent. */
  function cardStart(l: Launch, key: string, agent: string | null): void {
    const terminal = paneOfKey(key) !== null && !l.sessionId ? l.terminal : null
    const found = l.sessionId ? null : readCard(key)
    // Written since the start began: the name and the lane on it are the owner's, and stay.
    const own = found && (found.updatedAt ?? 0) >= l.startedAt ? found : null
    // The pane is this start's own: the rest of a card there is an earlier one's, whose id herdr gave out again.
    if (terminal && laneOnly(key, true)) removeCard(key)
    const existing = readCard(key)
    const prior = l.carded ? readCard(l.carded) : null
    const priorUserName = typeof prior?.name === 'string' && prior.name ? prior.name : undefined
    const priorAt = typeof prior?.updatedAt === 'number' ? prior.updatedAt : 0
    const existingAt = typeof existing?.updatedAt === 'number' ? existing.updatedAt : 0
    const writeUserName = !!priorUserName && (!existing?.name || priorAt >= existingAt)
    const launchName = !l.resume && l.name.trim() ? l.name.trim() : undefined
    writeCard(key, {
      category: l.category,
      ...subLanePatch(l.subLane, l.category, existing),
      ...(writeUserName && { name: priorUserName }),
      ...(launchName && (terminal || !existing?.spawnName) && { spawnName: launchName }),
      // Codex and Antigravity have no Claude profile: keep fork metadata without profileWant.
      ...(l.codexFork
        ? { name: l.name, ...(l.fork && forkCard(l.fork)) }
        : l.agyFork
          ? { ...(l.fork && forkCard(l.fork)) }
          : l.agent === CODEX_AGENT
            ? {}
            : { profileWant: l.profile }),
      ...(l.model && { modelWant: l.model }),
      ...(l.parent && !l.fork && !l.resume && { parent: l.parent }),
      ...(l.by && { serviceStartBy: l.by }),
      // A launcher of one's own may start another agent than Claude: what herdr shows, once it does.
      ...(terminal && { spawnTerminal: terminal, spawnAgent: agent ?? (l.agent === CLAUDE_AGENT ? '' : l.agent) }),
      ...(own?.name && { name: own.name }),
      ...(own?.category && { category: own.category, subLane: own.subLane ?? '' }),
    })
    if (terminal && l.pane) unnamed.set(l.pane, l)
    l.carded = key
  }

  /**
   * What a start left on its pane's card goes to the session's own card once it has an id; what that
   * one says already stays. A launch leaves its lane and the rest there (cardStart), spawn-agent on a
   * node the name of a Claude that stopped at the folder-trust dialog (#805). It goes nowhere when the
   * pane holds another terminal by now, another agent, or none for EMPTY_MS (at the dialog: none at
   * all): the session it was for has ended.
   */
  function moveStartCards(items: Item[], panes: ReadonlyMap<string, string | null>): void {
    const asked = nodeConfig(deps.cfg.node) ? [...panes.keys(), ...asking.keys()] : []
    for (const pane of new Set([...unnamed.keys(), ...asked])) {
      const key = `pane-${pane}`
      const card = readCard(key)
      if (!card?.spawnTerminal) {
        unnamed.delete(pane)
        empty.delete(pane)
        continue
      }
      const start = !!card.category
      const same = panes.get(pane) === card.spawnTerminal
      const there = same ? items.find(i => i.pane === pane && !i.sleeping) : undefined
      const agent = start ? card.spawnAgent : CLAUDE_AGENT
      const it = agent && there?.agent !== agent ? undefined : there
      // herdr was asked before the pane was there, or does not see the agent for a moment.
      if (!it && [...launches.values()].some(l => l.pane === pane)) continue
      if (start && same && !there) {
        const since = empty.get(pane) ?? Date.now()
        empty.set(pane, since)
        if (Date.now() - since < EMPTY_MS * pace()) continue
      }
      empty.delete(pane)
      try {
        // Still at the dialog, not prompted yet, or on its way up, under the id of a sleeper that had the pane too.
        if (it && (!it.session || it.unnamed)) {
          if (!agent && it.agent) writeCard(key, { spawnAgent: it.agent })
          continue
        }
        const own = it && readCard(it.key)
        const said = { ...own, spawnName: own?.name || own?.spawnName, subLane: own?.category || own?.subLane }
        const fields = (start ? START_CARD : (['spawnName'] as const)).filter(k => card[k] && !said[k])
        if (it && fields.length) writeCard(it.key, Object.fromEntries(fields.map(k => [k, card[k]])))
        if (laneOnly(key, start)) removeCard(key)
        else writeCard(key, { spawnName: '', spawnTerminal: '', spawnAgent: '' })
        const l = unnamed.get(pane)
        if (l && it?.session && !named.has(l)) linkCaller(l, it.session)
        unnamed.delete(pane)
      } catch {} // A locked card: the next refresh tries again.
    }
  }

  function observe(items: Item[], panes?: ReadonlyMap<string, string | null>): void {
    if (panes) moveStartCards(items, panes)
    observeAsking(items)
    // A pi session started with the board's id is keyed by its file, whose name holds that id.
    const started = (i: Item, id: string): boolean => i.session === id || (isPiItem(i) && piSessionId(i.session) === id)
    for (const l of launches.values()) {
      const id = l.sessionId
      // By its pane only what runs there: a sleeper's record may still name that pane (#1520).
      const it =
        (id ? items.find(i => started(i, id)) : undefined) ??
        (l.pane ? items.find(i => i.pane === l.pane && !i.sleeping) : undefined)
      // A launcher that says its pane only at the end has none until then: a new session in that folder
      // may be the owner's (#1580).
      if (!it) {
        // Its launcher failed and no agent is left in its pane: one there later is somebody else's.
        if (l.state === 'failed') left.add(l)
        continue
      }
      if (
        (l.codexFork || (l.agent === CODEX_AGENT && l.resume)) &&
        (it.agent !== 'codex' ||
          !(l.sessionId || l.resume) ||
          !isCodexSession(it.session ?? '') ||
          it.session?.toLowerCase() !== (l.sessionId || l.resume)?.toLowerCase())
      )
        continue
      l.key = it.key
      l.pane ??= it.pane
      // Its card gets the lane under the key it has now. A Claude pane is keyed by its session id
      // in a moment, so only other agents get a card by their pane. One that goes by the id of a sleeper
      // which had the pane has none of its own yet: that card is the sleeper's (#1506), unless it is the
      // sleeper that this start resumes (#1520).
      const sleepers = !!it.unnamed && it.session?.toLowerCase() !== id?.toLowerCase()
      // A launcher of one's own may fail once its session is up, which runs on (#1561).
      const runs = l.state !== 'failed' || (l.step === 'command' && !left.has(l))
      const its = !sleepers && runs && (l.agent === CLAUDE_AGENT || it.agent === l.agent)
      if (its && it.session && !named.has(l)) linkCaller(l, it.session)
      if (l.carded !== it.key && (it.session || it.agent !== 'claude') && !sleepers) {
        try {
          const before = l.carded
          cardStart(l, it.key, it.agent ?? null)
          // pi's card is under its file and agy's under its conversation id: the start card goes once moved.
          if ((isPiItem(it) || isAgyItem(it)) && before && laneOnly(before, true)) removeCard(before)
        } catch {}
      }
    }
    if (panes) dismissReplaced(items, panes)
    // Started ones go once their card is on the board; failed ones stay until dismissed (or 30 min).
    // One a master sent to a node goes once the node shows it (#504).
    const now = Date.now()
    let gone = false
    const placing = placer()
    for (const [id, l] of launches) {
      const age = now - (l.doneAt ?? now)
      const there = !!l.place?.device && !!placing?.shown(l)
      const done =
        l.state === 'done' && ((!!l.key && !!l.carded && age > 8000) || age > 120_000 || l.dismissed || there)
      if (done || (l.state === 'failed' && now - l.startedAt > FAILED_MS)) {
        launches.delete(id)
        gone = true
      }
    }
    if (gone) changed()
    placing?.observe(items)
  }

  /**
   * A failed start whose pane is closed, made again since with success (#1646): its card goes, or its
   * Retry would start a second copy of the live session. The later launch may be noticed first or
   * last. A node's pane is not in `panes`: its own board does this.
   */
  function dismissReplaced(items: Item[], panes: ReadonlyMap<string, string | null>): void {
    for (const l of launches.values()) if (l.state === 'done' && l.key) gave.add(l)
    for (const l of gave) if (Date.now() - l.startedAt > FAILED_MS) gave.delete(l)
    for (const a of launches.values()) {
      if (a.state !== 'failed' || deviceOfLaunch(a) !== LOCAL || !paneClosed(a, panes)) continue
      const b = [...gave].find(
        x => x.startedAt > a.startedAt && sameStart(a, x) && items.some(i => i.key === x.key && !i.sleeping),
      )
      if (!b) continue
      deps.log(`launch ${a.name} (${a.id}): replaced by launch ${b.id}, its card is dismissed`)
      dismiss(a.id)
    }
  }

  function decorate(item: Item): Item {
    const l = [...launches.values()].find(x => x.key === item.key)
    if (!l) {
      const ask = item.pane ? asking.get(item.pane) : undefined
      return ask?.state === 'trust' && ask.key === item.key ? { ...item, launch: view(ask) } : item
    }
    const starting = l.state !== 'done' && !l.dismissed
    // Until /rename went through, herdr knows it by its terminal's title ("claude"): the card shows the name it was started with.
    const name = starting && item.name === item.autoName ? l.name : item.name
    return {
      ...item,
      name,
      category: item.categorySet ? item.category : l.category,
      // Its sub-lane comes with the launch's lane (#1251), until its card says one.
      ...(!item.categorySet && l.subLane && { subLane: l.subLane }),
      launch: starting ? view(l) : null,
    }
  }

  /**
   * Take a launch off the board. A failed one goes; one still running only stops showing: it
   * goes on, and its session still gets its lane (a dialog it waits on is given up on). One that
   * still waits for its turn at the start gate (#1207) opens nothing: it fails as dismissed.
   */
  function dismiss(id: string): LaunchActionResult {
    const l = launches.get(id)
    if (!l) return { ok: false, error: t('launch.err.gone') }
    l.dismissed = true
    // A queued start of the placer's (#504) is cancelled: out of its queue, and off the board.
    if (l.state === 'queued') placer()?.cancel(id)
    if (l.state === 'failed' || l.state === 'done' || l.state === 'queued') launches.delete(id)
    changed()
    return { ok: true }
  }

  /** Go to a launch's tab in herdr (it may be no agent yet: a shell, or one waiting for a dialog). */
  async function focusLaunch(id: string): Promise<LaunchActionResult> {
    const l = byId(id)
    if (!l?.pane) return { ok: false, error: t('launch.err.gone') }
    try {
      const tab = await paneTab(l.pane)
      if (!tab) throw new Error(t('launch.err.paneGone'))
      await herdr(['tab', 'focus', tab])
    } catch (err) {
      return { ok: false, error: t('err.focus', { name: l.name, why: messageOf(err) }) }
    }
    if (deps.cfg.raiseTerminal !== false) raiseTerminal(deps.cfg)
    return { ok: true }
  }

  /** What the window needs: the launcher, herdr's workspaces, recent folders. */
  async function options(): Promise<LaunchOptions> {
    let workspaces: LaunchOptions['workspaces'] = []
    let focused = ''
    let error = ''
    try {
      const list = await workspaceList(8000)
      workspaces = list.map(w => ({ id: w.id, label: w.label }))
      focused = list.find(w => w.focused)?.id ?? ''
    } catch (err) {
      error = messageOf(err)
    }
    const cfg = deps.cfg
    const agents = launchAgents(cfg.launch, piOnPath, agyOnPath, codexOnPath)
    const launcher = launcherFor(cfg.launch)
    const recent = await deps.homes.recentFolders(shownProfiles(deps.profiles().list).map(p => p.dir))
    const localNode = nodeConfig(cfg.node)
    const policy = localNode?.folders === 'strict' ? projectFolders(localNode) : null
    const allowed = policy ? await Promise.all([...recent, ...policy.hints()].map(dir => policy.cwd(dir))) : null
    return {
      launcher: launcher.describe(),
      agents,
      ...(agents.some(agent => agent.id === CODEX_AGENT) && { codexModels: await cachedCodexModels() }),
      agent: cfg.codexOnly ? CODEX_AGENT : defaultAgent(cfg.launch, () => agents),
      workspaces,
      focused,
      board: (cfg.placement ?? 'workspace') === 'workspace' ? (cfg.workspace ?? 'Board') : '',
      // Of the profiles the owner shows: a hidden one's folders are not offered.
      recent: allowed ? [...new Set(allowed.flatMap(dir => (dir.ok ? [dir.path] : [])))] : recent,
      ...(policy && { folders: 'strict' as const }),
      linkedWorkspaces: cfg.launch?.linkedWorkspaces === true,
      takesModel: launcher.takesModel,
      error,
    }
  }

  // A start a master sent to a node shows as the node's own launch once the node has it: one card, not two.
  const list = (): LaunchView[] =>
    [...launches.values()].filter(l => !l.dismissed && !(l.place?.device && placer()?.shown(l))).map(view)

  return {
    start,
    observe,
    decorate,
    dismiss,
    cancel,
    focus: focusLaunch,
    trust,
    closeTab,
    options,
    list,
    took: asked => taken.has(asked),
    shown: () => [...list(), ...[...asking.values()].filter(l => l.state === 'trust').map(view)],
    runLocal,
    adopt(l) {
      launches.set(l.id, l)
      changed()
    },
    changed,
    state: id => {
      const l = launches.get(id)
      return l ? stateOf(l) : null
    },
    sessionState: session => {
      const l = [...launches.values()].find(x => x.sessionGiven === session)
      return l ? stateOf(l) : null
    },
    cancelQueued: (id, session) => {
      const l =
        (id ? launches.get(id) : undefined) ??
        (session ? [...launches.values()].find(x => x.sessionGiven === session) : undefined)
      if (l?.state !== 'queued') return false
      dismiss(l.id)
      return true
    },
  }
  function stateOf(l: Launch): LaunchState {
    let error = l.error
    if (l.state === 'failed' && !error) {
      if (l.place?.refuse) {
        const cfg = nodesConfig(deps.cfg.nodes, hostname())
        const titles = cfg
          ? Object.fromEntries(Object.entries(cfg.devices).map(([dev, d]) => [dev, d.title]))
          : undefined
        error = refusalText(l.place.refuse, t, titles)
      } else if (l.place?.queueFull) error = t('place.queueFull')
    }
    return { state: l.state, error, sessionId: l.sessionId, pane: l.pane, key: l.key }
  }
}

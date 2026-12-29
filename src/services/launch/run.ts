// One launch, from a checked request to a session that waits for input: a worktree and a
// workspace first when asked, the launcher (launcher.ts), Claude's folder-trust dialog held on
// the card until it is answered, another dialog waited out, and the name and first message the
// launcher did not type. The card gets the chosen lane as soon as the session has an id, and the
// profile it is meant to run in, for the board to check against the one its hooks report.
//
// A session coming back from the archive (services/archive.ts) starts the same way, resumed by its
// id (`--resume <id>` instead of --session-id; `{resume}` for a launch.command, which without it
// leaves the resume to the board's own spawn-agent), with no /rename and no first message: it
// keeps its name, its card and its conversation. A fork (services/launch/fork.ts) is a new session
// that starts with a copy of another one's conversation: named and briefed as any new one.
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { readCard, writeCard } from '../../adapters/cards.ts'
import { SLOW, statOf, within } from '../../adapters/folders.ts'
import { gitEnv, gitInfo, headCommit, repoRoot } from '../../adapters/git.ts'
import {
  agentGet,
  type HerdrAgent,
  type HerdrWorktree,
  herdr,
  herdrText,
  tabCreateRoot,
  workspaceCreate,
  workspacePanes,
  worktreeCreate,
  worktreeOpen,
} from '../../adapters/herdr.ts'
import { readCodexNodeEnv, readNodeEnv } from '../../adapters/node-env.ts'
import { knobMs, pause } from '../../adapters/pacing.ts'
import { run } from '../../adapters/process.ts'
import { forgetProfilePane } from '../../adapters/profile-panes.ts'
import { START_CANCELLED, type StartGate } from '../../adapters/start-gate.ts'
import { cliWakeHerdr } from '../../adapters/wake-herdr.ts'
import { blocked, scope, unavailable } from '../../core/agent-policy.ts'
import { AGY_AGENT } from '../../core/agy.ts'
import { CODEX_AGENT, codexHooksReview, isCodexSession } from '../../core/codex.ts'
import { compactWindowTokens } from '../../core/compact.ts'
import {
  codexChoiceDialog,
  codexComposerUp,
  codexKeyedDialog,
  startupDialogTitle,
} from '../../core/dialogs/codex-input.ts'
import { keyTowardYes, type TrustDialog, trustFor } from '../../core/dialogs/trust.ts'
import { t } from '../../core/lang.ts'
import { CLAUDE_AGENT } from '../../core/launch/agents.ts'
import { launcherError } from '../../core/launch/launcher-command.ts'
import {
  baseName,
  sameDir,
  slugName,
  ticketOf,
  ticketSlugName,
  uniqueSlug,
  worktreePath,
} from '../../core/launch/names.ts'
import type { NodeFolderFacts } from '../../core/launch/spawn-node.ts'
import { forkCard } from '../../core/links.ts'
import { nodeConfig, nodesConfig } from '../../core/nodes.ts'
import { PI_AGENT } from '../../core/pi.ts'
import type { LaunchPlace } from '../../core/placement.ts'
import { reportSeq, SESSION_ID, sessionReportArgs } from '../../core/resume.ts'
import type { SpawnTrail } from '../../core/spawn-limits.ts'
import { START_WAIT_MAX_SEC, type StartWait } from '../../core/start-gate.ts'
import { subLanePatch } from '../../core/sub-lanes.ts'
import type { LaunchFailure, LaunchState, LaunchStep, TrustTarget } from '../../core/types.ts'
import { wakeConfig } from '../../core/wake/config.ts'
import type { Deps } from '../deps.ts'
import { folderName } from '../node/checkout.ts'
import { largeResume } from '../wake/resume-large.ts'
import {
  codexEnv,
  LaunchError,
  type LaunchEvents,
  type Launcher,
  launcherFor,
  notePane,
  openInProfile,
} from './launcher.ts'
import { projectFolders } from './project-folders.ts'
import { agyRename, claudeRename, inputEmpty, piName, screenNow, takenNames, typeLine } from './prompt.ts'
import type { LaunchRequest } from './request.ts'

/** A launch as the board keeps it while it runs. */
export interface Launch extends LaunchRequest {
  by?: string
  id: string
  /** On a node, its profile's env file (#507, launcher.ts LaunchContext). */
  nodeEnv?: Readonly<Record<string, string>> | null
  /** CLAUDE_CODE_AUTO_COMPACT_WINDOW in tokens for Claude launches, null when unset. */
  compactWindow?: number | null
  /** The id of the session it resumes (Return, from the archive), null for a new one. */
  resume: string | null
  /** The id of the session whose conversation it starts with (a fork), null for none. */
  fork: string | null
  state: LaunchState
  step: LaunchStep
  startedAt: number
  doneAt: number | null
  pane: string | null
  /**
   * The terminal `pane` held when the board opened it, null when unknown (an older herdr, a pane a
   * launcher command or spawn-agent opened): herdr gives a pane's id out again after it starts over.
   */
  terminal: string | null
  key: string | null
  error: string
  kind: LaunchFailure | ''
  sessionId: string | null
  /** The id its new session must get (a node's start from its master, #504; a verifier, #492); null: a fresh one. */
  sessionGiven: string | null
  /** A verifier's start (#492): under `sessionGiven` or not at all (launcher.ts refuses otherwise). */
  exactSession?: boolean
  /** A node's start from its master (#1574): the id the master has it by; none from an older one. */
  asked?: string
  /** A master's start (#504, services/nodes/placer.ts): where it goes, as its card shows it; absent without `nodes`. */
  place?: LaunchPlace
  /** spawn-agent on a node (#760): what the node read of its folder (`remote`), for the placer's rule. */
  originFacts?: NodeFolderFacts
  /** A session's start (#829): what its caller's limits say of it; absent for the owner's. */
  spawned?: SpawnTrail
  /** The key whose card has its lane. */
  carded: string | null
  /** Why it waits for its turn to start (#1207, core/start-gate.ts), while it does. */
  turn?: StartWait
  rootPane: string | null
  /** The terminal of `rootPane` when herdr said, else null. */
  rootTerminal: string | null
  rootTab: string | null
  /** `rootPane` is in a tab the board opened for it beside `rootTab` (launcher.ts LaunchContext). */
  ownTab?: boolean
  /** A tab the worktree came with, left over once the profile's own tab was opened. */
  spareTab: string | null
  /** The pane `spareTab` came with and its terminal, as herdr said when it opened the tab. */
  spareRoot: { pane: string | null; terminal: string | null } | null
  /** The setup's ticket convention: case- names, -wt/<ticket> paths, linked workspaces. */
  ticketNames: boolean
  worktreeMade: boolean
  dismissed: boolean
  closed: boolean
  abort: AbortController
  trusting: boolean
  trustTarget?: TrustTarget
  /** The dialog a Codex fork waits at, by its fixed name: it has no session card to name it on yet (#1407). */
  dialog?: string
}

/**
 * A new launch for a checked request; `resume`: the session it resumes; `fork`: the session whose
 * conversation it starts with.
 */
export function newLaunch(request: LaunchRequest, resume: string | null = null, fork: string | null = null): Launch {
  return {
    ...request,
    id: randomUUID().slice(0, 8),
    resume,
    fork,
    state: 'starting',
    step: 'prepare',
    startedAt: Date.now(),
    doneAt: null,
    pane: null,
    terminal: null,
    key: null,
    error: '',
    kind: '',
    sessionId: null,
    sessionGiven: null,
    carded: null,
    rootPane: null,
    rootTerminal: null,
    rootTab: null,
    spareTab: null,
    spareRoot: null,
    ticketNames: false,
    worktreeMade: false,
    dismissed: false,
    closed: false,
    abort: new AbortController(),
    trusting: false,
  }
}

export type TrustAnswer = { ok: true } | { ok: false; error: string }

export interface LaunchRunner {
  /** Run a launch to a session waiting for input; rejects with why it failed. */
  run(l: Launch): Promise<void>
  /** "Trust and continue" for a launch held at the folder-trust dialog. */
  answerTrust(l: Launch): Promise<TrustAnswer>
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
/** How long the trust dialog has to go after its Enter, before the card asks again (#805). */
const TRUST_TAKES_MS = 10_000
/** How long a launch waits for a dialog to be answered in its terminal, as for any dialog on the way up. */
export const DIALOG_WAIT_MS = 15 * 60_000
/** How long continuous idle without an input box (or resume question) is waited out before counting as ready (#1295). */
const RESUME_IDLE_WAIT_MS = 60_000
const ready = (agent: HerdrAgent | null): boolean => agent?.status === 'idle' || agent?.status === 'done'

/**
 * Where `cwd` is below the checkout `root`, compared as real paths: '' when it is not below it.
 * Git gives the canonical root (/private/tmp on macOS) where the picker may have used an alias.
 * Bounded too: a network share may disappear after the request was checked.
 */
export async function worktreeSubdir(
  root: string,
  cwd: string,
  {
    canonicalize = realpath,
    timeoutMs = 2000,
  }: { canonicalize?: (path: string) => Promise<string>; timeoutMs?: number } = {},
): Promise<string> {
  const paths = await within(
    Promise.all([canonicalize(root), canonicalize(cwd)]).catch(() => null),
    timeoutMs,
  )
  if (paths === SLOW) throw new LaunchError(t('launch.err.cwdSlow', { path: cwd }), 'worktree')
  if (!paths) throw new LaunchError(t('launch.err.cwdMissing', { path: cwd }), 'worktree')
  const below = relative(paths[0], paths[1])
  return below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below) ? below : ''
}

/** The launch's pane: past its launcher's start, a launch that needs one has one. */
function paneOf(l: Launch): string {
  if (!l.pane) throw new LaunchError(t('launch.err.paneGone'), 'other')
  return l.pane
}

const aborted = (l: Launch): boolean => l.closed || l.abort.signal.aborted
const stopped = (l: Launch): boolean => l.dismissed || aborted(l)

/** The steps past its agent's start: the launch lets go of its turn of the start gate (#1207). */
const UP: ReadonlySet<LaunchStep> = new Set<LaunchStep>(['dialog', 'trust', 'rename', 'message'])

/** On Windows, a newly opened linked workspace's empty first tab is marked spare for tidy() when another tab opens (#888). */
export const spareWorktreeRootTab = (platform: string = process.platform): boolean => platform === 'win32'

/** Runs launches; `step` records a launch's step and publishes the board. */
export function launchRunner({
  deps,
  step: report,
  platform = process.platform,
  startGate,
}: {
  deps: Deps
  step: (l: Launch, name: LaunchStep) => void
  platform?: string
  /** The start gate (#1207, adapters/start-gate.ts): absent, a launch starts at once, as before. */
  startGate?: StartGate
}): LaunchRunner {
  /** Each launch's turn of the start gate, let go once its agent is up (or the launch ends). */
  const turns = new Map<Launch, () => void>()
  const letGo = (l: Launch): void => {
    turns.get(l)?.()
    turns.delete(l)
  }
  const step = (l: Launch, name: LaunchStep): void => {
    if (UP.has(name)) letGo(l)
    report(l, name)
  }

  const events = (l: Launch): LaunchEvents => ({
    step: name => step(l, name),
    pane: (pane, terminal) => {
      l.pane = pane
      l.terminal = terminal ?? (pane === l.rootPane ? l.rootTerminal : null)
    },
    session: id => {
      l.sessionId = id
      const launchName = !l.resume && l.name.trim() ? l.name.trim() : undefined
      // A fork's card says whose fork it is, and since when (core/links.ts).
      writeCard(id, {
        category: l.category,
        // Its sub-lane (#1251): a start of a board with sub-lanes off reads no more of the card.
        ...(l.subLane !== undefined && subLanePatch(l.subLane, l.category, readCard(id))),
        ...(launchName && !readCard(id)?.spawnName && { spawnName: launchName }),
        ...(l.codexFork ? { name: l.name } : l.agyFork ? {} : { profileWant: l.profile }),
        ...(l.model && { modelWant: l.model }),
        ...(l.fork && forkCard(l.fork)),
        ...(l.parent && !l.fork && !l.resume && { parent: l.parent }),
        ...(l.by && { serviceStartBy: l.by }),
      })
      l.carded = id
    },
  })

  const agentSlug = (l: Launch): string => (l.ticketNames ? ticketSlugName(l.name) : slugName(l.name))

  /**
   * A launch in its turn of the start gate (#1207): one queue with the wakes, at most so many at once,
   * none while memory is short. Its card says why it waits; a wait that runs out fails it with why.
   */
  async function runLaunch(l: Launch): Promise<void> {
    if (!startGate) return runLaunchNow(l)
    const turn = await startGate.take({
      kind: 'spawn',
      name: l.name,
      ...(l.resume && { session: l.resume }),
      onWait: w => {
        l.turn = w
        step(l, 'queue')
      },
      // A card dismissed while it waits starts nothing; one that stays waits as long as anyone may,
      // its card saying why, not the few seconds a wake asked for over the network has.
      cancelled: () => stopped(l),
      waitSec: START_WAIT_MAX_SEC,
    })
    delete l.turn
    if (!turn.ok)
      throw new LaunchError(turn.error === START_CANCELLED ? t('launch.err.dismissed') : turn.error, 'other')
    turns.set(l, turn.release)
    try {
      if (l.step === 'queue') step(l, 'prepare')
      await runLaunchNow(l)
    } finally {
      letGo(l)
    }
  }

  // With `nodes` the board's own spawn-agent is marked as its child, so it never asks the board back (#505).
  const launcherOf = (l: Launch): Launcher =>
    launcherFor(deps.cfg.launch, {
      ...(deps.cfg.codexOnly && { restricted: true }),
      resume: !!l.resume,
      fork: !!l.fork,
      ...(nodesConfig(deps.cfg.nodes) !== null && { mark: true }),
      ...(l.codexFork && { codexFork: l.codexFork }),
      ...(l.agyFork && { agyFork: l.agyFork }),
      codex: l.agent === CODEX_AGENT,
    })

  async function runLaunchNow(l: Launch): Promise<void> {
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    const node = nodeConfig(deps.cfg.node)
    const policy = node?.folders === 'strict' ? projectFolders(node) : null
    if (policy) {
      const checked = l.newFolder ? await policy.createProject(l.cwd) : await policy.cwd(l.cwd)
      if (!checked.ok) throw new LaunchError(checked.why, 'launcher')
      l.cwd = checked.path
    }
    // The profile's env file (#507): each tab, workspace and launcher opened for it gets those
    // variables. Read on every board, node or master: a node made the master by a handover keeps the
    // file and its sessions still need it (#824). No file, nothing changes.
    // A Codex has no Claude profile: it gets the default one's file, as from spawn-agent (#1588).
    l.nodeEnv = l.agent === CODEX_AGENT ? readCodexNodeEnv(deps.log) : readNodeEnv(l.profile, deps.log)
    const compactCard = l.resume ? readCard(l.resume) : l.sessionGiven ? readCard(l.sessionGiven) : null
    l.compactWindow = l.agent === CLAUDE_AGENT ? compactWindowTokens(compactCard, deps.cfg.compact) : null
    // A resumed one has its id and its card already; the card is told the profile it is meant to
    // run in, as for any start.
    if (l.resume) {
      l.sessionId = l.resume
      // The model it comes back on, when one was asked for; else Claude goes on with its last one.
      writeCard(l.resume, { profileWant: l.profile, ...(l.model && { modelWant: l.model }) })
      l.carded = l.resume
    }
    const linked = deps.cfg.launch?.linkedWorkspaces === true
    l.ticketNames = linked
    if (l.worktree) await makeWorktree(l, l.worktree.branch, linked, policy)
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    if (l.newWorkspace) {
      step(l, 'workspace')
      const git = linked ? await gitInfo(l.cwd) : null
      if (git) {
        // A checkout with a repository: its workspace is linked to it, and one per checkout.
        const root = (await repoRoot(git.root)) ?? git.root
        let ws: HerdrWorktree
        try {
          ws = await worktreeOpen(root, git.root, l.workspaceLabel || baseName(git.root) || l.name)
        } catch (err) {
          throw new LaunchError(t('launch.err.worktreeGit', { why: messageOf(err) }), 'worktree')
        }
        l.workspaceId = ws.id
        l.newWorkspace = false
        await openLaunchTab(l, ws, spareWorktreeRootTab(platform))
      } else {
        // In the profile's env: what starts in its first tab runs in that profile.
        const ws = await openInProfile(l, env => workspaceCreate(l.cwd, l.workspaceLabel, env))
        l.workspaceId = ws.id
        l.rootPane = ws.pane
        l.rootTerminal = ws.terminal
        l.rootTab = ws.tab
        if (ws.pane) notePane(l, ws.pane, ws.terminal)
      }
    }
    const launcher = launcherOf(l)
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    if (deps.cfg.codexOnly && l.agent !== CODEX_AGENT) {
      const profile = deps.profiles().list.find(p => p.id === l.profile && p.dir === l.profileDir)
      if (
        launcher.kind !== 'builtin' ||
        blocked(scope(deps.cfg), l.agent, {
          profile: profile?.id,
          closed: profile?.closed,
          category: l.category,
          device: l.remote,
        })
      )
        throw new LaunchError(unavailable, 'launcher')
    }
    const r = await launcher.start(l, events(l))
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    if (l.codexFork) {
      if (r.failure) throw r.failure
      await finishCodexFork(l)
      return
    }
    // The agent herdr says came up once a dialog was answered: the board's spawn-agent stops at
    // one before it can say whether its start command started Claude or pi.
    let kind = r.agent
    if (kind === AGY_AGENT) l.agent = AGY_AGENT
    if (r.dialog && (await trustShown(l, 3))) {
      // Claude asks to trust the folder: the card asks the user, and the board goes on once it is.
      const agent = await holdForTrust(l)
      kind = agent?.kind || kind
      await reportClaudeSessionIfMissing(l, kind, agent)
      // What the launcher did not get to: the names and the first message.
      await finishStart(l, { kind, nameAgent: !r.named })
    } else {
      if (r.failure) throw r.failure
      let dialogAgent: HerdrAgent | null | undefined
      if (r.dialog) {
        // Another dialog holds it: the user answers it in herdr, the board waits and goes on.
        l.state = 'waiting'
        step(l, 'dialog')
        dialogAgent = await untilReady(l, knobMs('BOARD_DIALOG_WAIT_MS', DIALOG_WAIT_MS))
        kind = dialogAgent?.kind || kind
        l.state = 'starting'
      }
      if (r.dialog || launcher.kind === 'herdr') await reportClaudeSessionIfMissing(l, kind, dialogAgent)
      // What the launcher did not get to: herdr's own start named the agent, so /rename and the
      // first message; the board's spawn-agent stopped at a dialog before any of the names.
      if (!r.typed) {
        if (r.named) await nameAndBrief(l, kind)
        else await finishStart(l, { kind, nameAgent: true })
      }
    }
    // A new workspace starts with a tab of shells; a launcher command opened its own tab beside it.
    // A worktree opened with a profile's env leaves its first tab empty: it goes too.
    if (l.spareTab && l.pane) await tidy(l.workspaceId, l.spareTab, l.pane, l.spareRoot)
    else if (launcher.kind !== 'herdr' && l.rootTab && l.pane && l.pane !== l.rootPane)
      await tidy(l.workspaceId, l.rootTab, l.pane, { pane: l.rootPane, terminal: l.rootTerminal })
    l.spareTab = null
    l.spareRoot = null
  }

  /**
   * The launch's own tab in a workspace herdr opened: the first one when it leaves the env alone,
   * else a tab of its own with the profile's env (worktree open/create take no --env), a node's env
   * file's variables too (#507), or a Codex home of its own (#1571). A workspace that was already open
   * keeps its first tab: its pane may hold a session already. `launch.command` opens its own tab and
   * is told of none, so none is opened for it (#1594); the first one goes once it has said its pane.
   */
  async function openLaunchTab(l: Launch, ws: HerdrWorktree, spareRootTab: boolean): Promise<void> {
    l.rootTab = ws.alreadyOpen ? null : ws.tab
    const vars = !!l.nodeEnv && Object.keys(l.nodeEnv).length > 0
    const hasCompact = l.agent === CLAUDE_AGENT && l.compactWindow != null
    const command = launcherOf(l).kind === 'command'
    if (!ws.alreadyOpen && (command || (l.configDir === null && !vars && !hasCompact && !codexEnv(l)))) {
      l.rootPane = ws.pane
      l.rootTerminal = ws.terminal
      // Opened with no env, whatever the launch's profile.
      if (ws.pane) forgetProfilePane(ws.pane)
      return
    }
    if (command) return
    const opened = await openInProfile(l, env => tabCreateRoot(ws.id, l.cwd, l.label, env))
    l.rootPane = opened.pane
    l.rootTerminal = opened.terminal
    l.ownTab = true
    if (spareRootTab && ws.tab && !ws.alreadyOpen) {
      l.spareTab = ws.tab
      l.spareRoot = { pane: ws.pane, terminal: ws.terminal }
    }
    notePane(l, opened.pane, opened.terminal)
  }

  async function finishCodexFork(l: Launch): Promise<void> {
    const pane = paneOf(l)
    // A live fork waiting for its hook stays pending, so Retry cannot create a duplicate.
    l.state = 'waiting'
    step(l, 'agent')
    for (;;) {
      if (stopped(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
      const agent = await agentNow(l)
      if (agent?.kind === CODEX_AGENT && !agent.session && (agent.status === 'blocked' || ready(agent))) {
        const screen = await codexScreen(pane)
        const dialog = startupDialogTitle(screen, CODEX_AGENT, codexKeyedDialog(screen)) ?? ''
        if (screen && dialog !== (l.dialog ?? '')) {
          l.dialog = dialog
          step(l, 'agent')
        }
      }
      if (stopped(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
      if (agent?.kind && (agent.kind !== 'codex' || agent.session?.toLowerCase() === l.fork?.toLowerCase()))
        throw new LaunchError(t('fork.err.identity'), 'other')
      if (agent?.kind === 'codex' && agent.session && isCodexSession(agent.session)) {
        if (!l.sessionId) events(l).session(agent.session)
        else if (agent.session.toLowerCase() !== l.sessionId.toLowerCase())
          throw new LaunchError(t('fork.err.identity'), 'other')
        if (!l.message || ready(agent)) {
          if (l.message) {
            step(l, 'message')
            // Submit once, without --wait. Neither the shell nor the first turn's duration is involved.
            await herdr(['agent', 'prompt', pane, /^-/.test(l.message) ? ` ${l.message}` : l.message])
          }
          l.state = 'starting'
          return
        }
      }
      await pause(500)
    }
  }

  async function makeWorktree(
    l: Launch,
    branch: string,
    linked: boolean,
    policy: ReturnType<typeof projectFolders> | null,
  ): Promise<void> {
    step(l, 'worktree')
    const git = await gitInfo(l.cwd)
    if (!git) throw new LaunchError(t('launch.err.notGit', { path: l.cwd }), 'worktree')
    // Git returns a canonical root (e.g. /private/tmp on macOS); the picker may have used an
    // alias. Compare canonical paths before carrying the subfolder over.
    const below = await worktreeSubdir(git.root, l.cwd)
    const root = linked ? ((await repoRoot(git.root)) ?? git.root) : git.root
    let path = worktreePath(root, branch, linked)
    if (policy) {
      const checkout = policy.existing(git.root)
      const common = policy.existing((await repoRoot(git.root)) ?? git.root)
      if (!checkout.ok) throw new LaunchError(checkout.why, 'worktree')
      if (!common.ok) throw new LaunchError(common.why, 'worktree')
      let target = policy.worktreeDestination(path)
      // An owner's mapped checkout can be on its own volume. Keep the usual layout when it is
      // already allowed, otherwise use the node's worktree area.
      if (!target.ok && policy.worktree && !(await statOf(path)))
        target = policy.worktreeDestination(join(policy.worktree, baseName(root), folderName(branch)))
      if (!target.ok) throw new LaunchError(target.why, 'worktree')
      path = target.path
      if (policy.contains(common.path, path))
        throw new LaunchError(`Project folders: worktree "${path}" would be inside "${common.path}".`, 'worktree')
      const there = await statOf(path)
      if (there && there !== SLOW && there.isDirectory() && below) {
        const subdir = policy.inside(path, join(path, below))
        if (!subdir.ok) throw new LaunchError(subdir.why, 'worktree')
      }
    }
    // The session works in the same place below the checkout as the folder that was picked.
    const inside = below ? join(path, below) : path
    // The session's folder once the worktree is there: below it as picked, else its root. Set only
    // then, so a launch that fails before keeps the folder a retry makes the worktree from.
    const into = async (): Promise<void> => {
      const st = await statOf(inside)
      const cwd = st && st !== SLOW && st.isDirectory() ? inside : path
      const checked = policy?.inside(path, cwd)
      if (checked && !checked.ok) throw new LaunchError(checked.why, 'worktree')
      l.cwd = checked?.path ?? cwd
    }
    if (!linked) {
      // As before: a plain git worktree beside the repo; the workspace is made after it.
      if (await statOf(path)) throw new LaunchError(t('launch.err.worktreeExists', { path }), 'worktree')
      if (policy) mkdirSync(join(path, '..'), { recursive: true })
      const r = await run('git', ['-C', git.root, 'worktree', 'add', '-b', branch, path], {
        timeout: 60_000,
        env: gitEnv(),
      })
      if (r.code !== 0) {
        const why = launcherError(r.stdout, r.stderr).message || r.error?.message || ''
        throw new LaunchError(t('launch.err.worktreeGit', { why }), 'worktree')
      }
      await into()
      l.worktreeMade = true
      return
    }
    // herdr links the workspace to the repository, and one workspace per checkout: an existing
    // ticket worktree is opened again rather than made twice — only when it is the branch asked
    // for. fix/a and fix-a land in one folder, and must not take each other's branch.
    const existing = !!(await statOf(path))
    if (existing) {
      const at = await gitInfo(path)
      if (!at || !sameDir(at.root, path)) throw new LaunchError(t('launch.err.worktreeExists', { path }), 'worktree')
      if (at.branch !== branch)
        throw new LaunchError(t('launch.err.worktreeBranch', { path, branch, found: at.branch }), 'worktree')
    }
    // A new one starts from the checkout that was picked, as `git worktree add` there does (and as
    // the launch window says): its branch, or its commit when it has none. Only the folder and the
    // link go by the main checkout.
    const base = git.branch && git.branch !== 'HEAD' ? git.branch : ((await headCommit(git.root)) ?? 'HEAD')
    let ws: HerdrWorktree
    try {
      if (policy && !existing) {
        mkdirSync(join(path, '..'), { recursive: true })
        const made = await run('git', ['-C', root, 'worktree', 'add', '-b', branch, path, base], {
          timeout: 60_000,
          env: gitEnv(),
        })
        if (made.code !== 0)
          throw new Error(
            launcherError(made.stdout, made.stderr).message || made.error?.message || 'git worktree add failed',
          )
        await into()
      }
      ws =
        existing || policy
          ? await worktreeOpen(root, path, ticketOf(branch))
          : await worktreeCreate(root, branch, base, path, ticketOf(branch))
    } catch (err) {
      throw new LaunchError(t('launch.err.worktreeGit', { why: messageOf(err) }), 'worktree')
    }
    await into()
    l.worktreeMade = true
    l.workspaceId = ws.id
    l.newWorkspace = false
    await openLaunchTab(l, ws, !existing)
  }

  const codexScreen = (pane: string): Promise<string> =>
    herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 3000).catch(() => '')

  /**
   * Wait until Codex shows its input line, before the first message: at a chooser or a question the Enter of
   * that message would answer it (#1252, #831). A read that fails, or a screen that shows neither yet, is no
   * answer and is looked at again.
   */
  async function untilCodexInput(l: Launch, pane: string): Promise<void> {
    const deadline = Date.now() + knobMs('BOARD_DIALOG_WAIT_MS', DIALOG_WAIT_MS)
    for (;;) {
      const screen = await codexScreen(pane)
      const asks = codexChoiceDialog(screen) || codexHooksReview(screen)
      if (codexComposerUp(screen) && !asks) break
      if (asks && l.state !== 'waiting') {
        // herdr can call a Codex idle at its folder question: the card asks it here too (#831).
        if (await trustShown(l)) {
          await holdForTrust(l)
          return
        }
        l.state = 'waiting'
        step(l, 'dialog')
      }
      if (stopped(l) || Date.now() >= deadline) throw new LaunchError(t(waitEnd(l, !screen)), 'dialog')
      await pause(1500)
      await agentNow(l)
    }
    l.state = 'starting'
  }

  /** Claude's /rename and the first message, once the agent herdr started waits for input. */
  async function nameAndBrief(l: Launch, kind: string): Promise<void> {
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    const pane = paneOf(l)
    // A resumed session keeps the name it had.
    let left = false
    if (kind === 'claude' && !l.resume) {
      step(l, 'rename')
      // Wait out any startup dialog (e.g. Code Mode) BEFORE the first /rename when a message follows;
      // without a message, skip /rename if a dialog is up so zero input is typed into it (#1252).
      let skipRename = false
      if (l.message) await pastDialog(l, pane, 'rename')
      else skipRename = (await screenNow(pane))?.kind === 'dialog'
      // The name is cosmetic and Claude runs by now: a herdr error here must not mark the launch
      // failed, or a retry would start a second session.
      const renamed = skipRename
        ? false
        : await claudeRename(pane, l.name).catch(err => {
            deps.log(`launch ${l.name}: /rename: ${messageOf(err)}`)
            return false
          })
      // A /rename Claude did not take may still be in its box: the message would go with it as
      // one, the name eating it (#479). Asked only when no rename showed; a box herdr cannot show
      // (null) is taken for empty, as before. A dialog there is waited out first (pastDialog), and
      // the name tried once more: the one typed while it was up went to the dialog.
      if (!renamed && l.message) {
        let box = await pastDialog(l, pane, 'rename')
        if (box.waited && (await claudeRename(pane, l.name).catch(() => false))) box = { draft: '', waited: true }
        else if (box.waited) box = await pastDialog(l, pane, 'rename')
        left = !!box.draft
      }
    } else if (kind === PI_AGENT && !l.resume) {
      step(l, 'rename')
      await piName(pane, l.name).catch(err => deps.log(`launch ${l.name}: /name: ${messageOf(err)}`))
    } else if (kind === AGY_AGENT && !l.resume) {
      step(l, 'rename')
      await agyRename(pane, l.name).catch(err => deps.log(`launch ${l.name}: /rename: ${messageOf(err)}`))
    } else if (kind === CODEX_AGENT && (l.message || (await trustShown(l)))) {
      await untilCodexInput(l, pane)
    }
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    if (l.message) {
      step(l, 'message')
      if (left) throw new LaunchError(t('launch.err.message.draft'), 'message')
      if (!(await typeLine(pane, l.message))) throw new LaunchError(t('launch.err.message.lost'), 'message')
    }
  }

  /** What herdr says of the launch's agent now (null when it cannot say); a pane that is gone ends the launch. */
  async function agentNow(l: Launch): Promise<HerdrAgent | null> {
    const pane = paneOf(l)
    try {
      return await agentGet(pane, 5000)
    } catch (err) {
      if (/not.?found|no such/i.test(messageOf(err))) throw new LaunchError(t('launch.err.paneGone'), 'other')
      return null
    }
  }

  /** Report a board-chosen Claude session id to herdr if its hook has not reported one for the pane. */
  async function reportClaudeSessionIfMissing(l: Launch, kind: string, agent?: HerdrAgent | null): Promise<void> {
    if (kind !== CLAUDE_AGENT || !l.pane || !l.sessionId || !SESSION_ID.test(l.sessionId)) return
    const current = agent !== undefined ? agent : await agentNow(l).catch(() => null)
    if (current?.session) return
    await herdrText(sessionReportArgs(l.pane, l.sessionId, reportSeq()), 5000).catch(() => {})
  }

  /** Wait until the launch's agent waits for input; what herdr then says of it. */
  async function untilReady(l: Launch, limit: number): Promise<HerdrAgent | null> {
    let deadline = Date.now() + limit
    const idleLimit = knobMs('BOARD_RESUME_IDLE_WAIT_MS', RESUME_IDLE_WAIT_MS)
    let idleAgent: HerdrAgent | null = null
    let idleSince: number | null = null
    let unread = false
    const large = resumeOf(l)
    while (Date.now() < deadline && !stopped(l)) {
      await pause(1500)
      const agent = await agentNow(l)
      const held = agent?.kind === CLAUDE_AGENT ? await large?.step(agent.status) : null
      // herdr could not show the screen (#1433): not known, so neither idle nor a dialog; looked at again.
      unread = held === 'unread'
      if (unread) {
        idleAgent = null
        continue
      }
      if (held === 'waiting') {
        idleAgent = agent
        if (idleSince === null) idleSince = Date.now()
        else if (Date.now() - idleSince >= idleLimit) return agent
        continue
      }
      idleAgent = null
      idleSince = null
      if (typeof held === 'number') deadline = Math.max(deadline, held)
      else if (held === 'blocked') {
        if (l.state !== 'waiting') {
          l.state = 'waiting'
          step(l, 'dialog')
        }
      } else if (ready(agent)) {
        if (agent && !agent.session && (agent.kind === CLAUDE_AGENT || agent.kind === CODEX_AGENT)) {
          const screen = await herdrText(['agent', 'read', paneOf(l), '--source', 'visible', '--ansi'], 3000).catch(
            () => '',
          )
          if (screen && startupDialogTitle(screen, agent.kind)) {
            if (l.state !== 'waiting') {
              l.state = 'waiting'
              step(l, 'dialog')
            }
            continue
          }
        }
        return agent
      }
    }
    if (!stopped(l) && idleAgent) return idleAgent
    throw new LaunchError(t(waitEnd(l, unread)), 'dialog')
  }

  /** Why a wait for the launch's agent ended without it; `unread`: herdr could not show its screen at the last look. */
  const waitEnd = (l: Launch, unread: boolean) =>
    stopped(l) ? 'launch.err.dismissed' : unread ? 'launch.err.screenUnread' : 'launch.err.dialogTimeout'

  /** A resumed or forked session's large-session question, answered by `wake.resumeLarge` (#1226). */
  function resumeOf(l: Launch): ReturnType<typeof largeResume> | null {
    if (!l.resume && !l.fork) return null
    const { resumeLarge } = wakeConfig(deps.cfg.wake)
    return largeResume(cliWakeHerdr, paneOf(l), { resumeLarge, name: l.name, now: Date.now })
  }

  /**
   * Asked once the box was found not empty before a name or the first message. A dialog there (one
   * Claude drew after herdr called it ready: a first-run notice, an upsell, core/dialogs/input-box.ts)
   * holds the launch as any other dialog does, the card saying so, until it is answered in the
   * terminal and the box is back; then the launch goes on at `at`. What the box holds then (draft):
   * '' empty, the text typed in it, null when the screen shows neither a box nor a dialog; waited:
   * whether a dialog held it.
   */
  async function pastDialog(
    l: Launch,
    pane: string,
    at: LaunchStep,
  ): Promise<{ draft: string | null; waited: boolean }> {
    let shown = await screenNow(pane)
    if (shown?.kind !== 'dialog') return { draft: shown ? shown.draft : null, waited: false }
    l.state = 'waiting'
    step(l, 'dialog')
    const deadline = Date.now() + knobMs('BOARD_DIALOG_WAIT_MS', DIALOG_WAIT_MS)
    // Once it is answered the box takes a moment to be drawn: a screen with neither is waited out too.
    while (shown?.kind !== 'box') {
      if (stopped(l) || Date.now() >= deadline)
        throw new LaunchError(t(stopped(l) ? 'launch.err.dismissed' : 'launch.err.dialogTimeout'), 'dialog')
      await pause(1500)
      await agentNow(l)
      shown = await screenNow(pane)
    }
    l.state = 'starting'
    step(l, at)
    return { draft: shown.draft, waited: true }
  }

  /**
   * Close the tab a new workspace came with, if no agent runs in it (the session is elsewhere).
   * herdr gives ids out again once it starts over: the pane the tab came with holding another
   * terminal than herdr named for it then means the tab is someone else's now, and it stays.
   */
  async function tidy(
    workspace: string,
    tab: string,
    pane: string,
    root: { pane: string | null; terminal: string | null } | null,
  ): Promise<void> {
    try {
      const panes = (await workspacePanes(workspace)).filter(p => p.tab === tab)
      const reused = panes.some(
        p => !!root?.terminal && p.pane === root.pane && !!p.terminal && p.terminal !== root.terminal,
      )
      if (panes.length && !reused && !panes.some(p => p.agent || p.pane === pane)) await herdr(['tab', 'close', tab])
    } catch {}
  }

  // -------------------------------------------------------------- the folder-trust dialog

  /**
   * The trust dialog for the launch's folder or its repository, else null. `tries`:
   * right after herdr calls the agent blocked, the dialog may still be drawing.
   */
  async function trustShown(l: Launch, tries = 1): Promise<TrustDialog | null> {
    if (!l.pane) return null
    for (let i = 0; i < tries; i++) {
      if (i) await pause(700)
      const screen = await herdrText(['pane', 'read', l.pane, '--source', 'visible'], 5000).catch(() => '')
      const d = trustFor(screen, l.agent, l.cwd)
      if (!d) continue
      // A click on the card can only approve the target the owner saw there.
      const scope = d.scope ?? 'folder'
      if (l.trustTarget && (l.trustTarget.folder !== d.folder || l.trustTarget.scope !== scope)) return null
      l.trustTarget ??= { folder: d.folder, scope }
      return d
    }
    return null
  }

  /**
   * Keep the launch on the board, asking, until the folder is trusted (here or in herdr) or its tab
   * closed; what herdr then says of its agent.
   */
  async function holdForTrust(l: Launch): Promise<HerdrAgent | null> {
    l.state = 'trust'
    l.error = ''
    step(l, 'trust')
    if (stopped(l)) throw new LaunchError(t('launch.err.dismissed'), 'dialog')
    // spawn-agent --trust (#798): answered here, as spawn-agent answers it; one that does not take
    // (the cursor not found) is the owner's on the card, as without it.
    if (l.trust) {
      const a = await answerTrust(l)
      if (!a.ok) deps.log(`launch ${l.name}: --trust: ${a.error}`)
    }
    const deadline = Date.now() + 30 * 60_000
    const idleLimit = knobMs('BOARD_RESUME_IDLE_WAIT_MS', RESUME_IDLE_WAIT_MS)
    let idleAgent: HerdrAgent | null = null
    let idleSince: number | null = null
    let unread = false
    const large = resumeOf(l)
    while (Date.now() < deadline && !stopped(l)) {
      await pause(1500)
      const agent = await agentNow(l)
      // A compaction after "Resume from summary" is waited out; this wait is long enough for it.
      const held = agent?.kind === CLAUDE_AGENT ? await large?.step(agent.status) : null
      // Not known, as in untilReady (#1433).
      unread = held === 'unread'
      if (unread) {
        idleAgent = null
        continue
      }
      if (held === 'waiting') {
        idleAgent = agent
        if (idleSince === null) idleSince = Date.now()
        else if (Date.now() - idleSince >= idleLimit) {
          l.state = 'starting'
          return agent
        }
        continue
      }
      idleAgent = null
      idleSince = null
      if (typeof held === 'number') continue
      if (held === 'blocked') {
        if (l.state === 'trust') {
          l.state = 'waiting'
          step(l, 'dialog')
        }
        continue
      }
      // herdr can call a Codex idle at a dialog, and what is typed there answers it: only its screen says.
      const screen = l.agent === CODEX_AGENT ? await codexScreen(paneOf(l)) : null
      const past = screen === null || (codexComposerUp(screen) && !codexHooksReview(screen))
      if (ready(agent) && past) {
        l.state = 'starting'
        return agent
      }
      // Trusted, and Claude asks something else (a project's MCP servers, say): that one is
      // answered in herdr, and the card says so instead of "trusting" on and on.
      const asks = screen === null ? agent?.status === 'blocked' : codexKeyedDialog(screen) || codexHooksReview(screen)
      if (l.state === 'trust' && asks && !(await trustShown(l))) {
        l.state = 'waiting'
        step(l, 'dialog')
      }
    }
    if (!stopped(l) && idleAgent) {
      l.state = 'starting'
      return idleAgent
    }
    throw new LaunchError(t(waitEnd(l, unread)), 'dialog')
  }

  /**
   * The rest of a start once a trusted Claude waits for input: its name (Claude's /rename, and
   * herdr's when the launcher did not set it) and the first message, each only into an empty
   * input box. A name that does not take is no failure; a message that cannot go is.
   */
  async function finishStart(l: Launch, { kind, nameAgent }: { kind: string; nameAgent: boolean }): Promise<void> {
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    const pane = paneOf(l)
    // A resumed session has its name; its herdr name is given when the launcher did not.
    if (kind === 'claude' && l.resume) {
      if (nameAgent)
        await takenNames()
          .then(taken => herdr(['agent', 'rename', pane, uniqueSlug(agentSlug(l), taken)]))
          .catch(err => deps.log(`launch ${l.name}: naming: ${messageOf(err)}`))
    } else if (kind === 'claude') {
      step(l, 'rename')
      // A box that is not empty may be a dialog Claude drew once herdr called it ready: waited out
      // when a first message comes after the name. Without one the name alone, which is cosmetic,
      // holds nothing: it is skipped as before.
      const empty = (await inputEmpty(pane)) || (!!l.message && (await pastDialog(l, pane, 'rename')).draft === '')
      try {
        let renamed = empty && (await claudeRename(pane, l.name))
        // Right after a dialog (the folder trust, #798) Claude can drop the line while it draws its
        // first screen: once more when its box is empty again (a dialog waited out first), else the
        // session keeps herdr's own name for it.
        if (empty && !renamed && (await pastDialog(l, pane, 'rename')).draft === '')
          renamed = await claudeRename(pane, l.name)
        if (renamed && nameAgent) {
          const taken = await takenNames()
          await herdr(['agent', 'rename', pane, uniqueSlug(agentSlug(l), taken)])
        }
      } catch (err) {
        deps.log(`launch ${l.name}: naming: ${messageOf(err)}`)
      }
    } else if (kind === PI_AGENT && !l.resume) {
      // pi's input box is not one the board reads (core/dialogs/input-box.ts is Claude's): a pi
      // that just answered its dialog has nothing typed in it yet.
      step(l, 'rename')
      try {
        if ((await piName(pane, l.name)) && nameAgent) {
          const taken = await takenNames()
          await herdr(['agent', 'rename', pane, uniqueSlug(agentSlug(l), taken)])
        }
      } catch (err) {
        deps.log(`launch ${l.name}: naming: ${messageOf(err)}`)
      }
    } else if (kind === AGY_AGENT && !l.resume) {
      step(l, 'rename')
      try {
        let renamed = await agyRename(pane, l.name)
        if (!renamed) renamed = await agyRename(pane, l.name)
        if (renamed && nameAgent) {
          const taken = await takenNames()
          await herdr(['agent', 'rename', pane, uniqueSlug(agentSlug(l), taken)])
        }
      } catch (err) {
        deps.log(`launch ${l.name}: naming: ${messageOf(err)}`)
      }
    } else if (kind === CODEX_AGENT && l.message) {
      await untilCodexInput(l, pane)
    }
    if (aborted(l)) throw new LaunchError(t('launch.err.dismissed'), 'other')
    if (l.message) {
      step(l, 'message')
      // The second read is of the visible screen (the first one's recent lines are refused while herdr
      // calls the agent blocked): a box it shows empty there takes the message.
      if (kind === 'claude' && !(await inputEmpty(pane)) && (await pastDialog(l, pane, 'message')).draft !== '')
        throw new LaunchError(t('launch.err.message.draft'), 'message')
      if (!(await typeLine(pane, l.message))) throw new LaunchError(t('launch.err.message.lost'), 'message')
    }
  }

  /**
   * "Trust and continue" for a launch held at the trust dialog: only on the dialog for its folder,
   * the cursor moved one key at a time to "Yes" as the screen shows it, then Enter. The launch
   * goes on by itself once Claude is ready. Codex opens with "Trust and continue" marked, so it gets
   * Enter or nothing: another mark means somebody is answering in that terminal (#831).
   */
  async function answerTrust(l: Launch): Promise<TrustAnswer> {
    if (l.trusting) return { ok: true }
    l.trusting = true
    try {
      for (let i = 0; i < 4; i++) {
        const d = await trustShown(l)
        if (!d || !l.pane) return { ok: false, error: t('launch.err.notTrust') }
        const key = keyTowardYes(d)
        if (key === null) return { ok: false, error: t('launch.err.trustCursor') }
        if (key && l.agent === CODEX_AGENT) return { ok: false, error: t('launch.err.trustOther') }
        if (key === '') {
          await herdr(['pane', 'send-keys', l.pane, 'enter'])
          step(l, 'trusting')
          void askAgain(l)
          return { ok: true }
        }
        await herdr(['pane', 'send-keys', l.pane, key])
        await pause(300)
      }
      return { ok: false, error: t('launch.err.trustCursor') }
    } catch (err) {
      return { ok: false, error: t('err.send', { name: l.name, why: messageOf(err) }) }
    } finally {
      l.trusting = false
    }
  }

  /** An Enter that did not take: with the same dialog still there, the card has its buttons again. */
  async function askAgain(l: Launch): Promise<void> {
    const waits = (): boolean => l.state === 'trust' && l.step === 'trusting' && !stopped(l)
    while (waits()) {
      await pause(TRUST_TAKES_MS)
      if (waits() && (await trustShown(l)) && waits()) step(l, 'trust')
    }
  }

  return { run: runLaunch, answerTrust }
}

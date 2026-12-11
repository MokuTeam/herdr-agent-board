// Starting a MokuPilot call with a fork of a session (core/mokupilot.ts says what that is): the
// launcher config.json names or the one found on this computer (adapters/setup-facts.ts), run on
// its own past the board's lifetime, in the folder the session started in; when the call goes to
// the viewer's computer (core/mokupilot-mode.ts: mode `link`, or `auto` for a viewer elsewhere)
// nothing runs here, the page gets a mokupilot:// link for the viewer's own MokuPilot. And whether
// MokuPilot is here at all, for the page: looked up again when its setting changes, and once a
// minute for one installed or removed meanwhile.
import { type SpawnOptions, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { cwdOf } from '../adapters/claude-home.ts'
import { readMokupilotApp } from '../adapters/mokupilot-app.ts'
import { isAlive } from '../adapters/process.ts'
import { mokupilotCommand, mokupilotLocalCommand, readText } from '../adapters/setup-facts.ts'
import { itemProfile } from '../core/item-profile.ts'
import { t } from '../core/lang.ts'
import { isRefusedProgram } from '../core/launch/launcher-command.ts'
import { sameDir } from '../core/launch/names.ts'
import {
  type CallFolder,
  callCommand,
  callFolder,
  callHarnessOf,
  callLink,
  type MokupilotLauncher,
  type MokupilotStatus,
} from '../core/mokupilot.ts'
import {
  isRegisteredNodeViewer,
  mokupilotMode,
  type Resolved,
  resolveMode,
  type Viewer,
} from '../core/mokupilot-mode.ts'
import { configuredNodeAddresses, nodesConfig } from '../core/nodes.ts'
import {
  absoluteProfileDir,
  defaultProfileDir,
  inBoardProfile,
  type ProfileSet,
  profileLabel,
  resolveProfileDir,
} from '../core/profiles.ts'
import type { Config, Item } from '../core/types.ts'

/** What starting the launcher gives back: it started, or why not. */
export interface CallChild {
  once(event: 'spawn', listener: () => void): unknown
  once(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown
  unref(): void
}

export interface NodeCallLaunch {
  /** Loopback master bridge URL for this call grant. */
  url: string
  /** Per-call Bearer token passed only via environment, never argv. */
  token: string
  /** Node device id for display/logging in MokuPilot. */
  device: string
  /** Master-side parent card key (`@<device>:<key>`) for the call-agent card. */
  parent: string
  /** Verified working directory on the node (not checked against local disk). */
  cwd: string
}

export interface CallOptions {
  platform?: string
  env?: Record<string, string | undefined>
  /** child_process.spawn. */
  run?: (file: string, args: string[], options: SpawnOptions) => CallChild
  /** The profiles (Deps.profiles): a call from a session in another than the board's own starts in its profile. */
  profiles?: ProfileSet
  /** Who asks (the request's peer and X-Forwarded-For), for mode `auto`; none: this computer. */
  viewer?: Viewer | null | undefined
  /** This computer's own addresses (services/tunnel.ts ownAddresses), asked only under `auto` with a viewer. */
  own?: () => readonly string[]
  /** Registered node addresses, used to allow node viewers to open secondary-profile links (#700). */
  nodeAddresses?: () => readonly string[]
  /** The home folder, where the default profile's `.claude` is. */
  home?: string
  /** When set (#618), MokuPilot runs the agent side on the session's node through this master bridge. */
  nodeCall?: NodeCallLaunch
}

/** Where the call went and why (core/mokupilot-mode.ts resolveMode), on every answer past the checks. */
type Where = Pick<Resolved, 'resolved' | 'why'> & { viewer?: string }

/**
 * `launched`: MokuPilot's launcher started, and no more; `link`: nothing started, the page opens
 * `url` in the viewer's browser for their MokuPilot (startCall).
 */
export type CallResult =
  | ({ ok: true; state: 'launched'; file: string } & Where)
  | ({ ok: true; state: 'link'; url: string } & Where)
  | ({ ok: false; error: string } & Partial<Where>)

const isDir = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

const reason = (err: unknown): string => {
  const e = err as NodeJS.ErrnoException | null
  return String(e?.code || e?.message || err)
}

/**
 * How a call with a fork of `item` sets CLAUDE_CONFIG_DIR for the session's profile, as `board
 * resume` does (core/resume.ts resumePlan): undefined leaves the env as the board inherited it (a
 * session in the board's own profile, or in the folder `env` points to already); { dir: null }
 * unsets it, for the default folder (Claude set to `~/.claude` reads `~/.claude/.claude.json`, not
 * the default's `~/.claude.json`); { dir } sets it to the folder of the profile the session runs
 * in, or the one it reported that no profile has. Null when neither is known.
 */
export function callProfileEnv(
  item: Pick<Item, 'profile' | 'profileFolder'>,
  set: ProfileSet,
  { env, home, platform }: { env: Record<string, string | undefined>; home: string; platform: string },
): { dir: string | null } | null | undefined {
  if (inBoardProfile(item, set)) return undefined
  const dir = itemProfile(item, set.list)?.dir || absoluteProfileDir(item.profileFolder, home, platform)
  if (!dir) return null
  if (sameDir(resolveProfileDir(env.CLAUDE_CONFIG_DIR, home, platform), dir)) return undefined
  return { dir: sameDir(dir, defaultProfileDir(home, platform)) ? null : dir }
}

/**
 * Start a MokuPilot call with a fork of the session `item` (a board item with its transcript):
 * { ok, state: 'launched' } once MokuPilot's launcher started, { ok, state: 'link', url } when the
 * call goes to the viewer's computer (nothing runs here: the page opens the link), { ok: false,
 * error } when it could not; past the first checks each says where it went and why (`resolved`,
 * `why`, the viewer's address under `auto`). It runs on its own, past the board's lifetime. This is NOT an application-ready,
 * call-started or recording-started acknowledgement: an IPC handshake is required for those. The
 * source session is notified once MokuPilot actually starts the call via `board call-start`, so
 * `startCall` itself emits no separate started note (avoiding duplicate notes). The folder is the
 * one the session started in. With `profiles`, a session in another profile than
 * the board's own has the launcher start in that profile (callProfileEnv): MokuPilot finds the
 * session and runs its fork in it, and hands it to a copy already running in another profile (one
 * from before that takes the call in its own profile, where the session is not found, and starts
 * nothing). Refused before anything starts: such a session whose folder is not known, and one
 * whose call goes to the viewer's computer, whose MokuPilot runs the fork over ssh in its login's
 * profile.
 */
export async function startCall(
  cfg: Partial<Config>,
  item:
    | Pick<Item, 'agent' | 'session' | 'cwd' | 'worktreeCwd' | 'transcript' | 'profile' | 'profileFolder'>
    | null
    | undefined,
  {
    platform = process.platform,
    env = process.env,
    run = spawn,
    profiles,
    viewer,
    own = () => [],
    nodeAddresses,
    home = homedir(),
    nodeCall,
  }: CallOptions = {},
): Promise<CallResult> {
  const harness = callHarnessOf(item)
  if (!item || !harness) return { ok: false, error: t('mokupilot.err.notClaude') }
  const isClaude = harness === 'claude'
  const profileEnv =
    isClaude && !nodeCall && profiles ? callProfileEnv(item, profiles, { env, home, platform }) : undefined
  if (isClaude && !nodeCall && profiles && profileEnv === null)
    return { ok: false, error: t('mokupilot.err.profileUnknown', { profile: profileLabel(item, profiles) }) }
  if (cfg.mokupilot === false) return { ok: false, error: t('mokupilot.err.off') }
  // Here or on the viewer's computer: by the mode, and under `auto` by who asks.
  const mode = mokupilotMode(cfg.mokupilot)
  const decided = resolveMode(mode, viewer, mode === 'auto' && viewer ? own() : [])
  // Without a registered node viewer, a link call runs over ssh in the board's inherited profile;
  // a registered node's MokuPilot routes back to the master bridge, which runs in its own profile (#700).
  const registeredNode =
    decided.resolved === 'link' &&
    isRegisteredNodeViewer(viewer, nodeAddresses ? nodeAddresses() : configuredNodeAddresses(nodesConfig(cfg.nodes)))
  if (isClaude && !nodeCall && profiles && profileEnv && decided.resolved === 'link' && !registeredNode) {
    const board = profiles.inherited?.title || profiles.inheritedDir
    return { ok: false, error: t('mokupilot.err.profile', { board, profile: profileLabel(item, profiles) }) }
  }
  const where: Where = {
    resolved: decided.resolved,
    why: decided.why,
    ...(decided.viewer && { viewer: decided.viewer }),
  }
  const launcher = decided.resolved === 'link' ? null : mokupilotCommand(cfg, { platform, env, home })
  if (launcher?.state === 'off') return { ok: false, error: t('mokupilot.err.off'), ...where }
  // Under auto, at this computer without MokuPilot: the panel can send calls to the viewer's own.
  if (launcher?.state === 'missing')
    return {
      ok: false,
      error:
        launcher.error ??
        t(mode === 'auto' ? 'mokupilot.err.missingAuto' : 'mokupilot.err.missing', { file: launcher.file }),
      ...where,
    }
  // --resume finds a session only from its own folder: the transcript says which that is.
  // For a node call (#618), the folder lives on the node and was verified there.
  const recorded = !nodeCall && isClaude ? (item.transcript && (await cwdOf(item.transcript))) || item.cwd || '' : ''
  // #310: a session of a linked worktree is called in that worktree, never in the main checkout.
  const folder: CallFolder = nodeCall
    ? { cwd: nodeCall.cwd }
    : callFolder({ worktree: item.worktreeCwd || '', recorded, cwd: item.cwd || '' }, isDir)
  if ('gone' in folder) return { ok: false, error: t('mokupilot.err.worktreeGone', { folder: folder.gone }), ...where }
  const effectiveCwd = folder.cwd
  // The viewer's MokuPilot runs the fork here over ssh, from this folder: nothing starts here.
  if (!launcher || launcher.state === 'link') {
    if (nodeCall) return { ok: false, error: t('mokupilot.err.nodeLink'), ...where }
    try {
      const url = callLink(item, effectiveCwd)
      return url
        ? { ok: true, state: 'link', url, ...where }
        : { ok: false, error: t('mokupilot.err.notClaude'), ...where }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), ...where }
    }
  }
  let cmd: { file: string; args: string[] }
  try {
    cmd = callCommand(launcher, { session: String(item.session), cwd: effectiveCwd, harness })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), ...where }
  }
  // Not one of the board's own panes: herdr's variables stay with the board.
  const childEnv = { ...env }
  delete childEnv.HERDR_PANE_ID
  delete childEnv.HERDR_TAB_ID
  // Node call bridge info (#618): passed only via env so the per-call token never enters argv.
  if (nodeCall) {
    childEnv.MOKUPILOT_NODE_CALL_URL = nodeCall.url
    childEnv.MOKUPILOT_NODE_CALL_TOKEN = nodeCall.token
    childEnv.MOKUPILOT_NODE_CALL_DEVICE = nodeCall.device
    childEnv.MOKUPILOT_NODE_CALL_PARENT = nodeCall.parent
    if (harness === 'agy') childEnv.MOKUPILOT_NODE_CALL_HARNESS = 'agy'
    else delete childEnv.MOKUPILOT_NODE_CALL_HARNESS
  } else {
    delete childEnv.MOKUPILOT_NODE_CALL_URL
    delete childEnv.MOKUPILOT_NODE_CALL_TOKEN
    delete childEnv.MOKUPILOT_NODE_CALL_DEVICE
    delete childEnv.MOKUPILOT_NODE_CALL_PARENT
    delete childEnv.MOKUPILOT_NODE_CALL_HARNESS
    // The session's profile: MokuPilot hands it to a copy already running in another.
    if (isClaude) {
      if (profileEnv?.dir === null) delete childEnv.CLAUDE_CONFIG_DIR
      else if (profileEnv) childEnv.CLAUDE_CONFIG_DIR = profileEnv.dir
    }
  }
  return new Promise(res => {
    let child: CallChild
    try {
      child = run(cmd.file, cmd.args, {
        cwd: nodeCall ? undefined : effectiveCwd || undefined,
        env: childEnv,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
    } catch (err) {
      return res({ ok: false, error: t('mokupilot.err.start', { why: reason(err) }), ...where })
    }
    child.once('error', err =>
      res({
        ok: false,
        error: t('mokupilot.err.start', {
          why: err.code === 'ENOENT' ? t('mokupilot.err.notFound', { file: cmd.file }) : err.code || err.message,
        }),
        ...where,
      }),
    )
    child.once('spawn', () => {
      child.unref()
      res({ ok: true, state: 'launched', file: cmd.file, ...where })
    })
  })
}

/** The rule of mokupilotCheck, looked up once: only `local` asks whether MokuPilot is here. */
function offered(cfg: Partial<Config>, find: (cfg: Partial<Config>) => { state: string }): boolean {
  if (cfg.mokupilot === false) return false
  const mode = mokupilotMode(cfg.mokupilot)
  if (mode !== 'local') return true
  return find(cfg).state === 'ok'
}

export interface CheckOptions {
  now?: () => number
  /** How the board would start MokuPilot (adapters/setup-facts.ts mokupilotCommand). */
  find?: (cfg: Partial<Config>) => { state: string }
}

/**
 * Whether a session's sheet offers a MokuPilot call: not while `"mokupilot": false`; always under
 * `link` and `auto` (auto may send the call to the viewer's computer, MokuPilot here or not: one
 * at this computer without it gets the error at call time); under `local` only with MokuPilot
 * found here. Looked up again when `cfg.mokupilot` (the live config) changes, and once a minute
 * for one installed or removed meanwhile.
 */
export function mokupilotCheck(
  cfg: Partial<Config>,
  { now = Date.now, find = c => mokupilotCommand(c) }: CheckOptions = {},
): () => boolean {
  let seen: { key: string | null; at: number; on: boolean } = { key: null, at: 0, on: false }
  return () => {
    const key = JSON.stringify(cfg.mokupilot ?? null)
    if (key !== seen.key || now() - seen.at > 60_000) seen = { key, at: now(), on: offered(cfg, find) }
    return seen.on
  }
}

export interface LaunchMokupilotOptions {
  platform?: string
  env?: Record<string, string | undefined>
  home?: string
  exists?: (file: string) => boolean
  read?: (file: string) => string | null
  alive?: (pid: number) => boolean
  isDir?: (dir: string) => boolean
  run?: (file: string, args: string[], options: SpawnOptions) => CallChild
}

export type LaunchMokupilotResult =
  | { ok: true; state: 'shown'; file: string; pid: number; version: string | null }
  | { ok: true; state: 'launched'; file: string; version: string | null }
  | { ok: false; error: string }

/**
 * Plain Launch / Show MokuPilot on this computer (#956, #962):
 * - Always spawns detached (`unref`, `shell: false`, `windowsHide: true`) using `launcher.json` argv + cwd (or config/path fallback), whether or not `~/.meeting-copilot/app.json` says MokuPilot is already running (since MokuPilot is single-instance and a second start activates and raises the existing window).
 * - When `app.json` has an alive pid, answers `{ ok: true, state: 'shown', file, pid, version }`; otherwise `{ ok: true, state: 'launched', file, version }`.
 */
export async function launchMokupilot(
  cfg: Partial<Config>,
  {
    platform = process.platform,
    env = process.env,
    home = homedir(),
    exists = existsSync,
    read = readText,
    alive = isAlive,
    isDir: checkDir = isDir,
    run = spawn,
  }: LaunchMokupilotOptions = {},
): Promise<LaunchMokupilotResult> {
  if (cfg.mokupilot === false) return { ok: false, error: t('mokupilot.err.off') }
  const app = readMokupilotApp({ home, platform, read, alive })
  const launcher = mokupilotLocalCommand(cfg, { platform, env, home, exists, read })
  if (launcher.state === 'off') return { ok: false, error: t('mokupilot.err.off') }
  if (launcher.state === 'missing') {
    return { ok: false, error: launcher.error ?? t('mokupilot.err.missing', { file: launcher.file }) }
  }
  if (launcher.state === 'link') return { ok: false, error: t('mokupilot.err.notInstalled') }
  if (launcher.template) return { ok: false, error: t('mokupilot.err.launchTemplate') }

  let file: string
  let args: string[]
  let cwd: string | undefined
  if (launcher.launchArgv?.length) {
    file = launcher.launchArgv[0] ?? ''
    args = launcher.launchArgv.slice(1)
    cwd = launcher.launchCwd && checkDir(launcher.launchCwd) ? launcher.launchCwd : undefined
  } else {
    file = launcher.file
    args = launcher.args.at(-1)?.toLowerCase().endsWith('run.py') ? [...launcher.args, 'ui'] : [...launcher.args]
    cwd = undefined
  }
  if (!file || isRefusedProgram(file)) {
    return { ok: false, error: t('mokupilot.err.commandShell') }
  }

  const childEnv = { ...env }
  delete childEnv.HERDR_PANE_ID
  delete childEnv.HERDR_TAB_ID

  return new Promise(res => {
    let child: CallChild
    try {
      child = run(file, args, {
        ...(cwd ? { cwd } : {}),
        env: childEnv,
        detached: true,
        shell: false,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch (err) {
      return res({ ok: false, error: t('mokupilot.err.start', { why: reason(err) }) })
    }
    child.once('error', err =>
      res({
        ok: false,
        error: t('mokupilot.err.start', {
          why: err.code === 'ENOENT' ? t('mokupilot.err.notFound', { file }) : err.code || err.message,
        }),
      }),
    )
    child.once('spawn', () => {
      child.unref()
      if (app !== null) {
        res({ ok: true, state: 'shown', file, pid: app.pid, version: app.version ?? launcher.version ?? null })
      } else {
        res({ ok: true, state: 'launched', file, version: launcher.version ?? null })
      }
    })
  })
}

export interface StatusCheckOptions {
  now?: () => number
  find?: (cfg: Partial<Config>) => MokupilotLauncher
  readApp?: () => ReturnType<typeof readMokupilotApp>
}

/**
 * Local MokuPilot status (`{ installed, running, version }`):
 * caches discovery for 60 s (or until `cfg.mokupilot` changes), while checking `app.json` live.
 */
export function mokupilotStatusCheck(
  cfg: Partial<Config>,
  { now = Date.now, find = c => mokupilotLocalCommand(c), readApp = () => readMokupilotApp() }: StatusCheckOptions = {},
): () => MokupilotStatus {
  let seen: { key: string | null; at: number; launcher: MokupilotLauncher } = {
    key: null,
    at: Number.NEGATIVE_INFINITY,
    launcher: { state: 'missing', configured: false, file: '' },
  }
  return () => {
    if (cfg.mokupilot === false) return { installed: false, running: false, version: null }
    const app = readApp()
    const key = JSON.stringify(cfg.mokupilot ?? null)
    const expired = now() - seen.at > 60_000
    const refreshForApp = app !== null && seen.launcher.state !== 'ok'
    if (key !== seen.key || expired || refreshForApp) {
      seen = { key, at: now(), launcher: find(cfg) }
    }
    const installed = seen.launcher.state === 'ok'
    const launcherVersion = seen.launcher.state === 'ok' ? (seen.launcher.version ?? null) : null
    return {
      installed,
      running: app !== null,
      version: app?.version ?? (installed ? launcherVersion : null),
    }
  }
}

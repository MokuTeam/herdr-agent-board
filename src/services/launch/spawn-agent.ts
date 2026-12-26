// spawn-agent: opens a new herdr tab, starts a Claude session in it, names it and hands it the
// brief. The board starts new sessions with it when config.json sets no `launch.command` or
// `launch.agent` (launcher.ts), and agents start other sessions with it (entrypoints/spawn-agent.ts).
// The session starts in a Claude profile (core/profiles.ts spawnEnv): the one the board asks for,
// the one named with --profile, or the profile of the agent that runs it. When that cannot be
// sure, it refuses before herdr opens, renames or types anything; with --pane, herdr's `pane get`
// is asked first, as the terminal the pane holds decides whether it is in the profile.
//
// --resume brings back a session that ended (the board's archive, services/archive.ts): Claude
// resumes it by its id, in the folder it ran in, and it keeps the name it had, so no /rename is
// typed. An agent's resume runs in the profile whose folder holds its conversation, never in the
// agent's own (resumeProfile); the board's own starts say the profile, as for any start.
//
// --fork starts a new session with a copy of another one's conversation (`--resume <id>
// --fork-session`, with the new session's own --session-id): named and briefed as any start, in
// the profile that holds that conversation, as a resume is; the session it forks is not touched.
//
// The start command may start pi instead of Claude (a profile's `command` of `pi`, or an alias
// for it): herdr says which agent came up in the tab, and the session is named as that agent
// names one (core/pi.ts namingOf: Claude's /rename, pi's /name). pi's session is keyed by its
// file, which herdr reports once pi is up: the profile it is meant for goes on that card. A start
// asked for pi (--agent pi; the board's, when its request picks pi) types `launch.pi` instead.
//
// Once the owner set a secret on this computer (adapters/secret-store.ts), a start typed with
// `launch.claude` (no profile command of its own) goes through `board launch`, which starts Claude
// with the session's secrets in its env for its MCP servers; a profile's own command (an alias)
// calls `board launch` itself, if the owner set it so. Without secrets, the line is as it was.
//
// --agent codex starts Codex CLI (`launch.codex`, default codex) in a tab of its own: a new session
// only, with no Claude profile. Its options go on the command line (--model -> -m's long form, --effort
// -> -c model_reasoning_effort=, --approval -> -a, --sandbox -> -s); without them Codex runs on the
// user's config.toml. When config.json sets `codexHome` the tab gets CODEX_HOME (and --pane is refused:
// a pane keeps the env it has). Codex names the session with /rename (core/codex.ts CODEX_NAMING),
// and has no session id until its first prompt: the card (`modelWant`) is written once the brief went in.
//
// --model starts the session on that model (#380): `--model <id>` after the start command and the
// profile's arguments, Claude's and pi's alike, never written to the profile's settings. Its card
// says so (`modelWant`), so a start with it gets a session id of its own when none was given. A
// resume without it leaves the card as it was: Claude goes on with the model the session last ran.

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { cleanupAgyClone, cloneAgyConversation, probeAgyForkSync } from '../../adapters/agy-fork.ts'
import { createAgyHome, defaultAgyRoot } from '../../adapters/agy-home.ts'
import { readCard, removeCard, writeCard } from '../../adapters/cards.ts'
import { createClaudeHome } from '../../adapters/claude-home.ts'
import { codexStartArgs } from '../../adapters/codex-flags.ts'
import { cachedCodexModels, codexRoot } from '../../adapters/codex-home.ts'
import { trustOwnCodexHooks } from '../../adapters/codex-hooks.ts'
import { asPane, herdr, herdrText, paneProcesses, tabCreateRoot } from '../../adapters/herdr.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { ownerServices } from '../../adapters/owner-services.ts'
import { pause } from '../../adapters/pacing.ts'
import { type MemRow, memoryTable, nothingUnder } from '../../adapters/pane-facts.ts'
import { secretStoreFile } from '../../adapters/paths.ts'
import {
  forgetProfilePane,
  possibleProfilePanes,
  provenProfilePanes,
  recordProfilePane,
} from '../../adapters/profile-panes.ts'
import { type Env, inheritedProfileDir, loadProfiles } from '../../adapters/profiles.ts'
import { boardOnPath } from '../../adapters/resume-report.ts'
import { anySecrets } from '../../adapters/secret-store.ts'
import { cliWakeHerdr } from '../../adapters/wake-herdr.ts'
import { AGY_AGENT } from '../../core/agy.ts'
import { agyForkArgs, MIN_AGY_FORK_VERSION_TEXT } from '../../core/agy-fork.ts'
import { isSidebarPane } from '../../core/board-pane.ts'
import { laneFor } from '../../core/categories.ts'
import { CODEX_AGENT, CODEX_NAMING, codexHooksReview, codexInputReady, codexPromptAt } from '../../core/codex.ts'
import { COMPACT_WINDOW_ENV, compactWindowTokens } from '../../core/compact.ts'
import { codexChoiceDialog, codexHooksMenu, codexUpdateDialog } from '../../core/dialogs/codex-input.ts'
import { importsDialog, keyTowardYes, ownImports, trustFor } from '../../core/dialogs/trust.ts'
import { t } from '../../core/lang.ts'
import { CLAUDE_AGENT } from '../../core/launch/agents.ts'
import { modelArgs } from '../../core/launch/model.ts'
import { sameDir, slugName, ticketSlugName, uniqueSlug } from '../../core/launch/names.ts'
import {
  choosesSession,
  profileCommand,
  promptHint,
  type SpawnOptions,
  shellLine,
  stillTyped,
} from '../../core/launch/spawn-args.ts'
import { forkCard } from '../../core/links.ts'
import { isOwnerServiceKey, ownerServiceBy } from '../../core/owner-services.ts'
import { CLAUDE_NAMING, isPiSessionFile, type Naming, namingOf, PI_AGENT } from '../../core/pi.ts'
import {
  DEFAULT_PROFILE,
  defaultProfileDir,
  envRejected,
  type Profile,
  type SpawnEnv,
  spawnEnv,
} from '../../core/profiles.ts'
import { reportSeq, SESSION_ID, sessionReportArgs } from '../../core/resume.ts'
import { scrub } from '../../core/secrets.ts'
import { subId } from '../../core/sub-lanes.ts'
import type { Card, Category } from '../../core/types.ts'
import type { ResumeLarge } from '../../core/wake/config.ts'
import { agyCallerOf, codexCallerOf } from '../own-session.ts'
import { largeResume } from '../wake/resume-large.ts'
import type { projectFolders } from './project-folders.ts'
import { renameLeft, screenNow } from './prompt.ts'

/** A folder as given, absolute: ~ is the home folder, a relative one is from here. */
export function absoluteDir(p: string): string {
  const s = String(p)
    .trim()
    .replace(/^["']|["']$/g, '')
  return resolve(/^~([\\/]|$)/.test(s) ? homedir() + s.slice(1) : s)
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
const stalled = (err: unknown): boolean => isRecord(err) && /agent_prompt_stalled/.test(`${err.code} ${err.message}`)
const screen = (pane: string): Promise<string> =>
  herdrText(['pane', 'read', pane, '--source', 'visible'], 5000).catch(() => '')
const stringAt = (value: unknown, key: string): string | null =>
  isRecord(value) && typeof value[key] === 'string' ? value[key] : null

/**
 * --trust: Yes on Claude's trust dialog for `cwd` or its repository,
 * or external imports dialog for the user's own files, or Antigravity's folder-trust dialog for
 * `cwd` (#648). The cursor moves one key at a time as the screen shows it. True when Enter went on
 * Yes; false leaves the dialog to the user.
 */
async function answerStartup(
  pane: string,
  cwd: string,
  home: string,
  claudeDirs: readonly string[],
  kind: string,
): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    const shown = await screen(pane)
    const trust = trustFor(shown, kind, cwd, home)
    const imports = kind === AGY_AGENT ? null : importsDialog(shown)
    const key = keyTowardYes(trust ?? (ownImports(imports, claudeDirs, home) ? imports : null))
    if (key === null) return false
    if (key === '') {
      await herdr(['pane', 'send-keys', pane, 'enter'])
      await pause(1500)
      return true
    }
    await herdr(['pane', 'send-keys', pane, key])
    await pause(300)
  }
  return false
}

/** A pane as `herdr pane get` says: its agent, its status, its tab, the terminal it holds and its agent's session. */
export async function paneInfo(pane: string, timeoutMs?: number) {
  const answer = await herdr(['pane', 'get', pane], timeoutMs)
  const p = isRecord(answer) ? answer.pane : null
  return {
    agent: stringAt(p, 'agent'),
    status: stringAt(p, 'agent_status'),
    tab: stringAt(p, 'tab_id'),
    terminal: stringAt(p, 'terminal_id'),
    cwd: stringAt(p, 'cwd'),
    session: stringAt(isRecord(p) ? p.agent_session : null, 'value'),
  }
}

/**
 * Closes a new tab (or pane) on a Codex trust error or if Windows startup failed before any
 * agent came up (#888). Checks the agent, terminal id, foreground and, when supplied, the
 * process table. Returns the last 10 non-empty screen lines, or null when left open.
 */
async function cleanupEmptySpawnTab(
  created: {
    pane: string
    terminal: string | null
    workspace: string
  },
  processTable: (() => Promise<readonly MemRow[] | null>) | null,
  platform: string = process.platform,
): Promise<string | null> {
  const cur = await paneInfo(created.pane, 5000).catch(() => null)
  if (!cur || cur.agent) return null
  if (created.terminal && cur.terminal && cur.terminal !== created.terminal) return null
  const procs = await paneProcesses(created.pane, 5000).catch(() => null)
  if (!procs || procs.foreground.some(pr => pr.pid !== procs.shell)) return null
  if (processTable) {
    const rows = await processTable().catch(() => null)
    if (!rows || nothingUnder(rows, procs.shell) !== true) return null
  }
  const rawScreen = await screen(created.pane).catch(() => '')
  const tail = rawScreen
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(Boolean)
    .slice(-10)
    .join('\n')
  let closeTab = false
  if (cur.tab && created.workspace) {
    const answer = await herdr(['pane', 'list', '--workspace', created.workspace], 5000).catch(() => null)
    const raw = isRecord(answer) && Array.isArray(answer.panes) ? answer.panes : []
    const inTab = raw
      .map(asPane)
      .filter((x): x is NonNullable<ReturnType<typeof asPane>> => !!x && x.tab_id === cur.tab)
    if (
      inTab.some(x => x.pane_id === created.pane) &&
      inTab.every(x => x.pane_id === created.pane || isSidebarPane(x, platform))
    )
      closeTab = true
  }
  await herdr(closeTab && cur.tab ? ['tab', 'close', cur.tab] : ['pane', 'close', created.pane]).catch(() => {})
  forgetProfilePane(created.pane)
  return tail
}

/** Type a line into the agent's prompt; a leading dash would read as an option to herdr. */
const prompt = (pane: string, text: string) => herdr(['agent', 'prompt', pane, /^-/.test(text) ? ` ${text}` : text])

/** herdr's own name for targeting: [a-z][a-z0-9_-]{0,31}, not one another agent has. */
async function nameInHerdr(pane: string, name: string, ticketNames: boolean): Promise<string> {
  try {
    const answer = await herdr(['agent', 'list'])
    const agents = isRecord(answer) && Array.isArray(answer.agents) ? answer.agents : []
    const others = agents.filter(a => stringAt(a, 'pane_id') !== pane)
    const taken = others.map(a => stringAt(a, 'name')).filter((n): n is string => !!n)
    const agent = uniqueSlug(ticketNames ? ticketSlugName(name) : slugName(name), new Set(taken))
    await herdr(['agent', 'rename', pane, agent])
    return agent
  } catch {
    return pane
  }
}

/** Why spawn-agent does not start in the profile spawnEnv refused. */
export function profileRefusal(target: Extract<SpawnEnv, { ok: false }>): string {
  if (target.error === 'missing') return `no profile "${target.detail}": see the board's Settings → Profiles`
  if (target.error === 'hidden') return `the profile "${target.detail}" is hidden: show it on the board first`
  if (target.error === 'unlisted')
    return `--config-dir ${target.detail} is not the folder of a profile the board knows: see the board's Settings → Profiles`
  return `this session's Claude folder ${target.detail} is not a profile the board knows: pass --profile <id>`
}

type Start = { configDir: string | null; profile: Profile | null }

/** What the profile of a start is decided from: the board's profiles, the agent's env, the home and session folders. */
type StartFacts = { profiles: readonly Profile[]; env: Env; home: string; cwd: string }

/**
 * The profile an agent's resume (--resume without --config-dir or --keep-env) is in: the one whose
 * folder holds the session's conversation (Claude writes it only into the folder it runs with, and
 * resumes it only there). With --profile, that profile as spawnEnv takes it, and it must hold the
 * conversation; without, the one listed profile that does, hidden or not. Never the agent's own
 * folder nor herdr's env: none, or more than one, is refused (throws with the reason).
 */
function resumeProfile(o: SpawnOptions, session: string, { profiles, env, home, cwd }: StartFacts): SpawnEnv {
  const holds = (p: Profile): boolean => !!createClaudeHome(p.dir).transcriptPath(session, cwd)
  if (o.profile !== undefined) {
    const target = spawnEnv(o, inheritedProfileDir(env, home), profiles, home)
    if (target.ok && target.profile && !holds(target.profile))
      throw new Error(t('spawn.err.resumeProfile', { session, profile: target.profile.id }))
    return target
  }
  const holders = profiles.filter(holds)
  if (holders.length > 1)
    throw new Error(t('spawn.err.resumeMany', { session, profiles: holders.map(p => p.id).join(', ') }))
  const own = holders[0]
  if (!own)
    throw new Error(o.fork ? t('fork.err.noTranscript', { session }) : t('archive.err.noTranscript', { name: o.name }))
  // As for --profile: herdr's env is taken to be the default profile's, so that one leaves it alone.
  return { ok: true, configDir: sameDir(own.dir, defaultProfileDir(home)) ? null : own.dir, profile: own }
}

/**
 * The profile the start is in and CLAUDE_CONFIG_DIR for its tab (null: herdr's env); throws with
 * the reason it is refused. A folder to set must be there and named in full: a relative one would
 * be another folder in the tab. A --pane that needs the folder set and is not even recorded in
 * that profile is refused here too; the rest of its check needs herdr (paneCheck).
 */
function startProfile(o: SpawnOptions, facts: StartFacts): Start {
  const { profiles, env, home } = facts
  // The board's own starts (--config-dir, --keep-env) say the profile, of a resume too.
  const boards = o.keepEnv || o.configDir !== undefined
  // A Claude resume and fork go on from a conversation: in the profile that holds it.
  // Antigravity sessions do not live in Claude profile folders.
  const from = o.agent === AGY_AGENT ? undefined : (o.resume ?? o.fork)
  const target =
    from && !boards ? resumeProfile(o, from, facts) : spawnEnv(o, inheritedProfileDir(env, home), profiles, home)
  if (!target.ok) throw new Error(profileRefusal(target))
  const start: Start = { configDir: target.configDir, profile: target.profile }
  const { configDir } = start
  if (configDir !== null && (!isAbsolute(configDir) || !isFolder(configDir)))
    throw new Error(`the profile folder ${configDir} is not there`)
  // A pane that could not even be in this profile is not proven in it once herdr says its terminal.
  if (o.pane && configDir !== null)
    paneCheck(o.pane, possibleProfilePanes(new Map([[o.pane, null]])).get(o.pane), start)
  return start
}

/**
 * A pane given with --pane keeps the env it was opened with (`opened`: the profile its record
 * gives, undefined when none does). A start that sets the folder takes only a pane opened in that
 * profile (`opened` from provenProfilePanes); one that leaves the env alone never takes a pane
 * that could have been opened in another profile (from possibleProfilePanes), where Claude would
 * run in that one. Throws with the reason.
 */
function paneCheck(pane: string, opened: string | undefined, { configDir, profile }: Start): void {
  const setsFolder = configDir !== null
  const fits = setsFolder ? !!profile && opened === profile.id : opened === undefined || opened === profile?.id
  if (fits) return
  const wanted = profile?.id ?? configDir
  throw new Error(
    wanted
      ? `--pane ${pane} was not opened in profile ${wanted}: leave out --pane to get a new tab`
      : `--pane ${pane} was opened in profile ${opened}: leave out --pane to get a new tab`,
  )
}

export interface SpawnResult {
  pane: string
  session: string | null
  name: string
  agent: string
  /** The kind of agent that came up: 'claude', or 'pi' when the start command started pi. */
  kind: string
}

// A card the start wrote before it knew the agent, with nothing on it but what a start writes.
const START_ONLY = [
  'key',
  'spawnName',
  'category',
  'subLane',
  'updatedAt',
  'profileWant',
  'modelWant',
  'forkOf',
  'forkAt',
  'parent',
  'serviceStartBy',
]

/** The session (or pane-<id>) that ran spawn-agent from its own environment, else ''. */
function callerParent(env: Env): string {
  if (codexCallerOf(env, readCard)) return env.CODEX_THREAD_ID ?? ''
  if (agyCallerOf(env, readCard)) return env.ANTIGRAVITY_CONVERSATION_ID ?? ''
  if (env.CLAUDE_CODE_SESSION_ID) return env.CLAUDE_CODE_SESSION_ID
  if (env.HERDR_PANE_ID) return `pane-${env.HERDR_PANE_ID}`
  return ''
}

/**
 * pi's session is keyed by its file and Antigravity's by its own conversation id, not by the id
 * the start gave it: the lane, profile and model from the start go on that card, and the card
 * written under the start id goes when it holds nothing else.
 */
function moveStartCard(
  carded: string,
  target: string,
  profile: string | undefined,
  model: string | undefined,
  forceCategory = false,
  spawnName?: string,
  bareLane = false,
): void {
  const prior = readCard(carded)
  const category = typeof prior?.category === 'string' && prior.category ? prior.category : undefined
  // Its sub-lane goes with its lane (#1251); a bare --lane while sub-lanes are on (`bareLane`) is the
  // lane itself, so one the card had goes.
  const subLane =
    category && typeof prior?.subLane === 'string' && prior.subLane ? prior.subLane : bareLane ? '' : undefined
  const profileWant =
    profile ?? (typeof prior?.profileWant === 'string' && prior.profileWant ? prior.profileWant : undefined)
  const modelWant = model ?? (typeof prior?.modelWant === 'string' && prior.modelWant ? prior.modelWant : undefined)
  const parent = typeof prior?.parent === 'string' && prior.parent ? prior.parent : undefined
  const priorName = typeof prior?.name === 'string' && prior.name ? prior.name : undefined
  const priorSpawn = typeof prior?.spawnName === 'string' && prior.spawnName ? prior.spawnName : undefined
  const carriedSpawn = priorSpawn ?? spawnName
  const existing = readCard(target)
  const priorAt = typeof prior?.updatedAt === 'number' ? prior.updatedAt : 0
  const existingAt = typeof existing?.updatedAt === 'number' ? existing.updatedAt : 0
  const writeUserName = !!priorName && (!existing?.name || priorAt >= existingAt)
  const patch = {
    ...(writeUserName && { name: priorName }),
    ...(carriedSpawn && !existing?.spawnName && { spawnName: carriedSpawn }),
    ...(category && (forceCategory || !existing?.category) && { category, ...(subLane !== undefined && { subLane }) }),
    ...(profileWant && { profileWant }),
    ...(modelWant && { modelWant }),
    ...(parent && !existing?.parent && { parent }),
    ...(prior?.serviceStartBy && { serviceStartBy: prior.serviceStartBy }),
  }
  if (Object.keys(patch).length) writeCard(target, patch)
  const disposable = (k: string): boolean => START_ONLY.includes(k) || k === 'name'
  if (prior && carded !== target && Object.keys(prior).every(disposable)) removeCard(carded)
}

/**
 * Start Claude (`claude`, the command and its arguments) for the options: in a new tab of the
 * workspace (inside herdr the current one), or in `pane`; wait until herdr sees it ready, name it
 * in herdr and in Claude, then type the brief. Throws with the reason when it cannot. The profile
 * comes from the options, else from `env` (the agent's own); `profiles` are the board's (default:
 * config.json's merged with the folders found in `home`). A profile's start command (its
 * `command`) is typed in place of `claude`, the profile's arguments after it. With `agent` pi,
 * `pi` (`launch.pi`, default: pi) is typed instead, without them: they are Claude's. So is
 * `codex` (`launch.codex`) for `agent` codex, with Codex's own options.
 */
export async function spawnAgent(
  o: SpawnOptions,
  {
    claude = ['claude'],
    pi = ['pi'],
    agy = ['agy'],
    codex = ['codex'],
    codexHome = null,
    log = () => {},
    profiles,
    categories,
    subLanes = false,
    callerCwd,
    launcherChild = false,
    onNode = false,
    env = process.env,
    platform = process.platform,
    home = homedir(),
    ticketNames = false,
    nodeEnv,
    compact,
    onAgent,
    processTable,
    folderPolicy,
    resumeLarge,
  }: {
    claude?: string[]
    pi?: string[]
    agy?: string[]
    codex?: string[]
    /** config.json's `codexHome`: CODEX_HOME for a Codex tab; null leaves the env as herdr makes it. */
    codexHome?: string | null
    log?: (text: string) => void
    profiles?: Profile[]
    /** Configured categories from config.json (#903): used to check whether `--cwd` matches a lane. */
    categories?: readonly Category[]
    /** Sub-lanes are on (#1251): the caller's sub-lane goes with its lane, a folder's with the folder's. */
    subLanes?: boolean
    /** config.json `compact`: default CLAUDE_CODE_AUTO_COMPACT_WINDOW when the card has none. */
    compact?: unknown
    /** config.json's `wake.resumeLarge`: the answer to a resumed session's large-session question (#1226). */
    resumeLarge?: ResumeLarge
    /** Tests: the spawning session's folder when its card has no explicit category. */
    callerCwd?: string
    /** True when started by the board's own launcher (the launcher already set the card's lane). */
    launcherChild?: boolean
    /** This computer's board is a node: what waits here shows on its master too (#805). */
    onNode?: boolean
    env?: Env
    home?: string
    /** The setup's ticket convention: 14404 -> case-14404. */
    ticketNames?: boolean
    /** On a node (#507): the variables of a profile's env file, for a new tab beside CLAUDE_CONFIG_DIR. */
    nodeEnv?: (profile: string) => Readonly<Record<string, string>> | null
    /**
     * Told once herdr reports an agent in `pane` (case files, #488): a session runs there from then
     * on, whether or not it gets ready. A start command that never came up as one is never told.
     */
    onAgent?: (pane: string) => void
    platform?: string
    folderPolicy?: ReturnType<typeof projectFolders>
    processTable?: (() => Promise<readonly MemRow[] | null>) | null
  } = {},
): Promise<SpawnResult> {
  const winPlatform = platform ?? process.platform
  const winTable = processTable === undefined ? (winPlatform === 'win32' ? memoryTable : null) : processTable
  const givenCwd = o.cwd.trim() ? absoluteDir(o.cwd) : ''
  const checked = folderPolicy
    ? o.newFolder
      ? await folderPolicy.createProject(givenCwd)
      : await folderPolicy.cwd(givenCwd)
    : null
  if (checked && !checked.ok) throw new Error(checked.why)
  const cwd = checked?.path ?? absoluteDir(o.cwd)
  let isDir = false
  try {
    isDir = statSync(cwd).isDirectory()
  } catch {}
  if (!isDir) throw new Error(`No such folder: ${cwd}`)
  const workspace = o.workspace || env.HERDR_WORKSPACE_ID
  if (!o.pane && !workspace) throw new Error('No herdr workspace: run it inside herdr or pass --workspace')
  const isCodex = o.agent === CODEX_AGENT
  const isAgy = o.agent === AGY_AGENT
  const isAgyFork = isAgy && !!o.fork
  const isClaude = !isCodex && !isAgy && o.agent !== PI_AGENT
  const compactCard = isClaude ? (o.resume ? readCard(o.resume) : o.sessionId ? readCard(o.sessionId) : null) : null
  const compactTokens = isClaude ? compactWindowTokens(compactCard, compact) : null
  // Codex and Antigravity forks have no Claude profile: nothing of the profile's is looked at, the tab's env stays herdr's.
  if (isCodex && o.pane && o.trust)
    throw new Error('--trust with --agent codex needs a new tab: --pane keeps its own CODEX_HOME')
  if (isCodex && o.pane && codexHome)
    throw new Error('--pane keeps the env the pane has, so it cannot get CODEX_HOME: leave out --pane to get a new tab')
  const known = isCodex || isAgyFork ? [] : (profiles ?? loadProfiles({ home }))
  const start: Start =
    isCodex || isAgyFork ? { configDir: null, profile: null } : startProfile(o, { profiles: known, env, home, cwd })
  const { configDir, profile } = start
  // The user's own Claude folders: the profile of the agent that runs it, the default one, and the board's.
  const claudeDirs = [...new Set([inheritedProfileDir(env, home), defaultProfileDir(home), ...known.map(p => p.dir)])]
  const label = o.label?.trim() || o.name
  const text =
    o.briefFile !== undefined
      ? readFileSync(o.briefFile, 'utf8')
          .replace(/^\uFEFF/, '')
          .trim()
      : (o.brief ?? '').trim()
  // The profile's start command, else `claude`; a bad one throws here, before herdr is asked.
  // pi's, agy's and Codex's own commands when asked for.
  const program = isCodex
    ? [...codex]
    : o.agent === 'pi'
      ? [...pi]
      : isAgy
        ? [...agy]
        : [...(profileCommand(profile?.command) ?? claude), ...(profile?.args ?? [])]
  if (isCodex && o.model && o.effort) await checkEffort(o.model, o.effort)
  // A launch.claude/launch.agy that picks its own session (--resume, --continue, --conversation) cannot resume another one.
  if (o.resume && choosesSession(program))
    throw new Error(
      `${isAgy ? 'launch.agy' : 'launch.claude'} picks its own session (${program.join(' ')}), so it cannot resume ${o.resume}`,
    )
  if (o.fork && choosesSession(program))
    throw new Error(
      `${isAgy ? 'launch.agy' : 'launch.claude'} picks its own session (${program.join(' ')}), so it cannot fork ${o.fork}`,
    )
  // Case files (#488): --thread makes the session the thread's assignee by the id it is given.
  if (o.thread && choosesSession(program))
    throw new Error(
      `launch.claude picks its own session (${program.join(' ')}), so --thread cannot tell which session to give ${o.thread}`,
    )
  let agyClonedId: string | undefined
  let agyCloneCreated = false
  if (isAgyFork && o.fork) {
    const agyRoot = defaultAgyRoot(env, home)
    const preCloned = o.sessionId && createAgyHome(agyRoot).conversationDbPath(o.sessionId)
    if (preCloned) {
      agyClonedId = o.sessionId
    } else {
      const support = probeAgyForkSync({ agy: program }, { env, home, platform: winPlatform })
      if (!support.ok) {
        if (support.reason === 'missing') throw new Error(t('fork.err.agyMissing'))
        if (support.reason === 'launcher') throw new Error(t('fork.err.agyLauncher'))
        throw new Error(
          t('fork.err.agyVersion', { version: support.version ?? 'unknown', min: MIN_AGY_FORK_VERSION_TEXT }),
        )
      }
      const cloned = cloneAgyConversation(o.fork, {
        root: agyRoot,
        ...(o.sessionId && { newSessionId: o.sessionId }),
      })
      if (!cloned.ok) {
        if (cloned.code === 'no-db') throw new Error(t('fork.err.noTranscript', { session: o.fork }))
        throw new Error(t('fork.err.agyClone', { session: o.fork, why: cloned.error }))
      }
      agyClonedId = cloned.id
      agyCloneCreated = true
    }
  }
  // A fork is a new session: its id is the one given, else one of its own, so its card is known.
  // So is a start on a model or lane of its own, whose card says so; not one whose line picks its session, and not non-fork agy (no --session-id flag).
  // Codex picks its own id: none is given.
  const boards = o.keepEnv || o.configDir !== undefined
  const isBoardChild = boards || launcherChild
  // While sub-lanes are on (#1251) a folder's lane brings its sub-lane, as a caller's card does.
  const lanes = { categories: categories ?? [], ...(subLanes && { subLanes: true }) }
  const folderLane = categories?.length ? laneFor(lanes, cwd).lane : null
  let callerLane: string | null = null
  let callerSub: string | undefined
  if (!o.lane && !folderLane && !isBoardChild && !o.resume) {
    const caller = callerParent(env)
    if (caller) {
      const card = readCard(caller)
      const cat = card?.category
      if (typeof cat === 'string' && cat.trim()) {
        callerLane = cat.trim().toLowerCase()
        if (subLanes) callerSub = subId(card?.subLane)
      } else if (env.PI_CODING_AGENT && env.HERDR_PANE_ID) {
        const p = await paneInfo(env.HERDR_PANE_ID, 5000).catch(() => null)
        const piCard = p?.session ? readCard(p.session) : undefined
        const piCat = piCard?.category
        if (typeof piCat === 'string' && piCat.trim()) {
          callerLane = piCat.trim().toLowerCase()
          if (subLanes) callerSub = subId(piCard?.subLane)
        }
      }
      if (!callerLane && categories?.length) {
        const there = laneFor(lanes, callerCwd ?? process.cwd())
        callerLane = there.lane
        callerSub = there.sub
      }
    }
  }
  const cardCategory = o.lane ?? (!isBoardChild && !o.resume && !folderLane && callerLane ? callerLane : undefined)
  // Its sub-lane, with the lane it gets: the one --lane names ('' for a bare --lane while sub-lanes are
  // on: the lane itself, so one the card had goes), else the caller's with the caller's lane.
  const cardSub = o.lane ? (subLanes ? (o.subLane ?? '') : undefined) : cardCategory ? callerSub : undefined
  const withSub = cardSub !== undefined ? { subLane: cardSub } : {}
  const ownId =
    !isAgy && !isCodex && (!!o.fork || ((!!o.model || !!cardCategory) && !o.resume && !choosesSession(program)))
  const sessionId = ownId ? (o.sessionId ?? randomUUID()) : isAgy ? agyClonedId : o.sessionId
  // The model goes after the profile's arguments: of two --model, Claude, pi and agy take the last.
  // Codex: the pane's env must reach the session, and no update question may stop it (adapters/codex-flags.ts).
  const line = [
    ...program,
    ...(isCodex ? await codexStartArgs(program) : []),
    ...modelArgs(o.model),
    ...(isCodex ? codexOptions(o) : []),
  ]
  const argv = o.resume
    ? [...line, isAgy ? '--conversation' : '--resume', o.resume]
    : o.fork
      ? isAgy
        ? agyForkArgs(line, String(agyClonedId))
        : [...line, '--resume', o.fork, '--fork-session', '--session-id', String(sessionId)]
      : sessionId && !choosesSession(program)
        ? [...line, '--session-id', sessionId]
        : line
  // With the owner's secrets here, Claude started with `launch.claude` gets them in its env through
  // `board launch`; pi, Codex and agy start as they did.
  const throughBoard =
    o.agent !== 'pi' &&
    !isCodex &&
    !isAgy &&
    profileCommand(profile?.command) === null &&
    existsSync(secretStoreFile()) &&
    anySecrets() &&
    boardOnPath(env)
  const hint = (p: string, arg: string): string => promptHint(p, arg, { platform: winPlatform, env })
  const command = shellLine(throughBoard ? ['board', 'launch', ...argv] : argv, winPlatform === 'win32')

  // The tab is labelled before Claude runs: a launcher may name things after it (a Telegram topic).
  let pane = o.pane
  let codexDir = codexRoot(env, home)
  let createdTab: { pane: string; terminal: string | null; workspace: string } | null = null
  if (pane) {
    const p = await paneInfo(pane)
    if (folderPolicy) {
      const actual = await folderPolicy.cwd(p.cwd)
      if (!actual.ok) throw new Error(actual.why)
      if (actual.path !== cwd)
        throw new Error(`Project folders: pane ${pane} is in "${actual.path}". Open a new pane for "${cwd}".`)
    }
    // Typed into a running agent, the command would go to it as a prompt.
    if (p.agent) throw new Error(`${pane} already runs ${p.agent}: --pane takes a pane at a shell prompt`)
    // herdr gives a pane's id out again after it starts over. Setting the folder takes the pane
    // only when herdr proves it holds the terminal it was recorded with; leaving the env alone
    // refuses it unless herdr proves it holds another one.
    const live = new Map([[pane, p.terminal]])
    const opened = configDir !== null ? provenProfilePanes(live) : possibleProfilePanes(live)
    paneCheck(pane, opened.get(pane), start)
    if (p.tab) await herdr(['tab', 'rename', p.tab, label]).catch(() => {})
  } else {
    let opened: Awaited<ReturnType<typeof tabCreateRoot>>
    const own: Record<string, string> = {}
    if (configDir !== null) own.CLAUDE_CONFIG_DIR = configDir
    else if (isCodex && codexHome) own.CODEX_HOME = codexHome
    if (compactTokens !== null) own[COMPACT_WINDOW_ENV] = String(compactTokens)
    // On a node, the env file's variables beside it; a pane given with --pane keeps the env it has.
    const vars = nodeEnv?.(profile?.id ?? DEFAULT_PROFILE)
    if (isCodex && o.trust) {
      const configured = codexHome || env.CODEX_HOME
      if (configured) own.CODEX_HOME = configured
    }
    const tabEnv = vars && Object.keys(vars).length ? { ...vars, ...own } : Object.keys(own).length ? own : undefined
    codexDir = tabEnv?.CODEX_HOME || codexDir
    try {
      opened = await tabCreateRoot(workspace ?? '', cwd, label, tabEnv)
    } catch (err) {
      if (isCodex && own.CODEX_HOME && envRejected(err))
        throw new Error(
          'herdr cannot set CODEX_HOME for the new tab (--env needs herdr 0.9.5 or newer): nothing was started',
        )
      if (configDir !== null && envRejected(err))
        throw new Error(
          'herdr cannot set CLAUDE_CONFIG_DIR for the new tab (--env needs herdr 0.9.5 or newer): nothing was started',
        )
      if (configDir === null && !(isCodex && codexHome) && compactTokens !== null && envRejected(err)) {
        log('herdr does not take --env; starting without CLAUDE_CODE_AUTO_COMPACT_WINDOW')
        opened = await tabCreateRoot(workspace ?? '', cwd, label, vars && Object.keys(vars).length ? vars : undefined)
      } else {
        // herdr's words may quote an --env argument: none of the env file's values goes on.
        const values = Object.values(vars ?? {}).filter(Boolean)
        if (values.length && err instanceof Error) err.message = scrub(err.message, values)
        throw err
      }
    }
    pane = opened.pane
    createdTab = { pane: opened.pane, terminal: opened.terminal, workspace: workspace ?? '' }
    // Before Claude runs: a pane the board cannot tell was opened in the profile is never woken
    // there, and the record of an earlier pane of this id (herdr started over) is not this one's.
    if (configDir !== null && profile) recordProfilePane(pane, profile.id, opened.terminal)
    else forgetProfilePane(pane)
    if (isCodex && o.trust) {
      try {
        const { trustCodexProject } = await import('../../adapters/mcp-register.ts')
        await trustCodexProject(cwd, tabEnv?.CODEX_HOME || join(home, '.codex'))
      } catch (err) {
        // No pane run yet. Check the terminal and foreground before closing the new shell.
        await cleanupEmptySpawnTab(createdTab, null, winPlatform).catch(() => null)
        throw err
      }
    }
  }
  // The profile it is meant to be in, for the board to check against the one its hooks report: a
  // start that leaves the env as herdr makes it too, as herdr's env may point elsewhere; a resume too.
  const parent = !boards && !o.resume && !o.fork ? callerParent(env) : ''
  const service = isOwnerServiceKey(parent) ? ownerServices().find(s => s.key === parent) : undefined
  const by = service && ownerServiceBy(service.name)
  const carded = sessionId ?? o.sessionId ?? o.resume
  const cardName = !o.resume && o.name.trim() ? o.name.trim() : undefined
  // A fork's card says whose fork it is, and since when: its copied lines are older (core/links.ts).
  // The model and lane it starts with, when asked for or inherited; and the caller that started it, if any.
  const writeCategory =
    cardCategory && (o.lane || (carded ? !readCard(carded)?.category : false)) ? cardCategory : undefined
  const writeSpawnName = cardName && (carded ? !readCard(carded)?.spawnName : false) ? cardName : undefined
  if (carded && (writeSpawnName || profile || o.model || parent || writeCategory || o.fork))
    writeCard(carded, {
      ...(writeSpawnName && { spawnName: writeSpawnName }),
      ...(writeCategory && { category: writeCategory, ...withSub }),
      ...(profile && { profileWant: profile.id }),
      ...(o.model && { modelWant: o.model }),
      ...(o.fork && forkCard(o.fork)),
      ...(parent && { parent }),
      ...(by && { serviceStartBy: by }),
    })
  if (isCodex) trustOwnCodexHooks(codexDir, log)
  let ready = false
  let naming: Naming = isCodex ? CODEX_NAMING : CLAUDE_NAMING
  let kind = 'claude'
  let session: string | null = null
  let seen = false
  try {
    await herdr(['pane', 'run', pane, command])

    let deadline = Date.now() + o.timeoutSec * 1000
    let answered = 0
    let idleUnconfirmed = false
    let unread = false
    // A resumed or forked Claude may ask how to resume a large session (#1226).
    const large =
      o.resume || o.fork ? largeResume(cliWakeHerdr, pane, { resumeLarge, name: o.name, now: Date.now }) : null
    // The agent that came up (herdr says): Claude, or pi for a start command that starts it; for
    // --agent codex, Codex and nothing else.
    while (Date.now() < deadline) {
      await pause(1500)
      idleUnconfirmed = false
      unread = false
      let p: Awaited<ReturnType<typeof paneInfo>>
      try {
        p = await paneInfo(pane, 10_000)
      } catch (err) {
        if (/not.?found|no such/i.test(messageOf(err)))
          throw new Error(
            `The tab of ${pane} was closed before ${isCodex ? 'Codex' : isAgy ? 'Antigravity' : 'Claude'} got ready`,
          )
        continue
      }
      const own = isCodex ? (p.agent === CODEX_AGENT ? CODEX_NAMING : null) : namingOf(p.agent)
      if (!own || !p.agent) continue
      if (!seen) {
        seen = true
        onAgent?.(pane)
      }
      naming = own
      kind = p.agent
      session = p.session
      const held = p.agent === CLAUDE_AGENT ? await large?.step(p.status ?? undefined) : null
      if (typeof held === 'number') {
        deadline = Math.max(deadline, held)
        continue
      }
      if (held === 'waiting') {
        idleUnconfirmed = true
        continue
      }
      // herdr could not show the screen (#1433): nothing is known of it, looked at again.
      if (held === 'unread') {
        unread = true
        continue
      }
      if (held === 'blocked') {
        const after = o.resume
          ? text
            ? `send the brief: ${hint(pane, '<brief>')}`
            : 'the session will resume there'
          : `${hint(pane, `/rename ${o.name}`)} and send the brief`
        throw new Error(
          `Claude in ${pane} waits for the large-session resume dialog. Answer it in that tab, then ${after}.`,
        )
      }
      // Codex: herdr calls it idle while its hooks still run and the input takes nothing yet, and a
      // hooks-review screen is no idle either. Only the field on screen counts.
      const shown = isCodex ? await screen(pane) : ''
      if (isCodex && codexHooksReview(shown)) {
        // The question at startup, or the list its first answer opens.
        const how = codexHooksMenu(shown) ? 'Trust all and continue, or Review hooks to see them' : 't, then esc'
        throw new Error(
          `Codex in ${pane} waits for its hooks to be trusted. Trust them in that tab (${how}), then: ${hint(pane, naming.command(o.name))} and send the brief.`,
        )
      }
      if ((p.status === 'idle' || p.status === 'done') && (!isCodex || codexInputReady(shown))) {
        ready = true
        break
      }
      if (p.status === 'blocked') {
        if (!isCodex && o.trust && answered < 4 && (await answerStartup(pane, cwd, home, claudeDirs, kind))) {
          answered++
          continue
        }
        // On a node its card asks about that dialog here and on the master (#805): under the name asked for,
        // which the board gives its session once it has an id (launches.ts moveAskedNames).
        if (onNode && !isBoardChild && kind === CLAUDE_AGENT && cardName && !p.session && p.terminal)
          if (trustFor(await screen(pane), kind, cwd, home))
            writeCard(`pane-${pane}`, { spawnName: cardName, spawnTerminal: p.terminal })
        throw new Error(
          isCodex
            ? `Codex in ${pane} waits for a dialog (${codexUpdateDialog(shown) ? 'its update question: Esc skips it' : 'folder trust?'}). Answer it in that tab, then: ${hint(pane, naming.command(o.name))} and send the brief.`
            : kind === PI_AGENT || kind === AGY_AGENT
              ? `${naming.title} in ${pane} waits for a dialog. Answer it in that tab, then: ${hint(pane, naming.command(o.name))} and send the brief.`
              : `Claude in ${pane} waits for a dialog (folder trust?). Answer it in that tab, then: ${hint(pane, `/rename ${o.name}`)} and send the brief.`,
        )
      }
    }
    if (!ready && idleUnconfirmed) ready = true
    if (!ready)
      throw new Error(
        `${isCodex ? 'Codex' : isAgy ? 'Antigravity' : 'Claude'} did not get ready in ${pane} within ${o.timeoutSec} s${unread ? ': herdr could not show its screen' : ''}`,
      )
  } catch (err) {
    if (agyCloneCreated && agyClonedId && !seen) cleanupAgyClone(defaultAgyRoot(env, home), agyClonedId)
    if (winPlatform === 'win32' && createdTab && !seen) {
      const tail = await cleanupEmptySpawnTab(createdTab, winTable, winPlatform).catch(() => null)
      if (tail && err instanceof Error) err.message = `${err.message}\nLast terminal output:\n${tail}`
    }
    throw err
  }
  const knownSession =
    kind === 'claude'
      ? o.resume
        ? o.resume
        : o.fork
          ? sessionId
          : sessionId && !choosesSession(program)
            ? sessionId
            : undefined
      : undefined
  if (knownSession && SESSION_ID.test(knownSession) && !session) {
    try {
      await herdrText(sessionReportArgs(pane, knownSession, reportSeq()), 5000)
      session = knownSession
    } catch {}
  }
  if (kind === PI_AGENT && carded && isPiSessionFile(session))
    moveStartCard(carded, session, profile?.id, o.model, !!o.lane, cardName, subLanes && !!o.lane)
  // agy has no pre-assigned --session-id: move the start card's name, lane, profile and model
  // onto its conversation card once ready so the Board shows the requested --name even if native
  // /rename fails or lags (#1248); intentional Board renames still overwrite card.name.
  if (kind === AGY_AGENT && session) {
    if (!o.resume && carded && carded !== session)
      moveStartCard(carded, session, profile?.id, o.model, !!o.lane, cardName, subLanes && !!o.lane)
    else if (!o.resume && (cardName || o.model || cardCategory)) {
      const existing = readCard(session)
      const cat = cardCategory && (o.lane || !existing?.category) ? cardCategory : undefined
      const writeSpawn = cardName && !existing?.spawnName ? cardName : undefined
      if (writeSpawn || o.model || cat)
        writeCard(session, {
          ...(writeSpawn && { spawnName: writeSpawn }),
          ...(o.model && { modelWant: o.model }),
          ...(cat && { category: cat, ...withSub }),
        })
    } else if (o.resume && o.lane) writeCard(session, { category: o.lane, ...withSub })
  }
  if (parent || cardCategory || cardName) {
    const finalKey = session || `pane-${pane}`
    if (finalKey !== carded) {
      const existing = readCard(finalKey)
      const writeSpawn = cardName && (!!session || (isCodex && !text)) && !existing?.spawnName ? cardName : undefined
      const patch: Partial<Card> = {
        ...(writeSpawn && { spawnName: writeSpawn }),
        ...(parent && (!existing?.parent || by) && { parent, ...(by && { serviceStartBy: by }) }),
        ...(cardCategory &&
          !(isCodex && text) &&
          (o.lane || !existing?.category) && { category: cardCategory, ...withSub }),
      }
      if (Object.keys(patch).length) writeCard(finalKey, patch)
    }
  }

  const agent = await nameInHerdr(pane, o.name, ticketNames)

  // Check for a startup dialog (e.g. Claude Code Mode, Codex model chooser) BEFORE sending /rename
  // or the brief, so zero input is typed into an open dialog (#1252).
  if (!o.resume && kind === 'claude') {
    const shown = await screenNow(pane)
    if (shown?.kind === 'dialog')
      throw new Error(`Claude in ${pane} waits for a dialog. Answer it in that tab, then: ${hint(pane, '<brief>')}`)
  }
  if (!o.resume && isCodex) {
    const codexScreen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 5000).catch(() => '')
    if (codexScreen && codexChoiceDialog(codexScreen))
      throw new Error(`Codex in ${pane} waits for a dialog. Answer it in that tab, then: ${hint(pane, '<brief>')}`)
  }

  // /rename runs locally, no turn: herdr never sees it working and calls the prompt stalled. The
  // name is cosmetic and Claude runs by now: no failure for it, or a retry would start a second one.
  // A resumed session keeps the name it had.
  let renamed = false
  if (!o.resume) {
    const line = naming.command(o.name)
    try {
      await prompt(pane, line)
    } catch (err) {
      if (!stalled(err)) log(`${line.split(' ')[0]} in ${pane}: ${messageOf(err)}`)
    }
    const named = naming.doneFor?.(o.name) ?? naming.done
    for (let i = 0; i < 10 && !renamed; i++) {
      await pause(500)
      const shown = await screen(pane)
      if (named.test(shown)) renamed = true
      // pi/agy's first Enter on a slash command with an argument can take its completion instead:
      // the line still in the editor gets one more.
      if ((kind === PI_AGENT || kind === AGY_AGENT) && i === 1 && stillTyped(shown, line))
        await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
      // Claude can drop it at a slow start (#479): its line still in the box gets one more too.
      if (kind === 'claude' && (i === 1 || i === 5) && stillTyped(shown, line) && (await renameLeft(pane, line)))
        await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
    }
    // Codex can drop what arrives before its input takes it: typed again, a few times (a name twice is harmless).
    for (let again = 0; isCodex && !renamed && again < 2; again++) {
      const shown = await screen(pane)
      if (codexPromptAt(shown, line) === 'typed') await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
      else await prompt(pane, line).catch(() => {})
      for (let i = 0; i < 6 && !renamed; i++) {
        await pause(500)
        renamed = named.test(await screen(pane))
      }
    }
    if (isCodex && !renamed)
      throw new Error(
        `The name did not reach Codex in ${pane} (it runs). Send it by hand: ${hint(pane, line)}, then the brief: ${hint(pane, '<brief>')}`,
      )
  }

  // A brief typed into a box that still holds text goes with it as one: after a /rename Claude did
  // not take, the name would eat the brief (#479). It is not typed then; the session runs, so this
  // fails as "did not reach", which the board does not retry. Asked only when no rename showed; a
  // box herdr cannot show (null) holds nothing as far as this goes: the brief goes as before.
  // A dialog in its place (one Claude drew after herdr called it ready, #602) stops the start as a
  // dialog does before it: the board waits for it to be answered and sends the brief then.
  if (text && !o.resume && !renamed && kind === 'claude') {
    const shown = await screenNow(pane)
    if (shown?.kind === 'dialog')
      throw new Error(`Claude in ${pane} waits for a dialog. Answer it in that tab, then: ${hint(pane, '<brief>')}`)
    const left = shown?.draft
    if (left)
      throw new Error(
        `The brief did not reach Claude in ${pane}: its input box still holds "${left.length > 60 ? `${left.slice(0, 59)}…` : left}". Clear it there, then: ${hint(pane, '<brief>')}`,
      )
  }

  // Right after a slash command Claude can drop typed text, and a short turn can end before herdr
  // sees it working: both read as "agent_prompt_stalled". Text still on screen (or a pasted-text
  // chip) gets an Enter; text that vanished is typed again.
  if (text && !o.resume && isCodex) {
    const codexScreen = await herdrText(['agent', 'read', pane, '--source', 'visible', '--ansi'], 5000).catch(() => '')
    if (codexScreen && codexChoiceDialog(codexScreen))
      throw new Error(`Codex in ${pane} waits for a dialog. Answer it in that tab, then: ${hint(pane, '<brief>')}`)
  }
  if (text && isCodex) await codexBrief(pane, text, hint)
  else if (text) {
    let sent = false
    for (let i = 1; i <= 3 && !sent; i++) {
      await pause(800)
      try {
        await prompt(pane, text)
        sent = true
      } catch (err) {
        // "brief did not reach" tells the board the session runs: no retry that starts another.
        if (!stalled(err))
          throw new Error(
            `The brief did not reach ${naming.title} in ${pane}: ${messageOf(err)}. Send it by hand: ${hint(pane, '<brief>')}`,
          )
        if (stillTyped(await screen(pane), text)) {
          await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
          sent = true
        }
      }
    }
    if (!sent)
      throw new Error(`The brief did not reach ${naming.title} in ${pane}. Send it by hand: ${hint(pane, '<brief>')}`)
  }
  if (isCodex && (cardName || o.model || cardCategory) && text)
    await cardCodex(pane, o.model, cardCategory, !!o.lane, cardName, cardSub)
  return { pane, name: o.name, agent, kind, session }
}

/**
 * The brief for Codex, and proof it arrived: in the conversation with the field empty again, or
 * Codex at work. Typed but not taken gets Enter; dropped gets typed again (twice at most). Nothing
 * that shows it arrived is ever sent a second time.
 */
async function codexBrief(pane: string, text: string, hint: (p: string, arg: string) => string): Promise<void> {
  const where = async (): Promise<'typed' | 'sent' | 'missing'> => {
    const p = await paneInfo(pane, 5000).catch(() => null)
    if (p && (p.status === 'working' || p.status === 'blocked')) return 'sent'
    const at = codexPromptAt(await screen(pane), text)
    return at === 'missing' && p?.status === 'done' ? 'sent' : at
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    await pause(800)
    try {
      await prompt(pane, text)
    } catch (err) {
      if (!stalled(err))
        throw new Error(
          `The brief did not reach Codex in ${pane}: ${messageOf(err)}. Send it by hand: ${hint(pane, '<brief>')}`,
        )
    }
    for (let i = 0; i < 10; i++) {
      await pause(500)
      const at = await where()
      if (at === 'sent') return
      if (at === 'typed' && i % 4 === 3) await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
      if (at === 'missing' && i >= 4) break
    }
    // Typed and still not taken after the Enters: sending it again would put it there twice.
    if ((await where()) !== 'missing') {
      await herdr(['pane', 'send-keys', pane, 'enter']).catch(() => {})
      await pause(800)
      if ((await where()) === 'sent') return
      break
    }
  }
  throw new Error(`The brief did not reach Codex in ${pane}. Send it by hand: ${hint(pane, '<brief>')}`)
}

/** Codex's own options for a start: --effort, --approval and --sandbox as its `-c`, `-a` and `-s`. */
function codexOptions(o: SpawnOptions): string[] {
  return [
    // A plain word: -c takes a value that is no TOML as a string, and `"high"` would not type into PowerShell.
    ...(o.effort ? ['-c', `model_reasoning_effort=${o.effort}`] : []),
    ...(o.approval ? ['-a', o.approval] : []),
    ...(o.sandbox ? ['-s', o.sandbox] : []),
  ]
}

/** Check a named model when Codex has populated its cache. On first start Codex checks it. */
async function checkEffort(model: string, effort: string): Promise<void> {
  const models = await cachedCodexModels()
  if (!Object.keys(models).length) return
  const levels = models[model]
  if (!levels) throw new Error(`--effort: Codex's model list has no model ${model}`)
  if (!levels.includes(effort)) throw new Error(`--effort ${effort}: ${model} takes ${levels.join(', ') || 'none'}`)
}

/**
 * The card of a Codex session started on a model of its own: keyed by the id herdr reports, which
 * Codex has only after its first prompt, so after the brief. Never a reason to fail a start that works.
 */
async function cardCodex(
  pane: string,
  model: string | undefined,
  category: string | undefined,
  forceCategory: boolean,
  name?: string,
  subLane?: string,
): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { session } = await paneInfo(pane, 5000).catch(() => ({ session: null }))
    if (session) {
      const existing = readCard(session)
      const cat = category && (forceCategory || !existing?.category) ? category : undefined
      const writeSpawn = name && !existing?.spawnName ? name : undefined
      if (writeSpawn || model || cat)
        writeCard(session, {
          ...(writeSpawn && { spawnName: writeSpawn }),
          ...(model && { modelWant: model }),
          ...(cat && { category: cat, ...(subLane !== undefined && { subLane }) }),
        })
      return
    }
    await pause(500)
  }
}

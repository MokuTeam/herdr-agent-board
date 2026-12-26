// Thin async wrapper over the herdr CLI. HERDR_BIN_PATH hides the socket transport
// (Unix socket or Windows named pipe), so plugins should call herdr through it.

import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAgentStatus } from '../core/board.ts'
import type { PaneProcesses } from '../core/board-pane.ts'
import { CODEX_AGENT, codexRunOf, resumedCodexSession } from '../core/codex.ts'
import type { AgentStatus } from '../core/types.ts'
import { stableWorkdeskSid, workdeskAgent } from '../core/workdesk-topology.ts'
import { isRecord } from './json-store.ts'

/** The herdr CLI to run: HERDR_BIN_PATH (set by herdr or a test sandbox), else `herdr` from PATH. */
export const herdrBin = (env: NodeJS.ProcessEnv = process.env): string => env.HERDR_BIN_PATH || 'herdr'

export class HerdrError extends Error {
  code: string | undefined
  constructor(args: string[], code: string | undefined, message: string) {
    super(`herdr ${args.slice(0, 2).join(' ')}: ${code ? `${code}: ` : ''}${message}`)
    this.code = code
  }
}

/** A herdr token value, e.g. `agent_session: { value: '<claude session id>' }`. */
export interface HerdrToken {
  value?: string | null
  [key: string]: unknown
}

export interface HerdrWorkspace {
  workspace_id: string
  label?: string
  [key: string]: unknown
}

export interface HerdrTab {
  tab_id: string
  workspace_id: string
  label?: string
  [key: string]: unknown
}

export interface HerdrPane {
  pane_id: string
  tab_id?: string
  workspace_id?: string
  /** The agent kind running in the pane ('claude', ...); absent for plain terminals. */
  agent?: string
  agent_status?: string
  agent_session?: HerdrToken | null
  /** herdr's agent name (`herdr agent rename`), present on snapshot `agents` entries. */
  name?: string
  cwd?: string
  label?: string
  terminal_title_stripped?: string
  /** The terminal the pane holds: herdr gives a pane's id out again after it starts over, never a terminal's. */
  terminal_id?: string
  /** A Codex pane with no session: which Codex it is (core/codex.ts codexRunOf, #1342). */
  codex_run?: string
  tokens?: Record<string, unknown>
  [key: string]: unknown
}

/** Native identity as observed in a Herdr pane. Some older snapshots omit provenance fields. */
export function nativeBoardSid(pane: HerdrPane): string | null {
  const session = pane.agent_session
  if (
    !workdeskAgent(pane.agent) ||
    !stableWorkdeskSid(session?.value) ||
    (session.kind !== undefined && session.kind !== 'id') ||
    (session.agent !== undefined && session.agent !== pane.agent) ||
    (session.source !== undefined && session.source !== `herdr:${pane.agent}`)
  )
    return null
  return session.value
}

export interface HerdrSnapshot {
  workspaces: HerdrWorkspace[]
  tabs: HerdrTab[]
  panes: HerdrPane[]
  /** Live agent entries from `herdr api snapshot` (carries `name` from `herdr agent rename`). */
  agents?: HerdrPane[]
  focused_pane_id?: string
  [key: string]: unknown
}

const asString = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The herdr commands that type into a pane or close it, by their first two words; the pane is the third. */
const WRITES = new Map<string, ReadonlySet<string>>([
  ['pane', new Set(['run', 'send-keys', 'send-text', 'close'])],
  ['agent', new Set(['prompt', 'send-keys'])],
])

/**
 * The pane a herdr command types into or closes, or starts an agent in (`agent start --pane`); null
 * for every other command (a read, a rename).
 */
export function paneWritten(args: readonly string[]): string | null {
  if (args[0] === 'agent' && args[1] === 'start') {
    const end = args.indexOf('--')
    const own = end < 0 ? args : args.slice(0, end)
    const at = own.indexOf('--pane')
    return at > 1 ? (own[at + 1] ?? null) : null
  }
  const pane = args[2]
  return pane && WRITES.get(args[0] ?? '')?.has(args[1] ?? '') ? pane : null
}

const INPUT_SOCKET_TTL_MS = 2000
let inputSocketLookup: { key: string; expires: number; endpoint: Promise<string | null> } | undefined

async function inputSocket(env = process.env): Promise<string | null> {
  const { formatSocketEndpoint, locateHerdrSocket } = await import('./herdr-socket.ts')
  const explicit = env.HERDR_SOCKET_PATH?.trim()
  if (explicit) return formatSocketEndpoint(explicit)
  if (env.FAKE_HERDR_STATE) return env.FAKE_HERDR_STATE
  // The executable, named session and configuration can all depend on the spawned process's environment.
  const { createHash } = await import('node:crypto')
  const key = createHash('sha256')
    .update(JSON.stringify([process.cwd(), Object.entries(env).sort(([a], [b]) => a.localeCompare(b))]))
    .digest('hex')
  if (inputSocketLookup?.key === key && inputSocketLookup.expires > performance.now()) return inputSocketLookup.endpoint

  const lookup = {
    key,
    expires: Infinity,
    endpoint: locateHerdrSocket({
      env,
      statusJson: () => exec(['status', '--json'], 3000, env).catch(() => null),
    }),
  }
  inputSocketLookup = lookup
  try {
    const endpoint = await lookup.endpoint
    if (endpoint) lookup.expires = performance.now() + INPUT_SOCKET_TTL_MS
    return endpoint
  } finally {
    if (inputSocketLookup === lookup && lookup.expires === Infinity) inputSocketLookup = undefined
  }
}

/** Send one quiet command only after the pane has had no recent Board input. */
export async function quietPaneInput(pane: string, choose: () => Promise<string[] | null>): Promise<boolean> {
  const guard = await import('./pane-guard.ts')
  if ((await guard.paneHeld(pane)) !== null) return false
  let claim: ReturnType<typeof guard.beginPaneInput>
  try {
    const socket = await inputSocket()
    if (!socket) return false
    claim = guard.beginPaneInput(pane, 60_000, true, socket)
  } catch {
    return false
  }
  if (!claim) return false
  try {
    const args = await choose()
    if (!args || !claim.held()) return false
    await exec(args, 10_000)
    return true
  } finally {
    claim.finish()
  }
}

/** Send one Escape only after the pane has had no recent Board input. */
export const quietEscape = (pane: string, stillSafe: () => Promise<boolean>): Promise<boolean> =>
  quietPaneInput(pane, async () => ((await stillSafe()) ? ['agent', 'send-keys', pane, 'esc'] : null))

/** `env`: herdr's environment instead of this process's. */
function run(args: string[], timeoutMs: number | undefined, env?: NodeJS.ProcessEnv): Promise<string> {
  const pane = paneWritten(args)
  if (pane === null) return exec(args, timeoutMs, env)
  // Nothing is typed into a pane whose session is being moved to the other agent (#1117), but by the
  // move. The guard loads with the first such write: a hook and a read load and look at nothing.
  return import('./pane-guard.ts').then(async guard => {
    const refused = await guard.paneHeld(pane)
    if (refused !== null) throw new HerdrError(args, 'moving', refused)
    if (args[1] !== 'send-keys' && args[1] !== 'send-text' && args[1] !== 'prompt' && args[1] !== 'run')
      return exec(args, timeoutMs, env)
    const socket = await inputSocket(env).catch(() => null)
    if (!socket) return exec(args, timeoutMs, env)
    const claim = guard.beginPaneInput(pane, timeoutMs ?? 30_000, false, socket)
    if (!claim) throw new HerdrError(args, 'busy', 'a dialog cancellation is in progress')
    return exec(args, timeoutMs, env).finally(claim.finish)
  })
}

function exec(args: string[], timeoutMs: number | undefined, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      herdrBin(env),
      args,
      { encoding: 'utf8', timeout: timeoutMs ?? 0, windowsHide: true, maxBuffer: 32 << 20, ...(env && { env }) },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const out = `${asString(stdout)}${asString(stderr)}`.trim()
        let code: string | undefined
        let message = out || err.message
        try {
          const e = (JSON.parse(out) as { error?: { code?: string; message?: string } }).error
          code = e?.code
          message = e?.message ?? message
        } catch {}
        reject(new HerdrError(args, code, message))
      },
    )
  })
}

/** Run a herdr command and return the `result` of its JSON answer (null for commands that print nothing). */
export async function herdr<T = unknown>(args: string[], timeoutMs = 30_000): Promise<T> {
  const out = await run(args, timeoutMs)
  return (out.trim() ? (JSON.parse(out) as { result: T }).result : null) as T
}

/** Run a herdr command that prints plain text (pane read, agent read). */
export function herdrText(args: string[], timeoutMs = 30_000): Promise<string> {
  return run(args, timeoutMs)
}

/** `record` (a copy of herdr's) without those of `keys` whose value is not a string. */
function stringsOnly<T extends Record<string, unknown>>(record: T, keys: readonly string[]): T {
  for (const key of keys) if (key in record && typeof record[key] !== 'string') Reflect.deleteProperty(record, key)
  return record
}

const PANE_STRINGS = [
  'tab_id',
  'workspace_id',
  'agent',
  'agent_status',
  'name',
  'cwd',
  'label',
  'terminal_title_stripped',
  'terminal_id',
]

const DELETED_CWD_SUFFIX = ' (deleted)'

function isExistingDir(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * Linux `/proc/<pid>/cwd` appends ` (deleted)` once a process's folder is unlinked, even after
 * another folder is created at the same path (#1106). Strip that suffix when the recreated folder
 * exists now (and the raw name itself is not a real folder); leave non-Linux and other paths
 * untouched with no filesystem calls.
 */
export function resolveProcessCwd(
  cwd: string,
  opts?: { platform?: NodeJS.Platform; isDir?: (path: string) => boolean },
): string {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'linux' || !cwd.endsWith(DELETED_CWD_SUFFIX)) return cwd
  const stripped = cwd.slice(0, -DELETED_CWD_SUFFIX.length)
  if (!stripped) return cwd
  const isDir = opts?.isDir ?? isExistingDir
  if (isDir(cwd)) return cwd
  return isDir(stripped) ? stripped : cwd
}

/** A pane in herdr's answers as the board reads it (asSnapshot's); null without a `pane_id`. */
export function asPane(v: unknown): HerdrPane | null {
  if (!isRecord(v) || typeof v.pane_id !== 'string') return null
  const pane: HerdrPane = stringsOnly({ ...v, pane_id: v.pane_id }, PANE_STRINGS)
  if (pane.cwd) pane.cwd = resolveProcessCwd(pane.cwd)
  const session = pane.agent_session
  if (isRecord(session))
    pane.agent_session = { ...session, value: typeof session.value === 'string' ? session.value : null }
  else delete pane.agent_session
  if (!isRecord(pane.tokens)) delete pane.tokens
  return pane
}

function asWorkspace(v: unknown): HerdrWorkspace | null {
  if (!isRecord(v) || typeof v.workspace_id !== 'string') return null
  return stringsOnly({ ...v, workspace_id: v.workspace_id }, ['label'])
}

function asTab(v: unknown): HerdrTab | null {
  if (!isRecord(v) || typeof v.tab_id !== 'string' || typeof v.workspace_id !== 'string') return null
  return stringsOnly({ ...v, tab_id: v.tab_id, workspace_id: v.workspace_id }, ['label'])
}

const listOf = <T>(v: unknown, as: (item: unknown) => T | null): T[] =>
  Array.isArray(v) ? v.map(as).filter((item): item is T => item !== null) : []

/**
 * herdr's `api snapshot` answer as the board reads it: its workspaces, tabs and panes that have
 * an id, each field of the type the board takes (others dropped); unknown fields kept.
 */
export function asSnapshot(result: unknown): HerdrSnapshot {
  const snap = isRecord(result) ? result.snapshot : null
  if (!isRecord(snap)) throw new Error('herdr api snapshot: no snapshot in its answer')
  const { agents, ...rest } = snap
  return stringsOnly(
    {
      ...rest,
      workspaces: listOf(snap.workspaces, asWorkspace),
      tabs: listOf(snap.tabs, asTab),
      panes: listOf(snap.panes, asPane),
      ...(Array.isArray(agents) && { agents: listOf(agents, asPane) }),
    },
    ['focused_pane_id'],
  )
}

/** How long what a pane's process said stands before it is asked again. */
const RESUMED_MS = 10_000
type CodexProcess = { session: string | null; run?: string | undefined }
const resumed = new Map<string, { terminal: string; at: number; codex: Promise<CodexProcess> }>()

/**
 * The session id a Codex pane was resumed with (`codex resume <id>`), read from its foreground
 * process's argv: after a resume herdr reports no session for the pane, though the rollout is the
 * same one. And which Codex it is (`run`, codexRunOf). Asked only for a Codex pane herdr gives no
 * session, at most once per RESUMED_MS.
 */
function codexProcess(pane: string, terminal: string, fresh = false): Promise<CodexProcess> {
  const hit = resumed.get(pane)
  if (!fresh && hit && hit.terminal === terminal && Date.now() - hit.at < RESUMED_MS) return hit.codex
  const codex = paneProcesses(pane, 5000)
    .then(procs => ({
      session: procs?.foreground.map(p => resumedCodexSession(p.args)).find(id => id) ?? null,
      run: codexRunOf(terminal, procs?.foreground ?? []),
    }))
    .catch(() => ({ session: null }))
  resumed.set(pane, { terminal, at: Date.now(), codex })
  return codex
}

const RESUMED_SOURCE = 'board:codex-resume'

/** The session a Codex pane has from its command line only (withResumedSession): herdr names none there. */
export const commandLineSession = (pane: Pick<HerdrPane, 'agent_session'>): string | null =>
  pane.agent_session?.source === RESUMED_SOURCE ? (pane.agent_session.value ?? null) : null

/** A Codex pane herdr knows no session of, given the one it was resumed with, else its `codex_run`; every other pane as it is. */
export async function withResumedSession(pane: HerdrPane, fresh = false): Promise<HerdrPane> {
  if (pane.agent !== CODEX_AGENT || pane.agent_session?.value) return pane
  const { session, run } = await codexProcess(pane.pane_id, pane.terminal_id ?? '', fresh)
  if (session) return { ...pane, agent_session: { value: session, source: RESUMED_SOURCE } }
  return run ? { ...pane, codex_run: run } : pane
}

/**
 * Which Codex is in a pane now (codexRunOf), and its session, null before its first prompt; null when none is, or
 * herdr does not say which.
 */
export async function codexIn(pane: string): Promise<{ run: string; session: string | null } | null> {
  try {
    const answer = await herdr(['pane', 'get', pane])
    const now = isRecord(answer) ? asPane(answer.pane) : null
    if (now?.agent !== CODEX_AGENT) return null
    // The processes last: another Codex started there since the session was read is another run.
    const run = codexRunOf(now.terminal_id, (await paneProcesses(pane, 5000))?.foreground ?? [])
    return run ? { run, session: now.agent_session?.value ?? null } : null
  } catch {
    return null
  }
}

export const codexRunIn = async (pane: string): Promise<string | null> => (await codexIn(pane))?.run ?? null

/** Workspaces, tabs, panes and agents in one call; of herdr's `answer` when somebody asked it already. */
export async function snapshot(answer?: unknown): Promise<HerdrSnapshot> {
  const snap = asSnapshot(answer === undefined ? await herdr(['api', 'snapshot']) : answer)
  if (snap.panes.some(p => p.agent === CODEX_AGENT && !p.agent_session?.value))
    snap.panes = await Promise.all(snap.panes.map(pane => withResumedSession(pane)))
  return snap
}

/** Every pane in a snapshot, with the terminal it holds (null when herdr did not say). */
export function paneTerminals(snap: Pick<HerdrSnapshot, 'panes'>): Map<string, string | null> {
  return new Map(snap.panes.map(p => [p.pane_id, p.terminal_id || null]))
}

/** What `herdr agent get` says about a pane's agent. */
export interface HerdrAgent {
  /** The agent kind ('claude', ...). */
  kind: string | null
  /** herdr's status; anything it does not know is 'unknown'. */
  status: AgentStatus
  /** The Claude session id the pane hosts, if herdr knows one. */
  session: string | null
  /** herdr's name for the agent, if it has one. */
  name: string | null
}

/** `value[key]` when it is a string, else null. */
const stringAt = (value: unknown, key: string): string | null =>
  isRecord(value) && typeof value[key] === 'string' ? value[key] : null

/** herdr's `agent get` answer as the board reads it; null when the pane has no agent. */
export function asAgent(answer: unknown): HerdrAgent | null {
  const agent = isRecord(answer) ? answer.agent : null
  if (!isRecord(agent)) return null
  return {
    kind: stringAt(agent, 'agent'),
    status: isAgentStatus(agent.agent_status) ? agent.agent_status : 'unknown',
    session: stringAt(agent.agent_session, 'value'),
    name: stringAt(agent, 'name'),
  }
}

/** The agent in a pane, or null when the pane has none. */
export async function agentGet(
  pane: string,
  timeoutMs = 30_000,
  includeTerminal = false,
): Promise<(HerdrAgent & { terminal?: string | null }) | null> {
  const answer = await herdr(['agent', 'get', pane], timeoutMs)
  const agent = asAgent(answer)
  if (!agent) return null
  if (!includeTerminal && (agent.kind !== CODEX_AGENT || agent.session)) return agent
  const terminal = isRecord(answer) && isRecord(answer.agent) ? stringAt(answer.agent, 'terminal_id') : null
  const session =
    agent.kind === CODEX_AGENT && !agent.session ? (await codexProcess(pane, terminal ?? '')).session : agent.session
  return { ...agent, session, ...(includeTerminal && { terminal }) }
}

const isPid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0

/**
 * herdr's `pane process-info` answer as the board reads it: the pane's own process (`shell_pid`) and
 * the foreground ones with a pid, each with its argv (its `cmdline` when there is no argv, else
 * nothing). Null without the pane's own process: nothing to go by.
 */
export function asPaneProcesses(answer: unknown): PaneProcesses | null {
  const info = isRecord(answer) ? answer.process_info : null
  if (!isRecord(info) || !isPid(info.shell_pid)) return null
  const list = Array.isArray(info.foreground_processes) ? info.foreground_processes : []
  const foreground = list.flatMap(p => {
    if (!isRecord(p) || !isPid(p.pid)) return []
    const argv = Array.isArray(p.argv) ? p.argv.filter((a): a is string => typeof a === 'string') : []
    const args = argv.length ? argv : typeof p.cmdline === 'string' && p.cmdline ? [p.cmdline] : []
    return [{ pid: p.pid, args }]
  })
  return { shell: info.shell_pid, foreground }
}

/** What runs in a pane (herdr 0.9.5 and newer); null when herdr's answer says nothing to go by. */
export async function paneProcesses(pane: string, timeoutMs = 10_000): Promise<PaneProcesses | null> {
  return asPaneProcesses(await herdr(['pane', 'process-info', '--pane', pane], timeoutMs))
}

/** The names herdr's agents go by. */
export async function agentNames(): Promise<Set<string>> {
  const answer = await herdr(['agent', 'list'])
  const agents = isRecord(answer) && Array.isArray(answer.agents) ? answer.agents : []
  return new Set(agents.map(a => stringAt(a, 'name')).filter((name): name is string => !!name))
}

/** `--env KEY=VALUE` for each entry (herdr 0.9.5 and newer); nothing without any. */
const envArgs = (env: Readonly<Record<string, string>> | undefined): string[] =>
  Object.entries(env ?? {}).flatMap(([key, value]) => ['--env', `${key}=${value}`])

/**
 * A new workspace: its id, and the tab and pane it comes with, with the terminal that pane holds
 * (herdr gives a pane id out again after it starts over, never a terminal's); `env` is added to
 * its shell's.
 */
export async function workspaceCreate(
  cwd: string,
  label: string,
  env?: Readonly<Record<string, string>>,
): Promise<{ id: string; tab: string | null; pane: string | null; terminal: string | null }> {
  const args = ['workspace', 'create', '--cwd', cwd, '--label', label, ...envArgs(env), '--no-focus']
  const answer = await herdr(args)
  const id = isRecord(answer) ? stringAt(answer.workspace, 'workspace_id') : null
  if (!isRecord(answer) || !id) throw new HerdrError(args, undefined, 'no workspace in its answer')
  return {
    id,
    tab: stringAt(answer.tab, 'tab_id'),
    pane: stringAt(answer.root_pane, 'pane_id'),
    terminal: stringAt(answer.root_pane, 'terminal_id'),
  }
}

/** A worktree herdr opened: the workspace it links, its first tab and pane, and whether it was already open. */
export interface HerdrWorktree {
  id: string
  tab: string | null
  pane: string | null
  terminal: string | null
  alreadyOpen: boolean
  label: string
}

function asWorktree(answer: unknown, args: string[]): HerdrWorktree {
  const record = isRecord(answer) ? answer : null
  const workspace = record && isRecord(record.workspace) ? record.workspace : null
  const id = workspace ? stringAt(workspace, 'workspace_id') : null
  if (!workspace || !id) throw new HerdrError(args, undefined, 'no workspace in its answer')
  return {
    id,
    tab: stringAt(record?.tab, 'tab_id'),
    pane: stringAt(record?.root_pane, 'pane_id'),
    terminal: stringAt(record?.root_pane, 'terminal_id'),
    alreadyOpen: record?.already_open === true,
    label: stringAt(workspace, 'label') ?? '',
  }
}

/** Open the workspace of an existing checkout, linked to its repository (no --env). */
export async function worktreeOpen(cwd: string, path: string, label: string): Promise<HerdrWorktree> {
  const args = ['worktree', 'open', '--cwd', cwd, '--path', path, '--label', label, '--no-focus']
  return asWorktree(await herdr(args), args)
}

/** Create a worktree and open its linked workspace (no --env), based on `base`. */
export async function worktreeCreate(
  cwd: string,
  branch: string,
  base: string,
  path: string,
  label: string,
): Promise<HerdrWorktree> {
  const args = [
    'worktree',
    'create',
    '--cwd',
    cwd,
    '--branch',
    branch,
    '--base',
    base,
    '--path',
    path,
    '--label',
    label,
    '--no-focus',
  ]
  return asWorktree(await herdr(args), args)
}

/** A workspace's new name, in herdr's sidebar and for every pane in it. */
export async function workspaceRename(workspace: string, label: string): Promise<void> {
  await herdr(['workspace', 'rename', workspace, label])
}

/** A new tab in a workspace, `env` added to its shell's; returns the pane it comes with. */
export async function tabCreate(
  workspace: string,
  cwd: string,
  label: string,
  env?: Readonly<Record<string, string>>,
): Promise<string> {
  return (await tabCreateRoot(workspace, cwd, label, env)).pane
}

/** tabCreate, with the terminal the new pane holds (null when herdr does not say). */
export async function tabCreateRoot(
  workspace: string,
  cwd: string,
  label: string,
  env?: Readonly<Record<string, string>>,
): Promise<{ pane: string; terminal: string | null }> {
  const args = [
    'tab',
    'create',
    '--workspace',
    workspace,
    '--cwd',
    cwd,
    '--label',
    label,
    ...envArgs(env),
    '--no-focus',
  ]
  const answer = await herdr(args)
  const pane = isRecord(answer) ? stringAt(answer.root_pane, 'pane_id') : null
  if (!isRecord(answer) || !pane) throw new HerdrError(args, undefined, 'no pane in its answer')
  return { pane, terminal: stringAt(answer.root_pane, 'terminal_id') }
}

/** A tab's new label. */
export async function tabRename(tab: string, label: string): Promise<void> {
  await herdr(['tab', 'rename', tab, label])
}

/**
 * herdr's Claude integration (its own SessionStart hook, from which herdr learns the session a
 * pane runs) into the Claude profile folder `dir`: herdr writes it into the folder
 * CLAUDE_CONFIG_DIR names, so that is `dir` and the rest of the environment this process's.
 * What herdr printed.
 */
export function claudeIntegrationInstall(dir: string, timeoutMs = 30_000): Promise<string> {
  return run(['integration', 'install', 'claude'], timeoutMs, { ...process.env, CLAUDE_CONFIG_DIR: dir })
}

/** Codex's own identity hook, in the same CODEX_HOME as the board's Codex hooks. */
export function codexIntegrationInstall(dir: string, timeoutMs = 30_000): Promise<string> {
  return run(['integration', 'install', 'codex'], timeoutMs, { ...process.env, CODEX_HOME: dir })
}

/** Antigravity CLI's own identity hook (`herdr integration install antigravity-cli`). */
export function agyIntegrationInstall(timeoutMs = 30_000): Promise<string> {
  return run(['integration', 'install', 'antigravity-cli'], timeoutMs)
}

/** A herdr notification with its "request" sound; what herdr prints is not read. */
export async function notify(title: string, body: string): Promise<void> {
  await run(['notification', 'show', title, '--body', body, '--sound', 'request'], 10_000)
}

/** The tab a pane is in, or null when herdr does not say. */
export async function paneTab(pane: string): Promise<string | null> {
  return (await paneTabTerminal(pane)).tab
}

/** The tab a pane is in, the terminal it holds and the agent it runs, each null when herdr does not say. */
export async function paneTabTerminal(
  pane: string,
): Promise<{ tab: string | null; terminal: string | null; agent: string | null }> {
  const answer = await herdr(['pane', 'get', pane])
  if (!isRecord(answer)) return { tab: null, terminal: null, agent: null }
  const at = (field: string): string | null => stringAt(answer.pane, field)
  return { tab: at('tab_id'), terminal: at('terminal_id'), agent: at('agent') }
}

/** A workspace's panes: the tab each is in and the agent it runs (null for a shell). */
export async function workspacePanes(
  workspace: string,
): Promise<{ pane: string | null; tab: string | null; agent: string | null; terminal: string | null }[]> {
  const answer = await herdr(['pane', 'list', '--workspace', workspace])
  const panes = isRecord(answer) && Array.isArray(answer.panes) ? answer.panes : []
  return panes.map(p => ({
    pane: stringAt(p, 'pane_id'),
    tab: stringAt(p, 'tab_id'),
    agent: stringAt(p, 'agent'),
    terminal: stringAt(p, 'terminal_id'),
  }))
}

/** herdr's workspaces: id, label, and whether it has the focus. */
export async function workspaceList(
  timeoutMs?: number,
): Promise<{ id: string; label: string | undefined; focused: boolean }[]> {
  const answer = await herdr(['workspace', 'list'], timeoutMs)
  const list = isRecord(answer) && Array.isArray(answer.workspaces) ? answer.workspaces : []
  return list.flatMap(w => {
    const id = stringAt(w, 'workspace_id')
    return id ? [{ id, label: stringAt(w, 'label') ?? undefined, focused: isRecord(w) && !!w.focused }] : []
  })
}

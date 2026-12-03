// A fork of a session from the board: a new session in a new herdr tab that starts with a copy of
// the session's conversation (`claude --resume <id> --fork-session`, with an id of its own), so it
// knows what the session knows while the session itself goes on as it was. It starts through the
// board's launches (launches.ts) like any new session, with the session's folder (the one its
// conversation was recorded in: Claude resumes a session only from there), lane, workspace and
// Claude profile, under the name it is given and with an optional first message. Who it is a fork
// of is in its own transcript, whose copied lines carry `forkedFrom` (core/links.ts).
import { probeAgyForkSync } from '../../adapters/agy-fork.ts'
import { transcriptCwd } from '../../adapters/claude-home.ts'
import { herdr, workspaceList } from '../../adapters/herdr.ts'
import { isRecord } from '../../adapters/json-store.ts'
import { findCommand } from '../../adapters/setup-facts.ts'
import { isAgyItem, isAgySession } from '../../core/agy.ts'
import { MIN_AGY_FORK_VERSION_TEXT } from '../../core/agy-fork.ts'
import { categoryInfo } from '../../core/categories.ts'
import { isCodexItem, isCodexSession } from '../../core/codex.ts'
import { t } from '../../core/lang.ts'
import { laneWorkspaces } from '../../core/launch/lane-workspaces.ts'
import { forkName, sessionWorkspace } from '../../core/launch/names.ts'
import { callable } from '../../core/mokupilot.ts'
import type { Config, Item, LaunchView } from '../../core/types.ts'
import type { Deps } from '../deps.ts'
import { herdrCannotResume, launcherFor } from './launcher.ts'
import type { Launches } from './launches.ts'

/** What a fork needs of the board: its launches (to start it, and to show it) and its items now. */
export interface ForkApp {
  launches: Pick<Launches, 'start' | 'list'>
  items(): Item[]
}

export type ForkResult =
  | { ok: true; id: string; name: string; launch: LaunchView | null }
  | { ok: false; error: string; field?: string }

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/**
 * Whether the board can fork a session here, for the page to offer it: the board's spawn-agent
 * and a launcher command taking {fork} can; launch.agent only for Claude without arguments that
 * pick the session.
 */
export function canFork(cfg: Pick<Config, 'launch'>): boolean {
  const launcher = launcherFor(cfg.launch, { fork: true })
  return launcher.kind !== 'herdr' || !herdrCannotResume(cfg.launch ?? {}, [])
}

export function canCodexFork(): boolean {
  const found = findCommand('codex')
  return !!(found.ps ?? found.sh)
}

export function canAgyFork(cfg: Pick<Config, 'launch'>): boolean {
  return probeAgyForkSync(cfg.launch).ok
}

/**
 * Start a fork of `item` (`body`: { name?, message? }): { ok, id, name, launch } once its launch
 * is on its way (its card shows at once), or { ok: false, error } before anything started. Only a
 * Claude, Codex, or Antigravity session with an id and a local conversation can be forked. Claude
 * keeps its profile, hidden or not (request.ts); Codex uses its own launcher and herdr's Codex
 * environment; Antigravity clones the conversation DB on disk and opens it with `--conversation`.
 */
export async function forkSession(deps: Deps, app: ForkApp, item: Item, body: unknown): Promise<ForkResult> {
  const b = isRecord(body) ? body : {}
  const codex = isCodexItem(item) && isCodexSession(item.session ?? '')
  const agy = isAgyItem(item) && isAgySession(item.session ?? '')
  if ((!callable(item) && !codex && !agy) || !item.session)
    return { ok: false, error: t('fork.err.notClaude', { name: item.name }) }
  let cwd: string | null = ''
  if (agy) {
    const support = probeAgyForkSync(deps.cfg.launch)
    if (!support.ok) {
      if (support.reason === 'missing') return { ok: false, error: t('fork.err.agyMissing') }
      if (support.reason === 'launcher') return { ok: false, error: t('fork.err.agyLauncher') }
      return {
        ok: false,
        error: t('fork.err.agyVersion', { version: support.version ?? 'unknown', min: MIN_AGY_FORK_VERSION_TEXT }),
      }
    }
    if (!deps.agy.conversationDbPath(item.session))
      return { ok: false, error: t('fork.err.noTranscript', { session: item.session }) }
    cwd = deps.agy.sessionCwd(item.session) || item.cwd
    if (!cwd) return { ok: false, error: t('fork.err.agyNoFolder') }
  } else {
    const transcript = codex ? deps.codex.transcriptInfo(item.session) : item.transcript
    if (!transcript) return { ok: false, error: t('fork.err.noTranscript', { session: item.session }) }
    if (codex && !canCodexFork()) return { ok: false, error: t('fork.err.codexMissing') }
    // Claude finds a session by the folder whose project folder holds its transcript (#621).
    cwd = codex ? await deps.codex.cwdOf(item.session) : await transcriptCwd(item.transcript, item.cwd)
    if (!cwd) return { ok: false, error: t('fork.err.noFolder') }
  }
  let workspaces: { id: string; label: string }[]
  try {
    workspaces = (await workspaceList(8000)).map(w => ({ id: w.id, label: w.label ?? '' }))
  } catch (err) {
    return { ok: false, error: t('fork.err.herdr', { why: messageOf(err) }) }
  }
  const { cfg } = deps
  const items = app.items()
  const routed = laneWorkspaces(cfg.laneWorkspaces).size > 0
  const pane =
    routed && item.pane
      ? await herdr<{ pane?: { workspace_id?: string } }>(['pane', 'get', item.pane]).catch(() => null)
      : null
  const workspaceId = pane?.pane?.workspace_id ?? ''
  const workspace = sessionWorkspace({
    workspaceId,
    workspace: item.workspace,
    category: item.category,
    title: categoryInfo(cfg, item.category).title,
    items,
    workspaces,
    board: (cfg.placement ?? 'workspace') === 'workspace' ? (cfg.workspace ?? 'Board') : '',
  })
  const name = String(b.name ?? '').trim() || forkName(item.name, t('fork.mark'))
  const message = typeof b.message === 'string' ? b.message : ''
  const started = await app.launches.start(
    {
      name,
      cwd,
      category: item.category,
      workspace:
        routed && !('id' in workspace && workspace.id === workspaceId && workspace.label === item.workspace)
          ? { ...workspace, fallback: true }
          : workspace,
      message,
      parent: item.key,
    },
    items,
    { fork: item.session, ...(codex && { codexFork: true }), ...(agy && { agyFork: true }) },
  )
  if (!started.ok) return { ok: false, error: started.error, field: started.field }
  deps.log(`fork ${item.name}: ${name} from ${item.session} in ${cwd}`)
  return { ok: true, id: started.id, name, launch: app.launches.list().find(l => l.id === started.id) ?? null }
}

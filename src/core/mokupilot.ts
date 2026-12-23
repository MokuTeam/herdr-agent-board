// A call in MokuPilot (github.com/MokuTeam/MokuPilot) with a fork of a session: its work agent
// goes on from the session's conversation as a fork (claude --resume <id> --fork-session), so it
// knows what the session knows while the session itself stays as it was. The board runs
// MokuPilot's launcher with
//   call --claude-session <id> [--cwd <folder>]
// and MokuPilot does the rest: one already running takes the request, else it starts and calls.
//
// The launcher, from config.json `mokupilot`:
//   false               off
//   { command: [...] }  a program and its first arguments, one argument per element, no shell.
//                       With {session} or {cwd} in it, it is the whole command line, filled in;
//                       a nested array is left out when a value it uses is empty, as in
//                       launch.command. Without them the board adds its own arguments.
//   { dir: "..." }      a MokuPilot checkout: its .venv's Python runs run.py on Windows (what
//                       meet.cmd does: Bun runs no .cmd without a shell), its `meet` elsewhere
//   { mode: ... }       where a call starts (core/mokupilot-mode.ts; Settings → MokuPilot…):
//                       `auto` (the default) by who looks, `local` here, `link` a link for the
//                       viewer's browser instead: MokuPilot runs on the computer the board is
//                       looked at from, not on the board's (a "remote agent host" that runs the
//                       fork on this one over ssh). The board starts nothing; the page opens
//                       callLink's mokupilot://call?claude-session=<id>[&cwd=<folder>], which that
//                       MokuPilot registers. `link` goes before `command` and `dir`; the older
//                       `{ link: true }` reads as it.
//   unset               found on this computer: MokuPilot.exe where its installer puts it
//                       (Windows), else `meet` on PATH, meet.cmd standing for its checkout
// Finding it is adapters/setup-facts.ts mokupilotCommand; starting it, services/mokupilot.ts.
import { t } from './lang.ts'
import { isRefusedProgram } from './launch/launcher-command.ts'
import { normDir } from './launch/names.ts'
import { isRoutableNodeAddress, plainAddress, type Viewer, viewerPlace } from './mokupilot-mode.ts'
import { LOCAL } from './node-key.ts'
import type { Item } from './types.ts'

export const MOKUPILOT_LAUNCHER_VERSION = 1

export interface MokupilotLauncherFile {
  v: 1
  version: string | null
  repo: string | null
  platform: string | null
  argv: string[]
  cwd: string | null
  updated: number | null
}

export type ParsedLauncherFile =
  | { ok: true; data: MokupilotLauncherFile }
  | { ok: false; reason: 'invalid' | 'version' | 'shell'; version?: unknown }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const trimOptString = (v: unknown, maxLen?: number): string | null => {
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (!trimmed) return null
  if (maxLen !== undefined && trimmed.length > maxLen) return null
  return trimmed
}

/** Parse `~/.meeting-copilot/launcher.json`; refuses unknown `v` or shell executables. */
export function parseMokupilotLauncher(raw: unknown): ParsedLauncherFile {
  if (!isPlainObject(raw)) return { ok: false, reason: 'invalid' }
  if (raw.v !== MOKUPILOT_LAUNCHER_VERSION) {
    return { ok: false, reason: 'version', version: raw.v }
  }
  if (!Array.isArray(raw.argv) || raw.argv.length === 0 || !raw.argv.every(a => typeof a === 'string')) {
    return { ok: false, reason: 'invalid' }
  }
  const first = raw.argv[0]?.trim() ?? ''
  if (!first) return { ok: false, reason: 'invalid' }
  if (isRefusedProgram(first)) return { ok: false, reason: 'shell' }
  return {
    ok: true,
    data: {
      v: MOKUPILOT_LAUNCHER_VERSION,
      version: trimOptString(raw.version, 64),
      repo: trimOptString(raw.repo),
      platform: trimOptString(raw.platform),
      argv: raw.argv.map(String),
      cwd: trimOptString(raw.cwd),
      updated: typeof raw.updated === 'number' && Number.isFinite(raw.updated) ? raw.updated : null,
    },
  }
}

export interface MokupilotAppFile {
  pid: number
  started: number | null
  version: string | null
}

/** Parse `~/.meeting-copilot/app.json`; null when missing a valid positive integer pid. */
export function parseMokupilotApp(raw: unknown): MokupilotAppFile | null {
  if (!isPlainObject(raw)) return null
  if (!Number.isSafeInteger(raw.pid) || (raw.pid as number) <= 0) return null
  return {
    pid: raw.pid as number,
    started: typeof raw.started === 'number' && Number.isFinite(raw.started) ? raw.started : null,
    version: trimOptString(raw.version, 64),
  }
}

export interface MokupilotStatus {
  installed: boolean
  running: boolean
  version: string | null
}

/** Validate `{ installed, running, version }` reported by a board or node snapshot. */
export function mokupilotStatusOf(raw: unknown): MokupilotStatus | null {
  if (!isPlainObject(raw)) return null
  if (typeof raw.installed !== 'boolean' || typeof raw.running !== 'boolean') return null
  if (raw.version !== null && (typeof raw.version !== 'string' || raw.version.length > 64)) return null
  return {
    installed: raw.installed,
    running: raw.running,
    version: raw.version,
  }
}

export interface MokupilotDeviceCandidate {
  id: string
  title: string
  local: boolean
  online: boolean
  status: MokupilotStatus | null
  addresses?: readonly string[]
}

export interface MokupilotTargetPick {
  candidate: MokupilotDeviceCandidate
  why: 'viewer' | 'only' | 'order'
}

/**
 * Pick the target device to launch/show MokuPilot on:
 * 1. The viewer's device when it has MokuPilot (same viewer logic as core/mokupilot-mode.ts auto),
 * 2. Else the only device that has it,
 * 3. Else the first installed device in device order.
 */
export function pickMokupilotTarget(
  candidates: readonly MokupilotDeviceCandidate[],
  viewer: Viewer | null | undefined,
  own: readonly string[],
): MokupilotTargetPick | null {
  let viewerDeviceId: string | null = null
  const place = viewerPlace(viewer, own)
  if (place.local) {
    viewerDeviceId = candidates.find(c => c.local)?.id ?? LOCAL
  } else if (place.address && isRoutableNodeAddress(place.address)) {
    const hit = candidates.find(
      c =>
        !c.local &&
        (c.addresses ?? []).some(addr => {
          const plain = plainAddress(addr)
          return plain && isRoutableNodeAddress(plain) && plain === place.address
        }),
    )
    if (hit) viewerDeviceId = hit.id
  }

  const pickFrom = (pool: readonly MokupilotDeviceCandidate[]): MokupilotTargetPick | null => {
    const first = pool[0]
    if (!first) return null
    if (viewerDeviceId) {
      const hit = pool.find(c => c.id === viewerDeviceId)
      if (hit) return { candidate: hit, why: 'viewer' }
    }
    if (pool.length === 1) return { candidate: first, why: 'only' }
    return { candidate: first, why: 'order' }
  }

  const onlineInstalled = candidates.filter(c => c.online && c.status?.installed === true)
  if (onlineInstalled.length > 0) return pickFrom(onlineInstalled)
  const offlineInstalled = candidates.filter(c => !c.online && c.status?.installed === true)
  return pickFrom(offlineInstalled)
}

/** A part of a configured command line: an argument, or a group left out when a value it uses is empty. */
export type CommandPart = string | CommandPart[]

/**
 * How to start MokuPilot here: { state: 'ok', configured, file, args, template } (args: what goes
 * before its own; template: a configured command line with placeholders), { state: 'missing',
 * configured, file } (what was looked for), { state: 'link' } (the viewer's browser opens a
 * mokupilot:// link, nothing starts here), or { state: 'off' }.
 */
export type MokupilotLauncher =
  | {
      state: 'ok'
      configured: boolean
      file: string
      args: string[]
      template?: CommandPart[] | null
      launchArgv?: string[]
      launchCwd?: string | null
      version?: string | null
    }
  | { state: 'missing'; configured: boolean; file: string; error?: string }
  | { state: 'link'; configured: true }
  | { state: 'off'; configured: true }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PLACEHOLDERS = ['session', 'cwd', 'harness']

export type CallHarness = 'claude' | 'agy'

/** The {names} in a part of a command line. */
export const placeholdersIn = (s: unknown): string[] => [...String(s).matchAll(/\{(\w+)\}/g)].map(m => m[1] ?? '')

/** A Claude Code session a call or side question can target: its UUID. */
export const callable = (item: Pick<Item, 'agent' | 'session'> | null | undefined): boolean =>
  item?.agent === 'claude' && UUID.test(String(item?.session ?? ''))

/** Which MokuPilot call harness an item uses (`claude` or `agy`), or null when not callable. */
export const callHarnessOf = (item: Pick<Item, 'agent' | 'session'> | null | undefined): CallHarness | null => {
  if (!item || !UUID.test(String(item.session ?? ''))) return null
  if (item.agent === 'claude') return 'claude'
  if (item.agent === 'agy') return 'agy'
  return null
}

/** Whether a MokuPilot call can target this item (Claude Code or Antigravity CLI). */
export const pilotCallable = (item: Pick<Item, 'agent' | 'session'> | null | undefined): boolean =>
  callHarnessOf(item) !== null

/** `p` is `root` itself or a folder below it (one way of writing the separators, any case). */
const below = (root: string, p: string): boolean => {
  const outer = normDir(root)
  const inner = normDir(p)
  return inner === outer || inner.startsWith(`${outer}/`)
}

/** Where a call's folder is: { cwd } the folder to start in, { gone } the linked worktree that is not there. */
export type CallFolder = { cwd: string } | { gone: string }

/**
 * The folder a MokuPilot call starts in (#310), where a linked workspace's card does not tell it by
 * itself: herdr opens such a workspace with the repository's main checkout as its cwd, so the pane
 * and the card report the checkout while the session works in `<repo>-wt/<ticket>`.
 * - `worktree`: herdr's linked worktree of its workspace ('': a plain workspace, and every setup
 *   without `launch.linkedWorkspaces` — then the folder is the one the board has, as before).
 * - `recorded`: the folder its own card or transcript reports for the session, `cwd`: the pane's.
 * - `exists`: whether a folder is there.
 * In a worktree the call goes to that worktree, or to the nearer folder below it when the board
 * knows one; never back to the main checkout — a worktree that is not there anymore answers
 * { gone } instead, so the call fails visibly rather than running somewhere else.
 */
export function callFolder(
  { worktree = '', recorded = '', cwd = '' }: { worktree?: string; recorded?: string; cwd?: string },
  exists: (path: string) => boolean,
): CallFolder {
  if (!worktree) {
    // As before: what the session reported, else the pane's folder, and only when it is there.
    const start = recorded || cwd
    return { cwd: start && exists(start) ? start : '' }
  }
  if (!exists(worktree)) return { gone: worktree }
  for (const folder of [recorded, cwd]) {
    if (folder && below(worktree, folder) && exists(folder)) return { cwd: folder }
  }
  return { cwd: worktree }
}

/**
 * The link the viewer's MokuPilot takes a call from, for a fork of `item`'s session in `cwd` (its
 * folder on the board's computer, as it is) when known:
 * - Claude: `mokupilot://call?claude-session=<id>[&cwd=<folder>]`
 * - Antigravity CLI: `mokupilot://call?harness=agy&session=<id>[&cwd=<folder>]`
 * Null for a session a call cannot fork.
 */
export function callLink(item: Pick<Item, 'agent' | 'session'> | null | undefined, cwd = ''): string | null {
  const harness = callHarnessOf(item)
  if (!item || !harness) return null
  const session = encodeURIComponent(String(item.session))
  const query = harness === 'agy' ? [`harness=agy`, `session=${session}`] : [`claude-session=${session}`]
  if (cwd) query.push(`cwd=${encodeURIComponent(cwd)}`)
  return `mokupilot://call?${query.join('&')}`
}

/** The command line for a call with a fork of `session`, in `cwd` when known: { file, args }. */
export function callCommand(
  launcher: { file: string; args: string[]; template?: CommandPart[] | null | undefined },
  { session, cwd = '', harness = 'claude' }: { session: string; cwd?: string; harness?: CallHarness },
): { file: string; args: string[] } {
  if (!launcher.template)
    return {
      file: launcher.file,
      args: [
        ...launcher.args,
        'call',
        ...(harness === 'agy' ? ['--harness', 'agy', '--session', session] : ['--claude-session', session]),
        ...(cwd ? ['--cwd', cwd] : []),
      ],
    }
  const vars: Record<string, string> = { session, cwd, harness }
  const fill = (s: CommandPart) =>
    String(s).replace(/\{(\w+)\}/g, (m, k: string) => {
      if (!PLACEHOLDERS.includes(k)) throw new Error(t('mokupilot.err.placeholder', { name: m }))
      return String(vars[k] ?? '')
    })
  const args: string[] = []
  for (const part of launcher.template) {
    // An optional group: ["--cwd", "{cwd}"] is left out without a folder.
    if (Array.isArray(part)) {
      if (part.flatMap(placeholdersIn).every(k => String(vars[k] ?? '') !== '')) args.push(...part.map(fill))
    } else args.push(fill(part))
  }
  return { file: launcher.file, args }
}

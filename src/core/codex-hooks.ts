// Codex hooks use the same matcher groups as Claude, but live in their own hooks.json.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BOARD_EVENTS, normPath, quote, withOurHook } from './install-plan.ts'

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

// An argv marker survives a moved checkout. It adds no hooks.json schema fields and the hook
// does not consume argv. Unmarked hooks from an unknown old folder stay: a filename alone is
// not proof that another command belongs to the board.
const MARKER = '--herdr-agent-board-hook'
const boardCommand = (script: string): string => `bun ${quote(script)} ${MARKER}`
const installedCommand = /^bun[ \t]+(?:"([^"\r\n]+)"|([^\s"'`$();&|<>]+))(?:[ \t]+(--herdr-agent-board-hook))?[ \t]*$/

function ourCommand(command: string, script: string): boolean {
  const match = installedCommand.exec(command)
  if (!match) return false // A quoted reference in echo or a shell wrapper is not our hook.
  const path = normPath(match[1] ?? match[2])
  if (!path.endsWith('/entrypoints/codex-hook.ts')) return false
  return !!match[3] || path === normPath(script) || /agent-board.*\/entrypoints\/codex-hook\.ts$/.test(path)
}

/**
 * `labels`: the name Codex shows for each event's hook in /hooks (its `statusMessage`; Codex has no
 * name field). Only the dedicated home passes them: a label changes the hook's trusted hash, so a
 * plain `--codex` install keeps its hooks, and their trust, as they were.
 */
export function planCodexHooks(
  settings: unknown,
  script: string,
  labels?: Partial<Record<string, string>>,
): Record<string, unknown> {
  if (settings !== undefined && !isRecord(settings)) throw new Error('hooks.json is not a JSON object; left as it was')
  const next: Record<string, unknown> = structuredClone(settings ?? {})
  if (next.hooks !== undefined && !isRecord(next.hooks))
    throw new Error('hooks.json hooks is not an object; left as it was')
  const hooks = isRecord(next.hooks) ? next.hooks : {}
  next.hooks = hooks
  const ours = (command: string): boolean => ourCommand(command, script)
  // Codex runs Windows commands through a shell; a quoted executable path can be misparsed.
  const command = boardCommand(script)
  for (const event of BOARD_EVENTS) {
    const label = labels?.[event]
    const hook = { hooks: [{ type: 'command', command, timeout: 10, ...(label ? { statusMessage: label } : {}) }] }
    if (hooks[event] !== undefined && !Array.isArray(hooks[event]))
      throw new Error(`hooks.json ${event} is not a list; left as it was`)
    const entries = hooks[event]
    const owned = (Array.isArray(entries) ? entries : []).flatMap(e =>
      isRecord(e) && Array.isArray(e.hooks)
        ? e.hooks.flatMap(h =>
            isRecord(h) && h.type === 'command' && typeof h.command === 'string' && ours(h.command) ? [h] : [],
          )
        : [],
    )
    const [only] = owned
    if (owned.length === 1 && only?.command === command && only.statusMessage === label) continue
    hooks[event] = withOurHook(hooks[event], hook, ours, [])
  }
  return next
}

const eventKeys = { SessionStart: 'session_start', UserPromptSubmit: 'user_prompt_submit', Stop: 'stop' }

/**
 * The command of herdr's Codex hook in the Codex home `dir`, as herdr writes it there (herdr 0.9.5,
 * src/integration/command.rs hook_command): bash and its .sh, on Windows PowerShell and its .ps1.
 */
export function herdrCodexCommand(dir: string, win: boolean): string {
  const base = /\/$/.test(dir) || (win && dir.endsWith('\\')) ? dir : dir + (win ? '\\' : '/')
  return win
    ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${base}herdr-agent-state.ps1" session`
    : `bash '${`${base}herdr-agent-state.sh`.replaceAll("'", `'"'"'`)}' session`
}

export interface OwnCodexHooks {
  /** Codex's hash of each hook of the board and herdr, by its key under `hooks.state`. */
  hashes: Map<string, string>
  /** Hashes that say something else than the hook beside them: of these hooks at another place, or before the marker. */
  former: Set<string>
  herdrTrusted: boolean
}

/** Codex's hook_hash and version_for_toml (the same in 0.178 and 0.180): one normalized handler, recursively
 * sorted JSON. Only the exact commands we installed, never a wrapper, matcher or commandWindows override. */
export function codexHookHashes(
  settings: unknown,
  file: string,
  script: string,
  herdrCommands: readonly string[],
): OwnCodexHooks {
  const hashes = new Map<string, string>()
  const former = new Set<string>()
  let herdrTrusted = false
  if (!isRecord(settings) || !isRecord(settings.hooks)) return { hashes, former, herdrTrusted }
  for (const event of BOARD_EVENTS) {
    const groups = settings.hooks[event]
    if (!Array.isArray(groups)) continue
    for (const [i, group] of groups.entries()) {
      if (!isRecord(group) || !Array.isArray(group.hooks) || group.matcher !== undefined) continue
      for (const [j, hook] of group.hooks.entries()) {
        if (!isRecord(hook) || typeof hook.command !== 'string') continue
        const command = hook.command
        const herdrs = event === 'SessionStart' && herdrCommands.includes(command)
        if (command !== boardCommand(script) && !herdrs) continue
        const status = typeof hook.statusMessage === 'string' ? { statusMessage: hook.statusMessage } : {}
        const handler = { command, ...status, timeout: 10, type: 'command' }
        if (!isDeepStrictEqual(hook, handler)) continue
        const eventName = eventKeys[event]
        const hashOf = (h: typeof handler): string => {
          const json = JSON.stringify({ event_name: eventName, hooks: [{ async: false, ...h }] })
          return `sha256:${createHash('sha256').update(json).digest('hex')}`
        }
        hashes.set(`${file}:${eventName}:${i}:${j}`, hashOf(handler))
        former.add(hashOf(handler))
        if (herdrs) herdrTrusted = true
        else former.add(hashOf({ ...handler, command: command.slice(0, -MARKER.length - 1) }))
      }
    }
  }
  return { hashes, former, herdrTrusted }
}

/**
 * The hooks of ours Codex is sure to ask about, with the hash each needs: config.toml has none for it, or a
 * former one. Any other hash may be Codex's own for the same hook, counted in a way we do not know: it stays,
 * and `unsure` says there is one. `before`: our hashes before an install, whose changed hooks get the new
 * hash whatever stands there.
 */
export function untrustedCodexHooks(
  own: OwnCodexHooks,
  config: string,
  before?: ReadonlyMap<string, string>,
): { missing: Map<string, string>; unsure: boolean } {
  const parsed = Bun.TOML.parse(config)
  const hooks = isRecord(parsed) && isRecord(parsed.hooks) ? parsed.hooks : {}
  const state = isRecord(hooks.state) ? hooks.state : {}
  const missing = new Map<string, string>()
  let unsure = false
  for (const [key, hash] of own.hashes) {
    const entry = state[key]
    const there = isRecord(entry) ? entry.trusted_hash : undefined
    if (there === hash) continue
    const stale = typeof there !== 'string' || own.former.has(there) || (before && before.get(key) !== hash)
    if (stale) missing.set(key, hash)
    else unsure = true
  }
  return { missing, unsure }
}

/**
 * herdr's own Codex hook (`herdr integration install codex`) with a name in /hooks, as the board's:
 * the entries whose command runs its `herdr-agent-state.sh` get `label` as their `statusMessage`.
 * Null when there is nothing to change.
 */
export function labelHerdrHook(settings: unknown, label: string, command: string): Record<string, unknown> | null {
  if (!isRecord(settings) || !isRecord(settings.hooks)) return null
  const next = structuredClone(settings) as Record<string, unknown> & { hooks: Record<string, unknown> }
  let changed = false
  const entries = next.hooks.SessionStart
  if (!Array.isArray(entries)) return null
  for (const e of entries) {
    if (!isRecord(e) || !Array.isArray(e.hooks)) continue
    for (const h of e.hooks) {
      if (!isRecord(h) || h.command !== command || h.statusMessage === label) continue
      h.statusMessage = label
      changed = true
    }
  }
  return changed ? next : null
}

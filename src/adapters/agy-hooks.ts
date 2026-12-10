// Only Antigravity CLI's `~/.gemini/config/hooks.json`, `mcp_config.json`,
// `~/.gemini/antigravity-cli/settings.json`, and their backups.
// Herdr's `"herdr"` hook group and any other user/plugin hooks, MCP servers or custom statusLine stay untouched.
import { spawnSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import {
  AGY_HOOK_KEY,
  isWindowsPath,
  planAgyHooks,
  planAgyMcp,
  planAgySettings,
  planAgySettingsRepair,
} from '../core/agy-hooks.ts'
import { agyConfigured } from '../core/launch/agents.ts'
import type { LaunchSpec } from '../core/types.ts'
import { findCommand } from './setup-facts.ts'

export interface AgyDetectOptions {
  launch?: LaunchSpec | undefined
  env?: Record<string, string | undefined> | undefined
  home?: string | undefined
  platform?: string | undefined
  exists?: ((file: string) => boolean) | undefined
}

const isFolder = (file: string): boolean => {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

const joinForPlatform = (platform: string, dir: string, ...parts: string[]): string =>
  platform === 'win32' && !dir.startsWith('/') ? win32.join(dir, ...parts) : posix.join(dir, ...parts)

/**
 * Whether Antigravity CLI (`agy`) binary/launcher is installed or configured: via `launch.agy`,
 * `agy` on PATH (including `.cmd`/`.exe`/`.ps1` on Windows), or standard user install folders
 * (`~/.local/bin`, and `%APPDATA%\npm` on Windows) when a daemon's PATH omits them.
 */
export function detectAgyBinary(o: AgyDetectOptions = {}): boolean {
  if (agyConfigured(o.launch)) return true
  const env = o.env ?? process.env
  const home = o.home ?? homedir()
  const platform = o.platform ?? process.platform
  const exists = o.exists ?? existsSync
  const found = findCommand('agy', { env, platform, exists })
  if (found.ps ?? found.sh) return true
  const candidates = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy.ps1', 'agy'] : ['agy']
  const dirs = [
    joinForPlatform(platform, home, '.local', 'bin'),
    ...(platform === 'win32' && env.APPDATA ? [joinForPlatform(platform, env.APPDATA, 'npm')] : []),
  ]
  for (const dir of dirs) {
    for (const name of candidates) {
      const file = joinForPlatform(platform, dir, name)
      if (exists(file) && !isFolder(file)) return true
    }
  }
  return false
}

/** Whether `~/.gemini/config` (or `ANTIGRAVITY_CONFIG_DIR`) exists on this machine. */
export function hasAgyConfigDir(o: Pick<AgyDetectOptions, 'env' | 'home' | 'platform' | 'exists'> = {}): boolean {
  const env = o.env ?? process.env
  const home = o.home ?? homedir()
  const platform = o.platform ?? process.platform
  const dir = env.ANTIGRAVITY_CONFIG_DIR || joinForPlatform(platform, home, '.gemini', 'config')
  return o.exists ? o.exists(dir) : isFolder(dir)
}

/** Whether Antigravity CLI (`agy`) is present on this machine (binary/config or `~/.gemini/config`). */
export function detectAgy(o: AgyDetectOptions = {}): boolean {
  return detectAgyBinary(o) || hasAgyConfigDir(o)
}

/** Whether agy's hooks.json has the board's group (install.ts --agy). */
export function agyHasBoardHooks(dir: string): boolean {
  try {
    const { parsed } = readJsonFile(join(dir, 'hooks.json'))
    return !!parsed && typeof parsed === 'object' && Object.hasOwn(parsed, AGY_HOOK_KEY)
  } catch {
    return false
  }
}

export function agyConfigDir(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.ANTIGRAVITY_CONFIG_DIR || join(home, '.gemini', 'config')
}

export function agySettingsDir(env: Record<string, string | undefined> = process.env, home = homedir()): string {
  return env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity-cli')
}

function readJsonFile(file: string): { before: string | null; parsed: unknown } {
  let before: string | null = null
  try {
    before = readFileSync(file, 'utf8')
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err
  }
  try {
    const text = before?.replace(/^\uFEFF/, '').trim()
    return { before, parsed: text ? JSON.parse(text) : undefined }
  } catch {
    throw new Error(`${file} is not valid JSON; left as it was`)
  }
}

const UNSAFE_WIN_SEGMENT = /[\s"'`$();&|<>%^!]/
const WIN_UNWORKABLE = /[\s"]/

function windowsShortName(dir: string): string | null {
  if (process.platform !== 'win32') return null
  const r = spawnSync('cmd.exe', ['/d', '/v:on', '/c', 'for %I in ("!AB_P!") do @echo %~sI'], {
    env: { ...process.env, AB_P: dir },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  })
  if (r.status !== 0) return null
  const line = r.stdout
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .at(-1)
  return line || null
}

/**
 * Shorten only the unsafe prefix of a Windows path via 8.3 short names, keeping any safe suffix
 * (such as `agent-board/src/entrypoints/agy-statusline.ts`) intact so path markers stay legible.
 */
export function shortenWindowsPath(
  filePath: string,
  lookup: (dir: string) => string | null = windowsShortName,
): string | null {
  if (!isWindowsPath(filePath)) return null
  const parts = filePath.replace(/\\/g, '/').split('/')
  let lastUnsafe = -1
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i] ?? ''
    if (seg && UNSAFE_WIN_SEGMENT.test(seg)) lastUnsafe = i
  }
  if (lastUnsafe < 0) return parts.join('/')
  const unsafePrefix = parts.slice(0, lastUnsafe + 1).join('\\')
  const cleanSuffix = parts.slice(lastUnsafe + 1).join('/')
  const shortPrefix = lookup(unsafePrefix)
  if (!shortPrefix) return null
  const normShort = shortPrefix.replace(/\\/g, '/').replace(/\/+$/, '')
  if (WIN_UNWORKABLE.test(normShort)) return null
  return cleanSuffix ? `${normShort}/${cleanSuffix}` : normShort
}

export function agyHooksPlan(dir: string, script: string): { file: string; before: string | null; after: string } {
  const file = join(dir, 'hooks.json')
  const { before, parsed: settings } = readJsonFile(file)
  const next = planAgyHooks(settings, script)
  const unchanged = before !== null && JSON.stringify(settings) === JSON.stringify(next)
  return { file, before, after: unchanged && before !== null ? before : `${JSON.stringify(next, null, 2)}\n` }
}

export function agyMcpPlan(
  dir: string,
  bun: string,
  cli: string,
): { file: string; before: string | null; after: string } {
  const file = join(dir, 'mcp_config.json')
  const { before, parsed: config } = readJsonFile(file)
  const next = planAgyMcp(config, bun, cli)
  const unchanged = before !== null && JSON.stringify(config) === JSON.stringify(next)
  return { file, before, after: unchanged && before !== null ? before : `${JSON.stringify(next, null, 2)}\n` }
}

function writeWithBackup(plan: { file: string; before: string | null; after: string }): boolean {
  if (plan.before === plan.after) return false
  let backedUp = false
  if (plan.before !== null) {
    try {
      copyFileSync(plan.file, `${plan.file}.bak-agent-board`, constants.COPYFILE_EXCL)
      backedUp = true
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST')) throw err
    }
  }
  mkdirSync(dirname(plan.file), { recursive: true })
  writeFileSync(plan.file, plan.after)
  return backedUp
}

export function installAgyHooks(plan: ReturnType<typeof agyHooksPlan>): void {
  writeWithBackup(plan)
}

export function agySettingsPlan(
  dir: string,
  bun: string,
  statusline: string,
): {
  file: string
  before: string | null
  after: string
  statusLineSet: boolean
  reason?: 'foreign' | 'unshortenable'
} {
  const file = join(dir, 'settings.json')
  const { before, parsed: settings } = readJsonFile(file)
  const {
    settings: next,
    statusLineSet,
    reason,
  } = planAgySettings(settings, bun, statusline, { shorten: shortenWindowsPath })
  const unchanged = before !== null && JSON.stringify(settings) === JSON.stringify(next)
  return {
    file,
    before,
    after: unchanged && before !== null ? before : `${JSON.stringify(next, null, 2)}\n`,
    statusLineSet,
    ...(reason && { reason }),
  }
}

export function installAgyMcp(plan: ReturnType<typeof agyMcpPlan>): void {
  writeWithBackup(plan)
}

export function installAgySettings(plan: ReturnType<typeof agySettingsPlan>): void {
  writeWithBackup(plan)
}

export interface RepairAgyStatusLineOptions {
  root: string
  settingsDir?: string | undefined
  exists?: ((file: string) => boolean) | undefined
  shorten?: ((path: string) => string | null) | undefined
  log?: ((msg: string) => void) | undefined
}

export interface RepairAgyStatusLineResult {
  file: string
  changed: boolean
  backedUp: boolean
  reason: 'repaired' | 'current' | 'foreign' | 'missing' | 'unshortenable' | 'error'
}

/**
 * Repair agent-board's `statusLine` in `~/.gemini/antigravity-cli/settings.json` when its path is
 * missing on disk or uses broken Windows quoting (#961). Backs up the file before its first
 * rewrite and leaves missing, foreign, valid existing checkouts, and unshortenable spaced Windows
 * paths untouched. Never touches `hooks.json`.
 */
export function repairAgyStatusLine(opts: RepairAgyStatusLineOptions): RepairAgyStatusLineResult {
  const settingsDir = opts.settingsDir ?? agySettingsDir()
  const exists = opts.exists ?? existsSync
  const shorten = opts.shorten ?? shortenWindowsPath
  const statusline = join(opts.root, 'src', 'entrypoints', 'agy-statusline.ts')
  const settingsFile = join(settingsDir, 'settings.json')

  if (!existsSync(settingsFile)) {
    return { file: settingsFile, changed: false, backedUp: false, reason: 'missing' }
  }
  try {
    const { before, parsed } = readJsonFile(settingsFile)
    if (parsed === undefined) {
      return { file: settingsFile, changed: false, backedUp: false, reason: 'missing' }
    }
    const plan = planAgySettingsRepair(parsed, statusline, exists, { shorten })
    if (!plan.changed) {
      if (plan.reason === 'unshortenable') {
        opts.log?.(
          `agy statusLine: not changed: path contains spaces and no 8.3 short path is available (${settingsFile})`,
        )
      }
      return { file: settingsFile, changed: false, backedUp: false, reason: plan.reason }
    }
    const after = `${JSON.stringify(plan.settings, null, 2)}\n`
    const backedUp = writeWithBackup({ file: settingsFile, before, after })
    opts.log?.(`agy statusLine: repaired command in ${settingsFile}`)
    return { file: settingsFile, changed: true, backedUp, reason: 'repaired' }
  } catch (err) {
    opts.log?.(`agy statusLine: not changed: ${err instanceof Error ? err.message : String(err)}`)
    return { file: settingsFile, changed: false, backedUp: false, reason: 'error' }
  }
}

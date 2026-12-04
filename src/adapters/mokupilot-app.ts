// MokuPilot's local state files (`~/.meeting-copilot/launcher.json` and `app.json`):
// launcher.json describes how to launch the primary instance; app.json tracks the running pid.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { type MokupilotAppFile, type MokupilotStatus, parseMokupilotApp } from '../core/mokupilot.ts'
import type { Config } from '../core/types.ts'
import { isAlive } from './process.ts'
import { mokupilotLocalCommand } from './setup-facts.ts'

const pathOf = (platform: string) => (platform === 'win32' ? win32 : posix)

const readFileText = (file: string): string | null => {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

export const mokupilotStateDir = (home = homedir(), platform: string = process.platform): string =>
  pathOf(platform).join(home, '.meeting-copilot')

export const mokupilotLauncherFile = (home = homedir(), platform: string = process.platform): string =>
  pathOf(platform).join(mokupilotStateDir(home, platform), 'launcher.json')

export const mokupilotAppFile = (home = homedir(), platform: string = process.platform): string =>
  pathOf(platform).join(mokupilotStateDir(home, platform), 'app.json')

export interface ReadAppOptions {
  file?: string
  home?: string
  platform?: string
  read?: (file: string) => string | null
  alive?: (pid: number) => boolean
}

/**
 * Read `~/.meeting-copilot/app.json` and check that its pid is alive.
 * A stale file left behind by a crashed instance (dead pid) returns null.
 */
export function readMokupilotApp({
  file,
  home = homedir(),
  platform = process.platform,
  read = readFileText,
  alive = isAlive,
}: ReadAppOptions = {}): MokupilotAppFile | null {
  const target = file ?? mokupilotAppFile(home, platform)
  const text = read(target)
  if (text === null) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = parseMokupilotApp(raw)
  if (!parsed || !alive(parsed.pid)) return null
  return parsed
}

export interface LocalStatusOptions {
  platform?: string
  env?: Record<string, string | undefined>
  home?: string
  exists?: (file: string) => boolean
  read?: (file: string) => string | null
  alive?: (pid: number) => boolean
}

/** MokuPilot status on this computer: `{ installed, running, version }`. */
export function mokupilotLocalStatus(
  cfg: Partial<Config> | null | undefined,
  {
    platform = process.platform,
    env = process.env,
    home = homedir(),
    exists = existsSync,
    read = readFileText,
    alive = isAlive,
  }: LocalStatusOptions = {},
): MokupilotStatus {
  if (cfg?.mokupilot === false) return { installed: false, running: false, version: null }
  const app = readMokupilotApp({ home, platform, read, alive })
  const launcher = mokupilotLocalCommand(cfg, { platform, env, home, exists, read })
  const installed = launcher.state === 'ok'
  const running = app !== null
  const version = app?.version ?? (launcher.state === 'ok' ? (launcher.version ?? null) : null)
  return { installed, running, version }
}

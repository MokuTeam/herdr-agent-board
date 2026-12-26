// A node's env file per profile (#507, docs/design/nodes 7.2, 10 item 4): `<state>/node/env/<profile>.env`,
// written by a file sink in `env` format, read for a launch, spawn-agent and `board resume` on every
// board that has it, node or master (#824: a node made the master keeps its files). Values are never
// logged: a refused name is said by its name alone.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sameDir } from '../core/launch/names.ts'
import { type EnvMap, parseEnvFile } from '../core/node-env.ts'
import { DEFAULT_PROFILE } from '../core/profiles.ts'
import { nodeDir } from './node-store.ts'

/** The env file of a profile on a node. */
export const nodeEnvFile = (profile: string): string => join(nodeDir(), 'env', `${profile}.env`)

/** Named env map from `<state>/node/env/<profile>.env` (source label only, never absolute path or values). */
export interface NodeEnvSource {
  name: string
  vars: EnvMap
}

/** A profile's id as one file name: no separator, no dots alone, nothing Windows refuses in a name. */
const fileNamed = (profile: string): boolean =>
  /^[^\\/:*?"<>|\0]{1,64}$/.test(profile) && !/^\.+$/.test(profile) && profile.trim() === profile

/**
 * The profile's env file read, or null when there is none. A name the board keeps for itself is
 * left out and said through `log`, as is a file that is there but cannot be read (by its code) and a
 * profile whose id is no file name.
 */
export function readNodeEnv(profile: string, log: (text: string) => void): EnvMap | null {
  if (!fileNamed(profile)) {
    log(`node env: the profile id ${JSON.stringify(profile)} is no file name: no env file read`)
    return null
  }
  let text: string
  try {
    text = readFileSync(nodeEnvFile(profile), 'utf8')
  } catch (err) {
    const code = (err as { code?: unknown })?.code
    if (code !== 'ENOENT') log(`node env: ${profile}.env not read: ${typeof code === 'string' ? code : 'error'}`)
    return null
  }
  const { vars, refused } = parseEnvFile(text)
  for (const name of refused) log(`node env: ${name} in ${profile}.env is set by the board itself: left out`)
  return vars
}

const isCodexHome = (name: string): boolean => name.toUpperCase() === 'CODEX_HOME'

/**
 * What a Codex gets: the default profile's file, as it has no Claude profile, without CODEX_HOME.
 * config.json's `codexHome` sets that: in a home of the file's the board finds no rollout and has
 * no hooks (#1593).
 */
export function readCodexNodeEnv(log: (text: string) => void): EnvMap | null {
  const all = Object.entries(readNodeEnv(DEFAULT_PROFILE, log) ?? {})
  const vars = all.filter(([name]) => !isCodexHome(name))
  if (vars.length < all.length)
    log(`node env: CODEX_HOME in ${DEFAULT_PROFILE}.env is left out for a Codex: set codexHome in config.json`)
  return vars.length ? Object.fromEntries(vars) : null
}

/**
 * Whether `dir` is the CODEX_HOME of a profile's env file. A Claude session of that profile has it in
 * its own env (Claude gets the file whole), and a Codex it starts must not take it from there (#1593).
 */
export const isNodeEnvCodexHome = (dir: string): boolean =>
  readAllNodeEnvFiles().some(file =>
    Object.entries(file.vars).some(([name, value]) => isCodexHome(name) && sameDir(value, dir)),
  )

/**
 * Reads all `<state>/node/env/*.env` files, `default.env` first and the remaining files sorted
 * deterministically by file name. Never logs secret values.
 */
export function readAllNodeEnvFiles(log: (text: string) => void = () => {}): NodeEnvSource[] {
  const dir = join(nodeDir(), 'env')
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (err) {
    const code = (err as { code?: unknown })?.code
    if (code !== 'ENOENT') log(`node env: directory not read: ${typeof code === 'string' ? code : 'error'}`)
    return []
  }
  const envFiles = names
    .filter(n => n.endsWith('.env'))
    .sort((a, b) => {
      if (a === 'default.env') return -1
      if (b === 'default.env') return 1
      return a < b ? -1 : a > b ? 1 : 0
    })
  const out: NodeEnvSource[] = []
  for (const fileName of envFiles) {
    let text: string
    try {
      text = readFileSync(join(dir, fileName), 'utf8')
    } catch (err) {
      const code = (err as { code?: unknown })?.code
      if (code !== 'ENOENT' && code !== 'EISDIR') {
        log(`node env: ${fileName} not read: ${typeof code === 'string' ? code : 'error'}`)
      }
      continue
    }
    const { vars, refused } = parseEnvFile(text)
    for (const name of refused) log(`node env: ${name} in ${fileName} is set by the board itself: left out`)
    out.push({ name: `node/env/${fileName}`, vars })
  }
  return out
}

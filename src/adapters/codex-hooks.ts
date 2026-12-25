// Codex's hooks.json and its backup, and the trust its config.toml holds for our hooks there: the installer
// records it after herdr has added its hook, a start or a wake once more for what is missing (#1565).
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  codexHookHashes,
  herdrCodexCommand,
  labelHerdrHook,
  planCodexHooks,
  untrustedCodexHooks,
} from '../core/codex-hooks.ts'
import { codexSetting } from '../core/mcp-register.ts'
import { codexHasBoardHooks, editCodexConfig } from './mcp-register.ts'
import { ROOT } from './paths.ts'

export function codexHooksPlan(
  dir: string,
  script: string,
  labels?: Partial<Record<string, string>>,
): { file: string; before: string | null; after: string } {
  const file = join(dir, 'hooks.json')
  let before: string | null = null
  try {
    before = readFileSync(file, 'utf8')
  } catch (err) {
    if (!(err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT')) throw err
  }
  let settings: unknown
  try {
    const text = before?.replace(/^\uFEFF/, '').trim()
    settings = text ? JSON.parse(text) : undefined
  } catch {
    throw new Error(`${file} is not valid JSON; left as it was`)
  }
  const next = planCodexHooks(settings, script, labels)
  const unchanged = before !== null && JSON.stringify(settings) === JSON.stringify(next)
  return { file, before, after: unchanged && before !== null ? before : `${JSON.stringify(next, null, 2)}\n` }
}

export function installCodexHooks(plan: ReturnType<typeof codexHooksPlan>): void {
  if (plan.before === plan.after) return
  if (plan.before !== null) {
    try {
      copyFileSync(plan.file, `${plan.file}.bak-agent-board`, constants.COPYFILE_EXCL)
    } catch (err) {
      if (!(err && typeof err === 'object' && 'code' in err && err.code === 'EEXIST')) throw err
    }
  }
  mkdirSync(dirname(plan.file), { recursive: true })
  writeFileSync(plan.file, plan.after)
}

/** herdr's Codex hook in `dir`'s hooks.json named `label` in /hooks; false when it was already, or is not there. */
export function labelHerdrHookIn(dir: string, label: string, command: string): boolean {
  const file = join(dir, 'hooks.json')
  let settings: unknown
  try {
    settings = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return false
  }
  const next = labelHerdrHook(settings, label, command)
  if (!next) return false
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
  return true
}

/** herdr's hook command in `dir`, as given to herdr and as Codex resolves it: herdr writes the first. */
export const herdrCodexCommands = (dir: string, win = process.platform === 'win32'): string[] => [
  ...new Set([dir, realpathSync(dir)].map(d => herdrCodexCommand(d, win))),
]

/** The trusted hashes of our hooks (`missing`, untrustedCodexHooks) put into config.toml's text. */
export const withCodexTrust = (text: string, missing: ReadonlyMap<string, string>): string =>
  [...missing].reduce((toml, [key, hash]) => codexSetting(toml, ['hooks', 'state', key], 'trusted_hash', hash), text)

/**
 * hooks.json of the Codex home `dir` as Codex names it in `hooks.state`: by the path as given when that is the
 * default ~/.codex, by the resolved one when CODEX_HOME says it (codex-rs/utils/home-dir). They differ for a link.
 */
export const codexHookFiles = (dir: string): string[] => [
  ...new Set([dir, realpathSync(dir)].map(d => join(d, 'hooks.json'))),
]

/**
 * Before Codex starts in the home `dir`: the missing hashes of our own hooks written to its config.toml, so it
 * does not stop at "Hooks need review" for them. Never throws, and says nothing of what the file holds.
 */
export function trustOwnCodexHooks(dir: string, log: (text: string) => void = () => {}): void {
  try {
    if (!codexHasBoardHooks(dir)) return
    const settings: unknown = JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8').replace(/^\uFEFF/, ''))
    const herdrScript = join(dir, `herdr-agent-state.${process.platform === 'win32' ? 'ps1' : 'sh'}`)
    const herdrs = existsSync(herdrScript) ? herdrCodexCommands(dir) : []
    const script = join(ROOT, 'src', 'entrypoints', 'codex-hook.ts')
    const own = codexHookHashes(settings, codexHookFiles(dir), script, herdrs)
    const config = join(dir, 'config.toml')
    if (existsSync(config) && !untrustedCodexHooks(own, readFileSync(config, 'utf8')).size) return
    editCodexConfig(config, text => withCodexTrust(text, untrustedCodexHooks(own, text)))
  } catch {
    log("Codex: the trust of the board's hooks could not be written to its config.toml; it may ask to review them")
  }
}

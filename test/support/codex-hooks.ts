// A Codex home with the board's hooks as install.ts --codex leaves it, and Codex's startup question about them.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { planCodexHooks } from '../../src/core/codex-hooks.ts'
import { root } from './sandbox.ts'

export const codexHookScript = join(root, 'src', 'entrypoints', 'codex-hook.ts')
/** A config.toml Codex reads and the board does not edit: its hook states are an inline table. */
export const LOCKED_CONFIG = '[hooks]\nstate = {}\n'
/** Somebody else's hook, before the board's in each event. */
export const FOREIGN = { hooks: [{ type: 'command', command: 'mempalace hook', timeout: 30 }] }

/** `foreign`: events with that hook; `config`: config.toml's text, none by default. */
export function codexHome(dir: string, { foreign = [], config }: { foreign?: string[]; config?: string } = {}): string {
  mkdirSync(dir, { recursive: true })
  const hooks = Object.fromEntries(foreign.map(event => [event, [FOREIGN]]))
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify(planCodexHooks({ hooks }, codexHookScript)))
  if (config !== undefined) writeFileSync(join(dir, 'config.toml'), config)
  return dir
}

/** What config.toml trusts, key by key. */
export function trustIn(dir: string): Record<string, string> {
  const toml = Bun.TOML.parse(readFileSync(join(dir, 'config.toml'), 'utf8')) as {
    hooks?: { state?: Record<string, { trusted_hash: string }> }
  }
  return Object.fromEntries(Object.entries(toml.hooks?.state ?? {}).map(([key, s]) => [key, s.trusted_hash]))
}

/** The question as Codex 0.180.0 draws it (the same source in 0.178.0). */
export const hooksQuestion = (count: number, marked = 1): string =>
  [
    '',
    '  Hooks need review',
    count === 1 ? '  1 hook is new or changed.' : `  ${count} hooks are new or changed.`,
    '  Hooks can run outside the sandbox after you trust them.',
    '',
    '',
    ...['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"].map(
      (option, i) => `${i + 1 === marked ? '›' : ' '} ${i + 1}. ${option}`,
    ),
    '',
    '  enter confirm · esc skip',
  ].join('\n')

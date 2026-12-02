// `board compact` (#1052): a session's auto-compact window limit on its card (core/compact.ts).
// Launch and resume paths pass `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<tokens>` to Claude Code from
// the card's limit or Settings' default.
//   board compact                    the limit in force and where it comes from
//   board compact --at <300k|never>  this session's own limit (never: use profile settings.json)
//   board compact --clear            its own limit goes: Settings' default applies
// With --session <id|name|pane> (cli.ts), another session's.

import type { CardPatch } from '../adapters/cards.ts'
import { readCard, writeCard } from '../adapters/cards.ts'
import { COMPACT_WINDOW_ENV, compactView, limitText, parseCompactLimit } from '../core/compact.ts'
import type { Card, Config } from '../core/types.ts'

export const COMPACT_USAGE = 'usage: board compact [--at <300k|never>] [--clear] [--session <id|name|pane>]'

/** The flags of `board compact`, from the words after it; a word that is no flag is an error. */
export function parseCompactArgs(words: readonly string[]): { at?: string; clear: boolean } | { error: string } {
  const out: { at?: string; clear: boolean } = { clear: false }
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? ''
    if (w === '--clear') out.clear = true
    else if (w === '--at') {
      const v = words[i + 1]
      if (v === undefined) return { error: COMPACT_USAGE }
      out.at = v
      i++
    } else return { error: `unknown word "${w}". ${COMPACT_USAGE}` }
  }
  if (out.clear && out.at !== undefined) return { error: `--clear goes alone. ${COMPACT_USAGE}` }
  return out
}

/** The card change a `board compact` asks for; null when it only shows. */
export function compactPatch(args: { at?: string; clear: boolean }): CardPatch | { error: string } | null {
  if (args.clear) return { compactAt: '' }
  if (args.at === undefined) return null
  const limit = parseCompactLimit(args.at)
  if (!limit) {
    if (/%$/.test(args.at.trim()))
      return {
        error: `"${args.at}" is a percentage: native auto-compact takes tokens (300k, 1.2m, at least 100k) or never. ${COMPACT_USAGE}`,
      }
    return {
      error: `"${args.at}" is no limit: tokens (300k, 1.2m, at least 100k) or never. ${COMPACT_USAGE}`,
    }
  }
  return { compactAt: limitText(limit) }
}

/** What `board compact` prints for a session: the limit in force and where it comes from. */
export function compactLine(card: Card | null, cfg: Pick<Config, 'compact'>): string {
  const view = compactView(card, cfg.compact)
  if (!view) return 'compact: off (uses profile settings.json) · set one: board compact --at 300k'
  if (view.source === 'session')
    return `compact: ${view.limit}, this session's own (${COMPACT_WINDOW_ENV}=${view.tokens})`
  if (view.source === 'default')
    return `compact: ${view.limit}, Settings' default (${COMPACT_WINDOW_ENV}=${view.tokens})`
  if (view.source === 'never') return "compact: never, this session's own (uses profile settings.json)"
  return 'compact: off'
}

/** `board compact ...` for the session `key`: changes its card when asked, prints its line. */
export function compactCli(key: string, words: readonly string[], cfg: Pick<Config, 'compact'>): string {
  const args = parseCompactArgs(words)
  if ('error' in args) throw new Error(args.error)
  const patch = compactPatch(args)
  if (patch && 'error' in patch) throw new Error(String(patch.error))
  if (patch) writeCard(key, patch)
  const line = compactLine(readCard(key), cfg)
  return patch ? `ok · ${line} · applies on next start or wake` : line
}

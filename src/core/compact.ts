// Auto-compact (#1052): the board drives Claude Code's native auto-compact window at launch and
// resume (`CLAUDE_CODE_AUTO_COMPACT_WINDOW=<tokens>`). Pure: the rules here decide; the launch
// and resume paths pass the environment variable, and nothing types /compact.
//
// The limit is a session's own (`compactAt` on its card: tokens, or "never") or else Settings'
// default (config.json `compact.at`), off in both places unless set (the profile's settings.json
// applies when unset or "never").
import type { Card } from './types.ts'

/** Environment variable Claude Code reads at launch for its native auto-compact window. */
export const COMPACT_WINDOW_ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'

/** A limit: so many tokens for CLAUDE_CODE_AUTO_COMPACT_WINDOW, or never for this session. */
export type CompactLimit = { tokens: number } | 'never'

/** Native auto-compact accepts windows starting at 100k tokens. */
export const MIN_COMPACT_TOKENS = 100_000
export const MAX_COMPACT_TOKENS = 100_000_000

/**
 * A limit as the owner wrote it: `300k`, `1.2m`, `250000`, `never` (a number is tokens).
 * Null for anything else (including percentages), or a limit outside MIN_COMPACT_TOKENS..MAX_COMPACT_TOKENS.
 */
export function parseCompactLimit(v: unknown): CompactLimit | null {
  if (typeof v === 'number')
    return Number.isFinite(v) && v >= MIN_COMPACT_TOKENS && v <= MAX_COMPACT_TOKENS ? { tokens: Math.round(v) } : null
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase().replace(/\s+/g, '').replace(',', '.')
  if (s === 'never') return 'never'
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(s)
  if (!m) return null
  const n = Number(m[1]) * (m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1000 : 1)
  return n >= MIN_COMPACT_TOKENS && n <= MAX_COMPACT_TOKENS ? { tokens: Math.round(n) } : null
}

/** A limit as the board writes it on a card and in config.json, and shows it: `300k`, `never`. */
export function limitText(limit: CompactLimit): string {
  if (limit === 'never') return 'never'
  // Exact, as the owner wrote it: 1.25m stays 1.25m, 125000 is 125k.
  const n = limit.tokens
  if (n >= 1_000_000 && n % 1000 === 0) return `${n / 1_000_000}m`
  if (n % 100 === 0) return `${n / 1000}k`
  return String(n)
}

/** Settings' default (config.json `compact`): `{ at }` or a bare limit; off when it has none. */
export function compactConfig(v: unknown): { at: { tokens: number } | null } {
  const o = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : { at: v }
  const at = parseCompactLimit(o.at)
  return { at: at === 'never' ? null : at }
}

/** Settings' default limit as written (`300k`), '' for off: what the page shows checked. */
export function compactDefaultText(v: unknown): string {
  const at = compactConfig(v).at
  return at ? limitText(at) : ''
}

/** Where a session's limit comes from: its own card, Settings' default, its own "never", or nowhere. */
export type CompactSource = 'session' | 'default' | 'never' | 'off'

export interface CompactRule {
  /** The limit in force; null for none (off, or never). */
  limit: { tokens: number } | null
  source: CompactSource
}

/** The rule in force for a session: its own limit beats the default, its own "never" beats both. */
export function compactRule(card: Pick<Card, 'compactAt'> | null | undefined, cfg: unknown): CompactRule {
  const def = compactConfig(cfg)
  const own = parseCompactLimit(card?.compactAt)
  if (own === 'never') return { limit: null, source: 'never' }
  if (own) return { limit: own, source: 'session' }
  return def.at ? { limit: def.at, source: 'default' } : { limit: null, source: 'off' }
}

/** Token window for CLAUDE_CODE_AUTO_COMPACT_WINDOW from card + config, or null when unset / never. */
export function compactWindowTokens(card: Pick<Card, 'compactAt'> | null | undefined, cfg: unknown): number | null {
  return compactRule(card, cfg).limit?.tokens ?? null
}

/** A session's auto-compact as the board shows it (Item.compact, the sheet and `board compact`). */
export interface CompactView {
  /** Its own limit as written (`300k`, `never`), '' for none: Settings' default applies. */
  own: string
  /** The limit in force as written, '' for none, and where it comes from. */
  limit: string
  source: CompactSource
  /** That limit in tokens; null when off or never. */
  tokens: number | null
}

/**
 * A session's auto-compact for the board, or null when there is nothing to show: no limit of its
 * own and Settings has no default.
 */
export function compactView(card: Card | null | undefined, cfg: unknown): CompactView | null {
  const ownLimit = parseCompactLimit(card?.compactAt)
  const own = ownLimit ? limitText(ownLimit) : ''
  const rule = compactRule(card, cfg)
  if (!own && rule.source === 'off') return null
  return {
    own,
    limit: rule.limit ? limitText(rule.limit) : '',
    source: rule.source,
    tokens: rule.limit?.tokens ?? null,
  }
}

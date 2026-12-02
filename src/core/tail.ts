// Last turns of a session (`board tail <name|key> [-n N]`, #765): parses flags and formats
// `GET /api/session/<key>` into a card status line plus the last N user/assistant turns.

export const DEFAULT_TAIL_TURNS = 6
export const MAX_TAIL_TURNS = 60
export const TAIL_TURN_CAP = 1000

const USAGE = 'usage: board tail <name|key> [-n <N>]'
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function capText(s: string, max: number): string {
  if (s.length <= max) return s
  let end = Math.max(max - 1, 0)
  const last = s.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return `${s.slice(0, end).trimEnd()}…`
}

const oneLine = (v: unknown, max: number): string =>
  typeof v === 'string' && v.trim() ? capText(v.replace(/\s+/g, ' ').trim(), max) : ''

function parseCount(raw: string | undefined): number | { error: string } {
  if (!raw) return { error: `-n needs a number from 1 to ${MAX_TAIL_TURNS}` }
  const n = /^\d+$/.test(raw) ? Number(raw) : 0
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_TAIL_TURNS
    ? n
    : { error: `-n must be an integer from 1 to ${MAX_TAIL_TURNS}` }
}

/** Parse `board tail` arguments (before `--`: `-n N`, `-nN`, `--turns N`, `--lines N`; after `--`: literal). */
export function parseTailArgs(rest: readonly string[]): { to: string; turns: number } | { error: string } {
  let turns = DEFAULT_TAIL_TURNS
  const words: string[] = []
  let literal = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? ''
    if (!literal && arg === '--') {
      literal = true
      continue
    }
    if (
      !literal &&
      (arg === '-n' || arg === '--turns' || arg === '--lines' || (arg.startsWith('-n') && arg.length > 2))
    ) {
      const n = parseCount(arg.startsWith('-n') && arg.length > 2 ? arg.slice(2) : rest[++i])
      if (typeof n !== 'number') return n
      turns = n
      continue
    }
    if (!literal && arg.startsWith('-')) return { error: `unknown option "${arg}"; ${USAGE}` }
    words.push(arg)
  }
  const to = words.join(' ').trim()
  return to ? { to, turns } : { error: USAGE }
}

/** Format `GET /api/session/<key>` JSON into a card status line and the last N user/assistant turns. */
export function formatTail(
  detail: Record<string, unknown>,
  opts: { turns?: number; cap?: number; device?: string } = {},
): string {
  const turns = opts.turns ?? DEFAULT_TAIL_TURNS
  const cap = opts.cap ?? TAIL_TURN_CAP
  const item = isRec(detail.item) ? detail.item : {}
  const name = oneLine(item.name || item.autoName || item.key || 'session', 80)
  const cat = oneLine(item.category, 40)
  const dev = oneLine(opts.device || item.device, 40)
  const parts = [
    cat ? `${name} [${cat}]` : name,
    oneLine(item.agent, 24),
    dev ? `node ${dev}` : '',
    item.sleeping === true ? 'asleep' : oneLine(item.status || item.column || 'idle', 24),
    ...[
      ['doing', item.doing],
      ['waiting', item.wait],
      ['asks', item.question || item.ask],
      ['done', item.result],
    ].map(([k, v]) => {
      const s = oneLine(v, 120)
      return s ? `${k}: ${s}` : ''
    }),
  ].filter(Boolean)
  const header = parts.join(' · ')
  const conv = Array.isArray(detail.conversation) ? detail.conversation : []
  const kept = conv.flatMap(raw => {
    if (!isRec(raw) || (raw.role !== 'user' && raw.role !== 'assistant') || typeof raw.text !== 'string') return []
    const clean = raw.text
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
      .trim()
    return clean ? [{ role: raw.role, text: capText(clean, cap) }] : []
  })
  const slice = kept.slice(-turns)
  return slice.length
    ? [header, ...slice.map(t => `${t.role}: ${t.text}`)].join('\n\n')
    : `${header}\n\n(no conversation turns)`
}

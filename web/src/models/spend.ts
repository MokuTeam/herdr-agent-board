// Web model and response guards for token spend (#636, #1003).
import {
  addDays,
  type CardSpend,
  formatTokens,
  isSpendReport,
  type SessionSpend,
  type SpendCounts,
} from '../../../src/core/spend.ts'
import type { Lang, Translator } from '../../../src/core/types.ts'

export { isSpendReport }
export type SpendView = 'week' | 'day' | 'weeks'
export const SPEND_VIEWS: readonly SpendView[] = ['week', 'day', 'weeks']

export function spendSheetLine(spend: SessionSpend, today: string, t: Translator): string {
  const c = spend.total
  const cache = c.cacheRead + c.cacheWrite
  const base = t('spend.sheetLine', {
    total: formatTokens(c.total),
    input: formatTokens(c.input),
    output: formatTokens(c.output),
    cache: formatTokens(cache),
  })
  const todayCount = spend.byDay[today]?.total ?? 0
  if (todayCount > 0 && todayCount < c.total) {
    return `${base} · ${t('spend.sheetToday', { today: formatTokens(todayCount) })}`
  }
  return base
}

export function spendSheetTooltip(spend: CardSpend, today: string, t: Translator): string {
  const c = spend.total
  const parts = [
    `${t('spend.total')}: ${c.total.toLocaleString()}`,
    `${t('spend.in')}: ${c.input.toLocaleString()}`,
    `${t('spend.out')}: ${c.output.toLocaleString()}`,
    `${t('spend.cacheRead')}: ${c.cacheRead.toLocaleString()}`,
    `${t('spend.cacheWrite')}: ${c.cacheWrite.toLocaleString()}`,
    t('spend.responses', { n: c.responses }),
  ]
  const todayCount = spend.byDay[today]?.total ?? 0
  if (todayCount > 0) parts.push(t('spend.sheetToday', { today: todayCount.toLocaleString() }))
  // A card that followed its session to other ids (#1119): how many of its sessions the numbers cover.
  if (spend.chain) {
    parts.push(t('spend.chain', { n: spend.chain.sessions, counted: spend.chain.counted }))
    if (spend.chain.agy > 0) parts.push(t('spend.chainAgy', { n: spend.chain.agy }))
    if (spend.chain.missing > 0) parts.push(t('spend.chainMissing', { n: spend.chain.missing }))
    if (spend.chain.elsewhere > 0) parts.push(t('spend.chainElsewhere', { n: spend.chain.elsewhere }))
  }
  return parts.join(' · ')
}

export function weekRange(anchorDay: string, weeks = 1): { from: string; to: string; days: string[] } {
  const from = addDays(anchorDay, 1 - weeks * 7)
  const days = Array.from({ length: weeks * 7 }, (_, i) => addDays(from, i))
  return { from, to: anchorDay, days }
}

export function shortDayHead(date: string, lang: Lang): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(lang, {
    weekday: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

export function cellTooltip(c: SpendCounts, t: Translator): string {
  return [
    `${t('spend.total')}: ${c.total.toLocaleString()}`,
    `${t('spend.in')}: ${c.input.toLocaleString()}`,
    `${t('spend.out')}: ${c.output.toLocaleString()}`,
    `${t('spend.cache')}: ${(c.cacheRead + c.cacheWrite).toLocaleString()}`,
    t('spend.responses', { n: c.responses }),
  ].join(' · ')
}

export function spendModelName(model: string): string {
  if (!/^(claude|gemini|gpt)-/.test(model)) return model
  return model
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .replace(/(\d)-(\d)/, '$1.$2')
    .replace(/-tiered-/, '-')
    .split('-')
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
    .replace(/^Gpt /, 'GPT-')
}

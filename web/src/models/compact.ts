// Auto-compact on the sheet (#1052, src/core/compact.ts): whether a session's card offers it,
// and what its limit field shows when empty (Settings' default, or profile default).
import type { CompactView } from '../../../src/core/compact.ts'
import type { Item, Translator } from '../../../src/core/types.ts'

/** A Claude session in a pane of its own offers it: while its card is open, or once anything is set or in force. */
export const offersCompact = (item: Pick<Item, 'agent' | 'day' | 'call' | 'compact'>, open: boolean): boolean =>
  item.agent === 'claude' && !item.day && !item.call && (open || !!item.compact)

export const compactLabel = (t: Translator): string => t('compact.label')

/** The limit field empty: Settings' default it follows, else profile default and what can be typed. */
export function compactPlaceholder(view: CompactView | undefined, def: string, t: Translator): string {
  const limit = view?.source === 'default' ? view.limit : def
  return limit ? t('compact.byDefault', { limit }) : t('compact.offHint')
}

// Texts of auto-compact (#1052, core/compact.ts): Settings' default, a session's own limit on its
// sheet, and compaction notices in the conversation. Merged into the board's dictionaries by
// strings.ts (same rules: {name} placeholders, arrays are plural forms).

import type { Lang } from '../types.ts'

export const COMPACT_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    // Settings (the gear): the default CLAUDE_CODE_AUTO_COMPACT_WINDOW for Claude sessions without one of their own
    'set.compact': 'Auto-compact',
    'set.compact.off': 'Profile default (settings.json)',
    'set.compact.tokens': 'At {tokens} tokens',
    'err.compactAt':
      '"{value}" is no limit: tokens (300k, 1.2m, at least 100k) or never (percentages are not supported)',
    // the sheet's card
    'compact.label': 'Compact at',
    'compact.byDefault': 'Default: {limit} (tokens, e.g. 300k, or never; next start/wake)',
    'compact.offHint': 'Profile default: 300k or never (applies on next start/wake)',
    // the conversation
    'compact.notice': 'Compacted',
    'compact.noticeAuto': 'Compacted by Claude Code',
  },
  ru: {
    'set.compact': 'Автокомпакт',
    'set.compact.off': 'По профилю (settings.json)',
    'set.compact.tokens': 'На {tokens} токенов',
    'err.compactAt': '«{value}» не порог: токены (300k, 1.2m, не меньше 100k) или never (проценты не поддерживаются)',
    'compact.label': 'Сжать на',
    'compact.byDefault': 'По умолчанию: {limit} (токены, например 300k, или never; с нового запуска/пробуждения)',
    'compact.offHint': 'Из профиля: 300k или never (с нового запуска/пробуждения)',
    'compact.notice': 'Сжато',
    'compact.noticeAuto': 'Сжато Claude Code',
  },
}

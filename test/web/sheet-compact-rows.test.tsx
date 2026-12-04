// Auto-compact on the sheet's card (#1052, SheetCard's CompactRows): a Claude session's own
// limit; nothing for a pi session, nor for a Claude one with nothing set while folded.
import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CompactView } from '../../src/core/compact.ts'
import { SheetCard } from '../../web/src/components/sheet/SheetCard.tsx'
import { I18nProvider } from '../../web/src/i18n/I18nProvider.tsx'
import { BoardContext } from '../../web/src/state/BoardProvider.tsx'
import { board, item, payload } from './support/board.tsx'

const AT = new Date(2026, 10, 12, 14, 5).getTime()
const view = (fields: Partial<CompactView> = {}): CompactView => ({
  own: '300k',
  limit: '300k',
  source: 'session',
  tokens: 300_000,
  ...fields,
})
const card = (it: ReturnType<typeof item>, open: boolean, compactDefault = '', lang = 'en') =>
  renderToStaticMarkup(
    <I18nProvider lang={lang}>
      <BoardContext.Provider value={board({ data: payload({ items: [it], compactDefault }), now: AT })}>
        <SheetCard item={it} open={open} disabled={false} />
      </BoardContext.Provider>
    </I18nProvider>,
  )

test("a Claude session's own limit shows when folded or open", () => {
  const html = card(item({ key: 'a', agent: 'claude', compact: view() }), false)
  expect(html).toContain('Compact at')
  expect(html).toContain('id="compactAt"')
  expect(html).toContain('>300k</textarea>')
  // In Russian too.
  expect(card(item({ key: 'a', agent: 'claude', compact: view() }), false, '', 'ru')).toContain('Сжать на')
})

test("nothing set: folded, no row; open, the empty field says Settings' default or profile default", () => {
  const plain = item({ key: 'b', agent: 'claude' })
  expect(card(plain, false)).not.toContain('Compact at')
  expect(card(plain, true)).toContain('placeholder="Profile default: 300k or never (applies on next start/wake)"')
  expect(card(plain, true, '400k')).toContain(
    'placeholder="Default: 400k (tokens, e.g. 300k, or never; next start/wake)"',
  )
})

test('a pi session, a MokuPilot day session: no auto-compact on their card', () => {
  expect(card(item({ key: 'c', agent: 'pi' }), true)).not.toContain('Compact at')
  expect(card(item({ key: 'd', agent: 'claude', day: true }), true)).not.toContain('Compact at')
})

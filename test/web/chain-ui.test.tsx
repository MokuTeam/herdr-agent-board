// The chain of a card's native sessions on the page (#1119): the sheet's spend tooltip says how many
// of the card's sessions the number covers and how many agy ones it does not; the sheet's line under
// the name shows the chain as provider marks with their times; the card's provider mark names the
// chain. A card with no chain draws as before.
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { CardSpend } from '../../src/core/spend.ts'
import type { Item } from '../../src/core/types.ts'
import { longWhen, shortWhen } from '../../src/core/when-format.ts'
import { isSessionDetail } from '../../web/src/api/client.ts'
import { Card } from '../../web/src/components/Card.tsx'
import { SheetHead } from '../../web/src/components/sheet/SheetHead.tsx'
import { chainFact, sheetHead } from '../../web/src/models/sheet.ts'
import { spendSheetTooltip } from '../../web/src/models/spend.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { byId, findAll, hasClass } from './support/markup.ts'

const en = translator('en')
const ru = translator('ru')
const NOW = Date.now()
const MOVED_1 = NOW - 3 * 3_600_000
const MOVED_2 = NOW - 3_600_000
const CHAIN: NonNullable<Item['chain']> = [
  { provider: 'claude', profile: 'work', session: 's-old', to: MOVED_1 },
  { provider: 'agy', session: 'g-mid', from: MOVED_1, to: MOVED_2 },
  { provider: 'claude', profile: 'default', session: 's new 100% Проект', from: MOVED_2 },
]

const counts = (total: number) => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, total, responses: 2 })
const SPEND: CardSpend = { total: counts(6500), byDay: { '2026-11-23': counts(6500) } }

describe("the sheet's spend tooltip", () => {
  test('says how many of the card’s sessions it covers and how many agy ones it does not', () => {
    const plain = spendSheetTooltip(SPEND, '2026-11-23', en)
    const chained = spendSheetTooltip(
      { ...SPEND, chain: { sessions: 3, counted: 2, agy: 1, missing: 0, elsewhere: 0 } },
      '2026-11-23',
      en,
    )
    expect(chained).toBe(
      `${plain} · Counted 2 of 3 sessions of this card · 1 Antigravity session not counted: no spend for Antigravity yet`,
    )
    expect(
      spendSheetTooltip(
        { ...SPEND, chain: { sessions: 2, counted: 2, agy: 0, missing: 0, elsewhere: 0 } },
        '2026-11-23',
        en,
      ),
    ).toBe(`${plain} · Counted 2 of 2 sessions of this card`)
    const ruPlain = spendSheetTooltip(SPEND, '2026-11-23', ru)
    expect(
      spendSheetTooltip(
        { ...SPEND, chain: { sessions: 5, counted: 3, agy: 2, missing: 0, elsewhere: 0 } },
        '2026-11-23',
        ru,
      ),
    ).toBe(
      `${ruPlain} · Учтено 3 из 5 сессий карточки · 2 сессии Antigravity не учтены: расход Antigravity пока не считается`,
    )
  })

  test('names the sessions not read (no file here, or another agent) and the ones counted on another card', () => {
    const plain = spendSheetTooltip(SPEND, '2026-11-23', en)
    const cover = { sessions: 6, counted: 2, agy: 0, missing: 3, elsewhere: 1 }
    expect(spendSheetTooltip({ ...SPEND, chain: cover }, '2026-11-23', en)).toBe(
      `${plain} · Counted 2 of 6 sessions of this card · 3 sessions not counted: their files are not here, or they are another agent's · 1 session counted on another card`,
    )
    expect(spendSheetTooltip({ ...SPEND, chain: { ...cover, missing: 1, sessions: 4 } }, '2026-11-23', en)).toContain(
      " · 1 session not counted: its file is not here, or it is another agent's · ",
    )
    const ruPlain = spendSheetTooltip(SPEND, '2026-11-23', ru)
    expect(
      spendSheetTooltip({ ...SPEND, chain: { ...cover, missing: 1, elsewhere: 5, sessions: 8 } }, '2026-11-23', ru),
    ).toBe(
      `${ruPlain} · Учтено 2 из 8 сессий карточки · 1 сессия не учтена: её файла здесь нет, или это сессия другого агента · 5 сессий учтено на других карточках`,
    )
    const ruMissing = (missing: number) =>
      spendSheetTooltip({ ...SPEND, chain: { ...cover, missing, sessions: missing + 3 } }, '2026-11-23', ru)
    expect(ruMissing(2)).toContain(' · 2 сессии не учтены: их файлов здесь нет, или это сессии другого агента · ')
    expect(ruMissing(5)).toContain(' · 5 сессий не учтено: их файлов здесь нет, или это сессии другого агента · ')
  })

  test('a spend with no chain says what it said before', () => {
    expect(spendSheetTooltip(SPEND, '2026-11-23', en)).toBe(
      'Total tokens: 6,500 · in: 6,500 · out: 0 · cache read: 0 · cache write: 0 · 2 responses · today 6,500',
    )
  })

  test('the detail guard takes a spend with what its chain covers, and refuses a malformed one', () => {
    const base = { item: { key: 's1' }, conversation: [], screen: '', dialog: null, checkout: false }
    expect(isSessionDetail({ ...base, spend: SPEND })).toBe(true)
    const cover = { sessions: 3, counted: 2, agy: 1, missing: 0, elsewhere: 0 }
    expect(isSessionDetail({ ...base, spend: { ...SPEND, chain: cover } })).toBe(true)
    // What it does not count, and why, is part of it.
    expect(isSessionDetail({ ...base, spend: { ...SPEND, chain: { sessions: 3, counted: 2, agy: 1 } } })).toBe(false)
    expect(isSessionDetail({ ...base, spend: { ...SPEND, chain: { sessions: 3, counted: 'two', agy: 1 } } })).toBe(
      false,
    )
    expect(isSessionDetail({ ...base, spend: { ...SPEND, chain: null } })).toBe(false)
  })
})

describe("the chain in the sheet's line under the name", () => {
  test('a mark per session, oldest first, each but the first with the time it began', () => {
    const fact = chainFact({ chain: CHAIN }, NOW, en)
    expect(fact).toEqual({
      title: 'Sessions of this card: Claude → Antigravity → Claude',
      earlier: 0,
      chain: [
        { agent: 'claude', when: '', title: `Claude until ${longWhen(MOVED_1, en, NOW)}` },
        {
          agent: 'agy',
          when: shortWhen(MOVED_1, en, NOW),
          title: `Antigravity from ${longWhen(MOVED_1, en, NOW)} to ${longWhen(MOVED_2, en, NOW)}`,
        },
        { agent: 'claude', when: shortWhen(MOVED_2, en, NOW), title: `Claude since ${longWhen(MOVED_2, en, NOW)}` },
      ],
    })
    expect(chainFact({ chain: CHAIN }, NOW, ru)?.title).toBe('Сессии карточки: Claude → Antigravity → Claude')
    expect(chainFact({ chain: CHAIN }, NOW, ru)?.chain[1]?.title).toBe(
      `Antigravity с ${longWhen(MOVED_1, ru, NOW)} до ${longWhen(MOVED_2, ru, NOW)}`,
    )
    // A card with no chain, or one link: nothing.
    expect(chainFact({}, NOW, en)).toBeNull()
    expect(chainFact({ chain: CHAIN.slice(-1) }, NOW, en)).toBeNull()
  })

  test('it is the last fact of the line; a card without it has the line it had', () => {
    const it = item({ key: 'a', workspace: 'web', activity: NOW - 5.5 * 60_000, context: 2000 })
    const before = sheetHead(it, { missing: false, now: NOW, t: en })
    expect(before.meta).toEqual([{ before: 'workspace ', name: 'web', after: '' }, 'active 5 min ago', 'context 2k'])
    const after = sheetHead({ ...it, chain: CHAIN }, { missing: false, now: NOW, t: en })
    const fact = chainFact({ chain: CHAIN }, NOW, en)
    if (!fact) throw new Error('expected the chain')
    expect(after.meta.slice(0, -1)).toEqual(before.meta)
    expect(after.meta.at(-1)).toEqual(fact)
    expect(after.metaTitle).toBe(before.metaTitle)
  })

  test('drawn as provider marks with their times, each mark saying its session', () => {
    const it = item({ key: 's new 100% Проект', workspace: 'web', agent: 'claude', chain: CHAIN })
    const nodes = renderInBoard(
      <SheetHead item={it} missing={false} />,
      board({ data: payload({ items: [it] }), ui: { open: it.key } }),
      'en',
    )
    const meta = byId(nodes, 'sheet-meta')
    const chain = findAll([meta], el => hasClass(el, 'sheet-chain'))
    expect(chain).toHaveLength(1)
    expect(chain[0]?.attrs.get('title')).toBe('Sessions of this card: Claude → Antigravity → Claude')
    // For a screen reader: a group named by the chain.
    expect(chain[0]?.attrs.get('role')).toBe('group')
    expect(chain[0]?.attrs.get('aria-label')).toBe('Sessions of this card: Claude → Antigravity → Claude')
    const marks = findAll([meta], el => hasClass(el, 'provider-mark'))
    expect(marks.map(m => m.attrs.get('data-provider'))).toEqual(['claude', 'agy', 'claude'])
    const titles = chainFact(it, Date.now(), en)?.chain.map(m => m.title) ?? []
    expect(marks.map(m => m.attrs.get('aria-label'))).toEqual(titles)
    expect(findAll([meta], el => hasClass(el, 'chain-arrow'))).toHaveLength(2)
    expect(findAll([meta], el => hasClass(el, 'chain-when'))).toHaveLength(2)
    // The facts before it, with their separators, as they were.
    expect(findAll([meta], el => hasClass(el, 'sep'))).toHaveLength(1)

    const { chain: _, ...unchained } = it
    const plain = renderInBoard(
      <SheetHead item={unchained} missing={false} />,
      board({ data: payload({ items: [it] }), ui: { open: it.key } }),
      'en',
    )
    expect(findAll([byId(plain, 'sheet-meta')], el => hasClass(el, 'sheet-chain'))).toEqual([])
    expect(findAll([byId(plain, 'sheet-meta')], el => hasClass(el, 'provider-mark'))).toEqual([])
  })
})

describe('a long chain in the line under the name', () => {
  const MOVED_3 = NOW - 1_800_000
  const MOVED_4 = NOW - 600_000
  const LONG: NonNullable<Item['chain']> = [
    { provider: 'claude', session: 's-1', to: MOVED_1 - 3_600_000 },
    { provider: 'agy', session: 'g-2', from: MOVED_1 - 3_600_000, to: MOVED_1 },
    { provider: 'claude', session: 's-3', from: MOVED_1, to: MOVED_3 },
    { provider: 'agy', session: 'g-4', from: MOVED_3, to: MOVED_4 },
    { provider: 'claude', session: 's 5', from: MOVED_4 },
  ]

  test('shows its newest three sessions and how many came before; its name has them all', () => {
    const fact = chainFact({ chain: LONG }, NOW, en)
    expect(fact?.earlier).toBe(2)
    expect(fact?.chain.map(m => [m.agent, m.when])).toEqual([
      ['claude', shortWhen(MOVED_1, en, NOW)],
      ['agy', shortWhen(MOVED_3, en, NOW)],
      ['claude', shortWhen(MOVED_4, en, NOW)],
    ])
    expect(fact?.title).toBe('Sessions of this card: Claude → Antigravity → Claude → Antigravity → Claude')

    const it = item({ key: 's 5', workspace: 'web', agent: 'claude', chain: LONG })
    const nodes = renderInBoard(
      <SheetHead item={it} missing={false} />,
      board({ data: payload({ items: [it] }), ui: { open: it.key } }),
      'en',
    )
    const chain = findAll([byId(nodes, 'sheet-meta')], el => hasClass(el, 'sheet-chain'))[0]
    if (!chain) throw new Error('expected the chain')
    expect(chain.attrs.get('aria-label')).toBe(fact?.title)
    const earlier = findAll([chain], el => hasClass(el, 'chain-earlier'))
    expect(
      earlier.map(el => [
        el.children.map(c => (c.kind === 'text' ? c.text : '')).join(''),
        el.attrs.get('aria-hidden'),
      ]),
    ).toEqual([['+2', 'true']])
    expect(findAll([chain], el => hasClass(el, 'provider-mark')).map(m => m.attrs.get('data-provider'))).toEqual([
      'claude',
      'agy',
      'claude',
    ])
    expect(findAll([chain], el => hasClass(el, 'chain-arrow'))).toHaveLength(3)
  })
})

describe("the card's provider mark", () => {
  const noop = () => {}
  const mark = (fields: Parameters<typeof item>[0], lang = 'en') => {
    const it = item(fields)
    const nodes = renderInBoard(
      <Card
        item={it}
        selected={false}
        busy={undefined}
        placeholder={false}
        launch={undefined}
        onPointerDown={noop}
        onClick={noop}
        onKeyDown={noop}
      />,
      board({ data: payload({ items: [it] }) }),
      lang,
    )
    return findAll(nodes, el => hasClass(el, 'provider-mark'))[0]
  }

  test('names the chain after its provider and model', () => {
    const tip = mark({ key: 'k', agent: 'claude', model: 'Opus 4.6', chain: CHAIN })
    expect(tip?.attrs.get('title')).toBe('Claude · Opus 4.6 · Sessions of this card: Claude → Antigravity → Claude')
    expect(tip?.attrs.get('aria-label')).toBe(tip?.attrs.get('title'))
    expect(mark({ key: 'k', agent: 'agy', chain: CHAIN.slice(0, 2) }, 'ru')?.attrs.get('title')).toBe(
      'Antigravity · Сессии карточки: Claude → Antigravity',
    )
  })

  test('with no chain, or a chain of one link, says what it said before', () => {
    expect(mark({ key: 'k', agent: 'claude', model: 'Opus 4.6' })?.attrs.get('title')).toBe('Claude · Opus 4.6')
    expect(mark({ key: 'k', agent: 'claude', model: 'Opus 4.6', chain: CHAIN.slice(-1) })?.attrs.get('title')).toBe(
      'Claude · Opus 4.6',
    )
  })
})

// A card's move to the other agent as the card shows it (#1119, components/Card.tsx SwitchLine and
// CardActions, models/switch.ts switchLine): under way with its phase, kept as it is with why and Give
// up, given up from this page until the board drops it, and for ten minutes after how it ended; what
// types into its pane gray with the service's words. A card with no move: as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { BoardPayload } from '../../src/core/payload.ts'
import type { ItemSwitchEnd } from '../../src/core/switch-block.ts'
import type { Item } from '../../src/core/types.ts'
import { Board } from '../../web/src/components/Board.tsx'
import { switchHeld, switchLine } from '../../web/src/models/switch.ts'
import {
  armGiveUp,
  disarmGiveUp,
  GAVE_UP_MS,
  gaveUpMoves,
  markGaveUp,
  settleGaveUp,
} from '../../web/src/state/switch-gave-up.ts'
import { board, item, payload, renderInBoard } from './support/board.tsx'
import { bothCards, CATEGORIES, drawBoth } from './support/board-scene.tsx'
import { type Element, find, findAll, hasClass, type Node } from './support/markup.ts'

const t = translator('en')
const ru = translator('ru')
const MIN = 60_000
const NAME = 'Счёт 50% x'
const KEY = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const card = (fields: Partial<Item> = {}) =>
  item({ key: KEY, session: KEY, name: NAME, agent: 'claude', category: 'proj', column: 'idle', ...fields })

const text = (nodes: Node[]): string => nodes.map(n => (n.kind === 'text' ? n.text : text(n.children))).join('')
/** The card as the React board draws it. */
function drawn(it: Item, lang = 'en'): Element {
  const { react } = drawBoth({ items: [it], lang })
  return find(react, el => el.tag === 'article' && el.attrs.get('data-key') === it.key)
}
/** The card as the React board draws it on a node's own page (#744). */
function onNodePage(it: Item): Element {
  const nodeMaster = { name: 'Office' } as BoardPayload['nodeMaster']
  const data = payload({ items: [it], categories: CATEGORIES, ...(nodeMaster && { nodeMaster }) })
  return find(
    renderInBoard(<Board />, board({ data })),
    el => el.tag === 'article' && el.attrs.get('data-key') === it.key,
  )
}
const lineOf = (el: Element): Element | undefined => findAll([el], x => hasClass(x, 'switch') && hasClass(x, 'now'))[0]
const button = (el: Element, act: string): Element | undefined =>
  findAll([el], x => x.tag === 'button' && x.attrs.get('data-act') === act)[0]

afterEach(() => gaveUpMoves.set(new Map()))

describe('the line', () => {
  test('under way: where it is, in the accent; Sleep and Write gray with the service’s words', () => {
    const el = drawn(card({ switching: { to: 'agy', phase: 'exiting', at: Date.now() } }))
    const line = lineOf(el)
    expect(line && hasClass(line, 'moving')).toBe(true)
    expect(text(line ? [line] : [])).toBe('Moving to agyleaving its pane')
    expect(line?.attrs.get('title')).toBe('Moving to agy: leaving its pane')
    const words = t('switch.moving', { name: NAME })
    for (const act of ['sleep', 'write'])
      expect([act, button(el, act)?.attrs.has('disabled'), button(el, act)?.attrs.get('title')]).toEqual([
        act,
        true,
        words,
      ])
    expect(button(el, 'giveUp')).toBeUndefined()
    // In Russian, for each phase.
    for (const phase of ['checked', 'exiting', 'asleep', 'written', 'starting', 'committing'] as const)
      expect(switchLine({ name: NAME, switching: { to: 'claude', phase, at: 1 } }, ru)?.detail).toBe(
        ru(`switch.phase.${phase}`, { target: 'Claude Code' }),
      )
  })

  test('kept as it is: why, the way out in its title, and Give up; a kept move with no command, why alone', () => {
    const why = 'The card did not follow'
    const how = `board switch ${KEY} --give-up`
    const el = drawn(card({ pane: null, switching: { to: 'agy', phase: 'committing', at: 1, kept: { why, how } } }))
    const line = lineOf(el)
    expect(line && hasClass(line, 'kept')).toBe(true)
    expect(line?.attrs.get('title')).toBe(t('switch.kept', { why, how }))
    expect(text(line ? [line] : [])).toBe(`Move kept${why}Give up`)
    expect(button(el, 'giveUp')?.attrs.has('disabled')).toBe(false)
    // Review point 1: no command named.
    const bare = drawn(card({ pane: null, switching: { to: 'agy', phase: 'committing', at: 1, kept: { why } } }))
    expect(lineOf(bare)?.attrs.get('title')).toBe(why)
    expect(button(bare, 'giveUp')).toBeDefined()
    // On a node's own page its master gives it up (the route refuses it there): why and how, no Give up.
    const node = onNodePage(
      card({ pane: null, switching: { to: 'agy', phase: 'committing', at: 1, kept: { why, how } } }),
    )
    expect([lineOf(node)?.attrs.get('title'), button(node, 'giveUp')]).toEqual([
      t('switch.kept', { why, how }),
      undefined,
    ])
  })

  test('a sleeper moving (#1129): its card drawn whole with the line, in its pane or in none yet; how it ended too; asleep with no move, one line as before', () => {
    const at = Date.now()
    const asleep = { sleeping: true, status: 'sleeping', column: 'idle' } as const
    for (const pane of ['w1:p1', null]) {
      const el = drawn(card({ ...asleep, pane, switching: { to: 'agy', phase: 'asleep', at } }))
      expect([pane, hasClass(el, 'compact'), text([lineOf(el) as Element])]).toEqual([
        pane,
        false,
        `Moving to agy${t('switch.phase.asleep', { target: 'agy' })}`,
      ])
    }
    const failed = drawn(
      card({ ...asleep, pane: null, switchEnd: { ok: false, to: 'agy', at, lines: ['Refused: x'] } }),
    )
    expect(text([lineOf(failed) as Element])).toBe('Not moved to agyRefused: x')
    const still = drawn(card(asleep))
    expect([hasClass(still, 'compact'), lineOf(still)]).toEqual([true, undefined])
  })

  test('moved, its move waiting for wake to forget the old session (#1129): why with Give up; Sleep and Write free, as the service lets them', () => {
    const why = 'Wake did not forget'
    const how = `board switch ${KEY} --give-up`
    const switching = { to: 'agy', phase: 'committing', at: 1, kept: { why, how }, waitsForWake: true } as const
    const el = drawn(card({ agent: 'agy', pane: 'w1:p1', switching }))
    const line = lineOf(el)
    expect(line && hasClass(line, 'kept')).toBe(true)
    expect(line?.attrs.get('title')).toBe(t('switch.kept', { why, how }))
    expect(button(el, 'giveUp')?.attrs.has('disabled')).toBe(false)
    for (const act of ['sleep', 'write'])
      expect([act, button(el, act)?.attrs.has('disabled'), button(el, act)?.attrs.get('title')]).toEqual([
        act,
        false,
        t(act === 'sleep' ? 'card.sleep' : 'card.write'),
      ])
    expect(switchHeld({ name: NAME, switching }, t)).toBe('')
    // Give up pressed once: what giving up does in this state, where the card has moved already.
    armGiveUp(KEY)
    try {
      expect(lineOf(drawn(card({ agent: 'agy', pane: 'w1:p1', switching })))?.attrs.get('title')).toBe(
        t('switch.card.giveUpArmedWake'),
      )
    } finally {
      disarmGiveUp(KEY)
    }
    // Given up here, until the board drops the line; any other kept move, as before.
    expect(switchLine({ name: NAME, switching }, t, true)?.label).toBe(t('switch.card.gaveUpWake'))
    const other = { to: 'agy', phase: 'committing', at: 1, kept: { why, how } } as const
    expect(switchLine({ name: NAME, switching: other }, t, true)?.label).toBe(t('switch.card.gaveUp'))
  })

  test('Stop gray with the service’s words while a move holds the card; with none, as before', () => {
    const working = { status: 'working', column: 'work', pane: 'w1:p1' } as const
    const stop = button(drawn(card({ ...working, switching: { to: 'agy', phase: 'exiting', at: Date.now() } })), 'stop')
    expect([stop?.attrs.has('disabled'), stop?.attrs.get('title')]).toEqual([true, t('switch.moving', { name: NAME })])
    const free = button(drawn(card(working)), 'stop')
    expect([free?.attrs.has('disabled'), free?.attrs.get('title')]).toEqual([false, t('turn.stop.hint')])
  })

  test('given up from this page: said so, no Give up, nothing held, until the board drops the move (review point 6)', () => {
    const it = card({ switching: { to: 'agy', phase: 'committing', at: 1, kept: { why: 'kept' } } })
    markGaveUp(KEY)
    const el = drawn(it)
    const line = lineOf(el)
    expect(line && hasClass(line, 'gaveUp')).toBe(true)
    expect(text(line ? [line] : [])).toBe(t('switch.card.gaveUp'))
    expect(button(el, 'giveUp')).toBeUndefined()
    expect(button(el, 'write')?.attrs.has('disabled')).toBe(false)
    expect(switchHeld(it, t, true)).toBe('')
    // A move under way is held whatever was given up.
    expect(switchHeld({ name: NAME, switching: { to: 'agy', phase: 'asleep', at: 1 } }, t, true)).toBe(
      t('switch.moving', { name: NAME }),
    )
  })

  test('how it ended, while the payload carries it: moved under its new key, or not, with the move’s lines', () => {
    const moved = drawn(
      card({
        agent: 'agy',
        switchEnd: { ok: true, to: 'agy', at: Date.now() - 9 * MIN, lines: ['Moved', 'Not carried: 2 images'] },
      }),
    )
    const line = lineOf(moved)
    expect(line && hasClass(line, 'moved')).toBe(true)
    expect(text(line ? [line] : [])).toBe('Moved to agyMoved · Not carried: 2 images')
    expect(line?.attrs.get('title')).toBe('Moved\nNot carried: 2 images')
    const failed = drawn(
      card({
        switchEnd: { ok: false, to: 'agy', at: Date.now() - MIN, lines: ['Refused: x. The source is awake again'] },
      }),
    )
    expect(text([lineOf(failed) as Element])).toBe('Not moved to agyRefused: x. The source is awake again')
    // Nothing held by an ended move.
    expect(button(failed, 'write')?.attrs.has('disabled')).toBe(false)
    // The board drops it after ten minutes, by its own clock (#1171): one an hour off here hides nothing.
    for (const off of [-60 * MIN, 60 * MIN]) {
      const line = lineOf(drawn(card({ switchEnd: { ok: true, to: 'agy', at: Date.now() + off, lines: ['Moved'] } })))
      expect([off, text(line ? [line] : [])]).toEqual([off, 'Moved to agyMoved'])
    }
    const end: ItemSwitchEnd = { ok: true, to: 'claude', at: 1_000, lines: ['Moved'] }
    expect(switchLine({ name: NAME, switchEnd: end }, ru)?.label).toBe('Перенесена в Claude Code')
    expect(switchLine({ name: NAME }, ru)).toBeNull()
    // A move under way wins over how the last one ended.
    expect(
      switchLine({ name: NAME, switchEnd: end, switching: { to: 'agy', phase: 'starting', at: 2 } }, t)?.kind,
    ).toBe('moving')
  })

  test('a card with no move: no line, its buttons as before, the card as the old page drew it', () => {
    const plain = card({ status: 'idle' })
    const el = drawn(plain)
    expect(lineOf(el)).toBeUndefined()
    expect([button(el, 'sleep')?.attrs.get('title'), button(el, 'write')?.attrs.get('title')]).toEqual([
      t('card.sleep'),
      t('card.write'),
    ])
    expect(button(el, 'write')?.attrs.has('disabled')).toBe(false)
    for (const it of [plain, card({ agent: 'pi', session: '/home/o w/.pi/s 50%.jsonl', key: 'pane-w1:p2' })]) {
      const { old, react } = bothCards({ items: [it] }, it.key)
      expect(react.replace(/\s*<span[^>]*class="(card-status|provider-mark)"[\s\S]*?<\/span>/g, '')).toBe(
        old.replace(/\s*<span[^>]*class="(card-status|provider-mark)"[\s\S]*?<\/span>/g, ''),
      )
    }
  })
})

describe('a give-up kept on this page (state/switch-gave-up.ts)', () => {
  const kept = { key: 'a', switching: { to: 'agy', phase: 'committing', at: 1, kept: { why: 'x' } } } as const
  test('kept while its card still shows the kept move, for a minute at most; dropped with the move or the card', () => {
    markGaveUp('a', 0)
    markGaveUp('b', 0)
    settleGaveUp([kept, { key: 'b' }], GAVE_UP_MS - 1)
    expect([...gaveUpMoves.get().keys()]).toEqual(['a'])
    settleGaveUp([kept], GAVE_UP_MS)
    expect(gaveUpMoves.get().size).toBe(0)
    markGaveUp('a', 0)
    settleGaveUp([], 1)
    expect(gaveUpMoves.get().size).toBe(0)
  })
})

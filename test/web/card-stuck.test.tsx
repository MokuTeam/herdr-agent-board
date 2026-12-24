import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import { shortWhen } from '../../src/core/when-format.ts'
import { cardStuck } from '../../web/src/models/card.ts'
import { item } from './support/board.tsx'
import { drawBoth } from './support/board-scene.tsx'
import { type Element, find, findAll, hasClass, type Node } from './support/markup.ts'

const textOf = (node: Node): string => (node.kind === 'text' ? node.text : node.children.map(textOf).join(''))

const NOW = Date.now()
const SINCE = NOW - 45 * 60_000
const waiting = (id: string, extra: Record<string, unknown> = {}): ScheduleEntry => ({
  id,
  key: 's1',
  text: 'private words',
  next: SINCE,
  why: 'dialog',
  stuck: true,
  stuckSince: SINCE,
  stuckWhy: 'dialog',
  ...extra,
})

describe('cardStuck (#1389)', () => {
  const en = translator('en')
  const ru = translator('ru')
  const blocked = { key: 's1', status: 'blocked' } as const

  test('how many wait, since when and why, in English and Russian, without their text', () => {
    const one = cardStuck(blocked, [waiting('a')], NOW, en)
    expect(one?.label).toBe(`1 entry waits since ${shortWhen(SINCE, en, NOW)}. A dialog is open in its terminal`)
    expect(one?.tooltip).not.toContain('private')
    expect(cardStuck(blocked, [waiting('a'), waiting('b', { stuckSince: NOW })], NOW, ru)?.label).toBe(
      `2 записи ждут с ${shortWhen(SINCE, ru, NOW)}. В её терминале открыт диалог`,
    )
    const failed = waiting('a', { stuckWhy: 'Could not wake Atlas: it did not start' })
    expect(cardStuck(blocked, [failed], NOW, en)?.label).toEndWith('. Could not wake Atlas: it did not start')
  })

  test('nothing before it is said, for another session, at work, behind an offline device or beside #1327’s line', () => {
    expect(cardStuck(blocked, [], NOW, en)).toBeNull()
    expect(cardStuck(blocked, [waiting('a', { stuck: undefined })], NOW, en)).toBeNull()
    expect(cardStuck(blocked, [waiting('a', { key: 's2' })], NOW, en)).toBeNull()
    expect(cardStuck({ key: 's1', status: 'working' }, [waiting('a')], NOW, en)).toBeNull()
    expect(cardStuck(blocked, [waiting('a', { why: 'node-offline' })], NOW, en)).toBeNull()
    const draft = waiting('a', { why: 'draft', held: true, stuckWhy: 'draft' })
    expect(cardStuck({ key: 's1', status: 'idle' }, [draft], NOW, en)).toBeNull()
  })
})

test('the card of a stuck session shows the line; one without it does not (#1389)', () => {
  const stuck = item({ key: 's1', name: 'Stuck', agent: 'claude', status: 'blocked', column: 'me' })
  const free = item({ key: 's2', name: 'Free', agent: 'claude', status: 'done', column: 'done' })
  const { react } = drawBoth({ items: [stuck, free], schedules: [waiting('a'), waiting('b')] })
  const line = (key: string): Element[] =>
    findAll([find(react, el => el.tag === 'article' && el.attrs.get('data-key') === key)], el => hasClass(el, 'stuck'))
  expect(line('s1')).toHaveLength(1)
  expect(textOf(line('s1')[0] as Node)).toContain('2 entries wait since ')
  expect(line('s2')).toHaveLength(0)
})

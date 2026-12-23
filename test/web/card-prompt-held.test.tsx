import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import type { ScheduleEntry } from '../../src/core/schedule-rules.ts'
import { cardPromptHeld } from '../../web/src/models/card.ts'
import { item } from './support/board.tsx'
import { drawBoth } from './support/board-scene.tsx'
import { type Element, find, findAll, hasClass, type Node } from './support/markup.ts'

const textOf = (node: Node): string => (node.kind === 'text' ? node.text : node.children.map(textOf).join(''))

const waiting = (id: string, extra: Record<string, unknown> = {}): ScheduleEntry => ({
  id,
  key: 's1',
  text: 'hello',
  next: Date.now() - 1000,
  why: 'draft',
  held: true,
  ...extra,
})

describe('cardPromptHeld (#1327)', () => {
  const en = translator('en')
  const ru = translator('ru')
  const idle = { key: 's1', status: 'idle' } as const

  test('says how many messages wait behind unsent text, in English and Russian', () => {
    expect(cardPromptHeld(idle, [waiting('a')], en)?.label).toBe('Input box holds unsent text · 1 message waits')
    expect(cardPromptHeld(idle, [waiting('a'), waiting('b')], en)?.label).toBe(
      'Input box holds unsent text · 2 messages wait',
    )
    expect(cardPromptHeld(idle, [waiting('a'), waiting('b')], ru)?.label).toBe(
      'В поле ввода недописанный текст · ждут 2 сообщения',
    )
    expect(cardPromptHeld(idle, [waiting('a')], en)?.tooltip).toContain('never clears or sends that text')
  })

  test('nothing before the scheduler calls it held, for other sessions, other reasons, or a session at work', () => {
    expect(cardPromptHeld(idle, [], en)).toBeNull()
    expect(cardPromptHeld(idle, [waiting('a', { held: false })], en)).toBeNull()
    expect(cardPromptHeld(idle, [waiting('a', { held: undefined })], en)).toBeNull()
    expect(cardPromptHeld(idle, [waiting('a', { why: 'busy' })], en)).toBeNull()
    expect(cardPromptHeld(idle, [waiting('a', { key: 's2' })], en)).toBeNull()
    expect(cardPromptHeld({ key: 's1', status: 'working' }, [waiting('a')], en)).toBeNull()
    expect(cardPromptHeld({ key: 's1', status: 'blocked' }, [waiting('a')], en)).toBeNull()
  })

  test('done counts as free as idle does', () => {
    expect(cardPromptHeld({ key: 's1', status: 'done' }, [waiting('a')], en)).not.toBeNull()
  })
})

describe('the card (#1327)', () => {
  test('a session whose box holds unsent text shows the line; one without it does not', () => {
    const stuck = item({ key: 's1', name: 'Stuck', agent: 'claude', status: 'done', column: 'done' })
    const free = item({ key: 's2', name: 'Free', agent: 'claude', status: 'done', column: 'done' })
    const { react } = drawBoth({ items: [stuck, free], schedules: [waiting('a'), waiting('b')] })
    const line = (key: string): Element[] =>
      findAll([find(react, el => el.tag === 'article' && el.attrs.get('data-key') === key)], el =>
        hasClass(el, 'prompt-held'),
      )
    expect(line('s1')).toHaveLength(1)
    expect(textOf(line('s1')[0] as Node)).toBe('Input box holds unsent text · 2 messages wait')
    expect(line('s2')).toHaveLength(0)
  })
})

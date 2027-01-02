import { expect, test } from 'bun:test'
import { panePins } from '../../src/server/session-links.ts'

test('a pane link is scoped to a board, terminal and run', () => {
  const a = panePins(),
    b = panePins()
  const card = { key: '@node:pane-w1:p2', terminal: 'term', codexRun: '123@term' }
  const first = a([card])
  expect(first?.[card.key]).toBeTruthy()
  expect(a([card])).toEqual(first)
  expect(b([card])).not.toEqual(first)
  expect(a([{ ...card, terminal: 'other' }])).not.toEqual(first)
  expect(a([{ ...card, codexRun: '456@term' }])).not.toEqual(first)
  expect(a([{ key: card.key }])).toBeUndefined()
  expect(a([card])).not.toEqual(first)
})

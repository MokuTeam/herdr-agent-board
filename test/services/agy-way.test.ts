import { expect, test } from 'bun:test'
import { type AgyWayPane, clearAgyWay } from '../../src/services/agy-way.ts'

const RULE = '─'.repeat(12)
const SURVEY = [" How's the CLI experience so far? Help us improve:", ' [1] Good  [2] Fine  [3] Bad  [0] Skip']

/** An agy that takes keys as it does: 0 dismisses the survey, else it is typed; Ctrl+U clears the box. */
function agy(draft: string, survey: boolean) {
  const at = { draft, survey, free: true, keys: [] as string[] }
  const pane: AgyWayPane = {
    id: `p-${Math.random()}`,
    free: async () => at.free,
    read: async () => [RULE, `> ${at.draft}`, RULE, ...(at.survey ? SURVEY : [])].join('\n'),
    type: async text => {
      at.keys.push(text)
      if (at.survey) at.survey = false
      else at.draft += text
    },
    key: async key => {
      at.keys.push(key)
      at.draft = ''
    },
  }
  return { at, pane }
}
const timing = { sleep: async () => {}, now: Date.now, log: () => {} }

test('two at once press each key once, and no 0 lands in the box (#1779)', async () => {
  const { at, pane } = agy('26;2$y', true)
  await Promise.all([1, 2, 3].map(() => clearAgyWay(pane, 'Test', timing)))
  expect(at).toMatchObject({ draft: '', survey: false, keys: ['ctrl+u', '0'] })
})

test('a session at work or gone by now gets no key', async () => {
  const { at, pane } = agy('26;2$y', true)
  at.free = false
  expect(await clearAgyWay(pane, 'Test', timing)).toContain('26;2$y')
  expect(at.keys).toEqual([])
})

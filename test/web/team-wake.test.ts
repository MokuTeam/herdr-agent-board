import { expect, test } from 'bun:test'
import { isThreadList } from '../../web/src/models/team.ts'

test('thread lists accept the optional mentions-only switch as a boolean', () => {
  const thread = {
    key: 'team/general',
    scope: 'team',
    id: 'general',
    title: null,
    link: null,
    handler: null,
    muted: false,
    lastAt: 1,
    peerName: null,
  }
  expect(isThreadList({ threads: [thread, { ...thread, mentionsOnly: true }] })).toBe(true)
  expect(isThreadList({ threads: [{ ...thread, mentionsOnly: 'yes' }] })).toBe(false)
})

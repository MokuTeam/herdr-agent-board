import { expect, mock, test } from 'bun:test'
import { childTranscript } from '../../src/adapters/claude-windows-transcript.ts'
import type { LiveHit } from '../../src/adapters/profile-homes.ts'

const launcherId = 'e5b46154-c7cb-4737-81f5-c7b306ea9c78'
const childId = '66ea9c00-0252-4db2-a440-841fec05efc0'
const item = { session: launcherId, cwd: 'E:\\Project space\\тест %' }
const cwd = 'e:/Project space/тест %/'
const pane = {
  shell: 10,
  foreground: [{ pid: 20, args: ['C:\\Program Files\\Claude\\claude.exe', '--session-id', launcherId] }],
}
const table = [
  { pid: 20, ppid: 10 },
  { pid: 30, ppid: 20 },
  { pid: 31, ppid: 99 },
]
const path = 'E:\\Claude profiles\\project\\transcript.jsonl'

test('a card reads the registered Windows Claude child of its foreground launcher', () => {
  const transcriptPath = mock(() => path)
  const child = { sessionId: childId, pid: 30, cwd }
  const unrelated = { sessionId: launcherId, pid: 31, cwd }
  const home = { transcriptPath } as unknown as LiveHit['home']
  const sessions = new Map([
    [childId, { session: { ...child, kind: 'interactive' }, home }],
    [launcherId, { session: { ...unrelated, kind: 'interactive' }, home }],
  ])
  expect(childTranscript(item, pane, table, sessions)).toBe(path)
  expect(transcriptPath).toHaveBeenCalledWith(childId, cwd)
})

test('a matching folder alone cannot borrow another session’s transcript', () => {
  const transcriptPath = mock(() => path)
  const home = { transcriptPath } as unknown as LiveHit['home']
  const sessions = new Map([[childId, { session: { sessionId: childId, pid: 31, kind: 'interactive', cwd }, home }]])
  expect(childTranscript(item, pane, table, sessions)).toBeNull()
  expect(childTranscript({ ...item, session: 'pane-wB:p1' }, pane, table, sessions)).toBeNull()
  expect(
    childTranscript(
      item,
      pane,
      [...table, { pid: 31, ppid: 20 }],
      new Map([
        ...sessions,
        [launcherId, { session: { sessionId: launcherId, pid: 30, kind: 'interactive', cwd }, home }],
      ]),
    ),
  ).toBeNull()
  expect(transcriptPath).not.toHaveBeenCalled()
})

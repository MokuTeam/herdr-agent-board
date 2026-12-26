// A thread of a Claude Code session with --continue on, its continuation reserved as a Stop reserves it:
// what a scheduler, a sleep or a card action in the sandbox then finds in its board.db.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openDb } from '../../src/adapters/db.ts'
import { appendEntry, createThread, getThread } from '../../src/adapters/work-thread-store.ts'
import { reserveContinuation } from '../../src/services/thread-continuation.ts'
import type { Sandbox } from './sandbox.ts'

/** Reserves one for the session `sid`; the answer reads its phase in the sandbox's database. */
export function reservedContinuation(box: Sandbox, sid: string): () => string | undefined {
  const path = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/board.db')
  mkdirSync(dirname(path), { recursive: true })
  const db = openDb({ path })
  assert.ok(db)
  const holder = { kind: 'session', key: sid, name: 'sender' } as const
  const at = Date.now()
  const { id, written } = db.write('test', tx => {
    const { head } = createThread(tx, {
      lane: 'atlas',
      title: 'Send 100',
      status: 'doing',
      author: { kind: 'owner' },
      assignee: holder,
      continueLocal: 'claude',
      at,
    })
    const note = appendEntry(tx, head.id, { at, author: holder, type: 'note', set: { state: '9 checked' } })
    return { id: head.id, written: note.entry }
  })
  const live = getThread(db, id)
  assert.ok(live)
  assert.equal(reserveContinuation(db, live, written, sid, undefined, 'claude'), true)
  db.close()
  return () => {
    const read = openDb({ path, create: false })
    assert.ok(read)
    try {
      return (read.db.query('SELECT phase FROM thread_continuations').get() as { phase: string } | null)?.phase
    } finally {
      read.close()
    }
  }
}

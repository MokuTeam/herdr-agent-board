import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { attentionTime, nextAttention, recordView, unseenResult } from '../../web/src/models/attention.ts'
import { boardUi, initialUi } from '../../web/src/state/board-ui.ts'

const done = { key: 'a', session: 'a', column: 'done', status: 'done', pin: 'done', activity: 100, lastText: 'Result' }

test('view receipts survive reload, differ between sessions and reset for a new result', () => {
  const seen = JSON.parse(JSON.stringify(recordView({}, done)))
  assert.equal(unseenResult(done, seen), false)
  assert.equal(unseenResult({ ...done, key: 'b' }, seen), true)
  assert.equal(unseenResult({ ...done, activity: 101 }, seen), true)
  assert.equal(unseenResult({ ...done, lastText: 'Correction' }, seen), true)
  assert.equal(unseenResult({ ...done, column: 'work' }, {}), false)
  assert.equal(unseenResult({ ...done, lastText: '' }, {}), false)
  assert.equal(done.pin, 'done')
  assert.equal(done.status, 'done')
})

test('next attention wraps, respects caller filtering and keeps unanswered questions after viewing', () => {
  const waiting = { key: 'b', column: 'me', askSince: 5, activity: 10 }
  const items = [done, waiting, { key: 'c', column: 'idle' }]
  assert.equal(nextAttention(items, null, {}), 'a')
  assert.equal(nextAttention(items, 'a', {}), 'b')
  assert.equal(nextAttention(items, 'b', {}), 'a')
  assert.equal(nextAttention(items, 'b', recordView({}, done)), 'b')
  assert.equal(nextAttention([], null, {}), null)
  assert.equal(attentionTime(waiting), 5)
  assert.equal(attentionTime({ ...waiting, askSince: null }), 10)
  assert.equal(attentionTime({ ...waiting, activity: 0, askSince: null }), null)
})

test('view receipts stay bounded', () => {
  let seen = {}
  for (let i = 0; i < 510; i++) seen = recordView(seen, { ...done, key: `s${i}` })
  assert.equal(Object.keys(seen).length, 500)
})

test('next attention continues after the last opened card when the sheet is closed', () => {
  const items = [
    { key: 'a', column: 'me' },
    { key: 'b', column: 'me' },
    { key: 'c', column: 'me' },
  ]
  let ui = initialUi((_k, fallback) => fallback)
  const opened: (string | null)[] = []
  for (let i = 0; i < 4; i++) {
    const key = nextAttention(items, ui.open, ui.viewed, ui.lastAttention ?? null)
    opened.push(key)
    if (key) ui = boardUi(ui, { type: 'open', key, attention: true })
    ui = boardUi(ui, { type: 'open', key: null })
  }
  assert.deepEqual(opened, ['a', 'b', 'c', 'a'])

  // Manual open and close does not overwrite lastAttention.
  ui = boardUi(ui, { type: 'open', key: 'x' })
  ui = boardUi(ui, { type: 'open', key: null })
  assert.equal(ui.lastAttention, 'a')
  assert.equal(nextAttention(items, ui.open, ui.viewed, ui.lastAttention ?? null), 'b')
})

test('next attention keeps place when last session is no longer a candidate and falls back when gone', () => {
  const a = { key: 'a', column: 'me' }
  const b = { key: 'b', column: 'done', activity: 100, lastText: 'Result' }
  const c = { key: 'c', column: 'me' }
  const seenB = recordView({}, b)
  assert.equal(nextAttention([a, b, c], null, seenB, 'b'), 'c')

  // Last item no longer a candidate wraps to the first candidate.
  assert.equal(nextAttention([a, c, b], null, seenB, 'b'), 'a')

  // Last session removed or filtered out starts from the first candidate.
  assert.equal(nextAttention([a, c], null, {}, 'b'), 'a')

  // An open sheet takes precedence over lastAttention.
  assert.equal(nextAttention([a, { key: 'b', column: 'me' }, c], 'b', {}, 'a'), 'c')
})

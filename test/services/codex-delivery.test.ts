// Looking for a message in a rollout again and again (#1151): one that did not change is not read twice.
import { expect, onTestFinished, test } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexUserEcho } from '../../src/core/codex.ts'
import { codexTookIn, codexTyped } from '../../src/services/codex-delivery.ts'

test('a rollout without the message is read again once its size or time is another, or more of it counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-took-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'rollout.jsonl')
  const at = Date.parse('2026-12-20T09:00:00Z')
  const put = (text: string, mtime: number): void => {
    writeFileSync(
      path,
      `${JSON.stringify({
        timestamp: new Date(at + 1000).toISOString(),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })}\n`,
    )
    utimesSync(path, mtime, mtime)
  }
  const typed = codexTyped('go on', null, at)
  put('go up', 1000)
  expect(codexTookIn(path, typed)).toBe(false)
  // Same size, same time: what it had is known.
  put('go on', 1000)
  expect(codexTookIn(path, typed)).toBe(false)
  expect(codexTookIn(path, { ...typed, at: at + 500 })).toBe(false)
  // A message typed earlier has more of the rollout to be in.
  expect(codexTookIn(path, { ...typed, at: at - 1 })).toBe(true)
  put('go up', 1000)
  expect(codexTookIn(path, typed)).toBe(false)
  put('go on', 2000)
  expect(codexTookIn(path, typed)).toBe(true)

  // Line breaks lost on the way in (#1786); other words are another message, also for an entry of an older version.
  const lines = codexTyped('The window is back.\n\nWhat is next:\n1. build', null, at)
  put('The window is back.What is next:\n1. build', 3000)
  expect(codexTookIn(path, { digest: lines.digest, at })).toBe(false)
  put('The window is back.What is next:\n1. build', 4000)
  expect(codexTookIn(path, lines)).toBe(true)
  put('The window is back.What is next:\n2. build', 5000)
  expect(codexTookIn(path, lines)).toBe(false)
})

test('a message with a line break lost on the way in is its echo, another one is not (#1786)', () => {
  const line = (text: string): string =>
    JSON.stringify({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    })
  expect(codexUserEcho(line('One.Two'), 'One.\n\nTwo')).toBe(true)
  expect(codexUserEcho(line('One.Three'), 'One.\n\nTwo')).toBe(false)
  expect(codexUserEcho('{"type":"event_msg"}', '')).toBe(false)
})

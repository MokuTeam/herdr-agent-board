// The message box answering a message and telling of reactions (models/composer-session.ts): the lines
// before the words are part of the text the page sends, the reply stays with the session's draft, the
// reactions go by their ids and once; a message with neither goes as it always did.
import { expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import { frontLines, type Said } from '../../src/core/message-front.ts'
import type { MessageReaction } from '../../src/core/message-reactions.ts'
import type { Item } from '../../src/core/types.ts'
import { type ComposerPage, composerSession, type SendResult } from '../../web/src/models/composer-session.ts'
import { draftBook } from '../../web/src/models/drafts.ts'
import { quotedTurn } from '../../web/src/models/thread-quote.ts'
import { item } from './support/board.tsx'

const t = translator('ru')
const at = new Date(2026, 11, 29, 19, 5).getTime()
const answer: Said = { role: 'assistant', at, text: 'Готово' }
const REPLY = '> Ответ на твоё сообщение от 29.12 19:05: «Готово»'
const reaction = (id: string, emoji: string, more: Partial<MessageReaction> = {}): MessageReaction => ({
  id,
  ...answer,
  emoji,
  set: 1,
  ...more,
})

function page(items: Item[], storage = new Map<string, string>()) {
  const state: Omit<ComposerPage, 'item' | 't'> = {
    open: null,
    text: '',
    reply: null,
    files: [],
    canMutate: true,
    detail: null,
    reactions: [],
  }
  const posts: Record<string, unknown>[] = []
  let done: (r: SendResult) => void = () => {}
  const box = composerSession({
    drafts: draftBook({
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => void storage.set(k, v),
      removeItem: k => void storage.delete(k),
    }),
    page: () => ({ ...state, item: key => items.find(i => i.key === key), t }),
    setText: text => {
      state.text = text
    },
    setReply: reply => {
      state.reply = reply
    },
    clearFiles() {},
    releaseFiles() {},
    restoreFiles() {},
    revoke() {},
    sending() {},
    changed() {},
    foot() {},
    toast() {},
    busy() {},
    post: (_key, body) => {
      posts.push(body)
      return new Promise(resolve => {
        done = resolve
      })
    },
    reload() {},
    focus() {},
    later() {},
    now: () => at + 60_000,
  })
  const open = (key: string | null) => {
    state.open = key
    box.opened(key, false)
  }
  /** A message sent, and how it went. */
  const send = async (text: string, r: SendResult = { ok: true }) => {
    box.input(text)
    const sent = box.send()
    done(r)
    await sent
    return posts.at(-1)
  }
  return { box, state, storage, posts, open, send, foot: () => box.waiting(state.open, state.open, state.detail) }
}

const a = item({ key: 'a', session: 'sa', name: 'Alpha' })
const b = item({ key: 'b', session: 'sb', name: 'Beta' })

test('a reply goes before the words, and the thread’s foot finds it in the transcript', async () => {
  const p = page([a])
  p.open('a')
  p.box.reply(answer)
  const body = await p.send('да, делай')
  expect(body?.text).toBe(`${REPLY}\n\nда, делай`)
  expect(body).not.toHaveProperty('reactions')
  expect(p.state.reply).toBeNull()
  expect(p.foot().map(e => e.full)).toEqual([`${REPLY}\n\nда, делай`])
  // As Claude Code keeps it: no blank line.
  p.state.detail = { conversation: [{ role: 'user', text: `${REPLY}\nда, делай`, at: at + 90_000 }] }
  expect(p.foot()).toEqual([])
  expect((await p.send('ещё'))?.text).toBe('ещё')
})

test('a message with neither is posted and kept as before', async () => {
  const p = page([a])
  p.open('a')
  p.box.input('hello')
  const id = JSON.parse(p.storage.get('board.draft.sa') ?? '{}').id
  expect(await p.send('hello')).toEqual({ text: 'hello', files: [], session: 'sa', requestId: id })
  expect(Object.keys(p.foot()[0] ?? {})).not.toContain('front')
})

test('the reply stays with its session’s draft: a switch, a reload, cancelled or discarded', () => {
  const p = page([a, b])
  p.open('a')
  p.box.reply(answer)
  p.open('b')
  expect(p.state.reply).toBeNull()
  p.box.input('for beta')
  p.open('a')
  expect(p.state).toMatchObject({ text: '', reply: answer })
  p.box.input('words')
  const again = page([a], p.storage)
  again.open('a')
  expect(again.state).toMatchObject({ text: 'words', reply: answer })
  again.box.reply(null)
  expect(JSON.parse(p.storage.get('board.draft.sa') ?? '{}')).not.toHaveProperty('reply')
  again.box.reply(answer)
  again.box.discard()
  expect([again.state.reply, p.storage.get('board.draft.sa')]).toEqual([null, undefined])
  // A draft stored with something else there is a draft without a reply.
  p.storage.set('board.draft.sa', JSON.stringify({ text: 'x', id: 'i', reply: { role: 'tool' } }))
  const odd = page([a], p.storage)
  odd.open('a')
  expect(odd.state).toMatchObject({ text: 'x', reply: null })
})

test('not sent: Retry sends the same, Edit puts the words and the reply back', async () => {
  const p = page([a])
  p.open('a')
  p.state.reactions = [reaction('r1', '👍')]
  p.box.reply(answer)
  const first = await p.send('да', { ok: false, error: 'no' })
  const id = p.foot()[0]?.id ?? ''
  const retried = p.box.retry(id)
  expect(p.posts.at(-1)).toEqual(first as Record<string, unknown>)
  void retried
  const q = page([a])
  q.open('a')
  q.state.reactions = [reaction('r1', '👍')]
  q.box.reply(answer)
  await q.send('да', { ok: false, error: 'no' })
  q.box.edit(q.foot()[0]?.id ?? '')
  expect(q.state).toMatchObject({ text: 'да', reply: answer })
  // The reactions it carried are free again.
  expect((await q.send('да, вот'))?.reactions).toEqual(['r1'])
})

test('untold reactions go with the next message, by their ids, once', async () => {
  const p = page([a])
  p.open('a')
  p.state.reactions = [reaction('r0', '🎉', { told: 5 }), reaction('r1', '👍'), reaction('r2', '❤️', { set: 2 })]
  const first = await p.send('дальше')
  expect(first?.text).toBe('> Моя реакция 👍 ❤️ на твоё сообщение от 29.12 19:05: «Готово»\n\nдальше')
  expect(first?.reactions).toEqual(['r1', 'r2'])
  // The detail has not said they are told yet: the next one does not repeat them.
  const second = await p.send('и ещё')
  expect(second?.text).toBe('и ещё')
  expect(second).not.toHaveProperty('reactions')
})

test('an answer from the question’s block tells of them too, and leaves the reply in the box', async () => {
  const p = page([a])
  p.open('a')
  p.state.reactions = [reaction('r1', '👍')]
  p.box.reply(answer)
  void p.box.say('второй', { question: 'Какой?', last: '' })
  expect(p.posts.at(-1)).toMatchObject({ reactions: ['r1'] })
  expect(String(p.posts.at(-1)?.text)).toBe('> Моя реакция 👍 на твоё сообщение от 29.12 19:05: «Готово»\n\nвторой')
  expect(p.state.reply).toEqual(answer)
})

test('a command goes alone: the reply and the reactions wait for the next message', async () => {
  const p = page([a])
  p.open('a')
  p.state.reactions = [reaction('r1', '👍')]
  p.box.reply(answer)
  const body = await p.send('/compact')
  expect(body?.text).toBe('/compact')
  expect(body).not.toHaveProperty('reactions')
  expect(p.state.reply).toEqual(answer)
  expect(JSON.parse(p.storage.get('board.draft.sa') ?? '{}')).toMatchObject({ text: '', reply: answer })
  expect((await p.send('теперь'))?.text).toContain(REPLY)
})

test('the message a quote is of: by its time, else the newest before it, else none', () => {
  const turns = [
    { role: 'user', at: 5, text: 'Готово' },
    { role: 'assistant', at: at - 1000, text: 'Другое' },
    { role: 'assistant', at: at - 1000, text: 'Готово' },
    { role: 'assistant', at, text: 'Готово' },
    { role: 'gap' },
    { role: 'user', at: at + 5000, text: `${frontLines([], answer, 'ru')}\n\nда` },
    { role: 'assistant', at: at + 90_000_000, text: 'Готово' },
  ]
  const quote = { role: 'assistant' as const, when: '29.12 19:05', text: 'Готово' }
  expect(quotedTurn(turns, quote)).toEqual({ at, nth: 0 })
  expect(quotedTurn(turns, { ...quote, when: '1.1 00:00' }, at + 5000)).toEqual({ at, nth: 0 })
  expect(quotedTurn(turns.slice(0, 3), { ...quote, when: '1.1 00:00' })).toEqual({ at: at - 1000, nth: 1 })
  expect(quotedTurn(turns, { ...quote, text: 'Нет такого' })).toBeNull()
  expect(quotedTurn([], quote)).toBeNull()
  expect(quotedTurn(turns, { role: 'user', when: '', text: 'да' })).toEqual({ at: at + 5000, nth: 0 })
})

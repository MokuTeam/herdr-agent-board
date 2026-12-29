// What a message says before its words (core/message-front.ts): the message it answers and the
// reactions told with it, written in one language and read in any, and out of a card's note.
import { describe, expect, test } from 'bun:test'
import { answerText } from '../../src/core/decisions.ts'
import {
  cutInFront,
  excerpt,
  frontLines,
  frontOf,
  isCommand,
  quotes,
  REPLY_CHARS,
  type Said,
  whenText,
  withFront,
  withoutFront,
} from '../../src/core/message-front.ts'
import { messageKey } from '../../src/core/message-key.ts'
import { cleanPrompt, parseTranscriptTail } from '../../src/core/transcript.ts'

const at = new Date(2026, 11, 29, 19, 5).getTime()
const answer: Said = { role: 'assistant', at, text: 'Готово, 3 файла' }
const mine: Said = { role: 'user', at, text: 'check it' }

describe('the lines', () => {
  test('a reply, in the board’s language', () => {
    expect(withFront(frontLines([], answer, 'ru'), 'да, делай')).toBe(
      '> Ответ на твоё сообщение от 29.12 19:05: «Готово, 3 файла»\n\nда, делай',
    )
    expect(withFront(frontLines([], mine, 'en'), 'yes')).toBe(
      '> Replying to my own message of Dec 29, 19:05: “check it”\n\nyes',
    )
  })

  test('reactions stand before the reply, a line for each message', () => {
    const front = frontLines(
      [
        { ...answer, emojis: ['👍', '❤️'] },
        { ...mine, emojis: ['🔥'] },
      ],
      answer,
      'ru',
    )
    expect(front.split('\n')).toEqual([
      '> Моя реакция 👍 ❤️ на твоё сообщение от 29.12 19:05: «Готово, 3 файла»',
      '> Моя реакция 🔥 на моё сообщение от 29.12 19:05: «check it»',
      '> Ответ на твоё сообщение от 29.12 19:05: «Готово, 3 файла»',
    ])
  })

  test('none leaves the message as it was', () => {
    expect(withFront(frontLines([], null, 'ru'), 'hello\n\nthere')).toBe('hello\n\nthere')
  })

  for (const lang of ['ru', 'en'] as const)
    test(`read back as written (${lang}), without line breaks and in a paste too`, () => {
      const text = withFront(frontLines([{ ...answer, emojis: ['👍', '🧑‍💻'] }], mine, lang), 'first\n\nsecond “x” «y»')
      const front = frontOf(text)
      expect(front.words).toBe('first\n\nsecond “x” «y»')
      expect(front.reply).toEqual({ role: 'user', when: whenText(at, lang), text: 'check it' })
      expect(front.reactions).toEqual([
        { role: 'assistant', when: whenText(at, lang), text: 'Готово, 3 файла', emojis: ['👍', '🧑‍💻'] },
      ])
      // Claude Code drops the blank lines of a prompt, and its record of the last one all line breaks.
      expect(frontOf(text.replace(/\n+/g, '\n')).words).toBe('first\nsecond “x” «y»')
      expect(frontOf(text.replace(/\n+/g, ' ')).words).toBe('first second “x” «y»')
      expect(withoutFront(`<pasted_content id="1">\n${text}\n</pasted_content id="1">`)).toBe(front.words)
    })

  test('a picture’s mark stays with the words', () => {
    const front = frontOf(`[Image #5] ${withFront(frontLines([], answer, 'ru'), 'смотри')}`)
    expect(front.reply?.text).toBe('Готово, 3 файла')
    expect(front.words).toBe('[Image #5] смотри')
  })

  test('any other message is its words alone', () => {
    for (const text of [
      'plain',
      '> a quote of mine\nand words',
      '> Ответ на твоё сообщение',
      'yes > Ответ на твоё сообщение от 29.12 19:05: «x»',
      '100% [board] C:\\Users\\a b\\x.ts',
      '',
    ]) {
      expect(frontOf(text)).toEqual({ reactions: [], reply: null, words: text })
      expect(withoutFront(text)).toBe(text)
    }
  })

  test('the outbox finds it: the same words on both sides', () => {
    const text = withFront(frontLines([], { ...answer, text: excerpt('see src/a b.ts\nand C:\\x', 300) }, 'ru'), 'ok')
    expect(messageKey(`<pasted_content id="1">\n${text.replace(/\n+/g, '\n')}\n</pasted_content id="1">`)).toBe(
      messageKey(text),
    )
  })
})

describe('the excerpt', () => {
  test('one line, its quotes straight, no marks and control characters', () => {
    expect(excerpt('  a «b»\n\n- “c”\t[Image #3] \u001b[31md  ', 300)).toBe('a "b" - "c" [31md')
  })
  test('a long one is its beginning, cut at a word', () => {
    const cut = excerpt('слово '.repeat(100), REPLY_CHARS)
    expect([...cut].length).toBeLessThanOrEqual(REPLY_CHARS)
    expect(cut.endsWith('слово…')).toBe(true)
    const solid = excerpt('🔥'.repeat(400), REPLY_CHARS)
    expect([...solid].length).toBe(REPLY_CHARS)
    expect(solid.isWellFormed()).toBe(true)
  })
  test('is known as the beginning of its message', () => {
    const long = 'Всё «готово»: '.repeat(60)
    expect(quotes(excerpt(long, 120), 'assistant', long)).toBe(true)
    expect(quotes('да', 'user', 'да')).toBe(true)
    expect(quotes('да', 'user', 'да\n/uploads/a.png')).toBe(true)
    expect(quotes('да', 'user', 'давай')).toBe(false)
    expect(quotes('да', 'user', withFront(frontLines([], answer, 'ru'), 'да'))).toBe(true)
    expect(quotes('look', 'user', '[Image #4] look')).toBe(true)
  })
})

test('a command goes with nothing before it, a path is no command', () => {
  for (const text of ['/compact', '/btw what now', ' !ls', '/mcp__x:y']) expect(isCommand(text)).toBe(true)
  for (const text of ['/home/a/b.ts is broken', 'look at /x', 'hi!', '']) expect(isCommand(text)).toBe(false)
})

describe('a card’s note', () => {
  const words = 'переименуй колонку и покажи'
  const text = withFront(frontLines([], { ...answer, text: 'б'.repeat(280) }, 'ru'), words)
  const flat = text.replace(/\s+/g, ' ')
  const record = JSON.stringify({ type: 'last-prompt', lastPrompt: `${flat.slice(0, 200)}…` })
  const user = (content: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-12-29T14:05:00.000Z', message: { role: 'user', content } })

  test('is the owner’s own words, for every agent', () => {
    expect(cleanPrompt(text)).toBe(words)
    expect(cleanPrompt('> plain quote')).toBe('plain quote')
  })
  test('comes from the prompt’s line when the record of the last prompt ends inside the quote', () => {
    expect(cutInFront(`${flat.slice(0, 200)}…`)).toStartWith('↩ ббб')
    expect(cutInFront('plain')).toBeNull()
    expect(cutInFront(text)).toBeNull()
    expect(parseTranscriptTail([user('older'), user(text), record]).prompt).toBe(words)
    const queued = JSON.stringify({
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: text },
    })
    expect(parseTranscriptTail([user('older'), queued, record]).prompt).toBe(words)
  })
  test('says what it is about when that line is further up than what was read', () => {
    expect(parseTranscriptTail([user('older'), record]).prompt).toStartWith('↩ ббб')
  })
  test('of any other session is as before', () => {
    const last = JSON.stringify({ type: 'last-prompt', lastPrompt: 'go on' })
    expect(parseTranscriptTail([user('older'), last]).prompt).toBe('go on')
  })
  test('and a decision’s answer is them too', () => {
    expect(answerText(withFront(frontLines([], answer, 'en'), 'the second one\nplease'))).toBe('the second one')
    expect(answerText('first\nsecond')).toBe('first')
  })
})

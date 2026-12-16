// A Claude session's conversation read back in pages (adapters/older-turns.ts, core/thread-pages.ts)
// from the window the detail shows to its start: together they are the conversation read whole, the
// bytes read for one page have a limit, and a line of any size does not stop it.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readSessionThread, transcriptId } from '../../src/adapters/claude-home.ts'
import { LINE_BYTES, PAGE_BYTES, readOlderTurns } from '../../src/adapters/older-turns.ts'
import { askedPage, isMessage, PAGE_MESSAGES, type TurnPlace } from '../../src/core/thread-pages.ts'
import { type ConversationTurn, parseConversation } from '../../src/core/transcript.ts'
import { longSession, picture } from '../support/long-transcript.ts'
import { call, jsonl, type Line, result, said, user } from '../support/queue-fixtures.ts'

const dir = mkdtempSync(join(tmpdir(), 'board-older-'))
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

let files = 0
function transcript(text: string): string {
  const path = join(dir, `s${++files}.jsonl`)
  writeFileSync(path, text)
  return path
}

const OPTS = { compactions: true }
const whole = (text: string): ConversationTurn[] =>
  parseConversation(text.split('\n'), Number.POSITIVE_INFINITY, { ...OPTS })

/** The detail's window and every page before it, newest first. */
async function readBack(path: string, window = 60) {
  const live = readSessionThread(path, window, {}, { ...OPTS, places: true })
  if (!live.history) throw new Error('no places')
  const pages: { conversation: ConversationTurn[]; places: TurnPlace[]; before: number | null }[] = []
  for (let before = live.history.before; before !== null; ) {
    const page = await readOlderTurns(path, before, OPTS)
    if (page.before !== null && page.before >= before) throw new Error('no way back')
    pages.push(page)
    before = page.before
    if (pages.length > 1000) throw new Error('no end')
  }
  return { live, pages, all: [...pages.map(p => p.conversation).reverse(), live.conversation].flat() }
}

describe('the conversation read back in pages', () => {
  test('the window and the pages before it are the conversation read whole, each page full, the last says it is the start', async () => {
    const text = longSession(200)
    const { live, pages, all } = await readBack(transcript(text))
    expect(all).toEqual(whole(text))
    expect(live.conversation).toHaveLength(60)
    expect(pages.length).toBeGreaterThan(10)
    expect(pages.at(-1)?.before).toBeNull()
    for (const [i, page] of pages.entries()) {
      // Calls and notices come along and do not count; an answer or a prompt begins the page.
      if (i < pages.length - 1) {
        expect(page.conversation.filter(isMessage)).toHaveLength(PAGE_MESSAGES)
        expect(isMessage(page.conversation[0] as ConversationTurn)).toBe(true)
      }
      expect(page.places).toHaveLength(page.conversation.length)
      expect(page.places[0]?.pos).toBe(page.before ?? 0)
    }
  })

  test('the window is as it was, its places beside it', () => {
    const path = transcript(longSession(50))
    const was = readSessionThread(path, 60, {}, OPTS)
    const { history, ...is } = readSessionThread(path, 60, {}, { ...OPTS, places: true })
    expect(is).toEqual(was)
    expect(history?.places).toHaveLength(60)
    expect(history?.before).toBe(history?.places[0]?.pos as number)
    // Only when asked: the other readers of a thread get what they got.
    expect('history' in was).toBe(false)
  })

  test('a short conversation, and one shorter than the window, have nothing before them', () => {
    const history = (text: string) => readSessionThread(transcript(text), 60, {}, { ...OPTS, places: true }).history
    expect(history(jsonl([user(1, 'hi'), said(2, 'hello')]))?.before).toBeNull()
    expect(history('')).toMatchObject({ places: [], before: null })
  })

  test('a window never begins in the middle of a line: the turns of one line stay together', () => {
    const three: Line = {
      ...said(1, ''),
      message: { role: 'assistant', content: ['one', 'two', 'three'].map(text => ({ type: 'text', text })) },
    }
    const path = transcript(jsonl([user(0, 'go'), three, said(2, 'four')]))
    const { conversation, history } = readSessionThread(path, 2, {}, { places: true })
    expect(conversation.map(m => ('text' in m ? m.text : ''))).toEqual(['one', 'two', 'three', 'four'])
    expect(new Set(history?.places.slice(0, 3).map(p => p.pos)).size).toBe(1)
  })

  test('calls and a question at the end of a page have the results that came after it', async () => {
    const ask = { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] }
    const calls = Array.from({ length: 12 }, (_, i) => call(2, `t${i}`, 'Bash', { command: `c${i}` }))
    const lines: Line[] = [
      user(0, 'start'),
      said(1, 'All at once:'),
      call(2, 'ask', 'AskUserQuestion', ask),
      ...calls,
      // Every result after the last of them, one behind a big picture.
      picture(3, 't0', 900_000),
      ...calls.slice(1, 11).map((_, i) => result(4, `t${i + 1}`)),
      { ...result(5, 'ask'), toolUseResult: { answers: { 'Which?': 'B, of course' } } },
      said(6, 'Done'),
    ]
    const path = transcript(jsonl(lines))
    // A window of four: three calls and the answer. The rest is the page's.
    const { live, pages, all } = await readBack(path, 4)
    expect(live.conversation.map(m => m.role)).toEqual(['tool', 'tool', 'tool', 'assistant'])
    const page = pages[0]?.conversation ?? []
    const tools = page.filter(m => m.role === 'tool')
    expect(tools.map(m => m.done)).toEqual(tools.map(() => true))
    expect(tools[0]).toMatchObject({ id: 'ask', answers: ['B, of course'] })
    // One never got a result: said as it is, in the window.
    expect(live.conversation.filter(m => m.role === 'tool').map(m => m.done)).toEqual([true, true, false])
    expect(all).toEqual(whole(jsonl(lines)))
  })

  test('what is sent twice is told by its places, for copies read apart', async () => {
    const path = transcript(longSession(60))
    const { live, pages } = await readBack(path)
    const places = [...pages.flatMap(p => p.places), ...(live.history?.places ?? [])]
    const turns = [...pages.flatMap(p => p.conversation), ...live.conversation]
    const named = turns.filter((_, i) => places[i]?.once)
    // The tasks', the other session's and Telegram's; a plain message has no such name.
    expect(new Set(named.map(m => m.role))).toEqual(new Set(['notice', 'peer', 'user']))
    expect(named.filter(m => m.role === 'user').every(m => 'via' in m)).toBe(true)
    const names = places.flatMap(p => p.once ?? [])
    expect(new Set(names).size).toBe(names.length)
  })
})

describe('a page has a limit on what it reads', () => {
  test('a page that ran into it brings what it found and goes on from there', async () => {
    // A screenshot of 700 KB in every round: 30 messages are over the limit.
    const lines = Array.from({ length: 40 }, (_, n) => [
      user(n * 60, `Look at ${n}`),
      call(n * 60 + 1, `s${n}`, 'Screenshot', {}),
      picture(n * 60 + 2, `s${n}`, 700_000),
      said(n * 60 + 3, `Seen ${n}`),
    ]).flat()
    const path = transcript(jsonl(lines))
    const { live, pages, all } = await readBack(path, 6)
    expect(all).toEqual(whole(jsonl(lines)))
    const first = pages[0]
    expect(first?.conversation.filter(isMessage).length).toBeLessThan(PAGE_MESSAGES)
    expect((live.history?.before ?? 0) - (first?.before ?? 0)).toBeLessThanOrEqual(PAGE_BYTES + (1 << 20))
  })

  test('a line of several MB is shown as any other; one over the limit is passed over, and the way back goes on', async () => {
    const pasted = (n: number, bytes: number): Line =>
      user(n, [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'B'.repeat(bytes) } },
        { type: 'text', text: `With a picture ${n}` },
      ])
    const lines = [
      user(0, 'The first'),
      said(1, 'One'),
      pasted(2, 6 << 20),
      said(3, 'Two'),
      pasted(4, LINE_BYTES + (1 << 20)),
      said(5, 'Three'),
    ]
    const { pages, all } = await readBack(transcript(jsonl(lines)), 1)
    expect(all.map(m => ('text' in m ? m.text : ''))).toEqual(['The first', 'One', 'With a picture 2', 'Two', 'Three'])
    expect(pages.some(p => !p.conversation.length && p.before !== null)).toBe(true)
  })

  test('the file is not read past that limit, whatever its size', async () => {
    const path = transcript(longSession(1500, { picture: 200_000 }))
    const size = statSync(path).size
    const { history } = readSessionThread(path, 60, {}, { places: true })
    const page = await readOlderTurns(path, history?.before ?? 0, {})
    expect(page.before).toBeGreaterThan(size - 2 * PAGE_BYTES)
    expect(page.conversation.length).toBeGreaterThan(0)
  })

  test('a place in the middle of a line reads what is before that line', async () => {
    const text = jsonl([user(0, 'first'), said(1, 'second'), said(2, 'third')])
    const at = Buffer.byteLength(text.split('\n').slice(0, 2).join('\n')) + 20
    const page = await readOlderTurns(transcript(text), at)
    expect(page.conversation.map(m => ('text' in m ? m.text : ''))).toEqual(['first', 'second'])
    expect(page.before).toBeNull()
  })
})

test('a page is asked for by an offset and the transcript it is of, never by a path', () => {
  const asked = (query: string) => askedPage(new URLSearchParams(query))
  expect(asked('')).toBeNull()
  expect(asked('tail=5')).toBeNull()
  expect(asked('before=1200&file=0123456789ab')).toEqual({ before: 1200, file: '0123456789ab' })
  for (const bad of [
    'before=',
    'before=0&file=0123456789ab',
    'before=-5&file=0123456789ab',
    'before=1e9&file=0123456789ab',
    'before=1.5&file=0123456789ab',
    'before=99999999999999999999&file=0123456789ab',
    'before=12',
    'before=12&file=/etc/passwd',
    'before=12&file=..%2F..%2Fetc',
  ])
    expect(asked(bad)).toBe('bad')
  // The name of a transcript says nothing of where it is, and is another for another file.
  const [a, b] = [transcript('a'), transcript('b')]
  const id = (path: string) => transcriptId(path, statSync(path))
  expect(id(a)).toMatch(/^[0-9a-f]{12}$/)
  expect(id(a)).toBe(id(a))
  expect(id(a)).not.toBe(id(b))
})

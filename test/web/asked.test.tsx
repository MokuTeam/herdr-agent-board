// The question a session ended its turn with, answered from its block in the panel (#1633): the whole
// last message opens there, a yes-or-no question has its two buttons, the answer goes once as the
// user's message with the question it is for, and text typed for one question is not sent to the next.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { translator } from '../../src/core/i18n/translator.ts'
import type { Item } from '../../src/core/types.ts'
import type { OutboxControls } from '../../web/src/hooks/useComposer.ts'
import { type Asked, askedOf, yesNo } from '../../web/src/models/asked.ts'
import { composerSession, type SendResult } from '../../web/src/models/composer-session.ts'
import { draftBook } from '../../web/src/models/drafts.ts'

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
const g = globalThis as Record<string, unknown>
const NAMES = ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver']
const saved = new Map<string, PropertyDescriptor | undefined>()

beforeAll(() => {
  for (const k of [...NAMES, 'IS_REACT_ACT_ENVIRONMENT']) saved.set(k, Object.getOwnPropertyDescriptor(g, k))
  const win = dom.window as unknown as Record<string, unknown>
  for (const k of NAMES) Object.defineProperty(g, k, { configurable: true, writable: true, value: win[k] })
  g.IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(g, k, d)
    else delete g[k]
  }
})

test('the two buttons are offered only for a plainly yes-or-no question', () => {
  const ru = { yes: 'Да', no: 'Нет' }
  expect(yesNo('Добавить проект в разрешение на выпуски, как у остальных?')).toEqual(ru)
  expect(yesNo('Всё готово. Можно выпускать?')).toEqual(ru)
  expect(yesNo('Should I merge it?')).toEqual({ yes: 'Yes', no: 'No' })
  for (const q of [
    'Удалить или оставить?',
    'Что делать дальше?',
    'Какой вариант берём?',
    'Мне взять первый? Или второй?',
    'Should I keep it or drop it?',
    'Which one?',
    'Is the report right?',
    'Готово.',
  ])
    expect(yesNo(q)).toBeNull()
})

test('an answer goes once, with the question it is for, and leaves the box and its draft alone', async () => {
  const it = { key: 'a', session: 'sa', name: 'A', question: 'Ship it?', lastText: 'Ready. Ship it?' } as Item
  const posts: Record<string, unknown>[] = []
  const storage = new Map<string, string>()
  let answer: (r: SendResult) => void = () => {}
  const box = composerSession({
    drafts: draftBook({
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => void storage.set(k, v),
      removeItem: k => void storage.delete(k),
    }),
    page: () => ({
      open: 'a',
      text: 'half typed',
      files: [],
      canMutate: true,
      detail: null,
      item: () => it,
      t: translator('en'),
    }),
    setText: () => expect.unreachable(),
    clearFiles() {},
    releaseFiles: () => expect.unreachable(),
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
        answer = resolve
      })
    },
    reload() {},
    focus() {},
    later() {},
    now: () => 1_000_000,
  })
  const asked = askedOf(it)
  const first = box.say('Да', asked)
  await box.say('Да', asked)
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ text: 'Да', session: 'sa', files: [], asked })
  expect(box.answer('a', asked)).toEqual({ state: 'sending' })
  answer({ ok: true })
  await first
  expect(box.answer('a', asked)).toEqual({ state: 'sent' })
  await box.say('Нет', asked)
  expect(posts).toHaveLength(1)
  // Another question of the same session is not answered yet.
  expect(box.answer('a', { ...asked, last: 'Something else. Ship it?' })).toBeNull()
  expect(storage.size).toBe(0)
})

test('the block opens the whole message and holds text typed for another question', async () => {
  const { createRoot } = await import('react-dom/client')
  const { AskedReply } = await import('../../web/src/components/sheet/AskedReply.tsx')
  const { I18nProvider } = await import('../../web/src/i18n/I18nProvider.tsx')
  const said: [string, Asked][] = []
  const outbox: OutboxControls = {
    waiting: () => [],
    retry() {},
    edit() {},
    say: (text, asked) => void said.push([text, asked]),
    answer: () => null,
    version: 0,
    foot: 0,
  }
  const q = (sel: string) => dom.window.document.querySelector(sel) as HTMLElement | null
  const root = createRoot(q('#root') as HTMLElement)
  const draw = (question: string, why = '') =>
    act(async () =>
      root.render(
        <I18nProvider lang="en">
          <AskedReply
            item={{ key: 'x', question, lastText: `Long text. ${question}` } as Item}
            conversation={[{ role: 'assistant', text: `The first paragraph.\n\n${question}`, at: 1 }]}
            outbox={outbox}
            why={why}
          />
        </I18nProvider>,
      ),
    )
  const click = (sel: string) => act(async () => void q(sel)?.click())
  const type = (value: string) =>
    act(async () => {
      const box = q('textarea') as HTMLTextAreaElement
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')?.set?.call(box, value)
      box.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })

  await draw('Should I send it?')
  expect(q('.asked-full')).toBeNull()
  await click('[data-act="asked-full"]')
  expect(q('.asked-full')?.textContent).toContain('The first paragraph.')
  await click('[data-answer="Yes"]')
  expect(said).toEqual([['Yes', { question: 'Should I send it?', last: 'Long text. Should I send it?' }]])

  await type('only the first one')
  await draw('Which file should go?')
  expect(q('[data-answer]')).toBeNull()
  expect(q('[role="alert"]')?.textContent).toContain('The question has changed')
  await click('.asked-send')
  expect(said).toHaveLength(1)
  await click('.asked-send')
  expect(said[1]).toEqual([
    'only the first one',
    { question: 'Which file should go?', last: 'Long text. Which file should go?' },
  ])

  await draw('Which file should go?', 'This device is offline')
  expect(q('form')).toBeNull()
  expect(q('.asked-reply')?.textContent).toContain('This device is offline')
  await act(async () => root.unmount())
})

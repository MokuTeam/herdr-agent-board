import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { draftBook, newDraftId } from '../../web/src/models/drafts.ts'

test('draft text survives reload and session switches; completed old sends cannot clear new edits', () => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  }
  const drafts = draftBook(storage)
  const first = drafts.save('a', 'first')
  drafts.save('b', 'second')
  assert.equal(draftBook(storage).read('a')?.text, 'first')
  const edited = drafts.save('a', 'edited')
  drafts.clear('a', first?.id)
  assert.equal(drafts.read('a')?.id, edited?.id)
  drafts.clear('b')
  assert.equal(drafts.read('b'), null)
  assert.equal(drafts.read('a')?.text, 'edited')
})

test('a draft id is made where the page has no crypto.randomUUID (an insecure origin)', () => {
  // http://192.168.3.193:9450 is no secure context: randomUUID is missing there.
  let run = 0
  const bytesOnly = {
    getRandomValues: <T extends ArrayBufferView>(list: T): T => {
      const bytes = new Uint8Array(list.buffer, list.byteOffset, list.byteLength)
      for (let i = 0; i < bytes.length; i++) bytes[i] = (0xab + run + i) & 0xff
      run++
      return list
    },
  } as unknown as Pick<Crypto, 'randomUUID' | 'getRandomValues'>
  const id = newDraftId(bytesOnly)
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(id, newDraftId(bytesOnly))
  assert.equal(
    newDraftId({ randomUUID: () => 'given' } as unknown as Pick<Crypto, 'randomUUID' | 'getRandomValues'>),
    'given',
  )
})

test('storage errors do not send anything', () => {
  const drafts = draftBook({
    getItem() {
      throw Error('disabled')
    },
    setItem() {
      throw Error('disabled')
    },
    removeItem() {
      throw Error('disabled')
    },
  })
  assert.equal(drafts.read('a'), null)
  assert.equal(drafts.save('a', 'text')?.text, 'text')
})

test('recover an unambiguous legacy draft only once, never over a scoped draft (#1774)', () => {
  const data = new Map<string, string>()
  const book = draftBook({
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: k => void data.delete(k),
  })
  const original = book.save('sid', 'legacy')
  book.recover('sid', '@one:sid', false)
  assert.equal(book.read('@one:sid'), null)
  assert.deepEqual(book.read('sid'), original)
  book.recover('sid', '@two:sid', true)
  assert.equal(book.read('@two:sid'), null)
  book.save('second', 'old')
  book.recover('second', '@one:second', true)
  assert.equal(book.read('@one:second')?.text, 'old')
  book.clear('@one:second')
  book.recover('second', '@one:second', true)
  assert.equal(book.read('@one:second'), null)
  book.save('third', 'old')
  book.save('@one:third', 'new')
  book.recover('third', '@one:third', true)
  assert.equal(book.read('@one:third')?.text, 'new')
})

test('an ambiguous bare SID stays untouched when the local session is edited or discarded (#1774)', () => {
  const data = new Map<string, string>()
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  }
  const old = draftBook(storage).save('sid', 'unknown')
  const book = draftBook(storage, true)
  book.observe(
    [
      { key: 'a', session: 'sid' },
      { key: '@node:a', session: 'sid', device: 'node' },
    ],
    true,
  )
  book.recover('sid', 'sid', false)
  assert.equal(book.read('sid'), null)
  book.save('sid', 'local only')
  assert.equal(book.read('sid')?.text, 'local only')
  book.clear('sid')
  assert.deepEqual(draftBook(storage).read('sid'), old)
  book.recover('sid', '@node:sid', true)
  assert.equal(book.read('@node:sid'), null)
})

test('a collision before the first chat survives incomplete snapshots, reconnect and reload (#1774)', () => {
  for (const sid of ['sa', 'a']) {
    const data = new Map<string, string>()
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    }
    const key = `board.draft.${sid}`
    const raw = JSON.stringify({ id: 'pre-device', text: 'unknown' })
    data.set(key, raw)
    const a = { key: 'a', session: sid }
    const b = { key: '@node:a', device: 'node', session: sid }
    const book = draftBook(storage, true)
    book.observe([a, b], true)
    book.observe([a], false)
    const reload = draftBook(storage, true)
    reload.observe([a], true)
    reload.recover(sid, sid, true)
    assert.equal(reload.read(sid), null)
    reload.observe([a, b], true)
    reload.recover(sid, `@node:${sid}`, true)
    assert.equal(reload.read(`@node:${sid}`), null)
    assert.equal(data.get(key), raw)
  }
})

test('only a complete and consistent history can supply a legacy draft (#1774)', () => {
  const item = { key: '@node:a', device: 'node', session: 'a' }
  const storage = new Map<string, string>()
  const book = () =>
    draftBook(
      {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => void storage.set(k, v),
        removeItem: k => void storage.delete(k),
      },
      true,
    )
  const raw = JSON.stringify({ id: 'pre-device', text: 'legacy' })
  storage.set('board.draft.a', raw)
  let first = book()
  first.recover('a', '@node:a', true)
  assert.equal(first.read('@node:a'), null)
  first.observe([item], true)
  first.recover('a', '@node:a', true)
  assert.equal(first.read('@node:a')?.text, 'legacy')
  first = book()
  first.observe([{ key: 'a', session: 'a' }], true)
  assert.equal(first.blocked('pre-device'), true)
  assert.equal(first.read('@node:a'), null)
  assert.equal(storage.get('board.draft.a'), raw)
  first.save('@node:a', 'fresh')
  assert.equal(first.read('@node:a')?.text, 'fresh')
})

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

test('a draft id comes from crypto.randomUUID where the context has it', () => {
  const id = newDraftId({
    randomUUID: () => '00000000-0000-4000-8000-000000000000',
    getRandomValues: () => {
      throw Error('not used')
    },
  })
  assert.equal(id, '00000000-0000-4000-8000-000000000000')
})

test('without crypto.randomUUID (plain http, no secure context) a draft id is still a UUID v4', () => {
  const insecure = { getRandomValues: crypto.getRandomValues.bind(crypto) } as Pick<
    Crypto,
    'randomUUID' | 'getRandomValues'
  >
  const first = newDraftId(insecure)
  const second = newDraftId(insecure)
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.match(second, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(first, second)
})

test('saving a draft does not throw where globalThis.crypto has no randomUUID', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  const real = globalThis.crypto
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { getRandomValues: real.getRandomValues.bind(real) },
  })
  try {
    const data = new Map<string, string>()
    const drafts = draftBook({
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    })
    const draft = drafts.save('a', 'text')
    assert.equal(draft?.text, 'text')
    assert.match(draft?.id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  } finally {
    if (original) Object.defineProperty(globalThis, 'crypto', original)
  }
  assert.equal(typeof globalThis.crypto.randomUUID, 'function')
})

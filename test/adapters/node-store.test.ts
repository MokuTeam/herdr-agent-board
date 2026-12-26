// The masters a node answers to (adapters/node-store.ts): masters.json, a list, mode 0600, the
// token's SHA-256 only. Two stores on one folder stand for the board's process and a shell's
// `board node forget`: a master forgotten in either ends the other's watch.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createNodeStore,
  MASTERS_DAMAGED,
  masterName,
  mastersDamaged,
  mastersFileState,
} from '../../src/adapters/node-store.ts'

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'node-store-'))
  return dir
}
const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

describe('masters.json', () => {
  test('a list: two masters with a token each, each token its own master; only the hashes are kept', () => {
    const dir = folder()
    try {
      let now = 1_795_000_000_000
      const store = createNodeStore({ dir, now: () => now })
      const a = store.add('laptop', 'hand')
      now += 1000
      const b = store.add('standby', 'hand')
      expect(a.token).toMatch(/^[\w-]{43}$/)
      expect(b.token).not.toBe(a.token)
      expect(store.verify(a.token)?.id).toBe(a.master.id)
      expect(store.verify(b.token)?.id).toBe(b.master.id)
      expect(store.verify(`${a.token.slice(0, -1)}${a.token.endsWith('A') ? 'B' : 'A'}`)).toBeNull()
      expect(store.verify('')).toBeNull()
      const text = readFileSync(join(dir, 'masters.json'), 'utf8')
      expect(text).not.toContain(a.token)
      expect(text).not.toContain(b.token)
      const list = JSON.parse(text) as unknown[]
      expect(list).toEqual([
        {
          id: a.master.id,
          name: 'laptop',
          tokenHash: sha(a.token),
          pairedAt: 1_795_000_000_000,
          seenAt: null,
          via: 'hand',
        },
        {
          id: b.master.id,
          name: 'standby',
          tokenHash: sha(b.token),
          pairedAt: 1_795_000_001_000,
          seenAt: null,
          via: 'hand',
        },
      ])
      // The good copy holds the same list (#1232).
      expect(readFileSync(join(dir, 'masters.json.good'), 'utf8')).toBe(text)
      if (process.platform !== 'win32')
        for (const name of ['masters.json', 'masters.json.good', 'masters-seen.json'])
          expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('when a master was last seen goes to masters-seen.json at most once a minute, never to masters.json', () => {
    const dir = folder()
    try {
      let now = 1_795_000_000_000
      const store = createNodeStore({ dir, now: () => now })
      const { master, token } = store.add('laptop', 'hand')
      const path = join(dir, 'masters.json')
      const written = readFileSync(path, 'utf8')
      const at = statSync(path).mtimeMs
      expect(store.list()[0]?.seenAt).toBeNull()
      store.verify(token)
      expect(store.list()[0]?.seenAt).toBe(now)
      const first = now
      now += 30_000
      store.verify(token)
      expect(store.list()[0]?.seenAt).toBe(first)
      now += 31_000
      store.verify(token)
      expect(store.list().find(m => m.id === master.id)?.seenAt).toBe(now)
      // Another process (a shell's board node) reads it from the side file.
      expect(createNodeStore({ dir }).list()[0]?.seenAt).toBe(now)
      expect(JSON.parse(readFileSync(join(dir, 'masters-seen.json'), 'utf8'))).toEqual({ [master.id]: now })
      // The credential file is not written for bookkeeping (#1232).
      expect(readFileSync(path, 'utf8')).toBe(written)
      expect(statSync(path).mtimeMs).toBe(at)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('forget: that token stops at once, the other keeps working; an unknown id is false', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir })
      const a = store.add('laptop', 'hand')
      const b = store.add('standby', 'hand')
      expect(store.forget(a.master.id)).toBe(true)
      expect(store.verify(a.token)).toBeNull()
      expect(store.verify(b.token)?.id).toBe(b.master.id)
      expect(store.forget(a.master.id)).toBe(false)
      expect(store.list().map(m => m.id)).toEqual([b.master.id])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a file that does not parse, with no good copy, is no revocation: reads throw, nothing writes over it', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir })
      const { master, token } = store.add('laptop', 'hand')
      const path = join(dir, 'masters.json')
      rmSync(`${path}.good`)
      for (const bad of [JSON.stringify({ tokenHash: sha(token) }), '[{"id":"x","tokenHash":"zz"}]', '{ half']) {
        writeFileSync(path, bad)
        expect(() => store.verify(token)).toThrow('masters.json is not a list of masters')
        expect(() => store.list()).toThrow('masters.json is not a list of masters')
        expect(() => store.add('other', 'hand')).toThrow('masters.json is not a list of masters')
        expect(() => store.forget(master.id)).toThrow('masters.json is not a list of masters')
        let thrown: unknown
        try {
          store.verify(token)
        } catch (err) {
          thrown = err
        }
        expect(mastersDamaged(thrown)).toBe(true)
        expect(readFileSync(path, 'utf8')).toBe(bad)
        expect(mastersFileState(dir)).toEqual({ file: path, reads: false, heals: false, damaged: [] })
      }
      expect(readdirSync(dir).filter(n => n.startsWith(MASTERS_DAMAGED))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('masters.json of zeros with a good copy: put back, the zeros set aside, one log line', () => {
    const dir = folder()
    try {
      const lines: string[] = []
      const now = Date.parse('2026-12-10T14:47:19.000Z')
      const store = createNodeStore({ dir, now: () => now, log: line => lines.push(line) })
      const { master, token } = store.add('laptop', 'hand')
      const path = join(dir, 'masters.json')
      const good = readFileSync(path, 'utf8')
      // What the laptop's BSOD left (#1232): the file's size, all zeros.
      const zeros = Buffer.alloc(226)
      writeFileSync(path, zeros)
      // The door's board process: a fresh store reads it first.
      const board = createNodeStore({ dir, now: () => now, log: line => lines.push(line) })
      expect(board.verify(token)?.id).toBe(master.id)
      expect(readFileSync(path, 'utf8')).toBe(good)
      const aside = join(dir, `${MASTERS_DAMAGED}2026-12-10T14-47-19-000Z`)
      expect(readFileSync(aside)).toEqual(zeros)
      expect(lines).toEqual([
        'node: masters.json did not read as masters; put back from masters.json.good, the damaged file kept as masters.json.damaged-2026-12-10T14-47-19-000Z',
      ])
      expect(board.verify(token)?.id).toBe(master.id)
      expect(store.list().map(m => m.id)).toEqual([master.id])
      expect(lines).toHaveLength(1)
      expect(mastersFileState(dir)).toEqual({ file: path, reads: true, heals: false, damaged: [aside] })
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a damaged file met by a change is put back first, and the change made on the copy', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir, log: () => {} })
      const a = store.add('laptop', 'hand')
      const path = join(dir, 'masters.json')
      // Half of the board's own write, as a crash can leave it.
      writeFileSync(path, readFileSync(path).subarray(0, 100))
      expect(mastersFileState(dir)).toEqual({ file: path, reads: false, heals: true, damaged: [] })
      const b = createNodeStore({ dir, log: () => {} }).add('standby', 'hand')
      expect(store.list().map(m => m.id)).toEqual([a.master.id, b.master.id])
      expect(readdirSync(dir).filter(n => n.startsWith(MASTERS_DAMAGED))).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a forgotten master is never put back from the good copy', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir, log: () => {} })
      const a = store.add('laptop', 'hand')
      const b = store.add('standby', 'hand')
      store.forget(b.master.id)
      writeFileSync(join(dir, 'masters.json'), Buffer.alloc(120))
      const board = createNodeStore({ dir, log: () => {} })
      expect(board.verify(b.token)).toBeNull()
      expect(board.verify(a.token)?.id).toBe(a.master.id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('what a crash leaves of a write heals: nothing at all, a part, a part and zeros (#1233)', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir, log: () => {} })
      const a = store.add('Ноутбук', 'hand')
      const b = store.add('standby', 'hand')
      const path = join(dir, 'masters.json')
      const good = readFileSync(path)
      // 45: inside a letter of the name.
      for (const left of [0, 1, 45, good.length - 3]
        .map(n => good.subarray(0, n))
        .concat([
          Buffer.concat([good.subarray(0, 60), Buffer.alloc(good.length - 60)]),
          Buffer.concat([Buffer.alloc(60), good.subarray(60)]),
        ])) {
        writeFileSync(path, left)
        expect([left.length, store.verify(b.token)?.id, store.verify(a.token)?.id]).toEqual([
          left.length,
          b.master.id,
          a.master.id,
        ])
        expect(readFileSync(path)).toEqual(good)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a hand edit that takes a master out and leaves a comma behind: read as meant, that master is out (#1416)', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir, log: () => {} })
      const a = store.add('laptop', 'hand')
      const b = store.add('standby', 'hand')
      const path = join(dir, 'masters.json')
      const kept = JSON.stringify(a.master, null, 2)
      for (const edit of [`[${kept},]`, `[\n${kept.replace(/\n}$/, ',\n}')},\n]\n`]) {
        writeFileSync(path, edit)
        for (const board of [store, createNodeStore({ dir, log: () => {} })]) {
          expect(board.verify(b.token)).toBeNull()
          expect(board.verify(a.token)?.id).toBe(a.master.id)
          expect(board.list().map(m => m.id)).toEqual([a.master.id])
        }
        expect(readFileSync(path, 'utf8')).toBe(edit)
        expect(mastersFileState(dir)).toEqual({ file: path, reads: true, heals: false, damaged: [] })
      }
      // The next change writes it whole.
      const c = store.add('third', 'hand')
      expect((JSON.parse(readFileSync(path, 'utf8')) as { id: string }[]).map(m => m.id)).toEqual([
        a.master.id,
        c.master.id,
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('any other broken hand edit is never healed: every master is refused until it is fixed (#1416)', () => {
    const dir = folder()
    try {
      const lines: string[] = []
      const store = createNodeStore({ dir, log: line => lines.push(line) })
      const a = store.add('laptop', 'hand')
      const b = store.add('standby', 'hand')
      const path = join(dir, 'masters.json')
      const good = readFileSync(path, 'utf8')
      const [one, two] = [JSON.stringify(a.master), JSON.stringify(b.master)]
      const edits: (string | Buffer)[] = [
        // The rest of the list cut out, its bracket too: the copy's own start, but not a cut write.
        `[${one},`,
        `[${one}`,
        `[${one}, // ${two}\n]`,
        `[${one}] ${two}`,
        `[${one.slice(0, -1)}]`,
        '{ half',
        // Saved by an editor as UTF-16: zeros in it, but not a crash's.
        Buffer.from(`\uFEFF[${one},`, 'utf16le'),
      ]
      for (const edit of edits) {
        writeFileSync(path, edit)
        for (const token of [a.token, b.token])
          expect(() => createNodeStore({ dir, log: line => lines.push(line) }).verify(token)).toThrow(
            'masters.json is not a list of masters: every master is refused',
          )
        expect(() => store.add('third', 'hand')).toThrow('masters.json is not a list of masters')
        expect(readFileSync(path)).toEqual(Buffer.from(edit))
        expect(readFileSync(`${path}.good`, 'utf8')).toBe(good)
        expect(mastersFileState(dir)).toEqual({ file: path, reads: false, heals: false, damaged: [] })
      }
      // Even a start of the copy or zeros, once the board's own write is long past: another wrote it.
      const later = new Date(statSync(`${path}.good`).mtimeMs + 60_000)
      for (const left of ['', good.slice(0, 100), Buffer.alloc(120)]) {
        writeFileSync(path, left)
        utimesSync(path, later, later)
        expect(() => store.verify(b.token)).toThrow('masters.json is not a list of masters')
      }
      expect(lines).toEqual([])
      // Fixed: the masters it names get in again, the one taken out does not.
      writeFileSync(path, `[${one}]`)
      expect(store.verify(a.token)?.id).toBe(a.master.id)
      expect(store.verify(b.token)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a list another hand wrote (the install step's, a fix by hand) is copied to the good copy at its first read", () => {
    const dir = folder()
    try {
      const path = join(dir, 'masters.json')
      const hand = `${JSON.stringify(
        [{ id: 'm1', name: 'Office', tokenHash: sha('t'), pairedAt: 1, seenAt: null, via: 'install' }],
        null,
        2,
      )}\n`
      writeFileSync(path, hand)
      expect(existsSync(`${path}.good`)).toBe(false)
      expect(
        createNodeStore({ dir })
          .list()
          .map(m => m.id),
      ).toEqual(['m1'])
      expect(readFileSync(`${path}.good`, 'utf8')).toBe(hand)
      // A list older than the copy is not left in it: a later hand edit replaces it at the next read.
      const later = hand.replace('Office', 'Office 2')
      writeFileSync(path, later)
      const board = createNodeStore({ dir })
      expect(board.list()[0]?.name).toBe('Office 2')
      expect(readFileSync(`${path}.good`, 'utf8')).toBe(later)
      // A copy lost since is written again at the next read.
      rmSync(`${path}.good`)
      board.list()
      expect(readFileSync(`${path}.good`, 'utf8')).toBe(later)
      // A BOM a Windows editor put first is no damage: read as it is, nothing set aside.
      writeFileSync(path, `\uFEFF${later}`)
      expect(createNodeStore({ dir, log: () => {} }).list()[0]?.name).toBe('Office 2')
      expect(readdirSync(dir).filter(n => n.startsWith(MASTERS_DAMAGED))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('no file is no master; forgetting one that is not there writes nothing', () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir })
      expect(store.list()).toEqual([])
      expect(store.verify('A'.repeat(43))).toBeNull()
      expect(store.forget('abc')).toBe(false)
      expect(existsSync(join(dir, 'masters.json'))).toBe(false)
      expect(existsSync(join(dir, 'masters.json.good'))).toBe(false)
      expect(mastersFileState(dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a master's name: trimmed, printable, at most 64", () => {
    expect(masterName(' laptop ')).toBe('laptop')
    expect(masterName('Ноутбук дома')).not.toBeNull()
    expect(masterName('')).toBeNull()
    expect(masterName('  ')).toBeNull()
    expect(masterName('a'.repeat(65))).toBeNull()
    expect(masterName('bad\u0007name')).toBeNull()
    expect(masterName(42)).toBeNull()
  })
})

describe('watch', () => {
  test("forgotten in this process: its watchers are told at once, the other master's are not", () => {
    const dir = folder()
    try {
      const store = createNodeStore({ dir })
      const a = store.add('laptop', 'hand')
      const b = store.add('standby', 'hand')
      const told: string[] = []
      const unwatchA = store.watch(a.master.id, () => told.push('a'))
      const unwatchB = store.watch(b.master.id, () => told.push('b'))
      store.forget(a.master.id)
      expect(told).toEqual(['a'])
      unwatchA()
      unwatchB()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('forgotten by another process (a shell): told within the paced poll, and the poll stops after', async () => {
    const dir = folder()
    try {
      const board = createNodeStore({ dir, pollMs: 20 })
      const shell = createNodeStore({ dir })
      const a = board.add('laptop', 'hand')
      const b = board.add('standby', 'hand')
      const told: string[] = []
      board.watch(a.master.id, () => told.push('a'))
      const unwatchB = board.watch(b.master.id, () => told.push('b'))
      shell.forget(a.master.id)
      const deadline = Date.now() + 2000
      while (!told.length && Date.now() < deadline) await Bun.sleep(10)
      expect(told).toEqual(['a'])
      await Bun.sleep(100)
      expect(told).toEqual(['a'])
      unwatchB()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a broken hand edit ends every stream: the master it took out does not watch on (#1416)', async () => {
    const dir = folder()
    try {
      const board = createNodeStore({ dir, pollMs: 20 })
      const a = board.add('laptop', 'hand')
      const b = board.add('standby', 'hand')
      const told: string[] = []
      board.watch(a.master.id, () => told.push('a'))
      board.watch(b.master.id, () => told.push('b'))
      writeFileSync(join(dir, 'masters.json'), `[${JSON.stringify(a.master)}`)
      const deadline = Date.now() + 2000
      while (told.length < 2 && Date.now() < deadline) await Bun.sleep(10)
      expect(told).toEqual(['a', 'b'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a file that does not parse for a while ends no stream; the master forgotten after it does', async () => {
    const dir = folder()
    try {
      const board = createNodeStore({ dir, pollMs: 20 })
      const a = board.add('laptop', 'hand')
      const path = join(dir, 'masters.json')
      const good = readFileSync(path, 'utf8')
      // No good copy: the file stays unreadable until it is written again.
      rmSync(`${path}.good`)
      const told: string[] = []
      const unwatch = board.watch(a.master.id, () => told.push('a'))
      writeFileSync(path, '{ half')
      await Bun.sleep(150)
      expect(told).toEqual([])
      writeFileSync(path, good)
      await Bun.sleep(100)
      expect(told).toEqual([])
      createNodeStore({ dir }).forget(a.master.id)
      const deadline = Date.now() + 2000
      while (!told.length && Date.now() < deadline) await Bun.sleep(10)
      expect(told).toEqual(['a'])
      unwatch()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A large file read a line at a time (#1120, adapters/file-lines.ts): the same lines as the
// chunked reader the move service had before it (#1117), on the inputs where a reader that joins
// chunks goes wrong: long lines, a line break at a chunk's edge, a character split over two
// chunks, no line break at the end, an empty file, CRLF, a byte order mark, bytes that are not UTF-8.
import { afterAll, expect, test } from 'bun:test'
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileLines } from '../../src/adapters/file-lines.ts'

const MB = 1 << 20

// The reader of #1117 (adapters/session-switch-files.ts linesOf) as it was: a streaming decoder,
// the text of a line begun in an earlier chunk joined again on every chunk.
function* before(path: string): Generator<string> {
  const fd = openSync(path, 'r')
  const buf = Buffer.allocUnsafe(MB)
  const decoder = new TextDecoder()
  let rest = ''
  try {
    for (;;) {
      const got = readSync(fd, buf, 0, MB, null)
      if (!got) break
      const parts = (rest + decoder.decode(buf.subarray(0, got), { stream: true })).split('\n')
      rest = parts.pop() ?? ''
      yield* parts
    }
    rest += decoder.decode()
    if (rest) yield rest
  } finally {
    closeSync(fd)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'board-file-lines-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0
const fileOf = (content: string | Uint8Array): string => {
  const path = join(dir, `f${n++}.jsonl`)
  writeFileSync(path, content)
  return path
}

const bytes = (...parts: (string | number[])[]): Buffer =>
  Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))))
const CASES: [string, string | Uint8Array][] = [
  ['an empty file', ''],
  ['no line break at the end', 'a\nb'],
  ['a line break at the end, empty lines', '\n\na\n\nb\n'],
  ['CRLF kept as it was', 'a\r\nb\r\n\r\nc'],
  ['a byte order mark, at the start and inside', '\uFEFFa\n\uFEFFb'],
  ['characters of two, three and four bytes', 'é€😀\nдоска 文字\n'],
  ['bytes that are not UTF-8', bytes('a', [0xff], '\n', [0xe2, 0x82], '\nb', [0xe2, 0x82])],
  // The line break is the last byte of the first chunk, then the first byte of the second.
  ['a line break at a chunk edge', `${'a'.repeat(MB - 1)}\n${'b'.repeat(MB - 1)}\n\nc`],
  ['a line break first in a chunk', `${'a'.repeat(MB)}\nb`],
  // A four byte character over the first chunk edge, a two byte one over the second.
  ['a character split over two chunks', `${'a'.repeat(MB - 2)}😀\n${'b'.repeat(MB - 4)}é\nc`],
  ['long lines of wide text', `${'ж'.repeat(Math.round(1.8 * MB))}\n${'x€'.repeat(MB)}\nend`],
]

test('the same lines as the reader before it, whatever the chunk', () => {
  for (const [name, content] of CASES) {
    const path = fileOf(content)
    const want = [...before(path)]
    expect({ name, lines: [...fileLines(path)] }).toEqual({ name, lines: want })
    // Small chunks put every edge inside a line, a character or a line break.
    if (Buffer.byteLength(content) < 4096)
      for (const chunk of [1, 2, 3, 5, 64])
        expect({ name, chunk, lines: [...fileLines(path, { chunk })] }).toEqual({ name, chunk, lines: want })
  }
})

test('the lines are the text as it was written', () => {
  const lines = ['{"a":1}', 'ü'.repeat(3 * MB), '', 'last']
  expect([...fileLines(fileOf(lines.join('\n')))]).toEqual(lines)
})

test('only the lines with a text in them, whatever the chunk', () => {
  for (const [name, content] of CASES) {
    const path = fileOf(content)
    for (const having of ['a', 'c', '€', 'none'])
      expect({ name, having, lines: [...fileLines(path, { having })] }).toEqual({
        name,
        having,
        lines: [...before(path)].filter(l => l.includes(having)),
      })
  }
  // The text itself over the edge of a chunk; the byte order mark is the first line's, kept or not.
  const path = fileOf('\uFEFFone\n\uFEFFtwo wanted\nthree\nwanted')
  for (const chunk of [1, 3, 5, 64])
    expect([...fileLines(path, { chunk, having: 'wanted' })]).toEqual(['\uFEFFtwo wanted', 'wanted'])
})

test('a collection only when asked, at the end of a line once the interval was read, never inside a line', () => {
  // 4 bytes read at a time, a collection every 8: the third line is 31 bytes long, four intervals.
  const lines = ['aaa', 'bbb', 'c'.repeat(30), 'dd', 'ee']
  const path = fileOf(`${lines.join('\n')}\n`)
  const after: number[] = []
  let n = 0
  const got: string[] = []
  for (const line of fileLines(path, { chunk: 4, every: 8, collect: () => after.push(n) })) {
    got.push(line)
    n++
  }
  expect(got).toEqual(lines)
  // After the second line (8 bytes read), then once after the third, at its end.
  expect(after).toEqual([2, 3])
})

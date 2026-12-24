import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stateDir } from '../../src/adapters/paths.ts'
import { changeWinter, readWinter, winterFile } from '../../src/adapters/winter-store.ts'
import type { WinterOp } from '../../src/core/winter.ts'
import { isolatedHome } from '../support/env.ts'

const DEC = new Date(2026, 11, 24, 12).getTime()
const built = (id: string): WinterOp => ({ op: 'snowman', id, x: 0.5, r: [30, 22, 15], look: 'a.b' })
const onDisk = () => JSON.parse(readFileSync(winterFile(), 'utf8'))
const put = (text: string) => {
  mkdirSync(stateDir(), { recursive: true })
  writeFileSync(winterFile(), text)
}

test('a snowman is kept by his winter; reading alone writes nothing', () => {
  isolatedHome()
  expect(readWinter(DEC)).toEqual({ year: '2026', winter: { built: 0, snowmen: [] } })
  expect(existsSync(winterFile())).toBe(false)
  const { year, winter } = changeWinter(built('left'), DEC)
  expect(year).toBe('2026')
  expect(winter.snowmen.map(s => s.id)).toEqual(['left'])
  expect(readWinter(new Date(2027, 0, 9).getTime()).winter).toEqual(winter)
  expect(readWinter(new Date(2027, 11, 9).getTime()).winter.snowmen).toEqual([])
})

test("the tree is kept by its winter as well: next December starts bare, last year's box stays in the file", () => {
  isolatedHome()
  const NEXT = new Date(2027, 11, 20).getTime()
  changeWinter({ op: 'tree-done', id: 'r-duck', won: ['duck'] }, DEC)
  changeWinter({ op: 'tree-hang', id: 'duck', x: 0.4, y: 0.5, from: 'phone' }, DEC)
  const { tree } = readWinter(new Date(2027, 0, 14).getTime()).winter
  expect(tree).toMatchObject({ won: [{ id: 'duck', by: 'r-duck', at: DEC }], hung: [{ id: 'duck', from: 'phone' }] })
  expect(readWinter(NEXT).winter.tree?.hung ?? []).toEqual([])
  changeWinter({ op: 'tree-done', id: 'r-coffee', won: ['coffee'] }, NEXT)
  expect(onDisk()['2026'].tree).toMatchObject({ hung: [{ id: 'duck', x: 0.4, y: 0.5, at: DEC }] })
  expect(onDisk()['2027'].tree.won).toMatchObject([{ id: 'coffee' }])
  // What a newer version keeps of the tree is not this one's to drop.
  put(
    JSON.stringify({
      ...onDisk(),
      2027: { ...onDisk()['2027'], tree: { ...onDisk()['2027'].tree, train: { at: 7 } } },
    }),
  )
  changeWinter({ op: 'tree-hang', id: 'coffee', x: 0.4, y: 0.5, from: 'desktop' }, NEXT)
  expect(onDisk()['2027'].tree).toMatchObject({ train: { at: 7 }, hung: [{ id: 'coffee' }] })
})

test('other winters and fields this version does not know stay in the file', () => {
  isolatedHome()
  put(JSON.stringify({ 2025: { tree: ['old'] }, 2026: { built: 1, snowmen: [], tree: { train: true } }, note: 'x' }))
  changeWinter(built('left'), DEC)
  expect(onDisk()).toMatchObject({ 2025: { tree: ['old'] }, 2026: { built: 2, tree: { train: true } }, note: 'x' })
})

test('a file that is no JSON is put aside whole, never written over', () => {
  isolatedHome()
  const torn = '{ "2026": { "built": 4, "snowm'
  put(torn)
  expect(readWinter(DEC).winter.snowmen).toEqual([])
  expect(readFileSync(winterFile(), 'utf8')).toBe(torn)
  changeWinter(built('left'), DEC)
  expect(onDisk()['2026'].snowmen).toHaveLength(1)
  put(torn)
  changeWinter(built('right'), DEC)
  const aside = readdirSync(stateDir()).filter(name => name.includes('.broken'))
  expect(aside.sort()).toEqual(['winter.json.broken', 'winter.json.broken-2'])
  for (const name of aside) expect(readFileSync(`${stateDir()}/${name}`, 'utf8')).toBe(torn)
})

/** Written by the board's version before #1495: a snowman, two tasks and a riddle done, three hung, the star up. */
const FIRST = await Bun.file(new URL('../fixtures/winter-first.json', import.meta.url)).text()

test('the file of the version before is read as it is, and what comes now is added to it (#1495)', () => {
  isolatedHome()
  put(FIRST)
  const was = JSON.parse(FIRST)['2026']
  expect(readWinter(DEC).winter).toEqual({ ...was, tree: { ...was.tree, made: [] } })
  changeWinter({ op: 'tree-done', id: 'day-8', won: ['mandarin'] }, DEC)
  changeWinter({ op: 'tree-hang', id: 'mandarin', x: 0.5, y: 0.6, from: 'phone' }, DEC)
  changeWinter({ op: 'tree-made', id: 'flake', how: 'cuts' }, DEC)
  const { won, hung, done, made, ...rest } = onDisk()['2026'].tree
  expect({ won: won.slice(0, -1), hung: hung.slice(0, -1), done: done.slice(0, -1), ...rest }).toEqual(was.tree)
  expect([won.at(-1).id, hung.at(-1).id, done.at(-1).id, made]).toEqual([
    'mandarin',
    'mandarin',
    'day-8',
    [{ id: 'flake', how: 'cuts', at: DEC }],
  ])
  expect(onDisk()['2026'].snowmen).toEqual(was.snowmen)
})

test('a letter is read in the next winter, by every answer of the board, and not in its own or a later one (#1495)', () => {
  isolatedHome()
  const NEXT = new Date(2027, 11, 16).getTime()
  changeWinter({ op: 'tree-made', id: 'letter', how: 'The blue box' }, new Date(2027, 0, 14, 12).getTime())
  expect(readWinter(DEC).letter).toBeUndefined()
  expect([readWinter(NEXT).letter, readWinter(NEXT).winter.tree]).toEqual(['The blue box', undefined])
  expect(changeWinter({ op: 'tree-done', id: 'mail', won: [] }, NEXT).letter).toBe('The blue box')
  // Two devices wrote before either had heard of the other: both are read.
  changeWinter({ op: 'tree-made', id: 'letter', how: 'And the star', over: '' }, new Date(2027, 0, 14, 13).getTime())
  expect(readWinter(NEXT).letter).toBe('The blue box\n\nAnd the star')
  // It is not copied: it stays where it was written.
  expect(JSON.stringify(onDisk()['2027'])).not.toContain('blue')
  expect(readWinter(new Date(2028, 11, 16).getTime()).letter).toBeUndefined()
  // Nothing there, or something else in its place: no letter, and no error.
  for (const kept of [{}, { tree: 7 }, { tree: { made: 'x' } }, { tree: { made: [{ id: 'letter', how: 5 }] } }]) {
    put(JSON.stringify({ 2026: kept }))
    expect(readWinter(NEXT).letter).toBeUndefined()
  }
})

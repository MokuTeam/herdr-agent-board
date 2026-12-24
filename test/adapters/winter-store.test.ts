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

test('other winters and fields this version does not know stay in the file', () => {
  isolatedHome()
  put(JSON.stringify({ 2025: { tree: ['old'] }, 2026: { built: 1, snowmen: [], tree: { star: true } }, note: 'x' }))
  changeWinter(built('left'), DEC)
  expect(onDisk()).toMatchObject({ 2025: { tree: ['old'] }, 2026: { built: 2, tree: { star: true } }, note: 'x' })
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

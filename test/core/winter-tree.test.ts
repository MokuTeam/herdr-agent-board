import { describe, expect, test } from 'bun:test'
import { applyWinter, emptyWinter, type Winter, type WinterOp, winterFrom, winterOpOf } from '../../src/core/winter.ts'
import { emptyTree, type Tree, type TreeOp } from '../../src/core/winter-tree.ts'

const hang = (id: string, x = 0.5, y = 0.5): TreeOp => ({ op: 'tree-hang', id, x, y, from: 'desktop' })
const all = (ops: WinterOp[], from: Winter = emptyWinter()): Winter =>
  ops.reduce((w, op, i) => applyWinter(w, op, 100 + i), from)
const tree = (w: Winter): Tree => w.tree ?? emptyTree()

describe('two devices at the same tree', () => {
  test('what each of them hung is there, in either order', () => {
    const ops = [hang('duck', 0.2), hang('limit', 0.8)]
    for (const order of [ops, [...ops].reverse()])
      expect(
        tree(all(order))
          .hung.map(h => h.id)
          .sort(),
      ).toEqual(['duck', 'limit'])
  })

  test('one takes off what the other moves: the later op counts, and nothing else is touched', () => {
    const both = all([hang('duck', 0.2), hang('limit', 0.8)])
    expect(tree(all([{ op: 'tree-off', id: 'duck' }, hang('duck', 0.4)], both)).hung).toMatchObject([
      { id: 'limit', x: 0.8 },
      { id: 'duck', x: 0.4 },
    ])
    expect(tree(all([hang('duck', 0.4), { op: 'tree-off', id: 'duck' }], both)).hung).toMatchObject([{ id: 'limit' }])
  })

  test('the same task done on both gives its decorations once, with the first date', () => {
    const done: TreeOp = { op: 'tree-done', id: 'merge', won: ['both'] }
    const once = all([done])
    expect(applyWinter(once, done, 900)).toBe(once)
    expect(tree(once)).toMatchObject({ won: [{ id: 'both', by: 'merge', at: 100 }], done: [{ id: 'merge', at: 100 }] })
  })

  test('an op that came twice changes nothing, and looking never counts back', () => {
    const w = all([hang('duck'), { op: 'tree-seen', n: 13 }])
    expect(applyWinter(w, hang('duck'), 900)).toBe(w)
    expect(applyWinter(w, { op: 'tree-seen', n: 5 }, 900)).toBe(w)
    expect(applyWinter(w, { op: 'tree-off', id: 'nobody' }, 900)).toBe(w)
  })
})

test('moved to another branch it still hangs since the day, and from the device, it was hung', () => {
  const w = applyWinter(all([{ ...hang('duck'), from: 'phone' } as TreeOp]), hang('duck', 0.7, 0.3), 5000)
  expect(tree(w).hung).toEqual([{ id: 'duck', x: 0.7, y: 0.3, at: 100, from: 'phone' }])
})

test('the tree and the snowmen are kept side by side', () => {
  const man: WinterOp = { op: 'snowman', id: 'man', x: 0.5, r: [30, 22, 15], look: 'a' }
  const w = all([man, hang('duck'), { op: 'thaw', t: 5 }])
  expect(w.snowmen.map(s => s.id)).toEqual(['man'])
  expect(tree(w).hung.map(h => h.id)).toEqual(['duck'])
  expect(tree(applyWinter(w, { op: 'snowman-off', id: 'man' }, 900)).hung).toHaveLength(1)
})

describe('reading', () => {
  test('what cannot be read is left out and the rest stays, also what a newer version knows', () => {
    const good = { id: 'from-2031', x: 0.4, y: 0.6, at: 5, from: 'phone' }
    const read = winterFrom({
      snowmen: [],
      tree: {
        won: [{ id: 'duck', by: 'r-duck', at: 4 }, { id: 'No Name' }, null, { id: 'limit', by: 7, at: 'then' }],
        hung: [good, { ...good, id: 'nowhere', x: 'left' }, { ...good, id: 'outside', y: 3 }, good, 'x'],
        done: 'all',
        seen: 'yes',
      },
    })
    expect(read.tree).toEqual({
      won: [
        { id: 'duck', by: 'r-duck', at: 4 },
        { id: 'limit', by: '', at: 0 },
      ],
      hung: [good as Tree['hung'][number]],
      done: [],
      seen: 0,
    })
  })

  test('a file of the time before the tree reads as it did', () => {
    expect(winterFrom({ built: 1, snowmen: [] })).toEqual({ built: 1, snowmen: [] })
    for (const broken of [null, 'x', 4, []]) expect(tree(winterFrom({ tree: broken }))).toEqual(emptyTree())
  })

  test('an op out of its bounds is no op', () => {
    for (const good of [
      hang('duck'),
      { op: 'tree-off', id: 'duck' },
      { op: 'tree-done', id: 'merge', won: ['both'] },
      { op: 'tree-seen', n: 4 },
    ])
      expect(winterOpOf(good)).toEqual(good as WinterOp)
    for (const bad of [
      { ...hang('duck'), x: 1.2 },
      { ...hang('duck'), y: Number.NaN },
      { ...hang('duck'), id: '../winter' },
      { ...hang('duck'), id: 'x'.repeat(60) },
      { op: 'tree-off' },
      { op: 'tree-done', id: 'merge', won: 'both' },
      { op: 'tree-done', id: 'merge', won: Array(20).fill('both') },
      { op: 'tree-seen', n: -1 },
      { op: 'tree-fell', id: 'duck' },
    ])
      expect(winterOpOf(bad)).toBeNull()
  })

  test('a device nobody heard of is a desktop, not a reason to lose the decoration', () => {
    expect(winterOpOf({ ...hang('duck'), from: 'fridge' })).toEqual(hang('duck'))
  })

  test('the file has an end: past it nothing more is taken', () => {
    const many = Array.from({ length: 130 }, (_, i) => hang(`toy-${i}`))
    expect(tree(all(many)).hung).toHaveLength(100)
  })
})

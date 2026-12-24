// What the later tasks of the New Year tree reckon with (#1415): the dead lamp can always be found, the
// evening's commits always start out of order, and the bug can be hit.
import { describe, expect, test } from 'bun:test'
import { TREE_STRINGS } from '../../src/core/i18n/tree-strings.ts'
import { edgeAt } from '../../web/src/models/tree.ts'
import {
  bisect,
  bugAt,
  CHECKS,
  checkLamp,
  dodge,
  isKnown,
  LAMPS,
  moved,
  REST_S,
  shuffled,
  stepBug,
  suspects,
  WAY_END,
} from '../../web/src/models/tree-quests.ts'
import { say } from '../../web/src/viewers/tree/host.ts'

describe('bisect', () => {
  test('halving finds every lamp with the checks there are, and with one less it would not', () => {
    for (let dead = 0; dead < LAMPS; dead++) {
      let b = bisect(dead)
      while (b.left && suspects(b) > 1) b = checkLamp(b, Math.floor((b.good + b.bad) / 2))
      expect([dead, suspects(b), b.bad]).toEqual([dead, 1, dead])
    }
    expect(2 ** (CHECKS - 1)).toBeLessThan(LAMPS)
  })

  test('from the end lamp by lamp the checks run out; a lamp that is settled costs none', () => {
    let b = bisect(3)
    for (const lamp of [14, 13, 12, 11]) b = checkLamp(b, lamp)
    expect([b.left, suspects(b)]).toEqual([0, 12])
    expect(checkLamp(b, 5)).toBe(b)
    const first = checkLamp(bisect(9), 7)
    expect([isKnown(first, 4), isKnown(first, 15), isKnown(first, 8)]).toEqual([true, true, false])
    expect(checkLamp(first, 4)).toBe(first)
  })
})

describe('the evening of commits', () => {
  test('no line lies in its place at first, and every one is there', () => {
    for (let i = 0; i < 200; i++) {
      const order = shuffled(8)
      expect(order.filter((line, at) => line === at)).toEqual([])
      expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    }
  })

  test('a line goes where it is put and the others make room', () => {
    expect(moved(['a', 'b', 'c', 'd'], 0, 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(moved(['a', 'b', 'c', 'd'], 3, 0)).toEqual(['d', 'a', 'b', 'c'])
  })

  test('each story has its eight lines, no two of them alike, and an ending', () => {
    for (const lang of ['en', 'ru'] as const) {
      const t = say(lang)
      for (let story = 1; story <= 5; story++) {
        const lines = t(`tree.h.story.${story}`).split('|')
        expect([lang, story, lines.length, new Set(lines).size]).toEqual([lang, story, 8, 8])
        expect(`tree.h.story.${story}.end` in TREE_STRINGS[lang]).toBe(true)
      }
    }
  })
})

describe('the bug', () => {
  const near = (bug: ReturnType<typeof bugAt>): [number, number] => [bug.x, bug.y]

  test('it walks for minutes and never off the tree, from one end of its way to the other', () => {
    const bug = bugAt(0)
    let [low, high] = [9, 0]
    for (let s = 0; s < 180; s += 1 / 60) {
      stepBug(bug, 1 / 60, 2)
      const [left, right] = edgeAt(bug.y)
      expect(bug.x >= left && bug.x <= right).toBe(true)
      ;[low, high] = [Math.min(low, bug.way), Math.max(high, bug.way)]
    }
    expect([low, high]).toEqual([0, WAY_END])
  })

  test('it runs from a snowball that comes at it, but not twice at once and not from one far away', () => {
    const bug = bugAt(10)
    expect(dodge(bug, bug.x, bug.y + 0.5)).toBe(false)
    const [x, y] = near(bug)
    expect(dodge(bug, x, y)).toBe(true)
    for (let s = 0; s < 0.35; s += 1 / 60) stepBug(bug, 1 / 60)
    expect(Math.hypot(bug.x - x, bug.y - y)).toBeGreaterThan(0.1)
    expect(dodge(bug, ...near(bug))).toBe(false)
  })

  test('it stops to clean its whiskers, often enough and long enough to be hit', () => {
    const bug = bugAt(10)
    let [walked, stops] = [0, 0]
    for (let s = 0; s < 60; s += 1 / 60) {
      const was = bug.rest
      stepBug(bug, 1 / 60)
      if (bug.rest > 0 && was <= 0) {
        stops++
        walked = 0
        // It sees nothing then, and stays where it is longer than a snowball flies.
        expect(dodge(bug, ...near(bug))).toBe(false)
      } else if (bug.rest <= 0) walked += 1 / 60
      expect(walked).toBeLessThan(3.2)
    }
    expect(stops).toBeGreaterThan(12)
    expect(REST_S).toBeGreaterThan(0.9)
  })
})

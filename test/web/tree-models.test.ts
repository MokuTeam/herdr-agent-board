// What the New Year tree reckons with (#1415): its days, its shape, the riddles' answers, the tangled
// garland, and how a decoration swings.
import { describe, expect, test } from 'bun:test'
import { STRINGS } from '../../src/core/i18n/strings.ts'
import { TREE_STRINGS } from '../../src/core/i18n/tree-strings.ts'
import { applyWinter, emptyWinter, winterFrom, winterOpOf } from '../../src/core/winter.ts'
import { emptyTree, MAX_HOW, type Tree } from '../../src/core/winter-tree.ts'
import {
  FULL,
  LAST_S,
  RATE,
  record,
  rungOf,
  STEPS,
  speedOf,
  strikesAt,
  TURN_S,
  wav,
} from '../../web/src/models/chime.ts'
import { type Cut, FLAKE_NAMES, flakeFrom, flakeText, holds, nameOf, SNIPS } from '../../web/src/models/flake.ts'
import { allIn, DISHES, inTheWay, MUSTARD } from '../../web/src/models/fridge.ts'
import { HEAP, HEAPS, ride } from '../../web/src/models/hill.ts'
import { choices, judge, plain, RIDDLES } from '../../web/src/models/riddles.ts'
import { crossings, LEVELS, squashed, type Tangle, tangle, type Wire } from '../../web/src/models/tangle.ts'
import {
  branchAt,
  contextOf,
  dryness,
  edgeAt,
  FLAKES,
  freeSpot,
  garland,
  garlandHangs,
  garlandLit,
  hasNews,
  MORE_CELLS,
  openCount,
  PARCEL_DAY,
  PARCELS,
  parcelsOpen,
  QUESTS,
  questsOpen,
  RIDDLE_TOYS,
  riddlesOpen,
  SHEET,
  STAR_TOYS,
  starReady,
  TOYS,
  tasksOpen,
  treeAsks,
  treeStands,
  treeSwitch,
} from '../../web/src/models/tree.ts'
import {
  frameOf,
  GROWS,
  grownId,
  growsTo,
  halfOf,
  heightOf,
  keptPlace,
  LARGEST,
  LOWEST,
  lowestOf,
  placeOf,
  sizeOf,
  starOf,
  TREE_ASPECT,
} from '../../web/src/models/tree-size.ts'
import { atRest, sagAt, stepSwing, swing } from '../../web/src/models/tree-swing.ts'
import { say } from '../../web/src/viewers/tree/host.ts'
import { givenBy, PACKED } from '../../web/src/viewers/tree/parcels.ts'
import { rags } from '../../web/src/viewers/tree/rags.ts'

const on = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime()
const hung = (id: string, at = 1) => ({ id, x: 0.5, y: 0.5, at, from: 'desktop' as const })
const with_ = (over: Partial<Tree>): Tree => ({ ...emptyTree(), ...over })

describe('its days', () => {
  test('it stands from 15 December to 14 January by the local date', () => {
    for (const [y, m, d, stands] of [
      [2026, 12, 14, false],
      [2026, 12, 15, true],
      [2027, 1, 14, true],
      [2027, 1, 15, false],
      [2027, 7, 1, false],
    ] as const)
      expect([m, d, treeStands(null, on(y, m, d))]).toEqual([m, d, stands])
    expect(treeStands(null, on(2026, 12, 15, 0))).toBe(true)
  })

  test('the switch counts for its own winter: put away this year, it is back in the next', () => {
    expect(treeStands('2026:0', on(2026, 12, 24))).toBe(false)
    expect(treeStands('2026:0', on(2027, 1, 2))).toBe(false)
    expect(treeStands('2026:0', on(2027, 12, 24))).toBe(true)
    expect(treeStands('2026:1', on(2026, 11, 20))).toBe(true)
    expect(treeStands('2026:1', on(2027, 11, 20))).toBe(false)
    expect(treeStands('nonsense', on(2026, 12, 24))).toBe(true)
  })

  test('one more riddle each day, all the missed ones for who comes late, none before its day', () => {
    expect(riddlesOpen(on(2026, 12, 15, 0))).toBe(1)
    expect(riddlesOpen(on(2026, 12, 24, 23))).toBe(10)
    expect(riddlesOpen(on(2026, 12, 31))).toBe(RIDDLE_TOYS.length)
    expect(riddlesOpen(on(2027, 1, 9))).toBe(RIDDLE_TOYS.length)
    // Switched on early.
    expect(riddlesOpen(on(2026, 11, 20))).toBe(1)
    expect(tasksOpen(on(2026, 12, 15))).toHaveLength(4)
  })

  test('three quests at once from the start, the others by and by, and none of them closes again', () => {
    const open = (at: number) => questsOpen(at).length
    expect([open(on(2026, 11, 20)), open(on(2026, 12, 15, 0)), open(on(2026, 12, 16, 23))]).toEqual([3, 3, 3])
    let was = 3
    for (let d = 16; d <= 45; d++) {
      const n = open(on(2026, 12, d))
      expect(n).toBeGreaterThanOrEqual(was)
      was = n
    }
    // The six of the first round by Christmas, one more now and then until the holidays are over.
    expect(open(on(2026, 12, 23))).toBe(6)
    expect(QUESTS.length).toBeGreaterThan(6)
    expect(open(on(2027, 1, 14))).toBe(QUESTS.length)
  })

  test('its time over, a tree with something on it waits for a word, and one nobody touched just goes', () => {
    const jan = on(2027, 1, 20)
    const bare = emptyTree()
    const full = with_({ hung: [hung('duck')] })
    expect([treeStands(null, jan, bare), treeStands(null, jan, full), treeStands(null, jan)]).toEqual([
      false,
      true,
      false,
    ])
    expect(treeStands(null, on(2027, 1, 31, 23), full)).toBe(true)
    expect(treeStands(null, on(2027, 2, 1, 0), full)).toBe(false)
    const [stays, away] = [
      with_({ hung: [hung('duck')], later: 'stay' }),
      with_({ hung: [hung('duck')], later: 'away' }),
    ]
    expect([treeStands(null, jan, away), treeStands(null, on(2027, 2, 28), stays)]).toEqual([false, true])
    expect(treeStands(null, on(2027, 3, 1, 0), stays)).toBe(false)
    // What was said in January is nothing to December, and one switched off is off.
    expect(treeStands(null, on(2027, 12, 20))).toBe(true)
    expect(treeStands('2026:0', jan, stays)).toBe(false)
  })

  test('switched on before the end of its time it only stands in its time; switched on after it, until it is put away', () => {
    const [jan, june] = [on(2027, 1, 20), on(2027, 6, 10)]
    const tree = (later: Tree['later']) => with_({ hung: [hung('duck')], later })
    const early = [on(2026, 11, 20), on(2026, 12, 20), on(2027, 1, 14)].map(at => treeSwitch(true, at))
    expect(early).toEqual(['2026:1', '2026:1', '2026:1'])
    expect(treeStands('2026:1', on(2026, 11, 20))).toBe(true)
    // As if nobody had touched the switch: it dries, it is asked about, and what is said counts.
    for (const later of ['', 'stay', 'away'] as const)
      for (const at of [jan, on(2027, 2, 20), june])
        expect(treeStands('2026:1', at, tree(later))).toBe(treeStands(null, at, tree(later)))
    expect(treeStands('2026:1', jan, tree(''))).toBe(true)
    expect(treeStands('2026:1', june, tree('stay'))).toBe(false)
    expect(treeAsks('2026:1', jan)).toBe(true)

    const late = treeSwitch(true, jan)
    expect([late, treeSwitch(true, june)]).toEqual(['2026:2', '2026:2'])
    for (const at of [jan, june]) {
      expect([tree(''), tree('stay'), emptyTree()].map(t => treeStands(late, at, t))).toEqual([true, true, true])
      expect(treeStands(late, at, tree('away'))).toBe(false)
      // So what the owner's other devices say of it is heard in June too.
      expect(treeAsks(late, at)).toBe(true)
      expect(treeStands(treeSwitch(false, at), at, tree(''))).toBe(false)
    }
    // Neither says anything of the next winter.
    expect([treeStands('2026:1', on(2027, 11, 20)), treeStands(late, on(2027, 11, 20))]).toEqual([false, false])
  })

  test('the shared tree is asked about its end only in the weeks after its time', () => {
    const asks = (y: number, m: number, d: number, raw: string | null = null) => treeAsks(raw, on(y, m, d))
    expect([asks(2027, 1, 15), asks(2027, 2, 28)]).toEqual([true, true])
    expect([asks(2026, 12, 20), asks(2027, 1, 14), asks(2027, 3, 1), asks(2027, 7, 1), asks(2026, 12, 1)]).toEqual([
      false,
      false,
      false,
      false,
      false,
    ])
    expect(asks(2027, 1, 20, '2026:0')).toBe(false)
  })

  test('it is green to the last day, then dries, and no more than all through', () => {
    expect([dryness(on(2026, 12, 24)), dryness(on(2027, 1, 14))]).toEqual([0, 0])
    const [first, later, last] = [on(2027, 1, 15), on(2027, 1, 20), on(2027, 2, 20)].map(dryness) as [
      number,
      number,
      number,
    ]
    expect(first).toBeGreaterThan(0)
    expect(later).toBeGreaterThan(first)
    expect(last).toBe(1)
  })

  test('the star opens on a tree that shines, with enough on it and not all, once', () => {
    const toys = (n: number) => Array.from({ length: n }, (_, i) => hung(i ? `t${i}` : 'semicolon'))
    const done = [{ id: 'merge', at: 1 }]
    expect(starReady(with_({ done, hung: toys(STAR_TOYS) }))).toBe(true)
    expect(starReady(with_({ done, hung: toys(STAR_TOYS - 1) }))).toBe(false)
    expect(starReady(with_({ hung: toys(STAR_TOYS) }))).toBe(false)
    expect(starReady(with_({ done, hung: toys(STAR_TOYS + 1).slice(1) }))).toBe(false)
    expect(starReady(with_({ done, hung: toys(STAR_TOYS), star: 5 }))).toBe(false)
    expect(STAR_TOYS).toBeLessThan(Object.keys(TOYS).length * 0.6)
    // It is news too, also when every task of the day is done.
    const now = on(2026, 12, 20)
    const all = tasksOpen(now).map(id => ({ id, at: 1 }))
    const ready = with_({ done: [...all, { id: grownId(1), at: 1 }], hung: toys(STAR_TOYS), seen: all.length })
    expect([openCount(ready, now), hasNews(ready, now)]).toEqual([all.length + 1, true])
    expect(hasNews({ ...ready, seen: all.length + 1 }, now)).toBe(false)
    expect(hasNews({ ...ready, star: 5, seen: all.length + 1 }, now)).toBe(false)
  })

  test('there is news until somebody looked, and never once all is done', () => {
    const now = on(2026, 12, 20)
    expect(hasNews(emptyTree(), now)).toBe(true)
    expect(hasNews(with_({ seen: tasksOpen(now).length }), now)).toBe(false)
    expect(hasNews(with_({ seen: tasksOpen(now).length }), on(2026, 12, 21))).toBe(true)
    expect(hasNews(with_({ done: tasksOpen(now).map(id => ({ id, at: 1 })) }), now)).toBe(false)
  })
})

describe('the garland and the balloon', () => {
  test('it hangs once it is untangled, and lights only with its semicolon', () => {
    const done = [{ id: 'merge', at: 1 }]
    expect(garlandHangs(emptyTree())).toBe(false)
    expect([garlandHangs(with_({ done })), garlandLit(with_({ done }))]).toEqual([true, false])
    expect(garlandLit(with_({ done, hung: [hung('semicolon')] }))).toBe(true)
    expect(garlandLit(with_({ hung: [hung('semicolon')] }))).toBe(false)
  })

  test('every bulb is on the tree', () => {
    const { bulbs } = garland()
    expect(bulbs.length).toBeGreaterThan(30)
    for (const b of bulbs) {
      const [left, right] = edgeAt(b.y)
      expect(b.x > left && b.x < right).toBe(true)
    }
  })

  test('the balloon grows with each thing hung after it, then is small again', () => {
    const sizes = Array.from({ length: 8 }, (_, n) =>
      contextOf([hung('context', 1), ...Array.from({ length: n }, (_, i) => hung(`t${i}`, 2 + i))]),
    )
    for (let n = 1; n < 7; n++) expect(sizes[n]?.size).toBeGreaterThan(sizes[n - 1]?.size ?? 9)
    expect(sizes[7]).toEqual({ size: 0.7, compact: true })
  })
})

describe('it grows (#1634)', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => hung(`t${i}`))
  const sizes = Array.from({ length: LARGEST + 1 }, (_, n) => n)

  test('a ring at each number of toys, for whoever has them already too; seen once, and never less again', () => {
    for (const [i, n] of GROWS.entries()) {
      expect([growsTo({ hung: many(n - 1), done: [] }), growsTo({ hung: many(n), done: [] })]).toEqual([i, i + 1])
      // Nobody has seen it yet: it stands as it was.
      expect(sizeOf({ hung: many(n), done: [] })).toBe(0)
    }
    expect(growsTo(emptyTree())).toBe(0)
    expect(growsTo({ hung: many(90), done: [] })).toBe(LARGEST)
    const seen = [{ id: grownId(2), at: 1 }]
    expect([sizeOf({ hung: many(21), done: seen }), growsTo({ hung: many(21), done: seen })]).toEqual([2, 2])
    expect([sizeOf({ hung: [], done: seen }), growsTo({ hung: [], done: seen })]).toEqual([2, 2])
    // A size of some later version is none that this one can draw.
    expect(sizeOf({ hung: many(3), done: [{ id: grownId(LARGEST + 5), at: 1 }] })).toBe(0)
  })

  test('grown and not seen yet it is news, once', () => {
    const now = on(2026, 12, 20)
    const quiet = with_({ hung: many(GROWS[0]), seen: openCount(emptyTree(), now) })
    expect(hasNews(quiet, now)).toBe(true)
    expect(hasNews({ ...quiet, done: [{ id: grownId(1), at: 1 }] }, now)).toBe(false)
    expect(hasNews({ ...quiet, hung: many(GROWS[0] - 1) }, now)).toBe(false)
  })

  test('what hung on the first tree is where it was, and a place on a ring goes through the board and back', () => {
    for (let y = 0; y <= LOWEST; y += 0.02)
      for (const x of [0, 0.31, 0.5, 1]) expect(placeOf({ x, y })).toEqual({ x, y })
    for (const size of sizes.slice(1))
      for (let y = lowestOf(size - 1) + 0.002; y <= lowestOf(size); y += 0.01)
        for (const x of edgeAt(y, size)) {
          const op = winterOpOf({ op: 'tree-hang', id: 'duck', ...keptPlace({ x, y }), from: 'phone' })
          if (!op) throw new Error(`The board refuses ${x}, ${y}`)
          // As the file keeps it, and as every version reads it.
          const kept = winterFrom(JSON.parse(JSON.stringify(applyWinter(emptyWinter(), op, 1)))).tree ?? emptyTree()
          const spot = placeOf(kept.hung[0] ?? { x: 9, y: 9 })
          expect(Math.abs(spot.x - x) + Math.abs(spot.y - y)).toBeLessThan(1e-3)
          // Something hangs on that ring, so the ring is there, also where nobody marked it.
          expect(sizeOf(kept)).toBe(size)
        }
  })

  test('at every size its branches and its star are in the picture, and there is room for as many as made it grow', () => {
    for (const size of sizes) {
      const frame = frameOf(size)
      expect(frame.y).toBeGreaterThan(starOf(size) / 2)
      expect(frame.h).toBeCloseTo(frame.y + heightOf(size))
      const spots: { x: number; y: number }[] = []
      for (let i = 0; i < (GROWS[size] ?? 40); i++) spots.push(freeSpot(spots, size))
      for (const [i, a] of spots.entries()) {
        expect(branchAt(a.x, a.y, size)).not.toBeNull()
        const left = (frame.x + a.x * TREE_ASPECT) / frame.w
        expect(left > 0 && left < 1 && a.y < heightOf(size)).toBe(true)
        for (const b of spots.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(0.06)
      }
      if (size) expect(Math.max(...spots.map(s => s.y))).toBeGreaterThan(lowestOf(size - 1))
    }
  })

  test('a hook catches on a ring that is there, and on none that is not', () => {
    for (const size of sizes.slice(1)) {
      const y = lowestOf(size) - 0.03
      expect(branchAt(0.5, y, size)).toEqual({ x: 0.5, y })
      expect(branchAt(0.5, y, size - 1)).toBeNull()
      expect(branchAt(0.5 - halfOf(size) - 0.2, y, size)).toBeNull()
    }
  })

  test('the garland goes on over the new rings, and what was lit stays where it is', () => {
    for (const size of sizes.slice(1)) {
      const [was, now] = [garland(size - 1), garland(size)]
      expect(now.bulbs.slice(0, was.bulbs.length)).toEqual(was.bulbs)
      expect(now.wires.slice(0, was.wires.length)).toEqual(was.wires)
      const more = now.bulbs.slice(was.bulbs.length)
      expect(more.length).toBeGreaterThan(8)
      for (const b of more) {
        const [left, right] = edgeAt(b.y, size)
        expect(b.x > left && b.x < right).toBe(true)
        expect(b.y).toBeLessThan(lowestOf(size))
      }
    }
  })

  test('its tune is the one it had, and what hangs on a ring rings lower', () => {
    const tree = [0.2, 0.5, 0.8].map((x, i) => ({ ...hung(`t${i}`), x, y: 0.3 + i * 0.2 }))
    expect(rungOf({ hung: tree, done: [] })).toEqual(tree.map(({ id, x, y }) => ({ id, x, y })))
    const freq = (y: number, size: number) => {
      const rung = rungOf({
        hung: [{ ...hung('t'), ...keptPlace({ x: 0.5, y }) }],
        done: [{ id: grownId(size), at: 1 }],
      })
      for (const { x } of rung) expect(x).toBeCloseTo(0.5)
      return strikesAt(rung, 0, 8).find(s => s.id === 't')?.freq ?? 0
    }
    expect(freq(lowestOf(2) - 0.02, 2)).toBeLessThan(freq(LOWEST - 0.02, 2))
    expect(freq(lowestOf(4) - 0.02, 4)).toBeGreaterThan(50)
  })
})

describe('where a hook catches', () => {
  test('on the branches, near them too, not in the air and not on the trunk', () => {
    expect(branchAt(0.5, 0.5)).toEqual({ x: 0.5, y: 0.5 })
    expect(branchAt(0.02, 0.2)).toBeNull()
    expect(branchAt(0.5, 0.95)).toBeNull()
    expect(branchAt(0.5, -0.4)).toBeNull()
    const [left] = edgeAt(0.5)
    expect(branchAt(left - 0.03, 0.5)?.x).toBeGreaterThan(left)
  })

  test('hung by a click twenty times, no two are on one spot and all are on the tree', () => {
    const spots: { x: number; y: number }[] = []
    for (let i = 0; i < 20; i++) spots.push(freeSpot(spots))
    for (const [i, a] of spots.entries()) {
      expect(branchAt(a.x, a.y)).not.toBeNull()
      for (const b of spots.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(0.06)
    }
  })
})

describe('the riddles', () => {
  const both = ['en', 'ru'] as const

  test('one for each of their decorations, in the order they open', () => {
    expect(RIDDLES.map(r => r.toy)).toEqual([...RIDDLE_TOYS])
    expect(RIDDLES.length).toBeGreaterThanOrEqual(12)
  })

  test('each answer is taken in both languages, with capitals and marks, and so is each one to pick', () => {
    for (const r of RIDDLES) {
      for (const a of r.answers) expect([a, judge(r, `  ${a.toUpperCase()}! `)]).toEqual([a, 'right'])
      for (const lang of both) {
        const pick = say(lang)(`tree.r.${r.toy}.pick`)
        expect([pick, judge(r, pick)]).toEqual([pick, 'right'])
      }
      for (const n of r.near ?? []) expect([n, judge(r, n)]).toEqual([n, 'near'])
    }
  })

  test('a slip of the finger is forgiven, ё is е, another word is not', () => {
    const of = (toy: string) => RIDDLES.find(r => r.toy === toy) as (typeof RIDDLES)[number]
    expect(judge(of('semicolon'), 'semicolom')).toBe('right')
    expect(judge(of('semicolon'), 'точка с зопятой')).toBe('right')
    expect(judge(of('semicolon'), ';')).toBe('right')
    expect(judge(of('micro'), 'микросервесы')).toBe('right')
    expect(judge(of('duck'), 'friday')).toBe('wrong')
    expect(judge(of('undefined'), 'null')).toBe('near')
    expect(judge(of('duck'), ' ?! ')).toBe('empty')
    expect(plain('  Ёлка, ёлка! ')).toBe('елка елка')
  })

  test('no riddle takes the answer of another one', () => {
    for (const r of RIDDLES)
      for (const other of RIDDLES)
        if (r !== other)
          for (const lang of both) {
            const pick = say(lang)(`tree.r.${other.toy}.pick`)
            expect([r.toy, pick, judge(r, pick)]).not.toEqual([r.toy, pick, 'right'])
          }
  })

  test('to pick from: four, the answer among them, not always at the same place', () => {
    const places = new Set<number>()
    for (const r of RIDDLES) {
      const four = choices(r)
      expect([new Set(four).size, four.includes(r.toy)]).toEqual([4, true])
      places.add(four.indexOf(r.toy))
    }
    expect(places.size).toBe(4)
  })
})

test('every decoration has its picture and its words, in both languages', () => {
  for (const more of [undefined, true]) {
    const cells = Object.values(TOYS).flatMap(t => (t.more === more && !t.drawn ? [t.cell] : []))
    if (more) cells.push(...Object.values(MORE_CELLS))
    expect(new Set(cells).size).toBe(cells.length)
    expect(Math.max(...cells)).toBeLessThan(SHEET.cols * SHEET.rows)
  }
  // The last one is for whoever lets the dry tree stand.
  const given = [...QUESTS.flatMap(q => q.won), ...RIDDLE_TOYS, ...PACKED.flatMap((_, n) => givenBy(n)), 'cactus']
  // One flake is won, the others are only cut, the last two of them on two devices at once.
  const flakes = [...FLAKES, 'flake-4', 'flake-5']
  given.push(...flakes.filter(id => !given.includes(id)))
  expect(new Set(given).size).toBe(given.length)
  expect(Object.keys(TOYS).sort()).toEqual([...given].sort())
  const wanted = [
    ...given.flatMap(id => [`tree.toy.${id}`, `tree.toy.${id}.story`]),
    ...[...QUESTS.map(q => q.id), 'stay', ...flakes.slice(1).map(id => `cut-${id}`)].map(id => `tree.quest.${id}`),
    ...QUESTS.map(q => `tree.quest.${q.id}.note`),
    ...RIDDLES.flatMap(r => ['q', 'hint', 'yes', 'pick'].map(k => `tree.r.${r.toy}.${k}`)),
    ...RIDDLES.filter(r => r.near).map(r => `tree.r.${r.toy}.near`),
    ...PACKED.flatMap((what, n) => [
      ...['feel', 'head', 'sub'].map(k => `tree.day.${PARCEL_DAY + n}.${k}`),
      ...(typeof what === 'number' ? [`tree.post.${what}`] : []),
    ]),
  ]
  for (const lang of ['en', 'ru'] as const) expect(wanted.filter(k => !(k in TREE_STRINGS[lang]))).toEqual([])
})

test("the window's words: the same ones in both languages, with the same values, and none of them on every page", () => {
  const { en, ru } = TREE_STRINGS
  expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort())
  const values = (text: unknown) => [...new Set(String(text).match(/\{\w+\}/g) ?? [])].sort()
  for (const key of Object.keys(en)) expect([key, values(ru[key])]).toEqual([key, values(en[key])])
  for (const table of Object.values(STRINGS)) expect(Object.keys(en).filter(key => key in table)).toEqual([])
})

test('the suitcase: one on 22 December, one more each day, and who comes in March finds them all (#1495)', () => {
  const day = (m: number, d: number) => parcelsOpen(on(m > 6 ? 2026 : 2027, m, d))
  expect([day(12, 14), day(12, 21), day(12, 22), day(12, 24), day(12, 31)]).toEqual([0, 0, 1, 3, 10])
  expect([day(1, 1), day(1, 14), day(3, 2)]).toEqual([11, PARCELS, PARCELS])
  expect(PACKED).toHaveLength(PARCELS)
})

test('there is something new on every day until 14 January, and nothing of it closes (#1495)', () => {
  const things = (m: number, d: number) => {
    const at = on(m > 6 ? 2026 : 2027, m, d)
    return parcelsOpen(at) + questsOpen(at).length + riddlesOpen(at)
  }
  const days = [
    ...Array.from({ length: 8 }, (_, i) => [12, 24 + i]),
    ...Array.from({ length: 14 }, (_, i) => [1, 1 + i]),
  ]
  let was = things(12, 23)
  for (const [m = 1, d = 1] of days) {
    const n = things(m, d)
    expect([m, d, n > was]).toEqual([m, d, true])
    was = n
  }
  expect(things(3, 2)).toBe(was)
})

describe('a paper snowflake (#1495)', () => {
  test('its cuts are kept as text and read again as they were; what is no flake is still one', () => {
    const cuts = SNIPS.slice(0, 4)
    const text = flakeText(cuts)
    expect(text.length).toBeLessThanOrEqual(MAX_HOW)
    expect(flakeFrom(text)).toEqual(cuts as Cut[])
    for (const broken of [undefined, '', 'cuts', '12345', '{"a":1}', '9'.repeat(5000)])
      expect(flakeFrom(broken).length).toBeGreaterThan(0)
    // More than the file takes is not cut any more.
    const long: Cut[] = Array.from({ length: 40 }, () => Array.from({ length: 30 }, (_, i) => [i, 50] as const))
    expect(flakeText(long)).toBe('')
  })

  test('every snip leaves a flake, all of them together too, and one can be cut to pieces', () => {
    for (const s of SNIPS) expect(holds([s])).toBe(true)
    expect(holds(SNIPS)).toBe(true)
    const all: Cut = [
      [0, 0],
      [99, 0],
      [99, 99],
      [0, 99],
    ]
    expect(holds([all])).toBe(false)
  })

  test('the same flake has the same name everywhere', () => {
    const names = new Set(Array.from({ length: 200 }, (_, i) => nameOf(`2099${1000 + i}`)))
    expect(names.size).toBe(FLAKE_NAMES)
    expect(Math.max(...names)).toBe(FLAKE_NAMES - 1)
    expect(nameOf('209924943138')).toBe(nameOf('209924943138'))
  })
})

test('the fridge: it all goes in around the mustard, which stays where it is (#1495)', () => {
  const packed = new Map<string, readonly [number, number]>()
  // The picture of the dishes is a way to do it.
  for (const dish of DISHES) {
    expect([dish.id, allIn(packed), inTheWay(packed, dish, ...dish.at)]).toEqual([dish.id, false, []])
    packed.set(dish.id, dish.at)
  }
  expect(allIn(packed)).toBe(true)
  const [pot, cake] = DISHES
  if (!pot || !cake) throw new Error('No dishes')
  expect(inTheWay(new Map(), pot, MUSTARD.col - 1, MUSTARD.row - 1)).toEqual(['mustard'])
  expect(inTheWay(new Map([[cake.id, [0, 0] as const]]), pot, 1, 1)).toEqual([cake.id])
  expect(inTheWay(new Map(), pot, 3, 0)).toEqual(['wall'])
  // A dish is not in its own way.
  expect(inTheWay(new Map([[pot.id, [0, 0] as const]]), pot, 1, 0)).toEqual([])
})

describe('the snow hill (#1495)', () => {
  const heaps = HEAPS.map(h => h.y)
  const with1 = (i: number, y: number) => heaps.map((h, n) => (n === i ? y : h))

  test('as it is it ends in the stream; one heap moved, either of two, gets her to the tea', () => {
    expect(ride(heaps).end).toBe('stream')
    for (const y of [24, 27, 30]) expect([y, ride(with1(3, y)).end]).toEqual([y, 'tea'])
    for (const y of [4, 7, 10]) expect([y, ride(with1(2, y)).end]).toEqual([y, 'tea'])
  })

  test('every ride ends, on the page, within twenty seconds, and the same way twice', () => {
    let s = 7
    const random = () => {
      s = (s * 1664525 + 1013904223) % 4294967296
      return s / 4294967296
    }
    const ends = new Set<string>()
    for (let n = 0; n < 400; n++) {
      const hill = HEAPS.map(() => HEAP.min + random() * (HEAP.max - HEAP.min))
      const { path, end } = ride(hill)
      ends.add(end)
      expect(path.length > 0 && path.length <= 20 * 60).toBe(true)
      expect(path.every(p => Number.isFinite(p.x + p.y + p.angle))).toBe(true)
      expect(ride(hill).end).toBe(end)
    }
    expect(ends.size).toBeGreaterThan(2)
  })
})

describe('the music box (#1495)', () => {
  const tune = (toys: ReturnType<typeof hung>[], turn = 0) =>
    Array.from({ length: STEPS }, (_, n) => strikesAt(toys, turn, n).map(s => `${s.id} ${s.freq.toFixed(1)}`)).flat()
  const tree = ['duck', 'cat', 'bulb', 'walnut'].map((id, i) => ({ ...hung(id), x: 0.2 + i * 0.2, y: 0.3 + i * 0.15 }))

  test('each thing that hangs is heard, higher up is higher, and hung in another place it is another tune', () => {
    for (const { id } of tree) expect(tune(tree).some(s => s.startsWith(`${id} `))).toBe(true)
    expect(tune(tree)).toEqual(tune(structuredClone(tree)))
    const moved = tree.map(t => (t.id === 'bulb' ? { ...t, x: 0.35, y: 0.2 } : t))
    expect(tune(moved)).not.toEqual(tune(tree))
    const at = (y: number) => strikesAt([{ ...hung('bulb'), y }], 0, 8).find(s => s.id === 'bulb')?.freq ?? 0
    expect(at(0.1)).toBeGreaterThan(at(0.8))
    // What a newer version hung there rings as well.
    expect(tune([hung('train-from-2031')]).some(s => s.startsWith('train-from-2031 '))).toBe(true)
  })

  test('the spring slows down at its end, and is down in a minute at the most', () => {
    expect(speedOf(FULL) * TURN_S).toBe(1)
    expect(speedOf(0.2)).toBeLessThan(speedOf(2))
    let [left, s] = [FULL, 0]
    for (; left > 0; s += 0.1) left -= speedOf(left) * 0.1
    expect(s).toBeLessThan(60)
  })

  test('saved it is a sound file of that length which does not clip', () => {
    const samples = record(tree, 2)
    expect(samples.length / RATE).toBeGreaterThan(2 * TURN_S + 5 * LAST_S)
    let top = 0
    for (const v of samples) top = Math.max(top, Math.abs(v))
    expect(top > 0.1 && top <= 1).toBe(true)
    const bytes = wav(samples)
    const text = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4))
    expect([text(0), text(8), text(36), bytes.length]).toEqual(['RIFF', 'WAVE', 'data', 44 + samples.length * 2])
    const head = new DataView(bytes.buffer)
    expect([head.getUint32(4, true), head.getUint32(24, true), head.getUint32(40, true)]).toEqual([
      bytes.length - 8,
      RATE,
      samples.length * 2,
    ])
  })
})

test('a torn sheet: every point of it is in exactly one piece, however it tears (#1495)', () => {
  for (const random of [() => 0, () => 0.5, () => 0.99, Math.random]) {
    const pieces = rags(9, random).map(shape =>
      [...shape.matchAll(/(-?[\d.]+)% (-?[\d.]+)%/g)].map(([, x, y]) => [Number(x) / 100, Number(y) / 100] as const),
    )
    expect(pieces).toHaveLength(9)
    const within = (shape: (readonly [number, number])[], x: number, y: number) =>
      shape.reduce((odd, [ax, ay], i) => {
        const [bx, by] = shape[(i + 1) % shape.length] ?? [0, 0]
        return ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax ? !odd : odd
      }, false)
    let missed = 0
    for (let i = 0; i < 400; i++) {
      const [x, y] = [((i % 20) + 0.5) / 20, (Math.floor(i / 20) + 0.5) / 20]
      if (pieces.filter(p => within(p, x, y)).length !== 1) missed++
    }
    // The teeth of a tear: a point on one may be a hair to either side.
    expect(missed).toBeLessThan(12)
  }
})

describe('the tangled garland', () => {
  /** A small generator, so that a garland that fails can be looked at again. */
  const seeded = (seed: number) => {
    let s = seed
    return () => {
      s = (s * 1664525 + 1013904223) % 4294967296
      return s / 4294967296
    }
  }

  /** No crossing is possible at all: the chords of the ring part into inside and outside. */
  function flat({ bulbs, wires }: Tangle): boolean {
    const n = bulbs.length
    const ring = new Set(Array.from({ length: n }, (_, i) => [i, (i + 1) % n].sort((a, b) => a - b).join()))
    const chords = wires.filter(w => !ring.has([...w].sort((a, b) => a - b).join()))
    const meet = (a: Wire, b: Wire) => {
      const [lo, hi] = [Math.min(...a), Math.max(...a)]
      const inside = (x: number) => x > lo && x < hi
      return !b.some(x => a.includes(x)) && inside(b[0]) !== inside(b[1])
    }
    const side = new Map<number, number>()
    for (let i = 0; i < chords.length; i++) {
      if (side.has(i)) continue
      side.set(i, 0)
      const queue = [i]
      for (let k = queue.pop(); k !== undefined; k = queue.pop())
        for (let j = 0; j < chords.length; j++) {
          if (j === k || !meet(chords[k] as Wire, chords[j] as Wire)) continue
          if (!side.has(j)) {
            side.set(j, 1 - (side.get(k) ?? 0))
            queue.push(j)
          } else if (side.get(j) === side.get(k)) return false
        }
    }
    return true
  }

  test('always something to untangle, and always a way to', () => {
    for (let level = 0; level < LEVELS.length; level++)
      for (let seed = 1; seed <= 40; seed++) {
        const t = tangle(level, seeded(seed))
        expect([level, seed, t.bulbs.length, crossings(t).count > 2, flat(t)]).toEqual([
          level,
          seed,
          LEVELS[level]?.bulbs ?? 0,
          true,
          true,
        ])
        for (const b of t.bulbs) expect(b.x >= 0 && b.x <= 1 && b.y >= 0 && b.y <= 1).toBe(true)
      }
  })

  test('a heap of bulbs, or a row of them along the edge, is a squash and not a merge', () => {
    const { wires } = tangle(0, seeded(3))
    const laid = (at: (i: number) => { x: number; y: number }): Tangle => ({
      bulbs: wires.slice(0, 7).map((_, i) => at(i)),
      wires,
    })
    const heap = laid(i => ({ x: 0.5 + i * 0.002, y: 0.5 }))
    const row = laid(i => ({ x: 0.03, y: 0.05 + i * 0.12 }))
    for (const cheat of [heap, row])
      expect([crossings(cheat).count, squashed(cheat, 700, 520).length > 3]).toEqual([0, true])
    // Where a garland starts nothing is heaped, on a phone's field either.
    for (let level = 0; level < LEVELS.length; level++)
      for (let seed = 1; seed <= 40; seed++) {
        const { bulbs } = tangle(level, seeded(seed))
        expect([level, seed, squashed({ bulbs, wires: [] }, 358, 420)]).toEqual([level, seed, []])
      }
    const apart = laid(i => ({ x: 0.5 + Math.cos(i) * 0.4, y: 0.5 + Math.sin(i) * 0.4 }))
    expect(squashed({ bulbs: apart.bulbs, wires: [] }, 700, 520)).toEqual([])
  })

  test('wires that share a bulb do not cross, the two of an X do', () => {
    const bulbs = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
      { x: 1, y: 0 },
    ]
    expect(crossings({ bulbs, wires: [[0, 1], [2, 3]] }).count).toBe(1) // biome-ignore format: one line
    expect(crossings({ bulbs, wires: [[0, 1], [1, 2]] }).count).toBe(0) // biome-ignore format: one line
  })
})

describe('swinging', () => {
  const run = (s: ReturnType<typeof swing>, seconds: number, vx = 0, weight = 1) => {
    let most = 0
    for (let t = 0; t < seconds; t += 1 / 60) {
      stepSwing(s, 1 / 60, vx, weight)
      most = Math.max(most, Math.abs(s.angle))
    }
    return most
  }

  test("it takes the hand's speed, swings past the middle and comes to rest", () => {
    const s = swing()
    run(s, 0.3, 900)
    const held = s.angle
    expect(Math.abs(held)).toBeGreaterThan(5)
    const signs = new Set<number>()
    for (let t = 0; t < 1.6; t += 1 / 60) {
      stepSwing(s, 1 / 60, 0, 1)
      signs.add(Math.sign(Math.round(s.angle)))
    }
    expect(signs.has(1) && signs.has(-1)).toBe(true)
    run(s, 8)
    expect(atRest(s)).toBe(true)
  })

  test('never over the branch, however fast the hand', () => {
    expect(run(swing(), 2, 20_000)).toBeLessThan(90)
    // Shaken to and fro in time with it.
    const s = swing()
    let most = 0
    for (let k = 0; k < 12; k++) most = Math.max(most, run(s, 0.55, k % 2 ? 20_000 : -20_000))
    expect(most).toBeLessThan(90)
  })

  test('the heavy one presses its own place most, its neighbours less, the far side not at all', () => {
    const down = (x: number, y = 0.5) => sagAt([{ x: 0.3, y: 0.5, by: 0.05 }], x, y).y
    expect(down(0.3)).toBeCloseTo(0.05, 5)
    expect(down(0.3)).toBeGreaterThan(down(0.42))
    expect(down(0.42)).toBeGreaterThan(down(0.55))
    expect(down(0.9)).toBeLessThan(0.0001)
    // The branch gives way, not the tree over it.
    expect(down(0.3, 0.4)).toBeLessThan(down(0.3, 0.6))
    // A neighbour slides towards it.
    expect(sagAt([{ x: 0.3, y: 0.5, by: 0.05 }], 0.4, 0.5).x).toBeLessThan(0)
  })
})

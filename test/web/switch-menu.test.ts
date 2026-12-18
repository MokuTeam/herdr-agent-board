// The move to the other agent from a card's menu (#1119, models/menu-model.ts cardMenu with
// models/switch.ts, and models/board-menus.ts): offered on Claude Code and agy cards where the other
// agent is on their computer, gray with the move's own refusal; a card a move holds grays what types
// into its pane, ends or moves it, with the service's words, and offers Give up while the move is
// kept. Other agents' cards, a board without the other agent, a read-only or stale board and a
// node's own page: the menu as it was.
import { describe, expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import { MOVING_REFUSED, switchBlock } from '../../src/core/switch-block.ts'
import { TURN_RESUME_KIND } from '../../src/core/turn-resume.ts'
import type { Item } from '../../src/core/types.ts'
import { type BoardMenuDeps, menuFor } from '../../web/src/models/board-menus.ts'
import { ALL_LANES } from '../../web/src/models/lane-picks.ts'
import { cardMenu, type MenuEntry, type MenuItem, shareReasons } from '../../web/src/models/menu-model.ts'
import { heldFor, switchTargetsOf } from '../../web/src/models/switch.ts'
import { item } from './support/board.tsx'
import { FakeWorld } from './support/fake-dom.ts'
import { parseHtml } from './support/markup.ts'

const t = translator('en')
const ru = translator('ru')
const isItem = (i: MenuEntry): i is MenuItem => !i.separator
const real = (items: readonly MenuEntry[] | null | undefined): MenuItem[] => (items ?? []).filter(isItem)
const find = (items: readonly MenuEntry[] | null | undefined, id: string) => real(items).find(i => i.id === id)
const ids = (items: readonly MenuEntry[] | null | undefined) => real(items).map(i => i.id)

const ctx = { t, canMutate: true, canEdit: true, categories: [], column: 'idle', category: 'acme' }
const BOTH = { agy: true, claude: true } as const
const NAME = 'Счёт 50% x'
const claude = {
  key: '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b',
  session: '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b',
  agent: 'claude',
  pane: 'w1:p1',
  cwd: 'C:\\Work\\Проект 50%',
  status: 'idle',
  auto: 'idle',
  name: NAME,
}
const agy = {
  ...claude,
  key: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
  session: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
  agent: 'agy',
}

describe("a card's menu", () => {
  test('a Claude Code card offers the move to agy, an agy card the move to Claude, right after Continue in another agent', () => {
    const m = cardMenu(claude, { ...ctx, switchTo: { agy: true } })
    const sw = find(m, 'switch')
    expect([sw?.label, sw?.disabled, sw?.reason]).toEqual(['Switch to agy…', undefined, undefined])
    expect(ids(m).indexOf('switch')).toBe(ids(m).indexOf('handoff') + 1)
    expect(find(cardMenu(agy, { ...ctx, switchTo: { claude: true } }), 'switch')?.label).toBe('Switch to Claude…')
    // A card with no agent named runs Claude Code.
    expect(find(cardMenu({ ...claude, agent: undefined }, { ...ctx, switchTo: BOTH }), 'switch')?.label).toBe(
      'Switch to agy…',
    )
    expect(find(cardMenu(claude, { ...ctx, t: ru, switchTo: BOTH }), 'switch')?.label).toBe('Перенести в agy…')
    // Moved: the card offers the move back (there is no undo).
    const moved = { ...agy, switchEnd: { ok: true, to: 'agy', at: 1, lines: ['Moved'] } } as const
    const back = find(cardMenu(moved, { ...ctx, switchTo: BOTH }), 'switch')
    expect([back?.label, back?.disabled]).toEqual(['Switch to Claude…', undefined])
    expect(find(cardMenu(agy, { ...ctx, t: ru, switchTo: BOTH }), 'switch')?.label).toBe('Перенести в Claude…')
  })

  test('no other agent on its computer, another agent’s card, a read-only or stale board, a MokuPilot call: the menu as it was', () => {
    expect(cardMenu(claude, { ...ctx, switchTo: { claude: true } })).toEqual(cardMenu(claude, ctx))
    expect(cardMenu(agy, { ...ctx, switchTo: { agy: true } })).toEqual(cardMenu(agy, ctx))
    expect(cardMenu(claude, { ...ctx, switchTo: {} })).toEqual(cardMenu(claude, ctx))
    for (const agent of ['pi', 'codex', 'opencode', 'gemini'])
      expect([agent, cardMenu({ ...claude, agent }, { ...ctx, switchTo: BOTH })]).toEqual([
        agent,
        cardMenu({ ...claude, agent }, ctx),
      ])
    for (const canEdit of [true, false])
      for (const it of [claude, agy])
        expect(cardMenu(it, { ...ctx, canMutate: false, canEdit, switchTo: BOTH })).toEqual(
          cardMenu(it, { ...ctx, canMutate: false, canEdit }),
        )
    const call = { ...claude, pane: null, call: { id: 'c1' } }
    expect(cardMenu(call, { ...ctx, switchTo: BOTH })).toEqual(cardMenu(call, ctx))
  })

  test('handoff and switch explain how to leave the agy quota menu', () => {
    const lostAccess = { kind: 'limit', source: 'agy-quota', agyPicker: true, at: 1, resetsAt: 2 } as const
    for (const tr of [t, ru]) {
      const reason = tr('access.agyPicker')
      expect(reason).toMatch(/^(Refused|Отказ).*agy.*Esc.*board sleep/)
      for (const status of ['working', 'blocked']) {
        const menu = cardMenu({ ...agy, status, lostAccess }, { ...ctx, t: tr, switchTo: BOTH })
        for (const id of ['handoff', 'switch']) expect(find(menu, id)).toMatchObject({ disabled: true, reason })
        const ordinary = cardMenu({ ...agy, status }, { ...ctx, t: tr, switchTo: BOTH })
        expect(find(ordinary, 'handoff')?.reason).toBe(
          tr(status === 'blocked' ? 'handoff.err.dialog' : 'handoff.err.working'),
        )
      }
    }
  })

  test('gray with the reason the move refuses with: mid-turn, a dialog, helpers, no session id', () => {
    for (const [fields, key] of [
      [{ status: 'working' }, 'switch.err.working'],
      [{ status: 'blocked' }, 'switch.err.dialog'],
      [{ helpers: { running: 1 } }, 'switch.err.helpers'],
      [{ helpers: { workflows: 2 } }, 'switch.err.helpers'],
      [{ session: null }, 'switch.err.noSession'],
    ] as const) {
      const it = { ...claude, ...fields }
      expect(switchBlock(it, { agent: 'agy' })).toBe(key)
      const sw = find(cardMenu(it, { ...ctx, switchTo: BOTH }), 'switch')
      expect([key, sw?.disabled, sw?.reason]).toEqual([key, true, t(key, { name: NAME, agent: 'claude' })])
    }
    // An agy card names its own agent; in Russian too.
    const ru1 = find(cardMenu({ ...agy, status: 'working' }, { ...ctx, t: ru, switchTo: BOTH }), 'switch')
    expect(ru1?.reason).toBe(ru('switch.err.working', { name: NAME, agent: 'agy' }))
    // A node's card on an offline node: the node's reason, as for the rest of what goes there.
    const away = find(
      cardMenu(claude, { ...ctx, switchTo: BOTH, device: { title: 's1', why: 's1 is offline' } }),
      'switch',
    )
    expect([away?.disabled, away?.reason]).toEqual([true, 's1 is offline'])
  })

  test('a sleeping card (#1129): offered, in its pane or in none (wake closed it); wake off is the service’s refusal, at run time', () => {
    for (const pane of ['w1:p1', null]) {
      const it = { ...claude, pane, sleeping: true, status: 'sleeping' }
      expect(switchBlock(it, { agent: 'agy' })).toBe('')
      const sw = find(cardMenu(it, { ...ctx, switchTo: BOTH }), 'switch')
      expect([pane, sw?.label, sw?.disabled, sw?.reason]).toEqual([pane, 'Switch to agy…', undefined, undefined])
    }
    const a = find(
      cardMenu({ ...agy, sleeping: true, status: 'sleeping' }, { ...ctx, t: ru, switchTo: BOTH }),
      'switch',
    )
    expect([a?.label, a?.disabled]).toEqual(['Перенести в Claude…', undefined])
    // Awake in no pane: nowhere to move it, as before.
    expect(switchBlock({ ...claude, pane: null }, { agent: 'agy' })).toBe('switch.err.noPane')
  })

  test('moved, its move waiting for wake to forget the old session (#1129): what goes into its pane is free, as the service lets it; Switch gray with the service’s refusal; Give up there', () => {
    const why = t('switch.wakeUnforgotten', { name: NAME, target: 'agy', why: 'wake is busy' })
    const how = 'board switch 0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b --give-up'
    const mark = { to: 'agy', phase: 'committing', at: 1, kept: { why, how } } as const
    const waits = { ...agy, switching: { ...mark, waitsForWake: true } } as const
    const m = cardMenu(waits, { ...ctx, switchTo: BOTH, archiveWhy: '' })
    for (const id of ['write', 'sleep', 'restart', 'handoff', 'archive'])
      expect([id, find(m, id)?.disabled, find(m, id)?.reason]).toEqual([id, undefined, undefined])
    const sw = find(m, 'switch')
    expect([sw?.disabled, sw?.reason]).toEqual([true, t('switch.err.kept', { why, how })])
    expect([find(m, 'giveUp')?.label, find(m, 'giveUp')?.disabled]).toEqual(['Give up the move', undefined])
    expect(find(find(m, 'copy')?.submenu, 'copy:giveUp')?.label).toBe('Command that gives the move up')
    // The same move with no flag: held as any kept move.
    const kept = cardMenu({ ...agy, switching: mark }, { ...ctx, switchTo: BOTH, archiveWhy: '' })
    expect([find(kept, 'write')?.disabled, find(kept, 'write')?.reason]).toEqual([true, t('switch.kept', { why, how })])
  })

  test('an entry of the schedule that acts on the session holds the move back, in the service’s words, after its own rules', () => {
    for (const kind of [TURN_RESUME_KIND, 'restart', 'sleep']) {
      const due = [{ id: 'e1', key: claude.key, kind, text: '', next: 1 }]
      const sw = find(cardMenu(claude, { ...ctx, switchTo: BOTH, schedules: due }), 'switch')
      expect([kind, sw?.disabled, sw?.reason]).toEqual([
        kind,
        true,
        t('switch.err.scheduled', { name: NAME, agent: 'claude', kind, id: 'e1' }),
      ])
    }
    // Another card's entry, or one that does not act on the session: the move as before.
    const other = [
      { id: 'e2', key: agy.key, kind: 'restart' },
      { id: 'e3', key: claude.key, kind: 'reminder' },
    ]
    expect(find(cardMenu(claude, { ...ctx, switchTo: BOTH, schedules: other }), 'switch')?.disabled).toBeUndefined()
    // The card's own rules first, as the service asks them.
    const busy = cardMenu(
      { ...claude, status: 'working' },
      { ...ctx, switchTo: BOTH, schedules: [{ id: 'e1', key: claude.key, kind: 'sleep' }] },
    )
    expect(find(busy, 'switch')?.reason).toBe(t('switch.err.working', { name: NAME, agent: 'claude' }))
  })

  test('what waits while a move holds the card is the service’s own list (core/switch-block.ts MOVING_REFUSED)', () => {
    const held = t('switch.moving', { name: NAME })
    for (const action of MOVING_REFUSED) expect([action, heldFor(action, held)]).toEqual([action, held])
    for (const action of ['focus', 'rename', 'card', 'fork', 'mokupilot'])
      expect([action, heldFor(action, held)]).toEqual([action, ''])
    expect(heldFor('message', '')).toBe('')
  })

  test('a card a move holds: what types into its pane, ends or moves it is gray with the service’s words, said once', () => {
    const moving = { ...claude, switching: { to: 'agy', phase: 'exiting', at: 1 } } as const
    const two = [
      { id: 'default', title: 'Personal', color: '#007AFF' },
      { id: 'work', title: 'Work', color: '#FF9500' },
    ]
    const m = cardMenu(moving, { ...ctx, switchTo: BOTH, profiles: two, profile: 'default', archiveWhy: '' })
    const words = t('switch.moving', { name: NAME })
    const held = ['write', 'sleep', 'restart', 'handoff', 'switch', 'profile', 'archive']
    for (const id of held) expect([id, find(m, id)?.disabled, find(m, id)?.reason]).toEqual([id, true, words])
    expect(find(m, 'profile')?.submenu).toBeNull()
    for (const id of ['open', 'rename', 'category', 'status', 'copy'])
      expect([id, find(m, id)?.disabled]).toEqual([id, undefined])
    expect(shareReasons(m).note).toBe(words)
    expect(find(m, 'giveUp')).toBeUndefined()
    // Asleep while it moves: its Wake waits too.
    const asleep = cardMenu({ ...moving, sleeping: true, status: 'sleeping' }, ctx)
    expect([find(asleep, 'wake')?.disabled, find(asleep, 'wake')?.reason]).toEqual([true, words])
  })

  test('a kept move: Give up, and the command to copy when the board names one; none named, Give up all the same', () => {
    const why = 'The card did not follow'
    const how = 'board switch 0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b --give-up'
    const kept = {
      ...claude,
      pane: null,
      switching: { to: 'agy', phase: 'committing', at: 1, kept: { why, how } },
    } as const
    const m = cardMenu(kept, { ...ctx, switchTo: BOTH })
    expect([find(m, 'giveUp')?.label, find(m, 'giveUp')?.disabled]).toEqual(['Give up the move', undefined])
    expect(find(find(m, 'copy')?.submenu, 'copy:giveUp')?.label).toBe('Command that gives the move up')
    expect(shareReasons(m).note).toBe(t('switch.kept', { why, how }))
    expect(find(cardMenu(kept, { ...ctx, canMutate: false }), 'giveUp')?.disabled).toBe(true)
    // A kept move whose board names no command (review point 1): why alone; Give up still there.
    const bare = { ...kept, switching: { ...kept.switching, kept: { why } } }
    const b = cardMenu(bare, ctx)
    expect(find(b, 'giveUp')?.label).toBe('Give up the move')
    expect(find(find(b, 'copy')?.submenu, 'copy:giveUp')).toBeUndefined()
    expect(shareReasons(b).note).toBe(why)
    // Given up from this page, until the refresh lands (review point 6): no Give up, nothing held by it.
    const after = cardMenu(kept, { ...ctx, gaveUp: true })
    expect([find(after, 'giveUp'), find(find(after, 'copy')?.submenu, 'copy:giveUp')]).toEqual([undefined, undefined])
    expect(shareReasons(after).note).not.toBe(t('switch.kept', { why, how }))
    // A move under way is not given up from the menu: it ends by itself.
    expect(
      find(cardMenu({ ...claude, switching: { to: 'agy', phase: 'asleep', at: 1 } }, ctx), 'giveUp'),
    ).toBeUndefined()
  })
})

describe('where a card can move (models/switch.ts switchTargetsOf)', () => {
  test("the board's own; a node's card, its device's row; a node's own page, none", () => {
    expect(switchTargetsOf({}, { switchTo: { agy: true } })).toEqual({ agy: true })
    const devices: { id: string; switchTo?: { claude: true } }[] = [
      { id: 'server-1', switchTo: { claude: true } },
      { id: 'server-2' },
    ]
    expect(switchTargetsOf({ device: 'server-1' }, { switchTo: { agy: true }, devices })).toEqual({ claude: true })
    expect(switchTargetsOf({ device: 'server-2' }, { switchTo: { agy: true }, devices })).toBeUndefined()
    expect(switchTargetsOf({ device: 'gone' }, { switchTo: { agy: true }, devices })).toBeUndefined()
    expect(switchTargetsOf({}, { switchTo: BOTH, nodeMaster: { name: 'Office' } })).toBeUndefined()
    expect(switchTargetsOf({}, { devices })).toBeUndefined()
    expect(switchTargetsOf({}, null)).toBeUndefined()
  })
})

describe('what the picks do (models/board-menus.ts)', () => {
  const PAGE = `<section class="lane" data-cat="acme"><article class="card" data-key="a" id="card-a"><span class="name">a</span></article>
    <article class="card" data-key="b" id="card-b"><span class="name">b</span></article></section>
    <aside class="sheet" id="sheet"><header class="sheet-head"><h2 id="sheet-name" tabindex="0">b</h2></header></aside>`
  const how = 'board switch a --give-up'
  const items: Item[] = [
    item({ key: 'a', agent: 'claude', session: 'a', category: 'acme' }),
    item({
      key: 'b',
      agent: 'agy',
      session: 'b',
      pane: null,
      category: 'acme',
      switching: { to: 'claude', phase: 'committing', at: 1, kept: { why: 'kept', how } },
    }),
  ]

  function page(
    data: { switchTo?: { agy?: true; claude?: true }; nodeMaster?: unknown },
    gaveUp = false,
    open: string | null = null,
  ) {
    const world = new FakeWorld({ viewport: { w: 1000, h: 800 } })
    world.install()
    for (const node of parseHtml(PAGE)) if (node.kind === 'element') world.mount(node)
    const log: unknown[][] = []
    const deps: BoardMenuDeps = {
      t: () => t,
      canMutate: () => true,
      canEdit: () => true,
      item: key => items.find(i => i.key === key),
      column: () => 'idle',
      category: i => i.category,
      state: () => ({
        open,
        filter: ALL_LANES,
        sleepers: true,
        data: { categories: [{ id: 'acme', title: 'Acme', color: '', configured: true }], ...data },
      }),
      gaveUp: () => gaveUp,
      launch: null,
      tidyCount: () => 0,
      // Every action notes its name and what it was given.
      do: new Proxy({} as BoardMenuDeps['do'], {
        get: (_, name) => (key: unknown, arg: unknown) => void log.push([String(name), key, arg]),
      }),
    }
    const el = (id: string) => world.document.querySelector(`#${id}`)
    return { world, deps, log, el }
  }

  test('Switch opens the window from the card; Give up and its command go by the card’s key', () => {
    const { world, deps, log, el } = page({ switchTo: BOTH })
    try {
      const a = menuFor(el('card-a'), { x: 10, y: 10 }, deps)
      expect(find(a?.items, 'switch')?.label).toBe('Switch to agy…')
      a?.pick('switch')
      const b = menuFor(el('card-b'), { x: 10, y: 10 }, deps)
      b?.pick('giveUp')
      b?.pick('copy:giveUp')
      expect(log.map(([name, key, arg]) => [name, key, name === 'switchAgent' ? arg === el('card-a') : arg])).toEqual([
        ['switchAgent', 'a', true],
        ['giveUpMove', 'b', undefined],
        ['copy', how, 'Copied'],
      ])
    } finally {
      world.uninstall()
    }
  })

  test('Give up only in a menu opened from the card, whose button it arms; from the sheet none, its command still to copy', () => {
    const at = { x: 10, y: 10 }
    const kept = page({ switchTo: BOTH }, false, 'b')
    try {
      const fromCard = menuFor(kept.el('card-b'), at, kept.deps)?.items
      const fromSheet = menuFor(kept.el('sheet-name'), at, kept.deps)?.items
      expect(find(fromCard, 'giveUp')?.label).toBe('Give up the move')
      expect(find(fromSheet, 'giveUp')).toBeUndefined()
      for (const items of [fromCard, fromSheet])
        expect(find(find(items, 'copy')?.submenu, 'copy:giveUp')?.label).toBe('Command that gives the move up')
      // Nothing else differs between the two.
      expect(fromSheet).toEqual(fromCard?.filter(i => !('id' in i) || i.id !== 'giveUp'))
    } finally {
      kept.world.uninstall()
    }
    // A card with no kept move: the same menu from either place, with no Give up.
    const free = page({ switchTo: BOTH }, false, 'a')
    try {
      const fromCard = menuFor(free.el('card-a'), at, free.deps)?.items
      expect(find(fromCard, 'giveUp')).toBeUndefined()
      expect(menuFor(free.el('sheet-name'), at, free.deps)?.items).toEqual(fromCard)
    } finally {
      free.world.uninstall()
    }
  })

  test("given up from this page: no Give up until the board drops the move; a node's own page: no Switch, no Give up", () => {
    const given = page({ switchTo: BOTH }, true)
    try {
      expect(find(menuFor(given.el('card-b'), { x: 10, y: 10 }, given.deps)?.items, 'giveUp')).toBeUndefined()
    } finally {
      given.world.uninstall()
    }
    const node = page({ switchTo: BOTH, nodeMaster: { name: 'Office' } })
    try {
      expect(find(menuFor(node.el('card-a'), { x: 10, y: 10 }, node.deps)?.items, 'switch')).toBeUndefined()
      // Its kept move is given up through the master alone (the route refuses it here): no Give up,
      // its command still to copy.
      const kept = menuFor(node.el('card-b'), { x: 10, y: 10 }, node.deps)?.items
      expect(find(kept, 'giveUp')).toBeUndefined()
      expect(find(find(kept, 'copy')?.submenu, 'copy:giveUp')?.label).toBe('Command that gives the move up')
      // The card's menu there is the one with no switchTo at all.
      const none = page({})
      try {
        expect(menuFor(node.el('card-a'), { x: 10, y: 10 }, node.deps)?.items).toEqual(
          menuFor(none.el('card-a'), { x: 10, y: 10 }, none.deps)?.items,
        )
      } finally {
        none.world.uninstall()
      }
    } finally {
      node.world.uninstall()
    }
  })
})

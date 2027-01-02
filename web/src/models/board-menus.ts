// Which menu a right click, a long press or the menu key opens on the board, and what its items
// do. Cards, lanes, the board's empty space, the open session's head, starting sessions and
// file chips get the board's own menu; fields, selected text and links keep the browser's, and
// Shift+right click always gives the browser's (copy, paste, the inspector).
//
// The pure part of the old page's board-menus.js: what is under the pointer
// or the focus and the menu for it, with the board handed in. The listeners that open it are the
// page's (hooks/useContextMenus.ts).

import { manualArchiveBlock } from '../../../src/core/archive.ts'
import { itemProfile, shownProfiles } from '../../../src/core/item-profile.ts'
import { parseNodeKey } from '../../../src/core/node-key.ts'
import type { BoardDevice, SwitchTargets } from '../../../src/core/payload.ts'
import type { ScheduleEntry } from '../../../src/core/schedule-rules.ts'
import { splitLane } from '../../../src/core/sub-lanes.ts'
import type { Item, LaunchView, Translator } from '../../../src/core/types.ts'
import { deviceTitle, nodeLook, nodeOffline, reachable } from './devices.ts'
import type { LanePicks } from './lane-picks.ts'
import {
  boardMenu,
  cardMenu,
  chipMenu,
  columnMenu,
  laneMenu,
  launchMenu,
  type MenuCategory,
  type MenuContext,
  type MenuEntry,
  type MenuItem,
  type MenuProfile,
  type Point,
  wantsNativeMenu,
} from './menu-model.ts'
import { deskPage, remotePage } from './remote-page.ts'
import { sessionHref } from './session-links.ts'
import { itemAgyFork } from './sheet.ts'
import { switchTargetsOf } from './switch.ts'

export const LONG_PRESS_MS = 480
export const SLOP = 9 // px a finger may wander before a long press becomes a scroll

/** A rectangle around a point, for what grows out of a place that is no element (a lane, the board). */
export interface PointRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

/** What a dialog opened from a menu grows out of: the card, else where the menu was opened. */
export type MenuOrigin = Element | PointRect

export const pointRect = (x: number, y: number): PointRect => ({
  left: x - 12,
  top: y - 12,
  right: x + 12,
  bottom: y + 12,
  width: 24,
  height: 24,
})

/** Where a session started from a menu goes: a lane, a new workspace, by a session, in a folder. */
export interface MenuLaunchContext {
  category?: string
  newWorkspace?: boolean
  item?: Item
  cwd?: string
}

/** What the menus' items do (the old page's `board.do`). */
export interface BoardMenuActions {
  open(key: string, from: MenuOrigin): unknown
  focus(key: string, from: MenuOrigin): unknown
  write(key: string, from: MenuOrigin): unknown
  wake(key: string, from: MenuOrigin): unknown
  sleep(key: string, from: MenuOrigin): unknown
  /** Claude exits and resumes in its pane once the session is free (a schedule entry, the server's). */
  restart(key: string, from: MenuOrigin): unknown
  dismiss(key: string, from: MenuOrigin): unknown
  /** Into the favorites, or out of them. */
  favorite(key: string, from: MenuOrigin): unknown
  projectMaster?(key: string, from: MenuOrigin): unknown
  /** "This model is fine here" (#429): its card's warning goes until it runs on another family. */
  modelOk?(key: string, from: MenuOrigin): unknown
  clear(key: string, from: MenuOrigin): unknown
  changes(key: string, from: MenuOrigin): unknown
  history(key: string, from: MenuOrigin): unknown
  /** The terminal window of the session (hooks/useTerminal.ts). */
  terminal(key: string, from: MenuOrigin): unknown
  /** The browser viewer window of the session (hooks/useBrowserView.ts). */
  browser?(key: string, from: MenuOrigin): unknown
  /** A MokuPilot call whose agent is a fork of the session. */
  mokupilot(key: string, from: MenuOrigin): unknown
  /** A fork of the session in a new tab: its window (hooks/useFork.ts). */
  fork(key: string, from: MenuOrigin): unknown
  /** Continue the session in another agent or profile (#634). */
  handoff?(key: string, from: MenuOrigin): unknown
  /** Move the session to the other agent in its own pane (#1119): its window (hooks/useSwitch.ts). */
  switchAgent?(key: string, from: MenuOrigin): unknown
  /** Give up its move kept as it is (#1119), by the move's record. */
  giveUpMove?(key: string): unknown
  /** Off the board until Return: its tab closes, Claude keeps the conversation (hooks/useArchive.ts). */
  archive(key: string, from: MenuOrigin): unknown
  /** To the Claude profile `id`, keeping its conversation (#256, models/profile-move.ts). */
  profile(key: string, id: string): unknown
  /** To the device `id` (titled `title`), keeping its conversation (#616, models/device-move.ts). */
  device?(key: string, id: string, title: string): unknown
  /** The lane's sessions `keys` to the profile `id`; `usual`: it becomes the lane's usual profile too. */
  laneProfile(lane: MenuCategory, id: string, keys: readonly string[], usual: boolean): unknown
  /** The sleeping sessions in "Idle" asleep `days` days or more to the archive: in lane `lane`, or in the lanes on show. */
  tidy(days: number, lane: string | null): unknown
  /** The archive's panel. */
  archiveOpen(): unknown
  /** Rename where the name is (`name`: the card's name or the sheet's head). */
  rename(key: string, name: Element | null): unknown
  /** Rename its herdr workspace where that name is (`name`: in the sheet's head; null from a card). */
  renameWorkspace(key: string, name: Element | null): unknown
  /** To a lane and/or column; `sub`: a sub-lane of that lane (#1251). */
  move(key: string, to: { cat?: string; column?: string; sub?: string }): unknown
  newSession(ctx: MenuLaunchContext, from: MenuOrigin): unknown
  /** The categories panel, at a lane; `part` 'subs': at its sub-lanes (#1251). */
  cats(id?: string, part?: 'subs'): unknown
  /** That lane alone on show ('all': every lane). */
  filter(id: string): unknown
  alwaysShow(id: string, on: boolean): unknown
  sleepers(): unknown
  search(): unknown
  copy(text: string | null | undefined, done: string): unknown
  /** Resolve a thread attachment after a menu item is selected. */
  resolveAttachment?(chip: HTMLElement): Promise<string | null>
  openPath(path: string, how: 'open' | 'reveal', key?: string): unknown
  look(target: { path: string; line: number | null; key?: string }, el: Element): unknown
  focusLaunch(id: string): unknown
}

/** The sessions on their way, and what their menu does that is the launch window's. */
export interface LaunchMenus {
  placeholders(): readonly { launch: LaunchView }[]
  trust(id: string): unknown
  closeTab(id: string): unknown
  retry(l: LaunchView, el: Element): unknown
  dismiss(id: string): unknown
}

/** What the page knows and can do (the old page's `board`, app.js). */
export interface BoardMenuDeps {
  t(): Translator
  canMutate(): boolean
  canEdit(): boolean
  item(key: string): Item | undefined
  /** The column a card shows in now (with the user's move). */
  column(it: Item): string
  /** The lane a card is in now (with the user's move). */
  category(it: Item): string
  /** Its sub-lane in that lane now (#1251, with the user's move), '' for the lane itself. */
  subLane?: ((it: Item) => string) | undefined
  state(): {
    open: string | null
    /** The lanes picked (models/lane-picks.ts). */
    filter: LanePicks
    sleepers: boolean
    data: {
      categories: readonly MenuCategory[]
      terminal?: boolean | undefined
      browserView?: boolean | undefined
      mokupilot?: boolean | undefined
      fork?: boolean | undefined
      codexFork?: boolean | undefined
      agyFork?: boolean | undefined
      /** The schedule: a restart of a session on its way grays its Restart. */
      schedules?: readonly ScheduleEntry[] | undefined
      /** The Claude profiles (a board before them sent none). */
      profiles?: readonly (MenuProfile & { hidden: boolean })[] | undefined
      /** A master's devices (#502); absent on every other board. */
      devices?: readonly BoardDevice[] | undefined
      /** Where board switch can move a session on this computer (#1119); absent when nowhere. */
      switchTo?: SwitchTargets | undefined
      /** A node's own page (#744): its sessions move only through its master. */
      panePins?: Record<string, string> | undefined
      shareOrigin?: string | undefined
      nodeMaster?: unknown
      /** Sub-lanes are on (#1251). */
      subLanes?: boolean | undefined
    }
  }
  /** A card's kept move was given up from this page and the board has not dropped it yet (#1119). */
  gaveUp?: ((key: string) => boolean) | undefined
  /** The board's sessions, for a lane's: those its menu moves to another profile. */
  items?: (() => readonly Item[]) | undefined
  /** The open menu's items again: a check in it turned on or off (components/menu/menu-engine.ts update). */
  update?: ((items: MenuEntry[]) => void) | undefined
  /** Sessions on their way (the launch window); none: their cards get no menu. */
  launch?: LaunchMenus | null | undefined
  /** Sleeping sessions in "Idle" a tidy-up of `days` takes, in `lane` or the lanes on show (src/core/archive.ts tidyList). */
  tidyCount(days: number, lane: string | null): number
  do: BoardMenuActions
}

/** The menu to open: its items, its name for screen readers, and what a pick does. */
export interface BoardMenu {
  items: MenuEntry[]
  label?: string
  pick(id: string, item?: MenuItem): void
}

const isElement = (node: unknown): node is Element =>
  typeof node === 'object' && node !== null && 'closest' in node && typeof node.closest === 'function'

/** The element a target is, or the one a text node is in. */
export function elementOf(target: unknown): Element | null {
  if (isElement(target)) return target
  if (typeof target === 'object' && target !== null && 'parentElement' in target && isElement(target.parentElement))
    return target.parentElement
  return null
}

const ctxOf = (board: BoardMenuDeps): MenuContext => ({
  t: board.t(),
  canMutate: board.canMutate(),
  canEdit: board.canEdit(),
  ...(remotePage() && { remote: true }),
  ...(deskPage() && { desk: true }),
})

/** The menu for whatever is under `target`, or null when the browser's own should show. */
export function menuFor(target: unknown, at: Point, board: BoardMenuDeps): BoardMenu | null {
  const el = elementOf(target)
  if (!el) return null
  const t = board.t()
  const chip = el.closest<HTMLElement>('[data-fs="file"], [data-fs="dir"]')
  if (chip) {
    const threadFile = chip.dataset.threadFile !== undefined
    const path = threadFile ? '' : (chip.dataset.abs ?? '')
    const key = chip.dataset.key || undefined
    const remote = !!key && !!parseNodeKey(key)
    const items = chipMenu({ dir: chip.dataset.fs === 'dir', ...(remote && { remote: true }) }, ctxOf(board))
    const act = (id: string, filePath: string) => {
      if (id === 'look')
        board.do.look({ path: filePath, line: Number(chip.dataset.line) || null, ...(key && { key }) }, chip)
      else if (id === 'open' || id === 'reveal')
        key ? board.do.openPath(filePath, id, key) : board.do.openPath(filePath, id)
      else if (id === 'copyPath')
        board.do.copy(chip.dataset.line ? `${filePath}:${chip.dataset.line}` : filePath, t('ql.copied'))
      else if (id === 'newHere') board.do.newSession({ cwd: filePath }, chip)
    }
    return {
      items,
      label: threadFile ? (chip.textContent?.trim() ?? '') : path,
      pick: id => {
        if (!threadFile) return act(id, path)
        if (!items.some(item => 'id' in item && item.id === id && !item.disabled)) return
        return board.do.resolveAttachment?.(chip).then(filePath => {
          if (filePath) act(id, filePath)
        })
      },
    }
  }
  if (el.closest('.ql, .launch, .limits-pop, .rename, .menu')) return null
  // The head's own menu is the card's; its card fields keep the sheet's (none), as under the head.
  const head = el.closest('#sheet .sheet-head')
  if (head && !el.closest('.sheet-card')) {
    const key = board.state().open
    const it = key ? board.item(key) : undefined
    return key && it ? forCard(board, key, it, head.querySelector('#sheet-name') ?? head, at) : null
  }
  if (el.closest('.sheet')) return null
  const card = el.closest<HTMLElement>('.card[data-key]')
  if (card) {
    const key = card.dataset.key ?? ''
    if (key.startsWith('launch:')) return forLaunch(board, key.slice(7), card)
    const it = board.item(key)
    return it ? forCard(board, key, it, card, at) : null
  }
  // A column's head (the toolbar's, or a lane's own in a narrow window): "Idle" has a menu.
  const colHead = el.closest<HTMLElement>('.col-head[data-col], .col-label')
  if (colHead) {
    const col = colHead.dataset.col ?? colHead.closest<HTMLElement>('.col')?.dataset.col
    const m = forColumn(board, col, colHead.closest<HTMLElement>('.lane[data-cat]')?.dataset.cat ?? null)
    if (m) return m
  }
  const tab = el.closest<HTMLElement>('.lane-tab[data-id]')
  if (tab && tab.dataset.id !== 'all' && !tab.hasAttribute('data-group')) {
    const cat = board.state().data.categories.find(c => c.id === tab.dataset.id)
    if (cat) return forLane(board, cat, at, true)
  }
  const lane = el.closest<HTMLElement>('.lane[data-cat]')
  if (lane) {
    const cat = board.state().data.categories.find(c => c.id === lane.dataset.cat)
    if (cat) return forLane(board, cat, at)
  }
  return forBoard(board, at)
}

/** What a picked card item does by itself: the rest are `board.do` actions of the same name. */
const CARD_ACTIONS = [
  'open',
  'focus',
  'write',
  'wake',
  'sleep',
  'restart',
  'dismiss',
  'favorite',
  'clear',
  'changes',
  'history',
  'terminal',
  'mokupilot',
  'fork',
  'archive',
] as const
type CardAction = (typeof CARD_ACTIONS)[number]
const isCardAction = (id: string): id is CardAction => CARD_ACTIONS.some(a => a === id)

/** The profiles shown, when two or more are: only then can a session be moved to another (#256). */
function movable(board: BoardMenuDeps): MenuProfile[] | undefined {
  const shown = shownProfiles(board.state().data.profiles ?? [])
  return shown.length >= 2 ? shown.map(({ id, title, color }) => ({ id, title, color })) : undefined
}

function forCard(board: BoardMenuDeps, key: string, it: Item, el: Element, at: Point): BoardMenu {
  const t = board.t()
  const state = board.state()
  const href =
    typeof location === 'undefined' || nodeOffline(it, state.data.devices)
      ? null
      : sessionHref(it, state.data, location.origin)
  const onCard = !!el.matches?.('.card')
  const nameEl = onCard ? el.querySelector('.name') : el
  const profiles = movable(board)
  // A card of another device (#502); none for this computer's.
  const node = it.device ? nodeLook(it, state.data.devices, Date.now(), t) : null
  // A master's devices, for the card's Device (#616): a revoked one is none to move to.
  const devices = (state.data.devices ?? [])
    .filter(d => !d.revoked)
    .map(d => {
      const title = deviceTitle(d, t)
      return { id: d.id, title, why: reachable(d) ? '' : t('node.offline', { name: title }) }
    })
  return {
    label: it.name,
    items: cardMenu(it, {
      ...ctxOf(board),
      terminal: state.data.terminal !== false,
      browserView: state.data.browserView !== false,
      mokupilot: !!state.data.mokupilot,
      fork: !!state.data.fork,
      codexFork: !!state.data.codexFork,
      agyFork: itemAgyFork(it, state.data),
      categories: state.data.categories,
      column: board.column(it),
      category: board.category(it),
      ...(board.subLane && { subLane: board.subLane(it) }),
      restarting: (state.data.schedules ?? []).some(e => e.kind === 'restart' && e.key === key && !e.failed),
      archiveWhy: manualArchiveBlock(it, state.data.schedules ?? []),
      canMarkProjectMaster: !!board.do.projectMaster,
      ...(profiles && { profiles, profile: itemProfile(it, state.data.profiles ?? [])?.id ?? '' }),
      ...(node && { device: { title: node.title, why: node.why } }),
      ...(devices.length >= 2 && { devices, deviceAt: it.device ?? 'local' }),
      switchTo: switchTargetsOf(it, state.data),
      gaveUp: board.gaveUp?.(key) ?? false,
      schedules: state.data.schedules,
      sessionLink: !!href,
      nodePage: !!state.data.nodeMaster,
      ...(!onCard && { fromSheet: true }),
    }),
    pick: id => {
      const [what, arg = ''] = id.split(/:(.*)/s)
      const from: MenuOrigin = el.isConnected ? el : pointRect(at.x, at.y)
      if (what === 'cat') {
        // "lane/sub": a sub-lane of the lane (#1251).
        const { lane, sub } = splitLane(arg)
        return void board.do.move(key, sub === undefined ? { cat: lane } : { cat: lane, sub })
      }
      if (what === 'profile')
        return void (arg !== itemProfile(it, state.data.profiles ?? [])?.id && board.do.profile(key, arg))
      if (what === 'device')
        return void (
          arg !== (it.device ?? 'local') && board.do.device?.(key, arg, devices.find(d => d.id === arg)?.title ?? arg)
        )
      if (what === 'col') return void board.do.move(key, { column: arg })
      if (what === 'copy') {
        const values: Record<string, string | null | undefined> = {
          link: href,
          name: it.name,
          cwd: it.cwd,
          session: it.session,
          pane: it.pane,
          giveUp: it.switching?.kept?.how,
        }
        return void board.do.copy(values[arg], t('menu.copied'))
      }
      if (id === 'rename') return void board.do.rename(key, nameEl)
      if (id === 'renameWorkspace')
        return void board.do.renameWorkspace(key, el.closest('.sheet-head')?.querySelector('#sheet-workspace') ?? null)
      if (id === 'reveal') return void board.do.openPath(it.cwd, 'open')
      if (id === 'newHere') return void board.do.newSession({ item: it }, from)
      if (id === 'projectMaster') return void board.do.projectMaster?.(key, from)
      if (id === 'modelOk') return void board.do.modelOk?.(key, from)
      if (id === 'handoff') return void board.do.handoff?.(key, from)
      if (id === 'switch') return void board.do.switchAgent?.(key, from)
      if (id === 'giveUp') return void board.do.giveUpMove?.(key)
      if (id === 'browser') return void board.do.browser?.(key, from)
      if (isCardAction(id)) board.do[id](key, from)
    },
  }
}

function forLaunch(board: BoardMenuDeps, id: string, el: Element): BoardMenu | null {
  const t = board.t()
  const launch = board.launch
  const l = launch?.placeholders().find(x => x.launch.id === id)?.launch
  if (!launch || !l) return null
  return {
    label: l.name,
    items: launchMenu(l, ctxOf(board)),
    pick: what => {
      if (what === 'focus') board.do.focusLaunch(id)
      else if (what === 'trust') launch.trust(id)
      else if (what === 'closeTab') launch.closeTab(id)
      else if (what === 'retry') launch.retry(l, el)
      else if (what === 'copyError') board.do.copy(l.error, t('menu.copied'))
      else if (what === 'copy:cwd') board.do.copy(l.cwd, t('menu.copied'))
      else if (what === 'dismiss') launch.dismiss(id)
    },
  }
}

/** "Idle": its sleeping sessions to the archive, all lanes on show or one lane's. */
function forColumn(board: BoardMenuDeps, col: string | undefined, lane: string | null): BoardMenu | null {
  const items = columnMenu(col, { ...ctxOf(board), tidyCount: days => board.tidyCount(days, lane) })
  if (!items) return null
  return {
    label: board.t()(`col.${col}`),
    items,
    pick: id => {
      if (id.startsWith('tidy:')) board.do.tidy(Number(id.slice(5)), lane)
      else if (id === 'archiveOpen') board.do.archiveOpen()
    },
  }
}

function forLane(board: BoardMenuDeps, cat: MenuCategory, at: Point, tab = false): BoardMenu {
  const state = board.state()
  const profiles = movable(board)
  // The lane's Claude sessions, and the check its move offers (only for a lane in the config).
  const all = state.data.profiles ?? []
  const sessions = profiles
    ? (board.items?.() ?? []).filter(i => i.agent === 'claude' && !!i.session && board.category(i) === cat.id)
    : []
  const outside = (id: string) => sessions.filter(i => itemProfile(i, all)?.id !== id)
  let usual: boolean | undefined = profiles && cat.configured ? false : undefined
  const items = () =>
    laneMenu(cat, {
      ...ctxOf(board),
      filter: state.filter,
      tab,
      tidyCount: days => board.tidyCount(days, cat.id),
      subLanes: state.data.subLanes,
      ...(profiles && {
        profiles,
        moving: (id: string) => outside(id).length,
        usual,
      }),
    })
  return {
    label: cat.title,
    items: items(),
    pick: id => {
      const from = pointRect(at.x, at.y)
      if (id === 'usual') {
        usual = !usual
        return void board.update?.(items())
      }
      if (id.startsWith('profile:')) {
        const to = id.slice(8)
        return void board.do.laneProfile(
          cat,
          to,
          outside(to).map(i => i.key),
          !!usual,
        )
      }
      if (id.startsWith('tidy:')) return void board.do.tidy(Number(id.slice(5)), cat.id)
      if (id === 'new') board.do.newSession({ category: cat.id }, from)
      else if (id === 'newWorkspace') board.do.newSession({ category: cat.id, newWorkspace: true }, from)
      else if (id === 'editCat') board.do.cats(cat.id)
      else if (id === 'subLanes') board.do.cats(cat.id, 'subs')
      else if (id === 'alwaysShow') board.do.alwaysShow(cat.id, !cat.alwaysShow)
      else if (id === 'showOnly') board.do.filter(cat.id)
      else if (id === 'showAll') board.do.filter('all')
    },
  }
}

function forBoard(board: BoardMenuDeps, at: Point): BoardMenu {
  const state = board.state()
  return {
    items: boardMenu({ ...ctxOf(board), filter: state.filter, sleepers: state.sleepers }),
    pick: id => {
      const from = pointRect(at.x, at.y)
      if (id === 'new') board.do.newSession({}, from)
      else if (id === 'newWorkspace') board.do.newSession({ newWorkspace: true }, from)
      else if (id === 'cats') board.do.cats()
      else if (id === 'archiveOpen') board.do.archiveOpen()
      else if (id === 'sleepers') board.do.sleepers()
      else if (id === 'showAll') board.do.filter('all')
      else if (id === 'search') board.do.search()
    },
  }
}

/**
 * A right click here keeps the browser's menu: with Shift, in a field, on text the user selected
 * (`inSelection`), on a link (a file chip is no link here: it gets the board's).
 */
export function keepsNativeMenu(el: Element | null, { shift, inSelection }: { shift: boolean; inSelection: boolean }) {
  const editable = !!el?.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')
  const link = !!el?.closest('a[href]:not([data-fs="file"]):not([data-fs="dir"])')
  return wantsNativeMenu({ shift, editable, inSelection, link })
}

/** The menu key, or Shift+F10. */
export const isMenuKey = (e: { key: string; shiftKey: boolean }): boolean =>
  e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)

/** The focus is in a field: the menu key is the field's. */
export const typingIn = (el: Element | null): boolean => !!el?.closest('input, textarea, select, [contenteditable]')

/** Where the menu key opens a menu: under the focused element, else at the board's corner. */
export function keyPoint(r: { left: number; top: number; width: number; height: number }, focused: boolean): Point {
  return focused
    ? { x: r.left + Math.min(24, r.width / 2), y: r.top + Math.min(r.height - 4, 30) }
    : { x: r.left + 24, y: r.top + 8 }
}

/**
 * What More lists of the sheet's buttons, in groups: the call and the tools, a new session here,
 * then the session's own life. Only those the row does not show (`.over`: hooks/useActionRow.ts
 * decides; the buttons stay in the row, hidden, and keep their state).
 */
export const SHEET_MORE: readonly (readonly string[])[] = [
  ['sheet-mokupilot', 'sheet-fork', 'sheet-term', 'sheet-browser', 'sheet-changes', 'sheet-history'],
  ['sheet-new'],
  ['sheet-wake', 'sheet-sleep', 'sheet-restart', 'sheet-archive'],
]

/** What the "More actions" menu reads of a sheet button. */
export interface SheetButton {
  id: string
  hidden: boolean
  disabled: boolean
  title: string
  textContent: string | null
}

/** Those that go through herdr: gray without fresh herdr data, whatever their own title says. */
const HERDR_MORE: readonly string[] = ['sheet-wake', 'sheet-sleep', 'sheet-restart', 'sheet-new', 'sheet-archive']

/** The sheet's buttons on show as a menu, a separator between groups, gray with why when they are. */
export function sheetMoreMenu(
  groups: readonly (readonly SheetButton[])[],
  canMutate: boolean,
  t: Translator,
): MenuEntry[] {
  return groups
    .map(group =>
      group
        .filter(el => !el.hidden)
        .map(el => ({
          id: el.id,
          label: (el.textContent ?? '').trim(),
          disabled: el.disabled,
          reason: el.disabled
            ? !canMutate && HERDR_MORE.includes(el.id)
              ? t('mobile.readOnly')
              : el.title || t('mobile.readOnly')
            : '',
        })),
    )
    .filter(group => group.length)
    .flatMap((group, i): MenuEntry[] => (i ? [{ separator: true }, ...group] : group))
}

/** A finger held here opens a menu: on a card, a lane or the board, not on what has its own press. */
export const pressOpensMenu = (el: Element): boolean =>
  !el.closest('input, textarea, select, button, a[href], .sheet, .ql, .launch, .menu, .rename, .toolbar') &&
  !!el.closest('.card, .lane, #board')

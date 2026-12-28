// The archive on the page (upstream's app.js "the archive" and "archive panel"). A session taken
// off the board flies into the Archive button and comes back out of it. Its card goes at once
// (the page's `archiving`, models/board-view.ts visibleItems); its tab in herdr closes a few
// seconds later (the server's), so "Return" in the toast — or Ctrl+Z while it shows — puts it back
// as it was. Later, Return in the archive's panel resumes it in a new tab: its launch card says
// "back" and comes out of the button (the page's `flyBack`). A tidy-up takes the sleeping sessions
// in "Idle" at once. The panel is read from the server when it opens and again whenever the board
// changes while it is open; the other machines' part (#1576) when it opens, when the owner acts there
// and every OTHERS_MS. What the owner does here is never undone on the page by an older read. A close
// the server called off is said once (models/archive-view.ts).
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  type ArchiveMissing,
  manualArchiveBlock,
  newestFirst,
  type PublicArchiveRecord,
  tidyList,
} from '../../../src/core/archive.ts'
import { parseNodeKey } from '../../../src/core/node-key.ts'
import type { Item } from '../../../src/core/types.ts'
import { type ArchiveReply, archiveApi } from '../api/client.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import {
  archivedManyText,
  archiveNotes,
  lowerFirst,
  othersMissing,
  returnedText,
  returnToastMs,
  UNDO_MS,
} from '../models/archive-view.ts'
import { catOf, subOf } from '../models/board-view.ts'
import { hasNodes } from '../models/devices.ts'
import { itemShown, pinnedLanes } from '../models/lane-picks.ts'
import { onNodePage } from '../models/master-owned.ts'
import { pickedProfile, profileShown } from '../models/profiles.ts'
import { reducedMotion, Spring } from '../models/spring.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { nextToastToken } from '../state/board-ui.ts'
import { appear } from './useFlip.ts'
import { useLatest } from './useLatest.ts'
import { collapse } from './useSchedule.ts'
import { useSessionActions } from './useSessionActions.ts'

// ---------------------------------------------------------------- the flights

const archiveButton = (): HTMLElement | null => document.getElementById('archive-open')

/** The button nods when something lands in it, a little bounce: the card arrived with momentum. */
export function bumpArchive(): void {
  const b = archiveButton()
  if (!b || reducedMotion.matches) return
  const s = new Spring({
    value: 0,
    damping: 0.55,
    response: 0.3,
    precision: 0.002,
    onUpdate: v => {
      b.style.scale = String(1 + 0.16 * v)
    },
    onRest: () => {
      b.style.scale = ''
    },
  })
  s.to(0, { velocity: 9 })
}

/** The board's card of a session. */
const cardEl = (key: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`#board .card[data-key="${CSS.escape(key)}"]`)

/**
 * Cards fly into the Archive button, shrinking and fading on the way, the button nodding as they
 * land. Many go with a short stagger; with reduced motion, or the button out of sight, they just go.
 */
export function flyToArchive(els: readonly (HTMLElement | null)[]): void {
  const to = archiveButton()?.getBoundingClientRect()
  const list = els.filter((el): el is HTMLElement => !!el?.isConnected && !!el.offsetParent)
  if (!list.length) return
  if (reducedMotion.matches || !to?.width) return
  list.slice(0, 12).forEach((el, i) => {
    const from = el.getBoundingClientRect()
    const ghost = el.cloneNode(true)
    if (!(ghost instanceof HTMLElement)) return
    ghost.classList.remove('selected', 'moving', 'placeholder', 'busy')
    ghost.classList.add('ghost', 'to-archive')
    Object.assign(ghost.style, {
      left: `${from.left}px`,
      top: `${from.top}px`,
      width: `${from.width}px`,
      height: `${from.height}px`,
      transform: '',
      translate: '',
      scale: '',
      opacity: '',
    })
    document.body.append(ghost)
    const dx = to.left + to.width / 2 - (from.left + from.width / 2)
    const dy = to.top + to.height / 2 - (from.top + from.height / 2)
    const s = new Spring({
      value: 0,
      damping: 1,
      response: 0.46,
      precision: 0.002,
      onUpdate: v => {
        // A gentle arc: up and over toward the toolbar, not a straight cut across the board.
        const lift = Math.sin(Math.PI * v) * Math.min(80, Math.abs(dy) * 0.15)
        ghost.style.transform = `translate3d(${dx * v}px, ${dy * v - lift}px, 0) scale(${1 - 0.9 * v})`
        ghost.style.opacity = String(1 - v ** 3)
      },
      onRest: () => {
        ghost.remove()
        if (i === 0) bumpArchive()
      },
    })
    setTimeout(() => s.to(1), i * 35)
  })
}

/** A card back from the archive comes out of the button and settles into its place. */
export function flyFromArchive(el: HTMLElement): void {
  const from = archiveButton()?.getBoundingClientRect()
  if (reducedMotion.matches || !from?.width || !el.offsetParent) {
    appear(el)
    return
  }
  const to = el.getBoundingClientRect()
  const dx = from.left + from.width / 2 - (to.left + to.width / 2)
  const dy = from.top + from.height / 2 - (to.top + to.height / 2)
  bumpArchive()
  const s = new Spring({
    value: 1,
    damping: 1,
    response: 0.46,
    precision: 0.002,
    onUpdate: v => {
      el.style.translate = `${dx * v}px ${dy * v}px`
      el.style.scale = String(1 - 0.9 * v)
      el.style.opacity = String(1 - v ** 3)
    },
    onRest: () => {
      el.style.translate = ''
      el.style.scale = ''
      el.style.opacity = ''
    },
  })
  s.to(0)
}

// ---------------------------------------------------------------- the page's archive

/** The archive's panel, as the page has it. */
export interface ArchivePanelState {
  open: boolean
  /** What the archive holds, as the server last said (GET /api/archive). */
  records: readonly PublicArchiveRecord[]
  /** The machines whose archive is not among them (#1576). */
  missing: readonly ArchiveMissing[]
  /** Keys whose Return is on its way from this page, or is through and not in the list read last yet. */
  returning: ReadonlySet<string>
  /**
   * The row whose trash can asks "Remove?" (its key), the parked entry that asks "Unschedule?"
   * (`held:<id>`), or the one whose Move asks "Move to …?" (`move:<id>:<target key>`).
   */
  armed: string | null
  query: string
  /** Counts the openings: rows that come in after one materialize, those it opened with do not. */
  opened: number
}

export interface Archive {
  /**
   * Off the board until Return: its card flies into the button, its tab closes a few seconds later.
   * `fly`: false for a card dropped on the archive's place, which went into it on its own.
   */
  archiveSession(key: string, opts?: { fly?: boolean }): Promise<void>
  /** Several at once (a tidy-up): one request, one toast, one Return for all. */
  archiveMany(keys: readonly string[]): Promise<void>
  /** Bring sessions back: put back as they were while their tab has not closed yet, else resumed in a new tab. */
  returnSessions(keys: readonly string[]): Promise<void>
  /** Sleeping sessions in "Idle" a tidy-up takes: in lane `lane`, or in the lanes (and profiles) on show. */
  tidyItems(days: number, lane?: string | null): Item[]
  /** An archive's toast still offers Return (Ctrl+Z). */
  canUndo(): boolean
  /** Ctrl+Z: what went last comes back, as its toast's Return does. */
  undo(): void
  panel: ArchivePanelState
  openPanel(): void
  closePanel(): void
  togglePanel(): void
  setQuery(text: string): void
  /** The trash can: the first click arms it ("Remove?"), a second one within four seconds removes the record. */
  remove(key: string, row: HTMLElement | null): Promise<void>
  /** An entry parked with session `key` unscheduled for good: armed first ("Unschedule?"), as the trash can. */
  dropParked(key: string, id: string, row?: HTMLElement | null): Promise<void>
  /** Move's first step: the target picked, its pill asks "Move to …?" for four seconds. */
  armMove(id: string, to: string): void
  /** Move's second step: the entry parked with session `key` into the schedule of session `to`, on the board. */
  moveParked(key: string, id: string, to: string, row?: HTMLElement | null): Promise<void>
  disarm(): void
}

/** The archive's toast whose Return Ctrl+Z also takes, until it goes. */
interface LastArchived {
  keys: readonly string[]
  until: number
  hide(): void
}

const ARMED_MS = 4000
/** The other machines' archives are read again this long after the last time, while the panel is open. */
const OTHERS_MS = 30_000

/** One part of the list with reads of its own: this computer's records, or the other machines' (#1576). */
interface Part {
  /** A read on its way, and whether another is wanted after it. */
  loading: boolean
  again: boolean
  /** Counts what the owner did to its records here: a read that began before the last of it is old. */
  acts: number
}
const newPart = (): Part => ({ loading: false, again: false, acts: 0 })
/** Whether a record is another machine's, by its key. */
const elsewhere = (key: string): boolean => parseNodeKey(key) !== null

/** What the page keeps of the archive outside React's state. */
interface Own {
  lastArchived: LastArchived | null
  /** How long the server keeps a pane for Return (GET /api/archive's undoMs). */
  undoMs: number
  /** Keys asked to go from this page, until the answer: a double click sends one. */
  going: Set<string>
  armTimer: ReturnType<typeof setTimeout> | undefined
  /** Rows on their way out: the panel reads the archive again once they are gone. */
  collapsing: number
  here: Part
  others: Part
  /** The other machines' next read, while the panel is open. */
  othersTimer: ReturnType<typeof setTimeout> | undefined
  /** Keys whose Return has no answer yet. */
  asked: Set<string>
  /** Whether the page still has this hook: nothing is read on a timer after it. */
  mounted: boolean
  /** The archive log's lines seen; null before the first board. */
  seen: Set<string> | null
}

export function useArchive(): Archive {
  const t = useT()
  const board = useBoardContext()
  const actions = useSessionActions()
  const [panel, setPanel] = useState<ArchivePanelState>({
    open: false,
    records: [],
    missing: [],
    returning: new Set(),
    armed: null,
    query: '',
    opened: 0,
  })
  const latest = useLatest({ t, board, actions, panel })
  const own = useRef<Own>({
    lastArchived: null,
    undoMs: UNDO_MS,
    going: new Set(),
    armTimer: undefined,
    collapsing: 0,
    here: newPart(),
    others: newPart(),
    othersTimer: undefined,
    asked: new Set(),
    mounted: true,
    seen: null,
  })

  const api = useMemo(() => {
    const page = () => latest.current
    const itemOf = (key: string): Item | undefined => page().board.data?.items.find(i => i.key === key)
    const toast = (text: string, error = false) => page().board.toast(text, error)
    const dispatch: typeof board.dispatch = action => page().board.dispatch(action)
    const refused = () => toast(page().t(page().board.canEdit ? 'mobile.readOnly' : 'live.off'), true)
    const isArchiving = (key: string) => own.current.going.has(key) || page().board.ui.archiving.has(key)
    // The session panel shows it: it closes as the card goes.
    const closeSheet = (keys: readonly string[]) => {
      const open = page().board.ui.open
      if (open && keys.includes(open)) dispatch({ type: 'open', key: null })
    }

    const several = (): boolean => {
      const { data } = page().board
      return hasNodes(data?.devices) || onNodePage(data)
    }
    // A Return that is through shows as on its way until a read made after it is here.
    const stillReturning = (p: ArchivePanelState, far: boolean): ReadonlySet<string> =>
      new Set([...p.returning].filter(k => elsewhere(k) !== far || own.current.asked.has(k)))

    /** This computer's records; the other machines' are beside them on their own (loadOthers). */
    async function load(): Promise<void> {
      const o = own.current
      const part = o.here
      if (part.loading || o.collapsing) {
        part.again = true
        return
      }
      part.loading = true
      const { acts } = part
      try {
        const beside = several()
        const mine = await archiveApi.list(beside)
        o.undoMs = mine.undoMs ?? o.undoMs
        if (part.acts !== acts) part.again = true
        else
          setPanel(p => ({
            ...p,
            records: beside ? newestFirst([...mine.records, ...p.records.filter(r => r.device)]) : mine.records,
            missing: beside ? p.missing : [],
            returning: stillReturning(p, false),
          }))
      } catch {
        // The next board reads it again.
      } finally {
        part.loading = false
        if (part.again) {
          part.again = false
          void load()
        }
      }
    }

    /**
     * The other machines' records (#1576), while the panel is open: one read at a time, again every
     * OTHERS_MS, and `now` when the owner acted there. A slow machine holds up nothing but these.
     */
    async function loadOthers(now = false): Promise<void> {
      const o = own.current
      const part = o.others
      const { data } = page().board
      if (!data || !several() || !page().panel.open) return
      if (part.loading) {
        part.again ||= now
        return
      }
      if (o.othersTimer && !now) return
      clearTimeout(o.othersTimer)
      o.othersTimer = undefined
      part.loading = true
      const { acts } = part
      let records: readonly PublicArchiveRecord[] = []
      let missing: readonly ArchiveMissing[] = []
      try {
        const all = await archiveApi.list()
        records = all.records.filter(r => r.device)
        missing = all.missing ?? []
      } catch (err) {
        missing = othersMissing(data, err)
      }
      part.loading = false
      const old = part.acts !== acts
      if (!old)
        setPanel(p => ({
          ...p,
          records: newestFirst([...p.records.filter(r => !r.device), ...records]),
          missing,
          returning: stillReturning(p, true),
        }))
      if (old || part.again) {
        part.again = false
        void loadOthers(true)
      } else if (o.mounted && page().panel.open)
        o.othersTimer = setTimeout(() => {
          o.othersTimer = undefined
          void loadOthers()
        }, OTHERS_MS)
    }

    /** The owner acted on these records from this page: the reads that began before are old, and the list is read again. */
    function acted(keys: readonly string[]): void {
      if (keys.some(k => !elsewhere(k))) own.current.here.acts++
      othersActed(keys)
      void load()
    }
    function othersActed(keys: readonly string[]): void {
      if (!keys.some(elsewhere)) return
      own.current.others.acts++
      void loadOthers(true)
    }

    function offerReturn(keys: readonly string[], text: string, closeAt: number | null | undefined): void {
      const now = Date.now()
      const ms = returnToastMs(closeAt, own.current.undoMs, now)
      const token = nextToastToken()
      page().board.toast(text, false, {
        action: { label: page().t('archive.return'), run: () => void returnSessions(keys) },
        ms,
        token,
      })
      own.current.lastArchived = { keys, until: now + ms, hide: () => dispatch({ type: 'toastHide', token }) }
    }

    async function archiveSession(key: string, { fly = true }: { fly?: boolean } = {}): Promise<void> {
      const it = itemOf(key)
      // On its way already (a double click): one is enough.
      if (!it || isArchiving(key)) return
      const { t, board } = page()
      const why = manualArchiveBlock(it, board.data?.schedules ?? [])
      if (why) return toast(t(why), true)
      if (!board.canMutate) return refused()
      closeSheet([key])
      if (fly) flyToArchive([cardEl(key)])
      own.current.going.add(key)
      dispatch({ type: 'archiving', keys: [key], at: Date.now() })
      const r = await page().actions.act(key, 'archive')
      own.current.going.delete(key)
      if (!r.ok) {
        dispatch({ type: 'unarchiving', keys: [key] })
        dispatch({ type: 'flyBack', keys: [key], at: Date.now() })
        return toast(r.error, true)
      }
      othersActed([key])
      const held = typeof r.held === 'number' ? r.held : 0
      const closeAt = typeof r.closeAt === 'number' ? r.closeAt : null
      const msg =
        r.noReturn === true
          ? page().t(held ? 'archive.doneNoReturnHeld' : 'archive.doneNoReturn', { name: it.name, n: held })
          : page().t(held ? 'archive.doneHeld' : 'archive.done', { name: it.name, n: held })
      offerReturn([key], msg, closeAt)
    }

    async function archiveMany(asked: readonly string[]): Promise<void> {
      const keys = asked.filter(k => itemOf(k) && !isArchiving(k))
      if (!keys.length) return
      if (!page().board.canMutate) return refused()
      closeSheet(keys)
      flyToArchive(keys.map(cardEl))
      for (const k of keys) own.current.going.add(k)
      dispatch({ type: 'archiving', keys, at: Date.now() })
      const r = await archiveApi.post('archive', keys, page().t)
      for (const k of keys) own.current.going.delete(k)
      const failed = r.failed.map(f => f.key)
      if (failed.length) {
        dispatch({ type: 'unarchiving', keys: failed })
        dispatch({ type: 'flyBack', keys: failed, at: Date.now() })
      }
      const done = r.done
      if (!done.length) return toast(r.error, true)
      othersActed(done.map(d => d.key))
      const t = page().t
      const now = Date.now()
      offerReturn(
        done.map(d => d.key),
        archivedManyText(done, t),
        Math.min(...done.map(d => d.closeAt ?? now + own.current.undoMs)),
      )
      const first = r.failed[0]
      if (first)
        setTimeout(() => toast(t('archive.stayed', { n: r.failed.length, why: lowerFirst(first.error, t) }), true), 400)
    }

    async function returnSessions(keys: readonly string[]): Promise<void> {
      if (!page().board.canMutate) return refused()
      // Its toast's Return has nothing left to do.
      const last = own.current.lastArchived
      if (last?.keys.some(k => keys.includes(k))) last.hide()
      own.current.lastArchived = null
      // Back on the board as soon as the server has it there again, not after the archiving wait.
      dispatch({ type: 'unarchiving', keys })
      dispatch({ type: 'flyBack', keys, at: Date.now() })
      setPanel(p => ({ ...p, returning: new Set([...p.returning, ...keys]) }))
      for (const k of keys) own.current.asked.add(k)
      const r = await archiveApi.post('return', keys, page().t)
      for (const k of keys) own.current.asked.delete(k)
      const launches = r.done.flatMap(d => (d.launch ? [`launch:${d.launch}`] : []))
      if (launches.length) dispatch({ type: 'flyBack', keys: launches, at: Date.now() })
      // One that did not come back can be asked again at once.
      const stayed = keys.filter(k => !r.done.some(d => d.key === k))
      setPanel(p => ({ ...p, returning: new Set([...p.returning].filter(k => !stayed.includes(k))) }))
      acted(keys)
      const done = r.done
      const first = r.failed[0]
      if (!done.length) return toast(r.error, true)
      toast(returnedText(done, k => itemOf(k)?.name, page().t))
      if (first) setTimeout(() => toast(first.error, true), 400)
    }

    function tidyItems(days: number, lane: string | null = null): Item[] {
      const { board } = page()
      const { data, ui } = board
      if (!data) return []
      const profile = pickedProfile(ui.profile, data.profiles)
      const pins = pinnedLanes(ui.filter, data.categories)
      const items = data.items.filter(
        it =>
          !isArchiving(it.key) &&
          (lane
            ? catOf(ui.moves, it) === lane
            : itemShown(ui.filter, catOf(ui.moves, it), data.subLanes ? subOf(ui.moves, it) : null, pins)) &&
          profileShown(profile, it),
      )
      return tidyList(items, days, data.schedules ?? [])
    }

    function disarm(): void {
      clearTimeout(own.current.armTimer)
      own.current.armTimer = undefined
      setPanel(p => (p.armed === null ? p : { ...p, armed: null }))
    }

    async function remove(key: string, row: HTMLElement | null): Promise<void> {
      if (page().panel.armed !== key) {
        disarm()
        own.current.armTimer = setTimeout(disarm, ARMED_MS)
        return void setPanel(p => ({ ...p, armed: key }))
      }
      disarm()
      const rec = page().panel.records.find(r => r.key === key)
      own.current.collapsing++
      let r: ArchiveReply<'remove'>
      try {
        ;[r] = await Promise.all([archiveApi.post('remove', [key], page().t), row ? collapse(row) : undefined])
      } finally {
        own.current.collapsing--
      }
      if (r.done.length) {
        setPanel(p => ({ ...p, records: p.records.filter(x => x.key !== key) }))
        toast(page().t('archive.removed', { name: rec?.name ?? '' }))
      } else {
        row?.removeAttribute('style')
        toast(r.error, true)
      }
      acted([key])
    }

    /** The record without the entry `id` (its line folded away first), until the next read says so too. */
    async function withoutParked(key: string, id: string, row: HTMLElement | null | undefined): Promise<void> {
      own.current.collapsing++
      try {
        if (row) await collapse(row)
      } finally {
        own.current.collapsing--
      }
      setPanel(p => ({
        ...p,
        records: p.records.map(r =>
          r.key === key && r.parked?.some(e => e.id === id)
            ? { ...r, held: Math.max(0, r.held - 1), parked: r.parked.filter(e => e.id !== id) }
            : r,
        ),
      }))
    }

    async function dropParked(key: string, id: string, row?: HTMLElement | null): Promise<void> {
      if (!page().board.canEdit) return refused()
      const armed = `held:${id}`
      if (page().panel.armed !== armed) {
        disarm()
        own.current.armTimer = setTimeout(disarm, ARMED_MS)
        return void setPanel(p => ({ ...p, armed }))
      }
      disarm()
      const r = await archiveApi.held({ op: 'drop', key, id }, page().t)
      if (r.ok) {
        await withoutParked(key, id, row)
        toast(page().t('archive.parked.dropped'))
      } else toast(r.error, true)
      acted([key])
    }

    function armMove(id: string, to: string): void {
      disarm()
      own.current.armTimer = setTimeout(disarm, ARMED_MS)
      setPanel(p => ({ ...p, armed: `move:${id}:${to}` }))
    }

    async function moveParked(key: string, id: string, to: string, row?: HTMLElement | null): Promise<void> {
      if (!page().board.canEdit) return refused()
      disarm()
      const r = await archiveApi.held({ op: 'move', key, id, to }, page().t)
      if (r.ok) {
        await withoutParked(key, id, row)
        toast(page().t('archive.parked.moved', { name: r.name || itemOf(to)?.name || page().t('session') }))
      } else toast(r.error, true)
      acted([key])
    }

    function openPanel(): void {
      setPanel(p => ({ ...p, open: true, opened: p.opened + 1 }))
      void load()
      if (!matchMedia('(pointer: coarse)').matches)
        setTimeout(() => document.getElementById('archive-search')?.focus({ preventScroll: true }), 60)
    }

    function closePanel(): void {
      disarm()
      clearTimeout(own.current.othersTimer)
      own.current.othersTimer = undefined
      setPanel(p => (p.open ? { ...p, open: false } : p))
    }

    return {
      archiveSession,
      archiveMany,
      returnSessions,
      tidyItems,
      canUndo: () => {
        const last = own.current.lastArchived
        return !!last && Date.now() < last.until
      },
      undo: () => {
        const last = own.current.lastArchived
        if (!last) return
        last.hide()
        void returnSessions(last.keys)
      },
      openPanel,
      closePanel,
      togglePanel: () => (page().panel.open ? closePanel() : openPanel()),
      setQuery: (text: string) => setPanel(p => ({ ...p, query: text })),
      remove,
      dropParked,
      armMove,
      moveParked,
      disarm,
      load,
      loadOthers,
    }
  }, [latest])

  // How the archive went for this page: a close called off, said once; the first board's log is old news.
  const hasBoard = !!board.data
  const log = board.data?.archive?.log
  useEffect(() => {
    if (!hasBoard) return
    const { board, t } = latest.current
    const r = archiveNotes(log ?? [], own.current.seen, key => board.data?.items.find(i => i.key === key)?.name, t)
    own.current.seen = r.seen
    for (const text of r.toasts) board.toast(text, true)
  }, [log, hasBoard, latest])

  // Read on opening, and again whenever the board changes while it is open (the other machines' part
  // only when it was not read yet: loadOthers).
  const { open } = panel
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new board is when to read it again, not what it reads
  useEffect(() => {
    if (!open) return
    void api.load()
    void api.loadOthers()
  }, [open, board.data, api])

  useEffect(() => {
    const o = own.current
    o.mounted = true
    return () => {
      o.mounted = false
      clearTimeout(o.armTimer)
      clearTimeout(o.othersTimer)
    }
  }, [])

  const { load: _load, loadOthers: _others, ...rest } = api
  return { ...rest, panel }
}

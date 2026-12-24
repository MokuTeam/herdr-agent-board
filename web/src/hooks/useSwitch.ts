// Move a card's session to the other agent in its own pane (#1119): the window's state, after
// useHandoff, and POST /api/session/<key>/switch, which runs board switch as a child of the board. The
// move goes on when the window closes or the page goes: its answer then comes as a toast here, and
// the card shows how it ended for ten minutes (the payload's switchEnd). A kept move is given up
// through the same route.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { shownProfiles } from '../../../src/core/item-profile.ts'
import type { SwitchAgent } from '../../../src/core/switch-block.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import type { MenuOrigin } from '../models/board-menus.ts'
import { pressAway } from '../models/click-away.ts'
import { reducedMotion } from '../models/spring.ts'
import { type SwitchOutcome, switchOutcome, switchTargetOf, switchTargetsOf } from '../models/switch.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { armGiveUp, gaveUpMoves, markGaveUp, settleGaveUp } from '../state/switch-gave-up.ts'
import { place } from './useHandoff.ts'
import { useLatest } from './useLatest.ts'
import { useSessionActions } from './useSessionActions.ts'
import { useSpring } from './useSpring.ts'

export interface SwitchView {
  id: number
  key: string
  /** The card's name as the window opened: once moved, the card is under another key. */
  name: string
  to: SwitchAgent
  /** Asleep as the window opened: the move does not wake it (#1129). */
  asleep?: boolean
  /**
   * The Claude profiles a move to Claude Code can start in, when two or more are shown; none: the
   * service picks (the profile of the card's last Claude Code session, else the default). None for
   * another device's card (#1171): the move runs there, and the payload's profiles are this computer's.
   */
  profiles: { id: string; title: string }[]
  /**
   * The session ran in Claude Code before, and its board says that a move with no model named goes back
   * to the one it had there (#1178).
   */
  back?: boolean
}

export interface SwitchFields {
  /** A profile picked for a Claude Code target; '': the service picks. */
  profile: string
  model: string
  trust: boolean
  /** The move anyway of a refusal for agy's view. */
  allowCut?: boolean
}

export interface Switcher {
  view: SwitchView | null
  open: boolean
  hidden: boolean
  /** A move of the window's card is on its way (one asked from this page: another card's is its own). */
  busy: boolean
  /** The move's answer, while the window that asked for it is open. */
  outcome: SwitchOutcome | null
  popRef: RefObject<HTMLDivElement | null>
  show(key: string, from: MenuOrigin | null): void
  close(refocus?: boolean): void
  submit(fields: SwitchFields): Promise<void>
  /** A move kept as it is given up, by its record (board switch --give-up). */
  giveUp(key: string): Promise<void>
  /**
   * The menu's Give up: arms the card's own button, with the focus, so that it says what giving up does
   * and its next press gives up (Card.tsx GiveUpButton).
   */
  armGiveUp(key: string): void
  /** Its kept move was given up here, and the board has not dropped it yet. */
  gaveUp(key: string): boolean
  isOpen(): boolean
}

/** The route's `to`: agy, or Claude Code in the profile picked (none: the service picks). */
export const switchTo = (to: SwitchAgent, profile: string): string =>
  to === 'agy' ? 'agy' : profile ? `claude:${profile}` : 'claude'

export function useSwitch(): Switcher {
  const t = useT()
  const { dispatch, toast, data } = useBoardContext()
  const actions = useSessionActions()
  const [view, setView] = useState<SwitchView | null>(null)
  const [open, setOpen] = useState(false)
  const [hidden, setHidden] = useState(true)
  // The cards whose move asked here is on its way: the window of another card is free meanwhile.
  const [moving, setMoving] = useState<ReadonlySet<string>>(() => new Set())
  const [outcome, setOutcome] = useState<SwitchOutcome | null>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const anchor = useRef<MenuOrigin | null>(null)
  // The cards whose give-up is on its way: a second press waits for the first.
  const givingUp = useRef(new Set<string>())
  const latest = useLatest({ open, view, moving, t, data, actions })

  const motion = useSpring({
    value: 0,
    damping: 1,
    response: 0.28,
    precision: 0.002,
    onUpdate: v => {
      const pop = popRef.current
      if (!pop) return
      pop.style.opacity = String(v)
      pop.style.transform = reducedMotion.matches ? 'none' : `scale(${0.94 + 0.06 * v})`
    },
    onRest: v => {
      if (v === 0 && !latest.current.open) setHidden(true)
    },
  })

  const close = useCallback(
    (refocus = false) => {
      if (!latest.current.open) return
      setOpen(false)
      motion.to(0)
      if (reducedMotion.matches) setHidden(true)
      const from = anchor.current
      if (refocus && from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true })
    },
    [latest, motion],
  )

  const show = useCallback(
    (key: string, from: MenuOrigin | null) => {
      const now = latest.current
      if (now.open && now.view?.key === key) return close(true)
      const item = now.data?.items.find(i => i.key === key)
      const to = item ? switchTargetOf(item) : null
      if (!item || !to) return
      anchor.current = from
      const shown = to === 'claude' && !item.device ? shownProfiles(now.data?.profiles ?? []) : []
      setView({
        id: (now.view?.id ?? 0) + 1,
        key,
        name: item.name,
        to,
        asleep: !!item.sleeping,
        profiles: shown.length >= 2 ? shown.map(({ id, title }) => ({ id, title })) : [],
        back:
          to === 'claude' &&
          !!switchTargetsOf(item, now.data)?.back &&
          !!item.chain?.some(l => l.provider === 'claude'),
      })
      setOutcome(null)
      setOpen(true)
      setHidden(false)
      motion.to(1)
    },
    [latest, motion, close],
  )

  const submit = useCallback(
    async (f: SwitchFields) => {
      const now = latest.current
      const asked = now.view
      if (!asked || now.moving.has(asked.key)) return
      setMoving(m => new Set(m).add(asked.key))
      setOutcome(null)
      dispatch({ type: 'busy', key: asked.key, label: now.t('switch.busy') })
      try {
        const model = f.model.trim()
        const r = await now.actions.act(asked.key, 'switch', {
          to: switchTo(asked.to, f.profile),
          ...(model && { model }),
          ...(f.trust && { trust: true }),
          ...(f.allowCut && { allowCut: true }),
        })
        const out = switchOutcome(r)
        // The window that asked, still open: the answer there, line by line; else a toast. No answer:
        // the move may still run, and its card shows how it ends.
        if (latest.current.open && latest.current.view?.id === asked.id) setOutcome(out)
        else toast([...(out.lost ? [latest.current.t('switch.lost')] : []), ...out.lines].join('\n'), !out.ok)
      } finally {
        setMoving(m => {
          const left = new Set(m)
          left.delete(asked.key)
          return left
        })
        dispatch({ type: 'busy', key: asked.key, label: null })
      }
    },
    [latest, dispatch, toast],
  )

  const giveUp = useCallback(
    async (key: string) => {
      if (givingUp.current.has(key)) return
      givingUp.current.add(key)
      try {
        const r = await latest.current.actions.act(key, 'switch', { giveUp: true })
        if (r.ok) markGaveUp(key)
        toast(r.ok ? String(r.text ?? '') : r.error, !r.ok)
      } finally {
        givingUp.current.delete(key)
      }
    },
    [latest, toast],
  )

  const armGiveUpButton = useCallback((key: string) => {
    // The menu gave the focus back to where it was opened from; the button takes it before it arms,
    // as it puts itself back when the focus leaves it.
    const button = [...document.querySelectorAll<HTMLElement>('[data-act="giveUp"]')].find(
      b => b.closest<HTMLElement>('[data-key]')?.dataset.key === key,
    )
    button?.focus()
    armGiveUp(key)
  }, [])

  // A give-up's card stays drawn until the refresh it asked for lands: settled by each new board.
  useEffect(() => {
    if (data) settleGaveUp(data.items)
  }, [data])

  useLayoutEffect(() => {
    if (open && popRef.current) place(popRef.current, anchor.current)
  })

  useEffect(() => {
    if (!open) return
    const onPress = (e: PointerEvent): void => {
      const target = e.target instanceof Node ? e.target : null
      const from = anchor.current
      if (popRef.current?.contains(target) || (from instanceof Element && from.contains(target))) return
      pressAway(e, window)
      close(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      close(true)
    }
    const onResize = (): void => {
      if (popRef.current) place(popRef.current, anchor.current)
    }
    addEventListener('pointerdown', onPress, true)
    addEventListener('keydown', onKey, true)
    addEventListener('resize', onResize)
    return () => {
      removeEventListener('pointerdown', onPress, true)
      removeEventListener('keydown', onKey, true)
      removeEventListener('resize', onResize)
    }
  }, [open, close])

  return {
    view,
    open,
    hidden,
    busy: !!view && moving.has(view.key),
    outcome,
    popRef,
    show,
    close,
    submit,
    giveUp,
    armGiveUp: armGiveUpButton,
    gaveUp: key => gaveUpMoves.get().has(key),
    isOpen: () => latest.current.open,
  }
}

// Continue a card in another agent or Claude profile (#634): dialog state, target list fetched
// from /api/launch/options (expanded with shown Claude profiles), and POST /api/session/<key>/handoff.
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { shownProfiles } from '../../../src/core/item-profile.ts'
import type { BoardProfile } from '../api/client.ts'
import { launchApi } from '../api/launch.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import type { MenuOrigin } from '../models/board-menus.ts'
import { pressAway } from '../models/click-away.ts'
import type { AgentOption } from '../models/launch-agent.ts'
import { setupPopPlace } from '../models/setup.ts'
import { reducedMotion } from '../models/spring.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useLatest } from './useLatest.ts'
import { useSessionActions } from './useSessionActions.ts'
import { useSpring } from './useSpring.ts'

export interface HandoffTargetOption {
  value: string
  label: string
}

export interface HandoffView {
  id: number
  key: string
}

export interface Handoffer {
  view: HandoffView | null
  open: boolean
  hidden: boolean
  busy: boolean
  targets: HandoffTargetOption[]
  defaultTarget: string
  error: { text: string; field: string } | null
  popRef: RefObject<HTMLDivElement | null>
  show(key: string, from: MenuOrigin | null): void
  close(refocus?: boolean): void
  submit(to: string, name: string, note: string): Promise<void>
  isOpen(): boolean
}

const SUPPORTED_AGENTS: readonly AgentOption[] = [
  { id: 'agy', title: 'Antigravity' },
  { id: 'codex', title: 'Codex' },
  { id: 'pi', title: 'pi' },
  { id: 'claude', title: 'Claude Code' },
]

const SUPPORTED_IDS = new Set(['agy', 'codex', 'pi', 'claude'])

const isLaunchView = (v: unknown): v is import('../../../src/core/types.ts').LaunchView =>
  typeof v === 'object' && v !== null && 'id' in v && 'state' in v && 'name' in v

export function handoffTargetChoices(
  agents: readonly AgentOption[],
  profiles: readonly BoardProfile[],
  source: { agent?: string | null | undefined; profile?: string | null | undefined } | undefined,
): { targets: HandoffTargetOption[]; defaultTarget: string } {
  const rawAgents = agents.filter(a => SUPPORTED_IDS.has(a.id))
  const list = rawAgents.length > 0 ? rawAgents : [...SUPPORTED_AGENTS]
  const shown = shownProfiles(profiles)
  const targets: HandoffTargetOption[] = []
  for (const agent of list) {
    if (agent.id === 'claude' && shown.length >= 2) {
      for (const p of shown) targets.push({ value: `claude:${p.id}`, label: `Claude · ${p.title}` })
    } else {
      targets.push({ value: agent.id, label: agent.title })
    }
  }
  const sourceAgent = source?.agent || 'claude'
  const sourceValue =
    sourceAgent === 'claude' && shown.length >= 2 && source?.profile ? `claude:${source.profile}` : sourceAgent
  const agyFirst = sourceAgent === 'claude' ? targets.find(t => t.value === 'agy') : undefined
  const other = targets.find(t => t.value !== sourceValue)
  const defaultTarget = (agyFirst ?? other ?? targets[0])?.value ?? 'agy'
  return { targets, defaultTarget }
}

/** Puts a pop-up window beside what it was asked from (the switch window places itself so too, #1119). */
export function place(pop: HTMLElement, from: MenuOrigin | null): void {
  const r = from instanceof Element ? from.getBoundingClientRect() : from
  const box = r ?? { left: innerWidth / 2, right: innerWidth / 2, top: innerHeight / 3, bottom: innerHeight / 3 }
  const at = setupPopPlace(
    { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.right - box.left },
    { width: pop.offsetWidth, height: pop.offsetHeight },
    { width: innerWidth, height: innerHeight },
  )
  pop.style.left = `${at.left}px`
  pop.style.top = `${at.top}px`
  pop.style.transformOrigin = at.origin
}

export function useHandoff(): Handoffer {
  const t = useT()
  const { dispatch, toast, data } = useBoardContext()
  const actions = useSessionActions()
  const [view, setView] = useState<HandoffView | null>(null)
  const [open, setOpen] = useState(false)
  const [hidden, setHidden] = useState(true)
  const [busy, setBusy] = useState(false)
  const [targets, setTargets] = useState<HandoffTargetOption[]>([])
  const [defaultTarget, setDefaultTarget] = useState('agy')
  const [error, setError] = useState<Handoffer['error']>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const anchor = useRef<MenuOrigin | null>(null)
  const reqId = useRef(0)
  const latest = useLatest({ open, view, busy, t, data, actions, targets })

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
      anchor.current = from
      const id = (now.view?.id ?? 0) + 1
      reqId.current++
      const thisReq = reqId.current
      const item = now.data?.items.find(i => i.key === key)
      const profiles = now.data?.profiles ?? []
      const initial = handoffTargetChoices(SUPPORTED_AGENTS, profiles, item)
      setTargets(initial.targets)
      setDefaultTarget(initial.defaultTarget)
      setView({ id, key })
      setError(null)
      setOpen(true)
      setHidden(false)
      motion.to(1)

      const node = typeof item?.node === 'string' && item.node ? item.node : undefined
      void launchApi.options(node).then(opts => {
        if (reqId.current !== thisReq || !opts) return
        const fresh = handoffTargetChoices(opts.agents, latest.current.data?.profiles ?? profiles, item)
        setTargets(fresh.targets)
        setDefaultTarget(fresh.defaultTarget)
      })
    },
    [latest, motion, close],
  )

  const submit = useCallback(
    async (to: string, name: string, note: string) => {
      const now = latest.current
      const key = now.view?.key
      if (!key || now.busy) return
      setBusy(true)
      setError(null)
      dispatch({ type: 'busy', key, label: now.t('handoff.busy') })
      try {
        const r = await now.actions.act(key, 'handoff', {
          to,
          name: name.trim(),
          note: note.trim(),
        })
        if (!r.ok) {
          setError({ text: r.error, field: typeof r.field === 'string' ? r.field : '' })
          return
        }
        if (isLaunchView(r.launch)) dispatch({ type: 'launched', launch: r.launch })
        const source = now.data?.items.find(i => i.key === key)?.name ?? ''
        const targetLabel = now.targets.find(opt => opt.value === to)?.label ?? String(r.agent ?? to)
        toast(latest.current.t('handoff.started', { name: source, target: targetLabel }))
        close(false)
      } finally {
        setBusy(false)
        dispatch({ type: 'busy', key, label: null })
      }
    },
    [latest, dispatch, toast, close],
  )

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
    busy,
    targets,
    defaultTarget,
    error,
    popRef,
    show,
    close,
    submit,
    isOpen: () => latest.current.open,
  }
}

// Flat typographic lane tabs (#651, Hybrid B+C header): "All" plus each category with its small
// color square and crisp 2px bottom underline when active. On desktop, overflowing tabs fold cleanly
// into a single "+N more" menu button (picks.open); on phone widths (<= 760px), all lanes sit in a
// smooth horizontal scrollable strip with edge fades. Also supports `folded` for single-picker mode.
// An open group (#1701) shares one frame with its members and keeps the pick visible on either layout.
// While sub-lanes are on (#1251), a lane's sub-lanes follow it as small secondary tabs.
import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { useLaneFades } from '../hooks/useLaneFades.ts'
import type { SegmentPicks } from '../hooks/useSegmentPicks.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { type LanePicks, litLanes, toggledLane } from '../models/lane-picks.ts'
import type { LaneOption } from '../models/toolbar.ts'
import { classNames } from './class-names.ts'
import { ChevLeftIcon, DownIcon, LayersIcon, MoreIcon } from './icons.tsx'
import { SegmentPick } from './SegmentPick.tsx'

interface Props {
  /** null before the first board: the control stays empty. */
  options: LaneOption[] | null
  /** The lanes picked (models/lane-picks.ts); none: every lane. */
  picked: LanePicks
  /** A lane clicked: on show or off again ('all': every lane). */
  onPick: (id: string) => void
  /** Folded into its single picker pill (legacy/narrow mode). */
  folded?: boolean
  /** The picker's menu (hooks/useSegmentPicks.ts). */
  picks?: SegmentPicks | undefined
  /** A phone-wide toolbar. */
  narrow?: boolean
}

const toggled = (lit: readonly string[], id: string) => litLanes(toggledLane(lit, id))

/** Reserve room for "+N more" button on desktop when checking overflow. */
const MORE_W = 86

/** Only when an open frame needs room. The original tab order stays intact for the digit keys. */
type Compact = { group: string; hidden: Set<string> }

function fitFrame(el: HTMLElement, phone: boolean, last: string | undefined): Compact | null {
  const hidden = [...el.querySelectorAll<HTMLElement>('[hidden]')]
  for (const node of hidden) node.hidden = false
  el.dataset.sizing = ''
  try {
    const width = (node: HTMLElement | null) => node?.getBoundingClientRect().width || node?.offsetWidth || 0
    const row = [
      ...el.querySelectorAll<HTMLElement>(
        ':scope > [data-id], :scope > .lane-frame, :scope > .lane-closed > [data-id]',
      ),
    ]
    const frames = row.filter(node => node.classList.contains('lane-frame'))
    const frame =
      frames.find(node => [...node.querySelectorAll<HTMLElement>('.on')].some(b => b.dataset.id === last)) ?? frames[0]
    if (!frame) return null
    // Measure the whole unshrunk frame, including borders, divider and padding. The menu
    // buttons were also unhidden to measure them, but are absent when everything fits.
    const natural = (node: HTMLElement) =>
      width(node) - width(node.querySelector('.lane-projects')) - width(node.querySelector('.lane-switch'))
    const gap = 2
    if (!phone && row.reduce((sum, node) => sum + natural(node) + gap, -gap) <= el.clientWidth) return null

    const members = [...frame.querySelectorAll<HTMLElement>('[data-id]:not([data-group])')]
    const selected = (b: HTMLElement) => b.classList.contains('on')
    const keep = members.find(b => b.dataset.id === last) ?? members.find(selected) ?? members[0]
    const group = frame.querySelector<HTMLElement>('[data-group]')?.dataset.id
    if (!keep || !group) return null
    const others = row.length > 2
    const outside = others ? width(el.querySelector('.lane-others')) : 0
    let used = width(row[0] ?? null) + gap + natural(frame) + outside + (outside ? gap : 0)
    if (others) used += width(frame.querySelector('.lane-switch'))
    const omit = new Set<string>()
    if (used > el.clientWidth) {
      used += width(frame.querySelector('.lane-projects'))
      // The selected member survives even if it is last. Let long titles shrink as a last resort.
      const order = members.reverse().sort((a, b) => Number(selected(a)) - Number(selected(b)))
      for (const member of order) {
        if (used <= el.clientWidth) break
        if (member === keep || !member.dataset.id) continue
        omit.add(member.dataset.id)
        used -= width(member)
      }
    }
    return { group, hidden: omit }
  } finally {
    delete el.dataset.sizing
    for (const node of hidden) node.hidden = true
  }
}

export function Lanes({ options, picked, onPick, folded = false, picks, narrow = false }: Props) {
  const t = useT()
  const control = useRef<HTMLDivElement>(null)
  const [visibleCount, setVisibleCount] = useState<number | null>(null)
  const framed = !!options?.some(o => o.memberOf)
  const [layout, setLayout] = useState<Compact | null>(null)
  useLaneFades(control)
  const lit = litLanes(picked)
  const total = options?.length ?? 0

  // On desktop (> 760px), compute how many tabs fit before showing "+N more".
  // On phone (<= 760px), show all tabs in the horizontal scroll strip.
  const optionKey =
    (framed ? JSON.stringify([lit, t.lang]) : '') +
    (options ? options.map(o => `${o.id}:${o.title}:${o.waiting ?? ''}`).join('|') : '')
  // biome-ignore lint/correctness/useExhaustiveDependencies: optionKey tracks option titles/count
  useLayoutEffect(() => {
    const el = control.current
    if (!el || folded || !options?.length) {
      setVisibleCount(null)
      return
    }
    const measure = () => {
      const phone = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches
      if (framed) {
        setLayout(fitFrame(el, phone, lit.at(-1)))
        setVisibleCount(null)
        return
      }
      if (phone) {
        setVisibleCount(null)
        return
      }
      const available = el.clientWidth
      if (!available) return
      const buttons = Array.from(el.querySelectorAll<HTMLElement>('button[data-id]'))
      if (!buttons.length) return
      // Measure natural widths; temporarily unhide overflowed tabs synchronously so resize
      // measurements see every tab's true width without oscillation.
      const prevHidden = buttons.map(b => b.hidden)
      for (const b of buttons) b.hidden = false
      const widths = buttons.map(b => b.offsetWidth)
      buttons.forEach((b, i) => {
        b.hidden = prevHidden[i] ?? false
      })
      const gap = 2
      const fullWidth = widths.reduce((sum, w, i) => sum + (i ? gap : 0) + w, 0)
      if (fullWidth <= available) {
        setVisibleCount(null)
        return
      }
      let used = 0
      let fit = 1
      for (let i = 0; i < widths.length; i++) {
        const next = used + (i ? gap : 0) + (widths[i] ?? 0)
        if (next + MORE_W > available && i > 0) break
        used = next
        fit = i + 1
      }
      setVisibleCount(fit < widths.length ? fit : null)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [optionKey, folded, total, framed])

  const hiddenCount = visibleCount !== null && options ? Math.max(0, options.length - visibleCount) : 0
  const hiddenActive =
    visibleCount !== null && options ? options.slice(visibleCount).some(o => lit.includes(o.id)) : false
  // Picking a group changes the menu itself. Close it so the next open has the new lanes.
  const grouped = options?.some(o => o.group)
  const menuPick = (id: string) => {
    onPick(id)
    // A menu anchor may disappear with its group. Keep keyboard focus on the new selection.
    requestAnimationFrame(() => {
      const buttons = control.current?.querySelectorAll<HTMLElement>('button[data-id]:not([hidden])')
      if (!buttons) return
      const target =
        [...buttons].find(button => button.dataset.id === id) ??
        [...buttons].find(button => button.classList.contains('on'))
      target?.focus({ preventScroll: true })
    })
  }
  const choices = options
    ? {
        label: t('tb.lanes'),
        options: grouped
          ? options.map(o =>
              o.waiting ? { ...o, title: `${o.title} · ${o.waiting} ${t('sum.needYou', { n: o.waiting })}` } : o,
            )
          : options,
        picked: lit,
        tint: false,
        ...(!grouped && { toggled }),
        onPick: grouped ? menuPick : onPick,
      }
    : null

  const compact = framed ? layout : null
  const others =
    compact && options
      ? options.filter(o => o.id !== 'all' && o.id !== compact.group && o.memberOf !== compact.group)
      : []
  const tab = (o: LaneOption, overflowed: boolean) => {
    const active = lit.includes(o.id)
    const back = framed && o.id === 'all'
    const label = o.group
      ? t('tb.laneGroup', { title: o.title })
      : o.memberOf
        ? t('tb.lanesPick', { title: o.title })
        : back
          ? t('tb.allGroups')
          : ''
    const waiting = o.waiting ? `${o.waiting} ${t('sum.needYou', { n: o.waiting })}` : ''
    return (
      <button
        type="button"
        key={o.id}
        className={classNames(
          'lane-tab',
          active && 'on',
          overflowed && 'lane-over',
          o.sub && 'lane-sub',
          back && 'lane-back',
        )}
        data-id={o.id}
        data-group={o.group ? '' : undefined}
        aria-label={label ? [label, waiting].filter(Boolean).join(', ') : undefined}
        aria-pressed={active}
        hidden={overflowed}
        onClick={() => onPick(o.id)}
      >
        {back && <ChevLeftIcon />}
        {o.group && <LayersIcon />}
        {o.color && <span className="lane-dot" style={{ '--lane': o.color }} aria-hidden="true" />}
        <span className="lane-tab-title">{o.title}</span>
        {!!o.waiting && (
          <span className="lane-wait" title={waiting}>
            {o.waiting}
          </span>
        )}
      </button>
    )
  }

  const menu = (kind: 'lane-others' | 'lane-switch' | 'lane-projects', list: LaneOption[], title?: string) => {
    const name = title ? t('tb.groupMembers', { title }) : t('tb.otherGroups')
    const selected = list.filter(o => lit.includes(o.id)).length
    const label = selected ? t('tb.menuSelected', { name, n: selected }) : name
    return (
      <button
        type="button"
        className={classNames('lane-tab lane-more', kind, selected > 0 && 'on')}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={picks?.expanded === kind}
        hidden={!list.length}
        onClick={e =>
          choices &&
          picks?.open(kind, e.currentTarget, e.detail === 0, {
            ...choices,
            label,
            options: choices.options.filter(o => list.some(entry => entry.id === o.id)),
          })
        }
      >
        {kind === 'lane-others' && <MoreIcon />}
        {title && <span>{t('tb.groupMore', { n: list.length })}</span>}
        <DownIcon />
      </button>
    )
  }

  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: group keeps horizontal flex sizing without fieldset min-inline-size */}
      <div
        className={classNames('lane-tabs', framed && 'lane-open')}
        id="lanes"
        role="group"
        aria-label={t('tb.lanes')}
        hidden={folded}
        ref={control}
      >
        {options?.map((o, idx) => {
          if (o.memberOf) return null
          const hidden = compact
            ? o.id !== 'all' && o.id !== compact.group
            : !framed && visibleCount !== null && idx >= visibleCount
          if (o.id === 'all')
            return (
              <Fragment key={o.id}>
                {tab(o, false)}
                {framed && menu('lane-others', others)}
              </Fragment>
            )
          if (!o.group) return tab(o, hidden)
          const members = options.filter(m => m.memberOf === o.id)
          const open = members.length > 0
          const omitted = members.filter(m => compact?.hidden.has(m.id))
          return (
            <span key={o.id} className={open ? 'lane-frame' : 'lane-closed'} hidden={open && hidden}>
              {tab(o, hidden)}
              {open && menu('lane-switch', compact?.group === o.id ? others : [])}
              {members.map(m => tab(m, hidden || !!compact?.hidden.has(m.id)))}
              {open && menu('lane-projects', omitted, o.title)}
            </span>
          )
        })}
        {hiddenCount > 0 && choices && (
          <button
            type="button"
            className={classNames('lane-tab lane-more', hiddenActive && 'on')}
            id="lanes-more"
            aria-haspopup="menu"
            aria-expanded={picks?.expanded === 'lanes'}
            onClick={e => picks?.open('lanes', e.currentTarget, e.detail === 0, choices)}
          >
            <span>{t('tb.moreLanes', { n: hiddenCount })}</span>
            <DownIcon />
          </button>
        )}
      </div>
      {folded && choices && (
        <SegmentPick
          of="lanes"
          name="tb.lanesPick"
          nameMany="tb.lanesPicked"
          choices={choices}
          picks={picks}
          allTitle={narrow ? t('tb.lanesAll') : undefined}
        />
      )}
    </>
  )
}

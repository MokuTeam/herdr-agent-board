// Flat typographic lane tabs (#651, Hybrid B+C header): "All" plus each category with its small
// color square and crisp 2px bottom underline when active. On desktop, overflowing tabs fold cleanly
// into a single "+N more" menu button (picks.open); on phone widths (<= 760px), all lanes sit in a
// smooth horizontal scrollable strip with edge fades. Also supports `folded` for single-picker mode.
// An open group (#1701) shares one frame with its members and keeps the pick visible on either layout.
// A picked project shares that frame with its parts. All keeps the compact secondary tabs.
import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import { useLaneFades } from '../hooks/useLaneFades.ts'
import type { SegmentPicks } from '../hooks/useSegmentPicks.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { type LanePicks, litLanes, toggledLane } from '../models/lane-picks.ts'
import type { LaneOption } from '../models/toolbar.ts'
import { classNames } from './class-names.ts'
import { ChevIcon, ChevLeftIcon, DownIcon, LayersIcon, MoreIcon, PinGlyph } from './icons.tsx'
import { SegmentPick } from './SegmentPick.tsx'

interface Props {
  /** null before the first board: the control stays empty. */
  options: LaneOption[] | null
  /** The lanes picked (models/lane-picks.ts); none: every lane. */
  picked: LanePicks
  twoRows?: boolean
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

/** Both layouts keep the tab order for the digit keys. A compact frame also hides its neighbors. */
type Compact = { group?: string; hidden: Set<string> }

const width = (node: HTMLElement | null) => node?.getBoundingClientRect().width || node?.offsetWidth || 0

/** The frame and each separate row use the same priority and reserve their actual menu width. */
function fitTabs(
  members: HTMLElement[],
  keep: HTMLElement | undefined,
  available: number,
  used: number,
  more: HTMLElement | null,
  omit: Set<string>,
) {
  if (used <= available) return
  used += width(more)
  const selected = (b: HTMLElement) => b.classList.contains('on')
  const order = members.reverse().sort((a, b) => Number(selected(a)) - Number(selected(b)))
  for (const member of order) {
    if (used <= available) break
    if (member === keep || !member.dataset.id) continue
    omit.add(member.dataset.id)
    used -= width(member)
  }
}

function fitGroups(el: HTMLElement, phone: boolean, last: string | undefined, stacked: boolean): Compact | null {
  const hidden = [...el.querySelectorAll<HTMLElement>('[hidden]')]
  for (const node of hidden) node.hidden = false
  el.dataset.sizing = ''
  try {
    const omit = new Set<string>()
    if (stacked) {
      for (const level of el.querySelectorAll<HTMLElement>('.lane-level')) {
        const tabs = [...level.querySelectorAll<HTMLElement>('[data-id]:not([data-id="all"],[data-pinned])')]
        const keep =
          level.querySelector<HTMLElement>('.lane-current') ??
          tabs.find(b => b.dataset.id === last) ??
          tabs.find(b => b.classList.contains('on')) ??
          tabs[0]
        // An upper menu with picks from other groups is needed even if all group titles fit.
        const controls = [...level.querySelectorAll<HTMLElement>(':scope > :not(.lane-more)')]
        const more = level.querySelector<HTMLElement>('.lane-more')
        if (level.hasAttribute('data-extra') && more) controls.push(more)
        fitTabs(
          tabs,
          keep,
          level.clientWidth,
          controls.reduce((sum, c) => sum + width(c), 0),
          level.hasAttribute('data-extra') ? null : more,
          omit,
        )
      }
      return { hidden: omit }
    }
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

    const members = [...frame.querySelectorAll<HTMLElement>('[data-id]:not([data-group],[data-parts])')]
    const selected = (b: HTMLElement) => b.classList.contains('on')
    const keep = members.find(b => b.dataset.id === last) ?? members.find(selected) ?? members[0]
    const group = frame.querySelector<HTMLElement>('[data-group],[data-parts]')?.dataset.id
    if (!keep || !group) return null
    // The route back to the group is a top-level control, like a pin. Fit parts in the remaining space.
    const reserved = row.filter(node => node.matches('[data-pinned],.lane-ancestor'))
    const others = row.length > 2 + reserved.length
    const outside = others ? width(el.querySelector('.lane-others')) : 0
    let used = width(row[0] ?? null) + gap + natural(frame) + outside + (outside ? gap : 0)
    for (const node of reserved) used += width(node) + gap
    if (others) used += width(frame.querySelector('.lane-switch'))
    fitTabs(members, keep, el.clientWidth, used, frame.querySelector('.lane-projects'), omit)
    return { group, hidden: omit }
  } finally {
    delete el.dataset.sizing
    for (const node of hidden) node.hidden = true
  }
}

export function Lanes({ options, picked, onPick, folded = false, picks, narrow = false, twoRows = false }: Props) {
  const t = useT()
  const control = useRef<HTMLDivElement>(null)
  const [visibleCount, setVisibleCount] = useState<number | null>(null)
  const project = options?.find(o => o.parts)
  const grouped = !!project || options?.some(o => o.group)
  const pinCount = options?.filter(o => o.alwaysShow).length ?? 0
  const stacked = !!(twoRows && grouped && !folded)
  const framed = !stacked && !!options?.some(o => o.memberOf)
  const parent = framed && project?.parentGroup ? options?.find(o => o.id === project.parentGroup) : undefined
  const [layout, setLayout] = useState<Compact | null>(null)
  useLaneFades(control)
  const lit = litLanes(picked)
  const total = options?.length ?? 0

  // A plain row keeps its original desktop overflow and phone scroll behavior.
  const optionKey =
    (framed || stacked ? JSON.stringify([lit, t.lang, parent?.id]) : '') +
    (options ? options.map(o => `${o.id}:${o.title}:${o.waiting ?? ''}:${o.memberOf ?? ''}`).join('|') : '')
  // biome-ignore lint/correctness/useExhaustiveDependencies: optionKey tracks option titles/count
  useLayoutEffect(() => {
    const el = control.current
    if (!el || folded || !options?.length) {
      setVisibleCount(null)
      return
    }
    const measure = () => {
      const phone = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches
      if (framed || stacked) {
        setLayout(fitGroups(el, phone, lit.at(-1), stacked))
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
      if (pinCount) el.dataset.sizing = ''
      const widths = buttons.map(b => b.offsetWidth)
      if (pinCount) delete el.dataset.sizing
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
      fit = Math.max(fit, 1 + pinCount)
      setVisibleCount(fit < widths.length ? fit : null)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(measure)
    if (stacked) {
      for (const row of el.querySelectorAll('.lane-level')) ro.observe(row)
    } else ro.observe(el)
    return () => ro.disconnect()
  }, [optionKey, folded, total, framed, stacked, pinCount])

  const hiddenCount = visibleCount !== null && options ? Math.max(0, options.length - visibleCount) : 0
  const hiddenActive =
    visibleCount !== null && options ? options.slice(visibleCount).some(o => lit.includes(o.id)) : false
  // Picking a group changes the menu itself. Close it so the next open has the new lanes.
  const menuPick = (id: string, origin?: HTMLButtonElement) => {
    onPick(id)
    // A menu anchor may disappear with its group. Keep keyboard focus on the new selection.
    requestAnimationFrame(() => {
      // A second key can already have focused the next tab before this frame.
      if (origin && document.activeElement !== document.body && document.activeElement !== origin) return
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
        ...(!grouped && !pinCount && { toggled }),
        onPick: grouped ? menuPick : onPick,
      }
    : null

  // Manual picks can span several groups. Show the last picked member's group below.
  const openId = stacked
    ? picked.emptyParent
      ? `group:${picked.emptyParent}`
      : [...picked]
          .reverse()
          .map(id => {
            const option = options?.find(o => o.id === id)
            return option?.parts ? id : option?.memberOf
          })
          .find(Boolean)
    : undefined
  const openGroup = openId ? options?.find(o => o.id === openId) : undefined
  const compact = framed && layout?.group ? layout : null
  const others =
    compact && options
      ? options.filter(
          o =>
            !o.alwaysShow &&
            o.id !== 'all' &&
            o.id !== parent?.id &&
            o.id !== compact.group &&
            o.memberOf !== compact.group,
        )
      : []
  const tab = (o: LaneOption, overflowed: boolean) => {
    const active = lit.includes(o.id)
    const current = openId === o.id
    const back = framed && o.id === 'all'
    const label = o.alwaysShow
      ? t('tb.pinnedLane', { title: o.title })
      : o.group
        ? t('tb.laneGroup', { title: o.title })
        : o.memberOf
          ? t(o.sub ? 'sub.pick' : 'tb.lanesPick', { title: o.title })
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
          current && 'lane-current',
          overflowed && 'lane-over',
          o.sub && (!project || project.id !== o.memberOf) && 'lane-sub',
          back && 'lane-back',
          o === parent && 'lane-ancestor',
        )}
        data-id={o.id}
        data-group={o.group ? '' : undefined}
        data-parts={o.parts ? '' : undefined}
        data-pinned={o.alwaysShow ? '' : undefined}
        aria-label={label ? [label, waiting].filter(Boolean).join(', ') : undefined}
        aria-pressed={active}
        aria-expanded={stacked && (o.group || o.parts) ? current : undefined}
        hidden={overflowed}
        onClick={e => {
          // Opening a project moves its tab to another parent. Restore keyboard focus there.
          if (!e.detail && (project || options?.some(p => p.sub && p.id.startsWith(`${o.id}/`))))
            menuPick(o.id, e.currentTarget)
          else onPick(o.id)
        }}
      >
        {back && <ChevLeftIcon />}
        {o.group && <LayersIcon />}
        {o.alwaysShow && <PinGlyph />}
        {o.color && !o.alwaysShow && <span className="lane-dot" style={{ '--lane': o.color }} aria-hidden="true" />}
        <span className="lane-tab-title">{o.title}</span>
        {!!o.waiting && (
          <span className="lane-wait" title={waiting}>
            {o.waiting}
          </span>
        )}
        {current && <DownIcon />}
      </button>
    )
  }

  const menu = (kind: 'lane-others' | 'lane-switch' | 'lane-projects', list: LaneOption[], title?: string) => {
    const name = title
      ? t(project && list[0]?.memberOf === project.id ? 'sub.more' : 'tb.groupMembers', { title })
      : t('tb.otherGroups')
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
        {!stacked && kind === 'lane-others' && <MoreIcon />}
        {(title || stacked) && <span>{t('tb.groupMore', { n: list.length })}</span>}
        <DownIcon />
      </button>
    )
  }

  if (stacked && options) {
    const whole = openGroup?.parts
      ? lit.includes(openGroup.id) && !picked.ownOnly?.includes(openGroup.id)
      : picked.group === openGroup?.title
    const upper = options.filter(o => !o.memberOf)
    const lower = openId ? options.filter(o => o.memberOf === openId) : []
    const hidden = (o: LaneOption) => layout?.hidden.has(o.id) ?? false
    const otherPicks = options.filter(o => o.memberOf && o.memberOf !== openId && lit.includes(o.id))
    return (
      <div className="lane-tabs lane-rows" id="lanes" ref={control}>
        <fieldset
          className="lane-level lane-upper"
          data-extra={otherPicks.length ? '' : undefined}
          aria-label={t('tb.lanes')}
        >
          {upper.map(o => tab(o, hidden(o)))}
          {menu('lane-others', [...upper.filter(hidden), ...otherPicks])}
        </fieldset>
        <fieldset className="lane-level lane-lower" aria-label={openGroup?.title} aria-hidden={!openGroup}>
          {openGroup && (
            <>
              <span className="lane-parent">
                <LayersIcon />
                <span className="lane-tab-title">{openGroup.title}</span>
                <ChevIcon />
              </span>
              <button
                type="button"
                className={classNames('lane-tab lane-group-all', whole && 'on')}
                aria-label={t(openGroup.parts ? 'sub.all' : 'tb.allInGroup', { title: openGroup.title })}
                aria-pressed={whole}
                onClick={() => {
                  if (!openGroup.parts || !whole) onPick(openGroup.id)
                }}
              >
                {t('all')}
              </button>
              {lower.map(o => tab(o, hidden(o)))}
              {menu('lane-projects', lower.filter(hidden), openGroup.title)}
            </>
          )}
        </fieldset>
      </div>
    )
  }

  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: group keeps horizontal flex sizing without fieldset min-inline-size */}
      <div
        className={classNames(
          'lane-tabs',
          framed && 'lane-open',
          framed && (parent || (picked.group && options?.some(o => o.sub))) && 'lane-path',
        )}
        id="lanes"
        role="group"
        aria-label={t('tb.lanes')}
        hidden={folded}
        ref={control}
      >
        {options?.map((o, idx) => {
          // Move the existing group tab beside its open project, including when that project is pinned.
          // Siblings keep their own tabs when space permits and stay in the other-lanes menu otherwise.
          if (o === parent || (o.memberOf && o.memberOf !== parent?.id)) return null
          const hidden = compact
            ? o.id !== 'all' && o.id !== compact.group
            : !framed && visibleCount !== null && idx >= visibleCount
          if (o.id === 'all' || (o.alwaysShow && !o.parts))
            return (
              <Fragment key={o.id}>
                {tab(o, false)}
                {framed && idx === pinCount && menu('lane-others', others)}
              </Fragment>
            )
          if (!o.group && !o.parts) return tab(o, hidden)
          // Returning to a group must expose its other projects before drilling into any parts.
          const members = options.filter(m => m.memberOf === o.id && !(picked.group && m.sub))
          const open = members.length > 0
          const omitted = members.filter(m => compact?.hidden.has(m.id))
          return (
            <Fragment key={o.id}>
              {o.parts && parent && tab(parent, false)}
              <span className={open ? 'lane-frame' : 'lane-closed'} hidden={open && hidden}>
                {tab(o, hidden)}
                {open && menu('lane-switch', compact?.group === o.id ? others : [])}
                {members.map(m => tab(m, hidden || !!compact?.hidden.has(m.id)))}
                {open && menu('lane-projects', omitted, o.title)}
              </span>
              {o.parts && idx === pinCount && menu('lane-others', others)}
            </Fragment>
          )
        })}
        {hiddenCount > 0 && choices && (
          <button
            type="button"
            className={classNames('lane-tab lane-more', hiddenActive && 'on')}
            id="lanes-more"
            aria-haspopup="menu"
            aria-expanded={picks?.expanded === 'lanes'}
            onClick={e =>
              picks?.open(
                'lanes',
                e.currentTarget,
                e.detail === 0,
                pinCount ? { ...choices, options: choices.options.filter(o => !o.alwaysShow) } : choices,
              )
            }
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

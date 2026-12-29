import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { assignedKeys, inheritedRoles } from '../../../../src/core/lane-roles.ts'
import type { BoardCategory, BoardSubLane, Swatch } from '../../../../src/core/payload.ts'
import { ApiError, api, errorText } from '../../api/client.ts'
import { launchApi } from '../../api/launch.ts'
import { useHeld } from '../../hooks/useHeld.ts'
import { useLatest } from '../../hooks/useLatest.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { catOf, subOf } from '../../models/board-view.ts'
import {
  categoryCounts,
  draftColor,
  type FolderSources,
  paletteAfter,
  profileChoices,
} from '../../models/categories.ts'
import { reducedMotion } from '../../models/spring.ts'
import { sendError } from '../../models/team.ts'
import { confirmError, ownerPost } from '../../models/team-confirm.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { classNames } from '../class-names.ts'
import { ChevronGlyph, GripGlyph, LayersIcon, MoreIcon, NewIcon } from '../icons.tsx'
import { Panel } from '../panel/Panel.tsx'
import { CategoryDraft } from './CategoryDraft.tsx'
import { type CategoryEdit, CategoryRow } from './CategoryRow.tsx'
import { Address, Recipients, type Selection, useDirectory } from './Masters.tsx'
import { type MenuTarget, movable, ProjectMenu } from './ProjectMenu.tsx'
import { type Destination, useProjectDrag } from './useProjectDrag.ts'

export interface CategoriesPanelProps {
  open: boolean
  /** Opened at a lane (its head on the board, a lane just made): a new object for each opening; `part` 'subs': at its sub-lanes (#1251). */
  focus: { id: string; part?: 'subs' } | null
  onClose(): void
  /** Open the panel at lane `id`. */
  onOpen(id: string): void
}

/** After a lane is made: the live stream brings it, then the panel goes to it. */
const NEW_LANE_MS = 300

export function CategoriesPanel({ open, focus, onClose, onOpen }: CategoriesPanelProps) {
  const t = useT()
  const { data, ui, canEdit, toast } = useBoardContext()
  const list = useRef<HTMLDivElement>(null)
  // The "new category" form, with the color it picked when it opened.
  const [draft, setDraft] = useState<{ color: Swatch; parent?: string; group?: string } | null>(null)
  // The row whose swatches are open; one at a time.
  const [palette, setPalette] = useState<string | null>(null)
  // Folders of recent sessions (GET /api/launch/options), asked for at each opening.
  const [recent, setRecent] = useState<string[]>([])
  const latest = useLatest({ canEdit, t, toast, data })

  useEffect(() => {
    if (!open) return
    let here = true
    void launchApi.options().then(options => {
      if (here && options) setRecent(options.recent)
    })
    return () => {
      here = false
    }
  }, [open])

  const edit: CategoryEdit = useCallback(
    async body => {
      const { canEdit, t, toast } = latest.current
      // The panel's controls are off while the board cannot edit.
      if (!canEdit) return false
      try {
        // The mark widens what agents may post (#1676): Team's route, behind the passkey when that is on.
        if (body.op === 'plain-name')
          await ownerPost('/api/team/lane-word', { lane: body.id, word: body.word, on: body.on })
        else await api.post('/api/categories', body)
        return true
      } catch (err) {
        // Team's route asks as "Send" does: a closed window is no error, and from a node's page or a
        // phone it waits for the owner at the computer.
        if (body.op !== 'plain-name') toast(errorText(err, t), true)
        else if (err instanceof ApiError && err.reply.error === 'confirm') toast(sendError('confirm', t), false)
        else if (!(err instanceof ApiError && err.reply.error === 'cancelled'))
          toast(confirmError(err, t) ?? errorText(err, t), true)
        return false
      }
    },
    [latest],
  )

  const [expanded, setExpanded] = useState<string | null>(focus?.id ?? null)
  const [menu, setMenu] = useState<MenuTarget | null>(null)
  const [empty, setEmpty] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const directory = useDirectory()
  const [undo, setUndo] = useState<(Selection & { title: string }) | null>(null)
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(null), 10000)
    return () => clearTimeout(timer)
  }, [undo])
  async function assign(selection: Selection, previous?: { key: string; title: string }) {
    if (!canEdit || saving) return
    closeMenu()
    setSaving(true)
    setError('')
    setUndo(null)
    try {
      const reply = await api.post('/api/categories', { op: 'lane-master', ...selection })
      if (previous && typeof reply.at === 'number') setUndo({ ...selection, ...previous, expected: reply.at })
      if (reply.warning) toast(String(reply.warning), true)
    } catch (err) {
      setError(err instanceof ApiError && err.reply.error === 'stale' ? t('cats.staleRole') : t('cats.failed'))
    } finally {
      setSaving(false)
    }
  }
  const [error, setError] = useState('')
  const landing = useRef<(({ id: string; to?: Destination } | { group: string }) & { slot?: number }) | null>(null)
  const { drag, start, ghost } = useProjectDrag(list, open && canEdit && !saving, move)
  const shown = useHeld(data, !!drag)
  const moves = useHeld(ui.moves, !!drag)
  const projects = shown?.categories ?? []
  const groups = new Map<string, BoardCategory[]>()
  for (const c of projects) {
    const name = c.nodeOnly ? '' : (c.group ?? '')
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name)?.push(c)
  }
  for (const name of empty) if (!groups.has(name)) groups.set(name, [])
  const loose = groups.get('') ?? []
  groups.delete('')
  groups.set('', loose)

  // Use the stored order, before this page collects all loose categories at the end.
  const top = [...new Set(projects.filter(movable).map(c => (c.group ? `group:${c.group}` : `category:${c.id}`)))]
  async function shift(block: string, neighbor: string, direction: -1 | 1) {
    if (!menu) return
    closeMenu()
    const ok = await save({ op: 'top-step', block, neighbor, direction })
    landing.current = {
      ...('id' in menu ? { id: menu.id } : { group: menu.group }),
      ...(ok && { slot: top.indexOf(neighbor) }),
    }
  }
  function closeMenu() {
    setMenu(null)
    menu?.origin.focus({ preventScroll: true })
  }
  async function save(body: Record<string, unknown>) {
    setSaving(true)
    setError('')
    const ok = await edit(body)
    setSaving(false)
    if (!ok) setError(t('cats.failed'))
    return ok
  }
  async function move(c: BoardCategory, to: Destination) {
    setMenu(null)
    if (to.sub) {
      const peers = c.subLanes?.filter(s => s.configured) ?? []
      const index = peers.findIndex(s => s.id === to.sub)
      if (index < 0 || (peers[index + 1]?.id ?? null) === to.before) return
      const id = `${c.id}/${to.sub}`
      landing.current = { id, to }
      if (!(await save({ op: 'sub-move', id: c.id, sub: to.sub, before: to.before }))) landing.current = { id }
      return
    }
    const peers = groups.get(to.group)?.filter(movable) ?? []
    if ((c.group ?? '') === to.group && (peers[peers.indexOf(c) + 1]?.id ?? null) === to.before) return
    landing.current = { id: c.id, to }
    if (!(await save({ op: 'move', id: c.id, ...to }))) {
      landing.current = { id: c.id }
    }
  }
  // The stream can arrive before the POST returns. Keep the old layout until the
  // server confirms the move, then reveal the actual destination just once.
  useLayoutEffect(() => {
    const pending = landing.current
    if (!pending || saving) return
    if (
      pending.slot !== undefined &&
      top[pending.slot] !== ('id' in pending ? `category:${pending.id}` : `group:${pending.group}`)
    )
      return
    let button: HTMLElement | null | undefined
    if ('id' in pending) {
      if (pending.to) {
        const to = pending.to
        const peers = to.sub
          ? (projects.find(c => c.id === pending.id.split('/')[0])?.subLanes?.filter(s => s.configured) ?? [])
          : (groups.get(to.group)?.filter(movable) ?? [])
        const i = peers.findIndex(c => c.id === (to.sub ?? pending.id))
        if (i < 0 || (peers[i + 1]?.id ?? null) !== pending.to.before) return
      }
      const row = [...(list.current?.querySelectorAll<HTMLElement>('.cat-project,.cat-part') ?? [])].find(
        el => el.dataset.id === pending.id,
      )
      if (!row) return
      button = row.querySelector<HTMLElement>('.cat-more')
    } else {
      if (!groups.has(pending.group)) return
      const section = [...(list.current?.querySelectorAll<HTMLElement>('.cat-section') ?? [])].find(
        el => el.dataset.group === pending.group,
      )
      button =
        section?.querySelector<HTMLElement>('.cat-section-title button') ??
        list.current?.parentElement?.querySelector<HTMLElement>('.cat-new-group')
    }
    landing.current = null
    button?.focus({ preventScroll: true })
    button?.scrollIntoView({ block: 'nearest' })
  })
  async function change(from: string, group: string) {
    closeMenu()
    if (from === group) return
    const local = !from || !groups.get(from)?.length
    if (!local && !(await save({ op: 'group', from, group }))) {
      landing.current = { group: from }
      return
    }
    landing.current = { group }
    setEmpty(names => [...names.filter(g => g !== from), ...(local && group ? [group] : [])])
  }
  useEffect(() => {
    if (!open) {
      setMenu(null)
      setUndo(null)
      setEmpty([])
      setError('')
      landing.current = null
    }
  }, [open])
  const counts = categoryCounts(shown?.items ?? [], it => catOf(moves, it))
  const profiles = profileChoices(shown?.profiles)
  const folders: FolderSources = {
    sessions: (shown?.items ?? []).map(it => ({ ...it, category: catOf(moves, it) })),
    recent,
  }
  // Sessions per sub-lane of a lane (#1251), only while sub-lanes are on.
  const subCount =
    shown?.subLanes === true
      ? (lane: string, sub: string) =>
          (shown.items ?? []).filter(it => catOf(moves, it) === lane && subOf(moves, it) === sub).length
      : null

  function add(parent?: string, group?: string) {
    closeMenu()
    if (parent) setExpanded(null)
    setDraft({ color: draftColor(projects, shown?.swatches ?? []), ...(parent && { parent }), ...(group && { group }) })
  }
  function field(id: string, selector: string) {
    closeMenu()
    setExpanded(id)
    requestAnimationFrame(() => {
      const row = [...(list.current?.querySelectorAll<HTMLElement>('.cat-project,.cat-part') ?? [])].find(
        el => el.dataset.id === id,
      )
      const input = row?.querySelector<HTMLInputElement>(selector)
      input?.focus()
      input?.select()
    })
  }
  useLayoutEffect(() => {
    if (!focus) return
    setExpanded(focus.part === 'subs' ? null : focus.id)
    const rows = list.current?.querySelectorAll<HTMLElement>('.cat-project,.cat-part') ?? []
    const row = [...rows].find(r => r.dataset.id === focus.id)
    if (!row) return
    row.querySelector('.cat-line')?.scrollIntoView({ block: 'center' })
    const current = latest.current.data
    if (
      focus.part === 'subs' &&
      current?.subLanes !== false &&
      row.querySelector(':scope > .cat-line .cat-more:enabled')
    )
      setDraft({ parent: focus.id, color: draftColor(current?.categories ?? [], current?.swatches ?? []) })
    if (!reducedMotion.matches)
      row.animate([{ boxShadow: '0 0 0 3px var(--lane)' }, { boxShadow: 'var(--shadow-card)' }], {
        duration: 1200,
        easing: 'ease-out',
      })
  }, [focus, latest])

  const form = draft && (
    <CategoryDraft
      key={draft.parent ?? draft.group ?? ''}
      color={draft.color}
      {...(draft.parent && { part: true })}
      disabled={!canEdit}
      edit={body =>
        draft.parent
          ? edit({ op: 'sub-create', id: draft.parent, sub: body.id, title: body.title })
          : edit({ ...body, ...(draft.group && { group: draft.group }) })
      }
      onCreated={made => {
        if (draft.parent) {
          landing.current = { id: `${draft.parent}/${made.id}` }
          setDraft(null)
          return
        }
        setDraft(null)
        toast(t('cat.created', { title: t('q', { s: made.title }) }))
        setTimeout(() => onOpen(made.id), NEW_LANE_MS)
      }}
      onCancel={() => setDraft(null)}
    />
  )

  function renderRow(project: BoardCategory, target: Destination | null, sub?: BoardSubLane): ReactNode {
    const c: BoardCategory = sub
      ? { ...sub, id: `${project.id}/${sub.id}`, fallback: false, ...(project.nodeOnly && { nodeOnly: true }) }
      : project
    const canMove = movable(project) && c.configured
    const count = sub ? (subCount?.(project.id, sub.id) ?? 0) : (counts.get(c.id) ?? 0)
    const parts = !sub && subCount && project.configured ? project.subLanes : undefined
    const partTarget = drag?.project.id === project.id && drag.to?.sub ? drag.to : null
    const show = expanded === c.id
    const label = t(sub ? 'sub.actions' : 'cats.actions', { title: c.title })
    return (
      <div
        key={c.id}
        className={classNames(
          sub ? 'cat-part' : 'cat-project',
          menu && 'id' in menu && menu.id === project.id && menu.sub === sub?.id && 'cat-highlight',
          canMove && 'movable',
          drag?.project.id === project.id && drag.part?.id === sub?.id && 'cat-source',
          target?.before === (sub?.id ?? c.id) && 'cat-before',
        )}
        data-id={c.id}
        data-sub={sub?.id}
        style={{ '--lane': c.color }}
      >
        <div className="cat-line">
          <button
            type="button"
            disabled={!canMove || !canEdit || saving}
            className="handle"
            tabIndex={-1}
            title={t('cat.handle')}
            aria-label={label}
            onPointerDown={e => start(e, project, sub)}
            onClick={e => {
              if (!e.detail) setMenu({ origin: e.currentTarget, id: project.id, ...(sub && { sub: sub.id }) })
            }}
          >
            <GripGlyph />
          </button>
          <div className="cat-identity">
            <button
              type="button"
              className="cat-summary"
              aria-expanded={show}
              title={c.title}
              onClick={event => {
                const button = event.currentTarget
                if (!show)
                  requestAnimationFrame(() =>
                    button.closest('[data-id]')?.querySelector('.cat-settings')?.scrollIntoView({ block: 'nearest' }),
                  )
                setPalette(null)
                setExpanded(show ? null : c.id)
              }}
            >
              <i />
              <strong>{c.title}</strong>
              <span title={t('cat.sessions', { n: count })}>{count}</span>
              <ChevronGlyph />
            </button>
            <Address id={c.id} />
          </div>
          <Recipients
            directory={directory}
            roles={sub ? inheritedRoles(project.laneMaster, sub.laneMaster) : c.laneMaster}
          />
          {canMove && (
            <button
              type="button"
              disabled={!canEdit || saving}
              aria-label={label}
              title={label}
              aria-haspopup="dialog"
              className="cat-more"
              onClick={e => setMenu({ origin: e.currentTarget, id: project.id, ...(sub && { sub: sub.id }) })}
            >
              <MoreIcon />
            </button>
          )}
        </div>
        <div hidden={!show} className="cat-settings">
          <CategoryRow
            category={c}
            count={count}
            swatches={shown?.swatches ?? []}
            disabled={!canEdit || !!c.nodeOnly}
            paletteOpen={palette === c.id}
            onSwatch={() => setPalette(was => paletteAfter(was, c))}
            onPicked={() => setPalette(null)}
            edit={edit}
            profiles={sub ? null : profiles}
            folders={folders}
            team={!sub && shown?.teamRev !== undefined}
            {...(sub && { part: { lane: project, sub } })}
          />
        </div>

        {!sub && draft?.parent === project.id && shown?.subLanes !== false && canMove && form}
        {!!parts?.length && (
          <div className="cat-parts" data-parent={project.id}>
            {parts.map(part => renderRow(project, partTarget, part))}
            {partTarget?.before === null && <div className="cat-end" />}
          </div>
        )}
      </div>
    )
  }

  return (
    <Panel
      id="cats-sheet"
      kind="categories"
      open={open}
      onClose={() => {
        setDraft(null)
        onClose()
      }}
      title={<h2>{t('cats.title')}</h2>}
    >
      <div className="sheet-body cats-body">
        <div className="cat-tools">
          <button
            type="button"
            className="button primary"
            id="cat-new"
            disabled={!canEdit || !!draft || saving}
            onClick={() => add()}
          >
            <NewIcon />
            {t('cats.new')}
          </button>
          <button
            type="button"
            className="button cat-new-group"
            disabled={!canEdit || saving}
            onClick={e => setMenu({ origin: e.currentTarget, group: '' })}
          >
            <NewIcon />
            {t('cat.group')}
          </button>
          <span>{t('cats.count', { n: projects.length })}</span>
        </div>
        {assignedKeys(projects).size > 0 && <p className="cat-role-hint">{t('cats.roleHint')}</p>}
        {error && (
          <p className="cat-error" role="alert">
            {error}
          </p>
        )}
        <div id="cat-draft">{!draft?.parent && !draft?.group && form}</div>

        <div className="cats-list" id="cats-list" ref={list} aria-busy={saving}>
          {[...groups].map(([group, rows]) => {
            const target = !drag?.part && drag?.to?.group === group ? drag.to : null
            if (!rows.length && groups.size === 1) return null
            return (
              <section key={group} className={`cat-section${target ? ' cat-target' : ''}`} data-group={group}>
                {groups.size > 1 && (
                  <div className="cat-section-title">
                    {group && <LayersIcon />}
                    <strong>{group || t('cat.noGroup')}</strong>
                    <span>{rows.length}</span>
                    {group && (
                      <button
                        type="button"
                        aria-label={t('cats.groupMenu', { title: group })}
                        className="cat-more"
                        disabled={!canEdit || saving}
                        onClick={e => setMenu({ origin: e.currentTarget, group })}
                      >
                        <MoreIcon />
                      </button>
                    )}
                  </div>
                )}
                {draft?.group === group && form}
                {!rows.length && <div className="cat-empty">{t('cats.emptyGroup')}</div>}
                {rows.map(c => renderRow(c, target))}
                {target?.before === null && <div className="cat-end" />}
              </section>
            )
          })}
        </div>
        {undo && (
          <div className="cat-role-undo" role="status">
            <span>✓ {t('cats.updatedRole', { title: undo.title })}</span>
            <button
              type="button"
              disabled={saving || !canEdit}
              onClick={() => void assign({ id: undo.id, role: undo.role, key: undo.key, expected: undo.expected })}
            >
              {t('cats.undoRole')}
            </button>
          </div>
        )}
        {menu &&
          canEdit &&
          ('id' in menu
            ? projects.some(
                c =>
                  c.id === menu.id &&
                  movable(c) &&
                  (!menu.sub || c.subLanes?.some(sub => sub.configured && sub.id === menu.sub)),
              )
            : groups.has(menu.group)) && (
            <ProjectMenu
              key={'id' in menu ? `${menu.id}/${menu.sub ?? ''}` : `group:${menu.group}`}
              directory={directory}
              assign={assign}
              top={top}
              shift={shift}
              target={menu}
              groups={groups}
              move={move}
              change={change}
              parts={shown?.subLanes}
              add={add}
              field={field}
              close={closeMenu}
            />
          )}
        {drag &&
          createPortal(
            <div
              ref={ghost}
              className="cat-ghost"
              style={{ left: drag.x + 10, top: drag.y - 17, '--lane': drag.part?.color ?? drag.project.color }}
            >
              <GripGlyph />
              <i />
              {drag.part?.title ?? drag.project.title}
            </div>,
            document.body,
          )}
      </div>
    </Panel>
  )
}

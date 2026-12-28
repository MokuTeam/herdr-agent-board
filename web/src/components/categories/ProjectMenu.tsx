import { useLayoutEffect, useRef, useState } from 'react'
import type { BoardCategory } from '../../../../src/core/payload.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { CloseGlyph, LayersIcon } from '../icons.tsx'
import type { Destination } from './useProjectDrag.ts'

export type MenuTarget = { origin: HTMLButtonElement } & ({ id: string } | { group: string })
export const movable = (c: BoardCategory) => c.configured && !c.nodeOnly

export function ProjectMenu({
  target,
  top,
  shift,
  groups,
  close,
  move,
  change,
}: {
  target: MenuTarget
  top: string[]
  shift(block: string, neighbor: string, direction: -1 | 1): void
  groups: Map<string, BoardCategory[]>
  close(): void
  move(project: BoardCategory, to: Destination): void
  change(from: string, group: string): void
}) {
  const t = useT()
  const dialog = useRef<HTMLDialogElement>(null)
  const from = 'group' in target ? target.group : ''
  const [mode, setMode] = useState<'menu' | 'name' | 'remove'>('group' in target && !from ? 'name' : 'menu')
  const [name, setName] = useState(from)
  const project = 'id' in target ? [...groups.values()].flat().find(c => c.id === target.id) : undefined
  const current = project?.group ?? ''
  const peers = groups.get(current)?.filter(movable) ?? []
  const index = project ? peers.indexOf(project) : -1
  const title = project
    ? t('cats.move', { title: project.title })
    : mode === 'name'
      ? t(from ? 'cats.rename' : 'cats.newGroup')
      : mode === 'remove'
        ? t('cats.remove')
        : from
  const duplicate = name.trim() !== from && groups.has(name.trim()) && !!name.trim()
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el) return
    el.showModal?.()
    return () => el.close?.()
  }, [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: remeasure and focus when the actions give way to their form
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el) return
    const rect = target.origin.getBoundingClientRect()
    el.style.left = `${Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, rect.right - el.offsetWidth))}px`
    el.style.top = `${Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, rect.bottom + 4))}px`
    const input = el.querySelector('input')
    if (input) {
      input.focus()
      input.select()
    } else el.querySelector<HTMLElement>('.cat-actions button:enabled')?.focus()
  }, [target, mode])
  function step(delta: number) {
    if (!project) return
    move(project, { group: current, before: peers[index + (delta < 0 ? -1 : 2)]?.id ?? null })
  }
  const block = project ? `category:${project.id}` : `group:${from}`
  const position = top.indexOf(block)
  const earlier = position > 0 ? top[position - 1] : undefined
  const later = position >= 0 ? top[position + 1] : undefined
  const topSteps = (
    <>
      <button
        type="button"
        className="cat-earlier"
        disabled={!earlier}
        onClick={() => earlier && shift(block, earlier, -1)}
      >
        ↑ {t('cats.earlier')}
      </button>
      <button type="button" className="cat-later" disabled={!later} onClick={() => later && shift(block, later, 1)}>
        ↓ {t('cats.later')}
      </button>
    </>
  )
  return (
    <dialog
      ref={dialog}
      className="cat-menu"
      aria-label={title}
      onCancel={e => {
        e.preventDefault()
        close()
      }}
      onPointerDown={e => {
        if (e.target === e.currentTarget) close()
      }}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
          return
        }
        if (mode !== 'menu' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        e.stopPropagation()
        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.cat-actions button:enabled')]
        const at = items.indexOf(document.activeElement as HTMLButtonElement)
        items[
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? items.length - 1
              : (at + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
        ]?.focus()
      }}
    >
      <div className="cat-menu-body">
        <div className="cat-menu-head">
          <strong>{title}</strong>
          <button type="button" className="icon-button" aria-label={t('cancel')} onClick={close}>
            <CloseGlyph />
          </button>
        </div>
        <div className="cat-actions">
          {project ? (
            <>
              {groups.size > 1 &&
                [...groups.keys()].map(group => (
                  <button
                    key={group}
                    type="button"
                    aria-pressed={group === current}
                    onClick={() => (group === current ? close() : move(project, { group, before: null }))}
                  >
                    {group && <LayersIcon />}
                    <span>{group || t('cat.noGroup')}</span>
                    {group === current && '✓'}
                  </button>
                ))}
              {!current && groups.size > 1 ? (
                topSteps
              ) : (
                <>
                  <button type="button" className="cat-up" disabled={index <= 0} onClick={() => step(-1)}>
                    ↑ {t('cats.up')}
                  </button>
                  <button type="button" disabled={index < 0 || index >= peers.length - 1} onClick={() => step(1)}>
                    ↓ {t('cats.down')}
                  </button>
                </>
              )}
            </>
          ) : mode === 'menu' ? (
            <>
              <button type="button" onClick={() => setMode('name')}>
                {t('cats.rename')}
              </button>
              <button type="button" className="cat-remove" onClick={() => setMode('remove')}>
                {t('cats.remove')}
              </button>
              {topSteps}
            </>
          ) : mode === 'name' ? (
            <form
              onSubmit={e => {
                e.preventDefault()
                if (name.trim() && !duplicate) change(from, name.trim())
              }}
            >
              <input
                aria-label={t('cats.groupName')}
                placeholder={t('cats.groupName')}
                maxLength={40}
                value={name}
                onChange={e => setName(e.currentTarget.value)}
              />
              {duplicate && <p role="alert">{t('err.cat.groupExists')}</p>}
              <button type="submit" disabled={!name.trim() || duplicate}>
                {t(from ? 'hk.save' : 'cat.create')}
              </button>
            </form>
          ) : (
            <>
              <p>{t('cats.removeHint')}</p>
              <button type="button" onClick={close}>
                {t('cancel')}
              </button>
              <button type="button" className="cat-remove" onClick={() => change(from, '')}>
                {t('cats.remove')}
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  )
}

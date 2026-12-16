// A lane's sub-lanes in the categories panel (#1251), while sub-lanes are on: a compact list under
// the lane, each with its color (a click opens the swatches), its title (saved when the field is
// left), how many sessions are in it, its folders (× takes one off) and delete (the first click asks;
// its sessions go back to the lane). One only cards name, not in the settings, can be added to them.
// The field at the end makes a new one, its id from the title. Folders are added to a sub-lane in
// config.json or by the board command for now, not here.
import { type FocusEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import type { BoardCategory, BoardSubLane, Swatch } from '../../../../src/core/payload.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { CONFIRM_MS, draftCategory } from '../../models/categories.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { TrashGlyph } from '../icons.tsx'
import type { CategoryEdit } from './CategoryRow.tsx'

export interface SubLaneListProps {
  lane: BoardCategory
  swatches: Swatch[]
  disabled: boolean
  /** Sessions in a sub-lane of the lane now. */
  count(sub: string): number
  edit: CategoryEdit
}

export function SubLaneList({ lane, swatches, disabled, count, edit }: SubLaneListProps) {
  const t = useT()
  const [text, setText] = useState('')
  // The sub-lane whose swatches are open; one at a time.
  const [palette, setPalette] = useState<string | null>(null)

  async function add(): Promise<void> {
    const made = draftCategory(text, '')
    if (!made) return
    if (await edit({ op: 'sub-create', id: lane.id, sub: made.id, title: made.title })) setText('')
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of rows, as the lanes' list, not a form's fieldset
    <div className="sub-list" role="group" aria-label={t('sub.list')}>
      {(lane.subLanes ?? []).map(s => (
        <SubLaneRow
          key={s.id}
          lane={lane}
          sub={s}
          swatches={swatches}
          disabled={disabled}
          count={count(s.id)}
          edit={edit}
          paletteOpen={palette === s.id}
          onSwatch={() => setPalette(was => (was === s.id ? null : s.id))}
          onPicked={() => setPalette(null)}
        />
      ))}
      <input
        className="sub-add"
        spellCheck={false}
        placeholder={t('sub.add')}
        aria-label={t('sub.addLabel')}
        value={text}
        disabled={disabled}
        onChange={e => setText(e.currentTarget.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') void add()
          else if (e.key === 'Escape' && text) {
            // The field empties first; the panel closes on the next Escape.
            e.stopPropagation()
            setText('')
          }
        }}
      />
    </div>
  )
}

interface SubLaneRowProps {
  lane: BoardCategory
  sub: BoardSubLane
  swatches: Swatch[]
  disabled: boolean
  count: number
  edit: CategoryEdit
  paletteOpen: boolean
  onSwatch(): void
  onPicked(): void
}

/** The title being typed: kept while the field has the focus, then until the board says anything new of it. */
interface TitleEdit {
  text: string
  focused: boolean
  base: BoardSubLane
}

function SubLaneRow({
  lane,
  sub: s,
  swatches,
  disabled,
  count,
  edit,
  paletteOpen,
  onSwatch,
  onPicked,
}: SubLaneRowProps) {
  const t = useT()
  const { toast } = useBoardContext()
  const [asking, setAsking] = useState<string | null>(null)
  const [title, setTitle] = useState<TitleEdit | null>(null)
  // A swatch picked shows at once, until the board says anything new of it.
  const [picked, setPicked] = useState<{ hex: string; base: BoardSubLane } | null>(null)
  const escaping = useRef(false)
  // The ask's own end, cleared with the row: no state set on a row that is gone.
  const disarm = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(disarm.current), [])
  const typed = title && (title.focused || title.base === s) ? title : null
  const which = { id: lane.id, sub: s.id }

  async function remove(): Promise<void> {
    if (asking) {
      setAsking(null)
      if (await edit({ op: 'sub-delete', ...which })) toast(t('sub.deleted', { title: t('q', { s: s.title }) }))
      return
    }
    // Destructive: the first click only asks.
    setAsking(count ? t('sub.confirmN', { n: count }) : t('cat.confirm'))
    clearTimeout(disarm.current)
    disarm.current = setTimeout(() => setAsking(null), CONFIRM_MS)
  }

  function titleKey(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'Enter') e.currentTarget.blur()
    if (e.key === 'Escape') {
      e.stopPropagation()
      escaping.current = true
      e.currentTarget.blur()
    }
  }

  function titleBlur(e: FocusEvent<HTMLInputElement>): void {
    // Escape put the title back: nothing to save.
    const value = escaping.current ? s.title : e.currentTarget.value
    escaping.current = false
    const next = value.trim()
    if (!s.configured || !next || next === s.title) {
      setTitle(null)
      return
    }
    setTitle({ text: value, focused: false, base: s })
    void edit({ op: 'sub-update', ...which, title: next })
  }

  return (
    <div
      className="sub-row"
      data-sub={s.id}
      data-confirm={asking ? '1' : undefined}
      style={{ '--sub': picked?.base === s ? picked.hex : s.color }}
    >
      <div className="sub-line">
        <button
          type="button"
          className="sub-swatch"
          title={t('cat.color')}
          aria-label={t('cat.color')}
          aria-expanded={paletteOpen}
          disabled={disabled || !s.configured}
          onClick={onSwatch}
        />
        <input
          className="sub-name"
          spellCheck={false}
          aria-label={t('cat.titleLabel')}
          value={typed?.text ?? s.title}
          readOnly={!s.configured}
          disabled={disabled}
          onFocus={() => setTitle({ text: typed?.text ?? s.title, focused: true, base: s })}
          onChange={e => setTitle({ text: e.currentTarget.value, focused: true, base: s })}
          onKeyDown={titleKey}
          onBlur={titleBlur}
        />
        <span className="sub-n">{count ? t('cat.sessions', { n: count }) : t('cat.empty')}</span>
        {s.configured ? (
          <button
            type="button"
            className="sub-del"
            title={t('sub.delete')}
            aria-label={t('sub.delete')}
            disabled={disabled}
            onClick={() => void remove()}
          >
            <TrashGlyph />
            <span>{asking ?? ''}</span>
          </button>
        ) : (
          <button
            type="button"
            className="sub-keep button"
            disabled={disabled}
            onClick={() => void edit({ op: 'sub-create', ...which, title: s.title })}
          >
            {t('sub.keep')}
          </button>
        )}
      </div>
      {s.paths.length > 0 && (
        <div className="sub-paths">
          {s.paths.map(p => (
            <span className="path" key={p}>
              <span>{p}</span>
              <button
                type="button"
                title={t('cat.pathRemove')}
                aria-label={t('file.remove')}
                disabled={disabled || !s.configured}
                onClick={() => void edit({ op: 'sub-update', ...which, paths: s.paths.filter(x => x !== p) })}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {paletteOpen && (
        <div className="palette">
          {swatches.map(sw => (
            <button
              type="button"
              className="sw"
              key={sw.name}
              data-color={sw.name}
              style={{ '--sw': sw.hex }}
              title={sw.name}
              aria-pressed={sw.name === s.colorName || sw.hex.toLowerCase() === s.colorName.toLowerCase()}
              disabled={disabled}
              onClick={() => {
                setPicked({ hex: sw.hex, base: s })
                onPicked()
                void edit({ op: 'sub-update', ...which, color: sw.name })
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

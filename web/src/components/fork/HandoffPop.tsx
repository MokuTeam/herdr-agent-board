// Popup dialog for handing off a session to another agent or Claude profile (#634).

import { type KeyboardEvent, useEffect, useState } from 'react'
import { NAME_MAX } from '../../../../src/core/launch/names.ts'
import type { Handoffer, HandoffView } from '../../hooks/useHandoff.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { categoryInfo, catOf } from '../../models/board-view.ts'
import { movesIntoClosed } from '../../models/profiles.ts'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { classNames } from '../class-names.ts'
import { ForkIcon } from '../icons.tsx'

const folderName = (cwd: string): string =>
  cwd
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || cwd

export function HandoffPop({ handoff }: { handoff: Handoffer }) {
  return (
    <div
      className="fork-pop"
      id="handoff-pop"
      role="dialog"
      aria-labelledby="handoff-title"
      tabIndex={-1}
      hidden={handoff.hidden}
      ref={handoff.popRef}
    >
      {handoff.view && <HandoffForm key={handoff.view.id} view={handoff.view} handoff={handoff} />}
    </div>
  )
}

function HandoffForm({ view, handoff }: { view: HandoffView; handoff: Handoffer }) {
  const t = useT()
  const { data, ui } = useBoardContext()
  const [to, setTo] = useState(handoff.defaultTarget)

  useEffect(() => {
    if (!handoff.targets.some(opt => opt.value === to)) {
      setTo(handoff.defaultTarget)
    }
  }, [handoff.targets, handoff.defaultTarget, to])

  const item = data?.items.find(i => i.key === view.key)
  if (!item) return null
  const lane = categoryInfo(data?.categories ?? [], catOf(ui.moves, item))
  const error = handoff.error
  const into = movesIntoClosed(data?.profiles, to.startsWith('claude:') ? to.slice('claude:'.length) : '', item.profile)

  const submit = (form: HTMLFormElement | null) => {
    if (!form) return
    const fields = new FormData(form)
    void handoff.submit(to, String(fields.get('name') ?? ''), String(fields.get('note') ?? ''))
  }
  const onNoteKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return
    e.preventDefault()
    submit(e.currentTarget.form)
  }

  return (
    <form
      className="fork-form"
      onSubmit={e => {
        e.preventDefault()
        submit(e.currentTarget)
      }}
    >
      <header className="fork-head">
        <span className="fork-glyph" aria-hidden="true">
          <ForkIcon />
        </span>
        <div className="fork-titles">
          <h3 id="handoff-title">{t('handoff.title', { name: item.name })}</h3>
          <p>{t('handoff.about')}</p>
        </div>
      </header>
      <p className="fork-where" title={item.cwd}>
        <span className="fork-lane" style={{ '--lane': lane.color }}>
          {lane.title}
        </span>
        {item.workspace && <span>{item.workspace}</span>}
        {item.cwd && <span className="fork-folder">{folderName(item.cwd)}</span>}
      </p>
      <div className="group fork-group">
        <label className={classNames('row', error?.field === 'to' && 'bad')}>
          <span className="row-label">{t('handoff.target')}</span>
          <select name="to" value={to} onChange={e => setTo(e.currentTarget.value)}>
            {handoff.targets.map(opt => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <label className={classNames('row', error?.field === 'name' && 'bad')}>
          <span className="row-label">{t('handoff.name')}</span>
          <input
            name="name"
            defaultValue={item.name}
            maxLength={NAME_MAX}
            spellCheck={false}
            autoComplete="off"
            // biome-ignore lint/a11y/noAutofocus: the window opens to review the handoff target/name
            autoFocus
            onFocus={e => e.currentTarget.select()}
          />
        </label>
        <label className="row fork-note">
          <span className="row-label">{t('handoff.note')}</span>
          <textarea
            name="note"
            rows={2}
            defaultValue=""
            placeholder={t('handoff.notePlaceholder')}
            onKeyDown={onNoteKey}
          />
        </label>
      </div>
      {into && (
        <p className="closed-warn" role="alert">
          {t('prof.closedWarn', { title: into.title })}
        </p>
      )}
      {error && (
        <p className="fork-error" role="alert">
          {error.text}
        </p>
      )}
      <footer className="fork-foot">
        <button type="button" className="button" onClick={() => handoff.close(true)}>
          {t('handoff.cancel')}
        </button>
        <button type="submit" className="button primary" disabled={handoff.busy} aria-busy={handoff.busy}>
          <ForkIcon />
          <span>{t('handoff.start')}</span>
        </button>
      </footer>
    </form>
  )
}

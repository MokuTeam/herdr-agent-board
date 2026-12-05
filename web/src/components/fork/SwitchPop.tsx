// The window that moves a session to the other agent in its own pane (#1119), after HandoffPop: the
// profile (a Claude Code target), the model, the trust box, what will not travel; the answer as the
// move words it, with "Move anyway" for a refusal for agy's view.
import { useEffect, useRef, useState } from 'react'
import type { Switcher, SwitchView } from '../../hooks/useSwitch.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { SWITCH_AGENT_NAMES } from '../../models/switch.ts'
import { classNames } from '../class-names.ts'
import { ArrowIcon } from '../icons.tsx'

/** A model's name as typed: room for any agent's, none of a prompt's length. */
const MODEL_MAX = 100

export function SwitchPop({ switcher }: { switcher: Switcher }) {
  return (
    <div
      className="fork-pop switch-pop"
      id="switch-pop"
      role="dialog"
      aria-labelledby="switch-title"
      aria-describedby="switch-about"
      tabIndex={-1}
      hidden={switcher.hidden}
      ref={switcher.popRef}
    >
      {switcher.view && <SwitchForm key={switcher.view.id} view={switcher.view} switcher={switcher} />}
    </div>
  )
}

function SwitchForm({ view, switcher }: { view: SwitchView; switcher: Switcher }) {
  const t = useT()
  const target = SWITCH_AGENT_NAMES[view.to]
  const out = switcher.outcome
  const done = out?.ok === true
  const closeRef = useRef<HTMLButtonElement>(null)
  const [profile, setProfile] = useState('')

  // Moved: its Switch button is gone, so the focus goes to Close.
  useEffect(() => {
    if (done) closeRef.current?.focus({ preventScroll: true })
  }, [done])

  const submit = (form: HTMLFormElement | null, allowCut = false) => {
    if (!form) return
    const fields = new FormData(form)
    void switcher.submit({
      profile,
      model: String(fields.get('model') ?? ''),
      trust: fields.get('trust') === 'on',
      allowCut,
    })
  }

  return (
    <form
      className="fork-form"
      onSubmit={e => {
        e.preventDefault()
        if (!done) submit(e.currentTarget)
      }}
    >
      <header className="fork-head">
        <span className="fork-glyph" aria-hidden="true">
          <ArrowIcon />
        </span>
        <div className="fork-titles">
          <h3 id="switch-title">{t('switch.title', { name: view.name, target })}</h3>
          <p id="switch-about">{t('switch.about', { target })}</p>
        </div>
      </header>
      <div className="group fork-group">
        {view.profiles.length > 0 && (
          <label className="row">
            <span className="row-label">{t('switch.profile')}</span>
            <select
              name="profile"
              value={profile}
              onChange={e => setProfile(e.currentTarget.value)}
              // biome-ignore lint/a11y/noAutofocus: the window opens to pick where the session goes
              autoFocus
            >
              <option value="">{t('switch.profileAuto')}</option>
              {view.profiles.map(p => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="row">
          <span className="row-label">{t('switch.model')}</span>
          <input
            name="model"
            defaultValue=""
            maxLength={MODEL_MAX}
            placeholder={t('switch.modelDefault', { target })}
            spellCheck={false}
            autoComplete="off"
            // biome-ignore lint/a11y/noAutofocus: the window opens to review the move; the profile comes first when there is one
            autoFocus={view.profiles.length === 0}
          />
        </label>
        <label className="row">
          <span className="row-label" />
          <span className="row-value">
            <input type="checkbox" name="trust" defaultChecked={false} aria-describedby="switch-trust-note" />{' '}
            {t('switch.trust')}
          </span>
        </label>
        <p className="switch-note" id="switch-trust-note">
          {t('switch.trustNote', { target })}
        </p>
      </div>
      <p className="switch-note switch-travel">{t('switch.travel')}</p>
      {switcher.busy && (
        <p className="switch-note" role="status">
          {t('switch.going')}
        </p>
      )}
      {out && out.lines.length > 0 && (
        <ul className={classNames('switch-out', out.ok ? 'ok' : 'fork-error')} role={out.ok ? 'status' : 'alert'}>
          {out.lines.map((line, i) => (
            // The lines as the move gave them, in their order: the same line twice is two lines.
            // biome-ignore lint/suspicious/noArrayIndexKey: a line's place is its identity here
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {out?.allowCut && !switcher.busy && <p className="switch-note switch-cut">{t('switch.anywayNote')}</p>}
      <footer className="fork-foot">
        <button type="button" className="button" ref={closeRef} onClick={() => switcher.close(true)}>
          {t(done ? 'switch.close' : 'switch.cancel')}
        </button>
        {out?.allowCut && !switcher.busy && (
          <button type="button" className="button" onClick={e => submit(e.currentTarget.form, true)}>
            {t('switch.anyway')}
          </button>
        )}
        {!done && (
          <button type="submit" className="button primary" disabled={switcher.busy} aria-busy={switcher.busy}>
            <ArrowIcon />
            <span>{t('switch.start', { target })}</span>
          </button>
        )}
      </footer>
    </form>
  )
}

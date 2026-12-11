// How long the vault stays unlocked after the owner approves a login fill or save (LoginFill.tsx,
// LoginSave.tsx): don't keep · 1 h · 2 h · 4 h · 8 h, a quiet select (profiles.css .cat-profile)
// in the form's grouped list, so it fits a phone's width. The last one picked is this browser's
// (models/vault-keep.ts); the form sends it as `keep`, in hours.
import { useState } from 'react'
import { KEEP_HOURS } from '../../../../src/core/login-fill.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { type KeepHours, loadKeep, saveKeep } from '../../models/vault-keep.ts'

/** The hours picked (last in this browser to start with) and how to pick others, kept for the next form. */
export function useVaultKeep(): [KeepHours, (hours: KeepHours) => void] {
  const [keep, setKeep] = useState<KeepHours>(() => loadKeep())
  return [
    keep,
    hours => {
      setKeep(hours)
      saveKeep(hours)
    },
  ]
}

export function VaultKeep({
  value,
  disabled,
  onChange,
}: {
  value: KeepHours
  disabled: boolean
  onChange(hours: KeepHours): void
}) {
  const t = useT()
  return (
    <label className="qa-opt">
      <span>{t('fill.form.keep')}</span>
      <span className="cat-profile">
        <select
          aria-label={t('fill.form.keep')}
          value={String(value)}
          disabled={disabled}
          onChange={e => onChange(Number(e.currentTarget.value) as KeepHours)}
        >
          {KEEP_HOURS.map(h => (
            <option key={h} value={h}>
              {h ? t('fill.form.keepHours', { n: h }) : t('fill.form.keepNot')}
            </option>
          ))}
        </select>
      </span>
    </label>
  )
}

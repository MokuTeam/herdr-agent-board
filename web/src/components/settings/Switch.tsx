import { classNames } from '../class-names.ts'

export function Switch({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean
  disabled?: boolean
  label: string
  onToggle(): void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={classNames('set-switch', checked && 'on')}
      onClick={onToggle}
    />
  )
}

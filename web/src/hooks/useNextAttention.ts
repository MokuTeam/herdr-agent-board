// Opens the next card on show that needs the user (the toolbar's "Next" and the N key).
import { useCallback } from 'react'
import { useT } from '../i18n/I18nProvider.tsx'
import { nextAttention } from '../models/attention.ts'
import { itemShown, pinnedLanes } from '../models/lane-picks.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useBoardView } from './useBoardView.ts'

export function useNextAttention(): () => void {
  const t = useT()
  const { data, ui, dispatch, toast } = useBoardContext()
  const { visible, categoryOf, subOf, lanes } = useBoardView()
  const { filter, open, viewed, lastAttention } = ui
  // Sub-lanes on (#1251): a lane shown by some of its sub-lanes offers only theirs.
  const subs = data?.subLanes === true
  return useCallback(() => {
    const pins = pinnedLanes(filter, lanes)
    const shown = visible.filter(
      it => !it.launchOnly && itemShown(filter, categoryOf(it), subs ? subOf(it) : null, pins),
    )
    const key = nextAttention(shown, open, viewed, lastAttention ?? null)
    if (key) dispatch({ type: 'open', key, attention: true })
    else toast(t('attention.none'))
  }, [t, lanes, visible, categoryOf, subOf, subs, filter, open, viewed, lastAttention, dispatch, toast])
}

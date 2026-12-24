// Whether the Phones panel is open (components/phones/PhonesPanel.tsx), apart from the panel: the page
// watches for a phone that asks to pair before the panel's own part is loaded (parts.ts).
import { useEffect, useRef, useState } from 'react'
import { useBoardContext } from '../state/BoardProvider.tsx'

/** Whether the Phones panel is open; a request to pair that the page has not seen yet opens it. */
export function usePhonesPanel(): [boolean, (open: boolean) => void] {
  const { data } = useBoardContext()
  const [open, setOpen] = useState(false)
  const seen = useRef<Set<string> | null>(null)
  const pending = data?.remote?.pending
  useEffect(() => {
    const ids = (pending ?? []).map(r => r.id)
    // The requests already there when the page loaded open nothing; a new one does.
    if (seen.current && ids.some(id => !seen.current?.has(id))) setOpen(true)
    seen.current = new Set(ids)
  }, [pending])
  return [open, setOpen]
}

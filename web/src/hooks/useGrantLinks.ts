// Links to a service's grant in Settings (#1668): the address of a page opened for one
// (#grant=<kind>:<service>), the same address followed in a tab that has the page open already, and a
// click on a question's button, which stays on the page. A link only shows Settings: it presses nothing.
import { useEffect } from 'react'
import { type AskGrant, grantInHash } from '../../../src/core/owner-grants.ts'
import { useLatest } from './useLatest.ts'

export type GrantTarget = AskGrant | 'list'

export function useGrantLinks(open: (target: GrantTarget) => void): void {
  const latest = useLatest(open)
  useEffect(() => {
    const onHash = () => {
      const target = grantInHash(location.hash)
      if (!target) return
      history.replaceState(history.state, '', location.pathname + location.search)
      latest.current(target)
    }
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = e.target instanceof Element ? e.target.closest('a[href^="#grant="]') : null
      const target = a && grantInHash(a.getAttribute('href') ?? '')
      if (!target) return
      e.preventDefault()
      e.stopPropagation()
      latest.current(target)
    }
    onHash()
    addEventListener('hashchange', onHash)
    document.addEventListener('click', onClick, true)
    return () => {
      removeEventListener('hashchange', onHash)
      document.removeEventListener('click', onClick, true)
    }
  }, [latest])
}

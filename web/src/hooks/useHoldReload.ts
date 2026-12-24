import { useLayoutEffect } from 'react'
import { holdReload } from '../models/unsent.ts'

/** While `held`, the page does not reload by itself: a reload would lose what the caller has (#451). */
export function useHoldReload(held: boolean): void {
  useLayoutEffect(() => (held ? holdReload() : undefined), [held])
}

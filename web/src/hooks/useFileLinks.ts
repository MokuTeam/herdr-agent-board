// Clicks on the chat's files and links, anywhere on the page (the old page's files.js document
// listeners): a chip (or Enter or Space on it) opens its quick look; any http(s) web link opens in
// the default browser through the board, else in a new tab (the terminal's links too: it gets openUrl).
import { useEffect, useState } from 'react'
import { filesApi, resolveThreadAttachment, threadAttachment } from '../api/files.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import { remotePage } from '../models/remote-page.ts'
import { boardLinkOf } from '../models/work-threads.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useLatest } from './useLatest.ts'
import type { QuickLook } from './useQuickLook.ts'

const CHIP = '[data-fs="file"], [data-fs="dir"]'

/** What a chip opens: its full path, at its line, and the node session key when on another device. */
const targetOf = (chip: HTMLElement) => ({
  path: chip.dataset.abs ?? '',
  line: Number(chip.dataset.line) || null,
  ...(chip.dataset.key && { key: chip.dataset.key }),
})

/**
 * The external http(s) URL an anchor points to, or null when the board handles the link itself
 * (file chips, fs-inline thumbnails, downloads, in-page anchors, board deep links, non-http(s)
 * schemes, or same-origin links on a remote phone page).
 */
export function webLinkOf(
  a: Pick<HTMLAnchorElement, 'href' | 'getAttribute' | 'hasAttribute' | 'matches' | 'classList'>,
  here: { href: string; origin: string; pathname: string },
  remote = false,
): string | null {
  if (
    a.hasAttribute('data-team-picture') ||
    a.matches(CHIP) ||
    a.classList.contains('fs-inline') ||
    a.hasAttribute('data-path')
  )
    return null
  if (a.hasAttribute('download')) return null
  const raw = a.getAttribute('href')?.trim() ?? ''
  if (!raw || raw.startsWith('#')) return null
  let url: URL
  try {
    url = new URL(a.href || raw, here.href)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (boardLinkOf(url.href, here)) return null
  if (remote && url.origin === here.origin) return null
  return url.href
}

/** Returns how a web link opens: in the default browser through the board, else in a new tab. */
export function useFileLinks(look: QuickLook['look']): (href: string) => Promise<void> {
  const t = useT()
  const board = useBoardContext()
  const latest = useLatest({ t, board, look })
  const [openUrl] = useState(() => {
    const api = filesApi(() => latest.current.t)
    return async (href: string): Promise<void> => {
      const { board, t } = latest.current
      if (!board.canEdit) return board.toast(t('mobile.readOnly'), true)
      const refused = await api.openUrl(href)
      if (!refused) return
      // The board could not open it: a new tab, unless the board said no (409) or it went read only.
      if (refused.httpStatus !== 409 && latest.current.board.canEdit) window.open(href, '_blank', 'noopener')
      else latest.current.board.toast(refused.error, true)
    }
  })

  useEffect(() => {
    const openAnchor = (e: MouseEvent) => {
      if (e.defaultPrevented || e.altKey) return
      const target = e.target instanceof Element ? e.target : null
      const a = target?.closest<HTMLAnchorElement>('a[href]')
      if (!a) return
      const here = a.ownerDocument?.defaultView?.location ?? window.location
      const href = webLinkOf(a, here, remotePage())
      if (!href) return
      e.preventDefault()
      void openUrl(href)
    }
    const openChip = async (chip: HTMLElement) => {
      if (chip.dataset.threadFile === undefined) return latest.current.look(targetOf(chip), chip)
      const { t, board, look } = latest.current
      const thread = chip.dataset.threadFile
      if (thread && chip.dataset.fileName) {
        // Snapshot this pane only. Keep attachment IDs, never trust a path supplied by the page.
        const links = Array.from(
          chip.closest('.wt-scroll')?.querySelectorAll<HTMLElement>('.wt-files [data-thread-file][data-file-name]') ??
            [],
        ).filter(
          el =>
            el.dataset.threadFile === thread &&
            /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i.test(el.dataset.fileName ?? ''),
        )
        const index = links.indexOf(chip)
        if (index >= 0 && links.length > 1) {
          const items = links.map(el => {
            const label = el.dataset.fileName ?? ''
            const id = el.dataset.attachment
            return {
              label,
              caption: label,
              path: '',
              resolve: async () => {
                if (!id) return null
                const { path } = await threadAttachment(thread, id, t)
                return typeof path === 'string' && path ? path : null
              },
            }
          })
          return look({ path: '', gallery: { items, index, origin: index } }, chip)
        }
      }
      const path = await resolveThreadAttachment(chip, t, text => board.toast(text, true))
      if (path) look({ path, line: null }, chip)
    }
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0) return
      const target = e.target instanceof Element ? e.target : null
      const chip = target?.closest<HTMLElement>(CHIP)
      if (chip) {
        e.preventDefault()
        return void openChip(chip)
      }
      openAnchor(e)
    }
    const onAuxClick = (e: MouseEvent) => {
      if (e.button !== 1) return
      openAnchor(e)
    }
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof HTMLElement && e.target.matches(CHIP)) {
        e.preventDefault()
        void openChip(e.target)
      }
    }
    // Capture phase runs before component onClick handlers that call stopPropagation (e.g. calendar JoinButton).
    document.addEventListener('click', onClick, true)
    document.addEventListener('auxclick', onAuxClick, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('auxclick', onAuxClick, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [latest, openUrl])
  return openUrl
}

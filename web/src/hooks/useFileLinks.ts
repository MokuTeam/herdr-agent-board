// A file chip opens Quick Look. Markdown links to pictures in this board's uploads open
// a gallery within the message. Other web links go to the default browser through the board
// or fall back to a new tab (the terminal gets openUrl too).
import { useEffect, useState } from 'react'
import { parseNodeKey } from '../../../src/core/node-key.ts'
import { safeName, UPLOAD_FILE_PATH } from '../../../src/core/upload-name.ts'
import { api } from '../api/client.ts'
import { filesApi, resolveThreadAttachment, threadAttachment } from '../api/files.ts'
import { useT } from '../i18n/I18nProvider.tsx'
import type { ReportGallery } from '../models/quick-look.ts'
import { remotePage } from '../models/remote-page.ts'
import type { ThreadView } from '../models/work-threads.ts'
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

// Only the raster images served inline by server/uploads.ts, on this exact board.
// Keep the original URL (including a node key). Never turn message text into a filesystem path.
function uploadPicture(a: HTMLAnchorElement): boolean {
  if (a.hasAttribute('download') || a.origin !== a.ownerDocument.location.origin || a.username || a.password)
    return false
  const name = UPLOAD_FILE_PATH.exec(a.pathname)?.[2]
  if (!name || !/\.(png|jpe?g|gif|webp)$/i.test(name)) return false
  try {
    const decoded = decodeURIComponent(name)
    return safeName(decoded) === decoded
  } catch {
    return false
  }
}

function keyed(url: string, key: string): string {
  const target = new URL(url)
  target.searchParams.set('key', key)
  return target.href
}

async function forwarded(url: string, ref: string): Promise<string> {
  try {
    const [thread, n] = ref.split('#')
    if (!thread || !/^[a-z0-9-]+$/.test(thread)) return url
    const local = await fetch(url)
    await local.body?.cancel()
    if (local.status !== 404) return url
    const view = await api.get(`/api/threads/${thread}?full=1`, (v): v is ThreadView =>
      Array.isArray((v as ThreadView)?.entries),
    )
    const entry = view.entries.find(e => e.n === Number(n))
    const author = entry?.author
    if (author?.kind === 'session' && parseNodeKey(author.key) && entry?.links?.some(l => l.url === url))
      return keyed(url, author.key)
  } catch {
    // Missing permission, offline or invalid thread: never try another device.
  }
  return url
}

function uploadFor(message: Element) {
  const bubble = message.closest<HTMLElement>('.msg, .team-msg')
  const key = bubble?.dataset.uploadKey
  const hints = new Map<string, string>(JSON.parse(bubble?.dataset.uploadHints ?? '[]'))
  return (link: HTMLAnchorElement) => {
    const label = link.textContent?.trim() || link.pathname
    const url = link.href
    const item = { path: '', uploadUrl: url, label, caption: label }
    if (new URL(url).searchParams.has('key')) return item
    if (key && parseNodeKey(key)) return { ...item, uploadUrl: keyed(url, key) }
    const ref = hints.get(url)
    return ref ? { ...item, resolveUpload: () => forwarded(url, ref) } : item
  }
}

// Markdown is already escaped. Work only on validated anchors inside this one message.
export function showUploadPictures(message: HTMLElement) {
  if (!message.matches('.msg .md, .wt-scroll .team-msg .md')) return
  const itemFor = uploadFor(message)
  const seen = new Map<string, HTMLAnchorElement>()
  for (const link of message.querySelectorAll<HTMLAnchorElement>('a.ext[href]')) {
    if (!uploadPicture(link)) continue
    const item = itemFor(link)
    const previous = link.previousSibling
    const imageMarkup = previous?.nodeType === 3 && previous.textContent?.endsWith('!')
    if (imageMarkup) previous.textContent = previous.textContent?.slice(0, -1) ?? ''
    const first = seen.get(item.uploadUrl)
    if (first) {
      if (item.label !== first.textContent) {
        // Keep prose in place. A repeated Markdown image supplies alternate text instead.
        if (!imageMarkup) {
          link.replaceWith(item.label)
          continue
        }
        first.title = item.label
        first.querySelector('img')?.setAttribute('alt', item.label)
      }
      const parent = link.parentElement
      link.remove()
      if (parent?.tagName === 'P' && !parent.textContent?.trim() && !parent.children.length) parent.remove()
      continue
    }
    seen.set(item.uploadUrl, link)
    if (link.querySelector('.upload-preview')) continue
    const img = message.ownerDocument.createElement('img')
    img.alt = ''
    img.loading = 'lazy'
    img.className = 'upload-preview'
    img.onerror = async () => {
      img.onerror = () => {
        img.hidden = true
      }
      const url = 'resolveUpload' in item ? await item.resolveUpload() : item.uploadUrl
      if (!img.isConnected) return
      if (url !== item.uploadUrl) img.src = url
      else img.hidden = true
    }
    link.append(img)
    img.src = item.uploadUrl
  }
}

function messageGallery(a: HTMLAnchorElement): ReportGallery | null {
  const message = a.closest('.msg .md, .wt-scroll .team-msg .md')
  if (!message || !uploadPicture(a)) return null
  const links = Array.from(message.querySelectorAll<HTMLAnchorElement>('a.ext[href]')).filter(uploadPicture)
  const index = links.indexOf(a)
  if (index < 0) return null
  const items = links.map(uploadFor(message))
  return { items, index, origin: index }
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
      if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const gallery = messageGallery(a)
        if (gallery) {
          e.preventDefault()
          return latest.current.look({ path: '', gallery }, a)
        }
      }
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

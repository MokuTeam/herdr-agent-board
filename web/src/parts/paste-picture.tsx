import { useRef, useState } from 'react'
import { pageLog } from '../api/client.ts'
import { PastePictureIcon, PhotoIcon } from '../components/icons.tsx'
import { useT } from '../i18n/I18nProvider.tsx'
import {
  canReadClipboard,
  keepPasteHintSeen,
  pasteHintSeen,
  pickInstead,
  readClipboardImages,
} from '../models/clipboard-image.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'

/**
 * In a phone's browser only (models/clipboard-image.ts): the picture on the clipboard into the
 * message, as Ctrl+V does on the computer. What went wrong says so, with the paperclip as the way round.
 * A phone's keyboard cannot paste a picture here, so the button says what it is for once, in a small
 * bubble, until it is used or the bubble is tapped away. On Android Chrome hands a page no copied
 * screenshot (#105): there the button opens the picture picker instead, whose newest come first.
 */
export function PastePicture({ disabled, onFiles }: { disabled: boolean; onFiles: (files: File[]) => void }) {
  const t = useT()
  const { toast } = useBoardContext()
  const [pick] = useState(() => pickInstead(navigator.userAgent))
  const kind = pick ? 'pick' : 'paste'
  const [hint, setHint] = useState(() => !pasteHintSeen(kind))
  const picker = useRef<HTMLInputElement>(null)
  const seen = () => {
    setHint(false)
    keepPasteHintSeen(kind)
  }
  if (!pick && !canReadClipboard(navigator.clipboard)) return null
  const label = t(pick ? 'compose.pickPicture' : 'compose.pastePicture')
  async function paste() {
    if (!canReadClipboard(navigator.clipboard)) return
    const got = await readClipboardImages(navigator.clipboard).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      return { error: 'failed', why, seen: why } as const
    })
    if ('files' in got) return onFiles(got.files)
    // What the clipboard held, for the board's log: a phone's Chrome may hand over no picture though
    // one was copied (#102), and only the page can see it.
    pageLog(`paste: ${got.error}; the clipboard held ${got.seen}`)
    if (got.error === 'empty') return toast(t('compose.pasteNone', { seen: got.seen }), true)
    toast(got.error === 'denied' ? t('compose.pasteDenied') : t('compose.pasteFailed', { why: got.why ?? '' }), true)
  }
  return (
    <span className="paste-picture">
      <button
        type="button"
        className="attach"
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={() => {
          seen()
          if (pick) picker.current?.click()
          else void paste()
        }}
      >
        {pick ? <PhotoIcon /> : <PastePictureIcon />}
      </button>
      {pick && (
        <input
          type="file"
          accept="image/*"
          multiple
          hidden
          ref={picker}
          onChange={e => {
            onFiles([...(e.currentTarget.files ?? [])])
            e.currentTarget.value = ''
          }}
        />
      )}
      {hint && !disabled && (
        <button type="button" className="paste-hint" onClick={seen}>
          {t(pick ? 'compose.pickHint' : 'compose.pasteHint')}
        </button>
      )}
    </span>
  )
}

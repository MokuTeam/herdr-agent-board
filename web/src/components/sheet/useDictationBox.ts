// Voice typing into a message box (#1274): whether this page can, the words as they are recognised,
// and where they go in the draft. The session sheet's box and the Threads panel's (#1680) share it.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { remotePage } from '../../models/remote-page.ts'
import { readDictation } from './Dictation.tsx'
import { displayed, editFragment, type Fragment, mapSelection } from './live-fragment.ts'

export function useDictationBox(o: {
  /** What the draft belongs to: a change drops what is being heard. */
  target: string
  boxRef: RefObject<HTMLTextAreaElement | null>
  text: string
  setText(text: string): void
}) {
  const { target, boxRef, text, setText } = o
  const [available, setAvailable] = useState(false)
  const [fragment, setFragment] = useState<(Fragment & { target: string }) | null>(null)
  const live = fragment?.target === target ? fragment : null
  const anchor = useRef<Fragment | null>(null)
  const cancelRef = useRef<(() => void) | null>(null)
  /** Dictated words are in the box: Enter does not send them by itself. */
  const dictated = useRef(false)
  const nextCaret = useRef<ReturnType<typeof mapSelection> | null>(null)
  const direction = useRef<HTMLTextAreaElement['selectionDirection']>('none')
  // biome-ignore lint/correctness/useExhaustiveDependencies: a target change resets state owned by its draft
  useLayoutEffect(() => {
    dictated.current = false
    nextCaret.current = null
  }, [target])
  useLayoutEffect(() => {
    if (nextCaret.current === null) return
    boxRef.current?.setSelectionRange(...nextCaret.current)
    nextCaret.current = null
  })
  useEffect(() => {
    if (
      remotePage() ||
      !document.querySelector('meta[name="board-local-dictation"]') ||
      location.protocol !== 'http:' ||
      (location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext !== 'function'
    )
      return
    const abort = new AbortController()
    void readDictation(abort.signal).then(result => {
      if (!abort.signal.aborted) setAvailable(!!result)
    })
    return () => abort.abort()
  }, [])

  return {
    available,
    /** Words are being heard. */
    live: !!live,
    value: live ? displayed(text, live) : text,
    cancelRef,
    dictated,
    /** What was typed into the box. */
    change(box: HTMLTextAreaElement): void {
      if (!live) {
        setText(box.value)
        return
      }
      const change = editFragment(text, live, box.value, box.selectionStart)
      anchor.current = change.span
      setFragment({ ...change.span, target })
      nextCaret.current = [change.caret, change.caret, 'none']
      setText(change.text)
    },
    /** Dictation's `live`. */
    feed: {
      start: () => {
        const box = boxRef.current
        if (!box) return
        const span = { start: box.selectionStart, end: box.selectionEnd, partial: '' }
        direction.current = box.selectionDirection
        nextCaret.current = [span.start, span.start, 'none']
        anchor.current = span
        setFragment({ ...span, target })
      },
      clear: () => {
        const span = anchor.current
        if (span) nextCaret.current = [span.start, span.end, direction.current]
        anchor.current = null
        setFragment(null)
      },
      update: (partial: string, final: boolean) => {
        const span = anchor.current
        const box = boxRef.current
        if (!span || !box) return
        if (!final && partial === span.partial) return
        const updated = { ...span, partial }
        nextCaret.current = mapSelection(span, partial, box.selectionStart, box.selectionEnd, box.selectionDirection)
        if (final) {
          anchor.current = null
          dictated.current = true
          setText(displayed(text, updated))
        } else {
          anchor.current = updated
          setFragment({ ...updated, target })
        }
      },
    },
  }
}

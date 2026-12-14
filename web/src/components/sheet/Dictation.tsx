import { type ReactNode, type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'
import {
  DICTATION_BYTES,
  DICTATION_PATH,
  DICTATION_RATE,
  DICTATION_RECORD_MS,
  DICTATION_TIMEOUT_MS,
} from '../../../../src/core/dictation.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { CrossIcon } from '../icons.tsx'

type State =
  | 'idle'
  | 'permission'
  | 'recording'
  | 'recognizing'
  | 'denied'
  | 'device'
  | 'format'
  | 'empty'
  | 'busy'
  | 'timeout'
  | 'engine'
type Attempt = {
  id: string
  abort: AbortController
  deadline?: ReturnType<typeof setTimeout>
  stream?: MediaStream
  recorder?: MediaRecorder
  sent: boolean
}

function stopTracks(stream?: MediaStream) {
  for (const track of stream?.getTracks() ?? []) track.stop()
}

async function wav(blob: Blob): Promise<ArrayBuffer> {
  const context = new OfflineAudioContext(1, 1, DICTATION_RATE)
  const audio = await context.decodeAudioData(await blob.arrayBuffer())
  const bytes = 44 + 2 * audio.length
  if (bytes <= 44 || bytes > DICTATION_BYTES) throw new Error('format')
  const buffer = new ArrayBuffer(bytes)
  const view = new DataView(buffer)
  for (const [at, text] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ] as const)
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  for (const [at, n] of [
    [4, bytes - 8],
    [16, 16],
    [24, DICTATION_RATE],
    [28, DICTATION_RATE * 2],
    [40, bytes - 44],
  ] as const)
    view.setUint32(at, n, true)
  for (const [at, n] of [
    [20, 1],
    [22, 1],
    [32, 2],
    [34, 16],
  ] as const)
    view.setUint16(at, n, true)
  const mono = audio.getChannelData(0)
  for (let i = 0; i < mono.length; i++) view.setInt16(44 + 2 * i, Math.max(-1, Math.min(1, mono[i] ?? 0)) * 32767, true)
  return buffer
}

export function Dictation({
  token,
  cancelRef,
  discardDraft,
  onCancel,
  insert,
}: {
  token: string
  cancelRef: RefObject<(() => void) | null>
  discardDraft: ReactNode
  onCancel: () => void
  insert: (text: string) => void
}) {
  const t = useT()
  const [state, setState] = useState<State>('idle')
  const attempt = useRef<Attempt | null>(null)
  const recorderType = ['audio/webm;codecs=opus', 'audio/mp4'].find(type => MediaRecorder.isTypeSupported(type))

  const headers = useCallback(
    (a: Attempt) => ({
      'x-board': '1',
      'x-board-dictation': token,
      'x-board-dictation-id': a.id,
    }),
    [token],
  )

  const cancel = useCallback(() => {
    const a = attempt.current
    if (!a) return
    attempt.current = null
    clearTimeout(a.deadline)
    stopTracks(a.stream)
    if (a.recorder && a.recorder.state !== 'inactive') {
      try {
        a.recorder.stop()
      } catch {
        // The stream's tracks have already stopped.
      }
    }
    a.abort.abort()
    if (a.sent)
      void fetch(DICTATION_PATH, {
        method: 'POST',
        redirect: 'error',
        keepalive: true,
        headers: { ...headers(a), 'x-board-dictation-cancel': '1' },
      }).catch(() => undefined)
  }, [headers])

  // The key changes with the target panel, device, session or opening. Cleanup must precede
  // any late callback that could otherwise write into the next panel's draft.
  useLayoutEffect(() => {
    const reset = () => {
      cancel()
      setState('idle')
    }
    cancelRef.current = reset
    window.addEventListener('pagehide', reset)
    return () => {
      window.removeEventListener('pagehide', reset)
      cancelRef.current = null
      cancel()
    }
  }, [cancelRef, cancel])

  function finish(a: Attempt, next: State) {
    if (attempt.current !== a) return
    cancel()
    setState(next)
  }

  async function recognize(a: Attempt, blob: Blob) {
    if (attempt.current !== a) return
    let body: ArrayBuffer
    try {
      body = await wav(blob)
    } catch {
      return finish(a, 'format')
    }
    if (attempt.current !== a) return
    try {
      a.sent = true
      const response = await fetch(DICTATION_PATH, {
        method: 'POST',
        redirect: 'error',
        headers: { ...headers(a), 'content-type': 'audio/wav' },
        body,
        signal: a.abort.signal,
      })
      const result = await response.json()
      if (attempt.current !== a) return
      a.sent = false
      if (response.ok && typeof result.text === 'string' && result.text) {
        insert(result.text)
        finish(a, 'idle')
      } else {
        const error = result.error
        finish(a, error === 'busy' || error === 'format' || error === 'empty' || error === 'timeout' ? error : 'engine')
      }
    } catch {
      finish(a, 'engine')
    }
  }

  function stop(a: Attempt) {
    if (attempt.current !== a || a.recorder?.state !== 'recording') return
    clearTimeout(a.deadline)
    a.deadline = setTimeout(() => finish(a, 'timeout'), DICTATION_TIMEOUT_MS + 5_000)
    setState('recognizing')
    try {
      a.recorder.stop()
    } catch {
      finish(a, 'device')
    } finally {
      stopTracks(a.stream)
    }
  }

  async function start() {
    if (attempt.current || !recorderType) return
    const a: Attempt = { id: crypto.randomUUID(), abort: new AbortController(), sent: false }
    attempt.current = a
    setState('permission')
    a.deadline = setTimeout(() => finish(a, 'timeout'), 15_000)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
      if (attempt.current !== a) return stopTracks(stream)
      a.stream = stream
      clearTimeout(a.deadline)
      const recorder = new MediaRecorder(stream, { mimeType: recorderType })
      a.recorder = recorder
      const chunks: Blob[] = []
      let size = 0
      recorder.ondataavailable = ({ data }) => {
        if (attempt.current !== a) return
        size += data.size
        if (size > DICTATION_BYTES) return finish(a, 'format')
        if (data.size) chunks.push(data)
      }
      recorder.onstop = () => void recognize(a, new Blob(chunks, { type: recorder.mimeType }))
      recorder.onerror = () => finish(a, 'device')
      for (const track of stream.getTracks()) track.addEventListener('ended', () => finish(a, 'device'), { once: true })
      recorder.start(250)
      a.deadline = setTimeout(() => stop(a), DICTATION_RECORD_MS)
      setState('recording')
    } catch (error) {
      finish(a, error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : 'device')
    }
  }

  const busy = state === 'permission' || state === 'recording' || state === 'recognizing'
  const label = t(state === 'recording' ? 'dictation.stop' : 'dictation.start')
  return (
    <span className="dictation" data-state={state}>
      <span className="dictation-status" role="status">
        {state === 'idle' ? '' : t(`dictation.${state}`)}
      </span>
      {busy ? (
        <button
          type="button"
          className="attach dictation-cancel"
          title={t('dictation.cancel')}
          aria-label={t('dictation.cancel')}
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            cancelRef.current?.()
            onCancel()
          }}
        >
          <CrossIcon />
        </button>
      ) : (
        discardDraft
      )}
      <button
        type="button"
        className="attach dictation-mic"
        aria-label={label}
        title={label}
        aria-pressed={state === 'recording'}
        disabled={!recorderType || (busy && state !== 'recording')}
        onMouseDown={event => event.preventDefault()}
        onClick={() => (attempt.current ? stop(attempt.current) : void start())}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <rect x="9" y="2.5" width="6" height="13" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v4m-3 0h6" />
        </svg>
      </button>
    </span>
  )
}

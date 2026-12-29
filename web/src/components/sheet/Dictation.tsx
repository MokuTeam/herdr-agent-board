import { type ReactNode, type RefObject, useCallback, useLayoutEffect, useRef, useState } from 'react'
import { DICTATION_PATH } from '../../../../src/core/dictation.ts'
import { useHoldReload } from '../../hooks/useHoldReload.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { CrossIcon } from '../icons.tsx'
import { startLiveAudio } from './live-audio.ts'

type State =
  | 'idle'
  | 'permission'
  | 'recording'
  | 'recognizing'
  | 'denied'
  | 'device'
  | 'empty'
  | 'busy'
  | 'timeout'
  | 'engine'
type Attempt = {
  abort: AbortController
  deadline?: ReturnType<typeof setTimeout>
}

export async function readDictation(signal: AbortSignal) {
  try {
    const response = await fetch(DICTATION_PATH, {
      headers: { 'x-board': '1' },
      redirect: 'error',
      cache: 'no-store',
      signal,
    })
    if (!response.ok) return null
    const { token, stream } = await response.json()
    return typeof token === 'string' && token ? { token, stream: stream === true } : null
  } catch {
    return null
  }
}

export function recordingTime(seconds: number) {
  const part = (n: number) => String(n).padStart(2, '0')
  const minutes = Math.floor(seconds / 60)
  return `${minutes < 60 ? minutes : `${Math.floor(minutes / 60)}:${part(minutes % 60)}`}:${part(seconds % 60)}`
}

export function Dictation({
  live,
  cancelRef,
  discardDraft,
  onCancel,
}: {
  live: {
    sending?: boolean
    start: (stop: () => void) => void
    update: (text: string, final: boolean) => void
    clear: (success?: boolean) => void
  }
  cancelRef: RefObject<(() => void) | null>
  discardDraft: ReactNode
  onCancel: () => void
}) {
  const t = useT()
  const [state, setState] = useState<State>('idle')
  const attempt = useRef<Attempt | null>(null)
  const callbacks = useRef(live)
  callbacks.current = live
  const meter = useRef<HTMLSpanElement>(null)
  const clock = useRef<HTMLSpanElement>(null)
  const audio = useRef<ReturnType<typeof startLiveAudio> | null>(null)
  const cancel = useCallback((success = false) => {
    const a = attempt.current
    if (!a) return
    attempt.current = null
    if (audio.current) {
      audio.current.cancel()
      audio.current = null
      callbacks.current.clear(success)
    }
    clearTimeout(a.deadline)
    a.abort.abort()
  }, [])

  // The key changes with the target panel, device, session or opening. Cleanup must precede
  // any late callback that could otherwise write into the next panel's draft.
  useLayoutEffect(() => {
    const reset = () => {
      cancel()
      setState('idle')
    }
    // Board updates can reload the page mid-dictation. Save the last hypothesis
    // in the current draft. Keep it on navigation during a send too. Explicit Cancel discards it.
    const saveAndReset = () => {
      const text = audio.current?.transcript()
      if (text) callbacks.current.update(text, true)
      reset()
    }
    cancelRef.current = reset
    window.addEventListener('pagehide', saveAndReset)
    return () => {
      window.removeEventListener('pagehide', saveAndReset)
      cancelRef.current = null
      if (callbacks.current.sending) saveAndReset()
      else cancel()
    }
  }, [cancelRef, cancel])

  function finish(a: Attempt, next: State) {
    if (attempt.current !== a) return
    cancel(next === 'idle' || next === 'empty')
    setState(next)
  }

  async function start() {
    if (attempt.current) return
    const a: Attempt = { abort: new AbortController() }
    attempt.current = a
    setState('permission')
    // A tab can outlive the local Board process. Bind each attempt to its current capability
    // before recording, without replaying audio if the process changes mid-stream.
    a.deadline = setTimeout(() => finish(a, 'timeout'), 15_000)
    const current = await readDictation(a.abort.signal)
    if (attempt.current !== a) return
    clearTimeout(a.deadline)
    if (!current) return finish(a, 'engine')
    audio.current = startLiveAudio(
      { 'x-board': '1', 'x-board-dictation': current.token },
      {
        level: (value, time) => {
          meter.current?.style.setProperty('--level', String(value))
          const elapsed = recordingTime(time)
          if (clock.current && clock.current.textContent !== elapsed) clock.current.textContent = elapsed
        },
        state: state => {
          if (state === 'recording') callbacks.current.start(() => audio.current?.stop())
          setState(state)
        },
        fail: (error, recovered) => {
          if (attempt.current !== a) return
          if (recovered) callbacks.current.update(recovered, true)
          finish(a, error)
        },
        text: (value, final) => {
          if (attempt.current !== a) return
          callbacks.current.update(value, final)
          if (final) finish(a, 'idle')
        },
      },
      current.stream,
    )
  }

  const busy = state === 'permission' || state === 'recording' || state === 'recognizing'
  useHoldReload(busy)
  const label = t(state === 'recording' ? 'dictation.stop' : 'dictation.start')
  return (
    <span className="dictation" data-state={state}>
      <span className="dictation-status" role="status">
        {state === 'recording' ? (
          <span className="dictation-live">
            <span className="dictation-dot" aria-hidden="true" />
            {t('dictation.listening')}
            <span className="dictation-meter" ref={meter} aria-hidden="true">
              <span />
            </span>
            <span className="dictation-time" ref={clock} aria-hidden="true">
              0:00
            </span>
          </span>
        ) : state === 'idle' ? (
          ''
        ) : (
          t(live.sending ? 'dictation.sending' : `dictation.${state}`)
        )}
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
        disabled={busy && state !== 'recording'}
        onMouseDown={event => event.preventDefault()}
        onClick={() => (audio.current ? audio.current.stop() : void start())}
      >
        {state === 'recording' ? (
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="3" />
          </svg>
        ) : (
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
        )}
      </button>
    </span>
  )
}

// Under the question a session ended its turn with (#1633): its whole last message, opened here, and
// the answer to it, which goes as any message of the user's (the composer's outbox), once. Text typed
// for one question stays with it: with another one up it takes a second press.
import { useState } from 'react'
import type { ConversationTurn } from '../../../../src/core/transcript.ts'
import type { Item } from '../../../../src/core/types.ts'
import type { OutboxControls } from '../../hooks/useComposer.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { askedKey, askedOf, replyTarget, typed, yesNo } from '../../models/asked.ts'
import { sendsOnKey } from '../../models/composer.ts'
import { MessageText } from './MessageText.tsx'

export interface AskedReplyProps {
  item: Item
  /** The session's turns as read so far; its last message is what the block opens. */
  conversation: readonly ConversationTurn[] | undefined
  outbox: OutboxControls
  /** Why no answer can go from here; '' when one can. */
  why: string
  /** Another message to the session is still on its way: the answer waits for it. */
  busy?: boolean
}

export function AskedReply({ item, conversation, outbox, why, busy = false }: AskedReplyProps) {
  const t = useT()
  const asked = askedOf(item)
  const of = askedKey(asked)
  const [, setDrawn] = useState(0)
  const redraw = () => setDrawn(n => n + 1)
  const [openFor, setOpenFor] = useState('')
  const open = openFor === of
  const last = conversation?.findLast(turn => turn.role === 'assistant')
  const state = outbox.answer(item.key, asked)
  const target = replyTarget(item)
  const saved = typed.get(target)
  const text = saved?.text ?? ''
  const moved = !!text && saved?.of !== of
  const words = yesNo(asked.question)

  function say(answer: string) {
    // The text leaves the field only once it is on its way.
    if (outbox.say(answer, asked)) typed.delete(target)
    redraw()
  }

  function submit() {
    if (!text.trim() || busy) return
    if (!moved) return say(text)
    // The first press only takes the new question for this text.
    typed.set(target, { of, text })
    redraw()
  }

  return (
    <div className="asked-reply">
      {state && state.state !== 'failed' ? (
        <p className="asked-note" role="status">
          {t(state.state === 'sent' ? 'asked.sent' : 'asked.sending')}
        </p>
      ) : state ? (
        <p className="asked-note" role="status">
          {t('asked.failed', { error: state.error })}
        </p>
      ) : why ? (
        <p className="asked-note">{why}</p>
      ) : (
        <form
          className="asked-form"
          onSubmit={e => {
            e.preventDefault()
            submit()
          }}
        >
          {moved && (
            <p className="asked-note" role="alert">
              {t('asked.moved')}
            </p>
          )}
          {busy && (
            <p className="asked-note" role="status">
              {t('asked.busy')}
            </p>
          )}
          {item.sleeping && <p className="asked-note">{t('asked.wakes')}</p>}
          {/* Not over typed text: a button would send its word and leave that behind. */}
          {words && !text.trim() && (
            <div className="asked-quick">
              {[words.yes, words.no].map(word => (
                <button
                  type="button"
                  className="button"
                  data-answer={word}
                  key={word}
                  disabled={busy}
                  onClick={() => say(word)}
                >
                  {word}
                </button>
              ))}
            </div>
          )}
          <div className="asked-row">
            <textarea
              rows={1}
              value={text}
              placeholder={t('asked.reply')}
              aria-label={t('asked.reply')}
              onChange={e => {
                const value = e.currentTarget.value
                // Emptied, it belongs to no question: what is typed next is for the one on show.
                if (value) typed.set(target, { of: saved?.of ?? of, text: value })
                else typed.delete(target)
                redraw()
              }}
              onKeyDown={e => {
                const { key, shiftKey, keyCode } = e
                if (!sendsOnKey({ key, shiftKey, keyCode, isComposing: e.nativeEvent.isComposing })) return
                e.preventDefault()
                submit()
              }}
            />
            <button type="submit" className="button asked-send" disabled={busy || !text.trim()}>
              {t('asked.send')}
            </button>
          </div>
        </form>
      )}
      {last && (
        <>
          <button
            type="button"
            className="asked-more"
            data-act="asked-full"
            aria-expanded={open}
            onClick={() => setOpenFor(open ? '' : of)}
          >
            {t(open ? 'asked.fullLess' : 'asked.full')}
          </button>
          {open && (
            <div className="asked-full">
              <MessageText text={last.text} cut={last.cut} />
              {last.cut && <p className="msg-cut">{t('thread.cut')}</p>}
            </div>
          )}
        </>
      )}
    </div>
  )
}

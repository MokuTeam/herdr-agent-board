// What an owner's message says before its words (core/message-front.ts), drawn as a small quote instead
// of the raw lines: the message it answers, which a press goes to, and the reactions told with it. The
// strip over the message box shows the same quote before the message is sent.
import type { FrontQuote, MessageFront } from '../../../../src/core/message-front.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { plain } from '../../models/card.ts'
import { classNames } from '../class-names.ts'
import { ReplyGlyph } from '../icons.tsx'

export type OpenQuote = ((quote: FrontQuote, from: HTMLElement) => void) | undefined

/** Whose words, when, and their beginning. */
export function QuoteText({ quote }: { quote: FrontQuote }) {
  const t = useT()
  return (
    <>
      <span className="quote-who">
        {t(quote.role === 'user' ? 'reply.you' : 'reply.session')} <span className="quote-when">{quote.when}</span>
      </span>
      <span className="quote-text">{plain(quote.text) || '…'}</span>
    </>
  )
}

function Quote({ quote, emojis, onOpen }: { quote: FrontQuote; emojis?: readonly string[]; onOpen: OpenQuote }) {
  const t = useT()
  const inside = (
    <>
      {emojis ? <span className="quote-emoji">{emojis.join(' ')}</span> : <ReplyGlyph />}
      <span className="quote-body">
        <QuoteText quote={quote} />
      </span>
    </>
  )
  const className = classNames('msg-quote', !!emojis && 'reacted')
  if (!onOpen) return <div className={className}>{inside}</div>
  return (
    <button type="button" className={className} title={t('reply.open')} onClick={e => onOpen(quote, e.currentTarget)}>
      {inside}
    </button>
  )
}

export function FrontLines({ front, onOpen }: { front: MessageFront; onOpen?: OpenQuote }) {
  return (
    <>
      {front.reactions.map((r, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a sent message's lines never change; their order is theirs
        <Quote key={n} quote={r} emojis={r.emojis} onOpen={onOpen} />
      ))}
      {front.reply && <Quote quote={front.reply} onOpen={onOpen} />}
    </>
  )
}

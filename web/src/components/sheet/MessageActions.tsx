// What the owner does with a message of the thread, on the computer: ↩ answers it (the strip over the
// message box, Composer.tsx) and 🙂 puts a reaction on it, both quiet in the bubble's corner beside the
// 📌; the reactions show under its words and come off with a press.
import { useRef, useState } from 'react'
import { type MessageReaction, reactionsOn } from '../../../../src/core/message-reactions.ts'
import type { AssistantTurn, UserTurn } from '../../../../src/core/transcript.ts'
import { useT } from '../../i18n/I18nProvider.tsx'
import { classNames } from '../class-names.ts'
import { ReactGlyph, ReplyGlyph } from '../icons.tsx'
import { EmojiPopover } from './EmojiPopover.tsx'
import type { ThreadLinks } from './ThreadLinks.tsx'

interface MessageProps {
  turn: UserTurn | AssistantTurn
  links: ThreadLinks
}

const none: readonly MessageReaction[] = []

export function MessageReactions({ turn, links: { reactions = none, onReact } }: MessageProps) {
  const t = useT()
  const on = onReact ? reactionsOn(reactions, turn) : none
  if (!on.length) return null
  return (
    <span className="msg-reactions">
      {on.map(r => {
        const known = t(r.told === undefined ? 'react.untold' : 'react.told')
        const off = t('react.off', { emoji: r.emoji })
        return (
          <button
            key={r.id}
            type="button"
            className={classNames('msg-reaction', r.told === undefined && 'untold')}
            title={`${known}. ${off}`}
            aria-label={`${off}. ${known}`}
            onClick={() => onReact?.(turn, r.emoji, true)}
          >
            {r.emoji}
          </button>
        )
      })}
    </span>
  )
}

export function MessageActions({ turn, links }: MessageProps) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const { onReply, onReact, reactions = none } = links
  if (!turn.at || (!onReply && !onReact)) return null
  const active = new Set(open ? reactionsOn(reactions, turn).map(r => r.emoji) : [])
  return (
    <span className={classNames('msg-acts', open && 'open')}>
      {onReact && (
        <button
          ref={button}
          type="button"
          className="msg-act"
          title={t('react.add')}
          aria-label={t('react.add')}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ReactGlyph />
        </button>
      )}
      {onReply && (
        <button
          type="button"
          className="msg-act"
          title={t('reply.to')}
          aria-label={t('reply.to')}
          onClick={() => onReply(turn)}
        >
          <ReplyGlyph />
        </button>
      )}
      {open && button.current && (
        <EmojiPopover
          anchor={button.current}
          active={active}
          onPick={emoji => {
            setOpen(false)
            button.current?.focus()
            onReact?.(turn, emoji, active.has(emoji))
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  )
}

// The owner's reactions in the open session's thread: the detail's, and right after one was set or
// taken off, the board's answer to that. A session of another device has none here: its board keeps its own.
import { useState } from 'react'
import { type MessageReaction, reactedTo } from '../../../src/core/message-reactions.ts'
import type { AssistantTurn, UserTurn } from '../../../src/core/transcript.ts'
import { useBoardContext } from '../state/BoardProvider.tsx'
import { useSessionActions } from './useSessionActions.ts'
import type { DetailSnapshot } from './useSessionDetail.ts'

/** A detail this soon after the answer may have been read before it. */
const READ_BEFORE_MS = 3000
const NONE: readonly MessageReaction[] = []

export interface MessageReactions {
  list: readonly MessageReaction[]
  /** Set `emoji` on a message, or take it off; undefined where the board keeps none. */
  react?: (turn: UserTurn | AssistantTurn, emoji: string, remove: boolean) => void
}

export function useMessageReactions(key: string | null, detail: DetailSnapshot): MessageReactions {
  const { data, toast } = useBoardContext()
  const actions = useSessionActions()
  const [answer, setAnswer] = useState<{ key: string; at: number; list: readonly MessageReaction[] } | null>(null)
  const item = key === null ? undefined : data?.items.find(i => i.key === key)
  if (key === null || !item?.session || item.device) return { list: NONE }
  const read = detail.key === key ? detail : null
  const said = read?.data?.reactions ?? NONE
  const { session } = item
  return {
    // What the detail says of the ones told counts at once: a message told of them meanwhile.
    list:
      answer?.key === key && (read?.at ?? 0) < answer.at + READ_BEFORE_MS
        ? answer.list.map(r => said.find(s => s.id === r.id && s.told !== undefined) ?? r)
        : said,
    react: (turn, emoji, remove) => {
      const body = { session, turn: reactedTo(turn), emoji, ...(remove && { remove }) }
      void actions.act(key, 'react', body).then(r => {
        if (r.ok) setAnswer({ key, at: Date.now(), list: (r.reactions as MessageReaction[] | undefined) ?? NONE })
        else toast(r.error, true)
      })
    },
  }
}

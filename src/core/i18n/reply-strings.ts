// The texts of replies to a message, reactions and the emoji button in a session's thread
// (web/src/components/sheet/MessageActions.tsx, FrontLines.tsx, Composer.tsx), in English and Russian;
// strings.ts merges them into the dictionaries. What the session reads is core/message-front.ts's.
import type { Lang } from '../types.ts'

export const REPLY_STRINGS: Record<Lang, Record<string, string | string[]>> = {
  en: {
    'reply.to': 'Reply',
    'reply.strip': 'You reply to this message',
    'reply.cancel': 'Do not reply to it',
    'reply.you': 'You',
    'reply.session': 'Session',
    'reply.open': 'Go to the message',
    'reply.far': 'That message is not loaded: scroll the conversation up to it',
    'react.add': 'React',
    'react.off': 'Take {emoji} off',
    'react.untold': 'The session learns of it with your next message',
    'react.told': 'The session knows of it',
    'react.err': 'The reaction was not saved',
    'compose.emoji': 'Emoji',
  },
  ru: {
    'reply.to': 'Ответить',
    'reply.strip': 'Вы отвечаете на это сообщение',
    'reply.cancel': 'Не отвечать на него',
    'reply.you': 'Вы',
    'reply.session': 'Сессия',
    'reply.open': 'К сообщению',
    'reply.far': 'Это сообщение не загружено: прокрутите разговор вверх до него',
    'react.add': 'Реакция',
    'react.off': 'Убрать {emoji}',
    'react.untold': 'Сессия узнает о ней с вашим следующим сообщением',
    'react.told': 'Сессия знает о ней',
    'react.err': 'Реакция не сохранилась',
    'compose.emoji': 'Эмодзи',
  },
}

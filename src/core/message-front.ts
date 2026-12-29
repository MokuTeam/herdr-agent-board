// What the owner's message from the page says before its words: the message it answers and the
// reactions the session was not told of yet, a line each. They are part of the text, so any agent
// reads them as they are; the thread draws them as a small quote, and a card's note goes without them.
// The lines are in the board's language and read in every language: the thread and the board may
// speak another one by then. Pure; the page has it too.
import { withoutPasteTags } from './paste-tags.ts'
import type { Lang } from './types.ts'

/** Whose words are meant: the owner's or the session's. */
export type SaidRole = 'user' | 'assistant'

/** A message of the conversation: its side, its time and the beginning of its words (excerpt). */
export interface Said {
  role: SaidRole
  at: number
  text: string
}

/** A message with the owner's reactions to it. */
export interface Reacted extends Said {
  emojis: readonly string[]
}

/** A line as the thread reads it back: `when` as it was written. */
export interface FrontQuote {
  role: SaidRole
  when: string
  text: string
}

export interface MessageFront {
  reactions: (FrontQuote & { emojis: string[] })[]
  reply: FrontQuote | null
  /** The message without these lines. */
  words: string
}

/** How much of the message a reply is to goes with it, and of one with a reaction. */
export const REPLY_CHARS = 300
export const REACTED_CHARS = 120

const LINES: Record<Lang, Record<'reply' | 'react', Record<SaidRole, string>>> = {
  en: {
    reply: {
      assistant: 'Replying to your message of {when}: “{text}”',
      user: 'Replying to my own message of {when}: “{text}”',
    },
    react: {
      assistant: 'My reaction {emoji} to your message of {when}: “{text}”',
      user: 'My reaction {emoji} to my own message of {when}: “{text}”',
    },
  },
  ru: {
    reply: {
      assistant: 'Ответ на твоё сообщение от {when}: «{text}»',
      user: 'Ответ на моё сообщение от {when}: «{text}»',
    },
    react: {
      assistant: 'Моя реакция {emoji} на твоё сообщение от {when}: «{text}»',
      user: 'Моя реакция {emoji} на моё сообщение от {when}: «{text}»',
    },
  },
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number): string => String(n).padStart(2, '0')

/** "29.12 19:20", "Dec 29, 19:20": this computer's time. */
export function whenText(at: number, lang: Lang): string {
  const d = new Date(at)
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`
  return lang === 'ru'
    ? `${two(d.getDate())}.${two(d.getMonth() + 1)} ${clock}`
    : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${clock}`
}

/**
 * A message's words on one line, nothing in them able to end the quote early: no control characters,
 * no marks of a picture or a paste that is not in this message, quotes as straight ones. A long one is
 * cut, at a word where there is one near, with "…" where it was.
 */
export function excerpt(text: string, max: number): string {
  const flat = withoutPasteTags(text)
    .replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, ' ')
    .replace(/[«»“”„]/g, '"')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
  const chars = [...flat]
  if (chars.length <= max) return flat
  const head = chars.slice(0, max - 1).join('')
  const space = head.lastIndexOf(' ')
  return `${(space > head.length * 0.8 ? head.slice(0, space) : head).trimEnd()}…`
}

/** What of a turn's text is quoted: the owner's own words, without what their message said before them. */
export const saidWords = (role: SaidRole, text: string): string => (role === 'user' ? frontOf(text).words : text)

const fill = (line: string, vars: Record<string, string>): string =>
  line.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? '')

/** The lines before the words: the reactions, then the message answered. '' for none. */
export function frontLines(reacted: readonly Reacted[], reply: Said | null, lang: Lang): string {
  const lines = LINES[lang] ?? LINES.en
  const vars = (m: Said) => ({ when: whenText(m.at, lang), text: m.text })
  return [
    ...reacted.map(m => fill(lines.react[m.role], { ...vars(m), emoji: m.emojis.join(' ') })),
    ...(reply ? [fill(lines.reply[reply.role], vars(reply))] : []),
  ]
    .map(line => `> ${line}`)
    .join('\n')
}

/** The whole message: its lines, a blank one, the words. */
export const withFront = (front: string, words: string): string => [front, words].filter(Boolean).join('\n\n')

/**
 * Whether the message is a command of the agent's ("/compact", "!ls"): it has to begin with it, so
 * nothing goes before it. A path ("/home/…") is not one.
 */
export const isCommand = (text: string): boolean => /^(?:!|\/[\w:-]+(?:\s|$))/.test(text.trimStart())

const literally = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface Reader {
  kind: 'reply' | 'react'
  role: SaidRole
  whole: RegExp
}

// One line of a language, wherever it ends: a terminal's record of the last prompt has no line breaks.
const READERS: readonly Reader[] = Object.values(LINES).flatMap(lines =>
  (['reply', 'react'] as const).flatMap(kind =>
    (['assistant', 'user'] as const).map(role => {
      const close = lines[kind][role].slice(-1)
      const body = lines[kind][role]
        .split(/(\{\w+\})/)
        .map(part =>
          part === '{when}'
            ? '(?<when>[^«“\\n]{1,24}?)'
            : part === '{text}'
              ? `(?<text>[^${close}\\n]*)`
              : part === '{emoji}'
                ? '(?<emoji>[^«“\\n]{1,400}?)'
                : literally(part),
        )
        .join('')
      return { kind, role, whole: new RegExp(`^> ${body}\\s*`, 'u') }
    }),
  ),
)

/** The marks of pictures Claude Code puts before a message's words. */
const PICTURES = /^(?:\s*\[Image #\d+\])+\s*/

/** What a message says before its words, and the words. One without such lines is all words, as it came. */
export function frontOf(text: string): MessageFront {
  const pictures = PICTURES.exec(text)?.[0] ?? ''
  let rest = text.slice(pictures.length).trimStart()
  const front: MessageFront = { reactions: [], reply: null, words: text }
  if (!rest.startsWith('> ')) return front
  for (let found = true; found && !front.reply; ) {
    found = false
    for (const { kind, role, whole } of READERS) {
      const m = whole.exec(rest)
      if (!m) continue
      const quote = { role, when: m.groups?.when ?? '', text: m.groups?.text ?? '' }
      if (kind === 'reply') front.reply = quote
      else front.reactions.push({ ...quote, emojis: (m.groups?.emoji ?? '').split(' ').filter(Boolean) })
      rest = rest.slice(m[0].length)
      found = true
      break
    }
  }
  if (front.reply || front.reactions.length) front.words = `${pictures.trimStart()}${rest}`
  return front
}

/** A prompt's own words, its paste tags out with the lines; one without such lines stays as it came. */
export function withoutFront(text: string): string {
  const { reply, reactions, words } = frontOf(withoutPasteTags(text))
  return reply || reactions.length ? words : text
}

const STARTS: readonly string[] = Object.values(LINES).flatMap(lines =>
  Object.values(lines).flatMap(kind => Object.values(kind).map(line => `> ${line.split('{')[0]}`)),
)

/**
 * What a record that keeps only the beginning of a prompt (Claude Code's last-prompt, 200 characters)
 * has of one it cut before its words: the message it is about, after "↩". Null when the words are there.
 */
export function cutInFront(text: string): string | null {
  const rest = withoutFront(text).replace(PICTURES, '').trimStart()
  if (rest !== '…' && !STARTS.some(start => rest.startsWith(start))) return null
  const { reply, reactions } = frontOf(withoutPasteTags(text))
  const about = /[«“](.*)$/s.exec(rest)?.[1] || (reply ?? reactions.at(-1))?.text || '…'
  return `↩ ${about}`
}

/** The key two excerpts of one message agree by, however each was cut. */
const wordsKey = (text: string): string =>
  text
    .replace(/\[(?:Image|Pasted text) #\d+[^\]]*\]/g, ' ')
    .replace(/["«»“”„]/g, '"')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()

/** Whether `quote` (an excerpt) is the beginning of a turn's text. */
export function quotes(quote: string, role: SaidRole, text: string): boolean {
  const words = wordsKey(withoutPasteTags(saidWords(role, text)))
  const cut = quote.endsWith('…')
  const key = wordsKey(cut ? quote.slice(0, -1) : quote)
  return cut ? words.startsWith(key) : words === key || words.startsWith(`${key} `) || (!key && !words)
}

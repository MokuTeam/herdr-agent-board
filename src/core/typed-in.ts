// A message the board pasted into Claude Code's input box, found again on the screen (#1327).
// What is known: the message of #1327 named a picture, Claude Code showed its path as an "[Image #N]"
// mark, and its text stayed in the box with no Enter. Why the Enter was lost is not known (it may be
// the image read, it may be the session compacting while idle). So a message that names a picture is
// looked for in the box after it was typed, and only the board's own text, all of it and nothing
// else, gets the Enter again.

const PICTURE = /\.(?:png|jpe?g|gif|webp)$/i
const FOLDER = /[\\/]/
/** A word that is the path (with a folder part) of a picture file, as the board puts attached files into a message. */
const isPicture = (word: string): boolean => FOLDER.test(word) && PICTURE.test(word)

/** Whether a message names a picture file by its path, so that Claude Code takes it as an image. */
export const namesImage = (text: unknown): boolean =>
  String(text ?? '')
    .split(/\s+/)
    .some(isPicture)

// Bounded, so that a screen of unclosed marks cannot make it slow.
const MARK = /\[(?:Image|Pasted text) #\d+[^\]]{0,60}\]/g
const squeeze = (s: string): string => s.replace(/\s+/g, '')
/** A box shorter than this is not taken for the start of the message. */
const PIECE = 8
// shortcut: Claude Code folds a long paste into a "[Pasted text #N +M lines]" chip; from what length is
// not known here, so a chip only stands for a message at least this long. Upgrade: read it from Claude.
const FOLDED = 500

/** What a message is made of, worked out once, however often the box is looked at. */
type Shape = {
  /** Its words without whitespace, picture paths and all. */
  all: string
  /** The same without the picture paths: what is left once Claude Code turned them into marks. */
  rest: string
  pictures: number
  long: boolean
}

function shapeOf(sent: string): Shape {
  const words = sent.split(/\s+/).filter(Boolean)
  const rest = words.filter(w => !isPicture(w))
  return { all: words.join(''), rest: rest.join(''), pictures: words.length - rest.length, long: sent.length >= FOLDED }
}

type Holds = 'empty' | 'whole' | 'part' | 'other'

function holds(draft: string, m: Shape): Holds {
  if (!draft.trim()) return 'empty'
  const marks = draft.match(MARK) ?? []
  const images = marks.filter(mark => mark.startsWith('[Image')).length
  const chips = marks.length - images
  // No more pictures than the message names, and a chip only for a long message: a screenshot the
  // user pasted themselves, or a text of theirs that Claude Code folded, is not the board's.
  if (images > m.pictures || chips > (m.long ? 1 : 0)) return 'other'
  const shown = squeeze(draft.replace(MARK, ' '))
  // A chip stands for the long message, and nothing else may be beside it and the picture marks.
  if (chips) return shown ? 'other' : 'whole'
  // The pictures are marks in the box, or, when Claude could not read a file, still their paths.
  const full = images ? m.rest : m.all
  if (shown === full && (shown || images)) return 'whole'
  if (!shown) return 'part'
  return shown.length >= PIECE && full.startsWith(shown) ? 'part' : 'other'
}

/**
 * What the input box `draft` (inputDraft) holds of the message `sent`: nothing; exactly the message
 * (`whole`: its picture paths may be marks now, spaces and line breaks do not count, and a pasted-text
 * chip stands for a long one); the start of it (`part`: the picture's mark came first, the rest is
 * still being taken in); or anything else (`other`), which is not the board's to touch: the user's own
 * text, with or without the message in it, or more pictures than the message names.
 */
export const boxHolds = (draft: string, sent: string): Holds => holds(draft, shapeOf(sent))

/** boxHolds for one message that is looked at again and again: the message is taken apart once. */
export function holdsFor(sent: string): (draft: string) => Holds {
  const shape = shapeOf(sent)
  return draft => holds(draft, shape)
}

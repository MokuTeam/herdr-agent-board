// A message the board pasted into Claude Code's input box, found again on the screen (#1327).
// What is known: the message of #1327 named a picture, Claude Code showed its path as an "[Image #N]"
// mark, and its text stayed in the box with no Enter. Why the Enter was lost is not known (it may be
// the image read, it may be the session compacting while idle). So a message that names a picture is
// looked for in the box after it was typed, and only the board's own text, all of it and nothing
// else, gets the Enter again.

/** A path (with a folder part, no spaces) to a picture file, as the board puts attached files into a message. */
const IMAGE_PATH = /[\\/][^\s]*\.(?:png|jpe?g|gif|webp)(?=\s|$)/i
const IMAGE_PATH_TOKENS = /\S*[\\/]\S*\.(?:png|jpe?g|gif|webp)(?=\s|$)/gi

/** Whether a message names a picture file by its path, so that Claude Code takes it as an image. */
export const namesImage = (text: unknown): boolean => IMAGE_PATH.test(String(text ?? ''))

const MARK = /\[(?:Image|Pasted text) #\d+[^\]]*\]/g
const PASTED = /\[Pasted text #\d+/
const IMAGE = /\[Image #\d+[^\]]*\]/
const squeeze = (s: string): string => s.replace(/\s+/g, '')
/** A box shorter than this is not taken for the start of the message. */
const PIECE = 8
// shortcut: Claude Code folds a long paste into a "[Pasted text #N +M lines]" chip; from what length is
// not known here, so a chip only stands for a message at least this long. Upgrade: read it from Claude.
const FOLDED = 500

/**
 * What the input box `draft` (inputDraft) holds of the message `sent`: nothing; exactly the message
 * (`whole`: its picture paths may be marks now, spaces and line breaks do not count, and a pasted-text
 * chip stands for a long one); the start of it (`part`: the picture's mark came first, the rest is
 * still being taken in); or anything else (`other`), which is not the board's to touch: the user's own
 * text, with or without the message in it.
 */
export function boxHolds(draft: string, sent: string): 'empty' | 'whole' | 'part' | 'other' {
  if (!draft.trim()) return 'empty'
  const shown = squeeze(draft.replace(MARK, ' '))
  // Only pictures were sent: their marks are all there is to see.
  const marked = squeeze(sent.replace(IMAGE_PATH_TOKENS, ' '))
  if (!marked) return IMAGE.test(draft) && !shown ? 'whole' : 'other'
  if (PASTED.test(draft)) return !shown && sent.length >= FOLDED ? 'whole' : 'other'
  // The pictures are marks in the box, or, when Claude could not read a file, still their paths.
  if (IMAGE.test(draft) ? shown === marked : shown === squeeze(sent)) return 'whole'
  if (!shown) return 'part'
  return shown.length >= PIECE && marked.startsWith(shown) ? 'part' : 'other'
}

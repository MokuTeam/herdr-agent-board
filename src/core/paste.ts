// What Claude Code puts around pasted text: a long paste comes between <pasted_content id="…"> and
// </pasted_content id="…">, a pasted image as an "[Image #N]" mark before the text. The board types
// its own lines in as a paste too, so a long one, or one with an image, starts with these (#1754).

/** Pasted text comes between <pasted_content id="…"> and </pasted_content id="…">: the text only. */
export const withoutPasteTags = (text: string): string =>
  text.replace(/<pasted_content id="[^"]*">\n?|\n?<\/pasted_content id="[^"]*">/g, '')

const OPENING = /^(?:\s+|\[Image #\d+\]|<pasted_content id="[^"]*">)+/

/**
 * A prompt from its first words on: who wrote it is told by them. Only what stands before them goes, so what
 * follows the first paste, quoted or not, never makes a board line read as the owner's.
 */
export const fromFirstWords = (text: unknown): string => String(text ?? '').replace(OPENING, '')

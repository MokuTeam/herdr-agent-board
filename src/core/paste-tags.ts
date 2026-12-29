// The tags Claude Code puts around pasted text in a prompt. Pure, no imports.

/** Pasted text comes between <pasted_content id="…"> and </pasted_content id="…">: the text only. */
export const withoutPasteTags = (text: string): string =>
  text.replace(/<pasted_content id="[^"]*">\n?|\n?<\/pasted_content id="[^"]*">/g, '')

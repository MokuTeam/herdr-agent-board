// The dialogs wake recognises on a pane's screen (plain text, escapes stripped), as herdr-wake
// does (herdr-wake/src/screen.mjs). Claude Code's input box is read with the board's own
// inputDraft (src/core/dialogs/input-box.ts), not a copy of it.

export const RESUME_REFUSED = 'board resume: not available to sessions of this profile'

/** /exit in a session with background shells or scheduled tasks asks whether to stop them. */
export function isExitTasksDialog(plain: string): boolean {
  return /will stop when you exit/.test(plain)
}

/** Claude asks whether to trust the folder or its repository. */
export function isTrustDialog(plain: string): boolean {
  return /Yes, I trust this (?:folder|repository)\b/.test(plain)
}

/** A launcher that starts Claude with development channels gets a confirmation dialog first. */
export function isChannelsWarning(plain: string): boolean {
  return /Loading development channels/.test(plain) && /❯\s*1\.\s*I am using this for local development/.test(plain)
}

/**
 * The shell answered the session's wake line with "command not found" (#1209): `board` itself, or
 * what an escape sequence left glued before it. Only what follows the line's last echo counts, so an
 * earlier attempt's answer does not; spaces and line breaks are ignored, as the pane wraps them.
 */
export function isLineNotFound(plain: string, session: string): boolean {
  const flat = plain.replace(/\s+/g, '')
  const at = flat.lastIndexOf(`boardresume${session}`)
  return (
    at >= 0 && /board:(command)?notfound|(commandnotfound|Unknowncommand):?[0-9;~u[]{0,12}board/.test(flat.slice(at))
  )
}

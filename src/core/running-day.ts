// Apart from core/mokupilot-day.ts: the page uses it too (core/stuck.ts), and that file reaches node:path (#1549).

/** Whether an item is the day's session with its day running, not one that does not answer now (#1498). */
export const isRunningDay = (i: { readonly day?: true; readonly dayAway?: true }): boolean => !!i.day && !i.dayAway

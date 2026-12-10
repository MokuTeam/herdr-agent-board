// What Claude Code adds of its own to a session file it only resumed and left (#1117,
// adapters/session-switch-files.ts claudeTargetUsed): the line types Claude Code 2.1.330 was seen to
// add, each with synthetic content and, as there, no uuid. No record of the conversation among them.

const line = (type: string, session: string, more: Record<string, unknown> = {}): string =>
  JSON.stringify({ type, sessionId: session, timestamp: '2026-12-04T10:00:00.000Z', ...more })

/** On resume, before any prompt. */
export const resumeBookkeeping = (session: string): string[] => [
  line('data-flow-incomplete', session),
  line('session-owner', session, { owner: 'cli' }),
  line('atis-latch', session, { latched: false }),
  line('tools-used', session, { tools: [] }),
  line('derived-from', session, { from: 'resume' }),
]

/** On /exit. */
export const exitBookkeeping = (session: string): string[] => [
  line('cost-state', session, { cost: 0 }),
  line('mode', session, { mode: 'default' }),
  line('permission-mode', session, { permissionMode: 'default' }),
  line('cost-state', session, { cost: 0 }),
]

/** Seen in other runs. */
export const otherBookkeeping = (session: string): string[] => [
  line('ai-title', session, { title: 'A synthetic title' }),
  line('repl-mode', session, { on: false }),
  JSON.stringify({ type: 'file-history-snapshot', messageId: 'm-0', snapshot: { trackedFileBackups: {} } }),
]

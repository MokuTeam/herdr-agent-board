import { codexIn } from '../adapters/herdr.ts'
import { sameCodexRun } from '../core/codex.ts'

const attempts = new Map<string, { run: string; terminal: string; session?: string }>()

export function rememberStartup(pane: string, terminal: string, run: string, session?: string) {
  attempts.delete(pane)
  if (attempts.size >= 256) attempts.delete(attempts.keys().next().value ?? '')
  attempts.set(pane, { terminal, run, ...(session && { session }) })
}

// Only the serving node can establish continuity. Never infer it from a reused pane.
export async function registeredStartup(pane: string, terminal: string, session: string, lookup = codexIn) {
  const prior = attempts.get(pane)
  if (!prior || prior.terminal !== terminal) return
  // A new Codex process can resume the same session in the very same terminal.
  if (prior.session && prior.session !== session) return
  const now = await lookup(pane)
  if (!now || now.session !== session || attempts.get(pane) !== prior) return
  if (!sameCodexRun(prior.run, now.run)) {
    attempts.delete(pane)
    return
  }
  prior.session = session
  return prior.run
}

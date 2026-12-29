// Local to each installation. The exception is a configured profile, never a display name or cwd.
export interface CodexOnly {
  isolatedProfile?: string
  resume?: string[]
}

export const unavailable = 'Recipient unavailable. This installation allows only Codex outside its isolated profile.'
export const defaultModel = 'gpt-6.3-astra'

export function blocked(policy: CodexOnly | undefined, agent?: string | null, profile?: string | null) {
  return !!policy && agent !== 'codex' && !(agent === 'claude' && profile && profile === policy.isolatedProfile)
}

export function resumeArgs(policy: CodexOnly | undefined, id: string) {
  const sid = id.toLowerCase()
  const override = Array.isArray(policy?.resume) && policy.resume.includes(sid)
  return [...(override ? ['--model', defaultModel, '-c', 'model_reasoning_effort=low'] : []), 'resume', sid]
}

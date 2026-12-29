import type { Config } from './types.ts'
// Local to each installation. The exception is a configured profile, never a display name or cwd.
export interface CodexOnly {
  isolatedDevice?: string
  isolatedProfile?: string
  resume?: string[]
}

export const unavailable = 'Recipient unavailable. This installation allows only Codex outside its isolated profile.'
export const defaultModel = 'gpt-6.3-astra'

export interface Scope extends CodexOnly {
  local?: string | undefined
  localClosed?: boolean
}

export function scope(cfg: Config | undefined): Scope | undefined {
  const policy = cfg?.codexOnly
  if (!policy) return
  const node = cfg.node ?? cfg.nodes
  const local = node && typeof node === 'object' && 'id' in node && typeof node.id === 'string' ? node.id : undefined
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles.filter(p => p?.id === policy.isolatedProfile) : []
  return { ...policy, local, localClosed: profiles.length === 1 && profiles[0].closed === true }
}

interface Identity {
  profile?: unknown
  category?: unknown
  closed?: unknown
  device?: unknown
  key?: unknown
}
export function blocked(policy: Scope | undefined, agent?: string | null, target?: Identity | null) {
  if (!policy || agent === 'codex') return false
  const id = policy.isolatedProfile
  const host = policy.isolatedDevice
  if (
    agent !== 'claude' ||
    !id ||
    !host ||
    !policy.local ||
    target?.profile !== id ||
    target.category !== id ||
    target.closed !== true
  )
    return true
  const remote = typeof target.key === 'string' && target.key.startsWith('@')
  if (remote) return policy.local === host || target.device !== host || !String(target.key).startsWith(`@${host}:`)
  return (
    policy.local !== host ||
    !policy.localClosed ||
    (target.device !== undefined && target.device !== host && target.device !== 'local')
  )
}

export function resumeArgs(policy: CodexOnly | undefined, id: string) {
  const sid = id.toLowerCase()
  const override = Array.isArray(policy?.resume) && policy.resume.includes(sid)
  return [...(override ? ['--model', defaultModel, '-c', 'model_reasoning_effort=low'] : []), 'resume', sid]
}

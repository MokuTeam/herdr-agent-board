// Bounded context handoff between agents or Claude profiles (#634): pure target parsing,
// refusal checks, and prompt budget assembly. No I/O or node: imports.

import { CODEX_AGENT } from './codex.ts'
import { AGY_AGENT, CLAUDE_AGENT, type LaunchAgentId } from './launch/agents.ts'
import { PI_AGENT } from './pi.ts'
import type { ConversationTurn } from './transcript.ts'

// shortcut: counts UTF-16 characters rather than tokens (roughly 3k-4k tokens for ASCII, more for CJK/emoji), upgrade to a tokenizer or per-agent token estimator if briefs exceed target context limits.
export const DEFAULT_HANDOFF_BUDGET = 12_000
export const MAX_HANDOFF_BUDGET = 20_000
export const MIN_HANDOFF_BUDGET = 200
export const FIRST_GOAL_MAX = 2_000
export const TOOL_DETAIL_MAX = 160
export const MAX_TURN_CHARS = 3_000

export interface HandoffTarget {
  agent: LaunchAgentId
  profile?: string
}

export interface HandoffLink {
  key: string
  name: string
  agent: string
  at: number
}

export interface HandoffCandidate {
  key?: string | undefined
  agent?: string | undefined
  status?: string | undefined
  sleeping?: boolean | undefined
  cwd?: string | undefined
  helpers?: { running?: number | undefined; workflows?: number | undefined } | null | undefined
  launchOnly?: boolean | undefined
  launch?: unknown
}

export interface HandoffBriefInput {
  sourceName: string
  sourceAgent: string
  sourceKey: string
  cwd: string
  category: string
  firstGoal?: string | null
  turns: readonly ConversationTurn[]
  cardNote?: string
  threads?: readonly string[]
  note?: string
  budget?: number
}

export interface HandoffBriefResult {
  text: string
  budget: number
  chars: number
  includedTurns: number
  omittedTurns: number
  truncated: boolean
}

const KNOWN_AGENTS: ReadonlySet<string> = new Set([AGY_AGENT, CODEX_AGENT, PI_AGENT, CLAUDE_AGENT])

/** Parse `<agent>[:<profile>]` into a validated HandoffTarget (`agy`, `codex`, `pi`, `claude[:profile]`). */
export function parseHandoffTarget(raw: unknown): { ok: true; target: HandoffTarget } | { ok: false; error: string } {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return { ok: false, error: 'target is required (agy, codex, pi, or claude[:profile])' }
  const colon = s.indexOf(':')
  if (colon < 0) {
    const agent = s.toLowerCase()
    if (!KNOWN_AGENTS.has(agent)) {
      return { ok: false, error: `unknown target agent "${s}": expected agy, codex, pi, or claude[:profile]` }
    }
    return { ok: true, target: { agent: agent as LaunchAgentId } }
  }
  const agent = s.slice(0, colon).trim().toLowerCase()
  const profile = s.slice(colon + 1).trim()
  if (agent !== CLAUDE_AGENT) {
    if (!KNOWN_AGENTS.has(agent)) {
      return { ok: false, error: `unknown target agent "${s}": expected agy, codex, pi, or claude[:profile]` }
    }
    return { ok: false, error: `only claude takes a :profile suffix (got "${s}")` }
  }
  if (!profile) return { ok: false, error: 'claude:<profile> requires a non-empty profile id' }
  return { ok: true, target: { agent: CLAUDE_AGENT, profile } }
}

/** Format a HandoffTarget back to `claude:<profile>` or `<agent>`. */
export const handoffTargetSpec = (target: HandoffTarget): string =>
  target.profile ? `${target.agent}:${target.profile}` : target.agent

export type ParsedHandoffArgs =
  | { ok: true; session?: string; toRaw: string; note: string }
  | { ok: false; error: string }

/** Parse `board handoff [session] --to <agent[:profile]> [note...]`. */
export function parseHandoffArgs(words: readonly string[], globalSession?: string): ParsedHandoffArgs {
  let toRaw = ''
  const beforeTo: string[] = []
  const afterTo: string[] = []
  let seenTo = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i] ?? ''
    if (w === '--to') {
      const next = words[i + 1]
      if (!next || next.startsWith('--')) return { ok: false, error: 'missing value for --to' }
      toRaw = next
      seenTo = true
      i++
      continue
    }
    if (w.startsWith('--to=')) {
      toRaw = w.slice(5)
      if (!toRaw) return { ok: false, error: 'missing value for --to' }
      seenTo = true
      continue
    }
    if (w.startsWith('--')) return { ok: false, error: `unknown option "${w}"` }
    if (seenTo) afterTo.push(w)
    else beforeTo.push(w)
  }
  if (!toRaw)
    return { ok: false, error: 'usage: board handoff [<session>] --to agy|codex|pi|claude[:profile] ["<note>"]' }
  const session = globalSession || beforeTo.shift() || undefined
  const note = [...beforeTo, ...afterTo].join(' ').replace(/\s+/g, ' ').trim()
  return { ok: true, ...(session && { session }), toRaw, note }
}

/**
 * Why a session cannot be handed off right now, as an i18n key, or '' when it can.
 * Refuses mid-turn (`working`), dialog-blocked (`blocked`), still starting, missing folder, or
 * active helpers.
 */
export function handoffBlock(it: HandoffCandidate | null | undefined): string {
  if (!it || it.launchOnly || it.launch) return 'handoff.err.starting'
  if (!it.cwd) return 'handoff.err.noFolder'
  if (it.status === 'working') return 'handoff.err.working'
  if (it.status === 'blocked') return 'handoff.err.dialog'
  if (!it.sleeping && (it.helpers?.running || it.helpers?.workflows)) return 'handoff.err.helpers'
  return ''
}

export const clip = (s: string, max: number): string => {
  if (max <= 0) return ''
  if (s.length <= max) return s
  if (max === 1) return '…'
  let end = max - 1
  const last = s.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return `${s.slice(0, end).trimEnd()}…`
}

const oneLine = (s: string, max: number): string => clip(s.replace(/\s+/g, ' ').trim(), max)

function formatTurn(turn: ConversationTurn): string {
  switch (turn.role) {
    case 'user': {
      const body = turn.text.trim()
      return body ? `User: ${clip(body, MAX_TURN_CHARS)}` : ''
    }
    case 'assistant': {
      const body = turn.text.trim()
      return body ? `Assistant: ${clip(body, MAX_TURN_CHARS)}` : ''
    }
    case 'peer': {
      const body = turn.text.trim()
      return body ? `Peer (${turn.from || 'peer'}): ${clip(body, MAX_TURN_CHARS)}` : ''
    }
    case 'tool': {
      const label = oneLine(turn.label || 'tool', 48)
      const detail = oneLine(turn.detail || turn.path || '', TOOL_DETAIL_MAX)
      return detail ? `[tool: ${label}] ${detail}` : `[tool: ${label}]`
    }
    case 'notice': {
      const noticeSummary =
        'summary' in turn && typeof turn.summary === 'string'
          ? turn.summary
          : 'text' in turn && typeof turn.text === 'string'
            ? turn.text
            : ''
      const noticeNote = 'note' in turn && typeof turn.note === 'string' ? turn.note : ''
      const noticeName = 'name' in turn && typeof turn.name === 'string' ? turn.name : ''
      const summary = oneLine(noticeSummary || noticeNote || noticeName || '', TOOL_DETAIL_MAX)
      return summary ? `[notice: ${turn.kind}] ${summary}` : ''
    }
  }
}

/**
 * Assemble a bounded handoff prompt from a session's metadata, owner's initial goal, and latest
 * turns. Tool details are cut short and `text.length <= budget` is strictly guaranteed.
 */
export function buildHandoffBrief(input: HandoffBriefInput): HandoffBriefResult {
  const rawBudget = Number.isFinite(input.budget) ? Math.floor(input.budget as number) : DEFAULT_HANDOFF_BUDGET
  const budget = Math.max(MIN_HANDOFF_BUDGET, Math.min(MAX_HANDOFF_BUDGET, rawBudget))

  const shortId = input.sourceKey.slice(0, 8) || 'session'
  const sourceLabel = oneLine(input.sourceName || shortId, 80)
  const headerLines = [
    `[Handoff from ${sourceLabel} (${input.sourceAgent || 'claude'}, ${shortId})]`,
    `Continue this task in ${input.cwd} (lane: ${input.category || 'other'}).`,
  ]
  if (input.cardNote?.trim()) headerLines.push(`Card note: ${oneLine(input.cardNote, 300)}`)
  if (input.threads?.length) headerLines.push(`Threads: ${input.threads.join(', ')}`)
  if (input.note?.trim()) headerLines.push(`Owner note: ${oneLine(input.note, 600)}`)

  const header = headerLines.join('\n')
  if (header.length >= budget) {
    const text = clip(header, budget)
    return { text, budget, chars: text.length, includedTurns: 0, omittedTurns: input.turns.length, truncated: true }
  }

  let firstUserIdx = -1
  for (let i = 0; i < input.turns.length; i++) {
    const turn = input.turns[i]
    if (turn?.role === 'user' && turn.text.trim()) {
      firstUserIdx = i
      break
    }
  }
  const explicitGoal = input.firstGoal?.trim() ?? ''
  const firstUserText = firstUserIdx >= 0 ? (input.turns[firstUserIdx] as { text: string }).text.trim() : ''
  const goalRaw = explicitGoal || firstUserText
  const deduplicateIdx = firstUserIdx >= 0 && goalRaw && firstUserText === goalRaw ? firstUserIdx : -1

  const pool: string[] = []
  for (let i = 0; i < input.turns.length; i++) {
    if (i === deduplicateIdx) continue
    const turn = input.turns[i]
    if (!turn) continue
    const formatted = formatTurn(turn)
    if (formatted) pool.push(formatted)
  }

  const sections: string[] = [header]
  let used = header.length
  let truncated = false

  if (goalRaw) {
    const goalHeading = '\n\n## Initial goal\n'
    const avail = budget - used - goalHeading.length
    if (avail >= 24) {
      const cap = Math.min(FIRST_GOAL_MAX, avail)
      const body = clip(goalRaw, cap)
      if (body.length < goalRaw.length) truncated = true
      sections.push(`${goalHeading}${body}`)
      used += goalHeading.length + body.length
    } else {
      truncated = true
    }
  }

  let includedTurns = 0
  let omittedTurns = pool.length
  if (pool.length > 0) {
    const recentHeading = '\n\n## Recent context\n'
    const remainingAfterHeading = budget - used - recentHeading.length
    if (remainingAfterHeading >= 32) {
      const chosen: string[] = []
      let bodyLen = 0
      for (let i = pool.length - 1; i >= 0; i--) {
        const line = pool[i] ?? ''
        const omittedBefore = i
        const marker =
          omittedBefore > 0 ? `(${omittedBefore} earlier message${omittedBefore === 1 ? '' : 's'} omitted)\n` : ''
        const sep = chosen.length > 0 ? 1 : 0
        if (bodyLen + sep + line.length + marker.length <= remainingAfterHeading) {
          chosen.unshift(line)
          bodyLen += sep + line.length
          includedTurns++
        } else {
          if (chosen.length === 0) {
            const availForNewest = remainingAfterHeading - marker.length
            if (availForNewest >= 80) {
              const clipped = clip(line, availForNewest)
              chosen.unshift(clipped)
              includedTurns++
              truncated = true
            }
          }
          truncated = true
          break
        }
      }
      omittedTurns = pool.length - includedTurns
      if (chosen.length > 0) {
        const marker =
          omittedTurns > 0 ? `(${omittedTurns} earlier message${omittedTurns === 1 ? '' : 's'} omitted)\n` : ''
        const recentBody = `${marker}${chosen.join('\n')}`
        sections.push(`${recentHeading}${recentBody}`)
        used += recentHeading.length + recentBody.length
      }
    } else {
      truncated = true
    }
  }

  let text = sections.join('')
  if (text.length > budget) {
    text = clip(text, budget)
    truncated = true
  }
  return { text, budget, chars: text.length, includedTurns, omittedTurns, truncated }
}

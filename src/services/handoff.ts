// Continue a card in another agent or Claude profile (#634): build a bounded handoff brief
// from the source transcript, start the new session locally via launches.start, move card lane,
// threads and time entries to the new session, and archive the old session with a link.
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { writeCard } from '../adapters/cards.ts'
import { transcriptCwd } from '../adapters/claude-home.ts'
import { agentGet, herdr, workspaceList } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { knobMs, pause } from '../adapters/pacing.ts'
import { findPiSession } from '../adapters/pi-home.ts'
import { parseAgyConversation } from '../core/agy.ts'
import { noteOf } from '../core/board.ts'
import { categoryInfo } from '../core/categories.ts'
import { CODEX_AGENT, isCodexItem, parseCodexConversation } from '../core/codex.ts'
import {
  buildHandoffBrief,
  type HandoffLink,
  type HandoffTarget,
  handoffBlock,
  handoffTargetSpec,
  parseHandoffTarget,
} from '../core/handoff.ts'
import { parentProfile } from '../core/item-profile.ts'
import { t } from '../core/lang.ts'
import { CLAUDE_AGENT, type LaunchAgentId } from '../core/launch/agents.ts'
import { NAME_MAX, sessionWorkspace } from '../core/launch/names.ts'
import { isPiItem, PI_AGENT, parsePiConversation, piSessionId } from '../core/pi.ts'
import { shownProfiles } from '../core/profiles.ts'
import { subLanesOn } from '../core/sub-lanes.ts'
import { type ConversationTurn, parseConversation } from '../core/transcript.ts'
import type { Item, LaunchView } from '../core/types.ts'
import { type AskArchive, askArchive, undoMs } from './archive.ts'
import type { Deps } from './deps.ts'
import type { Launches } from './launch/launches.ts'

export interface HandoffApp {
  launches: Pick<Launches, 'start' | 'list' | 'state' | 'dismiss'> & Partial<Pick<Launches, 'cancel' | 'closeTab'>>
  items(): Item[]
  refresh?(): void
  rekeyCardState?: ((from: string, to: string, name: string) => { threads: number; time: number }) | undefined
  openThreads?: ((key: string) => string[]) | undefined
  /** The launches of the handoffs under way: a restart of the board waits for them past their start (#1499). */
  handoffs?: Set<string> | undefined
}

export type HandoffResult =
  | {
      ok: true
      id: string
      key: string
      oldKey: string
      name: string
      agent: LaunchAgentId
      profile?: string
      archived: boolean
      archiveError?: string
      threadsMoved: number
      timeMoved: number
      briefChars: number
      launch: LaunchView | null
    }
  | { ok: false; error: string; field?: string; why?: string }

const HEAD_BYTES = 256 << 10
const DEFAULT_WAIT_MS = 120_000
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function readHeadLines(path: string | null | undefined, bytes = HEAD_BYTES): string[] {
  if (!path) return []
  const st = statSync(path, { throwIfNoEntry: false })
  if (!st?.isFile() || st.size === 0) return []
  const len = Math.min(st.size, bytes)
  const buf = Buffer.alloc(len)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, buf, 0, len, 0)
  } finally {
    closeSync(fd)
  }
  let text = buf.toString('utf8')
  if (len < st.size) {
    const lastNl = text.lastIndexOf('\n')
    if (lastNl > 0) text = text.slice(0, lastNl)
  }
  return text.split('\n')
}

function firstUserGoal(
  agent: string | undefined,
  path: string | null | undefined,
  tail: readonly ConversationTurn[],
): string {
  let headTurns: ConversationTurn[] = []
  const lines = readHeadLines(path)
  if (lines.length) {
    if (agent === 'agy') headTurns = parseAgyConversation(lines, 40)
    else if (agent === CODEX_AGENT) headTurns = parseCodexConversation(lines, 40)
    else if (agent === PI_AGENT) headTurns = parsePiConversation(lines, 40)
    else headTurns = parseConversation(lines, 40)
  }
  const firstFromHead = headTurns.find(turn => turn.role === 'user' && turn.text.trim())
  if (firstFromHead && firstFromHead.role === 'user') return firstFromHead.text.trim()
  const firstFromTail = tail.find(turn => turn.role === 'user' && turn.text.trim())
  return firstFromTail && firstFromTail.role === 'user' ? firstFromTail.text.trim() : ''
}

function piTranscriptFile(item: Item): string | null {
  if (item.transcript) return item.transcript
  if (!item.session) return null
  if (statSync(item.session, { throwIfNoEntry: false })?.isFile()) return item.session
  return findPiSession(piSessionId(item.session))
}

function readTranscriptContext(deps: Deps, item: Item, cwd: string): { firstGoal: string; turns: ConversationTurn[] } {
  let path: string | null = null
  let turns: ConversationTurn[] = []
  if (item.agent === 'agy') {
    path = deps.agy.transcriptPath(item.session)
    turns = item.session ? deps.agy.sessionThread(item.session, 60).conversation : []
  } else if (isCodexItem(item)) {
    path = deps.codex.transcriptPath(item.session)
    turns = item.session ? deps.codex.sessionThread(item.session, 60).conversation : []
  } else if (isPiItem(item)) {
    path = piTranscriptFile(item)
    turns = path ? deps.pi.sessionThread(path, 60).conversation : []
  } else {
    const home = deps.homes.forDir(item.claudeRoot ?? deps.claude.root)
    path = item.transcript || (item.session ? home.transcriptPath(item.session, cwd) : null)
    turns = path ? home.sessionThread(path, 60).conversation : []
  }
  if (!turns.length) {
    const fallback: ConversationTurn[] = []
    if (item.prompt?.trim()) fallback.push({ role: 'user', text: item.prompt.trim(), at: item.activity ?? 0 })
    if (item.lastText?.trim()) fallback.push({ role: 'assistant', text: item.lastText.trim(), at: item.activity ?? 0 })
    turns = fallback
  }
  const firstGoal = firstUserGoal(item.agent, path, turns)
  return { firstGoal, turns }
}

async function resolveSourceCwd(deps: Deps, item: Item): Promise<string> {
  if (item.agent === 'agy') return deps.agy.sessionCwd(item.session) || item.cwd
  if (isCodexItem(item)) return (item.session ? await deps.codex.cwdOf(item.session) : null) || item.cwd
  if (!isPiItem(item) && item.transcript) return await transcriptCwd(item.transcript, item.cwd)
  return item.cwd
}

async function resolvePaneSession(pane: string): Promise<string | null> {
  for (let i = 0; i < 6; i++) {
    try {
      const answer = await herdr(['pane', 'get', pane], 5000)
      const p = isRecord(answer) ? answer.pane : null
      const sess = isRecord(p) && isRecord(p.agent_session) ? p.agent_session.value : null
      if (typeof sess === 'string' && sess) return sess
    } catch {}
    await pause(300)
  }
  return null
}

/**
 * Hand off `item` to another agent or Claude profile (`body`: { to | agent/profile, name?, note?, budget?, by?, threads? }).
 * Refuses if mid-turn or blocked before launching anything. Only updates card, archive, threads and time
 * once the target session has finished starting.
 */
export async function handoffSession(deps: Deps, app: HandoffApp, item: Item, body: unknown): Promise<HandoffResult> {
  const b = isRecord(body) ? body : {}
  const rawTo =
    typeof b.to === 'string'
      ? b.to
      : typeof b.agent === 'string'
        ? b.profile
          ? `${b.agent}:${String(b.profile)}`
          : b.agent
        : ''
  const parsed = parseHandoffTarget(rawTo)
  if (!parsed.ok) return { ok: false, error: parsed.error, field: 'to' }
  const target = parsed.target

  const block = handoffBlock(item)
  if (block) return { ok: false, why: block, error: t(block) }

  if (item.pane && !item.sleeping) {
    try {
      const live = await agentGet(item.pane, 5000)
      if (live?.status === 'working' || live?.status === 'blocked') {
        const why = handoffBlock({ ...item, status: live.status })
        return { ok: false, why, error: t(why) }
      }
    } catch {}
  }
  if ((item.agent ?? CLAUDE_AGENT) === CLAUDE_AGENT && item.session && !item.sleeping) {
    const reg = deps.homes
      .forDir(item.claudeRoot ?? deps.claude.root)
      .liveSessions()
      .get(item.session)
    if (reg?.status === 'working') return { ok: false, why: 'handoff.err.working', error: t('handoff.err.working') }
  }

  const cwd = await resolveSourceCwd(deps, item)
  if (!cwd) return { ok: false, why: 'handoff.err.noFolder', error: t('handoff.err.noFolder') }

  let workspaces: { id: string; label: string }[]
  try {
    workspaces = (await workspaceList(8000)).map(w => ({ id: w.id, label: w.label ?? '' }))
  } catch (err) {
    return { ok: false, error: t('handoff.err.herdr', { why: messageOf(err) }) }
  }

  const items = app.items()
  const { cfg } = deps
  const workspace = sessionWorkspace({
    workspace: item.workspace,
    category: item.category,
    title: categoryInfo(cfg, item.category).title,
    items,
    workspaces,
    board: (cfg.placement ?? 'workspace') === 'workspace' ? (cfg.workspace ?? 'Board') : '',
  })

  const bodyThreads = Array.isArray(b.threads) ? b.threads.filter((x): x is string => typeof x === 'string' && !!x) : []
  const localThreads = app.openThreads?.(item.key) ?? []
  const threads = [...new Set([...bodyThreads, ...localThreads])]

  const { firstGoal, turns } = readTranscriptContext(deps, item, cwd)
  const note = typeof b.note === 'string' ? b.note : typeof b.message === 'string' ? b.message : ''
  const budget = typeof b.budget === 'number' && Number.isFinite(b.budget) ? b.budget : undefined
  const brief = buildHandoffBrief({
    sourceName: item.name || item.autoName || item.key.slice(0, 8),
    sourceAgent: item.agent ?? CLAUDE_AGENT,
    sourceKey: item.key,
    cwd,
    category: item.category,
    firstGoal,
    turns,
    cardNote: noteOf(item) ?? '',
    threads,
    note,
    ...(budget !== undefined && { budget }),
  })

  const rawName = String(b.name ?? '').trim()
  const name =
    rawName ||
    item.name
      .trim()
      .replace(/^[-/]+/, '')
      .slice(0, NAME_MAX) ||
    'Handoff'
  const profiles = deps.profiles().list
  let profileField: { profile?: string } = {}
  if (target.agent === CLAUDE_AGENT) {
    const pid = target.profile ?? parentProfile(item, profiles)?.id
    if (pid) profileField = { profile: pid }
  } else if (target.agent === PI_AGENT) {
    const pid = parentProfile(item, profiles)?.id ?? shownProfiles(profiles)[0]?.id ?? profiles[0]?.id
    if (pid) profileField = { profile: pid }
  }

  const started = await app.launches.start(
    {
      name,
      cwd,
      category: item.category,
      // Its sub-lane (#1251), '' for the lane itself so the folder does not pick another
      // (launch/request.ts checkRequest); only while sub-lanes are on.
      ...(subLanesOn(deps.cfg) && { subLane: item.subLane ?? '' }),
      workspace,
      message: brief.text,
      agent: target.agent,
      ...profileField,
    },
    items,
    { localOnly: true, trust: true },
  )
  if (!started.ok) return { ok: false, error: started.error, field: started.field }

  app.handoffs?.add(started.id)
  try {
    const by = b.by === 'agent' ? 'agent' : 'user'
    return await moveOver(deps, app, item, { started, name, target, brief, by })
  } finally {
    app.handoffs?.delete(started.id)
  }
}

/** A handoff once its launch is on its way: the card, the threads and the time go to the session it brings up. */
async function moveOver(
  deps: Deps,
  app: HandoffApp,
  item: Item,
  {
    started,
    name,
    target,
    brief,
    by,
  }: {
    started: { id: string }
    name: string
    target: HandoffTarget
    brief: { chars: number }
    by: 'agent' | 'user'
  },
): Promise<HandoffResult> {
  const deadline = Date.now() + knobMs('BOARD_HANDOFF_WAIT_MS', DEFAULT_WAIT_MS)
  let settled: ReturnType<Launches['state']> = null
  while (Date.now() < deadline) {
    settled = app.launches.state(started.id)
    if (settled?.state === 'done' || settled?.state === 'failed') break
    await pause(250)
  }
  if (!settled || (settled.state !== 'done' && settled.state !== 'failed')) {
    settled = app.launches.state(started.id)
  }
  if (!settled || (settled.state !== 'done' && settled.state !== 'failed')) {
    if (app.launches.cancel) await app.launches.cancel(started.id).catch(() => {})
    else {
      await app.launches.closeTab?.(started.id).catch(() => {})
      app.launches.dismiss(started.id)
    }
    return { ok: false, why: 'handoff.err.timeout', error: t('handoff.err.timeout') }
  }
  if (settled.state === 'failed') {
    return { ok: false, why: 'handoff.err.failed', error: settled.error || t('handoff.err.failed') }
  }

  let newKey = settled.sessionId || settled.key || ''
  if ((!newKey || newKey.startsWith('pane-')) && settled.pane) {
    const liveSess = await resolvePaneSession(settled.pane)
    if (liveSess) newKey = liveSess
  }
  if (!newKey && settled.pane) {
    newKey = app.items().find(i => i.pane === settled.pane)?.key ?? `pane-${settled.pane}`
  }
  if (!newKey) newKey = started.id

  const now = Date.now()
  const handoffFrom: HandoffLink = {
    key: item.key,
    name: item.name,
    agent: item.agent ?? CLAUDE_AGENT,
    at: now,
  }
  const handoffTo: HandoffLink = {
    key: newKey,
    name,
    agent: target.agent,
    at: now,
  }

  writeCard(newKey, {
    category: item.category,
    // Its sub-lane (#1251): only while sub-lanes are on does the item have one.
    ...(item.subLane && { subLane: item.subLane }),
    parent: item.key,
    handoffFrom,
    ...(name !== item.name && { name }),
  })
  const moved = app.rekeyCardState?.(item.key, newKey, name) ?? { threads: 0, time: 0 }
  writeCard(item.key, { handoffTo })

  // Keep a pane-only source session open on handoff: closing it without a session id destroys it for good.
  const arch: AskArchive = item.session
    ? await askArchive(deps, item, { by, grace: undoMs(deps.cfg), now, handoffTo, keepLimit: by === 'agent' })
    : { ok: false, why: 'archive.why.notClaude' }
  const archiveError = arch.ok ? undefined : t(arch.why, { name: item.name, why: arch.detail ?? '' })

  deps.log(
    `handoff ${item.name} -> ${name} (${handoffTargetSpec(target)}, ${newKey}): brief=${brief.chars}c, threads=${moved.threads}, time=${moved.time}, archived=${arch.ok}`,
  )
  app.refresh?.()

  return {
    ok: true,
    id: started.id,
    key: newKey,
    oldKey: item.key,
    name,
    agent: target.agent,
    ...(target.profile && { profile: target.profile }),
    archived: arch.ok,
    ...(archiveError && { archiveError }),
    threadsMoved: moved.threads,
    timeMoved: moved.time,
    briefChars: brief.chars,
    launch: app.launches.list().find(l => l.id === started.id) ?? null,
  }
}

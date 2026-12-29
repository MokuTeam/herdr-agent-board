// Sessions that left the board by themselves (#1743): the tab closed from outside, the agent gone from
// its pane, a sleeper whose kept pane went. herdr shows them nowhere and wake keeps no line of them,
// but the conversation is on disk, so the board puts them in its archive (services/archive.ts), where
// Return finds them, instead of dropping the card.
//
// What was on the board is kept in on-board.json in the state folder, so a restart of the board or of
// the computer in between loses nobody. How long a session has been off is kept in memory only: after
// a restart, a sleep of the computer or a time without refreshes everyone gets the whole wait again,
// as herdr and wake take a while to name what runs.
//
// Only while the board's own wake is on and answers: it is what keeps the sleepers on the board, and
// without its word a sleeper would pass for gone. With wake off nothing here is read or written.
//
// shortcut: a session another one replaced at once in its terminal (/clear, /resume) is not put in the
// archive; upgrade if those are ever missed.
// shortcut: Codex and Antigravity keep no list of what runs, so one resumed outside herdr counts as
// running only while its conversation is written; upgrade when either has such a list.

import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { getArchived, logArchive, updateArchived } from '../adapters/archive-store.ts'
import { allCards, readCard } from '../adapters/cards.ts'
import { liveClaudeSessions } from '../adapters/claude-tmp.ts'
import { isRecord, readJson, replaceFile } from '../adapters/json-store.ts'
import { knobMs } from '../adapters/pacing.ts'
import { onBoardFile } from '../adapters/paths.ts'
import { switchUnderWay } from '../adapters/switch-records.ts'
import { AGY_AGENT } from '../core/agy.ts'
import type { ArchiveRecord } from '../core/archive.ts'
import { chainOf } from '../core/card-chain.ts'
import { CODEX_AGENT } from '../core/codex.ts'
import type { Item } from '../core/types.ts'
import type { BoardWake } from '../integrations/wake.ts'
import { archiveFacts, holdEntries } from './archive.ts'
import type { Deps } from './deps.ts'
import { moveSays } from './switch-held.ts'

/**
 * Off the board this long, a session is gone: a wake, a restart or a move of it takes less.
 * BOARD_LEFT_MS in a test of the whole server.
 */
export const LEFT_MS = 5 * 60_000
const leftMs = (): number => knobMs('BOARD_LEFT_MS', LEFT_MS)
/** Refreshes further apart than this say nothing about the time between them (the computer slept). */
const GAP_MS = 60_000
/** Another session of its agent in its terminal this soon after it left has replaced it (/clear); later it is a new start there. */
const REPLACED_MS = 15_000
/** What only a card's words changed is written this often at most. */
const WORDS_MS = 5 * 60_000

type Facts = ReturnType<typeof archiveFacts>
/** A session on the board: its record's part, and the terminal it ran in. */
type OnBoard = Facts & { terminal?: string }
/** A session off the board. */
interface Off {
  /** Since when; again from now after a look that could not tell. */
  since: number
  /** When its leaving was seen; null when it was gone already as the board began to look. */
  leftAt: number | null
  /** It had a card then: one with none any more was removed by its owner. */
  card: boolean
  replaced?: true
}

type LeftDeps = Pick<Deps, 'wake' | 'homes' | 'profiles' | 'codex' | 'agy'> & Partial<Pick<Deps, 'claude'>>

/** An agent in a folder: what a pane without a session's name can be told by. */
const placeOf = (s: { agent?: string | undefined; cwd: string }): string => `${s.agent} ${s.cwd}`

const isOnBoard = (v: unknown): v is Record<string, OnBoard> =>
  isRecord(v) && Object.values(v).every(x => isRecord(x) && typeof x.key === 'string' && typeof x.session === 'string')

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

const boardWake = (wake: Deps['wake']): BoardWake | null =>
  'mode' in wake && (wake as BoardWake).mode === 'new' ? (wake as BoardWake) : null

/** Whether Return could bring the item back: an agent it resumes, by a session with a conversation of its own. */
const comesBack = (i: Item): boolean =>
  !!i.session &&
  i.key === i.session &&
  (!i.agent || i.agent === 'claude' || i.agent === CODEX_AGENT || i.agent === AGY_AGENT) &&
  !i.call &&
  !i.day &&
  !i.service &&
  !i.unnamed &&
  !i.switching &&
  !i.projectMasterOffline

/** The part whose change is written at once; the card's words and its activity change all the time. */
const steady = ({ note, title, activity, ...rest }: OnBoard): string => JSON.stringify(rest)

export interface LeftSessions {
  /** One refresh's items: who is new, and who has been off the board long enough to be put in the archive. */
  observe(items: readonly Item[]): Promise<void>
}

export function createLeftSessions({
  deps,
  log,
  now = Date.now,
}: {
  deps: LeftDeps
  log: (line: string) => void
  now?: () => number
}): LeftSessions {
  let known: Map<string, OnBoard> | null = null
  /** The known sessions that are off the board. */
  const off = new Map<string, Off>()
  let lookedAt = 0
  let wroteAt = 0
  let settling = false

  const read = (): Map<string, OnBoard> => {
    known ??= new Map(Object.entries(readJson(onBoardFile(), isOnBoard) ?? {}))
    return known
  }
  const write = (all: Map<string, OnBoard>, at: number): void => {
    mkdirSync(dirname(onBoardFile()), { recursive: true })
    replaceFile(onBoardFile(), JSON.stringify(Object.fromEntries(all)))
    wroteAt = at
  }

  const conversationOf = (s: OnBoard): string | null => {
    if (s.agent === CODEX_AGENT) return deps.codex.transcriptPath(s.session)
    if (s.agent === AGY_AGENT) return deps.agy.transcriptPath(s.session)
    for (const p of deps.profiles().list) {
      const path = deps.homes.forDir(p.dir).transcriptPath(s.session, s.cwd)
      if (path) return path
    }
    return null
  }
  const writtenAt = (path: string): number => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0

  /**
   * What becomes of a session off the board: 'left' (into the archive), 'known' (accounted for
   * otherwise: archived, moved, handed over, removed, or nothing to resume), 'later' (cannot tell yet).
   */
  function verdict(
    s: OnBoard,
    gone: Off,
    at: number,
    live: ReadonlySet<string> | null,
    succeeded: ReadonlySet<string>,
    nameless: ReadonlySet<string>,
  ): 'left' | 'known' | 'later' {
    const record = getArchived(s.key)
    if (record) return record.state === 'archived' ? 'known' : 'later'
    const card = readCard(s.key)
    if (card ? card.moved : gone.card) return 'known'
    if (card?.leaving || (card && moveSays(card)) || switchUnderWay(s.key)) return 'later'
    if (succeeded.has(s.key) || gone.replaced) return 'known'
    // It runs outside herdr, or the registries cannot be read.
    if (!s.agent && (!live || live.has(s.session.toLowerCase()))) return 'later'
    const path = conversationOf(s)
    if (!path) return 'known'
    // A pane of its agent there that herdr cannot name yet may be this one.
    if (s.agent && (writtenAt(path) > at - leftMs() || nameless.has(placeOf(s)))) return 'later'
    return 'left'
  }

  function settle(keys: readonly string[], nameless: ReadonlySet<string>): void {
    const all = read()
    const at = now()
    const live = liveClaudeSessions(deps)
    // Whose card went on under another session's id (core/card-chain.ts).
    const succeeded = new Set<string>()
    for (const card of allCards().values())
      for (const link of chainOf(card)?.slice(0, -1) ?? []) succeeded.add(link.session)
    let changed = false
    for (const key of keys) {
      const s = all.get(key)
      const gone = off.get(key)
      // Back on the board while wake was asked.
      if (!s || !gone) continue
      try {
        if (!put(key, s, gone, at, verdict(s, gone, at, live, succeeded, nameless))) continue
        all.delete(key)
        off.delete(key)
        changed = true
      } catch (err) {
        // One that cannot be read or written now keeps nobody else waiting.
        off.set(key, { ...gone, since: at })
        log(`archive ${s.name}: off the board, and not put in the archive yet: ${messageOf(err)}`)
      }
    }
    if (changed) write(all, at)
  }

  /** Does what the verdict says; false when the session is to be looked at again later. */
  function put(key: string, s: OnBoard, gone: Off, at: number, what: ReturnType<typeof verdict>): boolean {
    if (what === 'later') {
      off.set(key, { ...gone, since: at })
      return false
    }
    if (what === 'left') {
      const { terminal, ...facts } = s
      const record: ArchiveRecord = {
        ...facts,
        // No pane: whatever has its old one now is not this session's.
        pane: '',
        tab: '',
        left: true,
        archivedAt: at,
        by: 'agent',
        state: 'archived',
        closeAt: at,
        closedAt: at,
        held: [],
      }
      if (updateArchived(key, taken => (taken ? undefined : record))) {
        logArchive({ key, name: s.name, at, result: 'left' })
        log(`archive ${s.name}: left the board by itself (last in ${s.pane || 'no pane'}), kept in the archive`)
        // Its reminders wait in the record, as for one put there by hand, and come back with it.
        holdEntries(key)
      }
    }
    return true
  }

  return {
    async observe(items) {
      const wake = boardWake(deps.wake)
      if (!wake) return
      const all = read()
      const at = now()
      const afresh = at - lookedAt > GAP_MS
      if (afresh) off.clear()
      lookedAt = at
      const here = new Set<string>()
      const terminals = new Map<string, string>()
      const nameless = new Set<string>()
      let steadyChanged = false
      let wordsChanged = false
      for (const item of items) {
        here.add(item.key)
        off.delete(item.key)
        if (item.terminal) terminals.set(item.terminal, item.agent ?? 'claude')
        if (item.agent && (!item.session || item.unnamed)) nameless.add(placeOf(item))
        if (!comesBack(item)) continue
        const next: OnBoard = { ...archiveFacts(item), ...(item.terminal && { terminal: item.terminal }) }
        const was = all.get(item.key)
        // A Claude herdr names that has not run in its pane (#1496) was never here.
        if (!was && !next.agent && !item.alive && !item.sleeping) continue
        if (!was || steady(was) !== steady(next)) steadyChanged = true
        else if (JSON.stringify(was) !== JSON.stringify(next)) wordsChanged = true
        else continue
        all.set(item.key, next)
      }
      const due: string[] = []
      for (const [key, s] of all) {
        if (here.has(key)) continue
        const gone = off.get(key) ?? { since: at, leftAt: afresh ? null : at, card: !!readCard(key) }
        off.set(key, gone)
        if (
          gone.leftAt !== null &&
          at - gone.leftAt <= REPLACED_MS &&
          !s.sleeping &&
          s.terminal &&
          terminals.get(s.terminal) === (s.agent ?? 'claude')
        )
          gone.replaced = true
        if (at - gone.since >= leftMs()) due.push(key)
      }
      if (steadyChanged || (wordsChanged && at - wroteAt >= WORDS_MS)) write(all, at)
      if (!due.length || settling) return
      settling = true
      try {
        if ((await wake.reach()) === 'up') settle(due, nameless)
        else off.clear()
      } finally {
        settling = false
      }
    },
  }
}

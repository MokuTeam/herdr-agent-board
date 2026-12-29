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
// shortcut: a session replaced by another one in the same terminal (/clear, /resume) is not put in the
// archive; upgrade if those are ever missed.

import { mkdirSync } from 'node:fs'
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
import { archiveFacts } from './archive.ts'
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
/** What only a card's words changed is written this often at most. */
const WORDS_MS = 5 * 60_000

type Facts = ReturnType<typeof archiveFacts>
/** A session on the board: its record's part, and the terminal it ran in. */
type OnBoard = Facts & { terminal?: string }

type LeftDeps = Pick<Deps, 'wake' | 'homes' | 'profiles' | 'codex' | 'agy'> & Partial<Pick<Deps, 'claude'>>

const isOnBoard = (v: unknown): v is Record<string, OnBoard> =>
  isRecord(v) && Object.values(v).every(x => isRecord(x) && typeof x.key === 'string' && typeof x.session === 'string')

const boardWake = (wake: Deps['wake']): BoardWake | null =>
  'mode' in wake && (wake as BoardWake).mode === 'new' ? (wake as BoardWake) : null

/** Whether Return could bring the item back: an agent it resumes, by a session with a conversation of its own. */
const comesBack = (i: Item): boolean =>
  !!i.session &&
  i.key === i.session &&
  (!i.agent || i.agent === 'claude' || i.agent === CODEX_AGENT || i.agent === AGY_AGENT) &&
  typeof i.lastAt === 'number' &&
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
  /** Since when each known session is off the board. */
  const off = new Map<string, number>()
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

  const hasConversation = (s: OnBoard): boolean => {
    if (s.agent === CODEX_AGENT) return !!deps.codex.transcriptPath(s.session)
    if (s.agent === AGY_AGENT) return !!deps.agy.transcriptPath(s.session)
    return deps.profiles().list.some(p => !!deps.homes.forDir(p.dir).transcriptPath(s.session, s.cwd))
  }

  /**
   * What becomes of a session off the board: 'left' (into the archive), 'known' (accounted for
   * otherwise: archived, moved, handed over, removed, or nothing to resume), 'later' (cannot tell yet).
   */
  function verdict(s: OnBoard, live: ReadonlySet<string> | null, terminals: ReadonlySet<string>): string {
    const record = getArchived(s.key)
    if (record) return record.state === 'archived' ? 'known' : 'later'
    const card = readCard(s.key)
    if (!card || card.moved) return 'known'
    if (card.leaving || moveSays(card) || switchUnderWay(s.key)) return 'later'
    // The card went on under another session's id (core/card-chain.ts).
    for (const other of allCards().values())
      if (
        chainOf(other)
          ?.slice(0, -1)
          .some(link => link.session === s.key)
      )
        return 'known'
    // It runs outside herdr, or the registries cannot be read.
    if (!s.agent && (!live || live.has(s.session.toLowerCase()))) return 'later'
    if (!s.sleeping && s.terminal && terminals.has(s.terminal)) return 'known'
    return hasConversation(s) ? 'left' : 'known'
  }

  function settle(keys: readonly string[], terminals: ReadonlySet<string>): void {
    const all = read()
    const at = now()
    const live = liveClaudeSessions(deps)
    let changed = false
    for (const key of keys) {
      const s = all.get(key)
      // Back on the board while wake was asked.
      if (!s || !off.has(key)) continue
      const what = verdict(s, live, terminals)
      if (what === 'later') {
        off.set(key, at)
        continue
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
        }
      }
      all.delete(key)
      off.delete(key)
      changed = true
    }
    if (changed) write(all, at)
  }

  return {
    async observe(items) {
      const wake = boardWake(deps.wake)
      if (!wake) return
      const all = read()
      const at = now()
      if (at - lookedAt > GAP_MS) off.clear()
      lookedAt = at
      const here = new Set<string>()
      const terminals = new Set<string>()
      let steadyChanged = false
      let wordsChanged = false
      for (const item of items) {
        here.add(item.key)
        off.delete(item.key)
        if (item.terminal) terminals.add(item.terminal)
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
      for (const key of all.keys()) {
        if (here.has(key)) continue
        const since = off.get(key)
        if (since === undefined) off.set(key, at)
        else if (at - since >= leftMs()) due.push(key)
      }
      if (steadyChanged || (wordsChanged && at - wroteAt >= WORDS_MS)) write(all, at)
      if (!due.length || settling) return
      settling = true
      try {
        if ((await wake.reach()) === 'up') settle(due, terminals)
        else off.clear()
      } finally {
        settling = false
      }
    },
  }
}

// Service helpers for `board call-start` and `board call-end` (#1008): queue service notes
// for the source session, maintain per-call waiting status with 4 h TTL on its card, and clear
// a call's wait on `call-report` or `call-end`.
import {
  type CallStartMeta,
  callEndIdentity,
  callStartAmong,
  enqueueCallStartReceipt,
  enqueueReport,
  followedTo,
  getReceipt,
  type Receipt,
  reportHash,
} from '../adapters/call-receipts.ts'
import { allCards, updateCard } from '../adapters/cards.ts'
import { isRecord } from '../adapters/json-store.ts'
import { dayPredecessors } from '../adapters/mokupilot-day.ts'
import { knobMs } from '../adapters/pacing.ts'
import { addEntry, listEntries, type NewEntry, updateEntry } from '../adapters/schedule-store.ts'
import {
  CALL_END_KIND,
  CALL_START_KIND,
  CALL_START_UPDATE_KIND,
  CALL_WAIT_TTL_MS,
  type CallEndInput,
  type CallHarness,
  type CallStartInput,
  type CardCallWait,
  callStartWaitText,
  cardCallWaitsOf,
  effectiveCardCallWait,
  formatCallEndText,
  formatCallStartText,
  pruneExpiredCallWaits,
} from '../core/call-start.ts'
import type { Item } from '../core/types.ts'

export interface CallStartResult {
  id: string
  name: string
  waitSet: boolean
  updated: boolean
  receipt?: Receipt & { reused?: boolean }
}

export interface CallEndResult {
  id: string
  name: string
  receipt: Receipt & { reused?: boolean }
}

const callWaitTtlMs = (): number => knobMs('BOARD_CALL_WAIT_TTL_MS', CALL_WAIT_TTL_MS)

function buildMeta(input: Pick<CallStartInput, 'start' | 'fork' | 'title' | 'harness'>): CallStartMeta {
  return {
    start: input.start,
    ...(input.fork && { fork: input.fork }),
    ...(input.title && { title: input.title }),
    ...(input.harness && { harness: input.harness }),
  }
}

/** Put or update a MokuPilot call wait entry on the source session's card. */
export function applyCallStartWait(
  cardKey: string,
  input: Pick<CallStartInput, 'callId' | 'fork' | 'title' | 'start' | 'harness'>,
  now: number,
  zone?: string,
): string {
  const wait = callStartWaitText(input.title, input.start, zone)
  const entry: CardCallWait = {
    wait,
    ...(input.callId && { callId: input.callId }),
    ...(input.fork && { fork: input.fork }),
    ...(input.title && { title: input.title }),
    start: input.start,
    ...(input.harness && { harness: input.harness }),
    at: now,
  }
  const ttlMs = callWaitTtlMs()
  updateCard(cardKey, saved => {
    const base = saved ?? { key: cardKey }
    const { active } = pruneExpiredCallWaits(cardCallWaitsOf(base), now, ttlMs)
    const filtered = input.callId ? active.filter(w => w.callId !== input.callId) : active
    const nextList = [...filtered, entry]
    const next = { ...base }
    next.callWait = entry
    next.callWaits = nextList
    next.wait = wait
    next.waitSince = now
    next.by = 'agent'
    return next
  })
  return wait
}

/** Update an existing active call wait in place when a repeat `call-start` fills in missing fields. */
export function updateCallStartWait(
  cardKey: string,
  callId: string,
  mergedMeta: CallStartMeta,
  now: number,
  zone?: string,
): boolean {
  let updated = false
  const ttlMs = callWaitTtlMs()
  updateCard(cardKey, saved => {
    if (!saved) return undefined
    const list = cardCallWaitsOf(saved)
    const { active } = pruneExpiredCallWaits(list, now, ttlMs)
    const idx = active.findIndex(w => w.callId === callId)
    if (idx < 0) return undefined
    const prev = active[idx]
    if (!prev) return undefined
    const wait = callStartWaitText(mergedMeta.title ?? null, mergedMeta.start, zone)
    const nextEntry: CardCallWait = {
      ...prev,
      wait,
      ...(mergedMeta.fork && { fork: mergedMeta.fork }),
      ...(mergedMeta.title && { title: mergedMeta.title }),
      ...(mergedMeta.harness && { harness: mergedMeta.harness }),
    }
    const nextList = [...active]
    nextList[idx] = nextEntry
    const next = { ...saved }
    next.callWait = nextEntry
    next.callWaits = nextList
    if (saved.wait === prev.wait) next.wait = wait
    updated = true
    return next
  })
  return updated
}

/**
 * Clear the card's MokuPilot call wait(s). When `callId` is given, only that call is removed
 * (preserving any concurrent call or manual `board wait`). Without `callId`, all call-start
 * waits on the card are removed, clearing `wait` only if it matches one of them.
 */
export function clearCallStartWait(cardKey: string, callId?: string | null, now = Date.now()): boolean {
  let changed = false
  const ttlMs = callWaitTtlMs()
  updateCard(cardKey, saved => {
    if (!saved) return undefined
    const list = cardCallWaitsOf(saved)
    if (!list.length) return undefined
    const { active, expired } = pruneExpiredCallWaits(list, now, ttlMs)
    const remaining = callId ? active.filter(w => w.callId !== callId) : []
    const matched = callId ? active.some(w => w.callId === callId) : true
    if (!matched && !expired) return undefined
    const next = { ...saved }
    const wasCallWait = !!saved.wait && list.some(w => w.wait === saved.wait)
    const latest = remaining[remaining.length - 1]
    if (latest) {
      next.callWait = latest
      next.callWaits = remaining
      if (wasCallWait) {
        next.wait = latest.wait
        next.waitSince = latest.at
      }
    } else {
      delete next.callWait
      delete next.callWaits
      if (wasCallWait) {
        delete next.wait
        delete next.waitSince
      }
    }
    changed = matched || expired
    return next
  })
  return changed
}

/** Persist expiration of any 4 h+ stale call-start waits on `cardKey`. */
export function expireCallWaitsOnCard(cardKey: string, now = Date.now(), ttlMs = callWaitTtlMs()): boolean {
  let changed = false
  updateCard(cardKey, saved => {
    if (!saved) return undefined
    const r = effectiveCardCallWait(saved, now, ttlMs)
    if (!r.changed) return undefined
    changed = true
    return r.card
  })
  return changed
}

/** Clear any active call-start wait on the session's card (matching item key and/or lower-cased session UUID). */
export function clearCallStartWaitForSession(
  session: string,
  itemKey?: string | null,
  callId?: string | null,
  now = Date.now(),
): boolean {
  const lower = session.toLowerCase()
  let cleared = false
  if (itemKey) cleared = clearCallStartWait(itemKey, callId, now) || cleared
  if (!itemKey || itemKey.toLowerCase() !== lower) cleared = clearCallStartWait(lower, callId, now) || cleared
  return cleared
}

/** Find active card wait(s) carrying `callId` across local cards when `--session` is omitted. */
export function findCardCallWaitByCallId(callId: string): { cardKey: string; wait: CardCallWait }[] {
  const out: { cardKey: string; wait: CardCallWait }[] = []
  for (const [cardKey, card] of allCards()) {
    const hit = cardCallWaitsOf(card).find(w => w.callId === callId)
    if (hit) out.push({ cardKey, wait: hit })
  }
  return out
}

/** Queue the `call-start` service note (with repeat fill-in by `callId`) and mark the card waiting. */
export function enqueueCallStart(
  input: CallStartInput,
  opts: {
    item: Pick<Item, 'key' | 'pane' | 'cwd'> | null
    name: string
    cwd?: string | undefined
    zone?: string | undefined
    now?: number | undefined
  },
): CallStartResult {
  const now = opts.now ?? Date.now()
  const cardKey = opts.item?.key ?? input.session.toLowerCase()
  const cwd = opts.item?.cwd ?? opts.cwd
  const baseFields = {
    key: input.callId ? input.session.toLowerCase() : (opts.item?.key ?? input.session),
    name: opts.name,
    ...(opts.item?.pane && { pane: opts.item.pane }),
    ...(cwd && { cwd }),
    ...(input.harness && { harness: input.harness }),
    kind: CALL_START_KIND,
    idle: true,
    at: now,
    next: now,
    by: 'mokupilot',
  }
  if (input.callId) {
    const meta = buildMeta(input)
    const res = enqueueCallStartReceipt({
      session: input.session,
      callId: input.callId,
      meta,
      buildText: m => formatCallStartText(m, opts.zone),
      findEntry: key => listEntries().find(e => isRecord(e.receipt) && e.receipt.key === key),
      createEntry: (identity, text) => addEntry({ ...baseFields, text, receipt: identity }),
      updateQueuedEntry: (entryId, text, identity) => !!updateEntry(entryId, e => ({ ...e, text, receipt: identity })),
    })
    if (!res.reused) {
      applyCallStartWait(cardKey, input, now, opts.zone)
    } else if (res.updated) {
      updateCallStartWait(cardKey, input.callId, res.mergedMeta, now, opts.zone)
      if (!res.updatedInPlace && res.filledFork) {
        addEntry({
          key: input.session.toLowerCase(),
          name: opts.name,
          ...(opts.item?.pane && { pane: opts.item.pane }),
          ...(cwd && { cwd }),
          ...(res.mergedMeta.harness && { harness: res.mergedMeta.harness }),
          kind: CALL_START_UPDATE_KIND,
          idle: true,
          text: `fork id is now ${res.filledFork}`,
          at: now,
          next: now,
          by: 'mokupilot',
        })
      }
    }
    return {
      id: res.receipt.entryId,
      name: opts.name,
      waitSet: !res.reused,
      updated: res.updated,
      receipt: res.receipt,
    }
  }
  const text = formatCallStartText(input, opts.zone)
  const entry = addEntry({ ...baseFields, text })
  applyCallStartWait(cardKey, input, now, opts.zone)
  return { id: entry.id, name: opts.name, waitSet: true, updated: false }
}

/** Queue a short `call-end` notice and clear the matching call wait from the source card. */
export function enqueueCallEnd(
  input: Omit<CallEndInput, 'session'> & { session: string },
  opts: {
    item: Pick<Item, 'key' | 'pane' | 'cwd' | 'day'> | null
    name: string
    cwd?: string | undefined
    now?: number | undefined
  },
): CallEndResult {
  const now = opts.now ?? Date.now()
  const cardKey = opts.item?.key ?? input.session.toLowerCase()
  const cwd = opts.item?.cwd ?? opts.cwd
  // A MokuPilot day may have heard of the call's start in another conversation than of its end (#1537, #1544): the
  // title is part of the text, so an end sent again has to find the same one.
  const ended = getReceipt(input.session, input.callId, 'end')
  const day = opts.item?.day ? [opts.item.key, ...(dayPredecessors(opts.item.key)?.reverse() ?? [])] : []
  const startReceipt = callStartAmong([...(ended ? [ended.session] : []), input.session, ...day], input.callId)
  const cardMatch = findCardCallWaitByCallId(input.callId).find(
    m => m.cardKey === cardKey || m.cardKey.toLowerCase() === input.session.toLowerCase(),
  )
  const title = startReceipt?.callMeta?.title ?? cardMatch?.wait.title ?? null
  const harness: CallHarness | undefined =
    input.harness ?? startReceipt?.callMeta?.harness ?? cardMatch?.wait.harness ?? undefined
  const text = formatCallEndText({ title, reason: input.reason })
  const identity = callEndIdentity(input.session, input.callId, reportHash(text))
  const fields: NewEntry = {
    key: input.session.toLowerCase(),
    name: opts.name,
    ...(opts.item?.pane && { pane: opts.item.pane }),
    ...(cwd && { cwd }),
    ...(harness && { harness }),
    kind: CALL_END_KIND,
    idle: true,
    text,
    at: now,
    next: now,
    by: 'mokupilot',
  }
  const receipt = enqueueReport(identity, {
    findEntry: key => listEntries().find(e => isRecord(e.receipt) && e.receipt.key === key),
    createEntry: r => addEntry({ ...fields, receipt: r }),
  })
  if (!receipt.reused) {
    clearCallStartWaitForSession(input.session, opts.item?.key, input.callId, now)
  }
  return { id: receipt.entryId, name: opts.name, receipt }
}

/** JSON payload returned by `call-start --call-id` / `call-end` and `--status`. */
export function formatCallStartReceiptJson(
  receipt: Receipt & { reused?: boolean },
  updated?: boolean,
): {
  callId: string
  session: string
  entryId: string
  state: Receipt['state']
  reused: boolean
  updated?: boolean
  followedTo?: string
} {
  return {
    callId: receipt.reportId,
    session: receipt.session,
    entryId: receipt.entryId,
    state: receipt.state,
    reused: !!receipt.reused,
    ...(updated !== undefined && { updated }),
    ...followedTo(receipt),
  }
}

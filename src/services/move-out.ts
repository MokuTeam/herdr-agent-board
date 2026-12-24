// The source's half of a session moved to another device (#616, core/move-device.ts): the board the
// session runs on checks that its folder travels (git only), puts it to sleep as a profile move
// does (services/move.ts: one at work is refused with the reason, never waited for), and packs it:
// its files with their hashes, its name, lane, profile and schedule entries. The master carries the
// pack to the target; once the target's start is on its way it finishes here: the card is marked
// moved, which hides it while it sleeps (services/board.ts), wake is told to forget it, the entries
// that went are removed and its pane closes. A move that fails after the sleep is called off: one that
// was awake is woken again.
// The same code on a node (through its door, server/routes/node.ts) and on the master (in process).
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isProjectMaster, readCard, writeCard } from '../adapters/cards.ts'
import { transcriptCwd } from '../adapters/claude-home.ts'
import { checkoutFacts, checkoutIdentity, checkoutSubdir, gitInfo } from '../adapters/git.ts'
import { asPane, HerdrError, herdr, paneProcesses } from '../adapters/herdr.ts'
import { isRecord } from '../adapters/json-store.ts'
import { findTranscript, trustsFolder } from '../adapters/move-files.ts'
import { checkoutChangeList, fileHash, type ListedFile, listSessionFiles } from '../adapters/move-pack.ts'
import { type MemRow, memoryTable, nothingUnder } from '../adapters/pane-facts.ts'
import { listEntries, removeEntry } from '../adapters/schedule-store.ts'
import { askWakeToForget, peekWakeSessions, wakeSessionsFile } from '../adapters/wake-files.ts'
import { isSidebarPane } from '../core/board-pane.ts'
import { itemProfile } from '../core/item-profile.ts'
import { claudeStateFile } from '../core/move.ts'
import {
  entriesToCarry,
  type MovePack,
  type MoveWhy,
  movePackOf,
  moveWhyText,
  packFolder,
  unsureMove,
} from '../core/move-device.ts'
import { SESSION_ID } from '../core/resume.ts'
import type { Item } from '../core/types.ts'
import { wake } from './actions.ts'
import type { Deps } from './deps.ts'
import { type SleepOutcome, sleepMany } from './sleep.ts'
import { movingRefusal } from './switch-held.ts'

export type PackResult =
  | { ok: true; pack: MovePack; key: string; wasAwake: boolean }
  | { ok: false; why: string; kind?: MoveWhy['kind'] | 'gone' | 'busy'; sleep?: SleepOutcome }

export type FinishResult = { ok: true; notes: string[] } | { ok: false; why: string; gone?: true }

export interface MoveOut {
  /**
   * The session `key` checked, put to sleep and packed; `from`: this board's id as the master names
   * it. `dryRun`: only checked and listed, nothing put to sleep or kept (the list shown before a move).
   * `move`: the master's id of this move, for `callOff`.
   */
  pack(key: string, from: string, dryRun?: boolean, move?: string): Promise<PackResult>
  /** Whether a move of the card `key` is on its way: from before its session is put to sleep until it is finished or called off. */
  holds(key: string): boolean
  /** The file `n` of the pack of `session` on this computer, while its move is on its way; null when none. */
  file(session: string, n: number): string | null
  /** The move called off: the session woken again when it was awake before. */
  abort(session: string): Promise<{ ok: true; woken: boolean }>
  /**
   * The same by the move's id, for a master that got no answer to its `pack` and cannot say how far it
   * came (#1482): one still being made is called off once it is, one whose request comes later at once.
   * Never the move of somebody else. Not `ok`: not over yet (still being made, or its wake failed), ask again.
   */
  callOff(move: string): Promise<{ ok: boolean; woken: boolean }>
  /**
   * The target `to` has not said whether the session runs there (#1529): the card says so and what to
   * do, and nothing but its owner wakes the session here until the move is finished or called off.
   */
  hold(session: string, move: string, to: string): Promise<{ ok: true }>
  /**
   * The move done: marked moved, forgotten by wake, its entries that went removed, its pane closed.
   * `gone`: this board has no pack of it (it restarted since): asked again with `pack`, it goes by that.
   */
  finish(session: string, to: string, pack?: unknown): Promise<FinishResult>
}

export interface MoveOutDeps {
  deps: Deps
  items(): Item[]
  /** The board looks at its sessions again, so `items` has what changed. */
  refresh?(): Promise<void>
  log(text: string): void
  home?: string
  platform?: string
  /** Process table check where herdr omits child processes under a shell (Windows); null elsewhere. */
  processTable?: (() => Promise<readonly MemRow[] | null>) | null
  /** git's facts of a folder (adapters/git.ts), handed in so tests can stand in. */
  git?: {
    checkout: typeof checkoutFacts
    info: typeof gitInfo
    identity: typeof checkoutIdentity
    changes?: typeof checkoutChangeList
  }
}

type CallOff = { ok: boolean; woken: boolean }

interface Packed {
  item: Item
  move: string | undefined
  /** The pane snapshotted at pack time so finish() only closes it if terminal_id and label still match. */
  pane: { id: string; terminal: string | null; label: string } | null
  files: ListedFile[]
  entries: string[]
  wasAwake: boolean
  /** Its target has not said whether it runs there (hold). */
  unsure?: true
  /** Its call-off under way: one asked for meanwhile waits for the same. */
  ending?: Promise<CallOff>
  cwd: string
  at: number
  /** What was not committed and went with it: a changed file's hash, null for one deleted. */
  changes: Record<string, string | null>
}

/** A pack is kept this long for the master to fetch its files. */
const PACK_KEPT_MS = 60 * 60_000

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const paneGone = (err: unknown): boolean => err instanceof HerdrError && err.code === 'pane_not_found'

export function createMoveOut(o: MoveOutDeps): MoveOut {
  const { deps } = o
  const home = o.home ?? homedir()
  const platform = o.platform ?? process.platform
  const processTable = o.processTable === undefined ? (platform === 'win32' ? memoryTable : null) : o.processTable
  const git = o.git ?? { checkout: checkoutFacts, info: gitInfo, identity: checkoutIdentity }
  const changes = git.changes ?? checkoutChangeList
  const packs = new Map<string, Packed>()
  /** The cards being packed, by key, each with its move's id: a move of theirs is on its way already, with no pack to show yet. */
  const packing = new Map<string, string | undefined>()
  /** The moves called off by their id with no pack to show for it, and when: kept as long as a pack. */
  const calledOff = new Map<string, number>()
  const drop = (): void => {
    const now = Date.now()
    for (const [s, p] of packs) if (now - p.at > PACK_KEPT_MS) packs.delete(s)
    for (const [m, at] of calledOff) if (now - at > PACK_KEPT_MS) calledOff.delete(m)
  }

  const no = (why: MoveWhy): PackResult => ({ ok: false, why: moveWhyText(why), kind: why.kind })

  /**
   * The folder's facts as core/move-device.ts packFolder reads them, and what is not committed there
   * with each file's place on this computer (#616 part 2).
   */
  async function folderOf(cwd: string) {
    const [facts, info, identity] = await Promise.all([git.checkout(cwd), git.info(cwd), git.identity(cwd)])
    const branch = info && info.branch !== 'HEAD' ? info.branch : ''
    const rel = facts ? checkoutSubdir(facts.root, cwd) : null
    const list = facts ? await changes(facts.root) : null
    const folder = packFolder({
      checkout: facts && {
        root: facts.root,
        url: facts.remote?.address ? facts.remote.url : null,
        clean: facts.clean,
        branch,
        pushed: facts.headPushed && !!branch,
        head: list?.head ?? '',
      },
      subdir: rel,
      identity,
      changes: list?.changes ?? null,
    })
    return { folder, root: facts?.root ?? '', changed: list?.changes.files ?? [] }
  }

  /** The changes of the folder's checkout, each changed file with its hash and its place here. */
  async function changedFiles(root: string, files: readonly { path: string }[]): Promise<ListedFile[]> {
    const out: ListedFile[] = []
    for (const f of files) {
      const abs = join(root, ...f.path.split('/'))
      const st = statSync(abs)
      out.push({
        kind: 'change',
        path: f.path,
        size: st.size,
        sha256: await fileHash(abs),
        mode: process.platform !== 'win32' && st.mode & 0o111 ? 0o755 : 0o644,
        abs,
      })
    }
    return out
  }

  /** Awake again, and seen so by this board: until then the next move would take it for asleep. */
  async function wakeAgain(item: Item): Promise<boolean> {
    const r = await wake(deps, { ...item, pane: null, sleeping: true }).catch(() => ({ ok: false }))
    deps.wake.forget()
    await o.refresh?.()
    return r.ok
  }

  /** Put to sleep once more since `at`: its owner had it up meanwhile, and leaves it asleep now. */
  const sleptSince = (session: string, at: number): boolean =>
    Object.values(peekWakeSessions()).some(e => e.session === session && (e.slept_at ?? 0) > at)

  /** The mark that a move put it to sleep, taken off its card; `move`: only that one's. */
  const unmark = (key: string, move?: string): void => {
    const left = readCard(key)?.leaving
    if (left && (!move || (isRecord(left) && left.move === move))) writeCard(key, { leaving: '' })
  }

  /** The call-off itself: the session woken when this move put it to sleep. */
  async function wakeBackFrom({ item, at }: Pick<Packed, 'item' | 'at'>): Promise<CallOff> {
    const due = !sleptSince(item.session ?? '', at)
    const woken = due && (await wakeAgain(item))
    return { ok: woken || !due, woken }
  }

  const holds = (key: string): boolean => packing.has(key) || [...packs.values()].some(p => p.item.key === key)

  /** A move whose pack went with a restart of this board: the card says that it put the session to sleep. */
  async function callOffMarked(move: string): Promise<CallOff> {
    await o.refresh?.()
    for (const item of o.items()) {
      const left = readCard(item.key)?.leaving
      if (!isRecord(left) || left.move !== move) continue
      // On its way with another move by now: that one ends first.
      if (holds(item.key)) return { ok: false, woken: false }
      packing.set(item.key, undefined)
      try {
        // `asleep`: it slept before the move too.
        const r = left.asleep ? { ok: true, woken: false } : await wakeBackFrom({ item, at: Number(left.at) || 0 })
        if (r.ok) unmark(item.key)
        return r
      } finally {
        packing.delete(item.key)
      }
    }
    return { ok: true, woken: false }
  }

  /** The pack stays until that is over, so its card is held; `keep`: also when the wake failed, for the next try. */
  async function callOffPack(session: string, p: Packed, keep: boolean): Promise<CallOff> {
    p.ending ??= (p.wasAwake ? wakeBackFrom(p) : Promise.resolve({ ok: true, woken: false })).finally(() => {
      delete p.ending
    })
    const r = await p.ending
    if (r.ok && p.move) unmark(p.item.key, p.move)
    if ((r.ok || !keep) && packs.get(session) === p) packs.delete(session)
    return r
  }

  /** What a pack of `session` that went with a restart of this board had, by the master's copy of it. */
  function packedBefore(session: string, raw: unknown): Packed | null {
    const pack = movePackOf(raw)
    const item = o.items().find(i => i.session === session)
    if ('field' in pack || pack.session !== session || !item) return null
    const went = new Set(pack.entries.map(e => e.id))
    return {
      item,
      move: undefined,
      pane: null,
      files: [],
      entries: listEntries()
        .filter(e => e.key === item.key && went.has(e.id))
        .map(e => e.id),
      wasAwake: false,
      ...(unsureMove(readCard(item.key)) && { unsure: true as const }),
      cwd: pack.cwd,
      at: Date.now(),
      changes: Object.fromEntries([
        ...pack.files.filter(f => f.kind === 'change').map(f => [f.path, f.sha256] as const),
        ...pack.folder.deleted.map(path => [path, null] as const),
      ]),
    }
  }

  const busy = { ok: false, why: 'a move of it is on its way already', kind: 'busy' } as const
  const off = { ok: false, why: 'this move was called off', kind: 'busy' } as const

  const out: Omit<MoveOut, 'holds'> = {
    async pack(key, from, dryRun = false, move) {
      drop()
      if (move && calledOff.has(move)) return off
      const items = o.items()
      const item = items.find(i => i.key === key)
      if (!item) return { ok: false, why: 'no such session on the board', kind: 'gone' }
      if (item.agent !== 'claude' || !item.session || !SESSION_ID.test(item.session)) return no({ kind: 'not-claude' })
      const session = item.session
      const unsure = unsureMove(readCard(key))
      const left = packs.get(session)
      if ((unsure || left?.unsure) && !dryRun && (!item.sleeping || (left && sleptSince(session, left.at)))) {
        // Its owner had it up here since: that settles where it runs.
        packs.delete(session)
        unmark(key)
      } else if (unsure && item.sleeping)
        return { ok: false, why: `${unsure.to} has not said yet whether it runs there`, kind: 'busy' }
      // One move of a session at a time: a second would take the first's pack, and its call-off.
      if (packs.has(session)) return busy
      // Nor while a move to the other agent holds it (#1169): that one reads and writes the same files.
      const held = await movingRefusal(item)
      if (held) return { ok: false, why: held, kind: 'busy' }
      const list = deps.profiles().list
      const profile = itemProfile(item, list)
      const dir = profile?.dir ?? item.profileFolder
      if (!profile || !dir) return no({ kind: 'profile' })
      // The card's path may be from a read before the file moved: the one on disk now.
      const known = item.transcript && existsSync(item.transcript) ? item.transcript : null
      const transcript = known || findTranscript(dir, session, item.cwd)
      if (!transcript) return no({ kind: 'no-transcript' })
      // Claude resumes a session from the folder whose project folder holds its conversation. A
      // session moved here before has the source device's folder in its first lines (#621).
      const cwd = await transcriptCwd(transcript, item.cwd)
      if (!cwd) return no({ kind: 'no-checkout' })
      // A dry run says now what the move would say: one at work is not taken.
      if (dryRun && !item.sleeping && item.status === 'working')
        return { ok: false, why: 'it is not free: try again when it is', kind: 'busy' }
      const first = await folderOf(cwd)
      if (!first.folder.ok) return no(first.folder.why)
      // Asleep first, as a profile move: its transcript is final before it is copied.
      let wasAwake = false
      if (!item.sleeping && !dryRun) {
        const [s] = await sleepMany(deps, items, [key], { by: 'user' })
        if (!s || (s.result !== 'asleep' && s.result !== 'already'))
          return { ok: false, why: 'it is not free: try again when it is', kind: 'busy', ...(s && { sleep: s }) }
        wasAwake = s.result === 'asleep'
        // Written down, so a restart of this board before the move ends does not leave it asleep (#1482).
        if (wasAwake && move) writeCard(key, { leaving: { move, at: Date.now() } })
      }
      const wakeBack = async (): Promise<void> => {
        if (wasAwake && (await wakeAgain(item))) unmark(key)
      }
      // A move to the other agent begun since the first look (while the session went to sleep, say).
      const heldNow = dryRun ? null : await movingRefusal(item)
      if (heldNow) {
        await wakeBack()
        return { ok: false, why: heldNow, kind: 'busy' }
      }
      // Its last turn may have written in the folder: what travels is checked again once it is asleep.
      const again = wasAwake ? await folderOf(cwd) : first
      const after = again.folder
      if (!after.ok) {
        await wakeBack()
        return no(after.why)
      }
      const listed = await listSessionFiles(dir, session, cwd)
      if (!listed.ok) {
        await wakeBack()
        return listed.error === 'no-transcript' ? no({ kind: 'no-transcript' }) : { ok: false, why: listed.error }
      }
      let changed: ListedFile[]
      try {
        changed = await changedFiles(again.root, again.changed)
      } catch (err) {
        await wakeBack()
        return { ok: false, why: `its changes could not be read: ${messageOf(err)}` }
      }
      const all = [...listed.files, ...changed]
      const carried = entriesToCarry(listEntries(), key)
      let trusted = false
      try {
        trusted = trustsFolder(claudeStateFile(dir, home), cwd)
      } catch {}
      let pane: Packed['pane'] = null
      if (!dryRun && item.pane) {
        try {
          const got = await herdr<{ pane?: unknown }>(['pane', 'get', item.pane], 10_000)
          const live = asPane(got?.pane)
          if (live) pane = { id: item.pane, terminal: live.terminal_id || null, label: live.label ?? '' }
        } catch (err) {
          // Transient read failure still prevents closing by pane id alone (no terminal_id match).
          if (!paneGone(err)) pane = { id: item.pane, terminal: null, label: '' }
        }
      }
      if (!dryRun) {
        const p: Packed = {
          item,
          move,
          pane,
          files: all,
          entries: carried.map(e => e.id),
          wasAwake,
          cwd,
          at: Date.now(),
          changes: Object.fromEntries([
            ...changed.map(f => [f.path, f.sha256] as const),
            ...after.folder.deleted.map(p => [p, null] as const),
          ]),
        }
        packs.set(session, p)
        if (move && calledOff.has(move)) {
          await callOffPack(session, p, true)
          return off
        }
      }
      const pack: MovePack = {
        v: 1,
        session,
        name: item.name,
        category: item.category,
        // Its sub-lane (#1251): the item has one only while sub-lanes are on.
        ...(item.subLane && { subLane: item.subLane }),
        teamMaster: isProjectMaster(key),
        profile: profile.id,
        workspace: item.workspace ?? '',
        cwd,
        folder: after.folder,
        files: all.map(({ abs: _abs, ...f }) => f),
        entries: carried,
        trusted,
        from,
      }
      if (!dryRun) o.log(`move: ${item.name} packed, ${pack.files.length} file(s)`)
      return { ok: true, pack, key, wasAwake }
    },

    file(session, n) {
      return packs.get(session)?.files[n]?.abs ?? null
    },

    async abort(session) {
      const p = packs.get(session)
      return { ok: true, woken: !!p && (await callOffPack(session, p, false)).woken }
    },

    async callOff(move) {
      const made = [...packs].find(([, p]) => p.move === move)
      if (made) return callOffPack(...made, true)
      drop()
      calledOff.set(move, Date.now())
      return [...packing.values()].includes(move) ? { ok: false, woken: false } : callOffMarked(move)
    },

    async hold(session, move, to) {
      const p = packs.get(session)
      const key = p?.item.key ?? o.items().find(i => i.session === session)?.key
      if (!key) return { ok: true }
      if (p) p.unsure = true
      const left = readCard(key)?.leaving
      const mark = isRecord(left) && left.move === move ? left : { move, at: Date.now(), asleep: true }
      writeCard(key, { leaving: { ...mark, to, unsure: Date.now() } })
      await o.refresh?.()
      return { ok: true }
    },

    async finish(session, to, pack) {
      const p = packs.get(session) ?? packedBefore(session, pack)
      if (!p) {
        // Asked again: the answer to the first was lost.
        const done = readCard(session)?.moved
        if (isRecord(done) && done.to === to) return { ok: true, notes: [] }
        return { ok: false, why: 'no move of it is on its way here', ...(pack === undefined && { gone: true }) }
      }
      packs.delete(session)
      if (p.unsure) {
        await o.refresh?.()
        const now = o.items().find(i => i.key === p.item.key)
        if ((now && !now.sleeping) || sleptSince(session, p.at)) {
          unmark(p.item.key)
          return { ok: false, why: 'it was woken here meanwhile, so its card here stays' }
        }
      }
      const notes: string[] = []
      // What of the checkout went with it, so a move back here takes these same changes as its own.
      const changed = Object.keys(p.changes).length
      writeCard(p.item.key, {
        moved: { to, cwd: p.cwd, at: Date.now(), ...(changed && { changes: p.changes }) },
        leaving: '',
      })
      if (changed) notes.push(`its ${changed} uncommitted change(s) went with it and stay here too`)
      // Else wake would still list it asleep and wake it here beside the moved one (#681). Moved back
      // and asleep again, it is a later sleep than the one written down, which wake keeps.
      if (existsSync(wakeSessionsFile())) {
        try {
          askWakeToForget(session, Date.now())
        } catch (err) {
          notes.push(`wake still keeps it here, do not wake it (${messageOf(err)})`)
        }
      }
      for (const id of p.entries) removeEntry(id, 'cancelled')
      // Its pane, when wake left it as a shell: nobody is in it now, and only when it is still the same pane.
      const pane = p.pane
      if (pane) {
        try {
          const got = await herdr<{ pane?: unknown }>(['pane', 'get', pane.id], 10_000)
          const live = asPane(got?.pane)
          if (live && !live.agent) {
            const samePane = !!pane.terminal && live.terminal_id === pane.terminal && (live.label ?? '') === pane.label
            if (!samePane) {
              notes.push('its pane was left (its pane changed)')
            } else {
              // Only a shell nobody uses: a program started in it since (a server, the owner's own) keeps it.
              const procs = await paneProcesses(pane.id, 10_000)
              const others = procs ? procs.foreground.filter(pr => pr.pid !== procs.shell) : null
              if (platform !== 'win32') {
                if (procs && !others?.length) {
                  await herdr(['pane', 'close', pane.id])
                  notes.push('its pane closed')
                }
              } else {
                const winClear = processTable
                  ? await processTable()
                      .then(rows => (rows ? nothingUnder(rows, procs?.shell ?? -1) === true : false))
                      .catch(() => false)
                  : true
                if (procs && !others?.length && winClear) {
                  let closeTab = false
                  if (live.workspace_id && live.tab_id) {
                    const answer = await herdr(['pane', 'list', '--workspace', live.workspace_id], 10_000).catch(
                      () => null,
                    )
                    const raw = isRecord(answer) && Array.isArray(answer.panes) ? answer.panes : []
                    const inTab = raw
                      .map(asPane)
                      .filter((x): x is NonNullable<ReturnType<typeof asPane>> => !!x && x.tab_id === live.tab_id)
                    if (
                      inTab.some(x => x.pane_id === pane.id) &&
                      inTab.every(x => x.pane_id === pane.id || isSidebarPane(x, platform))
                    )
                      closeTab = true
                  }
                  await herdr(closeTab && live.tab_id ? ['tab', 'close', live.tab_id] : ['pane', 'close', pane.id])
                  notes.push('its pane closed')
                }
              }
            }
          } else if (live?.agent) {
            notes.push('its pane was left (an agent runs in it)')
          }
        } catch (err) {
          if (!paneGone(err)) notes.push(`its pane was left (${messageOf(err)})`)
        }
      }
      deps.wake.forget()
      return { ok: true, notes }
    },
  }
  return {
    ...out,
    /**
     * Marked before it looks for a move to the other agent: board switch writes its record first and
     * then asks for the mark (services/session-switch.ts), so of two begun at once one sees the other.
     */
    async pack(key, from, dryRun = false, move) {
      if (packing.has(key)) return busy
      if (dryRun) return out.pack(key, from, true)
      packing.set(key, move)
      try {
        return await out.pack(key, from, false, move)
      } finally {
        packing.delete(key)
      }
    },
    holds(key) {
      drop()
      return holds(key) || (!!unsureMove(readCard(key)) && o.items().some(i => i.key === key && !!i.sleeping))
    },
  }
}

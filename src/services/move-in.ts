// The target's half of a session moved to another device (#616, core/move-device.ts): the board the
// session goes to makes its folder from git, takes its files by hash, writes them into the profile
// and resumes it there by the archive's Return path (launches.start with `resume`), with its name,
// lane and profile; once the master saw the start on its way it settles the schedule entries.
// The same code on a node (through its door, server/routes/node.ts) and on the master (in process).
//
// The folder: on a node, an existing checkout of that address (`node.repos`, or known folders),
// else cloned under `node.workRoot` by the repository's address (#991), as a placed start has it
// (services/node/checkout.ts); on the master, the folder the session had here before it left (its
// card's `moved`) when it is still a checkout of the same repository, else an existing checkout of
// that address on this computer (`nodes.repos`, or known folders), else cloned under `nodes.workRoot`
// (default `~/work`), as on a node (#988). Then fetched, and the branch found: the checkout itself
// when it is on it, else the worktree that has it, else a new worktree beside the checkout. Only
// fast-forwarded: a checkout there with changes, or with commits of its own on the branch, is
// refused, nothing of it lost.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { readCard, writeCard } from '../adapters/cards.ts'
import { checkoutFacts } from '../adapters/git.ts'
import { isRecord, readJson, replaceFile } from '../adapters/json-store.ts'
import { grantTrust } from '../adapters/move-files.ts'
import {
  type BlobStore,
  blobStore,
  checkoutChangeList,
  fileHash,
  inHead,
  installBlock,
  installSessionFiles,
  restoreFromHead,
} from '../adapters/move-pack.ts'
import {
  addWorktree,
  checkoutOrigin,
  cloneRepo,
  fastForward,
  fetchRepo,
  isAncestor,
  type RepoDone,
  repoIdentity,
  repoState,
  setRepoIdentity,
  worktreeWith,
} from '../adapters/node-repo.ts'
import { knobMs, pause } from '../adapters/pacing.ts'
import { stateDir } from '../adapters/paths.ts'
import { getEntry, removeEntry, restoreEntry } from '../adapters/schedule-store.ts'
import { sameIdentity } from '../core/git-access.ts'
import { sameDir, UNSAFE_CHARS, worktreePath } from '../core/launch/names.ts'
import { claudeStateFile } from '../core/move.ts'
import { MAX_PACK_FILE_BYTES, type MovePack, movePackOf } from '../core/move-device.ts'
import type { NodeConfig, NodesConfig } from '../core/nodes.ts'
import type { ProfileSet } from '../core/profiles.ts'
import type { Card, Item, LaunchView } from '../core/types.ts'
import type { StartResult } from './launch/launches.ts'
import { type FolderFacts, projectFolders } from './launch/project-folders.ts'
import { DIALOG_WAIT_MS } from './launch/run.ts'
import { cloneUrl, findOwnCheckout, folderName } from './node/checkout.ts'
import { expandHome, loggedIn } from './node/status.ts'

/** The git a move-in needs (adapters/node-repo.ts, adapters/git.ts), handed in so tests can stand in. */
export interface MoveRepoOps {
  clone(url: string, dir: string): Promise<RepoDone>
  fetch(dir: string): Promise<RepoDone>
  state: typeof repoState
  worktreeWith(dir: string, branch: string): Promise<string | null>
  addWorktree(dir: string, path: string, branch: string): Promise<RepoDone>
  fastForward(dir: string, branch: string): Promise<RepoDone>
  isAncestor(dir: string, a: string, b: string): Promise<boolean>
  identity: typeof repoIdentity
  setIdentity: typeof setRepoIdentity
  /** HEAD and what is not committed in a checkout (adapters/move-pack.ts). */
  changes: typeof checkoutChangeList
  inHead(dir: string, path: string): Promise<boolean>
  restore(dir: string, path: string): Promise<boolean>
  /** The checkout a folder of this computer is in: its root and its remote's address. */
  checkout(dir: string): Promise<{ root: string; address: string | null } | null>
  /** Main checkout and origin address for known-checkout lookup (adapters/node-repo.ts checkoutOrigin). */
  origin?: typeof checkoutOrigin
}

export interface MoveInDeps {
  /** This board as a node: its work folder. null on the master. */
  node(): NodeConfig | null
  /** This board as a master: its `workRoot` and `repos` (#988). null when not a master. */
  nodes?: () => NodesConfig | null
  /** Folders this computer already works in (adapters/known-folders.ts), for master and node move-in (#988, #991). */
  known?: () => string[]
  profiles(): ProfileSet
  /** The board's own launches.start for a resume of `session` (the archive's Return path). */
  start(body: unknown, session: string): Promise<StartResult>
  /** A launch of this board by its id, dismissed or not; null once it is gone. */
  launch(id: string): { state: LaunchView['state']; pane?: string | null | undefined } | null | undefined
  /** This board's sessions as they are now; null when they could not be read. */
  look?(): Promise<Item[] | null>
  workspaces(): Promise<{ id: string; label: string | undefined }[]>
  /** The lanes this board has: a session of a lane it lacks comes in as `other`, as from the archive. */
  lanes(): ReadonlySet<string>
  log(text: string): void
  repo?: MoveRepoOps
  blobs?: BlobStore
  home?: string
  platform?: string
  exists?: (file: string) => boolean
  isDir?: (dir: string) => boolean
  realDir?: FolderFacts['realDir']
}

/** A refusal: `why` is one line for the owner. */
export type MoveInRefusal = {
  ok: false
  error: 'pack' | 'profile' | 'repo' | 'files' | 'launch' | 'entries'
  why: string
}

/**
 * `ids`: this board keeps what comes of a commit by its move's id, on disk (#1529). `once`: also which of
 * its schedule entries went in, so it can be asked to `settle` again (#1541). `ends`: also how the start
 * ended (#1582).
 */
export type MoveInCheck =
  | { ok: true; cwd: string; missing: string[]; ids?: true; once?: true; ends?: true }
  | MoveInRefusal
export type MoveInCommit = { ok: true; cwd: string; launch: string; notes: string[] } | MoveInRefusal
/**
 * What came of a move's commit: started, or not. `launch`: the start is still on its way; '' once it has come
 * up, or the session is seen here. Not `ok`: not known yet.
 */
export type MoveInOutcome =
  | { ok: true; started: true; cwd: string; launch: string; notes: string[] }
  | { ok: true; started: false; why: string }
  | { ok: false; why: string }

export interface MoveIn {
  /** Whether the session can come here, its folder made ready, and the blobs still missing. */
  check(raw: unknown): Promise<MoveInCheck>
  /** One file's bytes, kept by their hash until the commit. */
  put(sha: string, body: ReadableStream<Uint8Array> | null): Promise<{ ok: true } | { ok: false; why: string }>
  /** The files written and the session resumed: its launch's id. `move`: the master's id of this move, for `outcome`. */
  commit(raw: unknown, move?: string): Promise<MoveInCommit>
  /**
   * What came of the commit of `move`, for a master that got no answer to it (#1529): one under way is
   * waited for. A move not started here by then never is: its commit is refused if it still comes.
   */
  outcome(move: string, session: string): Promise<MoveInOutcome>
  /**
   * The start is on its way: the schedule entries put in, the blobs dropped. With the move's id each goes in
   * once, however often this is asked (#1541); not `ok` until all are in. `cancelled`: those cancelled at
   * the source before it let go of the session, taken out again if they are in (#1582).
   */
  settle(raw: unknown, move?: string, cancelled?: readonly string[]): { ok: true; entries: number } | MoveInRefusal
  /** A launch's state by its id, for the master's wait; null once the board forgot it. */
  launchState(id: string): string | null
}

/** Blobs of a move that never committed go after a day. */
const BLOBS_KEPT_MS = 24 * 3600_000

/**
 * What came of a commit, by its move's id (#1529): one small file each in <state>/moves-in. The master may
 * ask weeks later, over restarts of this board and with the session closed here since, and a move without
 * a file never came.
 * shortcut: the files are never swept, a few hundred bytes a move; sweep by age if moves go by the thousand.
 */
interface CommitRecord {
  move: string
  at: number
  /**
   * starting: written before the session's start is asked for, and until it came up or failed: the launch
   * itself is forgotten after a while, and by a restart of this board (#1582). started: it came up.
   */
  state: 'starting' | 'started' | 'not'
  /**
   * While starting: whose start it is, the pane it runs in, once known, and the size its conversation came
   * here with.
   */
  session?: string
  pane?: string
  transcript?: { file: string; size: number }
  cwd?: string
  launch?: string
  notes?: string[]
  why?: string
  /** The ids its schedule entries came with, of those put in here: one may have fired since (#1541). */
  settled?: string[]
}
const COMMIT_STATES: ReadonlySet<unknown> = new Set<CommitRecord['state']>(['starting', 'started', 'not'])
const isCommitRecord = (v: unknown): v is CommitRecord => isRecord(v) && COMMIT_STATES.has(v.state)
/** A move's id, which names its file. */
const MOVE_ID = /^[\w-]{1,64}$/
const commitFile = (move: string): string => join(stateDir(), 'moves-in', `${move}.json`)
const readCommit = (move: string): CommitRecord | null => readJson(commitFile(move), isCommitRecord)
function saveCommit(rec: Omit<CommitRecord, 'at'>): void {
  mkdirSync(dirname(commitFile(rec.move)), { recursive: true, mode: 0o700 })
  replaceFile(commitFile(rec.move), JSON.stringify({ ...rec, at: Date.now() }), undefined, 0o600)
}

/** The moves to here, and their sessions, whose start was not seen to its end yet: asked for its `outcome`, it is watched. */
export function openStarts(): { move: string; session: string }[] {
  try {
    return readdirSync(dirname(commitFile('')))
      .filter(f => f.endsWith('.json'))
      .flatMap(f => {
        const { state, move, session } = readCommit(f.slice(0, -5)) ?? {}
        return state === 'starting' && move && session ? [{ move, session }] : []
      })
  } catch {
    return [] // no session ever moved to here
  }
}

/** A path of the checkout at `at` on this computer. */
const place = (at: string, path: string): string => join(at, ...path.split('/'))

/** Whether no folder on the way to `path` in the checkout at `at` is a link: a write there stays in the checkout. */
function safeIn(at: string, path: string): boolean {
  // A path under a file (one that becomes a folder) is not there yet: no link on its way.
  const link = (p: string): boolean => {
    try {
      return !!lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()
    } catch {
      return false
    }
  }
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) if (link(place(at, parts.slice(0, i).join('/')))) return false
  return true
}

/** Whether a plain file is at `p` (a path under a file is none). */
function isFile(p: string): boolean {
  try {
    return !!statSync(p, { throwIfNoEntry: false })?.isFile()
  } catch {
    return false
  }
}

/** A file's size, 0 with none there. */
const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The git a move-in runs by default (adapters/node-repo.ts, adapters/move-pack.ts, adapters/git.ts). */
export function defaultMoveRepo(): MoveRepoOps {
  return {
    clone: cloneRepo,
    fetch: fetchRepo,
    state: repoState,
    worktreeWith,
    addWorktree,
    fastForward,
    isAncestor,
    identity: repoIdentity,
    setIdentity: setRepoIdentity,
    changes: checkoutChangeList,
    inHead,
    restore: restoreFromHead,
    checkout: async dir => {
      const f = await checkoutFacts(dir)
      return f && { root: f.root, address: f.remote?.address ?? null }
    },
    origin: checkoutOrigin,
  }
}

export function createMoveIn(d: MoveInDeps): MoveIn {
  const repo: MoveRepoOps = d.repo ?? defaultMoveRepo()
  const blobs = d.blobs ?? blobStore(join(stateDir(), 'move-in'))
  const home = d.home ?? homedir()
  const platform = d.platform ?? process.platform
  const pathMod = platform === 'win32' ? win32 : posix
  const exists = d.exists ?? existsSync
  const isDir = d.isDir ?? ((dir: string) => !!statSync(dir, { throwIfNoEntry: false })?.isDirectory())
  /** The commits under way, by their move's id. */
  const commits = new Map<string, Promise<MoveInCommit>>()
  /** One move at a time in a checkout: two clones or worktrees in one folder would fail each other. */
  const chains = new Map<string, Promise<unknown>>()
  function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn)
    const tail = next.catch(() => {})
    chains.set(key, tail)
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
    return next
  }

  const refuse = (error: MoveInRefusal['error'], why: string): MoveInRefusal => ({ ok: false, error, why })

  function packOf(raw: unknown): MovePack | MoveInRefusal {
    const p = movePackOf(raw)
    return 'field' in p ? refuse('pack', `the move's description does not check out (${p.field})`) : p
  }

  function profileOf(p: MovePack): { dir: string } | MoveInRefusal {
    const profile = d.profiles().list.find(x => x.id === p.profile)
    if (!profile) return refuse('profile', `no profile "${p.profile}" here`)
    // On a node, as for a start from the master (services/node/launch.ts); on the master, as Return does: not asked.
    if (d.node() && loggedIn(profile.dir, platform, exists) === false)
      return refuse('profile', `the profile "${p.profile}" is not logged in here`)
    return { dir: profile.dir }
  }

  function managedOf(workRoot: string, address: string): { ok: true; root: string; there: boolean } | MoveInRefusal {
    const root = expandHome(workRoot, home, platform)
    const checkout = pathMod.join(root, ...address.split('/'))
    // The address rule keeps it below the work folder; checked here too, as the folder is made from it.
    const below = pathMod.relative(root, checkout)
    if (!below || below.startsWith('..') || pathMod.isAbsolute(below)) return refuse('repo', 'the address')
    return { ok: true, root: checkout, there: isDir(checkout) }
  }

  async function ownOrManaged(
    workRoot: string,
    repos: Record<string, string> | undefined,
    address: string,
  ): Promise<{ ok: true; root: string; there: boolean; own?: true } | MoveInRefusal> {
    const managed = managedOf(workRoot, address)
    if (!managed.ok) return managed
    let known: string[] = []
    try {
      known = d.known?.() ?? []
    } catch {}
    const originOf = repo.origin ?? checkoutOrigin
    const own = await findOwnCheckout({
      address,
      managed: managed.root,
      repos,
      known,
      home,
      origin: dir => originOf(dir).catch(() => null),
      platform,
      isDir,
    })
    if (own) return { ok: true, root: own, there: true, own: true }
    return managed
  }

  async function strictPlan(p: MovePack, node: NodeConfig) {
    const policy = projectFolders(node, {
      home,
      platform,
      ...(d.realDir && { realDir: d.realDir }),
      ...(d.repo?.origin && { origin: d.repo.origin }),
    })
    const checkout = await policy.repository(p.folder.address)
    if (!checkout.ok) return refuse('repo', checkout.why)
    const root = checkout.path
    const branch = p.folder.branch
    const at = await repo.worktreeWith(root, branch)
    if (at) {
      const current = await policy.linkedCheckout(root, at)
      if (!current.ok) return refuse('repo', current.why)
      const cwd = policy.inside(current.path, subdirOf(p, current.path))
      if (!cwd.ok) return refuse('repo', cwd.why)
      return { ok: true as const, root, at: current.path, cwd: cwd.path, create: false, policy }
    }
    const source = policy.inside(root, subdirOf(p, root))
    if (!source.ok) return refuse('repo', source.why)
    const conventional = worktreePath(root, branch)
    let target = policy.worktreeDestination(conventional)
    if (!target.ok && policy.worktree && !exists(conventional)) {
      target = policy.worktreeDestination(pathMod.join(policy.worktree, pathMod.basename(root), folderName(branch)))
    }
    if (!target.ok) return refuse('repo', target.why)
    if (policy.contains(root, target.path)) return refuse('repo', `worktree ${target.path} is inside ${root}`)
    if (exists(target.path)) return refuse('repo', `${target.path} is there already and is not on ${branch}`)
    return { ok: true as const, root, at: target.path, cwd: subdirOf(p, target.path), create: true, policy }
  }

  /** The checkout the repository has here, or where it would be cloned; read only. */
  async function rootOf(p: MovePack): Promise<{ ok: true; root: string; there: boolean; own?: true } | MoveInRefusal> {
    const node = d.node()
    if (node) return ownOrManaged(node.workRoot, node.repos, p.folder.address)
    // The master: first the folder the session had here before it left, when it is still there.
    const card = readCard(p.session) as (Card & { moved?: { cwd?: unknown } }) | null
    const before = typeof card?.moved?.cwd === 'string' ? card.moved.cwd : ''
    if (before && isDir(before)) {
      const c = await repo.checkout(before)
      if (!c || c.address !== p.folder.address)
        return refuse('repo', `${before} is no longer a checkout of ${p.folder.address}`)
      return { ok: true, root: c.root, there: true }
    }
    // Never ran here (or its old checkout is gone): an existing checkout on the master, else the
    // clone under nodes.workRoot (default ~/work), as on a node (#988).
    const master = d.nodes?.() ?? null
    return ownOrManaged(master?.workRoot ?? '~/work', master?.repos, p.folder.address)
  }

  /** Whether the pack carries uncommitted changes. */
  const carries = (p: MovePack): boolean => p.files.some(f => f.kind === 'change') || p.folder.deleted.length > 0
  const subdirOf = (p: MovePack, at: string): string =>
    p.folder.subdir ? pathMod.join(at, ...p.folder.subdir.split('/')) : at

  /**
   * Where the session would run here and whether it can, changing nothing in a checkout (check(), a
   * dry run): only a fetch, which moves no branch and no file. A checkout not cloned yet, or a
   * worktree not made yet, is where they would be.
   */
  function lookFolder(p: MovePack): Promise<{ ok: true; cwd: string } | MoveInRefusal> {
    return oneAtATime(p.folder.address, async () => {
      const node = d.node()
      const plan = node?.folders === 'strict' ? await strictPlan(p, node) : null
      if (plan && !plan.ok) return plan
      const got = plan ? { ok: true as const, root: plan.root, there: true } : await rootOf(p)
      if (!got.ok) return got
      const { root } = got
      if (!got.there) return { ok: true, cwd: subdirOf(p, root) }
      const fetched = await repo.fetch(root)
      if (!fetched.ok) return refuse('repo', `fetching ${p.folder.address} failed: ${fetched.why}`)
      const branch = p.folder.branch
      const st = await repo.state(root, branch)
      if (!st.ok) return refuse('repo', `${root}: ${st.why}`)
      const target = st.state.target
      if (!target) return refuse('repo', `the remote has no branch ${branch}`)
      if (carries(p) && target !== p.folder.head) return refuse('repo', moved(p, target))
      if (plan?.create) return { ok: true, cwd: plan.cwd }
      const at = plan?.at ?? (st.state.branch === branch ? root : await repo.worktreeWith(root, branch))
      if (!at) {
        const path = worktreePath(root, branch)
        if (exists(path)) return refuse('repo', `${path} is there already and is not on ${branch}`)
        return { ok: true, cwd: subdirOf(p, path) }
      }
      const there = await repo.state(at, branch)
      if (!there.ok) return refuse('repo', `${at}: ${there.why}`)
      if (!there.state.clean) {
        const left = await leftHere(p.session, at)
        if (!left.ok) return left
      }
      if (there.state.head !== target && !(await repo.isAncestor(at, there.state.head, target)))
        return refuse('repo', `${at} has commits of its own on ${branch}`)
      return { ok: true, cwd: plan?.cwd ?? subdirOf(p, at) }
    })
  }

  /** Why changes made on one commit cannot go on another. */
  const moved = (p: MovePack, at: string): string =>
    `the branch ${p.folder.branch} is at ${at.slice(0, 8)} there, and the changes were made on ${p.folder.head.slice(0, 8)}: push or pull so both are at one commit`

  /**
   * The session's folder made ready for it (the commit's, inside its checkout's lock): cloned when
   * missing (under `node.workRoot` on a node, or `nodes.workRoot` on the master), fetched, the
   * branch's checkout or worktree found or made; changes there that left with this session before
   * put back as HEAD has them (they live on at the source, which has the session's newer state);
   * then fast-forwarded only, and on a node the source's git author set.
   */
  async function makeFolder(p: MovePack): Promise<{ ok: true; cwd: string; at: string } | MoveInRefusal> {
    const node = d.node()
    const plan = node?.folders === 'strict' ? await strictPlan(p, node) : null
    if (plan && !plan.ok) return plan
    const got = plan ? { ok: true as const, root: plan.root, there: true, own: true } : await rootOf(p)
    if (!got.ok) return got
    const root = got.root
    if (!got.there) {
      mkdirSync(join(root, '..'), { recursive: true })
      const cloned = await repo.clone(cloneUrl(p.folder.address, p.folder.url), root)
      if (!cloned.ok) return refuse('repo', `cloning ${p.folder.address} failed: ${cloned.why}`)
    }
    const fetched = await repo.fetch(root)
    if (!fetched.ok) return refuse('repo', `fetching ${p.folder.address} failed: ${fetched.why}`)
    const branch = p.folder.branch
    const st = await repo.state(root, branch)
    if (!st.ok) return refuse('repo', `${root}: ${st.why}`)
    if (!st.state.target) return refuse('repo', `the remote has no branch ${branch}`)
    if (carries(p) && st.state.target !== p.folder.head) return refuse('repo', moved(p, st.state.target))
    let at = plan
      ? plan.create
        ? null
        : plan.at
      : st.state.branch === branch
        ? root
        : await repo.worktreeWith(root, branch)
    if (!at) {
      const path = plan?.at ?? worktreePath(root, branch)
      if (exists(path)) return refuse('repo', `${path} is there already and is not on ${branch}`)
      if (plan) mkdirSync(dirname(path), { recursive: true })
      const made = await repo.addWorktree(root, path, branch)
      if (!made.ok) return refuse('repo', `a worktree for ${branch} could not be made: ${made.why}`)
      at = path
    }
    const there = await repo.state(at, branch)
    if (!there.ok) return refuse('repo', `${at}: ${there.why}`)
    if (!there.state.clean) {
      const left = await leftHere(p.session, at)
      if (!left.ok) return left
      const back = await toHead(at, Object.keys(left.changes))
      if (back) return refuse('repo', `${at}: ${back}`)
    }
    if (there.state.head !== there.state.target) {
      const ff = await repo.fastForward(at, branch)
      if (!ff.ok) return refuse('repo', `${at} has commits of its own on ${branch}: ${ff.why}`)
      // A branch ahead of the remote "fast-forwards" to itself: it has commits the source never had.
      const now = await repo.state(at, branch)
      if (!now.ok || now.state.head !== now.state.target)
        return refuse('repo', `${at} has commits of its own on ${branch}`)
    }
    const checked = plan?.policy.inside(at, subdirOf(p, at))
    if (checked && !checked.ok) return refuse('repo', checked.why)
    const cwd = checked?.path ?? subdirOf(p, at)
    if (!isDir(cwd)) return refuse('repo', `no folder ${p.folder.subdir} in ${at}`)
    // On a node the author the source gives goes into the clone's own config, as for a placed
    // start (#611), never into the owner's own checkout (#816, #991).
    const given = p.folder.identity
    if (d.node() && !got.own && given && !sameIdentity(await repo.identity(at), given)) {
      const set = await repo.setIdentity(at, given)
      if (!set.ok) return refuse('repo', `the git identity could not be set: ${set.why}`)
    }
    return { ok: true, cwd, at }
  }

  /** `paths` of the checkout at `at` as HEAD has them: restored, or removed when HEAD has none. '' when done. */
  async function toHead(at: string, paths: readonly string[]): Promise<string> {
    for (const path of paths) {
      if (!safeIn(at, path)) return `${path} lies behind a link`
      if (await repo.inHead(at, path)) {
        if (!(await repo.restore(at, path))) return `${path} could not be put back as HEAD has it`
      } else rmSync(place(at, path), { force: true })
    }
    return ''
  }

  /**
   * The changes of the checkout at `at`, when each is one that went from here with `session` and is
   * as it was then (its card's `moved.changes`, services/move-out.ts finish): a move back takes them
   * as its own and replaces them. Anything else there is the checkout's own, and refused.
   */
  async function leftHere(
    session: string,
    at: string,
  ): Promise<{ ok: true; changes: Record<string, string | null> } | MoveInRefusal> {
    const moved = (readCard(session) as (Card & { moved?: { changes?: unknown } }) | null)?.moved
    const went = moved && typeof moved.changes === 'object' && moved.changes !== null ? moved.changes : {}
    const sent = went as Record<string, unknown>
    const list = await repo.changes(at)
    if (!list) return refuse('repo', `${at} has changes of its own`)
    const odd = list.changes.odd[0]
    if (odd) return refuse('repo', `${at} has changes of its own (${odd.path})`)
    const own: Record<string, string | null> = {}
    for (const f of list.changes.files) {
      const was = Object.hasOwn(sent, f.path) ? sent[f.path] : undefined
      if (typeof was !== 'string' || (await fileHash(join(at, ...f.path.split('/')))) !== was)
        return refuse('repo', `${at} has changes of its own (${f.path})`)
      own[f.path] = was
    }
    for (const path of list.changes.deleted) {
      if (!Object.hasOwn(sent, path) || sent[path] !== null)
        return refuse('repo', `${at} has changes of its own (${path})`)
      own[path] = null
    }
    return { ok: true, changes: own }
  }

  /**
   * The session's uncommitted changes written into the checkout at `at`, which is clean at the commit
   * they were made on: the deleted ones removed first (a file may become a folder), then each changed
   * one through a temp file renamed into place. Nothing behind a link, nothing over a file of the
   * checkout's own that git does not show (an ignored one). '' when done; else why not, with what was
   * written put back as HEAD has it.
   */
  async function applyChanges(p: MovePack, at: string): Promise<string> {
    const incoming = p.files.filter(f => f.kind === 'change')
    const paths = [...p.folder.deleted, ...incoming.map(f => f.path)]
    for (const path of paths) if (!safeIn(at, path)) return `${path} lies behind a link there`
    for (const f of incoming)
      if (isFile(place(at, f.path)) && !(await repo.inHead(at, f.path)))
        return `${f.path} is there already, a file of that checkout's own that git does not show`
    try {
      for (const path of p.folder.deleted) rmSync(place(at, path), { force: true })
      for (const f of incoming) {
        const to = place(at, f.path)
        mkdirSync(dirname(to), { recursive: true })
        const tmp = `${to}.${process.pid}.move.tmp`
        copyFileSync(blobs.path(f.sha256), tmp)
        if (process.platform !== 'win32') chmodSync(tmp, f.mode)
        // A folder emptied by the deletions above gives its place to the file.
        if (statSync(to, { throwIfNoEntry: false })?.isDirectory()) rmdirSync(to)
        renameSync(tmp, to)
      }
      return ''
    } catch (err) {
      const back = await toHead(at, paths).catch((e: unknown) => messageOf(e))
      return `${messageOf(err)}${back ? `; and putting it back: ${back}` : ''}`
    }
  }

  async function workspaceFor(label: string): Promise<{ id: string; label: string } | { create: string }> {
    try {
      const found = (await d.workspaces()).find(w => w.label === label)
      if (found) return { id: found.id, label }
    } catch {}
    return { create: label }
  }

  /** The changes of the pack put back as HEAD has them at `at`: a move called off after they were written. */
  const undoChanges = (p: MovePack, at: string): Promise<string> =>
    toHead(at, [...p.folder.deleted, ...p.files.filter(f => f.kind === 'change').map(f => f.path)])

  /** The commit inside its checkout's lock: the folder, the changes, the files, the resume. */
  async function commitIn(p: MovePack, profile: { dir: string }, move?: string): Promise<MoveInCommit> {
    const folder = await makeFolder(p)
    if (!folder.ok) return folder
    const { cwd, at } = folder
    const t = p.files.find(f => f.kind === 'transcript')
    const block = t ? installBlock(profile.dir, cwd, p.session, blobs.path(t.sha256)) : 'no transcript'
    if (block) return refuse('files', block)
    const changed = await applyChanges(p, at)
    if (changed) return refuse('repo', `its uncommitted changes could not be written in ${at}: ${changed}`)
    // Called off from here on: the changes go again, so the checkout is as clean as it was for a next try.
    const callOff = async (r: MoveInRefusal): Promise<MoveInRefusal> => {
      const back = await undoChanges(p, at).catch((e: unknown) => messageOf(e))
      return back ? { ...r, why: `${r.why}; its changes in ${at} could not all be taken out: ${back}` } : r
    }
    const put = installSessionFiles(profile.dir, cwd, p.session, p.files, sha => blobs.path(sha))
    if (!put.ok) return callOff(refuse('files', put.error))
    const notes: string[] = []
    if (carries(p)) notes.push(`its uncommitted changes written in ${at}`)
    if (p.trusted) {
      try {
        const r = grantTrust(claudeStateFile(profile.dir, home, platform), cwd, platform)
        if (r === 'copied') notes.push('folder trust given')
      } catch (err) {
        notes.push(`folder trust not given (${messageOf(err)}): Claude will ask once`)
      }
    }
    // As the archive's Return names it: what herdr and a tab take.
    const name =
      p.name
        .replace(new RegExp(UNSAFE_CHARS.source, 'g'), '')
        .replace(/^[\s/-]+/, '')
        .trim()
        .slice(0, 60) || p.session.slice(0, 8)
    const category = d.lanes().has(p.category) ? p.category : 'other'
    let started: StartResult
    const { transcript: file } = put
    const starting = { state: 'starting', session: p.session, cwd } as const
    const transcript = { file, size: sizeOf(file) }
    try {
      if (move) saveCommit({ move, ...starting, transcript })
      started = await d.start(
        {
          name,
          cwd,
          category,
          // Its sub-lane only with the lane it had (#1251); the start reads it only while sub-lanes are on.
          ...(category === p.category && p.subLane && { subLane: p.subLane }),
          workspace: await workspaceFor((p.workspace || p.category || p.name).slice(0, 40)),
          message: '',
          profile: p.profile,
        },
        p.session,
      )
    } catch (err) {
      started = { ok: false, field: 'launch', error: messageOf(err) }
    }
    if (!started.ok) return callOff(refuse('launch', `its resume did not start: ${started.error}`))
    // From here on it runs here: what fails is a note, or the source would wake it there too (#1529).
    const done: MoveInCommit = { ok: true, cwd, launch: started.id, notes }
    try {
      if (move) {
        saveCommit({ move, ...starting, transcript, launch: started.id, notes })
        watch(move, p.session)
      }
    } catch (err) {
      d.log(`move: the start of ${p.session} could not be written down: ${messageOf(err)}`)
    }
    // Its name and lane, and no mark of a move away from here before (a move back), once its resume
    // is on its way: a start that failed leaves the mark, and the folder it names, for the next try.
    try {
      writeCard(p.session, {
        ...(p.name && { name: p.name }),
        ...(p.category && { category }),
        ...(p.teamMaster !== undefined && { teamMaster: p.teamMaster || '' }),
        moved: '',
      })
    } catch (err) {
      notes.push(`its card there could not be written (${messageOf(err)})`)
    }
    d.log(`move: ${p.name || p.session} from ${p.from} resumed in ${cwd}`)
    return done
  }

  /**
   * What the board sees of a start that is over, by a fresh look: the session up here, or asleep again since
   * its record's time, or neither. Null: not to be said. The board could not read its sessions, or Claude is in
   * the start's pane (in its folder, while no pane is known) and herdr names no session yet: it may still
   * load, or wait at a dialog that its owner answers later.
   */
  async function seen(session: string, rec: CommitRecord, pane: string | undefined): Promise<Item | false | null> {
    const here = (await d.look?.())?.filter(i => !i.launchOnly && (!i.sleeping || (i.activity ?? 0) > rec.at))
    if (!here) return null
    const up = here.find(i => i.session === session)
    if (up) return up.unnamed ? null : up
    const own = (i: Item): boolean => (pane ? i.pane === pane : sameDir(i.cwd, rec.cwd))
    return here.some(i => own(i) && !i.sleeping && i.agent === 'claude' && (!i.session || i.unnamed)) ? null : false
  }

  /** The moves whose start is watched. */
  const watched = new Set<string>()

  /** The move's start watched to its end, which is written down, however its launch goes off the board (#1582). */
  async function follow(move: string, session: string): Promise<void> {
    // A launch that a board before had is not known to be over: it gets the time a start has, from this look on.
    const over = Date.now() + knobMs('BOARD_DIALOG_WAIT_MS', DIALOG_WAIT_MS)
    let own = false
    let before: boolean | null = null
    for (;;) {
      const rec = readCommit(move)
      if (rec?.state !== 'starting') return
      const l = rec.launch ? d.launch(rec.launch) : null
      own ||= !!l
      const pane = l?.pane ?? rec.pane
      if (pane && pane !== rec.pane) saveCommit({ ...rec, pane })
      let up: Item | boolean | null = l?.state === 'done' || null
      if (!l || l.state === 'failed') {
        up = await seen(session, rec, pane)
        // Closed again before this board looked: what it wrote into its conversation is here, so it goes on here.
        if (up === false && rec.transcript) up = sizeOf(rec.transcript.file) > rec.transcript.size
        const now = up === null ? null : !!up
        // Twice the same: a tab just closed may still show its session, and herdr no agent in a pane for a moment.
        const said = now === before && (now || own || Date.now() > over)
        before = now
        if (!said) up = null
      }
      if (up !== null) {
        const { session: _session, pane: _pane, transcript: _transcript, ...now } = readCommit(move) ?? rec
        const cwd = now.cwd ?? (typeof up === 'object' ? up.cwd : undefined)
        return saveCommit(
          up
            ? { ...now, state: 'started', launch: '', ...(cwd && { cwd }) }
            : { ...now, state: 'not', why: 'its resume failed there' },
        )
      }
      await pause(l && l.state !== 'failed' ? 500 : 5000)
    }
  }

  function watch(move: string, session: string): void {
    if (watched.has(move)) return
    watched.add(move)
    void follow(move, session)
      .catch((err: unknown) =>
        d.log(`move: how the start of ${session} ended could not be written down: ${messageOf(err)}`),
      )
      .finally(() => watched.delete(move))
  }

  async function commitNow(raw: unknown, move?: string): Promise<MoveInCommit> {
    const p = packOf(raw)
    if ('ok' in p) return p
    const profile = profileOf(p)
    if ('ok' in profile) return profile
    const missing = p.files.filter(f => !blobs.has(f.sha256))
    if (missing.length) return refuse('files', `${missing.length} of its files did not arrive`)
    // One move at a time in a checkout, from its clone to its resume.
    return oneAtATime(p.folder.address, () => commitIn(p, profile, move))
  }

  return {
    async check(raw) {
      const p = packOf(raw)
      if ('ok' in p) return p
      const profile = profileOf(p)
      if ('ok' in profile) return profile
      const folder = await lookFolder(p)
      if (!folder.ok) return folder
      blobs.sweep(BLOBS_KEPT_MS)
      const missing = [...new Set(p.files.map(f => f.sha256))].filter(sha => !blobs.has(sha))
      return { ok: true, cwd: folder.cwd, missing, ids: true, once: true, ends: true }
    },

    put: (sha, body) => blobs.put(sha, body, MAX_PACK_FILE_BYTES),

    async commit(raw, move) {
      if (!move) return commitNow(raw)
      if (!MOVE_ID.test(move)) return refuse('pack', "the move's id does not check out")
      const running = commits.get(move)
      if (running) return running
      // Asked about before it came, and told that it never would: the source has its session back.
      if (readCommit(move)) return refuse('launch', 'this move was called off')
      const run = (async () => {
        const r = await commitNow(raw, move).catch((err: unknown) => refuse('launch', messageOf(err)))
        if (!r.ok) saveCommit({ move, state: 'not', why: r.why })
        return r
      })().finally(() => commits.delete(move))
      commits.set(move, run)
      return run
    },

    async outcome(move, session) {
      if (!MOVE_ID.test(move)) return { ok: false, why: "the move's id does not check out" }
      await commits.get(move)?.catch(() => {})
      const rec = readCommit(move)
      if (!rec) {
        const why = 'it did not start there'
        saveCommit({ move, state: 'not', why })
        return { ok: true, started: false, why }
      }
      if (rec.state === 'not') return { ok: true, started: false, why: rec.why ?? '' }
      if (rec.state === 'started' || (rec.launch && d.launch(rec.launch)))
        return { ok: true, started: true, cwd: rec.cwd ?? '', launch: rec.launch ?? '', notes: rec.notes ?? [] }
      // Its launch is gone, and how it ended is not written down yet. A record of a board before names no session.
      watch(move, session)
      return { ok: false, why: 'how its start there ended is not known' }
    },

    settle(raw, move, cancelled = []) {
      if (move !== undefined && !MOVE_ID.test(move)) return refuse('pack', "the move's id does not check out")
      const p = packOf(raw)
      if ('ok' in p) return p
      const rec = move === undefined ? null : readCommit(move)
      const settled = new Set(rec?.settled)
      let failed = ''
      for (const e of p.entries) {
        if (settled.has(e.id)) continue
        try {
          restoreEntry({ ...e, key: p.session, ...(p.name && { name: p.name }) })
          settled.add(e.id)
        } catch (err) {
          failed = messageOf(err)
          d.log(`move: an entry of ${p.session} was not put back: ${failed}`)
        }
      }
      for (const id of cancelled) if (getEntry(id)?.key === p.session) removeEntry(id)
      for (const f of p.files) blobs.drop(f.sha256)
      if (move !== undefined) {
        // shortcut: a board that stops between the entries and this line puts in once more one that fires
        // before it is asked again; write each down on its own if that turns up.
        saveCommit({ ...(rec ?? { move, state: 'started' }), settled: [...settled] })
        if (failed) return refuse('entries', `not all of its schedule entries could be put in: ${failed}`)
      }
      return { ok: true, entries: settled.size }
    },

    launchState: id => d.launch(id)?.state ?? null,
  }
}

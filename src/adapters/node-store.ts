// Both sides' records of the node link. On a master (#499, docs/design/nodes 7.1), per device in
// `<state>/nodes/<id>/`: `token` (0600; the master is the client, so it holds the token the node
// gave it), the ssh link's `link-key`, the link's ssh pid record, the offline copy, what was sent of
// each profile's bundle, and `uplink-seen.json` (0600, #508), the results of the last calls the
// device's sessions made. Never logged, never printed.
//
// On a node, the masters it answers to (#498, docs/design/nodes 7.2): `<state>/node/masters.json`, mode
// 0600, a list of { id, name, tokenHash, pairedAt, seenAt, via }. A list from its first version,
// with one entry in stage 1, so a second master is no migration (21.3).
//
// masters.json is written only when a master is added or forgotten or its board URL changes (#1232).
// When a master was last seen goes to `masters-seen.json` beside it, a file whose loss costs nothing;
// the `seenAt` in masters.json is the one an older board wrote. Each write puts the new list in
// `masters.json.good` first, and a list the file holds that the copy does not (the install step's, a
// hand's) is copied at its first read. What a crash left of the board's own write (zeros, half of the
// copy's text, lostWrite) is set aside as `masters.json.damaged-<time>` and the copy is put back in its
// place, with one log line. Anything else that does not read as masters is a hand edit with a slip in it
// (#1416), and the copy may still name the master it took out: nothing is put back, every master is
// refused and its streams end until the file is fixed (but a comma left before a bracket, the usual
// slip, is read as it is meant). There, and with no copy that reads, it throws (mastersDamaged):
// `board node` and `board doctor` say so on the node, and the door's hello tells the master, which
// shows it on the device.
//
// A master's token is 32 random bytes, base64url, handed out once by add(); only its SHA-256 is
// kept, as a phone's is (services/remote.ts), and hashes are compared in constant time. The file is
// changed under its lock (json-store.ts), so `board node token` and `board node forget` from a
// shell and the door in the board's process never lose each other's changes. A master forgotten
// from a shell ends its open streams too: while a stream watches, the file is read again every
// second (paced in tests), and only then.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { UPLINK_SEEN_MAX, type UplinkResult, uplinkResultOf } from '../core/node-uplink.ts'
import { DEVICE_ID, validMasterUrl } from '../core/nodes.ts'
import { hasUnprintable } from '../core/team.ts'
import { isValidCertPem } from './door-cert.ts'
import { isRecord, readJson, replaceFile, updateJson, withLock } from './json-store.ts'
import { pace } from './pacing.ts'
import { nodeDir, stateDir } from './paths.ts'

/** How a master came to this node: by `board node token` (stage 1); claim and install come later. */
export type MasterVia = 'hand' | 'claim' | 'install'

export interface MasterRecord {
  id: string
  /** What the owner called it, for `board node`. */
  name: string
  tokenHash: string
  pairedAt: number
  /**
   * When its token was last used, from masters-seen.json (written at most once a minute) or what an
   * older board wrote here; null before.
   */
  seenAt: number | null
  via: MasterVia
  /** The master's public board URL (#744), pushed over the link; absent when none. */
  boardUrl?: string
}

/** A master's name: trimmed, not empty, at most this long, nothing unprintable. */
export const MASTER_NAME_MAX = 64

export { nodeDir }

/** The node's relay dial private key (`<state>/node/relay-key`), known_hosts, and pid record (`relay-pid.json`). */
export const nodeRelayKeyPath = (dir = nodeDir()): string => join(dir, 'relay-key')
export const nodeRelayKnownHostsPath = (dir = nodeDir()): string => join(dir, 'relay-known-hosts')
export function nodeRelayKnownHostsReady(dir = nodeDir()): string {
  mkdirSync(dir, { recursive: true })
  return nodeRelayKnownHostsPath(dir)
}
export const nodeRelayPidFile = (dir = nodeDir()): string => join(dir, 'relay-pid.json')

const VIAS: ReadonlySet<unknown> = new Set(['hand', 'claim', 'install'])
const isMaster = (m: unknown): m is MasterRecord =>
  isRecord(m) &&
  typeof m.id === 'string' &&
  typeof m.name === 'string' &&
  typeof m.tokenHash === 'string' &&
  /^[0-9a-f]{64}$/.test(m.tokenHash) &&
  typeof m.pairedAt === 'number' &&
  (m.seenAt === null || typeof m.seenAt === 'number') &&
  VIAS.has(m.via) &&
  (m.boardUrl === undefined || typeof m.boardUrl === 'string')
const isMasters = (v: unknown): v is MasterRecord[] => Array.isArray(v) && v.every(isMaster)
/** masters-seen.json: when each master was last seen, by its id. */
const isTimes = (v: unknown): v is Record<string, number> =>
  isRecord(v) && Object.values(v).every(n => typeof n === 'number' && Number.isFinite(n))

/** The start of the name a masters.json that did not read is set aside under, its time after it (#1232). */
export const MASTERS_DAMAGED = 'masters.json.damaged-'
const DAMAGED = 'EMASTERS'
/** Whether `err` is a masters.json that does not read as masters and is not put back from its good copy (#1232). */
export const mastersDamaged = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === DAMAGED

/**
 * A list of masters, or null when `text` is not one; a BOM a Windows editor put first is no damage, nor
 * is the comma a hand leaves before a bracket when it takes the last master out (#1416).
 */
function parsedMasters(text: string): MasterRecord[] | null {
  const plain = text.replace(/^\uFEFF/, '')
  for (const json of [plain, plain.replace(/,(\s*[\]}])/g, '$1')])
    try {
      const value: unknown = JSON.parse(json)
      return isMasters(value) ? value : null
    } catch {}
  return null
}

/** The board writes masters.json right after its good copy: one written later than this was written by another. */
const OWN_WRITE_MS = 10_000

/**
 * The text of `file`'s good copy when `file`, which does not read as masters, is what a crash left of the
 * board's own write of that text: zeros where its data was lost, or its start alone. Null for anything
 * else, a hand edit above all (#1416): the copy may name a master that edit took out. A start that ends
 * between two masters is a hand's too: the rest of the list was cut out, not lost.
 */
function lostWrite(file: string): string | null {
  try {
    const good = readFileSync(`${file}.good`)
    const text = good.toString('utf8')
    if (!parsedMasters(text) || statSync(file).mtimeMs - statSync(`${file}.good`).mtimeMs > OWN_WRITE_MS) return null
    const left = readFileSync(file)
    if (left.includes(0)) return left.every((byte, i) => byte === 0 || byte === good[i]) ? text : null
    const start = good.subarray(0, left.length).equals(left) && !/\}[\s,]*$/.test(left.toString('utf8'))
    return start ? text : null
  } catch {
    return null
  }
}

/** A file's text; null when there is none. Throws when it is there but cannot be read (EMFILE, EACCES). */
function textOf(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return null
    throw err
  }
}

/** The node's masters.json as `board doctor` tells it (#1232). */
export interface MastersFileState {
  file: string
  /** false: it is there and does not read as a list of masters. */
  reads: boolean
  /** It does not read, and the board puts masters.json.good back in its place (lostWrite). */
  heals: boolean
  /** The damaged files set aside (MASTERS_DAMAGED), oldest first. */
  damaged: string[]
}

/** masters.json in `dir` as it is now, read only; null when there is no masters.json and nothing set aside. */
export function mastersFileState(dir = nodeDir()): MastersFileState | null {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const file = join(dir, 'masters.json')
  const damaged = names
    .filter(n => n.startsWith(MASTERS_DAMAGED))
    .sort()
    .map(n => join(dir, n))
  const there = names.includes('masters.json')
  if (!there && !damaged.length) return null
  let reads = !there
  try {
    reads ||= parsedMasters(readFileSync(file, 'utf8')) !== null
  } catch {}
  return { file, reads, heals: !reads && lostWrite(file) !== null, damaged }
}

/** A name as given, or null when it will not do. */
export function masterName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  return name && name.length <= MASTER_NAME_MAX && !hasUnprintable(name) ? name : null
}

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

/** Whether two SHA-256 hashes in hex are the same, in time that does not depend on where they differ. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y)
}

export interface NodeStore {
  /**
   * The masters, as the file has them now, each with when it was last seen; throws when it is there
   * but cannot be read, or does not read as masters and is not put back from its good copy (mastersDamaged).
   */
  list(): MasterRecord[]
  /** Adds a master; its token is in the answer and nowhere else. */
  add(name: string, via: MasterVia): { master: MasterRecord; token: string }
  /** The master a token is, or null; throws, as list() does, when the file cannot be read. */
  verify(token: string): MasterRecord | null
  /** Forgets a master: its token stops working at once, its open streams end. False: no such master. */
  forget(id: string): boolean
  /**
   * Updates the master's public board URL (#744); null clears it. Returns true when the stored
   * record changed, false when unchanged, unknown master, or invalid URL.
   */
  setBoardUrl(id: string, url: string | null): boolean
  /** Calls `gone` once the master is forgotten, by this process or another; returns the unwatch. */
  watch(id: string, gone: () => void): () => void
}

export interface NodeStoreOptions {
  /** The folder masters.json is in (nodeDir()). */
  dir?: string
  now?: () => number
  /** How often a watched file is read again (1 s, paced in tests). */
  pollMs?: number
  /** Where the line about a masters.json put back from its good copy goes (the board's log; stderr). */
  log?: (line: string) => void
}

export function createNodeStore({
  dir = nodeDir(),
  now = Date.now,
  pollMs = 1000,
  log = line => console.error(line),
}: NodeStoreOptions = {}): NodeStore {
  const file = join(dir, 'masters.json')
  const goodFile = `${file}.good`
  const seenFile = join(dir, 'masters-seen.json')
  const seen = new Map<string, number>()
  /** The text the last good copy was last found to hold: a read of the same text checks nothing. */
  let kept: string | null = null
  const watchers = new Map<string, Set<() => void>>()
  let timer: ReturnType<typeof setInterval> | undefined

  /**
   * The masters; none while there is no file. A file that cannot be read for a moment (EMFILE,
   * EACCES) is no revocation: it throws, so the door answers 500 and not 401, no stream ends, and
   * nothing writes over it. One a crash cut short is put back from its good copy (restore); any
   * other that does not read as masters throws the same way.
   */
  function read(): MasterRecord[] {
    const text = textOf(file)
    if (text === null) return []
    const masters = parsedMasters(text)
    if (masters) {
      keepGood(text)
      return masters
    }
    // With nothing to put back, nothing takes the lock (the hello asks unauthenticated).
    if (lostWrite(file) === null) throw damaged()
    return withLock(file, restore)
  }
  function damaged(): Error {
    return Object.assign(
      new Error(`masters.json is not a list of masters: every master is refused until you fix or remove it (${file})`),
      { code: DAMAGED },
    )
  }
  /**
   * Under masters.json's lock: the list as the file has it now or, when it does not read as masters,
   * its good copy put back in its place, the damaged file set aside and one line logged. Throws
   * (mastersDamaged) when it is not a write a crash cut short: nothing is written over the file.
   */
  function restore(): MasterRecord[] {
    const text = textOf(file)
    if (text === null) return []
    const masters = parsedMasters(text)
    if (masters) return masters
    const good = lostWrite(file)
    const copy = good === null ? null : parsedMasters(good)
    if (good === null || !copy) throw damaged()
    // Copied aside, then replaced by a rename: masters.json is never missing, which would read as no
    // master at all (unclaimed), whatever fails on the way.
    const aside = join(dir, `${MASTERS_DAMAGED}${new Date(now()).toISOString().replace(/[:.]/g, '-')}`)
    copyFileSync(file, aside)
    replaceFile(file, good, undefined, 0o600)
    kept = good
    log(
      `node: masters.json did not read as masters; put back from masters.json.good, the damaged file kept as ${basename(aside)}`,
    )
    return copy
  }
  /**
   * The list masters.json holds copied to its good copy, when the copy holds another (the install
   * step's list, a hand's edit). Best effort: what fails is tried again at the next read.
   */
  function keepGood(text: string): void {
    // A copy lost since (deleted, or a disk that dropped it) is written again: one stat a read.
    if (text === kept && existsSync(goodFile)) return
    try {
      if (textOf(goodFile) !== text)
        withLock(file, () => {
          if (textOf(file) === text) replaceFile(goodFile, text, undefined, 0o600)
        })
      kept = text
    } catch {}
  }
  /** Changes the list under its lock; `change` returning undefined writes nothing. */
  function save(change: (masters: MasterRecord[]) => MasterRecord[] | undefined): void {
    mkdirSync(dir, { recursive: true })
    updateJson(
      file,
      masters => {
        // updateJson reads a file that does not parse as none: put back from its copy, or never written over.
        const next = change(masters ?? (existsSync(file) ? restore() : []))
        // The good copy first: a crash before the rename leaves masters.json as it was, one after it
        // leaves both with the new list. A forgotten master is never put back from an older copy.
        if (next !== undefined) {
          const text = JSON.stringify(next)
          replaceFile(goodFile, text, undefined, 0o600)
          kept = text
        }
        return next
      },
      isMasters,
      { mode: 0o600 },
    )
  }
  /**
   * The watchers are told only from a list that was read: a failed read ends no stream (null). A hand
   * edit with a slip in it (a good copy is there, read() did not put it back) ends every one: a master
   * it took out does not watch on until the file is fixed (#1416).
   */
  const readable = (): MasterRecord[] | null => {
    try {
      return read()
    } catch (err) {
      return mastersDamaged(err) && existsSync(goodFile) ? [] : null
    }
  }

  /** Tells the watchers of every master no longer in `masters`; the poll stops with the last one. */
  function ended(masters: readonly MasterRecord[]): void {
    const ids = new Set(masters.map(m => m.id))
    for (const [id, set] of watchers) {
      if (ids.has(id)) continue
      watchers.delete(id)
      for (const gone of set) gone()
    }
    if (!watchers.size && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  return {
    list() {
      const masters = read()
      const times = readJson(seenFile, isTimes) ?? {}
      return masters.map(m => {
        const at = Math.max(m.seenAt ?? 0, Object.hasOwn(times, m.id) ? (times[m.id] ?? 0) : 0, seen.get(m.id) ?? 0)
        return at > (m.seenAt ?? 0) ? { ...m, seenAt: at } : m
      })
    },
    add(name, via) {
      const token = randomBytes(32).toString('base64url')
      const master: MasterRecord = {
        id: randomBytes(6).toString('hex'),
        name,
        tokenHash: hashToken(token),
        pairedAt: now(),
        seenAt: null,
        via,
      }
      save(masters => [...masters, master])
      return { master, token }
    },
    verify(token) {
      const hash = hashToken(token)
      const masters = read()
      // Every entry compared, the first match kept: no early way out to time.
      let found: MasterRecord | null = null
      for (const m of masters) if (sameHash(m.tokenHash, hash) && !found) found = m
      if (!found) return null
      const id = found.id
      // When it was last seen goes to masters-seen.json at most once a minute, never to masters.json
      // (#1232): its loss costs nothing, so it is not waited on to the disk.
      const at = now()
      if (at - (seen.get(id) ?? 0) > 60_000) {
        seen.set(id, at)
        const ids = new Set(masters.map(m => m.id))
        // Bookkeeping: a disk that is full or read-only does not turn the master away.
        try {
          updateJson(
            seenFile,
            times => Object.fromEntries(Object.entries({ ...times, [id]: at }).filter(([k]) => ids.has(k))),
            isTimes,
            { mode: 0o600, sync: false },
          )
        } catch {}
      }
      return found
    },
    forget(id) {
      let found = false
      save(masters => {
        found = masters.some(m => m.id === id)
        return found ? masters.filter(m => m.id !== id) : undefined
      })
      if (found) ended(read())
      return found
    },
    setBoardUrl(id, url) {
      const next = url === null ? undefined : validMasterUrl(url)
      if (url !== null && next === null) return false
      const normalized: string | undefined = next ?? undefined
      let changed = false
      save(masters => {
        const idx = masters.findIndex(m => m.id === id)
        if (idx < 0) return undefined
        const cur = masters[idx]
        if (!cur || (cur.boardUrl ?? undefined) === normalized) return undefined
        changed = true
        return masters.map(m => {
          if (m.id !== id) return m
          if (normalized === undefined) {
            const { boardUrl: _, ...rest } = m
            return rest
          }
          return { ...m, boardUrl: normalized }
        })
      })
      return changed
    },
    watch(id, gone) {
      const set = watchers.get(id) ?? new Set()
      watchers.set(id, set)
      set.add(gone)
      timer ??= setInterval(() => {
        const masters = readable()
        if (masters) ended(masters)
      }, pollMs * pace())
      return () => {
        set.delete(gone)
        if (!set.size && watchers.get(id) === set) watchers.delete(id)
        if (!watchers.size && timer) {
          clearInterval(timer)
          timer = undefined
        }
      }
    },
  }
}

/** The master's folder for its devices in the board's state folder. */
export const nodesDir = (): string => join(stateDir(), 'nodes')

/**
 * The master's relay keys (#511): `master` (local unix socket forwarding) and `enrol`
 * (forced-command script to add/remove NAT node keys), under `<nodes>/relay/`, private to the
 * user; their `.pub` files live beside them.
 */
export const relayKeyPath = (kind: 'master' | 'enrol', dir = nodesDir()): string => join(dir, 'relay', `${kind}-key`)

/** Deletes the master's relay keys (`master-key`, `enrol-key` and their `.pub` halves). */
export function dropRelayCredentials(dir = nodesDir()): void {
  const folder = join(dir, 'relay')
  for (const name of ['master-key', 'master-key.pub', 'enrol-key', 'enrol-key.pub'])
    rmSync(join(folder, name), { force: true })
}

/** A token as a node hands it out (32 random bytes, base64url; add() above), with room for a longer one. */
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/
export const isNodeToken = (v: string): boolean => TOKEN.test(v)

export interface DeviceStore {
  /** The device's own folder, `<nodes>/<id>`. Throws on an id that is not one, so no path leaves the folder. */
  dir(id: string): string
  /** The token the node gave this master, or null: none stored, unreadable, or not a token. */
  token(id: string): string | null
  /** Stores the device's token, mode 0600, whole or not at all. Throws on one that is not a token, without it in the message. */
  setToken(id: string, token: string): void
  /** The ssh link's private key, made by `board nodes key`; its public half beside it with `.pub`. */
  keyPath(id: string): string
  /** The master's relay private key (`<nodes>/relay/<kind>-key`). */
  relayKeyPath(kind: 'master' | 'enrol'): string
  /** The pid record of the device's link ssh (adapters/ssh.ts PidRecord). */
  pidFile(id: string): string
  /** The device's pinned door certificate path (`<nodes>/<id>/door-cert.pem`). */
  certPath(id: string): string
  /** The device's pinned door certificate PEM, or null when missing, unreadable, or invalid. */
  cert(id: string): string | null
  /** Stores the device's pinned door certificate PEM, mode 0600, whole or not at all. */
  setCert(id: string, pem: string): void
  /**
   * The device's offline copy (`snapshot.json`, #500): when its last payload came and its part of
   * the master's payload as checked then (core/node-items.ts). null: none, unreadable, or not one.
   */
  snapshot(id: string): DeviceSnapshot | null
  /** Writes the offline copy, mode 0600, whole or not at all. */
  setSnapshot(id: string, snapshot: DeviceSnapshot): void
  /**
   * What was sent of each profile's bundle (`bundle.json`, #506): read again through
   * services/nodes/bundle-sync.ts, never trusted. null: none, unreadable, or no JSON object.
   */
  bundle(id: string): Record<string, unknown> | null
  /** Writes the bundle record, mode 0600, whole or not at all. */
  setBundle(id: string, value: Record<string, unknown>): void
  /**
   * The result the master gave a call of the device's sessions before (#508, `uplink-seen.json`),
   * or null: a call seen again is answered with it and not run again.
   */
  seenCall(id: string, call: string): UplinkResult | null
  /** Remembers a call's result, the last UPLINK_SEEN_MAX calls of the device; mode 0600. */
  rememberCall(id: string, call: string, result: UplinkResult): void
  /**
   * The device's revocation (#510, `revoke.json`): when, whether the node's sessions are to sleep,
   * and `told`: null while the node is still to be told, true once it answered `leave`, false when
   * the owner dropped the credentials without telling it. null: never revoked, or unreadable.
   */
  revocation(id: string): Revocation | null
  setRevocation(id: string, value: Revocation): void
  /** Since when the device is behind this board's commit (#1454, `behind.json`); null: it is not, or unreadable. */
  behind(id: string): DeviceBehind | null
  /** Keeps it, or forgets it (null). */
  setBehind(id: string, value: DeviceBehind | null): void
  /** An update of the device asked for while a call or a move held it (#1024, `asked.json`); null: none, or unreadable. */
  asked(id: string): DeviceAsk | null
  /** Keeps it, or forgets it (null). */
  setAsked(id: string, value: DeviceAsk | null): void
  /** Deletes the device's token and its link key with the public half: nothing of it opens the node any more. */
  dropCredentials(id: string): void
}

/** A stretch a device is behind this board's commit, whether the owner was told of it, and when it was last looked at. */
export interface DeviceBehind {
  since: number
  told: boolean
  seen: number
}

const isBehind = (v: unknown): v is DeviceBehind =>
  isRecord(v) && typeof v.since === 'number' && typeof v.told === 'boolean' && typeof v.seen === 'number'

/** An update asked for, to go once what holds it is over: who asked, in the log's words. */
export interface DeviceAsk {
  by?: string
}

const isAsk = (v: unknown): v is DeviceAsk => isRecord(v) && (v.by === undefined || typeof v.by === 'string')

/** A device's revocation as `revoke.json` keeps it. */
export interface Revocation {
  at: number
  sleep: boolean
  told: boolean | null
}

const isRevocation = (v: unknown): v is Revocation =>
  isRecord(v) &&
  typeof v.at === 'number' &&
  typeof v.sleep === 'boolean' &&
  (v.told === null || typeof v.told === 'boolean')

/** The offline copy of a device: `part` is read again through core/node-items.ts nodePart, never trusted. */
export interface DeviceSnapshot {
  at: number
  part: unknown
}

export function createDeviceStore({ dir = nodesDir() }: { dir?: string } = {}): DeviceStore {
  const folder = (id: string): string => {
    if (!DEVICE_ID.test(id)) throw new Error(`not a device id: ${JSON.stringify(id)}`)
    return join(dir, id)
  }
  return {
    dir: folder,
    token(id) {
      try {
        const token = readFileSync(join(folder(id), 'token'), 'utf8').trim()
        return isNodeToken(token) ? token : null
      } catch {
        return null
      }
    },
    setToken(id, token) {
      if (!isNodeToken(token))
        throw new Error('not a token: a node prints one line of 32 or more letters, digits, - and _')
      const at = folder(id)
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'token'), `${token}\n`, undefined, 0o600)
    },
    keyPath: id => join(folder(id), 'link-key'),
    relayKeyPath: kind => relayKeyPath(kind, dir),
    pidFile: id => join(folder(id), 'ssh-pid.json'),
    certPath: id => join(folder(id), 'door-cert.pem'),
    cert(id) {
      try {
        const pem = readFileSync(join(folder(id), 'door-cert.pem'), 'utf8').trim()
        return isValidCertPem(pem) ? `${pem}\n` : null
      } catch {
        return null
      }
    },
    setCert(id, pem) {
      if (!isValidCertPem(pem)) throw new Error('not a valid X.509 certificate')
      const at = folder(id)
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'door-cert.pem'), `${pem.trim()}\n`, undefined, 0o600)
    },
    snapshot(id) {
      try {
        const value: unknown = JSON.parse(readFileSync(join(folder(id), 'snapshot.json'), 'utf8'))
        return isRecord(value) && typeof value.at === 'number' && Number.isFinite(value.at)
          ? { at: value.at, part: value.part }
          : null
      } catch {
        return null
      }
    },
    setSnapshot(id, snapshot) {
      const at = folder(id)
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'snapshot.json'), JSON.stringify(snapshot), undefined, 0o600)
    },
    bundle(id) {
      try {
        const value: unknown = JSON.parse(readFileSync(join(folder(id), 'bundle.json'), 'utf8'))
        return isRecord(value) ? value : null
      } catch {
        return null
      }
    },
    setBundle(id, value) {
      const at = folder(id)
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'bundle.json'), JSON.stringify(value, null, 2), undefined, 0o600)
    },
    seenCall(id, call) {
      return seenCalls(join(folder(id), 'uplink-seen.json')).find(s => s.id === call)?.result ?? null
    },
    rememberCall(id, call, result) {
      const at = folder(id)
      const file = join(at, 'uplink-seen.json')
      const kept = [...seenCalls(file).filter(s => s.id !== call), { id: call, result }].slice(-UPLINK_SEEN_MAX)
      mkdirSync(at, { recursive: true })
      replaceFile(file, JSON.stringify({ calls: kept }), undefined, 0o600)
    },
    revocation: id => readJson(join(folder(id), 'revoke.json'), isRevocation),
    setRevocation(id, value) {
      const at = folder(id)
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'revoke.json'), JSON.stringify(value), undefined, 0o600)
    },
    behind: id => readJson(join(folder(id), 'behind.json'), isBehind),
    setBehind(id, value) {
      const at = folder(id)
      if (!value) return rmSync(join(at, 'behind.json'), { force: true })
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'behind.json'), JSON.stringify(value), undefined, 0o600)
    },
    asked: id => readJson(join(folder(id), 'asked.json'), isAsk),
    setAsked(id, value) {
      const at = folder(id)
      if (!value) return rmSync(join(at, 'asked.json'), { force: true })
      mkdirSync(at, { recursive: true })
      replaceFile(join(at, 'asked.json'), JSON.stringify(value), undefined, 0o600)
    },
    dropCredentials(id) {
      const at = folder(id)
      for (const name of ['token', 'link-key', 'link-key.pub', 'door-cert.pem']) rmSync(join(at, name), { force: true })
    },
  }
}

/** The calls a device's ledger holds, oldest first; none when it is missing or not one. */
function seenCalls(file: string): { id: string; result: UplinkResult }[] {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isRecord(value) || !Array.isArray(value.calls)) return []
    return value.calls.flatMap(c => {
      const result = isRecord(c) && typeof c.id === 'string' ? uplinkResultOf(c.result) : null
      return result ? [{ id: c.id as string, result }] : []
    })
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- the lanes the panel last saw (#510)

const isWords = (v: unknown): v is string[] => Array.isArray(v) && v.every(s => typeof s === 'string')

/**
 * The board's lanes when Settings, Devices last saved which of them may leave this computer
 * (`<nodes>/lanes-seen.json`, design 12): a lane not among them came since, and the panel shows
 * it unticked and new. null: never saved, or unreadable.
 */
export function readLanesSeen(dir = nodesDir()): string[] | null {
  return readJson(join(dir, 'lanes-seen.json'), isWords)
}

/** Keeps the board's lanes as they were when the panel saved its list. */
export function writeLanesSeen(ids: readonly string[], dir = nodesDir()): void {
  mkdirSync(dir, { recursive: true })
  replaceFile(join(dir, 'lanes-seen.json'), `${JSON.stringify(ids)}\n`)
}

// Setting up the server's web server, as a plan: which case Look's facts make (the server-setup
// spec's "Choosing the case"), the steps that set it up with what each touches, checks and undoes,
// the record the run leaves on the server and whose it is (the tunnel's user and socket, call 30),
// the Undo of a record, and the facts for "Do it myself" without Look. Step 1's parts the server
// lacks (the tunnel user, the socket's folder, the keys file, sshd's fence) are Apply's first steps
// when the board has its key to put in place (the simple-setup spec's "Step 1 by the board"). Every
// command is written as the owner would paste it, `sudo` in front of what needs root and their
// values one shell word each; the board's run (core/server-script.ts) runs the same lines as root.
// Pure, with no node: import: the page renders "Do it myself" from it.
import { t } from './lang.ts'
import type { Container, Holder, Port, ServerFacts, ServerPort } from './server-facts.ts'
import { fenceDiff, fenceWanted } from './server-look.ts'
import { isContainerId, isPlainPath, shQuote } from './server-shell.ts'
import {
  type Acme,
  ARGS_LABEL,
  BLOCK_END,
  boardCaddyfile,
  CADDY_IMAGE,
  CHECK_PATH,
  caddyRunArgs,
  DOCKER_FILES,
  DOCKER_PACKAGES,
  dockerInstall,
  FENCE_FILE,
  fenceBlock,
  fenceFile,
  GID_LABEL,
  KEYS_DIR,
  markedBlock,
  type Names,
  namesOf,
  nginxFile,
  type OwnCaddy,
  PORT_3A,
  PORT_4,
  PORT_4B_CHECK,
  ROLE_LABEL,
  SOCAT_IMAGE,
  SSHD_CONFIG,
  SSHD_DIR,
  siteFile,
  socatRunArgs,
  TUNNEL_NAMES,
  USER_COMMENT,
} from './server-texts.ts'
import { fieldProblem, type TunnelField } from './tunnel.ts'
import { keysFile, keysLine, SSHD_RELOAD, socketFolder } from './tunnel-snippets.ts'

export type SetupCase = '1' | '1b' | '2' | '3a' | '3b' | '4a' | '4b'
/**
 * Why the board does not set up the server by itself ("Do it myself"). Beyond the spec's list:
 * `portTaken` (8443, 8480 or 8481, which the case needs, held by another program), `folder`
 * (the socket's folder not found: step 1 not done), `tunnelUser` (the tunnel's user is a login
 * of the owner's, which sshd's fence would lock out: ownersLogin), `tunnelGroup` (no tunnel
 * user, but a group of its name left, which keeps useradd from making it) and `otherBoard` (the
 * other setup's own Caddy, the tunnel's or the server mode's, holds a port the case needs: the two
 * share a web server only when it is the owner's).
 */
export type Manual =
  | 'os'
  | 'selinux'
  | 'podman'
  | 'rootless'
  | 'userns'
  | 'requiretty'
  | 'noSystemd'
  | 'dockerConflicts'
  | 'caddyJson'
  | 'caddyResume'
  | 'adminOff'
  | 'autoHttpsOff'
  | 'adaptFails'
  | 'caddyBaked'
  | 'caddy1'
  | 'twoConfigs'
  | 'bridge'
  | 'macvlan'
  | 'domainServed'
  | 'split'
  | 'other80'
  | 'otherSetup'
  | 'interrupted'
  | 'portTaken'
  | 'folder'
  | 'tunnelUser'
  | 'tunnelGroup'
  | 'otherBoard'

/**
 * A setup is one tunnel's: its user and its socket. Or the board's own on this server (`server`,
 * the server mode): the socket is the board's login listener's, `user` the board's own user, who
 * owns the socket's folder; there is no tunnel user, keys file or sshd fence then.
 */
export interface Pair {
  user: string
  socket: string
  server?: true
}
/**
 * What the panel wants: the pair, the domain, the public port (null: 443), the board's public key
 * and, in tests only, a CA. With the key, Apply makes what step 1 lacks on the server (the tunnel
 * user, the socket's folder, the keys file, sshd's fence); without it, step 1 is the owner's.
 */
export interface Wanted extends Pair {
  domain: string
  publicPort: number | null
  publicKey?: string
  acme?: Acme
}
/** Step 1's parts Apply makes (keys: `make` a file that is not there, `write` the board's line over one that is). */
export interface StepOneNeeds {
  user: boolean
  folder: boolean
  keys: 'make' | 'write' | null
  fence: boolean
}
/** A text of the panel: its key in the dictionaries and its values. */
export interface Text {
  key: string
  params?: Record<string, string>
}
export type Choice = { case: SetupCase; why: Text } | { case: null; why: Manual[] }
/** What a step adds, changes or removes, as the plan lists it. */
export interface Touch {
  kind:
    | 'file'
    | 'line'
    | 'block'
    | 'backup'
    | 'container'
    | 'volume'
    | 'image'
    | 'package'
    | 'group'
    | 'reload'
    | 'network'
    | 'user'
    | 'folder'
  what: string
}
/**
 * One thing of the board's on the server, with what Undo needs to remove it. Step 1's parts are
 * here only when the board made them: the tunnel user, the socket's folder, the keys file (`dir`:
 * and its folder), sshd's fence (its file, or sshd_config holding its block).
 */
export type RecordItem =
  | { kind: 'file'; path: string; sha256: string }
  | { kind: 'line'; file: string; line: string }
  | { kind: 'block'; file: string; begin: string; end: string }
  | { kind: 'backup'; of: string; path: string }
  | { kind: 'group'; path: string; from: string; to: string }
  | { kind: 'container'; name: string; setup: string }
  | { kind: 'volume'; name: string }
  | { kind: 'image'; ref: string; before: boolean }
  | { kind: 'docker'; packages: string[]; files: string[] }
  | { kind: 'user'; name: string }
  | { kind: 'folder'; path: string }
  | { kind: 'keys'; path: string; dir: boolean }
  | { kind: 'fence'; path: string }
/** /etc/agent-board/setup.json: the board's setup on the server, written by its runs. */
export interface SetupRecord {
  v: 1
  id: string
  at: string
  state: 'running' | 'applied' | 'rolled-back' | 'rollback-failed'
  case: SetupCase
  pair: Pair
  domain: string
  publicPort: number | null
  address: string
  items: RecordItem[]
}
/**
 * One step. `skipIf`: commands that all succeed when what the step does is in place already (the
 * run skips it then). `check`: commands run after `commands`, as "Do it myself" shows them.
 * `record`: for Apply, what the step adds to the record (a file's hash, an image's "there before"
 * and a container's run are filled in by the run on the server); the first step's are the record's
 * items already there, carried over. For Undo, what the step takes off the record.
 */
export interface PlanStep {
  id: string
  title: Text
  why: Text
  skipIf: string[]
  commands: string[]
  check: string[]
  undo: string[]
  touches: Touch[]
  record: RecordItem[]
  timeoutS: number
}
export interface Plan {
  id: string
  kind: 'apply' | 'update' | 'undo' | 'nothing'
  case: SetupCase
  address: string
  publicPort: number | null
  relies: string[]
  steps: PlanStep[]
  undoTouches: Touch[]
  warnings: Text[]
  ticks: ('docker' | 'removeDocker' | 'removeEdited')[]
}

const CASES: readonly SetupCase[] = ['1', '1b', '2', '3a', '3b', '4a', '4b']
const STATES: ReadonlySet<unknown> = new Set(['running', 'applied', 'rolled-back', 'rollback-failed'])
/** Run and plan ids: they name files and labels on the server. */
const PLAIN_ID = /^[A-Za-z0-9._-]{1,64}$/
/** What Look could not know without the owner's server, in "Do it myself" without Look: `<your Caddyfile>`. */
const PLACEHOLDER = /^<[^<>\n]+>$/
/** The step that only lists commands for the owner: the run always skips it. */
const BY_HAND = ['true']
const BY_HAND_ID = 'by-hand'

/** Undo's last step, what the owner made by hand in step 1: theirs to run, never the run's (core/server-script.ts says it skipped). */
export const byHand = (s: PlanStep): boolean => s.id === BY_HAND_ID
/**
 * How many of their hosts are fetched before and after a reload, and how many characters of their
 * names at most: the names travel in the run, and the whole ssh line (the run in base64 among it)
 * must fit Windows' command line, 32,767 characters, for the biggest plan too (core/server-script.ts).
 */
const FETCH_MOST = 20
const FETCH_CHARS = 1500
/**
 * How long a step that fetches them may take: a host takes 10 s before it is given up, and after
 * the reload 2 s more and the second try; `both`: over http and https (nginx).
 */
const FETCH_S = FETCH_MOST * 22 + 40
const FETCH_BOTH_S = FETCH_MOST * 42 + 40

// ---------------------------------------------------------------------------------------------
// The record and whose it is

type Fields = Record<string, unknown>
const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v)
/** A string that can reach a script: no newline or NUL. */
const isLine = (v: unknown): v is string => typeof v === 'string' && !/[\n\r\0]/.test(v)
const isGroupName = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}\$?$/.test(v)
const isImageRef = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9._/:@-]{0,254}$/.test(v)
const isPackage = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9][a-z0-9.+-]{0,99}$/.test(v)
const isPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535
const strings = (v: unknown, ok: (x: unknown) => x is string): string[] | null =>
  Array.isArray(v) && v.every(ok) ? [...v] : null

/** One item of a record, when it names only what the board itself adds (its own names and paths, the pair's). */
function recordItem(v: unknown, pair: Pair): RecordItem | null {
  if (!isFields(v)) return null
  const folder = socketFolder(pair.socket)
  const n = namesOf(pair)
  // the server mode's board user is the installer's, and it has no keys file or fence
  if (pair.server && (v.kind === 'user' || v.kind === 'keys' || v.kind === 'fence')) return null
  switch (v.kind) {
    case 'user':
      return v.name === pair.user ? { kind: 'user', name: pair.user } : null
    case 'folder':
      return v.path === folder ? { kind: 'folder', path: folder } : null
    case 'keys':
      return v.path === keysFile(pair.user) && typeof v.dir === 'boolean'
        ? { kind: 'keys', path: keysFile(pair.user), dir: v.dir }
        : null
    case 'fence':
      return v.path === FENCE_FILE || v.path === SSHD_CONFIG ? { kind: 'fence', path: v.path } : null
    case 'file':
      return [n.caddyFile, n.siteFile, n.nginxFile].includes(v.path as string) &&
        typeof v.sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(v.sha256)
        ? { kind: 'file', path: v.path as string, sha256: v.sha256 }
        : null
    case 'line':
      return isLine(v.file) && isPlainPath(v.file) && v.line === n.importLine
        ? { kind: 'line', file: v.file, line: n.importLine }
        : null
    case 'block':
      return isLine(v.file) && isPlainPath(v.file) && v.begin === n.blockBegin && v.end === n.blockEnd
        ? { kind: 'block', file: v.file, begin: n.blockBegin, end: n.blockEnd }
        : null
    case 'backup':
      return isLine(v.of) &&
        isPlainPath(v.of) &&
        isLine(v.path) &&
        isPlainPath(v.path) &&
        v.path.startsWith(`${n.backups}/`)
        ? { kind: 'backup', of: v.of, path: v.path }
        : null
    case 'group':
      return v.path === folder && isGroupName(v.from) && isGroupName(v.to)
        ? { kind: 'group', path: folder, from: v.from, to: v.to }
        : null
    case 'container':
      return (v.name === n.caddyName || v.name === n.socketName) && isLine(v.setup)
        ? { kind: 'container', name: v.name, setup: v.setup }
        : null
    case 'volume':
      return n.volumes.includes(v.name as string) ? { kind: 'volume', name: v.name as string } : null
    case 'image':
      return isImageRef(v.ref) && typeof v.before === 'boolean' ? { kind: 'image', ref: v.ref, before: v.before } : null
    case 'docker': {
      const packages = strings(v.packages, isPackage)
      const files = strings(v.files, (x): x is string => DOCKER_FILES.includes(x as string))
      return packages && files ? { kind: 'docker', packages, files } : null
    }
    default:
      return null
  }
}

/** The record read back from the server: null for anything but the board's own (call 23). */
export function setupRecord(json: unknown): SetupRecord | null {
  if (!isFields(json) || json.v !== 1) return null
  const { id, at, state, pair, domain, publicPort, address, items } = json
  const c = json.case
  if (typeof id !== 'string' || !PLAIN_ID.test(id) || !isLine(at) || !STATES.has(state)) return null
  if (!CASES.includes(c as SetupCase)) return null
  if (!isFields(pair) || !isLine(pair.user) || pair.user === '' || !isLine(pair.socket) || !isPlainPath(pair.socket))
    return null
  if (pair.server !== undefined && pair.server !== true) return null
  if (!isLine(domain) || domain === '' || !isLine(address)) return null
  if (publicPort !== null && !isPort(publicPort)) return null
  // a pair or domain the panel would refuse was not written by a board
  if (wantedProblem({ user: pair.user, socket: pair.socket, domain, publicPort })) return null
  if (!Array.isArray(items)) return null
  const own: Pair = { user: pair.user, socket: pair.socket, ...(pair.server === true && { server: true }) }
  const read = items.map(i => recordItem(i, own))
  if (read.some(i => i === null)) return null
  return {
    v: 1,
    id,
    at,
    state: state as SetupRecord['state'],
    case: c as SetupCase,
    pair: own,
    domain,
    publicPort,
    address,
    items: read as RecordItem[],
  }
}

/**
 * What is wrong with what the panel wants, as the tunnel's settings are checked (core/tunnel.ts);
 * null when nothing is. Its values reach root's shell quoted, but also text their Caddy or nginx
 * loads as config (a site's address, `server_name`, the socket's path), where no quoting helps: a
 * `;`, a brace or a newline there is a directive of the board's in their proxy.
 */
export function wantedProblem(w: Wanted): string | null {
  const fields: [TunnelField, unknown][] = [
    ['user', w.user],
    ['socket', w.socket],
    ['domain', w.domain],
    ['publicPort', w.publicPort],
  ]
  for (const [field, value] of fields) {
    if (value === '') return t('tunnel.err.required', { field: t(`tunnel.field.${field}`) })
    const problem = fieldProblem(field, value)
    if (problem) return problem
  }
  // the board's key becomes a line of the tunnel user's keys file: one key, no options of its own
  if (w.publicKey !== undefined && !PUBLIC_KEY.test(w.publicKey)) return t('server.err.publicKey')
  // a test CA only (BOARD_SETUP_ACME_CA…): a URL and a file, one word each in the board's Caddyfile
  if (w.acme && !(/^https?:\/\/[^\s{}]+$/.test(w.acme.ca) && /^\/[\w./-]+$/.test(w.acme.root)))
    return 'The test CA is a URL and an absolute path'
  return null
}

/** One OpenSSH public key on one line: its type, its base64, a comment without control characters. */
const PUBLIC_KEY =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^\p{Cc}]+)?$/u

/** Refuses what the panel wants unless it checks out: nothing is planned or run from it then. */
function checkWanted(w: Wanted): void {
  const problem = wantedProblem(w)
  if (problem) throw new Error(problem)
}

/**
 * 'same': pair, domain and public port the panel's; 'update': the pair the same; 'other': another
 * pair (Call 30). With no public port wanted (the panel's before Test connection found one, a one
 * command copied then), the port is the one the record's case gives: the same when the record's
 * address is that case's for the domain (case 4's 8443 is not a move).
 */
export function whose(r: SetupRecord, w: Wanted): 'same' | 'update' | 'other' {
  if (r.pair.user !== w.user || r.pair.socket !== w.socket || !r.pair.server !== !w.server) return 'other'
  if (r.domain !== w.domain) return 'update'
  if (w.publicPort === null) return r.address === ADDRESS(w, r.case) ? 'same' : 'update'
  return (r.publicPort ?? 443) === w.publicPort ? 'same' : 'update'
}

/**
 * A record of a setup: any but a rolled-back run's, or one that left something of a setup. A
 * rolled-back run can leave only Docker it installed (kept, call 20) or an image that was there
 * before: not a setup, so the case comes from what holds the ports again (and the record's Docker
 * is carried on).
 */
const holdsSetup = (r: SetupRecord): boolean =>
  r.state !== 'rolled-back' || r.items.some(i => i.kind !== 'docker' && !(i.kind === 'image' && i.before))

/** What identifies an item: a newer one with the same key replaces an older one. */
function itemKey(i: RecordItem): string {
  switch (i.kind) {
    case 'file':
      return `file ${i.path}`
    case 'line':
      return `line ${i.file}`
    case 'block':
      return `block ${i.file}`
    case 'backup':
      return `backup ${i.path}`
    case 'group':
      return `group ${i.path}`
    case 'container':
      return `container ${i.name}`
    case 'volume':
      return `volume ${i.name}`
    case 'image':
      return `image ${i.ref}`
    case 'docker':
      return 'docker'
    case 'user':
      return `user ${i.name}`
    case 'folder':
    case 'keys':
    case 'fence':
      return `${i.kind} ${i.path}`
  }
}

/** A record's items, each once: the newest of each, an image "there before" only if every run found it so. */
function dedupe(items: readonly RecordItem[]): RecordItem[] {
  const out = new Map<string, RecordItem>()
  for (const i of items) {
    const key = itemKey(i)
    const was = out.get(key)
    if (was) out.delete(key)
    if (i.kind === 'image' && was?.kind === 'image') out.set(key, { ...i, before: i.before && was.before })
    else if (i.kind === 'docker' && was) out.set(key, was)
    else out.set(key, i)
  }
  return [...out.values()]
}

// ---------------------------------------------------------------------------------------------
// Choosing the case

const manual = (why: Manual[]): { case: null; why: Manual[] } => ({ case: null, why })
const bare = (name: string): string => name.replace(/^\//, '')

function containerOf(f: ServerFacts, id: string): Container | undefined {
  return f.docker?.containers.find(c => c.id === id)
}
/** The board's own container by name and label, when Look listed it. */
function ownContainer(f: ServerFacts, name: string, role: string): Container | undefined {
  return f.docker?.containers.find(c => bare(c.name) === name && c.labels[ROLE_LABEL] === role)
}
/** A container's role label, when it is a board's (core/server-texts.ts Names). */
const roleOf = (f: ServerFacts, h: Holder): string | undefined =>
  h.kind === 'container' ? containerOf(f, h.id)?.labels[ROLE_LABEL] : undefined
const isMine = (n: Names, role: string | undefined): boolean => role === n.caddyRole || role === n.socketRole
/** This setup's own container (the tunnel's, or the server mode's), by its role. */
const isOurs = (f: ServerFacts, n: Names, h: Holder): boolean => isMine(n, roleOf(f, h))
/** The other setup's: a board's container that is not this setup's (the tunnel's to the server mode, and back). */
function isTheOthers(f: ServerFacts, n: Names, h: Holder): boolean {
  const role = roleOf(f, h)
  return role !== undefined && !isMine(n, role)
}
const FREE: Holder = { kind: 'free' }
const isFree = (h: Holder): boolean => h.kind === 'free'
/** A port's holder, the server mode's own 3b port among them (free where Look did not watch it). */
const holderAt = (f: ServerFacts, port: ServerPort): Holder => (port === 8482 ? (f.ports[8482] ?? FREE) : f.ports[port])

function isCaddy(f: ServerFacts, h: Holder): boolean {
  if (h.kind === 'unit' || h.kind === 'process') return h.program === 'caddy'
  if (h.kind !== 'container') return false
  if (h.program === 'caddy' || (f.caddy?.where === 'container' && f.caddy.container === h.id)) return true
  return /(^|\/)caddy([:@]|$)/.test(containerOf(f, h.id)?.image ?? '')
}

/** What every run needs on the server, by the names Look's `@@missing` lines give (runuser: case 2's alone; gzip: the packed run). */
const RUN_TOOLS = ['flock', 'setsid', 'timeout', 'sha256sum', 'ss', 'gzip']

/**
 * What step 1 lacks on the server, which Apply makes first: null when the board makes none of it
 * (no key of its own to put in place, or a Look that did not read step 1's parts). A part that is
 * there, made by hand or by an earlier Apply, is used as it is: a fence in force, a folder, a user,
 * a keys file holding the board's line alone. In the server mode, the socket's folder alone, for
 * the board's user (the installer's).
 */
export function stepOneNeeds(f: ServerFacts, w: Wanted): StepOneNeeds | null {
  if (w.server) return { user: false, folder: f.folder === null, keys: null, fence: false }
  const s = f.stepOne
  if (!s || w.publicKey === undefined) return null
  return {
    user: s.user === null,
    folder: f.folder === null,
    keys: s.keys === 'none' ? 'make' : s.keys === 'other' ? 'write' : null,
    fence: fenceDiff(f.fence, w.user).length > 0,
  }
}

/** A shell no one logs in with. */
const NO_LOGIN = /(^|\/)(nologin|false)$/

/**
 * The tunnel's user is a login of the owner's, not one for the tunnel: there already, not made by
 * the board (its comment), and root, a person's (uid 1000 and up), the admin's own, or one with a
 * shell to log in with (passwd's empty one is /bin/sh). sshd's fence and the board's keys file
 * would lock it out, so the board does not take it: the owner picks another tunnel user.
 */
export function ownersLogin(f: ServerFacts): boolean {
  const u = f.stepOne?.user
  return !!u && !u.ours && (u.uid === 0 || u.uid >= 1000 || u.admin || !NO_LOGIN.test(u.shell))
}

/** The limits of call 25, and step 1 not done where the board cannot do it: none of the cases is done by the board then. */
function hostLimits(f: ServerFacts, w: Wanted): Manual[] {
  const why: Manual[] = []
  if (!f.distro.supported || RUN_TOOLS.some(t => f.host.missing.includes(t))) why.push('os')
  if (f.host.selinux === 'enforcing') why.push('selinux')
  if (f.docker?.podman) why.push('podman')
  if (f.docker?.rootless) why.push('rootless')
  if (f.docker?.userns) why.push('userns')
  if (!f.folder && !stepOneNeeds(f, w)) why.push('folder')
  // the server mode's user is a login on purpose: the board's own, which no fence locks
  if (!w.server && ownersLogin(f)) why.push('tunnelUser')
  // useradd --user-group refuses a name a group has; the board neither joins that group (its
  // members would reach the socket) nor removes it (Undo's userdel would take it along)
  if (stepOneNeeds(f, w)?.user && f.stepOne?.groupLeft) why.push('tunnelGroup')
  return why
}

const holderName = (f: ServerFacts, h: Holder): string => {
  if (h.kind === 'unit') return h.unit
  if (h.kind === 'container') return bare(containerOf(f, h.id)?.name ?? h.id.slice(0, 12))
  if (h.kind === 'process') return h.program
  if (h.kind === 'split') return h.programs.join(', ')
  return ''
}

/** The board's Caddy on the ports a case needs: they must be free (or its own). */
function portsFree(f: ServerFacts, n: Names, ports: ServerPort[]): boolean {
  return ports.every(p => isFree(holderAt(f, p)) || isOurs(f, n, holderAt(f, p)))
}

function ownCase(f: ServerFacts, n: Names, c: OwnCaddy, why: Text): Choice {
  if (!f.docker && f.host.conflicts.length) return manual(['dockerConflicts'])
  const extra: Port[] = c === '4a' ? [PORT_4] : c === '4b' ? [PORT_4, PORT_4B_CHECK] : []
  // the other setup's own Caddy on them: two boards share a web server only when it is the owner's
  if (extra.some(p => isTheOthers(f, n, f.ports[p]))) return manual(['otherBoard'])
  if (!portsFree(f, n, extra)) return manual(['portTaken'])
  return { case: c, why }
}

/** 443 is someone else's: the board's Caddy on 8443, with 80 for the certificate (call 16). */
function caseFour(f: ServerFacts, w: Wanted, held: string): Choice {
  const h80 = f.ports[80]
  const n = namesOf(w)
  if (isFree(h80)) return ownCase(f, n, '4a', { key: 'server.case.4a', params: { holder: held } })
  const nginx = h80.kind === 'unit' && h80.program === 'nginx' && f.nginx?.confD
  if (!nginx) return manual(['other80'])
  if (f.nginx?.serverNames.includes(w.domain)) return manual(['domainServed'])
  if (!f.systemd) return manual(['noSystemd'])
  return ownCase(f, n, '4b', { key: 'server.case.4b', params: { holder: held } })
}

/** What keeps the board from adding to their Caddy (falls back to case 4 when 80 allows, call 15). */
function caddyProblems(f: ServerFacts, h: Holder): Manual[] {
  const c = f.caddy
  const why: Manual[] = []
  if (h.kind === 'process') why.push('noSystemd')
  if (h.kind === 'unit' && !f.systemd) why.push('noSystemd')
  const mine = c && (h.kind === 'container' ? c.where === 'container' && c.container === h.id : c.where === 'unit')
  if (!c || !mine || c.config === '') return [...why, 'twoConfigs']
  if (c.adapter !== 'caddyfile') why.push('caddyJson')
  if (c.resume) why.push('caddyResume')
  if (c.adminOff) why.push('adminOff')
  if (c.autoHttpsOff) why.push('autoHttpsOff')
  if (c.adaptFails) why.push('adaptFails')
  if (/^v?1\./.test(c.version)) why.push('caddy1')
  if (h.kind === 'container' && (c.mount === null || c.hostPath === null)) why.push('caddyBaked')
  return why
}

/** The user-defined network the helper joins (call 33): the first by name that is not macvlan or ipvlan. */
function helperNetwork(c: Container): string | null {
  const ok = c.networks
    .filter(n => n.userDefined && n.driver !== 'macvlan' && n.driver !== 'ipvlan')
    .map(n => n.name)
    .sort()
  return ok[0] ?? null
}

function byHolders(f: ServerFacts, w: Wanted): Choice {
  const h443 = f.ports[443]
  const h80 = f.ports[80]
  const n = namesOf(w)
  if (h443.kind === 'split' || h80.kind === 'split') return manual(['split'])
  // the board's own container with no record of it: not something to plan over
  if (isOurs(f, n, h443) || isOurs(f, n, h80)) return manual(['otherSetup'])
  // the other setup's own Caddy on the web ports (the tunnel's, or the server mode's)
  if (isTheOthers(f, n, h443) || isTheOthers(f, n, h80)) return manual(['otherBoard'])
  if (isFree(h443))
    return isFree(h80)
      ? ownCase(f, n, '1', { key: 'server.case.1' })
      : ownCase(f, n, '1b', { key: 'server.case.1b', params: { holder: holderName(f, h80) } })
  if (!isCaddy(f, h443)) return caseFour(f, w, holderName(f, h443))
  if (f.caddy?.hosts.includes(w.domain)) return manual(['domainServed'])
  const problems = caddyProblems(f, h443)
  if (problems.length) {
    const four = caseFour(f, w, 'Caddy')
    return four.case !== null ? four : manual(problems)
  }
  if (h443.kind === 'unit') {
    if (f.host.missing.includes('runuser')) return manual(['os'])
    return { case: '2', why: { key: 'server.case.2', params: { unit: h443.unit } } }
  }
  const container = h443.kind === 'container' ? containerOf(f, h443.id) : undefined
  if (!container) return manual(['twoConfigs'])
  const name = bare(container.name)
  if (container.hostNetwork) {
    if (!portsFree(f, n, [n.port3b])) return manual(['portTaken'])
    return { case: '3b', why: { key: 'server.case.3b', params: { container: name } } }
  }
  const network = helperNetwork(container)
  if (network) return { case: '3a', why: { key: 'server.case.3a', params: { container: name, network } } }
  return manual([container.networks.some(n => n.driver === 'macvlan' || n.driver === 'ipvlan') ? 'macvlan' : 'bridge'])
}

/** The case for the facts Look found (the spec's table, then its "anything else" list). */
export function chooseCase(f: ServerFacts, w: Wanted): Choice {
  checkWanted(w)
  const limits = hostLimits(f, w)
  if (limits.length) return manual(limits)
  if (f.record !== null && f.record !== undefined) {
    const r = setupRecord(f.record)
    if (!r) return manual(['otherSetup'])
    if (holdsSetup(r)) {
      const who = whose(r, w)
      if (who === 'other') return manual(['otherSetup'])
      if (r.state === 'running' && !f.lockHeld) return manual(['interrupted'])
      return { case: r.case, why: { key: `server.case.${who}`, params: { case: r.case, domain: r.domain } } }
    }
  }
  return byHolders(f, w)
}

// ---------------------------------------------------------------------------------------------
// Shell words and lines

/** One shell word: as it is when it needs no quoting, else shQuote'd. */
const q = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : shQuote(s))
const lines = (text: string): string => text.split('\n').map(q).join(' ')
/** A file written with sudo, its lines as printf's arguments. */
const writeTo = (path: string, text: string): string => `printf '%s\\n' ${lines(text)} | sudo tee ${q(path)} >/dev/null`
const appendTo = (path: string, text: string): string =>
  `printf '%s\\n' ${lines(text)} | sudo tee -a ${q(path)} >/dev/null`
/** The file holds exactly this text already. */
const sameText = (path: string, text: string): string =>
  `[ "$(printf '%s\\n' ${lines(text)} | sha256sum)" = "$(sudo cat ${q(path)} 2>/dev/null | sha256sum)" ]`
const hashOf = (path: string): string => `$(sudo cat ${q(path)} | sha256sum | cut -c1-64)`
/**
 * Written in place (the same file, so a file bind mount sees it, call 14), and only from a file
 * that is there and not empty: `>` empties the file before cat reads a thing.
 */
const inPlace = (from: string, to: string): string =>
  `sudo sh -c ${shQuote(`test -s ${q(from)} && cat ${q(from)} > ${q(to)}`)}`
/**
 * A file of theirs put in place whole (sshd_config; their Caddyfile where their Caddy sees the
 * folder): a copy of it beside it in its folder (its mode and owner kept), the new text written into
 * the copy, the copy moved over it, so a run cut short never leaves it half written; through a
 * symbolic link, the file it points to. Only from a file that is there and not empty.
 */
const moveOver = (from: string, to: string): string =>
  `sudo sh -c ${shQuote(`test -s ${q(from)} && t=$(readlink -f ${q(to)}) && p="\${t%/*}/.\${t##*/}.agent-board.part" && cp -p "$t" "$p" && cat ${q(from)} > "$p" && mv -f "$p" "$t"`)}`
/**
 * In a run's folder while it writes their Caddyfile in place (a file mount sees no other file moved
 * over it): one left there says the run was cut short in that write (a kill, a power cut).
 */
const WRITING = 'writing'
/** Their Caddyfile written in place, the mark there meanwhile; both texts on the disk before their file is emptied. */
const inPlaceMarked = (from: string, to: string, b: string): string =>
  `sudo touch ${q(`${b}/${WRITING}`)}; sudo sync ${q(from)} ${q(`${b}/Caddyfile`)} ${q(`${b}/${WRITING}`)}; ${inPlace(from, to)}; sudo sync ${q(to)}; sudo rm -f ${q(`${b}/${WRITING}`)}`
/** No run of the setup's was cut short while it wrote their Caddyfile in place (or its Undo has put that right). */
const noneCut = (n: Names): string => `! sudo sh -c ${shQuote(`ls ${n.backups}/*/${WRITING}`)} >/dev/null 2>&1`
/**
 * Undo, first: their Caddyfile that a run cut short was writing in place, put back whole from that
 * run's backup. Only while it holds no more than what that run was writing (its new text, or the
 * backup in a rollback), from its start on: anything else is the owner's own since, and stays; so
 * does the mark then, which keeps the backups (Undo's `forget`). `mended` in this run's folder: the
 * file is not what Look read any more.
 */
const mendCut = (n: Names, file: string, b: string): string =>
  `sudo sh -c ${shQuote(
    [
      `for m in ${n.backups}/*/${WRITING}; do d=\${m%/*}; for w in "$d/Caddyfile.new" "$d/Caddyfile"; do`,
      `if [ -s "$d/Caddyfile" ] && [ -s "$w" ] && [ -f ${q(file)} ] && n=$(wc -c < ${q(file)}) && [ "$n" -le "$(wc -c < "$w")" ] && head -c "$n" "$w" | cmp -s - ${q(file)}; then`,
      `cat "$d/Caddyfile" > ${q(file)} && sync ${q(file)} && touch ${q(`${b}/mended`)} && rm -f "$m" && echo ${q(`${file} was being written by a run that did not finish: put back whole, as it was before that run.`)} || exit 1; break; fi; done; done`,
    ].join(' '),
  )}`
/** A file of the board's written beside itself and moved in: one that is cut short is never the file. */
const copyWhole = (from: string, to: string): string =>
  `sudo cp -p ${q(from)} ${q(`${to}.part`)}; sudo mv -f ${q(`${to}.part`)} ${q(to)}`
/** A line that imports the setup's site file: the board's own, or one written by hand (an extended regex). */
const importsRe = (n: Names): string =>
  `^[[:space:]]*import[[:space:]]+${n.siteFile.replaceAll('.', '\\.')}([[:space:]]|$)`
const importsSite = (n: Names, files: string[]): string =>
  `sudo grep -Eqs ${shQuote(importsRe(n))} ${files.map(q).join(' ')}`
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'
const label = (name: string, key: string): string =>
  `$(sudo docker inspect -f '{{index .Config.Labels "${key}"}}' ${q(name)} 2>/dev/null)`
const isOursCmd = (name: string, role: string): string => `[ "${label(name, ROLE_LABEL)}" = ${role} ]`
const running = (name: string): string => `$(sudo docker inspect -f '{{.State.Running}}' ${q(name)} 2>/dev/null)`
const volumeOurs = (n: Names, v: string): string =>
  `[ "$(sudo docker volume inspect -f '{{index .Labels "${ROLE_LABEL}"}}' ${q(v)} 2>/dev/null)" = ${n.caddyRole} ]`
/** Removes the line (case 2) or the block (case 3, sshd's fence) of the board's from a file's text on stdin. */
const stripLine = (n: Names): string => `L=${shQuote(n.importLine)} awk '$0 != ENVIRON["L"]'`
const stripBlock = (n: Names): string =>
  `B0=${shQuote(n.blockBegin)} E0=${shQuote(n.blockEnd)} awk 'index($0, ENVIRON["B0"]) == 1 { s = 1 } !s { print } s && $0 == ENVIRON["E0"] { s = 0 }'`
/** sshd's fence is the tunnel's alone: its block has the tunnel's markers. */
const STRIP_BLOCK = stripBlock(TUNNEL_NAMES)
/** The block of the board's is whole: as many ends as beginnings, at most one. */
const wholeBlock = (file: string, n: Names = TUNNEL_NAMES): string =>
  `n=$(sudo grep -c '^${n.blockBegin}' ${q(file)} || true); m=$(sudo grep -cx '${n.blockEnd}' ${q(file)} || true); if [ "$n" != "$m" ] || [ "$n" -gt 1 ]; then echo ${shQuote(`The board's block in ${file} is not whole: put it right by hand.`)}; false; fi`
const blockText = (n: Names, file: string): string =>
  `sudo cat ${q(file)} | B0=${shQuote(n.blockBegin)} E0=${shQuote(n.blockEnd)} awk 'index($0, ENVIRON["B0"]) == 1 { s = 1 } s { print } s && $0 == ENVIRON["E0"] { s = 0 }'`

/** In a run's folder: the socket folder's mode before the run gave it Caddy's group (%a). */
const FOLDER_MODE = 'folder-mode'
/**
 * The folder's mode as that file of a run's says it was (the first of several runs'; 2750, step 1's own,
 * without one). The group bit first: chmod keeps a folder's when the mode does not name it (770).
 */
const modeBack = (saved: string, folder: string): string =>
  `m=$(sudo sh -c ${shQuote(`cat ${saved}`)} 2>/dev/null | head -n 1); sudo chmod g-s ${q(folder)} && sudo chmod "\${m:-2750}" ${q(folder)}`

const gidWord = (f: ServerFacts): string => {
  const gid = f.folder?.gid
  return gid !== undefined && Number.isInteger(gid) && gid >= 0 ? String(gid) : '<gid>'
}
/** The socket folder's gid as the run reads it on the server, when it makes the folder itself (Look could not know it). */
const RUN_GID = '$G'
/** A word of `docker run`'s argv: the run's gid expanded in double quotes, anything else one shell word. */
const argWord = (a: string): string => (a.includes(RUN_GID) ? `"${a}"` : q(a))
const labelOf = (args: readonly string[], key: string): string =>
  args.find(a => a.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''

// ---------------------------------------------------------------------------------------------
// Steps

/** A step with whether the facts say it is in place already (for "nothing to change"). */
interface Built {
  step: PlanStep
  done: boolean
}

function mk(id: string, o: Partial<PlanStep> & { commands: string[] }, params?: Record<string, string>): PlanStep {
  return {
    id,
    title: params ? { key: `server.step.${id}.title`, params } : { key: `server.step.${id}.title` },
    why: params ? { key: `server.step.${id}.why`, params } : { key: `server.step.${id}.why` },
    skipIf: [],
    check: [],
    undo: [],
    touches: [],
    record: [],
    timeoutS: 60,
    ...o,
  }
}

/**
 * What a plan relies on (call 11): who holds a port, their config's hash, their container; and that
 * a part of step 1 the run makes is still missing (so what the record names as the board's is).
 */
export type Rely =
  | { kind: 'free'; port: ServerPort; docker: boolean }
  | { kind: 'program'; port: ServerPort; program: string }
  | { kind: 'container'; port: ServerPort | null; id: string }
  | { kind: 'config'; path: string; sha: string }
  | { kind: 'none'; what: 'user' | 'folder' | 'keys'; name: string }

export function relyLine(r: Rely): { said: string; command: string } {
  const changed = (what: string): string => `then echo '@@changed ${what}'; false; fi`
  switch (r.kind) {
    case 'none':
      return r.what === 'user'
        ? { said: `user ${r.name}: none`, command: `if getent passwd ${q(r.name)} >/dev/null; ${changed('user')}` }
        : { said: `${r.name}: none`, command: `if sudo test -e ${q(r.name)}; ${changed(r.what)}` }
    case 'free': {
      const docker = r.docker ? ` sudo docker ps --format '{{.Ports}}' 2>/dev/null | grep -F ':${r.port}->';` : ''
      return {
        said: `port ${r.port}: free`,
        command: `if { sudo ss -H -ltn 'sport = :${r.port}';${docker} } | grep -q .; ${changed(`holder${r.port}`)}`,
      }
    }
    case 'program':
      return {
        said: `port ${r.port}: ${r.program}`,
        command: `if ! sudo ss -H -ltnp 'sport = :${r.port}' | grep -qF ${q(`(("${r.program}",`)}; ${changed(`holder${r.port}`)}`,
      }
    case 'container':
      return {
        said: r.port === null ? `container ${r.id.slice(0, 12)}` : `port ${r.port}: container ${r.id.slice(0, 12)}`,
        command: `if [ "${running(r.id)}" != true ]; ${changed(r.port === null ? 'container' : `holder${r.port}`)}`,
      }
    case 'config':
      return {
        said: `${r.path}: sha256 ${r.sha.slice(0, 12)}`,
        command: `if [ "${hashOf(r.path)}" != ${r.sha} ]; ${changed('config')}`,
      }
  }
}

/** A port's holder as the plan relies on it; nothing for the board's own. */
function relyOn(f: ServerFacts, n: Names, port: ServerPort): Rely[] {
  const h = holderAt(f, port)
  if (isOurs(f, n, h)) return []
  if (h.kind === 'free') return [{ kind: 'free', port, docker: f.docker !== null }]
  if (h.kind === 'container') return [{ kind: 'container', port, id: h.id }]
  if (h.kind === 'unit' || h.kind === 'process') return [{ kind: 'program', port, program: h.program }]
  return []
}

function guard(relies: Rely[], carried: RecordItem[]): PlanStep {
  return mk('guard', { commands: relies.map(r => relyLine(r).command), record: carried, timeoutS: 60 })
}

function dockerStep(f: ServerFacts): PlanStep {
  return mk('docker-install', {
    commands: dockerInstall(f.distro.id === 'ubuntu' ? 'ubuntu' : 'debian'),
    skipIf: ['command -v docker >/dev/null 2>&1'],
    check: ['sudo docker version >/dev/null'],
    undo: [`if ! dpkg -s docker-ce >/dev/null 2>&1; then sudo rm -f ${DOCKER_FILES.join(' ')}; fi`],
    touches: [
      { kind: 'package', what: 'docker-ce docker-ce-cli containerd.io' },
      ...DOCKER_FILES.map(what => ({ kind: 'file' as const, what })),
    ],
    record: [{ kind: 'docker', packages: [...DOCKER_PACKAGES], files: [...DOCKER_FILES] }],
    timeoutS: 900,
  })
}

function pullStep(id: string, image: string): PlanStep {
  const has = `sudo docker image inspect ${image} >/dev/null`
  return mk(
    id,
    {
      commands: [`sudo docker pull ${image}`],
      skipIf: [`${has} 2>&1`],
      check: [has],
      undo: [`if ${has} 2>&1; then sudo docker image rm ${image} >/dev/null 2>&1 || true; fi`],
      touches: [{ kind: 'image', what: image }],
      record: [{ kind: 'image', ref: image, before: false }],
      timeoutS: 600,
    },
    { image },
  )
}

/**
 * One of the board's own files: the earlier one kept whole for the rollback (else a mark that this
 * run made it), the new text written beside it (checked by `ready`, when given) and moved in (their
 * Caddy may import it), its mode set. The rollback puts the earlier one back, or removes the file
 * only when this run made it.
 */
function ownFile(
  id: string,
  path: string,
  text: string,
  b: string,
  more: { before?: string[]; ready?: string[]; commands?: string[]; undo?: string[]; name?: string } = {},
) {
  // the earlier file's copy and the mark in the run's folder, by a name of the step's own when the
  // file's could be another step's (a keys file is named after the user)
  const name = more.name ?? path.slice(path.lastIndexOf('/') + 1)
  const saved = `${b}/${name}.board`
  const made = `${b}/${name}.new`
  const part = `${path}.part`
  return mk(
    id,
    {
      commands: [
        ...(more.before ?? []),
        // made only when missing: `install -d -m` sets the mode of a folder that is there (their conf.d)
        `sudo test -d ${q(dirOf(path))} || sudo install -d -m 755 ${q(dirOf(path))}`,
        `sudo install -d -m 700 ${q(b)}`,
        `if sudo test -f ${q(path)}; then ${copyWhole(path, saved)}; else sudo touch ${q(made)}; fi`,
        writeTo(part, text),
        `sudo chmod 644 ${q(part)}`,
        ...(more.ready ?? []),
        `sudo mv -f ${q(part)} ${q(path)}`,
        ...(more.commands ?? []),
      ],
      skipIf: [sameText(path, text)],
      check: [`sudo test -s ${q(path)}`],
      undo: [
        `sudo rm -f ${q(part)}`,
        `if sudo test -f ${q(saved)}; then ${copyWhole(saved, path)}; elif sudo test -f ${q(made)}; then sudo rm -f ${q(path)}; fi`,
        ...(more.undo ?? []),
      ],
      touches: [{ kind: 'file', what: path }],
      record: [{ kind: 'file', path, sha256: '' }],
    },
    { file: path },
  )
}

/**
 * A container of the board's: recreated only when its settings' hash or the socket folder's gid
 * changed, else left running. A run that makes the folder reads its gid there first (`G`).
 */
function runStep(id: string, name: string, role: string, args: string[], setup: string, folder: string): PlanStep {
  const hash = labelOf(args, ARGS_LABEL)
  const gid = labelOf(args, GID_LABEL)
  const readGid = gid === RUN_GID ? [`G=$(stat -c %g ${q(folder)})`] : []
  const ours = isOursCmd(name, role)
  return mk(
    id,
    {
      commands: [
        `if ${ours}; then sudo docker rm -f ${name} >/dev/null; fi`,
        ...readGid,
        // the argv after `docker` (caddyRunArgs, socatRunArgs): `run` is its first word
        `sudo docker ${args.map(argWord).join(' ')}`,
      ],
      skipIf: [
        ...readGid,
        `[ "$(sudo docker inspect -f '{{index .Config.Labels "${ARGS_LABEL}"}} {{index .Config.Labels "${GID_LABEL}"}} {{.State.Running}}' ${name} 2>/dev/null)" = "${hash} ${gid} true" ]`,
      ],
      check: [`[ "${running(name)}" = true ]`],
      undo: [`if ${ours}; then sudo docker rm -f ${name} >/dev/null; fi`],
      touches: [{ kind: 'container', what: name }],
      record: [{ kind: 'container', name, setup }],
      timeoutS: 120,
    },
    { container: name },
  )
}

const reloadOwn = (n: Names): string =>
  `if [ "$(sudo docker inspect -f '{{index .Config.Labels "${ROLE_LABEL}"}} {{.State.Running}}' ${n.caddyName} 2>/dev/null)" = '${n.caddyRole} true' ]; then sudo docker exec ${n.caddyName} caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; fi`

const HOST_NAME = /^(?=.*[a-z])[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

/**
 * Their exact host names (no wildcard, no address), each once: not the board's domain, nor the one
 * an update moves it away from (the board's own site until the reload, then no one's).
 */
const exactHosts = (names: readonly string[], domain: string, moved: string | null): string[] =>
  [...new Set(names)].filter(h => HOST_NAME.test(h) && h !== domain && h !== moved)

/** Their hosts to fetch: the first exact names, at most 20 and 1,500 characters of them. */
function fetchHosts(names: readonly string[], domain: string, moved: string | null = null): string[] {
  const out: string[] = []
  let chars = 0
  for (const h of exactHosts(names, domain, moved)) {
    if (out.length === FETCH_MOST || chars + h.length > FETCH_CHARS) break
    out.push(h)
    chars += h.length
  }
  return out
}

/** A note for the plan when some of their exact host names are left out of the fetches. */
function someHosts(names: readonly string[], domain: string, moved: string | null = null): Text[] {
  const all = exactHosts(names, domain, moved).length
  const n = fetchHosts(names, domain, moved).length
  return n < all ? [{ key: 'server.warn.someHosts', params: { n: String(n), all: String(all) } }] : []
}

const resolveAt = (address: string): string => (address.includes(':') ? `[${address}]` : address)

/** A host's HTTP status at their proxy's address, with SNI (`curl --resolve`; 000 when it does not answer). */
const statusFn = (address: string): string =>
  `st() { curl -sk -o /dev/null -w '%{http_code}' -m 10 --resolve "$1:\${2:-443}:${resolveAt(address)}" "\${3:-https}://$1/" || true; }`

/** Each host's status now, into a file of the run's. */
function fetchInto(hosts: string[], file: string, address: string, both = false): string[] {
  const each = both ? `'%s %s %s\\n' "$h" "$(st "$h" 80 http)" "$(st "$h")"` : `'%s %s\\n' "$h" "$(st "$h")"`
  return [
    statusFn(address),
    `for h in ${hosts.map(shQuote).join(' ')}; do printf ${each}; done | sudo tee ${q(file)} >/dev/null`,
  ]
}

/** The same statuses as in the file (one retry after 2 s; a host that did not answer before left out, call 21); with `fail: false` a difference is only said. */
function compareWith(file: string, address: string, { both = false, fail = true } = {}): string[] {
  const test = both
    ? `{ [ "$a" != 000 ] && [ "$(st "$h" 80 http)" != "$a" ]; } || { [ "$s" != 000 ] && [ "$(st "$h")" != "$s" ]; }`
    : `[ "$s" != 000 ] && [ "$(st "$h")" != "$s" ]`
  const read = both ? 'h a s' : 'h s'
  return [
    statusFn(address),
    `bad=$(sudo cat ${q(file)} | while read -r ${read}; do if ${test}; then sleep 2; if ${test}; then echo "$h answers otherwise than before the reload"; fi; fi; done)`,
    `if [ -n "$bad" ]; then echo "$bad"${fail ? '; false' : ''}; fi`,
  ]
}

/** Their Caddy, as the chain of steps that edit its Caddyfile needs it. */
interface TheirCaddy {
  /** False for a file no Caddy Look found uses: edited, nothing checked or reloaded. */
  live: boolean
  file: string
  sha: string
  /** Where the candidate is checked: beside their file, or none (a file mount: written in place first). */
  candidate: string | null
  /** The candidate's and their config's paths as their Caddy sees them. */
  candidateCfg: string
  cfg: string
  /** How their Caddy runs a command: on the host as its user, or in its container. */
  validate: (cfg: string) => string
  adapt: string
  reload: string[]
  isUp: string
  address: string
  fetch: boolean
}

function theirCaddy(f: ServerFacts, n: Names = TUNNEL_NAMES): TheirCaddy | null {
  const c = f.caddy
  if (!c || c.hostPath === null) return null
  const file = c.hostPath
  if (!isLine(file) || !(isPlainPath(file) || PLACEHOLDER.test(file))) return null
  // their proxy's address (an IP) and their config's hash reach the scripts as they are: checked
  // here. ss prints an IPv6 address in brackets, and one bound to an interface with `%<name>`.
  const ip = c.address.replace(/^\[(.*)\]$/, '$1').replace(/%[^%]*$/, '')
  const address = /^[0-9A-Fa-f.:]+$/.test(ip) ? ip : '127.0.0.1'
  const sha = /^[0-9a-f]{64}$/.test(c.sha256) ? c.sha256 : PLACEHOLDER.test(file) ? '' : null
  if (sha === null) return null
  const fetch = f.host.fetch === 'curl'
  if (c.where === 'unit') {
    const unit = f.units.caddy
    const holder = f.ports[443]
    const name = holder.kind === 'unit' ? holder.unit : 'caddy.service'
    const bin = unit?.execStart[0] && isPlainPath(unit.execStart[0]) ? unit.execStart[0] : 'caddy'
    const user = unit?.user && unit.user !== '' ? unit.user : 'root'
    const candidate = `${dirOf(file)}/${n.candidate}`
    // STEPPATH=/: Caddy 2.6 makes $HOME/.step on any run (/root/.step as root), which no record
    // names; pointed at a folder that is there, it makes nothing (the spike). `env`, since a
    // `sudo VAR=x …` line would not run in the board's script, where sudo is a function.
    const caddy = `env STEPPATH=/ ${q(bin)}`
    return {
      live: true,
      file,
      sha,
      candidate,
      candidateCfg: candidate,
      cfg: file,
      validate: cfg => `sudo runuser -u ${q(user)} -- ${caddy} validate --config ${q(cfg)} --adapter caddyfile`,
      adapt: `sudo ${caddy} adapt`,
      reload: [`sudo systemctl reload ${q(name)}`],
      isUp: `systemctl is-active --quiet ${q(name)}`,
      address,
      fetch,
    }
  }
  const id = c.container
  if (id === null || !(isContainerId(id) || PLACEHOLDER.test(id)) || !isLine(c.config)) return null
  // as Look runs it: an older Caddy in their image would make $HOME/.step in their container
  const exec = `sudo docker exec -e STEPPATH=/ ${q(id)} caddy`
  const inFolder = c.mount === 'folder' || c.mount === 'volume'
  return {
    live: true,
    file,
    sha,
    candidate: inFolder ? `${dirOf(file)}/${n.candidate}` : null,
    candidateCfg: `${dirOf(c.config)}/${n.candidate}`,
    cfg: c.config,
    validate: cfg => `${exec} validate --config ${q(cfg)} --adapter caddyfile`,
    adapt: `${exec} adapt`,
    reload: [`${exec} reload --config ${q(c.config)} --adapter caddyfile`],
    isUp: `[ "${running(id)}" = true ]`,
    address,
    fetch,
  }
}

const hostsFn = (t: TheirCaddy): string =>
  `hosts() { ${t.adapt} --config "$1" --adapter caddyfile 2>/dev/null | grep -o '"host":.[^]]*]' | grep -o '"[^"]*"' | grep -vx '"host"' | sort -u; }`

/**
 * The steps that change their Caddyfile and reload their Caddy (cases 2 and 3, their Undo): a
 * backup and their host names first; the new text beside their file and checked there, then moved
 * over it (or, for a file mount, written in place and checked at once); their sites
 * fetched before and after the reload. `edit` makes the new text from the old on stdin; `add` is
 * appended; `out` and `into` say how the host names change. A chain whose backup step finds nothing
 * to do (the line or block as wanted already) is skipped whole: the later steps skip when there is
 * no backup of this run.
 */
function chain(
  t: TheirCaddy,
  b: string,
  n: Names,
  o: {
    edit: string
    add: string | null
    present: string | null
    out: string | null
    into: string | null
    extraCheck: string[]
    record: RecordItem[]
    touch: Touch
    hosts: string[]
    restoreSite: boolean
    undo: boolean
  },
): PlanStep[] {
  const backup = `${b}/Caddyfile`
  const noBackup = [`! sudo test -f ${q(backup)}`]
  const params = { file: t.file }
  const before = `sudo cat ${q(`${b}/hosts-before`)}`
  const kept = o.out ? `${before} | grep -vxF ${q(`"${o.out}"`)}` : before
  const wantLine = o.into ? `want=$( { ${kept}; echo ${q(`"${o.into}"`)}; } | sort -u)` : `want=$(${kept} | sort -u)`
  const compareHosts = (cfg: string): string[] => [
    hostsFn(t),
    `new=$(hosts ${q(cfg)})`,
    wantLine,
    `if [ "$new" != "$want" ]; then echo 'The host names your Caddy serves would change. Wanted:'; echo "$want"; echo 'Found:'; echo "$new"; false; fi`,
  ]
  // a file this Undo has just mended is not what Look read
  const asLooked = o.undo ? ` && ! sudo test -f ${q(`${b}/mended`)}` : ''
  const shaCheck =
    t.sha !== '' ? [`if [ "${hashOf(t.file)}" != ${t.sha} ]${asLooked}; then echo '@@changed config'; false; fi`] : []
  // whole or not at all where their Caddy sees the folder; in place, marked, where it sees the file alone
  const putBack = t.candidate ? moveOver(backup, t.file) : inPlaceMarked(backup, t.file, b)
  const newText = (into: string): string[] => [
    ...o.extraCheck,
    `sudo cat ${q(t.file)} | ${o.edit} | sudo tee ${q(into)} >/dev/null`,
    ...(o.add ? [appendTo(into, o.add)] : []),
  ]
  const steps: PlanStep[] = [
    mk(
      'backup',
      {
        commands: [
          `sudo install -d -m 700 ${q(b)}`,
          ...(o.undo ? [mendCut(n, t.file, b)] : []),
          `sudo cp -p ${q(t.file)} ${q(backup)}`,
          `sudo chmod 600 ${q(backup)}`,
          ...(t.live ? [hostsFn(t), `hosts ${q(t.cfg)} | sudo tee ${q(`${b}/hosts-before`)} >/dev/null`] : []),
        ],
        skipIf: o.present ? [o.present, ...(o.undo ? [noneCut(n)] : [])] : [],
        check: [`sudo test -f ${q(backup)}`],
        touches: [{ kind: 'backup', what: t.file }],
        record: o.undo ? [] : [{ kind: 'backup', of: t.file, path: backup }],
      },
      params,
    ),
  ]
  // their file back as it was (left alone when it is): never one that imports the board's site while
  // that site is not there
  const restore = `if sudo cmp -s ${q(backup)} ${q(t.file)}; then :; elif ${importsSite(n, [backup])} && ! sudo test -s ${n.siteFile}; then echo ${q(`${t.file} is left as it is: its backup imports ${n.siteFile}, which is not there.`)}; false; else ${putBack}; fi`
  const reloaded = `${b}/reloaded`
  const validate = mk(
    'validate',
    {
      commands: [
        t.validate(t.candidate ? t.candidateCfg : t.cfg),
        ...compareHosts(t.candidate ? t.candidateCfg : t.cfg),
      ],
      skipIf: noBackup,
    },
    params,
  )
  const write = mk(
    'write',
    {
      commands: [
        ...shaCheck,
        ...(t.candidate ? [] : newText(`${b}/Caddyfile.new`)),
        t.candidate ? moveOver(t.candidate, t.file) : inPlaceMarked(`${b}/Caddyfile.new`, t.file, b),
        ...(t.candidate ? [`sudo rm -f ${q(t.candidate)}`] : []),
      ],
      skipIf: noBackup,
      check: [],
      undo: [restore, ...(t.candidate ? [`sudo rm -f ${q(t.candidate)}`] : [])],
      touches: [o.touch],
      record: o.record,
    },
    params,
  )
  if (t.candidate) {
    const cand = t.candidate
    steps.push(
      mk(
        o.undo ? 'unedit' : 'candidate',
        {
          commands: [`sudo cp -p ${q(t.file)} ${q(cand)}`, ...newText(cand)],
          skipIf: noBackup,
          check: [`sudo test -f ${q(cand)}`],
          undo: [`sudo rm -f ${q(cand)}`],
        },
        params,
      ),
      ...(t.live ? [validate] : []),
      write,
    )
  } else steps.push(write, ...(t.live ? [validate] : []))
  if (!t.live) return steps
  const fetch = t.fetch && o.hosts.length > 0
  if (fetch)
    steps.push(
      mk('fetch-before', {
        commands: fetchInto(o.hosts, `${b}/before`, t.address),
        skipIf: noBackup,
        timeoutS: FETCH_S,
      }),
    )
  steps.push(
    mk(
      'reload',
      {
        // the mark tells a rollback that the reload took: a reload that fails leaves their Caddy on
        // its running config, which the file put back matches, so there is nothing to reload then
        commands: [...t.reload, `sudo touch ${q(reloaded)}`],
        skipIf: noBackup,
        check: [t.isUp],
        // newest first, so this runs before the write's own undo: everything back, then one reload
        undo: [
          restore,
          ...(o.restoreSite
            ? [
                `if sudo test -f ${q(`${b}/board.caddy.board`)}; then ${copyWhole(`${b}/board.caddy.board`, n.siteFile)}; fi`,
              ]
            : []),
          `if sudo test -f ${q(reloaded)}; then ${t.reload.join('; ')}; fi`,
          // said, never a rollback that failed: everything is back by now
          ...(fetch ? compareWith(`${b}/before`, t.address, { fail: false }) : []),
        ],
        touches: [{ kind: 'reload', what: t.file }],
        ...(fetch && { timeoutS: FETCH_S }),
      },
      params,
    ),
  )
  if (fetch)
    steps.push(
      mk('fetch-after', {
        commands: compareWith(`${b}/before`, t.address),
        skipIf: noBackup,
        timeoutS: FETCH_S,
      }),
    )
  return steps
}

// ---------------------------------------------------------------------------------------------
// The plan

interface Ctx {
  f: ServerFacts
  w: Wanted
  /** The setup's names on the server: the tunnel's, or the server mode's. */
  n: Names
  id: string
  b: string
  gid: string
  old: SetupRecord | null
  update: boolean
  same: boolean
  /** What the run makes of step 1 first; null when it makes none of it. */
  stepOne: StepOneNeeds | null
}

/** The domain an update moves the board away from; null for any other plan. */
const movedFrom = (x: Ctx): string | null => (x.update && x.old ? x.old.domain : null)

/** The tunnel user's own group: Look's, or the user's name when the run makes it (`useradd --user-group`). */
const userGroup = (x: Ctx): string => x.f.stepOne?.user?.group || x.w.user

/** The tunnel user's processes ended (its tunnel's session: userdel refuses a user that has any). */
const endProcesses = (u: string): string =>
  `uid=$(getent passwd ${u} | cut -d: -f3); for s in /proc/[0-9]*/status; do if [ "$(awk '/^Uid:/ { print $2; exit }' "$s" 2>/dev/null)" = "$uid" ]; then p=\${s%/status}; sudo kill "\${p#/proc/}" 2>/dev/null || true; fi; done`

/** The board's tunnel user removed: only one with the board's comment, which no user made by hand has. */
function dropUser(user: string): string[] {
  const u = q(user)
  const ours = `[ "$(getent passwd ${u} | cut -d: -f5)" = ${q(USER_COMMENT)} ]`
  return [
    `if getent passwd ${u} >/dev/null && ! ${ours}; then echo ${q(`The user ${user} was not made by the board: kept.`)}; fi`,
    `if ${ours}; then for i in 1 2 3 4 5; do ${endProcesses(u)}; if sudo userdel ${u}; then break; fi; sleep 1; done; fi`,
    `if ${ours}; then echo ${q(`The user ${user} could not be removed.`)}; false; fi`,
  ]
}

/** The socket's folder removed with the socket in it; anything else in it keeps it. */
const dropFolder = (folder: string, socket: string): string[] => [
  `if sudo test -d ${q(folder)}; then sudo rm -f ${q(socket)}; sudo rmdir ${q(folder)} 2>/dev/null || echo ${q(`${folder} is not empty: kept.`)}; fi`,
]

/** sshd runs its checks only with its privilege separation folder, which a socket-activated sshd makes only on a first connection. */
const RUN_SSHD = '[ -d /run/sshd ] || sudo install -d -m 755 /run/sshd'

/**
 * sshd's settings for root and for the admin sudo runs for (SUDO_USER): the whole of `sshd -T`
 * for each, kept in a file before the change and compared after it (anti-goal 2: the owner's own
 * login, its permitrootlogin, passwordauthentication and pubkeyauthentication among them, stays as it was).
 */
const ADMINS =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own ${…}
  'admins() { for u in root ${SUDO_USER:-}; do echo "@@ $u"; sudo sshd -T -C "user=$u,host=localhost,addr=127.0.0.1" || return 1; done; }'
const adminsBefore = (file: string): string[] => [
  ADMINS,
  'a=$(admins)',
  `printf '%s\\n' "$a" | sudo tee ${q(file)} >/dev/null`,
]
const ADMIN_KEYS = `grep -E '^(@@ |permitrootlogin |passwordauthentication |pubkeyauthentication )'`
const adminsSame = (file: string): string[] => [
  ADMINS,
  'a=$(admins)',
  `if [ "$(printf '%s\\n' "$a" | sha256sum)" != "$(sudo cat ${q(file)} | sha256sum)" ]; then echo "sshd's settings for root or the admin are not what they were:"; sudo cat ${q(file)} | ${ADMIN_KEYS}; echo 'now:'; printf '%s\\n' "$a" | ${ADMIN_KEYS}; false; fi`,
]

/**
 * sshd's whole config as sshd will read it with the fence's file in sshd_config.d as `from` has it
 * (null: without it), checked (`sshd -t -f`) before anything is in place: sshd_config.d copied into
 * the run's folder, the fence's file there replaced (or removed), sshd_config's Include of
 * sshd_config.d (as Look reads it, `@@include`) pointed at the copy.
 */
function sshdSetChecked(b: string, from: string | null): string[] {
  const set = `${b}/sshd_config.d`
  const main = `${b}/sshd_config.checked`
  const fence = `${set}/${FENCE_FILE.slice(FENCE_FILE.lastIndexOf('/') + 1)}`
  const include = `tolower($1) == "include" { for (i = 2; i <= NF; i++) if ($i == "${SSHD_DIR}/*.conf" || $i == "sshd_config.d/*.conf") $i = ENVIRON["D"] "/*.conf" } { print }`
  return [
    `sudo rm -rf ${q(set)}`,
    `sudo cp -a ${SSHD_DIR} ${q(set)}`,
    from === null ? `sudo rm -f ${q(fence)}` : `sudo cp ${q(from)} ${q(fence)}`,
    `sudo cat ${SSHD_CONFIG} | D=${q(set)} awk ${shQuote(include)} | sudo tee ${q(main)} >/dev/null`,
    `sudo sshd -t -f ${q(main)}`,
  ]
}

/** The fence as `sshd -T` gives it for the tunnel user: `bad` holds each of its settings that is not in force. */
function fenceBad(user: string): string[] {
  const kv = Object.entries(fenceWanted(user)).map(([k, v]) => shQuote(`${k} ${v}`))
  return [
    `t=$(sudo sshd -T -C ${q(`user=${user},host=localhost,addr=127.0.0.1`)})`,
    `bad=$(for kv in ${kv.join(' ')}; do printf '%s\\n' "$t" | grep -qxF "$kv" || echo "$kv"; done)`,
  ]
}
const fenceInForce = (user: string): string[] => [
  ...fenceBad(user),
  `if [ -n "$bad" ]; then echo ${q(`sshd's fence for ${user} is not in force:`)}; echo "$bad"; false; fi`,
]

/**
 * Undo of sshd's fence the board added: its file removed, or its block taken out of sshd_config as
 * the file is now (never a backup written back: the owner may have changed it since); sshd checks
 * the result before it is in place and again after, root's and the admin's settings must stay as
 * they were, then a reload. Its rollback puts the fence back as it was and reloads that.
 */
function dropFence(path: string, b: string): PlanStep {
  const admins = `${b}/sshd-admins`
  const reloaded = `${b}/sshd-reloaded`
  const before = [RUN_SSHD, `sudo install -d -m 700 ${q(b)}`, ...adminsBefore(admins)]
  const after = ['sudo sshd -t', ...adminsSame(admins), SSHD_RELOAD, `sudo touch ${q(reloaded)}`]
  const reloadBack = `if sudo test -f ${q(reloaded)} && sudo sshd -t; then ${SSHD_RELOAD}; fi`
  const touches: Touch[] = [
    { kind: path === SSHD_CONFIG ? 'block' : 'file', what: path },
    { kind: 'reload', what: 'sshd' },
  ]
  const record: RecordItem[] = [{ kind: 'fence', path }]
  if (path === SSHD_CONFIG) {
    const backup = `${b}/sshd_config`
    const candidate = `${b}/sshd_config.new`
    return mk(
      'drop-fence',
      {
        commands: [
          ...before,
          wholeBlock(SSHD_CONFIG),
          `sudo cp -p ${SSHD_CONFIG} ${q(backup)}`,
          `sudo cat ${SSHD_CONFIG} | ${STRIP_BLOCK} | sudo tee ${q(candidate)} >/dev/null`,
          `sudo sshd -t -f ${q(candidate)}`,
          moveOver(candidate, SSHD_CONFIG),
          ...after,
        ],
        skipIf: [`! sudo grep -qx ${shQuote(BLOCK_END)} ${SSHD_CONFIG}`],
        undo: [`if sudo test -s ${q(backup)}; then ${moveOver(backup, SSHD_CONFIG)}; fi`, reloadBack],
        touches,
        record,
        timeoutS: 120,
      },
      { file: path },
    )
  }
  const saved = `${b}/sshd-fence.dropped`
  return mk(
    'drop-fence',
    {
      commands: [
        ...before,
        `if sudo test -f ${q(path)}; then sudo cp -p ${q(path)} ${q(saved)}; fi`,
        ...sshdSetChecked(b, null),
        `sudo rm -f ${q(path)} ${q(`${path}.part`)}`,
        ...after,
      ],
      skipIf: [`! sudo test -e ${q(path)}`],
      undo: [
        `if sudo test -f ${q(saved)} && ! sudo test -e ${q(path)}; then ${copyWhole(saved, path)}; fi`,
        reloadBack,
      ],
      touches,
      record,
      timeoutS: 120,
    },
    { file: path },
  )
}

/**
 * Step 1's parts the server lacks, as Apply's first steps (the simple-setup spec's "Step 1 by the
 * board"): the tunnel user, the socket's folder, the keys file with the board's key, sshd's fence.
 * Each is recorded only when the board made it, and the guard checks it is still missing when the
 * run starts; a part that is there is used and never removed. The fence goes in a file of its own
 * where sshd_config includes sshd_config.d, else between markers at sshd_config's end; sshd checks
 * the config with it before it is in place and again after (`sshd -t`), it must be in force for the
 * tunnel user and leave root's and the admin's settings as they were, all before a reload (never a
 * restart); its rollback reloads the config put back.
 */
function stepOneSteps(x: Ctx, n: StepOneNeeds): { built: Built[]; relies: Rely[] } {
  const { f, w, b } = x
  const user = w.user
  const u = q(user)
  const folder = socketFolder(w.socket)
  const keys = keysFile(user)
  const built: Built[] = []
  const relies: Rely[] = []
  const add = (step: PlanStep): void => {
    built.push({ step, done: false })
  }
  if (n.user) {
    add(
      mk(
        'tunnel-user',
        {
          commands: [
            `sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --comment ${q(USER_COMMENT)} ${u}`,
            // useradd leaves the account locked; an sshd with UsePAM no refuses a locked one, key or not
            `sudo usermod -p '*' ${u}`,
          ],
          skipIf: [`getent passwd ${u} >/dev/null`],
          check: [`getent passwd ${u} >/dev/null`],
          undo: dropUser(user),
          touches: [{ kind: 'user', what: user }],
          record: [{ kind: 'user', name: user }],
        },
        { user },
      ),
    )
    relies.push({ kind: 'none', what: 'user', name: user })
  }
  if (n.folder) {
    const parent = dirOf(folder)
    add(
      mk(
        'socket-folder',
        {
          commands: [
            `if ! sudo test -d ${q(parent)}; then echo ${q(`${parent} is not there: make it first, or choose a socket in a folder that is there.`)}; false; fi`,
            `sudo install -d -m 2750 -o ${u} -g "$(id -gn ${u})" ${q(folder)}`,
          ],
          skipIf: [`sudo test -d ${q(folder)}`],
          check: [`[ "$(stat -c '%a %U' ${q(folder)})" = ${q(`2750 ${user}`)} ]`],
          undo: dropFolder(folder, w.socket),
          touches: [{ kind: 'folder', what: folder }],
          record: [{ kind: 'folder', path: folder }],
        },
        { folder },
      ),
    )
    relies.push({ kind: 'none', what: 'folder', name: folder })
  }
  if (n.keys && w.publicKey !== undefined) {
    const madeDir = n.keys === 'make' && f.stepOne?.keysDir === false
    const s = ownFile('keys-file', keys, keysLine(w.publicKey), b, {
      name: 'keys',
      undo: madeDir ? [`sudo rmdir ${KEYS_DIR} 2>/dev/null || true`] : [],
    })
    // a keys file that was there (an older key of the board's, or anything else) gets the board's
    // line; a rollback puts it back, and Undo leaves it
    add({ ...s, record: n.keys === 'make' ? [{ kind: 'keys', path: keys, dir: madeDir }] : [] })
    if (n.keys === 'make') relies.push({ kind: 'none', what: 'keys', name: keys })
  }
  if (n.fence) {
    const admins = `${b}/sshd-admins`
    const reloaded = `${b}/sshd-reloaded`
    const after = [
      'sudo sshd -t',
      ...fenceInForce(user),
      ...adminsSame(admins),
      SSHD_RELOAD,
      `sudo touch ${q(reloaded)}`,
    ]
    const reloadBack = `if sudo test -f ${q(reloaded)} && sudo sshd -t; then ${SSHD_RELOAD}; fi`
    const common = {
      skipIf: [...fenceBad(user), '[ -z "$bad" ]'],
      check: fenceInForce(user),
      timeoutS: 120,
    }
    if (f.stepOne?.include) {
      const s = ownFile('sshd-fence', FENCE_FILE, fenceFile(user), b, {
        name: 'sshd-fence',
        before: [RUN_SSHD, `sudo install -d -m 700 ${q(b)}`, ...adminsBefore(admins)],
        ready: sshdSetChecked(b, `${FENCE_FILE}.part`),
        commands: after,
        undo: [reloadBack],
      })
      add({
        ...s,
        ...common,
        touches: [
          { kind: 'file', what: FENCE_FILE },
          { kind: 'reload', what: 'sshd' },
        ],
        record: [{ kind: 'fence', path: FENCE_FILE }],
      })
    } else {
      const backup = `${b}/sshd_config`
      const candidate = `${b}/sshd_config.new`
      add(
        mk(
          'sshd-fence',
          {
            ...common,
            commands: [
              RUN_SSHD,
              `sudo install -d -m 700 ${q(b)}`,
              ...adminsBefore(admins),
              wholeBlock(SSHD_CONFIG),
              `sudo cp -p ${SSHD_CONFIG} ${q(backup)}`,
              `sudo cat ${SSHD_CONFIG} | ${STRIP_BLOCK} | sudo tee ${q(candidate)} >/dev/null`,
              appendTo(candidate, fenceBlock(user)),
              `sudo sshd -t -f ${q(candidate)}`,
              moveOver(candidate, SSHD_CONFIG),
              ...after,
            ],
            undo: [`if sudo test -s ${q(backup)}; then ${moveOver(backup, SSHD_CONFIG)}; fi`, reloadBack],
            touches: [
              { kind: 'block', what: SSHD_CONFIG },
              { kind: 'reload', what: 'sshd' },
            ],
            record: [{ kind: 'fence', path: SSHD_CONFIG }],
          },
          { file: SSHD_CONFIG },
        ),
      )
    }
  }
  return { built, relies }
}

const ADDRESS = (w: Wanted, c: SetupCase): string =>
  c === '4a' || c === '4b' ? `https://${w.domain}:${PORT_4}` : `https://${w.domain}`

/** The board's container there already with these settings and this gid (a gid the run reads on the server: not yet). */
const runs = (mine: Container | undefined, args: readonly string[]): boolean =>
  mine !== undefined &&
  mine.labels[ARGS_LABEL] === labelOf(args, ARGS_LABEL) &&
  labelOf(args, GID_LABEL) !== RUN_GID &&
  mine.labels[GID_LABEL] === labelOf(args, GID_LABEL)

function ownSteps(x: Ctx, c: OwnCaddy): { built: Built[]; relies: Rely[] } {
  const { f, w, n } = x
  const args = caddyRunArgs(c, w, x.gid, x.id, w.acme)
  const mine = ownContainer(f, n.caddyName, n.caddyRole)
  const up = runs(mine, args)
  const kept = x.same && up
  const built: Built[] = []
  if (!f.docker) built.push({ step: dockerStep(f), done: false })
  built.push(
    { step: pullStep('pull-caddy', CADDY_IMAGE), done: mine?.image === CADDY_IMAGE },
    {
      step: ownFile('caddyfile', n.caddyFile, boardCaddyfile(c, w, w.acme), x.b, {
        commands: [reloadOwn(n)],
        undo: [`sudo rmdir ${n.caddyDir} 2>/dev/null || true`, reloadOwn(n)],
      }),
      done: kept,
    },
    {
      step: mk('volumes', {
        commands: n.volumes.map(v => `sudo docker volume create --label ${ROLE_LABEL}=${n.caddyRole} ${v} >/dev/null`),
        skipIf: n.volumes.map(v => volumeOurs(n, v)),
        check: [`sudo docker volume inspect ${n.volumes.join(' ')} >/dev/null`],
        undo: n.volumes.map(v => `if ${volumeOurs(n, v)}; then sudo docker volume rm ${v} >/dev/null; fi`),
        touches: n.volumes.map(what => ({ kind: 'volume' as const, what })),
        record: n.volumes.map(name => ({ kind: 'volume' as const, name })),
      }),
      done: kept,
    },
    { step: runStep('run-caddy', n.caddyName, n.caddyRole, args, x.id, socketFolder(w.socket)), done: up },
    {
      step: mk('caddy-up', {
        commands: [
          `i=0; until [ "${running(n.caddyName)}" = true ] && sudo docker exec ${n.caddyName} wget -q -O /dev/null http://127.0.0.1:2019/config/ || [ "$i" -ge 30 ]; do i=$((i + 1)); sleep 1; done`,
          `if [ "$i" -ge 30 ]; then sudo docker logs --tail 30 ${n.caddyName}; fi`,
        ],
        check: [`sudo docker exec ${n.caddyName} wget -q -O /dev/null http://127.0.0.1:2019/config/`],
        timeoutS: 90,
      }),
      done: up,
    },
  )
  const relies: Rely[] = [
    ...(c === '1' || c === '4a' ? relyOn(f, n, 80) : []),
    ...(c === '1' || c === '1b' ? relyOn(f, n, 443) : []),
    ...(c === '4a' || c === '4b' ? relyOn(f, n, PORT_4) : []),
  ]
  if (c === '4b') {
    const nginx = f.nginx
    const served = nginx?.serverNames.includes(w.domain) === true
    const hosts = f.host.fetch === 'curl' ? fetchHosts(nginx?.serverNames ?? [], w.domain, movedFrom(x)) : []
    const listen = nginx?.listen80 ?? []
    const at = nginxAddress(listen)
    const nginxDone = x.same && served
    built.push(
      {
        step: ownFile('nginx-file', n.nginxFile, nginxFile(w, listen), x.b, {
          undo: ['if sudo nginx -t 2>/dev/null; then sudo systemctl reload nginx; fi'],
        }),
        done: nginxDone,
      },
      { step: mk('nginx-check', { commands: ['sudo nginx -t'] }), done: nginxDone },
      {
        step: mk('nginx-reload', {
          commands: [
            ...(hosts.length
              ? [`sudo install -d -m 700 ${q(x.b)}`, ...fetchInto(hosts, `${x.b}/nginx-before`, '127.0.0.1', true)]
              : []),
            'sudo systemctl reload nginx',
            ...(hosts.length
              ? ['sleep 1', ...compareWith(`${x.b}/nginx-before`, '127.0.0.1', { both: true }).slice(1)]
              : []),
          ],
          check: ['systemctl is-active --quiet nginx'],
          touches: [{ kind: 'reload', what: 'nginx' }],
          timeoutS: FETCH_BOTH_S,
        }),
        done: nginxDone,
      },
      {
        step: mk('acme-path', {
          commands: [
            // a server with wget alone asks by it, one with neither goes unchecked
            `r=${q(`${w.domain}:80:${resolveAt(at)}`)}`,
            `get() { if command -v curl >/dev/null; then curl -s -m 5 --resolve "$r" ${q(`http://${w.domain}${CHECK_PATH}`)}; elif command -v wget >/dev/null; then wget -q -O - -T 5 -t 1 --header "Host: \${r%%:80:*}" "http://\${r#*:80:}${CHECK_PATH}"; else echo agent-board; fi; }`,
            "if ! command -v curl >/dev/null && ! command -v wget >/dev/null; then echo 'There is no curl and no wget here: this check is skipped.'; fi",
            'for i in 1 2 3 4 5 6 7 8 9 10; do a=$(get || true); if [ "$a" = agent-board ]; then break; fi; sleep 2; done',
            `if [ "$a" != agent-board ]; then echo ${shQuote(`nginx does not hand ${CHECK_PATH} for ${w.domain} to the board's Caddy. It answered:`)} "$a"; false; fi`,
          ],
          timeoutS: 90,
        }),
        done: nginxDone,
      },
    )
    relies.push(...relyOn(f, n, 80), ...relyOn(f, n, PORT_4B_CHECK))
  }
  return { built, relies }
}

/** Where 4b fetches through nginx on 80: the loopback when nginx listens on all addresses, else its own. */
export function nginxAddress(listen80: string[]): string {
  const addresses = listen80.map(l => l.trim().split(/\s+/)[0] ?? '')
  if (addresses.length === 0 || addresses.some(a => /^(\d+|\*:\d+|0\.0\.0\.0:\d+)$/.test(a))) return '127.0.0.1'
  if (addresses.some(a => a.startsWith('[::]'))) return '::1'
  const ip = addresses[0]?.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') ?? ''
  return /^[0-9a-f.:]+$/i.test(ip) ? ip : '127.0.0.1'
}

/**
 * chgrp for the socket in its folder. The server mode's folder is the board's user's, a login that
 * can put a link to another socket (Docker's) in the socket's place: -h changes the link, never
 * what it points to. A tunnel's (its user has no shell) is as it was, byte for byte.
 */
const socketChgrp = (pair: Pair): string => (pair.server ? 'chgrp -h' : 'chgrp')

/** What's done of a case-2 or case-3 setup on the facts: their Caddy serves the domain already. */
const servedByThem = (x: Ctx): boolean => x.same && x.f.caddy?.hosts.includes(x.w.domain) === true

function caseTwo(x: Ctx, t: TheirCaddy): { built: Built[]; relies: Rely[] } | Manual[] {
  const { f, w, n } = x
  if (f.ports[443].kind !== 'unit') return ['twoConfigs']
  const unit = f.units.caddy
  const folder = socketFolder(w.socket)
  const group = unit ? unit.group || unit.user : ''
  const asRoot = !unit || unit.user === '' || unit.user === 'root'
  const done = servedByThem(x)
  const built: Built[] = [
    {
      step: ownFile('site-file', n.siteFile, siteFile(w), x.b, {
        undo: [`sudo rmdir ${n.siteDir} 2>/dev/null || true`],
      }),
      done,
    },
  ]
  // the folder's group: Look's, or the tunnel user's own when the run makes the folder
  const was = f.folder ? f.folder.group : x.stepOne?.folder ? userGroup(x) : ''
  if (!asRoot && was !== '' && group !== '' && was !== group) {
    const socket = (g: string): string =>
      `if sudo test -S ${q(w.socket)}; then sudo ${socketChgrp(w)} ${q(g)} ${q(w.socket)}; fi`
    built.push({
      step: mk(
        'folder-group',
        {
          commands: [
            `sudo install -d -m 700 ${q(x.b)}`,
            `stat -c %a ${q(folder)} | sudo tee ${q(`${x.b}/${FOLDER_MODE}`)} >/dev/null`,
            `sudo chgrp ${q(group)} ${q(folder)}`,
            socket(group),
            `sudo chmod 2750 ${q(folder)}`,
            `e=$(getent group ${q(group)} || true); if [ -n "\${e##*:}" ]; then echo "These members of Caddy's group can open the board's socket too (its login still asks them): $e"; fi`,
          ],
          skipIf: [`[ "$(stat -c %G ${q(folder)})" = ${q(group)} ]`],
          check: [`[ "$(stat -c %G ${q(folder)})" = ${q(group)} ]`],
          undo: [`sudo chgrp ${q(was)} ${q(folder)}`, socket(was), modeBack(`${x.b}/${FOLDER_MODE}`, folder)],
          touches: [{ kind: 'group', what: folder }],
          record: [{ kind: 'group', path: folder, from: was, to: group }],
        },
        { folder, group },
      ),
      done: false,
    })
  }
  const steps = chain(t, x.b, n, {
    edit: stripLine(n),
    add: n.importLine,
    present: x.update ? null : `sudo grep -qxF ${shQuote(n.importLine)} ${q(t.file)}`,
    out: movedFrom(x),
    into: w.domain,
    extraCheck: [],
    record: [{ kind: 'line', file: t.file, line: n.importLine }],
    touch: { kind: 'line', what: t.file },
    hosts: fetchHosts(f.caddy?.hosts ?? [], w.domain, movedFrom(x)),
    restoreSite: true,
    undo: false,
  })
  built.push(...steps.map(step => ({ step, done })))
  const relies: Rely[] = [
    ...relyOn(f, n, 443),
    ...(t.sha !== '' ? [{ kind: 'config' as const, path: t.file, sha: t.sha }] : []),
  ]
  return { built, relies }
}

function caseThree(x: Ctx, t: TheirCaddy, host: boolean): { built: Built[]; relies: Rely[] } | Manual[] {
  const { f, w, n } = x
  const id = f.caddy?.container ?? ''
  const container = containerOf(f, id)
  const network = host ? null : container ? helperNetwork(container) : null
  if (!host && network === null) return ['bridge']
  const args = socatRunArgs(network === null ? { host: true } : { network }, w, x.gid, x.id)
  const mine = ownContainer(f, n.socketName, n.socketRole)
  const up = runs(mine, args)
  const url = host ? `http://127.0.0.1:${n.port3b}/` : `http://${n.socketName}:${PORT_3A}/`
  const failed = 'bad address|refused|timed out|unable to resolve'
  const probe = `command -v wget >/dev/null || exit 0; wget -q -T 3 -O /dev/null ${url} 2>&1`
  const run = runStep('run-socat', n.socketName, n.socketRole, args, x.id, socketFolder(w.socket))
  if (network) run.touches.push({ kind: 'network', what: network })
  const upstream = host ? `127.0.0.1:${n.port3b}` : `${n.socketName}:${PORT_3A}`
  const done = servedByThem(x)
  const built: Built[] = [
    { step: pullStep('pull-socat', SOCAT_IMAGE), done: mine?.image === SOCAT_IMAGE },
    { step: run, done: up },
    {
      step: mk('reach-helper', {
        commands: [
          `if ! sudo docker exec ${q(id)} sh -c 'command -v wget' >/dev/null 2>&1; then echo "Your Caddy's image has no wget: this check is skipped."; fi`,
          `for i in 1 2 3 4 5; do out=$(sudo docker exec ${q(id)} sh -c ${shQuote(probe)} || true); if ! printf '%s\\n' "$out" | grep -Eqi ${q(failed)}; then break; fi; sleep 1; done`,
          `if printf '%s\\n' "$out" | grep -Eqi ${q(failed)}; then echo "$out"; false; fi`,
        ],
      }),
      done: up,
    },
  ]
  const steps = chain(t, x.b, n, {
    edit: stripBlock(n),
    add: markedBlock(w, upstream),
    present: x.update
      ? null
      : `[ "$(${blockText(n, t.file)} | sha256sum)" = "$(printf '%s\\n' ${lines(markedBlock(w, upstream))} | sha256sum)" ]`,
    out: movedFrom(x),
    into: w.domain,
    extraCheck: [wholeBlock(t.file, n)],
    record: [{ kind: 'block', file: t.file, begin: n.blockBegin, end: n.blockEnd }],
    touch: { kind: 'block', what: t.file },
    hosts: fetchHosts(f.caddy?.hosts ?? [], w.domain, movedFrom(x)),
    restoreSite: false,
    undo: false,
  })
  built.push(...steps.map(step => ({ step, done })))
  const relies: Rely[] = [
    ...relyOn(f, n, 443),
    { kind: 'container', port: null, id },
    ...(t.sha !== '' ? [{ kind: 'config' as const, path: t.file, sha: t.sha }] : []),
    ...(host ? relyOn(f, n, n.port3b) : []),
  ]
  return { built, relies }
}

function warningsFor(x: Ctx, c: SetupCase, steps: PlanStep[]): Text[] {
  const { f, w } = x
  const out: Text[] = []
  if (f.dns.domain.length === 0) out.push({ key: 'server.warn.noDns', params: { domain: w.domain } })
  else if (!f.dns.domain.some(a => f.dns.local.includes(a)))
    out.push({ key: 'server.warn.dns', params: { domain: w.domain, addresses: f.dns.domain.join(', ') } })
  if (steps.some(s => s.id === 'docker-install') && (f.host.forwarding || f.host.forwarders.length > 0))
    out.push({ key: 'server.warn.forwarding', params: { forwarders: f.host.forwarders.join(', ') || 'ip_forward' } })
  const ports = { '1': '80, 443', '1b': '443', '4a': `80, ${PORT_4}`, '4b': `${PORT_4}` } as Record<string, string>
  const open = ports[c]
  if (open) out.push({ key: 'server.warn.ports', params: { ports: open } })
  if (c === '3a' || c === '3b') out.push({ key: 'server.warn.tcpHop' })
  if (c === '3a') {
    const net = steps.find(s => s.id === 'run-socat')?.touches.find(t => t.kind === 'network')?.what ?? ''
    out.push({ key: 'server.warn.composeDown', params: { network: net } })
  }
  if ((c === '2' || c === '3a' || c === '3b' || c === '4b') && f.host.fetch !== 'curl')
    out.push({ key: 'server.warn.noFetch' })
  if (steps.some(s => s.id === 'fetch-before')) out.push(...someHosts(f.caddy?.hosts ?? [], w.domain, movedFrom(x)))
  if (c === '4b' && f.host.fetch === 'curl') out.push(...someHosts(f.nginx?.serverNames ?? [], w.domain, movedFrom(x)))
  if (f.folder && f.folder.members.length > 0)
    out.push({
      key: 'server.warn.groupMembers',
      params: { group: f.folder.group, members: f.folder.members.join(', ') },
    })
  const unit = f.units.caddy
  if (c === '2' && (!unit || unit.user === '' || unit.user === 'root')) out.push({ key: 'server.warn.caddyRoot' })
  return out
}

const touchOf = (i: RecordItem): Touch => {
  switch (i.kind) {
    case 'file':
      return { kind: 'file', what: i.path }
    case 'line':
      return { kind: 'line', what: i.file }
    case 'block':
      return { kind: 'block', what: i.file }
    case 'backup':
      return { kind: 'backup', what: i.of }
    case 'group':
      return { kind: 'group', what: i.path }
    case 'container':
      return { kind: 'container', what: i.name }
    case 'volume':
      return { kind: 'volume', what: i.name }
    case 'image':
      return { kind: 'image', what: i.ref }
    case 'docker':
      return { kind: 'package', what: i.packages.join(' ') }
    case 'user':
      return { kind: 'user', what: i.name }
    case 'folder':
      return { kind: 'folder', what: i.path }
    case 'keys':
      return { kind: 'file', what: i.path }
    case 'fence':
      return i.path === SSHD_CONFIG ? { kind: 'block', what: i.path } : { kind: 'file', what: i.path }
  }
}

function checkId(id: string): void {
  if (!PLAIN_ID.test(id)) throw new Error(`not a plain id: ${JSON.stringify(id)}`)
}

/** The plan for the facts Look found; a choice the board does not make itself gives its reasons. */
export function buildPlan(
  f: ServerFacts,
  w: Wanted,
  o: { id: string; docker: boolean },
): Plan | { case: null; why: Manual[] } {
  checkWanted(w)
  checkId(o.id)
  const choice = chooseCase(f, w)
  const raw = f.record !== null && f.record !== undefined ? setupRecord(f.record) : null
  if (choice.case === null) {
    // a run that did not finish: its Undo first; Look again after it
    if (choice.why.length === 1 && choice.why[0] === 'interrupted' && raw) {
      const p = undoPlan(raw, f, { id: o.id, removeDocker: false, removeEdited: false })
      return { ...p, warnings: [{ key: 'server.warn.interrupted' }, ...p.warnings] }
    }
    return choice
  }
  const c = choice.case
  const mine = raw && whose(raw, w) !== 'other' ? raw : null
  const old = mine && holdsSetup(mine) ? mine : null
  const who = old ? whose(old, w) : null
  const needs = stepOneNeeds(f, w)
  const n = namesOf(w)
  const x: Ctx = {
    f,
    w,
    n,
    id: o.id,
    b: `${n.backups}/${o.id}`,
    // a folder the run makes has its gid only on the server
    gid: needs?.folder ? RUN_GID : gidWord(f),
    old,
    update: who === 'update',
    same: who === 'same',
    stepOne: needs,
  }
  let made: { built: Built[]; relies: Rely[] } | Manual[]
  if (c === '2' || c === '3a' || c === '3b') {
    const t = theirCaddy(f, n)
    if (!t) return manual(['twoConfigs'])
    made = c === '2' ? caseTwo(x, t) : caseThree(x, t, c === '3b')
  } else {
    if (c === '4b' && !f.nginx) return manual(['other80'])
    made = ownSteps(x, c)
  }
  if (Array.isArray(made)) return manual(made)
  const carried = mine ? dedupe(mine.items) : []
  // step 1's parts the server lacks come first: the case's steps need the user and its folder
  const first = needs ? stepOneSteps(x, needs) : { built: [], relies: [] }
  const relies = [...first.relies, ...made.relies]
  const built = [...first.built, ...made.built]
  const steps = [guard(relies, carried), ...built.map(b => b.step)]
  const nothing = x.same && built.every(b => b.done)
  const four = c === '4a' || c === '4b'
  const ticks: Plan['ticks'] = steps.some(s => s.id === 'docker-install') && !o.docker ? ['docker'] : []
  return {
    id: o.id,
    kind: nothing ? 'nothing' : x.update ? 'update' : 'apply',
    case: c,
    address: ADDRESS(w, c),
    publicPort: four ? PORT_4 : null,
    relies: relies.map(r => relyLine(r).said),
    steps,
    undoTouches: dedupeTouches([
      ...steps.slice(1).flatMap(s => s.record.map(touchOf)),
      ...(steps.some(s => s.id === 'sshd-fence') ? [{ kind: 'reload' as const, what: 'sshd' }] : []),
      ...(c === '2' || c === '3a' || c === '3b' ? [{ kind: 'reload' as const, what: f.caddy?.hostPath ?? '' }] : []),
      ...(c === '4b' ? [{ kind: 'reload' as const, what: 'nginx' }] : []),
    ]),
    warnings: warningsFor(x, c, steps),
    ticks,
  }
}

function dedupeTouches(touches: Touch[]): Touch[] {
  const seen = new Set<string>()
  return touches.filter(t => {
    const key = `${t.kind} ${t.what}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// ---------------------------------------------------------------------------------------------
// Undo

/** A file of the board's goes when it is as the board wrote it, or when the owner said so. */
function dropFile(path: string, sha: string, removeEdited: boolean): string {
  if (removeEdited) return `sudo rm -f ${q(path)}`
  return `if [ "${hashOf(path)}" = ${sha} ]; then sudo rm -f ${q(path)}; else echo ${q(`${path} was changed since the board wrote it: kept.`)}; fi`
}

/**
 * Undo from the record (call 22): newest first; the board's line or block out of their file as it
 * is now (never the backup written back), checked, their Caddy reloaded; containers and volumes by
 * name and label; images the board pulled and nothing uses; the folder's group back; Docker only
 * when ticked; /etc/agent-board last. The last step lists what the owner made by hand, not run.
 */
export function undoPlan(
  r: SetupRecord,
  f: ServerFacts,
  o: { id: string; removeDocker: boolean; removeEdited: boolean },
): Plan {
  checkWanted({ user: r.pair.user, socket: r.pair.socket, domain: r.domain, publicPort: r.publicPort })
  checkId(o.id)
  const n = namesOf(r.pair)
  const items = withEdit(r, f, dedupe(r.items))
  const b = `${n.backups}/${o.id}`
  const relies: Rely[] = []
  const warnings: Text[] = []
  /** A warning once, however many steps give it. */
  const warn = (more: Text[]): void => {
    for (const w of more) if (!warnings.some(x => x.key === w.key)) warnings.push(w)
  }
  const steps: PlanStep[] = []
  const done = new Set<string>()
  const dockerItem = items.find(i => i.kind === 'docker')
  const onlyOurs = (f.docker?.containers ?? []).every(c => isMine(n, c.labels[ROLE_LABEL]))
  const offerDocker = dockerItem !== undefined && onlyOurs
  const files = items.filter(i => i.kind === 'file')
  const theirFile = theirCaddy(f, n)?.file
  // newest first; step 1's parts last whatever run made them (the case's parts use the user and
  // its folder): the keys file first of them, so an Undo cut short never leaves the board's key
  // able to log in without the fence; the user last
  const last = ['keys', 'fence', 'folder', 'user']
  const order = (i: RecordItem): number => last.indexOf(i.kind) + 1
  for (const item of [...items].reverse().sort((a, b) => order(a) - order(b))) {
    switch (item.kind) {
      case 'line':
      case 'block': {
        const t = theirCaddy(f, n)
        const theirs = t !== null && t.file === item.file
        if (!theirs) warnings.push({ key: 'server.warn.notTheirConfig', params: { file: item.file } })
        const plain: TheirCaddy = t && theirs ? t : bareFile(item.file)
        const line = item.kind === 'line'
        steps.push(
          ...chain(plain, b, n, {
            edit: line ? stripLine(n) : stripBlock(n),
            add: null,
            present: line
              ? `! sudo grep -qxF ${shQuote(n.importLine)} ${q(item.file)}`
              : `! sudo grep -qx ${shQuote(n.blockEnd)} ${q(item.file)}`,
            out: r.domain,
            into: null,
            extraCheck: line ? [] : [wholeBlock(item.file, n)],
            record: [item],
            touch: { kind: item.kind, what: item.file },
            hosts: theirs ? fetchHosts(f.caddy?.hosts ?? [], r.domain) : [],
            restoreSite: false,
            undo: true,
          }),
        )
        if (theirs && t) {
          if (t.sha !== '') relies.push({ kind: 'config', path: t.file, sha: t.sha })
          relies.push(...relyOn(f, n, 443))
          if (t.live && t.fetch) warn(someHosts(f.caddy?.hosts ?? [], r.domain))
        }
        break
      }
      case 'file': {
        const id =
          item.path === n.nginxFile ? 'drop-nginx-file' : item.path === n.siteFile ? 'drop-site-file' : 'drop-caddyfile'
        const dir = item.path === n.siteFile ? n.siteDir : item.path === n.caddyFile ? n.caddyDir : null
        const nginx = item.path === n.nginxFile
        const drop = dropFile(item.path, item.sha256, o.removeEdited)
        // a copy first, which the rollback puts back (only where the file is gone)
        const saved = `${b}/${item.path.slice(item.path.lastIndexOf('/') + 1)}.dropped`
        const hosts = nginx && f.host.fetch === 'curl' ? fetchHosts(f.nginx?.serverNames ?? [], r.domain) : []
        if (nginx && f.host.fetch === 'curl') warn(someHosts(f.nginx?.serverNames ?? [], r.domain))
        // board.caddy stays while a Caddyfile imports it: their Caddy would not start without it
        const importers = [
          ...new Set([
            ...items.flatMap(i => (i.kind === 'line' ? [i.file] : [])),
            ...(theirFile && isPlainPath(theirFile) ? [theirFile] : []),
          ]),
        ]
        steps.push(
          mk(
            id,
            {
              commands: [
                ...(item.path === n.siteFile && importers.length
                  ? [
                      `if ${importsSite(n, importers)}; then echo ${q(`${n.siteFile} stays: a Caddyfile still imports it.`)}; false; fi`,
                    ]
                  : []),
                `sudo install -d -m 700 ${q(b)}`,
                `if sudo test -f ${q(item.path)}; then sudo cp -p ${q(item.path)} ${q(saved)}; fi`,
                ...(hosts.length ? fetchInto(hosts, `${b}/nginx-before`, '127.0.0.1', true) : []),
                item.path === n.siteFile
                  ? // an import moved by hand to another file of theirs still needs it: kept, and said
                    `e=$(sudo grep -rEls --exclude-dir=${n.siteDir.slice(n.siteDir.lastIndexOf('/') + 1)} --exclude='.*' ${shQuote(importsRe(n))} ${dirOf(n.siteDir)}/ | head -n 1); if [ -n "$e" ]; then echo "${n.siteFile} stays: $e still imports it."; elif sudo test -e ${q(item.path)}; then ${drop}; fi`
                  : `if sudo test -e ${q(item.path)}; then ${drop}; fi`,
                `sudo rm -f ${q(`${item.path}.part`)}`,
                ...(dir ? [`sudo rmdir ${q(dir)} 2>/dev/null || true`] : []),
                ...(nginx
                  ? [
                      'sudo nginx -t',
                      'sudo systemctl reload nginx',
                      ...(hosts.length
                        ? ['sleep 1', ...compareWith(`${b}/nginx-before`, '127.0.0.1', { both: true }).slice(1)]
                        : []),
                    ]
                  : []),
              ],
              skipIf: nginx ? [] : [`! sudo test -e ${q(item.path)}`],
              undo: [
                `if sudo test -f ${q(saved)} && ! sudo test -e ${q(item.path)}; then ${dir ? `sudo install -d -m 755 ${q(dir)}; ` : ''}${copyWhole(saved, item.path)}; fi`,
                ...(nginx ? ['if sudo nginx -t 2>/dev/null; then sudo systemctl reload nginx; fi'] : []),
              ],
              touches: [
                { kind: 'file', what: item.path },
                ...(nginx ? [{ kind: 'reload' as const, what: 'nginx' }] : []),
              ],
              record: [item],
              timeoutS: nginx ? FETCH_BOTH_S : 60,
            },
            { file: item.path },
          ),
        )
        break
      }
      case 'container': {
        const caddy = item.name === n.caddyName
        const role = caddy ? n.caddyRole : n.socketRole
        const id = caddy ? 'drop-caddy' : 'drop-socket'
        steps.push(
          mk(
            id,
            {
              commands: [
                `if ${isOursCmd(item.name, role)}; then sudo docker rm -f ${item.name} >/dev/null; elif sudo docker inspect ${item.name} >/dev/null 2>&1; then echo ${q(`${item.name} has not the board's label: kept.`)}; fi`,
              ],
              touches: [{ kind: 'container', what: item.name }],
              record: [item],
              timeoutS: 120,
            },
            { container: item.name },
          ),
        )
        break
      }
      case 'volume': {
        if (done.has('volume')) break
        done.add('volume')
        const volumes = items.filter(i => i.kind === 'volume')
        steps.push(
          mk('drop-volumes', {
            commands: volumes.map(
              v => `if ${volumeOurs(n, v.name)}; then sudo docker volume rm ${v.name} >/dev/null; fi`,
            ),
            touches: volumes.map(v => touchOf(v)),
            record: volumes,
          }),
        )
        break
      }
      case 'image': {
        if (done.has('image')) break
        done.add('image')
        const pulled = items.filter((i): i is Extract<RecordItem, { kind: 'image' }> => i.kind === 'image' && !i.before)
        if (!pulled.length) break
        steps.push(
          mk('drop-images', {
            commands: pulled.map(
              i =>
                `if sudo docker image inspect ${q(i.ref)} >/dev/null 2>&1; then sudo docker image rm ${q(i.ref)} >/dev/null 2>&1 || echo ${q(`${i.ref} is in use: kept.`)}; fi`,
            ),
            touches: pulled.map(touchOf),
            record: items.filter(i => i.kind === 'image'),
            timeoutS: 120,
          }),
        )
        break
      }
      case 'group': {
        const socket = `if sudo test -S ${q(r.pair.socket)}; then sudo ${socketChgrp(r.pair)} ${q(item.from)} ${q(r.pair.socket)}; fi`
        steps.push(
          mk(
            'group-back',
            {
              commands: [
                `if [ "$(stat -c %G ${q(item.path)})" = ${q(item.to)} ]; then sudo chgrp ${q(item.from)} ${q(item.path)}; fi`,
                socket,
                modeBack(`${n.backups}/*/${FOLDER_MODE}`, item.path),
              ],
              touches: [{ kind: 'group', what: item.path }],
              record: [item],
            },
            { folder: item.path, group: item.from },
          ),
        )
        break
      }
      case 'docker': {
        if (!o.removeDocker || !offerDocker) break
        steps.push(
          mk('drop-docker', {
            commands: [
              `if [ -n "$(sudo docker ps -aq)$(sudo docker volume ls -q)$(sudo docker images -q)" ]; then echo "Docker holds containers, volumes or images that are not the board's: Docker stays."; else sudo env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 purge -y ${item.packages.join(' ')} && sudo rm -f ${item.files.join(' ')} && sudo rm -rf /var/lib/docker /var/lib/containerd; fi`,
            ],
            touches: [touchOf(item), ...item.files.map(what => ({ kind: 'file' as const, what }))],
            record: [item],
            timeoutS: 900,
          }),
        )
        break
      }
      case 'backup':
        break
      case 'fence':
        steps.push(dropFence(item.path, b))
        break
      case 'keys':
        steps.push(
          mk(
            'drop-keys',
            {
              commands: [
                `sudo install -d -m 700 ${q(b)}`,
                `if sudo test -f ${q(item.path)}; then sudo cp -p ${q(item.path)} ${q(`${b}/keys.dropped`)}; fi`,
                `sudo rm -f ${q(item.path)} ${q(`${item.path}.part`)}`,
                ...(item.dir ? [`sudo rmdir ${KEYS_DIR} 2>/dev/null || true`] : []),
              ],
              skipIf: [`! sudo test -e ${q(item.path)}`],
              undo: [
                `if sudo test -f ${q(`${b}/keys.dropped`)} && ! sudo test -e ${q(item.path)}; then sudo test -d ${KEYS_DIR} || sudo install -d -m 755 ${KEYS_DIR}; ${copyWhole(`${b}/keys.dropped`, item.path)}; fi`,
              ],
              touches: [{ kind: 'file', what: item.path }],
              record: [item],
            },
            { file: item.path },
          ),
        )
        break
      case 'folder': {
        const u = q(r.pair.user)
        steps.push(
          mk(
            'drop-folder',
            {
              commands: dropFolder(item.path, r.pair.socket),
              skipIf: [`! sudo test -d ${q(item.path)}`],
              // its rollback (a later step of this Undo failing): the folder again, for the user still there
              undo: [
                `if ! sudo test -d ${q(item.path)} && getent passwd ${u} >/dev/null; then sudo install -d -m 2750 -o ${u} -g "$(id -gn ${u})" ${q(item.path)}; fi`,
              ],
              touches: [{ kind: 'folder', what: item.path }],
              record: [item],
            },
            { folder: item.path },
          ),
        )
        break
      }
      case 'user':
        steps.push(
          mk(
            'drop-user',
            {
              commands: dropUser(item.name),
              skipIf: [`! getent passwd ${q(item.name)} >/dev/null`],
              touches: [{ kind: 'user', what: item.name }],
              record: [item],
            },
            { user: item.name },
          ),
        )
        break
    }
  }
  const folder = socketFolder(r.pair.socket)
  const made = (kind: RecordItem['kind']): boolean => items.some(i => i.kind === kind)
  // what was there before the board made anything of step 1 (by hand, or an older board's paste);
  // in the server mode, the installer's own (its Undo takes the user and the folder)
  const byHand = r.pair.server
    ? []
    : [
        ...(made('keys') ? [] : [`sudo rm -f ${q(keysFile(r.pair.user))}`]),
        ...(made('folder') ? [] : [`sudo rm -rf ${q(folder)}`]),
        ...(made('user') ? [] : [`sudo userdel ${q(r.pair.user)}`]),
        ...(made('fence')
          ? []
          : [
              `# and the "Match User ${r.pair.user}" block at the end of /etc/ssh/sshd_config, by hand; then:`,
              `sudo sshd -t && ${SSHD_RELOAD}`,
            ]),
      ]
  steps.push(
    mk('forget', {
      commands: [
        `if ${noneCut(n)}; then sudo rm -rf ${n.backups}; else echo ${q(`A run was cut short while it wrote your Caddyfile, and the file has changed since. Check it: as it was before that run it is in ${n.backups}, which stays.`)}; fi`,
        `sudo rm -rf ${n.record} ${n.caddyDir}`,
        `# the runs' scripts and logs go with the folder: sudo rm -rf ${n.dir}`,
      ],
      touches: [{ kind: 'file', what: n.record }],
      record: items,
    }),
    ...(byHand.length
      ? [
          mk(BY_HAND_ID, {
            commands: ['# what was there before the board, if you want it gone too:', ...byHand],
            skipIf: BY_HAND,
          }),
        ]
      : []),
  )
  const ticks: Plan['ticks'] = [
    ...(offerDocker ? ['removeDocker' as const] : []),
    ...(files.length ? ['removeEdited' as const] : []),
  ]
  return {
    id: o.id,
    kind: 'undo',
    case: r.case,
    address: r.address,
    publicPort: r.publicPort,
    relies: relies.map(x => relyLine(x).said),
    steps: [guard(relies, items), ...steps],
    undoTouches: [],
    warnings,
    ticks,
  }
}

/**
 * A record of case 2 or 3 with the line or block in their file named, even when its run was cut
 * short before it recorded it (a run of an earlier board, or one stopped between its backup and its
 * write): the file its backup is of, else the Caddyfile Look found. Undo takes it out only where it
 * is there (its backup step skips when it is not), so naming it once too often changes nothing.
 */
function withEdit(r: SetupRecord, f: ServerFacts, items: RecordItem[]): RecordItem[] {
  const kind = r.case === '2' ? 'line' : r.case === '3a' || r.case === '3b' ? 'block' : null
  if (kind === null || items.some(i => i.kind === kind)) return items
  const backup = items.find((i): i is Extract<RecordItem, { kind: 'backup' }> => i.kind === 'backup')
  const file = backup?.of ?? theirCaddy(f)?.file
  if (file === undefined || !isPlainPath(file)) return items
  const n = namesOf(r.pair)
  return [
    ...items,
    kind === 'line'
      ? { kind: 'line', file, line: n.importLine }
      : { kind: 'block', file, begin: n.blockBegin, end: n.blockEnd },
  ]
}

/** Their file when Look found no Caddy using it: the line or block comes out, nothing is reloaded. */
function bareFile(file: string): TheirCaddy {
  return {
    live: false,
    file,
    sha: '',
    candidate: null,
    candidateCfg: file,
    cfg: file,
    validate: () => '',
    adapt: '',
    reload: [],
    isUp: '',
    address: '127.0.0.1',
    fetch: false,
  }
}

// ---------------------------------------------------------------------------------------------
// Do it myself without Look (call 28)

const P_FILE = '<your Caddyfile>'
const P_INSIDE = '<its Caddyfile inside the container>'
const P_CONTAINER = '<your Caddy container>'
const P_NETWORK = '<your network>'
const P_GROUP = '<the folder group>'
const P_PROGRAM = '<the program>'

/** For "Do it myself" without Look: facts whose unknowns are `<placeholders>`. */
export function manualFacts(c: SetupCase, distro: 'debian' | 'ubuntu'): ServerFacts {
  const free: Holder = { kind: 'free' }
  const other: Holder = { kind: 'process', program: P_PROGRAM }
  const facts: ServerFacts = {
    distro: { id: distro, version: '<version>', codename: '<codename>', arch: '', supported: true },
    ports: { 80: free, 443: free, 8443: free, 8480: free, 8481: free },
    docker: null,
    systemd: true,
    units: { caddy: null, nginx: null },
    fence: {},
    folder: { mode: '2750', owner: '<user>', group: P_GROUP, gid: Number.NaN, members: [] },
    socket: null,
    record: null,
    lockHeld: false,
    host: {
      selinux: null,
      forwarding: false,
      forwarders: [],
      fetch: null,
      missing: [],
      sudo: 'sudo',
      coreutils: 'gnu',
      conflicts: [],
    },
    dns: { domain: [], local: [] },
    caddy: null,
    nginx: null,
  }
  const caddyFacts = {
    adapter: 'caddyfile',
    resume: false,
    version: 'v2',
    hosts: [],
    adminOff: false,
    autoHttpsOff: false,
    sha256: '',
    endsWithNewline: true,
    address: '127.0.0.1',
  }
  switch (c) {
    case '1':
      return facts
    case '1b':
      return { ...facts, ports: { ...facts.ports, 80: other } }
    case '2': {
      const holder: Holder = { kind: 'unit', unit: 'caddy.service', program: 'caddy' }
      return {
        ...facts,
        ports: { ...facts.ports, 80: holder, 443: holder },
        units: {
          caddy: {
            execStart: ['/usr/bin/caddy', 'run', '--environ', '--config', P_FILE],
            execReload: [],
            user: 'caddy',
            group: 'caddy',
            active: 'active',
            workingDirectory: '',
          },
          nginx: null,
        },
        caddy: { ...caddyFacts, where: 'unit', container: null, config: P_FILE, hostPath: P_FILE, mount: null },
      }
    }
    case '3a':
    case '3b': {
      const host = c === '3b'
      const holder: Holder = { kind: 'container', id: P_CONTAINER, program: 'caddy' }
      return {
        ...facts,
        ports: { ...facts.ports, 80: holder, 443: holder },
        docker: {
          version: '',
          podman: false,
          rootless: false,
          userns: false,
          containers: [
            {
              id: P_CONTAINER,
              name: P_CONTAINER,
              image: 'caddy',
              cmd: [],
              hostNetwork: host,
              networks: host ? [] : [{ name: P_NETWORK, driver: 'bridge', userDefined: true }],
              mounts: [],
              ports: [],
              labels: {},
            },
          ],
        },
        caddy: {
          ...caddyFacts,
          where: 'container',
          container: P_CONTAINER,
          config: P_INSIDE,
          hostPath: P_FILE,
          mount: 'file',
        },
      }
    }
    case '4a':
      return { ...facts, ports: { ...facts.ports, 443: other } }
    case '4b': {
      const nginx: Holder = { kind: 'unit', unit: 'nginx.service', program: 'nginx' }
      return {
        ...facts,
        ports: { ...facts.ports, 443: other, 80: nginx },
        nginx: { confD: true, listen80: ['80'], serverNames: [] },
      }
    }
  }
}

/** Each placeholder of `manualFacts(c, …)`'s plan with the command that finds its value (the folder's, of the tunnel's socket). */
export function placeholderFinders(c: SetupCase, socket: string): { placeholder: string; command: string }[] {
  const folder = q(socketFolder(socket))
  const gid = { placeholder: '<gid>', command: `stat -c %g ${folder}` }
  const inspect = (what: string): string => `docker inspect -f '${what}' '${P_CONTAINER}'`
  switch (c) {
    case '2':
      return [
        { placeholder: P_FILE, command: 'systemctl show caddy -p ExecStart' },
        { placeholder: P_GROUP, command: `stat -c %G ${folder}` },
      ]
    case '3a':
    case '3b':
      return [
        { placeholder: P_CONTAINER, command: 'docker ps --format "{{.ID}} {{.Names}} {{.Image}} {{.Ports}}"' },
        { placeholder: P_FILE, command: inspect('{{json .Mounts}}') },
        { placeholder: P_INSIDE, command: inspect('{{json .Config.Cmd}}') },
        ...(c === '3a' ? [{ placeholder: P_NETWORK, command: inspect('{{json .NetworkSettings.Networks}}') }] : []),
        gid,
      ]
    default:
      return [gid]
  }
}

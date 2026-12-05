// #1145: paths and repository identities belong to the computer that will run the process.
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { type checkoutOrigin, localCheckoutOrigin } from '../../adapters/node-repo.ts'
import type { NodeConfig } from '../../core/nodes.ts'
import { expandHome } from '../node/status.ts'

type Roots = Pick<NodeConfig, 'workRoot' | 'worktreeRoot' | 'repos'>
type Folder = { ok: true; path: string }
type Refusal = { ok: false; why: string }
type Result = Folder | Refusal

export interface FolderFacts {
  home?: string
  platform?: string
  /** Returns a directory's native realpath, throws ENOENT for a missing path and rejects non-directories. */
  realDir?: (path: string) => string
  origin?: typeof checkoutOrigin
}

function realDirectory(path: string): string {
  // lstat distinguishes missing paths from dangling links. Once an entry exists, any failure
  // resolving it (including a dangling junction) must stop creation beneath it.
  lstatSync(path)
  try {
    const real = realpathSync.native(path)
    if (statSync(real).isDirectory()) return real
  } catch {}
  throw new Error('not a resolvable directory')
}

const refuse = (why: string): Refusal => ({ ok: false, why: `Project folders: ${why}` })

export function projectFolders(config: Roots, facts: FolderFacts = {}) {
  const platform = facts.platform ?? process.platform
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const home = facts.home ?? homedir()
  const realDir = facts.realDir ?? realDirectory
  const originOf = facts.origin ?? localCheckoutOrigin
  const expand = (value: string): string => {
    const result = /^~(?:$|[\\/])/.test(value) ? expandHome(value, home, platform) : value
    return (windows ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(result) : path.isAbsolute(result)) ? result : ''
  }
  const real = (dir: string): string | null => {
    try {
      return realDir(dir)
    } catch {
      return null
    }
  }
  const inRoot = (root: string, dir: string): boolean => {
    const below = path.relative(root, dir)
    return below !== '..' && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below)
  }
  const same = (left: string, right: string): boolean => path.relative(left, right) === ''
  const work = expand(config.workRoot)
  const mappings = Object.entries(config.repos ?? {}).map(([address, dir]) => ({
    address: address.toLowerCase(),
    dir: expand(dir),
  }))
  const worktree = config.worktreeRoot ? expand(config.worktreeRoot) : work ? path.join(work, 'worktree') : ''
  const canonical = (dir: string): string | null => (dir ? real(dir) : null)
  const roots = (): string[] =>
    [work, ...(config.worktreeRoot ? [worktree] : []), ...mappings.map(m => m.dir)]
      .map(canonical)
      .filter((dir): dir is string => dir !== null)

  function existing(value: string | null | undefined): Result {
    if (!value) return refuse('the working folder is unknown. Choose an existing project folder on this device.')
    const absolute = expand(value)
    const dir = canonical(absolute)
    if (!dir) return refuse(`cannot resolve the directory "${value}" on this device.`)
    return roots().some(root => inRoot(root, dir))
      ? { ok: true, path: dir }
      : refuse(`"${value}" resolves to "${dir}", outside the configured roots on this device.`)
  }

  function inside(root: string, value: string): Result {
    const dir = existing(value)
    return !dir.ok || inRoot(root, dir.path) ? dir : refuse(`"${value}" resolves outside its checkout at "${root}".`)
  }

  /** For creation, resolve the nearest existing parent, then rebuild and check the missing suffix. */
  function destination(value: string, allowed: string[], insideOnly = false): (Folder & { parent: string }) | Refusal {
    let candidate = expand(value)
    if (candidate.split(windows ? /[\\/]/ : '/').some(part => part === '..' || part === '.')) candidate = ''
    const accepts = (dir: string): boolean =>
      allowed.some(root => inRoot(root, dir) && (!insideOnly || !same(root, dir)))
    const missing: string[] = []
    while (candidate) {
      try {
        const parent = realDir(candidate)
        const target = path.join(parent, ...missing)
        if (allowed.some(root => inRoot(root, parent)) && accepts(target)) return { ok: true, path: target, parent }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break
        const part = path.basename(candidate)
        const parent = path.dirname(candidate)
        if (
          parent === candidate ||
          part === '.' ||
          part === '..' ||
          (windows &&
            (/[<>:"|?*]|[. ]$/.test(part) || /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part)))
        )
          break
        missing.unshift(part)
        candidate = parent
      }
    }
    return refuse(`cannot place "${value}" below an existing allowed parent on this device.`)
  }

  async function mapped(address: string): Promise<Result | null> {
    const mapping = mappings.find(m => m.address === address)
    if (!mapping) return null
    const dir = existing(mapping.dir)
    if (!dir.ok)
      return refuse(
        `the configured checkout for ${address} is unavailable at "${mapping.dir}". Check node.repos on this device.`,
      )
    const got = await originOf(dir.path).catch(() => null)
    const root = got && canonical(got.root)
    if (!root || !same(root, dir.path) || got?.origin?.toLowerCase() !== address)
      return refuse(
        `"${mapping.dir}" must be the checkout of ${address}. Check its Git origin and node.repos on this device.`,
      )
    return dir
  }

  async function linkedCheckout(root: string, value: string): Promise<Result> {
    const dir = existing(value)
    if (!dir.ok) return dir
    const got = await originOf(dir.path).catch(() => null)
    const common = got && canonical(got.root)
    return common && same(common, root) ? dir : refuse(`"${value}" is not a worktree of "${root}".`)
  }

  async function cwd(value: string | null | undefined): Promise<Result> {
    const dir = existing(value)
    if (!dir.ok) return dir
    const got = await originOf(dir.path).catch(() => null)
    const address = got?.origin?.toLowerCase()
    const containing = mappings.filter(m => {
      const root = canonical(m.dir)
      return root && inRoot(root, dir.path)
    })
    if (containing.length && !containing.some(m => m.address === address))
      return refuse(
        `"${value}" must belong to ${containing.map(m => m.address).join(' or ')}. Check its Git origin on this device.`,
      )
    const registered = address ? await mapped(address) : null
    if (registered) {
      if (!registered.ok) return registered
      const root = got && canonical(got.root)
      if (!root || !same(root, registered.path))
        return refuse(
          `"${value}" is a different checkout of ${address}. Use "${registered.path}" or one of its worktrees.`,
        )
    }
    return dir
  }

  async function repository(address: string): Promise<Result> {
    const registered = await mapped(address.toLowerCase())
    if (registered) return registered
    const dir = existing(work && path.join(work, ...address.split('/')))
    if (!dir.ok)
      return refuse(
        `no existing checkout for ${address} on this device. Configure node.repos or check out the project first.`,
      )
    const got = await originOf(dir.path).catch(() => null)
    const root = got && canonical(got.root)
    if (!root || !same(root, dir.path) || got?.origin?.toLowerCase() !== address.toLowerCase())
      return refuse(`"${dir.path}" must be the checkout of ${address}. Check its Git origin on this device.`)
    return dir
  }

  async function newProject(value: string) {
    const root = canonical(work)
    if (!root) return refuse('node.workRoot must be an existing directory on this device.')
    const target = destination(value, [root], true)
    if (!target.ok) return target
    const parent = await cwd(target.parent)
    return parent.ok ? target : parent
  }

  async function createProject(value: string): Promise<Result> {
    const target = await newProject(value)
    if (!target.ok) return target
    mkdirSync(target.path, { recursive: true })
    return cwd(target.path)
  }

  return {
    existing,
    contains: inRoot,
    inside,
    linkedCheckout,
    cwd,
    repository,
    worktree,
    // Preserve the worktree layout of the caller where it fits. A configured worktreeRoot is an
    // allowed root even when it is on another volume.
    worktreeDestination: (value: string): Result => destination(value, roots()),
    newProject,
    createProject,
    hints: () => [work, ...mappings.map(m => m.dir)].filter(Boolean),
  }
}

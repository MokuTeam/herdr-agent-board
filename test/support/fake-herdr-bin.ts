// The fakes as real executables: Bun has no preload for a non-script argv, and HERDR_BIN_PATH
// (BOARD_SSH_BIN_PATH, …) is run with execFile on every OS. Each is compiled once per hash of its
// sources and kept in the temp dir, so repeated runs skip both the build and the antivirus scan of a new exe.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const herdrSource = fileURLToPath(new URL('./fake-herdr.ts', import.meta.url))
const building = new Map<string, Promise<string>>()

/** `file` and the files of the repo it imports (fake-ssh.ts has fake-root-prep.ts), theirs too. */
function sourcesOf(file: string, found = new Set<string>()): Set<string> {
  if (found.has(file)) return found
  found.add(file)
  for (const { path } of new Bun.Transpiler({ loader: 'ts' }).scanImports(readFileSync(file, 'utf8')))
    if (path.startsWith('.')) sourcesOf(resolve(dirname(file), path), found)
  return found
}

async function build(source: string, name: string, fileName?: string): Promise<string> {
  const sha = createHash('sha256')
  for (const file of sourcesOf(source)) sha.update(readFileSync(file))
  const hash = sha.digest('hex').slice(0, 12)
  const ext = process.platform === 'win32' ? '.exe' : ''
  const cache = join(tmpdir(), 'agent-board-test')
  const dir = fileName ? join(cache, `${name}-${hash}`) : cache
  const base = fileName ?? `${name}-${hash}`
  const target = join(dir, `${base}${ext}`)
  if (existsSync(target)) return target
  mkdirSync(dir, { recursive: true })
  // Built under a private name, then renamed: a parallel run never sees a half-written exe.
  const part = join(dir, `${base}.${process.pid}.${Date.now()}${ext}`)
  const proc = Bun.spawn([process.execPath, 'build', '--compile', source, '--outfile', part], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code !== 0) throw new Error(`Compiling ${name} failed (${code}): ${stdout}${stderr}`)
  try {
    renameSync(part, target)
  } catch (err) {
    rmSync(part, { force: true })
    if (!existsSync(target)) throw err
  }
  return target
}

/** `source` (hashed with what it imports of the repo's) compiled to `<name>-<hash>[.exe]` (or `<name>-<hash>/<fileName>[.exe]`). */
export function compileFake(source: string, name: string, fileName?: string): Promise<string> {
  const key = `${name}\n${fileName ?? ''}\n${source}`
  let built = building.get(key)
  if (!built) {
    built = build(source, name, fileName).catch(err => {
      building.delete(key)
      throw err
    })
    building.set(key, built)
  }
  return built
}

export function fakeHerdrBin(): Promise<string> {
  return compileFake(herdrSource, 'fake-herdr', 'herdr')
}

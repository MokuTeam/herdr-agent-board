// A turn's start or end a node's hook could not hand to the node's board, which was down for a moment
// (#1398: an update restarts it while its sessions work). Kept here, the newest of each per session,
// and handed over by the board that starts; the master reads them by the time they happened.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { replaceFile } from '../../adapters/json-store.ts'
import { nodeDir } from '../../adapters/paths.ts'
import type { NodeCall, NodeCallAnswer } from '../../entrypoints/node-call.ts'

/** Older than this, a turn says nothing any more. */
const KEPT_MS = 24 * 60 * 60_000

const dir = (): string => join(nodeDir(), 'turns')

/** Keeps a `board thread turn` call: `argv` is `turn <phase> <at> …`. Never throws: a hook goes on. */
export function keepTurn(call: NodeCall): void {
  try {
    mkdirSync(dir(), { recursive: true })
    const name = createHash('sha256').update(call.session).digest('hex')
    replaceFile(join(dir(), `${name}-${call.argv[1]}.json`), JSON.stringify(call))
  } catch {}
}

/** Hands the kept turns to the board, oldest first; one it does not answer stays for the next start. */
export async function sendKeptTurns(
  send: (call: NodeCall) => Promise<NodeCallAnswer>,
  now = Date.now(),
): Promise<void> {
  let names: string[]
  try {
    names = readdirSync(dir()).filter(n => n.endsWith('.json'))
  } catch {
    return // none was ever kept
  }
  const kept = names.flatMap(n => {
    const path = join(dir(), n)
    try {
      const text = readFileSync(path, 'utf8')
      const call = JSON.parse(text) as NodeCall
      return [{ path, text, call, at: Number(call.argv[2]) }]
    } catch {
      rmSync(path, { force: true })
      return []
    }
  })
  for (const k of kept.sort((a, b) => a.at - b.at)) {
    if (now - k.at < KEPT_MS && !(await send(k.call))) continue
    // A hook may have kept a newer one under this name meanwhile.
    try {
      if (readFileSync(k.path, 'utf8') === k.text) rmSync(k.path, { force: true })
    } catch {}
  }
}

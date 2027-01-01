// Antigravity CLI's status line (`~/.gemini/antigravity-cli/settings.json` statusLine; installed by
// `board install --agy` when there is none, with `stack_with_default: true` so agy's own status bar
// stays intact). Antigravity pipes the live session state as JSON on stdin; this entrypoint saves
// only the validated quota windows to `agyUsageFile()` and the conversation's model (adapters/agy-model.ts)
// without model calls and never fails loudly.
import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readAgyModel, saveAgyModel } from '../adapters/agy-model.ts'
import { replaceFile } from '../adapters/json-store.ts'
import { agyUsageFile } from '../adapters/paths.ts'
import { readStdin } from '../adapters/stdin.ts'
import { digestAgyStatusLine } from '../core/agy-limits.ts'
import { digestAgyModel } from '../core/agy-model.ts'

/** agy's own settings; the path of adapters/agy-home.ts defaultAgyRoot, without the SQLite it brings along. */
function agySettings(): unknown {
  try {
    const root = process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli')
    return JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'))
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  const input: unknown = JSON.parse((await readStdin()) || '{}')
  const now = Date.now()
  try {
    const on = digestAgyModel(input, agySettings(), readAgyModel, now)
    if (on) saveAgyModel(on.session, on.model)
  } catch {} // the usage windows are kept all the same
  const snapshot = digestAgyStatusLine(input, now)
  if (!snapshot) return
  const file = agyUsageFile()
  mkdirSync(dirname(file), { recursive: true })
  // a cache written on every refresh: whole, but not waited on to the disk (the next refresh writes it again)
  replaceFile(file, JSON.stringify(snapshot), undefined, undefined, false)
}

main().catch(() => {})

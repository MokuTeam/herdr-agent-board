// agy's conversation on disk, as its first turn writes it: what a new session's /rename waits for (#710).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The transcript of agy's session `id` under the home folder `home`. */
export function agyTalks(home: string, id: string): void {
  const logs = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  writeFileSync(join(logs, 'transcript.jsonl'), '')
}

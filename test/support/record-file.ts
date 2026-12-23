import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The file in `dir` (a cards or an archive folder) whose record is `key`'s, whatever it is called
 * (src/adapters/key-files.ts); a path with no file when there is none.
 */
export function recordFile(dir: string, key: string): string {
  for (const name of existsSync(dir) ? readdirSync(dir) : [])
    if (name.endsWith('.json') && JSON.parse(readFileSync(join(dir, name), 'utf8'))?.key === key) return join(dir, name)
  return join(dir, 'no-such-record')
}

// A shell can inherit a closed profile (#1689). Only a line wake actually runs gets a mark,
// never one it leaves at the prompt on sleep. No extra argument in the pane or shell history.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDir } from '../../adapters/paths.ts'
import type { WakeHerdr } from '../../adapters/wake-herdr.ts'
import { stripAnsi } from '../../core/dialogs/input-box.ts'
import { RESUME_REFUSED } from '../../core/wake/screens.ts'

function prefix(pane: string, argv: readonly string[]): string {
  const key = createHash('sha256')
    .update(JSON.stringify([pane, argv]))
    .digest('hex')
  return `wake-${key}-`
}

const screen = async (io: WakeHerdr, pane: string) =>
  stripAnsi(await io.screen(pane).catch(() => '')).replace(/\s+/g, '')

/** Unique even for two attempts on the same pane: cleanup can only revoke its own mark. */
export function wakePermit(line: string, timeoutMs: number, now = Date.now) {
  let file: string | undefined
  let before = ''
  return {
    async arm(io: WakeHerdr, pane: string) {
      before = await screen(io, pane)
      const key = prefix(pane, line.split(' ').slice(1))
      mkdirSync(launchDir(), { recursive: true, mode: 0o700 })
      // Allow time for pane run and the Codex prompt check before the start wait begins.
      file = join(launchDir(), `${key}${now() + timeoutMs + 30_000}-${randomUUID()}`)
      writeFileSync(file, '', { mode: 0o600, flag: 'wx' })
    },
    async refused(io: WakeHerdr, pane: string) {
      // Only the answer after this line's last echo counts. A narrow pane wraps both.
      const flat = await screen(io, pane)
      if (flat === before) return false
      const echo = line.replace(/\s+/g, '')
      const at = flat.lastIndexOf(echo)
      return at >= 0 && flat.slice(at + echo.length).startsWith(`board:${RESUME_REFUSED}`.replace(/\s+/g, ''))
    },
    [Symbol.dispose]() {
      if (file)
        try {
          unlinkSync(file)
        } catch {} // Taken by the command, or expires on its own.
    },
  }
}

export type WakePermit = ReturnType<typeof wakePermit>

/** Match the original argv, including agent, session and profile. Only one unlink can win. */
export function takeWake(pane: string, argv: readonly string[], now = Date.now()): boolean {
  const key = prefix(pane, argv)
  try {
    for (const file of readdirSync(launchDir())) {
      if (!file.startsWith(key)) continue
      const until = Number(file.slice(key.length).split('-')[0])
      if (!(until > now)) continue
      unlinkSync(join(launchDir(), file))
      return true
    }
  } catch {}
  return false
}

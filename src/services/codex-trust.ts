// "Hooks need review" of a Codex the board or spawn-agent started, resumed or woke, answered for the owner when
// it is about nothing but the hooks the board and herdr installed (#1565). Mostly it does not come up: their
// hashes are written before the start (adapters/codex-hooks.ts trustOwnCodexHooks). This is for a config.toml
// the board could not edit.
import { ownCodexHooksWaiting } from '../adapters/codex-hooks.ts'
import { pause } from '../adapters/pacing.ts'
import { cliWakeHerdr, type WakeHerdr } from '../adapters/wake-herdr.ts'
import { codexHooksMenu } from '../core/dialogs/codex-input.ts'

/**
 * "Trust all and continue" in `pane`, whose Codex runs in the home `dir`; false leaves the question to the
 * owner. Every hook counted here is one Codex is sure to ask about, so a screen with the same number asks about
 * no other: one of a project, a plugin or somebody else makes it larger. The screen is read again before each
 * key, an arrow goes once per mark seen, and Enter only with the mark on that line.
 */
export async function trustOwnHooksOnScreen(
  pane: string,
  dir: string,
  io: Pick<WakeHerdr, 'screen' | 'sendKeys'> = cliWakeHerdr,
): Promise<boolean> {
  let arrowAt = 0
  try {
    for (let i = 0; i < 10; i++) {
      if (i) await pause(300)
      const ours = ownCodexHooksWaiting(dir)
      const menu = ours ? codexHooksMenu(await io.screen(pane)) : null
      if (!menu || menu.count !== ours) return false
      if (menu.marked === arrowAt) continue
      arrowAt = menu.marked
      await io.sendKeys(pane, menu.marked === 2 ? 'enter' : menu.marked === 1 ? 'down' : 'up')
      if (menu.marked === 2) return true
    }
  } catch {}
  return false
}

// Who runs spawn-agent --thread (#488): the session the thread's assignment is written as, read as
// the board command reads the session it runs in (services/own-session.ts, one function for both);
// the owner outside any. Asked only by --thread.
import { readCard } from '../../adapters/cards.ts'
import { createCodexHome } from '../../adapters/codex-home.ts'
import { type HerdrPane, snapshot } from '../../adapters/herdr.ts'
import { runningCodexDay } from '../../adapters/mokupilot-day.ts'
import type { Party } from '../../core/work-threads.ts'
import { ownSessionOf } from '../own-session.ts'

type Env = Readonly<Record<string, string | undefined>>

const herdrPane = async (pane: string): Promise<HerdrPane | undefined> =>
  (await snapshot()).panes.find(x => x.pane_id === pane)

/** The session running spawn-agent, or the owner. */
export async function caseCaller(
  env: Env = process.env,
  paneOf: (pane: string) => Promise<HerdrPane | undefined> = herdrPane,
): Promise<Party> {
  const codexHome = createCodexHome()
  const s = await ownSessionOf({
    env,
    paneOf,
    readCard,
    nameOf: key => {
      const name = readCard(key)?.name
      return typeof name === 'string' && name ? name : undefined
    },
    codexDayOf: id => {
      const day = runningCodexDay(id, { rolloutMeta: sid => codexHome.sessionMeta?.(sid) ?? null })
      if (!day) return null
      const card = readCard(day.session)
      const name = (typeof card?.name === 'string' && card.name) || day.name || day.session.slice(0, 8)
      const cwd = day.cwd || codexHome.sessionMeta?.(day.session)?.cwd || ''
      return { key: day.session, name, cwd }
    },
  })
  return s ? { kind: 'session', ...s } : { kind: 'owner' }
}

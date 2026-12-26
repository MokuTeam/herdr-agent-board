import { expect } from 'bun:test'
import { writeCard } from '../../src/adapters/cards.ts'
import { loadConfig } from '../../src/adapters/config-file.ts'
import { collect } from '../../src/services/board.ts'
import { defaultDeps } from '../../src/services/deps.ts'
import type { WakeEngine } from '../../src/services/wake/engine.ts'
import type { FakeWakeHerdr } from './fake-wake-herdr.ts'
import { enterSandbox, sandbox } from './sandbox.ts'

export async function spawnCollector(io: FakeWakeHerdr, engine: WakeEngine, id: string, registry?: string) {
  const box = await sandbox()
  enterSandbox(box, { CLAUDE_CONFIG_DIR: registry })
  writeCard(id, { spawnName: 'Helper' })
  const deps = defaultDeps(loadConfig())
  const wake = { ...deps.wake, sleepers: async () => (await engine.sleepingAll()).map(session => ({ ...session })) }
  return async (sleeping: boolean, title: string, nativeTitle = title) => {
    box.state({ 'api snapshot': { result: { snapshot: await io.snapshot() } } })
    const agy = { ...deps.agy, sessionNativeTitle: () => nativeTitle, sessionTitle: () => title }
    const rows = (await collect({ ...deps, wake, agy })).filter(row => row.session === id)
    expect(rows).toHaveLength(1)
    expect(!!rows[0]?.sleeping).toBe(sleeping)
    expect(rows[0]?.name).toBe(title)
    expect(rows[0]).not.toHaveProperty('nativeName')
    expect(rows[0]).not.toHaveProperty('herdrName')
    if (sleeping) {
      writeCard(id, { name: 'Pinned' })
      expect((await collect({ ...deps, wake, agy })).find(row => row.session === id)?.name).toBe('Pinned')
      writeCard(id, { name: '' })
    }
  }
}

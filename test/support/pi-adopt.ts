// A process of its own that takes a pane as a pi session asleep there, with the real reads of its file
// (test/services/wake-pi.test.ts, #1217): bun pi-adopt.ts <session file> <wake's folder> <the name on its card, or ''>.
// Prints the answer, the folder kept, and the process's peak memory (KB) before and after.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createProfileHomes } from '../../src/adapters/profile-homes.ts'
import { profileSet } from '../../src/core/profiles.ts'
import { wakeConfig } from '../../src/core/wake/config.ts'
import { createWakeEngine } from '../../src/services/wake/engine.ts'
import { defaultPiOps } from '../../src/services/wake/pi.ts'
import { fakeWakeHerdr } from './fake-wake-herdr.ts'

const [file = '', dir = '', name = ''] = process.argv.slice(2)
const io = fakeWakeHerdr({ panes: [{ pane_id: 'w1:p1', workspace_id: 'w1' }], shells: { 'w1:p1': 'bash' } })
const engine = createWakeEngine({
  herdr: io,
  homes: createProfileHomes(),
  profiles: () => profileSet([], join(homedir(), '.claude')),
  settings: () => wakeConfig({ enabled: true }),
  sessionsFile: join(dir, 'wake-sessions.json'),
  boardOnPath: () => true,
  scheduled: async () => false,
  log: () => {},
  sleep: async () => {},
  platform: 'linux',
  pi: defaultPiOps(io),
  piCard: () => ({ name }),
})
const before = process.resourceUsage().maxRSS
const answer = await engine.adoptPi('w1:p1', file)
const after = process.resourceUsage().maxRSS
const { cwd } = JSON.parse(readFileSync(join(dir, 'wake-pi.json'), 'utf8'))[file]
console.log(JSON.stringify({ answer, cwd, before, after }))

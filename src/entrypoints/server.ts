// The web board on its own, without the terminal board around it: `bun src/entrypoints/server.ts`.
import { liveConfig } from '../adapters/config-file.ts'
import { isolateProcessScope } from '../adapters/process-scope.ts'
import { type BoardServer, startServer } from '../server/app.ts'
import { defaultDeps } from '../services/deps.ts'
import { startGateFor } from '../services/start-gate.ts'

void isolateProcessScope({ role: 'web' }).catch(() => {})

// A signal's own way to end a process runs no 'exit' handler, and those end the ssh the board keeps
// (the tunnel's, a relay's), which would run on with no board behind it (#1429). SIGTERM alone:
// SIGINT and SIGHUP come from the terminal, which sends them to that ssh too, and a handler of
// SIGHUP would undo `nohup`.
process.on('SIGTERM', () => process.exit(0))

let server: BoardServer | undefined
const cfg = liveConfig(() => void server?.refresh())
const deps = defaultDeps(cfg, msg => console.error(msg))
// The board's launches and its own wakes wait their turn with the wake process's (#1207).
deps.startGate = startGateFor(() => deps.cfg)
startServer({ deps })
  .then(s => {
    server = s
    console.log(`agent board: ${s.url}`)
  })
  .catch((err: unknown) => {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined
    console.error(
      code === 'EADDRINUSE'
        ? 'agent board: the port is taken, another board already serves it'
        : err instanceof Error
          ? err.message
          : String(err),
    )
    process.exit(1)
  })

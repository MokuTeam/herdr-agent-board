import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { codexIn, type HerdrSnapshot, herdr, snapshot } from '../adapters/herdr.ts'
import { locateHerdrSocket } from '../adapters/herdr-socket.ts'
import type { Item } from '../core/types.ts'

const run = promisify(execFile)
const output = async (cmd: string, ...args: string[]) =>
  (await run(cmd, args, { timeout: 3000, encoding: 'utf8' })).stdout.trim()

// On Darwin lsof shows the kernel address of the server end on the client's Unix socket.
// The API and the attached client must both point at the same server process.
export function macClient(text: string, socket: string) {
  const rows = text.split('\n').flatMap(line => {
    const m = /^herdr\s+(\d+)\s+\S+\s+\d+\w*\s+unix\s+(0x[\da-f]+)\s+\S+\s+(.+)$/i.exec(line)
    return m ? [{ pid: Number(m[1]), address: m[2], name: m[3] }] : []
  })
  const servers = new Set(rows.filter(r => r.name === socket).map(r => r.pid))
  const [server] = servers
  if (!server || servers.size !== 1) return null
  const endpoint = join(dirname(socket), 'herdr-client.sock')
  const peers = new Set(rows.filter(r => r.pid === server && r.name === endpoint).map(r => `->${r.address}`))
  const clients = new Set(rows.filter(r => r.pid !== server && peers.has(r.name ?? '')).map(r => r.pid))
  const [pid] = clients
  return pid && clients.size === 1 ? { server, pid } : null
}

async function client() {
  const socket = await locateHerdrSocket()
  return socket ? macClient(await output('/usr/sbin/lsof', '-nP', '-a', '-U', '-c', '/^herdr$/'), socket) : null
}

const rexPath = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'
const rex = (...args: string[]) => output(rexPath, '--autostart=false', '--timeout', '2s', ...args)
const json = async (...args: string[]) => JSON.parse(await rex(...args, '--json'))

// Ask the local Rex server which terminal owns the connected foreground PID.
// Do not select a remote block, switch a different Rex client, or start an app.
async function rexWindow(pid: number, stillAttached: () => Promise<boolean>) {
  const local = await json('whoami')
  if (local.principal?.transport !== 'unix' || !local.host_id) return false
  const { clients } = await json('client', 'ls')
  for (const c of clients) {
    if (
      c.session_ids?.length !== 1 ||
      c.info?.kind !== 'app' ||
      c.info.platform !== 'macos' ||
      c.connection_state !== 'connected' ||
      c.principal?.transport !== 'unix'
    )
      continue
    for (const session of c.session_ids ?? []) {
      const { blocks } = await json('block', 'ls', '-s', session)
      for (const b of blocks) {
        if (
          b.host_id !== local.host_id ||
          b.owner !== c.client_id ||
          b.placement !== 'placed' ||
          !b.flavor.startsWith('com.superlogical.terminal')
        )
          continue
        const owns = async () =>
          JSON.parse(await rex('block', 'call', '-b', b.block_id, 'process')).foreground?.pid === pid
        if (!(await owns())) continue
        if (!(await stillAttached()) || !(await owns())) return false
        await rex('focus', '-s', session, b.block_id)
        const selected = async () => {
          const view = await json('session', 'inspect', session)
          return (
            view.active_window_id === b.window_id &&
            view.windows.some(
              (w: { window_id: string; focused_block_id: string }) =>
                w.window_id === b.window_id && w.focused_block_id === b.block_id,
            )
          )
        }
        if (!(await selected()) || !(await owns())) return false
        const script = `ObjC.import('AppKit')
    ObjC.import('CoreGraphics')
    function run(argv) {
      const pid=Number(argv[0]), app=$.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
      if (!app || ObjC.unwrap(app.bundleURL.path)!=='/Applications/Rex.app') return false
      app.activateWithOptions(2)
      delay(0.2)
      if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier!==pid) return false
      const windows=ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1,0)))
      const normal=windows.filter(w=>w.kCGWindowLayer===0 && w.kCGWindowAlpha>0)
      return normal.length && normal[0].kCGWindowOwnerPID===pid && normal.filter(w=>w.kCGWindowOwnerPID===pid).length===1
    }`
        return (
          (await output('/usr/bin/osascript', '-l', 'JavaScript', '-e', script, String(c.principal.pid))) === 'true' &&
          (await selected()) &&
          (await owns())
        )
      }
    }
  }
  return false
}

export async function showMacClient() {
  try {
    const match = await client()
    if (!match) return false
    const same = async () => {
      const next = await client()
      return next?.pid === match.pid && next.server === match.server
    }
    const tty = await output('/bin/ps', '-p', String(match.pid), '-o', 'tty=')
    if (!/^ttys\d+$/.test(tty)) return false
    const shown = await rexWindow(match.pid, same)
    return shown && (await same())
  } catch {
    return false
  }
}

type Target = Pick<Item, 'agent' | 'session' | 'pane' | 'terminal' | 'device' | 'codexRun'>
type IO = {
  snapshot: () => Promise<HerdrSnapshot>
  select: (pane: string) => Promise<void>
  show: () => Promise<boolean>
  current?: typeof codexIn
}
const live: IO = {
  snapshot,
  select: async pane => {
    await herdr(['agent', 'focus', pane])
  },
  show: showMacClient,
  current: codexIn,
}
export async function focusMac(item: Target, io = live) {
  const { pane, terminal, session } = item
  if (item.device || !item.agent || !pane || !terminal) return 'stale'
  const matches = async (focused: boolean) => {
    const snap = await io.snapshot()
    const p = snap.panes.find(x => x.pane_id === pane)
    if (!session) {
      if (item.agent !== 'codex' || !item.codexRun || !io.current) return false
      const current = await io.current(pane)
      if (current?.session !== null || current.run !== item.codexRun) return false
    }
    return (
      (!focused || snap.focused_pane_id === pane) &&
      p?.agent === item.agent &&
      p?.terminal_id === terminal &&
      (p.agent_session?.value ?? null) === session
    )
  }
  if (!(await matches(false))) return 'stale'
  await io.select(pane)
  if (!(await matches(true))) return 'stale'
  if (!(await io.show())) return 'selected'
  return (await matches(true)) ? 'shown' : 'stale'
}

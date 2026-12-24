// A MokuPilot call by link from a viewer on a node behind NAT (#755), with a master and a node, each
// a real board with a fake herdr, and the master's domain as Caddy forwards it:
// - the window the node's own board opens there carries a ticket from the master; the login that
//   shows it gets the link for a session of another profile than the board's;
// - every other login is refused as before, from the same address too, with a used or made-up
//   ticket, and once the node is away, or its token is another;
// - a page on the node, or anyone not signed in, gets nothing.
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeviceStore } from '../../src/adapters/node-store.ts'
import { LOGIN_COOKIE } from '../../src/core/access.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import type { BoardWindow } from '../../src/integrations/edge-window.ts'
import { openWeb } from '../../src/services/web-open.ts'
import { nodeMasterAction } from '../../web/src/models/node-master.ts'
import { unusedPort } from '../support/board-server.ts'
import { nodePair, type PairNode } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'
import { DOMAIN, seedAccess, stateFolder, viaCaddy } from '../support/tunnel-board.ts'

const SID = '22222222-3333-4444-5555-666666666666'
const AT_NODE = 'n'.repeat(43)
const ELSEWHERE = 'e'.repeat(43)

test('the login a node opened the board for gets the link of another profile’s session; no other does', async () => {
  let cwd = ''
  const tunnelPort = await unusedPort()
  const pair = await nodePair({
    masterCfg: {
      mokupilot: { mode: 'auto' },
      tunnel: { on: true, host: 'ssh.example.com', user: 'boardtunnel', domain: DOMAIN, port: tunnelPort },
    },
    masterPanes: box => {
      cwd = join(box.dir, 'atlas')
      mkdirSync(cwd, { recursive: true })
      return [{ pane_id: 'p2', agent: 'claude', agent_session: { value: SID }, agent_status: 'idle', cwd }]
    },
    masterSetup: async box => {
      const home = box.env.HOME ?? box.dir
      const work = join(home, '.claude-work')
      const dir = join(work, 'projects', projectFolderName(cwd))
      for (const d of [dir, join(home, '.claude'), box.cards]) mkdirSync(d, { recursive: true })
      const line = { type: 'user', cwd, sessionId: SID, message: { role: 'user', content: 'hello' } }
      writeFileSync(join(dir, `${SID}.jsonl`), `${JSON.stringify(line)}\n`)
      writeFileSync(join(box.cards, `${SID}.json`), JSON.stringify({ key: SID, profile: 'work', profileDir: work }))
      await seedAccess(box, { logins: [{ token: AT_NODE }, { token: ELSEWHERE }] })
    },
  })
  const node = pair.nodes[0] as PairNode
  await pair.waitDevice(node.id, d => d.link?.state === 'online', 10_000)
  const board = async (url: string) =>
    (await (await fetch(`${url}/api/board`)).json()) as {
      items: { key: string }[]
      nodeMaster?: { nodeId: string; name: string; url: string | null; online: boolean }
    }
  await until(async () => (await board(pair.master.url)).items.some(i => i.key === SID), 10_000)
  await until(async () => (await board(node.url)).nodeMaster?.url === `https://${DOMAIN}/`, 10_000)

  // Both come from one public address, as two computers behind one NAT do.
  const tunnel = `http://127.0.0.1:${tunnelPort}`
  const atNode = viaCaddy(tunnel, `${LOGIN_COOKIE}=${AT_NODE}`)
  const elsewhere = viaCaddy(tunnel, `${LOGIN_COOKIE}=${ELSEWHERE}`)
  const call = async (who: ReturnType<typeof viaCaddy>) => {
    const res = await who.post(`/api/session/${SID}/mokupilot`, {})
    return { status: res.status, ...((await res.json()) as { state?: string; url?: string; error?: string }) }
  }
  const refused = async (who: ReturnType<typeof viaCaddy>) => {
    const r = await call(who)
    expect([r.status, r.url]).toEqual([409, undefined])
    expect(r.error).toContain('would run in the wrong account')
    // A window that is open is only raised, and gets no ticket: closing it comes first.
    expect(r.error).toContain('close the board’s window there first')
  }
  await refused(atNode)
  await refused(elsewhere)

  // The node's board opens its window there; the page goes to the master with what it was opened with.
  const away = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'VSCODE_IPC_HOOK_CLI'].map(k => [k, process.env[k]] as const)
  for (const [k] of away) delete process.env[k]
  const launched: string[] = []
  const window: BoardWindow = { open: async () => {}, raise: async () => false, launch: url => void launched.push(url) }
  try {
    await openWeb({ port: Number(new URL(node.url).port), node: { id: node.id } }, { window })
  } finally {
    for (const [k, v] of away) if (v !== undefined) process.env[k] = v
  }
  const opened = new URL(launched[0] ?? '')
  const goes = nodeMasterAction((await board(node.url)).nodeMaster, { currentOrigin: node.url, opened })
  if (goes?.kind !== 'redirect') throw new Error('the node page stayed')
  expect(goes.url).toStartWith(`https://${DOMAIN}/#viewer=`)
  const ticket = new URLSearchParams(new URL(goes.url).hash.slice(1)).get('viewer')
  const show = async (who: ReturnType<typeof viaCaddy>, t: unknown) =>
    (await who.post('/api/login/node', { ticket: t })).status

  // Nobody without a login, and nothing for a ticket nobody made.
  expect(await show(viaCaddy(tunnel), ticket)).toBe(401)
  expect(await show(elsewhere, 'x'.repeat(43))).toBe(400)
  expect(await show(atNode, ticket)).toBe(200)
  const ok = await call(atNode)
  expect([ok.status, ok.state]).toEqual([200, 'link'])
  const link = new URL(ok.url ?? '')
  expect([link.protocol, link.searchParams.get('claude-session'), link.searchParams.get('cwd')]).toEqual([
    'mokupilot:',
    SID,
    cwd,
  ])
  // The other one shares the address and read the used ticket: still not at the node.
  expect(await show(elsewhere, ticket)).toBe(400)
  await refused(elsewhere)

  // A page on the node may be shown anywhere (a forwarded port): it gets no ticket.
  const page = await fetch(`${node.url}/api/node-viewer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board': '1', origin: node.url },
    body: '{}',
  })
  expect([page.status, await page.text()]).toEqual([403, expect.not.stringContaining('ticket')])
  // Nor does the master hand one out by itself.
  const own = await fetch(`${pair.master.url}/api/node-viewer`, {
    method: 'POST',
    headers: { 'x-board': '1' },
    body: '{}',
  })
  expect(own.status).toBe(405)
  expect((await atNode.post('/api/node-viewer', {})).status).toBe(405)

  // Another machine paired under the same id is not the one the login was marked on.
  const store = createDeviceStore({ dir: join(stateFolder(pair.master.box), 'nodes') })
  store.setToken(node.id, 'z'.repeat(43))
  await refused(atNode)
  store.setToken(node.id, node.token)
  expect((await call(atNode)).status).toBe(200)

  // A node that is away cannot run it: no link that would go over ssh instead.
  await node.proxy.cut('drop')
  await pair.waitDevice(node.id, d => d.link?.state !== 'online', 10_000)
  await refused(atNode)
}, 60_000)

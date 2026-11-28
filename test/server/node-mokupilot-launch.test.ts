// End-to-end tests of Launch / Show MokuPilot across a master and a node (#956, #962):
// node reports { installed, running, version } in its payload snapshot, master aggregates it,
// node door route POST /api/node/mokupilot/launch enforces master token auth, and master
// POST /api/mokupilot/launch routes to the node over the link to launch or show MokuPilot.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BoardPayload } from '../../src/core/payload.ts'
import { nodePair } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'

const FAKE_LAUNCHER = fileURLToPath(new URL('../support/fake-launcher.ts', import.meta.url))

describe('node MokuPilot launch (#956)', () => {
  test('node reports mokupilotStatus, door enforces master token, and master routes Launch / Show to node', async () => {
    let nodeRepo = ''
    let nodeRecord = ''
    let nodeStateDir = ''
    const pair = await nodePair({
      count: 1,
      masterCfg: { mokupilot: false },
      nodeSetup: (_id, box) => {
        nodeRepo = join(box.dir, 'MokuPilotRepo')
        nodeRecord = join(box.dir, 'node-launch.json')
        nodeStateDir = join(box.env.HOME as string, '.meeting-copilot')
        mkdirSync(nodeRepo, { recursive: true })
        mkdirSync(nodeStateDir, { recursive: true })
        writeFileSync(
          join(nodeStateDir, 'launcher.json'),
          JSON.stringify({
            v: 1,
            version: '1.2.3',
            repo: nodeRepo,
            platform: process.platform,
            argv: [process.execPath, FAKE_LAUNCHER, nodeRecord, 'ui'],
            cwd: nodeRepo,
            updated: 1795000000,
          }),
        )
      },
    })

    const node = pair.nodes[0]
    if (!node) throw new Error('expected 1 node')

    await pair.waitDevice('server-1', d => d.link?.state === 'online')
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as BoardPayload
      const row = b.devices?.find(d => d.id === 'server-1')
      return row?.mokupilotStatus?.installed === true && row.mokupilotStatus.version === '1.2.3'
    }, 10_000)

    const masterBoard = (await (await fetch(`${pair.master.url}/api/board`)).json()) as BoardPayload
    expect(masterBoard.devices?.find(d => d.id === 'server-1')?.mokupilotStatus).toEqual({
      installed: true,
      running: false,
      version: '1.2.3',
    })

    // Door route refuses requests without master token or with a wrong token.
    const doorBase = `http://127.0.0.1:${node.doorPort}`
    const doorHeaders = { host: `127.0.0.1:${node.doorPort}`, 'content-type': 'application/json', 'x-board': '1' }
    const noToken = await fetch(`${doorBase}/api/node/mokupilot/launch`, {
      method: 'POST',
      headers: doorHeaders,
      body: '{}',
    })
    expect(noToken.status).toBe(401)
    const wrongToken = await fetch(`${doorBase}/api/node/mokupilot/launch`, {
      method: 'POST',
      headers: { ...doorHeaders, authorization: 'Bearer wrong-token' },
      body: '{}',
    })
    expect(wrongToken.status).toBe(401)
    expect(existsSync(nodeRecord)).toBe(false)

    // GET /api/mokupilot on master picks server-1 (the only device with MokuPilot).
    const mpView = (await (await fetch(`${pair.master.url}/api/mokupilot`)).json()) as {
      target?: { device: string; installed: boolean; running: boolean; version: string | null } | null
    }
    expect(mpView.target).toMatchObject({
      device: 'server-1',
      installed: true,
      running: false,
      version: '1.2.3',
    })

    // POST /api/mokupilot/launch on master routes over the link to the node's door with the master token.
    const launchRes = await fetch(`${pair.master.url}/api/mokupilot/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: '{}',
    })
    expect(launchRes.status).toBe(200)
    const launchBody = (await launchRes.json()) as { ok: boolean; state: string; device: string; version: string }
    expect(launchBody).toMatchObject({
      ok: true,
      state: 'launched',
      device: 'server-1',
      version: '1.2.3',
    })
    expect(node.proxy.requests).toContain('POST /api/node/mokupilot/launch')

    await until(() => existsSync(nodeRecord) && readFileSync(nodeRecord, 'utf8').length > 0, 10_000)
    const seen = JSON.parse(readFileSync(nodeRecord, 'utf8')) as { args: string[]; cwd: string }
    expect(seen.args).toEqual(['ui'])
    expect(seen.cwd).toBe(realpathSync(nodeRepo))

    // Once app.json on the node has an alive pid, master routes to node, spawns launcher argv+cwd, and returns shown.
    writeFileSync(
      join(nodeStateDir, 'app.json'),
      JSON.stringify({ pid: process.pid, started: 1795000000, version: '1.2.3' }),
    )
    rmSync(nodeRecord, { force: true })
    const showRes = await fetch(`${pair.master.url}/api/mokupilot/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      body: '{}',
    })
    expect(showRes.status).toBe(200)
    expect(await showRes.json()).toMatchObject({
      ok: true,
      state: 'shown',
      file: process.execPath,
      pid: process.pid,
      device: 'server-1',
      version: '1.2.3',
    })
    expect(node.proxy.requests.filter(r => r === 'POST /api/node/mokupilot/launch')).toHaveLength(2)
    await until(() => existsSync(nodeRecord) && readFileSync(nodeRecord, 'utf8').length > 0, 10_000)
    const shownSeen = JSON.parse(readFileSync(nodeRecord, 'utf8')) as { args: string[]; cwd: string }
    expect(shownSeen.args).toEqual(['ui'])
    expect(shownSeen.cwd).toBe(realpathSync(nodeRepo))
  }, 30_000)
})

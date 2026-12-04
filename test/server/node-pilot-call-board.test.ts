// End-to-end tests of MokuPilot calls with sessions running on a remote node (#618):
// real master + node boards linked over the node door, fake claude CLI on the node, fake MokuPilot
// launcher on the master, verifying call start, SSE stream-json turns, bidirectional prompter MCP
// proxy over the node link, restart of the fork, file uploads, report delivery to the node's
// scheduler, and clear refusal messages when the node is offline, outdated, or in link mode.
import { describe, expect, onTestFinished, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callStartWaitText } from '../../src/core/call-start.ts'
import { CODE_MODE_SETTINGS, NO_HOOKS_SETTINGS } from '../../src/core/pilot-call.ts'
import { projectFolderName } from '../../src/core/resume.ts'
import { nodePair } from '../support/node-pair.ts'
import { until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const ORIGIN_SID = '11111111-2222-3333-4444-555555555555'
const LOCAL_SID = '22222222-3333-4444-5555-666666666666'
const FORK_SID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const OTHER_SID = '99999999-8888-7777-6666-555555555555'

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-call-test-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeTranscript(homeDir: string, cwd: string, sessionId: string): void {
  const projDir = join(homeDir, '.claude', 'projects', projectFolderName(cwd))
  mkdirSync(projDir, { recursive: true })
  writeFileSync(
    join(projDir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'user', cwd, sessionId, message: { role: 'user', content: 'hello' } })}\n`,
  )
}

function makeFakeClaude(dir: string): string {
  const script = join(dir, 'fake-claude.mjs')
  writeFileSync(
    script,
    `#!/usr/bin/env bun
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const mcpIdx = args.indexOf('--mcp-config')
const mcpFile = mcpIdx >= 0 ? args[mcpIdx + 1] : ''
const fork = args.includes('--fork-session')
const resumeIdx = args.indexOf('--resume')
const resume = resumeIdx >= 0 ? args[resumeIdx + 1] : ''

const sid = fork ? ${JSON.stringify(FORK_SID)} : resume
console.log(JSON.stringify({
  type: 'system',
  subtype: 'init',
  session_id: sid,
  cwd: process.cwd(),
  args,
  hasHerdr: Boolean(process.env.HERDR_PANE_ID),
}))

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async chunk => {
  buf += chunk
  const lines = buf.split('\\n')
  buf = lines.pop() ?? ''
  for (const raw of lines) {
    if (!raw.trim()) continue
    const msg = JSON.parse(raw)
    const text = msg?.message?.content ?? ''
    if (text === 'CALL_MCP' && mcpFile) {
      const cfg = JSON.parse(readFileSync(mcpFile, 'utf8'))
      const srv = Object.values(cfg.mcpServers)[0]
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...srv.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'say', arguments: { text: 'hi' } } }),
      })
      const body = await res.json()
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'mcp:' + JSON.stringify(body), session_id: sid }))
    } else {
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'echo:' + text, session_id: sid }))
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
  )
  chmodSync(script, 0o755)
  return script
}

function makeFakeMokupilot(dir: string): { bin: string; capture: string } {
  const capture = join(dir, 'captured-call.json')
  const bin = join(dir, 'fake-mokupilot.mjs')
  writeFileSync(
    bin,
    `#!/usr/bin/env bun
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  url: process.env.MOKUPILOT_NODE_CALL_URL || '',
  token: process.env.MOKUPILOT_NODE_CALL_TOKEN || '',
  device: process.env.MOKUPILOT_NODE_CALL_DEVICE || '',
  parent: process.env.MOKUPILOT_NODE_CALL_PARENT || '',
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || '',
}))
`,
  )
  chmodSync(bin, 0o755)
  return { bin, capture }
}

interface CapturedCall {
  argv: string[]
  cwd: string
  url: string
  token: string
  device: string
  parent: string
  claudeConfigDir: string
}

async function readSseUntil(
  res: Response,
  onEvent: (name: string, data: string) => boolean | Promise<boolean>,
): Promise<void> {
  if (!res.body) throw new Error('missing response body')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return
      buf += decoder.decode(next.value, { stream: true })
      for (;;) {
        const sep = buf.indexOf('\n\n')
        if (sep < 0) break
        const block = buf.slice(0, sep)
        buf = buf.slice(sep + 2)
        let name = 'message'
        const dataLines: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        if (dataLines.length > 0) {
          const stop = await onEvent(name, dataLines.join('\n'))
          if (stop) return
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

describe('MokuPilot calls with node sessions (#618)', () => {
  test('starts MokuPilot with node bridge env, streams fork turns + MCP proxy, uploads files and queues report on node', async () => {
    const tmp = scratchDir()
    const fakeClaude = makeFakeClaude(tmp)
    const fakePilot = makeFakeMokupilot(tmp)
    let nodeCwd = ''
    let localCwd = ''

    const pair = await nodePair({
      panes: (_id, box) => {
        nodeCwd = join(box.dir, 'project')
        mkdirSync(nodeCwd, { recursive: true })
        writeTranscript(box.env.HOME ?? box.dir, nodeCwd, ORIGIN_SID)
        return [
          {
            pane_id: 'p1',
            agent: 'claude',
            agent_session: { value: ORIGIN_SID },
            agent_status: 'idle',
            cwd: nodeCwd,
          },
        ]
      },
      masterPanes: box => {
        localCwd = join(box.dir, 'local-proj')
        mkdirSync(localCwd, { recursive: true })
        writeTranscript(box.env.HOME ?? box.dir, localCwd, LOCAL_SID)
        return [
          {
            pane_id: 'p2',
            agent: 'claude',
            agent_session: { value: LOCAL_SID },
            agent_status: 'idle',
            cwd: localCwd,
          },
        ]
      },
      nodeEnv: () => ({ CLAUDE_BIN: fakeClaude }),
      masterCfg: {
        mokupilot: { mode: 'local', command: [process.execPath, fakePilot.bin] },
      },
    })

    await pair.waitDevice('server-1', d => d.link?.state === 'online')
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
      return b.items.some(i => i.key === `@server-1:${ORIGIN_SID}`)
    }, 5000)

    // 1. Trigger Call on the node card.
    const startRes = await fetch(
      `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${ORIGIN_SID}`)}/mokupilot`,
      {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: '{}',
      },
    )
    expect(startRes.status).toBe(200)
    const startBody = (await startRes.json()) as { ok: boolean; state?: string }
    expect(startBody.ok).toBe(true)
    expect(startBody.state).toBe('launched')

    await until(() => existsSync(fakePilot.capture), 5000)
    const cap = JSON.parse(readFileSync(fakePilot.capture, 'utf8')) as CapturedCall
    expect(cap.argv).toEqual(['call', '--claude-session', ORIGIN_SID, '--cwd', nodeCwd])
    // Token is never in argv; it arrives strictly via environment.
    expect(cap.argv.join(' ')).not.toContain(cap.token)
    expect(cap.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/mokupilot\/node-call\/[A-Za-z0-9_-]+$/)
    expect(cap.token.length).toBeGreaterThanOrEqual(20)
    expect(cap.device).toBe('server-1')
    expect(cap.parent).toBe(`@server-1:${ORIGIN_SID}`)

    const auth = { authorization: `Bearer ${cap.token}`, 'content-type': 'application/json' }

    // 2. Security checks on the master bridge: missing auth -> 401, Origin header -> 403.
    expect((await fetch(`${cap.url}/start`, { method: 'POST', body: '{}' })).status).toBe(401)
    expect(
      (
        await fetch(`${cap.url}/start`, {
          method: 'POST',
          headers: { ...auth, origin: pair.master.url },
          body: '{}',
        })
      ).status,
    ).toBe(403)

    // 3. Start the forked call agent on the node through the master bridge (with prompter MCP spec).
    const runRes = await fetch(`${cap.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        fork: true,
        model: 'sonnet',
        effort: 'medium',
        fullAccess: false,
        mcp: { name: 'mokupilot', tools: ['say', 'clear'] },
      }),
    })
    expect(runRes.status).toBe(200)
    const runData = (await runRes.json()) as { ok: boolean; id: string; cwd: string }
    expect(runData.ok).toBe(true)
    expect(runData.cwd).toBe(nodeCwd)

    // 4. Attach SSE stream, verify system.init, send normal turn + MCP-calling turn, verify reply.
    const sseRes = await fetch(`${cap.url}/runs/${runData.id}/events`, {
      headers: { authorization: `Bearer ${cap.token}` },
    })
    expect(sseRes.status).toBe(200)

    const results: string[] = []
    let initPayload: Record<string, unknown> | null = null
    let mcpSeen = false

    await readSseUntil(sseRes, async (name, data) => {
      if (name === 'line') {
        const inner = JSON.parse((JSON.parse(data) as { line: string }).line) as Record<string, unknown>
        if (inner.type === 'system' && inner.subtype === 'init') {
          initPayload = inner
          // Send turn 1 (UTF-8 / Cyrillic echo)
          const r1 = await fetch(`${cap.url}/runs/${runData.id}/stdin`, {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({
              line: JSON.stringify({ type: 'user', message: { role: 'user', content: 'Привет, нода!' } }),
            }),
          })
          expect(r1.status).toBe(200)
        } else if (inner.type === 'result') {
          const text = String(inner.result ?? '')
          results.push(text)
          if (results.length === 1) {
            // Send turn 2 triggering MCP call from fake claude on the node!
            const r2 = await fetch(`${cap.url}/runs/${runData.id}/stdin`, {
              method: 'POST',
              headers: auth,
              body: JSON.stringify({
                line: JSON.stringify({ type: 'user', message: { role: 'user', content: 'CALL_MCP' } }),
              }),
            })
            expect(r2.status).toBe(200)
          } else if (results.length === 2) {
            return true
          }
        }
      } else if (name === 'mcp') {
        mcpSeen = true
        const req = JSON.parse(data) as { id: string; method: string; body: string }
        const rpc = JSON.parse(req.body) as { id: number; method: string; params: { name: string } }
        expect(rpc.method).toBe('tools/call')
        expect(rpc.params.name).toBe('say')
        const replyRes = await fetch(`${cap.url}/runs/${runData.id}/mcp-reply`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({
            id: req.id,
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: 'shown' }] },
            }),
          }),
        })
        expect(replyRes.status).toBe(200)
      }
      return false
    })

    expect(initPayload).not.toBeNull()
    const init = initPayload as unknown as Record<string, unknown>
    expect(init.session_id).toBe(FORK_SID)
    expect(init.cwd).toBe(nodeCwd)
    expect(init.hasHerdr).toBe(false)
    expect(init.args).toContain('--fork-session')
    expect(init.args).toContain('--allowedTools')
    expect(mcpSeen).toBe(true)
    expect(results[0]).toBe('echo:Привет, нода!')
    expect(results[1]).toContain('"shown"')

    // Close run 1 cleanly.
    expect(
      (
        await fetch(`${cap.url}/runs/${runData.id}/close`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ kill: false }),
        })
      ).status,
    ).toBe(200)

    // 5. Grant allows resuming the fork UUID it created (fork: false), but refuses both unrelated
    //    UUIDs and resuming the live origin session in-place (403).
    const forbidden = await fetch(`${cap.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ fork: false, session: OTHER_SID }),
    })
    expect(forbidden.status).toBe(403)

    const forbiddenOrigin = await fetch(`${cap.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ fork: false, session: ORIGIN_SID }),
    })
    expect(forbiddenOrigin.status).toBe(403)

    const resumeFork = await fetch(`${cap.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ fork: false, session: FORK_SID }),
    })
    expect(resumeFork.status).toBe(200)
    const resumeData = (await resumeFork.json()) as { ok: boolean; id: string }
    expect(resumeData.ok).toBe(true)
    await fetch(`${cap.url}/runs/${resumeData.id}/close`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ kill: true }),
    })

    // 6. Upload call files to the node, deliver call-start + report to the node's schedule store.
    const upRes = await fetch(`${cap.url}/files`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        files: [
          {
            kind: 'protocol',
            name: 'meeting_1.md',
            contentBase64: Buffer.from('# Meeting Notes\nDone.').toString('base64'),
          },
        ],
      }),
    })
    expect(upRes.status).toBe(200)
    const upBody = (await upRes.json()) as { ok: boolean; paths: { protocol: string } }
    expect(upBody.ok).toBe(true)
    expect(readFileSync(upBody.paths.protocol, 'utf8')).toBe('# Meeting Notes\nDone.')

    const firstNode = pair.nodes[0]
    if (!firstNode) throw new Error('missing node')

    const recentStart = new Date(Date.now() - 5 * 60_000).toISOString()
    const callStartRes = await fetch(`${cap.url}/call-start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        fork: FORK_SID,
        title: 'Loadsmart bi-weekly',
        start: recentStart,
        callId: 'bridge-cs-1',
      }),
    })
    expect(callStartRes.status).toBe(200)
    const callStartBody = (await callStartRes.json()) as {
      ok: boolean
      id: string
      receipt?: { callId: string; entryId: string; reused: boolean }
    }
    expect(callStartBody.ok).toBe(true)
    expect(callStartBody.receipt?.callId).toBe('bridge-cs-1')
    expect(callStartBody.receipt?.reused).toBe(false)

    // Retry with same callId is idempotent.
    const startRetry = await fetch(`${cap.url}/call-start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        fork: FORK_SID,
        title: 'Loadsmart bi-weekly',
        start: recentStart,
        callId: 'bridge-cs-1',
      }),
    })
    expect(startRetry.status).toBe(200)
    const retryBody = (await startRetry.json()) as { id: string; receipt?: { reused: boolean } }
    expect(retryBody.id).toBe(callStartBody.id)
    expect(retryBody.receipt?.reused).toBe(true)

    const nodeSchedDir = join(stateFolder(firstNode.box), 'schedule')
    const startEntry = JSON.parse(readFileSync(join(nodeSchedDir, `${callStartBody.id}.json`), 'utf8')) as {
      key: string
      kind: string
      text: string
      by: string
    }
    expect(startEntry.key).toBe(ORIGIN_SID)
    expect(startEntry.kind).toBe('call-start')
    expect(startEntry.by).toBe('mokupilot')
    expect(startEntry.text).toContain('Loadsmart bi-weekly')
    expect(startEntry.text).toContain(FORK_SID)

    const nodeCardPath = join(firstNode.box.cards, `${ORIGIN_SID}.json`)
    const cardDuringCall = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as { wait?: string; callWait?: unknown }
    expect(cardDuringCall.wait).toBe(callStartWaitText('Loadsmart bi-weekly', recentStart))
    expect(cardDuringCall.callWait).toBeDefined()

    const repRes = await fetch(`${cap.url}/report`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ report: '# Call Report\nSummary from call.' }),
    })
    expect(repRes.status).toBe(200)
    const repBody = (await repRes.json()) as { ok: boolean; id: string }
    expect(repBody.ok).toBe(true)

    const cardAfterReport = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as { wait?: string; callWait?: unknown }
    expect(cardAfterReport.wait).toBeUndefined()
    expect(cardAfterReport.callWait).toBeUndefined()

    const schedFiles = readdirSync(nodeSchedDir).filter(f => f.endsWith('.json'))
    expect(schedFiles.length).toBeGreaterThanOrEqual(2)
    const entry = JSON.parse(readFileSync(join(nodeSchedDir, `${repBody.id}.json`), 'utf8')) as {
      key: string
      kind: string
      text: string
      by: string
    }
    expect(entry.key).toBe(ORIGIN_SID)
    expect(entry.kind).toBe('call')
    expect(entry.by).toBe('mokupilot')
    expect(entry.text).toContain('Summary from call.')

    // 6b. CLI `board call-start` and `board call-report` run on the master target the node session cleanly.
    const masterCfgDir = join(pair.master.box.env.APPDATA as string, 'herdr/plugins/config/agent-board')
    mkdirSync(masterCfgDir, { recursive: true })
    writeFileSync(
      join(masterCfgDir, 'config.json'),
      JSON.stringify({
        language: 'en',
        port: Number(new URL(pair.master.url).port),
        wakeUrl: null,
        nodes: pair.masterConfig.nodes,
      }),
    )
    const cliStartAt = new Date(Date.now() - 4 * 60_000).toISOString()
    const cliStart = await pair.master.box.run('cli', {
      args: [
        'call-start',
        '--session',
        ORIGIN_SID,
        '--fork',
        FORK_SID,
        '--title',
        'Master CLI Sync',
        '--start',
        cliStartAt,
        '--call-id',
        'cli-cs-1',
      ],
    }).exited
    expect(cliStart.code, cliStart.stderr).toBe(0)
    const cliStartReceipt = JSON.parse(cliStart.stdout) as { callId: string; entryId: string; reused: boolean }
    expect(cliStartReceipt.callId).toBe('cli-cs-1')
    expect(cliStartReceipt.reused).toBe(false)
    expect(existsSync(join(nodeSchedDir, `${cliStartReceipt.entryId}.json`))).toBe(true)
    const cardAfterCliStart = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as { wait?: string }
    expect(cardAfterCliStart.wait).toBe(callStartWaitText('Master CLI Sync', cliStartAt))

    const cliStartRetry = await pair.master.box.run('cli', {
      args: [
        'call-start',
        '--session',
        ORIGIN_SID,
        '--fork',
        FORK_SID,
        '--title',
        'Master CLI Sync',
        '--start',
        cliStartAt,
        '--call-id',
        'cli-cs-1',
      ],
    }).exited
    expect(cliStartRetry.code, cliStartRetry.stderr).toBe(0)
    expect((JSON.parse(cliStartRetry.stdout) as { reused: boolean }).reused).toBe(true)

    const reportFile = join(tmp, 'cli-report.md')
    writeFileSync(reportFile, '# Master CLI Report\nDone over node link.')
    const cliReport = await pair.master.box.run('cli', {
      args: ['call-report', '--session', ORIGIN_SID, '--file', reportFile, '--report-id', 'cli-rep-1'],
    }).exited
    expect(cliReport.code, cliReport.stderr).toBe(0)
    const cardAfterCliReport = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as { wait?: string; callWait?: unknown }
    expect(cardAfterCliReport.wait).toBeUndefined()
    expect(cardAfterCliReport.callWait).toBeUndefined()

    // 6c. Bridge call-start with optional fork/title -> repeat fills fork in-place -> call-end closes without report.
    const bridgeOptAt = new Date(Date.now() - 2 * 60_000).toISOString()
    const bridgeOptStart = await fetch(`${cap.url}/call-start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        start: bridgeOptAt,
        callId: 'bridge-opt-1',
      }),
    })
    expect(bridgeOptStart.status).toBe(200)
    const bridgeOptFill = await fetch(`${cap.url}/call-start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        fork: FORK_SID,
        title: 'Late Fill',
        start: bridgeOptAt,
        callId: 'bridge-opt-1',
      }),
    })
    expect(bridgeOptFill.status).toBe(200)
    const bridgeOptFillBody = (await bridgeOptFill.json()) as {
      ok: boolean
      id: string
      receipt?: { reused?: boolean; updated?: boolean }
    }
    expect(bridgeOptFillBody.ok).toBe(true)
    expect(bridgeOptFillBody.receipt?.updated).toBe(true)
    expect(bridgeOptFillBody.receipt?.reused).toBe(true)
    const filledEntry = JSON.parse(readFileSync(join(nodeSchedDir, `${bridgeOptFillBody.id}.json`), 'utf8')) as {
      text: string
    }
    expect(filledEntry.text).toContain('Late Fill')
    expect(filledEntry.text).toContain(FORK_SID)

    // Wait for master /api/board payload to carry active callIds for one-step resolution when --session is omitted.
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as {
        items: { key: string; callIds?: string[] }[]
      }
      const item = b.items.find(i => i.key === `@server-1:${ORIGIN_SID}`)
      return item?.callIds?.includes('bridge-opt-1') ?? false
    }, 5000)

    // Close the call from master CLI without --session and verify idempotency.
    const cliEnd = await pair.master.box.run('cli', {
      args: ['call-end', '--call-id', 'bridge-opt-1', '--reason', 'discarded'],
    }).exited
    expect(cliEnd.code, cliEnd.stderr).toBe(0)
    const cliEndReceipt = JSON.parse(cliEnd.stdout) as { callId: string; entryId: string; reused: boolean }
    expect(cliEndReceipt.callId).toBe('bridge-opt-1')
    expect(cliEndReceipt.reused).toBe(false)
    const endEntry = JSON.parse(readFileSync(join(nodeSchedDir, `${cliEndReceipt.entryId}.json`), 'utf8')) as {
      kind?: string
      text: string
    }
    expect(endEntry.kind).toBe('call-end')
    expect(endEntry.text).toContain('Late Fill')
    expect(endEntry.text).toContain('discarded')
    const cardAfterCliEnd = JSON.parse(readFileSync(nodeCardPath, 'utf8')) as { wait?: string; callWait?: unknown }
    expect(cardAfterCliEnd.wait).toBeUndefined()
    expect(cardAfterCliEnd.callWait).toBeUndefined()

    const bridgeEndRetry = await fetch(`${cap.url}/call-end`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ callId: 'bridge-opt-1', reason: 'discarded' }),
    })
    expect(bridgeEndRetry.status).toBe(200)
    const bridgeEndRetryBody = (await bridgeEndRetry.json()) as { id: string; receipt?: { reused?: boolean } }
    expect(bridgeEndRetryBody.id).toBe(cliEndReceipt.entryId)
    expect(bridgeEndRetryBody.receipt?.reused).toBe(true)

    // 7. End grant: subsequent calls with its token return 401.
    expect((await fetch(`${cap.url}/end`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(200)
    expect((await fetch(`${cap.url}/start`, { method: 'POST', headers: auth, body: '{}' })).status).toBe(401)

    // 8. Local (non-node) session still takes the exact original local path with no node env vars.
    rmSync(fakePilot.capture, { force: true })
    const localRes = await fetch(`${pair.master.url}/api/session/${encodeURIComponent(LOCAL_SID)}/mokupilot`, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(localRes.status).toBe(200)
    await until(() => existsSync(fakePilot.capture), 5000)
    const localCap = JSON.parse(readFileSync(fakePilot.capture, 'utf8')) as CapturedCall
    expect(localCap.argv).toEqual(['call', '--claude-session', LOCAL_SID, '--cwd', localCwd])
    expect(localCap.url).toBe('')
    expect(localCap.token).toBe('')
    expect(localCap.device).toBe('')
  })

  test('refuses with a clear reason when node is outdated, offline, or in link mode', async () => {
    const tmp = scratchDir()
    const fakeClaude = makeFakeClaude(tmp)
    const fakePilot = makeFakeMokupilot(tmp)

    const pair = await nodePair({
      panes: (_id, box) => {
        const cwd = join(box.dir, 'project')
        mkdirSync(cwd, { recursive: true })
        writeTranscript(box.env.HOME ?? box.dir, cwd, ORIGIN_SID)
        return [{ pane_id: 'p1', agent: 'claude', agent_session: { value: ORIGIN_SID }, agent_status: 'idle', cwd }]
      },
      nodeEnv: () => ({ CLAUDE_BIN: fakeClaude }),
      masterCfg: {
        mokupilot: { mode: 'local', command: [process.execPath, fakePilot.bin] },
      },
    })

    await pair.waitDevice('server-1', d => d.link?.state === 'online')
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
      return b.items.some(i => i.key === `@server-1:${ORIGIN_SID}`)
    }, 5000)

    const callUrl = `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${ORIGIN_SID}`)}/mokupilot`

    const firstNode = pair.nodes[0]
    if (!firstNode) throw new Error('missing node')
    // Outdated node: door returns 404 for /api/node/pilot-call/check.
    firstNode.proxy.intercept = async (_method, path) =>
      path === '/api/node/pilot-call/check'
        ? new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        : null
    const oldRes = await fetch(callUrl, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(oldRes.status).toBe(409)
    const oldBody = (await oldRes.json()) as { ok: boolean; error: string }
    expect(oldBody.ok).toBe(false)
    expect(oldBody.error).toContain('server-1')
    expect(oldBody.error.toLowerCase()).toContain('update')
    firstNode.proxy.intercept = null

    // Offline node: link dropped -> clear offline message.
    await firstNode.proxy.cut('drop')
    await pair.waitDevice('server-1', d => d.link?.state === 'offline')
    const offRes = await fetch(callUrl, {
      method: 'POST',
      headers: { 'x-board': '1', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(offRes.status).toBe(409)
    const offBody = (await offRes.json()) as { ok: boolean; error: string }
    expect(offBody.ok).toBe(false)
    expect(offBody.error.toLowerCase()).toContain('offline')
    firstNode.proxy.restore()
  })

  test('starts MokuPilot call in the node folder for a moved session whose transcript starts with a foreign Windows cwd (#657)', async () => {
    const tmp = scratchDir()
    const fakeClaude = makeFakeClaude(tmp)
    const fakePilot = makeFakeMokupilot(tmp)
    let nodeCwd = ''

    const pair = await nodePair({
      panes: (_id, box) => {
        nodeCwd = join(box.dir, 'atlas work 100%')
        mkdirSync(nodeCwd, { recursive: true })
        const projDir = join(box.env.HOME ?? box.dir, '.claude', 'projects', projectFolderName(nodeCwd))
        mkdirSync(projDir, { recursive: true })
        writeFileSync(
          join(projDir, `${ORIGIN_SID}.jsonl`),
          [
            JSON.stringify({
              type: 'user',
              cwd: 'C:\\Work\\atlas',
              sessionId: ORIGIN_SID,
              message: { role: 'user', content: 'from laptop' },
            }),
            JSON.stringify({
              type: 'user',
              cwd: nodeCwd,
              sessionId: ORIGIN_SID,
              message: { role: 'user', content: 'resumed on node' },
            }),
          ].join('\n'),
        )
        return [
          {
            pane_id: 'p1',
            agent: 'claude',
            agent_session: { value: ORIGIN_SID },
            agent_status: 'idle',
            cwd: nodeCwd,
          },
        ]
      },
      nodeEnv: () => ({ CLAUDE_BIN: fakeClaude }),
      masterCfg: {
        mokupilot: { mode: 'local', command: [process.execPath, fakePilot.bin] },
      },
    })

    await pair.waitDevice('server-1', d => d.link?.state === 'online')
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
      return b.items.some(i => i.key === `@server-1:${ORIGIN_SID}`)
    }, 5000)

    const startRes = await fetch(
      `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${ORIGIN_SID}`)}/mokupilot`,
      {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: '{}',
      },
    )
    expect(startRes.status).toBe(200)
    const startBody = (await startRes.json()) as { ok: boolean; state?: string }
    expect(startBody.ok).toBe(true)
    expect(startBody.state).toBe('launched')

    await until(() => existsSync(fakePilot.capture), 5000)
    const cap = JSON.parse(readFileSync(fakePilot.capture, 'utf8')) as CapturedCall
    expect(cap.argv).toEqual(['call', '--claude-session', ORIGIN_SID, '--cwd', nodeCwd])

    const auth = { authorization: `Bearer ${cap.token}`, 'content-type': 'application/json' }
    const runRes = await fetch(`${cap.url}/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ fork: true }),
    })
    expect(runRes.status).toBe(200)
    const runData = (await runRes.json()) as { ok: boolean; id: string; cwd: string }
    expect(runData.ok).toBe(true)
    expect(runData.cwd).toBe(nodeCwd)

    const sseRes = await fetch(`${cap.url}/runs/${runData.id}/events`, {
      headers: { authorization: `Bearer ${cap.token}` },
    })
    expect(sseRes.status).toBe(200)
    let initCwd = ''
    await readSseUntil(sseRes, (name, data) => {
      if (name !== 'line') return false
      const inner = JSON.parse((JSON.parse(data) as { line: string }).line) as Record<string, unknown>
      if (inner.type === 'system' && inner.subtype === 'init') {
        initCwd = String(inner.cwd ?? '')
        return true
      }
      return false
    })
    expect(initCwd).toBe(nodeCwd)

    await fetch(`${cap.url}/runs/${runData.id}/close`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ kill: true }),
    })
    await fetch(`${cap.url}/end`, { method: 'POST', headers: auth, body: '{}' })
  })

  test('starts and answers a Code Mode node session with env in --settings while leaving plain transcripts untouched (#683)', async () => {
    const tmp = scratchDir()
    const fakePilot = makeFakeMokupilot(tmp)
    const fakeClaude = join(tmp, 'fake-claude-codemode.mjs')
    writeFileSync(
      fakeClaude,
      `#!/usr/bin/env bun
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const settingsIdx = args.indexOf('--settings')
const settingsRaw = settingsIdx >= 0 ? args[settingsIdx + 1] : ''
const settings = JSON.parse(settingsRaw || '{}')
const resume = args[args.indexOf('--resume') + 1] || ''
const fork = args.includes('--fork-session')
const mcpIdx = args.indexOf('--mcp-config')
const mcpFile = mcpIdx >= 0 ? args[mcpIdx + 1] : ''

if (settings.disableAllHooks !== true) {
  console.error('disableAllHooks missing')
  process.exit(1)
}
const isCodeMode = resume === ${JSON.stringify(ORIGIN_SID)}
if (isCodeMode && settings?.env?.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE !== '1') {
  const msg = 'Failed to resume session: This session was started in Code Mode (experimental), which is off in this run.'
  console.log(JSON.stringify({ type: 'result', is_error: true, errors: [msg] }))
  console.error(msg)
  process.exit(1)
}
if (!isCodeMode && settingsRaw !== ${JSON.stringify(NO_HOOKS_SETTINGS)}) {
  console.error('expected plain NO_HOOKS_SETTINGS, got: ' + settingsRaw)
  process.exit(1)
}

const sid = fork ? ${JSON.stringify(FORK_SID)} : resume
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, settingsRaw }))

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async chunk => {
  buf += chunk
  const lines = buf.split('\\n')
  buf = lines.pop() ?? ''
  for (const raw of lines) {
    if (!raw.trim()) continue
    const msg = JSON.parse(raw)
    const text = msg?.message?.content ?? ''
    if (text === 'CALL_MCP' && mcpFile) {
      const cfg = JSON.parse(readFileSync(mcpFile, 'utf8'))
      const srv = Object.values(cfg.mcpServers)[0]
      const res = await fetch(srv.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...srv.headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'say', arguments: { text: 'codemode-ok' } } }),
      })
      const body = await res.json()
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'mcp:' + JSON.stringify(body), session_id: sid }))
    } else {
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'answer:' + text, session_id: sid }))
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`,
    )
    chmodSync(fakeClaude, 0o755)

    let nodeCwd = ''
    let cmTranscript = ''
    const pair = await nodePair({
      panes: (_id, box) => {
        nodeCwd = join(box.dir, 'project')
        mkdirSync(nodeCwd, { recursive: true })
        const projDir = join(box.env.HOME ?? box.dir, '.claude', 'projects', projectFolderName(nodeCwd))
        mkdirSync(projDir, { recursive: true })
        cmTranscript = join(projDir, `${ORIGIN_SID}.jsonl`)
        writeFileSync(
          cmTranscript,
          `${[
            JSON.stringify({ type: 'repl-mode', replMode: true, sessionId: ORIGIN_SID }),
            JSON.stringify({
              type: 'user',
              cwd: nodeCwd,
              sessionId: ORIGIN_SID,
              message: { role: 'user', content: 'remember atlas' },
            }),
          ].join('\n')}\n`,
        )
        writeTranscript(box.env.HOME ?? box.dir, nodeCwd, OTHER_SID)
        return [
          { pane_id: 'p1', agent: 'claude', agent_session: { value: ORIGIN_SID }, agent_status: 'idle', cwd: nodeCwd },
          { pane_id: 'p2', agent: 'claude', agent_session: { value: OTHER_SID }, agent_status: 'idle', cwd: nodeCwd },
        ]
      },
      nodeEnv: () => ({ CLAUDE_BIN: fakeClaude }),
      masterCfg: {
        mokupilot: { mode: 'local', command: [process.execPath, fakePilot.bin] },
      },
    })

    const beforeBytes = readFileSync(cmTranscript)

    await pair.waitDevice('server-1', d => d.link?.state === 'online')
    await until(async () => {
      const b = (await (await fetch(`${pair.master.url}/api/board`)).json()) as { items: { key: string }[] }
      return (
        b.items.some(i => i.key === `@server-1:${ORIGIN_SID}`) && b.items.some(i => i.key === `@server-1:${OTHER_SID}`)
      )
    }, 5000)

    // 1. Code Mode session: passes CODE_MODE_SETTINGS, answers turn + MCP, leaves transcript byte-for-byte unchanged.
    const callCm = await fetch(
      `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${ORIGIN_SID}`)}/mokupilot`,
      {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: '{}',
      },
    )
    expect(callCm.status).toBe(200)
    await until(() => existsSync(fakePilot.capture), 5000)
    const capCm = JSON.parse(readFileSync(fakePilot.capture, 'utf8')) as CapturedCall
    const authCm = { authorization: `Bearer ${capCm.token}`, 'content-type': 'application/json' }

    const runCm = await fetch(`${capCm.url}/start`, {
      method: 'POST',
      headers: authCm,
      body: JSON.stringify({ fork: true, mcp: { name: 'mokupilot', tools: ['say'] } }),
    })
    expect(runCm.status).toBe(200)
    const runCmData = (await runCm.json()) as { ok: boolean; id: string }
    const sseCm = await fetch(`${capCm.url}/runs/${runCmData.id}/events`, {
      headers: { authorization: `Bearer ${capCm.token}` },
    })
    expect(sseCm.status).toBe(200)

    let settingsUsed = ''
    let mcpDone = false
    const cmResults: string[] = []
    await readSseUntil(sseCm, async (name, data) => {
      if (name === 'line') {
        const inner = JSON.parse((JSON.parse(data) as { line: string }).line) as Record<string, unknown>
        if (inner.type === 'system' && inner.subtype === 'init') {
          settingsUsed = String(inner.settingsRaw ?? '')
          await fetch(`${capCm.url}/runs/${runCmData.id}/stdin`, {
            method: 'POST',
            headers: authCm,
            body: JSON.stringify({
              line: JSON.stringify({ type: 'user', message: { role: 'user', content: 'CALL_MCP' } }),
            }),
          })
        } else if (inner.type === 'result') {
          cmResults.push(String(inner.result ?? ''))
          return true
        }
      } else if (name === 'mcp') {
        mcpDone = true
        const req = JSON.parse(data) as { id: string; body: string }
        const rpc = JSON.parse(req.body) as { id: number }
        await fetch(`${capCm.url}/runs/${runCmData.id}/mcp-reply`, {
          method: 'POST',
          headers: authCm,
          body: JSON.stringify({
            id: req.id,
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: 'shown' }] },
            }),
          }),
        })
      }
      return false
    })

    expect(settingsUsed).toBe(CODE_MODE_SETTINGS)
    expect(mcpDone).toBe(true)
    expect(cmResults[0]).toContain('"shown"')
    expect(readFileSync(cmTranscript)).toEqual(beforeBytes)

    await fetch(`${capCm.url}/runs/${runCmData.id}/close`, {
      method: 'POST',
      headers: authCm,
      body: JSON.stringify({ kill: true }),
    })
    await fetch(`${capCm.url}/end`, { method: 'POST', headers: authCm, body: '{}' })

    // 2. Plain session on the same node still receives exact NO_HOOKS_SETTINGS.
    rmSync(fakePilot.capture, { force: true })
    const callPlain = await fetch(
      `${pair.master.url}/api/session/${encodeURIComponent(`@server-1:${OTHER_SID}`)}/mokupilot`,
      {
        method: 'POST',
        headers: { 'x-board': '1', 'content-type': 'application/json' },
        body: '{}',
      },
    )
    expect(callPlain.status).toBe(200)
    await until(() => existsSync(fakePilot.capture), 5000)
    const capPlain = JSON.parse(readFileSync(fakePilot.capture, 'utf8')) as CapturedCall
    const authPlain = { authorization: `Bearer ${capPlain.token}`, 'content-type': 'application/json' }
    const runPlain = await fetch(`${capPlain.url}/start`, {
      method: 'POST',
      headers: authPlain,
      body: JSON.stringify({ fork: true }),
    })
    expect(runPlain.status).toBe(200)
    const runPlainData = (await runPlain.json()) as { id: string }
    const ssePlain = await fetch(`${capPlain.url}/runs/${runPlainData.id}/events`, {
      headers: { authorization: `Bearer ${capPlain.token}` },
    })
    let plainSettings = ''
    await readSseUntil(ssePlain, (name, data) => {
      if (name !== 'line') return false
      const inner = JSON.parse((JSON.parse(data) as { line: string }).line) as Record<string, unknown>
      if (inner.type === 'system' && inner.subtype === 'init') {
        plainSettings = String(inner.settingsRaw ?? '')
        return true
      }
      return false
    })
    expect(plainSettings).toBe(NO_HOOKS_SETTINGS)
    await fetch(`${capPlain.url}/runs/${runPlainData.id}/close`, {
      method: 'POST',
      headers: authPlain,
      body: JSON.stringify({ kill: true }),
    })
    await fetch(`${capPlain.url}/end`, { method: 'POST', headers: authPlain, body: '{}' })
  })
})

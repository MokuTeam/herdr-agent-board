// Reproducible latency benchmark for issue #1002 in an isolated temp herdr workspace.
// Measures CLI vs direct Bun.connect socket API on a real bash PTY, a 40 ms delayed-redraw TUI,
// an 8-key burst (0 ms and 60 ms RTT), and an event-driven mock Unix socket server.
// Usage: bun test/support/bench-terminal.ts
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { herdr as realHerdr, herdrText as realHerdrText } from '../../src/adapters/herdr.ts'
import { createHerdrSocket, type HerdrSocket } from '../../src/adapters/herdr-socket.ts'
import { translator } from '../../src/core/i18n/translator.ts'
import { applyDiff, type LineDiff, plainText } from '../../src/core/terminal/term-model.ts'
import type { Config, Item } from '../../src/core/types.ts'
import { dispatch } from '../../src/server/http.ts'
import { terminalRoute } from '../../src/server/routes/terminal.ts'
import { createTerminals } from '../../src/services/terminals.ts'
import { terminalApi } from '../../web/src/api/terminal.ts'
import { type TermRefs, terminalEngine } from '../../web/src/hooks/useTerminal.ts'
import { unusedPort } from './board-server.ts'

interface Stats {
  cold: number
  med: number
  p95: number
  min: number
  max: number
}

interface ParsedLog {
  via: string
  checkMs: number
  checkMode: string
  queueMs: number
  sendMs: number
  readMs: number | null
  frameMs: number | null
  afterSendMs: number | null
  readNum: number | null
}

function stats(vals: number[]): Stats {
  if (!vals.length) return { cold: 0, med: 0, p95: 0, min: 0, max: 0 }
  const s = [...vals].sort((a, b) => a - b)
  const med = s[Math.floor((s.length - 1) / 2)] ?? 0
  const p95 = s[Math.min(s.length - 1, Math.floor((s.length - 1) * 0.95))] ?? 0
  return {
    cold: Math.round(vals[0] ?? 0),
    med: Math.round(med),
    p95: Math.round(p95),
    min: Math.round(s[0] ?? 0),
    max: Math.round(s.at(-1) ?? 0),
  }
}

function parseLog(line: string): ParsedLog | null {
  const m =
    /check=(\d+)ms\((\w+)\) queue=(\d+)ms send=(\d+)ms read=(\d+|none)(?:ms)? frame=(\d+|none)(?:ms\(afterSend=(\d+)ms,read#(\d+)\))?/.exec(
      line,
    )
  if (!m) return null
  const viaM = /via=(\w+)/.exec(line)
  return {
    via: viaM?.[1] ?? 'cli',
    checkMs: Number(m[1]),
    checkMode: m[2] ?? '',
    queueMs: Number(m[3]),
    sendMs: Number(m[4]),
    readMs: m[5] === 'none' ? null : Number(m[5]),
    frameMs: m[6] === 'none' ? null : Number(m[6]),
    afterSendMs: m[7] ? Number(m[7]) : null,
    readNum: m[8] ? Number(m[8]) : null,
  }
}

async function openSse(url: string) {
  const ac = new AbortController()
  const res = await fetch(url, { signal: ac.signal })
  const body = res.body
  if (!body) throw new Error('missing SSE body')
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let lines: string[] = []
  const waiters: Array<() => void> = []
  let firstDone = false
  let firstResolve: () => void = () => {}
  const firstReady = new Promise<void>(r => {
    firstResolve = r
  })

  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        for (;;) {
          const idx = buf.indexOf('\n\n')
          if (idx < 0) break
          const chunk = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue
            const msg = JSON.parse(line.slice(6)) as { t: string } & LineDiff
            if (msg.t === 'frame') {
              lines = applyDiff(lines, msg)
              if (!firstDone) {
                firstDone = true
                firstResolve()
              }
              for (const w of waiters.splice(0)) w()
            }
          }
        }
      }
    } catch {}
  })()

  await firstReady
  return {
    waitForText: async (needle: string, timeoutMs = 5000) => {
      const deadline = performance.now() + timeoutMs
      while (!lines.map(plainText).join('\n').includes(needle)) {
        const left = deadline - performance.now()
        if (left <= 0) {
          throw new Error(`timeout waiting for ${needle} in:\n${lines.map(plainText).join('\n').slice(-400)}`)
        }
        await new Promise<void>(r => {
          const t = setTimeout(r, Math.min(left, 40))
          waiters.push(() => {
            clearTimeout(t)
            r()
          })
        })
      }
    },
    close: () => ac.abort(),
  }
}

async function runMode(mode: 'cli' | 'socket', dir: string) {
  const ws = (await realHerdr([
    'workspace',
    'create',
    '--cwd',
    dir,
    '--label',
    `bench-1002-${mode}`,
    '--no-focus',
  ])) as {
    workspace: { workspace_id: string }
    root_pane: { pane_id: string }
  }
  const wsId = ws.workspace.workspace_id
  const pane = ws.root_pane.pane_id
  await Bun.sleep(400)
  const logs: string[] = []
  const realSock = mode === 'socket' ? createHerdrSocket() : null
  const sock: HerdrSocket | null = realSock
    ? {
        async call(method, params, timeoutMs) {
          if (method === 'agent.get' && params.target === pane) {
            await realSock.call(method, params, timeoutMs).catch(() => null)
            return { type: 'agent_info', agent: { agent_session: { value: 'bench-s1' } } } as never
          }
          return realSock.call(method, params, timeoutMs)
        },
        subscribe: realSock.subscribe,
        close: realSock.close,
      }
    : null

  const benchHerdr: typeof realHerdr = async <T = unknown>(args: string[], timeoutMs?: number): Promise<T> => {
    if (args[0] === 'agent' && args[1] === 'get' && args[2] === pane) {
      await realHerdr(args, timeoutMs).catch(() => null)
      return { type: 'agent_info', agent: { agent_session: { value: 'bench-s1' } } } as T
    }
    return realHerdr<T>(args, timeoutMs)
  }

  const terminals = createTerminals({
    herdr: benchHerdr,
    herdrText: realHerdrText,
    socket: sock,
    file: join(dir, `terminals-${mode}.json`),
    log: line => logs.push(line),
    timing: true,
  })
  const item = {
    key: 'bench-s1',
    session: 'bench-s1',
    pane,
    cwd: dir,
    name: 'bench',
    agent: 'claude',
  } as unknown as Item
  const cfg = { terminal: true } as unknown as Config
  const port = await unusedPort()
  const token = `bench-${mode}`
  const route = terminalRoute({ cfg, terminals, find: k => (k === item.key ? item : undefined), publish: () => {} })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url)
      return dispatch([route], req, url, decodeURIComponent(url.pathname), {
        port,
        token,
        stale: () => false,
      })
    },
  })
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const sse = await openSse(`${baseUrl}/api/term/${item.key}/agent/stream?t=${token}`)
    const sendStep = async (steps: unknown[]) => {
      const res = await fetch(`${baseUrl}/api/term/${item.key}/agent/input?timing=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ session: 'bench-s1', steps }),
      })
      if (!res.ok) throw new Error(`input failed: ${res.status} ${await res.text()}`)
    }

    await sendStep([{ text: 'export PS1="READY> "' }, { key: 'enter' }])
    await sse.waitForText('READY> ')
    await Bun.sleep(250)

    // Warm check + single keys into bash PTY (10 keys, 250 ms apart).
    await sendStep([{ key: 'ctrl+u' }])
    await Bun.sleep(200)
    logs.length = 0

    const bashE2E: number[] = []
    const chars1 = 'abcdefghij'.split('')
    for (let i = 0; i < chars1.length; i++) {
      const ch = chars1[i] ?? ''
      const t0 = performance.now()
      await sendStep([{ text: ch }])
      await sse.waitForText(`READY> ${chars1.slice(0, i + 1).join('')}`)
      bashE2E.push(Math.round(performance.now() - t0))
      await Bun.sleep(250)
    }
    await sendStep([{ key: 'ctrl+u' }])
    await Bun.sleep(250)
    const bashParsed = logs
      .splice(0)
      .map(parseLog)
      .filter((x): x is ParsedLog => x !== null)

    // Start 40 ms delayed-redraw TUI for single keys and burst runs.
    await sendStep([{ text: 'python3 tui.py' }, { key: 'enter' }])
    await sse.waitForText('TUI_UP')
    await Bun.sleep(250)
    logs.length = 0

    const tuiE2E: number[] = []
    for (const ch of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J']) {
      const t0 = performance.now()
      await sendStep([{ text: ch }])
      await sse.waitForText(`ECHO:${ch}`)
      tuiE2E.push(Math.round(performance.now() - t0))
      await Bun.sleep(250)
    }
    await Bun.sleep(250)
    const tuiParsed = logs
      .splice(0)
      .map(parseLog)
      .filter((x): x is ParsedLog => x !== null)

    async function runBurst(rttMs: number, chars: string[]) {
      const listeners = new Map<string, Set<(e: unknown) => void>>()
      const makeTarget = () => {
        const map = new Map<string, Set<(e: unknown) => void>>()
        return {
          style: { setProperty: () => {} },
          value: '',
          textContent: '',
          clientWidth: 800,
          clientHeight: 500,
          scrollHeight: 1000,
          scrollTop: 0,
          offsetWidth: 500,
          offsetTop: 0,
          isConnected: true,
          inert: false,
          focus: () => {},
          blur: () => {},
          append: () => {},
          remove: () => {},
          contains: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
          addEventListener: (type: string, fn: (e: unknown) => void) => {
            let s = map.get(type)
            if (!s) {
              s = new Set()
              map.set(type, s)
            }
            s.add(fn)
          },
          removeEventListener: (type: string, fn: (e: unknown) => void) => {
            map.get(type)?.delete(fn)
          },
          dispatch: (type: string, ev: Record<string, unknown>) => {
            for (const fn of map.get(type) ?? []) fn(ev)
          },
        }
      }
      const saved = {
        document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
        addEventListener: Object.getOwnPropertyDescriptor(globalThis, 'addEventListener'),
        removeEventListener: Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener'),
        getComputedStyle: Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle'),
        getSelection: Object.getOwnPropertyDescriptor(globalThis, 'getSelection'),
        EventSource: Object.getOwnPropertyDescriptor(globalThis, 'EventSource'),
        fetch: Object.getOwnPropertyDescriptor(globalThis, 'fetch'),
      }
      const realFetch = globalThis.fetch
      const t = translator('en')
      let burstLines: string[] = []
      const esAc = new AbortController()
      const startStream = (streamUrl: string, onMsg: () => ((e: { data: string }) => void) | null) => {
        void (async () => {
          const res = await realFetch(`${baseUrl}${streamUrl}`, { signal: esAc.signal })
          const reader = res.body?.getReader()
          if (!reader) return
          const dec = new TextDecoder()
          let buf = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value, { stream: true })
            for (;;) {
              const idx = buf.indexOf('\n\n')
              if (idx < 0) break
              const chunk = buf.slice(0, idx)
              buf = buf.slice(idx + 2)
              for (const line of chunk.split('\n')) {
                if (!line.startsWith('data: ')) continue
                const data = line.slice(6)
                const msg = JSON.parse(data) as { t: string } & LineDiff
                if (msg.t === 'frame') burstLines = applyDiff(burstLines, msg)
                onMsg()?.({ data })
              }
            }
          }
        })().catch(() => {})
      }

      const inputEl = makeTarget()
      const refs: TermRefs = {
        layer: { current: makeTarget() as never },
        win: { current: makeTarget() as never },
        scrim: { current: makeTarget() as never },
        screen: { current: makeTarget() as never },
        scroller: { current: makeTarget() as never },
        lines: { current: makeTarget() as never },
        input: { current: inputEl as never },
      }
      const docTarget = makeTarget()
      Object.defineProperty(globalThis, 'document', {
        value: {
          hidden: false,
          activeElement: null,
          createElement: () => makeTarget(),
          addEventListener: docTarget.addEventListener,
          removeEventListener: docTarget.removeEventListener,
        },
        configurable: true,
      })
      Object.defineProperty(globalThis, 'addEventListener', {
        value: (type: string, fn: (e: unknown) => void) => {
          let s = listeners.get(type)
          if (!s) {
            s = new Set()
            listeners.set(type, s)
          }
          s.add(fn)
        },
        configurable: true,
      })
      Object.defineProperty(globalThis, 'removeEventListener', {
        value: (type: string, fn: (e: unknown) => void) => listeners.get(type)?.delete(fn),
        configurable: true,
      })
      Object.defineProperty(globalThis, 'getComputedStyle', {
        value: () => ({ paddingLeft: '0', paddingRight: '0', fontSize: '14px', lineHeight: '18px' }),
        configurable: true,
      })
      Object.defineProperty(globalThis, 'getSelection', { value: () => null, configurable: true })
      Object.defineProperty(globalThis, 'EventSource', {
        value: class {
          readyState = 1
          onmessage: ((e: { data: string }) => void) | null = null
          onerror: (() => void) | null = null
          constructor(u: string) {
            startStream(u, () => this.onmessage)
          }
          close() {
            this.readyState = 2
            esAc.abort()
          }
        },
        configurable: true,
      })
      Object.defineProperty(globalThis, 'fetch', {
        value: async (u: unknown, init?: RequestInit) => {
          const s = String(u)
          const full = s.startsWith('http') ? s : `${baseUrl}${s}${s.includes('?') ? '&' : '?'}timing=1`
          if (rttMs) await Bun.sleep(rttMs / 2)
          const r = await realFetch(full, init)
          if (rttMs) await Bun.sleep(rttMs / 2)
          return r
        },
        configurable: true,
      })

      const engine = terminalEngine({
        refs,
        focus: () => ({ open: () => {}, close: () => {}, isTop: () => true }),
        api: terminalApi(() => t),
        t: () => t,
        toast: () => {},
        canMutate: () => true,
        item: k => (k === item.key ? item : undefined),
        token: () => token,
        shells: () => [],
        wake: async () => {},
        focusAgent: () => {},
        openUrl: () => {},
        storage: { get: (_k, fb) => fb, set: () => {} },
        coarse: () => false,
      })
      const unmount = engine.mount()
      engine.open(item.key, null, 'agent')
      const deadline = Date.now() + 4000
      while (engine.view.get().status !== 'live') {
        if (Date.now() > deadline) throw new Error('engine not live')
        await Bun.sleep(10)
      }
      // First warm key confirms x-term-order echo before measuring an 8-key pipelined burst.
      inputEl.dispatch('beforeinput', {
        isComposing: false,
        inputType: 'insertText',
        data: 'W',
        preventDefault: () => {},
      })
      const warmDeadline = Date.now() + 4000
      while (!burstLines.map(plainText).join('\n').includes('ECHO:W')) {
        if (Date.now() > warmDeadline) throw new Error('warmup timeout')
        await Bun.sleep(10)
      }
      await Bun.sleep(150)
      logs.length = 0

      const tStart = performance.now()
      for (const ch of chars) {
        inputEl.dispatch('beforeinput', {
          isComposing: false,
          inputType: 'insertText',
          data: ch,
          preventDefault: () => {},
        })
        await Bun.sleep(25)
      }
      const lastChar = chars.at(-1) ?? ''
      const waitEnd = Date.now() + 8000
      while (!burstLines.map(plainText).join('\n').includes(`ECHO:${lastChar}`)) {
        if (Date.now() > waitEnd) throw new Error(`burst timeout:\n${burstLines.map(plainText).join('\n').slice(-400)}`)
        await Bun.sleep(10)
      }
      const totalMs = Math.round(performance.now() - tStart)
      unmount()
      engine.stop()
      esAc.abort()
      for (const [name, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(globalThis, name, desc)
        else Reflect.deleteProperty(globalThis, name)
      }
      const parsed = logs
        .splice(0)
        .map(parseLog)
        .filter((x): x is ParsedLog => x !== null)
      return { totalMs, batches: parsed.length }
    }

    const burst0 = await runBurst(0, ['k', 'l', 'm', 'n', 'o', 'p', 'r', 's'])
    const burst60 = await runBurst(60, ['t', 'u', 'v', 'w', 'x', 'y', 'z', '0'])

    await sendStep([{ key: 'ctrl+c' }])
    await Bun.sleep(200)
    sse.close()

    return {
      bash: {
        via: bashParsed[0]?.via ?? mode,
        e2e: stats(bashE2E),
        check: stats(bashParsed.map(x => x.checkMs)),
        send: stats(bashParsed.map(x => x.sendMs)),
        read: stats(bashParsed.flatMap(x => (x.readMs === null ? [] : [x.readMs]))),
        frame: stats(bashParsed.flatMap(x => (x.frameMs === null ? [] : [x.frameMs]))),
      },
      tui40ms: {
        via: tuiParsed[0]?.via ?? mode,
        e2e: stats(tuiE2E),
        check: stats(tuiParsed.map(x => x.checkMs)),
        send: stats(tuiParsed.map(x => x.sendMs)),
        read: stats(tuiParsed.flatMap(x => (x.readMs === null ? [] : [x.readMs]))),
        frame: stats(tuiParsed.flatMap(x => (x.frameMs === null ? [] : [x.frameMs]))),
      },
      burst0,
      burst60,
    }
  } finally {
    terminals.stopAll()
    realSock?.close()
    await server.stop(true)
    await realHerdr(['workspace', 'close', wsId]).catch(() => {})
  }
}

async function runEventDrivenMock(dir: string) {
  const sockPath = join(dir, 'mock-event.sock')
  let rev = 1
  let screen = 'READY>\n'
  const subs = new Set<Socket>()
  const srv = createServer(c => {
    let b = ''
    c.on('data', d => {
      b += d.toString('utf8')
      let i = b.indexOf('\n')
      while (i >= 0) {
        const req = JSON.parse(b.slice(0, i)) as { id: string; method: string; params: Record<string, unknown> }
        b = b.slice(i + 1)
        i = b.indexOf('\n')
        if (req.method === 'events.subscribe') {
          subs.add(c)
          c.on('close', () => subs.delete(c))
          c.write(`${JSON.stringify({ id: req.id, result: { type: 'subscription_started' } })}\n`)
        } else if (req.method === 'agent.get') {
          c.write(
            `${JSON.stringify({ id: req.id, result: { type: 'agent_info', agent: { agent_session: { value: 'm1' } } } })}\n`,
          )
        } else if (req.method === 'pane.layout') {
          c.write(
            `${JSON.stringify({ id: req.id, result: { type: 'pane_layout', layout: { panes: [{ pane_id: 'mp1', rect: { width: 100, height: 30 } }] } } })}\n`,
          )
        } else if (req.method === 'pane.read') {
          c.write(
            `${JSON.stringify({ id: req.id, result: { type: 'pane_read', read: { text: screen, revision: rev } } })}\n`,
          )
        } else if (req.method === 'pane.send_input') {
          const txt = String(req.params.text ?? '')
          c.write(`${JSON.stringify({ id: req.id, result: { type: 'ok' } })}\n`)
          setTimeout(() => {
            rev++
            screen += `ECHO:${txt}\n`
            const ev = JSON.stringify({
              event: 'pane_output_changed',
              data: { type: 'pane_output_changed', pane_id: 'mp1', revision: rev },
            })
            for (const sc of subs) sc.write(`${ev}\n`)
          }, 40)
        }
      }
    })
  })
  await new Promise<void>(r => srv.listen(sockPath, r))

  const logs: string[] = []
  const sock = createHerdrSocket({ endpoint: sockPath })
  const terms = createTerminals({
    herdr: async () => {
      throw new Error('CLI should not run')
    },
    herdrText: async () => {
      throw new Error('CLI should not run')
    },
    socket: sock,
    file: join(dir, 'ev-terminals.json'),
    log: l => logs.push(l),
    timing: true,
  })
  const item = {
    key: 'm1',
    session: 'm1',
    pane: 'mp1',
    cwd: dir,
    name: 'mock',
    kind: 'claude',
    status: 'working',
  } as unknown as Item
  const route = terminalRoute({
    cfg: { terminal: true } as unknown as Config,
    terminals: terms,
    find: k => (k === 'm1' ? item : undefined),
    publish: () => {},
  })
  const port = await unusedPort()
  const token = 'mock-ev'
  const httpSrv = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 0,
    fetch(req) {
      const u = new URL(req.url)
      return dispatch([route], req, u, decodeURIComponent(u.pathname), { port, token, stale: () => false })
    },
  })
  try {
    const sse = await openSse(`http://127.0.0.1:${port}/api/term/m1/agent/stream?t=${token}`)
    await Bun.sleep(100)
    logs.length = 0
    const e2e: number[] = []
    for (const ch of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      const t0 = performance.now()
      await fetch(`http://127.0.0.1:${port}/api/term/m1/agent/input?timing=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ session: 'm1', steps: [{ text: ch }] }),
      })
      await sse.waitForText(`ECHO:${ch}`)
      e2e.push(Math.round(performance.now() - t0))
      await Bun.sleep(250)
    }
    await Bun.sleep(100)
    sse.close()
    const parsed = logs.map(parseLog).filter((x): x is ParsedLog => x !== null)
    return {
      e2e: stats(e2e),
      check: stats(parsed.map(x => x.checkMs)),
      send: stats(parsed.map(x => x.sendMs)),
      read: stats(parsed.flatMap(x => (x.readMs === null ? [] : [x.readMs]))),
      frame: stats(parsed.flatMap(x => (x.frameMs === null ? [] : [x.frameMs]))),
    }
  } finally {
    terms.stopAll()
    sock.close()
    await httpSrv.stop(true)
    for (const sc of subs) sc.destroy()
    srv.close()
  }
}

const dir = mkdtempSync(join(tmpdir(), 'bench-1002-'))

try {
  writeFileSync(
    join(dir, 'tui.py'),
    [
      'import sys, tty, termios, time',
      'fd = 0',
      'old = termios.tcgetattr(fd)',
      'tty.setraw(fd)',
      'print("TUI_UP", flush=True)',
      'try:',
      '  while True:',
      '    c = sys.stdin.read(1)',
      '    if c == "\\x03": break',
      '    time.sleep(0.04)',
      '    sys.stdout.write("ECHO:" + c + "\\r\\n")',
      '    sys.stdout.flush()',
      'finally:',
      '  termios.tcsetattr(fd, termios.TCSADRAIN, old)',
      '',
    ].join('\n'),
  )

  const cli = await runMode('cli', dir)
  const socket = await runMode('socket', dir)
  const eventMock = await runEventDrivenMock(dir)
  console.log(JSON.stringify({ cli, socket, eventMock }, null, 2))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
process.exit(0)

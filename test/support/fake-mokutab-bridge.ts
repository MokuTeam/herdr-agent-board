// Fake MokuTab bridge implementing viewer contract v1 (MokuTeam/MokuTab#48, #1185) on a free
// loopback port and a temp data dir. Tests use only this fixture, never the real bridge on 12306
// or ~/.mokutab.
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserStreamEvent, BrowserTab } from '../../src/core/browser-view.ts'

export interface FakeBridgeAck {
  profile: string
  tab_id: number
  ts: number
}

export interface FakeBridgeInput {
  profile: string
  tab_id: number
  msg: Record<string, unknown>
}

interface StreamConn {
  ws: { send(data: string): void; close(): void }
  profile: string
  tabId: number
  held: boolean
}

export interface FakeMokutabBridge {
  readonly port: number
  readonly url: string
  readonly dataDir: string
  readonly tabsCalls: string[]
  readonly streamQueries: string[]
  readonly rejectedOrigins: string[]
  readonly acks: FakeBridgeAck[]
  readonly inputs: FakeBridgeInput[]
  releaseOnCloseCount: number
  setTabs(tabs: BrowserTab[]): void
  setOldBridge(old: boolean): void
  rotateToken(nextToken?: string): string
  currentToken(): string
  setHeldByOtherViewer(profile: string, tabId: number, held: boolean): void
  pushFrame(profile: string, tabId: number, frame?: Partial<Extract<BrowserStreamEvent, { type: 'frame' }>>): void
  pushMeta(profile: string, tabId: number, url: string, title: string): void
  pushControl(profile: string, tabId: number, holder: 'agent' | 'person'): void
  pushError(profile: string, tabId: number, code: string, message: string, close?: boolean): void
  closeTab(profile: string, tabId: number): void
  close(): Promise<void>
}

export interface FakeBridgeOptions {
  dataDir?: string
  tabs?: BrowserTab[]
  oldBridge?: boolean
  initialToken?: string
}

const keyOf = (profile: string, tabId: number): string => `${profile}:${tabId}`

export async function fakeMokutabBridge(opts: FakeBridgeOptions = {}): Promise<FakeMokutabBridge> {
  const ownsDir = !opts.dataDir
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'fake-mokutab-'))
  mkdirSync(dataDir, { recursive: true })

  let token = opts.initialToken ?? randomBytes(32).toString('hex')
  const writeToken = (tok: string) => {
    writeFileSync(join(dataDir, 'view-token'), `${tok}\n`, { mode: 0o600 })
  }
  writeToken(token)

  let tabs: BrowserTab[] = (opts.tabs ?? []).map(t => ({ ...t, holder: { ...t.holder } }))
  let oldBridge = opts.oldBridge ?? false
  const tabsCalls: string[] = []
  const streamQueries: string[] = []
  const rejectedOrigins: string[] = []
  const acks: FakeBridgeAck[] = []
  const inputs: FakeBridgeInput[] = []
  const otherHeld = new Set<string>()
  const conns = new Set<StreamConn>()

  const api = {
    releaseOnCloseCount: 0,
  }

  const server = Bun.serve<{ profile: string; tabId: number }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      const origin = req.headers.get('origin')
      if (origin) {
        rejectedOrigins.push(origin)
        return new Response(JSON.stringify({ error: 'origin forbidden' }), { status: 403 })
      }
      const auth = req.headers.get('authorization')
      if (auth !== `Bearer ${token}`) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
      }
      const u = new URL(req.url)
      if (req.method === 'GET' && u.pathname === '/view/tabs') {
        tabsCalls.push(u.search)
        if (oldBridge) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        const pane = u.searchParams.get('pane')
        const session = u.searchParams.get('session')
        const filtered = tabs.filter(t => (!pane || t.pane === pane) && (!session || t.session === session))
        return Response.json({ version: 1, tabs: filtered })
      }
      if (u.pathname === '/view/stream') {
        streamQueries.push(u.search)
        if (oldBridge) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 })
        const profile = u.searchParams.get('profile') ?? ''
        const tabId = Number(u.searchParams.get('tab_id') ?? '0')
        if (srv.upgrade(req, { data: { profile, tabId } })) return undefined
        return new Response('upgrade required', { status: 400 })
      }
      return new Response('not found', { status: 404 })
    },
    websocket: {
      open(ws) {
        const { profile, tabId } = ws.data
        const tab = tabs.find(t => t.profile === profile && t.tab_id === tabId)
        if (!tab) {
          ws.send(JSON.stringify({ type: 'error', code: 'no_tab', message: 'tab not found' }))
          ws.close()
          return
        }
        const conn: StreamConn = { ws, profile, tabId, held: false }
        conns.add(conn)
        ws.send(JSON.stringify({ type: 'control', holder: tab.holder.kind }))
        ws.send(JSON.stringify({ type: 'meta', url: tab.url, title: tab.title }))
      },
      message(ws, raw) {
        const { profile, tabId } = ws.data
        const conn = [...conns].find(c => c.ws === ws)
        if (!conn) return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(String(raw)) as Record<string, unknown>
        } catch {
          return
        }
        const tab = tabs.find(t => t.profile === profile && t.tab_id === tabId)
        if (msg.type === 'ack' && typeof msg.ts === 'number') {
          acks.push({ profile, tab_id: tabId, ts: msg.ts })
          return
        }
        if (msg.type === 'take') {
          if (otherHeld.has(keyOf(profile, tabId))) {
            ws.send(JSON.stringify({ type: 'error', code: 'held_by_other_viewer', message: 'held by other viewer' }))
            return
          }
          conn.held = true
          if (tab) tab.holder = { kind: 'person', since: new Date().toISOString() }
          ws.send(JSON.stringify({ type: 'control', holder: 'person' }))
          inputs.push({ profile, tab_id: tabId, msg })
          return
        }
        if (msg.type === 'release') {
          conn.held = false
          if (tab) tab.holder = { kind: 'agent', since: new Date().toISOString() }
          ws.send(JSON.stringify({ type: 'control', holder: 'agent' }))
          inputs.push({ profile, tab_id: tabId, msg })
          return
        }
        if (!conn.held) {
          ws.send(JSON.stringify({ type: 'error', code: 'not_held', message: 'viewer does not hold tab' }))
          return
        }
        inputs.push({ profile, tab_id: tabId, msg })
      },
      close(ws) {
        const conn = [...conns].find(c => c.ws === ws)
        if (!conn) return
        conns.delete(conn)
        if (conn.held) {
          conn.held = false
          api.releaseOnCloseCount += 1
          const tab = tabs.find(t => t.profile === conn.profile && t.tab_id === conn.tabId)
          if (tab) tab.holder = { kind: 'agent', since: new Date().toISOString() }
        }
      },
    },
  })

  const port = server.port ?? 0
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    dataDir,
    tabsCalls,
    streamQueries,
    rejectedOrigins,
    acks,
    inputs,
    get releaseOnCloseCount() {
      return api.releaseOnCloseCount
    },
    set releaseOnCloseCount(n: number) {
      api.releaseOnCloseCount = n
    },
    setTabs(next) {
      tabs = next.map(t => ({ ...t, holder: { ...t.holder } }))
    },
    setOldBridge(old) {
      oldBridge = old
    },
    rotateToken(nextToken) {
      token = nextToken ?? randomBytes(32).toString('hex')
      writeToken(token)
      return token
    },
    currentToken: () => token,
    setHeldByOtherViewer(profile, tabId, held) {
      if (held) otherHeld.add(keyOf(profile, tabId))
      else otherHeld.delete(keyOf(profile, tabId))
    },
    pushFrame(profile, tabId, frame = {}) {
      const ev: Extract<BrowserStreamEvent, { type: 'frame' }> = {
        type: 'frame',
        data: frame.data ?? Buffer.from('fake-jpeg').toString('base64'),
        width: frame.width ?? 800,
        height: frame.height ?? 600,
        viewport_width: frame.viewport_width ?? 1280,
        viewport_height: frame.viewport_height ?? 800,
        device_scale: frame.device_scale ?? 1,
        ts: frame.ts ?? Date.now(),
      }
      for (const c of conns) {
        if (c.profile === profile && c.tabId === tabId) c.ws.send(JSON.stringify(ev))
      }
    },
    pushMeta(profile, tabId, url, title) {
      const ev: BrowserStreamEvent = { type: 'meta', url, title }
      for (const c of conns) {
        if (c.profile === profile && c.tabId === tabId) c.ws.send(JSON.stringify(ev))
      }
    },
    pushControl(profile, tabId, holder) {
      const tab = tabs.find(t => t.profile === profile && t.tab_id === tabId)
      if (tab) tab.holder = { kind: holder, since: new Date().toISOString() }
      const ev: BrowserStreamEvent = { type: 'control', holder }
      for (const c of conns) {
        if (c.profile === profile && c.tabId === tabId) c.ws.send(JSON.stringify(ev))
      }
    },
    closeTab(profile, tabId) {
      tabs = tabs.filter(t => !(t.profile === profile && t.tab_id === tabId))
      for (const c of [...conns]) {
        if (c.profile === profile && c.tabId === tabId) {
          c.ws.send(JSON.stringify({ type: 'error', code: 'tab_closed', message: 'tab closed' }))
          c.ws.close()
        }
      }
    },
    pushError(profile, tabId, code, message, close = true) {
      for (const c of [...conns]) {
        if (c.profile === profile && c.tabId === tabId) {
          c.ws.send(JSON.stringify({ type: 'error', code, message }))
          if (close) c.ws.close()
        }
      }
    },
    async close() {
      for (const c of [...conns]) c.ws.close()
      await server.stop(true)
      if (ownsDir) rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

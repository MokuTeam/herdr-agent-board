// What the bridge's tests share: a fake NanoClaw module on the bridge's unix socket, its topics, and a
// wait. It lives beside them and is no test itself.
import { connect, type Socket } from 'node:net'
import {
  type BridgeFrame,
  encodeFrame,
  type HandedFile,
  type ModuleFrame,
  parseBridgeFrame,
  takeLines,
} from '../../assistant-bridge/src/protocol.ts'

export const INBOX_ID = 'telegram:100:7'
export const TRAVEL_ID = 'telegram:100:9'
export const TOPICS = [
  { id: INBOX_ID, name: 'hub' },
  { id: TRAVEL_ID, name: 'travel' },
]

export class FakeModule {
  frames: BridgeFrame[] = []
  private sock: Socket
  private rest = ''
  private waiters: Array<() => void> = []
  ready: Promise<void>
  constructor(path: string) {
    this.sock = connect(path)
    this.sock.setEncoding('utf8')
    this.ready = new Promise((res, rej) => {
      this.sock.once('connect', () => res())
      this.sock.once('error', rej)
    })
    this.sock.on('data', (chunk: string) => {
      const got = takeLines(this.rest, chunk)
      if (!got) return
      this.rest = got.rest
      for (const l of got.lines) {
        const f = parseBridgeFrame(l)
        if (f) this.frames.push(f)
      }
      for (const w of this.waiters.splice(0)) w()
    })
  }
  send(f: ModuleFrame): void {
    this.sock.write(encodeFrame(f))
  }
  async take<T extends BridgeFrame['t']>(t: T, ms = 3000): Promise<Extract<BridgeFrame, { t: T }>> {
    const deadline = Date.now() + ms
    for (;;) {
      const i = this.frames.findIndex(f => f.t === t)
      if (i >= 0) return this.frames.splice(i, 1)[0] as Extract<BridgeFrame, { t: T }>
      const left = deadline - Date.now()
      if (left <= 0) throw new Error(`no ${t} frame; have ${this.frames.map(f => f.t).join(',') || 'none'}`)
      await new Promise<void>(res => {
        this.waiters.push(res)
        setTimeout(res, left)
      })
    }
  }
  /** Lets what is in flight arrive, then gives the frames of a type not yet taken. */
  async none<T extends BridgeFrame['t']>(t: T, ms = 150): Promise<Extract<BridgeFrame, { t: T }>[]> {
    await new Promise(r => setTimeout(r, ms))
    return this.frames.filter(f => f.t === t) as Extract<BridgeFrame, { t: T }>[]
  }
  async hello(topics = TOPICS): Promise<Extract<BridgeFrame, { t: 'welcome' }>> {
    await this.ready
    this.send({ t: 'hello', v: 1, topics })
    return this.take('welcome')
  }
  async call(
    from: string,
    op: 'send' | 'inbox' | 'bind' | 'threads',
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string; files?: HandedFile[] }> {
    const req = crypto.randomUUID()
    this.send({ t: 'call', req, from, op, args } as ModuleFrame)
    for (;;) {
      const r = await this.take('result')
      if (r.req === req) return { ok: r.ok, text: r.text, ...(r.files && { files: r.files }) }
    }
  }
  close(): void {
    this.sock.destroy()
  }
}

export const until = async (ok: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!ok()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 5))
  }
}

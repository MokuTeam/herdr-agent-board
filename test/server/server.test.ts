import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyBoardPatch } from '../../src/core/board-patch.ts'
import { type StreamEvent, takeEvents } from '../../src/core/event-stream.ts'
import { logged, serveBoard } from '../support/board-server.ts'
import { sandbox, until } from '../support/sandbox.ts'

type Board = {
  stale: boolean
  lastSuccessfulRefreshAt: number | null
  items: { session: string | null }[]
  categories: unknown[]
  columns: unknown[]
}

test('GET and SSE expose initial, failed, successful, stale and recovered snapshots', async () => {
  const box = await sandbox()
  const gate = join(box.dir, 'first-refresh')
  box.state({ 'api snapshot': { error: 'offline', waitFor: gate } })
  const { url, proc } = await serveBoard(box)
  const get = async (): Promise<Board> => {
    const response = await fetch(`${url}/api/board`, { signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200)
    return (await response.json()) as Board
  }
  const initial = await get()
  assert.equal(initial.stale, true)
  assert.equal(initial.lastSuccessfulRefreshAt, null)
  assert.deepEqual(initial.items, [])
  assert.ok(initial.categories.length)
  assert.equal(initial.columns.length, 5)

  const controller = new AbortController()
  const stream = await fetch(`${url}/api/events`, { signal: controller.signal })
  if (!stream.body) throw new Error('no event stream')
  const reader = stream.body.getReader()
  const decoder = new TextDecoder()
  const events: Board[] = []
  let text = ''
  let readingError: unknown
  const reading = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        text += decoder.decode(value, { stream: true })
        for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
          const event = text.slice(0, end)
          text = text.slice(end + 2)
          const line = event.split('\n').find(line => line.startsWith('data: '))
          if (line) events.push(JSON.parse(line.slice(6)) as Board)
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) readingError = err
    }
  })()
  onTestFinished(async () => {
    controller.abort()
    await reading
  })
  await until(() => events.length > 0)
  assert.deepEqual(events[0], initial)
  writeFileSync(gate, '')
  // First failure must never make the initial empty snapshot look live.
  await until(() => logged(proc, 'offline'))
  assert.equal((await get()).lastSuccessfulRefreshAt, null)

  const snapshot = {
    panes: [{ pane_id: 'p1', agent: 'claude', agent_session: { value: 's1' }, agent_status: 'idle' }],
    tabs: [],
    workspaces: [],
  }
  box.state({ 'api snapshot': { result: { snapshot } } })
  proc.send('refresh')
  await until(() => events.some(e => !e.stale))
  const successful = await get()
  assert.equal(successful.stale, false)
  assert.equal(typeof successful.lastSuccessfulRefreshAt, 'number')
  assert.equal(successful.items[0]?.session, 's1')

  box.state({ 'api snapshot': { error: 'offline' } })
  const beforeFailure = events.length
  proc.send('refresh')
  await until(() => events.slice(beforeFailure).some(e => e.stale))
  const stale = await get()
  assert.equal(stale.stale, true)
  assert.equal(stale.lastSuccessfulRefreshAt, successful.lastSuccessfulRefreshAt)
  assert.deepEqual(stale.items, successful.items)
  await until(() => events.some(e => e.stale && e.lastSuccessfulRefreshAt === successful.lastSuccessfulRefreshAt))

  box.state({ 'api snapshot': { result: { snapshot } } })
  const beforeRecovery = events.length
  proc.send('refresh')
  await until(() => events.slice(beforeRecovery).some(e => !e.stale))
  const recovered = await get()
  assert.equal(recovered.stale, false)
  assert.ok((recovered.lastSuccessfulRefreshAt ?? 0) >= (stale.lastSuccessfulRefreshAt ?? 0))
  assert.deepEqual(recovered.items, stale.items)
  await until(() => events.some(e => !e.stale && e.lastSuccessfulRefreshAt === recovered.lastSuccessfulRefreshAt))
  assert.equal(readingError, undefined)
  controller.abort()
  await reading
}, 20_000)

test('/api/events?delta=1 sends the board whole, then what changed; without it every board whole', async () => {
  const box = await sandbox()
  const pane = (n: number, status: string) => ({
    pane_id: `p${n}`,
    agent: 'claude',
    agent_session: { value: `s${n}` },
    agent_status: status,
  })
  const snapshot = (status: string) => ({
    'api snapshot': { result: { snapshot: { panes: [pane(1, 'idle'), pane(2, status)], tabs: [], workspaces: [] } } },
  })
  box.state(snapshot('idle'))
  const { url, proc } = await serveBoard(box)
  const follow = async (path: string) => {
    const controller = new AbortController()
    const stream = await fetch(`${url}${path}`, { signal: controller.signal })
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader()
    const decoder = new TextDecoder()
    const events: StreamEvent[] = []
    let text = ''
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        const taken = takeEvents(text + decoder.decode(value, { stream: true }))
        text = taken.rest
        events.push(...taken.events.filter(e => !e.name || e.name === 'patch'))
      }
    })().catch(() => {})
    onTestFinished(async () => {
      controller.abort()
      await reading
    })
    return events
  }
  await until(async () => ((await (await fetch(`${url}/api/board`)).json()) as Board).items.length === 2)
  const whole = await follow('/api/events')
  const patched = await follow('/api/events?delta=1')
  await until(() => whole.length === 1 && patched.length === 1)
  box.state(snapshot('working'))
  proc.send('refresh')
  await until(() => whole.length === 2 && patched.length === 2)
  assert.deepEqual(
    [whole.map(e => e.name), patched.map(e => e.name)],
    [
      ['', ''],
      ['', 'patch'],
    ],
  )
  const [first, change] = patched.map(e => JSON.parse(e.data))
  assert.deepEqual(applyBoardPatch(first, change), JSON.parse(whole[1]?.data ?? ''))
  assert.ok((patched[1]?.data.length ?? 0) < (whole[1]?.data.length ?? 0) / 2)
})

import { expect, onTestFinished, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { sandbox, until } from '../support/sandbox.ts'

test('Board refresh delivers an ask and an open native dialog without starting a session', async () => {
  const box = await sandbox()
  const records = join(box.env.LOCALAPPDATA as string, 'herdr/plugins/agent-board/telegram-notifications/secret')
  mkdirSync(records, { recursive: true, mode: 0o700 })
  writeFileSync(join(records, 'default.json'), JSON.stringify({ token: `12345:${'X'.repeat(25)}` }), { mode: 0o600 })
  const requests: { chat_id: number; text: string }[] = []
  const fixture = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { chat_id: number; text: string }
      requests.push(body)
      return Response.json({
        ok: true,
        result: { chat: { id: body.chat_id, type: 'private' }, message_id: requests.length },
      })
    },
  })
  onTestFinished(() => fixture.stop(true))
  const sid = 'f81d4fae-7dec-41d0-a765-00a0c91e6bf6'
  mkdirSync(box.cards, { recursive: true })
  const card = join(box.cards, `${sid}.json`)
  const snapshot = (status: 'idle' | 'blocked' | 'working') =>
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            panes: [
              {
                pane_id: 'p7',
                agent: 'claude',
                agent_status: status,
                agent_session: { value: sid },
                cwd: box.dir,
              },
            ],
            tabs: [],
            workspaces: [],
          },
        },
      },
    })
  snapshot('idle')
  writeFileSync(card, JSON.stringify({ key: sid, ask: 'PRIVATE', askSince: 7 }))
  const options = {
    wake: false,
    telegramNotifications: { on: true, chatId: 111, boardUrl: 'https://board.example.test/' },
  }
  const start = () => serveBoard(box, options, { TEST_TELEGRAM_HTTP: fixture.url.href })
  let { proc } = await start()
  async function refresh() {
    const count = proc.messages.filter(m => (m as { refreshed?: boolean }).refreshed).length
    proc.send('refresh')
    await until(() => proc.messages.filter(m => (m as { refreshed?: boolean }).refreshed).length > count)
  }
  await refresh()
  await until(() => requests.length === 1)
  snapshot('working')
  await refresh()
  snapshot('idle')
  await refresh()
  writeFileSync(
    card,
    JSON.stringify({
      key: sid,
      asking: { id: 'tool-1', detail: 'PRIVATE', at: Date.now(), questions: null },
    }),
  )
  snapshot('blocked')
  await refresh()
  await until(() => requests.length === 2)
  expect(requests.map(r => r.chat_id)).toEqual([111, 111])
  expect(requests[0]?.text).toContain('has a question')
  expect(requests[1]?.text).toContain('terminal dialog')
  for (const request of requests) {
    expect(request.text).toContain(`https://board.example.test/#session=${sid}`)
    expect(request.text).not.toContain('PRIVATE')
  }
  expect(proc.messages.some(m => 'wakeStarted' in (m as object))).toBe(false)
  proc.kill()
  await proc.exited
  ;({ proc } = await start())
  await refresh()
  snapshot('idle')
  writeFileSync(card, JSON.stringify({ key: sid, ask: 'PRIVATE follow-up', askSince: 8 }))
  await refresh()
  await until(() => requests.length === 3)
  expect(requests[2]?.text).toContain('has a question')
  expect(box.calls().some(c => c.some(s => s === 'prompt' || s === 'send-keys' || s === 'run'))).toBe(false)
})

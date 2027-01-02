import { expect, test } from 'bun:test'
import { focusMac, macClient } from '../../src/integrations/mac-focus.ts'

const sockets = `herdr 10 me 4u unix 0xa 0t0 /node a/herdr.sock
herdr 10 me 5u unix 0xb 0t0 /node a/herdr-client.sock
herdr 11 me 7u unix 0xc 0t0 ->0xb
herdr 20 me 4u unix 0xd 0t0 /other/herdr.sock
herdr 20 me 5u unix 0xe 0t0 /other/herdr-client.sock
herdr 21 me 7u unix 0xf 0t0 ->0xe`

test('clients are identified by their connection to this server, never by pane or title', () => {
  expect(macClient(sockets, '/node a/herdr.sock')).toEqual({ server: 10, pid: 11 })
  expect(macClient(sockets, '/other/herdr.sock')).toEqual({ server: 20, pid: 21 })
  expect(macClient(sockets, '/missing/herdr.sock')).toBeNull()
  expect(macClient(`${sockets}\nherdr 12 me 7u unix 0x10 0t0 ->0xb`, '/node a/herdr.sock')).toBeNull()
})
const target = { session: 'abc', pane: 'p1', terminal: 't', agent: 'codex' }
const current = { pane_id: 'p1', terminal_id: 't', agent: 'codex', agent_session: { value: 'abc' } }
function fixture() {
  const calls: string[] = []
  const io = {
    snapshot: async () => ({ workspaces: [], tabs: [], panes: [current], focused_pane_id: 'p1' }),
    select: async () => {
      calls.push('focus')
    },
    show: async () => {
      calls.push('raise')
      return true
    },
  }
  return { io, calls }
}
test('local or routed to this Mac: verify selection and window separately', async () => {
  const { io, calls } = fixture()
  expect(await focusMac(target, io)).toBe('shown')
  expect(calls).toEqual(['focus', 'raise'])
  expect(await focusMac(target, { ...io, show: async () => false })).toBe('selected')
  expect(
    await focusMac(target, { ...io, snapshot: async () => ({ ...(await io.snapshot()), focused_pane_id: 'p2' }) }),
  ).toBe('stale')
})
test('foreign device or stale pane is never focused, including reused pane ids', async () => {
  const { io, calls } = fixture()
  for (const change of [
    { device: 'peer' },
    { session: 'def' },
    { terminal: 't2' },
    { pane: 'p2' },
    { agent: 'claude' },
    { session: null },
  ]) {
    expect(await focusMac({ ...target, ...change }, io)).toBe('stale')
  }
  expect(calls).toEqual([])
})
test('registration changes during selection: no window activated', async () => {
  const { io, calls } = fixture()
  expect(
    await focusMac(target, {
      ...io,
      snapshot: async () => ({ ...(await io.snapshot()), panes: calls.length ? [] : [current] }),
    }),
  ).toBe('stale')
  expect(calls).toEqual(['focus'])
})

test('temporary Codex key needs a fresh process identity before focus and after it', async () => {
  const { io, calls } = fixture()
  const pane = { ...current, agent_session: null }
  const card = { ...target, session: null, codexRun: '12@t' }
  const snapshot = async () => ({ ...(await io.snapshot()), panes: [pane] })
  const currentRun = async () => ({ run: '12@t', session: null })
  expect(await focusMac(card, { ...io, snapshot, current: async () => ({ run: '13@t', session: null }) })).toBe('stale')
  expect(calls).toEqual([])
  expect(await focusMac(card, { ...io, snapshot, current: currentRun })).toBe('shown')
  expect(calls).toEqual(['focus', 'raise'])
})

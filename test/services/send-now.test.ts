import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { sandbox } from '../support/sandbox.ts'

setDefaultTimeout(15_000)

const screen = (name: string): string =>
  readFileSync(new URL(`../support/screens/${name}.txt`, import.meta.url), 'utf8')
const rule = '─'.repeat(40)
const prompt = (text = ''): string => [rule, `❯ ${text}`, rule, '  ? for shortcuts'].join('\n')
const agent = (status = 'working', session = 'expected', kind = 'claude') => ({
  result: { agent: { agent: kind, agent_status: status, agent_session: { value: session } } },
})
const item = { pane: 'pane1', session: 'expected', agent: 'claude', name: 'Test' }
const typing = (calls: string[][]) =>
  calls.filter(args => args[1] === 'prompt' || args[0] === 'pane' || args[1] === 'send-keys')

describe('sendUrgent (#1126)', () => {
  for (const input of ['', '\x1b[2mTry running the tests\x1b[0m']) {
    test(`working Claude with ${input ? 'dim placeholder' : 'empty input'} types via pane send-text + enter`, async () => {
      const box = await sandbox()
      box.state({
        'agent get': agent('working'),
        'agent read': { text: prompt(input) },
        'pane send-text': { result: {} },
        'pane send-keys': { result: {} },
      })
      const out = await box.run('send', {
        item,
        cfg: { language: 'en' },
        text: '-line one\nline two\tthree',
        opts: { urgent: true },
      }).exited
      expect(out.code).toBe(0)
      expect(JSON.parse(out.stdout)).toEqual({ ok: true })
      expect(typing(box.calls())).toEqual([
        ['pane', 'send-text', 'pane1', ' -line one line two three'],
        ['pane', 'send-keys', 'pane1', 'enter'],
      ])
    })
  }

  test('sleeping Claude wakes first, waits for namedAgent, then types via pane send-text + enter', async () => {
    const box = await sandbox()
    box.state({ 'agent get': { error: 'must wake first' } })
    let wakes = 0
    const server = http.createServer((_req, res) => {
      wakes++
      box.state({
        'agent get': {
          seq: [{ result: { agent: { agent: 'claude', agent_status: 'idle' } } }, agent('idle'), agent('idle')],
        },
        'agent read': { text: prompt('') },
        'pane send-text': { result: {} },
        'pane send-keys': { result: {} },
      })
      res.setHeader('content-type', 'application/json')
      res.end('{"ok":true}')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const cfg = {
        language: 'en',
        wakeUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      }
      const out = await box.run(
        'send',
        { item: { ...item, sleeping: true }, cfg, text: 'wake urgent', opts: { urgent: true } },
        { BOARD_NAMED_WAIT_MS: '2000', BOARD_TEST_PACE: '0.02' },
      ).exited
      expect(out.code).toBe(0)
      expect(JSON.parse(out.stdout)).toEqual({ ok: true })
      expect(wakes).toBe(1)
      expect(typing(box.calls())).toEqual([
        ['pane', 'send-text', 'pane1', 'wake urgent'],
        ['pane', 'send-keys', 'pane1', 'enter'],
      ])
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })

  for (const [name, status, text] of [
    ['blocked status', 'blocked', prompt('')],
    ['permission dialog', 'working', screen('permission-bash')],
    ['teach auto mode', 'working', screen('teach-auto-mode')],
    ['empty capture', 'working', ''],
  ] as const) {
    test(`refuses on ${name} without typing`, async () => {
      const box = await sandbox()
      box.state({
        'agent get': agent(status),
        'agent read': { text },
        'pane send-text': { result: {} },
        'pane send-keys': { result: {} },
      })
      const out = await box.run('send', {
        item,
        cfg: { language: 'en' },
        text: 'do not type',
        opts: { urgent: true },
      }).exited
      expect(out.code).toBe(0)
      expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, dialog: true, why: 'dialog open' })
      expect(typing(box.calls())).toEqual([])
    })
  }

  test('refuses when input box has a draft without typing', async () => {
    const box = await sandbox()
    box.state({
      'agent get': agent('working'),
      'agent read': { text: prompt('half written thought') },
      'pane send-text': { result: {} },
      'pane send-keys': { result: {} },
    })
    const out = await box.run('send', {
      item,
      cfg: { language: 'en' },
      text: 'do not merge',
      opts: { urgent: true },
    }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, busy: true, draft: true, why: 'draft in input box' })
    expect(typing(box.calls())).toEqual([])
  })

  for (const kind of ['agy', 'codex', 'pi', 'custom'] as const) {
    test(`refuses unsupported harness ${kind} without waking or typing`, async () => {
      const box = await sandbox()
      let wakes = 0
      const server = http.createServer((_req, res) => {
        wakes++
        res.end('{"ok":true}')
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        box.state({
          'agent get': agent('working', 'expected', kind),
          'agent read': { text: prompt('') },
        })
        const out = await box.run('send', {
          item: { ...item, agent: kind, sleeping: true },
          cfg: { language: 'en', wakeUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
          text: 'urgent',
          opts: { urgent: true },
        }).exited
        expect(out.code).toBe(0)
        expect(JSON.parse(out.stdout)).toMatchObject({
          ok: false,
          unsupported: true,
          why: `${kind} does not support mid-turn delivery`,
        })
        expect(wakes).toBe(0)
        expect(box.calls()).toEqual([])
      } finally {
        await new Promise(resolve => server.close(resolve))
      }
    })
  }

  test('refuses when session changes during screen read (TOCTOU)', async () => {
    const box = await sandbox()
    box.state({
      'agent get': { seq: [agent('working', 'expected'), agent('working', 'replacement')] },
      'agent read': { text: prompt('') },
      'pane send-text': { result: {} },
      'pane send-keys': { result: {} },
    })
    const out = await box.run('send', {
      item,
      cfg: { language: 'en' },
      text: 'urgent',
      opts: { urgent: true },
    }).exited
    expect(out.code).toBe(0)
    expect(JSON.parse(out.stdout)).toMatchObject({ ok: false, why: 'session changed in pane' })
    expect(typing(box.calls())).toEqual([])
  })
})

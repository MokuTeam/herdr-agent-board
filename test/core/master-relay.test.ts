// The master relay's declared table, wire and rules (#764, core/master-relay.ts): pure.
import { describe, expect, test } from 'bun:test'
import { boardSlicesOf, slicesOf } from '../../src/core/board-slices.ts'
import {
  BOARD_SLICES_PATH,
  masterPath,
  masterScopeBody,
  masterScopePath,
  NODE_CLI_PATH,
  NODE_VIEWER_PATH,
  OWNER_CLI_COMMANDS,
  OWNER_THREAD_SUBS,
  ownerCliCommand,
  ownerCliOf,
  plainPath,
  RELAY_INLINE_BYTES,
  RELAY_OWNER_SETTINGS,
  RELAY_TABLE,
  relayChunkOf,
  relayHeadOf,
  relayMatch,
  relayOwnerSetting,
  relayRequestOf,
  relayRuns,
  relayTablePath,
} from '../../src/core/master-relay.ts'
import { applyNodesEdit, nodesConfig, nodesEditOf } from '../../src/core/nodes.ts'

const none = (): boolean => false

describe("relayMatch: the threads group and other machines' sessions, nothing else", () => {
  test('the threads routes the issue names are the table', () => {
    for (const [method, path] of [
      ['GET', '/api/threads'],
      ['GET', '/api/threads/events'],
      ['GET', '/api/threads/atlas-12'],
      ['GET', '/api/threads/%D0%B0-1'],
      ['POST', '/api/threads'],
      ['POST', '/api/threads/atlas-12'],
    ] as const) {
      const m = relayMatch(method, path, none)
      expect(m?.kind).toBe('table')
      expect(m?.kind === 'table' && m.entry.group).toBe('threads')
    }
    const events = relayMatch('GET', '/api/threads/events', none)
    expect(events?.kind === 'table' && events.entry.stream).toBe(true)
  })

  test("decisions (#781) are the table: the master holds the node sessions' questions", () => {
    for (const method of ['GET', 'POST'] as const) {
      const m = relayMatch(method, '/api/decisions', none)
      expect(m?.kind === 'table' && m.entry.group).toBe('decisions')
    }
    expect(relayMatch('GET', '/api/decisions/x', none)).toBeNull()
  })

  test("what stays local is not the relay's: other settings, local sessions, other methods", () => {
    for (const [method, path] of [
      ['POST', '/api/settings'],
      ['POST', '/api/fs/dirs/x'],
      ['POST', '/api/open-url'],
      ['GET', '/api/fs/stat'],
      ['GET', '/api/upload'],
      ['POST', '/api/secret/0123'],
      ['POST', '/uploads/2026-01-01/a.png'],
      ['GET', '/uploads/a.png'],
      ['POST', '/api/profiles'],
      ['GET', '/api/feature-settings'],
      ['GET', '/api/categories'],
      ['GET', '/api/threads/a/b'],
      ['GET', '/api/time/x'],
      ['GET', '/api/calendar-reminders'],
      ['POST', '/api/board-slices'],
      ['GET', '/api/node-cli'],
      ['GET', '/api/board'],
      ['POST', '/api/reveal'],
      ['GET', '/api/session/pane-p1'],
      ['GET', '/api/term/pane-p1/agent/stream'],
      ['POST', '/api/term/@ben:k/shell/focus'],
      ['POST', '/api/term/@ben:k/agent/stream'],
      ['GET', '/api/term/@ben:k/shell/open'],
      ['GET', '/api/launch/@ben:l1'],
      ['POST', '/api/browser/@ben:k/tabs'],
      ['GET', '/api/browser/@ben:k/input'],
      ['GET', '/api/browser/@ben:k/other'],
      ['GET', '/api/browser/pane-p1/tabs'],
      ['PUT', '/api/threads'],
      ['ANY', '/api/threads'],
    ] as const) {
      expect(relayMatch(method, path, none)).toBeNull()
    }
  })

  test("another machine's session goes up, this node's own and a skipped device stay", () => {
    expect(relayMatch('POST', '/api/session/@ben:pane-p1/message', none)).toEqual({ kind: 'keyed', device: 'ben' })
    expect(relayMatch('GET', '/api/session/%40ben%3As%201', none)).toEqual({ kind: 'keyed', device: 'ben' })
    const skip = (d: string): boolean => d === 'server-1'
    expect(relayMatch('POST', '/api/session/@server-1:pane-p1/message', skip)).toBeNull()
  })

  test("another machine's terminal goes up (#830), its stream told from what opens, closes or types", () => {
    for (const target of ['agent', 'shell']) {
      expect(relayMatch('GET', `/api/term/%40ben%3As%201/${target}/stream`, none)).toEqual({
        kind: 'keyed',
        device: 'ben',
        term: 'stream',
      })
      for (const op of ['open', 'close', 'input'])
        expect(relayMatch('POST', `/api/term/@ben:k/${target}/${op}`, none)).toEqual({
          kind: 'keyed',
          device: 'ben',
          term: 'write',
        })
    }
    expect(relayMatch('GET', '/api/term/@ben:k/agent/stream', d => d === 'ben')).toBeNull()
  })

  test('so does the view of its browser tabs (#1605), told from its terminal', () => {
    for (const [method, rest, term] of [
      ['GET', 'tabs', 'tabs'],
      ['GET', 'stream', 'stream'],
      ['POST', 'input', 'write'],
    ] as const) {
      const path = `/api/browser/%40ben%3As%201/${rest}`
      expect(relayMatch(method, path, none)).toEqual({ kind: 'keyed', device: 'ben', term, browser: true })
      expect(relayMatch(method, path, d => d === 'ben')).toBeNull()
      // On the master, its own session by the bare key too: for what it was matched as alone.
      for (const p of [path, `/api/browser/s1/${rest}`])
        expect([p, relayRuns(method, p, term), relayRuns(method, p)]).toEqual([p, true, false])
      expect(relayRuns(method, path, term === 'write' ? 'stream' : 'write')).toBe(false)
    }
  })
})

describe('T4a groups (#780): time, calendar, journal, presence, their settings and the categories', () => {
  test('each route of the issue is the table, in its group', () => {
    for (const [method, path, group] of [
      ['GET', '/api/time', 'time'],
      ['POST', '/api/time', 'time'],
      ['GET', '/api/time-settings', 'time'],
      ['POST', '/api/time-settings', 'time'],
      ['GET', '/api/calendar', 'calendar'],
      ['POST', '/api/calendar', 'calendar'],
      ['GET', '/api/calendar-settings', 'calendar'],
      ['POST', '/api/calendar-settings', 'calendar'],
      ['POST', '/api/calendar-reminders', 'calendar'],
      ['GET', '/api/journal', 'journal'],
      ['POST', '/api/journal', 'journal'],
      ['GET', '/api/presence', 'presence'],
      ['POST', '/api/presence', 'presence'],
      ['GET', '/api/winter', 'winter'],
      ['POST', '/api/winter', 'winter'],
      ['POST', '/api/feature-settings', 'settings'],
      ['GET', '/api/threads-settings', 'settings'],
      ['POST', '/api/threads-settings', 'settings'],
      ['POST', '/api/categories', 'settings'],
      ['GET', '/api/archive', 'archive'],
    ] as const) {
      const m = relayMatch(method, path, none)
      expect(m?.kind === 'table' && m.entry.group).toBe(group)
      expect(m?.kind === 'table' && m.entry.relayOnly).toBeUndefined()
      expect(relayTablePath(method, path)).toBe(true)
    }
  })

  test("a node viewer's ticket (#755) is relay-only, for no page and no session", () => {
    const m = relayMatch('POST', NODE_VIEWER_PATH, none)
    expect(m?.kind === 'table' && [m.entry.relayOnly, m.entry.noPage]).toEqual([true, true])
    expect(relayMatch('GET', NODE_VIEWER_PATH, none)).toBeNull()
    expect(relayOwnerSetting('POST', NODE_VIEWER_PATH, { kind: 'session', key: 'k' })).toBe(false)
    expect(RELAY_TABLE.filter(e => e.noPage).map(e => e.group)).toEqual(['viewer'])
  })

  test('the two relay-only paths: the payload parts and a sessionless terminal', () => {
    const slices = relayMatch('GET', BOARD_SLICES_PATH, none)
    expect(slices?.kind === 'table' && slices.entry.relayOnly).toBe(true)
    const cli = relayMatch('POST', NODE_CLI_PATH, none)
    expect(cli?.kind === 'table' && cli.entry.relayOnly).toBe(true)
    // A keyed session path is not the table's, so it never passes localOnly by it.
    expect(relayTablePath('POST', '/api/session/@ben:p1/message')).toBe(false)
    expect(relayTablePath('GET', '/api/threads-settings/x')).toBe(false)
  })

  test('only the owner passes localOnly, and only for the settings of the features the master runs', () => {
    const owner = { kind: 'owner' } as const
    const session = { kind: 'session', key: 'k' } as const
    for (const path of RELAY_OWNER_SETTINGS) expect(relayOwnerSetting('POST', path, owner)).toBe(true)
    expect(relayOwnerSetting('GET', '/api/time-settings', owner)).toBe(true)
    expect(relayOwnerSetting('GET', '/api/time-settings', session)).toBe(false)
    expect(relayOwnerSetting('POST', '/api/time-settings', undefined)).toBe(false)
    // A table path that is no setting, and a setting that is no table path, pass nothing.
    expect(relayOwnerSetting('POST', '/api/presence', owner)).toBe(false)
    expect(relayOwnerSetting('GET', '/api/feature-settings', owner)).toBe(false)
    expect(relayOwnerSetting('POST', '/api/backup', owner)).toBe(false)
  })

  test("ownerCliOf takes the owner's few commands, with string arguments only", () => {
    expect(ownerCliOf({ cmd: 'presence', argv: ['away'] })).toEqual({ cmd: 'presence', argv: ['away'] })
    expect(ownerCliOf({ cmd: 'time', argv: [], lane: 'atlas' })).toEqual({ cmd: 'time', argv: [], lane: 'atlas' })
    expect(ownerCliOf({ cmd: 'time', argv: [], lane: null })).toEqual({ cmd: 'time', argv: [] })
    for (const lane of ['', 'x'.repeat(65), 'a\nb', 3]) expect(ownerCliOf({ cmd: 'time', argv: [], lane })).toBeNull()
    expect(ownerCliOf({ cmd: 'time', argv: ['list', '--json', 'ünï 100%'] })?.argv).toHaveLength(3)
    for (const cmd of OWNER_CLI_COMMANDS) expect(ownerCliOf({ cmd, argv: [] })?.cmd).toBe(cmd)
    for (const bad of [
      null,
      { cmd: 'thread', argv: [] },
      { cmd: 'send', argv: ['x'] },
      { cmd: 'presence' },
      { cmd: 'presence', argv: [1] },
      { cmd: 'presence', argv: ['a\u0000b'] },
      { cmd: 'presence', argv: Array.from({ length: 65 }, () => 'x') },
    ])
      expect(ownerCliOf(bad)).toBeNull()
  })

  test('boardSlicesOf keeps the four parts only, from an answer of that kind', () => {
    expect(
      boardSlicesOf({
        ok: true,
        slices: { time: { seq: 1, date: '2026-11-25', today: {} }, items: [], presence: null },
      }),
    ).toEqual({ time: { seq: 1, date: '2026-11-25', today: {} } })
    expect(boardSlicesOf({ ok: false, slices: {} })).toBeNull()
    expect(boardSlicesOf({ ok: true })).toBeNull()
    expect(slicesOf(null)).toEqual({})
  })
})

describe('masterPath: a key of the master itself loses its prefix', () => {
  test('own key bare, query kept; another device and other paths as they came', () => {
    expect(masterPath('/api/session/@laptop:pane%2F1/message?x=1', 'laptop')).toBe('/api/session/pane%2F1/message?x=1')
    expect(masterPath('/api/session/@ben:p1/message', 'laptop')).toBe('/api/session/@ben:p1/message')
    expect(masterPath('/api/threads?lane=atlas', 'laptop')).toBe('/api/threads?lane=atlas')
    expect(masterPath('/api/session/@laptop:p1', '')).toBe('/api/session/@laptop:p1')
  })

  test("a key in the query (#1573): the master's own goes whole, another device's stays, other paths keep theirs", () => {
    const own = `key=${encodeURIComponent('@laptop:s 1%')}`
    expect(masterPath(`/api/fs/raw?${own}&path=C%3A%5Ca+b.png`, 'laptop')).toBe('/api/fs/raw?path=C%3A%5Ca+b.png')
    expect(masterPath(`/api/upload?${own}`, 'laptop')).toBe('/api/upload')
    expect(masterPath('/uploads/2026-01-01/a.png?key=@ben:p1', 'laptop')).toBe('/uploads/2026-01-01/a.png?key=@ben:p1')
    expect(masterPath(`/api/threads?${own}`, 'laptop')).toBe(`/api/threads?${own}`)
  })

  test("relayRuns: the table, another machine's session and one of the master's own, nothing else", () => {
    for (const [method, path] of [
      ['GET', '/api/threads'],
      ['POST', '/api/session/%40ben%3Apane-1/message'],
      ['GET', '/api/session/pane%2F1'],
      ['POST', '/api/session/7c1d2e3f/message'],
    ] as const)
      expect([path, relayRuns(method, path)]).toEqual([path, true])
    for (const [method, path] of [
      ['GET', '/api/board'],
      ['GET', '/api/term/pane-1/agent/stream'],
      ['POST', '/api/term/pane-1/agent/input'],
      ['GET', '/api/session/../board'],
      ['GET', '/api/session/%2e%2e/board'],
      ['GET', '/api/session/'],
      ['GET', '/api/sessions/pane-1'],
      ['GET', '/uploads/../a.png'],
    ] as const)
      expect([path, relayRuns(method, path)]).toEqual([path, false])
  })

  test('relayRuns: a terminal (#830) is for what the relay matched as one, and that alone', () => {
    for (const key of ['pane-1', '%40ben%3Apane-1']) {
      const [stream, input] = [`/api/term/${key}/agent/stream`, `/api/term/${key}/shell/input`]
      expect([relayRuns('GET', stream, 'stream'), relayRuns('POST', input, 'write')]).toEqual([true, true])
      expect([relayRuns('GET', stream), relayRuns('POST', input)]).toEqual([false, false])
      expect([relayRuns('GET', stream, 'write'), relayRuns('POST', input, 'stream')]).toEqual([false, false])
      expect(relayRuns('POST', `/api/term/${key}/shell/focus`, 'write')).toBe(false)
      expect(relayRuns('GET', `/api/session/${key}`, 'stream')).toBe(false)
    }
  })
})

describe('the wire is read field by field', () => {
  const good = {
    id: 'abcdefgh12',
    method: 'POST',
    path: '/api/threads/atlas-1?x=%20',
    headers: { 'Content-Type': 'application/json', cookie: 'secret=1', 'x-board': '1' },
    who: { kind: 'owner' },
    idem: 'k-1',
    body: Buffer.from('{}').toString('base64'),
  }

  test('a request keeps only the forwarded headers, lower-cased', () => {
    expect(relayRequestOf(good)).toEqual({
      id: 'abcdefgh12',
      method: 'POST',
      path: '/api/threads/atlas-1?x=%20',
      headers: { 'content-type': 'application/json', 'x-board': '1' },
      who: { kind: 'owner' },
      idem: 'k-1',
      body: 'e30=',
    })
    expect(relayRequestOf({ ...good, who: { kind: 'session', key: 'pane-p1' } })?.who).toEqual({
      kind: 'session',
      key: 'pane-p1',
    })
  })

  test('a file of the uploads folder is a path of the wire (#1573), nothing else outside /api/ is', () => {
    const path = '/uploads/2026-01-01/%D1%84%D0%BE%D1%82%D0%BE.png?key=%40ben%3Ap1'
    expect(relayRequestOf({ ...good, method: 'GET', path, headers: { Range: 'bytes=0-9' } })).toMatchObject({
      path,
      headers: { range: 'bytes=0-9' },
    })
    for (const other of ['/uploads/x', '/uploads/2026-01-01/a/b', '/app.js'])
      expect(relayRequestOf({ ...good, path: other })).toBeNull()
  })

  test('junk is refused', () => {
    for (const bad of [
      null,
      { ...good, id: 'short' },
      { ...good, method: 'PUT' },
      { ...good, path: 'http://evil/api/threads' },
      { ...good, path: '/other' },
      { ...good, path: '/api/threads x' },
      { ...good, who: { kind: 'peer' } },
      { ...good, who: { kind: 'session', key: 'a\u0007b' } },
      { ...good, idem: 'has space' },
      { ...good, body: 'not base64!' },
      { ...good, body: 'e30=', hasBody: true },
      { ...good, body: Buffer.alloc(RELAY_INLINE_BYTES + 3).toString('base64') },
      { ...good, headers: { 'x-board': 'a\r\nset-cookie: x' } },
    ]) {
      expect(relayRequestOf(bad)).toBeNull()
    }
  })

  test('a head and a chunk', () => {
    expect(
      relayHeadOf({ status: 200, headers: { 'content-type': 'text/event-stream', 'set-cookie': 'x' }, more: true }),
    ).toEqual({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      more: true,
    })
    expect(relayHeadOf({ status: 99, headers: {} })).toBeNull()
    expect(relayHeadOf({ status: 200, headers: {}, more: true, body: 'e30=' })).toBeNull()
    expect(relayChunkOf({ data: 'e30=', done: true })).toEqual({ data: 'e30=', done: true })
    expect(relayChunkOf({ data: '%%%' })).toBeNull()
    expect(relayChunkOf({ done: 'yes' })).toBeNull()
  })
})

describe("the owner switch on a device (nodes.devices.<id>.owner): on unless the master's owner turns it off", () => {
  const link = { kind: 'direct', url: 'http://127.0.0.1:12430' }
  test('absent is on, false is kept, a non-boolean refused, never on this computer', () => {
    const conf = nodesConfig({
      id: 'laptop',
      devices: { anna: { link, owner: false }, ben: { link }, cleo: { link, owner: true } },
    })
    expect(conf?.devices.anna?.owner).toBe(false)
    expect(conf?.devices.ben?.owner).toBeUndefined()
    expect(conf?.devices.cleo?.owner).toBeUndefined()
    const bad = nodesConfig({ id: 'laptop', devices: { anna: { link, owner: 'no' }, local: { owner: false } } })
    expect(bad?.devices.anna).toBeUndefined()
    expect(bad?.problems).toContainEqual({ device: 'anna', key: 'owner', why: 'type' })
    expect(bad?.problems).toContainEqual({ device: 'local', key: 'owner', why: 'local' })
  })

  test('the panel edit turns it off and back on (the key gone); this computer is refused', () => {
    const nodes: Record<string, unknown> = { id: 'laptop', devices: { anna: { link } } }
    const off = nodesEditOf({ op: 'set', id: 'anna', owner: false })
    expect(off).toEqual({ op: 'set', id: 'anna', values: { owner: false } })
    expect(applyNodesEdit(nodes, off as never)).toEqual({ changed: true })
    expect((nodes.devices as Record<string, Record<string, unknown>>).anna?.owner).toBe(false)
    expect(applyNodesEdit(nodes, nodesEditOf({ op: 'set', id: 'anna', owner: true }) as never)).toEqual({
      changed: true,
    })
    expect(Object.hasOwn((nodes.devices as Record<string, object>).anna ?? {}, 'owner')).toBe(false)
    expect(nodesEditOf({ op: 'set', id: 'local', owner: false })).toEqual({ error: 'owner' })
    expect(nodesEditOf({ op: 'set', id: 'anna', owner: 'no' })).toEqual({ error: 'owner' })
  })
})

describe('plainPath: the path checked is the path that runs', () => {
  const PI = 'C:\\Users\\Анна Мария\\.pi\\agent\\sessions\\--C--w--\\2026-10-20T05-10-02-695Z_100% 01a1.jsonl'

  test('the key of a pi session on Windows, its file, is plain in its one spelling (#1485)', () => {
    for (const key of [PI, `@ben:${PI}`, 'd:\\x.jsonl']) {
      const seg = encodeURIComponent(key)
      for (const p of [
        `/api/session/${seg}`,
        `/api/session/${seg}/message`,
        `/api/term/${seg}/agent/stream`,
        `/api/browser/${seg}/tabs`,
      ])
        expect([p, plainPath(p)]).toEqual([p, true])
      expect(relayRuns('POST', `/api/term/${seg}/agent/input`, 'write')).toBe(true)
      expect(relayRuns('POST', `/api/term/${seg}/agent/input`)).toBe(false)
      expect(relayRuns('POST', `/api/term/${seg}/shell/focus`, 'write')).toBe(false)
      // The same key spelled otherwise, or with more behind it that is not plain.
      for (const p of [
        `/api/session/${seg.replaceAll('%5C', '%5c')}`,
        `/api/session/${seg.replaceAll('%5C', '\\')}`,
        `/api/session/${seg.replace('jsonl', '%6asonl')}`,
        `/api/session/${seg}/..`,
        `/api/session/${seg}/../../board`,
        `/api/session/${seg}/%2e%2e/board`,
        `/api/session/${seg}/a%5Cb`,
        `/api/session/${seg}/a\\b`,
        `/api/session/${seg}%5C..%5C..%5Cboard`,
        `/api/threads/${seg}`,
        `/api/launch/${seg}/trust`,
      ])
        expect([p, plainPath(p)]).toEqual([p, false])
    }
  })

  test('any other key with a backslash is not: parts of dots, another place, no pi file', () => {
    for (const key of [
      'C:\\a\\..\\x.jsonl',
      'C:\\a\\.\\x.jsonl',
      'C:\\a\\.. \\x.jsonl',
      'C:\\a\\...\\x.jsonl',
      'C:\\..\\x.jsonl',
      'C:\\a\\\\x.jsonl',
      'C:\\a/..\\x.jsonl',
      'C:\\a\\x.jsonl/../../board',
      'C:a\\x.jsonl',
      'C:\\a:b\\x.jsonl',
      'C:\\a\\x.jsonl\n',
      'C:\\a\\\u0000x.jsonl',
      'C:\\a\\x.json',
      'C:\\a\\x.jsonl\\',
      '\\\\server\\share\\x.jsonl',
      '\\\\?\\C:\\x.jsonl',
      '\\x.jsonl',
      '..\\x.jsonl',
      '..\\..\\board',
      '@ben:C:\\a\\x.jsonl',
    ])
      for (const seg of [encodeURIComponent(`@ben:${key}`), ...(key.startsWith('@') ? [] : [encodeURIComponent(key)])])
        expect([seg, plainPath(`/api/session/${seg}/message`)]).toEqual([seg, false])
  })

  test('nor is one that has no encoding, half of a character pair: said, not thrown', () => {
    for (const half of ['\ud800', '\udc00'])
      for (const key of [half, `%40ben%3A${half}`, `C%3A%5C${half}.jsonl`])
        for (const area of ['session', 'term'])
          expect([area, key, plainPath(`/api/${area}/${key}/message`)]).toEqual([area, key, false])
  })

  test('a letter spelled as %XX is another spelling of a path, not plain', () => {
    expect(plainPath('/api/threads/%65vents')).toBe(false)
    expect(plainPath('/api/thr%65ads')).toBe(false)
    expect(plainPath('/api/threads/events')).toBe(true)
  })

  test('dot segments in any spelling and backslashes are not plain; encoded keys are', () => {
    for (const p of [
      '/api/threads/..',
      '/api/threads/%2e%2e',
      '/api/threads/%2E',
      '/api/threads/a\\b',
      '/api/threads/a%5cb',
      '/api/a/./b',
    ])
      expect([p, plainPath(p)]).toEqual([p, false])
    for (const p of ['/api/threads/atlas-1', '/api/session/%40ben%3Apane%2F1/message', '/api/threads/%D0%B0-1'])
      expect([p, plainPath(p)]).toEqual([p, true])
  })
})

test("ownerCliOf takes board thread's reads from a sessionless terminal, never its writes (#797)", () => {
  for (const sub of ['list', 'show', 'brief', 'changes', 'link']) {
    expect(OWNER_THREAD_SUBS.has(sub)).toBe(true)
    expect(ownerCliOf({ cmd: 'thread', argv: [sub, 'atlas-1', '--json'] })).toEqual({
      cmd: 'thread',
      argv: [sub, 'atlas-1', '--json'],
    })
  }
  for (const sub of ['post', 'done', 'ask', 'new', 'set', 'watch', 'unwatch', 'open', 'share', 'import', 'verdict', ''])
    expect(ownerCliOf({ cmd: 'thread', argv: sub ? [sub, 'atlas-1'] : [] })).toBeNull()
  expect(ownerCliCommand('thread', [])).toBe(false)
  expect(ownerCliCommand('send', ['list'])).toBe(false)
  for (const cmd of OWNER_CLI_COMMANDS) expect(ownerCliCommand(cmd, [])).toBe(true)
})

test("the master's threads revision and count ride in the slices (#797)", () => {
  const threads = { rev: 7, needsOwner: 2, cases: true as const }
  expect(boardSlicesOf({ ok: true, slices: { threads, items: [] } })).toEqual({ threads })
  expect(slicesOf({ threads: undefined } as never)).toEqual({})
})

describe('Settings → The whole board (#887): the master scope reaches its declared paths only', () => {
  test('a declared path goes up and names the master its own path', () => {
    expect(masterScopePath('GET', '/api/master/board')).toBe('/api/board')
    expect(masterScopePath('POST', '/api/master/settings')).toBe('/api/settings')
    expect(masterScopePath('POST', '/api/master/todos')).toBe('/api/todos')
    expect(masterScopePath('GET', '/api/master/owner-services')).toBe('/api/owner-services')
    expect(masterScopePath('POST', '/api/master/owner-services')).toBe('/api/owner-services')
    const id = 'A'.repeat(22)
    expect(masterScopePath('GET', `/api/master/team/confirm/${id}`)).toBe(`/api/team/confirm/${id}`)
    expect(masterScopePath('POST', `/api/master/team/confirm/${id}?x=1`)).toBe(`/api/team/confirm/${id}?x=1`)
    for (const [method, path] of [
      ['GET', '/api/master/board'],
      ['POST', '/api/master/settings'],
      ['POST', `/api/master/team/confirm/${id}`],
    ] as const) {
      const m = relayMatch(method, path, none)
      expect(m?.kind === 'table' && m.entry.group).toBe('master')
      expect(m?.kind === 'table' && m.entry.relayOnly).toBe(true)
    }
  })

  test("Tasks go up as Settings sets them only, the board-wide mode; the other paths' bodies as they are", () => {
    expect(masterScopeBody('/api/todos', JSON.stringify({ op: 'settings', mode: 'mine' }))).toBe(true)
    for (const body of [
      JSON.stringify({ op: 'add', key: 'p1' }),
      JSON.stringify({ key: 'p1' }),
      'null',
      '"settings"',
      '{',
    ])
      expect(masterScopeBody('/api/todos', body)).toBe(false)
    expect(masterScopeBody('/api/settings', JSON.stringify({ compactAt: '300k' }))).toBe(true)
    expect(masterScopeBody('/api/owner-services', JSON.stringify({ op: 'add', name: 'Atlas 100% · Сервис' }))).toBe(
      true,
    )
  })

  test('anything else stays here: another method, a path off the list, another spelling', () => {
    for (const [method, path] of [
      ['POST', '/api/master/board'],
      ['GET', '/api/master/settings'],
      ['GET', '/api/master/backup'],
      ['POST', '/api/master/access'],
      ['POST', '/api/master/remote'],
      ['POST', '/api/master/team/passkeys'],
      ['GET', '/api/master/team/confirm'],
      ['GET', '/api/master/team/confirm/short'],
      ['GET', '/api/master/../board'],
      ['GET', '/api/masterboard'],
      ['GET', '/api/board'],
      ['GET', '/api/master/master/board'],
    ] as const) {
      expect(masterScopePath(method, path)).toBeNull()
      const m = relayMatch(method, path, none)
      expect(m?.kind === 'table' && m.entry.group === 'master').toBe(false)
    }
  })
})

test('ownerCliOf accepts agents (with --json) and list from a sessionless terminal, never send (#912)', () => {
  expect(ownerCliCommand('agents', [])).toBe(true)
  expect(ownerCliCommand('agents', ['--json'])).toBe(true)
  expect(ownerCliCommand('list', [])).toBe(true)
  expect(ownerCliOf({ cmd: 'agents', argv: ['--json'] })).toEqual({ cmd: 'agents', argv: ['--json'] })
  expect(ownerCliOf({ cmd: 'list', argv: [] })).toEqual({ cmd: 'list', argv: [] })
  expect(ownerCliCommand('send', ['Monitor', 'hi'])).toBe(false)
  expect(ownerCliOf({ cmd: 'send', argv: ['Monitor', 'hi'] })).toBeNull()
})

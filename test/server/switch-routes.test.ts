// board switch's routes (#1117, server/routes/switch.ts) against a fake web board: the card follows
// only through the web board's own commit, a move cut short is recovered by key, and the page's move
// runs `board switch` as a child with the words the route built, never in the board's process. The
// child runner itself runs a stand-in for the board command, never the real one.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t } from '../../src/core/lang.ts'
import { LEN } from '../../src/core/node-items.ts'
import { SWITCH_END_LINES, SWITCH_END_MS } from '../../src/core/switch-block.ts'
import type { Item } from '../../src/core/types.ts'
import type { Route, RouteContext } from '../../src/server/http.ts'
import {
  type ChildRun,
  createSwitchEnds,
  runSwitchChild,
  type SwitchApp,
  switchRoutes,
} from '../../src/server/routes/switch.ts'
import { isolatedHome } from '../support/env.ts'

const KEY = '0f3c9a7e-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
const ITEM = { key: KEY, name: 'Счёт 50%', agent: 'claude', status: 'idle', pane: 'w1:p1', session: KEY } as Item

interface Fake {
  app: SwitchApp
  commits: [string, string][]
  recovered: (string | undefined)[]
  gaveUp: string[]
  fromMaster: boolean[]
  runs: string[][]
  changed: number
}

function fake(child: ChildRun | ((argv: string[]) => ChildRun) = { code: 0, out: '', err: '' }): Fake {
  const f: Fake = {
    commits: [],
    recovered: [],
    gaveUp: [],
    fromMaster: [],
    runs: [],
    changed: 0,
    app: {
      find: key => (key === KEY ? ITEM : undefined),
      commit: (from, to) => {
        f.commits.push([from, to])
        return to === 'refused' ? { ok: false, error: 'no move' } : { ok: true }
      },
      recover: async key => {
        f.recovered.push(key)
        return { lines: key ? [`recovered ${key}`] : [] }
      },
      giveUp: async key => {
        f.gaveUp.push(key)
        return key === KEY ? { ok: true, lines: [`gave up ${key}`] } : { ok: false, lines: ['under way'] }
      },
      masterOf: () => null,
      run: async (argv, fromMaster) => {
        f.runs.push(argv)
        f.fromMaster.push(fromMaster)
        return typeof child === 'function' ? child(argv) : child
      },
      changed: () => {
        f.changed++
      },
    },
  }
  return f
}

const route = (routes: Route[], path: string): Route => {
  const r = routes.find(x => (typeof x.path === 'string' ? x.path === path : x.path.test(path)))
  if (!r) throw new Error(`no route for ${path}`)
  return r
}
async function call(f: Fake, path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = route(switchRoutes(f.app), path)
  const params = typeof r.path === 'string' ? [] : (r.path.exec(path)?.slice(1) ?? []).map(decodeURIComponent)
  const ctx = { params, rawBody: async () => body, body: async () => body } as unknown as RouteContext
  const res = (await r.handle(new Request(`http://127.0.0.1${path}`, { method: 'POST' }), ctx)) as Response
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

describe('the routes', () => {
  test("every one asks for the board header; the page's move refuses another origin too", () => {
    const routes = switchRoutes(fake().app)
    expect(routes.map(r => [String(r.path), r.guard])).toEqual([
      ['/api/switch/commit', ['board-header']],
      ['/api/switch/recover', ['board-header']],
      [String(/^\/api\/session\/([^/]+)\/switch$/), ['board-header', 'origin']],
    ])
  })

  test("commit: both keys needed; the web board's answer as it is; the board reads its sessions again", async () => {
    const f = fake()
    expect((await call(f, '/api/switch/commit', { from: KEY })).status).toBe(400)
    expect(await call(f, '/api/switch/commit', { from: KEY, to: 'refused' })).toEqual({
      status: 409,
      body: { ok: false, error: 'no move' },
    })
    expect(f.changed).toBe(0)
    expect(await call(f, '/api/switch/commit', { from: KEY, to: 'next' })).toEqual({ status: 200, body: { ok: true } })
    expect(f.commits).toEqual([
      [KEY, 'refused'],
      [KEY, 'next'],
    ])
    expect(f.changed).toBe(1)
  })

  test("recover: one card's, or all of them", async () => {
    const f = fake()
    expect((await call(f, '/api/switch/recover', { key: KEY })).body).toEqual({ ok: true, lines: [`recovered ${KEY}`] })
    expect((await call(f, '/api/switch/recover', {})).body).toEqual({ ok: true, lines: [] })
    expect(f.recovered).toEqual([KEY, undefined])
  })

  test('recover says when the card is on its way to another device (#1169), and nothing of it otherwise', async () => {
    const f = fake()
    f.app.leaving = key => key === KEY
    expect((await call(f, '/api/switch/recover', { key: KEY })).body).toMatchObject({ ok: true, leaving: true })
    expect((await call(f, '/api/switch/recover', { key: 'other' })).body).not.toHaveProperty('leaving')
    expect((await call(f, '/api/switch/recover', {})).body).toEqual({ ok: true, lines: [] })
  })

  test('give up: by key; the answer as it is, refused 409; the board reads its sessions again', async () => {
    const f = fake()
    expect((await call(f, '/api/switch/recover', { giveUp: true })).status).toBe(400)
    expect(await call(f, '/api/switch/recover', { key: KEY, giveUp: true })).toEqual({
      status: 200,
      body: { ok: true, lines: [`gave up ${KEY}`] },
    })
    expect(await call(f, '/api/switch/recover', { key: 'other', giveUp: true })).toEqual({
      status: 409,
      body: { ok: false, lines: ['under way'] },
    })
    expect([f.gaveUp, f.recovered, f.changed]).toEqual([[KEY, 'other'], [], 2])
  })

  test("the page's give-up (a master's, for a node's session): by the move's record, nothing of a move", async () => {
    const f = fake()
    const path = (key: string) => `/api/session/${encodeURIComponent(key)}/switch`
    expect(await call(f, path(KEY), { giveUp: true, to: 'agy', model: 'opus', trust: true })).toEqual({
      status: 200,
      body: { ok: true, gaveUp: true, text: `gave up ${KEY}` },
    })
    // A key the board shows no card for: while a move is kept, the card that moved is on no board.
    expect(await call(f, path('not-on-the-board'), { giveUp: true })).toEqual({
      status: 409,
      body: { ok: false, error: 'under way' },
    })
    expect(f.gaveUp).toEqual([KEY, 'not-on-the-board'])
    expect(f.runs).toEqual([])
    expect(f.changed).toBe(2)
  })

  test("the page's move: board switch as a child with the route's words; its JSON line is the answer", async () => {
    const outcome = { ok: true, from: KEY, to: 'x', session: 'x', log: 'l', text: 'ok', left: {} }
    const f = fake({ code: 0, out: `a line before\n${JSON.stringify(outcome)}\n`, err: '' })
    const path = `/api/session/${encodeURIComponent(KEY)}/switch`
    expect(await call(f, path, { to: 'claude:work', model: 'opus', trust: true })).toEqual({
      status: 200,
      body: outcome,
    })
    expect(f.runs).toEqual([
      ['switch', '--to', 'claude:work', '--model', 'opus', '--trust', '--json', '--session', KEY],
    ])
    expect(f.changed).toBe(1)
    await call(f, path, { to: 'agy', allowCut: true })
    expect(f.runs.at(-1)).toEqual(['switch', '--to', 'agy', '--allow-cut', '--json', '--session', KEY])
  })

  test("on a node a master claimed: refused from the node's own page; the master's door runs it as the master's", async () => {
    const path = `/api/session/${encodeURIComponent(KEY)}/switch`
    const own = fake()
    own.app.masterOf = () => ({ name: 'Office', door: false })
    expect(await call(own, path, { to: 'agy' })).toEqual({
      status: 409,
      body: { ok: false, error: t('switch.err.node', { master: 'Office' }) },
    })
    expect(own.runs).toEqual([])
    const door = fake({ code: 0, out: JSON.stringify({ ok: true, text: 'moved' }), err: '' })
    door.app.masterOf = () => ({ name: 'Office', door: true })
    expect((await call(door, path, { to: 'agy' })).status).toBe(200)
    // Any other board: as before, and not as the master's.
    const plain = fake({ code: 0, out: JSON.stringify({ ok: true, text: 'moved' }), err: '' })
    expect((await call(plain, path, { to: 'agy' })).status).toBe(200)
    expect([door.fromMaster, plain.fromMaster]).toEqual([[true], [false]])
  })

  test('refused before any child: an unknown card, a target that is not agy or claude', async () => {
    const f = fake()
    expect((await call(f, '/api/session/nope/switch', { to: 'agy' })).status).toBe(404)
    for (const to of ['codex', '', 'claude:', 7])
      expect((await call(f, `/api/session/${KEY}/switch`, { to })).status).toBe(400)
    expect(f.runs).toEqual([])
  })

  test('a refusal, a move left open, a child with no outcome, one stopped for its time', async () => {
    const path = `/api/session/${KEY}/switch`
    const refused = fake({ code: 1, out: `${JSON.stringify({ ok: false, error: 'Refused: x' })}\n`, err: '' })
    expect(await call(refused, path, { to: 'agy' })).toEqual({ status: 409, body: { ok: false, error: 'Refused: x' } })
    const kept = fake({ code: 1, out: JSON.stringify({ ok: false, kept: true, error: 'open' }), err: '' })
    expect((await call(kept, path, { to: 'agy' })).status).toBe(202)
    const broken = fake({ code: 2, out: '', err: 'first\nboard: it broke\n' })
    expect(await call(broken, path, { to: 'agy' })).toEqual({
      status: 500,
      body: { ok: false, error: 'board: it broke' },
    })
    const late = fake({ code: 143, out: '', err: '', late: true })
    const r = await call(late, path, { to: 'agy' })
    expect(r.status).toBe(504)
    expect(String(r.body.error)).toContain(`recovered ${KEY}`)
    expect(late.recovered).toEqual([KEY])
  })
})

describe('the size refusal (#1119)', () => {
  test('reaches the page as the move gave it, with allowCut: its "move anyway" is the same move with --allow-cut', async () => {
    const refusal = { ok: false, error: 'Refused: too big for agy', allowCut: true }
    const f = fake(argv => ({
      code: 1,
      out: `${JSON.stringify(argv.includes('--allow-cut') ? { ok: true, text: 'moved' } : refusal)}\n`,
      err: '',
    }))
    expect(await call(f, `/api/session/${KEY}/switch`, { to: 'agy' })).toEqual({ status: 409, body: refusal })
    expect((await call(f, `/api/session/${KEY}/switch`, { to: 'agy', allowCut: true })).status).toBe(200)
    expect(f.runs.map(argv => argv.includes('--allow-cut'))).toEqual([false, true])
  })
})

describe('the child runner', () => {
  /** A stand-in for the board command under `root`: prints its words and what of the session env it got. */
  function standIn(script: string): string {
    const root = join(isolatedHome(), 'board')
    mkdirSync(join(root, 'src', 'entrypoints'), { recursive: true })
    writeFileSync(join(root, 'src', 'entrypoints', 'cli.ts'), script)
    return root
  }

  test('the board command under this Bun, with the words, in the board folder, not as the session that runs the board', async () => {
    const root = standIn(
      'console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), session: process.env.CLAUDE_CODE_SESSION_ID ?? null, pane: process.env.HERDR_PANE_ID ?? null }))',
    )
    const was = [process.env.CLAUDE_CODE_SESSION_ID, process.env.HERDR_PANE_ID]
    process.env.CLAUDE_CODE_SESSION_ID = KEY
    process.env.HERDR_PANE_ID = 'w1:p1'
    try {
      const r = await runSwitchChild(root, ['switch', '--to', 'agy', '--session', 'Счёт 50%'], 20_000)
      expect(r.code).toBe(0)
      expect(r.late).toBeUndefined()
      const got = JSON.parse(r.out)
      expect(got.argv).toEqual(['switch', '--to', 'agy', '--session', 'Счёт 50%'])
      expect([got.session, got.pane]).toEqual([null, null])
      expect(got.cwd.replace(/\\/g, '/').toLowerCase()).toBe(root.replace(/\\/g, '/').toLowerCase())
    } finally {
      if (was[0] === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
      else process.env.CLAUDE_CODE_SESSION_ID = was[0]
      if (was[1] === undefined) delete process.env.HERDR_PANE_ID
      else process.env.HERDR_PANE_ID = was[1]
    }
  })

  test("asked through the master's door, the command is told so; otherwise not, whatever the board's own env says", async () => {
    const root = standIn('console.log(process.env.BOARD_SWITCH_FROM_MASTER ?? "none")')
    process.env.BOARD_SWITCH_FROM_MASTER = '1'
    try {
      expect((await runSwitchChild(root, ['switch'], 20_000)).out.trim()).toBe('none')
      expect((await runSwitchChild(root, ['switch'], 20_000, true)).out.trim()).toBe('1')
    } finally {
      delete process.env.BOARD_SWITCH_FROM_MASTER
    }
  })

  test('stopped once its time is up, and says so', async () => {
    const root = standIn('await new Promise(r => setTimeout(r, 20_000))')
    const at = Date.now()
    const r = await runSwitchChild(root, ['switch'], 300)
    expect(r.late).toBe(true)
    expect(Date.now() - at).toBeLessThan(10_000)
  })
})

describe('how the page’s move ended, for its card (#1119)', () => {
  /** The fake board, noting what the route says ended and when it asks for a refresh. */
  const noting = (child: ChildRun) => {
    const f = fake(child)
    const seq: unknown[] = []
    f.app.ended = (key, end) => void seq.push([key, end])
    const changed = f.app.changed
    f.app.changed = () => {
      seq.push('changed')
      changed()
    }
    return { f, seq }
  }
  const path = `/api/session/${encodeURIComponent(KEY)}/switch`
  const at = expect.any(Number)

  test('moved: on the card under its new key, the outcome line by line, before the board reads its sessions again', async () => {
    const { f, seq } = noting({
      code: 0,
      out: JSON.stringify({ ok: true, to: 'next', text: 'Moved\n\nNot carried: 2' }),
      err: '',
    })
    expect((await call(f, path, { to: 'claude:Тест 50%' })).status).toBe(200)
    expect(seq).toEqual([['next', { ok: true, to: 'claude', at, lines: ['Moved', 'Not carried: 2'] }], 'changed'])
    // No new key said: the card it was asked for.
    const same = noting({ code: 0, out: JSON.stringify({ ok: true, text: 'Moved' }), err: '' })
    await call(same.f, path, { to: 'agy' })
    expect(same.seq[0]).toEqual([KEY, { ok: true, to: 'agy', at, lines: ['Moved'] }])
  })

  test('not moved: failed once it began, a child with no outcome, one stopped for its time; a refusal, kept as it is and given up: nothing noted', async () => {
    const failed = noting({
      code: 1,
      out: JSON.stringify({ ok: false, begun: true, error: 'Not moved: x\nThe source is awake again' }),
      err: '',
    })
    expect((await call(failed.f, path, { to: 'agy' })).status).toBe(409)
    expect(failed.seq).toEqual([
      [KEY, { ok: false, to: 'agy', at, lines: ['Not moved: x', 'The source is awake again'] }],
      'changed',
    ])
    // A refusal that changed nothing (the checks, agy's view): the card as it was, nothing on it.
    for (const out of [
      { ok: false, error: 'Refused: it works' },
      { ok: false, error: 'Refused: too big for agy', allowCut: true },
      // Through a master, the node's answer lost on the way (entrypoints/switch-cli.ts viaBoard): not known.
      { ok: false, deliveryUnknown: true, error: 'The answer of node "server-1" did not come back' },
    ]) {
      const refused = noting({ code: 1, out: JSON.stringify(out), err: '' })
      expect((await call(refused.f, path, { to: 'agy' })).status).toBe(409)
      expect(refused.seq).toEqual(['changed'])
    }
    const broken = noting({ code: 2, out: '', err: 'board: it broke\n' })
    await call(broken.f, path, { to: 'agy' })
    expect(broken.seq[0]).toEqual([KEY, { ok: false, to: 'agy', at, lines: ['board: it broke'] }])
    const late = noting({ code: 143, out: '', err: '', late: true })
    await call(late.f, path, { to: 'agy' })
    const [key, end] = late.seq[0] as [string, { ok: boolean; lines: string[] }]
    expect([key, end.ok, end.lines.join('\n')]).toEqual([KEY, false, expect.stringContaining(`recovered ${KEY}`)])
    const kept = noting({ code: 1, out: JSON.stringify({ ok: false, kept: true, error: 'open' }), err: '' })
    expect((await call(kept.f, path, { to: 'agy' })).status).toBe(202)
    expect(kept.seq).toEqual(['changed'])
    const gaveUp = noting({ code: 0, out: '', err: '' })
    await call(gaveUp.f, path, { giveUp: true })
    expect(gaveUp.seq).toEqual(['changed'])
    // Refused before any child (an unknown card, a target that is not one): nothing noted either.
    const early = noting({ code: 0, out: '', err: '' })
    await call(early.f, '/api/session/nope/switch', { to: 'agy' })
    await call(early.f, path, { to: 'codex' })
    expect(early.seq).toEqual([])
  })

  test('a new move asked drops how the last one ended (#1171), before it runs: refused with nothing changed, the card says nothing old; asked wrong or given up, it stays', async () => {
    const ends = createSwitchEnds(SWITCH_END_MS)
    const old = { ok: false, to: 'agy' as const, at: Date.now(), lines: ['Not moved: x'] }
    const other = { ...old, lines: ['Not moved: another card'] }
    const during: boolean[] = []
    const f = fake(() => {
      during.push(ends.read().has(KEY))
      return { code: 1, out: JSON.stringify({ ok: false, error: 'Refused: it works' }), err: '' }
    })
    f.app.ended = ends.note
    f.app.asked = ends.drop
    ends.note(KEY, old)
    ends.note('pane-w1:p1', other)
    await call(f, path, { to: 'codex' })
    await call(f, path, { giveUp: true })
    expect(ends.read().get(KEY)).toBe(old)
    expect((await call(f, path, { to: 'agy' })).status).toBe(409)
    expect(during).toEqual([false])
    expect([...ends.read()]).toEqual([['pane-w1:p1', other]])
  })

  test('its lines cut as a node’s are: a child’s last stderr line of any length, an error of many lines', async () => {
    const broken = noting({ code: 2, out: '', err: `board: ${'x'.repeat(3 * LEN.text)}\n` })
    const answer = await call(broken.f, path, { to: 'agy' })
    const [, end] = broken.seq[0] as [string, { lines: string[] }]
    expect([end.lines.length, end.lines[0]?.length, SWITCH_END_LINES]).toEqual([1, LEN.text, 8])
    expect(String(answer.body.error).startsWith('board: xxx')).toBe(true)
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`)
    const many = noting({ code: 1, out: JSON.stringify({ ok: false, begun: true, error: lines.join('\n') }), err: '' })
    await call(many.f, path, { to: 'agy' })
    expect((many.seq[0] as [string, { lines: string[] }])[1].lines).toEqual(lines.slice(0, 8))
  })

  test('kept ten minutes, then gone; a later end of the same card replaces it', () => {
    let now = 1_000
    const ends = createSwitchEnds(SWITCH_END_MS, () => now)
    const end = { ok: true, to: 'agy' as const, at: now, lines: ['Moved'] }
    ends.note(KEY, end)
    ends.note('pane-w1:p1', { ...end, ok: false })
    expect([...ends.read().keys()]).toEqual([KEY, 'pane-w1:p1'])
    now += SWITCH_END_MS - 1
    ends.note('pane-w1:p1', { ...end, at: now, lines: ['again'] })
    expect(ends.read().get('pane-w1:p1')?.lines).toEqual(['again'])
    now += 1
    expect([...ends.read().keys()]).toEqual(['pane-w1:p1'])
    now += SWITCH_END_MS
    expect(ends.read().size).toBe(0)
  })
})

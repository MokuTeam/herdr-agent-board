// The card of a start whose session has no id yet (#1506, services/launch/launches.ts): Codex has one
// only after its first prompt, and a launcher of one's own may not say it. Its lane, name and parent
// wait on the card of the pane and go to the session once it has an id, over a restart of the board too.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { LaunchView } from '../../src/core/types.ts'
import { DONE_MS, pendingLaunches } from '../../web/src/models/launch.ts'
import { serveBoard } from '../support/board-server.ts'
import { fakeWake } from '../support/fake-wake.ts'
import { type Sandbox, sandbox, until } from '../support/sandbox.ts'
import { stateFolder } from '../support/tunnel-board.ts'

const PARENT = '0f8fad5b-d9cb-469f-a165-70867728950e'
const SESSION = '01a1e9a1-0037-7510-b480-5ee1c3f01e5a'
/** Another session than the start's: one started by hand, one asleep. */
const OTHER = '01a1e9a1-0037-7510-b480-5ee1c3f01e5b'
const PANE_CARD = 'pane-wA_p9.json'

const lane = (id: string) => ({ id, title: id, color: 'gray' })
const readJson = (file: string): Record<string, unknown> | null =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : null
const card = (box: Sandbox, name = `${SESSION}.json`) => readJson(join(box.cards, name))
const paneCards = (box: Sandbox): string[] =>
  existsSync(box.cards) ? readdirSync(box.cards).filter(n => n.startsWith('pane-')) : []

/** What herdr shows: the parent's pane, and the started one once it is there (agent null: its shell alone); `more` beside them. */
function show(
  box: Sandbox,
  started?: { agent: string | null; session?: string; terminal?: string } | null,
  more: Record<string, unknown>[] = [],
): void {
  const pane = started && {
    pane_id: 'wA:p9',
    tab_id: 'wA:t9',
    workspace_id: 'wA',
    terminal_id: started.terminal ?? 'term-9',
    agent: started.agent,
    agent_status: 'idle',
    cwd: box.dir,
    ...(started.session && { agent_session: { value: started.session } }),
  }
  const parent = {
    pane_id: 'wA:p1',
    tab_id: 'wA:t1',
    workspace_id: 'wA',
    terminal_id: 'term-1',
    agent: 'claude',
    agent_session: { value: PARENT },
    agent_status: 'idle',
    cwd: box.dir,
  }
  const workspaces = [{ workspace_id: 'wA', label: 'Alpha' }]
  box.state({
    'api snapshot': {
      result: { snapshot: { panes: [parent, ...more, ...(pane ? [pane] : [])], tabs: [], workspaces } },
    },
    'workspace list': { result: { workspaces } },
    'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
    'agent list': { result: { agents: [] } },
    'agent start': { result: { type: 'ok' } },
    'agent get': { result: { agent: { agent: started?.agent, agent_status: 'idle' } } },
    'agent read': { text: '› ' },
    'agent prompt': { result: null },
    'agent rename': { result: null },
    'pane run': { result: null },
    'pane get wA:p9': { result: { pane } },
  })
}

/** A board that has asked herdr once: no more refresh comes by itself. */
async function board(box: Sandbox, launch: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  const cfg = { language: 'en', categories: [lane('other'), lane('acme')], launch, ...more }
  const { url, proc } = await serveBoard(box, cfg, { BOARD_TEST_PACE: '0.02' })
  const payload = async () =>
    (await (await fetch(`${url}/api/board`)).json()) as {
      items: { key: string; name: string; category: string; launch?: unknown }[]
      launches: LaunchView[]
    }
  const refresh = async () => {
    const n = proc.messages.length
    proc.send('refresh')
    await until(() => proc.messages.slice(n).some(m => (m as { refreshed?: boolean }).refreshed))
  }
  await refresh()
  return {
    refresh,
    step: async () => (await payload()).launches[0]?.step,
    pane: async () => (await payload()).launches[0]?.pane,
    /** Refreshes once the start under way has its pane. */
    async refreshOnPane() {
      await until(async () => !!(await payload()).launches[0]?.pane)
      await refresh()
    },
    /** The starts the page draws as cards of their own, `ms` from now. */
    async startCards(ms = 0) {
      const { launches, items } = await payload()
      return pendingLaunches(launches, [], items, Date.now() + ms).map(l => l.name)
    },
    item: async (key: string) => (await payload()).items.find(i => i.key === key),
    /** Starts a session in the lane acme and waits until the start is done, `meanwhile` before that; no refresh after it. */
    async start(more: Record<string, unknown>, meanwhile?: () => Promise<void>, end: 'done' | 'failed' = 'done') {
      const res = await fetch(`${url}/api/launch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-board': '1' },
        body: JSON.stringify({ name: 'Codex job', cwd: box.dir, category: 'acme', workspace: { id: 'wA' }, ...more }),
      })
      expect([res.status, await res.json()]).toMatchObject([200, { ok: true }])
      await meanwhile?.()
      await until(async () => ['done', 'failed'].includes((await payload()).launches[0]?.state ?? ''), 20_000)
      expect((await payload()).launches[0]).toMatchObject({ state: end, ...(end === 'done' && { error: '' }) })
    },
    /** Takes the start that is done off the board. */
    async dismiss() {
      const id = (await payload()).launches[0]?.id
      const res = await fetch(`${url}/api/launch/${id}/dismiss`, { method: 'POST', headers: { 'x-board': '1' } })
      expect(res.status).toBe(200)
      expect((await payload()).launches).toEqual([])
    },
    async stop() {
      proc.kill()
      await proc.exited
    },
  }
}

/** A sandbox with `codex` on PATH and the parent on the board. */
async function withCodex(): Promise<Sandbox> {
  const box = await sandbox()
  const bin = join(box.dir, 'bin')
  const file = join(bin, process.platform === 'win32' ? 'codex.cmd' : 'codex')
  mkdirSync(bin)
  writeFileSync(
    file,
    process.platform === 'win32' ? '@echo codex-cli 0.150.0\r\n' : '#!/bin/sh\necho codex-cli 0.150.0\n',
  )
  chmodSync(file, 0o755)
  box.env.PATH = `${bin}${delimiter}${box.env.PATH}`
  return box
}

/** A session asleep whose record names the pane wA:p9, with a name of the owner's on its card. */
async function asleep(box: Sandbox, agent: string) {
  const slept = { session: OTHER, pane: 'wA:p9', agent, name: 'Asleep', workspace: 'Alpha', cwd: box.dir }
  const wake = await fakeWake({ sleeping: [{ ...slept, slept_at: new Date().toISOString() }] })
  const its = { key: OTHER, updatedAt: 1, category: 'other', name: 'Night shift', doing: 'Asleep since noon' }
  mkdirSync(box.cards, { recursive: true })
  writeFileSync(join(box.cards, `${OTHER}.json`), JSON.stringify(its))
  return { its, wake }
}

describe('a start whose session has no id yet (#1506)', () => {
  test('Codex with a first message: its lane, name and parent are on its card though the board restarts right after', async () => {
    const box = await withCodex()
    // The card of an earlier Codex in a pane of that id, which herdr gave out again.
    mkdirSync(box.cards, { recursive: true })
    const old = { key: 'pane-wA:p9', updatedAt: 1, category: 'other', spawnName: 'Old job' }
    writeFileSync(join(box.cards, PANE_CARD), JSON.stringify(old))
    show(box)
    const first = await board(box)
    show(box, { agent: 'codex' })
    await first.start({ agent: 'codex', message: 'Run checks.', parent: PARENT })
    await first.stop()
    show(box, { agent: 'codex', session: SESSION })
    const next = await board(box)
    expect(await next.item(SESSION)).toMatchObject({ name: 'Codex job', category: 'acme' })
    expect(card(box)).toMatchObject({ category: 'acme', spawnName: 'Codex job', parent: PARENT })
    expect(card(box)?.spawnTerminal).toBeUndefined()
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('Codex with no first message, prompted when its start is off the board: what was changed on its card meanwhile goes too, what its own card says stays', async () => {
    const box = await withCodex()
    show(box, { agent: 'codex' })
    const first = await board(box)
    await first.start({ agent: 'codex', message: '', parent: PARENT })
    await first.refresh()
    await first.stop()
    const next = await board(box)
    expect(await next.item('pane-wA:p9')).toMatchObject({ name: 'Codex job', category: 'acme' })
    // the owner gives it a name while it waits for its first prompt; its hook writes the session's card first
    writeFileSync(join(box.cards, PANE_CARD), JSON.stringify({ ...card(box, PANE_CARD), name: 'Checks' }))
    writeFileSync(join(box.cards, `${SESSION}.json`), JSON.stringify({ key: SESSION, updatedAt: 1, category: 'other' }))
    show(box, { agent: 'codex', session: SESSION })
    await next.refresh()
    expect(card(box)).toMatchObject({ category: 'other', name: 'Checks', parent: PARENT })
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('another terminal in the pane by then: its session gets nothing, and the start’s card goes', async () => {
    const box = await withCodex()
    show(box, { agent: 'codex' })
    const first = await board(box)
    await first.start({ agent: 'codex', message: '', parent: PARENT })
    await first.stop()
    expect(paneCards(box)).toEqual([PANE_CARD])
    show(box, { agent: 'codex', session: SESSION, terminal: 'term-10' })
    const next = await board(box)
    expect(await next.item(SESSION)).toMatchObject({ category: 'other' })
    expect(card(box)).toBeNull()
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('a launch.command that does not take {sessionId}: the same; one that takes it leaves no card on the pane and asks herdr nothing more', async () => {
    const box = await sandbox()
    const script = join(box.dir, 'launcher.ts')
    writeFileSync(script, "console.log('pane=wA:p9')\n")
    const command = [process.execPath, script, '{name}']
    show(box, { agent: 'claude' })
    const first = await board(box, { command })
    await first.start({ message: '', parent: PARENT })
    await first.stop()
    show(box, { agent: 'claude', session: SESSION })
    const next = await board(box, { command: [...command, '{sessionId}'] })
    expect(await next.item(SESSION)).toMatchObject({ name: 'Codex job', category: 'acme' })
    expect(card(box)).toMatchObject({ category: 'acme', parent: PARENT })
    expect(paneCards(box)).toEqual([])
    const asked = () => box.calls().filter(c => c.join(' ') === 'pane get wA:p9').length
    const before = asked()
    await next.start({ message: '' })
    expect(asked()).toBe(before)
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('renamed and moved to another lane while the start still runs: both stay, on the pane and on the session', async () => {
    for (const agent of ['claude', 'codex']) {
      const box = await sandbox()
      const go = join(box.dir, 'go')
      const script = join(box.dir, 'launcher.ts')
      writeFileSync(
        script,
        `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(20)\nconsole.log('pane=wA:p9')\n`,
      )
      show(box)
      const first = await board(box, { command: [process.execPath, script, '{name}'] })
      await first.start({ message: '', parent: PARENT }, async () => {
        await until(async () => (await first.step()) === 'command')
        show(box, { agent })
        await first.refresh()
        const own = {
          key: 'pane-wA:p9',
          ...card(box, PANE_CARD),
          name: 'Checks',
          category: 'other',
          updatedAt: Date.now(),
        }
        writeFileSync(join(box.cards, PANE_CARD), JSON.stringify(own))
        writeFileSync(go, '')
      })
      // The agent is the one herdr shows: a launcher of one's own starts what it starts.
      const said = { name: 'Checks', category: 'other', spawnName: 'Codex job', parent: PARENT }
      expect(card(box, PANE_CARD)).toMatchObject({ ...said, spawnTerminal: 'term-9', spawnAgent: agent })
      show(box, { agent, session: SESSION })
      await first.refresh()
      expect(card(box)).toMatchObject(said)
      expect(paneCards(box)).toEqual([])
      await first.stop()
    }
  }, 60_000)

  test('another agent started by hand in that shell while the board was down: it gets nothing, and the start’s card goes', async () => {
    const box = await withCodex()
    show(box, { agent: 'codex' })
    const first = await board(box)
    await first.start({ agent: 'codex', message: '', parent: PARENT })
    await first.stop()
    show(box, { agent: 'claude', session: OTHER })
    const next = await board(box)
    expect(await next.item(OTHER)).toMatchObject({ category: 'other' })
    expect(card(box, `${OTHER}.json`)).toBeNull()
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('a pane that a sleeper had: its card stays as it was, the start’s waits for the id of its own session', async () => {
    const box = await withCodex()
    const { its, wake } = await asleep(box, 'codex')
    show(box, { agent: 'codex' })
    const first = await board(box, {}, { wakeUrl: wake.url })
    await first.start({ agent: 'codex', message: '', parent: PARENT })
    await first.refresh()
    expect(card(box, `${OTHER}.json`)).toEqual(its)
    await first.stop()
    const next = await board(box, {}, { wakeUrl: wake.url })
    expect(await next.item(OTHER)).toMatchObject({ pane: 'wA:p9', unnamed: true })
    expect(card(box, `${OTHER}.json`)).toEqual(its)
    show(box, { agent: 'codex', session: SESSION })
    await next.refresh()
    expect(card(box)).toMatchObject({ category: 'acme', spawnName: 'Codex job', parent: PARENT })
    expect(card(box, `${OTHER}.json`)).toEqual(its)
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  test('the same before herdr sees an agent there, while the sleeper still has the pane: the new session gets it all, over a restart too (#1520)', async () => {
    const box = await withCodex()
    const { its, wake } = await asleep(box, 'codex')
    show(box, { agent: null })
    const first = await board(box, {}, { wakeUrl: wake.url })
    await first.start({ agent: 'codex', message: '', parent: PARENT }, async () => {
      await first.refreshOnPane()
      expect(await first.item(OTHER)).toMatchObject({ pane: 'wA:p9', sleeping: true })
      expect(card(box, `${OTHER}.json`)).toEqual(its)
      show(box, { agent: 'codex' })
    })
    await first.stop()
    show(box, { agent: 'codex', session: SESSION })
    const next = await board(box, {}, { wakeUrl: wake.url })
    expect(await next.item(SESSION)).toMatchObject({ category: 'acme' })
    expect(card(box)).toMatchObject({ category: 'acme', spawnName: 'Codex job', parent: PARENT })
    expect(card(box)?.name).toBeUndefined()
    expect(card(box, `${OTHER}.json`)).toEqual(its)
    expect(paneCards(box)).toEqual([])
  }, 40_000)

  for (const way of ['spawn-agent', 'launch.agent', 'launch.command with {sessionId}'])
    test(`the same for a Claude, whose id the start knows, by ${way} (#1520)`, async () => {
      const box = await sandbox()
      const given = join(box.dir, 'given')
      const script = join(box.dir, 'launcher.ts')
      writeFileSync(
        script,
        `await Bun.write(${JSON.stringify(given)}, process.argv.at(-1) ?? '')\nconsole.log('pane=wA:p9')\n`,
      )
      const { its, wake } = await asleep(box, 'claude')
      const launch = {
        'spawn-agent': {},
        'launch.agent': { agent: 'claude' },
        'launch.command with {sessionId}': { command: [process.execPath, script, '{name}', '{model}', '{sessionId}'] },
      }[way]
      // spawn-agent says its pane only once the agent is up.
      const late = way === 'spawn-agent'
      show(box, { agent: late ? 'claude' : null })
      const only = await board(box, launch, { wakeUrl: wake.url })
      // herdr sees no agent there: the sleeper has the pane.
      const shell = async () => {
        await only.refreshOnPane()
        expect(await only.item(OTHER)).toMatchObject({ pane: 'wA:p9', sleeping: true })
        expect(card(box, `${OTHER}.json`)).toEqual(its)
      }
      await only.start({ message: '', parent: PARENT, model: 'opus' }, async () => {
        if (!late) await shell()
        show(box, { agent: 'claude' })
      })
      // One with no id yet: it goes by the sleeper's.
      await only.refresh()
      expect(await only.item(OTHER)).toMatchObject({ pane: 'wA:p9', unnamed: true })
      expect(card(box, `${OTHER}.json`)).toEqual(its)
      show(box, { agent: null })
      await shell()
      const asked = box.calls().map(c => c.join(' '))
      const id = existsSync(given)
        ? readFileSync(given, 'utf8')
        : (/--session-id (\S+)/.exec(asked.join('\n'))?.[1] ?? '')
      expect(id).toMatch(/^[\da-f-]{36}$/)
      show(box, { agent: 'claude', session: id })
      await only.refresh()
      const said = { category: 'acme', spawnName: 'Codex job', parent: PARENT, modelWant: 'opus' }
      expect(card(box, `${id}.json`)).toMatchObject(said)
      expect(card(box, `${id}.json`)?.name).toBeUndefined()
      expect(await only.item(id)).toMatchObject({ category: 'acme' })
      expect(card(box, `${OTHER}.json`)).toEqual(its)
      expect(paneCards(box)).toEqual([])
    }, 40_000)

  test('herdr shows its terminal with no agent for a moment: the card stays, and goes once none came back', async () => {
    const box = await withCodex()
    show(box, { agent: 'codex' })
    const first = await board(box)
    await first.start({ agent: 'codex', message: '', parent: PARENT })
    await first.stop()
    show(box, { agent: null })
    const next = await board(box)
    await next.refresh()
    expect(card(box, PANE_CARD)).toMatchObject({ category: 'acme', parent: PARENT })
    show(box, { agent: 'codex' })
    await next.refresh()
    show(box, { agent: null })
    await until(async () => {
      await next.refresh()
      return !paneCards(box).length
    })
    show(box, { agent: 'codex', session: SESSION })
    await next.refresh()
    expect(card(box)).toBeNull()
  }, 40_000)
})

/** The limits' ledger of agent starts: the session each one became, and how deep it is. */
const childrenIn = (box: Sandbox) =>
  ((readJson(join(stateFolder(box), 'spawns.json'))?.entries ?? []) as { child: unknown; depth: number }[]).map(e => [
    e.child,
    e.depth,
  ])
const trail = { id: 'e1', depth: 2, root: `@laptop:${PARENT}` }

describe('a launcher that says its pane only at the end, and a session the owner starts by hand meanwhile (#1561, #1580)', () => {
  /** The owner's session, in the same folder. */
  const byHand = (box: Sandbox) => ({
    pane_id: 'wA:p7',
    tab_id: 'wA:t7',
    workspace_id: 'wA',
    terminal_id: 'term-7',
    agent: 'claude',
    agent_session: { value: OTHER },
    agent_status: 'idle',
    cwd: box.dir,
  })
  const mine = { key: OTHER, updatedAt: 1, category: 'other', name: 'Night shift', doing: 'Reads the logs' }
  /**
   * The start until its launcher has ended with `last`; herdr shows `started` in the start's own pane by then.
   * The owner's session has the card `own` and keeps it, the start is a card of its own until then.
   */
  async function run(
    last: string,
    end: 'done' | 'failed',
    started: Parameters<typeof show>[1],
    own: typeof mine | null = mine,
  ) {
    const box = await sandbox()
    const ownersStays = async () => {
      expect(card(box, `${OTHER}.json`)).toEqual(own)
      const it = await only.item(OTHER)
      expect(it).toMatchObject({ category: 'other', ...(own && { name: own.name }) })
      expect(it?.launch).toBeFalsy()
      if (!own) expect(it?.name).not.toBe('Codex job')
    }
    const go = join(box.dir, 'go')
    const script = join(box.dir, 'launcher.ts')
    const wait = `while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(20)`
    writeFileSync(script, `${wait}\n${last}\n`)
    show(box)
    if (own) {
      mkdirSync(box.cards, { recursive: true })
      writeFileSync(join(box.cards, `${OTHER}.json`), JSON.stringify(own))
    }
    const only = await board(box, { command: [process.execPath, script, '{name}'] })
    const request = { message: '', byHand: false, spawned: trail, workspace: { id: 'wA', label: 'Alpha' } }
    await only.start(
      request,
      async () => {
        await until(async () => (await only.step()) === 'command')
        show(box, null, [byHand(box)])
        await only.refresh()
        await only.refresh()
        expect(await only.pane()).toBeNull()
        expect(childrenIn(box)).toEqual([])
        await ownersStays()
        expect(await only.startCards()).toEqual(['Codex job'])
        show(box, started, [byHand(box)])
        writeFileSync(go, '')
      },
      end,
    )
    await only.refresh()
    await ownersStays()
    return { box, only }
  }
  const its = [[{ pane: 'wA:p9', session: SESSION }, 2]]
  const up = { agent: 'claude', session: SESSION }

  for (const [how, last, end] of [
    ['ends', "console.log('pane=wA:p9')", 'done'],
    ['says its pane and fails', "console.log('pane=wA:p9')\nprocess.exit(1)", 'failed'],
    ['names its pane in its error', "console.error('no answer in pane wA:p9')\nprocess.exit(1)", 'failed'],
  ] as const)
    test(`it ${how}: the session in that pane gets the lane, the name and the place in the ledger, never the owner's`, async () => {
      const { box, only } = await run(last, end, up)
      expect(childrenIn(box)).toEqual(its)
      expect(card(box)).toMatchObject({ category: 'acme', spawnName: 'Codex job' })
      expect(await only.startCards()).toEqual([])
      await only.stop()
    }, 40_000)

  test('it never says a pane: no session is taken for the start’s, whose own card goes by itself, or waits to be dismissed after a failure', async () => {
    for (const [last, end, own, stays] of [
      ['', 'done', null, []],
      ['process.exit(1)', 'failed', mine, ['Codex job']],
    ] as const) {
      const { box, only } = await run(last, end, up, own)
      await only.refresh()
      expect(childrenIn(box)).toEqual([])
      expect(card(box)).toBeNull()
      expect(await only.startCards(DONE_MS)).toEqual([...stays])
      await only.stop()
    }
  }, 60_000)

  test('it fails before its session has an id: linked once it has, but not one that comes after the pane was empty', async () => {
    const fails = "console.log('pane=wA:p9')\nprocess.exit(1)"
    const late = await run(fails, 'failed', { agent: 'claude' })
    expect(childrenIn(late.box)).toEqual([])
    show(late.box, up)
    await late.only.refresh()
    expect(childrenIn(late.box)).toEqual(its)
    await late.only.stop()
    const empty = await run(fails, 'failed', { agent: null })
    show(empty.box, { agent: 'claude', session: OTHER })
    await empty.only.refresh()
    expect(childrenIn(empty.box)).toEqual([])
    await empty.only.stop()
  }, 60_000)
})

test("the limits' ledger gets the id herdr shows for a Codex of another machine's session, and keeps it (#829)", async () => {
  for (const prompted of ['with the start', 'once the start is off the board']) {
    const box = await withCodex()
    const children = () => childrenIn(box)
    show(box, { agent: 'codex' })
    const only = await board(box)
    await only.start({ agent: 'codex', message: '', byHand: false, spawned: trail })
    expect(children()).toEqual([[{ pane: 'wA:p9' }, 2]])
    await only.refresh()
    if (prompted !== 'with the start') await only.dismiss()
    show(box, { agent: 'codex', session: SESSION })
    await only.refresh()
    const its = [[{ pane: 'wA:p9', session: SESSION }, 2]]
    expect(children()).toEqual(its)
    // The owner starts one by hand in that pane later: another session.
    for (const agent of ['codex', 'claude']) {
      show(box, { agent, session: OTHER })
      await only.refresh()
      expect(children()).toEqual(its)
    }
    await only.stop()
  }
}, 60_000)

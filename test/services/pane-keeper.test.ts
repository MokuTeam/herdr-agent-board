// Whose a pane is when another session's start took it (#1496): an agent that resumes another session
// from its own shell keeps its pane, and every start that is meant to change a pane's session does.
import { expect, test } from 'bun:test'
import type { HerdrPane, HerdrSnapshot } from '../../src/adapters/herdr.ts'
import { createPaneKeeper } from '../../src/services/pane-keeper.ts'

const AGENT = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const RESUMED = '0f8fad5b-d9cb-469f-a165-70867728950e'

const pane = (id: string, session: string | null, more: Partial<HerdrPane> = {}): HerdrPane => ({
  pane_id: id,
  terminal_id: `term-${id}`,
  agent: 'claude',
  agent_status: 'working',
  ...(session && { agent_session: { value: session, source: 'herdr:claude' } }),
  ...more,
})
const snap = (...panes: HerdrPane[]): HerdrSnapshot => ({ workspaces: [], tabs: [], panes })

const shownIn = (p: HerdrPane) => p.agent_session?.value ?? null

const PIDS: Record<string, number> = { [AGENT]: 1, [RESUMED]: 2 }

/** A session in Claude's registry, each in a process of its own unless `pid` says; `print`: `claude -p`. */
const run = (session: string, print = false, pid = PIDS[session] ?? 3) => ({
  sessionId: session,
  kind: 'interactive',
  entrypoint: print ? 'sdk-cli' : 'cli',
  pid,
})

const byId = (live: ReturnType<typeof run>[]) => new Map(live.map(session => [session.sessionId, { session }]))

/** A keeper with a clock of its own: `see` is one refresh, the sessions that run named; what it shows in each pane. */
function keeper() {
  let at = 1_000_000
  const told: string[][] = []
  const asOf: number[] = []
  const keep = createPaneKeeper({
    giveBack: async (id, session, asked) => {
      told.push([id, session])
      asOf.push(asked)
    },
    now: () => at,
  })
  return {
    told,
    asOf,
    /** Whose `id` still is when herdr names `session` there, right before something is typed. */
    holder: (id: string, session: string, ...running: (string | ReturnType<typeof run>)[]) =>
      keep.holder(id, session, () => byId(running.map(s => (typeof s === 'string' ? run(s) : s)))),
    wait: (ms: number) => {
      at += ms
    },
    see: (panes: HerdrPane[], ...running: (string | ReturnType<typeof run>)[]) => {
      const live = running.map(s => (typeof s === 'string' ? run(s) : s))
      const { panes: shown } = keep.own(snap(...panes), byId(live), at - 40)
      return shown.map(shownIn)
    },
  }
}

test("an agent's own claude --resume: the pane stays the agent's, and herdr is told once it has stayed so", () => {
  const k = keeper()
  expect(k.see([pane('p1', AGENT), pane('p2', null, { agent: '' })], AGENT)).toEqual([AGENT, null])
  const taken = pane('p1', RESUMED)
  expect(k.see([taken], AGENT)).toEqual([AGENT])
  // The rest of the pane as herdr has it, and the snapshot itself untouched.
  expect(taken.agent_session?.value).toBe(RESUMED)
  k.wait(4_000)
  expect(k.see([taken], AGENT)).toEqual([AGENT])
  expect(k.told).toEqual([])
  k.wait(1_000)
  expect(k.see([taken], AGENT)).toEqual([AGENT])
  expect(k.told).toEqual([['p1', AGENT]])
  // As of when herdr was asked, not when it is told: a session that started in between keeps the pane.
  expect(k.asOf).toEqual([1_005_000 - 40])
  // herdr did not take it: told again, not at every refresh.
  k.wait(2_000)
  expect(k.see([taken], AGENT)).toEqual([AGENT])
  expect(k.told).toHaveLength(1)
  k.wait(28_000)
  k.see([taken], AGENT)
  expect(k.told).toHaveLength(2)
  // It did: nothing more to say, and the next time starts over.
  k.see([pane('p1', AGENT)], AGENT)
  k.see([taken], AGENT)
  expect(k.told).toHaveLength(2)
})

test("an agent's own claude -p --resume: the pane is the agent's also while that one answers", () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  expect(k.see([pane('p1', RESUMED)], AGENT, run(RESUMED, true))).toEqual([AGENT])
  k.wait(5_000)
  expect(k.see([pane('p1', RESUMED)], AGENT, run(RESUMED, true))).toEqual([AGENT])
  expect(k.told).toEqual([['p1', AGENT]])
  // In a pane of nobody else's it is shown as herdr has it.
  expect(k.see([pane('p2', RESUMED)], run(RESUMED, true))).toEqual([RESUMED])
})

test('the session resumed has a pane of its own: each pane stays its session’s, whichever herdr lists first', () => {
  for (const turn of [(p: HerdrPane[]) => p, (p: HerdrPane[]) => p.toReversed()]) {
    const k = keeper()
    k.see(turn([pane('p1', AGENT), pane('p2', RESUMED)]), AGENT, RESUMED)
    const both = turn([pane('p1', RESUMED), pane('p2', RESUMED)])
    expect(k.see(both, AGENT, RESUMED)).toEqual(turn([pane('p1', AGENT), pane('p2', RESUMED)]).map(shownIn))
    expect(k.holder('p1', RESUMED, AGENT, RESUMED)).toBe(AGENT)
    expect(k.holder('p2', RESUMED, AGENT, RESUMED)).toBeNull()
    k.wait(5_000)
    k.see(both, AGENT, RESUMED)
    expect(k.told).toEqual([['p1', AGENT]])
    // Each of the two resumed the other.
    const crossed = turn([pane('p1', RESUMED), pane('p2', AGENT)])
    expect(k.see(crossed, AGENT, RESUMED)).toEqual(turn([pane('p1', AGENT), pane('p2', RESUMED)]).map(shownIn))
  }
})

test('the last look before typing: whose the pane is, by who runs at that moment', () => {
  const k = keeper()
  expect(k.holder('p1', RESUMED, AGENT)).toBeNull()
  k.see([pane('p1', AGENT)], AGENT)
  expect(k.holder('p1', AGENT, AGENT)).toBeNull()
  // Taken since the last refresh.
  expect(k.holder('p1', RESUMED, AGENT)).toBe(AGENT)
  // /clear since then, or the agent ended and another session was woken there.
  expect(k.holder('p1', RESUMED, RESUMED)).toBeNull()
  expect(k.holder('p1', RESUMED)).toBeNull()
})

test("a Claude started inside the pane's own one that runs for a while: the pane is the agent's again once it ended", () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  expect(k.see([pane('p1', RESUMED)], AGENT, RESUMED)).toEqual([RESUMED])
  expect(k.see([pane('p1', RESUMED)], AGENT)).toEqual([AGENT])
  k.wait(5_000)
  k.see([pane('p1', RESUMED)], AGENT)
  expect(k.told).toEqual([['p1', AGENT]])
})

test('/clear, a compaction and /resume in the pane: the same process runs the new session, which has the pane', () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  // Its start hooks ran a moment before the registry names it: still the old one, herdr is not told.
  expect(k.see([pane('p1', RESUMED)], AGENT)).toEqual([AGENT])
  k.wait(2_000)
  expect(k.see([pane('p1', RESUMED)], RESUMED)).toEqual([RESUMED])
  k.wait(60_000)
  expect(k.see([pane('p1', RESUMED)], RESUMED)).toEqual([RESUMED])
  expect(k.told).toEqual([])
})

test('/clear in the pane while the old session still runs in a process with no pane: the pane is the new one’s from then on', () => {
  const CLEARED = '16fd2706-8baf-433b-82eb-8c7fada847da'
  // A second terminal or an editor, and `claude -p --resume`: the registry names that process for the old one.
  for (const print of [false, true]) {
    const k = keeper()
    k.see([pane('p1', AGENT)], AGENT)
    const old = run(AGENT, print, 7)
    expect(k.see([pane('p1', AGENT)], old)).toEqual([AGENT])
    const cleared = run(CLEARED, false, PIDS[AGENT])
    // Named by herdr a moment before the registry says so.
    expect(k.see([pane('p1', CLEARED)], old)).toEqual([AGENT])
    expect(k.see([pane('p1', CLEARED)], old, cleared)).toEqual([CLEARED])
    // Then the new one's shell resumes another session.
    const taken = pane('p1', RESUMED)
    expect(k.see([taken], old, cleared, run(RESUMED, true))).toEqual([CLEARED])
    expect(k.holder('p1', RESUMED, old, cleared, run(RESUMED, true))).toBe(CLEARED)
    k.wait(5_000)
    expect(k.see([taken], old, cleared)).toEqual([CLEARED])
    expect(k.told).toEqual([['p1', CLEARED]])
  }
})

test("a registry file left behind in another profile, with the pid the agent's process has now: the pane stays the agent's", () => {
  const k = keeper()
  const left = run('16fd2706-8baf-433b-82eb-8c7fada847da', false, PIDS[AGENT])
  k.see([pane('p1', AGENT)], AGENT, left)
  expect(k.see([pane('p1', RESUMED)], AGENT, left)).toEqual([AGENT])
})

test('a wake, a move or a switch into a pane whose session ended: the new one has it from its first moment', () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  expect(k.see([pane('p1', RESUMED)])).toEqual([RESUMED])
  k.wait(60_000)
  expect(k.see([pane('p1', RESUMED)], RESUMED)).toEqual([RESUMED])
  // Another agent there: not Claude's to keep.
  expect(k.see([pane('p1', RESUMED, { agent: 'codex' })], AGENT)).toEqual([RESUMED])
  expect(k.told).toEqual([])
})

test('herdr started over, or the session went on in another pane: the pane is the one herdr names', () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  // The id given out again, to another terminal.
  expect(k.see([pane('p1', RESUMED, { terminal_id: 'term-new' })], AGENT)).toEqual([RESUMED])
  expect(k.see([pane('p1', RESUMED), pane('p2', AGENT)], AGENT)).toEqual([RESUMED, AGENT])
  // The pane closed: what it held is forgotten.
  k.see([], AGENT)
  expect(k.see([pane('p1', RESUMED)], AGENT)).toEqual([RESUMED])
  expect(k.told).toEqual([])
})

test('a pane without a session (a MokuPilot day, a Claude just started) and one never seen before stay as herdr has them', () => {
  const k = keeper()
  k.see([pane('p1', AGENT)], AGENT)
  expect(k.see([pane('p1', null), pane('p3', RESUMED)], AGENT)).toEqual([null, RESUMED])
  expect(k.told).toEqual([])
})

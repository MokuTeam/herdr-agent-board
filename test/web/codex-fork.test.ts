import { expect, test } from 'bun:test'
import { translator } from '../../src/core/i18n/translator.ts'
import { cardMenu } from '../../web/src/models/menu-model.ts'
import { headButtons, itemAgyFork } from '../../web/src/models/sheet.ts'
import { item } from './support/board.tsx'

test('Codex Fork needs its own server capability; Claude and pi keep their existing choices', () => {
  const t = translator('en')
  const context = { t, canMutate: true, canEdit: true, category: 'work', column: 'idle', fork: false }
  for (const agent of ['claude', 'codex', 'pi']) {
    const it = item({ key: 's1', agent, session: 'session', status: 'idle' })
    const menu = (codexFork: boolean, fork = false) =>
      cardMenu(it, { ...context, codexFork, fork }).some(entry => 'id' in entry && entry.id === 'fork')
    expect(menu(false)).toBe(false)
    expect(menu(true)).toBe(agent === 'codex')
    expect(menu(false, true)).toBe(agent === 'claude')
    expect(headButtons(it, t, false, [], false, true).forkHidden).toBe(agent !== 'codex')
    expect(headButtons(it, t, false, [], true).forkHidden).toBe(agent !== 'claude')
  }
  const noSession = item({ key: 's1', agent: 'codex', session: null })
  expect(headButtons(noSession, t, false, [], false, true).forkHidden).toBe(true)
  const stale = cardMenu(item({ key: 's1', agent: 'codex' }), { ...context, codexFork: true, canMutate: false })
  expect(stale.find(entry => 'id' in entry && entry.id === 'fork')).toMatchObject({ disabled: true })
})

test('Antigravity Fork and MokuPilot Call depend on the owning device capability and leave other agents unchanged', () => {
  const t = translator('en')
  const agyItem = item({ key: 'a1', agent: 'agy', session: '18fb0773-7c19-4e3d-8e9b-ceadaef29211', status: 'idle' })
  const nodeAgy = item({
    key: '@node-1:a1',
    device: 'node-1',
    agent: 'agy',
    session: '18fb0773-7c19-4e3d-8e9b-ceadaef29211',
    status: 'idle',
  })

  expect(itemAgyFork(agyItem, { agyFork: true })).toBe(true)
  expect(itemAgyFork(agyItem, { agyFork: false })).toBe(false)
  expect(
    itemAgyFork(nodeAgy, {
      agyFork: true,
      devices: [
        { id: 'local', agyFork: true },
        { id: 'node-1', agyFork: false },
      ],
    }),
  ).toBe(false)
  expect(
    itemAgyFork(nodeAgy, {
      agyFork: true,
      devices: [
        { id: 'local', agyFork: false },
        { id: 'node-1', agyFork: true },
      ],
    }),
  ).toBe(true)

  const off = headButtons(agyItem, t, true, [], true, true, false)
  expect(off.forkHidden).toBe(true)
  expect(off.mokupilotHidden).toBe(true)

  const on = headButtons(agyItem, t, true, [], false, false, true)
  expect(on.forkHidden).toBe(false)
  expect(on.mokupilotHidden).toBe(false)

  const context = { t, canMutate: true, canEdit: true, category: 'work', column: 'idle', mokupilot: true, fork: true }
  const ids = (it: typeof agyItem, payload: { agyFork?: boolean; devices?: { id: string; agyFork?: boolean }[] }) =>
    cardMenu(it, { ...context, agyFork: itemAgyFork(it, payload) })
      .filter((e): e is { id: string; label: string } => 'id' in e)
      .map(e => e.id)

  expect(ids(agyItem, { agyFork: false })).not.toContain('fork')
  expect(ids(agyItem, { agyFork: false })).not.toContain('mokupilot')
  expect(ids(agyItem, { agyFork: true })).toEqual(expect.arrayContaining(['fork', 'mokupilot']))
  expect(
    ids(nodeAgy, {
      agyFork: true,
      devices: [
        { id: 'local', agyFork: true },
        { id: 'node-1', agyFork: false },
      ],
    }),
  ).not.toContain('fork')
  expect(
    ids(nodeAgy, {
      agyFork: true,
      devices: [
        { id: 'local', agyFork: false },
        { id: 'node-1', agyFork: true },
      ],
    }),
  ).toEqual(expect.arrayContaining(['fork', 'mokupilot']))
})

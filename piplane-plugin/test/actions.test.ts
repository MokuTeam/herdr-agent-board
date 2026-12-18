// The tab's controls (ui.actions) with a fake piplane context: showing a conversation never narrows a
// session that listens to all of them; the switch alone changes what the session listens to.
import { expect, test } from 'bun:test'
import { createPlugin, showChange, shownOf } from '../src/index.ts'

function fake(initial: Record<string, unknown>) {
  const values = { ...initial }
  const context = {
    setting: async (k: string) => values[k],
    setSetting: async (k: string, v: unknown) => {
      values[k] = v
    },
    session: { info: async () => ({ address: 's@m', title: 't' }) },
    ui: { panel: async () => {}, tab: async () => {}, status: async () => {}, badge: async () => {} },
    secret: async () => undefined,
    requestId: 'r',
  }
  return { values, context }
}

const def = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
const action = (id: string) => {
  const a = def.ui?.actions?.find(x => x.id === id)
  if (!a) throw new Error(`no action ${id}`)
  return a
}

test('the switch sets all conversations and back to the shown one; the picker only shows while listening to all', async () => {
  const { values, context } = fake({ connected: true, conversation: 'team/general', viewing: '' })
  await action('listen-all').execute({ value: true }, context as never)
  expect(values.conversation).toBe('*')
  // The service is not running in this test, so no conversation is known: the picker refuses, and nothing narrows.
  await expect(action('conversation').execute({ value: 'peer/general' }, context as never)).rejects.toThrow(
    'Choose a conversation.',
  )
  expect(values.conversation).toBe('*')
  await action('listen-all').execute({ value: false }, context as never)
  expect(values.conversation).toBe('team/general')
})

test('Show on a session that listens to all changes only what is shown; on a single one it moves both', () => {
  expect(showChange('*', 'peer/general')).toEqual({ viewing: 'peer/general' })
  expect(showChange('team/general', 'peer/general')).toEqual({ viewing: 'peer/general', conversation: 'peer/general' })
})

test('the composer acts on the conversation the tab shows, not the team chat a triage session falls back to', () => {
  const known = (k: string) => k === 'team/general' || k === 'dima/general'
  expect(shownOf('*', 'dima/general', known)).toBe('dima/general')
  expect(shownOf('*', '', known)).toBe('team/general')
  expect(shownOf('*', 'gone/general', known)).toBe('team/general')
  expect(shownOf('dima/general', 'team/general', known)).toBe('dima/general')
  expect(shownOf('dima/general', 'dima/general', known)).toBe('dima/general')
})

test('the mokuboard agent tool exposes the files parameter', () => {
  const tool = def.tools?.find(t => t.name === 'mokuboard')
  const props = (tool?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}
  expect(props).toHaveProperty('files')
})

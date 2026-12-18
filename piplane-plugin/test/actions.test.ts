// The tab's controls (ui.actions) with a fake piplane context: showing a conversation never narrows a
// session that listens to all of them; the switch alone changes what the session listens to.
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('switching conversation commits the new chat before mounting its panel in one ordered refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-actions-'))
  const peerKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const peerConv = `${peerKey}/general`
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({
      v: 1,
      members: {},
      roster: [{ peer: peerKey, name: 'Ben', online: true, last_seen: null }],
      convs: {
        'team/general': { key: 'team/general', scope: 'team', id: 'general', lastAt: 1, nextN: 2, rows: [] },
        [peerConv]: { key: peerConv, scope: peerKey, id: 'general', lastAt: 2, nextN: 1, rows: [] },
      },
      outbox: [],
      nextN: 2,
    }),
  )

  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  const events: string[] = []
  const values: Record<string, unknown> = { connected: true, conversation: 'team/general', viewing: 'team/general' }
  const handle = await localDef.service?.start({
    dataDir: async () => dir,
    secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    sessions: async () => [],
    settings: async () => values,
    channel: {
      submit: async () => {},
      commit: async (
        _addr: string,
        fn: (tx: { doc: (name: string) => Promise<Record<string, unknown>> }) => Promise<void>,
      ) => {
        const doc: Record<string, unknown> = {}
        await fn({ doc: async () => doc })
        events.push(`commit:${String(doc.conversation)}:${String(doc.title)}`)
      },
    },
  } as never)

  try {
    const context = {
      setting: async (k: string) => values[k],
      setSetting: async (k: string, v: unknown) => {
        values[k] = v
        // Mirror piplane's engine behavior: session-scoped setSetting awaits onSettingChanged inline.
        await localDef.ui?.onSettingChanged?.({ key: k, scope: 'session', value: v } as never, context as never)
      },
      session: { info: async () => ({ address: 's@m', title: 't' }) },
      ui: {
        panel: async (id: string, p: unknown) => {
          events.push(`panel:${id}:${p === null ? 'remove' : 'set'}`)
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r',
    }

    const convAction = localDef.ui?.actions?.find(x => x.id === 'conversation')
    if (!convAction) throw new Error('no conversation action')
    await convAction.execute({ value: peerConv }, context as never)

    const commits = events.filter(e => e.startsWith('commit:'))
    const teamPanels = events.filter(e => e === 'panel:team:set')
    expect(commits).toEqual([`commit:${peerConv}:Ben`])
    expect(teamPanels).toHaveLength(1)
    const commitIdx = events.indexOf(`commit:${peerConv}:Ben`)
    const chatPanelIdx = events.findIndex(e => e.startsWith('panel:chat-') && e.endsWith(':set'))
    expect(commitIdx).toBeGreaterThanOrEqual(0)
    expect(chatPanelIdx).toBeGreaterThan(commitIdx)
  } finally {
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('plugin media.get serves cached media only for connected sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-media-route-'))
  const { createDiskMediaStore } = await import('../src/media.ts')
  const gif = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
  ])
  const stored = await createDiskMediaStore(join(dir, 'media')).put(gif, 'hi.gif')
  expect(stored).not.toBeNull()

  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  expect(localDef.uses).toContain('media')
  const connectedMap: Record<string, boolean> = { 's-on@m': true, 's-off@m': false }
  const handle = await localDef.service?.start({
    dataDir: async () => dir,
    secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    sessions: async () => [],
    settings: async (addr: string) => ({ connected: connectedMap[addr] ?? false }),
    channel: { submit: async () => {}, commit: async () => {} },
  } as never)

  try {
    const allowed = await localDef.media?.get(stored?.id as string, { address: 's-on@m' })
    expect(allowed?.mimeType).toBe('image/gif')
    expect(allowed?.path).toBe(join(dir, 'media', stored?.id as string))
    const denied = await localDef.media?.get(stored?.id as string, { address: 's-off@m' })
    expect(denied).toBeUndefined()
  } finally {
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('team panel uses tabs switcher grouped by Team/Channels/People, folded header once joined, and unrestricted composer reactions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-ui-primitives-'))
  const peerKey = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  const selfPerson = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
  const selfAgents = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
  const chanKey = 'team/11111111-1111-4111-8111-111111111111'
  const topicKey = 'team/22222222-2222-4222-8222-222222222222'
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({
      v: 1,
      members: {
        person: { hub: 'ws://127.0.0.1:1', name: 'Nikita', pub: selfPerson },
        agents: { hub: 'ws://127.0.0.1:1', name: 'Nikita agents', pub: selfAgents },
      },
      roster: [{ peer: peerKey, name: 'Ben', online: true, last_seen: null }],
      convs: {
        'team/general': { key: 'team/general', scope: 'team', id: 'general', lastAt: 1, nextN: 1, rows: [] },
        [chanKey]: {
          key: chanKey,
          scope: 'team',
          id: '11111111-1111-4111-8111-111111111111',
          title: 'ops',
          members: [selfPerson, peerKey],
          lastAt: 3,
          nextN: 1,
          rows: [],
        },
        [topicKey]: {
          key: topicKey,
          scope: 'team',
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Release 1.0',
          lastAt: 2,
          nextN: 1,
          rows: [],
        },
      },
      outbox: [],
      nextN: 1,
    }),
  )

  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  const values: Record<string, unknown> = { connected: true, conversation: 'team/general', viewing: 'team/general' }
  const published = new Map<string, Record<string, unknown>>()
  const handle = await localDef.service?.start({
    dataDir: async () => dir,
    secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    sessions: async () => [],
    settings: async () => values,
    channel: { submit: async () => {}, commit: async () => {} },
  } as never)

  try {
    const context = {
      setting: async (k: string) => values[k],
      setSetting: async (k: string, v: unknown) => {
        values[k] = v
      },
      session: { info: async () => ({ address: 's@m', title: 't' }) },
      ui: {
        panel: async (id: string, p: unknown) => {
          if (p === null) published.delete(id)
          else published.set(id, p as Record<string, unknown>)
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r',
    }

    await localDef.hooks?.wake?.(context as never)
    const teamPanel = published.get('team') as {
      status?: { folded?: boolean; title?: string; text?: string }
      rows?: { label: string; control?: { kind: string; tabs?: boolean; options?: Record<string, unknown>[] } }[]
    }
    expect(teamPanel?.status?.folded).toBe(true)
    const switcher = teamPanel?.rows?.find(r => r.control?.kind === 'choice')
    expect(switcher?.control?.tabs).toBe(true)
    expect(switcher?.control?.options).toEqual([
      { value: 'team/general', label: 'Team chat', short: 'Team', group: 'Team', icon: 'chat' },
      { value: topicKey, label: 'Team topic · Release 1.0', short: 'Release 1.0', group: 'Team', icon: 'chat' },
      { value: chanKey, label: 'Channel · ops', short: '#ops', group: 'Channels', icon: 'list' },
      { value: `${peerKey}/general`, label: 'Ben', group: 'People', icon: 'account' },
    ])
    // Member status rows and switches remain inside the panel for the folded disclosure.
    expect(teamPanel?.rows?.map(r => r.label)).toEqual([
      'You',
      'Your agents',
      'Conversations',
      'Listen to all conversations',
      'Connected',
    ])

    // Chat composer keeps owner-react and omits reactions (no restriction = any emoji).
    const chatPanel = [...published.entries()].find(([id]) => id.startsWith('chat-'))?.[1] as {
      chat?: { composer?: Record<string, unknown> }
    }
    expect(chatPanel?.chat?.composer?.react).toBe('owner-react')
    expect(chatPanel?.chat?.composer).not.toHaveProperty('reactions')
  } finally {
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

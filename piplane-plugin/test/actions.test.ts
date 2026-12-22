// The tab's controls (ui.actions) with a fake piplane context: showing a conversation never narrows a
// session that listens to all of them; the switch alone changes what the session listens to.
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryBlobs } from '../../hub/src/blobs.ts'
import type { KeyPair } from '../../src/client/index.ts'
import { boxBytes, sign } from '../../src/core/team.ts'
import { generateBoxKey } from '../../src/core/team-box.ts'
import { keys, startHarness } from '../../test/hub/harness.ts'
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

    // Chat composer opts into raw uploads, keeps owner-react, and omits reactions (no restriction = any emoji).
    const chatPanel = [...published.entries()].find(([id]) => id.startsWith('chat-'))?.[1] as {
      chat?: { composer?: Record<string, unknown> }
    }
    expect(chatPanel?.chat?.composer?.files).toBe('upload')
    expect(chatPanel?.chat?.composer?.react).toBe('owner-react')
    expect(chatPanel?.chat?.composer).not.toHaveProperty('reactions')
  } finally {
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('owner-send handles upload refs (>700 KiB), idempotency, base64 fallback, and upload errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-upload-route-'))
  const h = await startHarness({
    blobs: memoryBlobs(),
    maxFileBytes: 2 * 1024 * 1024,
    quotaBytes: 8 * 1024 * 1024,
  })
  const [benKey] = (await keys(1)) as [KeyPair]
  const benBox = await generateBoxKey()
  const benBoxSig = await sign(benKey.pkcs8, boxBytes({ peer: benKey.pub, box: benBox.pub }))
  const ben = await h.join(benKey, 'Ben', undefined, ['threads', 'channels', 'replies', 'reactions', 'files'], {
    box: { key: benBox.pub, sig: benBoxSig },
  })
  const secrets = new Map<string, string>()
  const values: Record<string, unknown> = { connected: true, conversation: 'team/general', viewing: 'team/general' }
  const committed: Record<string, unknown>[] = []
  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  const ownerSend = localDef.routes?.find(r => r.name === 'owner-send')
  if (!ownerSend) throw new Error('no owner-send route')
  const handle = await localDef.service?.start({
    dataDir: async () => dir,
    secrets: {
      get: async (k: string) => secrets.get(k),
      set: async (k: string, v: string) => void secrets.set(k, v),
      delete: async (k: string) => void secrets.delete(k),
    },
    sessions: async () => [{ address: 's@m', title: 't' }],
    settings: async () => values,
    channel: {
      submit: async () => {},
      commit: async (
        _addr: string,
        fn: (tx: { doc: (name: string) => Promise<Record<string, unknown>> }) => Promise<void>,
      ) => {
        const doc: Record<string, unknown> = {}
        await fn({ doc: async () => doc })
        committed.push(doc)
      },
    },
  } as never)

  const makeContext = (
    uploads?: {
      read: (id: string) => Promise<{ id: string; name: string; mimeType: string; size: number; data: Uint8Array }>
    },
    secretMap: Record<string, string> = {},
  ) =>
    ({
      caller: 'owner',
      setting: async (k: string) => values[k],
      setSetting: async (k: string, v: unknown) => {
        values[k] = v
      },
      session: { info: async () => ({ address: 's@m', title: 't' }) },
      ui: { panel: async () => {}, tab: async () => {}, status: async () => {}, badge: async () => {} },
      secret: async (k: string) => secretMap[k],
      requestId: 'r',
      ...(uploads && { uploads }),
    }) as never

  try {
    // Validation errors before join.
    await expect(
      ownerSend.handle(
        {
          text: '',
          file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') },
          upload: { id: 'u1', name: 'a.txt', mime: 'text/plain', size: 2 },
          operationId: 'op-both',
        },
        makeContext(),
      ),
    ).rejects.toThrow('Send either a file or an upload, not both.')

    await expect(
      ownerSend.handle({ text: '', upload: { id: '   ', name: 'a.txt' }, operationId: 'op-bad' }, makeContext()),
    ).rejects.toThrow('Choose a valid file.')

    // Older core without context.uploads: upload returns not_sent; base64 file still reaches TeamService.
    const noUploads = await ownerSend.handle(
      { text: '', upload: { id: 'u1', name: 'a.png', mime: 'image/png', size: 10 }, operationId: 'op-old' },
      makeContext(),
    )
    expect(noUploads).toEqual({ outcome: 'not_sent', text: 'File uploads require a newer piplane core.' })

    const base64BeforeJoin = await ownerSend.handle(
      {
        text: '',
        file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') },
        operationId: 'op-b64-retry',
      },
      makeContext(),
    )
    expect(base64BeforeJoin).toMatchObject({ outcome: 'not_sent' })

    // Missing/unreadable upload and empty upload refuse cleanly so client clears pendingOperation.
    const missing = await ownerSend.handle(
      { text: '', upload: { id: 'gone', name: 'a.png', mime: 'image/png', size: 10 }, operationId: 'op-miss' },
      makeContext({
        read: async () => {
          throw new Error('Unknown upload')
        },
      }),
    )
    expect(missing).toEqual({ outcome: 'refused', text: 'The uploaded file could not be read.' })

    const empty = await ownerSend.handle(
      { text: '', upload: { id: 'empty', name: 'a.png', mime: 'image/png', size: 0 }, operationId: 'op-empty' },
      makeContext({
        read: async () => ({ id: 'empty', name: 'a.png', mimeType: 'image/png', size: 0, data: new Uint8Array() }),
      }),
    )
    expect(empty).toEqual({ outcome: 'refused', text: 'Choose a non-empty file.' })

    // Join the person member to the real hub and send a >700 KiB PNG via upload ref.
    const hub = h.url.replace(/\/v1$/, '')
    const invite = h.invite()
    values.hub = hub
    values.personName = 'Nikita'
    const joinAction = localDef.ui?.actions?.find(a => a.id === 'join')
    if (!joinAction) throw new Error('no join action')
    await joinAction.execute({ role: 'person' }, makeContext(undefined, { personInvite: invite }))
    await new Promise(r => setTimeout(r, 100))

    // Construct a 1.1 MiB PNG (>700 KiB old base64 limit, <2 MiB test hub cap).
    const bigPng = new Uint8Array(1_100_000)
    bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    let reads = 0
    const uploadCtx = makeContext({
      read: async (id: string) => {
        reads += 1
        expect(id).toBe('up-big-1')
        return { id, name: 'photo.png', mimeType: 'image/png', size: bigPng.byteLength, data: bigPng }
      },
    })
    const sent = await ownerSend.handle(
      {
        text: 'look',
        upload: { id: 'up-big-1', name: 'photo.png', mime: 'image/png', size: bigPng.byteLength },
        operationId: 'op-big',
      },
      uploadCtx,
    )
    expect(sent).toEqual({ outcome: 'sent', text: '' })
    expect(reads).toBe(1)

    // Repeat same operationId: returns cached outcome without calling context.uploads.read again.
    const retry = await ownerSend.handle(
      {
        text: 'look',
        upload: { id: 'up-big-1', name: 'photo.png', mime: 'image/png', size: bigPng.byteLength },
        operationId: 'op-big',
      },
      makeContext({
        read: async () => {
          throw new Error('must not re-read on idempotent retry')
        },
      }),
    )
    expect(retry).toEqual({ outcome: 'sent', text: '' })

    // Committed chat snapshot carries the cached media reference and plugin.media.get serves it.
    const latest = committed.at(-1) as { rows?: { media?: { id?: string; kind?: string; size?: number }[] }[] }
    const media = latest?.rows?.at(-1)?.media?.[0]
    expect(media).toMatchObject({ kind: 'image', size: bigPng.byteLength })
    expect(typeof media?.id).toBe('string')
    const served = await localDef.media?.get(media?.id as string, { address: 's@m' })
    expect(served?.mimeType).toBe('image/png')

    // Upload larger than the hub's maxFileBytes (2 MiB here) is refused cleanly.
    const tooBig = new Uint8Array(2 * 1024 * 1024 + 1024)
    const refusedBig = await ownerSend.handle(
      {
        text: '',
        upload: { id: 'up-huge', name: 'huge.bin', mime: 'application/octet-stream', size: tooBig.byteLength },
        operationId: 'op-huge',
      },
      makeContext({
        read: async (id: string) => ({
          id,
          name: 'huge.bin',
          mimeType: 'application/octet-stream',
          size: tooBig.byteLength,
          data: tooBig,
        }),
      }),
    )
    expect(refusedBig).toEqual({ outcome: 'refused', text: 'the file is larger than the hub takes' })

    // Previous base64 op that got not_sent before join was NOT cached, so retrying with same opId now succeeds.
    const retryAfterJoin = await ownerSend.handle(
      {
        text: '',
        file: { name: 'a.txt', type: 'text/plain', data: Buffer.from('hi').toString('base64') },
        operationId: 'op-b64-retry',
      },
      makeContext(),
    )
    expect(retryAfterJoin).toEqual({ outcome: 'sent', text: '' })
    void ben
  } finally {
    await handle?.stop()
    h.stop()
    await new Promise(r => setTimeout(r, 30))
    await rm(dir, { recursive: true, force: true })
  }
})

test('ui.panel rejecting with code "aborted" ends quietly without unhandled rejections', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-aborted-panel-'))
  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  const values: Record<string, unknown> = { connected: true, conversation: 'team/general', viewing: 'team/general' }
  const unhandled: unknown[] = []
  const errors: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  const origError = console.error
  process.on('unhandledRejection', onUnhandled)
  console.error = (...args: unknown[]) => errors.push(args)

  const abortedErr = () => Object.assign(new Error('Plugin hook is closing'), { code: 'aborted' })
  const controller = new AbortController()
  let handle: Awaited<ReturnType<NonNullable<typeof localDef.service>['start']>> | undefined
  try {
    // 1. Direct wake when ui.panel rejects with code 'aborted': ends quietly, no unhandled rejection.
    const wakeCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'closing-wake@m', title: 't' }) },
      ui: {
        panel: async () => {
          throw abortedErr()
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r1',
    }
    await expect(localDef.hooks?.wake?.(wakeCtx as never)).resolves.toBeUndefined()

    // 2. Background changed() redraw when a previously registered session's ui.panel aborts:
    //    no unhandled rejection, no error log, and the aborted session is dropped from uis.
    let failRedraw = false
    let redrawCalls = 0
    const bgCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'closing-bg@m', title: 't' }) },
      ui: {
        panel: async (id: string) => {
          if (id === 'team') redrawCalls += 1
          if (failRedraw) throw abortedErr()
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r2',
    }
    await localDef.hooks?.wake?.(bgCtx as never)
    expect(redrawCalls).toBe(1)
    failRedraw = true

    // Starting the service schedules changed() after 300ms.
    handle = await localDef.service?.start({
      signal: controller.signal,
      dataDir: async () => dir,
      secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      sessions: async () => [],
      settings: async () => values,
      channel: { submit: async () => {}, commit: async () => {} },
    } as never)

    await new Promise(r => setTimeout(r, 400))
    expect(redrawCalls).toBe(2)

    // 3. Aborting service.signal cancels any pending redraw before ui.panel runs.
    let afterAbortCalls = 0
    const thirdCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'signal-abort@m', title: 't' }) },
      ui: {
        panel: async (id: string) => {
          if (id === 'team') afterAbortCalls += 1
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r3',
    }
    await localDef.hooks?.wake?.(thirdCtx as never)
    expect(afterAbortCalls).toBe(1)
    controller.abort()
    await handle?.stop()
    await new Promise(r => setTimeout(r, 350))
    expect(afterAbortCalls).toBe(1)

    await new Promise(r => setTimeout(r, 20))
    expect(unhandled).toEqual([])
    expect(errors).toEqual([])
  } finally {
    console.error = origError
    process.off('unhandledRejection', onUnhandled)
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('non-aborted ui.panel errors are reported without leaking unhandled rejections and draws serialize per session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-panel-errors-'))
  const localDef = createPlugin({} as never) as import('@piplane/engine').PluginDefinition
  const values: Record<string, unknown> = { connected: true, conversation: 'team/general', viewing: 'team/general' }
  const unhandled: unknown[] = []
  const errors: string[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  const origError = console.error
  process.on('unhandledRejection', onUnhandled)
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '))

  let handle: Awaited<ReturnType<NonNullable<typeof localDef.service>['start']>> | undefined
  try {
    // 1. Direct wake with non-aborted ui.panel failure rejects to the caller with zero unhandled rejections.
    const badWakeCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'err-wake@m', title: 't' }) },
      ui: {
        panel: async () => {
          throw new Error('panel invalid')
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r1',
    }
    await expect(localDef.hooks?.wake?.(badWakeCtx as never)).rejects.toThrow('panel invalid')

    // 2. Concurrent draws on the same session execute strictly one at a time.
    let inFlight = 0
    let maxInFlight = 0
    const slowCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'serial@m', title: 't' }) },
      ui: {
        panel: async () => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise(r => setTimeout(r, 15))
          inFlight -= 1
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r2',
    }
    await Promise.all([
      localDef.hooks?.wake?.(slowCtx as never),
      localDef.hooks?.wake?.(slowCtx as never),
      localDef.hooks?.wake?.(slowCtx as never),
    ])
    expect(maxInFlight).toBe(1)

    // 3. Background changed() redraw reports non-aborted ui.panel errors via console.error without unhandled rejections.
    let failBg = false
    const bgErrCtx = {
      setting: async (k: string) => values[k],
      setSetting: async () => {},
      session: { info: async () => ({ address: 'err-bg@m', title: 't' }) },
      ui: {
        panel: async () => {
          if (failBg) throw new Error('transient boom')
        },
        tab: async () => {},
        status: async () => {},
        badge: async () => {},
      },
      secret: async () => undefined,
      requestId: 'r3',
    }
    await localDef.hooks?.wake?.(bgErrCtx as never)
    failBg = true
    handle = await localDef.service?.start({
      signal: new AbortController().signal,
      dataDir: async () => dir,
      secrets: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      sessions: async () => [],
      settings: async () => values,
      channel: { submit: async () => {}, commit: async () => {} },
    } as never)
    await new Promise(r => setTimeout(r, 400))
    expect(errors.some(e => e.includes('transient boom'))).toBe(true)

    await new Promise(r => setTimeout(r, 20))
    expect(unhandled).toEqual([])
  } finally {
    console.error = origError
    process.off('unhandledRejection', onUnhandled)
    await handle?.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

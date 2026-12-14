import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { serveBoard } from '../support/board-server.ts'
import { root, type Sandbox, sandbox } from '../support/sandbox.ts'

const SPAWN = join(root, 'src', 'entrypoints', 'spawn-agent.ts')
const PACED = { BOARD_TEST_PACE: '0.02' }

const DISPLAY_NAME = 'TRIPIO · Алиса готов в оверлее Кухни'
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555'
const START_ID = '22222222-3333-4444-8555-666666666666'
const AGY_ID = '33333333-4444-4555-8666-777777777777'
const CODEX_ID = '44444444-5555-4666-8777-888888888888'

async function runSpawn(box: Sandbox, args: string[], extra: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, SPAWN, ...args], {
    cwd: root,
    env: { ...box.env, ...PACED, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, stdout, stderr }
}

const cardOf = (box: Sandbox, key: string): Record<string, unknown> | null => {
  const file = join(box.cards, `${key}.json`)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
}

describe('spawn-agent card.name persistence (#1248)', () => {
  test('Claude fresh spawn persists human-readable --name on card even when /rename fails and herdr slug is technical', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'claude',
                agent_status: 'idle',
                agent_session: { value: CLAUDE_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      // Simulate native /rename failing / never confirming.
      'agent prompt': { error: { code: 'agent_prompt_stalled', message: 'stalled' } },
      'pane read': { text: '> \n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--session-id',
      CLAUDE_ID,
    ])
    expect(r.code, r.stderr).toBe(0)
    // Herdr slug is distinct from the human-readable display name.
    expect(r.stdout.trim()).toContain(`name=${DISPLAY_NAME}`)
    expect(r.stdout.trim()).not.toContain(`agent=${DISPLAY_NAME}`)
    // Card persists the exact human-readable name in spawnName (not card.name) so native renames still work.
    const card = cardOf(box, CLAUDE_ID)
    expect(card).toMatchObject({ spawnName: DISPLAY_NAME })
    expect(card?.name).toBeUndefined()
    // Actual Board collector/API shows DISPLAY_NAME for CLAUDE_ID even when herdr reports tripio-60.
    box.state({
      'api snapshot': {
        result: {
          snapshot: {
            workspaces: [{ workspace_id: 'wA', label: 'Board' }],
            tabs: [{ tab_id: 'wA:t9', workspace_id: 'wA', label: 'tripio-60' }],
            panes: [
              {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                workspace_id: 'wA',
                agent: 'claude',
                agent_name: 'tripio-60',
                agent_status: 'idle',
                agent_session: { value: CLAUDE_ID },
                cwd: dir,
              },
            ],
          },
        },
      },
      'agent list': { result: { agents: [] } },
    })
    const { url, proc } = await serveBoard(box)
    let row: Record<string, unknown> | undefined
    for (let i = 0; i < 20; i++) {
      const items = ((await (await fetch(`${url}/api/board`)).json()) as { items: Record<string, unknown>[] }).items
      row = items.find(x => x.key === CLAUDE_ID)
      if (row) break
      await Bun.sleep(50)
    }
    expect(row).toBeDefined()
    expect(row?.name).toBe(DISPLAY_NAME)

    // Subsequent native Claude /rename (registry customTitle) overrides spawnName fallback.
    const sessionsDir = join(box.env.HOME as string, '.claude', 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(
      join(sessionsDir, `${process.pid}.json`),
      JSON.stringify({
        pid: process.pid,
        kind: 'interactive',
        sessionId: CLAUDE_ID,
        name: 'TRIPIO · нативное имя Claude',
        cwd: dir,
        startedAt: Date.now(),
      }),
    )
    proc.send('refresh')
    let nativeRow: Record<string, unknown> | undefined
    for (let i = 0; i < 40; i++) {
      const nextItems = ((await (await fetch(`${url}/api/board`)).json()) as { items: Record<string, unknown>[] }).items
      nativeRow = nextItems.find(x => x.key === CLAUDE_ID)
      if (nativeRow?.name === 'TRIPIO · нативное имя Claude') break
      await Bun.sleep(100)
    }
    expect(nativeRow?.name).toBe('TRIPIO · нативное имя Claude')

    expect(nativeRow).not.toHaveProperty('nativeName')
    // Intentional Board rename after launch sets card.name and beats the native title.
    const renameRes = await fetch(`${url}/api/session/${encodeURIComponent(CLAUDE_ID)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Board': '1', Origin: url },
      body: JSON.stringify({ name: 'TRIPIO · переименовано вручную' }),
    })
    expect(renameRes.status).toBe(200)
    expect(cardOf(box, CLAUDE_ID)).toMatchObject({ name: 'TRIPIO · переименовано вручную', spawnName: DISPLAY_NAME })
    let renamedRow: Record<string, unknown> | undefined
    for (let i = 0; i < 20; i++) {
      const afterItems = ((await (await fetch(`${url}/api/board`)).json()) as { items: Record<string, unknown>[] })
        .items
      renamedRow = afterItems.find(x => x.key === CLAUDE_ID)
      if (renamedRow?.name === 'TRIPIO · переименовано вручную') break
      await Bun.sleep(50)
    }
    expect(renamedRow?.name).toBe('TRIPIO · переименовано вручную')
  })

  test('Claude fresh spawn without --session-id persists --name onto the reported session card', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'claude',
                agent_status: 'idle',
                agent_session: { value: CLAUDE_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { error: { code: 'agent_prompt_stalled', message: 'stalled' } },
      'pane read': { text: '> \n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, ['--name', DISPLAY_NAME, '--cwd', dir, '--workspace', 'wA'])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, CLAUDE_ID)).toMatchObject({ spawnName: DISPLAY_NAME })
    expect(cardOf(box, CLAUDE_ID)?.name).toBeUndefined()
  })

  test('Antigravity fresh spawn persists --name onto conversation card even when /rename does not confirm and drops stray startup card', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      // Native /rename does not confirm.
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'agy',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--session-id',
      START_ID,
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, AGY_ID)).toMatchObject({ spawnName: DISPLAY_NAME })
    expect(cardOf(box, AGY_ID)?.name).toBeUndefined()
    expect(cardOf(box, START_ID)).toBeNull()
  })

  test('Codex fresh spawn persists --name onto late SID after brief', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'idle',
                agent_session: null,
              },
            },
          },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'working',
                agent_session: null,
              },
            },
          },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'codex',
                agent_status: 'working',
                agent_session: { value: CODEX_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': {
        seq: [
          { text: '› \ngpt-5 · ready\n' },
          { text: `› \ngpt-5 · ${DISPLAY_NAME}\n` },
          { text: `› \ngpt-5 · ${DISPLAY_NAME}\n` },
        ],
      },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'codex',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir,
      '--workspace',
      'wA',
      '--brief',
      'Check status',
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, CODEX_ID)).toMatchObject({ spawnName: DISPLAY_NAME })
    expect(cardOf(box, CODEX_ID)?.name).toBeUndefined()
    expect(cardOf(box, 'pane-wA:p9')).toBeNull()
  })

  test('Resume without a new name keeps existing card.name untouched', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(join(box.cards, `${AGY_ID}.json`), JSON.stringify({ key: AGY_ID, name: 'Сохранённое имя' }))
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r = await runSpawn(box, [
      '--agent',
      'agy',
      '--resume',
      AGY_ID,
      '--name',
      'Ignored Resume Name',
      '--cwd',
      dir,
      '--workspace',
      'wA',
    ])
    expect(r.code, r.stderr).toBe(0)
    expect(cardOf(box, AGY_ID)).toMatchObject({ name: 'Сохранённое имя' })
  })

  test('Late SID write does not overwrite an existing manual card.name and preserves user-renamed startup card', async () => {
    // 1. User renamed temporary startup card: carry user card.name to real SID and remove startup card (no orphan).
    const box1 = await sandbox()
    const dir1 = join(box1.dir, 'tripio')
    mkdirSync(dir1)
    mkdirSync(box1.cards, { recursive: true })
    writeFileSync(join(box1.cards, `${START_ID}.json`), JSON.stringify({ key: START_ID, name: 'Ручное имя старта' }))
    box1.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r1 = await runSpawn(box1, [
      '--agent',
      'agy',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir1,
      '--workspace',
      'wA',
      '--session-id',
      START_ID,
    ])
    expect(r1.code, r1.stderr).toBe(0)
    expect(cardOf(box1, AGY_ID)).toMatchObject({ name: 'Ручное имя старта', spawnName: DISPLAY_NAME })
    expect(cardOf(box1, START_ID)).toBeNull()

    // 2. Both startup and target cards have manual names: carry the freshest manual name and remove startup card (no orphan).
    const box2 = await sandbox()
    const dir2 = join(box2.dir, 'tripio')
    mkdirSync(dir2)
    mkdirSync(box2.cards, { recursive: true })
    writeFileSync(
      join(box2.cards, `${START_ID}.json`),
      JSON.stringify({ key: START_ID, name: 'Свежее имя старта', updatedAt: 2000 }),
    )
    writeFileSync(
      join(box2.cards, `${AGY_ID}.json`),
      JSON.stringify({ key: AGY_ID, name: 'Старое имя цели', updatedAt: 1000 }),
    )
    box2.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        seq: [
          { result: { pane: { pane_id: 'wA:p9', agent: null } } },
          {
            result: {
              pane: {
                pane_id: 'wA:p9',
                tab_id: 'wA:t9',
                agent: 'agy',
                agent_status: 'idle',
                agent_session: { value: AGY_ID },
              },
            },
          },
        ],
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { result: null },
      'pane read': { text: 'ready\n' },
      'pane send-keys': { result: null },
    })

    const r2 = await runSpawn(box2, [
      '--agent',
      'agy',
      '--name',
      DISPLAY_NAME,
      '--cwd',
      dir2,
      '--workspace',
      'wA',
      '--session-id',
      START_ID,
    ])
    expect(r2.code, r2.stderr).toBe(0)
    expect(cardOf(box2, AGY_ID)).toMatchObject({ name: 'Свежее имя старта', spawnName: DISPLAY_NAME })
    expect(cardOf(box2, START_ID)).toBeNull()
  })

  test('Board-managed launch (run.ts events.session) persists launch name on fresh SID and preserves existing manual card.name on repeat SID', async () => {
    const box = await sandbox()
    const dir = join(box.dir, 'tripio')
    mkdirSync(dir)
    mkdirSync(box.cards, { recursive: true })
    writeFileSync(
      join(box.cards, `${CLAUDE_ID}.json`),
      JSON.stringify({ key: CLAUDE_ID, name: 'Ручное имя до повтора' }),
    )
    box.state({
      'tab create': { result: { tab: { tab_id: 'wA:t9' }, root_pane: { pane_id: 'wA:p9', terminal_id: 'term-9' } } },
      'pane run': { result: null },
      'pane get': {
        result: {
          pane: {
            pane_id: 'wA:p9',
            tab_id: 'wA:t9',
            agent: 'claude',
            agent_status: 'idle',
            agent_session: { value: CLAUDE_ID },
          },
        },
      },
      'agent list': { result: { agents: [] } },
      'agent rename': { result: null },
      'agent prompt': { error: { code: 'agent_prompt_stalled', message: 'stalled' } },
      'pane read': { text: '> \n' },
      'pane send-keys': { result: null },
    })

    const runInBox = async (sid: string) => {
      const code = `
        import { launchRunner, newLaunch } from ${JSON.stringify(join(root, 'src', 'services', 'launch', 'run.ts'))}
        const deps = { cfg: {}, log: () => {} } as any
        const runner = launchRunner({ deps, step: () => {} })
        const l = newLaunch({
          name: ${JSON.stringify(DISPLAY_NAME)},
          label: ${JSON.stringify(DISPLAY_NAME)},
          cwd: ${JSON.stringify(dir)},
          category: 'tripio',
          workspaceId: 'wA',
          workspaceLabel: 'Board',
          newWorkspace: false,
          profile: 'default',
          profileArgs: [],
          configDir: null,
          agent: 'claude',
          message: '',
          worktree: null,
        }, [])
        l.sessionGiven = ${JSON.stringify(sid)}
        await runner.run(l)
      `
      const proc = Bun.spawn([process.execPath, '-e', code], {
        cwd: root,
        env: { ...box.env, ...PACED },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      return { code: await proc.exited, stdout, stderr }
    }

    // 1. Repeat with the same Claude SID: existing manual card.name is preserved.
    const rRepeat = await runInBox(CLAUDE_ID)
    expect(rRepeat.code, rRepeat.stderr).toBe(0)
    expect(cardOf(box, CLAUDE_ID)).toMatchObject({
      name: 'Ручное имя до повтора',
      spawnName: DISPLAY_NAME,
      category: 'tripio',
    })

    // 2. Fresh Claude SID: launch name is persisted as spawnName fallback without pinning card.name.
    const rFresh = await runInBox(START_ID)
    expect(rFresh.code, rFresh.stderr).toBe(0)
    expect(cardOf(box, START_ID)).toMatchObject({ spawnName: DISPLAY_NAME, category: 'tripio' })
    expect(cardOf(box, START_ID)?.name).toBeUndefined()
  })

  test('Antigravity Board collector + agyDisplayName: preview + technical Herdr slug keeps spawnName; native title and manual Herdr rename override it; cards without spawnName keep agyPaneName order', async () => {
    const { agyDisplayName, agyPaneName } = await import('../../src/core/agy.ts')
    const snapTech = {
      tabs: [{ tab_id: 'wA:t9', label: 'tripio-60' }],
      agents: [{ pane_id: 'wA:p9', name: 'tripio-60' }],
    }
    const paneTech = { pane_id: 'wA:p9', tab_id: 'wA:t9', terminal_title_stripped: 'agy' }

    // 1. Prompt preview only (nativeTitle='') + technical Herdr slug ('tripio-60'): spawnName wins!
    const autoWithPreview = agyPaneName(snapTech, paneTech, 'First user prompt preview...')
    expect(autoWithPreview).toBe('tripio-60')
    expect(
      agyDisplayName({
        spawnName: DISPLAY_NAME,
        nativeTitle: '',
        herdrName: 'tripio-60',
        autoName: autoWithPreview,
      }),
    ).toBe(DISPLAY_NAME)

    for (const [spawnName, herdrName] of [
      ['Helper', 'helper-2'],
      ['14404', 'case-14404'],
      ['14404', 'case-14404-3'],
    ] as const) {
      expect(agyDisplayName({ spawnName, herdrName, autoName: herdrName })).toBe(spawnName)
    }
    // 2. Real native rename (row.title): beats spawnName even with technical Herdr slug.
    expect(
      agyDisplayName({
        spawnName: DISPLAY_NAME,
        nativeTitle: 'Нативное имя agy',
        herdrName: 'tripio-60',
        autoName: agyPaneName(snapTech, paneTech, 'Нативное имя agy'),
      }),
    ).toBe('Нативное имя agy')

    // 3. Manual Herdr rename (distinct from launch slug & generic folder-hex slug) without native title: beats spawnName.
    const snapManual = {
      tabs: [{ tab_id: 'wA:t9', label: 'tripio-60' }],
      agents: [{ pane_id: 'wA:p9', name: 'custom-herdr-name' }],
    }
    expect(
      agyDisplayName({
        spawnName: DISPLAY_NAME,
        nativeTitle: '',
        herdrName: 'custom-herdr-name',
        autoName: agyPaneName(snapManual, paneTech, 'First user prompt preview...'),
      }),
    ).toBe('custom-herdr-name')

    // 4. Card without spawnName keeps exact agyPaneName order (Herdr name above native title).
    expect(
      agyDisplayName({
        spawnName: undefined,
        nativeTitle: 'Нативное имя agy',
        herdrName: 'custom-herdr-name',
        autoName: agyPaneName(snapManual, paneTech, 'Нативное имя agy'),
      }),
    ).toBe('custom-herdr-name')
  })
})

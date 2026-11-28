import { describe, expect, test } from 'bun:test'
import {
  AGY_HOOK_EVENTS,
  AGY_HOOK_KEY,
  AGY_MCP_KEY,
  agyHookCommand,
  agyHookPath,
  agyShellArg,
  agyStatusLineCommand,
  agyStatusLinePath,
  planAgyHooks,
  planAgyHooksRepair,
  planAgyMcp,
  planAgySettingsRepair,
} from '../../src/core/agy-hooks.ts'

const SCRIPT = '/home/agent-board/agent-board/src/entrypoints/agy-hook.ts'

describe('Antigravity CLI hooks.json planning (core/agy-hooks.ts)', () => {
  test('adds SessionStart and PreInvocation under agent-board while preserving herdr and other hooks', () => {
    const existing = {
      herdr: {
        PreInvocation: [
          { type: 'command', command: "bash '/home/u/.gemini/config/hooks/herdr-agent-state.sh' session", timeout: 10 },
        ],
      },
      'my-linter': {
        PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: './lint.sh' }] }],
      },
    }
    const next = planAgyHooks(existing, SCRIPT)
    expect(next.herdr).toEqual(existing.herdr)
    expect(next['my-linter']).toEqual(existing['my-linter'])
    const group = next[AGY_HOOK_KEY] as Record<string, { type: string; command: string; timeout: number }[]>
    for (const event of AGY_HOOK_EVENTS) {
      expect(group[event]).toHaveLength(1)
      expect(group[event]?.[0]).toEqual({
        type: 'command',
        command: `bun ${SCRIPT} --herdr-agent-board-hook`,
        timeout: 10,
      })
    }
    // Idempotent on second run.
    expect(planAgyHooks(next, SCRIPT)).toEqual(next)
  })

  test('replaces moved checkout hook while preserving unrelated commands in the same group', () => {
    const before = {
      'agent-board': {
        SessionStart: [
          { type: 'command', command: 'echo custom-hook' },
          {
            type: 'command',
            command: 'bun "/old/location/src/entrypoints/agy-hook.ts" --herdr-agent-board-hook',
            timeout: 10,
          },
        ],
      },
    }
    const after = planAgyHooks(before, SCRIPT)
    const group = after['agent-board'] as Record<string, { command: string }[]>
    expect(group.SessionStart?.map(h => h.command)).toEqual([
      'echo custom-hook',
      `bun ${SCRIPT} --herdr-agent-board-hook`,
    ])
    expect(group.PreInvocation?.map(h => h.command)).toEqual([`bun ${SCRIPT} --herdr-agent-board-hook`])
  })

  test('refuses non-object root, non-object group, and non-array event entries', () => {
    expect(() => planAgyHooks([], SCRIPT)).toThrow('not a JSON object')
    expect(() => planAgyHooks({ 'agent-board': [] }, SCRIPT)).toThrow('not an object')
    expect(() => planAgyHooks({ 'agent-board': { SessionStart: {} } }, SCRIPT)).toThrow('not a list')
  })

  test('normalizes Windows paths with spaces and Cyrillic for cmd /c and replaces bun.exe board hooks', () => {
    const winScript = 'C:\\Users\\Анна 100%\\herdr-agent-board\\src\\entrypoints\\agy-hook.ts'
    const before = {
      herdr: { PreInvocation: [{ type: 'command', command: 'herdr-state' }] },
      'agent-board': {
        SessionStart: [
          {
            type: 'command',
            command: 'bun.exe "C:\\old\\agent-board\\src\\entrypoints\\agy-hook.ts" --herdr-agent-board-hook',
            timeout: 10,
          },
        ],
      },
    }
    const next = planAgyHooks(before, winScript)
    const group = next[AGY_HOOK_KEY] as Record<string, { type: string; command: string; timeout: number }[]>
    const expected = 'bun "C:/Users/Анна 100%/herdr-agent-board/src/entrypoints/agy-hook.ts" --herdr-agent-board-hook'
    expect(group.SessionStart).toEqual([{ type: 'command', command: expected, timeout: 10 }])
    expect(group.PreInvocation).toEqual([{ type: 'command', command: expected, timeout: 10 }])
    expect(next.herdr).toEqual(before.herdr)
    expect(planAgyHooks(next, winScript)).toEqual(next)
  })
})

describe('Antigravity CLI mcp_config.json planning (core/agy-hooks.ts)', () => {
  const BUN = 'C:\\Users\\Иван 100%\\.bun\\bin\\bun.exe'
  const CLI = 'C:\\Work\\herdr-agent-board\\src\\entrypoints\\cli.ts'

  test('adds agent-board MCP server while preserving existing servers and top-level keys', () => {
    const existing = {
      customFlag: true,
      mcpServers: {
        other: { command: 'node', args: ['server.js'] },
      },
    }
    const next = planAgyMcp(existing, BUN, CLI)
    expect(next.customFlag).toBe(true)
    const servers = next.mcpServers as Record<string, unknown>
    expect(servers.other).toEqual({ command: 'node', args: ['server.js'] })
    expect(servers[AGY_MCP_KEY]).toEqual({ command: BUN, args: [CLI, 'mcp', '--http'] })
    expect(planAgyMcp(next, BUN, CLI)).toEqual(next)
    // Undefined config starts fresh cleanly.
    expect(planAgyMcp(undefined, BUN, CLI)).toEqual({
      mcpServers: { [AGY_MCP_KEY]: { command: BUN, args: [CLI, 'mcp', '--http'] } },
    })
  })

  test('refuses non-object root and non-object mcpServers', () => {
    expect(() => planAgyMcp([], BUN, CLI)).toThrow('not a JSON object')
    expect(() => planAgyMcp({ mcpServers: [] }, BUN, CLI)).toThrow('not an object')
  })
})

describe('planAgySettingsRepair & planAgyHooksRepair (core/agy-hooks.ts, #961)', () => {
  const CURRENT_SL = '/new/herdr-agent-board/src/entrypoints/agy-statusline.ts'
  const CURRENT_HOOK = '/new/herdr-agent-board/src/entrypoints/agy-hook.ts'

  test('rewrites stale board statusLine (missing on disk or pointing to another checkout) to current ROOT', () => {
    const missingOld = {
      theme: 'dark',
      statusLine: {
        type: 'command',
        command: 'bun "/old/checkout/agent-board/src/entrypoints/agy-statusline.ts"',
        stack_with_default: true,
      },
    }
    const r1 = planAgySettingsRepair(missingOld, CURRENT_SL, () => false)
    expect(r1.changed).toBe(true)
    expect(r1.reason).toBe('repaired')
    expect(r1.settings).toEqual({
      theme: 'dark',
      statusLine: {
        type: 'command',
        command: `bun ${CURRENT_SL}`,
        stack_with_default: true,
      },
    })

    // Even if the old checkout still exists on disk, a path outside current ROOT is repaired.
    const r2 = planAgySettingsRepair(missingOld, CURRENT_SL, () => true)
    expect(r2.changed).toBe(true)
    expect(r2.reason).toBe('repaired')
    expect((r2.settings.statusLine as { command: string }).command).toBe(`bun ${CURRENT_SL}`)
  })

  test('leaves current statusLine untouched when pointing at current ROOT', () => {
    const current = {
      statusLine: {
        type: 'command',
        command: `bun ${CURRENT_SL}`,
        stack_with_default: true,
      },
    }
    const r = planAgySettingsRepair(current, CURRENT_SL, p => p === CURRENT_SL)
    expect(r.changed).toBe(false)
    expect(r.reason).toBe('current')
    expect(r.settings).toBe(current)
  })

  test('never modifies foreign or missing statusLine', () => {
    for (const settings of [
      { trustedWorkspaces: ['/work'] },
      { statusLine: { type: 'command', command: '~/.gemini/antigravity-cli/custom-status.sh' } },
      { statusLine: { enabled: false } },
      { statusLine: { type: 'command', command: 'bun "/other/tool/src/entrypoints/agy-statusline.ts"' } },
    ]) {
      const r = planAgySettingsRepair(settings, CURRENT_SL, () => false)
      expect(r.changed).toBe(false)
      expect(r.reason).toBe(settings.statusLine ? 'foreign' : 'missing')
      expect(r.settings).toBe(settings)
    }
  })

  test('handles Windows statusLine paths with spaces, Cyrillic, %, backslashes, and quoted bun.exe', () => {
    const winCurrent = 'C:\\Users\\Анна 100%\\new\\agent-board\\src\\entrypoints\\agy-statusline.ts'
    const oldWin = {
      statusLine: {
        type: 'command',
        command:
          '"C:\\Users\\Анна 100%\\.bun\\bin\\bun.exe" "C:\\Users\\Анна 100%\\old\\agent-board\\src\\entrypoints\\agy-statusline.ts"',
      },
    }
    expect(agyStatusLinePath(oldWin.statusLine.command)).toBe(
      'C:\\Users\\Анна 100%\\old\\agent-board\\src\\entrypoints\\agy-statusline.ts',
    )
    const repaired = planAgySettingsRepair(oldWin, winCurrent, () => false)
    expect(repaired.changed).toBe(true)
    expect(repaired.settings.statusLine).toEqual({
      type: 'command',
      command: 'bun "C:/Users/Анна 100%/new/agent-board/src/entrypoints/agy-statusline.ts"',
      stack_with_default: true,
    })

    const alreadyWin = planAgySettingsRepair(repaired.settings, winCurrent, p =>
      p.toLowerCase().includes('new/agent-board'),
    )
    expect(alreadyWin.changed).toBe(false)
    expect(alreadyWin.reason).toBe('current')
  })

  test('planAgyHooksRepair updates stale board hooks, leaves current and foreign hooks untouched', () => {
    const staleHooks = {
      herdr: {
        PreInvocation: [{ type: 'command', command: "bash '/home/u/.gemini/config/hooks/herdr-agent-state.sh'" }],
      },
      'agent-board': {
        SessionStart: [
          { type: 'command', command: 'echo keep-me' },
          {
            type: 'command',
            command:
              '"C:/Users/Test/.bun/bin/bun.exe" "/old/agent-board/src/entrypoints/agy-hook.ts" --herdr-agent-board-hook',
            timeout: 10,
          },
        ],
        PreInvocation: [
          {
            type: 'command',
            command: `bun ${CURRENT_HOOK} --herdr-agent-board-hook`,
            timeout: 10,
          },
        ],
      },
    }
    expect(agyHookPath(staleHooks['agent-board'].SessionStart[1]?.command ?? '')).toBe(
      '/old/agent-board/src/entrypoints/agy-hook.ts',
    )
    const repaired = planAgyHooksRepair(staleHooks, CURRENT_HOOK, p => p === CURRENT_HOOK)
    expect(repaired.changed).toBe(true)
    const group = repaired.settings['agent-board'] as Record<string, { command: string }[]>
    expect(group.SessionStart?.map(h => h.command)).toEqual([
      'echo keep-me',
      `bun ${CURRENT_HOOK} --herdr-agent-board-hook`,
    ])
    expect(group.PreInvocation?.map(h => h.command)).toEqual([`bun ${CURRENT_HOOK} --herdr-agent-board-hook`])
    expect(repaired.settings.herdr).toEqual(staleHooks.herdr)

    const second = planAgyHooksRepair(repaired.settings, CURRENT_HOOK, p => p === CURRENT_HOOK)
    expect(second.changed).toBe(false)

    const noGroup = { herdr: staleHooks.herdr }
    expect(planAgyHooksRepair(noGroup, CURRENT_HOOK, () => false).changed).toBe(false)
  })

  test('omits quotes on clean Windows paths for cmd /c and repairs legacy quoted commands at current ROOT', () => {
    const winSl = 'C:\\Work\\agent-board\\src\\entrypoints\\agy-statusline.ts'
    const winHook = 'C:\\Work\\agent-board\\src\\entrypoints\\agy-hook.ts'
    expect(agyShellArg(winSl)).toBe('C:/Work/agent-board/src/entrypoints/agy-statusline.ts')
    expect(agyStatusLineCommand(winSl)).toBe('bun C:/Work/agent-board/src/entrypoints/agy-statusline.ts')
    expect(agyHookCommand(winHook)).toBe('bun C:/Work/agent-board/src/entrypoints/agy-hook.ts --herdr-agent-board-hook')
    expect(agyStatusLineCommand(winSl).includes('"')).toBe(false)

    // Legacy quoted command pointing at the existing current file must be repaired to unquoted.
    const quotedCurrent = {
      statusLine: {
        type: 'command',
        command: 'bun "C:/Work/agent-board/src/entrypoints/agy-statusline.ts"',
        stack_with_default: true,
      },
    }
    const fixedSl = planAgySettingsRepair(quotedCurrent, winSl, () => true)
    expect(fixedSl.changed).toBe(true)
    expect(fixedSl.reason).toBe('repaired')
    expect((fixedSl.settings.statusLine as { command: string }).command).toBe(
      'bun C:/Work/agent-board/src/entrypoints/agy-statusline.ts',
    )
    // Already unquoted (even with case difference on Windows): left untouched.
    const unquotedCase = {
      statusLine: {
        type: 'command',
        command: 'bun c:/work/agent-board/src/entrypoints/agy-statusline.ts',
        stack_with_default: true,
      },
    }
    expect(planAgySettingsRepair(unquotedCase, winSl, () => true)).toMatchObject({
      changed: false,
      reason: 'current',
    })

    const quotedHooks = {
      'agent-board': {
        SessionStart: [
          {
            type: 'command',
            command: 'bun "C:/Work/agent-board/src/entrypoints/agy-hook.ts" --herdr-agent-board-hook',
            timeout: 10,
          },
        ],
      },
    }
    const fixedHooks = planAgyHooksRepair(quotedHooks, winHook, () => true)
    expect(fixedHooks.changed).toBe(true)
    const group = fixedHooks.settings['agent-board'] as Record<string, { command: string }[]>
    expect(group.SessionStart?.[0]?.command).toBe(
      'bun C:/Work/agent-board/src/entrypoints/agy-hook.ts --herdr-agent-board-hook',
    )
  })
})

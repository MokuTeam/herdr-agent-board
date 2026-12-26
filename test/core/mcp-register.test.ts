import { describe, expect, test } from 'bun:test'
import {
  BOARD_MCP,
  boardMcpOff,
  boardMcpUrl,
  claudeMcpEntry,
  codexMcpBlock,
  codexProjectTrust,
  codexSetting,
  hasCodexMcpEntry,
  hasJsonMcpEntry,
  planCodexToml,
  planMcpServers,
  stdioMcpEntry,
} from '../../src/core/mcp-register.ts'

const URL = 'http://127.0.0.1:12422/mcp'

describe('boardMcpUrl and the entries', () => {
  test("the board's own port, 12422 when config.json sets none", () => {
    expect(boardMcpUrl(undefined)).toBe(URL)
    expect(boardMcpUrl(13001)).toBe('http://127.0.0.1:13001/mcp')
    expect(boardMcpUrl('13002')).toBe('http://127.0.0.1:13002/mcp')
    expect(boardMcpUrl('nope')).toBe(URL)
  })
  test("Claude's entry sends the pane, session and workspace from the session's environment, empty when unset", () => {
    expect(claudeMcpEntry(URL)).toEqual({
      type: 'http',
      url: URL,
      headers: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Claude Code expands
        'X-Board-Pane': '${HERDR_PANE_ID:-}',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Claude Code expands
        'X-Board-Session': '${CLAUDE_CODE_SESSION_ID:-}',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Claude Code expands
        'X-Board-Workspace': '${HERDR_WORKSPACE_ID:-}',
      },
    })
  })
  test('the stdio entry runs board mcp --http with the given Bun, Windows paths and spaces as they are', () => {
    expect(stdioMcpEntry('C:\\Users\\anna b\\bun.exe', 'C:\\Work\\board 100%\\src\\entrypoints\\cli.ts')).toEqual({
      command: 'C:\\Users\\anna b\\bun.exe',
      args: ['C:\\Work\\board 100%\\src\\entrypoints\\cli.ts', 'mcp', '--http'],
    })
  })
  test('off only for an explicit false', () => {
    expect(boardMcpOff({ boardMcp: false })).toBe(true)
    for (const raw of [null, undefined, {}, { boardMcp: true }, { boardMcp: 'false' }, []])
      expect(boardMcpOff(raw)).toBe(false)
  })
})

describe('planMcpServers', () => {
  const entry = claudeMcpEntry(URL)
  test('adds the entry, every other server and key kept, the input untouched', () => {
    const before = {
      userID: 'x',
      projects: { '/w': { a: 1 } },
      mcpServers: { telegram: { type: 'http', url: 'https://t/mcp' } },
    }
    const copy = structuredClone(before)
    const next = planMcpServers(before, entry)
    expect(next).toEqual({ ...before, mcpServers: { telegram: before.mcpServers.telegram, [BOARD_MCP]: entry } })
    expect(before).toEqual(copy)
  })
  test('nothing to change when the entry is there as it should be (idempotent)', () => {
    const once = planMcpServers(undefined, entry)
    expect(once).toEqual({ mcpServers: { [BOARD_MCP]: entry } })
    expect(planMcpServers(once, entry)).toBeNull()
  })
  test('replaces an older entry of that name (a moved checkout, another port)', () => {
    const old = { mcpServers: { [BOARD_MCP]: { command: 'bun', args: ['/old/cli.ts', 'mcp', '--agents'] } } }
    expect(planMcpServers(old, stdioMcpEntry('bun', '/new/cli.ts'))?.mcpServers).toEqual({
      [BOARD_MCP]: { command: 'bun', args: ['/new/cli.ts', 'mcp', '--http'] },
    })
  })
  test('removal takes only that entry out; none there is nothing to change', () => {
    const cfg = { theme: 'dark', mcpServers: { other: { command: 'x' }, [BOARD_MCP]: entry } }
    expect(planMcpServers(cfg, null)).toEqual({ theme: 'dark', mcpServers: { other: { command: 'x' } } })
    expect(planMcpServers({ theme: 'dark', mcpServers: { other: {} } }, null)).toBeNull()
    expect(planMcpServers(undefined, null)).toBeNull()
  })
  test('a config that is not an object, or mcpServers that is not one, is refused', () => {
    expect(() => planMcpServers([], entry, 'f.json')).toThrow('f.json is not a JSON object')
    expect(() => planMcpServers({ mcpServers: [] }, entry, 'f.json')).toThrow('mcpServers is not an object')
    expect(() => planMcpServers({ mcpServers: 'x' }, null)).toThrow('mcpServers is not an object')
  })
})

test('Windows project lookup prefers the ASCII-lowercase key and leaves Cyrillic alone (#1309)', () => {
  const project = 'C:\\Работа 100%\\Acme'
  const lower = 'c:\\Работа 100%\\acme'
  const table = (key: string) => `[projects.'${key}']\ntrust_level = "untrusted"\n`
  const both = table(project) + table(lower)
  expect(codexProjectTrust(both, project, true)).toBe(table(project) + table(lower).replace('untrusted', 'trusted'))
  expect(codexProjectTrust(both, project, false)).toBe(both.replace('untrusted', 'trusted'))
  expect(codexProjectTrust(table(project), project, true)).toBe(table(project).replace('untrusted', 'trusted'))
  expect(Bun.TOML.parse(codexProjectTrust('', project, true))).toEqual({
    projects: { [lower]: { trust_level: 'trusted' } },
  })
})

test('Codex trust updates quoted Windows paths without rewriting other entries (#1309)', () => {
  const cwd = 'C:\\Работа 100%\\[one]'
  const before = `[projects.'${cwd}']\ntrust_level = 'untrusted' # here\n[projects.other]\ntrust_level = "untrusted"\n`
  const trusted = codexSetting(before, ['projects', cwd], 'trust_level', 'trusted')
  expect(trusted).toBe(before.replace("'untrusted'", '"trusted"'))
  expect(codexSetting(trusted, ['projects', cwd], 'trust_level', 'trusted')).toBe(trusted)
  const key = `${cwd}\\hooks.json:session_start:0:0`
  const after = codexSetting(trusted, ['hooks', 'state', key], 'trusted_hash', 'sha256:abc')
  expect(Bun.TOML.parse(after)).toMatchObject({ hooks: { state: { [key]: { trusted_hash: 'sha256:abc' } } } })
  expect(codexSetting(after, ['hooks', 'state', key], 'trusted_hash', 'sha256:def')).toBe(
    after.replace('sha256:abc', 'sha256:def'),
  )
})

describe('planCodexToml', () => {
  const block = codexMcpBlock(URL).join('\n')
  test('the table: url and the pane header from HERDR_PANE_ID', () => {
    expect(block).toBe(
      ['[mcp_servers.agent-board]', `url = "${URL}"`, 'env_http_headers = { "X-Board-Pane" = "HERDR_PANE_ID" }'].join(
        '\n',
      ),
    )
  })
  test('no file, an empty one: just the table', () => {
    expect(planCodexToml(null, URL)).toBe(`${block}\n`)
    expect(planCodexToml('', URL)).toBe(`${block}\n`)
  })
  test('appended after the rest with one blank line, then nothing to change', () => {
    const text = 'model = "gpt-5"\n\n[mcp_servers.figma]\nurl = "https://mcp.figma.com/mcp"\n\n\n'
    const next = planCodexToml(text, URL)
    expect(next).toBe(`model = "gpt-5"\n\n[mcp_servers.figma]\nurl = "https://mcp.figma.com/mcp"\n\n${block}\n`)
    expect(planCodexToml(next, URL)).toBeNull()
  })
  test('an older table gets the new URL and missing headers without dropping other settings', () => {
    const text = [
      'a = 1',
      '[mcp_servers."agent-board"]',
      'url = "http://127.0.0.1:1/mcp"',
      'command = "bun"',
      '[mcp_servers.agent-board.env]',
      'X = "1"',
      '',
      '# the projects',
      '[projects."/w"]',
      'trust_level = "trusted"',
      '',
    ].join('\n')
    expect(planCodexToml(text, URL)).toBe(
      text.replace('url = "http://127.0.0.1:1/mcp"', `${codexMcpBlock(URL)[2]}\nurl = "${URL}"`),
    )
  })
  test('changing only the URL keeps the original formatting of correct headers', () => {
    const text =
      "[mcp_servers.agent-board]\nurl = 'old#url' # endpoint\nenv_http_headers = {'X-Board-Pane'='HERDR_PANE_ID'}"
    expect(planCodexToml(text, URL)).toBe(text.replace("'old#url'", `"${URL}"`))
  })
  test('an implicit parent can be added without removing its existing tools', () => {
    const text = '[mcp_servers.agent-board.tools.team]\napproval_mode = "approve"\n'
    expect(planCodexToml(text, URL)).toBe(`${block}\n${text}`)
    expect(planCodexToml(`${block}\n${text}`, null)).toBe('')
  })
  test('a multiline URL is replaced without editing the adjoining multiline owner value', () => {
    const url = 'url = """\nold#url\n""" # endpoint'
    const text = [
      '[mcp_servers.agent-board]',
      'enabled_tools = [',
      '  "team", # team only',
      ']',
      url,
      'env_http_headers = { "X-Board-Pane" = "HERDR_PANE_ID" }',
      '',
    ].join('\n')
    expect(planCodexToml(text, URL)).toBe(text.replace(url, `url = "${URL}" # endpoint`))
  })
  test('CRLF files keep CRLF', () => {
    const text = 'a = 1\r\n'
    expect(planCodexToml(text, URL)).toBe(`a = 1\r\n\r\n${codexMcpBlock(URL).join('\r\n')}\r\n`)
  })
  test('removal gives the file back as it was before the install', () => {
    const text = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n'
    const installed = planCodexToml(text, URL) as string
    expect(planCodexToml(installed, null)).toBe(text)
    expect(planCodexToml(text, null)).toBeNull()
    expect(planCodexToml(null, null)).toBeNull()
  })
  test('removal from the middle or the top of the file leaves no extra blank lines', () => {
    const middle = 'a = 1\n\n[mcp_servers.agent-board]\nurl = "x"\n\n[projects.x]\nt = 1\n'
    expect(planCodexToml(middle, null)).toBe('a = 1\n\n[projects.x]\nt = 1\n')
    const top = '[mcp_servers.agent-board]\nurl = "x"\n\n[projects.x]\nt = 1\n'
    expect(planCodexToml(top, null)).toBe('[projects.x]\nt = 1\n')
    // A comment that belongs to the next table stays, after one blank line.
    const commented = 'a = 1\n\n[mcp_servers.agent-board]\nurl = "x"\n\n# projects\n[projects.x]\n'
    expect(planCodexToml(commented, null)).toBe('a = 1\n\n# projects\n[projects.x]\n')
  })
  test('a table header inside a multi-line string is not a table', () => {
    const text = 'notes = """\n[mcp_servers.agent-board]\n"""\n'
    expect(planCodexToml(text, URL)).toBe(`${text}\n${block}\n`)
  })
  test('the board server defined another way is refused, the file left as it was', () => {
    for (const text of [
      '[mcp_servers]\nagent-board = { url = "x" }\n',
      '[mcp_servers]\n"agent-board".url = "x"\n',
      'mcp_servers.agent-board.url = "x"\n',
      'mcp_servers = { agent-board = { url = "x" } }\n',
    ])
      expect(() => planCodexToml(text, URL)).toThrow('another way')
    // A server of another name in the same shapes is not ours.
    expect(planCodexToml('[mcp_servers]\nother = { url = "x" }\n', URL)).toContain('[mcp_servers.agent-board]')
  })
})

describe('hasJsonMcpEntry and hasCodexMcpEntry', () => {
  test('JSON configs detect only an object mcpServers.agent-board entry', () => {
    expect(hasJsonMcpEntry({ mcpServers: { [BOARD_MCP]: claudeMcpEntry(URL) } })).toBe(true)
    expect(hasJsonMcpEntry({ mcpServers: { [BOARD_MCP]: stdioMcpEntry('bun', 'cli.ts') } })).toBe(true)
    for (const raw of [
      undefined,
      null,
      [],
      {},
      { mcpServers: {} },
      { mcpServers: { other: {} } },
      { mcpServers: { [BOARD_MCP]: null } },
      { mcpServers: [] },
    ])
      expect(hasJsonMcpEntry(raw)).toBe(false)
  })
  test('Codex config.toml ignores comments and multiline strings, and catches tables or inline forms', () => {
    expect(hasCodexMcpEntry(null)).toBe(false)
    expect(hasCodexMcpEntry('')).toBe(false)
    expect(hasCodexMcpEntry('# [mcp_servers.agent-board]\nmodel = "o3"\n')).toBe(false)
    expect(hasCodexMcpEntry('notes = """\n[mcp_servers.agent-board]\n"""\n')).toBe(false)
    expect(hasCodexMcpEntry(planCodexToml('model = "o3"\n', URL))).toBe(true)
    expect(hasCodexMcpEntry('[mcp_servers."agent-board"]\nurl = "x"\n')).toBe(true)
    expect(hasCodexMcpEntry('[mcp_servers]\nagent-board = { url = "x" }\n')).toBe(true)
  })
})

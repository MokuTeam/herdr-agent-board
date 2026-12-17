import { isDeepStrictEqual } from 'node:util'

// The board's MCP server in every agent harness on this computer (#814, epic #812): one entry named
// `agent-board` that points at this board's own `/mcp` (#813), so that every session has the board's
// tools with nothing set by hand. Each call carries who calls (the herdr pane), so one entry serves
// every session of a profile:
//   - Claude Code: an HTTP server in the profile's user scope (.claude.json `mcpServers`), its
//     X-Board-Pane header `${HERDR_PANE_ID:-}`, which Claude Code expands from its own environment
//     (empty outside herdr: the board takes that as no pane).
//   - Codex: `[mcp_servers.agent-board]` in config.toml, the header from HERDR_PANE_ID through
//     `env_http_headers`.
//   - Antigravity CLI (agy) and pi: neither expands the environment in a header, so a stdio server,
//     `board mcp --http`, the thin client that sends the pane from its own environment.
// Pure: the reading, backing up and writing are adapters/mcp-register.ts's. Only the entry of that
// name is ever written or removed; every other server and every other key stays as it was.

/** The name of the board's server in every harness. */
export const BOARD_MCP = 'agent-board'
/** The header with the caller's herdr pane (#813). */
export const PANE_HEADER = 'X-Board-Pane'
/** The header with a session key, for a caller that names one (`board --session <key> mcp --http`). */
export const SESSION_HEADER = 'X-Board-Session'
/** The header with the caller's herdr workspace (#967), for headless sessions with no pane. */
export const WORKSPACE_HEADER = 'X-Board-Workspace'

type Rec = Record<string, unknown>
const isRecord = (v: unknown): v is Rec => !!v && typeof v === 'object' && !Array.isArray(v)

/** The board's MCP endpoint on this computer: its own port (config.json `port`, 12422 when not set). */
export const boardMcpUrl = (port: unknown): string => `http://127.0.0.1:${Number(port) || 12422}/mcp`

/** Whether config.json turned the registration off (`install.ts --no-mcp`): `"boardMcp": false`. */
export const boardMcpOff = (raw: unknown): boolean => isRecord(raw) && raw.boardMcp === false

/** Whether a parsed JSON config (`~/.claude.json`, `mcp_config.json`, `mcp.json`) registers `agent-board`. */
export function hasJsonMcpEntry(config: unknown): boolean {
  return isRecord(config) && isRecord(config.mcpServers) && isRecord(config.mcpServers[BOARD_MCP])
}

/** Whether Codex's `config.toml` registers `agent-board` (`[mcp_servers.agent-board]` or another form). */
export function hasCodexMcpEntry(text: string | null): boolean {
  if (!text) return false
  try {
    return planCodexToml(text, null) !== null
  } catch {
    return true
  }
}

/** Claude Code's entry: HTTP, the pane, session and workspace from the session's environment, empty when unset. */
export function claudeMcpEntry(url: string): Rec {
  return {
    type: 'http',
    url,
    headers: {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it, not this code
      [PANE_HEADER]: '${HERDR_PANE_ID:-}',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it, not this code
      [SESSION_HEADER]: '${CLAUDE_CODE_SESSION_ID:-}',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands it, not this code
      [WORKSPACE_HEADER]: '${HERDR_WORKSPACE_ID:-}',
    },
  }
}

/** The stdio entry (agy, pi): `board mcp --http` run by the Bun that runs the board. */
export function stdioMcpEntry(bun: string, cli: string): Rec {
  return { command: bun, args: [cli, 'mcp', '--http'] }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * A JSON config (an object, or undefined when there is none) with the board's server in its
 * `mcpServers` set to `entry`, or removed with `entry` null; null when nothing changes. A config
 * that is not an object, or whose `mcpServers` is not one, throws: it is left as it was. An empty
 * `mcpServers` left by the removal is kept (Claude Code writes one itself). The input is not changed.
 */
export function planMcpServers(config: unknown, entry: Rec | null, name = 'the config'): Rec | null {
  if (config !== undefined && !isRecord(config)) throw new Error(`${name} is not a JSON object; left as it was`)
  if (config?.mcpServers !== undefined && !isRecord(config.mcpServers))
    throw new Error(`${name}: mcpServers is not an object; left as it was`)
  const servers = isRecord(config?.mcpServers) ? config.mcpServers : undefined
  if (entry === null) {
    if (!servers || !Object.hasOwn(servers, BOARD_MCP)) return null
    const next = structuredClone(config ?? {})
    delete (next.mcpServers as Rec)[BOARD_MCP]
    return next
  }
  if (servers && same(servers[BOARD_MCP], entry)) return null
  const next: Rec = structuredClone(config ?? {})
  next.mcpServers = { ...(isRecord(next.mcpServers) ? next.mcpServers : {}), [BOARD_MCP]: entry }
  return next
}

/** A TOML basic string. */
const tomlString = (s: string): string =>
  `"${s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: TOML escapes control characters
    .replace(/[\u0000-\u001f\u007f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`

/** Codex's table for the board's server: the endpoint, the pane header from HERDR_PANE_ID. */
export function codexMcpBlock(url: string): string[] {
  return [
    `[mcp_servers.${BOARD_MCP}]`,
    `url = ${tomlString(url)}`,
    `env_http_headers = { ${tomlString(PANE_HEADER)} = "HERDR_PANE_ID" }`,
  ]
}

/** The parts of a TOML key (`a . "b"`, `'c'`), unquoted; null for one this reading does not take. */
function keyParts(key: string): string[] | null {
  const parts: string[] = []
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y
  let at = 0
  while (at < key.length) {
    re.lastIndex = at
    const m = re.exec(key)
    if (!m) return null
    parts.push(m[1] ?? m[2] ?? m[3] ?? '')
    at = re.lastIndex
    if (m[4] === '') break
  }
  return parts
}

const HEADER = /^\s*\[(?!\[)\s*([^\]]*?)\s*\]\s*(?:#.*)?$/
const ARRAY_HEADER = /^\s*\[\[/
const KEY_LINE =
  /^\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=/

function updateCodexTable(
  text: string,
  start: number,
  end: number,
  [header, ...fields]: string[],
  eol: string,
  path: string[],
): string | null {
  const desired = Bun.TOML.parse(fields.join('\n')) as Rec
  const before = Bun.TOML.parse(text) as Rec
  const current = tableAt(before, path)
  if (!current) throw new Error(`config.toml has an unexpected ${header} table`)
  if (Object.keys(desired).every(name => isDeepStrictEqual(current[name], desired[name]))) return null
  const remaining = new Map(fields.map(field => [field.slice(0, field.indexOf(' ')), field]))
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const updated: string[] = []
  for (let i = start + 1; i < end; i++) {
    const line = lines[i] ?? ''
    const key = KEY_LINE.exec(line)
    if (!key) {
      updated.push(line)
      continue
    }

    // Parse a whole assignment before looking for the next key, including arrays and multiline strings.
    let assignment = line
    let parsed: Rec
    while (true) {
      try {
        parsed = Bun.TOML.parse(assignment) as Rec
        break
      } catch (error) {
        if (++i >= end) throw error
        assignment += lines[i]
      }
    }
    const name = Object.keys(parsed)[0] ?? ''
    const field = remaining.get(name)
    remaining.delete(name)
    if (field === undefined || isDeepStrictEqual(parsed[name], desired[name])) {
      updated.push(assignment)
      continue
    }
    if (keyParts(key[1] ?? '')?.length !== 1) throw new Error(`config.toml defines ${name} another way; left as it was`)
    // A # after a complete value starts a comment, including when a string value contains #.
    let suffix = assignment.match(/[ \t]*(?:\r?\n)?$/)?.[0] ?? ''
    for (const hash of assignment.matchAll(/[ \t]*#/g)) {
      try {
        Bun.TOML.parse(assignment.slice(0, hash.index))
        suffix = assignment.slice(hash.index)
        break
      } catch {}
    }
    const space = assignment.slice(key[0].length).match(/^[ \t]*/)?.[0] ?? ''
    updated.push(`${key[0]}${space}${field.slice(name.length + 3)}${suffix}`)
  }
  const added = [...remaining.values()]
  const prefix = lines.slice(0, start).join('')
  const originalHeader = end > start ? (lines[start] ?? '') : `${header}${eol}`
  const next = prefix + originalHeader + updated.join('') + lines.slice(end).join('')
  // Insert missing fields immediately after the table header, before any following table.
  const insertion = prefix.length + originalHeader.length
  const output = added.length
    ? next.slice(0, insertion) +
      (originalHeader.endsWith('\n') ? '' : eol) +
      added.join(eol) +
      eol +
      next.slice(insertion)
    : next
  Object.assign(current, desired)
  if (!isDeepStrictEqual(Bun.TOML.parse(output), before))
    throw new Error(`config.toml defines ${header} another way; left as it was`)
  return output
}

function tableAt(root: Rec, path: string[]): Rec | undefined {
  let table = root
  for (const part of path) {
    const child = table[part]
    if (!Object.hasOwn(table, part) || !isRecord(child)) return undefined
    table = child
  }
  return table
}

/** Codex 0.178 project_trust.rs prefers an ASCII-lowercase Windows key, then the first matching spelling. */
export function codexProjectTrust(text: string, project: string, win: boolean): string {
  let key = project
  if (win) {
    const fold = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase())
    const projects = (Bun.TOML.parse(text) as Rec).projects
    key = fold(project)
    if (isRecord(projects) && !Object.hasOwn(projects, key))
      key =
        Object.keys(projects)
          .sort()
          .find(p => fold(p) === key) ?? key
  }
  return codexSetting(text, ['projects', key], 'trust_level', 'trusted')
}

/** One string in a Codex project, hook state or tool table. Keep comments and other keys intact. */
export function codexSetting(text: string, path: string[], name: string, value: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const header = `[${path.map(p => (/^[\w-]+$/.test(p) ? p : tomlString(p))).join('.')}]`
  const field = `${name} = ${tomlString(value)}`
  const before = Bun.TOML.parse(text) as Rec
  const current = tableAt(before, path)
  // Keep the owner's explicit per-tool policy on reinstall (#1127).
  if (current?.[name] === value || (name === 'approval_mode' && current?.[name] !== undefined)) return text
  if (!current) {
    const next = text + (text && !text.endsWith('\n') ? eol : '') + (text ? eol : '') + header + eol + field + eol
    if (tableAt(Bun.TOML.parse(next) as Rec, path)?.[name] === value) return next
  } else {
    const lines = text.split(/\r?\n/)
    for (const [i, line] of lines.entries()) {
      if (!/^\s*\[(?!\[)/.test(line)) continue
      // Parse the header to compare quoted paths, including backslashes and literal strings.
      try {
        const table = tableAt(Bun.TOML.parse(line) as Rec, path)
        if (!table || Object.keys(table).length) continue
      } catch {
        continue
      }
      let end = i + 1
      while (end < lines.length && !/^\s*\[/.test(lines[end] ?? '')) end++
      return updateCodexTable(text, i, end, [header, field], eol, path) ?? text
    }
  }
  throw new Error(`config.toml defines ${header} another way; left as it was`)
}

/**
 * Register the board's MCP server in Codex, changing only url and env_http_headers in an
 * existing table. An explicit removal (url null) removes the board's table and its subtables.
 * Null means no change. Unsupported definitions, such as a dotted server key, are refused.
 */
export function planCodexToml(text: string | null, url: string | null): string | null {
  const eol = text?.includes('\r\n') ? '\r\n' : '\n'
  const lines = text === null || text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/)
  const kept: string[] = []
  let table: string[] = []
  let ours = false
  let at = -1
  let parent = -1
  let parentEnd = -1
  let firstBoardTable = -1
  let block: string[] = []
  let multiline: string | null = null
  const ourName = (parts: string[] | null): boolean => !!parts && parts[0] === 'mcp_servers' && parts[1] === BOARD_MCP
  const refuse = (): never => {
    throw new Error(`config.toml defines mcp_servers.${BOARD_MCP} another way; left as it was`)
  }
  const flush = (): void => {
    // The board's table ends at its last line that holds something: what follows is the next one's.
    let end = block.length
    while (end > 0 && /^\s*(#.*)?$/.test(block[end - 1] ?? '')) end--
    kept.push(...block.slice(end))
    block = []
  }
  for (const [index, line] of lines.entries()) {
    if (multiline) {
      ;(ours ? block : kept).push(line)
      if ((line.split(multiline).length - 1) % 2 === 1) multiline = null
      continue
    }
    const header = ARRAY_HEADER.test(line) ? null : HEADER.exec(line)
    if (header || ARRAY_HEADER.test(line)) {
      if (parent >= 0 && parentEnd < 0) parentEnd = index
      if (ours) flush()
      const parts = header ? keyParts(header[1] ?? '') : null
      table = parts ?? []
      ours = !!header && ourName(parts)
      if (ours) {
        if (firstBoardTable < 0) firstBoardTable = index
        if (parts?.length === 2) parent = index
        if (at < 0) at = kept.length
        block.push(line)
        continue
      }
      if (!header && ourName(keyParts(line.replace(/^\s*\[\[\s*|\s*\]\].*$/g, '')))) refuse()
      kept.push(line)
      continue
    }
    ;(ours ? block : kept).push(line)
    for (const q of ['"""', "'''"]) if ((line.split(q).length - 1) % 2 === 1) multiline = q
    if (ours) continue
    const key = KEY_LINE.exec(line)
    if (key && ourName([...table, ...(keyParts(key[1] ?? '') ?? [])])) refuse()
    if (key && table.length === 0 && keyParts(key[1] ?? '')?.[0] === 'mcp_servers' && line.includes(BOARD_MCP)) refuse()
  }
  if (ours) flush()
  if (url === null && at < 0) return null
  let out: string[]
  if (url === null) {
    out = kept
    // Where the table stood, one blank line at most between what was before it and what follows.
    const blank = (i: number): boolean => i >= 0 && i < out.length && !out[i]?.trim()
    while (blank(at) && (at === 0 || blank(at - 1))) out.splice(at, 1)
    while (out.length && !out[out.length - 1]?.trim()) out.pop()
  } else if (text !== null && firstBoardTable >= 0) {
    const start = parent >= 0 ? parent : firstBoardTable
    const end = parent < 0 ? start : parentEnd < 0 ? lines.length : parentEnd
    return updateCodexTable(text, start, end, codexMcpBlock(url), eol, ['mcp_servers', BOARD_MCP])
  } else {
    out = [...kept]
    while (out.length && !out[out.length - 1]?.trim()) out.pop()
    out.push(...(out.length ? [''] : []), ...codexMcpBlock(url))
  }
  const next = out.length ? `${out.join(eol)}${eol}` : ''
  return next === (text ?? '') ? null : next
}

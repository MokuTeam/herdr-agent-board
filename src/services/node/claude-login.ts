import { randomUUID } from 'node:crypto'
import { cwd } from 'node:process'
import { herdr, workspaceList } from '../../adapters/herdr.ts'
import { readNodeEnv } from '../../adapters/node-env.ts'
import { DEFAULT_PROFILE } from '../../core/profiles.ts'
import type { LaunchSpec } from '../../core/types.ts'

const OAUTH = 'CLAUDE_CODE_OAUTH_TOKEN'
const PROBE_TIMEOUT_MS = 2500
const CACHE_MS = 60_000

/** Only the fresh Herdr shell can answer for an inherited token. The Board and SSH shells
 * can have environments of their own. The probe prints a boolean and passes no profile values. */
async function inheritedOAuth(): Promise<boolean> {
  const [workspace] = await workspaceList(PROBE_TIMEOUT_MS)
  if (!workspace) return false
  const opened = await herdr<{ tab: { tab_id: string }; root_pane: { pane_id: string } }>(
    ['tab', 'create', '--workspace', workspace.id, '--cwd', cwd(), '--label', 'Claude login check', '--no-focus'],
    PROBE_TIMEOUT_MS,
  )
  const tab = opened?.tab?.tab_id
  if (!tab) return false
  try {
    const pane = opened.root_pane?.pane_id
    if (!pane) return false
    const marker = `board-oauth-${randomUUID()}=`
    const script = `Write-Output ('${marker}' + [bool]$env:${OAUTH})`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    await herdr(
      ['pane', 'run', pane, 'powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      PROBE_TIMEOUT_MS,
    )
    const result = await herdr<{ matched_line: string }>(
      [
        'pane',
        'wait-output',
        pane,
        '--source',
        'recent-unwrapped',
        '--regex',
        `${marker}(True|False)`,
        '--timeout',
        String(PROBE_TIMEOUT_MS),
      ],
      PROBE_TIMEOUT_MS + 1000,
    )
    return result?.matched_line.includes(`${marker}True`) ?? false
  } finally {
    await herdr(['tab', 'close', tab], PROBE_TIMEOUT_MS).catch(() => {})
  }
}

/** Share the probe between status and acceptance. Recheck profile overrides on each call,
 * and bound probe frequency so status polling does not keep opening tabs. */
export function createWindowsClaudeOAuth(launch: () => LaunchSpec | undefined): () => Promise<boolean> {
  let pending: Promise<boolean> | undefined
  let expires = 0
  return () => {
    const spec = launch()
    if (spec?.command || (spec?.agent && spec.agent !== 'claude')) return Promise.resolve(false)

    // Windows env names are case-insensitive. A configured override replaces the inherited value,
    // including an explicit empty string. The existing launch path applies that override.
    const vars = readNodeEnv(DEFAULT_PROFILE, () => {})
    const override = Object.keys(vars ?? {})
      .reverse()
      .find(name => name.toUpperCase() === OAUTH)
    if (override) return Promise.resolve(Boolean(vars?.[override]))

    if (!pending || Date.now() >= expires) {
      expires = Infinity
      pending = inheritedOAuth()
        .catch(() => false)
        .finally(() => {
          expires = Date.now() + CACHE_MS
        })
    }
    return pending
  }
}

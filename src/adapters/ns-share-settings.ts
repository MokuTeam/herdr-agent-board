// The owner's side of NetSuite session sharing (#1343, design 2.0): `ns-share-settings.json` in the
// state folder, 0600. Which accounts are shared client ones, which are never shared, and the personal
// flag that is off. These live here and not in the store, which any bridge with a token writes; only
// the page changes them, behind the passkey (PR 8). A file that is there and does not read shares
// nothing.
import { existsSync, mkdirSync } from 'node:fs'
import { nsAccount, nsUser } from '../core/ns-sessions.ts'
import { isRecord, readJson, updateJson } from './json-store.ts'
import { nsShareSettingsFile, stateDir } from './paths.ts'

export interface NsSharedAccount {
  account: string
  user: string
}

export interface NsShareSettings {
  v: 1
  /** The feature itself: off until the owner turns it on, with the passkey. */
  enabled?: boolean
  /** Accounts that are never shared, whatever else says (2.0 p 2). */
  deny_accounts: string[]
  /** The shared client accounts a grant may be made for (2.0 p 5). */
  shared_accounts: NsSharedAccount[]
  /** Lets a session that is not in `shared_accounts` be granted: off, and not part of the first version. */
  personal: boolean
}

const isSettings = (v: unknown): v is NsShareSettings =>
  isRecord(v) &&
  v.v === 1 &&
  Array.isArray(v.deny_accounts) &&
  v.deny_accounts.every(a => nsAccount(a) === a) &&
  Array.isArray(v.shared_accounts) &&
  v.shared_accounts.every(s => isRecord(s) && nsAccount(s.account) === s.account && nsUser(s.user) === s.user) &&
  typeof v.personal === 'boolean' &&
  (v.enabled === undefined || typeof v.enabled === 'boolean')

const none = (): NsShareSettings => ({ v: 1, deny_accounts: [], shared_accounts: [], personal: false })

/** The settings; with no file, nothing is shared. Null when the file does not read: the caller refuses all. */
export function readNsShareSettings(): NsShareSettings | null {
  const s = readJson(nsShareSettingsFile(), isSettings)
  if (s) return s
  return existsSync(nsShareSettingsFile()) ? null : none()
}

export function writeNsShareSettings(next: NsShareSettings): void {
  if (!isSettings(next)) throw new TypeError('ns: not a share setting')
  mkdirSync(stateDir(), { recursive: true })
  updateJson<NsShareSettings>(nsShareSettingsFile(), () => next, isSettings, { mode: 0o600 })
}

/** Whether a grant or a take for (account, user) is allowed by the settings; no settings, no. */
export function nsShareAllowed(s: NsShareSettings | null, account: string, user: string): boolean {
  if (!s || s.deny_accounts.includes(account)) return false
  return s.personal || s.shared_accounts.some(a => a.account === account && a.user === user)
}

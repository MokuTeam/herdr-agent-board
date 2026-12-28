import { useState } from 'react'
import { inheritedRoles } from '../../../../src/core/lane-roles.ts'
import { parseNodeKey } from '../../../../src/core/node-key.ts'
import type { BoardPayload } from '../../../../src/core/payload.ts'
import type { Item, LaneMaster } from '../../../../src/core/types.ts'
import { useLanguage, useT } from '../../i18n/I18nProvider.tsx'
import { useBoardContext } from '../../state/BoardProvider.tsx'
import { MoonIcon, SearchIcon } from '../icons.tsx'
import { ProviderMark } from '../ProviderMark.tsx'

export type Role = 'master' | 'backup'
export type Selection = { id: string; role: Role; key: string; expected: number }
export type Row = { id: string; title: string; laneMaster?: LaneMaster }

// The node's page sees its own sessions under bare keys and the main board's
// under its device prefix. Assignments and edits use the main board's keys.
function mainKey(key: string, data: BoardPayload) {
  const master = data.relayedDevices?.master
  if (!master) return key
  const node = parseNodeKey(key)
  if (node) return node.device === master ? node.key : key
  const self = data.devices?.find(d => d.id === 'local')?.selfId
  return self ? `@${self}:${key}` : ''
}

export function useDirectory() {
  const { data } = useBoardContext()
  const items = new Map<string, Item>()
  const away = new Set<string>()
  if (data) {
    for (const d of data.devices ?? []) if (d.id !== 'local' && d.link?.state !== 'online') away.add(d.id)
    for (const item of data.items) {
      const key = mainKey(item.key, data)
      if (key) items.set(key, item)
    }
  }
  return { items, away }
}
export type Directory = ReturnType<typeof useDirectory>
export function Address({ id }: { id: string }) {
  const { toast } = useBoardContext()
  const t = useT()
  return (
    <button
      type="button"
      className="cat-address"
      title={id}
      aria-label={t('cats.copy', { id })}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(id)
          toast(t('access.copied'))
        } catch {
          toast(id, true)
        }
      }}
    >
      <span>{id}</span>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 11H2V2h9v2M5 5h9v9H5z" />
      </svg>
    </button>
  )
}

function Session({ directory, id, info }: { directory: Directory; id: string; info?: string | undefined }) {
  const t = useT()
  const item = directory.items.get(id)
  const offline = directory.away.has(item?.device || parseNodeKey(id)?.device || '')
  const state = offline
    ? 'offline'
    : !item || item.projectMasterOffline || item.status === 'no-pane'
      ? 'gone'
      : item.sleeping
        ? 'sleep'
        : item.status === 'working'
          ? 'working'
          : item.status === 'blocked'
            ? 'blocked'
            : 'free'
  const name = item?.name || item?.autoName || id
  return (
    <>
      {item && <ProviderMark item={item} />}
      <span className="cat-recipient" title={`${name} · ${id}`}>
        {name}
      </span>
      <small className="cat-state" data-state={info ? 'assigned' : state}>
        {!info && state === 'sleep' && <MoonIcon />}
        {info || t(`cats.state.${state}`)}
      </small>
    </>
  )
}

export function Recipients({ directory, roles }: { directory: Directory; roles: LaneMaster | undefined }) {
  const t = useT()
  return (
    <div className="cat-roles">
      {!roles?.master && <div className="cat-no-master">{t('cats.noMaster')}</div>}
      {(['master', 'backup'] as const).map(
        role =>
          roles?.[role] && (
            <div className="cat-role" key={role}>
              <small>{t(`cats.${role}`)}</small>
              <Session directory={directory} id={roles[role]} />
            </div>
          ),
      )}
    </div>
  )
}

export function AssignmentActions({
  directory,
  row,
  pick,
}: {
  directory: Directory
  row: Row
  pick(role: Role): void
}) {
  const t = useT()
  const a = row.laneMaster
  const { picked } = useLanguage()
  const who = a?.by === 'owner' ? t('cats.owner') : a && (directory.items.get(a.by)?.name || a.by)
  return (
    <div className="cat-role-actions">
      <button type="button" className="cat-pick-master" onClick={() => pick('master')}>
        {t(a?.master ? 'cats.changeMaster' : 'cats.setMaster')}
      </button>
      <button type="button" className="cat-pick-backup" onClick={() => pick('backup')}>
        {t(a?.backup ? 'cats.changeBackup' : 'cats.setBackup')}
      </button>
      {a && who && (
        <p>
          {t('cats.changed', {
            who,
            when: new Date(a.at).toLocaleString(picked, { dateStyle: 'short', timeStyle: 'short' }),
          })}
          {a.forced ? ' · --force' : ''}
        </p>
      )}
    </div>
  )
}

export function Picker({
  directory,
  row,
  role,
  parent,
  choose,
}: {
  directory: Directory
  row: Row
  role: Role
  parent: Row | undefined
  choose(key: string): void
}) {
  const t = useT()
  const [q, setQ] = useState('')
  const [lane, sub] = row.id.split('/')
  const query = q.trim().toLowerCase()
  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const i of directory.items.values()) {
    const name = i.name || i.autoName
    if (!name) continue
    if (names.has(name)) duplicates.add(name)
    names.add(name)
  }
  const list = [...directory.items].filter(
    ([key, i]) =>
      key &&
      (!i.closed || i.category === lane) &&
      (i.name || i.autoName) &&
      !i.projectMasterOffline &&
      i.status !== 'no-pane' &&
      `${i.name} ${i.autoName ?? ''} ${key} ${i.device ?? ''}`.toLowerCase().includes(query),
  )
  const a = inheritedRoles(parent?.laneMaster, row.laneMaster)
  const local: typeof list = []
  const rest: typeof list = []
  const other: typeof list = []
  for (const entry of list) {
    const item = entry[1]
    if (item.category !== lane) other.push(entry)
    else if (sub && item.subLane !== sub) rest.push(entry)
    else local.push(entry)
  }
  const groups = [
    { id: 'local', title: t('cats.localSessions', { title: row.title }), items: local },
    { id: 'rest', title: t('cats.restOfCategory', { title: parent?.title ?? lane ?? '' }), items: rest },
    { id: 'other', title: t('cats.otherSessions'), items: other },
  ]
  return (
    <div className="cat-picker">
      <label>
        <SearchIcon />
        <input
          type="search"
          value={q}
          placeholder={t('cats.searchSessions')}
          aria-label={t('cats.searchSessions')}
          onChange={e => setQ(e.target.value)}
        />
      </label>
      <div className="cat-options">
        {groups.map(({ id, title, items: group }) => {
          return (
            group.length > 0 && (
              <div key={id}>
                <p>{title}</p>
                {group.map(([key, i]) => {
                  const info =
                    a?.master === key
                      ? t('cats.alreadyMaster')
                      : a?.backup === key
                        ? t('cats.alreadyBackup')
                        : undefined
                  return (
                    <button type="button" key={key} disabled={!!info} onClick={() => choose(key)} title={key}>
                      <Session directory={directory} id={key} info={info} />
                      {duplicates.has(i.name || i.autoName || '') && <small className="cat-ref">{key}</small>}
                    </button>
                  )
                })}
              </div>
            )
          )
        })}
        {!list.length && <p>{t('cats.noResults')}</p>}
      </div>
      {row.laneMaster?.[role] && (
        <button type="button" className="cat-remove" onClick={() => choose('')}>
          {t(role === 'master' ? 'cats.clearMaster' : 'cats.clearBackup')}
        </button>
      )}
    </div>
  )
}

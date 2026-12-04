import type { Item } from './types.ts'

export interface TelegramDestination {
  profile: string
  chatId: number
  threadId?: number
  boardUrl: string
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const profileName = /^[a-z0-9][a-z0-9_-]{0,39}$/

export function telegramNotificationsConfig(raw: unknown): TelegramDestination | null {
  if (!raw || typeof raw !== 'object') return null
  const { on, profile = 'default', chatId, threadId, boardUrl } = raw as Record<string, unknown>
  if (on !== true || typeof profile !== 'string' || !profileName.test(profile) || !positive(chatId)) return null
  if (threadId !== undefined && !positive(threadId)) return null
  if (typeof boardUrl !== 'string') return null
  try {
    const url = new URL(boardUrl)
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return null
    return { profile, chatId, ...(threadId !== undefined && { threadId }), boardUrl: url.href }
  } catch {
    return null
  }
}

export function ownerOccurrence(item: Item): { kind: 'ask' | 'dialog'; id: string } | null {
  if (item.device || item.sleeping || !item.session || item.column !== 'me') return null
  if (item.attention === 'ask' && positive(item.askSince)) return { kind: 'ask', id: String(item.askSince) }
  // shortcut: agy may synthesize its tool ID from a changing transcript window. Support it
  // once its adapter exposes a stable native request ID; blocked panes without an ID also stay local.
  if (item.agent === 'agy') return null
  if (item.attention === 'decision' && item.status === 'blocked' && item.tool?.pending && item.tool.id)
    return { kind: 'dialog', id: item.tool.id }
  return null
}

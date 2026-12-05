import { createHash } from 'node:crypto'
import { telegramToken, withTelegramLedger } from '../adapters/telegram-notifications.ts'
import {
  ownerOccurrence,
  type TelegramDestination,
  telegramNotificationsConfig,
} from '../core/telegram-notifications.ts'
import type { Item } from '../core/types.ts'

/** An existing provider can implement this once it can verify a receipt for the exact destination. */
export type TelegramNotificationTransport = (
  notice: { id: string; text: string },
  destination: TelegramDestination,
  token: string,
) => Promise<string | null>

export function telegramBotTransport(
  http: (url: string, options: RequestInit) => Promise<Response> = fetch,
): TelegramNotificationTransport {
  return async ({ text }, destination, token) => {
    try {
      const response = await http(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: destination.chatId,
          ...(destination.threadId !== undefined && { message_thread_id: destination.threadId }),
          link_preview_options: { is_disabled: true },
          text,
        }),
      })
      if (!response.ok) return null
      const value = await response.json()
      const result = value?.result
      if (
        value?.ok !== true ||
        result?.chat?.type !== 'private' ||
        result.chat.id !== destination.chatId ||
        result.message_thread_id !== destination.threadId ||
        !Number.isSafeInteger(result.message_id) ||
        result.message_id <= 0
      )
        return null
      return String(result.message_id)
    } catch {
      return null
    }
  }
}

const digest = (...parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function createTelegramNotifications({
  transport = telegramBotTransport(),
  tokenOf = telegramToken,
  ledger = withTelegramLedger,
  log,
}: {
  transport?: TelegramNotificationTransport
  tokenOf?: (profile: string) => string | null
  ledger?: typeof withTelegramLedger
  log: (message: string) => void
}) {
  let scanning = false
  return async (raw: unknown, items: readonly Item[], device?: string): Promise<void> => {
    const destination = telegramNotificationsConfig(raw)
    if (!destination || scanning) return
    const notices = items.flatMap(item => {
      const occurrence = ownerOccurrence(item)
      return occurrence ? [{ occurrence, item }] : []
    })
    if (!notices.length) return
    const token = tokenOf(destination.profile)
    if (!token) return
    scanning = true
    try {
      const target = digest(destination.profile, destination.chatId, destination.threadId)
      for (const { occurrence, item } of notices) {
        const id = digest(device ?? 'local', item.agent ?? '', item.session, occurrence.kind, occurrence.id)
        const claimed = ledger(
          db => db.query("INSERT OR IGNORE INTO delivery VALUES (?, ?, 'unknown', NULL)").run(id, target).changes,
        )
        if (!claimed) continue

        const url = new URL(destination.boardUrl)
        url.hash = `session=${encodeURIComponent(device ? `@${device}:${item.key}` : item.key)}`
        const summary =
          occurrence.kind === 'ask'
            ? 'A Board session has a question for you.'
            : 'A terminal dialog needs your attention.'
        const session = digest(device ?? 'local', item.session).slice(0, 8)
        // No names, question text, tool arguments or paths are sent outside Board.
        const receipt = await transport(
          { id, text: `${summary} [${session}]\n${url.href}\nNotice ${id.slice(0, 16)}` },
          destination,
          token,
        )
        if (receipt) {
          ledger(db =>
            db
              .query("UPDATE delivery SET state = 'sent', receipt = ? WHERE occurrence = ? AND destination = ?")
              .run(receipt, id, target),
          )
        } else {
          // shortcut: the Bot API has no sent-message lookup by occurrence. Keep unknown indefinitely;
          // only a provider with affirmative evidence can safely add reconciliation.
          log('telegram notifications: delivery unconfirmed; automatic replay suppressed')
        }
        // Refresh will pick up other notices under the current configuration.
        return
      }
    } catch {
      // A transport exception can carry a token in its URL. Keep diagnostics generic.
      log('telegram notifications: delivery interrupted; check the local ledger')
    } finally {
      scanning = false
    }
  }
}

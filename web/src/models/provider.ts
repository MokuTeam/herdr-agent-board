// Provider identity for a session card (#651): maps an item's agent kind (claude, agy, codex, pi)
// to its monochrome mark id, display label, and tooltip ("Provider · Model", or just "Provider"),
// with the card's chain of native sessions when it followed its session to other ids (#1119).
import type { ChainLinkView } from '../../../src/core/card-chain.ts'
import type { Item, Translator } from '../../../src/core/types.ts'

export type ProviderId = 'claude' | 'agy' | 'codex' | 'pi'

export interface ProviderInfo {
  id: ProviderId
  labelKey: `prov.${ProviderId}`
}

const KNOWN: Record<string, ProviderInfo> = {
  claude: { id: 'claude', labelKey: 'prov.claude' },
  agy: { id: 'agy', labelKey: 'prov.agy' },
  antigravity: { id: 'agy', labelKey: 'prov.agy' },
  gemini: { id: 'agy', labelKey: 'prov.agy' },
  codex: { id: 'codex', labelKey: 'prov.codex' },
  openai: { id: 'codex', labelKey: 'prov.codex' },
  pi: { id: 'pi', labelKey: 'prov.pi' },
}

/** Recognised provider for an item, or null when the agent is absent or unknown. */
export function providerOf(item: Pick<Item, 'agent'>): ProviderInfo | null {
  const raw = typeof item.agent === 'string' ? item.agent.trim().toLowerCase() : ''
  return raw ? (KNOWN[raw] ?? null) : null
}

/** A provider's name as the page shows it: its label when known, else the agent as it came. */
export function providerName(agent: string, t: Translator): string {
  const info = providerOf({ agent })
  return info ? t(info.labelKey) : agent
}

/** A card's chain as names: "Claude → Antigravity → Claude". */
export const chainNames = (chain: readonly Pick<ChainLinkView, 'provider'>[], t: Translator): string =>
  chain.map(link => providerName(link.provider, t)).join(' → ')

/**
 * Tooltip text for a card's provider mark: "Provider · model" when model is known, else "Provider";
 * with a chain of two sessions or more, the chain after it.
 */
export function providerTooltip(
  info: ProviderInfo,
  model: string | null | undefined,
  t: Translator,
  chain?: readonly Pick<ChainLinkView, 'provider'>[],
): string {
  const name = t(info.labelKey)
  const cleanModel = typeof model === 'string' ? model.trim() : ''
  const tip = cleanModel ? `${name} · ${cleanModel}` : name
  return chain && chain.length >= 2 ? `${tip} · ${t('prov.chain', { chain: chainNames(chain, t) })}` : tip
}

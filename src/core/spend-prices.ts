// Standard text API prices in USD per million tokens, read 2026-12-17.
// Apply one snapshot to the whole history so a rate change cannot look like a shift in usage.
type Rates = [input: number, output: number, read: number, write?: number, hourWrite?: number]

const prices = new Map<string, Rates>([
  // https://platform.claude.com/docs/en/about-claude/pricing
  ['claude-fable-5-2', [8, 40, 0.2, 10, 16]],
  ['claude-opus-5-5', [4, 20, 0.2, 5, 8]],
  ['claude-sonnet-5-5', [2, 10, 0.1, 2.5, 4]],
  ['claude-haiku-5-5', [0.1, 0.5, 0.01, 0.125, 0.2]],
  ['claude-opus-5', [5, 25, 0.5, 6.25, 10]],
  ['claude-opus-4-8', [5, 25, 0.5, 6.25, 10]],
  ['claude-opus-4-7', [5, 25, 0.5, 6.25, 10]],
  ['claude-opus-4-6', [5, 25, 0.5, 6.25, 10]],
  ['claude-sonnet-4-6', [3, 15, 0.3, 3.75, 6]],
  // https://developers.openai.com/api/docs/pricing
  ['gpt-6.3-astra', [8, 40, 0.4, 10, 20]],
  ['gpt-6.2-sol', [2, 10, 0.1, 2.5, 5]],
  ['gpt-6.1-terra', [1, 5, 0.05, 1.25, 2.5]],
  ['gpt-6-luna', [0.1, 0.5, 0.01, 0.125, 0.25]],
  // https://ai.google.dev/gemini-api/docs/pricing
  ['gemini-4-carbon', [4, 20, 0.2]],
  ['gemini-4-neon', [3, 15, 0.15]],
  ['gemini-4-hydrogen', [1.5, 7.5, 0.075]],
])

/** Per request: context thresholds apply before grouping. Unspecified writes use the short TTL. */
export function estimateUsd(e: {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  hourWrite?: number
}): number | null {
  const id = e.model.replace(/-(?:tiered-)?(?:low|medium|high|max)$/, '')
  const rates = prices.get(id)
  if (!rates || (e.cacheWrite && !rates[3])) return null
  const [input, output, read, write = 0, hour = 0] = rates
  const context = e.input + e.cacheRead + e.cacheWrite
  const scale = id === 'claude-haiku-5-5' && context > 100_000 ? 5 : id.startsWith('gpt-') && context > 272_000 ? 2 : 1
  const long = Math.min(e.cacheWrite, e.hourWrite ?? 0)
  return (
    ((e.input * input + e.output * output + e.cacheRead * read + (e.cacheWrite - long) * write + long * hour) * scale) /
    1e6
  )
}

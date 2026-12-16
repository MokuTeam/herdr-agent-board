// The wait between reconnect attempts, shared by the tunnel, the node link, the team hub link and
// the headless team client (src/client), which imports it without the tunnel's other modules.

/** The wait before attempt `attempt` (1, 2, …): 1 s doubling up to 60 s, ±20 %. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  return Math.min(60_000, Math.round(1000 * 2 ** (attempt - 1) * (0.8 + 0.4 * random())))
}

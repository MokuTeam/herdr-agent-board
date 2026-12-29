// #1749: a presentation alias for a confirmed local lane rename. Shared keys belong to the peer.
type Lane = { id: string; title: string }
const unchanged = (text: string) => text
const plain = { cardLabel: unchanged, threadLabel: unchanged, alias: false }
const threadLabel = (text: string) => text.replace(/(?<![\w/\\#.-])ndrive(?=-\d{1,9}(?![\w@-]))/gi, 'inDrive')
const renamed = {
  cardLabel: (name: string) => threadLabel(name).replace(/^ndrive(?=\s*·)/i, 'inDrive'),
  threadLabel,
  alias: true,
}

export function labelsFor(categories?: readonly Lane[], collision = false) {
  return !collision &&
    categories?.some(c => c.id === 'ndrive' && c.title === 'inDrive') &&
    !categories.some(c => c.id === 'indrive')
    ? renamed
    : plain
}

// Searching for ndrive-5 must not match the tail of indrive-5 (or a peer's key).
export function matchesLabel(text: string, query: string, alias: boolean) {
  if (!/^i?ndrive-\d{1,9}(?:@[a-z0-9_-]+)?$/.test(query)) return text.includes(query)
  const tokens = text.split(/[^a-z0-9_@-]+/)
  if (!alias || query.includes('@')) return tokens.includes(query)
  const local = query.replace(/^indrive-/, 'ndrive-')
  return tokens.some(token => token === local || token === `i${local}`)
}

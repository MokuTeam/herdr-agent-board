// A question that names a grant it needs (#1668): which service and which of its two grants, as two
// fields. The board builds the link and takes the name and the button's words from its own data.
export type GrantKind = 'answers' | 'confirms'
export interface AskGrant {
  service: string
  kind: GrantKind
}

const SERVICE_MAX = 80
const isKind = (v: unknown): v is GrantKind => v === 'answers' || v === 'confirms'

export function askGrantOf(value: unknown): AskGrant | null {
  const v = value as Partial<AskGrant> | null | undefined
  return typeof v?.service === 'string' && v.service !== '' && v.service.length <= SERVICE_MAX && isKind(v.kind)
    ? { service: v.service, kind: v.kind }
    : null
}

/** `--grant answers|confirms --grant-service <name>` taken out of an ask's words; one alone is refused. */
export function takeGrant(words: readonly string[]): { words: string[]; grant: AskGrant | null; error?: string } {
  const rest: string[] = []
  const given = new Map<string, string>()
  const cut = words.indexOf('--')
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string
    if ((cut < 0 || i < cut) && (w === '--grant' || w === '--grant-service')) {
      given.set(w, words[++i] ?? '')
      continue
    }
    rest.push(w)
  }
  if (!given.size) return { words: rest, grant: null }
  const grant = askGrantOf({ service: given.get('--grant-service')?.trim(), kind: given.get('--grant') })
  if (grant) return { words: rest, grant }
  return { words: rest, grant: null, error: '--grant takes answers or confirms, with --grant-service <service name>' }
}

/** The page's own address of a grant; it only opens Settings there, it presses nothing. */
export const grantHref = (g: AskGrant): string => `#grant=${g.kind}:${encodeURIComponent(g.service)}`

/** The grant an address names; null when it is no grant address. An unknown one has no kind: the list. */
export function grantInHash(hash: string): AskGrant | 'list' | null {
  const m = /^#grant=(.*)$/.exec(hash)
  if (!m) return null
  const [kind, ...name] = (m[1] as string).split(':')
  try {
    return askGrantOf({ kind, service: decodeURIComponent(name.join(':')) }) ?? 'list'
  } catch {
    return 'list'
  }
}

/** An owner service as a question's button reads it. */
export interface GrantServiceView {
  key: string
  name: string
  answers: boolean
  confirms: boolean
}

/** The service a question named: by its key, else by its name, whatever the case. */
export const grantService = <T extends { key: string; name: string }>(list: readonly T[], service: string): T | null =>
  list.find(s => s.key === service) ?? list.find(s => s.name.toLowerCase() === service.toLowerCase()) ?? null

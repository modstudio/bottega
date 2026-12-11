/** Plain locations where supported harnesses read user canon. */
export const USER_CANON_HOME_MAPPINGS = [
  {
    harness: 'claude',
    label: 'Claude Code',
    defaultDirectory: '.claude',
    homeOverrideEnvironment: null,
    entry: { canon: 'AGENTS.md', home: 'CLAUDE.md' },
    rules: { canonPrefix: '.agents/rules/', homeDirectory: 'rules' },
    reference: { canonPrefix: '.agents/reference/', homeDirectory: 'reference' },
  },
  {
    harness: 'codex',
    label: 'Codex',
    defaultDirectory: '.codex',
    homeOverrideEnvironment: 'CODEX_HOME',
    entry: { canon: 'AGENTS.md', home: 'AGENTS.md' },
    rules: null,
    reference: { canonPrefix: '.agents/reference/', homeDirectory: 'reference' },
  },
  {
    harness: 'grok',
    label: 'Grok',
    defaultDirectory: '.grok',
    homeOverrideEnvironment: 'GROK_HOME',
    entry: { canon: 'AGENTS.md', home: 'AGENTS.md' },
    rules: null,
    reference: { canonPrefix: '.agents/reference/', homeDirectory: 'reference' },
  },
] as const

export type UserCanonHomeMapping = (typeof USER_CANON_HOME_MAPPINGS)[number]

function mapTierPath(
  tier: { canonPrefix: string; homeDirectory: string } | null,
  slug: string,
): string | null {
  if (!tier || !slug.startsWith(tier.canonPrefix)) return null
  const name = slug.slice(tier.canonPrefix.length)
  return /^[^/]+\.md$/.test(name) ? `${tier.homeDirectory}/${name}` : null
}

/** Maps one canon slug to the relative file path read by a supported harness. */
export function mapUserCanonHomePath(mapping: UserCanonHomeMapping, slug: string): string | null {
  if (slug === mapping.entry.canon) return mapping.entry.home
  return mapTierPath(mapping.rules, slug) ?? mapTierPath(mapping.reference, slug)
}

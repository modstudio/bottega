// The lineage manifest rule guards call sites the import graph cannot express.
export type LineageCoverageRule = {
  moduleRoot: string
  baselineSites: number
  mergeBaseSites: Readonly<Record<string, number>>
  localLedgerSites: Readonly<Record<string, number>>
}

/** Frozen call-site manifest: additions must enter through the shared lineage primitive. */
export const lineageCoverageArchitectureRule = {
  moduleRoot: 'shared/lineage-git.ts',
  baselineSites: 5,
  mergeBaseSites: {},
  localLedgerSites: {
    'orchestrator/src/release/release-required.ts': 2,
    'orchestrator/src/release/release-service.ts': 1,
  },
} as const

export const lineageCoverageSourceRoots = [
  'orchestrator/src',
  'hub/src',
  'retrieval/src',
  'cli',
  'scripts',
  'shared',
] as const

export const lineageModules = [
  { file: 'shared/lineage-answer.ts', allowed: [] },
  { file: 'shared/lineage-git.ts', allowed: ['shared/lineage-answer.ts'] },
  {
    file: 'hub/src/note-git.ts',
    allowed: ['shared/git.ts', 'shared/lineage-answer.ts', 'shared/lineage-git.ts'],
  },
  { file: 'orchestrator/src/lineage/lineage-decision.ts', allowed: ['shared/lineage-answer.ts'] },
  {
    file: 'orchestrator/src/lineage/lineage-git.ts',
    allowed: [
      'shared/bounded-process.ts',
      'shared/lineage-answer.ts',
      'shared/lineage-git.ts',
      'orchestrator/src/git/git-environment.ts',
      'orchestrator/src/lineage/lineage-decision.ts',
    ],
  },
  {
    file: 'orchestrator/src/lineage/lineage-service.ts',
    allowed: [
      'orchestrator/src/lineage/lineage-decision.ts',
      'orchestrator/src/lineage/lineage-git.ts',
      'orchestrator/src/lineage/lineage-history.ts',
    ],
  },
  {
    file: 'orchestrator/src/lineage/lineage-history.ts',
    allowed: [
      'shared/brand.ts',
      'orchestrator/src/lineage/lineage-decision.ts',
      'orchestrator/src/monitor/monitor-condition-append.ts',
    ],
  },
  { file: 'orchestrator/src/lineage/release-lineage-evidence.ts', allowed: [] },
  {
    file: 'orchestrator/src/commands/lineage.ts',
    allowed: [
      'commander',
      'orchestrator/src/lineage/lineage-decision.ts',
      'orchestrator/src/lineage/lineage-service.ts',
      'orchestrator/src/commands/support.ts',
    ],
  },
] as const

const literalCount = (source: string, pattern: RegExp): number =>
  [...source.matchAll(pattern)].length

export function lineageCoverageViolations(
  sources: ReadonlyMap<string, string>,
  rule: LineageCoverageRule,
): { violations: string[]; sites: number; files: number } {
  const violations: string[] = []
  let sites = 0
  let files = 0
  for (const [file, source] of sources) {
    const mergeBase = literalCount(source, /['"]merge-base['"]/g)
    const localLedger = literalCount(source, /\bnewestSuccessfulProvenReleaseCommit\b/g)
    sites += mergeBase + localLedger
    if (file === rule.moduleRoot) continue
    if (mergeBase > 0) {
      files += 1
    }
    if (mergeBase > (rule.mergeBaseSites[file] ?? 0))
      violations.push(
        `${file}: lineage coverage decisions may not add git merge-base outside ${rule.moduleRoot}`,
      )
    if (localLedger > (rule.localLedgerSites[file] ?? 0))
      violations.push(
        `${file}: lineage coverage decisions may not add local release-ledger reads outside ${rule.moduleRoot}`,
      )
  }
  if (sites !== rule.baselineSites)
    violations.push(
      `lineage coverage ancestry sites differ from baseline ${rule.baselineSites}: found ${sites}`,
    )
  return { violations, sites, files }
}

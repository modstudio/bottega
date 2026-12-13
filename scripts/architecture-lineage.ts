// The lineage manifest rule guards call sites the import graph cannot express.
export type LineageCoverageRule = {
  moduleRoot: string
  baselineSites: number
  mergeBaseSites: Readonly<Record<string, number>>
  localLedgerSites: Readonly<Record<string, number>>
}

/** Frozen call-site manifest: additions must enter through orchestrator/src/lineage. */
export const lineageCoverageArchitectureRule = {
  moduleRoot: 'orchestrator/src/lineage/',
  baselineSites: 56,
  mergeBaseSites: {
    'orchestrator/src/branch/branch-proof-observer.ts': 1,
    'orchestrator/src/branch/branch-trunk-tip.ts': 1,
    'orchestrator/src/branch/branches.ts': 1,
    'orchestrator/src/branch/merged-pull-request.ts': 1,
    'orchestrator/src/branch/task-branch.ts': 2,
    'orchestrator/src/landing-tree/release-observation.ts': 1,
    'orchestrator/src/pull-request/pr-merge.ts': 1,
    'orchestrator/src/pull-request/pr-release-admission.ts': 1,
    'orchestrator/src/ratchet/ratchet-service.ts': 1,
    'orchestrator/src/recipe/tree-refresh.ts': 1,
    'orchestrator/src/release/live-reading.ts': 1,
    'orchestrator/src/release/release-checkout.ts': 1,
    'orchestrator/src/release/release-required.ts': 1,
    'orchestrator/src/release/release-service.ts': 3,
    'orchestrator/src/review/review-commands.ts': 1,
    'orchestrator/src/review/review-coverage.ts': 3,
    'orchestrator/src/review/review-pins.ts': 1,
    'orchestrator/src/review/review-post-fix.ts': 8,
    'orchestrator/src/review/review-read.ts': 1,
    'orchestrator/src/review/review-target.ts': 2,
    'orchestrator/src/review/same-change-git.ts': 1,
    'orchestrator/src/run/chain-tree-service.ts': 2,
    'orchestrator/src/run/run-diff.ts': 2,
    'orchestrator/src/run/run-retry-workspace.ts': 1,
    'orchestrator/src/session/session-review-verdicts.ts': 1,
    'orchestrator/src/workflow/workflow-floor-evidence-checkout.ts': 3,
    'orchestrator/src/workflow/workflow-promotion-command.ts': 1,
    'orchestrator/src/worktree/trunk-base-choice.ts': 1,
    'orchestrator/src/worktree/worktree-caller.ts': 2,
    'orchestrator/src/worktree/worktree-remove.ts': 2,
    'scripts/check-release-rungs-live.ts': 1,
    'scripts/landing-base.ts': 1,
  },
  localLedgerSites: {
    'orchestrator/src/release/release-required.ts': 3,
    'orchestrator/src/release/release-service.ts': 1,
  },
} as const

export const lineageModules = [
  { file: 'orchestrator/src/lineage/lineage-decision.ts', allowed: [] },
  {
    file: 'orchestrator/src/lineage/lineage-git.ts',
    allowed: [
      'shared/bounded-process.ts',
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
  {
    file: 'orchestrator/src/record/record-api-client-releases.ts',
    allowed: ['zod', 'orchestrator/src/record/record-api-client.ts'],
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
    if (file.startsWith(rule.moduleRoot)) continue
    const mergeBase = literalCount(source, /['"]merge-base['"]/g)
    const localLedger = literalCount(source, /\bnewestSuccessfulProvenReleaseCommit\b/g)
    if (mergeBase > 0) {
      sites += mergeBase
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
  if (sites > rule.baselineSites)
    violations.push(
      `lineage coverage ancestry sites grew from baseline ${rule.baselineSites} to ${sites}`,
    )
  return { violations, sites, files }
}

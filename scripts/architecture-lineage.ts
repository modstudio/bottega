// The lineage manifest rule guards call sites the import graph cannot express.
export type LineageCoverageRule = {
  moduleRoot: string
  baselineSites: number
  mergeBaseSites: Readonly<Record<string, number>>
  localLedgerSites: Readonly<Record<string, number>>
}

const literalCount = (source: string, pattern: RegExp): number => [...source.matchAll(pattern)].length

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
  return { violations, sites, files }
}

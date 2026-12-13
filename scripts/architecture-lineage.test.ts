import { expect, test } from 'bun:test'
import { lineageCoverageViolations } from './architecture-lineage.ts'

test('a new merge-base coverage call outside lineage fails the manifest rule', () => {
  const result = lineageCoverageViolations(
    new Map([['orchestrator/src/new-decider.ts', `git(['merge-base', a, b])`]]),
    {
      moduleRoot: 'orchestrator/src/lineage/',
      baselineSites: 56,
      mergeBaseSites: {},
      localLedgerSites: {},
    },
  )
  expect(result.violations).toEqual([
    'orchestrator/src/new-decider.ts: lineage coverage decisions may not add git merge-base outside orchestrator/src/lineage/',
  ])
})

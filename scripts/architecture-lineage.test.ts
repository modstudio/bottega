import { expect, test } from 'bun:test'
import { lineageCoverageViolations } from './architecture-lineage.ts'

test('a new merge-base coverage call outside lineage fails the manifest rule', () => {
  const result = lineageCoverageViolations(
    new Map([['orchestrator/src/new-decider.ts', `git(['merge-base', a, b])`]]),
    {
      moduleRoot: 'orchestrator/src/lineage/',
      baselineSites: 1,
      mergeBaseSites: {},
      localLedgerSites: {},
    },
  )
  expect(result.violations).toEqual([
    'orchestrator/src/new-decider.ts: lineage coverage decisions may not add git merge-base outside orchestrator/src/lineage/',
  ])
})

test('a recorded site removed without lowering the baseline fails the ratchet', () => {
  const result = lineageCoverageViolations(new Map(), {
    moduleRoot: 'orchestrator/src/lineage/',
    baselineSites: 1,
    mergeBaseSites: { 'orchestrator/src/old-decider.ts': 1 },
    localLedgerSites: {},
  })
  expect(result.violations).toEqual([
    'lineage coverage ancestry sites differ from baseline 1: found 0',
  ])
})

test('lowering the baseline while a counted site remains also fails the ratchet', () => {
  const result = lineageCoverageViolations(
    new Map([['orchestrator/src/old-decider.ts', `git(['merge-base', a, b])`]]),
    {
      moduleRoot: 'orchestrator/src/lineage/',
      baselineSites: 0,
      mergeBaseSites: { 'orchestrator/src/old-decider.ts': 1 },
      localLedgerSites: {},
    },
  )
  expect(result.violations).toEqual([
    'lineage coverage ancestry sites differ from baseline 0: found 1',
  ])
})

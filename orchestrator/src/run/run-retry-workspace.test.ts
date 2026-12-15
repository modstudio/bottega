import { expect, test } from 'bun:test'
import { missingCommitFixture } from '../../test/fixtures/missing-commit.ts'
import { branchTipRelation } from './run-retry-workspace.ts'

test('a missing recorded tip object is not reported as a diverged retry branch', () => {
  const fixture = missingCommitFixture('retry-workspace-lineage-')
  try {
    expect(() => branchTipRelation(fixture.repo, fixture.missing, fixture.head)).toThrow(
      /git merge-base --is-ancestor[\s\S]*git fetch --all --prune/,
    )
  } finally {
    fixture.cleanup()
  }
})

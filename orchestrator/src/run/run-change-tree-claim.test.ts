import { expect, test } from 'bun:test'
import { changeTreeOptions } from './run-change-tree-claim.ts'

test('change tree claim keeps the existing base and branch precedence', () => {
  expect(
    changeTreeOptions(
      { baseRef: 'resume-base', existingBranch: 'resume-branch', existingBranchTip: 'resume-tip' },
      { commit: 'review-base' },
      { base: 'explicit-base' },
      { branch: 'task-branch', tip: 'task-tip' },
    ),
  ).toEqual({ explicitBase: 'resume-base', existingBranch: true })
  expect(changeTreeOptions({}, null, {}, null)).toEqual({ existingBranch: false })
})

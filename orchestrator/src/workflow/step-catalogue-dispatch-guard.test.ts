// concern: workflow dispatch-proof class guard
/**
 * A step that requires a dispatched run without any waiver takes the run as proof of a state that
 * may be reached another way. The frozen list only shrinks.
 */

import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'

/** Steps whose product is the dispatched run itself. Remove entries; never add one. */
const DISPATCH_IS_THE_PROOF = ['fix-defect-fix', 'implement-fix', 'release-dispatch']

test('no new step requires a dispatched run that nothing can waive', () => {
  const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
  const unwaivable = parseWorkflowTree(collectWorkflowTree(repositoryRoot))
    .steps.filter((step) => step.dispatch === 'required' && !step.dispatchWaivedBy?.length)
    .map((step) => step.slug)
    .sort()

  // A new name: judge the state itself and declare dispatchWaivedBy. A missing name: delete it above.
  expect(unwaivable).toEqual(DISPATCH_IS_THE_PROOF)
})
